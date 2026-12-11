/* =========================================================================
   QuotationPrint.js
   -------------------------------------------------------------------------
   Standalone Quotation print / PDF system — mirror of PurchaseOrderPrint.js.

   PUBLIC API
   -------------------------------------------------------------------------
     generateQuotationPrint(data, summary, columns)

     `columns` is the printable column schema (see DEFAULT_COLUMNS). When it
     is empty / omitted (existing documents, older callers) the default
     seven-column Quotation layout is used, so this file is fully backward
     compatible with the current QuotationForm.jsx.

   TOOLBAR ACTIONS
   -------------------------------------------------------------------------
     Save PDF  -> opens the custom "Save Document" popup (pure front-end).
                  "Save As" in the popup opens the native file picker
                  (File System Access API) straight from the click, then:
                    1. renders .qp-pages -> PDF blob via html2pdf.js
                    2. writes that blob to the file the user picked
                    3. ONLY IF the local save succeeded, POSTs the SAME blob to
                         /api/erp/quotations/<quotationNumber>/confirm/
                       which stores it under MEDIA/quotations/ and flips the
                       Quotation status from DRAFT/PREVIEWED to CONFIRMED.
                  Opening / cancelling the popup never touches the backend.
     Print     -> window.print() (browser print dialog). Does not confirm.

   AUTHENTICATION
   -------------------------------------------------------------------------
     HttpOnly refresh cookie + csrftoken cookie (same as PurchaseOrderPrint.js).
   ========================================================================= */

