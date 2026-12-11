/* =========================================================================
   PurchaseOrderPrint.js
   -------------------------------------------------------------------------
   Standalone Purchase Order print / PDF system.

   This file is completely independent from:

     - PurchaseOrderForm.jsx
     - PurchaseOrderPreview.jsx
     - PrintLayout.jsx
     - DocumentPage.jsx
     - print.css
     - QuotationPrint.js

   PUBLIC API
   -------------------------------------------------------------------------
     generatePurchaseOrderPrint(data, summary, columns)

   The existing Purchase Order form supplies its existing:
     - data
     - summary
     - columns

   No Purchase Order business logic is changed here.

   PAGINATION METHOD
   -------------------------------------------------------------------------
   This uses the same measured-DOM pagination approach as the working
   Quotation print system:

     1. Build real DOM blocks.
     2. Render them in an off-screen measurement sandbox.
     3. Measure their actual browser-rendered heights.
     4. Measure header/footer heights.
     5. Calculate the usable A4 content area.
     6. Pack normal blocks into pages.
     7. Pack Purchase Order table rows individually.
     8. Repeat the table header on continuation pages.
     9. Create every A4 page explicitly.
    10. Place the header/footer inside every explicit page.
    11. Add remaining-space spacer only to the final page.

   Browser automatic document pagination is therefore not relied upon
   for the logical page structure.

   PDF SAVE + STATUS CONFIRM
   -------------------------------------------------------------------------
   When the user clicks "🖨 Print / Save as PDF":

     1. The rendered .pop-pages element is converted to a PDF blob
        in-browser using html2pdf.js (loaded lazily on first use).
     2. The PDF is downloaded locally as before.
     3. The same PDF blob is POSTed to:
            /erp/purchase-orders/<poNumber>/confirm/
        which stores it under MEDIA/PO/PDF/ and flips the PO status
        from "previewed" to "confirmed".
     4. On success, the toolbar status text is updated to reflect
        the confirmed state.

   AUTHENTICATION (OPTION 3: COOKIE + CSRF)
   -------------------------------------------------------------------------
   No JWT access token is used here.

   The HttpOnly refresh cookie set by /erp/login/ is sent
   automatically by the browser on the confirm request because the
   print tab is same-origin with the React app (credentials: "include").

   Django enforces CSRF on the confirm endpoint, so the csrftoken
   cookie is forwarded as the X-CSRFToken header.
   ========================================================================= */

