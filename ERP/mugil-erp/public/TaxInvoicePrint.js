/* =========================================================================
   TaxInvoicePrint.js
   -------------------------------------------------------------------------
   Standalone Tax Invoice print / PDF system.

   PUBLIC API
     window.generateTaxInvoicePrint(data)

   SAVE / DOWNLOAD PDF  (confirms the invoice)
     1. "Save / Download PDF" opens the Save Document popup. No request is
        made by opening or closing it.
     2. "Save As" opens the native file picker (where supported), renders
        .tip-pages to a PDF blob via html2pdf.js and writes the file.
     3. Only after the file is written, the SAME blob is POSTed to
             /api/erp/tax-invoices/<invoiceNumber>/confirm/
     Without the File System Access API the browser downloads the file and
     the user confirms explicitly, because a download cannot be verified.

   PRINT
     "Print" opens the browser print dialog. It does not confirm.

   COLUMNS
     data.columnConfig and data.maxColumns come from the React form
     (Taxinvoiceform.jsx). Nothing about the columns is hardcoded here.

   AUTHENTICATION
     HttpOnly refresh cookie + csrftoken cookie (same as PO/Quotation/DC print).
   ========================================================================= */

(function () {
  "use strict";

  var PAYLOAD_KEY = "tip-print-payload-v1";
  var ROOT_ID = "tip-print-app-root";
  var DOCUMENT_TYPE = "Tax Invoice";

  /* =======================================================================
     PDF / CONFIRM CONFIG
     ======================================================================= */

  var CONFIRM_URL_TEMPLATE =
    "/api/erp/tax-invoices/{invoiceNumber}/confirm/";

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
    /* Donation row sits 4 mm lower (6 -> 2 mm from the page edge). footerGap
       grows by the same 4 mm so the content area above is unchanged. */
    marginBottom: 2,
    footerGap: 6,
    headerGap: 0,
  };

  var SIGNATURE_SRC = "/rajappa-sign.jpg";
  var SIGNATURE_ERROR =
    "Unable to load the digital signature. Please check the signature image or switch to manual signature mode.";
  var LOGO_LEFT_SRC = "/mugil-logo.png";
  var LOGO_RIGHT_SRC = "/globe-logo.png";

  var FOOTER_BLOOD_SRC = "/eye-donation.png";
  var FOOTER_EYE_SRC = "/blood-donation.png";

  var DEFAULT_TAGLINE = "கண்தானம் செய்வீர்! இரத்ததானம் செய்வீர்!!";

  /* ================================ HELPERS ================================ */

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

  function decodeImage(img) {
    if (typeof img.decode !== "function") return Promise.resolve();
    return img.decode().catch(function () {});
  }

  function waitForFonts() {
    return document.fonts && document.fonts.ready
      ? document.fonts.ready
      : Promise.resolve();
  }

  /*
   * "contain" fitting done in JavaScript: every logo gets explicit pixel
   * width/height/offset inside its fixed box, so the preview, the PDF clone
   * (html2canvas ignores object-fit) and print all use the same geometry.
   * The container must be attached to the document.
   */
  function fitLogos(container) {
    Array.prototype.forEach.call(
      container.querySelectorAll(".tip-logo-box"),
      function (box) {
        var img = box.querySelector("img");
        if (!img || !img.naturalWidth || !img.naturalHeight) return;

        var boxWidth = box.clientWidth;
        var boxHeight = box.clientHeight;
        var scale = Math.min(
          boxWidth / img.naturalWidth,
          boxHeight / img.naturalHeight
        );
        var width = img.naturalWidth * scale;
        var height = img.naturalHeight * scale;

        img.style.width = width.toFixed(2) + "px";
        img.style.height = height.toFixed(2) + "px";
        img.style.left = ((boxWidth - width) / 2).toFixed(2) + "px";
        img.style.top = ((boxHeight - height) / 2).toFixed(2) + "px";
      }
    );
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
            decodeImage(img).then(resolve);
            return;
          }
          var settled = false;
          function settle() {
            if (settled) return;
            settled = true;
            img.removeEventListener("load", settle);
            img.removeEventListener("error", settle);
            decodeImage(img).then(resolve);
          }
          img.addEventListener("load", settle);
          img.addEventListener("error", settle);
          setTimeout(settle, 4000);
        });
      })
    );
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
       5. html2canvas also ignores CSS object-fit. Logos therefore do not use
          it: see fitLogos(), which sets their exact size on the live page.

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

      /* Walks live + clone in parallel, so run it before other changes. */
      preserveComplexScriptSpacing(livePage, copy);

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
      waitForFonts(),
      sourceElement ? waitForImages(sourceElement) : null,
    ]).then(function (results) {
      var html2pdf = results[0];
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
        filename: filename || "tax-invoice.pdf",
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

  function postPdfToBackend(invoiceNumber, pdfBlob, filename) {
    if (!invoiceNumber) {
      return Promise.reject(
        new Error("Cannot confirm: Invoice number is missing.")
      );
    }
    if (!pdfBlob) {
      return Promise.reject(
        new Error("Cannot confirm: PDF blob is missing.")
      );
    }

    var url = CONFIRM_URL_TEMPLATE.replace(
      "{invoiceNumber}",
      encodeURIComponent(invoiceNumber)
    );

    var formData = new FormData();
    formData.append("pdf", pdfBlob, filename || invoiceNumber + ".pdf");

    var csrfToken = readCookie("csrftoken");
    if (!csrfToken) {
      console.warn(
        "[TaxInvoicePrint] CSRF token was not found in document.cookie."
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
          "Network error while confirming the Tax Invoice: " +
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
     SAVE HELPERS
     ======================================================================= */

  /* Fallback only: the BROWSER decides where an anchor download goes. */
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

  function supportsSavePicker() {
    return (
      typeof window.showSaveFilePicker === "function" &&
      window.isSecureContext === true &&
      window.self === window.top
    );
  }

  function sanitizeFilename(value) {
    var name = String(value || "")
      .replace(/\.pdf\s*$/i, "")
      .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "-")
      .replace(/^[\s.-]+|[\s.]+$/g, "")
      .slice(0, 150);
    return name ? name + ".pdf" : "";
  }

  /* Resolves only after the file has been committed to disk. */
  function writeToHandle(handle, blob) {
    return handle.createWritable().then(function (writable) {
      return writable
        .write(blob)
        .then(function () {
          return writable.close();
        })
        .catch(function (error) {
          return Promise.resolve(writable.abort())
            .catch(function () {})
            .then(function () {
              throw error;
            });
        });
    });
  }

  var toastTimer = null;
  function showToast(message, isError) {
    var toast = document.getElementById("tip-toast");
    if (!toast) return;
    clearTimeout(toastTimer);
    toast.textContent = message;
    toast.classList.toggle("tip-toast--error", !!isError);
    toast.hidden = false;
    toastTimer = setTimeout(
      function () {
        toast.hidden = true;
      },
      isError ? 8000 : 4000
    );
  }

  /* =======================================================================
     SAVE DOCUMENT POPUP 
     options.generate(): Promise<Blob>
     options.onSaved(blob, verified): called only after a save/download
     ======================================================================= */

  /* Added from script so TaxInvoicePrint.html needs no change. Appended to
     <body>, outside the page container, so it is never in the PDF capture. */
  var SAVE_DIALOG_HTML = `
<div id="tip-save-modal" class="tip-modal" data-html2canvas-ignore="true" hidden>
    <div class="tip-modal__dialog" role="dialog" aria-modal="true" aria-labelledby="tip-save-title">
      <div class="tip-modal__header">
        <h2 id="tip-save-title">Save Document</h2>
        <button type="button" id="tip-save-close" class="tip-modal__close" aria-label="Close">&times;</button>
      </div>
      <div class="tip-modal__body">
        <dl class="tip-modal__facts">
          <dt>Document type</dt>
          <dd id="tip-save-doctype"></dd>
          <dt>Document number</dt>
          <dd id="tip-save-docnumber"></dd>
        </dl>
        <label class="tip-modal__label" for="tip-save-filename">Filename</label>
        <input type="text" id="tip-save-filename" class="tip-modal__input" autocomplete="off" spellcheck="false" />
        <p class="tip-modal__format">File format: PDF (.pdf)</p>
        <p id="tip-save-note" class="tip-modal__note" hidden></p>
        <p id="tip-save-error" class="tip-modal__error" role="alert" hidden></p>
        <div id="tip-save-progress" class="tip-modal__progress" role="status" hidden>
          <span class="tip-spinner" aria-hidden="true"></span>
          <span>Preparing your PDF&hellip;</span>
        </div>
      </div>
      <div class="tip-modal__footer">
        <button type="button" id="tip-save-cancel" class="tip-btn tip-btn--ghost">Cancel</button>
        <button type="button" id="tip-save-confirm" class="tip-btn tip-btn--primary">Save As</button>
      </div>
    </div>
  </div>
  <div id="tip-toast" class="tip-toast" role="status" aria-live="polite" data-html2canvas-ignore="true" hidden></div>
`;

  function createSaveDialog(options) {
    if (!document.getElementById("tip-save-modal")) {
      document.body.insertAdjacentHTML("beforeend", SAVE_DIALOG_HTML);
    }

    function byId(id) {
      return document.getElementById(id);
    }

    var modal = byId("tip-save-modal");
    var input = byId("tip-save-filename");
    var confirmBtn = byId("tip-save-confirm");
    var cancelBtn = byId("tip-save-cancel");
    var closeBtn = byId("tip-save-close");
    var note = byId("tip-save-note");
    var errorBox = byId("tip-save-error");
    var progress = byId("tip-save-progress");

    var busy = false;
    var isOpen = false;
    var hideTimer = null;
    var returnFocus = null;
    var usePicker = supportsSavePicker();

    byId("tip-save-doctype").textContent = options.documentType;
    byId("tip-save-docnumber").textContent = options.documentNumber;

    function setError(message) {
      errorBox.textContent = message || "";
      errorBox.hidden = !message;
    }

    function setBusy(value) {
      busy = value;
      confirmBtn.disabled = value;
      cancelBtn.disabled = value;
      closeBtn.disabled = value;
      input.disabled = value;
      progress.hidden = !value;
    }

    function renderMode() {
      confirmBtn.textContent = usePicker ? "Save As" : "Download PDF";
      note.hidden = usePicker;
      note.textContent = usePicker
        ? ""
        : "This browser or page cannot open a Save As window. The PDF will be " +
          "downloaded, and your browser's settings decide where it goes (turn on " +
          '"Ask where to save each file" there if you want to choose).';
    }

    function open() {
      if (isOpen) return;
      isOpen = true;
      returnFocus = document.activeElement;
      clearTimeout(hideTimer);
      usePicker = supportsSavePicker();
      setError("");
      setBusy(false);
      renderMode();
      input.value = sanitizeFilename(options.documentNumber) || "document.pdf";
      modal.hidden = false;
      void modal.offsetWidth; /* restart the opening transition */
      modal.classList.add("is-open");
      input.focus();
      input.setSelectionRange(0, input.value.length - 4);
    }

    function close() {
      if (!isOpen || busy) return;
      isOpen = false;
      modal.classList.remove("is-open");
      hideTimer = setTimeout(function () {
        modal.hidden = true;
      }, 200);
      if (returnFocus && returnFocus.focus) returnFocus.focus();
    }

    function finish(blob, verified) {
      setBusy(false);
      close();
      options.onSaved(blob, verified);
    }

    function fail(error, message) {
      console.error("[TaxInvoicePrint] Save failed:", error);
      setBusy(false);
      setError(
        message + (error && error.message ? " (" + error.message + ")" : "")
      );
    }

    function saveWithPicker(filename) {
      var picked;

      /* Must run synchronously inside the click, before PDF generation. A
         new picker every time: no file handle is ever kept. */
      try {
        picked = window.showSaveFilePicker({
          suggestedName: filename,
          types: [
            {
              description: "PDF document",
              accept: { "application/pdf": [".pdf"] },
            },
          ],
          excludeAcceptAllOption: true,
        });
      } catch (error) {
        picked = Promise.reject(error);
      }

      setBusy(true);

      picked.then(
        function (handle) {
          options
            .generate()
            .then(function (blob) {
              return writeToHandle(handle, blob).then(function () {
                finish(blob, true);
              });
            })
            .catch(function (error) {
              fail(
                error,
                "The PDF was not saved and the invoice was not confirmed. If an empty file was created, delete it and try again."
              );
            });
        },
        function (error) {
          setBusy(false);
          if (error && error.name === "AbortError") return; /* user cancelled */
          if (
            error &&
            (error.name === "SecurityError" || error.name === "NotAllowedError")
          ) {
            usePicker = false;
            renderMode();
            return;
          }
          fail(error, "The Save As window could not be opened.");
        }
      );
    }

    function saveWithDownload(filename) {
      setBusy(true);
      options
        .generate()
        .then(function (blob) {
          downloadBlob(blob, filename);
          finish(blob, false);
        })
        .catch(function (error) {
          fail(error, "The PDF could not be generated.");
        });
    }

    function submit() {
      if (busy || !isOpen) return;
      setError("");
      var filename = sanitizeFilename(input.value);
      if (!filename) {
        setError("Enter a filename.");
        input.focus();
        return;
      }
      input.value = filename;
      if (usePicker) saveWithPicker(filename);
      else saveWithDownload(filename);
    }

    confirmBtn.addEventListener("click", submit);
    cancelBtn.addEventListener("click", close);
    closeBtn.addEventListener("click", close);
    modal.addEventListener("click", function (event) {
      if (event.target === modal) close();
    });
    input.addEventListener("keydown", function (event) {
      if (event.key === "Enter") {
        event.preventDefault();
        submit();
      }
    });
    document.addEventListener("keydown", function (event) {
      if (!isOpen) return;
      if (event.key === "Escape") {
        event.preventDefault();
        close();
        return;
      }
      if (event.key !== "Tab") return;

      var focusable = [closeBtn, input, cancelBtn, confirmBtn].filter(
        function (node) {
          return !node.disabled;
        }
      );
      if (!focusable.length) return;
      var index = focusable.indexOf(document.activeElement);
      var step = event.shiftKey ? -1 : 1;
      event.preventDefault();
      focusable[
        (index + step + focusable.length) % focusable.length
      ].focus();
    });

    return { open: open };
  }

  /* ============================ PUBLIC ENTRY POINT ============================ */

  function generateTaxInvoicePrint(data) {
    if (!data) {
      console.error(
        "[TaxInvoicePrint] generateTaxInvoicePrint() called without invoice data."
      );
      return;
    }
    var payload = { data: data, ts: Date.now() };
    try {
      localStorage.setItem(PAYLOAD_KEY, JSON.stringify(payload));
    } catch (e) {
      console.error(
        "[TaxInvoicePrint] Could not stage invoice data for the print tab:",
        e
      );
      return;
    }
    var printTab = window.open("/TaxInvoicePrint.html", "_blank");
    if (!printTab) {
      window.alert(
        "Your browser blocked the print preview pop-up. Please allow pop-ups for this site and try again."
      );
    }
  }

  if (typeof window !== "undefined") {
    window.generateTaxInvoicePrint = generateTaxInvoicePrint;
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
          "No invoice data was found for this print preview. Please go back to the Tax Invoice form and use " +
            'its "Preview Invoice" action again.'
        )
      );
      return;
    }

    /* The payload stays in memory so "Retry" can rebuild without the form. */
    function run() {
      root.innerHTML = "";
      buildDocument(root, payload.data).catch(function (err) {
        console.error("[TaxInvoicePrint] Failed to build invoice:", err);
        root.innerHTML = "";
        var message = el("p", "tip-error");
        message.textContent =
          (err && err.userMessage) ||
          "Something went wrong while preparing this invoice for print. Please go back and try again.";
        root.appendChild(message);

        if (err && err.retryable) {
          var retry = el("button", "tip-btn tip-btn--primary", "Retry");
          retry.type = "button";
          retry.addEventListener("click", run);
          var back = el("button", "tip-btn tip-btn--ghost", "Close");
          back.type = "button";
          back.addEventListener("click", function () {
            window.close();
          });
          var actions = el("div", "tip-error-actions");
          actions.appendChild(retry);
          actions.appendChild(back);
          message.appendChild(actions);
        }
      });
    }
    run();
  });

  /* ============================ BLOCK BUILDERS ============================ */

  function signatureError() {
    var error = new Error("Signature image failed to load.");
    error.userMessage = SIGNATURE_ERROR;
    error.retryable = true;
    return error;
  }

  function loadSignatureImage() {
    return new Promise(function (resolve, reject) {
      var img = new Image();
      var timer = setTimeout(fail, 10000);
      function fail() {
        clearTimeout(timer);
        reject(signatureError());
      }
      img.onload = function () {
        clearTimeout(timer);
        if (img.naturalWidth > 0) resolve();
        else fail();
      };
      img.onerror = fail;
      img.src = SIGNATURE_SRC;
    });
  }

  function logoBoxHtml(modifier, src, alt) {
    return (
      '<div class="tip-logo-box ' + modifier + '"><img src="' + src +
      '" alt="' + alt + '" /></div>'
    );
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
    centerCell1.textContent = "INVOICE";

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
    logoLeftTd.innerHTML = logoBoxHtml(
      "tip-logo-box--header",
      LOGO_LEFT_SRC,
      "Logo"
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
    logoRightTd.innerHTML = logoBoxHtml(
      "tip-logo-box--header",
      LOGO_RIGHT_SRC,
      "Logo"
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

    /* Image order is unchanged from the original footer. */
    wrap.innerHTML =
      logoBoxHtml("tip-logo-box--footer", FOOTER_BLOOD_SRC, "Blood Donation") +
      '<p class="tip-footer__tagline">' +
      escapeHtml(DEFAULT_TAGLINE) +
      "</p>" +
      logoBoxHtml("tip-logo-box--footer", FOOTER_EYE_SRC, "Eye Donation");
    return wrap;
  }

  function buildMetaTableNode(formData, placeOfSupply) {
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
        "Invoice No :",
        formData.invoiceNumber,
        "Vehicle No:",
        formData.vehicleNumber
      )
    );
    tbody.appendChild(
      row(
        "Date of Invoice:",
        fmtDate(formData.invoiceDate),
        "Mode of Transport:",
        formData.modeOfTransport
      )
    );
    tbody.appendChild(
      row(
        "Date of Supply:",
        fmtDate(formData.dateOfSupply),
        "Reverse Charge (Y/N):",
        formData.reverseCharge
      )
    );
    tbody.appendChild(
      row(
        "Place of Supply:",
        placeOfSupply && placeOfSupply.state,
        "Name & Code of State :",
        placeOfSupply && placeOfSupply.state
          ? placeOfSupply.state +
              " & " +
              (placeOfSupply.stateNameCode || "")
          : placeOfSupply && placeOfSupply.stateNameCode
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

  /* ---------------------- dynamic items table ---------------------- */

  var COLUMN_TYPES = ["text", "multiline", "number", "decimal", "date"];
  var ALIGNMENTS = ["default", "left", "center", "right"];

  /* Returns the ordered columns, or throws with a message for the user.
     Never drops columns to make an invalid configuration fit. */
  function resolveColumns(data) {
    var list = data.columnConfig;
    var max = Number(data.maxColumns);

    function invalid(message) {
      var error = new Error(message);
      error.userMessage = message;
      throw error;
    }

    if (!Array.isArray(list) || !list.length || !max) {
      invalid(
        "The column configuration is missing. Go back to the form and preview the invoice again."
      );
    }
    if (list.length > max) {
      invalid(
        "Maximum " + max + " columns are allowed for this document. Remove an existing optional column before adding a new column."
      );
    }

    var seen = Object.create(null);
    var total = 0;
    list.forEach(function (column) {
      var valid =
        column &&
        /^[A-Za-z0-9_]{1,64}$/.test(column.key) &&
        /^[A-Za-z0-9_]{1,64}$/.test(column.id) &&
        !seen["k:" + column.key] &&
        !seen["i:" + column.id] &&
        COLUMN_TYPES.indexOf(column.type) !== -1 &&
        ALIGNMENTS.indexOf(column.align) !== -1 &&
        Number(column.width) > 0;
      if (!valid) invalid("The column configuration is invalid.");
      seen["k:" + column.key] = seen["i:" + column.id] = true;
      total += Number(column.width);
    });
    if (Math.abs(total - 100) > 0.05) {
      invalid("Column widths must total 100%.");
    }
    if (!seen["k:amount"]) invalid("The Amount column is missing.");

    return list.slice().sort(function (a, b) {
      return (a.order || 0) - (b.order || 0);
    });
  }

  function columnClassName(column) {
    return (
      "tip-col-" + (column.custom ? "custom" : column.key) +
      " tip-type-" + column.type +
      " tip-align-" + (column.align === "default" ? "left" : column.align)
    );
  }

  function makeCell(tag, className, text) {
    var cell = document.createElement(tag);
    cell.className = className;
    cell.textContent = text;
    return cell;
  }

  function createItemsTable(columns) {
    var table = el("table", "tip-items-table");
    var colgroup = el("colgroup");
    columns.forEach(function (column) {
      var col = document.createElement("col");
      col.style.width = Number(column.width) + "%";
      colgroup.appendChild(col);
    });
    table.appendChild(colgroup);
    return table;
  }

  function buildItemsTableHeaderRow(columns) {
    var tr = el("tr");
    columns.forEach(function (column) {
      var className = "tip-col-" + (column.custom ? "custom" : column.key);
      if (column.align !== "default") className += " tip-align-" + column.align;
      tr.appendChild(makeCell("th", className, column.label));
    });
    return tr;
  }

  function itemCellText(item, column, idx) {
    if (column.custom) {
      var value = item.customFields ? item.customFields[column.key] : "";
      if (value === undefined || value === null || value === "") return "—";
      if (column.type === "date") {
        var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
        if (m) return m[3] + "." + m[2] + "." + m[1];
      }
      return String(value);
    }

    switch (column.key) {
      case "sno":
        return String(idx + 1);
      case "description":
        return String(pick(item, ["description", "name"], "—"));
      case "hsn":
        return String(pick(item, ["hsn", "hsnSac", "sac"], "—"));
      case "quantity": {
        var qty = pick(item, ["quantity", "qty"], "—");
        var unit = pick(item, ["unit"], "");
        return String(unit ? qty + " " + unit : qty);
      }
      case "rate":
        return fmtINR(pick(item, ["rate", "price", "unitRate"], 0));
      case "amount":
        return fmtINR(getItemAmount(item));
      default:
        return "—";
    }
  }

  function buildItemRow(columns, texts) {
    var tr = el("tr");
    columns.forEach(function (column, i) {
      tr.appendChild(makeCell("td", columnClassName(column), texts[i]));
    });
    return tr;
  }

  function buildEmptyRow(columns) {
    var tr = el("tr", "tip-empty-row", "<td>No items added</td>");
    tr.firstChild.colSpan = columns.length;
    return tr;
  }

  function buildTotalRow(columns, subtotal) {
    var amountIndex = 0;
    columns.forEach(function (column, i) {
      if (column.key === "amount") amountIndex = i;
    });
    var labelIndex = amountIndex >= 2 ? amountIndex - 1 : amountIndex + 1;

    var tr = el("tr", "tip-total-row");
    columns.forEach(function (column, i) {
      var text = "";
      if (i === amountIndex) text = fmtINR(subtotal);
      else if (i === labelIndex) text = "Total";
      tr.appendChild(makeCell("td", columnClassName(column), text));
    });
    return tr;
  }

  function buildFillerRow(columns, heightPx) {
    var tr = el("tr", "tip-filler-row");
    var h = Math.max(0, heightPx) + "px";
    columns.forEach(function (column) {
      var td = makeCell("td", columnClassName(column), "");
      td.style.height = h;
      tr.appendChild(td);
    });
    return tr;
  }

  /* Words, whitespace and (for very long words) whole grapheme clusters. */
  function tokenize(text) {
    var tokens = [];
    text.split(/(\s+)/).forEach(function (part) {
      if (!part) return;
      if (part.length <= 30) tokens.push(part);
      else Array.prototype.push.apply(tokens, splitIntoClusters(part) || Array.from(part));
    });
    return tokens;
  }

  /* A row taller than a whole page is continued over several rows so that
     nothing is clipped. fits(texts) measures a candidate row. */
  function splitTallRow(columns, texts, fits) {
    var splittable = columns.map(function (column) {
      return column.key === "description" || column.key === "hsn" ||
        (column.custom && (column.type === "text" || column.type === "multiline"));
    });
    var tokens = texts.map(function (text, i) {
      return splittable[i] ? tokenize(text) : [];
    });
    var parts = [];
    var first = true;

    function candidate(count) {
      return columns.map(function (column, i) {
        if (splittable[i]) return tokens[i].slice(0, count).join("");
        return first ? texts[i] : "";
      });
    }

    function longest() {
      return Math.max.apply(null, tokens.map(function (t) { return t.length; }));
    }

    do {
      var low = 1;
      var high = Math.max(1, longest());
      while (low < high) {
        var mid = Math.ceil((low + high) / 2);
        if (fits(candidate(mid))) low = mid;
        else high = mid - 1;
      }
      parts.push(candidate(low));
      tokens = tokens.map(function (t) { return t.slice(low); });
      first = false;
    } while (longest() > 0);

    return parts;
  }

  /* Tax columns line up with Rate/Amount when those are the last columns. */
  function summaryWidths(columns) {
    var last = columns[columns.length - 1];
    var previous = columns[columns.length - 2];
    var value = 17.5;
    var label = 17.5;
    if (last && last.key === "amount") {
      value = Number(last.width);
      if (previous && previous.width >= 15 && previous.width <= 30) {
        label = Number(previous.width);
      }
    }
    return [100 - label - value, label, value];
  }

  function buildWordsTaxTableNode(totals, formData, widths) {
    var table = el("table", "tip-words-table");
    var colgroup = el("colgroup");
    colgroup.innerHTML =
      '<col class="tip-words-column" />' +
      '<col class="tip-tax-label-column" />' +
      '<col class="tip-tax-value-column" />';
    widths.forEach(function (width, i) {
      colgroup.children[i].style.width = width + "%";
    });
    var tbody = el("tbody");

    var wordsHtml =
      '<p class="tip-words-label">Total Invoice Amount ( in Words ):</p>' +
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

  function buildBottomBlockNode(company, formData) {
    var table = el("table", "tip-bottom-table");
    var tbody = el("tbody");

    var enclosureLabels = Object.keys(formData.enclosures || {}).filter(
      function (k) {
        return formData.enclosures[k];
      }
    );
    var enclosureHtml = enclosureLabels.length
      ? '<ol class="tip-encl-list">' +
        enclosureLabels
          .map(function (label) {
            return "<li>" + escapeHtml(label) + "</li>";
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

    var enclLeftHtml = enclosureLabels.length
      ? '<p class="tip-bottom-heading">Encl :</p>' + enclosureHtml
      : "";
    var sigRightHtml =
      '<p class="tip-sig-for">For ' +
      escapeHtml(company.name || "") +
      "</p>" +
      '<div class="tip-sig-space">' +
      (formData.includeDigitalSignature === true
        ? logoBoxHtml(
            "tip-logo-box--signature",
            SIGNATURE_SRC,
            "Authorised signature"
          )
        : "") +
      "</div>" +
      '<p class="tip-sig-authorised">Authorised Signature</p>';
    var row3 = el("tr", "tip-bottom-row");
    row3.appendChild(el("td", "", enclLeftHtml));
    row3.appendChild(el("td", "", sigRightHtml));

    tbody.appendChild(row1);
    tbody.appendChild(row2);
    tbody.appendChild(row3);
    table.appendChild(tbody);
    return table;
  }

  /* ============================ THE PAGINATION ENGINE ============================ */

  async function buildDocument(root, data) {
    var company = data.company || {};
    var formData = data.formData || {};
    var items = Array.isArray(data.items) ? data.items : [];
    var receiver = data.receiver || null;
    var consignee = data.consignee || null;
    var placeOfSupply = data.placeOfSupply || {};
    var totals = data.totals || {};
    var columns = resolveColumns(data);

    /* Digital signature: the image must load BEFORE anything is measured or
       rendered. Manual mode never touches the image. */
    var useDigitalSignature = formData.includeDigitalSignature === true;
    if (useDigitalSignature) await loadSignatureImage();

    var subtotal =
      totals.subtotal !== undefined
        ? totals.subtotal
        : items.reduce(function (sum, it) {
            return sum + getItemAmount(it);
          }, 0);

    /* ---- toolbar (screen-only) ---- */
    var toolbar = el("div", "tip-toolbar");
    var status = el(
      "span",
      "tip-toolbar__status",
      "Tax Invoice " + escapeHtml(formData.invoiceNumber || "")
    );
    var confirmBtn = el("button", "tip-btn tip-btn--save", "Retry Confirmation");
    confirmBtn.type = "button";
    confirmBtn.hidden = true;

    var saveBtn = el("button", "tip-btn tip-btn--primary", "Save / Download PDF");
    saveBtn.type = "button";
    saveBtn.disabled = true;

    var printBtn = el("button", "tip-btn tip-btn--save", "🖨 Print");
    printBtn.type = "button";
    printBtn.disabled = true;

    var closeBtn = el("button", "tip-btn tip-btn--ghost", "Close");
    closeBtn.type = "button";
    closeBtn.addEventListener("click", function () {
      window.close();
    });

    toolbar.appendChild(status);
    toolbar.appendChild(confirmBtn);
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
      var t = createItemsTable(columns);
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

    /* ---- header / footer ---- */
    var headerNode = buildHeaderNode(company);
    var footerNode = buildFooterNode();
    sandbox.appendChild(headerNode);
    sandbox.appendChild(footerNode);
    status.textContent = "Loading invoice…";
    await Promise.all([
      waitForImages(headerNode),
      waitForImages(footerNode),
      waitForFonts(),
    ]);
    fitLogos(sandbox);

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
    var metaTableNode = buildMetaTableNode(formData, placeOfSupply);
    var metaTableHeight = measure(metaTableNode);

    var partyTableNode = buildPartyTableNode(receiver, consignee);
    var partyTableHeight = measure(partyTableNode);

    /* ---- items table pieces ---- */
    var tableHeaderRow = buildItemsTableHeaderRow(columns);
    var tableHeaderHeight = (function () {
      var t = createItemsTable(columns);
      var thead = el("thead");
      thead.appendChild(tableHeaderRow);
      t.appendChild(thead);
      var h = measure(t);
      thead.removeChild(tableHeaderRow);
      return h;
    })();

    /* Height a row ADDS to the table. Measuring a lone row would miss its
       bottom border (the last row has none) and overfill long pages. */
    function rowHeightOf(tr) {
      return (
        measureItemsTable(tableHeaderRow, [tr, tr.cloneNode(true)], false, 0) -
        measureItemsTable(tableHeaderRow, [tr], false, 0)
      );
    }

    var maxRowHeight = availableHeightPx - tableHeaderHeight - 4;
    var rowNodes = [];
    var rowHeights = [];

    function addMeasuredRow(tr) {
      rowNodes.push(tr);
      rowHeights.push(rowHeightOf(tr));
    }

    items.forEach(function (item, idx) {
      var texts = columns.map(function (column) {
        return itemCellText(item, column, idx);
      });
      var tr = buildItemRow(columns, texts);
      if (rowHeightOf(tr) <= maxRowHeight) {
        addMeasuredRow(tr);
        return;
      }
      splitTallRow(columns, texts, function (candidate) {
        return rowHeightOf(buildItemRow(columns, candidate)) <= maxRowHeight;
      }).forEach(function (part) {
        addMeasuredRow(buildItemRow(columns, part));
      });
    });
    if (!items.length) addMeasuredRow(buildEmptyRow(columns));

    var totalRowHeight =
      measureItemsTable(tableHeaderRow, [], true, 0) - tableHeaderHeight;

    /* ---- after-items blocks ---- */
    var wordsTaxNode = buildWordsTaxTableNode(
      totals,
      formData,
      summaryWidths(columns)
    );
    var wordsTaxHeight = measure(wordsTaxNode);

    var bottomBlockNode = buildBottomBlockNode(company, formData);
    if (useDigitalSignature) {
      /* Same explicit-size approach as the logos (naturalWidth/Height). */
      sandbox.appendChild(bottomBlockNode);
      await waitForImages(bottomBlockNode);
      var signatureImg = bottomBlockNode.querySelector(".tip-logo-box--signature img");
      if (!signatureImg || !signatureImg.naturalWidth) {
        document.body.removeChild(sandbox);
        throw signatureError();
      }
      fitLogos(sandbox);
    }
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

      var itemsTable = createItemsTable(columns);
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
          /* Never emit a header-only table. */
          if (curChunk.rows.length) tableChunks.push(curChunk);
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
        var table = createItemsTable(columns);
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
      "Tax Invoice " +
      (formData.invoiceNumber || "") +
      " — " +
      pages.length +
      " page" +
      (pages.length > 1 ? "s" : "");

    /* ===================================================================
       SAVE, CONFIRM AND PRINT
       =================================================================== */

    var invoiceNumber = String(formData.invoiceNumber || "").trim();
    var pageSummary = status.textContent;
    var savedBlob = null;
    var confirming = false;
    var confirmed = false;

    function setStatus(text) {
      status.textContent = pageSummary + (text ? " — " + text : "");
    }

    function confirmOnServer() {
      if (confirming || confirmed || !savedBlob) return;
      confirming = true;
      confirmBtn.disabled = true;
      saveBtn.disabled = true;
      setStatus("PDF saved locally. Confirming on server…");

      /* The same blob that was saved, with the original upload filename. */
      postPdfToBackend(invoiceNumber, savedBlob, "MEI-" + invoiceNumber + ".pdf")
        .then(function () {
          confirmed = true;
          savedBlob = null;
          confirmBtn.hidden = true;
          setStatus("Confirmed ✓");
          showToast("Invoice confirmed on the server.");
        })
        .catch(function (error) {
          console.error("[TaxInvoicePrint] Confirm failed:", error);
          confirmBtn.textContent = "Retry Confirmation";
          confirmBtn.hidden = false;
          setStatus("PDF saved locally, NOT confirmed on server");
          showToast(
            "Your PDF is saved, but server confirmation failed. Use Retry Confirmation. " +
              (error && error.message ? error.message : ""),
            true
          );
        })
        .then(function () {
          confirming = false;
          confirmBtn.disabled = false;
          saveBtn.disabled = false;
        });
    }

    var saveDialog = createSaveDialog({
      documentType: DOCUMENT_TYPE,
      documentNumber: invoiceNumber,
      generate: function () {
        return buildPdfBlob(pagesHost, "MEI-" + invoiceNumber + ".pdf");
      },
      onSaved: function (blob, verified) {
        if (confirmed) {
          showToast(verified ? "PDF saved successfully." : "Download started.");
          return;
        }
        savedBlob = blob;
        if (verified) {
          showToast("PDF saved successfully.");
          confirmOnServer();
          return;
        }
        /* A browser download cannot be verified: let the user confirm. */
        confirmBtn.textContent = "Confirm Invoice";
        confirmBtn.hidden = false;
        setStatus("Download started. Check the file, then click Confirm Invoice");
        showToast("Download started. Check your browser's downloads.");
      },
    });

    saveBtn.addEventListener("click", function () {
      if (confirming) return;
      if (!invoiceNumber) {
        showToast("Cannot save the PDF: Invoice number is missing.", true);
        return;
      }
      saveDialog.open();
    });

    confirmBtn.addEventListener("click", confirmOnServer);

    printBtn.addEventListener("click", function () {
      Promise.all([waitForFonts(), waitForImages(pagesHost)]).then(function () {
        window.print();
      });
    });

    window.addEventListener("beforeunload", function (event) {
      if (!confirming) return;
      event.preventDefault();
      event.returnValue = "";
    });

    saveBtn.disabled = false;
    printBtn.disabled = false;
  }
})();