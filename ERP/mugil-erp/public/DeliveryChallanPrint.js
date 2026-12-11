/* =========================================================================
   DeliveryChallanPrint.js
   -------------------------------------------------------------------------
   Standalone Delivery Challan print / PDF system.

   Keeps the existing single-sheet .dc-sheet layout + dc-filler-row sizing.
   Upgraded in this version:
     - the item table is generated from a column configuration shared with
       the React form (dynamic <colgroup>, headers, rows, filler row);
     - Save opens a "Save Document" popup, then the native Save As picker
       (File System Access API) with a clearly worded fallback;
     - Print opens the browser print dialog (it no longer downloads);
     - header / footer images are sized from their natural aspect ratio so
       preview, PDF and print show identical logo geometry.

   PUBLIC API
   -------------------------------------------------------------------------
     window.generateDeliveryChallanPrint(data)

   PDF SAVE + STATUS CONFIRM
   -------------------------------------------------------------------------
     Save / Download PDF  ->  popup  ->  Save As  ->  PDF written locally
     ->  the SAME blob is POSTed to
           /api/erp/delivery-challans/<dcNumber>/confirm/
     which stores it under MEDIA/delivery_challans/ and flips the DC status
     from DRAFT/PREVIEWED to CONFIRMED. Opening or cancelling the popup, or
     cancelling the Save As dialog, never calls the backend.

   AUTHENTICATION
   -------------------------------------------------------------------------
     HttpOnly refresh cookie + csrftoken cookie (same as PurchaseOrderPrint.js).
   ========================================================================= */

