/* =========================================================================
   ProformaInvoicePrint.js
   -------------------------------------------------------------------------
   Standalone Proforma Invoice print / PDF system.

   PUBLIC API
     window.generateProformaInvoicePrint(data)

   data = {
     company, formData, items, receiver, consignee, totals,
     columns,      // printable column schema (same one the React form uses)
     maxColumns    // single source of truth for the column limit
   }

   COLUMNS
     The item table is rendered entirely from data.columns. When a saved
     document has no column configuration (older documents) the original
     six columns are used, so old documents print exactly as before.

   SAVE PDF (toolbar "Save PDF")
     1. A custom "Save Document" popup opens (no network request).
     2. "Save As" calls window.showSaveFilePicker() directly from that click
        (user activation is still valid), then renders .tip-pages -> PDF Blob
        with html2pdf.js (lazy-loaded) and writes it to the chosen file.
        Browsers without the File System Access API fall back to a normal
        download; the browser then controls the destination.
     3. Only after the local save succeeded, the SAME Blob is POSTed to
          /api/erp/proforma-invoices/<proformaNo>/confirm/
        A failed confirmation can be retried without saving again.

   PRINT (toolbar "Print")
     window.print() on the live pages (toolbar/popup/toasts are hidden by
     @media print). It does not confirm the document.

   AUTHENTICATION
     HttpOnly refresh cookie + csrftoken cookie.
   ========================================================================= */

