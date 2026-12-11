import React, {
  useState,
  useEffect,
  useMemo,
  useCallback,
  useRef,
} from "react";
import "./ProformaInvoiceForm.css";
import { useNavigate, useLocation } from "react-router-dom";
import { ArrowLeft } from "lucide-react";
import Header from "../../components/Header";
import Loading from "../../components/loading";
// Renamed from `Error` so it no longer shadows the global Error constructor
// (this file uses `new Error(...)`).
import ErrorState from "../../components/error";
import api from "../../api/axios";
import { useAuth } from "../../context/AuthContext";

/* ============================================================
   ENDPOINTS
   ============================================================ */

const PI_CUSTOMERS_ENDPOINT = "/erp/proforma-invoice-customers/";
const PI_NEXT_NUMBER_ENDPOINT = "/erp/proforma-invoices/next-number/";
const PI_SAVE_ENDPOINT = "/erp/proforma-invoices/";
const PI_DETAIL_ENDPOINT = "/erp/proforma-invoices/";
const COMPANY_BANK_DETAILS_ENDPOINT = "/erp/company-bank-details/";

/* Single generic error message for every failure. */
const GENERIC_ERROR = "Something went wrong. Please try again.";

/* ============================================================
   PRINT ENGINE LOADER
   ============================================================ */

let proformaInvoicePrintEnginePromise = null;
function loadProformaInvoicePrintEngine() {
  if (typeof window.generateProformaInvoicePrint === "function") {
    return Promise.resolve();
  }
  if (proformaInvoicePrintEnginePromise)
    return proformaInvoicePrintEnginePromise;

  proformaInvoicePrintEnginePromise = new Promise((resolve, reject) => {
    const existing = document.querySelector(
      'script[data-proforma-invoice-print-engine="true"]',
    );
    if (existing) {
      existing.addEventListener("load", () => resolve());
      existing.addEventListener("error", () =>
        reject(new Error("ProformaInvoicePrint.js failed to load")),
      );
      return;
    }
    const script = document.createElement("script");
    script.src = "/ProformaInvoicePrint.js";
    script.async = true;
    script.dataset.proformaInvoicePrintEngine = "true";
    script.onload = () => resolve();
    script.onerror = () => {
      proformaInvoicePrintEnginePromise = null;
      reject(new Error("ProformaInvoicePrint.js failed to load"));
    };
    document.head.appendChild(script);
  });

  return proformaInvoicePrintEnginePromise;
}

/* ============================================================
   CONSTANTS
   ============================================================ */

const COMPANY = {
  name: "MUGIL ENGINEERING INDUSTRY",
  worksLine1: "Works : 2/89. SF No 105, Thanjavur Main Road,",
  worksLine2: "Devarayaneri, Assoor Post, Trichy - 620 015.",
  gstin: "33AHDPR8644K1ZX",
  ssiNo: "18.13.18257 dt 31.01.2001",
  cell1: "98424-52887",
  cell2: "89039-52887",
  pan: "AHDPR8644K",
};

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

const EMPTY_PARTY = {
  companyName: "",
  gst: "",
  address: "",
  state: "",
  stateCode: "",
  phone: "",
  email: "",
};

const emptyPartyDetails = () => ({ ...EMPTY_PARTY });

const emptyItem = () => ({
  id: Date.now() + Math.random(),
  description: "",
  hsn: "",
  quantity: "",
  unit: "",
  rate: "",
  // Values of user-defined columns, keyed by the stable column id.
  customValues: {},
});

const defaultFormData = {
  proformaNo: "",
  date: "",
  validUntil: "",
  paymentTerms: "50% Advance, Balance Before Dispatch",

  referenceNo: "",
  customerPoNo: "",
  poDate: "",
  placeOfSupply: "",

  receiverGst: "",
  consigneeGst: "",

  receiverDetails: emptyPartyDetails(),
  consigneeDetails: emptyPartyDetails(),

  receiverAddressOptionId: "",
  consigneeAddressOptionId: "",

  companyAddressId: "unit1",

  // Frontend-session only: manual signing is the default for every new document.
  includeDigitalSignature: false,

  cgstPct: 9,
  sgstPct: 9,
  igstPct: 0,
  roundedOff: 0,

  // Loaded from GET /erp/company-bank-details/ on component mount.
  bankName: "",
  accountNumber: "",
  branch: "",
  ifsc: "",

  declaration:
    "This Proforma Invoice is issued for the purpose of order confirmation and advance payment only. It does not constitute a demand for payment under GST law and holds no value as a Tax Invoice for input credit purposes.",

  enclosureText:
    "This is a Proforma Invoice, not a demand for payment or a Tax Invoice.\n" +
    "Prices are valid until the date mentioned above.\n" +
    "GST will be charged as applicable at the time of actual supply.\n" +
    "Delivery: 3–4 weeks from receipt of confirmed order & advance.\n" +
    "Goods once dispatched will not be taken back.",
};

/* ============================================================
   HELPERS
   ============================================================ */

function numberToWordsIndian(num) {
  num = Math.round(num || 0);
  if (num === 0) return "Zero";

  const ones = [
    "",
    "One",
    "Two",
    "Three",
    "Four",
    "Five",
    "Six",
    "Seven",
    "Eight",
    "Nine",
    "Ten",
    "Eleven",
    "Twelve",
    "Thirteen",
    "Fourteen",
    "Fifteen",
    "Sixteen",
    "Seventeen",
    "Eighteen",
    "Nineteen",
  ];
  const tens = [
    "",
    "",
    "Twenty",
    "Thirty",
    "Forty",
    "Fifty",
    "Sixty",
    "Seventy",
    "Eighty",
    "Ninety",
  ];

  const twoDigits = (n) => {
    if (n < 20) return ones[n];
    return tens[Math.floor(n / 10)] + (n % 10 ? " " + ones[n % 10] : "");
  };

  const threeDigits = (n) => {
    if (n < 100) return twoDigits(n);
    return (
      ones[Math.floor(n / 100)] +
      " Hundred" +
      (n % 100 ? " and " + twoDigits(n % 100) : "")
    );
  };

  let result = "";
  const crore = Math.floor(num / 10000000);
  num %= 10000000;
  const lakh = Math.floor(num / 100000);
  num %= 100000;
  const thousand = Math.floor(num / 1000);
  num %= 1000;
  const hundred = num;

  if (crore) result += threeDigits(crore) + " Crore ";
  if (lakh) result += threeDigits(lakh) + " Lakh ";
  if (thousand) result += threeDigits(thousand) + " Thousand ";
  if (hundred) result += threeDigits(hundred);

  return result.trim();
}

const round2 = (value) => {
  const n = Number(value);
  if (!isFinite(n)) return 0;
  return Number(n.toFixed(2));
};

const backendToParty = (customer) => ({
  companyName: customer?.company_name || "",
  gst: customer?.gst_number || "",
  address: customer?.address || "",
  state: customer?.state || "",
  stateCode: customer?.state_code || "",
  phone: customer?.phone || "",
  email: customer?.email || "",
});

const partyToBackend = (party) => ({
  company_name: party?.companyName?.trim() || "",
  address: party?.address?.trim() || "",
  contact_person: "",
  phone: party?.phone?.trim() || "",
  gst_number: party?.gst?.trim() || "",
  email: party?.email?.trim() || "",
  state: party?.state?.trim() || "",
  state_code: party?.stateCode?.trim() || "",
});

const partiesAreEqual = (a, b) => {
  if (!a || !b) return false;
  const keys = [
    "companyName",
    "gst",
    "address",
    "state",
    "stateCode",
    "phone",
    "email",
  ];
  return keys.every(
    (k) => String(a[k] || "").trim() === String(b[k] || "").trim(),
  );
};

/* ============================================================
   COLUMN CONFIGURATION (item description table)
   ------------------------------------------------------------
   One schema drives the form table, the preview, the PDF and the
   print layout. The maximum is a SINGLE configuration value: the
   original print layout has six printable columns (SL.NO,
   Description, HSN/SAC, Quantity, Rate, Amount). The frontend
   Actions column is never printable and is not counted.
   ============================================================ */

const PI_MAX_PRINTABLE_COLUMNS = 6;
const COLUMN_LABEL_MAX = 60;

const COLUMN_TYPE_OPTIONS = [
  { value: "text", label: "Text" },
  { value: "multiline", label: "Multiline text" },
  { value: "number", label: "Number" },
  { value: "decimal", label: "Decimal" },
  { value: "date", label: "Date" },
];

const ALL_COLUMN_TYPES = [
  ...COLUMN_TYPE_OPTIONS.map((t) => t.value),
  "serial",
  "amount",
];
const COLUMN_ALIGNS = ["left", "center", "right"];
const COLUMN_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
const COLUMN_KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
const BUILTIN_COLUMN_KEYS = [
  "sno",
  "description",
  "hsn",
  "quantity",
  "rate",
  "amount",
];
/* Required by calculations / validation / backend: cannot be deleted. */
const MANDATORY_COLUMN_KEYS = [
  "sno",
  "description",
  "quantity",
  "rate",
  "amount",
];
/* Fixed position: serial number first, amount last (totals and tax
   rows are aligned to the last column). */
const LOCKED_POSITION_KEYS = ["sno", "amount"];

const maxColumnsMessage = (max) =>
  `Maximum ${max} columns are allowed for this document. Remove an existing optional column before adding a new column.`;

const defaultAlignFor = (type) => {
  if (type === "serial" || type === "date") return "center";
  if (type === "amount" || type === "number" || type === "decimal") {
    return "right";
  }
  return "left";
};

/* Stable technical ids/keys. Labels are display-only. */
const buildDefaultColumns = () => [
  { id: "col_sno", key: "sno", label: "SL.NO", type: "serial", width: 6, required: true, locked: true, align: "center", builtin: true },
  { id: "col_description", key: "description", label: "Description of Goods", type: "text", width: 32, required: true, locked: false, align: "left", builtin: true },
  { id: "col_hsn", key: "hsn", label: "HSN / SAC", type: "text", width: 12, required: false, locked: false, align: "center", builtin: true },
  { id: "col_quantity", key: "quantity", label: "Quantity", type: "decimal", width: 15, required: true, locked: false, align: "center", builtin: true },
  { id: "col_rate", key: "rate", label: "Rate", type: "decimal", width: 17.5, required: true, locked: false, align: "right", builtin: true },
  { id: "col_amount", key: "amount", label: "Amount Rs", type: "amount", width: 17.5, required: true, locked: true, align: "right", builtin: true },
];

const DEFAULT_BUILTIN_TYPES = Object.fromEntries(
  buildDefaultColumns().map((c) => [c.key, c.type]),
);

