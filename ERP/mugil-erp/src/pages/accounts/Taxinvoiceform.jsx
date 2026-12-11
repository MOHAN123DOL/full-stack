import React, { useState, useEffect, useMemo, useCallback, useRef } from "react";
import "./TaxInvoice.css";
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
   Tax Invoice - printable column schema
   Single source of truth for the form, preview, PDF and print.
   The print page receives this configuration in its payload.
   ============================================================ */

/* Printable columns, INCLUDING SL.NO. The form's Actions column and the
   Unit input (printed inside Quantity) are not counted. */
const MAX_PRINTABLE_COLUMNS = 6;

const COLUMN_TYPES = [
  { value: "text", label: "Text" },
  { value: "multiline", label: "Multiline text" },
  { value: "number", label: "Number" },
  { value: "decimal", label: "Decimal" },
  { value: "date", label: "Date" },
];

/* "default" keeps the existing look: left aligned in print, and right
   aligned numeric inputs in the form. */
const COLUMN_ALIGNMENTS = ["default", "left", "center", "right"];

const MAX_LABEL_LENGTH = 40;
const CUSTOM_MIN_WIDTH = 8;
const CUSTOM_DEFAULT_WIDTH = 12;

const LABEL_SUGGESTIONS = [
  "Drawing Number",
  "Part Number",
  "Material Grade",
  "Size",
  "Weight",
  "UOM",
  "HSN Code",
  "Batch Number",
  "Reference Number",
  "Remarks",
];

/* Order, labels and widths are those of the original print template. */
const BUILTINS = [
  { key: "sno", label: "SL.NO", type: "number", width: 6, minWidth: 5, required: true },
  { key: "description", label: "Description of Goods", type: "text", width: 32, minWidth: 22, required: true },
  { key: "hsn", label: "HSN / SAC", type: "text", width: 12, minWidth: 8, required: false },
  { key: "quantity", label: "Quantity", type: "decimal", width: 15, minWidth: 9, required: true },
  { key: "rate", label: "Rate", type: "decimal", width: 17.5, minWidth: 12, required: true },
  { key: "amount", label: "Amount Rs", type: "decimal", width: 17.5, minWidth: 14, required: true },
];

const toColumn = (spec) => ({
  id: `col_${spec.key}`,
  key: spec.key,
  label: spec.label,
  type: spec.type,
  width: spec.width,
  minWidth: spec.minWidth,
  required: spec.required,
  /* Locked = technical key and data type cannot change. */
  locked: true,
  custom: false,
  align: "default",
});

const createDefaultColumns = () => BUILTINS.map(toColumn);

const roundWidth = (n) => Math.round(n * 100) / 100;

const totalWidth = (columns) =>
  roundWidth(columns.reduce((sum, c) => sum + (Number(c.width) || 0), 0));

const withOrder = (columns) =>
  columns.map((column, index) => ({ ...column, order: index }));

const maxColumnsMessage = (max = MAX_PRINTABLE_COLUMNS) =>
  `Maximum ${max} columns are allowed for this document. Remove an existing optional column before adding a new column.`;

function validateColumns(columns) {
  const errors = [];
  if (!Array.isArray(columns) || !columns.length) {
    return ["The column configuration is missing."];
  }
  if (columns.length > MAX_PRINTABLE_COLUMNS) {
    errors.push(maxColumnsMessage());
  }

  const ids = new Set();
  const keys = new Set();
  columns.forEach((c) => {
    const name = String(c.label || "").trim() || c.key || "(unnamed)";
    if (!/^[A-Za-z0-9_]{1,64}$/.test(c.id || "") || !/^[A-Za-z0-9_]{1,64}$/.test(c.key || "")) {
      errors.push(`Column "${name}" has an invalid identifier.`);
    }
    if (ids.has(c.id) || keys.has(c.key)) {
      errors.push(`Column "${name}" has a duplicate identifier.`);
    }
    ids.add(c.id);
    keys.add(c.key);

    if (!String(c.label || "").trim()) errors.push("Every column needs a heading.");
    if (String(c.label || "").length > MAX_LABEL_LENGTH) {
      errors.push(`Heading "${name}" is longer than ${MAX_LABEL_LENGTH} characters.`);
    }
    if (!COLUMN_TYPES.some((t) => t.value === c.type)) {
      errors.push(`Column "${name}" has an unknown data type.`);
    }
    if (!COLUMN_ALIGNMENTS.includes(c.align)) {
      errors.push(`Column "${name}" has an unknown alignment.`);
    }
    const width = Number(c.width);
    if (!Number.isFinite(width) || width < c.minWidth || width > 100) {
      errors.push(`Column "${name}" needs a width of at least ${c.minWidth}%.`);
    }
  });

  BUILTINS.filter((b) => b.required).forEach((b) => {
    if (!keys.has(b.key)) errors.push(`Mandatory column "${b.label}" is missing.`);
  });
  if (columns[0]?.key !== "sno") errors.push("SL.NO must be the first column.");
  if (Math.abs(totalWidth(columns) - 100) > 0.05) {
    errors.push(`Column widths must total 100% (currently ${totalWidth(columns)}%).`);
  }

  return [...new Set(errors)];
}

/* Scales widths to exactly 100% while respecting every minimum. */
function fitWidths(columns) {
  const result = columns.map((c) => ({
    ...c,
    width: Math.max(c.minWidth, Number(c.width) || c.minWidth),
  }));
  for (let pass = 0; pass < 12; pass++) {
    const diff = roundWidth(100 - totalWidth(result));
    if (Math.abs(diff) < 0.01) break;
    const flexible = result.filter((c) => diff > 0 || c.width > c.minWidth);
    if (!flexible.length) break;
    const base = flexible.reduce((s, c) => s + c.width, 0);
    flexible.forEach((c) => {
      c.width = roundWidth(Math.max(c.minWidth, c.width + (diff * c.width) / base));
    });
  }
  const rest = roundWidth(100 - totalWidth(result));
  const description = result.find((c) => c.key === "description");
  if (description && Math.abs(rest) >= 0.01) {
    description.width = roundWidth(Math.max(description.minWidth, description.width + rest));
  }
  return result;
}