(function () {
  "use strict";

  var PAYLOAD_KEY = "pip-print-payload-v1";
  var ROOT_ID = "pip-print-app-root";

  /* =======================================================================
     PDF / CONFIRM CONFIG
     ======================================================================= */

  var CONFIRM_URL_TEMPLATE =
    "/api/erp/proforma-invoices/{proformaNo}/confirm/";

  var HTML2PDF_CDN =
    "https://cdnjs.cloudflare.com/ajax/libs/html2pdf.js/0.10.1/html2pdf.bundle.min.js";

  var html2pdfLoadingPromise = null;

  /* ============================ PAGE GEOMETRY ============================ */
  var MM_TO_PX = 96 / 25.4;

  var PAGE_MM = {
    width: 210,
    height: 297,
    marginTop: 8,
    marginLeft: 8,
    marginRight: 8,
    /* Donation row sits 4mm lower (6mm -> 2mm clearance). footerGap grows by
       the same 4mm so the content area above the footer is unchanged. */
    marginBottom: 2,
    footerGap: 6,
    headerGap: 0,
  };

  var LOGO_LEFT_SRC = "/mugil-logo.png";
  var LOGO_RIGHT_SRC = "/globe-logo.png";

  var FOOTER_BLOOD_SRC = "/eye-donation.png";
  var FOOTER_EYE_SRC = "/blood-donation.png";

  /* Authorised signature image (public asset, original JPG, never altered).
     SIGN_BOX must match --tip-sign-w / --tip-sign-h in the CSS. */
  var SIGNATURE_SRC = "/rajappa-sign.jpg";
  var SIGN_BOX = { w: 160, h: 100 };
  var SIGNATURE_ERROR =
    "Unable to load the digital signature. Please check the signature image or switch to manual signature mode.";

  var DEFAULT_TAGLINE = "கண்தானம் செய்வீர்! இரத்ததானம் செய்வீர்!!";

  /* =======================================================================
     COLUMN CONFIGURATION
     ======================================================================= */

  /* Used only when the host page does not send data.maxColumns. */
  var DEFAULT_MAX_COLUMNS = 6;

  var COLUMN_TYPES = [
    "text",
    "multiline",
    "number",
    "decimal",
    "date",
    "serial",
    "amount",
  ];
  var COLUMN_ALIGNS = ["left", "center", "right"];
  var COLUMN_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
  var COLUMN_KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
  var BUILTIN_COLUMN_KEYS = [
    "sno",
    "description",
    "hsn",
    "quantity",
    "rate",
    "amount",
  ];
  var MANDATORY_COLUMN_KEYS = [
    "sno",
    "description",
    "quantity",
    "rate",
    "amount",
  ];

  /* The original six printable columns (widths total 100%). */
  function defaultColumns() {
    return [
      { id: "col_sno", key: "sno", label: "SL.NO", type: "serial", width: 6, required: true, locked: true, align: "center", builtin: true },
      { id: "col_description", key: "description", label: "Description of Goods", type: "text", width: 32, required: true, locked: false, align: "left", builtin: true },
      { id: "col_hsn", key: "hsn", label: "HSN / SAC", type: "text", width: 12, required: false, locked: false, align: "center", builtin: true },
      { id: "col_quantity", key: "quantity", label: "Quantity", type: "decimal", width: 15, required: true, locked: false, align: "center", builtin: true },
      { id: "col_rate", key: "rate", label: "Rate", type: "decimal", width: 17.5, required: true, locked: false, align: "right", builtin: true },
      { id: "col_amount", key: "amount", label: "Amount Rs", type: "amount", width: 17.5, required: true, locked: true, align: "right", builtin: true },
    ];
  }

  function defaultAlignFor(type) {
    if (type === "serial" || type === "date") return "center";
    if (type === "amount" || type === "number" || type === "decimal") {
      return "right";
    }
    return "left";
  }

  /*
   * Validates a column schema. Never drops columns silently: every problem
   * is returned in errors[] and the caller decides what to do.
   * raw === undefined/null  -> original default columns (older documents).
   */
  function validateColumns(raw, maxColumns) {
    if (raw === undefined || raw === null) {
      return { columns: defaultColumns(), errors: [] };
    }

    var errors = [];

    if (!Array.isArray(raw) || !raw.length) {
      return {
        columns: [],
        errors: ["The column configuration is empty or malformed."],
      };
    }

    if (raw.length > maxColumns) {
      errors.push(
        "This document has " +
          raw.length +
          " columns but only " +
          maxColumns +
          " are allowed. Open the form, choose Manage Columns and remove optional columns."
      );
    }

    var seenIds = {};
    var seenKeys = {};
    var columns = [];

    raw.forEach(function (c, i) {
      var n = i + 1;

      if (!c || typeof c !== "object") {
        errors.push("Column " + n + " is invalid.");
        return;
      }

      var id = String(c.id == null ? "" : c.id);
      var key = String(c.key == null ? "" : c.key);
      var label = String(c.label == null ? "" : c.label).trim();
      var type = String(c.type);
      var width = Number(c.width);
      var builtin = c.builtin === true;
      var ok = true;

      if (!COLUMN_ID_RE.test(id)) {
        errors.push("Column " + n + " has an invalid id.");
        ok = false;
      } else if (seenIds[id]) {
        errors.push("Duplicate column id: " + id + ".");
        ok = false;
      }

      if (!COLUMN_KEY_RE.test(key)) {
        errors.push("Column " + n + " has an invalid field key.");
        ok = false;
      } else if (seenKeys[key]) {
        errors.push("Duplicate column field key: " + key + ".");
        ok = false;
      } else if (builtin && BUILTIN_COLUMN_KEYS.indexOf(key) === -1) {
        errors.push("Column " + n + " uses an unknown built-in key.");
        ok = false;
      } else if (!builtin && key.indexOf("custom_") !== 0) {
        errors.push("Custom column " + n + " must use a custom_ field key.");
        ok = false;
      }

      if (!label || label.length > 60) {
        errors.push("Column " + n + " needs a heading of 1-60 characters.");
        ok = false;
      }

      if (COLUMN_TYPES.indexOf(type) === -1) {
        errors.push("Column " + n + " has an unsupported data type.");
        ok = false;
      }

      if (!isFinite(width) || width <= 0 || width > 100) {
        errors.push("Column " + n + " has an invalid width.");
        ok = false;
      }

      if (!ok) return;

      seenIds[id] = true;
      seenKeys[key] = true;

      var align =
        COLUMN_ALIGNS.indexOf(c.align) !== -1
          ? c.align
          : defaultAlignFor(type);

      columns.push({
        id: id,
        key: key,
        label: label,
        type: type,
        width: width,
        required: c.required === true,
        locked: c.locked === true,
        align: align,
        builtin: builtin,
      });
    });

    MANDATORY_COLUMN_KEYS.forEach(function (k) {
      var found = columns.some(function (c) {
        return c.builtin && c.key === k;
      });
      if (!found) errors.push("Mandatory column is missing: " + k + ".");
    });

    if (columns.length && columns[0].key !== "sno") {
      errors.push("The serial number column must be first.");
    }
    if (columns.length && columns[columns.length - 1].key !== "amount") {
      errors.push("The amount column must be last.");
    }

    return { columns: columns, errors: errors };
  }

  /* Scales widths so they total exactly 100%. */
  function normalizeColumnWidths(columns) {
    var total = columns.reduce(function (sum, c) {
      return sum + c.width;
    }, 0);

    var scaled = columns.map(function (c) {
      var copy = {};
      Object.keys(c).forEach(function (k) {
        copy[k] = c[k];
      });
      copy.width = Math.round(((c.width * 100) / total) * 1000) / 1000;
      return copy;
    });

    var used = 0;
    for (var i = 0; i < scaled.length - 1; i++) used += scaled[i].width;
    scaled[scaled.length - 1].width = Math.round((100 - used) * 1000) / 1000;

    return scaled;
  }

  /* Text shown in one item cell (always inserted with textContent). */
  function cellText(col, item, idx) {
    if (col.builtin) {
      switch (col.key) {
        case "sno":
          return String(idx + 1);
        case "description":
          return String(pick(item, ["description", "name"], "—"));
        case "hsn":
          return String(pick(item, ["hsn", "hsnSac", "sac"], "—"));
        case "quantity": {
          var qty = pick(item, ["quantity", "qty"], "—");
          var unit = pick(item, ["unit"], "");
          return unit ? qty + " " + unit : String(qty);
        }
        case "rate":
          return fmtINR(pick(item, ["rate", "price", "unitRate"], 0));
        case "amount":
          return fmtINR(getItemAmount(item));
      }
    }

    var values = item && item.customValues ? item.customValues : null;
    var value = values ? values[col.id] : "";
    if (value === undefined || value === null || value === "") return "";
    if (col.type === "date") return fmtDate(value);
    return String(value);
  }

  /* ================================ HELPERS ================================ */

  /* Resolves with a fully loaded Image, rejects if it cannot be decoded. */
  function loadSignatureImage(attempt) {
    return new Promise(function (resolve, reject) {
      var img = new Image();
      var finished = false;

      var timer = setTimeout(function () {
        if (finished) return;
        finished = true;
        reject(new Error("Signature image timed out."));
      }, 8000);

      img.onload = function () {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        if (img.naturalWidth > 0 && img.naturalHeight > 0) resolve(img);
        else reject(new Error("Signature image is empty."));
      };
      img.onerror = function () {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        reject(new Error("Signature image failed to load."));
      };

      /* A retry bypasses a cached failure. */
      img.src = SIGNATURE_SRC + (attempt ? "?retry=" + attempt : "");
    });
  }

  function toNumber(v) {
    var n = Number(v);
    return isFinite(n) ? n : 0;
  }

  function fmtINR(v) {
    var n = toNumber(v);
    var parts = n.toFixed(2).split(".");
    var intPart = parts[0].replace(/^-/, "");
    var sign = n < 0 ? "-" : "";
    var lastThree = intPart.slice(-3);
    var rest = intPart.slice(0, -3);
    if (rest !== "") {
      lastThree = "," + lastThree;
      rest = rest.replace(/\B(?=(\d{2})+(?!\d))/g, ",");
    }
    return "₹ " + sign + rest + lastThree + "." + parts[1];
  }

  function fmtDate(value) {
    if (!value) return "—";
    var d = new Date(value);
    if (isNaN(d.getTime())) return String(value);
    var dd = String(d.getDate()).padStart(2, "0");
    var mm = String(d.getMonth() + 1).padStart(2, "0");
    var yyyy = d.getFullYear();
    return dd + "." + mm + "." + yyyy;
  }

  function pick(obj, keys, fallback) {
    if (fallback === undefined) fallback = "";
    if (!obj) return fallback;
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      if (obj[k] !== undefined && obj[k] !== null && obj[k] !== "") {
        return obj[k];
      }
    }
    return fallback;
  }

  function el(tag, className, html) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (html !== undefined) node.innerHTML = html;
    return node;
  }

  function escapeHtml(str) {
    return String(str == null ? "" : str).replace(/[&<>"']/g, function (c) {
      return {
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      }[c];
    });
  }

  function getItemAmount(item) {
    var amt = item && item.amount;
    if (amt !== undefined && amt !== null && amt !== "") return toNumber(amt);
    var qty = toNumber(pick(item, ["quantity", "qty"], 0));
    var rate = toNumber(pick(item, ["rate", "price", "unitRate"], 0));
    return qty * rate;
  }

  function waitForImages(container) {
    var imgs = container.querySelectorAll
      ? container.querySelectorAll("img")
      : [];
    var pending = [];
    for (var i = 0; i < imgs.length; i++) {
      pending.push(imgs[i]);
    }
    if (!pending.length) return Promise.resolve();

    return Promise.all(
      pending.map(function (img) {
        return new Promise(function (resolve) {
          if (img.complete) {
            resolve();
            return;
          }
          var settled = false;
          function settle() {
            if (settled) return;
            settled = true;
            img.removeEventListener("load", settle);
            img.removeEventListener("error", settle);
            resolve();
          }
          img.addEventListener("load", settle);
          img.addEventListener("error", settle);
          setTimeout(settle, 4000);
        });
      })
    );
  }

  /* Images AND fonts must be ready before anything is captured. */
  function waitForPdfAssets(container) {
    var tasks = [];

    if (container) tasks.push(waitForImages(container));

    if (document.fonts && document.fonts.ready) {
      tasks.push(
        document.fonts.ready.catch(function () {
          /* A font failure must not block the export. */
        })
      );
    }

    return Promise.all(tasks);
  }

  /* =======================================================================
     CSRF COOKIE READER
     ======================================================================= */

  function readCookie(name) {
    var match = document.cookie.match(
      new RegExp("(^|;\\s*)" + name + "=([^;]*)")
    );
    return match ? decodeURIComponent(match[2]) : null;
  }

  /* =======================================================================
     HTML2PDF LAZY LOADER
     ======================================================================= */

  function loadHtml2Pdf() {
    if (typeof window.html2pdf === "function") {
      return Promise.resolve(window.html2pdf);
    }

    if (html2pdfLoadingPromise) return html2pdfLoadingPromise;

    html2pdfLoadingPromise = new Promise(function (resolve, reject) {
      var script = document.createElement("script");
      script.src = HTML2PDF_CDN;
      script.async = true;

      script.onload = function () {
        if (typeof window.html2pdf === "function") {
          resolve(window.html2pdf);
        } else {
          html2pdfLoadingPromise = null;
          reject(new Error("html2pdf did not register on window."));
        }
      };

      script.onerror = function () {
        html2pdfLoadingPromise = null;
        reject(new Error("html2pdf.js failed to load."));
      };

      document.head.appendChild(script);
    });

    return html2pdfLoadingPromise;
  }

  /* =======================================================================
     PDF BUILDER
     -----------------------------------------------------------------------
     WHY THIS IS NOT JUST html2pdf().from(pagesHost)
     -----------------------------------------------------------------------
     html2pdf.js does not know the invoice is already split into explicit
     .tip-page elements. It screenshots the whole host into ONE tall canvas,
     cuts that canvas into strips of

         stripHeight = Math.floor(canvas.width * (297 / 210))   (canvas px)

     and makes one PDF page per strip. Three things in the live preview
     break that arithmetic:

       1. The preview wrapper (.tip-pages) has 24px top padding and an 18px
          gap between pages, and each page has a 1px border plus a large
          box-shadow. html2pdf clones the wrapper, so every page is pushed
          down by 24px + n*18px and the strips no longer line up with the
          pages: the footer of page 1 is cut off and spills onto page 2.
          The border and the shadow are photographed into the PDF as the
          "outer frame".
       2. A page is 1123px tall (rounded) but a strip is 2245/2 = 1122.5px,
          so the canvas is always taller than N whole strips and html2pdf
          adds one extra, nearly empty PDF page.
       3. If the preview is scrolled, html2canvas offsets html2pdf's
          position:fixed capture container by window.scrollY and captures
          the wrong region.

       4. TAMIL TEXT: html2canvas 1.4.1 (bundled in html2pdf 0.10.1) switches
          to drawing text one "grapheme" at a time whenever the element has a
          non-zero letter-spacing (see breakText / renderTextWithLetterSpacing
          in its source). Its grapheme splitter does not keep Tamil vowel
          signs attached to their consonant, so each piece is shaped alone:
          "செ" breaks into a bare vowel sign (drawn with a dotted circle) and a
          displaced consonant, and the footer tagline came out scrambled.
          The footer tagline has letter-spacing: 0.5px.
       5. html2canvas also ignores CSS object-fit, so logos/icons that rely on
          "object-fit: contain" inside a fixed box are stretched in the PDF.

     The fix is to export from a private host whose geometry matches the
     strips exactly:

       - ".tip-export-host" holds clones of the pages: no gap, no padding,
         no flex centering; border, outline, shadow and margin forced to 0
         inline; every page exactly one strip tall (1122.5px).
       - html2canvas gets an explicit width/height (794 x N * 1122.5), so
         canvas.height === N * stripHeight exactly: N pages, no remainder.
       - Text with letter-spacing that contains Tamil/Indic/Arabic/etc. is
         rebuilt in the copy as one inline <span> per grapheme cluster with
         the same spacing applied as a margin, and letter-spacing is set to 0
         on that element. html2canvas then draws each complete cluster with
         correct shaping and the spacing seen in the preview is preserved.
       - Images that use object-fit are replaced, in the copy only, by a
         same-size <div> with the equivalent background-size/position.
       - The window is scrolled to the top while capturing, then restored.
       - Safety net: surplus trailing PDF pages beyond the number of
         .tip-page elements are deleted.
     ======================================================================= */

  var PDF_RENDER_SCALE = 2;

  function getPdfPageCount(pdf) {
    if (pdf && typeof pdf.getNumberOfPages === "function") {
      return pdf.getNumberOfPages();
    }

    return pdf.internal.getNumberOfPages();
  }

  /* Scripts that need shaping (Arabic/Hebrew, Indic incl. Tamil, Thai, ...). */
  var COMPLEX_SCRIPT_RE =
    /[\u0590-\u08FF\u0900-\u0DFF\u0E00-\u0EFF\u0F00-\u0FFF\u1000-\u109F\u1780-\u17FF]/;

  function splitIntoClusters(text) {
    if (typeof Intl === "undefined" || typeof Intl.Segmenter !== "function") {
      return null;
    }

    try {
      var segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

      return Array.from(segmenter.segment(text), function (part) {
        return part.segment;
      });
    } catch (e) {
      return null;
    }
  }

  function hasOwnComplexText(element) {
    for (var node = element.firstChild; node; node = node.nextSibling) {
      if (node.nodeType === 3 && COMPLEX_SCRIPT_RE.test(node.nodeValue)) {
        return true;
      }
    }

    return false;
  }

  /*
   * Walks the live page and its clone in parallel (same structure, same
   * order). Elements with a non-zero letter-spacing that directly contain
   * complex-script text are rewritten in the clone only.
   */
  function preserveComplexScriptSpacing(liveRoot, cloneRoot) {
    var liveElements = liveRoot.querySelectorAll("*");
    var cloneElements = cloneRoot.querySelectorAll("*");

    for (var i = 0; i < liveElements.length; i++) {
      var live = liveElements[i];
      var clone = cloneElements[i];

      if (!clone) continue;

      var spacing = window.getComputedStyle(live).letterSpacing;
      var spacingPx = parseFloat(spacing);

      if (!spacing || spacing === "normal" || !spacingPx) continue;

      if (!hasOwnComplexText(live)) {
        /* Keep its spacing even if an ancestor is zeroed below. */
        clone.style.letterSpacing = spacing;
        continue;
      }

      /* html2canvas only shapes text correctly when this is exactly 0. */
      clone.style.letterSpacing = "0px";

      var textNodes = [];

      for (var n = clone.firstChild; n; n = n.nextSibling) {
        if (n.nodeType === 3) textNodes.push(n);
      }

      textNodes.forEach(function (textNode) {
        var value = textNode.nodeValue;

        if (!COMPLEX_SCRIPT_RE.test(value)) return;

        var clusters = splitIntoClusters(value);

        /* No Intl.Segmenter: keep correct shaping, drop only the spacing. */
        if (!clusters) return;

        var fragment = document.createDocumentFragment();

        clusters.forEach(function (cluster) {
          var span = document.createElement("span");

          span.textContent = cluster;
          span.style.marginRight = spacing;

          fragment.appendChild(span);
        });

        textNode.parentNode.replaceChild(fragment, textNode);
      });
    }
  }

  /*
   * html2canvas 1.4.1 ignores object-fit and stretches the image to its box.
   */
  function replaceObjectFitImages(liveRoot, cloneRoot) {
    var liveImages = liveRoot.querySelectorAll("img");
    var cloneImages = cloneRoot.querySelectorAll("img");

    Array.prototype.forEach.call(liveImages, function (liveImage, index) {
      var cloneImage = cloneImages[index];

      if (!cloneImage || !cloneImage.parentNode) return;

      var style = window.getComputedStyle(liveImage);
      var fit = style.objectFit;

      if (!fit || fit === "fill") return;

      var boxWidth = parseFloat(style.width) || 0;
      var boxHeight = parseFloat(style.height) || 0;

      var backgroundSize = "contain";

      if (fit === "cover") {
        backgroundSize = "cover";
      } else if (fit === "none") {
        backgroundSize = "auto";
      } else if (fit === "scale-down") {
        backgroundSize =
          liveImage.naturalWidth > boxWidth ||
          liveImage.naturalHeight > boxHeight
            ? "contain"
            : "auto";
      }

      var source = (liveImage.currentSrc || liveImage.src || "").replace(
        /"/g,
        "%22"
      );

      var replacement = document.createElement("div");

      replacement.setAttribute("role", "img");
      replacement.setAttribute("aria-label", liveImage.alt || "");

      replacement.style.display =
        style.display === "inline" ? "block" : style.display;
      replacement.style.boxSizing = "border-box";
      replacement.style.width = style.width;
      replacement.style.height = style.height;
      replacement.style.marginTop = style.marginTop;
      replacement.style.marginRight = style.marginRight;
      replacement.style.marginBottom = style.marginBottom;
      replacement.style.marginLeft = style.marginLeft;
      replacement.style.flexGrow = style.flexGrow;
      replacement.style.flexShrink = style.flexShrink;
      replacement.style.alignSelf = style.alignSelf;
      replacement.style.visibility = style.visibility;
      replacement.style.backgroundImage = 'url("' + source + '")';
      replacement.style.backgroundRepeat = "no-repeat";
      replacement.style.backgroundSize = backgroundSize;
      replacement.style.backgroundPosition = style.objectPosition || "50% 50%";

      cloneImage.parentNode.replaceChild(replacement, cloneImage);
    });
  }

  function buildPdfExportHost(livePages, exportWidthPx, pagePitchCssPx) {
    var host = document.createElement("div");

    host.className = "tip-export-host";

    host.style.display = "block";
    host.style.position = "static";
    host.style.width = exportWidthPx + "px";
    host.style.margin = "0";
    host.style.padding = "0";
    host.style.border = "0";
    host.style.outline = "0";
    host.style.boxShadow = "none";
    host.style.background = "#ffffff";

    livePages.forEach(function (livePage) {
      var copy = livePage.cloneNode(true);

      /* Both walk live + clone in parallel, so run them before the clone is
         modified structurally by anything else. Order matters: text first,
         images second (neither changes element indexes the other relies on,
         but each only touches its own nodes). */
      preserveComplexScriptSpacing(livePage, copy);
      replaceObjectFitImages(livePage, copy);

      copy.style.margin = "0";
      copy.style.border = "0";
      copy.style.outline = "0";
      copy.style.boxShadow = "none";
      copy.style.background = "#ffffff";
      copy.style.flex = "none";

      /* Exactly one html2pdf strip tall: N pages === N strips. */
      copy.style.height = pagePitchCssPx + "px";

      host.appendChild(copy);
    });

    return host;
  }

  function buildPdfBlob(sourceElement, filename) {
    return Promise.all([
      loadHtml2Pdf(),
      waitForPdfAssets(sourceElement),
    ]).then(function (loaded) {
      var html2pdf = loaded[0];

      if (!sourceElement) {
        throw new Error(
          "PDF generation failed: source element was not found."
        );
      }

      var livePages = Array.prototype.slice.call(
        sourceElement.querySelectorAll(".tip-page")
      );

      if (!livePages.length) {
        throw new Error("PDF generation failed: no pages were rendered.");
      }

      var pageCount = livePages.length;

      /* Reproduce html2pdf's own slicing arithmetic. */
      var exportWidthPx = Math.ceil(PAGE_MM.width * MM_TO_PX);

      var canvasWidthPx = exportWidthPx * PDF_RENDER_SCALE;

      var stripHeightPx = Math.floor(
        canvasWidthPx * (PAGE_MM.height / PAGE_MM.width)
      );

      var pagePitchCssPx = stripHeightPx / PDF_RENDER_SCALE;

      var exportHost = buildPdfExportHost(
        livePages,
        exportWidthPx,
        pagePitchCssPx
      );

      var options = {
        margin: 0,
        filename: filename || "proforma-invoice.pdf",
        image: { type: "jpeg", quality: 0.98 },
        html2canvas: {
          scale: PDF_RENDER_SCALE,
          useCORS: true,
          backgroundColor: "#ffffff",
          logging: false,

          /* Explicit capture size => canvas.height is exactly
             pageCount * stripHeightPx (no Math.ceil overshoot). */
          width: exportWidthPx,
          height: pageCount * pagePitchCssPx,

          scrollX: 0,
          scrollY: 0,
        },
        jsPDF: {
          unit: "mm",
          format: "a4",
          orientation: "portrait",
        },

        /* Pages are already explicit .tip-page elements. */
        pagebreak: { mode: [] },
      };

      var previousScrollX = window.pageXOffset || 0;
      var previousScrollY = window.pageYOffset || 0;

      window.scrollTo(0, 0);

      function restoreScroll() {
        window.scrollTo(previousScrollX, previousScrollY);
      }

      var worker = html2pdf().set(options).from(exportHost);

      return worker
        .toPdf()
        .get("pdf")
        .then(function (pdf) {
          /* Safety net: never more PDF pages than .tip-page elements. */
          while (getPdfPageCount(pdf) > pageCount) {
            pdf.deletePage(getPdfPageCount(pdf));
          }

          return worker.outputPdf("blob");
        })
        .then(
          function (blob) {
            restoreScroll();

            return blob;
          },
          function (error) {
            restoreScroll();

            throw error;
          }
        );
    });
  }

  /* =======================================================================
     CONFIRM API CALL (cookie + CSRF)
     ======================================================================= */

  function postPdfToBackend(proformaNo, pdfBlob, filename) {
    if (!proformaNo) {
      return Promise.reject(
        new Error("Cannot confirm: Proforma number is missing.")
      );
    }
    if (!pdfBlob) {
      return Promise.reject(
        new Error("Cannot confirm: PDF blob is missing.")
      );
    }

    var url = CONFIRM_URL_TEMPLATE.replace(
      "{proformaNo}",
      encodeURIComponent(proformaNo)
    );

    var formData = new FormData();
    formData.append("pdf", pdfBlob, filename || proformaNo + ".pdf");

    var csrfToken = readCookie("csrftoken");
    if (!csrfToken) {
      console.warn(
        "[ProformaInvoicePrint] CSRF token was not found in document.cookie."
      );
    }

    return fetch(url, {
      method: "POST",
      headers: csrfToken ? { "X-CSRFToken": csrfToken } : {},
      body: formData,
      credentials: "include",
    })
      .catch(function (networkError) {
        throw new Error(
          "Network error while confirming the Proforma Invoice: " +
            (networkError && networkError.message
              ? networkError.message
              : "unknown error")
        );
      })
      .then(async function (response) {
        var contentType = response.headers.get("content-type") || "";
        var body;

        if (contentType.includes("application/json")) {
          body = await response.json();
        } else {
          body = await response.text();
        }

        if (!response.ok) {
          var message = "";
          if (typeof body === "object" && body !== null) {
            message =
              body.message || body.detail || JSON.stringify(body);
          } else {
            message = body || "Server rejected the PDF upload.";
          }
          throw new Error("HTTP " + response.status + ": " + message);
        }

        return body;
      });
  }

  /* =======================================================================
     DOWNLOAD HELPER
     ======================================================================= */

  function downloadBlob(blob, filename) {
    var url = URL.createObjectURL(blob);
    var link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(function () {
      URL.revokeObjectURL(url);
    }, 4000);
  }

  /* =======================================================================
     SAVE-AS HELPERS
     ======================================================================= */

  /* Native Save As is only possible in secure, top-level contexts. */
  function canUseSaveFilePicker() {
    if (typeof window.showSaveFilePicker !== "function") return false;
    if (window.isSecureContext === false) return false;

    try {
      if (window.top !== window.self) return false;
    } catch (e) {
      return false;
    }

    return true;
  }

  /* Returns a safe "<base>.pdf" name, or "" when nothing usable remains. */
  function sanitizeFileName(input) {
    var name = String(input == null ? "" : input);

    /* eslint-disable-next-line no-control-regex */
    name = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "-");
    name = name.replace(/\.pdf\s*$/i, "");
    name = name.replace(/\s+/g, " ").trim();
    name = name.replace(/^[.\s]+|[.\s]+$/g, "");

    if (!name) return "";
    if (name.length > 120) name = name.slice(0, 120).trim();

    return name + ".pdf";
  }

  function writeBlobToHandle(handle, blob) {
    return handle.createWritable().then(function (writable) {
      return writable
        .write(blob)
        .then(function () {
          return writable.close();
        })
        .catch(function (error) {
          try {
            if (typeof writable.abort === "function") writable.abort();
          } catch (ignore) {
            /* nothing else to do */
          }
          throw error;
        });
    });
  }

  /* =======================================================================
     TOASTS (screen-only, never inside the PDF capture container)
     ======================================================================= */

  function createToastRegion() {
    var region = el("div", "tip-toast-region");
    region.setAttribute("aria-live", "polite");
    document.body.appendChild(region);

    return {
      show: function (message, kind, duration) {
        var toast = el("div", "tip-toast tip-toast--" + (kind || "info"));
        toast.setAttribute("role", kind === "error" ? "alert" : "status");
        toast.textContent = message;
        region.appendChild(toast);

        /* Force a frame so the enter transition runs. */
        window.requestAnimationFrame(function () {
          toast.classList.add("is-visible");
        });

        setTimeout(function () {
          toast.classList.remove("is-visible");
          setTimeout(function () {
            if (toast.parentNode) toast.parentNode.removeChild(toast);
          }, 250);
        }, duration || 4500);
      },
    };
  }

  /* =======================================================================
     SAVE DOCUMENT POPUP (frontend only - no network access)
     -----------------------------------------------------------------------
     opts = {
       docType, docNo, defaultName, pickerSupported,
       onSaveAs(filename, pickerPromise, ui) -> Promise<{status}>
     }
     The native picker is requested synchronously inside the "Save As"
     click handler, before any asynchronous work, so the browser still
     treats the call as user-initiated.
     ======================================================================= */

  var saveDialogOpen = false;

  function openSaveDialog(opts) {
    if (saveDialogOpen) return;
    saveDialogOpen = true;

    var previouslyFocused = document.activeElement;
    var busy = false;
    var closing = false;

    var overlay = el("div", "tip-modal-overlay");
    var modal = el("div", "tip-modal");
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    modal.setAttribute("aria-labelledby", "tip-save-title");

    /* header */
    var head = el("div", "tip-modal__head");
    var title = el("h2", "tip-modal__title");
    title.id = "tip-save-title";
    title.textContent = "Save Document";
    var closeX = el("button", "tip-modal__close");
    closeX.type = "button";
    closeX.setAttribute("aria-label", "Close");
    closeX.textContent = "\u00d7";
    head.appendChild(title);
    head.appendChild(closeX);

    /* body */
    var body = el("div", "tip-modal__body");

    function infoRow(label, value) {
      var row = el("div", "tip-modal__row");
      var l = el("span", "tip-modal__label");
      l.textContent = label;
      var v = el("span", "tip-modal__value");
      v.textContent = value;
      row.appendChild(l);
      row.appendChild(v);
      return row;
    }

    body.appendChild(infoRow("Document type", opts.docType));
    body.appendChild(infoRow("Document number", opts.docNo));

    var nameWrap = el("div", "tip-modal__field");
    var nameLabel = el("label", "tip-modal__label");
    nameLabel.setAttribute("for", "tip-save-filename");
    nameLabel.textContent = "File name";
    var nameInput = el("input", "tip-modal__input");
    nameInput.id = "tip-save-filename";
    nameInput.type = "text";
    nameInput.value = opts.defaultName;
    nameInput.maxLength = 140;
    nameInput.autocomplete = "off";
    nameInput.spellcheck = false;
    nameWrap.appendChild(nameLabel);
    nameWrap.appendChild(nameInput);
    body.appendChild(nameWrap);

    body.appendChild(infoRow("File format", "PDF (.pdf)"));

    if (!opts.pickerSupported) {
      var note = el("p", "tip-modal__note");
      note.textContent =
        "This browser (or this context) cannot open a Save As dialog from a web page. " +
        "The PDF will be downloaded using your browser\u2019s own download settings, " +
        "and the website cannot force the Save As dialog.";
      body.appendChild(note);
    }

    var errorBox = el("p", "tip-modal__error");
    errorBox.setAttribute("role", "alert");
    errorBox.hidden = true;
    body.appendChild(errorBox);

    var progress = el("div", "tip-modal__progress");
    progress.hidden = true;
    var spinner = el("span", "tip-spinner");
    spinner.setAttribute("aria-hidden", "true");
    var progressText = el("span", "tip-modal__progress-text");
    progress.appendChild(spinner);
    progress.appendChild(progressText);
    body.appendChild(progress);

    /* footer */
    var foot = el("div", "tip-modal__foot");
    var cancelBtn = el("button", "tip-btn tip-btn--ghost");
    cancelBtn.type = "button";
    cancelBtn.textContent = "Cancel";
    var saveAsBtn = el("button", "tip-btn tip-btn--primary");
    saveAsBtn.type = "button";
    saveAsBtn.textContent = opts.pickerSupported ? "Save As" : "Download PDF";
    foot.appendChild(cancelBtn);
    foot.appendChild(saveAsBtn);

    modal.appendChild(head);
    modal.appendChild(body);
    modal.appendChild(foot);
    overlay.appendChild(modal);
    document.body.appendChild(overlay);

    window.requestAnimationFrame(function () {
      overlay.classList.add("is-open");
      nameInput.focus();
      nameInput.select();
    });

    function setBusy(state, text) {
      busy = state;
      saveAsBtn.disabled = state;
      cancelBtn.disabled = state;
      closeX.disabled = state;
      nameInput.disabled = state;
      progress.hidden = !state;
      progressText.textContent = text || "";
      modal.setAttribute("aria-busy", state ? "true" : "false");
    }

    function showError(message) {
      errorBox.textContent = message;
      errorBox.hidden = !message;
    }

    function close() {
      if (closing || busy) return;
      closing = true;

      document.removeEventListener("keydown", onKeyDown, true);
      overlay.classList.remove("is-open");

      setTimeout(function () {
        if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
        saveDialogOpen = false;

        if (previouslyFocused && typeof previouslyFocused.focus === "function") {
          previouslyFocused.focus();
        }
      }, 200);
    }

    function onKeyDown(event) {
      if (event.key === "Escape") {
        event.preventDefault();
        close();
        return;
      }

      if (event.key === "Tab") {
        var focusable = Array.prototype.filter.call(
          modal.querySelectorAll("button, input"),
          function (node) {
            return !node.disabled && !node.hidden;
          }
        );

        if (!focusable.length) return;

        var first = focusable[0];
        var last = focusable[focusable.length - 1];

        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    }

    document.addEventListener("keydown", onKeyDown, true);

    cancelBtn.addEventListener("click", close);
    closeX.addEventListener("click", close);
    overlay.addEventListener("mousedown", function (event) {
      if (event.target === overlay) close();
    });

    nameInput.addEventListener("keydown", function (event) {
      if (event.key === "Enter") {
        event.preventDefault();
        saveAsBtn.click();
      }
    });

    saveAsBtn.addEventListener("click", function () {
      if (busy) return;

      var filename = sanitizeFileName(nameInput.value);
      if (!filename) {
        showError("Enter a valid file name.");
        nameInput.focus();
        return;
      }

      nameInput.value = filename;
      showError("");

      /* Request the native picker NOW, synchronously, from the click. */
      var pickerPromise = null;
      if (opts.pickerSupported) {
        try {
          pickerPromise = window.showSaveFilePicker({
            suggestedName: filename,
            types: [
              {
                description: "PDF document",
                accept: { "application/pdf": [".pdf"] },
              },
            ],
          });
        } catch (syncError) {
          pickerPromise = Promise.reject(syncError);
        }
      }

      setBusy(
        true,
        opts.pickerSupported ? "Waiting for save location\u2026" : "Generating PDF\u2026"
      );

      var ui = {
        setProgress: function (text) {
          progressText.textContent = text;
        },
      };

      Promise.resolve()
        .then(function () {
          return opts.onSaveAs(filename, pickerPromise, ui);
        })
        .then(function (result) {
          setBusy(false);

          if (result && result.status === "saved") {
            close();
          }
          /* "cancelled": the user dismissed the native dialog. Keep the
             popup open, show nothing, and do not report an error. */
        })
        .catch(function (error) {
          console.error("[ProformaInvoicePrint] Save failed:", error);
          setBusy(false);
          showError(
            "The PDF could not be saved. " +
              (error && error.message ? error.message : "Please try again.")
          );
        });
    });
  }

  /* ============================ PUBLIC ENTRY POINT ============================ */

  function generateProformaInvoicePrint(data) {
    if (!data) {
      console.error(
        "[ProformaInvoicePrint] generateProformaInvoicePrint() called without invoice data."
      );
      return;
    }
    var payload = { data: data, ts: Date.now() };
    try {
      localStorage.setItem(PAYLOAD_KEY, JSON.stringify(payload));
    } catch (e) {
      console.error(
        "[ProformaInvoicePrint] Could not stage invoice data for the print tab:",
        e
      );
      return;
    }
    var printTab = window.open("/ProformaInvoicePrint.html", "_blank");
    if (!printTab) {
      window.alert(
        "Your browser blocked the print preview pop-up. Please allow pop-ups for this site and try again."
      );
    }
  }

  if (typeof window !== "undefined") {
    window.generateProformaInvoicePrint = generateProformaInvoicePrint;
  }

  /* ============================ BOOT (print tab only) ============================ */

  function readPayload() {
    var raw;
    try {
      raw = localStorage.getItem(PAYLOAD_KEY);
    } catch (e) {
      return null;
    }
    if (!raw) return null;
    try {
      var parsed = JSON.parse(raw);
      localStorage.removeItem(PAYLOAD_KEY);
      return parsed;
    } catch (e) {
      return null;
    }
  }

  document.addEventListener("DOMContentLoaded", function () {
    var root = document.getElementById(ROOT_ID);
    if (!root) return;

    var payload = readPayload();
    if (!payload || !payload.data) {
      root.appendChild(
        el(
          "p",
          "tip-error",
          "No invoice data was found for this print preview. Please go back to the Proforma Invoice form and use " +
            'its "Preview Invoice" action again.'
        )
      );
      return;
    }

    buildDocument(root, payload.data).catch(function (err) {
      console.error("[ProformaInvoicePrint] Failed to build invoice:", err);
      root.appendChild(
        el(
          "p",
          "tip-error",
          "Something went wrong while preparing this invoice for print. Please go back and try again."
        )
      );
    });
  });

  /* ============================ BLOCK BUILDERS ============================ */

  /*
   * LOGO GEOMETRY
   * Every logo/icon sits in a fixed-size frame (size comes from the CSS
   * variables --tip-logo-box / --tip-footer-logo-box). The <img> inside gets
   * explicit pixel width/height computed from its natural aspect ratio
   * ("contain" fit, centred) by fitFrameImages(). html2canvas ignores
   * object-fit, but it does honour explicit sizes and flex centring, so the
   * live preview, the browser print and the PDF all use the same geometry.
   */
  function buildLogoFrame(src, alt, extraClass) {
    var frame = el("div", "tip-logo-frame" + (extraClass ? " " + extraClass : ""));
    var img = document.createElement("img");
    img.src = src;
    img.alt = alt;
    frame.appendChild(img);
    return frame;
  }

  function fitFrameImages(root) {
    var frames = root.querySelectorAll(".tip-logo-frame");

    Array.prototype.forEach.call(frames, function (frame) {
      var img = frame.querySelector("img");
      if (!img) return;

      var cs = window.getComputedStyle(frame);
      var boxW = parseFloat(cs.width);
      var boxH = parseFloat(cs.height);

      if (!boxW || !boxH) return;

      var nw = img.naturalWidth;
      var nh = img.naturalHeight;

      var w = boxW;
      var h = boxH;

      if (nw > 0 && nh > 0) {
        var scale = Math.min(boxW / nw, boxH / nh);
        w = Math.round(nw * scale * 100) / 100;
        h = Math.round(nh * scale * 100) / 100;
      }

      img.style.width = w + "px";
      img.style.height = h + "px";
    });
  }

  function buildHeaderNode(company) {
    var wrap = el("div", "tip-header");

    var table = el("table", "tip-header-table");
    var tbody = el("tbody");

    var row1 = el("tr");

    var leftCell1 = el("td", "tip-h-gstin");
    leftCell1.innerHTML =
      "GSTIN: " + escapeHtml(company.gstin || "33AHDPR8644K1ZX");

    var centerCell1 = el("td", "tip-h-title");
    centerCell1.textContent = "PROFORMA INVOICE";

    var rightCell1 = el("td", "tip-h-cell");
    rightCell1.innerHTML =
      "Cell: " +
      escapeHtml(company.cell1 || "98424-52887") +
      "<br/>" +
      escapeHtml(company.cell2 || "89039-52887");

    row1.appendChild(leftCell1);
    row1.appendChild(centerCell1);
    row1.appendChild(rightCell1);

    var row2 = el("tr");

    var logoLeftTd = el("td", "tip-h-logo tip-h-logo--left");
    logoLeftTd.appendChild(
      buildLogoFrame(LOGO_LEFT_SRC, "Mugil Engineering Industry")
    );

    var companyTd = el("td", "tip-h-company");
    var worksLine1 =
      company.worksLine1 ||
      "Works: 2/89. SF No 105, Thanjavur Main Road, Devarayaneri, Assoor Post, Trichy - 620 015.";
    var worksLine2 = company.worksLine2 || "";

    companyTd.innerHTML =
      '<div class="tip-company-name">' +
      escapeHtml(company.name || "MUGIL ENGINEERING INDUSTRY") +
      "</div>" +
      '<div class="tip-works-line">' +
      escapeHtml(worksLine1) +
      "</div>" +
      (worksLine2
        ? '<div class="tip-works-line">' +
          escapeHtml(worksLine2) +
          "</div>"
        : "");

    var logoRightTd = el("td", "tip-h-logo tip-h-logo--right");
    logoRightTd.appendChild(
      buildLogoFrame(LOGO_RIGHT_SRC, "Mugil Engineering Industry")
    );

    row2.appendChild(logoLeftTd);
    row2.appendChild(companyTd);
    row2.appendChild(logoRightTd);

    tbody.appendChild(row1);
    tbody.appendChild(row2);
    table.appendChild(tbody);
    wrap.appendChild(table);
    return wrap;
  }

  function buildFooterNode() {
    var wrap = el("div", "tip-footer");

    var bloodLogo = buildLogoFrame(
      FOOTER_BLOOD_SRC,
      "Blood Donation",
      "tip-footer__logo tip-footer__logo--blood"
    );

    var tagline = el("p", "tip-footer__tagline", escapeHtml(DEFAULT_TAGLINE));

    var eyeLogo = buildLogoFrame(
      FOOTER_EYE_SRC,
      "Eye Donation",
      "tip-footer__logo tip-footer__logo--eye"
    );

    wrap.appendChild(bloodLogo);
    wrap.appendChild(tagline);
    wrap.appendChild(eyeLogo);
    return wrap;
  }

  function buildMetaTableNode(formData) {
    var table = el("table", "tip-meta-table");
    var tbody = el("tbody");

    function row(leftLabel, leftVal, rightLabel, rightVal) {
      return el(
        "tr",
        "",
        "<td><strong>" +
          escapeHtml(leftLabel) +
          "</strong> " +
          escapeHtml(leftVal || "—") +
          "</td><td><strong>" +
          escapeHtml(rightLabel) +
          "</strong> " +
          escapeHtml(rightVal || "—") +
          "</td>"
      );
    }

    tbody.appendChild(
      row(
        "PROFORMA NO. :",
        formData.proformaNo,
        "REFERENCE NO :",
        formData.referenceNo
      )
    );
    tbody.appendChild(
      row(
        "DATE :",
        fmtDate(formData.date),
        "CUSTOMER PO NO :",
        formData.customerPoNo
      )
    );
    tbody.appendChild(
      row(
        "VALID UNTIL :",
        fmtDate(formData.validUntil),
        "PO DATE :",
        fmtDate(formData.poDate)
      )
    );
    tbody.appendChild(
      row(
        "PAYMENT TERMS :",
        formData.paymentTerms,
        "PLACE OF SUPPLY :",
        formData.placeOfSupply
      )
    );

    table.appendChild(tbody);
    return table;
  }

  function buildPartyBlock(party) {
    var name = pick(party, ["companyName", "company", "name"]);
    var gst = pick(party, ["gst", "gstin", "gstNumber"]);
    var address = pick(party, ["address"]);
    var html = "";
    html +=
      '<p class="tip-party-name">Name: ' + escapeHtml(name || "—") + "</p>";
    html += "<p>GSTIN: " + escapeHtml(gst || "—") + "</p>";
    html += "<p>Address: " + escapeHtml(address || "—") + "</p>";
    return html;
  }

  function buildPartyTableNode(receiver, consignee) {
    var table = el("table", "tip-party-table");
    var tbody = el("tbody");

    tbody.appendChild(
      el(
        "tr",
        "tip-party-heading",
        "<td>Details of Receiver (Billed To)</td><td>Details of Consignee (Shipped To)</td>"
      )
    );

    tbody.appendChild(
      el(
        "tr",
        "",
        "<td>" +
          buildPartyBlock(receiver) +
          "</td><td>" +
          buildPartyBlock(consignee) +
          "</td>"
      )
    );

    table.appendChild(tbody);
    return table;
  }

  /* Items table with a <colgroup> generated from the column schema. */
  function newItemsTable(columns) {
    var table = el("table", "tip-items-table");
    var colgroup = el("colgroup");

    columns.forEach(function (col) {
      var c = document.createElement("col");
      c.style.width = col.width + "%";
      colgroup.appendChild(c);
    });

    table.appendChild(colgroup);
    return table;
  }

  function buildItemsTableHeaderRow(columns) {
    var tr = el("tr");

    columns.forEach(function (col) {
      var th = document.createElement("th");
      th.textContent = col.label;
      tr.appendChild(th);
    });

    return tr;
  }

  function buildItemRow(columns, item, idx) {
    var tr = el("tr");

    columns.forEach(function (col) {
      var td = document.createElement("td");
      var classes = ["tip-cell"];

      if (col.builtin && (col.key === "rate" || col.key === "amount")) {
        classes.push("tip-nowrap");
      }
      if (col.type === "multiline") classes.push("tip-multiline");

      td.className = classes.join(" ");
      td.style.textAlign = col.align;
      td.textContent = cellText(col, item, idx);
      tr.appendChild(td);
    });

    return tr;
  }

  function buildEmptyRow(columns) {
    var tr = el("tr", "tip-empty-row");
    var td = document.createElement("td");
    td.colSpan = columns.length;
    td.textContent = "No items added";
    tr.appendChild(td);
    return tr;
  }

  /*
   * Total row. The amount column is always last, so the sub-total sits in
   * the last cell and the "Total" label sits in the cell before it. When
   * that neighbouring column is narrow, the label is merged over as many
   * preceding columns as needed (min. 10% of the table width).
   */
  function buildTotalRow(columns, subtotal) {
    var tr = el("tr", "tip-total-row");
    var amountIdx = columns.length - 1;

    var start = amountIdx - 1;
    var span = start >= 0 ? columns[start].width : 0;
    while (span < 10 && start > 0) {
      start--;
      span += columns[start].width;
    }
    if (start < 0) start = amountIdx;

    for (var i = 0; i < start; i++) {
      tr.appendChild(document.createElement("td"));
    }

    if (start < amountIdx) {
      var labelTd = document.createElement("td");
      labelTd.className = "tip-total-label";
      labelTd.colSpan = amountIdx - start;
      labelTd.textContent = "Total";
      tr.appendChild(labelTd);
    }

    var amountTd = document.createElement("td");
    amountTd.className = "tip-nowrap";
    amountTd.textContent = fmtINR(subtotal);
    tr.appendChild(amountTd);

    return tr;
  }

  function buildFillerRow(columns, heightPx) {
    var tr = el("tr", "tip-filler-row");
    var h = Math.max(0, heightPx) + "px";

    columns.forEach(function () {
      var td = document.createElement("td");
      td.style.height = h;
      tr.appendChild(td);
    });

    return tr;
  }

  function buildWordsTaxTableNode(totals, formData, columns) {
    var table = el("table", "tip-words-table");
    var colgroup = el("colgroup");

    /* Value column lines up with the Amount column; the label column with
       the column before it (never narrower than 14%). */
    var amountW = columns[columns.length - 1].width;
    var labelW = Math.max(
      columns.length > 1 ? columns[columns.length - 2].width : 14,
      14
    );
    labelW = Math.min(labelW, 70 - amountW);
    var wordsW = Math.round((100 - amountW - labelW) * 1000) / 1000;

    [wordsW, labelW, amountW].forEach(function (w, i) {
      var c = document.createElement("col");
      c.className = [
        "tip-words-column",
        "tip-tax-label-column",
        "tip-tax-value-column",
      ][i];
      c.style.width = w + "%";
      colgroup.appendChild(c);
    });
    var tbody = el("tbody");

    var wordsHtml =
      '<p class="tip-words-label">Total Amount in Words :</p>' +
      '<p class="tip-words-value">' +
      escapeHtml(totals.amountInWords || "") +
      "</p>";
    var wordsTd = el("td", "tip-words-cell", wordsHtml);
    wordsTd.rowSpan = 5;

    function taxRow(label, pct, value, isTotal) {
      var tr = el("tr", isTotal ? "tip-grand-total-row" : "");
      var pctText =
        pct !== undefined &&
        pct !== null &&
        pct !== "" &&
        toNumber(pct) > 0
          ? escapeHtml(pct + "%")
          : "";
      var labelTd = el(
        "td",
        "tip-tax-label",
        '<span class="tip-tax-label-text">' +
          escapeHtml(label) +
          '</span><span class="tip-tax-pct-text">' +
          pctText +
          "</span>"
      );
      labelTd.colSpan = 1;
      var valueTd = el("td", "tip-tax-value", fmtINR(value));
      tr.appendChild(labelTd);
      tr.appendChild(valueTd);
      return tr;
    }

    var row1 = taxRow("IGST", formData.igstPct, totals.igstAmount, false);
    row1.insertBefore(wordsTd, row1.firstChild);
    tbody.appendChild(row1);
    tbody.appendChild(
      taxRow("CGST", formData.cgstPct, totals.cgstAmount, false)
    );
    tbody.appendChild(
      taxRow("SGST", formData.sgstPct, totals.sgstAmount, false)
    );
    tbody.appendChild(taxRow("Rounded Off", "", totals.roundedOff, false));
    tbody.appendChild(taxRow("TOTAL", "", totals.grandTotal, true));

    table.appendChild(colgroup);
    table.appendChild(tbody);
    return table;
  }

  function buildBottomBlockNode(company, formData, signatureImg) {
    var table = el("table", "tip-bottom-table");
    var tbody = el("tbody");

    var enclosurePoints = (formData.enclosureText || "")
      .split("\n")
      .map(function (line) {
        return line.trim();
      })
      .filter(function (line) {
        return line.length > 0;
      });
    var enclosureText = enclosurePoints.join(" ");
    var enclosureHtml = enclosurePoints.length
      ? '<ol class="tip-encl-list">' +
        enclosurePoints
          .map(function (point) {
            return "<li>" + escapeHtml(point) + "</li>";
          })
          .join("") +
        "</ol>"
      : "";

    var panHtml =
      '<p class="tip-pan-line">Company\'s PAN : ' +
      escapeHtml(company.pan || "") +
      "</p>";
    var bankHeadingHtml =
      '<p class="tip-bottom-heading">Company\'s Bank Details</p>';
    var row1 = el("tr", "tip-bottom-row");
    row1.appendChild(el("td", "", panHtml));
    row1.appendChild(el("td", "", bankHeadingHtml));

    var leftHtml =
      '<p class="tip-bottom-heading">Declaration</p>' +
      '<p class="tip-declaration-text">' +
      escapeHtml(formData.declaration || "") +
      "</p>";

    var rightHtml =
      '<p class="tip-bank-line">Bank Name: ' +
      escapeHtml(formData.bankName || "") +
      "</p>" +
      '<p class="tip-bank-line">A/C No: ' +
      escapeHtml(formData.accountNumber || "") +
      "</p>" +
      '<p class="tip-bank-line">Branch : ' +
      escapeHtml(formData.branch || "") +
      "</p>" +
      '<p class="tip-bank-line">IFSC Code: ' +
      escapeHtml(formData.ifsc || "") +
      "</p>";
    var row2 = el("tr", "tip-bottom-row");
    row2.appendChild(el("td", "", leftHtml));
    row2.appendChild(el("td", "", rightHtml));

    var enclLeftHtml = enclosureText
      ? '<p class="tip-bottom-heading">Terms :</p>' + enclosureHtml
      : "";
    /* Signature cell: company name, a fixed 160x100 box (blank for manual
       signing, or the JPG fitted proportionally), then the label centred
       under the same box. The box is identical in both modes. */
    var sigCell = el(
      "td",
      "",
      '<p class="tip-sig-for">For ' + escapeHtml(company.name || "") + "</p>"
    );
    var sigSpace = el("div", "tip-sig-space");

    if (signatureImg) {
      var scale = Math.min(
        SIGN_BOX.w / signatureImg.naturalWidth,
        SIGN_BOX.h / signatureImg.naturalHeight
      );
      var sigImg = document.createElement("img");
      sigImg.src = signatureImg.src;
      sigImg.alt = "Authorised signature";
      sigImg.style.width =
        Math.round(signatureImg.naturalWidth * scale * 100) / 100 + "px";
      sigImg.style.height =
        Math.round(signatureImg.naturalHeight * scale * 100) / 100 + "px";
      sigSpace.appendChild(sigImg);
    }

    var sigLabel = el("p", "tip-sig-authorised");
    sigLabel.textContent = "Authorised Signature";
    sigCell.appendChild(sigSpace);
    sigCell.appendChild(sigLabel);

    var row3 = el("tr", "tip-bottom-row");
    row3.appendChild(el("td", "", enclLeftHtml));
    row3.appendChild(sigCell);

    tbody.appendChild(row1);
    tbody.appendChild(row2);
    tbody.appendChild(row3);
    table.appendChild(tbody);
    return table;
  }

  /* ============================ THE PAGINATION ENGINE ============================ */

  async function buildDocument(root, data, attempt) {
    var company = data.company || {};
    var formData = data.formData || {};
    var items = Array.isArray(data.items) ? data.items : [];
    var receiver = data.receiver || null;
    var consignee = data.consignee || null;
    var totals = data.totals || {};

    /* ---- column schema (shared with the React form) ---- */
    var maxColumns =
      Math.floor(Number(data.maxColumns)) > 0
        ? Math.floor(Number(data.maxColumns))
        : DEFAULT_MAX_COLUMNS;
    var columnCheck = validateColumns(data.columns, maxColumns);

    if (columnCheck.errors.length) {
      var errorBox = el("div", "tip-error");
      var errorTitle = el("p");
      errorTitle.textContent =
        "This Proforma Invoice cannot be previewed because its column configuration is invalid:";
      errorBox.appendChild(errorTitle);

      var errorList = el("ul", "tip-error__list");
      columnCheck.errors.forEach(function (message) {
        var li = el("li");
        li.textContent = message;
        errorList.appendChild(li);
      });
      errorBox.appendChild(errorList);
      root.appendChild(errorBox);
      return;
    }

    var columns = normalizeColumnWidths(columnCheck.columns);

    /* ---- digital signature (only when explicitly selected) ---- */
    var signatureImg = null;
    if (formData.includeDigitalSignature === true) {
      try {
        signatureImg = await loadSignatureImage(attempt);
      } catch (signatureError) {
        console.error("[ProformaInvoicePrint] Signature load failed:", signatureError);

        var failBox = el("div", "tip-error");
        var failText = el("p");
        failText.textContent = SIGNATURE_ERROR;
        var retry = el("button", "tip-btn tip-btn--primary");
        retry.type = "button";
        retry.textContent = "Retry";
        retry.addEventListener("click", function () {
          if (failBox.parentNode) failBox.parentNode.removeChild(failBox);
          buildDocument(root, data, (attempt || 0) + 1).catch(function (err) {
            console.error("[ProformaInvoicePrint] Retry failed:", err);
          });
        });
        var closeFail = el("button", "tip-btn tip-btn--ghost");
        closeFail.type = "button";
        closeFail.textContent = "Close";
        closeFail.style.marginLeft = "8px";
        closeFail.addEventListener("click", function () {
          window.close();
        });
        failBox.appendChild(failText);
        failBox.appendChild(retry);
        failBox.appendChild(closeFail);
        root.appendChild(failBox);
        return;
      }
    }

    var subtotal =
      totals.subtotal !== undefined
        ? totals.subtotal
        : items.reduce(function (sum, it) {
            return sum + getItemAmount(it);
          }, 0);

    /* ---- toolbar (screen-only) ---- */
    var toolbar = el("div", "tip-toolbar");
    var status = el("span", "tip-toolbar__status");
    status.textContent = "Proforma Invoice " + (formData.proformaNo || "");

    var retryBtn = el("button", "tip-btn tip-btn--retry");
    retryBtn.type = "button";
    retryBtn.textContent = "Retry confirmation";
    retryBtn.hidden = true;

    var saveBtn = el("button", "tip-btn tip-btn--primary");
    saveBtn.type = "button";
    saveBtn.textContent = "Save PDF";

    var printBtn = el("button", "tip-btn tip-btn--ghost");
    printBtn.type = "button";
    printBtn.textContent = "\ud83d\udda8 Print";

    var closeBtn = el("button", "tip-btn tip-btn--ghost");
    closeBtn.type = "button";
    closeBtn.textContent = "Close";
    closeBtn.addEventListener("click", function () {
      window.close();
    });

    toolbar.appendChild(status);
    toolbar.appendChild(retryBtn);
    toolbar.appendChild(saveBtn);
    toolbar.appendChild(printBtn);
    toolbar.appendChild(closeBtn);
    root.appendChild(toolbar);

    var pagesHost = el("div", "tip-pages");
    root.appendChild(pagesHost);

    /* ---- geometry (px) ---- */
    var pageWidthPx = Math.round(PAGE_MM.width * MM_TO_PX);
    var pageHeightPx = Math.round(PAGE_MM.height * MM_TO_PX);
    var marginTopPx = Math.round(PAGE_MM.marginTop * MM_TO_PX);
    var marginLeftPx = Math.round(PAGE_MM.marginLeft * MM_TO_PX);
    var marginRightPx = Math.round(PAGE_MM.marginRight * MM_TO_PX);
    var marginBottomPx = Math.round(PAGE_MM.marginBottom * MM_TO_PX);
    var footerGapPx = Math.round(PAGE_MM.footerGap * MM_TO_PX);
    var headerGapPx = Math.round(PAGE_MM.headerGap * MM_TO_PX);
    var contentWidthPx = pageWidthPx - marginLeftPx - marginRightPx;

    /* ---- measurement sandbox ---- */
    var sandbox = el("div", "tip-content");
    sandbox.style.position = "absolute";
    sandbox.style.visibility = "hidden";
    sandbox.style.pointerEvents = "none";
    sandbox.style.left = "-99999px";
    sandbox.style.top = "0";
    sandbox.style.width = contentWidthPx + "px";
    document.body.appendChild(sandbox);

    function measure(node) {
      sandbox.appendChild(node);
      var rect = node.getBoundingClientRect();
      var cs = window.getComputedStyle(node);
      var marginTop = parseFloat(cs.marginTop) || 0;
      var marginBottom = parseFloat(cs.marginBottom) || 0;
      var h = rect.height + marginTop + marginBottom;
      sandbox.removeChild(node);
      return h;
    }

    function measureItemsTable(
      headerRow,
      rows,
      includeTotalRow,
      extraFillerHeight
    ) {
      var t = newItemsTable(columns);
      var thead = el("thead");
      thead.appendChild(headerRow.cloneNode(true));
      t.appendChild(thead);
      var tbody = el("tbody");
      rows.forEach(function (r) {
        tbody.appendChild(r);
      });
      var fillerNode = null;
      if (extraFillerHeight && extraFillerHeight > 0) {
        fillerNode = buildFillerRow(columns, extraFillerHeight);
        tbody.appendChild(fillerNode);
      }
      var totalRowNode = null;
      if (includeTotalRow) {
        totalRowNode = buildTotalRow(columns, subtotal);
        tbody.appendChild(totalRowNode);
      }
      t.appendChild(tbody);
      var h = measure(t);
      rows.forEach(function (r) {
        tbody.removeChild(r);
      });
      if (fillerNode) tbody.removeChild(fillerNode);
      if (totalRowNode) tbody.removeChild(totalRowNode);
      return h;
    }

    /* ---- header/footer ---- */
    var headerNode = buildHeaderNode(company);
    var footerNode = buildFooterNode();
    sandbox.appendChild(headerNode);
    sandbox.appendChild(footerNode);
    status.textContent = "Loading invoice…";
    await waitForPdfAssets(sandbox);

    /* Explicit logo pixel sizes (needs natural sizes => after load). */
    fitFrameImages(headerNode);
    fitFrameImages(footerNode);

    var headerHeight = measure(headerNode);
    var footerHeight = measure(footerNode);

    var contentTopPx = marginTopPx + headerHeight + headerGapPx;
    var HEADER_BODY_OVERLAP_PX = 3;
    contentTopPx -= HEADER_BODY_OVERLAP_PX;
    var footerTopPx =
      pageHeightPx - marginBottomPx - footerHeight - footerGapPx;
    var availableHeightPx = footerTopPx - contentTopPx;
    if (availableHeightPx < 50) {
      availableHeightPx = Math.max(50, availableHeightPx);
    }

    /* ---- indivisible front-matter blocks ---- */
    var metaTableNode = buildMetaTableNode(formData);
    var metaTableHeight = measure(metaTableNode);

    var partyTableNode = buildPartyTableNode(receiver, consignee);
    var partyTableHeight = measure(partyTableNode);

    /* ---- items table pieces ---- */
    var tableHeaderRow = buildItemsTableHeaderRow(columns);
    var tableHeaderHeight = (function () {
      var t = newItemsTable(columns);
      var thead = el("thead");
      thead.appendChild(tableHeaderRow);
      t.appendChild(thead);
      var h = measure(t);
      thead.removeChild(tableHeaderRow);
      return h;
    })();

    var rowNodes = items.length
      ? items.map(function (item, idx) {
          return buildItemRow(columns, item, idx);
        })
      : [buildEmptyRow(columns)];
    var rowHeights = rowNodes.map(function (tr) {
      return (
        measureItemsTable(tableHeaderRow, [tr], false, 0) -
        tableHeaderHeight
      );
    });

    var totalRowHeight =
      measureItemsTable(tableHeaderRow, [], true, 0) - tableHeaderHeight;

    /* ---- after-items blocks ---- */
    var wordsTaxNode = buildWordsTaxTableNode(totals, formData, columns);
    var wordsTaxHeight = measure(wordsTaxNode);

    var bottomBlockNode = buildBottomBlockNode(
      company,
      formData,
      signatureImg
    );
    var bottomBlockHeight = measure(bottomBlockNode);

    document.body.removeChild(sandbox);

    /* ---- pagination ---- */
    var rowsTotalHeight = rowHeights.reduce(function (a, b) {
      return a + b;
    }, 0);
    var singlePageContentHeight =
      metaTableHeight +
      partyTableHeight +
      tableHeaderHeight +
      rowsTotalHeight +
      totalRowHeight +
      wordsTaxHeight +
      bottomBlockHeight;

    var pages = [[]];

    if (singlePageContentHeight <= availableHeightPx) {
      var leftover = availableHeightPx - singlePageContentHeight;

      var itemsTable = newItemsTable(columns);
      var thead = el("thead");
      thead.appendChild(tableHeaderRow);
      itemsTable.appendChild(thead);
      var tbody = el("tbody");
      rowNodes.forEach(function (r) {
        tbody.appendChild(r);
      });
      if (leftover > 0.5) {
        tbody.appendChild(buildFillerRow(columns, leftover));
      }
      tbody.appendChild(buildTotalRow(columns, subtotal));
      itemsTable.appendChild(tbody);

      pages[0].push(metaTableNode);
      pages[0].push(partyTableNode);
      pages[0].push(itemsTable);
      pages[0].push(wordsTaxNode);
      pages[0].push(bottomBlockNode);
    } else {
      var remaining = availableHeightPx;
      var curPage = pages[0];

      function placeIndivisible(node, height) {
        if (curPage.length > 0 && height > remaining) {
          pages.push([]);
          curPage = pages[pages.length - 1];
          remaining = availableHeightPx;
        }
        curPage.push(node);
        remaining -= height;
      }

      placeIndivisible(metaTableNode, metaTableHeight);
      placeIndivisible(partyTableNode, partyTableHeight);

      function openFreshTablePageIfNeeded(forceNewPage) {
        if (forceNewPage || remaining - tableHeaderHeight < 0) {
          pages.push([]);
          curPage = pages[pages.length - 1];
          remaining = availableHeightPx;
        }
        remaining -= tableHeaderHeight;
      }

      openFreshTablePageIfNeeded(false);
      var tableChunks = [];
      var curChunk = {
        pageIndex: pages.length - 1,
        rows: [],
        includeTotal: false,
      };

      rowNodes.forEach(function (tr, idx) {
        var rh = rowHeights[idx];
        if (remaining - rh < 0) {
          tableChunks.push(curChunk);
          openFreshTablePageIfNeeded(true);
          curChunk = {
            pageIndex: pages.length - 1,
            rows: [],
            includeTotal: false,
          };
        }
        curChunk.rows.push(tr);
        remaining -= rh;
      });

      if (remaining - totalRowHeight < 0) {
        tableChunks.push(curChunk);
        openFreshTablePageIfNeeded(true);
        curChunk = {
          pageIndex: pages.length - 1,
          rows: [],
          includeTotal: true,
        };
      } else {
        curChunk.includeTotal = true;
        remaining -= totalRowHeight;
      }
      tableChunks.push(curChunk);

      tableChunks.forEach(function (chunk) {
        var table = newItemsTable(columns);
        var th = el("thead");
        th.appendChild(tableHeaderRow.cloneNode(true));
        table.appendChild(th);
        var tb = el("tbody");
        chunk.rows.forEach(function (r) {
          tb.appendChild(r);
        });
        if (chunk.includeTotal) {
          tb.appendChild(buildTotalRow(columns, subtotal));
        }
        table.appendChild(tb);
        pages[chunk.pageIndex].push(table);
      });

      placeIndivisible(wordsTaxNode, wordsTaxHeight);
      placeIndivisible(bottomBlockNode, bottomBlockHeight);
    }

    /* ---- render final pages ---- */
    pages.forEach(function (pageNodes, idx) {
      var pageEl = el("div", "tip-page");
      pageEl.style.width = pageWidthPx + "px";
      pageEl.style.height = pageHeightPx + "px";

      var headerClone =
        idx === 0 ? headerNode : headerNode.cloneNode(true);
      headerClone.style.position = "absolute";
      headerClone.style.top = marginTopPx + "px";
      headerClone.style.left = marginLeftPx + "px";
      headerClone.style.width = contentWidthPx + "px";
      headerClone.style.boxSizing = "border-box";

      var headerTableEl = headerClone.querySelector
        ? headerClone.querySelector(".tip-header-table")
        : null;
      if (headerTableEl) {
        headerTableEl.style.boxSizing = "border-box";
        headerTableEl.style.minHeight =
          headerHeight + HEADER_BODY_OVERLAP_PX + "px";
      }

      var contentWrap = el("div", "tip-content");
      contentWrap.style.position = "absolute";
      contentWrap.style.top = contentTopPx + "px";
      contentWrap.style.left = marginLeftPx + "px";
      contentWrap.style.width = contentWidthPx + "px";
      contentWrap.style.boxSizing = "border-box";
      contentWrap.style.height = availableHeightPx + "px";
      contentWrap.style.overflow = "visible";
      pageNodes.forEach(function (n) {
        contentWrap.appendChild(n);
      });

      var footerClone =
        idx === pages.length - 1
          ? footerNode
          : footerNode.cloneNode(true);
      footerClone.style.position = "absolute";
      footerClone.style.left = marginLeftPx + "px";
      footerClone.style.width = contentWidthPx + "px";
      footerClone.style.boxSizing = "border-box";
      footerClone.style.bottom = marginBottomPx + "px";
      footerClone.style.height = footerHeight + "px";

      pageEl.appendChild(headerClone);
      pageEl.appendChild(contentWrap);
      pageEl.appendChild(footerClone);
      pagesHost.appendChild(pageEl);
    });

    status.textContent =
      "Proforma Invoice " +
      (formData.proformaNo || "") +
      " — " +
      pages.length +
      " page" +
      (pages.length > 1 ? "s" : "");

    /* ===================================================================
       SAVE PDF / PRINT / CONFIRM
       -------------------------------------------------------------------
       Save PDF -> popup -> native Save As -> PDF written to the chosen file
                -> (only then) the SAME blob is uploaded to the backend.
       Print    -> window.print() only. It never confirms the document.
       =================================================================== */

    var proformaNo = (formData.proformaNo || "").trim();
    var pageSummary =
      "Proforma Invoice " +
      (formData.proformaNo || "") +
      " \u2014 " +
      pages.length +
      " page" +
      (pages.length > 1 ? "s" : "");

    var pdfBusy = false;
    var confirmed = false;
    var pendingConfirmBlob = null;
    var pickerSupported = canUseSaveFilePicker();
    var toasts = createToastRegion();

    function setStatus(text) {
      status.textContent = text;
    }

    function setBusy(state) {
      pdfBusy = state;
      saveBtn.disabled = state;
      printBtn.disabled = state;
      retryBtn.disabled = state;
    }

    /* Uploads the exact blob that was saved locally. */
    function confirmOnServer(blob) {
      setBusy(true);
      retryBtn.hidden = true;
      setStatus(pageSummary + " \u2014 PDF saved locally. Confirming on server\u2026");

      return postPdfToBackend(proformaNo, blob, "MEI-" + proformaNo + ".pdf")
        .then(function () {
          confirmed = true;
          pendingConfirmBlob = null;
          setStatus(pageSummary + " \u2014 Confirmed \u2713");
          toasts.show("Proforma Invoice confirmed on the server.", "success");
        })
        .catch(function (error) {
          console.error("[ProformaInvoicePrint] Confirmation failed:", error);
          pendingConfirmBlob = blob;
          retryBtn.hidden = false;
          setStatus(
            pageSummary +
              " \u2014 Saved locally, NOT confirmed on the server"
          );
          toasts.show(
            "The PDF was saved on this device, but server confirmation failed: " +
              (error && error.message ? error.message : "Unknown error.") +
              " Use \u201cRetry confirmation\u201d.",
            "error",
            10000
          );
        })
        .then(function () {
          setBusy(false);
        });
    }

    /*
     * Runs after the user pressed Save As in the popup.
     * Resolves { status: "cancelled" } when the native dialog was dismissed,
     * { status: "saved", ... } after the file was really written.
     * Rejects (popup shows the error) when generation or writing failed -
     * in which case nothing is confirmed.
     */
    function performSave(filename, pickerPromise, ui) {
      var handle = null;
      var fellBack = false;

      var picked = pickerPromise
        ? pickerPromise.then(
            function (h) {
              handle = h;
              return true;
            },
            function (error) {
              if (error && error.name === "AbortError") return false;

              /* Picker blocked (policy, iframe, ...): use a normal download
                 and say so, rather than failing the whole save. */
              console.warn(
                "[ProformaInvoicePrint] Save picker unavailable, falling back:",
                error
              );
              fellBack = true;
              return true;
            }
          )
        : Promise.resolve(true);

      return picked.then(function (proceed) {
        if (!proceed) return { status: "cancelled" };

        ui.setProgress("Generating PDF\u2026");

        return buildPdfBlob(pagesHost, filename).then(function (blob) {
          if (handle) {
            ui.setProgress("Writing file\u2026");

            return writeBlobToHandle(handle, blob).then(function () {
              return { status: "saved", blob: blob, method: "picker" };
            });
          }

          downloadBlob(blob, filename);
          return {
            status: "saved",
            blob: blob,
            method: "download",
            fellBack: fellBack,
          };
        });
      });
    }

    saveBtn.addEventListener("click", function () {
      if (pdfBusy || saveDialogOpen) return;

      if (!proformaNo) {
        setStatus("Proforma Invoice \u2014 Save failed (missing proforma number)");
        window.alert("Cannot save the PDF: Proforma number is missing.");
        return;
      }

      openSaveDialog({
        docType: "Proforma Invoice",
        docNo: proformaNo,
        defaultName: sanitizeFileName(proformaNo) || "proforma-invoice.pdf",
        pickerSupported: pickerSupported,
        onSaveAs: function (filename, pickerPromise, ui) {
          setBusy(true);
          setStatus(pageSummary + " \u2014 Saving PDF\u2026");

          return performSave(filename, pickerPromise, ui).then(
            function (result) {
              if (result.status === "cancelled") {
                setBusy(false);
                setStatus(pageSummary);
                return result;
              }

              if (result.method === "picker") {
                toasts.show("PDF saved successfully.", "success");
              } else {
                toasts.show(
                  "PDF download started. Your browser decides where the file is stored.",
                  "success",
                  6500
                );
              }

              setBusy(false);

              if (confirmed) {
                setStatus(pageSummary + " \u2014 Confirmed \u2713 (PDF saved again)");
              } else {
                confirmOnServer(result.blob);
              }

              return result;
            },
            function (error) {
              setBusy(false);
              setStatus(pageSummary + " \u2014 Save failed");
              throw error;
            }
          );
        },
      });
    });

    retryBtn.addEventListener("click", function () {
      if (pdfBusy || confirmed || !pendingConfirmBlob) return;
      confirmOnServer(pendingConfirmBlob);
    });

    printBtn.addEventListener("click", function () {
      if (pdfBusy) return;
      window.print();
    });
  }
})();