const makeColumnId = () =>
  `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

const minWidthFor = (col) => {
  if (col.builtin && col.key === "sno") return 4;
  if (col.builtin && col.key === "description") return 20;
  return 6;
};

const maxWidthFor = (col) => {
  if (col.builtin && col.key === "sno") return 10;
  if (col.builtin && col.key === "description") return 60;
  return 50;
};

/* Structural validation. Returns a list of human-readable problems. */
function validateColumnConfig(columns, maxColumns) {
  const errors = [];

  if (!Array.isArray(columns) || !columns.length) {
    return ["The column configuration is empty."];
  }

  if (columns.length > maxColumns) {
    errors.push(maxColumnsMessage(maxColumns));
  }

  const ids = new Set();
  const keys = new Set();

  columns.forEach((col, i) => {
    const n = i + 1;
    if (!col || typeof col !== "object") {
      errors.push(`Column ${n} is invalid.`);
      return;
    }
    if (!COLUMN_ID_RE.test(String(col.id))) {
      errors.push(`Column ${n} has an invalid id.`);
    } else if (ids.has(col.id)) {
      errors.push(`Duplicate column id: ${col.id}.`);
    }
    ids.add(col.id);

    if (!COLUMN_KEY_RE.test(String(col.key))) {
      errors.push(`Column ${n} has an invalid field key.`);
    } else if (keys.has(col.key)) {
      errors.push(`Duplicate column field key: ${col.key}.`);
    } else if (col.builtin && !BUILTIN_COLUMN_KEYS.includes(col.key)) {
      errors.push(`Column ${n} uses an unknown built-in key.`);
    } else if (!col.builtin && !String(col.key).startsWith("custom_")) {
      errors.push(`Custom column ${n} must use a custom_ field key.`);
    }
    keys.add(col.key);

    const label = String(col.label ?? "").trim();
    if (!label) {
      errors.push(`Column ${n} needs a heading.`);
    } else if (label.length > COLUMN_LABEL_MAX) {
      errors.push(
        `Column ${n} heading must be at most ${COLUMN_LABEL_MAX} characters.`,
      );
    }

    if (!ALL_COLUMN_TYPES.includes(col.type)) {
      errors.push(`Column ${n} has an unsupported data type.`);
    }
    if (!COLUMN_ALIGNS.includes(col.align)) {
      errors.push(`Column ${n} has an invalid alignment.`);
    }
    const width = Number(col.width);
    if (!isFinite(width) || width <= 0 || width > 100) {
      errors.push(`Column ${n} has an invalid width.`);
    }
  });

  MANDATORY_COLUMN_KEYS.forEach((key) => {
    if (!columns.some((c) => c && c.builtin && c.key === key)) {
      errors.push(`The mandatory "${key}" column is missing.`);
    }
  });

  if (columns[0] && !(columns[0].builtin && columns[0].key === "sno")) {
    errors.push("The serial number column must be first.");
  }
  const last = columns[columns.length - 1];
  if (last && !(last.builtin && last.key === "amount")) {
    errors.push("The amount column must be last.");
  }

  return errors;
}

/*
 * Scales widths so they total exactly 100% while respecting each column's
 * safe minimum / maximum. Returns { columns, error }.
 */
function fitColumnWidths(columns) {
  const mins = columns.map(minWidthFor);
  const maxs = columns.map(maxWidthFor);
  const sum = (arr) => arr.reduce((a, b) => a + b, 0);

  if (sum(mins) > 100 || sum(maxs) < 100) {
    return {
      columns,
      error:
        "These columns cannot fit within the printable width. Remove a column or reduce widths.",
    };
  }

  let w = columns.map((c, i) =>
    Math.min(Math.max(Number(c.width) || mins[i], mins[i]), maxs[i]),
  );

  const diff = 100 - sum(w);
  if (Math.abs(diff) > 0.0005) {
    const room = w.map((v, i) => (diff > 0 ? maxs[i] - v : v - mins[i]));
    const roomTotal = sum(room);
    if (roomTotal > 0) {
      const sign = diff > 0 ? 1 : -1;
      w = w.map(
        (v, i) =>
          v + sign * Math.min(room[i], (Math.abs(diff) * room[i]) / roomTotal),
      );
    }
  }

  w = w.map((v) => Math.round(v * 100) / 100);

  /* Put the rounding remainder on the Description column. */
  const descIdx = Math.max(
    0,
    columns.findIndex((c) => c.builtin && c.key === "description"),
  );
  w[descIdx] = Math.round((w[descIdx] + (100 - sum(w))) * 100) / 100;

  if (
    Math.abs(sum(w) - 100) > 0.01 ||
    w.some((v, i) => v < mins[i] - 0.01 || v > maxs[i] + 0.01)
  ) {
    return {
      columns,
      error: "Column widths could not be fitted to 100% of the page width.",
    };
  }

  return {
    columns: columns.map((c, i) => ({ ...c, width: w[i] })),
    error: "",
  };
}

/*
 * Reads a saved configuration (older documents have none -> defaults).
 * Over-limit configurations are KEPT (never silently trimmed) together
 * with a warning so the user can fix them in Manage Columns.
 */
function sanitizeLoadedColumns(raw) {
  if (raw === undefined || raw === null || raw === "") {
    return { columns: buildDefaultColumns(), warning: "" };
  }

  let parsed = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      parsed = null;
    }
  }

  const fallback = (reason) => ({
    columns: buildDefaultColumns(),
    warning: `The saved column configuration could not be used (${reason}). The default columns were loaded instead; saving will replace the unreadable configuration.`,
  });

  if (!Array.isArray(parsed) || !parsed.length) {
    return fallback("empty or unreadable");
  }

  const cleaned = parsed.map((c) => {
    const builtin = c?.builtin === true;
    const key = String(c?.key ?? "");
    const type = builtin
      ? (DEFAULT_BUILTIN_TYPES[key] ?? String(c?.type))
      : String(c?.type);
    return {
      id: String(c?.id ?? ""),
      key,
      label: String(c?.label ?? "").trim(),
      type,
      width: Number(c?.width),
      /* Protection flags are derived, never trusted from storage. */
      required: builtin && MANDATORY_COLUMN_KEYS.includes(key),
      locked: builtin && LOCKED_POSITION_KEYS.includes(key),
      align: COLUMN_ALIGNS.includes(c?.align) ? c.align : defaultAlignFor(type),
      builtin,
    };
  });

  const structural = validateColumnConfig(cleaned, Infinity);
  if (structural.length) return fallback(structural[0]);

  const fitted = fitColumnWidths(cleaned);
  const columns = fitted.error ? cleaned : fitted.columns;

  return {
    columns,
    warning:
      columns.length > PI_MAX_PRINTABLE_COLUMNS
        ? `This document has ${columns.length} columns. ${maxColumnsMessage(PI_MAX_PRINTABLE_COLUMNS)}`
        : "",
  };
}

const hasValue = (v) => v !== undefined && v !== null && String(v).trim() !== "";

const getCellValue = (col, item) =>
  col.builtin ? item[col.key] : item.customValues?.[col.id];

const columnHasData = (col, items) => {
  if (col.type === "serial" || col.type === "amount") return false;
  return items.some(
    (it) =>
      hasValue(getCellValue(col, it)) ||
      (col.builtin && col.key === "quantity" && hasValue(it.unit)),
  );
};

const withCustomValues = (item) => ({
  ...item,
  customValues:
    item && typeof item.customValues === "object" && item.customValues
      ? item.customValues
      : {},
});

const columnMinPx = (col) => {
  if (col.type === "serial") return 50;
  if (col.builtin && col.key === "description") return 220;
  if (col.builtin && col.key === "quantity") return 160;
  if (col.type === "multiline") return 200;
  if (col.type === "date") return 150;
  if (col.type === "number" || col.type === "decimal") return 110;
  if (col.type === "amount") return 120;
  return 130;
};

const FIXED_TYPE_LABELS = {
  sno: "Auto serial number",
  description: "Text",
  hsn: "Text",
  quantity: "Decimal (+ unit)",
  rate: "Decimal (currency)",
  amount: "Calculated",
};

/* ============================================================
   MANAGE COLUMNS DIALOG
   ============================================================ */
function ManageColumnsDialog({
  columns,
  items,
  maxColumns,
  onApply,
  onClose,
}) {
  const [draft, setDraft] = useState(() => columns.map((c) => ({ ...c })));
  const [newLabel, setNewLabel] = useState("");
  const [newType, setNewType] = useState("text");
  const [addMessage, setAddMessage] = useState("");
  const [errors, setErrors] = useState([]);
  const firstInputRef = useRef(null);

  useEffect(() => {
    firstInputRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const atLimit = draft.length >= maxColumns;
  const overLimit = draft.length > maxColumns;
  const widthTotal = draft.reduce((s, c) => s + (Number(c.width) || 0), 0);

  const patchColumn = (id, patch) =>
    setDraft((prev) => prev.map((c) => (c.id === id ? { ...c, ...patch } : c)));

  const moveColumn = (id, direction) =>
    setDraft((prev) => {
      const idx = prev.findIndex((c) => c.id === id);
      const target = idx + direction;
      if (idx < 0 || prev[idx].locked) return prev;
      if (target < 1 || target > prev.length - 2) return prev;
      const next = [...prev];
      [next[idx], next[target]] = [next[target], next[idx]];
      return next;
    });

  const removeColumn = (id) =>
    setDraft((prev) => prev.filter((c) => c.id !== id || c.required));

  const addColumn = () => {
    setErrors([]);
    if (draft.length >= maxColumns) {
      setAddMessage(maxColumnsMessage(maxColumns));
      return;
    }
    const label = newLabel.trim();
    if (!label) {
      setAddMessage("Enter a heading for the new column.");
      return;
    }
    if (label.length > COLUMN_LABEL_MAX) {
      setAddMessage(`Headings can be at most ${COLUMN_LABEL_MAX} characters.`);
      return;
    }
    const id = makeColumnId();
    const column = {
      id,
      key: `custom_${id}`,
      label,
      type: newType,
      width: 10,
      required: false,
      locked: false,
      align: defaultAlignFor(newType),
      builtin: false,
    };
    /* New columns go just before the (fixed) Amount column. */
    setDraft((prev) => [...prev.slice(0, -1), column, prev[prev.length - 1]]);
    setNewLabel("");
    setAddMessage("");
  };

  const resetToDefault = () => {
    setDraft(buildDefaultColumns());
    setErrors([]);
    setAddMessage("");
  };

  const apply = () => {
    const cleaned = draft.map((c) => ({
      ...c,
      label: String(c.label ?? "").trim(),
      width: Number(c.width),
    }));

    const problems = validateColumnConfig(cleaned, maxColumns);
    cleaned.forEach((c) => {
      const lo = minWidthFor(c);
      const hi = maxWidthFor(c);
      if (isFinite(c.width) && (c.width < lo || c.width > hi)) {
        problems.push(
          `The width of "${c.label || "a column"}" must be between ${lo}% and ${hi}%.`,
        );
      }
    });
    if (problems.length) {
      setErrors(problems);
      return;
    }

    const fitted = fitColumnWidths(cleaned);
    if (fitted.error) {
      setErrors([fitted.error]);
      return;
    }

    const removed = columns.filter((c) => !cleaned.some((d) => d.id === c.id));
    const removedWithData = removed.filter((c) => columnHasData(c, items));
    const typeChanged = cleaned.filter((d) => {
      const old = columns.find((c) => c.id === d.id);
      return old && old.type !== d.type && columnHasData(old, items);
    });

    const warnings = [];
    if (removedWithData.length) {
      warnings.push(
        `These columns contain item data that will be permanently removed: ${removedWithData
          .map((c) => `"${c.label}"`)
          .join(", ")}.`,
      );
    }
    if (typeChanged.length) {
      warnings.push(
        `The data type changed for ${typeChanged
          .map((c) => `"${c.label}"`)
          .join(", ")}; existing values may not display correctly.`,
      );
    }
    if (
      warnings.length &&
      !window.confirm(`${warnings.join("\n\n")}\n\nContinue?`)
    ) {
      return;
    }

    onApply(fitted.columns, removed);
  };

  return (
    <div
      className="mc-overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="mc-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="mc-title"
      >
        <div className="mc-head">
          <h3 id="mc-title" className="mc-title">
            Manage Columns
          </h3>
          <span
            className={`form-columns-count${
              overLimit ? " is-over" : atLimit ? " is-full" : ""
            }`}
          >
            Columns used: {draft.length} / {maxColumns}
          </span>
        </div>

        <div className="mc-body">
          <p className="mc-hint">
            Rename headings, reorder with the arrow buttons, set widths and add
            custom columns. SL.NO stays first and Amount stays last. Mandatory
            columns cannot be deleted. Changes apply only when you press Apply.
          </p>

          {(atLimit || addMessage) && (
            <div
              className={`form-columns-alert${overLimit ? " is-error" : ""}`}
              role="alert"
            >
              {addMessage || maxColumnsMessage(maxColumns)}
            </div>
          )}

          {errors.length > 0 && (
            <ul className="mc-errors" role="alert">
              {errors.map((message) => (
                <li key={message}>{message}</li>
              ))}
            </ul>
          )}

          <ul className="mc-list">
            {draft.map((col, idx) => (
              <li
                key={col.id}
                className={`mc-row${col.locked ? " is-locked" : ""}`}
              >
                <span className="mc-index">{idx + 1}</span>

                <input
                  ref={idx === 0 ? firstInputRef : null}
                  className="form-input"
                  value={col.label}
                  maxLength={COLUMN_LABEL_MAX}
                  onChange={(e) => patchColumn(col.id, { label: e.target.value })}
                  aria-label={`Heading for column ${idx + 1}`}
                />

                {col.builtin ? (
                  <span className="mc-type-fixed">
                    {FIXED_TYPE_LABELS[col.key]}
                    {col.required && <span className="mc-badge">Mandatory</span>}
                  </span>
                ) : (
                  <select
                    className="form-input"
                    value={col.type}
                    onChange={(e) =>
                      patchColumn(col.id, {
                        type: e.target.value,
                        align: defaultAlignFor(e.target.value),
                      })
                    }
                    aria-label={`Data type for ${col.label || "column"}`}
                  >
                    {COLUMN_TYPE_OPTIONS.map((t) => (
                      <option key={t.value} value={t.value}>
                        {t.label}
                      </option>
                    ))}
                  </select>
                )}

                <input
                  className="form-input form-input-number"
                  type="number"
                  min={minWidthFor(col)}
                  max={maxWidthFor(col)}
                  step="0.5"
                  value={col.width}
                  onChange={(e) =>
                    patchColumn(col.id, {
                      width: e.target.value === "" ? "" : Number(e.target.value),
                    })
                  }
                  aria-label={`Width of ${col.label || "column"} in percent`}
                />

                <div className="mc-row-actions">
                  <button
                    type="button"
                    className="btn btn-outline btn-sm"
                    onClick={() => moveColumn(col.id, -1)}
                    disabled={col.locked || idx <= 1}
                    aria-label={`Move ${col.label} up`}
                    title="Move up"
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    className="btn btn-outline btn-sm"
                    onClick={() => moveColumn(col.id, 1)}
                    disabled={col.locked || idx >= draft.length - 2}
                    aria-label={`Move ${col.label} down`}
                    title="Move down"
                  >
                    ↓
                  </button>
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    onClick={() => removeColumn(col.id)}
                    disabled={col.required}
                    title={
                      col.required
                        ? "Mandatory column cannot be deleted"
                        : "Delete column"
                    }
                    aria-label={`Delete ${col.label}`}
                  >
                    Delete
                  </button>
                </div>
              </li>
            ))}
          </ul>

          <p className="mc-width-total">
            Total width: {widthTotal.toFixed(1)}% — widths are scaled to exactly
            100% (within safe limits) when you apply.
          </p>

          <div className="mc-add">
            <div className="mc-add-grid">
              <div className="form-group">
                <label className="form-label" htmlFor="mc-new-label">
                  New column heading
                </label>
                <input
                  id="mc-new-label"
                  className="form-input"
                  value={newLabel}
                  maxLength={COLUMN_LABEL_MAX}
                  placeholder="e.g. Drawing Number"
                  onChange={(e) => {
                    setNewLabel(e.target.value);
                    setAddMessage("");
                  }}
                />
              </div>
              <div className="form-group">
                <label className="form-label" htmlFor="mc-new-type">
                  Data type
                </label>
                <select
                  id="mc-new-type"
                  className="form-input"
                  value={newType}
                  onChange={(e) => setNewType(e.target.value)}
                >
                  {COLUMN_TYPE_OPTIONS.map((t) => (
                    <option key={t.value} value={t.value}>
                      {t.label}
                    </option>
                  ))}
                </select>
              </div>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={addColumn}
                disabled={atLimit}
              >
                + Add Column
              </button>
            </div>
          </div>
        </div>

        <div className="mc-foot">
          <button
            type="button"
            className="btn btn-outline"
            onClick={resetToDefault}
          >
            Reset to default
          </button>
          <div style={{ display: "flex", gap: 10 }}>
            <button type="button" className="btn btn-outline" onClick={onClose}>
              Cancel
            </button>
            <button type="button" className="btn btn-primary" onClick={apply}>
              Apply
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

/* ============================================================
   COMPONENT
   ============================================================ */

export default function ProformaInvoiceForm() {
  const { accessToken } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();

  // ============================================================
  // REPORT VIEW MODE
  // ============================================================
  const reportMode = location.state?.mode;
  const reportNumber = location.state?.documentNumber;

  const [numberChoice, setNumberChoice] = useState(
    reportMode === "view" && reportNumber ? "existing" : "auto",
  );

  const [formData, setFormData] = useState(defaultFormData);
  const [items, setItems] = useState([emptyItem()]);
  const [saveStatus, setSaveStatus] = useState("");

  /* Item table column schema (shared by form, preview, PDF and print). */
  const [columns, setColumns] = useState(buildDefaultColumns);
  const [columnsWarning, setColumnsWarning] = useState("");
  const [manageColumnsOpen, setManageColumnsOpen] = useState(false);

  /* Customer selection state */
  const [customers, setCustomers] = useState([]);
  const [customersLoading, setCustomersLoading] = useState(false);
  const [customersError, setCustomersError] = useState("");

  const [selectedReceiverId, setSelectedReceiverId] = useState("");
  const [selectedConsigneeId, setSelectedConsigneeId] = useState("");

  const [originalReceiver, setOriginalReceiver] = useState(null);
  const [originalConsignee, setOriginalConsignee] = useState(null);

  const [receiverAction, setReceiverAction] = useState(null);
  const [receiverActionError, setReceiverActionError] = useState("");
  const [consigneeAction, setConsigneeAction] = useState(null);
  const [consigneeActionError, setConsigneeActionError] = useState("");

  /* Proforma number + submit */
  const [proformaNumberLoading, setProformaNumberLoading] = useState(false);
  const [proformaNumberError, setProformaNumberError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState("");

  /* ============================================================
     BACK NAVIGATION
     ------------------------------------------------------------
     Menu -> Report -> View -> Form: Back returns to the report.
     1. If the report page passes `returnTo` (and optionally
        `returnState`) in the router state, go exactly there so the
        report context/filters are preserved.
     2. Otherwise, if there is an in-app history entry, go back to it
        (the report page when opened via View, or the menu page).
     3. Otherwise (form opened directly in a fresh tab) fall back to
        the Accounts menu instead of leaving the app.
     ============================================================ */
  const handleBack = useCallback(() => {
    const returnTo = location.state?.returnTo;
    if (returnTo) {
      navigate(returnTo, { state: location.state?.returnState });
      return;
    }
    if (window.history.state?.idx > 0) {
      navigate(-1);
      return;
    }
    navigate("/accounts");
  }, [navigate, location.state]);

  /* ============================================================
     LOAD COMPANY BANK DETAILS (READ-ONLY)
     ============================================================ */
  useEffect(() => {
    if (!accessToken) return;
    let cancelled = false;

    (async () => {
      try {
        const response = await api.get(COMPANY_BANK_DETAILS_ENDPOINT, {
          headers: { Authorization: `Bearer ${accessToken}` },
        });

        if (cancelled) return;

        const data = response.data?.data ?? response.data ?? {};

        setFormData((prev) => ({
          ...prev,
          bankName: data.bank_name ?? prev.bankName,
          accountNumber: data.account_number ?? prev.accountNumber,
          branch: data.branch ?? prev.branch,
          ifsc: data.ifsc ?? prev.ifsc,
        }));
      } catch (err) {
        console.error("Failed to load company bank details:", err);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [accessToken]);

  /* ============================================================
     LOAD CUSTOMERS
     ============================================================ */
  const loadCustomers = useCallback(async () => {
    if (!accessToken) return [];

    try {
      setCustomersLoading(true);
      setCustomersError("");

      const response = await api.get(PI_CUSTOMERS_ENDPOINT, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });

      const responseData = response.data;
      let customerList = [];

      if (Array.isArray(responseData)) {
        customerList = responseData;
      } else if (Array.isArray(responseData?.data)) {
        customerList = responseData.data;
      } else if (Array.isArray(responseData?.results)) {
        customerList = responseData.results;
      }

      setCustomers(customerList);
      return customerList;
    } catch (error) {
      console.error("Failed to load proforma invoice customers:", error);
      setCustomers([]);
      setCustomersError(GENERIC_ERROR);
      return [];
    } finally {
      setCustomersLoading(false);
    }
  }, [accessToken]);

  /* ============================================================
     LOAD NEXT PROFORMA NUMBER
     ============================================================ */
  const loadProformaNumber = useCallback(async () => {
    if (!accessToken) return;

    try {
      setProformaNumberLoading(true);
      setProformaNumberError("");

      const response = await api.get(PI_NEXT_NUMBER_ENDPOINT, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });

      const responseData = response.data;

      if (!responseData?.success || !responseData?.proforma_no) {
        throw new Error("bad response");
      }

      const proformaNo = responseData.proforma_no;
      const serverData = responseData.data;

      if (serverData) {
        setFormData((prev) => ({
          ...prev,
          proformaNo,

          date: serverData.date || prev.date,
          validUntil: serverData.valid_until || prev.validUntil,
          paymentTerms: serverData.payment_terms ?? prev.paymentTerms,

          referenceNo: serverData.reference_no ?? prev.referenceNo,
          customerPoNo: serverData.customer_po_no ?? prev.customerPoNo,
          poDate: serverData.po_date ?? prev.poDate,
          placeOfSupply: serverData.place_of_supply ?? prev.placeOfSupply,

          receiverGst: serverData.receiver_gst ?? prev.receiverGst,
          consigneeGst: serverData.consignee_gst ?? prev.consigneeGst,
          receiverDetails: serverData.receiver_details
            ? { ...EMPTY_PARTY, ...serverData.receiver_details }
            : prev.receiverDetails,
          consigneeDetails: serverData.consignee_details
            ? { ...EMPTY_PARTY, ...serverData.consignee_details }
            : prev.consigneeDetails,

          receiverAddressOptionId:
            serverData.receiver_address_option_id ??
            prev.receiverAddressOptionId,
          consigneeAddressOptionId:
            serverData.consignee_address_option_id ??
            prev.consigneeAddressOptionId,

          companyAddressId:
            serverData.company_address_id ?? prev.companyAddressId,

          cgstPct: serverData.cgst_percent ?? prev.cgstPct,
          sgstPct: serverData.sgst_percent ?? prev.sgstPct,
          igstPct: serverData.igst_percent ?? prev.igstPct,
          roundedOff: serverData.rounded_off ?? prev.roundedOff,

          // Bank details always come from the backend .env GET endpoint,
          // not from previously saved invoice data.

          declaration: serverData.declaration ?? prev.declaration,
          enclosureText: serverData.enclosure_text ?? prev.enclosureText,
        }));

        if (Array.isArray(serverData.items) && serverData.items.length) {
          setItems(serverData.items.map(withCustomValues));
        }

        {
          // Older documents have no configuration -> default columns.
          const loaded = sanitizeLoadedColumns(
            serverData.column_config ?? serverData.document_data?.columns,
          );
          setColumns(loaded.columns);
          setColumnsWarning(loaded.warning);
        }
      } else {
        setFormData((prev) => ({ ...prev, proformaNo }));
      }
    } catch (error) {
      console.error("Failed to load proforma number:", error);
      setProformaNumberError(GENERIC_ERROR);
    } finally {
      setProformaNumberLoading(false);
    }
  }, [accessToken]);

  /* ============================================================
     LOAD EXISTING PROFORMA FROM ACCOUNTS REPORTS
     ============================================================ */
  const loadExistingProforma = useCallback(
    async (proformaNo, customerList = []) => {
      if (!accessToken || !proformaNo) return;

      try {
        setProformaNumberLoading(true);
        setProformaNumberError("");

        const response = await api.get(
          `${PI_DETAIL_ENDPOINT}${encodeURIComponent(proformaNo)}/`,
          { headers: { Authorization: `Bearer ${accessToken}` } },
        );

        const responseData = response.data?.data ?? response.data;
        if (!responseData || response.data?.success === false) {
          throw new Error("Proforma invoice not found");
        }

        const receiver = {
          ...EMPTY_PARTY,
          ...(responseData.receiver_details || {}),
        };
        const consignee = {
          ...EMPTY_PARTY,
          ...(responseData.consignee_details || {}),
        };

        // Match saved receiver/consignee against the customer master so the
        // dropdowns and customer actions show the correct selection.
        const receiverCustomer = customerList.find(
          (customer) =>
            String(customer.company_name || "")
              .trim()
              .toLowerCase() ===
            String(receiver.companyName || "")
              .trim()
              .toLowerCase(),
        );
        const consigneeCustomer = customerList.find(
          (customer) =>
            String(customer.company_name || "")
              .trim()
              .toLowerCase() ===
            String(consignee.companyName || "")
              .trim()
              .toLowerCase(),
        );

        setSelectedReceiverId(
          receiverCustomer ? String(receiverCustomer.id) : "",
        );
        setSelectedConsigneeId(
          consigneeCustomer ? String(consigneeCustomer.id) : "",
        );
        setOriginalReceiver(
          receiverCustomer ? backendToParty(receiverCustomer) : null,
        );
        setOriginalConsignee(
          consigneeCustomer ? backendToParty(consigneeCustomer) : null,
        );

        setFormData((prev) => ({
          ...prev,
          proformaNo: responseData.proforma_no || proformaNo,
          date: responseData.date || "",
          validUntil: responseData.valid_until || "",
          paymentTerms: responseData.payment_terms ?? "",
          referenceNo: responseData.reference_no ?? "",
          customerPoNo: responseData.customer_po_no ?? "",
          poDate: responseData.po_date || "",
          placeOfSupply: responseData.place_of_supply ?? "",
          receiverGst: responseData.receiver_gst ?? receiver.gst ?? "",
          consigneeGst: responseData.consignee_gst ?? consignee.gst ?? "",
          receiverDetails: receiver,
          consigneeDetails: consignee,
          receiverAddressOptionId:
            responseData.receiver_address_option_id ?? "",
          consigneeAddressOptionId:
            responseData.consignee_address_option_id ?? "",
          companyAddressId: responseData.company_address_id ?? "unit1",
          cgstPct: responseData.cgst_percent ?? 0,
          sgstPct: responseData.sgst_percent ?? 0,
          igstPct: responseData.igst_percent ?? 0,
          roundedOff: responseData.rounded_off ?? 0,
          // Bank details are loaded from the dedicated company-bank endpoint.
          declaration: responseData.declaration ?? "",
          enclosureText: responseData.enclosure_text ?? "",
        }));

        setItems(
          Array.isArray(responseData.items) && responseData.items.length
            ? responseData.items.map((item, index) =>
                withCustomValues({
                  ...item,
                  id: item.id ?? `${Date.now()}-${index}`,
                }),
              )
            : [emptyItem()],
        );

        // Older documents have no configuration -> default columns.
        const loadedColumns = sanitizeLoadedColumns(
          responseData.column_config ?? responseData.document_data?.columns,
        );
        setColumns(loadedColumns.columns);
        setColumnsWarning(loadedColumns.warning);

        setNumberChoice("existing");
      } catch (error) {
        console.error("Failed to load existing proforma invoice:", error);
        setProformaNumberError(
          error.response?.status === 404
            ? "Proforma invoice not found."
            : GENERIC_ERROR,
        );
      } finally {
        setProformaNumberLoading(false);
      }
    },
    [accessToken],
  );

  /* ============================================================
     REPORT-VIEW: NUMBER CHOICE HANDLERS
     ============================================================ */
  const handleUseExistingNumber = useCallback(() => {
    setNumberChoice("existing");
    setFormData((prev) => ({ ...prev, proformaNo: reportNumber }));
    setProformaNumberError("");
  }, [reportNumber]);

  const handleUseNewNumber = useCallback(async () => {
    setNumberChoice("new");
    setFormData(defaultFormData);
    setItems([emptyItem()]);
    setColumns(buildDefaultColumns());
    setColumnsWarning("");
    setSelectedReceiverId("");
    setSelectedConsigneeId("");
    setOriginalReceiver(null);
    setOriginalConsignee(null);
    if (accessToken) {
      await loadProformaNumber();
    }
  }, [accessToken, loadProformaNumber]);

  /* ============================================================
     BOOTSTRAP
     ============================================================ */
  useEffect(() => {
    if (!accessToken) return;
    let cancelled = false;

    (async () => {
      const customerList = await loadCustomers();
      if (cancelled) return;

      const cameFromReportWithNumber = reportMode === "view" && !!reportNumber;

      if (cameFromReportWithNumber) {
        await loadExistingProforma(reportNumber, customerList || []);
      } else {
        await loadProformaNumber();
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    accessToken,
    loadCustomers,
    loadProformaNumber,
    loadExistingProforma,
    reportMode,
    reportNumber,
  ]);

  /* ============================================================
     BASIC SETTERS
     ============================================================ */
  const updateField = (field, value) => {
    setFormData((prev) => ({ ...prev, [field]: value }));
  };

  const updateItem = (id, field, value) => {
    setItems((prev) =>
      prev.map((it) => (it.id === id ? { ...it, [field]: value } : it)),
    );
  };

  /* Writes one cell. Built-in columns keep their original item field
     (description, hsn, quantity, rate); custom columns are stored in
     item.customValues under the stable column id, so renaming or
     reordering a column can never move data into another column. */
  const updateCell = (itemId, col, value) => {
    setItems((prev) =>
      prev.map((it) => {
        if (it.id !== itemId) return it;
        if (col.builtin) return { ...it, [col.key]: value };
        return {
          ...it,
          customValues: { ...(it.customValues || {}), [col.id]: value },
        };
      }),
    );
  };

  const applyColumnChanges = (nextColumns, removedColumns) => {
    setItems((prev) =>
      prev.map((it) => {
        let next = it;
        removedColumns.forEach((col) => {
          if (col.builtin) {
            next = {
              ...next,
              [col.key]: "",
              ...(col.key === "quantity" ? { unit: "" } : {}),
            };
          } else {
            const values = { ...(next.customValues || {}) };
            delete values[col.id];
            next = { ...next, customValues: values };
          }
        });
        return next;
      }),
    );
    setColumns(nextColumns);
    setColumnsWarning("");
    setManageColumnsOpen(false);
  };

  const closeManageColumns = useCallback(
    () => setManageColumnsOpen(false),
    [],
  );

  const addRow = () => setItems((prev) => [...prev, emptyItem()]);

  const duplicateRow = (id) => {
    setItems((prev) => {
      const idx = prev.findIndex((it) => it.id === id);
      if (idx === -1) return prev;
      const copy = {
        ...prev[idx],
        customValues: { ...(prev[idx].customValues || {}) },
        id: Date.now() + Math.random(),
      };
      const next = [...prev];
      next.splice(idx + 1, 0, copy);
      return next;
    });
  };

  const deleteRow = (id) => {
    setItems((prev) =>
      prev.length > 1 ? prev.filter((it) => it.id !== id) : prev,
    );
  };

  /* ============================================================
     RECEIVER — CUSTOMER SELECTION
     ============================================================ */
  const handleReceiverCustomerChange = useCallback(
    (customerId) => {
      setSelectedReceiverId(customerId);
      setReceiverActionError("");

      if (!customerId) {
        setOriginalReceiver(null);
        setFormData((prev) => ({
          ...prev,
          receiverGst: "",
          receiverDetails: emptyPartyDetails(),
          receiverAddressOptionId: "",
        }));
        return;
      }

      const customer = customers.find(
        (c) => String(c.id) === String(customerId),
      );
      if (!customer) return;

      const party = backendToParty(customer);

      setOriginalReceiver(party);
      setFormData((prev) => ({
        ...prev,
        receiverGst: party.gst,
        receiverDetails: party,
        receiverAddressOptionId: "",
      }));
    },
    [customers],
  );

  const updateReceiverField = (field, value) => {
    setFormData((prev) => ({
      ...prev,
      receiverDetails: { ...prev.receiverDetails, [field]: value },
    }));
  };

  const handleReceiverAddressOptionChange = (addressId) => {
    const chosen = COMPANY_ADDRESSES.find((a) => a.id === addressId);
    setFormData((prev) => ({
      ...prev,
      receiverAddressOptionId: addressId,
      receiverDetails: chosen
        ? { ...prev.receiverDetails, address: chosen.address }
        : prev.receiverDetails,
    }));
  };

  /* ============================================================
     CONSIGNEE — CUSTOMER SELECTION
     ============================================================ */
  const handleConsigneeCustomerChange = useCallback(
    (customerId) => {
      setSelectedConsigneeId(customerId);
      setConsigneeActionError("");

      if (!customerId) {
        setOriginalConsignee(null);
        setFormData((prev) => ({
          ...prev,
          consigneeGst: "",
          consigneeDetails: emptyPartyDetails(),
          consigneeAddressOptionId: "",
        }));
        return;
      }

      const customer = customers.find(
        (c) => String(c.id) === String(customerId),
      );
      if (!customer) return;

      const party = backendToParty(customer);

      setOriginalConsignee(party);
      setFormData((prev) => ({
        ...prev,
        consigneeGst: party.gst,
        consigneeDetails: party,
        consigneeAddressOptionId: "",
      }));
    },
    [customers],
  );

  const updateConsigneeField = (field, value) => {
    setFormData((prev) => ({
      ...prev,
      consigneeDetails: { ...prev.consigneeDetails, [field]: value },
    }));
  };

  const handleConsigneeAddressOptionChange = (addressId) => {
    const chosen = COMPANY_ADDRESSES.find((a) => a.id === addressId);
    setFormData((prev) => ({
      ...prev,
      consigneeAddressOptionId: addressId,
      consigneeDetails: chosen
        ? { ...prev.consigneeDetails, address: chosen.address }
        : prev.consigneeDetails,
    }));
  };

  /* ============================================================
     RECEIVER — ACTION STATE
     ============================================================ */
  const receiverMatched = useMemo(() => {
    const name = formData.receiverDetails?.companyName?.trim().toLowerCase();
    if (!name) return null;
    return (
      customers.find(
        (c) =>
          String(c.company_name || "")
            .trim()
            .toLowerCase() === name,
      ) || null
    );
  }, [customers, formData.receiverDetails?.companyName]);

  const receiverModified = useMemo(() => {
    if (!originalReceiver) return false;
    return !partiesAreEqual(formData.receiverDetails, originalReceiver);
  }, [originalReceiver, formData.receiverDetails]);

  const receiverAvailableAction = useMemo(() => {
    const hasName = !!formData.receiverDetails?.companyName?.trim();
    if (selectedReceiverId && originalReceiver && receiverModified) {
      return "update";
    }
    if (!receiverMatched && hasName) return "create";
    return null;
  }, [
    selectedReceiverId,
    originalReceiver,
    receiverModified,
    receiverMatched,
    formData.receiverDetails?.companyName,
  ]);

  /* ============================================================
     CONSIGNEE — ACTION STATE
     ============================================================ */
  const consigneeMatched = useMemo(() => {
    const name = formData.consigneeDetails?.companyName?.trim().toLowerCase();
    if (!name) return null;
    return (
      customers.find(
        (c) =>
          String(c.company_name || "")
            .trim()
            .toLowerCase() === name,
      ) || null
    );
  }, [customers, formData.consigneeDetails?.companyName]);

  const consigneeModified = useMemo(() => {
    if (!originalConsignee) return false;
    return !partiesAreEqual(formData.consigneeDetails, originalConsignee);
  }, [originalConsignee, formData.consigneeDetails]);

  const consigneeAvailableAction = useMemo(() => {
    const hasName = !!formData.consigneeDetails?.companyName?.trim();
    if (selectedConsigneeId && originalConsignee && consigneeModified) {
      return "update";
    }
    if (!consigneeMatched && hasName) return "create";
    return null;
  }, [
    selectedConsigneeId,
    originalConsignee,
    consigneeModified,
    consigneeMatched,
    formData.consigneeDetails?.companyName,
  ]);

  /* ============================================================
     CUSTOMER API HELPERS
     ============================================================ */
  const createCustomerApi = async (party) => {
    const response = await api.post(
      PI_CUSTOMERS_ENDPOINT,
      partyToBackend(party),
      { headers: { Authorization: `Bearer ${accessToken}` } },
    );

    const responseData = response.data;
    if (!responseData?.success || !responseData?.data) {
      throw new Error("bad response");
    }

    const newCustomer = responseData.data;
    setCustomers((prev) => [...prev, newCustomer]);
    return newCustomer;
  };

  const updateCustomerApi = async (customerId, party) => {
    const response = await api.patch(
      `${PI_CUSTOMERS_ENDPOINT}${customerId}/`,
      partyToBackend(party),
      { headers: { Authorization: `Bearer ${accessToken}` } },
    );

    const responseData = response.data;
    if (!responseData?.success || !responseData?.data) {
      throw new Error("bad response");
    }

    const updated = responseData.data;
    setCustomers((prev) =>
      prev.map((c) => (String(c.id) === String(updated.id) ? updated : c)),
    );
    return updated;
  };

  const handleReceiverCreate = useCallback(async () => {
    if (!accessToken) {
      setReceiverActionError("Session expired. Please login again.");
      return;
    }
    const party = formData.receiverDetails || {};
    if (!party.companyName?.trim()) {
      setReceiverActionError("Enter a company name first.");
      return;
    }

    try {
      setReceiverAction("create");
      setReceiverActionError("");
      const newCustomer = await createCustomerApi(party);

      setSelectedReceiverId(String(newCustomer.id));
      const fresh = backendToParty(newCustomer);
      setOriginalReceiver(fresh);
      setFormData((prev) => ({ ...prev, receiverDetails: fresh }));
    } catch (err) {
      console.error("Receiver create failed:", err);
      setReceiverActionError(GENERIC_ERROR);
    } finally {
      setReceiverAction(null);
    }
  }, [accessToken, formData.receiverDetails]);

  const handleReceiverUpdate = useCallback(async () => {
    if (!accessToken) {
      setReceiverActionError("Session expired. Please login again.");
      return;
    }
    if (!selectedReceiverId) {
      setReceiverActionError("Select a customer before updating.");
      return;
    }

    try {
      setReceiverAction("update");
      setReceiverActionError("");
      const updated = await updateCustomerApi(
        selectedReceiverId,
        formData.receiverDetails,
      );
      const fresh = backendToParty(updated);
      setOriginalReceiver(fresh);
      setFormData((prev) => ({ ...prev, receiverDetails: fresh }));
    } catch (err) {
      console.error("Receiver update failed:", err);
      setReceiverActionError(GENERIC_ERROR);
    } finally {
      setReceiverAction(null);
    }
  }, [accessToken, selectedReceiverId, formData.receiverDetails]);

  const handleReceiverReset = useCallback(() => {
    if (!originalReceiver) return;
    setReceiverActionError("");
    setFormData((prev) => ({
      ...prev,
      receiverDetails: { ...originalReceiver },
    }));
  }, [originalReceiver]);

  const handleConsigneeCreate = useCallback(async () => {
    if (!accessToken) {
      setConsigneeActionError("Session expired. Please login again.");
      return;
    }
    const party = formData.consigneeDetails || {};
    if (!party.companyName?.trim()) {
      setConsigneeActionError("Enter a company name first.");
      return;
    }

    try {
      setConsigneeAction("create");
      setConsigneeActionError("");
      const newCustomer = await createCustomerApi(party);

      setSelectedConsigneeId(String(newCustomer.id));
      const fresh = backendToParty(newCustomer);
      setOriginalConsignee(fresh);
      setFormData((prev) => ({ ...prev, consigneeDetails: fresh }));
    } catch (err) {
      console.error("Consignee create failed:", err);
      setConsigneeActionError(GENERIC_ERROR);
    } finally {
      setConsigneeAction(null);
    }
  }, [accessToken, formData.consigneeDetails]);

  const handleConsigneeUpdate = useCallback(async () => {
    if (!accessToken) {
      setConsigneeActionError("Session expired. Please login again.");
      return;
    }
    if (!selectedConsigneeId) {
      setConsigneeActionError("Select a customer before updating.");
      return;
    }

    try {
      setConsigneeAction("update");
      setConsigneeActionError("");
      const updated = await updateCustomerApi(
        selectedConsigneeId,
        formData.consigneeDetails,
      );
      const fresh = backendToParty(updated);
      setOriginalConsignee(fresh);
      setFormData((prev) => ({ ...prev, consigneeDetails: fresh }));
    } catch (err) {
      console.error("Consignee update failed:", err);
      setConsigneeActionError(GENERIC_ERROR);
    } finally {
      setConsigneeAction(null);
    }
  }, [accessToken, selectedConsigneeId, formData.consigneeDetails]);

  const handleConsigneeReset = useCallback(() => {
    if (!originalConsignee) return;
    setConsigneeActionError("");
    setFormData((prev) => ({
      ...prev,
      consigneeDetails: { ...originalConsignee },
    }));
  }, [originalConsignee]);

  /* ============================================================
     CALCULATIONS
     ============================================================ */
  const itemsWithAmount = items.map((it) => ({
    ...it,
    amount: round2((parseFloat(it.quantity) || 0) * (parseFloat(it.rate) || 0)),
  }));

  const subtotal = round2(
    itemsWithAmount.reduce((sum, it) => sum + it.amount, 0),
  );

  const cgstAmount = round2(
    (subtotal * (parseFloat(formData.cgstPct) || 0)) / 100,
  );
  const sgstAmount = round2(
    (subtotal * (parseFloat(formData.sgstPct) || 0)) / 100,
  );
  const igstAmount = round2(
    (subtotal * (parseFloat(formData.igstPct) || 0)) / 100,
  );

  const beforeRounding = round2(
    subtotal + cgstAmount + sgstAmount + igstAmount,
  );
  const grandTotalRaw = beforeRounding + (parseFloat(formData.roundedOff) || 0);
  const grandTotal = Math.round(grandTotalRaw);
  const roundedOffAuto = round2(grandTotal - beforeRounding);

  const amountInWords = numberToWordsIndian(grandTotal) + " Rupees Only";

  const selectedCompanyAddress = useMemo(
    () =>
      COMPANY_ADDRESSES.find((a) => a.id === formData.companyAddressId) ||
      COMPANY_ADDRESSES[0],
    [formData.companyAddressId],
  );

  const previewData = {
    company: {
      ...COMPANY,
      worksLine1: `Works : ${selectedCompanyAddress.address}`,
      worksLine2: "",
    },
    formData,
    items: itemsWithAmount,
    // Same schema as the form table: the print page renders from this.
    columns,
    maxColumns: PI_MAX_PRINTABLE_COLUMNS,
    receiver: formData.receiverDetails,
    consignee: formData.consigneeDetails,
    totals: {
      subtotal,
      cgstAmount,
      sgstAmount,
      igstAmount,
      roundedOff: roundedOffAuto,
      grandTotal,
      amountInWords,
    },
  };

  /* ============================================================
     CLEAR (KEEP PROFORMA NUMBER, ADDRESS, CUSTOMERS & BANK)
     ------------------------------------------------------------
     Clears everything the user typed. API-generated values stay:
     the document number, company address, receiver/consignee details
     and the bank details loaded from the backend.
     ============================================================ */
  const clearForm = () => {
    if (
      !window.confirm(
        "Clear all entered details? The Proforma number, customer details and bank details will be kept.",
      )
    )
      return;

    setFormData((prev) => ({
      ...defaultFormData,
      // ---- kept ----
      proformaNo: prev.proformaNo,
      companyAddressId: prev.companyAddressId,
      receiverGst: prev.receiverGst,
      consigneeGst: prev.consigneeGst,
      receiverDetails: prev.receiverDetails,
      consigneeDetails: prev.consigneeDetails,
      receiverAddressOptionId: prev.receiverAddressOptionId,
      consigneeAddressOptionId: prev.consigneeAddressOptionId,
      bankName: prev.bankName,
      accountNumber: prev.accountNumber,
      branch: prev.branch,
      ifsc: prev.ifsc,
    }));
    setItems([emptyItem()]);
    setSubmitError("");
    setSaveStatus("");
  };

  /* ============================================================
     SAVE PROFORMA TO BACKEND
     ============================================================ */
  const saveProformaToBackend = async () => {
    if (!accessToken) {
      setSubmitError("Session expired. Please login again.");
      return null;
    }

    const payload = {
      proforma_no: (formData.proformaNo || "").trim(),
      date: formData.date || null,
      valid_until: formData.validUntil || null,
      payment_terms: formData.paymentTerms || "",

      reference_no: formData.referenceNo || "",
      customer_po_no: formData.customerPoNo || "",
      po_date: formData.poDate || null,
      place_of_supply: formData.placeOfSupply || "",

      receiver_details: formData.receiverDetails,
      receiver_gst: formData.receiverGst || "",
      receiver_address_option_id: formData.receiverAddressOptionId || "",

      consignee_details: formData.consigneeDetails,
      consignee_gst: formData.consigneeGst || "",
      consignee_address_option_id: formData.consigneeAddressOptionId || "",

      company_address_id: formData.companyAddressId || "unit1",

      items: itemsWithAmount,

      // NEW (needs backend support to persist - see delivery notes).
      // Also travels inside document_data.columns below.
      column_config: columns.map(
        ({ id, key, label, type, width, required, locked, align, builtin }) => ({
          id,
          key,
          label,
          type,
          width,
          required,
          locked,
          align,
          builtin,
        }),
      ),
      max_columns: PI_MAX_PRINTABLE_COLUMNS,

      subtotal: round2(subtotal),
      cgst_percent: round2(parseFloat(formData.cgstPct) || 0),
      cgst_amount: round2(cgstAmount),
      sgst_percent: round2(parseFloat(formData.sgstPct) || 0),
      sgst_amount: round2(sgstAmount),
      igst_percent: round2(parseFloat(formData.igstPct) || 0),
      igst_amount: round2(igstAmount),
      rounded_off: round2(roundedOffAuto),
      grand_total: round2(grandTotal),
      amount_in_words: amountInWords,

      bank_name: formData.bankName || "",
      account_number: formData.accountNumber || "",
      branch: formData.branch || "",
      ifsc: formData.ifsc || "",
      pan: COMPANY.pan || "",

      declaration: formData.declaration || "",
      enclosure_text: formData.enclosureText || "",

      // The signature choice is not a backend field; keep it out of the
      // stored snapshot so no unsupported data is sent.
      document_data: {
        ...previewData,
        formData: (({ includeDigitalSignature, ...rest }) => rest)(
          previewData.formData,
        ),
      },
    };

    try {
      setSubmitting(true);
      setSubmitError("");

      const response = await api.post(PI_SAVE_ENDPOINT, payload, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });

      if (!response.data?.success) {
        throw new Error("bad response");
      }

      const saved = response.data?.data;
      if (!saved) {
        throw new Error("bad response");
      }
      return saved;
    } catch (error) {
      console.error("Proforma creation failed:", error);
      setSubmitError(GENERIC_ERROR);
      return null;
    } finally {
      setSubmitting(false);
    }
  };

  /* ============================================================
     PREVIEW / PRINT
     ============================================================ */
  const goToPrint = async () => {
    if (submitting) return;
    setSubmitError("");

    if (!formData.proformaNo?.trim()) {
      setSubmitError("Proforma number is still loading.");
      return;
    }

    // Validate the column schema before saving / previewing.
    const columnProblems = validateColumnConfig(
      columns,
      PI_MAX_PRINTABLE_COLUMNS,
    );
    if (columnProblems.length) {
      setSubmitError(columnProblems[0]);
      setManageColumnsOpen(true);
      return;
    }

    const saved = await saveProformaToBackend();
    if (!saved) return;

    try {
      await loadProformaInvoicePrintEngine();
      window.generateProformaInvoicePrint(previewData);
      setSaveStatus(`Saved proforma ${formData.proformaNo}.`);
      setTimeout(() => setSaveStatus(""), 3000);
    } catch (err) {
      console.error(err);
      setSubmitError(
        "Proforma saved, but the print preview could not be loaded.",
      );
    }
  };

  /* ============================================================
     ITEM TABLE CELL RENDERER (driven by the column schema)
     ============================================================ */
  const renderItemCell = (col, it, idx) => {
    if (col.type === "serial") return idx + 1;

    if (col.type === "amount") {
      return `₹${it.amount.toLocaleString("en-IN", {
        minimumFractionDigits: 2,
      })}`;
    }

    const value = getCellValue(col, it) ?? "";
    const onChange = (e) => updateCell(it.id, col, e.target.value);

    // Quantity keeps its Unit beside it (the print page shows "qty unit").
    if (col.builtin && col.key === "quantity") {
      return (
        <div className="form-qty-cell">
          <input
            className="form-input form-input-number"
            type="number"
            value={value}
            onChange={onChange}
            aria-label={col.label}
          />
          <input
            className="form-input"
            value={it.unit ?? ""}
            onChange={(e) => updateItem(it.id, "unit", e.target.value)}
            placeholder="Mtrs"
            aria-label={`${col.label} unit`}
          />
        </div>
      );
    }

    switch (col.type) {
      case "multiline":
        return (
          <textarea
            className="form-textarea"
            rows={2}
            value={value}
            onChange={onChange}
            aria-label={col.label}
          />
        );
      case "number":
        return (
          <input
            className="form-input form-input-number"
            type="number"
            step="1"
            value={value}
            onChange={onChange}
            aria-label={col.label}
          />
        );
      case "decimal":
        return (
          <input
            className="form-input form-input-number"
            type="number"
            step="any"
            value={value}
            onChange={onChange}
            aria-label={col.label}
          />
        );
      case "date":
        return (
          <input
            className="form-input"
            type="date"
            value={value}
            onChange={onChange}
            aria-label={col.label}
          />
        );
      default:
        return (
          <input
            className="form-input"
            value={value}
            onChange={onChange}
            aria-label={col.label}
          />
        );
    }
  };

  /* ============================================================
     RENDER
     ============================================================ */
  return (
    <>
      <Header />
      <div className="form-page">
        <div className="form-header">
          <button
            type="button"
            className="erp-back-button"
            onClick={handleBack}
          >
            <ArrowLeft size={16} />
            Back
          </button>

          <h2>Proforma Invoice</h2>

          {/* Spacer keeps the title centred between Back and the right edge */}
          <div className="form-header-actions" />
        </div>

        {/* TOP ACTIONS */}
        <div className="form-actions-top">
          <button
            type="button"
            className="btn btn-outline-danger"
            onClick={clearForm}
          >
            Clear
          </button>

          <div className="form-actions-top-right">
            {saveStatus && (
              <span className="form-save-status">{saveStatus}</span>
            )}
            <button
              type="button"
              className="btn btn-primary"
              onClick={goToPrint}
              disabled={submitting || proformaNumberLoading}
            >
              {submitting ? "Saving..." : "Preview Invoice"}
            </button>
          </div>
        </div>

        {/* ---------- NUMBER CHOICE BANNER ---------- */}
        {reportMode === "view" && reportNumber && numberChoice === null && (
          <div className="qt-alert">
            <div className="qt-alert__icon">?</div>
            <div className="qt-alert__content">
              <strong>
                This Proforma Invoice already exists: {reportNumber}
              </strong>
              <span>
                Do you want to edit the existing proforma (same number), or
                create a new one with the next number in the sequence?
              </span>

              <div
                style={{
                  marginTop: 10,
                  display: "flex",
                  gap: 8,
                  flexWrap: "wrap",
                }}
              >
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={handleUseExistingNumber}
                >
                  Use this number (edit)
                </button>

                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={handleUseNewNumber}
                >
                  New number
                </button>
              </div>
            </div>
          </div>
        )}

        {reportMode === "view" && numberChoice === "existing" && (
          <div className="qt-alert">
            <div className="qt-alert__icon">i</div>
            <div className="qt-alert__content">
              <strong>Editing existing proforma {reportNumber}</strong>
              <span>
                When you click Preview, the backend will not consume a new
                number.
              </span>
            </div>
          </div>
        )}

        {reportMode === "view" && numberChoice === "new" && (
          <div className="qt-alert">
            <div className="qt-alert__icon">i</div>
            <div className="qt-alert__content">
              <strong>
                Creating a new proforma: {formData.proformaNo || "Loading..."}
              </strong>
              <span>
                A fresh number from the current sequence will be used.
              </span>
            </div>
          </div>
        )}

        {(submitError || proformaNumberError) && (
          <div className="qt-alert">
            <div className="qt-alert__icon">!</div>
            <div className="qt-alert__content">
              <strong>Proforma Invoice API Error</strong>
              <span>{submitError || proformaNumberError}</span>
            </div>
            {proformaNumberError && !proformaNumberLoading && (
              <button
                type="button"
                className="btn btn-secondary"
                onClick={loadProformaNumber}
              >
                Retry
              </button>
            )}
          </div>
        )}

        <div className="form-content">
          {/* 1. Proforma Details */}
          <section className="form-section">
            <h3 className="form-section-title">Proforma Details</h3>

            <div className="form-section-body">
              <div className="form-grid">
                <div className="form-group">
                  <label className="form-label">Proforma No</label>
                  <input
                    className="form-input"
                    value={
                      formData.proformaNo ||
                      (proformaNumberLoading ? "Loading..." : "")
                    }
                    readOnly
                    title="Auto-generated — cannot be edited"
                  />
                </div>

                <div className="form-group">
                  <label className="form-label">Date</label>
                  <input
                    className="form-input"
                    type="date"
                    value={formData.date}
                    onChange={(e) => updateField("date", e.target.value)}
                  />
                </div>

                <div className="form-group">
                  <label className="form-label">Valid Until</label>
                  <input
                    className="form-input"
                    type="date"
                    value={formData.validUntil}
                    onChange={(e) => updateField("validUntil", e.target.value)}
                  />
                </div>

                <div className="form-group">
                  <label className="form-label">Payment Terms</label>
                  <input
                    className="form-input"
                    value={formData.paymentTerms}
                    onChange={(e) =>
                      updateField("paymentTerms", e.target.value)
                    }
                    placeholder="e.g. 50% Advance, Balance Before Dispatch"
                  />
                </div>

                <div className="form-group">
                  <label className="form-label">Address</label>
                  <select
                    className="form-input"
                    value={selectedCompanyAddress.id}
                    onChange={(e) =>
                      updateField("companyAddressId", e.target.value)
                    }
                  >
                    {COMPANY_ADDRESSES.map((address) => (
                      <option key={address.id} value={address.id}>
                        {address.label}: {address.address}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            </div>
          </section>

          {/* Customer loading / error */}
          {customersLoading && (
            <div className="qt-customer-loading">
              <Loading />
            </div>
          )}

          {!customersLoading && customersError && (
            <div className="qt-customer-error">
              <ErrorState onRetry={loadCustomers} />
            </div>
          )}

          {!customersLoading && !customersError && (
            <>
              {/* 2. Receiver / 3. Consignee */}
              <div className="form-party-grid">
                <section className="form-section">
                  <h3 className="form-section-title">
                    Details of Receiver (Billed To)
                  </h3>

                  <div className="form-section-body">
                    <div className="form-group form-customer-select">
                      <label className="form-label">Select Customer</label>
                      <select
                        className="form-input"
                        value={selectedReceiverId}
                        onChange={(e) =>
                          handleReceiverCustomerChange(e.target.value)
                        }
                      >
                        <option value="">-- Select Customer --</option>
                        {customers.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.gst_number || "—"} — {c.company_name}
                          </option>
                        ))}
                      </select>
                    </div>

                    {formData.receiverGst === COMPANY.gstin && (
                      <div className="form-group form-customer-select">
                        <label className="form-label">
                          Mugil Industry — Address
                        </label>
                        <select
                          className="form-input"
                          value={formData.receiverAddressOptionId}
                          onChange={(e) =>
                            handleReceiverAddressOptionChange(e.target.value)
                          }
                        >
                          <option value="">
                            -- Keep GST-lookup address --
                          </option>
                          {COMPANY_ADDRESSES.map((address) => (
                            <option key={address.id} value={address.id}>
                              {address.label}: {address.address}
                            </option>
                          ))}
                        </select>
                      </div>
                    )}

                    <div className="form-grid form-grid-2">
                      <div className="form-group">
                        <label className="form-label">Company Name</label>
                        <input
                          className="form-input"
                          value={formData.receiverDetails.companyName}
                          onChange={(e) =>
                            updateReceiverField("companyName", e.target.value)
                          }
                        />
                      </div>

                      <div className="form-group">
                        <label className="form-label">GST Number</label>
                        <input
                          className="form-input"
                          value={formData.receiverDetails.gst}
                          onChange={(e) =>
                            updateReceiverField("gst", e.target.value)
                          }
                        />
                      </div>

                      <div className="form-group form-group-wide">
                        <label className="form-label">Address</label>
                        <input
                          className="form-input"
                          value={formData.receiverDetails.address}
                          onChange={(e) =>
                            updateReceiverField("address", e.target.value)
                          }
                        />
                      </div>

                      <div className="form-group">
                        <label className="form-label">State</label>
                        <input
                          className="form-input"
                          value={formData.receiverDetails.state}
                          onChange={(e) =>
                            updateReceiverField("state", e.target.value)
                          }
                        />
                      </div>

                      <div className="form-group">
                        <label className="form-label">State Code</label>
                        <input
                          className="form-input"
                          value={formData.receiverDetails.stateCode}
                          onChange={(e) =>
                            updateReceiverField("stateCode", e.target.value)
                          }
                        />
                      </div>

                      <div className="form-group">
                        <label className="form-label">Phone Number</label>
                        <input
                          className="form-input"
                          value={formData.receiverDetails.phone}
                          onChange={(e) =>
                            updateReceiverField("phone", e.target.value)
                          }
                        />
                      </div>

                      <div className="form-group">
                        <label className="form-label">Email</label>
                        <input
                          className="form-input"
                          value={formData.receiverDetails.email}
                          onChange={(e) =>
                            updateReceiverField("email", e.target.value)
                          }
                        />
                      </div>
                    </div>

                    {/* Receiver action bar */}
                    <div
                      className={`qt-customer-actions ${
                        receiverAvailableAction === "update"
                          ? "qt-customer-modified"
                          : ""
                      }`}
                    >
                      <div className="qt-customer-actions__info">
                        {receiverAvailableAction === "update" && (
                          <>
                            <strong>Receiver details changed</strong>
                            <span>
                              Save changes to the master record, or reset.
                            </span>
                          </>
                        )}
                        {receiverAvailableAction === "create" && (
                          <>
                            <strong>New customer</strong>
                            <span>
                              No matching customer exists — create it.
                            </span>
                          </>
                        )}
                        {receiverAvailableAction === null && (
                          <>
                            <strong>
                              {selectedReceiverId
                                ? "Customer selected"
                                : "No customer selected"}
                            </strong>
                            <span>
                              {selectedReceiverId
                                ? "Saved values match the customer record."
                                : "Pick a customer or type a new one."}
                            </span>
                          </>
                        )}
                      </div>

                      <div className="qt-customer-actions__buttons">
                        {receiverAvailableAction === "update" && (
                          <>
                            <button
                              type="button"
                              className="btn btn-secondary"
                              onClick={handleReceiverReset}
                              disabled={receiverAction === "update"}
                            >
                              Reset
                            </button>
                            <button
                              type="button"
                              className="btn btn-primary"
                              onClick={handleReceiverUpdate}
                              disabled={receiverAction === "update"}
                            >
                              {receiverAction === "update"
                                ? "Updating..."
                                : "Update Customer"}
                            </button>
                          </>
                        )}

                        {receiverAvailableAction === "create" && (
                          <button
                            type="button"
                            className="btn btn-primary"
                            onClick={handleReceiverCreate}
                            disabled={receiverAction === "create"}
                          >
                            {receiverAction === "create"
                              ? "Creating..."
                              : "Create Customer"}
                          </button>
                        )}
                      </div>
                    </div>

                    {receiverActionError && (
                      <div className="qt-customer-action-error">
                        {receiverActionError}
                      </div>
                    )}
                  </div>
                </section>

                <section className="form-section">
                  <h3 className="form-section-title">
                    Details of Consignee (Shipped To)
                  </h3>

                  <div className="form-section-body">
                    <div className="form-group form-customer-select">
                      <label className="form-label">Select Customer</label>
                      <select
                        className="form-input"
                        value={selectedConsigneeId}
                        onChange={(e) =>
                          handleConsigneeCustomerChange(e.target.value)
                        }
                      >
                        <option value="">-- Select Customer --</option>
                        {customers.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.gst_number || "—"} — {c.company_name}
                          </option>
                        ))}
                      </select>
                    </div>

                    {formData.consigneeGst === COMPANY.gstin && (
                      <div className="form-group form-customer-select">
                        <label className="form-label">
                          Mugil Industry — Address
                        </label>
                        <select
                          className="form-input"
                          value={formData.consigneeAddressOptionId}
                          onChange={(e) =>
                            handleConsigneeAddressOptionChange(e.target.value)
                          }
                        >
                          <option value="">
                            -- Keep GST-lookup address --
                          </option>
                          {COMPANY_ADDRESSES.map((address) => (
                            <option key={address.id} value={address.id}>
                              {address.label}: {address.address}
                            </option>
                          ))}
                        </select>
                      </div>
                    )}

                    <div className="form-grid form-grid-2">
                      <div className="form-group">
                        <label className="form-label">Company Name</label>
                        <input
                          className="form-input"
                          value={formData.consigneeDetails.companyName}
                          onChange={(e) =>
                            updateConsigneeField("companyName", e.target.value)
                          }
                        />
                      </div>

                      <div className="form-group">
                        <label className="form-label">GST</label>
                        <input
                          className="form-input"
                          value={formData.consigneeDetails.gst}
                          onChange={(e) =>
                            updateConsigneeField("gst", e.target.value)
                          }
                        />
                      </div>

                      <div className="form-group form-group-wide">
                        <label className="form-label">Address</label>
                        <input
                          className="form-input"
                          value={formData.consigneeDetails.address}
                          onChange={(e) =>
                            updateConsigneeField("address", e.target.value)
                          }
                        />
                      </div>

                      <div className="form-group">
                        <label className="form-label">State</label>
                        <input
                          className="form-input"
                          value={formData.consigneeDetails.state}
                          onChange={(e) =>
                            updateConsigneeField("state", e.target.value)
                          }
                        />
                      </div>

                      <div className="form-group">
                        <label className="form-label">State Code</label>
                        <input
                          className="form-input"
                          value={formData.consigneeDetails.stateCode}
                          onChange={(e) =>
                            updateConsigneeField("stateCode", e.target.value)
                          }
                        />
                      </div>

                      <div className="form-group">
                        <label className="form-label">Phone Number</label>
                        <input
                          className="form-input"
                          value={formData.consigneeDetails.phone}
                          onChange={(e) =>
                            updateConsigneeField("phone", e.target.value)
                          }
                        />
                      </div>

                      <div className="form-group">
                        <label className="form-label">Email</label>
                        <input
                          className="form-input"
                          value={formData.consigneeDetails.email}
                          onChange={(e) =>
                            updateConsigneeField("email", e.target.value)
                          }
                        />
                      </div>
                    </div>

                    {/* Consignee action bar */}
                    <div
                      className={`qt-customer-actions ${
                        consigneeAvailableAction === "update"
                          ? "qt-customer-modified"
                          : ""
                      }`}
                    >
                      <div className="qt-customer-actions__info">
                        {consigneeAvailableAction === "update" && (
                          <>
                            <strong>Consignee details changed</strong>
                            <span>
                              Save changes to the master record, or reset.
                            </span>
                          </>
                        )}
                        {consigneeAvailableAction === "create" && (
                          <>
                            <strong>New customer</strong>
                            <span>
                              No matching customer exists — create it.
                            </span>
                          </>
                        )}
                        {consigneeAvailableAction === null && (
                          <>
                            <strong>
                              {selectedConsigneeId
                                ? "Customer selected"
                                : "No customer selected"}
                            </strong>
                            <span>
                              {selectedConsigneeId
                                ? "Saved values match the customer record."
                                : "Pick a customer or type a new one."}
                            </span>
                          </>
                        )}
                      </div>

                      <div className="qt-customer-actions__buttons">
                        {consigneeAvailableAction === "update" && (
                          <>
                            <button
                              type="button"
                              className="btn btn-secondary"
                              onClick={handleConsigneeReset}
                              disabled={consigneeAction === "update"}
                            >
                              Reset
                            </button>
                            <button
                              type="button"
                              className="btn btn-primary"
                              onClick={handleConsigneeUpdate}
                              disabled={consigneeAction === "update"}
                            >
                              {consigneeAction === "update"
                                ? "Updating..."
                                : "Update Customer"}
                            </button>
                          </>
                        )}

                        {consigneeAvailableAction === "create" && (
                          <button
                            type="button"
                            className="btn btn-primary"
                            onClick={handleConsigneeCreate}
                            disabled={consigneeAction === "create"}
                          >
                            {consigneeAction === "create"
                              ? "Creating..."
                              : "Create Customer"}
                          </button>
                        )}
                      </div>
                    </div>

                    {consigneeActionError && (
                      <div className="qt-customer-action-error">
                        {consigneeActionError}
                      </div>
                    )}
                  </div>
                </section>
              </div>
            </>
          )}

          {/* 4. Reference / Order Information */}
          <section className="form-section">
            <h3 className="form-section-title">
              Reference / Order Information
            </h3>

            <div className="form-section-body">
              <div className="form-grid form-grid-2">
                <div className="form-group">
                  <label className="form-label">Reference No</label>
                  <input
                    className="form-input"
                    value={formData.referenceNo}
                    onChange={(e) => updateField("referenceNo", e.target.value)}
                    placeholder="e.g. REF-2026-089"
                  />
                </div>

                <div className="form-group">
                  <label className="form-label">Customer PO No</label>
                  <input
                    className="form-input"
                    value={formData.customerPoNo}
                    onChange={(e) =>
                      updateField("customerPoNo", e.target.value)
                    }
                    placeholder="e.g. PO/2026/315"
                  />
                </div>

                <div className="form-group">
                  <label className="form-label">PO Date</label>
                  <input
                    className="form-input"
                    type="date"
                    value={formData.poDate}
                    onChange={(e) => updateField("poDate", e.target.value)}
                  />
                </div>

                <div className="form-group">
                  <label className="form-label">Place of Supply</label>
                  <input
                    className="form-input"
                    value={formData.placeOfSupply}
                    onChange={(e) =>
                      updateField("placeOfSupply", e.target.value)
                    }
                    placeholder="e.g. Tamil Nadu (33)"
                  />
                </div>
              </div>
            </div>
          </section>

          {/* 5. Proforma Items */}
          <section className="form-section">
            <h3 className="form-section-title">Proforma Items</h3>

            <div className="form-section-body">
              <div className="form-columns-toolbar">
                <button
                  type="button"
                  className="btn btn-outline"
                  onClick={() => setManageColumnsOpen(true)}
                >
                  Manage Columns
                </button>
                <span
                  className={`form-columns-count${
                    columns.length > PI_MAX_PRINTABLE_COLUMNS
                      ? " is-over"
                      : columns.length === PI_MAX_PRINTABLE_COLUMNS
                        ? " is-full"
                        : ""
                  }`}
                >
                  Columns used: {columns.length} / {PI_MAX_PRINTABLE_COLUMNS}
                </span>
              </div>

              {columnsWarning && (
                <div className="form-columns-alert is-error" role="alert">
                  {columnsWarning}
                </div>
              )}

              <div className="form-table-wrapper">
                <table className="form-table form-table-wide">
                  <thead>
                    <tr>
                      {columns.map((col) => (
                        <th
                          key={col.id}
                          style={{ minWidth: columnMinPx(col) }}
                        >
                          {col.label}
                        </th>
                      ))}
                      {/* Frontend only - never printed. */}
                      <th style={{ width: 130 }}>Actions</th>
                    </tr>
                  </thead>

                  <tbody>
                    {itemsWithAmount.map((it, idx) => (
                      <tr key={it.id}>
                        {columns.map((col) => (
                          <td
                            key={col.id}
                            className={
                              col.type === "amount"
                                ? "form-table-amount"
                                : undefined
                            }
                          >
                            {renderItemCell(col, it, idx)}
                          </td>
                        ))}

                        <td>
                          <div className="form-table-actions">
                            <button
                              type="button"
                              className="btn btn-outline btn-sm"
                              onClick={() => duplicateRow(it.id)}
                            >
                              Duplicate
                            </button>

                            <button
                              type="button"
                              className="btn btn-danger btn-sm"
                              onClick={() => deleteRow(it.id)}
                              disabled={items.length <= 1}
                            >
                              Delete
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <button
                type="button"
                className="btn btn-secondary"
                onClick={addRow}
              >
                + Add Row
              </button>
            </div>
          </section>

          {/* 6. Amount Summary */}
          <section className="form-section">
            <h3 className="form-section-title">Amount Summary</h3>

            <div className="form-section-body">
              <div className="form-summary-layout">
                <div className="form-tax-grid">
                  <div className="form-group">
                    <label className="form-label">Subtotal</label>
                    <input
                      className="form-input"
                      value={subtotal.toFixed(2)}
                      readOnly
                    />
                  </div>

                  <div className="form-group">
                    <label className="form-label">CGST %</label>
                    <input
                      className="form-input"
                      type="number"
                      value={formData.cgstPct}
                      onChange={(e) => updateField("cgstPct", e.target.value)}
                    />
                  </div>

                  <div className="form-group">
                    <label className="form-label">CGST Amount</label>
                    <input
                      className="form-input"
                      value={cgstAmount.toFixed(2)}
                      readOnly
                    />
                  </div>

                  <div className="form-group">
                    <label className="form-label">SGST %</label>
                    <input
                      className="form-input"
                      type="number"
                      value={formData.sgstPct}
                      onChange={(e) => updateField("sgstPct", e.target.value)}
                    />
                  </div>

                  <div className="form-group">
                    <label className="form-label">SGST Amount</label>
                    <input
                      className="form-input"
                      value={sgstAmount.toFixed(2)}
                      readOnly
                    />
                  </div>

                  <div className="form-group">
                    <label className="form-label">IGST %</label>
                    <input
                      className="form-input"
                      type="number"
                      value={formData.igstPct}
                      onChange={(e) => updateField("igstPct", e.target.value)}
                    />
                  </div>

                  <div className="form-group">
                    <label className="form-label">IGST Amount</label>
                    <input
                      className="form-input"
                      value={igstAmount.toFixed(2)}
                      readOnly
                    />
                  </div>

                  <div className="form-group">
                    <label className="form-label">Rounded Off</label>
                    <input
                      className="form-input"
                      value={roundedOffAuto.toFixed(2)}
                      readOnly
                    />
                  </div>
                </div>

                <div className="form-grand-total">
                  <div className="form-grand-total-header">Grand Total</div>

                  <div className="form-grand-total-body">
                    <p className="form-total-label">Grand Total</p>

                    <p className="form-total-value">
                      ₹
                      {grandTotal.toLocaleString("en-IN", {
                        minimumFractionDigits: 2,
                        maximumFractionDigits: 2,
                      })}
                    </p>

                    <div className="form-amount-words">
                      <div className="form-amount-words-label">
                        Total Amount in Words
                      </div>

                      <div className="form-amount-words-value">
                        {amountInWords}
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </section>

          {/* 7. Bank Details */}
          <section className="form-section">
            <h3 className="form-section-title">Company Bank Details</h3>

            <div className="form-section-body">
              <div className="form-grid">
                <div className="form-group">
                  <label className="form-label">Bank Name</label>
                  <input
                    className="form-input"
                    value={formData.bankName}
                    readOnly
                    disabled
                  />
                </div>

                <div className="form-group">
                  <label className="form-label">Account Number</label>
                  <input
                    className="form-input"
                    value={formData.accountNumber}
                    readOnly
                    disabled
                  />
                </div>

                <div className="form-group">
                  <label className="form-label">Branch</label>
                  <input
                    className="form-input"
                    value={formData.branch}
                    readOnly
                    disabled
                  />
                </div>

                <div className="form-group">
                  <label className="form-label">IFSC</label>
                  <input
                    className="form-input"
                    value={formData.ifsc}
                    readOnly
                    disabled
                  />
                </div>

                <div className="form-group">
                  <label className="form-label">PAN</label>
                  <input
                    className="form-input"
                    value={COMPANY.pan}
                    readOnly
                    disabled
                  />
                </div>
              </div>
            </div>
          </section>

          {/* 8. Declaration */}
          <section className="form-section">
            <h3 className="form-section-title">Declaration</h3>

            <div className="form-section-body">
              <textarea
                className="form-textarea"
                rows={4}
                value={formData.declaration}
                onChange={(e) => updateField("declaration", e.target.value)}
              />
            </div>
          </section>

          {/* 9. Terms / Encl */}
          <section className="form-section">
            <h3 className="form-section-title">Terms / Encl</h3>

            <div className="form-section-body">
              <p className="form-hint">
                Each line becomes one numbered point under &quot;Encl :&quot; on
                the PDF.
              </p>
              <textarea
                className="form-textarea"
                rows={5}
                value={formData.enclosureText}
                onChange={(e) => updateField("enclosureText", e.target.value)}
              />
            </div>
          </section>

          {/* Signature Settings */}
          <section className="form-section">
            <h3 className="form-section-title">Signature Settings</h3>

            <div className="form-section-body">
              <label className="form-checkbox" style={{ width: "fit-content" }}>
                <input
                  type="checkbox"
                  checked={formData.includeDigitalSignature === true}
                  onChange={(e) =>
                    updateField("includeDigitalSignature", e.target.checked)
                  }
                />
                Include Digital Signature
              </label>
              <p className="form-hint" style={{ marginTop: 10, marginBottom: 0 }}>
                Enable this option to include the authorised signature image in
                the document. Leave it unchecked for manual signing.
              </p>
            </div>
          </section>

          <div className="form-actions">
            <button
              type="button"
              className="btn btn-primary"
              onClick={goToPrint}
              disabled={submitting || proformaNumberLoading}
            >
              {submitting ? "Saving..." : "Preview Invoice"}
            </button>
          </div>
        </div>
      </div>

      {manageColumnsOpen && (
        <ManageColumnsDialog
          columns={columns}
          items={items}
          maxColumns={PI_MAX_PRINTABLE_COLUMNS}
          onApply={applyColumnChanges}
          onClose={closeManageColumns}
        />
      )}
    </>
  );
}