(function () {
  "use strict";

  const ASSETS = {
    logo: "/mugil-logo.png",
    logoRight: "/globe-logo.png",
    eyeDonation: "/eye-donation.png",
    bloodDonation: "/blood-donation.png",
    signature: "/rajappa-sign.jpg",
  };

  const SIGNATURE_ERROR_MESSAGE =
    "Unable to load the digital signature. Please check the signature image or switch to manual signature mode.";

  /* Set by renderDeliveryChallan(); read by prepareForCapture(). */
  let signatureRequired = false;

  const COMPANY_ADDRESSES = [
    {
      id: "unit1",
      label: "Unit 1",
      address:
        "4/211, S.F. No.105, Thanjavur Main Road, Devarayanery, Assor (P.O.), Trichy - 620 015",
    },
    {
      id: "unit2",
      label: "Unit 2",
      address:
        "S.F. No: 436 / 5A, Near B K Bharath Township, Thanjavur Main Road, Valavanthankottai, Trichy - 620015",
    },
  ];

  /* =======================================================================
     DOCUMENT IDENTITY (used by the Save Document popup)
     ======================================================================= */

  const DOCUMENT_TYPE_LABEL = "Delivery Challan";
  const DEFAULT_FILE_STEM = "Delivery-Challan";

  const CONFIRM_URL_TEMPLATE =
    "/api/erp/delivery-challans/{dcNumber}/confirm/";

  const HTML2PDF_CDN =
    "https://cdnjs.cloudflare.com/ajax/libs/html2pdf.js/0.10.1/html2pdf.bundle.min.js";

  let html2pdfLoadingPromise = null;

  const container = document.getElementById("print-container");
  let layoutReady = Promise.resolve();

  /* =======================================================================
     COLUMN CONFIGURATION
     -----------------------------------------------------------------------
     Mirrors the schema in Deliverychallanform.jsx. This is the PHYSICAL
     capacity of the A4 Delivery Challan table (including Sl. No., excluding
     the form-only Actions column). A payload may ask for fewer columns but
     never more than this.
     ======================================================================= */

  const MAX_PRINTABLE_COLUMNS = 5;
  const MAX_COLUMN_LABEL_LENGTH = 40;
  const MIN_COLUMN_WIDTH = 8;
  const MAX_COLUMN_WIDTH = 60;

  const COLUMN_TYPES = ["text", "multiline", "number", "decimal", "date"];
  const COLUMN_ALIGNMENTS = ["left", "center", "right"];
  const CUSTOM_COLUMN_KEY_PATTERN = /^custom_[a-z0-9]{4,16}$/;
  const COLUMN_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

  /* `printLabel` is the existing print heading (with its line breaks). It is
     used only while the heading still equals the default form heading; once
     the user renames a column, the typed heading is printed. */
  const BUILTIN_COLUMNS = [
    { id: "col-sl-no", key: "slNo", label: "SL No", printLabel: "Sl.\nNo.", type: "serial", width: 10, minWidth: 6, align: "center", required: true },
    { id: "col-description", key: "description", label: "Description", printLabel: "DESCRIPTION", type: "text", width: 40, minWidth: 20, align: "left", required: true },
    { id: "col-quantity", key: "quantity", label: "Quantity", printLabel: "Quantity\n(Nos.)", type: "number", width: 12, minWidth: 8, align: "center", required: true },
    { id: "col-rate", key: "rate", label: "Rate Per Piece", printLabel: "Rate per\nPiece/Rs.", type: "decimal", width: 18, minWidth: 8, align: "center", required: true },
    { id: "col-remarks", key: "remarks", label: "Remarks", printLabel: "Remarks", type: "text", width: 20, minWidth: 8, align: "left", required: false },
  ];

  const BUILTIN_BY_KEY = {};
  BUILTIN_COLUMNS.forEach(function (column) {
    BUILTIN_BY_KEY[column.key] = column;
  });

  function defaultAlignForType(type) {
    return type === "number" || type === "decimal" || type === "date"
      ? "center"
      : "left";
  }

  function clampNumber(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function createDefaultColumns() {
    return BUILTIN_COLUMNS.map(function (column) {
      return {
        id: column.id,
        key: column.key,
        label: column.label,
        printLabel: column.printLabel,
        type: column.type,
        width: column.width,
        minWidth: column.minWidth,
        align: column.align,
        custom: false,
      };
    });
  }

  /* Scales widths to exactly 100% (min/max aware); Description absorbs the
     rounding residue. Keeps the table inside the A4 printable width. */
  function normaliseColumnWidths(columns) {
    const mins = columns.map(function (c) { return c.minWidth; });
    let widths = columns.map(function (c, i) {
      return clampNumber(Number(c.width) || mins[i], mins[i], MAX_COLUMN_WIDTH);
    });

    for (let pass = 0; pass < 25; pass += 1) {
      const total = widths.reduce(function (a, b) { return a + b; }, 0);
      const diff = 100 - total;
      if (Math.abs(diff) < 0.0005) break;

      const movable = widths.map(function (w, i) {
        return diff > 0 ? w < MAX_COLUMN_WIDTH : w > mins[i];
      });
      const base = widths.reduce(function (sum, w, i) {
        return movable[i] ? sum + w : sum;
      }, 0);
      if (!base) break;

      widths = widths.map(function (w, i) {
        return movable[i]
          ? clampNumber(w + diff * (w / base), mins[i], MAX_COLUMN_WIDTH)
          : w;
      });
    }

    widths = widths.map(function (w) { return Math.round(w * 100) / 100; });
    const residual =
      Math.round((100 - widths.reduce(function (a, b) { return a + b; }, 0)) * 100) / 100;

    if (residual !== 0) {
      let target = columns.findIndex(function (c) { return c.key === "description"; });
      if (target < 0) target = widths.indexOf(Math.max.apply(null, widths));
      widths[target] = Math.round((widths[target] + residual) * 100) / 100;
    }

    return columns.map(function (c, i) {
      const copy = Object.assign({}, c);
      copy.width = widths[i];
      return copy;
    });
  }

  /* Validates the column list received from the form. Returns
     { columns } or { error }. Extra columns are never dropped silently. */
  function resolveColumns(raw, requestedMax) {
    const maxColumns = Math.min(
      Number.isFinite(Number(requestedMax)) && Number(requestedMax) > 0
        ? Math.floor(Number(requestedMax))
        : MAX_PRINTABLE_COLUMNS,
      MAX_PRINTABLE_COLUMNS,
    );

    if (raw === undefined || raw === null) {
      return { columns: normaliseColumnWidths(createDefaultColumns()), maxColumns: maxColumns };
    }
    if (!Array.isArray(raw) || raw.length === 0) {
      return { error: "The column configuration for this document is empty or invalid." };
    }
    if (raw.length > maxColumns) {
      return {
        error:
          "This document has " + raw.length + " printable columns, but the " +
          DOCUMENT_TYPE_LABEL + " supports a maximum of " + maxColumns +
          ". Go back, open Manage Columns and remove optional columns.",
      };
    }

    const ids = {};
    const keys = {};
    const columns = [];

    for (let index = 0; index < raw.length; index += 1) {
      const c = raw[index];
      if (!c || typeof c !== "object") {
        return { error: "Column " + (index + 1) + " is invalid." };
      }

      const key = String(c.key == null ? "" : c.key);
      const builtin = BUILTIN_BY_KEY[key];
      if (!builtin && !CUSTOM_COLUMN_KEY_PATTERN.test(key)) {
        return { error: "Column " + (index + 1) + " has an invalid technical key." };
      }

      const rawId = String(c.id == null ? "" : c.id);
      const id = COLUMN_ID_PATTERN.test(rawId) ? rawId : builtin ? builtin.id : "";
      if (!id) return { error: "Column " + (index + 1) + " has an invalid id." };
      if (ids[id] || keys[key]) {
        return { error: "The column configuration contains duplicate columns." };
      }
      ids[id] = true;
      keys[key] = true;

      let label = String(c.label == null ? "" : c.label)
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, MAX_COLUMN_LABEL_LENGTH);
      if (!label) {
        if (!builtin) return { error: "Column " + (index + 1) + " has no heading." };
        label = builtin.label;
      }

      const type = builtin ? builtin.type : c.type;
      if (type !== "serial" && COLUMN_TYPES.indexOf(type) === -1) {
        return { error: 'Column "' + label + '" has an unsupported data type.' };
      }

      const align =
        COLUMN_ALIGNMENTS.indexOf(c.align) !== -1
          ? c.align
          : builtin ? builtin.align : defaultAlignForType(type);

      const width = Number(c.width);

      columns.push({
        id: id,
        key: key,
        label: label,
        printLabel: builtin && label === builtin.label ? builtin.printLabel : label,
        type: type,
        width: Number.isFinite(width) && width > 0 ? width : builtin ? builtin.width : 12,
        minWidth: builtin ? builtin.minWidth : MIN_COLUMN_WIDTH,
        align: align,
        custom: !builtin,
      });
    }

    const required = BUILTIN_COLUMNS.filter(function (c) { return c.required; });
    for (let i = 0; i < required.length; i += 1) {
      if (!keys[required[i].key]) {
        return { error: 'The required column "' + required[i].label + '" is missing.' };
      }
    }
    if (columns[0].key !== "slNo") {
      return { error: "The serial number column must be the first column." };
    }

    return { columns: normaliseColumnWidths(columns), maxColumns: maxColumns };
  }

  /* =======================================================================
     BASIC HELPERS
     ======================================================================= */

  /* Escapes text for HTML text nodes AND quoted attribute values. */
  function escapeHtml(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function isPlainObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
  }

  function formatDate(value) {
    if (!value) return "";
    const date = new Date(`${value}T00:00:00`);
    if (Number.isNaN(date.getTime())) return String(value);
    return new Intl.DateTimeFormat("en-GB", {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
    }).format(date);
  }

  function normaliseData(input) {
    const data = input || {};
    const customer = data.customer || {};
    return {
      dcNumber: data.dcNumber || "",
      dcDate: data.dcDate || "",
      poNumber: data.poNumber || "",
      poDate: data.poDate || "",
      billNumber: data.billNumber || "",
      billDate: data.billDate || "",
      deliveryAt: data.deliveryAt || "",
      companyAddressId: data.companyAddressId || "unit1",
      amountInWords: data.amountInWords || "",
      preparedBy: data.preparedBy || "",
      customer: {
        companyName: customer.companyName || "",
        address: customer.address || "",
        contactPerson: customer.contactPerson || "",
        phone: customer.phone || "",
        gstNumber: customer.gstNumber || "",
        returnable: !!customer.returnable,
      },
      items: Array.isArray(data.items) ? data.items : [],
      columns: data.columns,
      maxColumns: data.maxColumns,
      /* Strictly boolean: missing / any other value means manual signing. */
      includeDigitalSignature: data.includeDigitalSignature === true,
    };
  }

  function customerExtras(customer) {
    const fields = [];

    if (customer.contactPerson) {
      fields.push(`Contact: ${escapeHtml(customer.contactPerson)}`);
    }

    if (customer.phone) {
      fields.push(`Phone: ${escapeHtml(customer.phone)}`);
    }

    if (customer.gstNumber) {
      fields.push(`GST: ${escapeHtml(customer.gstNumber)}`);
    }

    const returnableText = customer.returnable ? "Yes" : "No";

    return `
    <div class="dc-customer-extra">
      ${fields.join(" &nbsp;|&nbsp; ")}
      <div class="dc-returnable-print">
        Returnable: ${returnableText}
      </div>
    </div>
  `;
  }

  function referenceRow(
    leftLabel,
    leftValue,
    rightLabel,
    rightValue,
    isNumber,
  ) {
    return `
      <div class="dc-reference-row${
        isNumber ? " dc-reference-row--primary" : ""
      }">
        <span class="dc-reference-entry">
          <span class="dc-reference-label">${leftLabel}</span>
          <span class="dc-reference-value${
            isNumber ? " dc-reference-number" : ""
          }">${escapeHtml(leftValue)}</span>
        </span>
        <span class="dc-reference-entry">
          <span class="dc-reference-label">${rightLabel || ""}</span>
          <span class="dc-reference-value">${escapeHtml(rightValue)}</span>
        </span>
      </div>`;
  }

  /* =======================================================================
     DYNAMIC ITEM TABLE
     -----------------------------------------------------------------------
     Colgroup, header, rows and the filler row all come from the SAME
     resolved column list, so counts, order, widths and alignment cannot
     drift apart. There are no colspans: the filler row has one cell per
     column, and this document has no subtotal rows inside the table.
     ======================================================================= */

  function itemColumnValue(item, column) {
    if (!item || typeof item !== "object") return "";
    if (column.custom) {
      const bag = item.custom;
      return isPlainObject(bag) && Object.prototype.hasOwnProperty.call(bag, column.key)
        ? bag[column.key]
        : "";
    }
    return item[column.key];
  }

  function cellText(column, value) {
    if (value == null) return "";
    if (column.type === "date") return formatDate(value);
    return String(value);
  }

  function makeColgroup(columns) {
    return (
      "<colgroup>" +
      columns
        .map(function (column) {
          return '<col style="width:' + Number(column.width).toFixed(2) + '%">';
        })
        .join("") +
      "</colgroup>"
    );
  }

  function makeHeaderRow(columns) {
    return (
      "<tr>" +
      columns
        .map(function (column) {
          return (
            '<th scope="col">' +
            escapeHtml(column.printLabel).replace(/\n/g, "<br>") +
            "</th>"
          );
        })
        .join("") +
      "</tr>"
    );
  }

  function makeItemRows(items, columns) {
    return items
      .map(function (item, index) {
        const cells = columns
          .map(function (column) {
            const classes = ["dc-cell-" + column.align];
            if (column.type === "multiline") classes.push("dc-cell-multiline");

            const text =
              column.type === "serial"
                ? String(index + 1)
                : cellText(column, itemColumnValue(item, column));

            return '<td class="' + classes.join(" ") + '">' + escapeHtml(text) + "</td>";
          })
          .join("");

        return '<tr class="dc-item-row">' + cells + "</tr>";
      })
      .join("");
  }

  function makeFillerRow(columns) {
    return (
      '<tr class="dc-filler-row" aria-hidden="true">' +
      columns.map(function () { return "<td></td>"; }).join("") +
      "</tr>"
    );
  }

  /* =======================================================================
     IMAGES: LOADING + EXPLICIT LOGO GEOMETRY
     -----------------------------------------------------------------------
     html2canvas (bundled in html2pdf 0.10.1) ignores CSS object-fit, so a
     non-square logo that is letterboxed in the browser is stretched in the
     PDF. fitImageToBox() therefore computes the contained size from
     naturalWidth / naturalHeight and writes it onto the <img> in mm. The
     wrapper (a fixed CSS-variable box) centres it. Because the sizes are
     plain inline styles, the preview, the print stylesheet and the PDF export
     clone (a cloneNode of the sheet) all use identical geometry.
     ======================================================================= */

  const IMAGE_FIT_SELECTOR =
    ".dc-logo-wrap img, .dc-footer-icon img, .dc-signature-space img";
  const MM_PER_CSS_PX = 25.4 / 96;

  function hideBrokenAsset(event) {
    const wrapper = event.currentTarget.parentElement;
    if (wrapper) wrapper.classList.add("is-missing");
    event.currentTarget.remove();
  }

  function waitForImages(images) {
    return Promise.all(
      Array.from(images).map(function (image) {
        const settled = image.complete
          ? Promise.resolve()
          : new Promise(function (resolve) {
              image.addEventListener("load", resolve, { once: true });
              image.addEventListener("error", resolve, { once: true });
            });

        return settled.then(function () {
          if (typeof image.decode === "function" && image.naturalWidth) {
            return image.decode().catch(function () {});
          }
          return undefined;
        });
      }),
    );
  }

  function fitImageToBox(image) {
    const box = image.parentElement;
    if (!box || !image.naturalWidth || !image.naturalHeight) return;

    const boxStyle = window.getComputedStyle(box);
    const boxWidth = parseFloat(boxStyle.width);
    const boxHeight = parseFloat(boxStyle.height);
    if (!(boxWidth > 0) || !(boxHeight > 0)) return;

    const scale = Math.min(
      boxWidth / image.naturalWidth,
      boxHeight / image.naturalHeight,
    );

    /* Floor to 0.001 mm so rounding can never push artwork past the box. */
    const widthMm = Math.floor(image.naturalWidth * scale * MM_PER_CSS_PX * 1000) / 1000;
    const heightMm = Math.floor(image.naturalHeight * scale * MM_PER_CSS_PX * 1000) / 1000;

    image.style.width = widthMm + "mm";
    image.style.height = heightMm + "mm";
    image.style.maxWidth = "none";
    image.style.maxHeight = "none";
    image.style.objectFit = "fill"; /* aspect already matches: nothing to crop */
  }

  function fitAllImages(root) {
    if (!root) return;
    root.querySelectorAll(IMAGE_FIT_SELECTOR).forEach(fitImageToBox);
  }

  function setFillerHeight() {
    const sheet = container && container.querySelector(".dc-sheet");
    const table = sheet && sheet.querySelector(".dc-items");
    const filler = table && table.querySelector(".dc-filler-row");
    if (!sheet || !table || !filler) return;

    const fillerCells = Array.from(filler.cells);
    fillerCells.forEach((cell) => {
      cell.style.height = "1px";
    });
    sheet.classList.remove("dc-sheet--overflow");

    const fixedSections = [
      sheet.querySelector(".dc-header"),
      sheet.querySelector(".dc-document"),
      sheet.querySelector(".dc-rupees"),
      sheet.querySelector(".dc-signature"),
      sheet.querySelector(".dc-footer"),
    ];
    const fixedHeight = fixedSections.reduce(
      (total, section) =>
        total + (section ? section.getBoundingClientRect().height : 0),
      0,
    );
    const headerHeight = table.tHead
      ? table.tHead.getBoundingClientRect().height
      : 0;
    const itemHeight = Array.from(
      table.tBodies[0].querySelectorAll(".dc-item-row"),
    ).reduce((total, row) => total + row.getBoundingClientRect().height, 0);
    const styles = getComputedStyle(sheet);
    const printableHeight =
      sheet.clientHeight -
      parseFloat(styles.paddingTop) -
      parseFloat(styles.paddingBottom);
    const remaining = Math.floor(
      printableHeight - fixedHeight - headerHeight - itemHeight - 2,
    );

    if (remaining <= 1) {
      sheet.classList.add("dc-sheet--overflow");
      fillerCells.forEach((cell) => {
        cell.style.height = "1px";
      });
      return;
    }

    fillerCells.forEach((cell) => {
      cell.style.height = `${remaining}px`;
    });
  }

  /* =======================================================================
     CSRF COOKIE READER
     ======================================================================= */

  function readCookie(name) {
    const match = document.cookie.match(
      new RegExp("(^|;\\s*)" + name + "=([^;]*)"),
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

    if (html2pdfLoadingPromise) {
      return html2pdfLoadingPromise;
    }

    html2pdfLoadingPromise = new Promise(function (resolve, reject) {
      const script = document.createElement("script");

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
     The live, on-screen .dc-sheet is never modified: capture happens on a
     private clone (".dc-export-host").

     EXTRA BLANK PAGE
       html2pdf cuts one tall canvas into A4 strips. A one-page sheet is
       captured with an explicit height of exactly one strip and its
       page-break pass is disabled, so no empty second page appears. An
       overflowing sheet keeps the css/legacy page-break mode and only a
       rounding-sized last sliver is removed.

     TAMIL FOOTER TEXT
       html2canvas splits text into graphemes when letter-spacing is set and
       breaks Tamil vowel signs. In the clone only, such text is rebuilt as
       one <span> per grapheme cluster with the spacing as a margin.

     LOGOS
       Header/footer images carry explicit mm sizes written by
       fitAllImages() before capture, and the clone copies those inline
       styles, so the PDF uses the same geometry as the preview. The
       object-fit replacement below is now only a fallback for any image
       that could not be sized (for example a broken or SVG-without-size
       asset).

     KNOWN LIMIT
       The PDF is a canvas slice, so table headers are not repeated on a
       second PDF page. They do repeat in the browser print path
       (thead is display:table-header-group).
     ======================================================================= */

  const PDF_RENDER_SCALE = 2;
  const PDF_CSS_PX_PER_MM = 96 / 25.4;
  const PDF_A4_MM = { width: 210, height: 297 };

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

  function replaceObjectFitImages(liveRoot, cloneRoot) {
    const liveImages = liveRoot.querySelectorAll("img");
    const cloneImages = cloneRoot.querySelectorAll("img");

    liveImages.forEach(function (liveImage, index) {
      const cloneImage = cloneImages[index];

      if (!cloneImage || !cloneImage.parentNode) return;

      const style = window.getComputedStyle(liveImage);
      const fit = style.objectFit;

      if (!fit || fit === "fill") return;

      const boxWidth = parseFloat(style.width) || 0;
      const boxHeight = parseFloat(style.height) || 0;

      let backgroundSize = "contain";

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

      const source = (liveImage.currentSrc || liveImage.src || "").replace(
        /"/g,
        "%22",
      );

      const replacement = document.createElement("div");

      replacement.setAttribute("role", "img");
      replacement.setAttribute("aria-label", liveImage.alt || "");

      replacement.style.display = style.display === "inline" ? "block" : style.display;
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

  function buildPdfExportHost(sheet) {
    const host = document.createElement("div");

    host.className = "dc-export-host";

    host.style.display = "block";
    host.style.margin = "0";
    host.style.padding = "0";
    host.style.border = "0";
    host.style.background = "#ffffff";

    const copy = sheet.cloneNode(true);

    preserveComplexScriptSpacing(sheet, copy);

    copy.style.margin = "0";
    copy.style.boxShadow = "none";

    replaceObjectFitImages(sheet, copy);

    host.appendChild(copy);

    return host;
  }

  function buildPdfBlob(sourceElement, filename) {
    return loadHtml2Pdf().then(function (html2pdf) {
      if (!sourceElement) {
        throw new Error(
          "PDF generation failed: source element was not found.",
        );
      }

      const overflowing = sourceElement.classList.contains(
        "dc-sheet--overflow",
      );

      /* Reproduce html2pdf's own slicing arithmetic. */
      const exportWidthPx = Math.ceil(PDF_A4_MM.width * PDF_CSS_PX_PER_MM);

      const canvasWidthPx = exportWidthPx * PDF_RENDER_SCALE;

      const stripHeightPx = Math.floor(
        canvasWidthPx * (PDF_A4_MM.height / PDF_A4_MM.width),
      );

      const pagePitchCssPx = stripHeightPx / PDF_RENDER_SCALE;

      const exportHost = buildPdfExportHost(sourceElement);

      const html2canvasOptions = {
        scale: PDF_RENDER_SCALE,
        useCORS: true,
        backgroundColor: "#ffffff",
        logging: false,
        width: exportWidthPx,
        scrollX: 0,
        scrollY: 0,
      };

      if (!overflowing) {
        /*
         * One-page sheet: capture exactly one strip so the canvas is
         * never taller than a single PDF page.
         */
        html2canvasOptions.height = pagePitchCssPx;
      }

      const options = {
        margin: 0,
        filename: filename || "delivery-challan.pdf",
        image: { type: "jpeg", quality: 0.98 },
        html2canvas: html2canvasOptions,
        jsPDF: {
          unit: "mm",
          format: "a4",
          orientation: "portrait",
        },
        pagebreak: overflowing ? { mode: ["css", "legacy"] } : { mode: [] },
      };

      const previousScrollX = window.pageXOffset || 0;
      const previousScrollY = window.pageYOffset || 0;

      /*
       * html2pdf's capture container is position:fixed; html2canvas offsets
       * it by the window scroll position, so capture from the top.
       */
      window.scrollTo(0, 0);

      function restoreScroll() {
        window.scrollTo(previousScrollX, previousScrollY);
      }

      let capturedCanvasRows = 0;

      const worker = html2pdf().set(options).from(exportHost);

      return worker
        .toPdf()
        .get("canvas")
        .then(function (canvas) {
          capturedCanvasRows = canvas ? canvas.height : 0;
          return canvas;
        })
        .get("pdf")
        .then(function (pdf) {
          if (!overflowing) {
            /* A one-page sheet must never produce more than one page. */
            while (getPdfPageCount(pdf) > 1) {
              pdf.deletePage(getPdfPageCount(pdf));
            }
          } else if (getPdfPageCount(pdf) > 1) {
            /*
             * Overflowing sheet: a final page made only of the 1-2 px
             * rounding remainder is not content; remove it.
             */
            const remainder = capturedCanvasRows % stripHeightPx;

            if (remainder > 0 && remainder <= 2 * PDF_RENDER_SCALE) {
              pdf.deletePage(getPdfPageCount(pdf));
            }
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
          },
        );
    });
  }

  /* =======================================================================
     CONFIRM API CALL (cookie + CSRF)
     ======================================================================= */

  function postPdfToBackend(dcNumber, pdfBlob, filename) {
    if (!dcNumber) {
      return Promise.reject(
        new Error("Cannot confirm: Delivery Challan number is missing."),
      );
    }

    if (!pdfBlob) {
      return Promise.reject(
        new Error("Cannot confirm: PDF blob is missing."),
      );
    }

    const url = CONFIRM_URL_TEMPLATE.replace(
      "{dcNumber}",
      encodeURIComponent(dcNumber),
    );

    const formData = new FormData();
    formData.append("pdf", pdfBlob, filename || dcNumber + ".pdf");

    const csrfToken = readCookie("csrftoken");

    if (!csrfToken) {
      console.warn(
        "[DeliveryChallanPrint] CSRF token was not found in document.cookie.",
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
          "Network error while confirming the Delivery Challan: " +
            (networkError && networkError.message
              ? networkError.message
              : "unknown error"),
        );
      })
      .then(async function (response) {
        const contentType = response.headers.get("content-type") || "";
        let body;

        if (contentType.includes("application/json")) {
          body = await response.json();
        } else {
          body = await response.text();
        }

        if (!response.ok) {
          let message = "";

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
    const url = URL.createObjectURL(blob);

    const link = document.createElement("a");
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
     FILE NAMES + SAVE AS SUPPORT
     ======================================================================= */

  function sanitizeFileStem(value) {
    let stem = String(value == null ? "" : value)
      .replace(/[\u0000-\u001f\u007f]/g, "")
      .replace(/[\\/:*?"<>|]+/g, "-")
      .replace(/\s+/g, " ")
      .trim();

    stem = stem.replace(/\.pdf$/i, "").replace(/^[.\s]+|[.\s]+$/g, "");
    if (stem.length > 120) stem = stem.slice(0, 120).trim();
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(stem)) stem += "-file";
    return stem;
  }

  function canUseSavePicker() {
    return (
      window.isSecureContext === true &&
      typeof window.showSaveFilePicker === "function"
    );
  }

  /* Must be called synchronously from a click handler (see savePdfFlow). */
  function openNativeSavePicker(filename) {
    return window.showSaveFilePicker({
      suggestedName: filename,
      excludeAcceptAllOption: true,
      types: [
        {
          description: "PDF document",
          accept: { "application/pdf": [".pdf"] },
        },
      ],
    });
  }

  function writeBlobToHandle(handle, blob) {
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

  /* =======================================================================
     TOASTS (screen only; outside the exported sheet)
     ======================================================================= */

  function getToastRegion() {
    let region = document.getElementById("dc-toast-region");
    if (!region) {
      region = document.createElement("div");
      region.id = "dc-toast-region";
      region.className = "dc-toast-region";
      region.setAttribute("data-html2canvas-ignore", "true");
      region.setAttribute("role", "status");
      region.setAttribute("aria-live", "polite");
      document.body.appendChild(region);
    }
    return region;
  }

  function showToast(message, type, duration) {
    const region = getToastRegion();
    const toast = document.createElement("div");
    toast.className = "dc-toast" + (type ? " dc-toast--" + type : "");

    const text = document.createElement("span");
    text.className = "dc-toast-text";
    text.textContent = message;

    const close = document.createElement("button");
    close.type = "button";
    close.className = "dc-toast-close";
    close.setAttribute("aria-label", "Dismiss notification");
    close.textContent = "×";

    toast.appendChild(text);
    toast.appendChild(close);
    region.appendChild(toast);

    function dismiss() {
      toast.classList.remove("is-visible");
      window.setTimeout(function () {
        if (toast.parentNode) toast.parentNode.removeChild(toast);
      }, 220);
    }

    close.addEventListener("click", dismiss);
    window.requestAnimationFrame(function () {
      toast.classList.add("is-visible");
    });
    window.setTimeout(dismiss, duration || (type === "error" ? 10000 : 4500));
  }

  /* =======================================================================
     SAVE DOCUMENT MODAL
     -----------------------------------------------------------------------
     Pure front-end. Opening or closing it makes no network request. The
     config.onSaveAs(filename, setPhase) callback is invoked synchronously
     inside the Save As click handler, so showSaveFilePicker() still runs
     with transient user activation.
     ======================================================================= */

  const saveModal = { open: false, busy: false };

  function closeSaveModal() {
    const overlay = document.getElementById("dc-save-modal");
    if (!overlay) {
      saveModal.open = false;
      return;
    }

    saveModal.open = false;
    saveModal.busy = false;
    overlay.removeAttribute("id"); /* lets a new popup open immediately */
    overlay.classList.remove("is-open");

    if (typeof saveModal.cleanup === "function") saveModal.cleanup();

    window.setTimeout(function () {
      if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
    }, 220);

    const toRestore = saveModal.lastFocus;
    saveModal.lastFocus = null;
    if (toRestore && typeof toRestore.focus === "function") toRestore.focus();
  }

  /*
   * config = {
   *   documentType, documentNumber, defaultStem,
   *   onSaveAs(filename, setPhase) -> Promise<{status, ...}>,
   *   onSaved(result)
   * }
   * result.status: "saved" | "cancelled" | "error" (+ message)
   */
  function openSaveModal(config) {
    if (saveModal.open || document.getElementById("dc-save-modal")) return;

    saveModal.open = true;
    saveModal.busy = false;
    saveModal.lastFocus = document.activeElement;

    const overlay = document.createElement("div");
    overlay.id = "dc-save-modal";
    overlay.className = "dc-modal-overlay";
    overlay.setAttribute("data-html2canvas-ignore", "true");
    overlay.innerHTML =
      '<div class="dc-modal" role="dialog" aria-modal="true" aria-labelledby="dc-modal-title">' +
      '<div class="dc-modal-header">' +
      '<h2 id="dc-modal-title">Save Document</h2>' +
      '<button type="button" class="dc-modal-close" aria-label="Close">×</button>' +
      "</div>" +
      '<div class="dc-modal-body">' +
      '<dl class="dc-modal-meta">' +
      '<div><dt>Document type</dt><dd class="dc-modal-type"></dd></div>' +
      '<div><dt>Document number</dt><dd class="dc-modal-number"></dd></div>' +
      "<div><dt>File format</dt><dd>PDF (.pdf)</dd></div>" +
      "</dl>" +
      '<label class="dc-modal-label" for="dc-modal-filename">File name</label>' +
      '<div class="dc-modal-filerow">' +
      '<input id="dc-modal-filename" class="dc-modal-input" type="text" maxlength="120" autocomplete="off" spellcheck="false">' +
      '<span class="dc-modal-ext">.pdf</span>' +
      "</div>" +
      '<p class="dc-modal-hint">Save As opens your browser\'s file dialog, where you choose the folder and can still change the name.</p>' +
      '<p class="dc-modal-error" role="alert" hidden></p>' +
      '<div class="dc-modal-progress" hidden><span class="dc-spinner" aria-hidden="true"></span><span class="dc-modal-phase"></span></div>' +
      "</div>" +
      '<div class="dc-modal-footer">' +
      '<button type="button" class="dc-modal-btn dc-modal-cancel">Cancel</button>' +
      '<button type="button" class="dc-modal-btn dc-modal-btn--primary dc-modal-saveas">Save As</button>' +
      "</div>" +
      "</div>";

    document.body.appendChild(overlay);

    const dialog = overlay.querySelector(".dc-modal");
    const input = overlay.querySelector(".dc-modal-input");
    const closeBtn = overlay.querySelector(".dc-modal-close");
    const cancelBtn = overlay.querySelector(".dc-modal-cancel");
    const saveAsBtn = overlay.querySelector(".dc-modal-saveas");
    const errorEl = overlay.querySelector(".dc-modal-error");
    const progressEl = overlay.querySelector(".dc-modal-progress");
    const phaseEl = overlay.querySelector(".dc-modal-phase");

    overlay.querySelector(".dc-modal-type").textContent = config.documentType;
    overlay.querySelector(".dc-modal-number").textContent = config.documentNumber || "—";
    input.value = config.defaultStem;

    function showError(message) {
      errorEl.textContent = message;
      errorEl.hidden = !message;
    }

    function setPhase(text) {
      phaseEl.textContent = text || "";
    }

    function setBusy(isBusy, phaseText) {
      saveModal.busy = isBusy;
      input.disabled = isBusy;
      closeBtn.disabled = isBusy;
      cancelBtn.disabled = isBusy;
      saveAsBtn.disabled = isBusy;
      saveAsBtn.textContent = isBusy ? "Saving…" : "Save As";
      progressEl.hidden = !isBusy;
      dialog.setAttribute("aria-busy", isBusy ? "true" : "false");
      setPhase(isBusy ? phaseText : "");
    }

    function requestClose() {
      if (saveModal.busy) return;
      closeSaveModal();
    }

    function onKeyDown(event) {
      if (event.key === "Escape") {
        event.preventDefault();
        requestClose();
        return;
      }

      if (event.key === "Tab") {
        const focusable = Array.from(
          dialog.querySelectorAll("button, input"),
        ).filter(function (element) {
          return !element.disabled && !element.hidden;
        });
        if (!focusable.length) {
          event.preventDefault();
          return;
        }
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    }

    document.addEventListener("keydown", onKeyDown);
    saveModal.cleanup = function () {
      document.removeEventListener("keydown", onKeyDown);
      saveModal.cleanup = null;
    };

    closeBtn.addEventListener("click", requestClose);
    cancelBtn.addEventListener("click", requestClose);

    input.addEventListener("keydown", function (event) {
      if (event.key === "Enter") {
        event.preventDefault();
        saveAsBtn.click();
      }
    });

    saveAsBtn.addEventListener("click", function () {
      if (saveModal.busy) return;

      const stem = sanitizeFileStem(input.value);
      if (!stem) {
        showError("Enter a file name.");
        input.focus();
        return;
      }

      input.value = stem;
      showError("");
      setBusy(true, "Choose where to save the file…");

      let pending;
      try {
        /* Synchronous call: the native picker opens inside this click. */
        pending = Promise.resolve(config.onSaveAs(stem + ".pdf", setPhase));
      } catch (error) {
        pending = Promise.reject(error);
      }

      pending
        .then(function (result) {
          if (!saveModal.open) return;

          if (result && result.status === "saved") {
            closeSaveModal();
            config.onSaved(result);
            return;
          }

          setBusy(false);
          if (result && result.status === "error") {
            showError(result.message || "The PDF could not be saved.");
          }
          /* "cancelled": stay open, no message. */
        })
        .catch(function (error) {
          if (!saveModal.open) return;
          setBusy(false);
          showError(
            "The PDF could not be saved: " +
              (error && error.message ? error.message : "unknown error"),
          );
        });
    });

    window.requestAnimationFrame(function () {
      overlay.classList.add("is-open");
    });
    input.focus();
    input.select();
  }

  /* =======================================================================
     CAPTURE PREPARATION
     ======================================================================= */

  /* Waits for fonts, images and layout, re-applies logo geometry and the
     filler height so both PDF export and printing start from a settled page. */
  function prepareForCapture() {
    const fontsReady =
      document.fonts && document.fonts.ready
        ? document.fonts.ready.catch(function () {})
        : Promise.resolve();

    return Promise.all([layoutReady.catch(function () {}), fontsReady])
      .then(function () {
        return container
          ? waitForImages(container.querySelectorAll("img"))
          : undefined;
      })
      .then(function () {
        /* Never produce an unsigned document in digital-signature mode. */
        if (signatureProblem()) throw new Error(SIGNATURE_ERROR_MESSAGE);
        fitAllImages(container);
        setFillerHeight();
      });
  }

  /* =======================================================================
     RENDER
     ======================================================================= */

  /* True when digital-signature mode is on but its image is not usable. */
  function signatureProblem() {
    if (!signatureRequired || !container) return false;
    const image = container.querySelector(".dc-signature-space img");
    return !image || !image.complete || !image.naturalWidth;
  }

  function renderErrorState(message, onRetry) {
    container.innerHTML =
      '<div class="dc-print-controls" aria-label="Document actions" data-html2canvas-ignore="true">' +
      '<button type="button" class="dc-back-button">Back</button>' +
      (onRetry ? '<button type="button" class="dc-save-button dc-retry-load-button">Retry</button>' : "") +
      "</div>" +
      '<div class="dc-empty-state" role="alert"><h1>' +
      escapeHtml(DOCUMENT_TYPE_LABEL) +
      "</h1><p>" +
      escapeHtml(message) +
      "</p></div>";

    const back = container.querySelector(".dc-back-button");
    if (back) back.addEventListener("click", function () { window.history.back(); });

    const retry = container.querySelector(".dc-retry-load-button");
    if (retry && onRetry) retry.addEventListener("click", onRetry);
  }

  let signatureCacheBust = 0;

  function renderDeliveryChallan(input) {
    if (!container) return;

    closeSaveModal();

    const data = normaliseData(input);
    signatureRequired = data.includeDigitalSignature;

    const signatureSrc =
      ASSETS.signature + (signatureCacheBust ? "?r=" + signatureCacheBust : "");
    const signatureHtml = data.includeDigitalSignature
      ? '<img src="' + signatureSrc + '" alt="Authorised signature">'
      : "";
    const customer = data.customer;

    const resolved = resolveColumns(data.columns, data.maxColumns);
    if (resolved.error) {
      renderErrorState(resolved.error);
      return;
    }
    const columns = resolved.columns;

    const company =
      COMPANY_ADDRESSES.find(function (address) {
        return address.id === data.companyAddressId;
      }) || COMPANY_ADDRESSES[0];

    /* "Unit 1:" / "Unit 2:" label from the existing address record. Only the
       label is added; the address text is printed exactly as stored, and the
       label is skipped if the text already starts with one. */
    const unitLabelHtml = /^\s*unit\s*\d/i.test(company.address)
      ? ""
      : '<span class="dc-company-unit">' + escapeHtml(company.label) + ":</span> ";

    container.innerHTML = `
  <div class="dc-print-controls" aria-label="Document actions" data-html2canvas-ignore="true">
    <span class="dc-status" aria-live="polite"></span>
    <button type="button" class="dc-back-button">Back</button>
    <button type="button" class="dc-retry-button" hidden>Retry confirmation</button>
    <button type="button" class="dc-save-button">Save / Download PDF</button>
    <button type="button" class="dc-print-button">Print</button>
  </div>
      <article class="dc-sheet" aria-label="Delivery Challan">
        <header class="dc-header">
  <div class="dc-header-top">
    <div class="dc-registration">
      <div>GSTIN: 33AHDPR8644K1ZX</div>
    </div>

    <div class="dc-title">DELIVERY CHALLAN</div>

    <div class="dc-contacts">
      <div>Cell: 98424-52887</div>
      <div>89039-52887</div>
    </div>
  </div>

<div class="dc-brand">

  <span class="dc-logo-wrap dc-logo-wrap--left">
    <img src="${ASSETS.logo}" alt="Mugil Engineering Industry">
  </span>

  <div class="dc-brand-copy">
    <div class="dc-company-name">MUGIL ENGINEERING INDUSTRY</div>

    <div class="dc-company-address">
      Works: ${unitLabelHtml}${escapeHtml(company.address)}
    </div>
  </div>

  <span class="dc-logo-wrap dc-logo-wrap--right">
    <img src="${ASSETS.logoRight}" alt="MEI">
  </span>

</div>
</header>

        <section class="dc-document">
          <div class="dc-customer">
            <div class="dc-to-label">To</div>
            <div class="dc-ms-line">
              <span class="dc-ms-label">M/s.</span>
              <span class="dc-customer-name">${escapeHtml(
                customer.companyName,
              )}</span>
            </div>
            <div class="dc-customer-address">${escapeHtml(
              customer.address,
            )}</div>
            ${customerExtras(customer)}
          </div>
          <div class="dc-reference">
            ${referenceRow(
              "No.",
              data.dcNumber,
              "Date:",
              formatDate(data.dcDate),
              true,
            )}
            ${referenceRow(
              "PO/LO/WO No.",
              data.poNumber,
              "Date:",
              formatDate(data.poDate),
              false,
            )}
            ${referenceRow(
              "Bill No.",
              data.billNumber,
              "Date:",
              formatDate(data.billDate),
              false,
            )}
            ${referenceRow("Delivery at", data.deliveryAt, "", "", false)}
          </div>
        </section>

        <table class="dc-items">
          ${makeColgroup(columns)}
          <thead>
            ${makeHeaderRow(columns)}
          </thead>
          <tbody>
            ${makeItemRows(data.items, columns)}
            ${makeFillerRow(columns)}
          </tbody>
        </table>

        <section class="dc-rupees">
          <span class="dc-rupees-label">Rupees</span>
          <span class="dc-rupees-value">${escapeHtml(
            data.amountInWords,
          )}</span>
        </section>
        <div class="dc-authorization">
          <section class="dc-signature">
            <div class="dc-signature-company">For Mugil Engineering Industry</div>
            <div class="dc-signature-block">
              <div class="dc-signature-space">${signatureHtml}</div>
              <div class="dc-signature-label">Signature</div>
              
            </div>
          </section>
       <footer class="dc-footer">
  <span class="dc-footer-icon">
    <img src="${ASSETS.eyeDonation}" alt="Eye donation">
  </span>

  <span class="dc-footer-text">
    கண்தானம் செய்வீர்! இரத்ததானம் செய்வீர்!!
  </span>

  <span class="dc-footer-icon">
    <img src="${ASSETS.bloodDonation}" alt="Blood donation">
  </span>
</footer>
        </div>
      </article>`;

    /* ---- Toolbar wiring ---- */

    const statusEl = container.querySelector(".dc-status");
    const saveBtn = container.querySelector(".dc-save-button");
    const backBtn = container.querySelector(".dc-back-button");
    const printBtn = container.querySelector(".dc-print-button");
    const retryBtn = container.querySelector(".dc-retry-button");
    const sheetEl = container.querySelector(".dc-sheet");

    const baseStatusText = DOCUMENT_TYPE_LABEL + " " + (data.dcNumber || "");
    /* Server-side file name is unchanged from the previous version. */
    const uploadFilename = "MEI-" + data.dcNumber + ".pdf";

    let pdfBusy = false; /* PDF generation / file writing in progress */
    let confirming = false; /* backend confirmation request in flight */
    let pendingConfirmBlob = null; /* saved locally, not yet confirmed */

    function setStatus(text) {
      if (statusEl) statusEl.textContent = text;
    }

    function updateButtons() {
      const disabled = pdfBusy || confirming;
      saveBtn.disabled = disabled;
      printBtn.disabled = disabled;
      retryBtn.disabled = disabled;
    }

    function errorMessage(error) {
      return error && error.message ? error.message : "Unknown error.";
    }

    backBtn.addEventListener("click", function () {
      window.history.back();
    });

    function generatePdf(filename) {
      return prepareForCapture().then(function () {
        return buildPdfBlob(sheetEl, filename);
      });
    }

    /* ---- Backend confirmation (separate from local saving) ---- */

    function confirmOnServer(blob) {
      if (confirming) return Promise.resolve();

      confirming = true;
      updateButtons();
      setStatus("PDF saved locally. Uploading & confirming…");

      return postPdfToBackend(data.dcNumber, blob, uploadFilename)
        .then(function () {
          pendingConfirmBlob = null;
          retryBtn.hidden = true;
          setStatus("Confirmed ✓ — PDF saved locally and confirmed on the server");
          showToast("Delivery Challan confirmed on the server.", "success");
        })
        .catch(function (error) {
          console.error("[DeliveryChallanPrint] Confirmation failed:", error);
          pendingConfirmBlob = blob;
          retryBtn.hidden = false;
          setStatus("PDF saved locally — server confirmation FAILED");
          showToast(
            "The PDF was saved on your device, but the Delivery Challan could not be confirmed on the server. " +
              errorMessage(error) +
              " Use “Retry confirmation”.",
            "error",
          );
        })
        .then(function () {
          confirming = false;
          updateButtons();
        });
    }

    retryBtn.addEventListener("click", function () {
      if (pendingConfirmBlob) confirmOnServer(pendingConfirmBlob);
    });

    /* ---- Save As flow (called from the popup's Save As click) ---- */

    /*
     * IMPORTANT: no `await` / asynchronous work may run before the picker is
     * opened, otherwise the click's transient user activation can expire
     * during PDF generation. The picker is therefore the first thing called.
     * A new picker is opened on every save; no handle is ever reused.
     */
    function savePdfFlow(filename, setPhase) {
      if (pdfBusy) return Promise.resolve({ status: "cancelled" });

      pdfBusy = true;
      updateButtons();

      let pickerPromise = Promise.resolve(null);
      if (canUseSavePicker()) {
        try {
          pickerPromise = openNativeSavePicker(filename);
        } catch (error) {
          pickerPromise = Promise.reject(error);
        }
      }

      let handle = null;
      let usedFallback = !canUseSavePicker();

      return pickerPromise
        .then(
          function (pickedHandle) {
            handle = pickedHandle;
          },
          function (error) {
            if (error && error.name === "AbortError") {
              const cancelled = new Error("cancelled");
              cancelled.isCancel = true;
              throw cancelled;
            }
            /* SecurityError (iframe), NotAllowedError, ... -> fallback. */
            console.warn("[DeliveryChallanPrint] Save picker unavailable:", error);
            usedFallback = true;
          },
        )
        .then(function () {
          setPhase("Generating PDF…");
          setStatus("Generating PDF…");
          return generatePdf(filename);
        })
        .then(function (blob) {
          if (handle) {
            setPhase("Saving file…");
            return writeBlobToHandle(handle, blob).then(function () {
              return { status: "saved", mode: "picker", name: handle.name || filename, blob: blob };
            });
          }

          /* Fallback: the browser decides where the download goes. */
          downloadBlob(blob, filename);
          return { status: "saved", mode: "download", name: filename, blob: blob, fallback: usedFallback };
        })
        .catch(function (error) {
          if (error && error.isCancel) {
            setStatus(baseStatusText);
            return { status: "cancelled" };
          }

          console.error("[DeliveryChallanPrint] PDF save failed:", error);
          setStatus("Save failed");
          return {
            status: "error",
            message:
              "The PDF could not be created or written: " +
              errorMessage(error) +
              (handle
                ? " An empty file may have been created at the location you chose; you can delete it."
                : ""),
          };
        })
        .then(function (result) {
          pdfBusy = false;
          updateButtons();
          return result;
        });
    }

    function handleSaved(result) {
      if (result.mode === "picker") {
        showToast("PDF saved successfully.", "success");
        setStatus("PDF saved: " + result.name);
      } else {
        showToast(
          "PDF download started. This browser cannot show a Save As dialog for websites, so it chooses the destination (usually your Downloads folder).",
          "success",
          9000,
        );
        setStatus("PDF download started (browser-controlled location)");
      }

      /* Upload the very same Blob that was just saved locally. */
      confirmOnServer(result.blob);
    }

    saveBtn.addEventListener("click", function () {
      if (pdfBusy || confirming) return;

      if (!data.dcNumber) {
        setStatus("Save failed (missing DC number)");
        showToast(
          "Cannot save the PDF: Delivery Challan number is missing.",
          "error",
        );
        return;
      }

      openSaveModal({
        documentType: DOCUMENT_TYPE_LABEL,
        documentNumber: data.dcNumber,
        defaultStem: sanitizeFileStem(data.dcNumber) || DEFAULT_FILE_STEM,
        onSaveAs: savePdfFlow,
        onSaved: handleSaved,
      });
    });

    /* ---- Print: the browser's own print dialog ---- */

    printBtn.addEventListener("click", function () {
      if (pdfBusy || confirming) return;

      setStatus("Preparing print…");
      prepareForCapture().then(
        function () {
          setStatus(baseStatusText);
          window.print();
        },
        function (error) {
          setStatus(baseStatusText);
          showToast(errorMessage(error), "error");
        },
      );
    });

    /* ---- Image error handling ---- */

    /* A broken signature must never be silently hidden (see below). */
    container.querySelectorAll("img").forEach(function (image) {
      if (image.closest(".dc-signature-space")) return;
      image.addEventListener("error", hideBrokenAsset, { once: true });
    });

    /* ---- Filler height / layout settle ---- */

    // The first calculation prevents a fast click using the 1px fallback.
    setFillerHeight();

    layoutReady = waitForImages(container.querySelectorAll("img")).then(
      function () {
        if (signatureProblem()) {
          signatureCacheBust = Date.now(); /* a Retry bypasses a cached failure */
          renderErrorState(SIGNATURE_ERROR_MESSAGE, function () {
            renderDeliveryChallan(input);
          });
          return undefined;
        }
        fitAllImages(container);
        return new Promise(function (resolve) {
          requestAnimationFrame(function () {
            requestAnimationFrame(function () {
              setFillerHeight();
              resolve();
            });
          });
        });
      },
    );

    setStatus(baseStatusText);
  }

  /* =======================================================================
     BOOT
     ======================================================================= */

  function initialiseFromUrl() {
    const encoded = new URLSearchParams(window.location.search).get("data");
    if (!encoded) return false;
    try {
      renderDeliveryChallan(JSON.parse(encoded));
      return true;
    } catch (error) {
      console.error(
        "Unable to read Delivery Challan data from the URL.",
        error,
      );
      return false;
    }
  }

  // Keeps the existing standalone API available to the preview/open-window workflow.
  window.generateDeliveryChallanPrint = renderDeliveryChallan;

  window.addEventListener("message", (event) => {
    if (
      event.origin === window.location.origin &&
      event.data &&
      event.data.type === "delivery-challan-data"
    ) {
      renderDeliveryChallan(event.data.data);
    }
  });

  window.addEventListener("beforeprint", setFillerHeight);
  window.addEventListener("resize", () =>
    requestAnimationFrame(setFillerHeight),
  );

  if (!initialiseFromUrl()) {
    container.innerHTML =
      '<div class="dc-empty-state"><h1>Delivery Challan</h1><p>Open this page from the Delivery Challan preview to print or save a PDF.</p></div>';
  }
})();