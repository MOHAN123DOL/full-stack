import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useLocation } from "react-router-dom";
import { ArrowLeft } from "lucide-react";
import "./Deliverychallanform.css";
import Header from "../../components/Header";
import Loading from "../../components/loading";
// Renamed from `Error` so it no longer shadows the global Error constructor
// (this file uses `new Error(...)` below).
import ErrorState from "../../components/error";
import api from "../../api/axios";
import { useAuth } from "../../context/AuthContext";

const DC_CUSTOMERS_ENDPOINT = "/erp/delivery-challan-customers/";
const DC_NEXT_NUMBER_ENDPOINT = "/erp/delivery-challans/next-number/";
const DC_SAVE_ENDPOINT = "/erp/delivery-challans/";
const DC_DETAIL_ENDPOINT = "/erp/delivery-challans/";

/* Single generic error message for every failure. */
const GENERIC_ERROR = "Something went wrong. Please try again.";

/* ========================================================================
   COMPANY ADDRESSES
   ======================================================================== */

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

/* ========================================================================
   COLUMN CONFIGURATION
   ------------------------------------------------------------------------
   One schema drives the form table, the preview, the PDF and the print
   page. The array order IS the display order (`order` mirrors the index).

   MAX_PRINTABLE_COLUMNS is the single limit used by this file. It counts
   every printable column including Sl. No. and excludes the form-only
   Actions column. The static print page (DeliveryChallanPrint.js) cannot
   import from this bundle, so it carries its own physical-capacity constant
   and uses the smaller of the two values.
   ======================================================================== */

const MAX_PRINTABLE_COLUMNS = 5;
const MAX_COLUMN_LABEL_LENGTH = 40;
const MIN_COLUMN_WIDTH = 8;
const MAX_COLUMN_WIDTH = 60;
const COLUMN_CONFIG_VERSION = 1;

/* The existing backend is unknown to this file. When true, `column_config`
   (top level) and `items[].custom` are added to the save payload. Persistence
   only works once the backend stores those fields (see delivery notes).
   Set to false if the backend rejects unknown fields. */
const SEND_COLUMN_CONFIG_TO_BACKEND = true;

const COLUMN_TYPES = [
  { value: "text", label: "Text" },
  { value: "multiline", label: "Multiline text" },
  { value: "number", label: "Number" },
  { value: "decimal", label: "Decimal" },
  { value: "date", label: "Date" },
];
const COLUMN_TYPE_VALUES = COLUMN_TYPES.map((t) => t.value);
const COLUMN_TYPE_LABELS = {
  serial: "Auto serial",
  ...Object.fromEntries(COLUMN_TYPES.map((t) => [t.value, t.label])),
};
const COLUMN_ALIGNMENTS = ["left", "center", "right"];
const CUSTOM_COLUMN_KEY_PATTERN = /^custom_[a-z0-9]{4,16}$/;
const COLUMN_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