(function () {
  "use strict";

  var PAYLOAD_KEY = "pop-print-payload-v1";
  var ROOT_ID = "pop-print-app-root";

  /* =======================================================================
     PDF / CONFIRM CONFIG
     ======================================================================= */

  var CONFIRM_URL_TEMPLATE =
    "/api/erp/purchase-orders/{poNumber}/confirm/";

  var HTML2PDF_CDN =
    "https://cdnjs.cloudflare.com/ajax/libs/html2pdf.js/0.10.1/html2pdf.bundle.min.js";

  var html2pdfLoadingPromise = null;

  /* =======================================================================
     PAGE GEOMETRY
     ======================================================================= */

  var MM_TO_PX = 96 / 25.4;

  var PAGE_MM = {
    width: 210,
    height: 297,

    marginTop: 12,
    marginLeft: 10,
    marginRight: 10,
    marginBottom: 10,

    footerGap: 8,
    headerGap: 7,

    contentPaddingTop: 3,
    contentPaddingBottom: 5,
  };

  /* =======================================================================
     LATEST QUOTATION LETTERHEAD
     -----------------------------------------------------------------------
     This is intentionally copied from the latest Quotation print system's
     current letterhead data.

     It is kept local to this standalone PO print system so the PO print
     document remains independent from the Quotation files.
     ======================================================================= */

  var LETTERHEAD = {
    name: "Mugil Engineering Industry",
    regNo: "Udyam Reg No: UDYAM - TN - 27 - 0010156",
    gstin: "GSTIN: 33AHDPR8644K1ZX",

    address:
      "4/211, S.F. No.105, Thanjavur Main Road, Devarayanery, Assor (P.O.), Trichy - 620 015.",

    phones: [
      "98424-52887",
      "99446-51887",
      "89039-52887",
    ],

    email: "mugilengg@gmail.com",

    tagline:
      "கண்தானம் செய்வீர்!  இரத்ததானம் செய்வீர்!!",
  };

  /* =======================================================================
     ASSET URLS
     -----------------------------------------------------------------------
     Only the authorised signature image is configured here. The existing
     logo / donation images keep their current inline paths.
     ======================================================================= */

  var ASSET_URLS = {
    signature: "/rajappa-sign.jpg",
  };

  var SIGNATURE_ERROR_MESSAGE =
    "Unable to load the digital signature. Please check the signature image or switch to manual signature mode.";

  /*
   * Fallback signature layout box (px). The live values are read from the
   * --pop-sign-w / --pop-sign-h CSS variables so CSS stays the single
   * source of truth; these fallbacks match the CSS defaults.
   */
  var SIGNATURE_BOX_FALLBACK = { width: 160, height: 70 };

  /*
   * Set by the boot code once the signature JPG has loaded successfully
   * (digital-signature mode only). Holds the final, proportionally fitted
   * pixel size so preview, PDF and print render the image identically.
   */
  var signatureAsset = null;

  /* =======================================================================
     BASIC HELPERS
     ======================================================================= */

  function toNumber(value) {
    var n = Number(value);
    return isFinite(n) ? n : 0;
  }

  function formatIndianCurrency(value) {
    var n = toNumber(value);

    var parts = n.toFixed(2).split(".");
    var integerPart = parts[0];

    var sign = "";

    if (integerPart.charAt(0) === "-") {
      sign = "-";
      integerPart = integerPart.slice(1);
    }

    var lastThree = integerPart.slice(-3);
    var other = integerPart.slice(0, -3);

    if (other !== "") {
      other = other.replace(/\B(?=(\d{2})+(?!\d))/g, ",");
      integerPart = other + "," + lastThree;
    } else {
      integerPart = lastThree;
    }

    return sign + integerPart;
  }

  function formatDateDisplay(value) {
    if (!value) return "—";

    var date = new Date(value);

    if (isNaN(date.getTime())) {
      return String(value);
    }

    var day = String(date.getDate()).padStart(2, "0");
    var month = String(date.getMonth() + 1).padStart(2, "0");
    var year = date.getFullYear();

    return day + "." + month + "." + year;
  }

  function escapeHtml(value) {
    return String(value == null ? "" : value).replace(
      /[&<>"']/g,
      function (character) {
        return {
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#39;",
        }[character];
      },
    );
  }

  function pick(object, keys, fallback) {
    if (fallback === undefined) {
      fallback = "";
    }

    if (!object) {
      return fallback;
    }

    for (var i = 0; i < keys.length; i += 1) {
      var key = keys[i];

      if (
        object[key] !== undefined &&
        object[key] !== null &&
        object[key] !== ""
      ) {
        return object[key];
      }
    }

    return fallback;
  }

  function normalizeTerm(term) {
    if (term === null || term === undefined) {
      return "";
    }

    if (typeof term === "string") {
      return term;
    }

    return pick(
      term,
      ["text", "value", "label"],
      "",
    );
  }

  function el(tag, className, html) {
    var node = document.createElement(tag);

    if (className) {
      node.className = className;
    }

    if (html !== undefined) {
      node.innerHTML = html;
    }

    return node;
  }

  /* =======================================================================
     CSRF COOKIE READER
     -----------------------------------------------------------------------
     Django sets the csrftoken cookie via get_token() during /erp/login/.
     We forward it as X-CSRFToken so the csrf_protect decorator on the
     confirm view accepts the request.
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
     PDF BUILDER
     -----------------------------------------------------------------------
     WHY THIS IS NOT JUST html2pdf().from(pagesHost)
     -----------------------------------------------------------------------
     html2pdf.js does not know about our explicit .pop-page elements. It
     screenshots the whole host into ONE tall canvas and then slices that
     canvas into A4-sized strips:

         stripHeight = Math.floor(canvas.width * (297 / 210))     (canvas px)
         pdfPages    = Math.ceil(canvas.height / stripHeight)

     html2canvas sizes that canvas with Math.ceil(), and a real A4 page is
     297mm = 1122.5197 CSS px tall, which is NOT a whole number of strips:

         1 page : canvas.height = 2246   strip = 2245   ->  2 PDF pages
         2 pages: canvas.height = 4492   strip = 2245   ->  3 PDF pages
         9 pages: canvas.height = 20206  strip = 2245   -> 10 PDF pages

     The 1-2 px overshoot becomes a whole extra PDF page that contains only
     a white sliver. That is the "blank page" (it is always exactly one
     page, and it is always the last one).

     The fix is to make the screenshot's geometry exactly match the strips:

       1. Export from a private host (".pop-export-host"), never from the
          live preview: pages are cloned, every page is forced to exactly
          one strip tall (strip / scale = 1122.5 CSS px), and border,
          outline, shadow and margin are forced to zero inline, so no
          stylesheet rule (or stale cached copy of it) can leak a frame
          into the PDF.
       2. html2canvas is given an explicit width/height (794 x N * 1122.5)
          so canvas.height === N * stripHeight exactly. No Math.ceil
          overshoot, therefore exactly N PDF pages.
       3. html2pdf's "avoid-all" page-break mode is switched off. Pages are
          already explicit; avoid-all walks every element and injects
          padding <div>s whenever an element straddles a 1122px boundary.
       4. The window is scrolled to the top while capturing. html2pdf's
          capture container is position:fixed, and html2canvas offsets it
          by window.scrollY, so a scrolled preview produced shifted or
          completely blank pages.
       5. Safety net: if the PDF still ends up with more pages than there
          are .pop-page elements, the surplus trailing pages are deleted.
     ======================================================================= */

  var PDF_RENDER_SCALE = 2;

  function getPdfPageCount(pdf) {
    if (pdf && typeof pdf.getNumberOfPages === "function") {
      return pdf.getNumberOfPages();
    }

    return pdf.internal.getNumberOfPages();
  }

  function buildPdfExportHost(livePages, exportWidthPx, pagePitchCssPx) {
    var host = document.createElement("div");

    host.className = "pop-export-host";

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

      copy.style.margin = "0";
      copy.style.border = "0";
      copy.style.outline = "0";
      copy.style.boxShadow = "none";
      copy.style.background = "#ffffff";
      copy.style.flex = "none";

      /*
       * Exactly one html2pdf strip tall, so that
       * N pages === N strips with no remainder.
       */
      copy.style.height = pagePitchCssPx + "px";

      host.appendChild(copy);
    });

    return host;
  }

  function buildPdfBlob(pagesHost, filename) {
    return loadHtml2Pdf().then(function (html2pdf) {
      if (!pagesHost) {
        throw new Error(
          "PDF generation failed: pages host element was not found.",
        );
      }

      var livePages = Array.prototype.slice.call(
        pagesHost.querySelectorAll(".pop-page"),
      );

      if (!livePages.length) {
        throw new Error(
          "PDF generation failed: no pages were rendered.",
        );
      }

      var pageCount = livePages.length;

      /*
       * Reproduce html2pdf's own slicing arithmetic so the capture can be
       * made to line up with it exactly.
       */
      var exportWidthPx = Math.ceil(PAGE_MM.width * MM_TO_PX);

      var canvasWidthPx = exportWidthPx * PDF_RENDER_SCALE;

      var stripHeightPx = Math.floor(
        canvasWidthPx * (PAGE_MM.height / PAGE_MM.width),
      );

      var pagePitchCssPx = stripHeightPx / PDF_RENDER_SCALE;

      var exportHost = buildPdfExportHost(
        livePages,
        exportWidthPx,
        pagePitchCssPx,
      );

      var options = {
        margin: 0,
        filename: filename || "purchase-order.pdf",
        image: { type: "jpeg", quality: 0.98 },
        html2canvas: {
          scale: PDF_RENDER_SCALE,
          useCORS: true,
          backgroundColor: "#ffffff",
          logging: false,

          /*
           * Explicit capture size => canvas.height is exactly
           * pageCount * stripHeightPx (no Math.ceil overshoot).
           */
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

        /*
         * Pages are already explicit .pop-page elements. "avoid-all"
         * would inject padding <div>s into the capture.
         */
        pagebreak: {
          mode: [],
        },
      };

      var previousScrollX = window.pageXOffset || 0;
      var previousScrollY = window.pageYOffset || 0;

      window.scrollTo(0, 0);

      function restoreScroll() {
        window.scrollTo(previousScrollX, previousScrollY);
      }

      var worker = html2pdf()
        .set(options)
        .from(exportHost);

      return worker
        .toPdf()
        .get("pdf")
        .then(function (pdf) {
          /*
           * Safety net: never emit more PDF pages than rendered
           * .pop-page elements.
           */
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
          },
        );
    });
  }

  /* =======================================================================
     CONFIRM API CALL (cookie + CSRF)
     -----------------------------------------------------------------------
     The print tab is same-origin with the React app, so the HttpOnly
     refresh cookie set by /erp/login/ is automatically sent. CSRF is
     enforced by Django, so we forward the csrftoken cookie as the
     X-CSRFToken header. No access token is used here at all.
     ======================================================================= */
  function postPdfToBackend(poNumber, pdfBlob, filename) {
    if (!poNumber) {
      return Promise.reject(
        new Error("Cannot confirm: Purchase Order number is missing."),
      );
    }

    if (!pdfBlob) {
      return Promise.reject(
        new Error("Cannot confirm: PDF blob is missing."),
      );
    }

    var url = CONFIRM_URL_TEMPLATE.replace(
      "{poNumber}",
      encodeURIComponent(poNumber),
    );

    var formData = new FormData();

    formData.append(
      "pdf",
      pdfBlob,
      filename || poNumber + ".pdf",
    );

    var csrfToken = readCookie("csrftoken");

    if (!csrfToken) {
      console.warn(
        "[PurchaseOrderPrint] CSRF token was not found in document.cookie.",
      );
    }

    return fetch(url, {
      method: "POST",
      headers: csrfToken
        ? {
            "X-CSRFToken": csrfToken,
          }
        : {},
      body: formData,
      credentials: "include",
    })
      .catch(function (networkError) {
        // fetch() itself rejected — DNS, CORS, offline, etc.
        throw new Error(
          "Network error while confirming the Purchase Order: " +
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
              body.message ||
              body.detail ||
              JSON.stringify(body);
          } else {
            message = body || "Server rejected the PDF upload.";
          }

          throw new Error(
            "HTTP " +
              response.status +
              ": " +
              message,
          );
        }

        return body;
      });
  }

  /* =======================================================================
     PUBLIC ENTRY POINT
     ======================================================================= */

  function generatePurchaseOrderPrint(
    data,
    summary,
    columns,
  ) {
    if (!data) {
      console.error(
        "[PurchaseOrderPrint] generatePurchaseOrderPrint() called without Purchase Order data.",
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
      localStorage.setItem(
        PAYLOAD_KEY,
        JSON.stringify(payload),
      );
    } catch (error) {
      console.error(
        "[PurchaseOrderPrint] Could not stage Purchase Order data:",
        error,
      );

      return;
    }

    var printTab = window.open(
      "/PurchaseOrderPrint.html",
      "_blank",
    );

    if (!printTab) {
      console.error(
        "[PurchaseOrderPrint] Pop-up was blocked by the browser.",
      );

      window.alert(
        "Your browser blocked the Purchase Order print preview pop-up. Please allow pop-ups for this site and try again.",
      );
    }
  }

  if (typeof window !== "undefined") {
    window.generatePurchaseOrderPrint =
      generatePurchaseOrderPrint;
  }

  /* =======================================================================
     PAYLOAD READER
     ======================================================================= */

  function readPayload() {
    var raw;

    try {
      raw = localStorage.getItem(PAYLOAD_KEY);
    } catch (error) {
      if (typeof console !== "undefined") {
        console.error(
          "[PurchaseOrderPrint] Could not read payload from localStorage:",
          error,
        );
      }
      return null;
    }

    if (!raw) {
      return null;
    }

    try {
      var parsed = JSON.parse(raw);

      localStorage.removeItem(PAYLOAD_KEY);

      return parsed;
    } catch (error) {
      if (typeof console !== "undefined") {
        console.error(
          "[PurchaseOrderPrint] Payload in localStorage is corrupt:",
          error,
        );
      }
      return null;
    }
  }

  /* =======================================================================
     BOOT
     ======================================================================= */

  document.addEventListener(
    "DOMContentLoaded",
    function () {
      var root = document.getElementById(ROOT_ID);

      /*
       * If this script is loaded by the React application only to expose
       * window.generatePurchaseOrderPrint(), the root does not exist.
       *
       * Therefore nothing else runs.
       */

      if (!root) {
        return;
      }

      var payload = readPayload();

      if (!payload || !payload.data) {
        console.error(
          "[PurchaseOrderPrint] No Purchase Order payload found for print preview.",
        );

        root.appendChild(
          el(
            "p",
            "pop-error",
            'No Purchase Order data was found for this print preview. Please return to the Purchase Order form and use the "Print / Save as PDF" action again.',
          ),
        );

        return;
      }

      startDocument(root, payload);
    },
  );

  /* =======================================================================
     SIGNATURE PRELOAD + START
     -----------------------------------------------------------------------
     Digital-signature mode only. The JPG is fully loaded (and its natural
     size read) BEFORE the document is measured, so the measured heights
     match what is rendered, printed and exported to PDF.

     Manual mode (the default) never touches the image, so a missing file
     cannot affect document generation.
     ======================================================================= */

  function readCssPx(name, fallback) {
    try {
      var raw = window
        .getComputedStyle(document.documentElement)
        .getPropertyValue(name);
      var value = parseFloat(raw);

      return value > 0 ? value : fallback;
    } catch (error) {
      return fallback;
    }
  }

  function loadSignatureAsset(onSuccess, onFailure) {
    var boxWidth = readCssPx(
      "--pop-sign-w",
      SIGNATURE_BOX_FALLBACK.width,
    );

    var boxHeight = readCssPx(
      "--pop-sign-h",
      SIGNATURE_BOX_FALLBACK.height,
    );

    var image = new Image();

    image.onload = function () {
      var naturalWidth = image.naturalWidth;
      var naturalHeight = image.naturalHeight;

      if (!naturalWidth || !naturalHeight) {
        onFailure();
        return;
      }

      /* Fit inside the box, keep aspect ratio, never upscale. */
      var scale = Math.min(
        1,
        boxWidth / naturalWidth,
        boxHeight / naturalHeight,
      );

      onSuccess({
        src: ASSET_URLS.signature,
        width: Math.max(
          1,
          Math.round(naturalWidth * scale),
        ),
        height: Math.max(
          1,
          Math.round(naturalHeight * scale),
        ),
      });
    };

    image.onerror = function () {
      onFailure();
    };

    image.src = ASSET_URLS.signature;
  }

  function startDocument(root, payload) {
    var data = payload.data;

    function build() {
      buildDocument(
        root,
        data,
        payload.summary,
        payload.columns,
      );
    }

    if (data.includeDigitalSignature !== true) {
      signatureAsset = null;
      build();
      return;
    }

    function attempt() {
      loadSignatureAsset(
        function (asset) {
          signatureAsset = asset;

          while (root.firstChild) {
            root.removeChild(root.firstChild);
          }

          build();
        },
        function () {
          showSignatureError(root, attempt);
        },
      );
    }

    attempt();
  }

  function showSignatureError(root, retry) {
    while (root.firstChild) {
      root.removeChild(root.firstChild);
    }

    var box = el("div", "pop-error-box");

    box.appendChild(
      el(
        "p",
        "pop-error",
        escapeHtml(SIGNATURE_ERROR_MESSAGE),
      ),
    );

    var retryBtn = el(
      "button",
      "pop-btn pop-btn--primary",
      "Retry",
    );

    retryBtn.type = "button";
    retryBtn.addEventListener("click", retry);

    var closeBtn = el(
      "button",
      "pop-btn pop-btn--ghost",
      "Close and return to form",
    );

    closeBtn.type = "button";
    closeBtn.addEventListener("click", function () {
      window.close();
    });

    var actions = el("div", "pop-error-box__actions");
    actions.appendChild(retryBtn);
    actions.appendChild(closeBtn);
    box.appendChild(actions);

    root.appendChild(box);
  }

  /* =======================================================================
     HEADER
     -----------------------------------------------------------------------
     Latest Quotation header structure.
     ======================================================================= */

  function buildHeaderNode(companyName) {
    var wrap = el("div", "");

    var header = el(
      "div",
      "pop-header",
    );

    /* ---------------------------------------------------------------
       LEFT LOGO
       --------------------------------------------------------------- */

    var logoLeft = el(
      "div",
      "pop-logo",
      '<img src="/mugil-logo.png" alt="Mugil Engineering Industry" style="width:90px;height:90px;object-fit:contain;" />',
    );

    /* ---------------------------------------------------------------
       CENTER COMPANY INFORMATION
       --------------------------------------------------------------- */

    var center = el(
      "div",
      "pop-header__center",
    );

    center.innerHTML =
      "<h1>" +
      escapeHtml(companyName) +
      "</h1>" +
      '<p class="pop-header__meta">' +
      escapeHtml(LETTERHEAD.regNo) +
      "</p>" +
      '<p class="pop-header__meta">' +
      escapeHtml(LETTERHEAD.gstin) +
      "</p>";

    /* ---------------------------------------------------------------
       RIGHT LOGO
       --------------------------------------------------------------- */

    var logoRight = el(
      "div",
      "pop-logo",
      '<img src="/globe-logo.png" alt="MEI" style="width:90px;height:90px;object-fit:contain;" />',
    );

    header.appendChild(logoLeft);
    header.appendChild(center);
    header.appendChild(logoRight);

    var headerRule = el(
      "div",
      "pop-header-rule",
    );

    wrap.appendChild(header);
    wrap.appendChild(headerRule);

    return wrap;
  }

  /* =======================================================================
     FOOTER
     -----------------------------------------------------------------------
     Latest Quotation footer structure.
     ======================================================================= */

  function buildFooterNode() {
    var wrap = el("div", "");

    var footerRule = el(
      "div",
      "pop-footer-rule",
    );

    wrap.appendChild(footerRule);

    var footer = el(
      "div",
      "pop-footer",
    );

    footer.appendChild(
      el(
        "p",
        "pop-footer__address",
        '<strong class="pop-footer__unit">Unit 1:</strong> ' +
          escapeHtml(LETTERHEAD.address),
      ),
    );

    footer.appendChild(
      el(
        "p",
        "pop-footer__address",
        '<strong class="pop-footer__unit">Unit 2:</strong> ' +
          "S.F. No: 436 / 5A, Near B K Bharath Township, Thanjavur Main Road, Valavanthankottai, Trichy - 620015",
      ),
    );

    footer.appendChild(
      el(
        "p",
        "pop-footer__contact",
        "<strong>Cell :</strong> " +
          escapeHtml(
            LETTERHEAD.phones.join(", "),
          ) +
          "&nbsp;&nbsp;<strong>Email :</strong> " +
          escapeHtml(LETTERHEAD.email),
      ),
    );

    var taglineRow = el(
      "div",
      "pop-footer__tagline-row",
    );

    var eyeLogo = el(
      "img",
      "pop-footer__logo pop-footer__logo--eye",
    );

    eyeLogo.src = "/eye-donation.png";
    eyeLogo.alt = "Eye Donation";

    var tagline = el(
      "p",
      "pop-footer__tagline",
      escapeHtml(LETTERHEAD.tagline),
    );

    var bloodLogo = el(
      "img",
      "pop-footer__logo pop-footer__logo--blood",
    );

    bloodLogo.src = "/blood-donation.png";
    bloodLogo.alt = "Blood Donation";

    taglineRow.appendChild(eyeLogo);
    taglineRow.appendChild(tagline);
    taglineRow.appendChild(bloodLogo);

    footer.appendChild(taglineRow);

    wrap.appendChild(footer);

    return wrap;
  }

  /* =======================================================================
     DOCUMENT TITLE
     ======================================================================= */

  function buildDocTitleNode() {
    /*
     * The title must be mathematically centered on the full printable
     * A4 content width, independent of the width of any sibling block
     * (meta row, vendor block, table, etc).
     *
     * ".pop-title-wrap" spans the full content width (same left/right
     * edges as every other content block). The title itself is shifted
     * to the container's horizontal center using left: 50% and then
     * pulled back by exactly half of its own rendered width using
     * transform: translateX(-50%). This is the standard mathematically
     * correct centering technique and works regardless of the title's
     * text width, font, or letter-spacing.
     *
     * "position: relative" (rather than "position: absolute") is used
     * deliberately so the title still participates in normal document
     * flow. That keeps the measurement engine's getBoundingClientRect()
     * height reading accurate — an absolutely positioned title would
     * collapse its container's height to 0 and break pagination math.
     */

    var wrap = el(
      "div",
      "pop-title-wrap",
    );

    var title = el(
      "h2",
      "pop-doc-title",
      "PURCHASE ORDER",
    );

    wrap.appendChild(title);

    return wrap;
  }

  /* =======================================================================
     VENDOR / META AREA
     -----------------------------------------------------------------------
     This intentionally preserves the visual structure of the supplied
     previous PO PDF.
     ======================================================================= */

  function buildMetaRowNode(data) {
    var vendor = data.vendor || {};

    var companyName = pick(
      vendor,
      ["companyName", "company", "name"],
      "________________",
    );

    var address1 = pick(
      vendor,
      ["address1", "addressLine1", "address"],
      "",
    );

    var address2 = pick(
      vendor,
      ["address2", "addressLine2"],
      "",
    );

    var city = pick(
      vendor,
      ["city", "town"],
      "",
    );

    var state = pick(
      vendor,
      ["state", "stateName"],
      "",
    );

    var pincode = pick(
      vendor,
      ["pincode", "pinCode", "postalCode", "zipCode"],
      "",
    );

    var gst = pick(
      vendor,
      [
        "gst",
        "gstNumber",
        "gstNo",
        "gstin",
        "GSTNumber",
        "GSTIN",
      ],
      "",
    );

    var contactPerson = pick(
      vendor,
      [
        "contactPerson",
        "contact",
        "contactName",
        "person",
      ],
      "",
    );

    var phone = pick(
      vendor,
      [
        "phone",
        "phoneNumber",
        "mobile",
        "mobileNumber",
        "contactNumber",
      ],
      "",
    );

    var leftHtml =
      '<div class="pop-meta-row__left">' +
      '<div class="pop-vendor">' +
      '<p class="pop-vendor__to">To,</p>' +
      "<p class=\"pop-vendor__name\">M/s. " +
      escapeHtml(companyName) +
      "</p>";

    if (address1) {
      leftHtml +=
        "<p>" +
        escapeHtml(address1) +
        "</p>";
    }

    if (address2) {
      leftHtml +=
        "<p>" +
        escapeHtml(address2) +
        "</p>";
    }

    var locationParts = [];

    if (city) {
      locationParts.push(city);
    }

    if (state) {
      locationParts.push(state);
    }

    if (locationParts.length || pincode) {
      leftHtml +=
        "<p>" +
        escapeHtml(
          locationParts.join(", "),
        );

      if (pincode) {
        leftHtml +=
          " - " +
          escapeHtml(pincode);
      }

      leftHtml += "</p>";
    }

    if (contactPerson) {
      leftHtml +=
        "<p>Contact Person : " +
        escapeHtml(contactPerson) +
        "</p>";
    }

    if (phone) {
      leftHtml +=
        "<p>Phone : " +
        escapeHtml(phone) +
        "</p>";
    }

    if (gst) {
      leftHtml +=
        "<p>GST : " +
        escapeHtml(gst) +
        "</p>";
    }

    leftHtml += "</div></div>";

    var rightHtml =
      '<div class="pop-meta-row__right">' +
      "<p><strong>Date :</strong> " +
      escapeHtml(
        formatDateDisplay(data.poDate),
      ) +
      "</p>" +
      "<p><strong>PO No :</strong> " +
      escapeHtml(
        data.poNumber || "—",
      ) +
      "</p>" +
      "</div>";

    return el(
      "div",
      "pop-meta-row",
      leftHtml + rightHtml,
    );
  }

  /* =======================================================================
     SUBJECT
     ======================================================================= */

  function buildSubjectNode(subject) {
    return el(
      "p",
      "pop-subject",
      "<strong>Subject :</strong> " +
        escapeHtml(subject || "—"),
    );
  }

  /* =======================================================================
     INTRODUCTION
     -----------------------------------------------------------------------
     The existing PO preview currently uses a fixed sentence. We preserve
     that existing displayed wording here rather than changing PO behavior.
     ======================================================================= */

  function buildIntroNode(data) {
    /*
     * Quotation reference is optional:
     *   number + date  -> "With reference to your quotation X dated D, we are pleased ..."
     *   number only    -> "With reference to your quotation X, we are pleased ..."
     *   date only      -> "With reference to your quotation dated D, we are pleased ..."
     *   neither        -> "We are pleased to place the purchase order ..."
     */
    var referenceNumber = String(
      data.refQuoteNumber || "",
    ).trim();

    var referenceDate = data.refDate
      ? formatDateDisplay(data.refDate)
      : "";

    var referencePart = "";

    if (referenceNumber || referenceDate) {
      referencePart =
        "With reference to your quotation";

      if (referenceNumber) {
        referencePart +=
          " <strong>" +
          escapeHtml(referenceNumber) +
          "</strong>";
      }

      if (referenceDate) {
        referencePart +=
          " dated " +
          escapeHtml(referenceDate);
      }

      referencePart += ", ";
    }

    var orderSentence =
      "we are pleased to place the purchase order as per the below mentioned details.";

    if (!referencePart) {
      orderSentence =
        orderSentence.charAt(0).toUpperCase() +
        orderSentence.slice(1);
    }

    var intro = el(
      "div",
      "pop-intro",
    );

    intro.appendChild(
      el(
        "p",
        "",
        "Dear Sir,",
      ),
    );

    intro.appendChild(
      el(
        "p",
        "pop-intro__body",
        referencePart + orderSentence,
      ),
    );

    return intro;
  }

  /* =======================================================================
     SECTION HEADING
     ======================================================================= */

  function buildSectionHeadingNode(text) {
    return el(
      "div",
      "pop-section-heading",
      escapeHtml(text),
    );
  }

  /* =======================================================================
     COLUMN HELPERS
     ======================================================================= */

  function getVisibleColumns(columns, includeAmountDetails) {
    if (!Array.isArray(columns)) {
      return [];
    }

    return columns.filter(function (column) {
      if (!column) {
        return false;
      }

      if (column.visible === false) {
        return false;
      }

      var id = String(
        column.id || "",
      ).toLowerCase();

      var label = String(
        column.label || "",
      ).toLowerCase();

      if (
        id === "action" ||
        id === "actions" ||
        label === "action" ||
        label === "actions"
      ) {
        return false;
      }

      /*
       * Hide the Amount column when
       * "Include amount details" is unchecked.
       */
      if (
        !includeAmountDetails &&
        (
          id === "amount" ||
          label === "amount" ||
          label.includes("amount") ||
          label.includes("price")
        )
      ) {
        return false;
      }

      return true;
    });
  }

  function getColumnValue(item, column) {
    if (!item || !column) {
      return "";
    }

    var value = item[column.id];

    if (
      value === undefined ||
      value === null
    ) {
      return "";
    }

    return value;
  }

  function getColumnClass(column) {
    if (!column) {
      return "pop-column-text";
    }

    var type = String(
      column.type || "text",
    ).toLowerCase();

    if (
      type === "number" ||
      type === "currency"
    ) {
      return "pop-column-number";
    }

    if (
      type === "date"
    ) {
      return "pop-column-center";
    }

    return "pop-column-text";
  }

  function getColumnDisplayValue(
    item,
    column,
  ) {
    var value = getColumnValue(
      item,
      column,
    );

    if (
      value === null ||
      value === undefined ||
      value === ""
    ) {
      return "-";
    }

    var type = String(
      column.type || "text",
    ).toLowerCase();

    if (type === "date") {
      return formatDateDisplay(value);
    }

    if (
      type === "number"
    ) {
      return String(value);
    }

    return String(value);
  }

  /* =======================================================================
     TABLE LAYOUT ENGINE
     -----------------------------------------------------------------------
     ROOT CAUSE OF THE OVERLAPPING COLUMNS
     -------------------------------------
     The table uses `table-layout: fixed` + <colgroup>. With a fixed layout
     the browser trusts the <col> widths completely and never grows a column
     to fit its content.

     The previous code only knew about five column names (Description,
     Specification, Qty, Unit, Amount) with hard-coded widths that already add
     up to 94%. Every other column (Weight, Rate Per Unit, any custom column)
     was treated as "custom" and received the *remaining* width, which is
     94 - 94 = 0%. A 0%-wide column in a fixed layout is rendered with zero
     width, so its header and cell text simply spills over the neighbouring
     columns: "Weight" + "Qty" are drawn on top of each other, "Rate Per Unit"
     + "Amount" likewise.

     THE FIX
     -------
     Column widths are now computed from the columns that are actually
     visible, never from fixed positions:

       1. Every column is given a ROLE (description, specification, weight,
          qty, unit, rate, amount, generic number/date/text). Roles only
          decide how a column behaves; they never decide where it sits.
       2. Compact columns (numbers, units, ...) receive exactly the width
          their header words and their widest value need (measured with the
          real font), never less than a sensible minimum.
       3. Flexible text columns (description, specification, custom text)
          share ALL remaining width by weight, so long text wraps inside its
          own cell.
       4. If there are so many columns that even the minimums do not fit, all
          columns are scaled down together (dense mode) so nothing is ever
          0px wide and the percentages always add up to exactly 100%.

     The result is computed ONCE per document (from all items, so every page
     chunk and every per-row measurement uses the same widths) and is read by
     buildItemsTable().
     ======================================================================= */

  var TABLE_FONT_SIZE_PX = 12;

  var TABLE_FONT_FAMILY = '"Times New Roman", Times, serif';

  /*
   * Horizontal space a cell needs besides its text:
   * padding 5px + 5px, 1px border, 3px safety for font differences.
   */
  var TABLE_CELL_CHROME_PX = 14;

  /* A compact column never grows wider than this because of one long value. */
  var TABLE_COMPACT_MAX_PX = 130;

  /* Hard floor used only in dense mode. */
  var TABLE_MIN_COLUMN_PX = 30;

  /* Dense mode uses 11px text and 3px padding (see PurchaseOrderPrint.css). */
  var TABLE_DENSE_FONT_RATIO = 11 / 12;
  var TABLE_DENSE_CHROME_PX = 10;

  var COLUMN_ROLE_CONFIG = {
    serial: { minPx: 44, grow: 0 },
    description: { minPx: 90, grow: 3 },
    specification: { minPx: 80, grow: 2.2 },
    text: { minPx: 70, grow: 1.5 },
    weight: { minPx: 58, grow: 0 },
    qty: { minPx: 44, grow: 0 },
    unit: { minPx: 46, grow: 0 },
    rate: { minPx: 70, grow: 0 },
    amount: { minPx: 84, grow: 0 },
    number: { minPx: 60, grow: 0 },
    date: { minPx: 74, grow: 0 },
  };

  /* The layout computed for the document currently being built. */
  var activeTableLayout = null;

  function getDefaultTableWidthPx() {
    return (
      (PAGE_MM.width - PAGE_MM.marginLeft - PAGE_MM.marginRight) * MM_TO_PX
    );
  }

  function getColumnRole(column) {
    if (!column) {
      return "text";
    }

    var id = String(column.id || "").toLowerCase();
    var label = String(column.label || "").toLowerCase();

    var idKey = id.replace(/[^a-z0-9]/g, "");
    var labelKey = label.replace(/[^a-z0-9]/g, "");

    var type = String(column.type || "text").toLowerCase();

    /*
     * Rate must be tested before Unit / Amount, because "Rate Per Unit"
     * contains the word "unit".
     */
    if (
      /(^|[^a-z])(rate|price)([^a-z]|$)/.test(label) ||
      /per\s*unit/.test(label) ||
      /^(rate|price|unitprice|unitrate|unitcost|rateperunit|priceperunit)$/.test(
        idKey,
      )
    ) {
      return "rate";
    }

    if (
      idKey.indexOf("amount") !== -1 ||
      labelKey.indexOf("amount") !== -1 ||
      idKey === "total" ||
      labelKey === "total"
    ) {
      return "amount";
    }

    if (
      idKey.indexOf("weight") !== -1 ||
      labelKey.indexOf("weight") !== -1 ||
      idKey === "wt" ||
      labelKey === "wt"
    ) {
      return "weight";
    }

    if (
      idKey === "qty" ||
      idKey === "quantity" ||
      labelKey === "qty" ||
      labelKey.indexOf("quantity") !== -1
    ) {
      return "qty";
    }

    if (
      idKey === "unit" ||
      idKey === "units" ||
      idKey === "uom" ||
      labelKey === "unit" ||
      labelKey === "units" ||
      labelKey === "uom"
    ) {
      return "unit";
    }

    if (
      idKey.indexOf("specification") !== -1 ||
      labelKey.indexOf("specification") !== -1 ||
      idKey === "spec" ||
      labelKey === "spec"
    ) {
      return "specification";
    }

    if (
      idKey.indexOf("description") !== -1 ||
      labelKey.indexOf("description") !== -1 ||
      idKey === "desc" ||
      labelKey === "particulars"
    ) {
      return "description";
    }

    if (type === "number" || type === "currency") {
      return "number";
    }

    if (type === "date") {
      return "date";
    }

    return "text";
  }

  var tableMeasureContext = null;

  function measureTextPx(text, bold) {
    var value = String(text === undefined || text === null ? "" : text);

    try {
      if (!tableMeasureContext) {
        tableMeasureContext = document
          .createElement("canvas")
          .getContext("2d");
      }

      tableMeasureContext.font =
        (bold ? "700 " : "400 ") +
        TABLE_FONT_SIZE_PX +
        "px " +
        TABLE_FONT_FAMILY;

      return tableMeasureContext.measureText(value).width;
    } catch (error) {
      /* Canvas unavailable: conservative estimate. */
      return value.length * TABLE_FONT_SIZE_PX * (bold ? 0.64 : 0.6);
    }
  }

  function measureLongestWordPx(text, bold) {
    var longest = 0;

    String(text === undefined || text === null ? "" : text)
      .split(/\s+/)
      .forEach(function (word) {
        var width = measureTextPx(word, bold);

        if (width > longest) {
          longest = width;
        }
      });

    return longest;
  }

  /*
   * computeTableLayout(visibleColumns, items, tableWidthPx)
   * -----------------------------------------------------------------------
   * Returns:
   *   {
   *     columnCount, tableWidthPx, dense,
   *     widthsPx:  [...]  one entry per rendered column (S.No first)
   *     percents:  [...]  same order, always sums to exactly 100
   *   }
   */
  function computeTableLayout(visibleColumns, items, tableWidthPx) {
    var rows = Array.isArray(items) ? items : [];

    var specs = [];

    /* ---- S.No (always first) ---- */
    var serialConfig = COLUMN_ROLE_CONFIG.serial;

    var serialMin = Math.max(
      serialConfig.minPx,
      Math.ceil(
        Math.max(
          measureTextPx("S.No", true),
          measureTextPx(String(rows.length || 1), false),
        ) + TABLE_CELL_CHROME_PX,
      ),
    );

    specs.push({
      role: "serial",
      min: serialMin,
      grow: 0,
      headerWordPx: measureTextPx("S.No", true),
      dataPx: measureTextPx(String(rows.length || 1), false),
    });

    /* ---- Dynamic columns, in the exact order they are rendered ---- */
    visibleColumns.forEach(function (column) {
      var role = getColumnRole(column);

      var config = COLUMN_ROLE_CONFIG[role] || COLUMN_ROLE_CONFIG.text;

      var headerText = column.label || column.id || "Column";

      var headerWordPx = measureLongestWordPx(headerText, true);

      var dataPx = 0;

      var min = Math.max(
        config.minPx,
        Math.ceil(headerWordPx + TABLE_CELL_CHROME_PX),
      );

      if (config.grow === 0) {
        /* Compact column: also make room for its widest value. */
        var widest = 0;

        rows.forEach(function (item) {
          var width = measureTextPx(
            getColumnDisplayValue(item, column),
            false,
          );

          if (width > widest) {
            widest = width;
          }
        });

        dataPx = Math.min(widest, TABLE_COMPACT_MAX_PX - TABLE_CELL_CHROME_PX);

        min = Math.max(min, Math.ceil(dataPx + TABLE_CELL_CHROME_PX));
      }

      specs.push({
        role: role,
        min: min,
        grow: config.grow,
        headerWordPx: headerWordPx,
        dataPx: dataPx,
      });
    });

    var totalMin = specs.reduce(function (sum, spec) {
      return sum + spec.min;
    }, 0);

    var widths = [];
    var dense = false;

    if (totalMin > tableWidthPx) {
      /*
       * Too many / too wide columns: scale every column down together.
       * Nothing is ever allowed to collapse to zero width.
       */
      dense = true;

      /*
       * Floor per column at the dense font size: its longest header word and
       * its widest value (so words are never split and numbers never wrap).
       */
      var floors = specs.map(function (spec) {
        return Math.max(
          TABLE_MIN_COLUMN_PX,
          Math.ceil(
            Math.max(spec.headerWordPx, spec.dataPx) * TABLE_DENSE_FONT_RATIO +
              TABLE_DENSE_CHROME_PX,
          ),
        );
      });

      var floorTotal = floors.reduce(function (sum, width) {
        return sum + width;
      }, 0);

      if (floorTotal <= tableWidthPx) {
        /* Every column keeps its floor; only the spare room is shrunk. */
        var shrinkable = totalMin - floorTotal;

        var keep =
          shrinkable > 0 ? (tableWidthPx - floorTotal) / shrinkable : 0;

        widths = specs.map(function (spec, index) {
          return floors[index] + Math.max(0, spec.min - floors[index]) * keep;
        });
      } else {
        /* Extreme case: even the floors do not fit, scale them together. */
        widths = floors.map(function (width) {
          return (width * tableWidthPx) / floorTotal;
        });
      }

      var denseTotal = widths.reduce(function (sum, width) {
        return sum + width;
      }, 0);

      widths = widths.map(function (width) {
        return (width * tableWidthPx) / denseTotal;
      });
    } else {
      var extra = tableWidthPx - totalMin;

      var flexible = [];

      specs.forEach(function (spec, index) {
        widths[index] = spec.min;

        if (spec.grow > 0) {
          flexible.push(index);
        }
      });

      if (flexible.length) {
        /*
         * All flexible columns share the pool of space by weight; a column
         * whose share would be below its minimum is pinned to the minimum
         * and the rest is re-shared.
         */
        var pool = extra;

        flexible.forEach(function (index) {
          pool += specs[index].min;
        });

        var active = flexible.slice();

        while (active.length) {
          var growSum = active.reduce(function (sum, index) {
            return sum + specs[index].grow;
          }, 0);

          var pinned = [];
          var remainingActive = [];

          active.forEach(function (index) {
            var share = (pool * specs[index].grow) / growSum;

            if (share < specs[index].min) {
              pinned.push(index);
            } else {
              remainingActive.push(index);
            }
          });

          if (!pinned.length) {
            active.forEach(function (index) {
              widths[index] = (pool * specs[index].grow) / growSum;
            });

            break;
          }

          pinned.forEach(function (index) {
            widths[index] = specs[index].min;
            pool -= specs[index].min;
          });

          active = remainingActive;
        }
      } else if (extra > 0) {
        /* No text column at all: spread the space over every column. */
        widths = specs.map(function (spec) {
          return (spec.min * tableWidthPx) / totalMin;
        });
      }
    }

    /* Percentages that add up to exactly 100. */
    var percents = [];
    var running = 0;

    widths.forEach(function (width, index) {
      if (index === widths.length - 1) {
        percents.push(Number((100 - running).toFixed(4)));
      } else {
        var pct = Number(((width / tableWidthPx) * 100).toFixed(4));

        percents.push(pct);

        running += pct;
      }
    });

    return {
      columnCount: specs.length,
      tableWidthPx: tableWidthPx,
      dense: dense,
      widthsPx: widths,
      percents: percents,
    };
  }

  function getActiveTableLayout(visibleColumns) {
    if (
      activeTableLayout &&
      activeTableLayout.columnCount === visibleColumns.length + 1
    ) {
      return activeTableLayout;
    }

    /* Safety net: should only be reached if buildItemsTable is used alone. */
    return computeTableLayout(visibleColumns, [], getDefaultTableWidthPx());
  }

  /* =======================================================================
     PURCHASE ORDER TABLE
     ======================================================================= */

  function buildItemsTableHeaderRow(
    visibleColumns,
  ) {
    var tr = el("tr", "");

    /*
     * Serial number is always the first column.
     */
    var serialTh = el(
      "th",
      "pop-column-serial",
      "S.No",
    );

    tr.appendChild(serialTh);

    visibleColumns.forEach(
      function (column) {
        var th = el(
          "th",
          getColumnClass(column),
          escapeHtml(
            column.label ||
              column.id ||
              "Column",
          ),
        );

        tr.appendChild(th);
      },
    );

    return tr;
  }

  function buildItemRow(
    item,
    visibleColumns,
    index,
  ) {
    var tr = el("tr", "");

    /*
     * Serial number column.
     */
    var serialTd = el(
      "td",
      "pop-column-serial",
    );

    serialTd.textContent =
      String(index + 1);

    tr.appendChild(serialTd);

    /*
     * Dynamic Purchase Order columns.
     */
    visibleColumns.forEach(
      function (column) {
        var td = el(
          "td",
          getColumnClass(column),
        );

        td.textContent =
          getColumnDisplayValue(
            item,
            column,
          );

        tr.appendChild(td);
      },
    );

    return tr;
  }

  function buildEmptyRow(
    visibleColumns,
  ) {
    var tr = el("tr", "");

    var td = el(
      "td",
      "pop-empty-row",
      "No items available",
    );

    /*
     * +1 because S.No is always
     * added before visibleColumns.
     */
    td.colSpan =
      Math.max(
        1,
        visibleColumns.length + 1,
      );

    tr.appendChild(td);

    return tr;
  }

  /* =======================================================================
     TABLE
     -----------------------------------------------------------------------
     <colgroup> widths come from computeTableLayout(), which is calculated
     once for the whole document from the columns that are really visible.
     Every <col> has an explicit, non-zero percentage and the percentages
     always add up to 100, so header cells and body cells can never drift
     apart or collapse.
     ======================================================================= */

  function buildItemsTable(
    rows,
    visibleColumns,
    includeHeader,
  ) {
    var layout =
      getActiveTableLayout(
        visibleColumns,
      );

    var table =
      el(
        "table",
        "pop-items-table" +
          (layout.dense
            ? " pop-items-table--dense"
            : ""),
      );

    /*
     * Same pixel width as the page header rule (A4 width minus the left and
     * right page margins). Measurement tables and rendered tables therefore
     * wrap text identically.
     */
    table.style.width =
      layout.tableWidthPx + "px";

    /*
     * One <col> per rendered column, in the exact order of the header and
     * body cells: S.No first, then visibleColumns.
     */
    var colgroup =
      el("colgroup");

    layout.percents.forEach(
      function (percent) {
        var col =
          document.createElement(
            "col",
          );

        col.style.width =
          percent + "%";

        colgroup.appendChild(
          col,
        );
      },
    );

    table.appendChild(
      colgroup,
    );

    /*
     * Header
     */
    if (includeHeader) {
      var thead =
        el("thead");

      thead.appendChild(
        buildItemsTableHeaderRow(
          visibleColumns,
        ),
      );

      table.appendChild(
        thead,
      );
    }

    /*
     * Body
     */
    var tbody =
      el("tbody");

    rows.forEach(
      function (row) {
        tbody.appendChild(
          row,
        );
      },
    );

    table.appendChild(
      tbody,
    );

    return table;
  }

  /* =======================================================================
     AMOUNT SUMMARY
     ======================================================================= */

  function buildSummaryNode(
    data,
    summary,
  ) {
    var wrap = el(
      "div",
      "",
    );

    wrap.appendChild(
      buildSectionHeadingNode(
        "Amount Summary:",
      ),
    );

    var list = el(
      "ul",
      "pop-summary-list",
    );

    /*
     * ================================================================
     * CALCULATE FROM PURCHASE ORDER ITEMS
     * ================================================================
     *
     * Each item already contains its final Amount.
     * The subtotal is the sum of those item amounts.
     */

    var items =
      Array.isArray(data.items)
        ? data.items
        : [];

    var subtotal =
      items.reduce(
        function (sum, item) {
          var amount =
            Number(
              item.amount,
            ) || 0;

          return sum + amount;
        },
        0,
      );

    /*
     * ================================================================
     * GST PERCENTAGE
     * ================================================================
     *
     * Use the GST percentage entered in the existing PO data.
     */

    var gstPercent =
      data &&
      data.gstPercent !==
        undefined &&
      data.gstPercent !==
        null &&
      data.gstPercent !== ""
        ? Number(
            data.gstPercent,
          )
        : 0;

    /*
     * ================================================================
     * GST AMOUNT
     * ================================================================
     *
     * GST = subtotal × GST percentage / 100
     */

    var gstAmount =
      (subtotal *
        gstPercent) /
      100;

    /*
     * ================================================================
     * FINAL TOTAL
     * ================================================================
     *
     * Final Total = subtotal + GST
     */

    var grandTotal =
      subtotal +
      gstAmount;

    /*
     * ================================================================
     * TOTAL EXCLUDING GST
     * ================================================================
     */

    list.appendChild(
      el(
        "li",
        "",
        "<strong>Total (Excluding GST):</strong> ₹ " +
          escapeHtml(
            formatIndianCurrency(
              subtotal,
            ),
          ) +
          "/-",
      ),
    );

    /*
     * ================================================================
     * GST
     * ================================================================
     */

    list.appendChild(
      el(
        "li",
        "",
        "<strong>GST @ " +
          escapeHtml(
            String(
              gstPercent,
            ),
          ) +
          "%:</strong> ₹ " +
          escapeHtml(
            formatIndianCurrency(
              gstAmount,
            ),
          ) +
          "/-",
      ),
    );

    /*
     * ================================================================
     * TOTAL AMOUNT
     * ================================================================
     */

    list.appendChild(
      el(
        "li",
        "",
        "<strong>Total Amount:</strong> ₹ " +
          escapeHtml(
            formatIndianCurrency(
              grandTotal,
            ),
          ) +
          "/-",
      ),
    );

    wrap.appendChild(
      list,
    );

    return wrap;
  }

  /* =======================================================================
     CLOSING + SIGNATURE
     ======================================================================= */

  function buildClosingSignatureNode(
    data,
  ) {
    var wrap = el(
      "div",
      "",
    );

    var closing = el(
      "div",
      "pop-closing",
    );

    closing.innerHTML =
      "<p>Kindly proceed with the execution of the order at the earliest.</p>" +
      "<p>&nbsp;</p>" +
      "<p>Thanking You,</p>" +
      "<p>Yours faithfully,</p>";

    wrap.appendChild(closing);

    var preparedBy =
      pick(
        data.signatures,
        ["preparedBy"],
        data.preparedBy ||
          "Rajappa P",
      );

    var companyName =
      data.companyName ||
      LETTERHEAD.name;

    var location =
      data.location ||
      "Trichy";

    var signoff = el(
      "div",
      "pop-signoff",
    );

    /*
     * Signature area: identical 160 x 100 px box in both modes.
     * Manual mode (default): empty box, no placeholder, no line.
     * Digital mode: the authorised JPG, fitted proportionally.
     */
    var signSpace = el(
      "div",
      "pop-signoff__space",
    );

    if (
      data.includeDigitalSignature === true &&
      signatureAsset
    ) {
      var signImg = document.createElement("img");

      signImg.src = signatureAsset.src;
      signImg.alt = "Authorised signature";
      signImg.width = signatureAsset.width;
      signImg.height = signatureAsset.height;
      signImg.style.width =
        signatureAsset.width + "px";
      signImg.style.height =
        signatureAsset.height + "px";

      signSpace.appendChild(signImg);
    }

    signoff.appendChild(signSpace);

    signoff.appendChild(
      el(
        "p",
        "pop-signoff__name",
        "(" +
          escapeHtml(
            preparedBy,
          ) +
          ")",
      ),
    );

    signoff.appendChild(
      el(
        "p",
        "",
        escapeHtml(
          companyName,
        ),
      ),
    );

    signoff.appendChild(
      el(
        "p",
        "",
        escapeHtml(
          location,
        ),
      ),
    );

    /*
     * Hard left alignment: the signature, name, company and location start
     * on the same left edge as "Yours faithfully,". Set inline so no other
     * stylesheet can centre them.
     */
    signoff.style.cssText +=
      ";width:auto;margin-left:0;margin-right:0;padding:0;text-align:left;";

    var signoffChildren = signoff.children;

    for (var i = 0; i < signoffChildren.length; i++) {
      signoffChildren[i].style.textAlign = "left";
      signoffChildren[i].style.marginLeft = "0";
      signoffChildren[i].style.paddingLeft = "0";
      signoffChildren[i].style.textIndent = "0";
    }

    signSpace.style.justifyContent = "flex-start";
    signSpace.style.width = "auto";

    wrap.appendChild(signoff);

    return wrap;
  }

  /* =======================================================================
     PAGINATION ENGINE
     ======================================================================= */

  function buildDocument(
    root,
    data,
    summary,
    columns,
  ) {
    var includeAmountDetails =
      data.includeAmountDetails !== false;

    var visibleColumns =
      getVisibleColumns(
        columns,
        includeAmountDetails,
      );

    var items = Array.isArray(data.items)
      ? data.items
      : [];

    /*
     * Fallback if the payload doesn't contain the current columns array.
     *
     * This is only a safety fallback for old/draft payloads.
     */

    if (!visibleColumns.length) {
      visibleColumns = [
        {
          id: "description",
          label: "Description",
          type: "text",
          visible: true,
        },
        {
          id: "specification",
          label: "Specification",
          type: "text",
          visible: true,
        },
        {
          id: "qty",
          label: "Qty",
          type: "number",
          visible: true,
        },
        {
          id: "unit",
          label: "Unit",
          type: "text",
          visible: true,
        },
        {
  id: "amount",
  label: "Amount",
  type: "number",
  visible: true,
},
      ];
    }

    var companyName =
      data.companyName ||
      LETTERHEAD.name;

    /* ===================================================================
       TOOLBAR
       =================================================================== */

    var toolbar = el(
      "div",
      "pop-toolbar",
    );

    var status = el(
      "span",
      "pop-toolbar__status",
      "Purchase Order " +
        escapeHtml(
          data.poNumber || "",
        ),
    );

    var saveBtn = el(
      "button",
      "pop-btn pop-btn--save",
      "Save",
    );

    saveBtn.type = "button";

    var closeBtn = el(
      "button",
      "pop-btn pop-btn--ghost",
      "Close",
    );

    closeBtn.type = "button";

    closeBtn.addEventListener(
      "click",
      function () {
        window.close();
      },
    );

    var printBtn = el(
      "button",
      "pop-btn pop-btn--primary",
      "🖨 Print / Save as PDF",
    );

    printBtn.type = "button";

    toolbar.appendChild(status);
    toolbar.appendChild(saveBtn);
    toolbar.appendChild(closeBtn);
    toolbar.appendChild(printBtn);

    root.appendChild(toolbar);

    /* ===================================================================
       PAGE HOST
       =================================================================== */

    var pagesHost = el(
      "div",
      "pop-pages",
    );

    root.appendChild(pagesHost);

    /* ===================================================================
       PAGE GEOMETRY
       =================================================================== */

    var pageWidthPx =
      PAGE_MM.width *
      MM_TO_PX;

    var pageHeightPx =
      PAGE_MM.height *
      MM_TO_PX;

    var marginTopPx =
      PAGE_MM.marginTop *
      MM_TO_PX;

    var marginLeftPx =
      PAGE_MM.marginLeft *
      MM_TO_PX;

    var marginRightPx =
      PAGE_MM.marginRight *
      MM_TO_PX;

    var marginBottomPx =
      PAGE_MM.marginBottom *
      MM_TO_PX;

    var footerGapPx =
      PAGE_MM.footerGap *
      MM_TO_PX;

    var headerGapPx =
      PAGE_MM.headerGap *
      MM_TO_PX;

    var contentPaddingTopPx =
      PAGE_MM.contentPaddingTop *
      MM_TO_PX;

    var contentPaddingBottomPx =
      PAGE_MM.contentPaddingBottom *
      MM_TO_PX;

    var contentWidthPx =
      pageWidthPx -
      marginLeftPx -
      marginRightPx;

    /*
     * Column widths for the Purchase Order table, computed once from the
     * visible columns and ALL items. Every measurement table and every
     * rendered page chunk below reads this same layout.
     */
    activeTableLayout =
      computeTableLayout(
        visibleColumns,
        items,
        contentWidthPx,
      );

    /* ===================================================================
       MEASUREMENT SANDBOX
       =================================================================== */

    var sandbox = el(
      "div",
      "",
    );

    sandbox.style.position =
      "absolute";

    sandbox.style.visibility =
      "hidden";

    sandbox.style.pointerEvents =
      "none";

    sandbox.style.left =
      "-99999px";

    sandbox.style.top = "0";

    sandbox.style.width =
      contentWidthPx + "px";

    document.body.appendChild(
      sandbox,
    );

    /*
     * measure(node)
     * ---------------------------------------------------------------
     * Generic block measurement. Used for whole, standalone blocks
     * (title wrap, meta row, subject, intro, section heading, summary,
     * closing/signature, header, footer). Each of these blocks is
     * rendered exactly once per page, so it is correct to fold its own
     * margin-top/margin-bottom into its reserved height here.
     */

    function measure(node) {
      sandbox.appendChild(node);

      var rect =
        node.getBoundingClientRect();

      var computedStyle =
        window.getComputedStyle(
          node,
        );

      var marginTop =
        parseFloat(
          computedStyle.marginTop,
        ) || 0;

      var marginBottom =
        parseFloat(
          computedStyle.marginBottom,
        ) || 0;

      var height =
        rect.height +
        marginTop +
        marginBottom;

      sandbox.removeChild(node);

      return height;
    }

    /*
     * measureTableStructuralMargin()
     * ---------------------------------------------------------------
     * The Purchase Order items table (.pop-items-table) carries its own
     * CSS margin-top/margin-bottom (currently 3px / 13px). That margin
     * belongs to the <table> element itself and is rendered exactly
     * ONCE per table chunk — i.e. once per page the table appears on —
     * never once per row.
     *
     * This reads the real computed margin directly from CSS so the
     * pagination math always matches the actual stylesheet, even if
     * the margin values in PurchaseOrderPrint.css change later.
     */

    function measureTableStructuralMargin() {
      var probe = buildItemsTable(
        [],
        visibleColumns,
        false,
      );

      sandbox.appendChild(probe);

      var computedStyle =
        window.getComputedStyle(
          probe,
        );

      var marginTop =
        parseFloat(
          computedStyle.marginTop,
        ) || 0;

      var marginBottom =
        parseFloat(
          computedStyle.marginBottom,
        ) || 0;

      sandbox.removeChild(probe);

      return {
        top: marginTop,
        bottom: marginBottom,
        total: marginTop + marginBottom,
      };
    }

    /*
     * measureTableRowContentHeight(rows, includeHeader)
     * ---------------------------------------------------------------
     * Measures ONLY the rendered content height of a header row or a
     * single data row — the <table> element's own margin is explicitly
     * zeroed out (via an inline style override) before measuring, so
     * repeated calls (once per row) never re-add the table's outer
     * margin. The table's margin is accounted for exactly once, by
     * measureTableStructuralMargin() above, when a table chunk is
     * opened during packing — not per row.
     */

    function measureTableRowContentHeight(
      rows,
      includeHeader,
    ) {
      var table =
        buildItemsTable(
          rows,
          visibleColumns,
          includeHeader,
        );

      /*
       * Zero out the table's own margin for measurement purposes only.
       * This does NOT affect the real table that eventually gets
       * rendered onto the page (that one is built fresh, without this
       * override, inside the page-rendering step below).
       */
      table.style.margin = "0";

      sandbox.appendChild(table);

      var height =
        table.getBoundingClientRect()
          .height;

      sandbox.removeChild(table);

      return height;
    }

    /* ===================================================================
       HEADER / FOOTER MEASUREMENT
       =================================================================== */

    var headerNode =
      buildHeaderNode(
        companyName,
      );

    var headerHeight =
      measure(headerNode);

    var footerNode =
      buildFooterNode();

    var footerHeight =
      measure(footerNode);

    var contentTopPx =
      marginTopPx +
      headerHeight +
      headerGapPx +
      contentPaddingTopPx;

    var footerTopPx =
      pageHeightPx -
      marginBottomPx -
      footerHeight -
      footerGapPx -
      contentPaddingBottomPx;

    var availableHeightPx =
      footerTopPx -
      contentTopPx;

    if (
      availableHeightPx < 50
    ) {
      availableHeightPx =
        Math.max(
          50,
          availableHeightPx,
        );
    }

    /* ===================================================================
       FRONT-MATTER BLOCKS
       =================================================================== */

    var frontMatter = [];

    function pushFrontMatter(
      node,
    ) {
      frontMatter.push({
        node: node,
        height: measure(node),
      });
    }

    pushFrontMatter(
      buildDocTitleNode(),
    );

    pushFrontMatter(
      buildMetaRowNode(data),
    );

    if (data.subject) {
      pushFrontMatter(
        buildSubjectNode(
          data.subject,
        ),
      );
    }

    pushFrontMatter(
      buildIntroNode(data),
    );

    pushFrontMatter(
      buildSectionHeadingNode(
        "Details of Order",
      ),
    );

    /* ===================================================================
       TABLE ROWS
       =================================================================== */

    var rowNodes;

    if (items.length) {
      rowNodes =
        items.map(
          function (item, index) {
            return buildItemRow(
              item,
              visibleColumns,
              index,
            );
          },
        );
    } else {
      rowNodes = [
        buildEmptyRow(
          visibleColumns,
        ),
      ];
    }

    /*
     * Each row's height is its own rendered content height only.
     * The table's outer margin (margin-top / margin-bottom) is
     * measured separately, exactly once, below — it must NEVER be
     * folded into a per-row measurement, or it gets counted once for
     * every row instead of once per rendered table chunk.
     */
    var rowHeights =
      rowNodes.map(
        function (row) {
          return measureTableRowContentHeight(
            [row],
            false,
          );
        },
      );

    /* ===================================================================
       TABLE HEADER HEIGHT
       =================================================================== */

    var tableHeaderHeight =
      measureTableRowContentHeight(
        [],
        true,
      );

    /* ===================================================================
       TABLE STRUCTURAL MARGIN (measured ONCE)
       -----------------------------------------------------------------
       This is the table's own margin-top + margin-bottom, read straight
       from the stylesheet. It is reserved exactly once per rendered
       table chunk (i.e. once per page the table occupies) during
       packing below — never once per row.
       =================================================================== */

    var tableStructuralMargin =
      measureTableStructuralMargin();

    /* ===================================================================
       SUMMARY
       =================================================================== */

    var summaryNode = null;
    var summaryHeight = 0;

    if (includeAmountDetails) {
      summaryNode =
        buildSummaryNode(
          data,
          summary,
        );

      summaryHeight =
        measure(summaryNode);
    }

    /* ===================================================================
       CLOSING
       =================================================================== */

    var closingNode =
      buildClosingSignatureNode(
        data,
      );

    var closingHeight =
      measure(closingNode);

    document.body.removeChild(
      sandbox,
    );

    /* ===================================================================
       PAGE PACKING
       =================================================================== */

    var pages = [
      [],
    ];

    var remaining =
      availableHeightPx;

    function startNewPage() {
      pages.push([]);

      remaining =
        availableHeightPx;
    }

    function packBlock(
      block,
    ) {
      if (
        pages[
          pages.length - 1
        ].length > 0 &&
        block.height > remaining
      ) {
        startNewPage();
      }

      pages[
        pages.length - 1
      ].push(block.node);

      remaining -=
        block.height;
    }

    frontMatter.forEach(
      function (block) {
        packBlock(block);
      },
    );

    /* ===================================================================
       TABLE ROW PAGINATION
       -----------------------------------------------------------------
       Each table "chunk" is the set of rows that will be rendered as
       one <table> element on one page. A chunk is associated with the
       page it belongs to; continuation pages receive a repeated table
       header.

       For every chunk, the reserved height is:

         tableStructuralMargin.total   (the <table>'s own margin,
                                         reserved ONCE per chunk)
       + tableHeaderHeight             (the header row's own content
                                         height, no margin)
       + sum(row content heights)      (each row's own content height,
                                         no margin — measured earlier)

       This matches exactly what ends up in the real rendered DOM: one
       <table class="pop-items-table"> per page, each with its own
       margin-top/margin-bottom applied exactly once.
       =================================================================== */

    var tableChunks = [];

    var currentChunk = {
      pageIndex:
        pages.length - 1,

      rows: [],
    };

    /*
     * Reserves the fixed "opening cost" of a table chunk (its
     * structural margin + repeated header) against whatever page is
     * currently active. Callers are responsible for making sure a page
     * with enough room is active before calling this.
     */
    function reserveTableChunkOpening() {
      remaining -=
        tableStructuralMargin.total;

      remaining -=
        tableHeaderHeight;
    }

    /*
     * Starts a brand new page for a table continuation chunk.
     */
    function openTablePage() {
      startNewPage();

      reserveTableChunkOpening();

      currentChunk = {
        pageIndex:
          pages.length - 1,

        rows: [],
      };
    }

    /*
     * Open the first table chunk. It continues on the current page
     * (which already holds the front matter) if the table's structural
     * margin + header genuinely fit in the remaining space; otherwise a
     * fresh page is started for the table.
     */
    if (
      remaining -
        (tableStructuralMargin.total +
          tableHeaderHeight) <
      0
    ) {
      openTablePage();
    } else {
      reserveTableChunkOpening();
    }

    rowNodes.forEach(
      function (row, index) {
        var rowHeight =
          rowHeights[index];

        /*
         * If the next row genuinely does not fit in the remaining
         * space, close out the current chunk and continue on a fresh
         * page (with the table header repeated). Every other row that
         * DOES fit stays exactly where it is — no premature page
         * breaks.
         */
        if (
          remaining -
            rowHeight <
          0
        ) {
          tableChunks.push(
            currentChunk,
          );

          openTablePage();
        }

        currentChunk.rows.push(
          row,
        );

        remaining -=
          rowHeight;
      },
    );

    /*
     * Push the final chunk. It always contains at least one row (every
     * table has at least the "No items available" placeholder row), so
     * this never produces a stray, header-only empty table.
     */
    tableChunks.push(
      currentChunk,
    );

    /* ===================================================================
       INSERT TABLE CHUNKS
       =================================================================== */

    tableChunks.forEach(
      function (chunk) {
        if (
          !pages[
            chunk.pageIndex
          ]
        ) {
          pages[
            chunk.pageIndex
          ] = [];
        }

        var table =
          buildItemsTable(
            chunk.rows,
            visibleColumns,
            true,
          );

        pages[
          chunk.pageIndex
        ].push(table);
      },
    );

    /* ===================================================================
       AFTER-TABLE BLOCKS
       -------------------------------------------------------------------
       Exactly like QuotationPrint.js:
       summary and closing/signature are normal measured blocks.

       This is important because the closing/signature must be allowed
       to remain on the current page whenever enough space is available.
       If it does not fit, packGeneric() starts the next page.
       =================================================================== */

    var afterTable = [];

    if (includeAmountDetails) {
      afterTable.push({
        node: summaryNode,
        height: summaryHeight,
      });
    }

    afterTable.push({
      node: closingNode,
      height: closingHeight,
    });

    /* ===================================================================
       PACK REMAINING AFTER-TABLE CONTENT
       -------------------------------------------------------------------
       Purchase Order uses packBlock(), which is already defined above.
       Do not use packGeneric() here because that function belongs to
       the Quotation print implementation.
       =================================================================== */

    afterTable.forEach(
      function (block) {
        packBlock(block);
      },
    );

    /* ===================================================================
       FINAL PAGE SPACER
       -------------------------------------------------------------------
       Only the final page receives the remaining-space spacer.
       =================================================================== */

    var lastPageIndex =
      pages.length - 1;

    var spacerHeight =
      Math.max(
        0,
        Math.round(
          remaining,
        ),
      );

    if (
      spacerHeight > 0
    ) {
      var spacer =
        el(
          "div",
          "pop-spacer",
        );

      spacer.style.height =
        spacerHeight + "px";

      pages[
        lastPageIndex
      ].push(
        spacer,
      );
    }

    /* ===================================================================
       RENDER EXPLICIT A4 PAGES
       =================================================================== */

    pages.forEach(
      function (
        pageNodes,
        pageIndex,
      ) {
        var pageEl =
          el(
            "div",
            "pop-page",
          );

        pageEl.style.width =
          pageWidthPx + "px";

        pageEl.style.height =
          pageHeightPx + "px";

        /* ---------------------------------------------------------------
           HEADER
           --------------------------------------------------------------- */

        var headerClone =
          pageIndex === 0
            ? headerNode
            : headerNode.cloneNode(
                true,
              );

        headerClone.style.position =
          "absolute";

        headerClone.style.top =
          marginTopPx + "px";

        headerClone.style.left =
          marginLeftPx + "px";

        headerClone.style.right =
          marginRightPx + "px";

        /* ---------------------------------------------------------------
           CONTENT
           --------------------------------------------------------------- */

        var contentWrap =
          el(
            "div",
            "pop-content",
          );

        contentWrap.style.position =
          "absolute";

        contentWrap.style.top =
          contentTopPx + "px";

        contentWrap.style.left =
          marginLeftPx + "px";

        contentWrap.style.right =
          marginRightPx + "px";

        contentWrap.style.height =
          availableHeightPx + "px";

        /*
         * Do not hide overflow.
         *
         * If the measurement engine ever encounters a layout mismatch,
         * content should remain visible instead of being silently clipped.
         */

        contentWrap.style.overflow =
          "visible";

        pageNodes.forEach(
          function (node) {
            contentWrap.appendChild(
              node,
            );
          },
        );

        /* ---------------------------------------------------------------
           FOOTER
           --------------------------------------------------------------- */

        var footerClone =
          pageIndex ===
          pages.length - 1
            ? footerNode
            : footerNode.cloneNode(
                true,
              );

        footerClone.style.position =
          "absolute";

        footerClone.style.left =
          marginLeftPx + "px";

        footerClone.style.right =
          marginRightPx + "px";

        footerClone.style.bottom =
          marginBottomPx + "px";

        footerClone.style.height =
          footerHeight + "px";

        pageEl.appendChild(
          headerClone,
        );

        pageEl.appendChild(
          contentWrap,
        );

        pageEl.appendChild(
          footerClone,
        );

        pagesHost.appendChild(
          pageEl,
        );
      },
    );

    status.textContent =
      "Purchase Order " +
      (data.poNumber || "") +
      " — " +
      pages.length +
      " page" +
      (pages.length > 1
        ? "s"
        : "");

    /* ===================================================================
       PDF SAVE + CONFIRM HANDLER
       -------------------------------------------------------------------
       Bound to both the "Save" and "🖨 Print / Save as PDF" buttons.

       Steps:
         1. Build PDF blob from the already-rendered .pop-pages element.
         2. Trigger a local download (same user-visible behaviour as
            before — the user still receives the PDF).
         3. Upload the blob to the backend confirm endpoint, which
            stores it under MEDIA/PO/PDF/ and flips the PO status to
            "confirmed".
         4. Update the toolbar status text on success / failure.
       =================================================================== */

    var pdfBusy = false;

    function downloadBlob(blob, filename) {
      var url = URL.createObjectURL(blob);

      var link = document.createElement("a");

      link.href = url;
      link.download = filename;

      document.body.appendChild(link);

      link.click();

      document.body.removeChild(link);

      // Give the browser a moment to start the download before
      // revoking the object URL.
      setTimeout(function () {
        URL.revokeObjectURL(url);
      }, 4000);
    }

    function handleSaveAndConfirm() {
      if (pdfBusy) {
        return;
      }

      var originalStatusText =
        "Purchase Order " +
        (data.poNumber || "") +
        " — " +
        pages.length +
        " page" +
        (pages.length > 1 ? "s" : "");

      if (!data.poNumber) {
        status.textContent =
          "Purchase Order — Save failed (missing PO number)";

        window.alert(
          "Cannot save the PDF: Purchase Order number is missing.",
        );
        return;
      }

      pdfBusy = true;

      status.textContent =
        originalStatusText + " — Generating PDF…";

      var filename = "MEI-" + data.poNumber + ".pdf";

      buildPdfBlob(pagesHost, filename)
        .then(function (blob) {
          // 1. Local download — unchanged user-visible behaviour.
          downloadBlob(blob, filename);

          status.textContent =
            originalStatusText + " — Uploading & confirming…";

          // 2. Upload + confirm on the backend.
          return postPdfToBackend(
            data.poNumber,
            blob,
            filename,
          );
        })
        .then(function () {
          status.textContent =
            "Purchase Order " +
            (data.poNumber || "") +
            " — Confirmed ✓  (PDF saved)";
        })
        .catch(function (error) {
          console.error(
            "[PurchaseOrderPrint] Save / confirm failed:",
            error,
          );

          status.textContent =
            originalStatusText + " — Save failed";

          window.alert(
            "The PDF was downloaded locally, but the Purchase Order could not be confirmed on the server.\n\n" +
              (error && error.message
                ? error.message
                : "Unknown error."),
          );
        })
        .then(function () {
          pdfBusy = false;
        });
    }

    // saveBtn.addEventListener("click", handleSaveAndConfirm);
    printBtn.addEventListener("click", handleSaveAndConfirm);
  }
})();