/* Gives a new column space from Description first, then re-fits if needed. */
function insertColumn(columns, column) {
  const next = columns.map((c) => ({ ...c }));
  const description = next.find((c) => c.key === "description");
  const spare = description ? description.width - description.minWidth : 0;
  next.push(column);
  if (spare >= column.width) {
    description.width = roundWidth(description.width - column.width);
    return next;
  }
  return fitWidths(next);
}

function addCustomColumn(columns, label, type = "text") {
  const key = `custom_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  return insertColumn(columns, {
    id: `col_${key}`,
    key,
    label,
    type,
    width: CUSTOM_DEFAULT_WIDTH,
    minWidth: CUSTOM_MIN_WIDTH,
    required: false,
    locked: false,
    custom: true,
    align: "default",
  });
}

const restorableColumns = (columns) =>
  BUILTINS.filter((b) => !columns.some((c) => c.key === b.key)).map(toColumn);

const restoreColumn = (columns, column) => insertColumn(columns, { ...column });

function removeColumn(columns, id) {
  const target = columns.find((c) => c.id === id);
  if (!target || target.required) return columns;
  const next = columns.filter((c) => c.id !== id).map((c) => ({ ...c }));
  const description = next.find((c) => c.key === "description");
  if (description) description.width = roundWidth(description.width + target.width);
  return fitWidths(next);
}

function moveColumn(columns, id, direction) {
  const from = columns.findIndex((c) => c.id === id);
  const to = from + direction;
  /* Position 0 is reserved for SL.NO. */
  if (from < 1 || to < 1 || to >= columns.length) return columns;
  const next = [...columns];
  [next[from], next[to]] = [next[to], next[from]];
  return next;
}

const getCellValue = (item, column) =>
  column.custom ? item.customFields?.[column.key] ?? "" : item[column.key] ?? "";

const columnHasData = (items, column) =>
  items.some((item) => String(getCellValue(item, column)).trim() !== "");

/* Reads a saved configuration. Extra or invalid columns are NOT dropped:
   they are returned with errors so the user can fix them. */
function readSavedColumns(saved) {
  if (saved === undefined || saved === null) {
    return { columns: createDefaultColumns(), errors: [] };
  }
  if (!Array.isArray(saved) || !saved.length || saved.some((c) => !c || typeof c !== "object")) {
    return {
      columns: createDefaultColumns(),
      errors: ["The saved column configuration could not be read. Default columns are shown."],
    };
  }

  const columns = [...saved]
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    .map((raw) => {
      const builtin = BUILTINS.find((b) => b.key === raw.key);
      const base = builtin
        ? toColumn(builtin)
        : {
            id: String(raw.id || ""),
            key: String(raw.key || ""),
            type: String(raw.type || "text"),
            minWidth: CUSTOM_MIN_WIDTH,
            required: false,
            locked: false,
            custom: true,
          };
      return {
        ...base,
        label: String(raw.label ?? builtin?.label ?? ""),
        width: Number(raw.width) || base.width || CUSTOM_DEFAULT_WIDTH,
        align: raw.align || "default",
      };
    });

  return { columns, errors: validateColumns(columns) };
}

/* ============================================================
   MANAGE COLUMNS DIALOG
   ============================================================ */

/* Edits a draft copy; nothing changes in the form until Apply. */
function ColumnManager({ columns, items, onApply, onClose }) {
  const [draft, setDraft] = useState(() => columns.map((c) => ({ ...c })));
  const [newLabel, setNewLabel] = useState("");
  const [newType, setNewType] = useState("text");
  const [message, setMessage] = useState("");
  const dialogRef = useRef(null);

  useEffect(() => {
    const previous = document.activeElement;
    dialogRef.current?.focus();
    return () => previous?.focus?.();
  }, []);

  const update = (id, patch) => {
    setMessage("");
    setDraft((prev) => prev.map((c) => (c.id === id ? { ...c, ...patch } : c)));
  };

  const limitReached = draft.length >= MAX_PRINTABLE_COLUMNS;

  const handleAdd = () => {
    if (limitReached) {
      setMessage(maxColumnsMessage());
      window.alert(maxColumnsMessage());
      return;
    }
    if (!newLabel.trim()) {
      setMessage("Enter a heading for the new column.");
      return;
    }
    setDraft(addCustomColumn(draft, newLabel.trim(), newType));
    setNewLabel("");
    setMessage("");
  };

  const handleRestore = (column) => {
    if (limitReached) {
      setMessage(maxColumnsMessage());
      window.alert(maxColumnsMessage());
      return;
    }
    setDraft(restoreColumn(draft, column));
    setMessage("");
  };

  const handleDelete = (column) => {
    if (column.required) return;
    const warnings = [];
    if (column.key === "hsn") {
      warnings.push(
        "HSN / SAC is normally a required particular on a GST tax invoice. Remove it only if your accountant confirms it is not needed.",
      );
    }
    if (columnHasData(items, column)) {
      warnings.push(
        column.custom
          ? "This column contains item data, which will be deleted when you click Apply."
          : "This column contains item data. It will no longer be printed.",
      );
    }
    if (warnings.length && !window.confirm(`Delete "${column.label}"?\n\n${warnings.join("\n\n")}`)) {
      return;
    }
    setDraft(removeColumn(draft, column.id));
    setMessage("");
  };

  const handleReset = () => {
    const losesData = draft.some((c) => c.custom && columnHasData(items, c));
    if (
      losesData &&
      !window.confirm("Reset to default columns? Data in custom columns will be deleted when you click Apply.")
    ) {
      return;
    }
    setDraft(createDefaultColumns());
    setMessage("");
  };

  const handleApply = () => {
    const trimmed = draft.map((c) => ({ ...c, label: c.label.trim(), width: Number(c.width) }));
    const errors = validateColumns(trimmed);
    if (errors.length) {
      setMessage(errors.join(" "));
      return;
    }
    onApply(trimmed);
  };

  const total = totalWidth(draft);

  return (
    <div className="cm-overlay">
      <div
        className="cm-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="cm-title"
        tabIndex={-1}
        ref={dialogRef}
        onKeyDown={(e) => e.key === "Escape" && onClose()}
      >
        <div className="cm-header">
          <h3 id="cm-title">Manage Columns</h3>
          <span className="cm-count">
            Columns used: {draft.length} / {MAX_PRINTABLE_COLUMNS}
          </span>
        </div>

        <div className="cm-body">
          {draft.map((column, index) => (
            <div className="cm-row" key={column.id}>
              <div className="cm-move">
                <button
                  type="button"
                  className="btn btn-outline btn-sm"
                  aria-label={`Move ${column.label} up`}
                  disabled={index <= 1}
                  onClick={() => setDraft(moveColumn(draft, column.id, -1))}
                >
                  ↑
                </button>
                <button
                  type="button"
                  className="btn btn-outline btn-sm"
                  aria-label={`Move ${column.label} down`}
                  disabled={index === 0 || index === draft.length - 1}
                  onClick={() => setDraft(moveColumn(draft, column.id, 1))}
                >
                  ↓
                </button>
              </div>

              <label className="cm-field cm-field-label">
                <span>Heading</span>
                <input
                  className="form-input"
                  value={column.label}
                  maxLength={MAX_LABEL_LENGTH}
                  onChange={(e) => update(column.id, { label: e.target.value })}
                />
              </label>

              <label className="cm-field">
                <span>Type</span>
                <select
                  className="form-input"
                  value={column.type}
                  disabled={column.locked}
                  onChange={(e) => update(column.id, { type: e.target.value })}
                >
                  {COLUMN_TYPES.map((t) => (
                    <option key={t.value} value={t.value}>
                      {t.label}
                    </option>
                  ))}
                </select>
              </label>

              <label className="cm-field">
                <span>Align</span>
                <select
                  className="form-input"
                  value={column.align}
                  onChange={(e) => update(column.id, { align: e.target.value })}
                >
                  {COLUMN_ALIGNMENTS.map((a) => (
                    <option key={a} value={a}>
                      {a}
                    </option>
                  ))}
                </select>
              </label>

              <label className="cm-field cm-field-width">
                <span>Width % (min {column.minWidth})</span>
                <input
                  className="form-input"
                  type="number"
                  step="0.5"
                  min={column.minWidth}
                  max="100"
                  value={column.width}
                  onChange={(e) => update(column.id, { width: e.target.value })}
                />
              </label>

              {column.required ? (
                <span className="cm-required">Mandatory</span>
              ) : (
                <button type="button" className="btn btn-danger btn-sm" onClick={() => handleDelete(column)}>
                  Delete
                </button>
              )}
            </div>
          ))}

          <div className="cm-add">
            <input
              className="form-input"
              list="cm-suggestions"
              placeholder="New column heading"
              aria-label="New column heading"
              maxLength={MAX_LABEL_LENGTH}
              value={newLabel}
              onChange={(e) => setNewLabel(e.target.value)}
            />
            <datalist id="cm-suggestions">
              {LABEL_SUGGESTIONS.map((s) => (
                <option key={s} value={s} />
              ))}
            </datalist>
            <select
              className="form-input"
              aria-label="New column type"
              value={newType}
              onChange={(e) => setNewType(e.target.value)}
            >
              {COLUMN_TYPES.map((t) => (
                <option key={t.value} value={t.value}>
                  {t.label}
                </option>
              ))}
            </select>
            <button type="button" className="btn btn-secondary" onClick={handleAdd}>
              + Add Column
            </button>
            {restorableColumns(draft).map((c) => (
              <button key={c.id} type="button" className="btn btn-outline" onClick={() => handleRestore(c)}>
                Restore {c.label}
              </button>
            ))}
          </div>

          {limitReached && <p className="form-hint">{maxColumnsMessage()}</p>}

          <div className="cm-total">
            <span>Total width: {total}%</span>
            {Math.abs(total - 100) > 0.05 && (
              <button type="button" className="btn btn-outline btn-sm" onClick={() => setDraft(fitWidths(draft))}>
                Fit to 100%
              </button>
            )}
          </div>

          {message && (
            <div className="form-error-text" role="alert">
              {message}
            </div>
          )}
        </div>

        <div className="cm-footer">
          <button type="button" className="btn btn-outline-danger" onClick={handleReset}>
            Reset to Default
          </button>
          <div className="cm-footer-right">
            <button type="button" className="btn btn-secondary" onClick={onClose}>
              Cancel
            </button>
            <button type="button" className="btn btn-primary" onClick={handleApply}>
              Apply
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

/* ============================================================
   ENDPOINTS
   ============================================================ */

const TI_CUSTOMERS_ENDPOINT = "/erp/tax-invoice-customers/";
const TI_NEXT_NUMBER_ENDPOINT = "/erp/tax-invoices/next-number/";
const TI_SAVE_ENDPOINT = "/erp/tax-invoices/";
const TI_DETAIL_ENDPOINT = "/erp/tax-invoices/";
const COMPANY_BANK_DETAILS_ENDPOINT = "/erp/company-bank-details/";

/* Single generic error message for every failure. */
const GENERIC_ERROR = "Something went wrong. Please try again.";

/* ============================================================
   PRINT ENGINE LOADER
   ============================================================ */

let taxInvoicePrintEnginePromise = null;
function loadTaxInvoicePrintEngine() {
  if (typeof window.generateTaxInvoicePrint === "function") {
    return Promise.resolve();
  }
  if (taxInvoicePrintEnginePromise) return taxInvoicePrintEnginePromise;

  taxInvoicePrintEnginePromise = new Promise((resolve, reject) => {
    const existing = document.querySelector(
      'script[data-tax-invoice-print-engine="true"]',
    );
    if (existing) {
      existing.addEventListener("load", () => resolve());
      existing.addEventListener("error", () =>
        reject(new Error("TaxInvoicePrint.js failed to load")),
      );
      return;
    }
    const script = document.createElement("script");
    script.src = "/TaxInvoicePrint.js";
    script.async = true;
    script.dataset.taxInvoicePrintEngine = "true";
    script.onload = () => resolve();
    script.onerror = () => {
      taxInvoicePrintEnginePromise = null;
      reject(new Error("TaxInvoicePrint.js failed to load"));
    };
    document.head.appendChild(script);
  });

  return taxInvoicePrintEnginePromise;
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
  customFields: {},
});

const defaultFormData = {
  invoiceNumber: "",
  invoiceDate: "",
  dateOfSupply: "",
  reverseCharge: "NO",
  vehicleNumber: "",
  modeOfTransport: "",
  stateNameCode: "",

  receiverGst: "",
  consigneeGst: "",

  receiverDetails: emptyPartyDetails(),
  consigneeDetails: emptyPartyDetails(),

  receiverAddressOptionId: "",
  consigneeAddressOptionId: "",

  placeOfSupplyState: "",
  placeOfSupplyStateCode: "",

  companyAddressId: "unit1",

  cgstPct: 9,
  sgstPct: 9,
  igstPct: 0,
  roundedOff: 0,

  // Loaded from GET /erp/company-bank-details/ on component mount.
  bankName: "",
  accountNumber: "",
  branch: "",
  ifsc: "",

  /* Not stored by the backend: lives in this browser session only. */
  includeDigitalSignature: false,

  declaration:
    "We declare that this invoice shows the actual price of the goods described and that all particulars are true and correct.",

  enclosures: {
    "Delivery Challan": true,
    "Material Accountable Statement": true,
    Invoice: true,
    "Inspection Report": true,
    "Rate Workout Sheet": true,
  },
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
   SAVED COLUMN CONFIG + ITEMS
   Both travel inside the existing `items` and `document_data`
   payload fields. They survive a reload only if the backend
   stores those fields and returns them.
   ============================================================ */

const parseDocumentData = (record) => {
  const raw = record?.document_data;
  if (typeof raw !== "string") return raw || {};
  try {
    return JSON.parse(raw) || {};
  } catch {
    return {};
  }
};

const sameItem = (a, b) =>
  ["description", "quantity", "rate"].every(
    (k) => String(a?.[k] ?? "") === String(b?.[k] ?? "") ||
      (k !== "description" && Number(a?.[k]) === Number(b?.[k])),
  );

const normalizeItems = (record, idPrefix) => {
  const snapshot = parseDocumentData(record).items || [];
  return record.items.map((item, index) => {
    /* Fall back to the snapshot only when it is clearly the same row. */
    const backup = sameItem(item, snapshot[index]) ? snapshot[index] : null;
    return {
      ...item,
      id: item.id ?? `${idPrefix}-${index}`,
      description: item.description ?? "",
      hsn: item.hsn ?? "",
      quantity: item.quantity ?? "",
      unit: item.unit ?? "",
      rate: item.rate ?? "",
      customFields: {
        ...(item.customFields ?? item.custom_fields ?? backup?.customFields ?? {}),
      },
    };
  });
};

const savedColumnsOf = (record) =>
  record?.column_config ?? parseDocumentData(record).columnConfig;

/* ============================================================
   COMPONENT
   ============================================================ */

export default function TaxInvoiceForm() {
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

  /* Printable column configuration */
  const [columns, setColumns] = useState(createDefaultColumns);
  const [columnManagerOpen, setColumnManagerOpen] = useState(false);
  const columnErrors = useMemo(() => validateColumns(columns), [columns]);
  const [columnLoadWarning, setColumnLoadWarning] = useState("");

  const applySavedColumns = useCallback((record) => {
    const result = readSavedColumns(savedColumnsOf(record));
    setColumns(result.columns);
    setColumnLoadWarning(result.errors.join(" "));
  }, []);

  /* Receiver / Consignee customer selection state */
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

  /* Invoice number + submit */
  const [invoiceNumberLoading, setInvoiceNumberLoading] = useState(false);
  const [invoiceNumberError, setInvoiceNumberError] = useState("");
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
     LOAD COMPANY BANK DETAILS FROM BACKEND .env
     ============================================================ */
  useEffect(() => {
    if (!accessToken) return;

    let cancelled = false;

    const loadCompanyBankDetails = async () => {
      try {
        const response = await api.get(COMPANY_BANK_DETAILS_ENDPOINT, {
          headers: { Authorization: `Bearer ${accessToken}` },
        });

        if (cancelled) return;

        const data = response.data?.data ?? response.data ?? {};

        setFormData((prev) => ({
          ...prev,
          bankName: data.bank_name ?? "",
          accountNumber: data.account_number ?? "",
          branch: data.branch ?? "",
          ifsc: data.ifsc ?? "",
        }));
      } catch (error) {
        console.error("Failed to load company bank details:", error);
      }
    };

    loadCompanyBankDetails();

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

      const response = await api.get(TI_CUSTOMERS_ENDPOINT, {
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
      console.error("Failed to load tax invoice customers:", error);
      setCustomers([]);
      setCustomersError(GENERIC_ERROR);
      return [];
    } finally {
      setCustomersLoading(false);
    }
  }, [accessToken]);

  /* ============================================================
     LOAD NEXT INVOICE NUMBER
     ============================================================ */
  const loadInvoiceNumber = useCallback(async () => {
    if (!accessToken) return;

    try {
      setInvoiceNumberLoading(true);
      setInvoiceNumberError("");

      const response = await api.get(TI_NEXT_NUMBER_ENDPOINT, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });

      const responseData = response.data;

      if (!responseData?.success || !responseData?.invoice_number) {
        throw new Error("bad response");
      }

      const invoiceNumber = responseData.invoice_number;
      const serverData = responseData.data;

      if (serverData) {
        setFormData((prev) => ({
          ...prev,
          invoiceNumber,
          invoiceDate: serverData.invoice_date || prev.invoiceDate,
          dateOfSupply: serverData.date_of_supply || prev.dateOfSupply,
          reverseCharge: serverData.reverse_charge ?? prev.reverseCharge,
          vehicleNumber: serverData.vehicle_number ?? prev.vehicleNumber,
          modeOfTransport: serverData.mode_of_transport ?? prev.modeOfTransport,
          stateNameCode: serverData.state_name_code ?? prev.stateNameCode,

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

          placeOfSupplyState:
            serverData.place_of_supply_state ?? prev.placeOfSupplyState,
          placeOfSupplyStateCode:
            serverData.place_of_supply_state_code ??
            prev.placeOfSupplyStateCode,

          companyAddressId:
            serverData.company_address_id ?? prev.companyAddressId,

          cgstPct: serverData.cgst_percent ?? prev.cgstPct,
          sgstPct: serverData.sgst_percent ?? prev.sgstPct,
          igstPct: serverData.igst_percent ?? prev.igstPct,
          roundedOff: serverData.rounded_off ?? prev.roundedOff,

          // Bank details are loaded from the backend .env GET endpoint.

          declaration: serverData.declaration ?? prev.declaration,
          enclosures: serverData.enclosures ?? prev.enclosures,
        }));

        if (Array.isArray(serverData.items) && serverData.items.length) {
          setItems(normalizeItems(serverData, invoiceNumber));
        }
        if (savedColumnsOf(serverData)) applySavedColumns(serverData);
      } else {
        setFormData((prev) => ({ ...prev, invoiceNumber }));
      }
    } catch (error) {
      console.error("Failed to load invoice number:", error);
      setInvoiceNumberError(GENERIC_ERROR);
    } finally {
      setInvoiceNumberLoading(false);
    }
  }, [accessToken, applySavedColumns]);

  /* ============================================================
     LOAD EXISTING TAX INVOICE FROM ACCOUNTS REPORTS
     ============================================================ */
  const loadExistingTaxInvoice = useCallback(
    async (invoiceNumber) => {
      if (!accessToken || !invoiceNumber) return;

      try {
        setInvoiceNumberLoading(true);
        setInvoiceNumberError("");
        setSubmitError("");

        const response = await api.get(
          `${TI_DETAIL_ENDPOINT}${encodeURIComponent(invoiceNumber)}/`,
          {
            headers: { Authorization: `Bearer ${accessToken}` },
          },
        );

        const invoice = response.data?.data ?? response.data;
        if (!invoice || !invoice.invoice_number) {
          throw new Error("Tax invoice details were not returned.");
        }

        const receiver = {
          ...EMPTY_PARTY,
          ...(invoice.receiver_details || {}),
        };
        const consignee = {
          ...EMPTY_PARTY,
          ...(invoice.consignee_details || {}),
        };

        setFormData((prev) => ({
          ...prev,
          invoiceNumber: invoice.invoice_number || invoiceNumber,
          invoiceDate: invoice.invoice_date
            ? String(invoice.invoice_date).slice(0, 10)
            : "",
          dateOfSupply: invoice.date_of_supply
            ? String(invoice.date_of_supply).slice(0, 10)
            : "",
          reverseCharge: invoice.reverse_charge ?? "NO",
          vehicleNumber: invoice.vehicle_number ?? "",
          modeOfTransport: invoice.mode_of_transport ?? "",
          stateNameCode: invoice.state_name_code ?? "",
          receiverGst: invoice.receiver_gst ?? "",
          consigneeGst: invoice.consignee_gst ?? "",
          receiverDetails: receiver,
          consigneeDetails: consignee,
          receiverAddressOptionId: invoice.receiver_address_option_id ?? "",
          consigneeAddressOptionId: invoice.consignee_address_option_id ?? "",
          placeOfSupplyState: invoice.place_of_supply_state ?? "",
          placeOfSupplyStateCode: invoice.place_of_supply_state_code ?? "",
          companyAddressId: invoice.company_address_id ?? "unit1",
          cgstPct: invoice.cgst_percent ?? 9,
          sgstPct: invoice.sgst_percent ?? 9,
          igstPct: invoice.igst_percent ?? 0,
          roundedOff: invoice.rounded_off ?? 0,
          /* Never auto-applied to a loaded document. */
          includeDigitalSignature: false,
          bankName: invoice.bank_name ?? prev.bankName,
          accountNumber: invoice.account_number ?? prev.accountNumber,
          branch: invoice.branch ?? prev.branch,
          ifsc: invoice.ifsc ?? prev.ifsc,
          declaration: invoice.declaration ?? prev.declaration,
          enclosures: invoice.enclosures ?? prev.enclosures,
        }));

        if (Array.isArray(invoice.items) && invoice.items.length > 0) {
          setItems(normalizeItems(invoice, invoice.invoice_number));
        } else {
          setItems([emptyItem()]);
        }

        applySavedColumns(invoice);
        setNumberChoice("existing");
      } catch (error) {
        console.error("Failed to load existing tax invoice:", error);
        setInvoiceNumberError(
          error.response?.status === 404
            ? `Tax invoice ${invoiceNumber} was not found.`
            : GENERIC_ERROR,
        );
      } finally {
        setInvoiceNumberLoading(false);
      }
    },
    [accessToken, applySavedColumns],
  );

  /* ============================================================
     REPORT-VIEW: NUMBER CHOICE HANDLERS
     ============================================================ */
  const handleUseExistingNumber = useCallback(() => {
    setNumberChoice("existing");
    setFormData((prev) => ({ ...prev, invoiceNumber: reportNumber }));
    setInvoiceNumberError("");
  }, [reportNumber]);

  const handleUseNewNumber = useCallback(async () => {
    setNumberChoice("new");
    setFormData((prev) => ({
      ...defaultFormData,
      bankName: prev.bankName,
      accountNumber: prev.accountNumber,
      branch: prev.branch,
      ifsc: prev.ifsc,
    }));
    setItems([emptyItem()]);
    setColumns(createDefaultColumns());
    setColumnLoadWarning("");
    if (accessToken) {
      await loadInvoiceNumber();
    }
  }, [accessToken, loadInvoiceNumber]);

  /* ============================================================
     BOOTSTRAP
     ============================================================ */
  useEffect(() => {
    if (!accessToken) return;
    loadCustomers();

    const cameFromReportWithNumber = reportMode === "view" && !!reportNumber;

    if (cameFromReportWithNumber) {
      loadExistingTaxInvoice(reportNumber);
    } else {
      loadInvoiceNumber();
    }
  }, [
    accessToken,
    loadCustomers,
    loadInvoiceNumber,
    loadExistingTaxInvoice,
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

  const updateCustomValue = (id, key, value) => {
    setItems((prev) =>
      prev.map((it) =>
        it.id === id
          ? { ...it, customFields: { ...it.customFields, [key]: value } }
          : it,
      ),
    );
  };

  const applyColumns = (next) => {
    /* Drop values of deleted custom columns (the user already confirmed). */
    const keys = new Set(next.filter((c) => c.custom).map((c) => c.key));
    setItems((prev) =>
      prev.map((it) => ({
        ...it,
        customFields: Object.fromEntries(
          Object.entries(it.customFields || {}).filter(([k]) => keys.has(k)),
        ),
      })),
    );
    setColumns(next);
    setColumnLoadWarning("");
    setColumnManagerOpen(false);
  };

  const addRow = () => setItems((prev) => [...prev, emptyItem()]);

  const duplicateRow = (id) => {
    setItems((prev) => {
      const idx = prev.findIndex((it) => it.id === id);
      if (idx === -1) return prev;
      const copy = { ...prev[idx], id: Date.now() + Math.random() };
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

  const toggleEnclosure = (label) => {
    setFormData((prev) => ({
      ...prev,
      enclosures: { ...prev.enclosures, [label]: !prev.enclosures[label] },
    }));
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
        placeOfSupplyState: party.state || prev.placeOfSupplyState,
        placeOfSupplyStateCode: party.stateCode || prev.placeOfSupplyStateCode,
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
      TI_CUSTOMERS_ENDPOINT,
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
      `${TI_CUSTOMERS_ENDPOINT}${customerId}/`,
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
    columnConfig: withOrder(columns),
    maxColumns: MAX_PRINTABLE_COLUMNS,
    receiver: formData.receiverDetails,
    consignee: formData.consigneeDetails,
    placeOfSupply: {
      state: formData.placeOfSupplyState,
      stateCode: formData.placeOfSupplyStateCode,
      stateNameCode: formData.stateNameCode,
    },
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
     CLEAR (KEEP INVOICE NUMBER, ADDRESS, CUSTOMERS & BANK)
     ------------------------------------------------------------
     Clears everything the user typed. API-generated values stay:
     the document number, company address, receiver/consignee details
     and the bank details loaded from the backend.
     ============================================================ */
  const clearForm = () => {
    if (
      !window.confirm(
        "Clear all entered details? The Invoice number, customer details and bank details will be kept.",
      )
    )
      return;

    setFormData((prev) => ({
      ...defaultFormData,
      enclosures: { ...defaultFormData.enclosures },
      // ---- kept ----
      invoiceNumber: prev.invoiceNumber,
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
     SAVE TAX INVOICE TO BACKEND
     ============================================================ */
  const saveInvoiceToBackend = async () => {
    if (!accessToken) {
      setSubmitError("Session expired. Please login again.");
      return null;
    }

    const payload = {
      invoice_number: (formData.invoiceNumber || "").trim(),
      invoice_date: formData.invoiceDate || null,
      date_of_supply: formData.dateOfSupply || null,
      reverse_charge: formData.reverseCharge || "NO",
      vehicle_number: formData.vehicleNumber || "",
      mode_of_transport: formData.modeOfTransport || "",

      receiver_details: formData.receiverDetails,
      receiver_gst: formData.receiverGst || "",
      receiver_address_option_id: formData.receiverAddressOptionId || "",

      consignee_details: formData.consigneeDetails,
      consignee_gst: formData.consigneeGst || "",
      consignee_address_option_id: formData.consigneeAddressOptionId || "",

      place_of_supply_state: formData.placeOfSupplyState || "",
      place_of_supply_state_code: formData.placeOfSupplyStateCode || "",
      state_name_code: formData.stateNameCode || "",

      company_address_id: formData.companyAddressId || "unit1",

      items: itemsWithAmount,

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
      enclosures: formData.enclosures || {},

      /* The signature choice is a session-only preference: it is not sent. */
      document_data: {
        ...previewData,
        formData: { ...previewData.formData, includeDigitalSignature: undefined },
      },
    };

    try {
      setSubmitting(true);
      setSubmitError("");

      const response = await api.post(TI_SAVE_ENDPOINT, payload, {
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
      console.error("Invoice creation failed:", error);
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

    if (!formData.invoiceNumber?.trim()) {
      setSubmitError("Invoice number is still loading.");
      return;
    }

    if (columnErrors.length) {
      setSubmitError(columnErrors.join(" "));
      return;
    }

    const saved = await saveInvoiceToBackend();
    if (!saved) return;

    try {
      await loadTaxInvoicePrintEngine();
      window.generateTaxInvoicePrint(previewData);
      setSaveStatus(`Saved invoice ${formData.invoiceNumber}.`);
      setTimeout(() => setSaveStatus(""), 3000);
    } catch (err) {
      console.error(err);
      setSubmitError(
        "Invoice saved, but the print preview could not be loaded.",
      );
    }
  };

  /* ============================================================
     ITEM CELL (input control follows the column data type)
     ============================================================ */
  const columnClass = (column) =>
    `ti-col-${column.custom ? "custom" : column.key}`;

  const alignStyle = (column) =>
    column.align === "default" ? undefined : { textAlign: column.align };

  const renderCell = (it, idx, column) => {
    const cellProps = { className: columnClass(column) };

    if (column.key === "sno") {
      return <td {...cellProps} style={alignStyle(column)}>{idx + 1}</td>;
    }

    if (column.key === "amount") {
      return (
        <td
          className={`form-table-amount ${columnClass(column)}`}
          style={alignStyle(column)}
        >
          ₹
          {it.amount.toLocaleString("en-IN", {
            minimumFractionDigits: 2,
          })}
        </td>
      );
    }

    const numeric = column.type === "number" || column.type === "decimal";
    const inputProps = {
      "aria-label": `${column.label}, row ${idx + 1}`,
      value: getCellValue(it, column),
      style: alignStyle(column),
      onChange: (e) =>
        column.custom
          ? updateCustomValue(it.id, column.key, e.target.value)
          : updateItem(it.id, column.key, e.target.value),
    };

    return (
      <td {...cellProps}>
        {column.type === "multiline" ? (
          <textarea className="form-textarea" rows={2} {...inputProps} />
        ) : (
          <input
            className={`form-input${numeric ? " form-input-number" : ""}`}
            type={numeric ? "number" : column.type === "date" ? "date" : "text"}
            step={
              column.custom && numeric
                ? column.type === "number"
                  ? "1"
                  : "any"
                : undefined
            }
            {...inputProps}
          />
        )}
      </td>
    );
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

          <h2>Tax Invoice</h2>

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
              disabled={submitting || invoiceNumberLoading}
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
              <strong>This Tax Invoice already exists: {reportNumber}</strong>
              <span>
                Do you want to edit the existing invoice (same number), or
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
              <strong>Editing existing invoice {reportNumber}</strong>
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
                Creating a new invoice: {formData.invoiceNumber || "Loading..."}
              </strong>
              <span>
                A fresh number from the current sequence will be used.
              </span>
            </div>
          </div>
        )}

        {(submitError || invoiceNumberError) && (
          <div className="qt-alert">
            <div className="qt-alert__icon">!</div>
            <div className="qt-alert__content">
              <strong>Tax Invoice API Error</strong>
              <span>{submitError || invoiceNumberError}</span>
            </div>
            {invoiceNumberError && !invoiceNumberLoading && (
              <button
                type="button"
                className="btn btn-secondary"
                onClick={loadInvoiceNumber}
              >
                Retry
              </button>
            )}
          </div>
        )}

        <div className="form-content">
          {/* 1. Invoice Details */}
          <section className="form-section">
            <h3 className="form-section-title">Invoice Details</h3>

            <div className="form-section-body">
              <div className="form-grid">
                <div className="form-group">
                  <label className="form-label">Invoice Number</label>
                  <input
                    className="form-input"
                    value={
                      formData.invoiceNumber ||
                      (invoiceNumberLoading ? "Loading..." : "")
                    }
                    readOnly
                    title="Auto-generated — cannot be edited"
                  />
                </div>

                <div className="form-group">
                  <label className="form-label">Invoice Date</label>
                  <input
                    className="form-input"
                    type="date"
                    value={formData.invoiceDate}
                    onChange={(e) => updateField("invoiceDate", e.target.value)}
                  />
                </div>

                <div className="form-group">
                  <label className="form-label">Date of Supply</label>
                  <input
                    className="form-input"
                    type="date"
                    value={formData.dateOfSupply}
                    onChange={(e) =>
                      updateField("dateOfSupply", e.target.value)
                    }
                  />
                </div>

                <div className="form-group">
                  <label className="form-label">Reverse Charge (Y/N)</label>
                  <select
                    className="form-input"
                    value={formData.reverseCharge}
                    onChange={(e) =>
                      updateField("reverseCharge", e.target.value)
                    }
                  >
                    <option value="NO">NO</option>
                    <option value="YES">YES</option>
                  </select>
                </div>

                <div className="form-group">
                  <label className="form-label">Vehicle Number</label>
                  <input
                    className="form-input"
                    value={formData.vehicleNumber}
                    onChange={(e) =>
                      updateField("vehicleNumber", e.target.value)
                    }
                    placeholder="e.g. TN23AV9019"
                  />
                </div>

                <div className="form-group">
                  <label className="form-label">Mode of Transport</label>
                  <input
                    className="form-input"
                    value={formData.modeOfTransport}
                    onChange={(e) =>
                      updateField("modeOfTransport", e.target.value)
                    }
                    placeholder="e.g. VAN"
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

          {/* Loading / Error for customers */}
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

          {/* 4. Place of Supply */}
          <section className="form-section">
            <h3 className="form-section-title">Place of Supply</h3>

            <div className="form-section-body">
              <div className="form-grid form-grid-2">
                <div className="form-group">
                  <label className="form-label">Place of Supply (State)</label>
                  <input
                    className="form-input"
                    value={formData.placeOfSupplyState}
                    onChange={(e) =>
                      updateField("placeOfSupplyState", e.target.value)
                    }
                    placeholder="Auto from Consignee — editable"
                  />
                </div>

                <div className="form-group">
                  <label className="form-label">
                    Place of Supply (State Code)
                  </label>
                  <input
                    className="form-input"
                    value={formData.placeOfSupplyStateCode}
                    onChange={(e) =>
                      updateField("placeOfSupplyStateCode", e.target.value)
                    }
                    placeholder="Auto from Consignee — editable"
                  />
                </div>

                <div className="form-group form-group-wide">
                  <label className="form-label">
                    Name & Code of State (Enter Manually)
                  </label>
                  <input
                    className="form-input"
                    value={formData.stateNameCode}
                    onChange={(e) =>
                      updateField("stateNameCode", e.target.value)
                    }
                    placeholder="e.g. Tamilnadu & 33"
                  />
                </div>
              </div>
            </div>
          </section>

          {/* 5. Invoice Items */}
          <section className="form-section">
            <h3 className="form-section-title">Invoice Items</h3>

            <div className="form-section-body">
              <div className="ti-items-toolbar">
                <span className="ti-column-count">
                  Columns used: {columns.length} / {MAX_PRINTABLE_COLUMNS}
                </span>
                <button
                  type="button"
                  className="btn btn-outline"
                  onClick={() => setColumnManagerOpen(true)}
                >
                  Manage Columns
                </button>
              </div>

              {(columnLoadWarning || columnErrors.length > 0) && (
                <div className="form-error-text ti-column-errors" role="alert">
                  {columnLoadWarning || columnErrors.join(" ")}
                </div>
              )}

              <div className="form-table-wrapper">
                <table className="form-table form-table-wide ti-items-table">
                  <thead>
                    <tr>
                      {columns.map((column) => (
                        <React.Fragment key={column.id}>
                          <th
                            className={columnClass(column)}
                            style={alignStyle(column)}
                          >
                            {column.label}
                          </th>
                          {column.key === "quantity" && <th>Unit</th>}
                        </React.Fragment>
                      ))}
                      <th style={{ width: 130 }}>Actions</th>
                    </tr>
                  </thead>

                  <tbody>
                    {itemsWithAmount.map((it, idx) => (
                      <tr key={it.id}>
                        {columns.map((column) => (
                          <React.Fragment key={column.id}>
                            {renderCell(it, idx, column)}
                            {column.key === "quantity" && (
                              <td className="ti-col-unit">
                                <input
                                  className="form-input"
                                  aria-label="Unit"
                                  value={it.unit}
                                  onChange={(e) =>
                                    updateItem(it.id, "unit", e.target.value)
                                  }
                                  placeholder="Mtrs"
                                />
                              </td>
                            )}
                          </React.Fragment>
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

              {columnManagerOpen && (
                <ColumnManager
                  columns={columns}
                  items={items}
                  onApply={applyColumns}
                  onClose={() => setColumnManagerOpen(false)}
                />
              )}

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
                  />
                </div>

                <div className="form-group">
                  <label className="form-label">Account Number</label>
                  <input
                    className="form-input"
                    value={formData.accountNumber}
                    readOnly
                  />
                </div>

                <div className="form-group">
                  <label className="form-label">Branch</label>
                  <input
                    className="form-input"
                    value={formData.branch}
                    readOnly
                  />
                </div>

                <div className="form-group">
                  <label className="form-label">IFSC</label>
                  <input
                    className="form-input"
                    value={formData.ifsc}
                    readOnly
                  />
                </div>

                <div className="form-group">
                  <label className="form-label">PAN</label>
                  <input className="form-input" value={COMPANY.pan} readOnly />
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

          {/* 9. Enclosures */}
          <section className="form-section">
            <h3 className="form-section-title">Enclosures</h3>

            <div className="form-section-body">
              <div className="form-enclosure-list">
                {Object.keys(formData.enclosures).map((label) => (
                  <label key={label} className="form-checkbox">
                    <input
                      type="checkbox"
                      checked={formData.enclosures[label]}
                      onChange={() => toggleEnclosure(label)}
                    />
                    {label}
                  </label>
                ))}
              </div>
            </div>
          </section>

          {/* 10. Signature Settings */}
          <section className="form-section">
            <h3 className="form-section-title">Signature Settings</h3>

            <div className="form-section-body">
              <label className="form-checkbox">
                <input
                  type="checkbox"
                  checked={formData.includeDigitalSignature === true}
                  onChange={(e) =>
                    updateField("includeDigitalSignature", e.target.checked)
                  }
                />
                Include Digital Signature
              </label>
              <p className="form-hint" style={{ marginTop: 8, marginBottom: 0 }}>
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
              disabled={submitting || invoiceNumberLoading}
            >
              {submitting ? "Saving..." : "Preview Invoice"}
            </button>
          </div>
        </div>
      </div>
    </>
  );
}