(function () {
  "use strict";

  var PAYLOAD_KEY = "qp-print-payload-v1";
  var ROOT_ID = "qp-print-app-root";

  /* =======================================================================
     PDF / CONFIRM CONFIG
     ======================================================================= */

  var CONFIRM_URL_TEMPLATE =
    "/api/erp/quotations/{quotationNumber}/confirm/";

  var HTML2PDF_CDN =
    "https://cdnjs.cloudflare.com/ajax/libs/html2pdf.js/0.10.1/html2pdf.bundle.min.js";

  var html2pdfLoadingPromise = null;

  /* ============================ PAGE GEOMETRY ============================ */

  var MM_TO_PX = 96 / 25.4;

  var PAGE_MM = {
    width: 210,
    height: 297,
    marginTop: 12,
    marginLeft: 10,
    marginRight: 10,
    /* The footer box ends 1.4 mm above the bottom edge of the page. The
       donation row (Tamil text + logos) has ~0.66 mm of internal spacing
       below the 25 px logos, so the Tamil line and both logos end about
       2 mm from the edge. footerGap grew by the same amount, so the usable
       content height — and therefore pagination — is exactly what it was
       before (marginBottom + footerGap = 14 mm). */
    marginBottom: 1.4,
    footerGap: 12.6,
    headerGap: 4,
  };

  /* Integer pixel size used ONLY when rasterising each page for the PDF.
     210 x 297 mm at 96 dpi is 793.70 x 1122.52 px (fractional). Those
     fractions are what let html2pdf see a page that is a hair taller than
     one PDF page and emit an extra blank page. 794 x 1122 is the same size
     rounded to whole pixels (1122 is exactly the page height html2pdf
     itself uses internally), so one rasterised page always fits one PDF
     page. The on-screen preview keeps using the exact mm-derived size. */
  var PDF_PAGE_PX = {
    width: 794,
    height: 1122,
  };

  /* ============================ STATIC LETTERHEAD ============================ */

  var LETTERHEAD = {
    name: "Mugil Engineering Industry",
    regNo: "Udyam Reg No: UDYAM - TN - 27 - 0010156",
    gstin: "GSTIN: 33AHDPR8644K1ZX",
    address:
      "Unit 1 : 4/211, S.F. No.105, Thanjavur Main Road, Devarayanery, Assor (P.O.), Trichy - 620 015.",
    phones: ["98424-52887", "99446-51887", "89039-52887"],
    email: "mugilengg@gmail.com",
    tagline: "கண்தானம் செய்வீர்!  இரத்ததானம் செய்வீர்!!",
  };

  /* =======================================================================
     PRINTABLE COLUMN CONFIGURATION
     -------------------------------------------------------------------------
     The Quotation table physically supports SEVEN printable columns
     (S.No, Description, Specification, Quantity, Unit, Rate, Total).
     The frontend "Actions" column is NOT printable and is not counted.
     This is the ONE place the limit is defined.
     ======================================================================= */

  var MAX_PRINTABLE_COLUMNS = 7;

  var COLUMN_TYPES = ["text", "multiline", "number", "decimal", "date"];
  var ALIGNS = ["left", "center", "right"];
  var COLUMN_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
  var COLUMN_KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
  var MAX_LABEL_LENGTH = 60;

  /* Stable ids + technical keys. Headings may change; ids/keys never do.
     type "serial"   -> auto-generated row number
     type "currency" -> rate (₹)           — feeds the calculation
     type "amount"   -> qty x rate (₹)     — computed, never stored
     width is a percentage of the printable table width (sums to 100). */
  var DEFAULT_COLUMNS = [
    { id: "sno", key: "sno", label: "S.No", type: "serial", width: 6, required: true, locked: true, align: "center", custom: false },
    { id: "description", key: "description", label: "Description of Items", type: "text", width: 22, required: true, locked: false, align: "left", custom: false },
    { id: "sizeThickness", key: "sizeThickness", label: "Specification", type: "text", width: 24, required: false, locked: false, align: "left", custom: false },
    { id: "qty", key: "qty", label: "Quantity", type: "decimal", width: 10, required: true, locked: false, align: "center", custom: false },
    { id: "unit", key: "unit", label: "Unit", type: "text", width: 8, required: false, locked: false, align: "center", custom: false },
    { id: "rate", key: "rate", label: "Rate per Unit (₹)", type: "currency", width: 15, required: true, locked: false, align: "right", custom: false },
    { id: "total", key: "total", label: "Total (₹)", type: "amount", width: 15, required: true, locked: true, align: "right", custom: false },
  ];

  /* Item field names used by saved quotations (the form stores the
     Specification column as "sizeThickness"; older aliases are still read). */
  var FIELD_ALIASES = {
    description: ["description", "name", "item"],
    sizeThickness: ["sizeThickness", "size", "thickness", "dimension"],
    qty: ["qty", "quantity"],
    unit: ["unit"],
    rate: ["rate", "price", "unitRate"],
  };

  /* ============================ LOGO GEOMETRY ============================ */

  /* Image artwork is fitted INSIDE these boxes. The boxes are CSS variables
     (see QuotationPrint.css :root); these numbers are only fallbacks. */
  var LOGO_BOXES = {
    header: { w: "--qp-logo-w", h: "--qp-logo-h", fw: 80, fh: 80 },
    eye: { w: "--qp-eye-w", h: "--qp-eye-h", fw: 35, fh: 25 },
    blood: { w: "--qp-blood-w", h: "--qp-blood-h", fw: 25, fh: 25 },
    signature: { w: "--qp-sign-w", h: "--qp-sign-h", fw: 200, fh: 100 },
  };

  var ASSET_URLS = {
    logoLeft: "/mugil-logo.png",
    logoRight: "/globe-logo.png",
    eye: "/eye-donation.png",
    blood: "/blood-donation.png",
    // Authorised signature (original JPG, shown only when "Include Digital
    // Signature" is ticked). Fixed path — never taken from form input.
    signature: "/rajappa-sign.jpg",
  };

  var SIGNATURE_ERROR_MESSAGE =
    "Unable to load the digital signature. Please check the signature image or switch to manual signature mode.";

  var assetSizes = {};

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

    return dd + "/" + mm + "/" + yyyy;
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

  function getItemTotal(item) {
    var qty = toNumber(pick(item, ["qty", "quantity"], 0));
    var rate = toNumber(pick(item, ["rate", "price", "unitRate"], 0));
    return qty * rate;
  }

  function normalizeTerm(term) {
    if (term === null || term === undefined) return "";
    if (typeof term === "string") return term;
    return pick(term, ["text", "value", "label"], "");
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

  /* =======================================================================
     CSRF COOKIE READER
     ======================================================================= */

  function readCookie(name) {
    var match = document.cookie.match(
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
     ASSET READINESS (images + fonts)
     ======================================================================= */

  function waitForAssets(scope) {
    var tasks = [];

    if (document.fonts && document.fonts.ready) {
      tasks.push(
        document.fonts.ready.catch(function () {
          return null;
        }),
      );
    }

    Array.prototype.slice
      .call(scope.querySelectorAll("img"))
      .forEach(function (img) {
        if (img.complete) return; // loaded, or permanently broken
        tasks.push(
          new Promise(function (resolve) {
            img.addEventListener("load", resolve, { once: true });
            img.addEventListener("error", resolve, { once: true });
          }),
        );
      });

    var timeout = new Promise(function (resolve) {
      setTimeout(resolve, 15000);
    });

    return Promise.race([Promise.all(tasks), timeout]);
  }

  /* =======================================================================
     PDF BUILDER
     ======================================================================= */

  /* Clone one on-screen .qp-page into a clean, integer-sized copy for the
     PDF. Screen-only decoration (border, shadow, margin) is removed so it
     cannot add height or show up as a line in the PDF. Header, content and
     footer are absolutely positioned inside the page, so they are untouched.
     Logo images carry explicit pixel width/height (see buildLogoBox), so the
     clone has exactly the same logo geometry as the live preview and does
     not rely on object-fit support in html2canvas. */
  function createExportPage(pageEl) {
    var clone = pageEl.cloneNode(true);

    clone.style.width = PDF_PAGE_PX.width + "px";
    clone.style.height = PDF_PAGE_PX.height + "px";
    clone.style.margin = "0";
    clone.style.border = "none";
    clone.style.boxShadow = "none";
    clone.style.overflow = "hidden";

    return clone;
  }

  function buildPdfBlob(pagesHost, filename) {
    if (!pagesHost) {
      return Promise.reject(
        new Error("PDF generation failed: pages host element was not found."),
      );
    }

    return Promise.all([loadHtml2Pdf(), waitForAssets(pagesHost)]).then(
      function (loaded) {
        var html2pdf = loaded[0];

        var pageEls = Array.prototype.slice.call(
          pagesHost.querySelectorAll(".qp-page"),
        );

        if (!pageEls.length) {
          throw new Error(
            "PDF generation failed: no quotation pages were found.",
          );
        }

        var options = {
          margin: 0,
          filename: filename || "quotation.pdf",
          image: { type: "jpeg", quality: 0.98 },
          html2canvas: {
            scale: 2,
            useCORS: true,
            backgroundColor: "#ffffff",
            logging: false,
            scrollX: 0,
            scrollY: 0,
            imageTimeout: 15000,
          },
          jsPDF: {
            unit: "mm",
            format: "a4",
            orientation: "portrait",
          },
          // Every page is rasterised on its own, so html2pdf must not try to
          // insert its own page-break spacers inside a page.
          pagebreak: { mode: [] },
        };

        // html2canvas captures at the current scroll offset; start from 0.
        var previousScrollX = window.pageXOffset || 0;
        var previousScrollY = window.pageYOffset || 0;
        window.scrollTo(0, 0);

        // Off-screen holder: html2pdf reads the source element's offsetWidth,
        // so the page copies must be attached to the document while it runs.
        // Only the .qp-page copies go in here — the toolbar, the Save popup,
        // its overlay and the toasts are never part of an export capture.
        var holder = document.createElement("div");
        holder.style.position = "fixed";
        holder.style.left = "-100000px";
        holder.style.top = "0";
        holder.style.width = PDF_PAGE_PX.width + "px";
        holder.style.pointerEvents = "none";
        document.body.appendChild(holder);

        var exportPages = pageEls.map(function (pageEl) {
          var clone = createExportPage(pageEl);
          holder.appendChild(clone);
          return clone;
        });

        function cleanup() {
          if (holder.parentNode) {
            holder.parentNode.removeChild(holder);
          }
          window.scrollTo(previousScrollX, previousScrollY);
        }

        // One canvas per .qp-page, one PDF page per canvas — instead of
        // capturing the whole .qp-pages column as a single tall image and
        // letting html2pdf slice it.
        var worker = html2pdf().set(options);

        exportPages.forEach(function (pageNode, index) {
          if (index === 0) {
            worker = worker.from(pageNode).toContainer().toCanvas().toPdf();
          } else {
            worker = worker
              .get("pdf")
              .then(function (pdf) {
                pdf.addPage();
              })
              .from(pageNode)
              .toContainer()
              .toCanvas()
              .toPdf();
          }
        });

        return worker
          .get("pdf")
          .then(function (pdf) {
            var actualPages = pdf.internal.getNumberOfPages();

            if (actualPages !== exportPages.length) {
              console.warn(
                "[QuotationPrint] PDF has " +
                  actualPages +
                  " page(s) but " +
                  exportPages.length +
                  " were expected.",
              );
            }

            return worker.outputPdf("blob");
          })
          .then(
            function (blob) {
              cleanup();
              return blob;
            },
            function (error) {
              cleanup();
              throw error;
            },
          );
      },
    );
  }

  /* =======================================================================
     LOCAL SAVE HELPERS (File System Access API + fallback)
     ======================================================================= */

  function supportsSavePicker() {
    return (
      typeof window.showSaveFilePicker === "function" &&
      window.isSecureContext === true
    );
  }

  /* Turns what the user typed into a safe base file name (no extension). */
  function sanitizeFileBase(name) {
    var cleaned = String(name == null ? "" : name)
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f\\/:*?"<>|]/g, "")
      .replace(/\.pdf\s*$/i, "")
      .replace(/\s+/g, " ")
      .replace(/^[\s.]+|[\s.]+$/g, "");

    return cleaned.slice(0, 120);
  }

  function writeBlobToHandle(handle, blob) {
    return handle.createWritable().then(function (writable) {
      return writable
        .write(blob)
        .then(function () {
          return writable.close();
        })
        .catch(function (error) {
          return Promise.resolve(
            writable.abort && writable.abort(),
          )
            .catch(function () {})
            .then(function () {
              throw error;
            });
        });
    });
  }

  function downloadBlob(blob, filename) {
    var url = URL.createObjectURL(blob);

    var link = document.createElement("a");
    link.href = url;
    link.download = filename;
    link.style.display = "none";

    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);

    setTimeout(function () {
      URL.revokeObjectURL(url);
    }, 10000);
  }

  /* =======================================================================
     COLUMN SCHEMA: RESOLVE + VALIDATE
     ======================================================================= */

  function cloneDefaultColumns() {
    return DEFAULT_COLUMNS.map(function (c) {
      var copy = {};
      Object.keys(c).forEach(function (k) {
        copy[k] = c[k];
      });
      return copy;
    });
  }

  function findDefaultByKey(key) {
    for (var i = 0; i < DEFAULT_COLUMNS.length; i++) {
      if (DEFAULT_COLUMNS[i].key === key) return DEFAULT_COLUMNS[i];
    }
    return null;
  }

  function minColumnWidth(col) {
    if (col.type === "serial") return 4;
    if (col.key === "description") return 15;
    if (col.type === "currency" || col.type === "amount") return 13;
    if (col.type === "date") return 9;
    return 6;
  }

  /* Scales widths to exactly 100 % while honouring per-column minimums
     (so the Description column always keeps its space). Returns false when
     the minimums alone cannot fit. */
  function normalizeColumnWidths(cols) {
    var sum = cols.reduce(function (s, c) {
      return s + c.width;
    }, 0);

    if (!(sum > 0)) return false;

    cols.forEach(function (c) {
      c.width = (c.width * 100) / sum;
    });

    for (var iteration = 0; iteration < 25; iteration++) {
      cols.forEach(function (c) {
        var min = minColumnWidth(c);
        if (c.width < min) c.width = min;
      });

      var total = cols.reduce(function (s, c) {
        return s + c.width;
      }, 0);
      var over = total - 100;

      if (Math.abs(over) < 0.0001) return true;

      var free = cols.reduce(function (s, c) {
        return s + Math.max(0, c.width - minColumnWidth(c));
      }, 0);

      if (over > 0 && free <= 0) return false;

      if (over > 0) {
        cols.forEach(function (c) {
          var slack = Math.max(0, c.width - minColumnWidth(c));
          c.width -= (over * slack) / free;
        });
      } else {
        // Under 100 (only possible through rounding): give it to Description.
        var target = cols.filter(function (c) {
          return c.key === "description";
        })[0] || cols[0];
        target.width -= over;
      }
    }

    return true;
  }

  /* Returns { columns, errors }. Never silently drops columns: anything that
     is wrong is reported in `errors` and the preview refuses to render. */
  function resolveColumns(input, data) {
    var errors = [];
    var raw = null;

    if (Array.isArray(input) && input.length) {
      raw = input;
    } else if (data && Array.isArray(data.columnConfig) && data.columnConfig.length) {
      raw = data.columnConfig;
    }

    if (!raw) {
      var defaults = cloneDefaultColumns();
      normalizeColumnWidths(defaults);
      return { columns: defaults, errors: [] };
    }

    if (raw.length > MAX_PRINTABLE_COLUMNS) {
      errors.push(
        "This document has " +
          raw.length +
          " columns, but a maximum of " +
          MAX_PRINTABLE_COLUMNS +
          " printable columns is allowed. Remove an optional column and try again.",
      );
    }

    var seenIds = {};
    var seenKeys = {};
    var cols = [];

    raw.forEach(function (src, index) {
      var position = "Column " + (index + 1);

      if (!src || typeof src !== "object") {
        errors.push(position + " is not a valid column definition.");
        return;
      }

      var id = String(src.id == null ? "" : src.id);
      var key = String(src.key == null ? "" : src.key);
      var def = findDefaultByKey(key);

      if (!COLUMN_ID_RE.test(id)) {
        errors.push(position + " has an invalid column id.");
        return;
      }
      if (seenIds[id]) {
        errors.push("Duplicate column id: " + id + ".");
        return;
      }
      if (!def && !COLUMN_KEY_RE.test(key)) {
        errors.push(position + " has an invalid field key.");
        return;
      }
      if (seenKeys[key]) {
        errors.push("Duplicate column field key: " + key + ".");
        return;
      }

      seenIds[id] = true;
      seenKeys[key] = true;

      var label = String(src.label == null ? "" : src.label).trim();
      if (!label) {
        if (def) {
          label = def.label;
        } else {
          errors.push(position + " has an empty heading.");
          return;
        }
      }
      if (label.length > MAX_LABEL_LENGTH) {
        errors.push(
          position + " heading is longer than " + MAX_LABEL_LENGTH + " characters.",
        );
        return;
      }

      var type;
      var custom;
      var required;
      var locked;

      if (def) {
        // Built-in columns keep their technical behaviour no matter what.
        type = def.type;
        custom = false;
        required = def.required;
        locked = def.locked;
      } else {
        type = String(src.type || "text");
        if (COLUMN_TYPES.indexOf(type) === -1) {
          errors.push(position + " has an unsupported data type: " + type + ".");
          return;
        }
        custom = true;
        required = false;
        locked = false;
      }

      var align = String(src.align || "");
      if (ALIGNS.indexOf(align) === -1) {
        align = def
          ? def.align
          : type === "number" || type === "decimal"
            ? "right"
            : "left";
      }

      var width = Number(src.width);
      if (!isFinite(width) || width <= 0) {
        width = def ? def.width : 10;
      }
      width = Math.min(70, Math.max(3, width));

      cols.push({
        id: id,
        key: key,
        label: label,
        type: type,
        width: width,
        required: required,
        locked: locked,
        align: align,
        custom: custom,
        order: isFinite(Number(src.order)) ? Number(src.order) : index,
        _index: index,
      });
    });

    cols.sort(function (a, b) {
      return a.order - b.order || a._index - b._index;
    });

    DEFAULT_COLUMNS.forEach(function (def) {
      if (def.required && !seenKeys[def.key]) {
        errors.push(
          'The required column "' + def.label + '" is missing from the configuration.',
        );
      }
    });

    if (!errors.length && !normalizeColumnWidths(cols)) {
      errors.push(
        "The configured column widths cannot fit on an A4 page. Reduce the number of columns or reset to the default configuration.",
      );
    }

    return { columns: cols, errors: errors };
  }

  /* =======================================================================
     LOGO / IMAGE FITTING
     -------------------------------------------------------------------------
     The artwork is scaled to fit its box using the image's own natural
     dimensions and written onto the <img> as explicit pixel width/height.
     Nothing depends on object-fit, which html2canvas does not reliably
     honour, so preview, PDF clone and print all use identical geometry.
     ======================================================================= */

  function readCssPx(varName, fallback) {
    try {
      var raw = window
        .getComputedStyle(document.documentElement)
        .getPropertyValue(varName);
      var n = parseFloat(raw);
      return isFinite(n) && n > 0 ? n : fallback;
    } catch (e) {
      return fallback;
    }
  }

  function loadImageSize(url) {
    return new Promise(function (resolve) {
      var image = new Image();

      var settled = false;

      function finish(result) {
        if (settled) return;
        settled = true;
        resolve(result);
      }

      image.onload = function () {
        finish({ url: url, w: image.naturalWidth, h: image.naturalHeight, ok: true });
      };
      image.onerror = function () {
        finish({ url: url, w: 0, h: 0, ok: false });
      };

      // Never let one slow image block the whole preview.
      setTimeout(function () {
        finish({ url: url, w: 0, h: 0, ok: false });
      }, 8000);

      image.src = url;
    });
  }

  function preloadAssets(includeSignature) {
    // The signature image is optional: it is only loaded (and only required)
    // in digital-signature mode, so a missing file never affects manual mode.
    var urls = Object.keys(ASSET_URLS)
      .filter(function (k) {
        return k !== "signature" || includeSignature === true;
      })
      .map(function (k) {
        return ASSET_URLS[k];
      });

    var fontsReady =
      document.fonts && document.fonts.ready
        ? document.fonts.ready.catch(function () {
            return null;
          })
        : Promise.resolve();

    return Promise.all([Promise.all(urls.map(loadImageSize)), fontsReady]).then(
      function (results) {
        results[0].forEach(function (r) {
          assetSizes[r.url] = r;
        });
      },
    );
  }

  function round2(n) {
    return Math.round(n * 100) / 100;
  }

  /* Returns a fixed-size box element containing the fitted, centred image. */
  function buildLogoBox(url, alt, boxName, extraClass) {
    var spec = LOGO_BOXES[boxName];
    var boxW = readCssPx(spec.w, spec.fw);
    var boxH = readCssPx(spec.h, spec.fh);
    var info = assetSizes[url];

    var drawW = boxW;
    var drawH = boxH;
    var loaded = !!(info && info.ok && info.w > 0 && info.h > 0);

    if (loaded) {
      var scale = Math.min(boxW / info.w, boxH / info.h);
      drawW = round2(info.w * scale);
      drawH = round2(info.h * scale);
    }

    var box = el("div", "qp-logo-box" + (extraClass ? " " + extraClass : ""));
    box.style.width = boxW + "px";
    box.style.height = boxH + "px";

    var img = document.createElement("img");
    img.src = url;
    img.alt = alt;
    img.width = drawW;
    img.height = drawH;
    img.style.width = drawW + "px";
    img.style.height = drawH + "px";
    if (!loaded) img.style.visibility = "hidden";

    box.appendChild(img);
    return box;
  }

  /* =======================================================================
     SAVE DOCUMENT DIALOG (pure front-end; markup lives in QuotationPrint.html)
     -------------------------------------------------------------------------
     Reusable: nothing in here is Quotation-specific. Opening / closing it
     makes no network request and never triggers the backend confirmation.
     ======================================================================= */

  function createSaveDialog() {
    var overlay = document.getElementById("qp-save-overlay");
    if (!overlay) return null;

    var els = {
      dialog: overlay.querySelector(".qp-modal"),
      close: document.getElementById("qp-save-close"),
      cancel: document.getElementById("qp-save-cancel"),
      submit: document.getElementById("qp-save-submit"),
      docType: document.getElementById("qp-save-doctype"),
      docNum: document.getElementById("qp-save-docnum"),
      input: document.getElementById("qp-save-filename"),
      error: document.getElementById("qp-save-error"),
      note: document.getElementById("qp-save-note"),
      loading: document.getElementById("qp-save-loading"),
      loadingText: document.getElementById("qp-save-loading-text"),
    };

    var isOpen = false;
    var busy = false;
    var hideTimer = null;
    var returnFocus = null;
    var submitHandler = null;

    function setHidden(node, hidden) {
      if (node) node.hidden = !!hidden;
    }

    function showError(message) {
      if (!els.error) return;
      els.error.textContent = message || "";
      setHidden(els.error, !message);
    }

    function showNote(message) {
      if (!els.note) return;
      els.note.textContent = message || "";
      setHidden(els.note, !message);
    }

    function setBusy(value, text) {
      busy = !!value;
      overlay.classList.toggle("is-busy", busy);
      els.dialog.setAttribute("aria-busy", busy ? "true" : "false");
      els.submit.disabled = busy;
      els.cancel.disabled = busy;
      els.close.disabled = busy;
      els.input.disabled = busy;
      setHidden(els.loading, !busy);
      if (busy && els.loadingText) {
        els.loadingText.textContent = text || "Working…";
      }
    }

    function focusables() {
      return Array.prototype.slice
        .call(
          els.dialog.querySelectorAll(
            "button, input, [href], select, textarea, [tabindex]:not([tabindex='-1'])",
          ),
        )
        .filter(function (n) {
          return !n.disabled && !n.hidden && n.offsetParent !== null;
        });
    }

    function onKeyDown(event) {
      if (!isOpen) return;

      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close();
        return;
      }

      if (event.key === "Tab") {
        var list = focusables();
        if (!list.length) {
          event.preventDefault();
          return;
        }
        var first = list[0];
        var last = list[list.length - 1];

        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    }

    function submit() {
      if (busy || !isOpen || !submitHandler) return;

      var base = sanitizeFileBase(els.input.value);

      if (!base) {
        showError("Please enter a file name.");
        els.input.focus();
        return;
      }

      showError("");
      // Called synchronously from the click so the native file picker is
      // still covered by the user's transient activation.
      submitHandler(base);
    }

    function open(config) {
      if (isOpen) return false; // never stack duplicate popups

      isOpen = true;
      clearTimeout(hideTimer);
      returnFocus = document.activeElement;
      submitHandler = config.onSubmit;

      els.docType.textContent = config.docType || "";
      els.docNum.textContent = config.docNumber || "—";
      els.input.value = sanitizeFileBase(config.suggestedName || "");

      showError("");
      showNote(config.note || "");
      setBusy(false);

      overlay.hidden = false;
      overlay.setAttribute("aria-hidden", "false");
      void overlay.offsetWidth; // let the opening transition run
      overlay.classList.add("is-open");

      document.addEventListener("keydown", onKeyDown, true);

      setTimeout(function () {
        els.input.focus();
        els.input.select();
      }, 40);

      return true;
    }

    function close() {
      if (!isOpen || busy) return false;

      isOpen = false;
      overlay.classList.remove("is-open");
      overlay.setAttribute("aria-hidden", "true");
      document.removeEventListener("keydown", onKeyDown, true);

      hideTimer = setTimeout(function () {
        overlay.hidden = true;
      }, 220);

      if (returnFocus && typeof returnFocus.focus === "function") {
        try {
          returnFocus.focus();
        } catch (e) {
          /* ignore */
        }
      }
      returnFocus = null;

      return true;
    }

    els.close.addEventListener("click", close);
    els.cancel.addEventListener("click", close);
    els.submit.addEventListener("click", submit);

    els.input.addEventListener("keydown", function (event) {
      if (event.key === "Enter") {
        event.preventDefault();
        submit();
      }
    });

    overlay.addEventListener("mousedown", function (event) {
      if (event.target === overlay) close();
    });

    return {
      open: open,
      close: close,
      setBusy: setBusy,
      showError: showError,
      showNote: showNote,
      isOpen: function () {
        return isOpen;
      },
    };
  }

  /* ----- toasts (screen only, never part of PDF / print) ----- */

  function showToast(message, kind, stickyMs) {
    var host = document.getElementById("qp-toast-host");
    if (!host) return;

    var toast = el("div", "qp-toast qp-toast--" + (kind || "info"));
    toast.setAttribute("role", kind === "error" ? "alert" : "status");
    toast.textContent = message;

    var dismiss = function () {
      toast.classList.remove("is-visible");
      setTimeout(function () {
        if (toast.parentNode) toast.parentNode.removeChild(toast);
      }, 250);
    };

    toast.addEventListener("click", dismiss);
    host.appendChild(toast);

    void toast.offsetWidth;
    toast.classList.add("is-visible");

    setTimeout(dismiss, stickyMs || 4000);
  }
  /* =======================================================================
     CONFIRM API CALL (cookie + CSRF)
     ======================================================================= */

  function postPdfToBackend(quotationNumber, pdfBlob, filename) {
    if (!quotationNumber) {
      return Promise.reject(
        new Error("Cannot confirm: Quotation number is missing."),
      );
    }

    if (!pdfBlob) {
      return Promise.reject(
        new Error("Cannot confirm: PDF blob is missing."),
      );
    }

    var url = CONFIRM_URL_TEMPLATE.replace(
      "{quotationNumber}",
      encodeURIComponent(quotationNumber),
    );

    var formData = new FormData();
    formData.append("pdf", pdfBlob, filename || quotationNumber + ".pdf");

    var csrfToken = readCookie("csrftoken");

    if (!csrfToken) {
      console.warn(
        "[QuotationPrint] CSRF token was not found in document.cookie.",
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
          "Network error while confirming the Quotation: " +
            (networkError && networkError.message
              ? networkError.message
              : "unknown error"),
        );
      })
      .then(async function (response) {
        var contentType =
          response.headers.get("content-type") || "";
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

  /* ============================ PUBLIC ENTRY POINT ============================ */

  function generateQuotationPrint(data, summary, columns) {
    if (!data) {
      console.error(
        "[QuotationPrint] generateQuotationPrint() called without quotation data.",
      );
      return;
    }

    var payload = {
      data: data,
      summary: summary || null,
      columns: Array.isArray(columns) ? columns : [],
      ts: Date.now(),
    };

    try {
      localStorage.setItem(PAYLOAD_KEY, JSON.stringify(payload));
    } catch (e) {
      console.error(
        "[QuotationPrint] Could not stage quotation data for the print tab:",
        e,
      );
      return;
    }

    var printTab = window.open("/QuotationPrint.html", "_blank");

    if (!printTab) {
      console.error(
        "[QuotationPrint] Pop-up was blocked by the browser.",
      );
      window.alert(
        "Your browser blocked the Quotation print preview pop-up. Please allow pop-ups for this site and try again.",
      );
    }
  }

  if (typeof window !== "undefined") {
    window.generateQuotationPrint = generateQuotationPrint;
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
          "qp-error",
          "No quotation data was found for this print preview. Please go back to the quotation form and use its " +
            '"Print / Save as PDF" action again.',
        ),
      );
      return;
    }

    var resolved = resolveColumns(payload.columns, payload.data);

    if (resolved.errors.length) {
      var box = el("div", "qp-error");
      var title = el("p", "");
      title.textContent =
        "The quotation column configuration is invalid, so the preview cannot be generated.";
      box.appendChild(title);

      var list = el("ul", "qp-error__list");
      resolved.errors.forEach(function (message) {
        var li = document.createElement("li");
        li.textContent = message; // textContent: never interpreted as HTML
        list.appendChild(li);
      });
      box.appendChild(list);

      root.appendChild(box);
      return;
    }

    startPreview(root, payload, resolved.columns);
  });

  /* Digital signature is ONLY used when the flag is strictly boolean true. */
  function wantsDigitalSignature(data) {
    return !!data && data.includeDigitalSignature === true;
  }

  function signatureImageReady() {
    var info = assetSizes[ASSET_URLS.signature];
    return !!(info && info.ok && info.w > 0 && info.h > 0);
  }

  function renderSignatureError(root, onRetry) {
    var box = el("div", "qp-error");

    var message = el("p", "");
    message.textContent = SIGNATURE_ERROR_MESSAGE;
    box.appendChild(message);

    var actions = el("div", "qp-error__actions");

    var retry = el("button", "qp-btn qp-btn--primary", "Retry");
    retry.type = "button";
    retry.addEventListener("click", onRetry);

    var back = el("button", "qp-btn qp-btn--ghost", "Close");
    back.type = "button";
    back.addEventListener("click", function () {
      window.close();
    });

    actions.appendChild(retry);
    actions.appendChild(back);
    box.appendChild(actions);

    var hint = el("p", "qp-error__hint");
    hint.textContent =
      "Close this tab, return to the form and untick “Include Digital Signature” to sign manually.";
    box.appendChild(hint);

    root.appendChild(box);
  }

  // Wait for logos + fonts (+ the signature, when selected) first so
  // measurement, preview, PDF and print all use the same, final geometry.
  function startPreview(root, payload, columns) {
    var withSignature = wantsDigitalSignature(payload.data);

    return preloadAssets(withSignature)
      .catch(function (error) {
        console.warn("[QuotationPrint] Asset preload problem:", error);
      })
      .then(function () {
        if (withSignature && !signatureImageReady()) {
          // Never silently produce an unsigned document in digital mode.
          root.textContent = "";
          renderSignatureError(root, function () {
            root.textContent = "";
            startPreview(root, payload, columns);
          });
          return;
        }

        buildDocument(root, payload.data, payload.summary, columns);
      });
  }

  /* ============================ BLOCK BUILDERS ============================ */

  function buildHeaderNode(companyName) {
    var header = el("div", "qp-header");

    var logoLeft = el("div", "qp-logo");
    logoLeft.appendChild(
      buildLogoBox(
        ASSET_URLS.logoLeft,
        "Mugil Engineering Industry",
        "header",
        "qp-logo-box--header",
      ),
    );

    var center = el(
      "div",
      "qp-header__center",
      "<h1>" +
        escapeHtml(companyName) +
        '</h1><p class="qp-header__meta">' +
        escapeHtml(LETTERHEAD.regNo) +
        '</p><p class="qp-header__meta">' +
        escapeHtml(LETTERHEAD.gstin) +
        "</p>",
    );

    var logoRight = el("div", "qp-logo qp-logo--right");
    logoRight.appendChild(
      buildLogoBox(ASSET_URLS.logoRight, "MEI", "header", "qp-logo-box--header"),
    );

    header.appendChild(logoLeft);
    header.appendChild(center);
    header.appendChild(logoRight);

    var wrap = el("div", "");

    // Colour / thickness of the rule live in QuotationPrint.css (.qp-header-rule).
    var headerRule = el("div", "qp-header-rule");

    wrap.appendChild(header);
    wrap.appendChild(headerRule);

    return wrap;
  }

  function buildFooterNode() {
    var wrap = el("div", "");

    // Colour / thickness of the rule live in QuotationPrint.css (.qp-footer-rule).
    wrap.appendChild(el("div", "qp-footer-rule"));

    var footer = el("div", "qp-footer");

    footer.appendChild(
      el("p", "qp-footer__address", escapeHtml(LETTERHEAD.address)),
    );

    footer.appendChild(
      el(
        "p",
        "qp-footer__address",
        "Unit 2 :S.F. No: 436 / 5A, Near B K Bharath Township, Thanjavur Main Road, Valavanthankottai, Trichy - 620015",
      ),
    );

    footer.appendChild(
      el(
        "p",
        "qp-footer__contact",
        "<strong>Cell :</strong> " +
          escapeHtml(LETTERHEAD.phones.join(", ")) +
          "&nbsp;&nbsp;<strong>Email :</strong> " +
          escapeHtml(LETTERHEAD.email),
      ),
    );

    var taglineRow = el("div", "qp-footer__tagline-row");

    var tagline = el(
      "p",
      "qp-footer__tagline",
      escapeHtml(LETTERHEAD.tagline),
    );

    taglineRow.appendChild(
      buildLogoBox(
        ASSET_URLS.eye,
        "Eye Donation",
        "eye",
        "qp-footer__logo qp-footer__logo--eye",
      ),
    );
    taglineRow.appendChild(tagline);
    taglineRow.appendChild(
      buildLogoBox(
        ASSET_URLS.blood,
        "Blood Donation",
        "blood",
        "qp-footer__logo qp-footer__logo--blood",
      ),
    );

    footer.appendChild(taglineRow);
    wrap.appendChild(footer);

    return wrap;
  }
  function buildDocTitleNode(pageWidthPx, marginLeftPx) {
    var node = el("h2", "qp-doc-title", "QUOTATION");

    node.style.position = "relative";
    node.style.width = pageWidthPx + "px";
    node.style.marginLeft = -marginLeftPx + "px";
    node.style.marginRight = "0";

    return node;
  }

  function buildMetaRowNode(data) {
    return el(
      "div",
      "qp-meta-row",
      "<div>" +
        "<p><strong>Date:</strong> " +
        escapeHtml(fmtDate(data.quotationDate)) +
        "</p>" +
        "<p><strong>Quotation No:</strong> " +
        escapeHtml(data.quotationNumber || "—") +
        "</p>" +
        "</div>",
    );
  }

  function buildCustomerNode(vendor) {
    var companyName = pick(vendor, ["companyName", "company", "name"]);

    var gstNumber = pick(vendor, [
      "gst",
      "gstNumber",
      "gstNo",
      "gstin",
      "GSTNumber",
      "GSTIN",
    ]);

    var addressLine1 = pick(vendor, [
      "addressLine1",
      "address1",
      "address",
    ]);

    var addressLine2 = pick(vendor, [
      "addressLine2",
      "address2",
    ]);

    var city = pick(vendor, ["city", "town"]);
    var state = pick(vendor, ["state", "stateName"]);

    var pincode = pick(vendor, [
      "pincode",
      "pinCode",
      "postalCode",
      "zipCode",
    ]);

    var attn = pick(vendor, [
      "attention",
      "attn",
      "contactPerson",
    ]);

    var phone = pick(vendor, [
      "phone",
      "phoneNumber",
      "mobile",
    ]);

    var email = pick(vendor, ["email"]);

    var html = '<p class="qp-to-label"><strong>To:</strong></p>';

    if (companyName) {
      html +=
        '<p class="qp-customer__name">' +
        escapeHtml(companyName) +
        "</p>";
    }

    if (gstNumber) {
      html +=
        "<p>GST: " +
        escapeHtml(gstNumber) +
        "</p>";
    }

    if (addressLine1) {
      html += "<p>" + escapeHtml(addressLine1) + "</p>";
    }

    if (addressLine2) {
      html += "<p>" + escapeHtml(addressLine2) + "</p>";
    }

    if (city) {
      html += "<p>" + escapeHtml(city) + "</p>";
    }

    if (state || pincode) {
      html +=
        "<p>" +
        (state ? escapeHtml(state) : "") +
        (state && pincode ? " - " : "") +
        (pincode ? escapeHtml(pincode) : "") +
        "</p>";
    }

    if (attn) {
      html +=
        "<p>Attn: " +
        escapeHtml(attn) +
        "</p>";
    }

    if (phone) {
      html +=
        "<p>Phone: " +
        escapeHtml(phone) +
        "</p>";
    }

    if (email) {
      html +=
        "<p>Email: " +
        escapeHtml(email) +
        "</p>";
    }

    return el("div", "qp-customer", html);
  }

  function buildSubjectNode(subject) {
    return el(
      "p",
      "qp-subject",
      "<strong>Subject:</strong> " + escapeHtml(subject),
    );
  }

  function buildSalutationNode() {
    return el("p", "qp-salutation", "Dear Sir/Madam,");
  }

  function buildIntroNode(intro) {
    return el("p", "qp-intro", escapeHtml(intro));
  }

  function buildLeadInNode() {
    return el(
      "p",
      "qp-lead-in",
      "We are pleased to submit our competitive quotation as detailed below:",
    );
  }

  function buildSectionHeadingNode(text) {
    return el("h3", "qp-section-heading", escapeHtml(text));
  }

  /* ====================== COLUMN-DRIVEN TABLE BUILDERS ====================== */

  function safeAlign(align) {
    return ALIGNS.indexOf(align) === -1 ? "left" : align;
  }

  /* <table> + <colgroup> generated from the column schema (widths sum to 100%). */
  function makeItemsTable(columns) {
    var table = el("table", "qp-items-table");
    var colgroup = document.createElement("colgroup");

    columns.forEach(function (c) {
      var col = document.createElement("col");
      col.style.width = c.width.toFixed(4) + "%";
      colgroup.appendChild(col);
    });

    table.appendChild(colgroup);
    return table;
  }

  function buildItemsTableHeaderRow(columns) {
    var html = columns
      .map(function (c) {
        return (
          '<th style="text-align:' +
          safeAlign(c.align) +
          '">' +
          escapeHtml(c.label) +
          "</th>"
        );
      })
      .join("");

    return el("tr", "", html);
  }

  function getColumnValue(item, col) {
    if (col.custom) {
      var store =
        item && (item.customValues || item.custom_values)
          ? item.customValues || item.custom_values
          : null;
      // Preferred: item.customValues[columnId]. The quotation form stores
      // custom values directly on the row under the column id, so read that too.
      var v = store ? store[col.id] : undefined;
      if (v === undefined || v === null || v === "") {
        v = item ? item[col.id] : "";
      }
      return v === undefined || v === null ? "" : v;
    }

    return pick(item, FIELD_ALIASES[col.key] || [col.key], "");
  }

  function formatCell(col, item, idx) {
    var value;

    switch (col.type) {
      case "serial":
        return escapeHtml(idx + 1);
      case "currency":
        return escapeHtml(fmtINR(pick(item, FIELD_ALIASES.rate, 0)));
      case "amount":
        return escapeHtml(fmtINR(getItemTotal(item)));
      case "date":
        value = getColumnValue(item, col);
        return value === "" ? "—" : escapeHtml(fmtDate(value));
      case "multiline":
        value = getColumnValue(item, col);
        return value === ""
          ? "—"
          : escapeHtml(value).replace(/\r\n|\r|\n/g, "<br>");
      default:
        value = getColumnValue(item, col);
        return value === "" ? "—" : escapeHtml(value);
    }
  }

  function buildItemRow(item, idx, columns) {
    var html = columns
      .map(function (c) {
        var nowrap = c.type === "currency" || c.type === "amount";
        return (
          "<td" +
          (nowrap ? ' class="qp-nowrap"' : "") +
          ' style="text-align:' +
          safeAlign(c.align) +
          '">' +
          formatCell(c, item, idx) +
          "</td>"
        );
      })
      .join("");

    return el("tr", "", html);
  }

  function buildEmptyRow(columns) {
    return el(
      "tr",
      "",
      '<td class="qp-empty-row" colspan="' +
        columns.length +
        '">No items added</td>',
    );
  }

  /* One summary row. The value sits under the Total column wherever the user
     has placed it; the label spans the cells before it (or after it when
     Total is the first column), so colspans always add up to the column count. */
  function buildSummaryRow(columns, labelHtml, valueHtml, rowClass) {
    var totalIndex = -1;
    columns.forEach(function (c, i) {
      if (c.type === "amount") totalIndex = i;
    });
    if (totalIndex === -1) totalIndex = columns.length - 1;

    var before = totalIndex;
    var after = columns.length - totalIndex - 1;

    var html = "";

    if (before > 0) {
      html +=
        '<td colspan="' +
        before +
        '" class="qp-summary-label">' +
        labelHtml +
        "</td>";
    }

    html += '<td class="qp-summary-value">' + valueHtml + "</td>";

    if (after > 0) {
      html +=
        '<td colspan="' +
        after +
        '" class="' +
        (before > 0 ? "qp-summary-blank" : "qp-summary-label") +
        '">' +
        (before > 0 ? "" : labelHtml) +
        "</td>";
    }

    return el("tr", rowClass || "", html);
  }

  function buildSummaryRows(
    columns,
    subtotal,
    gstPercent,
    gstAmount,
    grandTotal,
  ) {
    var gstLabel =
      "GST " +
      (gstPercent !== "" && gstPercent !== undefined && gstPercent !== null
        ? "@ " + escapeHtml(gstPercent) + "%"
        : "");

    return [
      buildSummaryRow(columns, "Subtotal", escapeHtml(fmtINR(subtotal))),
      buildSummaryRow(columns, gstLabel, escapeHtml(fmtINR(gstAmount))),
      buildSummaryRow(
        columns,
        "Grand Total",
        escapeHtml(fmtINR(grandTotal)),
        "qp-grand-total-row",
      ),
    ];
  }
  function buildTechDetailsHeadingNode() {
    return buildSectionHeadingNode("Technical Details");
  }

  function buildTechSubHeadingNode(sec, idx) {
    return el(
      "p",
      "qp-tech-heading",
      idx + 1 + ". " + escapeHtml(sec.heading || "Untitled Section"),
    );
  }

  function buildTechPointNode(pt) {
    var ul = el("ul", "qp-tech-points");
    ul.appendChild(el("li", "", escapeHtml(pt)));
    return ul;
  }

  function buildTermsHeadingNode() {
    return buildSectionHeadingNode("Terms & Conditions");
  }

  function buildTermLineNode(text, number) {
    var ol = el("ol", "qp-terms-list");
    ol.setAttribute("start", String(number));
    ol.appendChild(el("li", "", escapeHtml(text)));
    return ol;
  }

  function buildClosingNode() {
    return el(
      "div",
      "qp-closing",
      '<p class="qp-closing-spaced">We look forward to receiving your valuable order.</p>' +
        '<p class="qp-closing-spaced">Thanking You,</p>',
    );
  }

  /* The signature area has the SAME fixed height in both modes (manual and
     digital), so ticking / unticking the option never moves the closing
     block. Manual mode: an empty space, no placeholder text, no image.
     Digital mode: the original JPG, fitted proportionally into a 200 x 100 px
     box using its natural width/height (explicit pixel size, no object-fit). */
  function buildSignatureNode(
    companyName,
    signatures,
    designation,
    includeSignature,
  ) {
    var sigHtml =
      "<p>For " +
      escapeHtml(companyName) +
      '</p><div class="qp-signature__space"></div><p class="qp-signature__name">' +
      escapeHtml(pick(signatures, ["preparedBy"], "")) +
      "</p>";

    if (designation) sigHtml += "<p>" + escapeHtml(designation) + "</p>";

    var node = el("div", "qp-signature", sigHtml);

    if (includeSignature) {
      var space = node.querySelector(".qp-signature__space");
      space.appendChild(
        buildLogoBox(
          ASSET_URLS.signature,
          "Authorised signature",
          "signature",
          "qp-signature__image",
        ),
      );
    }

    return node;
  }

  /* Closing text + company name + signature area + signatory label form ONE
     unbreakable block, so pagination can never split them across pages. */
  function buildClosingBlockNode(
    companyName,
    signatures,
    designation,
    includeSignature,
  ) {
    var block = el("div", "qp-closing-block");
    block.appendChild(buildClosingNode());
    block.appendChild(
      buildSignatureNode(companyName, signatures, designation, includeSignature),
    );
    return block;
  }

  /* ============================ THE PAGINATION ENGINE ============================ */

  function buildDocument(root, data, summary, columns) {
    var vendor = data.vendor || {};
    var items = Array.isArray(data.items) ? data.items : [];
    var technicalDetails = Array.isArray(data.technicalDetails)
      ? data.technicalDetails
      : [];
    var terms = Array.isArray(data.terms) ? data.terms : [];
    var signatures = data.signatures || {};
    var companyName = LETTERHEAD.name;

    /* ---- totals ---- */
    var computedSubtotal = items.reduce(function (sum, it) {
      return sum + getItemTotal(it);
    }, 0);

    var subtotal =
      summary &&
      (summary.subtotal !== undefined
        ? summary.subtotal
        : summary.subTotal);

    if (subtotal === undefined || subtotal === null) {
      subtotal = computedSubtotal;
    }

    var gstPercent =
      data.gstPercent !== undefined && data.gstPercent !== ""
        ? data.gstPercent
        : summary && summary.gstPercent != null
          ? summary.gstPercent
          : "";

    var gstAmount =
      summary && summary.gstAmount !== undefined
        ? summary.gstAmount
        : data.gstAmount !== "" && data.gstAmount !== undefined
          ? data.gstAmount
          : gstPercent !== ""
            ? (toNumber(subtotal) * toNumber(gstPercent)) / 100
            : 0;

    var grandTotal =
      summary && summary.grandTotal !== undefined
        ? summary.grandTotal
        : data.finalTotal !== "" && data.finalTotal !== undefined
          ? data.finalTotal
          : data.grandTotal !== "" && data.grandTotal !== undefined
            ? data.grandTotal
            : toNumber(subtotal) + toNumber(gstAmount);

    /* ===================================================================
       TOOLBAR  (screen only — excluded from PDF capture and from print)
       =================================================================== */

    var toolbar = el("div", "qp-toolbar");

    var status = el(
      "span",
      "qp-toolbar__status",
      "Quotation " + escapeHtml(data.quotationNumber || ""),
    );

    var retryBtn = el(
      "button",
      "qp-btn qp-btn--warn",
      "Retry confirmation",
    );
    retryBtn.type = "button";
    retryBtn.hidden = true;

    var saveBtn = el("button", "qp-btn qp-btn--save", "Save PDF");
    saveBtn.type = "button";

    var closeBtn = el("button", "qp-btn qp-btn--ghost", "Close");
    closeBtn.type = "button";
    closeBtn.addEventListener("click", function () {
      window.close();
    });

    var printBtn = el("button", "qp-btn qp-btn--primary", "🖨 Print");
    printBtn.type = "button";

    toolbar.appendChild(status);
    toolbar.appendChild(retryBtn);
    toolbar.appendChild(saveBtn);
    toolbar.appendChild(closeBtn);
    toolbar.appendChild(printBtn);

    root.appendChild(toolbar);
    /* ===================================================================
       PAGE HOST
       =================================================================== */

    var pagesHost = el("div", "qp-pages");
    root.appendChild(pagesHost);

    /* ===================================================================
       GEOMETRY
       =================================================================== */

    var pageWidthPx = PAGE_MM.width * MM_TO_PX;
    var pageHeightPx = PAGE_MM.height * MM_TO_PX;
    var marginTopPx = PAGE_MM.marginTop * MM_TO_PX;
    var marginLeftPx = PAGE_MM.marginLeft * MM_TO_PX;
    var marginRightPx = PAGE_MM.marginRight * MM_TO_PX;
    var marginBottomPx = PAGE_MM.marginBottom * MM_TO_PX;
    var footerGapPx = PAGE_MM.footerGap * MM_TO_PX;
    var headerGapPx = PAGE_MM.headerGap * MM_TO_PX;
    var contentWidthPx = pageWidthPx - marginLeftPx - marginRightPx;

    /* ===================================================================
       MEASUREMENT SANDBOX
       =================================================================== */

    var sandbox = el("div", "");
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

    function measureTableChunk(rows) {
      var t = makeItemsTable(columns);
      var tb = el("tbody");

      rows.forEach(function (r) {
        tb.appendChild(r);
      });

      t.appendChild(tb);
      var h = measure(t);

      rows.forEach(function (r) {
        tb.removeChild(r);
      });

      return h;
    }

    var headerNode = buildHeaderNode(companyName);
    var headerHeight = measure(headerNode);

    var footerNode = buildFooterNode();
    var footerHeight = measure(footerNode);

    var contentTopPx = marginTopPx + headerHeight + headerGapPx;
    var footerTopPx =
      pageHeightPx - marginBottomPx - footerHeight - footerGapPx;
    var availableHeightPx = footerTopPx - contentTopPx;

    if (availableHeightPx < 50) {
      availableHeightPx = Math.max(50, availableHeightPx);
    }

    /* ===================================================================
       FRONT MATTER
       =================================================================== */

    var frontMatter = [];

    function pushFM(node) {
      frontMatter.push({ node: node, height: measure(node) });
    }

    pushFM(buildDocTitleNode(pageWidthPx, marginLeftPx));
    pushFM(buildMetaRowNode(data));
    pushFM(buildCustomerNode(vendor));

    if (data.subject) pushFM(buildSubjectNode(data.subject));

    pushFM(buildSalutationNode());

    if (data.intro) pushFM(buildIntroNode(data.intro));

    pushFM(buildLeadInNode());
    pushFM(buildSectionHeadingNode("Quotation Details"));

    /* ===================================================================
       ITEMS TABLE
       =================================================================== */

    var tableHeaderRow = buildItemsTableHeaderRow(columns);

    var tableHeaderHeight = (function () {
      var t = makeItemsTable(columns);
      var thead = el("thead");

      thead.appendChild(tableHeaderRow);
      t.appendChild(thead);

      var h = measure(t);

      thead.removeChild(tableHeaderRow);
      return h;
    })();

    var rowNodes = items.length
      ? items.map(function (item, idx) {
          return buildItemRow(item, idx, columns);
        })
      : [buildEmptyRow(columns)];

    var rowHeights = rowNodes.map(function (tr) {
      return measureTableChunk([tr]);
    });

    var summaryRows = buildSummaryRows(
      columns,
      subtotal,
      gstPercent,
      gstAmount,
      grandTotal,
    );

    var summaryHeight = measureTableChunk(summaryRows);

    /* ===================================================================
       AFTER-TABLE BLOCKS
       =================================================================== */

    var afterTable = [];

    function pushAT(node) {
      afterTable.push({ node: node, height: measure(node) });
    }

    if (technicalDetails.length) {
      pushAT(buildTechDetailsHeadingNode());

      technicalDetails.forEach(function (sec, idx) {
        pushAT(buildTechSubHeadingNode(sec, idx));

        (sec.points || []).forEach(function (pt) {
          if (pt) pushAT(buildTechPointNode(pt));
        });
      });
    }

    if (terms.length) {
      pushAT(buildTermsHeadingNode());

      terms.forEach(function (term, idx) {
        var text = normalizeTerm(term);
        if (text) pushAT(buildTermLineNode(text, idx + 1));
      });
    }

    pushAT(
      buildClosingBlockNode(
        companyName,
        signatures,
        data.designation,
        wantsDigitalSignature(data) && signatureImageReady(),
      ),
    );

    document.body.removeChild(sandbox);

    /* ===================================================================
       PACKING
       =================================================================== */

    var pages = [[]];
    var remaining = availableHeightPx;

    function packGeneric(blocks) {
      var curPage = pages[pages.length - 1];

      blocks.forEach(function (b) {
        if (curPage.length > 0 && b.height > remaining) {
          pages.push([]);
          curPage = pages[pages.length - 1];
          remaining = availableHeightPx;
        }

        curPage.push(b.node);
        remaining -= b.height;
      });
    }

    packGeneric(frontMatter);

    var tableChunks = [];

    function openFreshTablePageIfNeeded(forceNewPage) {
      if (forceNewPage || remaining - tableHeaderHeight < 0) {
        pages.push([]);
        remaining = availableHeightPx;
      }

      remaining -= tableHeaderHeight;
    }

    openFreshTablePageIfNeeded(false);

    var curChunk = {
      pageIndex: pages.length - 1,
      rows: [],
      includeSummary: false,
    };

    rowNodes.forEach(function (tr, idx) {
      var rh = rowHeights[idx];

      if (remaining - rh < 0) {
        tableChunks.push(curChunk);
        openFreshTablePageIfNeeded(true);

        curChunk = {
          pageIndex: pages.length - 1,
          rows: [],
          includeSummary: false,
        };
      }

      curChunk.rows.push(tr);
      remaining -= rh;
    });

    if (remaining - summaryHeight < 0) {
      tableChunks.push(curChunk);
      openFreshTablePageIfNeeded(true);

      curChunk = {
        pageIndex: pages.length - 1,
        rows: [],
        includeSummary: true,
      };
    } else {
      curChunk.includeSummary = true;
      remaining -= summaryHeight;
    }

    tableChunks.push(curChunk);

    tableChunks.forEach(function (chunk) {
      var table = makeItemsTable(columns);
      var thead = el("thead");

      thead.appendChild(tableHeaderRow.cloneNode(true));
      table.appendChild(thead);

      var tbody = el("tbody");

      chunk.rows.forEach(function (r) {
        tbody.appendChild(r);
      });

      if (chunk.includeSummary) {
        summaryRows.forEach(function (r) {
          tbody.appendChild(r);
        });
      }

      table.appendChild(tbody);
      pages[chunk.pageIndex].push(table);
    });

    packGeneric(afterTable);

    /* ===================================================================
       RENDER EXPLICIT A4 PAGES
       =================================================================== */

    pages.forEach(function (pageNodes, idx) {
      var pageEl = el("div", "qp-page");
      pageEl.style.width = pageWidthPx + "px";
      pageEl.style.height = pageHeightPx + "px";

      var headerClone =
        idx === 0 ? headerNode : headerNode.cloneNode(true);
      headerClone.style.position = "absolute";
      headerClone.style.top = marginTopPx + "px";
      headerClone.style.left = marginLeftPx + "px";
      headerClone.style.right = marginRightPx + "px";

      var contentWrap = el("div", "qp-content");
      contentWrap.style.position = "absolute";
      contentWrap.style.top = contentTopPx + "px";
      contentWrap.style.left = marginLeftPx + "px";
      contentWrap.style.right = marginRightPx + "px";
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
      footerClone.style.right = marginRightPx + "px";
      footerClone.style.bottom = marginBottomPx + "px";
      footerClone.style.height = footerHeight + "px";

      pageEl.appendChild(headerClone);
      pageEl.appendChild(contentWrap);
      pageEl.appendChild(footerClone);

      pagesHost.appendChild(pageEl);
    });

    function pageStatusText() {
      return (
        "Quotation " +
        (data.quotationNumber || "") +
        " — " +
        pages.length +
        " page" +
        (pages.length > 1 ? "s" : "")
      );
    }

    status.textContent = pageStatusText();

    /* ===================================================================
       SAVE DOCUMENT POPUP + SAVE AS + CONFIRM
       -------------------------------------------------------------------
       Save PDF button  -> popup only (no PDF work, no network).
       Popup "Save As"  -> native picker -> PDF -> write -> (success) ->
                           backend confirmation with the SAME blob.
       Cancel / ×       -> nothing is downloaded or confirmed.
       =================================================================== */

    var dialog = createSaveDialog();

    var pdfBusy = false;
    var confirmBusy = false;
    var lastSaved = null; // { blob, filename } kept for the confirmation retry

    function refreshButtons() {
      var locked = pdfBusy || confirmBusy;
      saveBtn.disabled = locked;
      retryBtn.disabled = confirmBusy;
    }

    function confirmWithBackend() {
      if (confirmBusy || !lastSaved) return Promise.resolve();

      confirmBusy = true;
      retryBtn.hidden = true;
      refreshButtons();
      status.textContent =
        pageStatusText() + " — Saved locally. Confirming with server…";

      return postPdfToBackend(
        data.quotationNumber,
        lastSaved.blob,
        lastSaved.filename,
      )
        .then(function () {
          status.textContent =
            "Quotation " +
            (data.quotationNumber || "") +
            " — Confirmed ✓  (PDF saved)";
          showToast("Quotation confirmed on the server.", "success");
        })
        .catch(function (error) {
          console.error("[QuotationPrint] Confirmation failed:", error);

          status.textContent =
            pageStatusText() + " — Saved locally, NOT confirmed";
          retryBtn.hidden = false;

          showToast(
            "The PDF was saved on your computer, but the Quotation could not be confirmed on the server. " +
              (error && error.message ? error.message : "Unknown error.") +
              " Use “Retry confirmation”.",
            "error",
            9000,
          );
        })
        .then(function () {
          confirmBusy = false;
          refreshButtons();
        });
    }

    /* Runs synchronously inside the popup's Save As click, so the native
       picker is opened while the user's click activation is still valid —
       BEFORE the (slow) PDF generation starts. A new picker is requested
       every time; no file handle is ever reused. */
    function startSaveAs(baseName) {
      if (pdfBusy || confirmBusy) return;

      var filename = baseName + ".pdf";
      var pickerAvailable = supportsSavePicker();
      var pickerPromise;

      if (pickerAvailable) {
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
      } else {
        pickerPromise = Promise.resolve(null);
      }

      pdfBusy = true;
      refreshButtons();
      dialog.showError("");
      dialog.setBusy(
        true,
        pickerAvailable ? "Choose where to save the file…" : "Generating PDF…",
      );

      pickerPromise
        .then(
          function (handle) {
            return { handle: handle, cancelled: false };
          },
          function (error) {
            // Closing the native dialog is a normal cancellation, not an error.
            if (error && error.name === "AbortError") {
              return { cancelled: true };
            }

            // Picker blocked (iframe, policy, …): fall back to a normal download.
            console.warn("[QuotationPrint] Save picker unavailable:", error);
            return { handle: null, cancelled: false, pickerFailed: true };
          },
        )
        .then(function (selection) {
          if (selection.cancelled) return { cancelled: true };

          dialog.setBusy(true, "Generating PDF…");

          return buildPdfBlob(pagesHost, filename).then(function (blob) {
            if (!blob || !blob.size) {
              throw new Error("The generated PDF was empty.");
            }

            if (selection.handle) {
              dialog.setBusy(true, "Saving file…");
              return writeBlobToHandle(selection.handle, blob).then(
                function () {
                  return {
                    cancelled: false,
                    blob: blob,
                    savedName: selection.handle.name || filename,
                    viaPicker: true,
                  };
                },
              );
            }

            downloadBlob(blob, filename);
            return {
              cancelled: false,
              blob: blob,
              savedName: filename,
              viaPicker: false,
              pickerFailed: !!selection.pickerFailed,
            };
          });
        })
        .then(
          function (result) {
            pdfBusy = false;
            dialog.setBusy(false);
            refreshButtons();

            if (result.cancelled) return null; // popup stays open, no message

            dialog.close();

            if (result.viaPicker) {
              showToast("PDF saved successfully.", "success");
            } else {
              showToast(
                "PDF download started. Your browser decides where it is stored (usually the Downloads folder).",
                "info",
                6000,
              );
            }

            lastSaved = { blob: result.blob, filename: result.savedName };
            return confirmWithBackend();
          },
          function (error) {
            console.error("[QuotationPrint] Save failed:", error);

            pdfBusy = false;
            dialog.setBusy(false);
            refreshButtons();

            // Nothing was saved, so nothing is confirmed.
            dialog.showError(
              "The PDF could not be saved. " +
                (error && error.message ? error.message : "Please try again."),
            );
            status.textContent = pageStatusText() + " — Save failed";
          },
        );
    }

    function openSaveDialog() {
      if (pdfBusy || confirmBusy) return;

      if (!data.quotationNumber) {
        status.textContent =
          "Quotation — Save failed (missing quotation number)";
        window.alert("Cannot save the PDF: Quotation number is missing.");
        return;
      }

      if (!dialog) {
        console.error(
          "[QuotationPrint] Save Document popup markup (#qp-save-overlay) is missing from QuotationPrint.html.",
        );
        window.alert(
          "The Save Document popup could not be loaded. Please reload this page.",
        );
        return;
      }

      dialog.open({
        docType: "Quotation",
        docNumber: data.quotationNumber,
        suggestedName: String(data.quotationNumber),
        note: supportsSavePicker()
          ? ""
          : "This browser can’t open a Save As folder picker here, so the PDF will be downloaded to the location your browser is set to use. A website cannot force the native Save As dialog in every browser.",
        onSubmit: startSaveAs,
      });
    }

    saveBtn.addEventListener("click", openSaveDialog);
    retryBtn.addEventListener("click", confirmWithBackend);

    /* Print opens the browser print dialog for the live pages. The toolbar,
       popup, overlay and toasts are hidden by @media print rules. It does
       not confirm the quotation — confirmation belongs to Save PDF. */
    printBtn.addEventListener("click", function () {
      waitForAssets(pagesHost).then(function () {
        window.print();
      });
    });
  }
})();