const COLUMN_SUGGESTIONS = [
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

/* Built-in columns keep their original item field keys so existing data and
   backend records keep working. `required` = cannot be deleted (needed by
   calculations/validation). `locked` = technical key and type are fixed. */
const BUILTIN_COLUMNS = [
  {
    id: "col-sl-no",
    key: "slNo",
    label: "SL No",
    type: "serial",
    width: 10,
    minWidth: 6,
    align: "center",
    required: true,
    locked: true,
    fixedPosition: true,
    custom: false,
  },
  {
    id: "col-description",
    key: "description",
    label: "Description",
    type: "text",
    width: 40,
    minWidth: 20,
    align: "left",
    required: true,
    locked: true,
    fixedPosition: false,
    custom: false,
  },
  {
    id: "col-quantity",
    key: "quantity",
    label: "Quantity",
    type: "number",
    width: 12,
    minWidth: 8,
    align: "center",
    required: true,
    locked: true,
    fixedPosition: false,
    custom: false,
  },
  {
    id: "col-rate",
    key: "rate",
    label: "Rate Per Piece",
    type: "decimal",
    width: 18,
    minWidth: 8,
    align: "center",
    required: true,
    locked: true,
    fixedPosition: false,
    custom: false,
  },
  {
    id: "col-remarks",
    key: "remarks",
    label: "Remarks",
    type: "text",
    width: 20,
    minWidth: 8,
    align: "left",
    required: false,
    locked: true,
    fixedPosition: false,
    custom: false,
  },
];

const BUILTIN_BY_KEY = Object.fromEntries(
  BUILTIN_COLUMNS.map((c) => [c.key, c]),
);
const REQUIRED_COLUMN_KEYS = BUILTIN_COLUMNS.filter((c) => c.required).map(
  (c) => c.key,
);

function createDefaultColumns() {
  return BUILTIN_COLUMNS.map((column, index) => ({ ...column, order: index }));
}

const columnLimitMessage = (max) =>
  `Maximum ${max} columns are allowed for this document. Remove an existing optional column before adding a new column.`;

const columnOverLimitMessage = (count, max) =>
  `This document has ${count} columns, but a maximum of ${max} printable columns is allowed. Open Manage Columns and remove optional columns.`;

function defaultAlignForType(type) {
  return type === "number" || type === "decimal" || type === "date"
    ? "center"
    : "left";
}

function clampNumber(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function minWidthOfColumn(column) {
  const builtin = BUILTIN_BY_KEY[column.key];
  return builtin ? builtin.minWidth : MIN_COLUMN_WIDTH;
}

/* Scales widths so they total exactly 100%, respecting each column's minimum
   and the shared maximum. Description absorbs any rounding residue. */
function normalizeColumnWidths(columns) {
  if (!columns.length) return columns;
  const mins = columns.map(minWidthOfColumn);
  let widths = columns.map((c, i) =>
    clampNumber(Number(c.width) || mins[i], mins[i], MAX_COLUMN_WIDTH),
  );

  for (let pass = 0; pass < 25; pass += 1) {
    const total = widths.reduce((a, b) => a + b, 0);
    const diff = 100 - total;
    if (Math.abs(diff) < 0.0005) break;
    const movable = widths.map((w, i) =>
      diff > 0 ? w < MAX_COLUMN_WIDTH : w > mins[i],
    );
    const base = widths.reduce((sum, w, i) => (movable[i] ? sum + w : sum), 0);
    if (!base) break;
    widths = widths.map((w, i) =>
      movable[i]
        ? clampNumber(w + diff * (w / base), mins[i], MAX_COLUMN_WIDTH)
        : w,
    );
  }

  widths = widths.map((w) => Math.round(w * 100) / 100);
  const residual =
    Math.round((100 - widths.reduce((a, b) => a + b, 0)) * 100) / 100;
  if (residual !== 0) {
    let target = columns.findIndex((c) => c.key === "description");
    if (target < 0) target = widths.indexOf(Math.max(...widths));
    widths[target] = Math.round((widths[target] + residual) * 100) / 100;
  }

  return columns.map((c, i) => ({ ...c, width: widths[i], order: i }));
}

/* Validates a column list (from the backend or the manager). Never silently
   drops columns: an over-limit list is returned intact together with an
   error message so the user can fix it. Structurally invalid lists fall
   back to the defaults WITH an error message. */
function sanitizeColumns(raw, maxColumns = MAX_PRINTABLE_COLUMNS) {
  if (raw === undefined || raw === null) {
    return { columns: createDefaultColumns(), error: "", usedDefaults: true };
  }

  const fallback = (reason) => ({
    columns: createDefaultColumns(),
    error: `The saved column configuration could not be used (${reason}), so the default columns are shown. Review them with Manage Columns.`,
    usedDefaults: true,
  });

  if (!Array.isArray(raw) || raw.length === 0) {
    return fallback("it is empty or not a list");
  }

  const ids = new Set();
  const keys = new Set();
  const result = [];

  for (let index = 0; index < raw.length; index += 1) {
    const c = raw[index];
    if (!c || typeof c !== "object") return fallback(`column ${index + 1} is invalid`);

    const key = String(c.key ?? "");
    const builtin = BUILTIN_BY_KEY[key];
    if (!builtin && !CUSTOM_COLUMN_KEY_PATTERN.test(key)) {
      return fallback(`column ${index + 1} has an invalid technical key`);
    }

    const rawId = String(c.id ?? "");
    const id = COLUMN_ID_PATTERN.test(rawId) ? rawId : builtin ? builtin.id : "";
    if (!id) return fallback(`column ${index + 1} has an invalid id`);
    if (ids.has(id) || keys.has(key)) return fallback("duplicate column ids or keys");
    ids.add(id);
    keys.add(key);

    let label = String(c.label ?? "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, MAX_COLUMN_LABEL_LENGTH);
    if (!label) {
      if (!builtin) return fallback(`column ${index + 1} has no heading`);
      label = builtin.label;
    }

    const type = builtin ? builtin.type : c.type;
    if (type !== "serial" && !COLUMN_TYPE_VALUES.includes(type)) {
      return fallback(`column "${label}" has an unsupported data type`);
    }

    const align = COLUMN_ALIGNMENTS.includes(c.align)
      ? c.align
      : builtin
        ? builtin.align
        : defaultAlignForType(type);

    const width = Number(c.width);

    result.push({
      id,
      key,
      label,
      type,
      width: Number.isFinite(width) && width > 0 ? width : builtin ? builtin.width : 12,
      minWidth: builtin ? builtin.minWidth : MIN_COLUMN_WIDTH,
      align,
      required: !!(builtin && builtin.required),
      locked: !!builtin,
      fixedPosition: !!(builtin && builtin.fixedPosition),
      custom: !builtin,
      order: index,
    });
  }

  if (!REQUIRED_COLUMN_KEYS.every((key) => keys.has(key))) {
    return fallback("a required column is missing");
  }
  if (result[0].key !== "slNo") {
    return fallback("the serial number column must be first");
  }

  const columns = normalizeColumnWidths(result);
  if (columns.length > maxColumns) {
    return {
      columns,
      error: columnOverLimitMessage(columns.length, maxColumns),
      usedDefaults: false,
    };
  }
  return { columns, error: "", usedDefaults: false };
}

function parseSavedColumns(config) {
  const raw =
    config && typeof config === "object" && config.columns !== undefined
      ? config.columns
      : null;
  return sanitizeColumns(raw);
}

function columnsToPayload(columns) {
  return {
    version: COLUMN_CONFIG_VERSION,
    max_columns: MAX_PRINTABLE_COLUMNS,
    columns: columns.map((c, index) => ({
      id: c.id,
      key: c.key,
      label: c.label,
      type: c.type,
      width: c.width,
      align: c.align,
      required: c.required,
      locked: c.locked,
      custom: c.custom,
      order: index,
    })),
  };
}

function generateCustomColumnKey(existingKeys) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const token = Math.random().toString(36).slice(2, 10).padEnd(8, "0");
    const key = `custom_${token}`;
    if (!existingKeys.has(key)) return key;
  }
  return `custom_${Date.now().toString(36)}`.slice(0, 23);
}

const isPlainObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function getItemValue(item, column) {
  if (!item) return "";
  if (column.custom) {
    const bag = item.custom;
    return isPlainObject(bag) && Object.prototype.hasOwnProperty.call(bag, column.key)
      ? bag[column.key]
      : "";
  }
  return item[column.key] ?? "";
}

function setItemValue(item, column, value) {
  if (column.custom) {
    return {
      ...item,
      custom: { ...(isPlainObject(item.custom) ? item.custom : {}), [column.key]: value },
    };
  }
  return { ...item, [column.key]: value };
}

function clearItemValue(item, column) {
  if (column.custom) {
    const custom = { ...(isPlainObject(item.custom) ? item.custom : {}) };
    delete custom[column.key];
    return { ...item, custom };
  }
  return { ...item, [column.key]: "" };
}

function countRowsWithData(column, items) {
  if (column.type === "serial") return 0;
  return items.filter(
    (item) => String(getItemValue(item, column) ?? "").trim() !== "",
  ).length;
}

function formColumnMinWidth(column) {
  switch (column.type) {
    case "serial":
      return 50;
    case "multiline":
      return 180;
    case "date":
      return 140;
    case "number":
    case "decimal":
      return 90;
    default:
      return column.key === "description" ? 160 : 120;
  }
}

function normalizeLoadedItem(item) {
  const source = isPlainObject(item) ? item : {};
  return {
    ...createEmptyItem(),
    ...source,
    id: source.id || generateItemId(),
    description: source.description ?? "",
    quantity: source.quantity ?? "",
    rate: source.rate ?? "",
    remarks: source.remarks ?? "",
    custom: isPlainObject(source.custom) ? { ...source.custom } : {},
  };
}

/* ========================================================================
   HELPERS — ITEMS
   ======================================================================== */

function generateItemId() {
  if (typeof crypto !== "undefined" && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  return `item-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function createEmptyItem() {
  return {
    id: generateItemId(),
    description: "",
    quantity: "",
    rate: "",
    remarks: "",
    custom: {},
  };
}

function getTodayISO() {
  return new Date().toISOString().slice(0, 10);
}

const EMPTY_CUSTOMER = {
  companyName: "",
  address: "",
  contactPerson: "",
  phone: "",
  gstNumber: "",
  returnable: false,
};

function createEmptyFormData() {
  return {
    dcNumber: "",
    dcDate: getTodayISO(),
    poNumber: "",
    poDate: "",
    billNumber: "",
    billDate: "",
    deliveryAt: "",
    companyAddressId: "unit1",
    customer: { ...EMPTY_CUSTOMER },
    items: [createEmptyItem()],
    columns: createDefaultColumns(),
    includeDigitalSignature: false, // manual signing is the default
    amountInWords: "",
    preparedBy: "",
  };
}

/* ========================================================================
   AMOUNT IN WORDS — INDIAN NUMBERING
   ======================================================================== */

const ONES = [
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

const TENS = [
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

function twoDigitsToWords(n) {
  if (n < 20) return ONES[n];
  const tens = Math.floor(n / 10);
  const ones = n % 10;
  return `${TENS[tens]}${ones ? " " + ONES[ones] : ""}`.trim();
}

function threeDigitsToWords(n) {
  const hundreds = Math.floor(n / 100);
  const rest = n % 100;
  let out = "";
  if (hundreds) out += `${ONES[hundreds]} Hundred`;
  if (rest) out += `${out ? " " : ""}${twoDigitsToWords(rest)}`;
  return out;
}

function numberToIndianWords(num) {
  if (!Number.isFinite(num) || num < 0) return "";
  if (num === 0) return "Zero";

  const integerPart = Math.floor(num);
  if (integerPart === 0) return "Zero";

  let n = integerPart;
  const parts = [];

  const crore = Math.floor(n / 10000000);
  n %= 10000000;

  const lakh = Math.floor(n / 100000);
  n %= 100000;

  const thousand = Math.floor(n / 1000);
  n %= 1000;

  const hundred = n;

  if (crore) parts.push(`${numberToIndianWords(crore)} Crore`);
  if (lakh) parts.push(`${twoDigitsToWords(lakh)} Lakh`);
  if (thousand) parts.push(`${twoDigitsToWords(thousand)} Thousand`);
  if (hundred) parts.push(threeDigitsToWords(hundred));

  return parts.join(" ").replace(/\s+/g, " ").trim();
}

function amountToWords(amount) {
  if (!Number.isFinite(amount) || amount <= 0) return "";

  const rupees = Math.floor(amount);
  const paise = Math.round((amount - rupees) * 100);

  let words = "Rupees " + numberToIndianWords(rupees);

  if (paise > 0) {
    words += " and " + twoDigitsToWords(paise) + " Paise";
  }

  words += " Only";
  return words;
}

/* ========================================================================
   NORMALIZERS
   ======================================================================== */

const normalizeCustomer = (customer) => ({
  companyName: customer?.companyName ?? "",
  address: customer?.address ?? "",
  contactPerson: customer?.contactPerson ?? "",
  phone: customer?.phone ?? "",
  gstNumber: customer?.gstNumber ?? "",
  returnable: customer?.returnable ?? false,
});

const normalizeFormData = (raw) => {
  const base = createEmptyFormData();
  const source = raw || {};

  return {
    ...base,
    ...source,

    dcNumber: source.dcNumber ?? "",
    dcDate: source.dcDate ?? base.dcDate,
    poNumber: source.poNumber ?? "",
    poDate: source.poDate ?? "",
    billNumber: source.billNumber ?? "",
    billDate: source.billDate ?? "",
    deliveryAt: source.deliveryAt ?? "",
    companyAddressId: source.companyAddressId ?? "unit1",

    customer: normalizeCustomer(source.customer),

    items:
      Array.isArray(source.items) && source.items.length
        ? source.items
        : base.items,

    columns:
      Array.isArray(source.columns) && source.columns.length
        ? source.columns
        : base.columns,

    // Strict boolean: documents without this property stay in manual mode.
    includeDigitalSignature: source.includeDigitalSignature === true,

    amountInWords: source.amountInWords ?? "",
    preparedBy: source.preparedBy ?? "",
  };
};

/* ========================================================================
   BACKEND <-> FRONTEND MAPPING
   ======================================================================== */

const customerToPayload = (customer) => ({
  company_name: customer?.companyName?.trim() || "",
  address: customer?.address?.trim() || "",
  contact_person: customer?.contactPerson?.trim() || "",
  phone: customer?.phone?.trim() || "",
  gst_number: customer?.gstNumber?.trim() || "",
});

const backendToCustomer = (customer) => ({
  companyName: customer?.company_name || "",
  address: customer?.address || "",
  contactPerson: customer?.contact_person || "",
  phone: customer?.phone || "",
  gstNumber: customer?.gst_number || "",
  returnable: false,
});

const customersAreEqual = (a, b) => {
  if (!a || !b) return false;
  const keys = [
    "companyName",
    "address",
    "contactPerson",
    "phone",
    "gstNumber",
  ];
  return keys.every(
    (k) => String(a[k] || "").trim() === String(b[k] || "").trim(),
  );
};

/* ========================================================================
   COLUMN MANAGER (modal)
   Works on a draft copy; nothing changes until Apply is pressed.
   ======================================================================== */

function ColumnManager({ open, columns, items, maxColumns, onApply, onClose }) {
  const [draft, setDraft] = useState([]);
  const [newLabel, setNewLabel] = useState("");
  const [newType, setNewType] = useState("text");
  const [message, setMessage] = useState("");
  const [dragIndex, setDragIndex] = useState(null);
  const dialogRef = useRef(null);

  useEffect(() => {
    if (!open) return;
    setDraft(columns.map((c) => ({ ...c })));
    setNewLabel("");
    setNewType("text");
    setMessage("");
    setDragIndex(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (!open) return undefined;
    if (dialogRef.current) dialogRef.current.focus();
    const onKey = (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  const atLimit = draft.length >= maxColumns;
  const totalWidth = draft.reduce((sum, c) => sum + (Number(c.width) || 0), 0);

  const updateDraft = (id, patch) => {
    setMessage("");
    setDraft((current) =>
      current.map((c) => (c.id === id ? { ...c, ...patch } : c)),
    );
  };

  const moveTo = (from, to) => {
    if (from === to || from < 1 || to < 1) return; // Sl. No. stays first
    if (to >= draft.length) return;
    setDraft((current) => {
      const next = [...current];
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved);
      return next.map((c, i) => ({ ...c, order: i }));
    });
  };

  const addColumn = () => {
    const label = newLabel.replace(/\s+/g, " ").trim();
    if (draft.length >= maxColumns) {
      setMessage(columnLimitMessage(maxColumns));
      return;
    }
    if (!label) {
      setMessage("Enter a heading for the new column.");
      return;
    }
    if (label.length > MAX_COLUMN_LABEL_LENGTH) {
      setMessage(`Headings can be at most ${MAX_COLUMN_LABEL_LENGTH} characters.`);
      return;
    }
    if (draft.some((c) => c.label.trim().toLowerCase() === label.toLowerCase())) {
      setMessage(`A column headed "${label}" already exists.`);
      return;
    }
    const key = generateCustomColumnKey(new Set(draft.map((c) => c.key)));
    const column = {
      id: `col_${key.slice(7)}`,
      key,
      label,
      type: newType,
      width: 12,
      minWidth: MIN_COLUMN_WIDTH,
      align: defaultAlignForType(newType),
      required: false,
      locked: false,
      fixedPosition: false,
      custom: true,
      order: draft.length,
    };
    setDraft((current) => normalizeColumnWidths([...current, column]));
    setNewLabel("");
    setMessage("");
  };

  const deleteColumn = (column) => {
    if (column.required) return;
    const rows = countRowsWithData(column, items);
    if (rows > 0) {
      const ok = window.confirm(
        `The column "${column.label}" contains data in ${rows} row${
          rows === 1 ? "" : "s"
        }. Applying this change will permanently remove that data.\n\nDelete this column?`,
      );
      if (!ok) return;
    }
    setMessage("");
    setDraft((current) =>
      normalizeColumnWidths(current.filter((c) => c.id !== column.id)),
    );
  };

  const resetToDefaults = () => {
    const defaults = createDefaultColumns();
    const defaultIds = new Set(defaults.map((c) => c.id));
    const losing = draft.filter((c) => !defaultIds.has(c.id));
    const rows = losing.reduce((sum, c) => sum + countRowsWithData(c, items), 0);
    if (
      rows > 0 &&
      !window.confirm(
        "Resetting removes the custom columns, and the values entered in them will be permanently removed once you apply. Reset to the default columns?",
      )
    ) {
      return;
    }
    setMessage("");
    setDraft(defaults);
  };

  const apply = () => {
    const seen = new Set();
    const cleaned = [];
    for (let i = 0; i < draft.length; i += 1) {
      const column = draft[i];
      const label = String(column.label ?? "").replace(/\s+/g, " ").trim();
      if (!label) {
        setMessage("Every column needs a heading.");
        return;
      }
      if (label.length > MAX_COLUMN_LABEL_LENGTH) {
        setMessage(`Headings can be at most ${MAX_COLUMN_LABEL_LENGTH} characters.`);
        return;
      }
      const lowered = label.toLowerCase();
      if (seen.has(lowered)) {
        setMessage(`Two columns share the heading "${label}". Headings must be unique.`);
        return;
      }
      seen.add(lowered);

      const width = Number(column.width);
      const min = minWidthOfColumn(column);
      if (!Number.isFinite(width) || width < min || width > MAX_COLUMN_WIDTH) {
        setMessage(
          `The width of "${label}" must be between ${min}% and ${MAX_COLUMN_WIDTH}%.`,
        );
        return;
      }
      cleaned.push({ ...column, label, width, order: i });
    }

    if (cleaned.length > maxColumns) {
      setMessage(columnOverLimitMessage(cleaned.length, maxColumns));
      return;
    }

    onApply(normalizeColumnWidths(cleaned));
  };

  return (
    <div className="cm-overlay">
      <div
        className="cm-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="cm-title"
        tabIndex={-1}
        ref={dialogRef}
      >
        <div className="cm-header">
          <h3 id="cm-title">Manage Columns</h3>
          <button
            type="button"
            className="cm-close"
            onClick={onClose}
            aria-label="Close without applying"
          >
            ×
          </button>
        </div>

        <div className="cm-body">
          <p className="cm-counter" aria-live="polite">
            <strong>
              Columns used: {draft.length} / {maxColumns}
            </strong>
            <span>
              {" "}
              — Sl. No. is included; the Actions column is never printed.
            </span>
          </p>

          <div className="cm-grid cm-grid-head" aria-hidden="true">
            <span />
            <span>Heading</span>
            <span>Type</span>
            <span>Width %</span>
            <span>Align</span>
            <span>Order</span>
            <span />
          </div>

          <ol className="cm-list">
            {draft.map((column, index) => (
              <li
                key={column.id}
                className={`cm-row cm-grid${
                  dragIndex === index ? " is-dragging" : ""
                }`}
                onDragOver={(event) => {
                  if (dragIndex !== null && index > 0) event.preventDefault();
                }}
                onDrop={(event) => {
                  event.preventDefault();
                  if (dragIndex !== null) moveTo(dragIndex, index);
                  setDragIndex(null);
                }}
              >
                <span
                  className={`cm-handle${column.fixedPosition ? " is-fixed" : ""}`}
                  draggable={!column.fixedPosition}
                  title={
                    column.fixedPosition
                      ? "The serial number column always stays first"
                      : "Drag to reorder (or use the arrow buttons)"
                  }
                  aria-hidden="true"
                  onDragStart={(event) => {
                    setDragIndex(index);
                    event.dataTransfer.effectAllowed = "move";
                    event.dataTransfer.setData("text/plain", column.id);
                    const row = event.currentTarget.closest("li");
                    if (row && event.dataTransfer.setDragImage) {
                      event.dataTransfer.setDragImage(row, 16, 16);
                    }
                  }}
                  onDragEnd={() => setDragIndex(null)}
                >
                  {column.fixedPosition ? "▪" : "⋮⋮"}
                </span>

                <div className="cm-cell">
                  <input
                    type="text"
                    className="form-input"
                    value={column.label}
                    maxLength={MAX_COLUMN_LABEL_LENGTH}
                    aria-label={`Heading for column ${index + 1}`}
                    onChange={(e) => updateDraft(column.id, { label: e.target.value })}
                  />
                  {column.required && (
                    <span className="cm-badge" title="Needed for calculations or validation">
                      Required
                    </span>
                  )}
                </div>

                <div className="cm-cell">
                  {column.custom ? (
                    <select
                      className="form-input"
                      value={column.type}
                      aria-label={`Data type for ${column.label}`}
                      onChange={(e) =>
                        updateDraft(column.id, {
                          type: e.target.value,
                          align: defaultAlignForType(e.target.value),
                        })
                      }
                    >
                      {COLUMN_TYPES.map((t) => (
                        <option key={t.value} value={t.value}>
                          {t.label}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <span className="cm-static" title="Fixed for this column">
                      {COLUMN_TYPE_LABELS[column.type] || column.type}
                    </span>
                  )}
                </div>

                <div className="cm-cell">
                  <input
                    type="number"
                    className="form-input"
                    min={minWidthOfColumn(column)}
                    max={MAX_COLUMN_WIDTH}
                    step="0.5"
                    value={column.width}
                    aria-label={`Width percent for ${column.label}`}
                    onChange={(e) => updateDraft(column.id, { width: e.target.value })}
                  />
                </div>

                <div className="cm-cell">
                  <select
                    className="form-input"
                    value={column.align}
                    aria-label={`Text alignment for ${column.label}`}
                    onChange={(e) => updateDraft(column.id, { align: e.target.value })}
                  >
                    {COLUMN_ALIGNMENTS.map((a) => (
                      <option key={a} value={a}>
                        {a.charAt(0).toUpperCase() + a.slice(1)}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="cm-cell cm-move">
                  <button
                    type="button"
                    className="btn btn-outline btn-sm"
                    onClick={() => moveTo(index, index - 1)}
                    disabled={column.fixedPosition || index <= 1}
                    aria-label={`Move ${column.label} up`}
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    className="btn btn-outline btn-sm"
                    onClick={() => moveTo(index, index + 1)}
                    disabled={column.fixedPosition || index >= draft.length - 1}
                    aria-label={`Move ${column.label} down`}
                  >
                    ↓
                  </button>
                </div>

                <div className="cm-cell">
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    onClick={() => deleteColumn(column)}
                    disabled={column.required}
                    title={
                      column.required
                        ? "Required for calculations — cannot be deleted"
                        : `Delete ${column.label}`
                    }
                  >
                    Delete
                  </button>
                </div>
              </li>
            ))}
          </ol>

          <p
            className={`cm-total${Math.abs(totalWidth - 100) > 0.01 ? " is-off" : ""}`}
          >
            Total width: {Math.round(totalWidth * 100) / 100}%
            {Math.abs(totalWidth - 100) > 0.01 &&
              " — will be scaled to 100% of the printable width when applied."}
          </p>

          <div className="cm-add">
            <h4>Add custom column</h4>
            <div className="cm-add-row">
              <input
                type="text"
                className="form-input"
                list="cm-column-suggestions"
                placeholder="Heading, e.g. Drawing Number"
                value={newLabel}
                maxLength={MAX_COLUMN_LABEL_LENGTH}
                disabled={atLimit}
                aria-label="New column heading"
                onChange={(e) => {
                  setNewLabel(e.target.value);
                  setMessage("");
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    addColumn();
                  }
                }}
              />
              <datalist id="cm-column-suggestions">
                {COLUMN_SUGGESTIONS.map((s) => (
                  <option key={s} value={s} />
                ))}
              </datalist>
              <select
                className="form-input"
                value={newType}
                disabled={atLimit}
                aria-label="New column data type"
                onChange={(e) => setNewType(e.target.value)}
              >
                {COLUMN_TYPES.map((t) => (
                  <option key={t.value} value={t.value}>
                    {t.label}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={addColumn}
                disabled={atLimit}
              >
                + Add column
              </button>
            </div>
            {atLimit && (
              <p className="cm-limit" role="status">
                {columnLimitMessage(maxColumns)}
              </p>
            )}
          </div>

          {message && (
            <p className="cm-error" role="alert">
              {message}
            </p>
          )}
        </div>

        <div className="cm-footer">
          <button type="button" className="btn btn-outline" onClick={resetToDefaults}>
            Reset to default
          </button>
          <span className="cm-spacer" />
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn btn-primary" onClick={apply}>
            Apply
          </button>
        </div>
      </div>
    </div>
  );
}

/* ========================================================================
   SIGNATURE PREFERENCE (SESSION ONLY)
   The backend has no field for this, so it is NOT saved to the database and
   is never sent in the save payload. It is only remembered for this browser
   tab session (sessionStorage), keyed by DC number, so it survives the trip
   to the preview page and back.
   ======================================================================== */

const SIGNATURE_SESSION_PREFIX = "dc-include-digital-signature:";

function readSignatureSession(dcNumber) {
  try {
    return (
      !!dcNumber &&
      window.sessionStorage.getItem(SIGNATURE_SESSION_PREFIX + dcNumber) === "1"
    );
  } catch {
    return false;
  }
}

function writeSignatureSession(dcNumber, enabled) {
  if (!dcNumber) return;
  try {
    if (enabled) {
      window.sessionStorage.setItem(SIGNATURE_SESSION_PREFIX + dcNumber, "1");
    } else {
      window.sessionStorage.removeItem(SIGNATURE_SESSION_PREFIX + dcNumber);
    }
  } catch {
    /* storage unavailable: the option simply is not remembered */
  }
}

/* ========================================================================
   COMPONENT
   ======================================================================== */

export default function DeliveryChallanForm() {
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

  const [data, setData] = useState(() =>
    normalizeFormData(createEmptyFormData()),
  );

  const [errors, setErrors] = useState({});

  // Column manager
  const [columnManagerOpen, setColumnManagerOpen] = useState(false);
  const [columnWarning, setColumnWarning] = useState("");

  // Restore the session-only signature choice once per DC number.
  const signatureRestoredFor = useRef("");
  useEffect(() => {
    if (!data.dcNumber || signatureRestoredFor.current === data.dcNumber) return;
    signatureRestoredFor.current = data.dcNumber;
    if (readSignatureSession(data.dcNumber)) {
      setData((d) =>
        d.includeDigitalSignature ? d : { ...d, includeDigitalSignature: true },
      );
    }
  }, [data.dcNumber]);

  // Flag: user manually edited amountInWords? Then stop auto-syncing.
  const [amountInWordsManual, setAmountInWordsManual] = useState(false);

  // Customers
  const [customers, setCustomers] = useState([]);
  const [customersLoading, setCustomersLoading] = useState(false);
  const [customersError, setCustomersError] = useState("");
  const [selectedCustomerId, setSelectedCustomerId] = useState("");
  const [originalCustomer, setOriginalCustomer] = useState(null);

  // Customer action
  const [customerAction, setCustomerAction] = useState(null);
  const [customerActionError, setCustomerActionError] = useState("");

  // DC number + submit
  const [dcNumberLoading, setDcNumberLoading] = useState(false);
  const [dcNumberError, setDcNumberError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState("");

  /* ============================================================
     BACK NAVIGATION
     ------------------------------------------------------------
     Menu -> Report -> View -> Form: Back returns to the report.
     If the report page passes `returnTo` (and optionally
     `returnState`) in the router state, we go exactly there so the
     report context/filters are preserved. Otherwise we fall back to
     the previous history entry (the report page when opened via View),
     and finally the Accounts menu if there is no in-app history.
     ============================================================ */
  const handleBack = useCallback(() => {
    const returnTo = location.state?.returnTo;
    if (returnTo) {
      navigate(returnTo, { state: location.state?.returnState });
      return;
    }
    // In-app history entry exists (report page / menu page) -> go back to it.
    if (window.history.state?.idx > 0) {
      navigate(-1);
      return;
    }
    // Form opened directly in a fresh tab: don't leave the app.
    navigate("/accounts");
  }, [navigate, location.state]);

  /* ============================================================
     LOAD CUSTOMERS
     ============================================================ */
  const loadCustomers = useCallback(async () => {
    if (!accessToken) return [];

    try {
      setCustomersLoading(true);
      setCustomersError("");

      const response = await api.get(DC_CUSTOMERS_ENDPOINT, {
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
      console.error("Failed to load delivery challan customers:", error);
      setCustomers([]);
      setCustomersError(GENERIC_ERROR);
      return [];
    } finally {
      setCustomersLoading(false);
    }
  }, [accessToken]);

  /* ============================================================
     LOAD DC NUMBER
     ============================================================ */
  const loadDcNumber = useCallback(async () => {
    if (!accessToken) return;

    try {
      setDcNumberLoading(true);
      setDcNumberError("");

      const response = await api.get(DC_NEXT_NUMBER_ENDPOINT, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });

      const responseData = response.data;

      if (!responseData?.success || !responseData?.dc_number) {
        throw new Error("bad response");
      }

      const dcNumber = responseData.dc_number;
      const serverData = responseData.data;

      if (serverData) {
        const columnResult = serverData.column_config
          ? parseSavedColumns(serverData.column_config)
          : null;
        if (columnResult) setColumnWarning(columnResult.error);

        setData((previous) =>
          normalizeFormData({
            ...previous,
            dcNumber,
            dcDate: serverData.dc_date || previous.dcDate,
            poNumber: serverData.po_number ?? previous.poNumber,
            poDate: serverData.po_date ?? previous.poDate,
            billNumber: serverData.bill_number ?? previous.billNumber,
            billDate: serverData.bill_date ?? previous.billDate,
            deliveryAt: serverData.delivery_at ?? previous.deliveryAt,
            companyAddressId:
              serverData.company_address_id ?? previous.companyAddressId,
            amountInWords: serverData.amount_in_words ?? previous.amountInWords,
            preparedBy: serverData.prepared_by ?? previous.preparedBy,
            items: Array.isArray(serverData.items)
              ? serverData.items.map(normalizeLoadedItem)
              : previous.items,
            columns: columnResult ? columnResult.columns : previous.columns,
            customer: serverData.customer
              ? {
                  ...backendToCustomer(serverData.customer),
                  returnable:
                    serverData.returnable ??
                    previous.customer?.returnable ??
                    false,
                }
              : previous.customer,
          }),
        );

        if (serverData.customer) {
          const customerFromServer = backendToCustomer(serverData.customer);
          setSelectedCustomerId(String(serverData.customer.id || ""));
          setOriginalCustomer(customerFromServer);
        }
      } else {
        setData((previous) =>
          normalizeFormData({
            ...previous,
            dcNumber,
          }),
        );
      }
    } catch (error) {
      console.error("Failed to load delivery challan data:", error);
      setDcNumberError(GENERIC_ERROR);
    } finally {
      setDcNumberLoading(false);
    }
  }, [accessToken]);

  /* ============================================================
     LOAD SAVED DC DETAILS (ACCOUNTS REPORTS)
     ============================================================ */
  const loadExistingDc = useCallback(
    async (dcNumber) => {
      if (!accessToken || !dcNumber) return;

      try {
        setDcNumberLoading(true);
        setDcNumberError("");

        const response = await api.get(
          `${DC_DETAIL_ENDPOINT}${encodeURIComponent(dcNumber)}/`,
          {
            headers: { Authorization: `Bearer ${accessToken}` },
          },
        );

        const responseData = response.data;
        const dc = responseData?.data ?? responseData;

        if (responseData?.success === false || !dc?.dc_number) {
          throw new Error(
            responseData?.message || "Delivery challan not found.",
          );
        }

        const customer = dc.customer || {};
        const customerFromServer = backendToCustomer(customer);

        // Older challans have no column_config: parseSavedColumns() returns
        // the default five columns without any warning in that case.
        const columnResult = parseSavedColumns(dc.column_config);
        setColumnWarning(columnResult.error);

        const loadedItems =
          Array.isArray(dc.items) && dc.items.length
            ? dc.items.map(normalizeLoadedItem)
            : [createEmptyItem()];

        setData((previous) =>
          normalizeFormData({
            ...previous,
            dcNumber: dc.dc_number || dcNumber,
            dcDate: dc.dc_date || "",
            poNumber: dc.po_number ?? "",
            poDate: dc.po_date || "",
            billNumber: dc.bill_number ?? "",
            billDate: dc.bill_date || "",
            deliveryAt: dc.delivery_at ?? "",
            companyAddressId: dc.company_address_id ?? "unit1",
            customer: {
              ...customerFromServer,
              returnable: dc.returnable ?? false,
            },
            items: loadedItems,
            amountInWords: dc.amount_in_words ?? "",
            preparedBy: dc.prepared_by ?? "",
            status: dc.status,
            columns: columnResult.columns,
          }),
        );

        setSelectedCustomerId(String(customer.id ?? ""));
        setOriginalCustomer(customerFromServer);
        setAmountInWordsManual(!!dc.amount_in_words);
        setNumberChoice("existing");
      } catch (error) {
        console.error("Failed to load existing delivery challan:", error);
        setDcNumberError(error?.response?.data?.message || GENERIC_ERROR);
      } finally {
        setDcNumberLoading(false);
      }
    },
    [accessToken],
  );

  /* ============================================================
     REPORT-VIEW: NUMBER CHOICE HANDLERS
     ============================================================ */
  const handleUseExistingNumber = useCallback(async () => {
    setNumberChoice("existing");
    await loadExistingDc(reportNumber);
  }, [loadExistingDc, reportNumber]);

  const handleUseNewNumber = useCallback(async () => {
    setNumberChoice("new");
    setSelectedCustomerId("");
    setOriginalCustomer(null);
    setAmountInWordsManual(false);
    setColumnWarning("");
    setData(normalizeFormData(createEmptyFormData()));
    if (accessToken) {
      await loadDcNumber();
    }
  }, [accessToken, loadDcNumber]);

  /* ============================================================
     BOOTSTRAP
     ============================================================ */
  useEffect(() => {
    if (!accessToken) return;
    loadCustomers();

    const cameFromReportWithNumber = reportMode === "view" && !!reportNumber;

    if (cameFromReportWithNumber) {
      loadExistingDc(reportNumber);
    } else {
      loadDcNumber();
    }
  }, [
    accessToken,
    loadCustomers,
    loadDcNumber,
    loadExistingDc,
    reportMode,
    reportNumber,
  ]);

  /* ============================================================
     SYNC DROPDOWN AFTER CUSTOMERS LOAD
     ============================================================ */
  useEffect(() => {
    if (!customers.length) return;

    const companyName = data.customer?.companyName?.trim() || "";
    if (!companyName) return;

    const customer = customers.find(
      (item) =>
        String(item.company_name || "")
          .trim()
          .toLowerCase() === companyName.toLowerCase(),
    );

    if (customer) {
      setSelectedCustomerId(String(customer.id));
      setOriginalCustomer((prev) =>
        prev ? prev : backendToCustomer(customer),
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [customers]);

  /* ============================================================
     BASIC SETTERS
     ============================================================ */
  const set = (key, value) => setData((d) => ({ ...d, [key]: value }));

  const handleSignatureToggle = (checked) => {
    set("includeDigitalSignature", checked);
    writeSignatureSession(data.dcNumber, checked);
  };

  const updateCustomerField = (field, value) =>
    setData((d) => ({
      ...d,
      customer: { ...d.customer, [field]: value },
    }));

  const updateItem = (id, field, value) =>
    setData((d) => ({
      ...d,
      items: d.items.map((item) =>
        item.id === id ? { ...item, [field]: value } : item,
      ),
    }));

  // Writes a value through the column schema (built-in field or custom bag).
  const updateItemColumn = (id, column, value) =>
    setData((d) => ({
      ...d,
      items: d.items.map((item) =>
        item.id === id ? setItemValue(item, column, value) : item,
      ),
    }));

  const addRow = () =>
    setData((d) => ({ ...d, items: [...d.items, createEmptyItem()] }));

  const duplicateRow = (id) =>
    setData((d) => {
      const index = d.items.findIndex((item) => item.id === id);
      if (index === -1) return d;
      const clone = {
        ...d.items[index],
        id: generateItemId(),
        custom: { ...(d.items[index].custom || {}) },
      };
      const items = [...d.items];
      items.splice(index + 1, 0, clone);
      return { ...d, items };
    });

  const deleteRow = (id) =>
    setData((d) => {
      if (d.items.length <= 1) return d;
      return { ...d, items: d.items.filter((item) => item.id !== id) };
    });

  /* ============================================================
     AMOUNT CALCULATION
     ============================================================ */
  const dcSubtotal = useMemo(() => {
    return data.items.reduce((total, item) => {
      const qty = Number(item.quantity) || 0;
      const rate = Number(item.rate) || 0;
      return total + qty * rate;
    }, 0);
  }, [data.items]);

  /* ============================================================
     AUTO-SYNC AMOUNT IN WORDS
     ============================================================ */
  useEffect(() => {
    if (amountInWordsManual) return;

    const words = dcSubtotal > 0 ? amountToWords(dcSubtotal) : "";

    setData((prev) => {
      if (prev.amountInWords === words) return prev;
      return { ...prev, amountInWords: words };
    });
  }, [dcSubtotal, amountInWordsManual]);

  const handleAmountInWordsChange = (value) => {
    setAmountInWordsManual(true);
    set("amountInWords", value);
  };

  const handleRegenerateAmountInWords = () => {
    setAmountInWordsManual(false);
    const words = dcSubtotal > 0 ? amountToWords(dcSubtotal) : "";
    set("amountInWords", words);
  };

  /* ============================================================
     DERIVED — CUSTOMER
     ============================================================ */
  const matchedCustomer = useMemo(() => {
    const name = data.customer?.companyName?.trim().toLowerCase() || "";
    if (!name) return null;
    return (
      customers.find(
        (c) =>
          String(c.company_name || "")
            .trim()
            .toLowerCase() === name,
      ) || null
    );
  }, [customers, data.customer?.companyName]);

  const customerIsModified = useMemo(() => {
    if (!originalCustomer) return false;
    return !customersAreEqual(data.customer, originalCustomer);
  }, [originalCustomer, data.customer]);

  const availableAction = useMemo(() => {
    const hasName = !!data.customer?.companyName?.trim();

    if (selectedCustomerId && originalCustomer && customerIsModified) {
      return "update";
    }

    if (!matchedCustomer && hasName) {
      return "create";
    }

    return null;
  }, [
    selectedCustomerId,
    originalCustomer,
    customerIsModified,
    matchedCustomer,
    data.customer?.companyName,
  ]);

  /* ============================================================
     CUSTOMER SELECTION
     ============================================================ */
  const handleCustomerChange = useCallback(
    (customerId) => {
      setSelectedCustomerId(customerId);
      setCustomerActionError("");

      if (!customerId) {
        setOriginalCustomer(null);
        setData((previous) =>
          normalizeFormData({
            ...previous,
            customer: { ...EMPTY_CUSTOMER },
          }),
        );

        setErrors((previous) => {
          const next = { ...previous };
          delete next.customerCompany;
          return next;
        });
        return;
      }

      const customer = customers.find(
        (item) => String(item.id) === String(customerId),
      );
      if (!customer) return;

      const customerFromList = {
        ...backendToCustomer(customer),
        returnable: data.customer?.returnable ?? false,
      };

      setOriginalCustomer(customerFromList);

      setData((previous) =>
        normalizeFormData({
          ...previous,
          customer: customerFromList,
        }),
      );

      setErrors((previous) => {
        const next = { ...previous };
        delete next.customerCompany;
        return next;
      });
    },
    [customers, data.customer?.returnable],
  );

  /* ============================================================
     CREATE CUSTOMER
     ============================================================ */
  const handleCreateCustomer = useCallback(async () => {
    if (!accessToken) {
      setCustomerActionError("Your session has expired. Please login again.");
      return;
    }

    const customer = data.customer || {};
    const companyName = customer.companyName?.trim() || "";

    if (!companyName) {
      setCustomerActionError("Enter the customer/company name first.");
      return;
    }

    const alreadyExists = customers.some(
      (c) =>
        String(c.company_name || "")
          .trim()
          .toLowerCase() === companyName.toLowerCase(),
    );

    if (alreadyExists) {
      setCustomerActionError(
        "This customer already exists. Please select it from the dropdown.",
      );
      return;
    }

    try {
      setCustomerAction("create");
      setCustomerActionError("");

      const response = await api.post(
        DC_CUSTOMERS_ENDPOINT,
        customerToPayload(customer),
        { headers: { Authorization: `Bearer ${accessToken}` } },
      );

      const responseData = response.data;

      if (!responseData?.success || !responseData?.data) {
        throw new Error("bad response");
      }

      const newCustomer = responseData.data;

      setCustomers((previous) => [...previous, newCustomer]);
      setSelectedCustomerId(String(newCustomer.id));

      const customerFromServer = {
        ...backendToCustomer(newCustomer),
        returnable: data.customer?.returnable ?? false,
      };
      setOriginalCustomer(customerFromServer);

      setData((previous) =>
        normalizeFormData({
          ...previous,
          customer: customerFromServer,
        }),
      );
    } catch (error) {
      console.error("Failed to create delivery challan customer:", error);
      setCustomerActionError(GENERIC_ERROR);
    } finally {
      setCustomerAction(null);
    }
  }, [accessToken, customers, data.customer]);

  /* ============================================================
     UPDATE CUSTOMER
     ============================================================ */
  const handleUpdateCustomer = useCallback(async () => {
    if (!accessToken) {
      setCustomerActionError("Your session has expired. Please login again.");
      return;
    }

    if (!selectedCustomerId) {
      setCustomerActionError("Select a customer before updating.");
      return;
    }

    const customer = data.customer || {};
    const companyName = customer.companyName?.trim() || "";

    if (!companyName) {
      setCustomerActionError("Customer company name is required.");
      return;
    }

    const nameClash = customers.some(
      (c) =>
        String(c.id) !== String(selectedCustomerId) &&
        String(c.company_name || "")
          .trim()
          .toLowerCase() === companyName.toLowerCase(),
    );

    if (nameClash) {
      setCustomerActionError(
        "Another customer already uses that company name.",
      );
      return;
    }

    try {
      setCustomerAction("update");
      setCustomerActionError("");

      const response = await api.patch(
        `${DC_CUSTOMERS_ENDPOINT}${selectedCustomerId}/`,
        customerToPayload(customer),
        { headers: { Authorization: `Bearer ${accessToken}` } },
      );

      const responseData = response.data;

      if (!responseData?.success || !responseData?.data) {
        throw new Error("bad response");
      }

      const updatedCustomer = responseData.data;

      setCustomers((previous) =>
        previous.map((c) =>
          String(c.id) === String(updatedCustomer.id) ? updatedCustomer : c,
        ),
      );

      const customerFromServer = {
        ...backendToCustomer(updatedCustomer),
        returnable: data.customer?.returnable ?? false,
      };
      setOriginalCustomer(customerFromServer);

      setData((previous) =>
        normalizeFormData({
          ...previous,
          customer: customerFromServer,
        }),
      );
    } catch (error) {
      console.error("Failed to update delivery challan customer:", error);
      setCustomerActionError(GENERIC_ERROR);
    } finally {
      setCustomerAction(null);
    }
  }, [accessToken, customers, data.customer, selectedCustomerId]);

  /* ============================================================
     RESET CUSTOMER
     ============================================================ */
  const handleResetCustomer = useCallback(() => {
    if (!originalCustomer) return;
    setCustomerActionError("");
    setData((previous) =>
      normalizeFormData({
        ...previous,
        customer: {
          ...originalCustomer,
          returnable: previous.customer?.returnable ?? false,
        },
      }),
    );
  }, [originalCustomer]);

  /* ============================================================
     VALIDATION
     ============================================================ */
  const validate = () => {
    const next = {};

    if (!data.dcNumber?.trim()) {
      next.dcNumber = "Delivery challan number is still loading.";
    }

    if (!data.dcDate) {
      next.dcDate = "Delivery Challan Date is required";
    }

    const customerName = data.customer?.companyName?.trim() || "";
    if (!customerName) {
      next.customerCompany = "Customer company name is required";
    }

    const hasItem = data.items.some((it) => it.description?.trim());
    if (!hasItem) {
      next.items = "Add at least one item with a description";
    }

    // Column limit / schema validation (never silently drops columns).
    const columnCheck = sanitizeColumns(data.columns, MAX_PRINTABLE_COLUMNS);
    if (columnCheck.error) {
      next.columns = columnCheck.error;
    }

    setErrors(next);
    return Object.keys(next).length === 0;
  };

  /* ============================================================
     CLEAR (KEEP DC NUMBER, ADDRESS & CUSTOMER)
     ============================================================ */
  const clearAllKeepDetails = () => {
    if (
      !window.confirm(
        "Clear all entered details? DC number, company address and customer details will be kept.",
      )
    )
      return;

    const cleared = normalizeFormData({
      ...data, // keeps dcNumber, companyAddressId, customer (and status)
      dcDate: "",
      poNumber: "",
      poDate: "",
      billNumber: "",
      billDate: "",
      deliveryAt: "",
      items: [createEmptyItem()],
      includeDigitalSignature: false,
      amountInWords: "",
      preparedBy: "",
    });

    setData(cleared);
    writeSignatureSession(data.dcNumber, false);

    // Reset only UI state tied to the cleared fields.
    setErrors({});
    setSubmitError("");
    setAmountInWordsManual(false);

    // NOT touched: selectedCustomerId, originalCustomer, numberChoice,
    // dcNumberError, customer action state, and no DC number reload.
  };

  /* ============================================================
     SAVE DC TO BACKEND
     ============================================================ */
  const saveDcToBackend = async () => {
    if (!accessToken) {
      setSubmitError("Your session has expired. Please login again.");
      return null;
    }

    const customerName = data.customer?.companyName?.trim() || "";

    const payload = {
      dc_number: data.dcNumber,
      dc_date: data.dcDate,
      customer: customerName,

      po_number: data.poNumber || "",
      po_date: data.poDate || null,

      bill_number: data.billNumber || "",
      bill_date: data.billDate || null,

      delivery_at: data.deliveryAt || "",
      company_address_id: data.companyAddressId || "unit1",
      returnable: !!data.customer?.returnable,

      items: SEND_COLUMN_CONFIG_TO_BACKEND
        ? data.items || []
        : // eslint-disable-next-line no-unused-vars
          (data.items || []).map(({ custom, ...rest }) => rest),
      ...(SEND_COLUMN_CONFIG_TO_BACKEND
        ? { column_config: columnsToPayload(data.columns) }
        : {}),

      amount_in_words: data.amountInWords || "",
      prepared_by: data.preparedBy || "",

      // Keep whatever status an existing challan already has.
      ...(numberChoice === "existing" && data.status
        ? { status: data.status }
        : {}),
    };

    try {
      setSubmitting(true);
      setSubmitError("");

      const response = await api.post(DC_SAVE_ENDPOINT, payload, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });

      if (!response.data?.success) {
        throw new Error("bad response");
      }

      const savedDc = response.data?.data;

      if (!savedDc) {
        throw new Error("bad response");
      }

      return savedDc;
    } catch (error) {
      console.error("Delivery challan creation failed:", error);
      setSubmitError(GENERIC_ERROR);
      return null;
    } finally {
      setSubmitting(false);
    }
  };

  /* ============================================================
     GO TO PREVIEW
     ============================================================ */
  const goToPreview = async () => {
    if (submitting) return;
    setSubmitError("");

    if (!validate()) return;

    const savedDc = await saveDcToBackend();
    if (!savedDc) return;

    const previewData = normalizeFormData({
      ...data,
      dcNumber: savedDc.dc_number || data.dcNumber,
      dcDate: savedDc.dc_date || data.dcDate,
    });

    setData(previewData);

    // The print page receives the same column schema as the form.
    const dataParam = encodeURIComponent(
      JSON.stringify({ ...previewData, maxColumns: MAX_PRINTABLE_COLUMNS }),
    );
    window.location.href = `/DeliveryChallanPrint.html?data=${dataParam}`;
  };

    /* ============================================================
     COLUMN MANAGER HANDLERS
     ============================================================ */
  const closeColumnManager = useCallback(() => setColumnManagerOpen(false), []);

  const handleApplyColumns = (nextColumns) => {
    setData((d) => {
      const nextIds = new Set(nextColumns.map((c) => c.id));
      const removed = d.columns.filter((c) => !nextIds.has(c.id));
      // Values of removed columns are cleared (the user confirmed this when
      // deleting a column that held data).
      const items = d.items.map((item) =>
        removed.reduce((current, column) => clearItemValue(current, column), item),
      );
      return { ...d, columns: nextColumns, items };
    });
    setColumnWarning("");
    setErrors((previous) => {
      const next = { ...previous };
      delete next.columns;
      return next;
    });
    setColumnManagerOpen(false);
  };

  /* Input control for one cell, chosen by the column's data type. */
  const renderItemCell = (column, item, index) => {
    if (column.type === "serial") return index + 1;

    const value = getItemValue(item, column);
    const common = {
      value,
      onChange: (e) => updateItemColumn(item.id, column, e.target.value),
      "aria-label": `${column.label}, row ${index + 1}`,
    };

    switch (column.type) {
      case "multiline":
        return <textarea className="form-textarea" rows={2} {...common} />;
      case "number":
        return (
          <input
            type="number"
            className="form-input"
            step={column.custom ? "1" : "any"}
            {...common}
          />
        );
      case "decimal":
        return <input type="number" className="form-input" step="any" {...common} />;
      case "date":
        return <input type="date" className="form-input" {...common} />;
      default:
        return <input type="text" className="form-input" {...common} />;
    }
  };

/* ============================================================
     SELECTED ADDRESS (for preview info)
     ============================================================ */
  const selectedAddress = useMemo(
    () =>
      COMPANY_ADDRESSES.find((a) => a.id === data.companyAddressId) ||
      COMPANY_ADDRESSES[0],
    [data.companyAddressId],
  );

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

          <h2>Delivery Challan</h2>

          {/* Spacer keeps the title centred between Back and the right edge */}
          <div className="form-header-actions" />
        </div>

        {/* TOP ACTIONS */}
        <div className="form-actions-top">
          <button
            type="button"
            className="btn btn-outline-danger"
            onClick={clearAllKeepDetails}
          >
            Clear
          </button>

          <button
            type="button"
            className="btn btn-primary top-preview-btn"
            onClick={goToPreview}
            disabled={submitting || dcNumberLoading || !data.dcNumber}
            style={{ marginLeft: "auto" }}
          >
            {submitting ? "Saving..." : "Preview & Print"}
          </button>
        </div>

        {/* ---------- NUMBER CHOICE BANNER ---------- */}
        {reportMode === "view" && reportNumber && numberChoice === null && (
          <div className="qt-alert">
            <div className="qt-alert__icon">?</div>
            <div className="qt-alert__content">
              <strong>
                This Delivery Challan already exists: {reportNumber}
              </strong>
              <span>
                Do you want to edit the existing challan (same number), or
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
              <strong>Editing existing challan {reportNumber}</strong>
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
                Creating a new challan: {data.dcNumber || "Loading..."}
              </strong>
              <span>
                A fresh number from the current sequence will be used.
              </span>
            </div>
          </div>
        )}

        {/* COLUMN CONFIGURATION WARNING */}
        {columnWarning && (
          <div className="qt-alert">
            <div className="qt-alert__icon">!</div>
            <div className="qt-alert__content">
              <strong>Column configuration</strong>
              <span>{columnWarning}</span>
            </div>
          </div>
        )}

        {/* VALIDATION ALERT */}
        {Object.keys(errors).length > 0 && (
          <div className="qt-alert">
            <div className="qt-alert__icon">!</div>
            <div className="qt-alert__content">
              <strong>Validation Required</strong>
              <span>
                Please fix the highlighted fields before previewing:{" "}
                {Object.values(errors).join(" · ")}
              </span>
            </div>
          </div>
        )}

        {/* API ERROR */}
        {(submitError || dcNumberError) && (
          <div className="qt-alert">
            <div className="qt-alert__icon">!</div>
            <div className="qt-alert__content">
              <strong>Delivery Challan API Error</strong>
              <span>{submitError || dcNumberError}</span>
            </div>

            {dcNumberError && !dcNumberLoading && (
              <button
                type="button"
                className="btn btn-secondary"
                onClick={loadDcNumber}
              >
                Retry
              </button>
            )}
          </div>
        )}

        {/* SECTION 1: DC DETAILS */}
        <section className="form-section">
          <h3 className="form-section-title">Delivery Challan Details</h3>

          <div className="form-grid form-grid-2">
            <div className="form-group">
              <label className="form-label">DC Number</label>
              <input
                type="text"
                className="form-input form-input-readonly"
                value={data.dcNumber || (dcNumberLoading ? "Loading..." : "")}
                readOnly
                disabled
                title="Auto-generated — cannot be edited"
              />
              {errors.dcNumber && (
                <span className="form-error-text">{errors.dcNumber}</span>
              )}
            </div>

            <div className="form-group">
              <label className="form-label">DC Date</label>
              <input
                type="date"
                className="form-input"
                value={data.dcDate}
                onChange={(e) => set("dcDate", e.target.value)}
              />
              {errors.dcDate && (
                <span className="form-error-text">{errors.dcDate}</span>
              )}
            </div>

            <div className="form-group">
              <label className="form-label">PO / LO / WO Number</label>
              <input
                type="text"
                className="form-input"
                value={data.poNumber}
                onChange={(e) => set("poNumber", e.target.value)}
              />
            </div>

            <div className="form-group">
              <label className="form-label">PO / LO / WO Date</label>
              <input
                type="date"
                className="form-input"
                value={data.poDate}
                onChange={(e) => set("poDate", e.target.value)}
              />
            </div>

            <div className="form-group">
              <label className="form-label">Bill Number</label>
              <input
                type="text"
                className="form-input"
                value={data.billNumber}
                onChange={(e) => set("billNumber", e.target.value)}
              />
            </div>

            <div className="form-group">
              <label className="form-label">Bill Date</label>
              <input
                type="date"
                className="form-input"
                value={data.billDate}
                onChange={(e) => set("billDate", e.target.value)}
              />
            </div>

            <div className="form-group">
              <label className="form-label">Delivery At</label>
              <input
                type="text"
                className="form-input"
                value={data.deliveryAt}
                onChange={(e) => set("deliveryAt", e.target.value)}
              />
            </div>

            <div className="form-group form-group-wide">
              <label className="form-label">Address</label>
              <select
                className="form-input"
                value={data.companyAddressId}
                onChange={(e) => set("companyAddressId", e.target.value)}
              >
                {COMPANY_ADDRESSES.map((address) => (
                  <option key={address.id} value={address.id}>
                    {address.label}: {address.address}
                  </option>
                ))}
              </select>
            </div>
          </div>
        </section>

        {/* SECTION 2: CUSTOMER DETAILS */}
        <section className="form-section">
          <h3 className="form-section-title">Customer Details</h3>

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
              {customers.length > 0 && (
                <div className="form-grid">
                  <div className="form-group form-group-wide">
                    <label className="form-label">
                      Select Existing Customer
                    </label>

                    <select
                      className="form-input"
                      value={selectedCustomerId}
                      onChange={(e) => handleCustomerChange(e.target.value)}
                    >
                      <option value="">Select Customer</option>

                      {customers.map((customer) => (
                        <option key={customer.id} value={customer.id}>
                          {customer.company_name}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              )}

              {customers.length === 0 && (
                <div className="qt-customer-empty">
                  No saved customers. You can enter customer details manually
                  below.
                </div>
              )}

              {/* CUSTOMER FORM */}
              <div className="form-grid">
                <div className="form-group">
                  <label className="form-label">Company Name *</label>
                  <input
                    type="text"
                    className="form-input"
                    value={data.customer.companyName}
                    onChange={(e) =>
                      updateCustomerField("companyName", e.target.value)
                    }
                    required
                  />
                  {errors.customerCompany && (
                    <span className="form-error-text">
                      {errors.customerCompany}
                    </span>
                  )}
                </div>

                <div className="form-group form-group-wide">
                  <label className="form-label">Address</label>
                  <textarea
                    className="form-textarea"
                    rows={2}
                    value={data.customer.address}
                    onChange={(e) =>
                      updateCustomerField("address", e.target.value)
                    }
                  />
                </div>

                <div className="form-group">
                  <label className="form-label">Contact Person</label>
                  <input
                    type="text"
                    className="form-input"
                    value={data.customer.contactPerson}
                    onChange={(e) =>
                      updateCustomerField("contactPerson", e.target.value)
                    }
                  />
                </div>

                <div className="form-group">
                  <label className="form-label">Phone</label>
                  <input
                    type="tel"
                    className="form-input"
                    value={data.customer.phone}
                    onChange={(e) =>
                      updateCustomerField("phone", e.target.value)
                    }
                  />
                </div>

                <div className="form-group">
                  <label className="form-label">GST Number</label>
                  <input
                    type="text"
                    className="form-input"
                    value={data.customer.gstNumber}
                    onChange={(e) =>
                      updateCustomerField("gstNumber", e.target.value)
                    }
                  />
                </div>

                <div className="form-group returnable-group">
                  <label className="form-label">Returnable?</label>

                  <label className="returnable-checkbox">
                    <input
                      type="checkbox"
                      checked={data.customer.returnable}
                      onChange={(e) =>
                        updateCustomerField("returnable", e.target.checked)
                      }
                    />
                    <span>{data.customer.returnable ? "Yes" : "No"}</span>
                  </label>
                </div>
              </div>

              {/* CUSTOMER ACTION BAR */}
              <div
                className={`qt-customer-actions ${
                  availableAction === "update" ? "qt-customer-modified" : ""
                }`}
              >
                <div className="qt-customer-actions__info">
                  {availableAction === "update" && (
                    <>
                      <strong>Customer details changed</strong>
                      <span>
                        Save changes to the master customer record, or reset to
                        the saved values.
                      </span>
                    </>
                  )}

                  {availableAction === "create" && (
                    <>
                      <strong>New customer</strong>
                      <span>
                        No matching customer exists. Create it to reuse in
                        future delivery challans.
                      </span>
                    </>
                  )}

                  {availableAction === null && (
                    <>
                      <strong>
                        {selectedCustomerId
                          ? "Customer selected"
                          : "No customer selected"}
                      </strong>
                      <span>
                        {selectedCustomerId
                          ? "Saved values match the customer record."
                          : "Pick a customer from the dropdown or type a new one."}
                      </span>
                    </>
                  )}
                </div>

                <div className="qt-customer-actions__buttons">
                  {availableAction === "update" && (
                    <>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        onClick={handleResetCustomer}
                        disabled={customerAction === "update"}
                      >
                        Reset
                      </button>

                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={handleUpdateCustomer}
                        disabled={customerAction === "update"}
                      >
                        {customerAction === "update"
                          ? "Updating..."
                          : "Update Customer"}
                      </button>
                    </>
                  )}

                  {availableAction === "create" && (
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={handleCreateCustomer}
                      disabled={customerAction === "create"}
                    >
                      {customerAction === "create"
                        ? "Creating..."
                        : "Create Customer"}
                    </button>
                  )}
                </div>
              </div>

              {customerActionError && (
                <div className="qt-customer-action-error">
                  {customerActionError}
                </div>
              )}
            </>
          )}
        </section>

        {/* SECTION 3: ITEMS */}
        <section className="form-section">
          <h3 className="form-section-title">Items</h3>

          <div className="columns-toolbar">
            <button
              type="button"
              className="btn btn-outline btn-sm"
              onClick={() => setColumnManagerOpen(true)}
            >
              Manage Columns
            </button>
            <span className="columns-counter" aria-live="polite">
              Columns used: {data.columns.length} / {MAX_PRINTABLE_COLUMNS}
            </span>
          </div>

          <div className="form-table-scroll">
            <table className="form-table">
              <thead>
                <tr>
                  {data.columns.map((column) => (
                    <th
                      key={column.id}
                      scope="col"
                      style={{ minWidth: formColumnMinWidth(column) }}
                    >
                      {column.label}
                    </th>
                  ))}
                  <th scope="col">Actions</th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((item, index) => (
                  <tr key={item.id}>
                    {data.columns.map((column) => (
                      <td key={column.id}>{renderItemCell(column, item, index)}</td>
                    ))}
                    <td>
                      {/* Flex wrapper lives inside the cell so the <td> keeps
                          its table-cell layout and row borders stay aligned.
                          This Actions column is form-only and never printed. */}
                      <div className="form-table-actions">
                        <button
                          type="button"
                          className="btn btn-outline btn-sm"
                          onClick={() => duplicateRow(item.id)}
                        >
                          Duplicate
                        </button>
                        <button
                          type="button"
                          className="btn btn-danger btn-sm"
                          onClick={() => deleteRow(item.id)}
                          disabled={data.items.length <= 1}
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

          <button type="button" className="btn btn-secondary" onClick={addRow}>
            + Add Row
          </button>

          {errors.items && (
            <span className="form-error-text">{errors.items}</span>
          )}

          {/* SUBTOTAL DISPLAY */}
          <div
            style={{
              marginTop: "12px",
              display: "flex",
              justifyContent: "flex-end",
              gap: "24px",
              fontWeight: 600,
            }}
          >
            <span>Total:</span>
            <span>₹ {dcSubtotal.toFixed(2)}</span>
          </div>
        </section>

        {/* SECTION 4: AMOUNT IN WORDS */}
        <section className="form-section">
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "12px",
              marginBottom: "8px",
            }}
          >
            <h3 className="form-section-title" style={{ margin: 0 }}>
              Amount In Words
            </h3>

            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={handleRegenerateAmountInWords}
              disabled={dcSubtotal <= 0}
              title="Regenerate from item totals"
            >
              ↻ Regenerate
            </button>
          </div>

          <textarea
            className="form-textarea"
            rows={3}
            value={data.amountInWords}
            onChange={(e) => handleAmountInWordsChange(e.target.value)}
            placeholder="e.g. Rupees Twelve Thousand Five Hundred Only"
          />

          <div
            style={{
              marginTop: "6px",
              fontSize: "12px",
              color: "var(--text-secondary, #64748b)",
            }}
          >
            {amountInWordsManual
              ? "Manual edit — click Regenerate to sync with item totals."
              : "Auto-generated from item totals (Quantity × Rate)."}
          </div>
        </section>

        {/* SECTION 5: PREPARED BY */}
        <section className="form-section">
          <h3 className="form-section-title">Prepared By</h3>
          <div className="form-group">
            <input
              type="text"
              className="form-input"
              value={data.preparedBy}
              onChange={(e) => set("preparedBy", e.target.value)}
            />
          </div>
        </section>

        {/* SECTION 6: SIGNATURE SETTINGS */}
        <section className="form-section">
          <h3 className="form-section-title">Signature Settings</h3>
          <div className="form-group signature-settings">
            <label className="returnable-checkbox signature-checkbox">
              <input
                type="checkbox"
                checked={data.includeDigitalSignature}
                onChange={(e) => handleSignatureToggle(e.target.checked)}
                aria-describedby="signature-help"
              />
              <span>Include Digital Signature</span>
            </label>
            <p id="signature-help" className="form-helper-text">
              Enable this option to include the authorised signature image in
              the document. Leave it unchecked for manual signing.
            </p>
          </div>
        </section>

        {/* FOOTER ACTIONS */}
        <div className="form-actions">
          <button
            type="button"
            className="btn btn-primary"
            onClick={goToPreview}
            disabled={submitting || dcNumberLoading || !data.dcNumber}
          >
            {submitting ? "Saving..." : "Preview & Print"}
          </button>
        </div>

        <ColumnManager
          open={columnManagerOpen}
          columns={data.columns}
          items={data.items}
          maxColumns={MAX_PRINTABLE_COLUMNS}
          onApply={handleApplyColumns}
          onClose={closeColumnManager}
        />

        {/* Hidden helper to keep selectedAddress in tree for future use */}
        <span style={{ display: "none" }}>{selectedAddress?.label}</span>
      </div>
    </>
  );
}