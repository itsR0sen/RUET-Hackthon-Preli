/**
 * Strict request validation & canonical payload hashing (Problem Statement §7, §8.4).
 * Returns exact 400 error codes: MALFORMED_JSON, MISSING_FIELD, INVALID_FIELD,
 * UNKNOWN_TYPE, UNKNOWN_SESSION, UNKNOWN_ACCOUNT.
 */

import crypto from "node:crypto";
import {
  ALL_EVENT_TYPES,
  MONEY_TYPES,
  VALID_AGE_BANDS,
  VALID_ENTRY_MODES,
  VALID_RAILS,
  VALID_SEGMENTS,
  VALID_VERDICTS,
} from "./keywords.js";

const TS_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\+06:00$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

export function isStrictInt(v) {
  return typeof v === "number" && Number.isInteger(v);
}

export function isNonEmptyString(v) {
  return typeof v === "string" && v.length > 0;
}

export function isValidCalendarDate(y, m, d) {
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

/**
 * Parse a YYYY-MM-DDTHH:MM:SS+06:00 timestamp into epoch seconds, or null if invalid.
 */
export function parseDhakaTimestamp(str) {
  if (typeof str !== "string") return null;
  const m = TS_RE.exec(str);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const hh = Number(m[4]);
  const mm = Number(m[5]);
  const ss = Number(m[6]);
  if (!isValidCalendarDate(y, mo, d)) return null;
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59 || ss < 0 || ss > 59) return null;
  // Convert Dhaka local time (UTC+06:00) to UTC epoch seconds
  const utcMs = Date.UTC(y, mo - 1, d, hh, mm, ss) - 6 * 3600 * 1000;
  return Math.floor(utcMs / 1000);
}

export function isValidDateString(str) {
  if (typeof str !== "string") return false;
  const m = DATE_RE.exec(str);
  if (!m) return false;
  return isValidCalendarDate(Number(m[1]), Number(m[2]), Number(m[3]));
}

function fail(code) {
  return { ok: false, status: 400, error: code };
}

function requirePresent(obj, key) {
  if (!Object.prototype.hasOwnProperty.call(obj, key) || obj[key] === null || obj[key] === undefined) {
    return fail("MISSING_FIELD");
  }
  return null;
}

function validateStringField(obj, key, allowEmpty = false) {
  const miss = requirePresent(obj, key);
  if (miss) return miss;
  if (typeof obj[key] !== "string") return fail("INVALID_FIELD");
  if (!allowEmpty && obj[key].length === 0) return fail("INVALID_FIELD");
  return null;
}

function validateIntField(obj, key, { min = -Infinity } = {}) {
  const miss = requirePresent(obj, key);
  if (miss) return miss;
  if (!isStrictInt(obj[key]) || obj[key] < min) return fail("INVALID_FIELD");
  return null;
}

function validateEnumField(obj, key, validSet) {
  const miss = requirePresent(obj, key);
  if (miss) return miss;
  if (typeof obj[key] !== "string" || !validSet.has(obj[key])) {
    return fail("INVALID_FIELD");
  }
  return null;
}

function validateBoolField(obj, key) {
  const miss = requirePresent(obj, key);
  if (miss) return miss;
  if (typeof obj[key] !== "boolean") return fail("INVALID_FIELD");
  return null;
}

function validateCustomerBlock(obj) {
  const miss = requirePresent(obj, "customer");
  if (miss) return miss;
  const c = obj.customer;
  if (!isPlainObject(c)) return fail("INVALID_FIELD");
  return (
    validateStringField(c, "id") ||
    validateEnumField(c, "segment", VALID_SEGMENTS) ||
    validateEnumField(c, "age_band", VALID_AGE_BANDS) ||
    validateIntField(c, "account_age_days", { min: 0 }) ||
    validateIntField(c, "last_active_days", { min: 0 }) ||
    validateIntField(c, "avg_monthly_out", { min: 0 }) ||
    validateStringField(c, "home_geo")
  );
}

function validateCounterpartyBlock(obj) {
  const miss = requirePresent(obj, "counterparty");
  if (miss) return miss;
  const cp = obj.counterparty;
  if (!isPlainObject(cp)) return fail("INVALID_FIELD");
  const err =
    validateStringField(cp, "account_id") ||
    validateStringField(cp, "bank") ||
    validateStringField(cp, "name", true);
  if (err) return err;
  // PS §7.6: counterparty.first_seen key itself is required, value is YYYY-MM-DD or null
  if (!Object.prototype.hasOwnProperty.call(cp, "first_seen") || cp.first_seen === undefined) {
    return fail("MISSING_FIELD");
  }
  if (cp.first_seen !== null && !isValidDateString(cp.first_seen)) {
    return fail("INVALID_FIELD");
  }
  return null;
}

function validateBeneficiaryBlock(obj) {
  const miss = requirePresent(obj, "beneficiary");
  if (miss) return miss;
  const b = obj.beneficiary;
  if (!isPlainObject(b)) return fail("INVALID_FIELD");
  return (
    validateStringField(b, "account_id") ||
    validateStringField(b, "bank") ||
    validateStringField(b, "name", true)
  );
}

function validateMerchantBlock(obj) {
  const miss = requirePresent(obj, "merchant");
  if (miss) return miss;
  const m = obj.merchant;
  if (!isPlainObject(m)) return fail("INVALID_FIELD");
  return (
    validateStringField(m, "id") ||
    validateStringField(m, "category") ||
    validateStringField(m, "country")
  );
}

function validateMemoOptional(obj) {
  if (!Object.prototype.hasOwnProperty.call(obj, "memo") || obj.memo === null || obj.memo === undefined) {
    return null;
  }
  if (typeof obj.memo !== "string") return fail("INVALID_FIELD");
  return null;
}

function validateConfigBlock(obj) {
  const miss = requirePresent(obj, "config");
  if (miss) return miss;
  const cfg = obj.config;
  if (!isPlainObject(cfg)) return fail("INVALID_FIELD");

  for (const k of ["night_start", "night_end", "hold_capacity_per_hour", "gap_timeout_ms", "accounts", "rules"]) {
    const m = requirePresent(cfg, k);
    if (m) return m;
  }
  if (parseDhakaTimestamp(cfg.night_start) === null) return fail("INVALID_FIELD");
  if (parseDhakaTimestamp(cfg.night_end) === null) return fail("INVALID_FIELD");
  if (!isStrictInt(cfg.hold_capacity_per_hour) || cfg.hold_capacity_per_hour < 0) return fail("INVALID_FIELD");
  if (!isStrictInt(cfg.gap_timeout_ms) || cfg.gap_timeout_ms < 0) return fail("INVALID_FIELD");
  if (!Array.isArray(cfg.accounts)) return fail("INVALID_FIELD");
  for (const acc of cfg.accounts) {
    if (!isPlainObject(acc)) return fail("INVALID_FIELD");
    const err =
      validateStringField(acc, "account_id") ||
      validateStringField(acc, "customer_id") ||
      validateIntField(acc, "balance", { min: 0 });
    if (err) return err;
  }
  if (!isPlainObject(cfg.rules)) return fail("INVALID_FIELD");
  return null;
}

/**
 * Validate the event envelope and type-specific schema.
 * Note: session existence (UNKNOWN_SESSION) and account existence (UNKNOWN_ACCOUNT)
 * are checked once session lookup is performed, because they depend on SessionState.
 */
export function validateEventShape(body) {
  if (!isPlainObject(body)) return fail("MALFORMED_JSON");

  // 1. Envelope required presence & types (PS §7.2)
  const envErr =
    validateStringField(body, "session_id") ||
    validateIntField(body, "seq", { min: 1 }) ||
    requirePresent(body, "type") ||
    requirePresent(body, "ts") ||
    requirePresent(body, "received_at");
  if (envErr) return envErr;

  if (typeof body.type !== "string") {
    return fail("INVALID_FIELD");
  }
  if (!ALL_EVENT_TYPES.has(body.type)) {
    return fail("UNKNOWN_TYPE");
  }

  const tsSec = parseDhakaTimestamp(body.ts);
  if (tsSec === null) return fail("INVALID_FIELD");
  if (parseDhakaTimestamp(body.received_at) === null) return fail("INVALID_FIELD");

  // 2. Type-specific fields (PS §7.3–7.7)
  let typeErr = null;
  switch (body.type) {
    case "SESSION_START":
      typeErr = body.seq !== 1 ? fail("INVALID_FIELD") : validateConfigBlock(body);
      break;
    case "SESSION_END":
      break;
    case "RULES_UPDATE": {
      const m = requirePresent(body, "rules");
      if (m) typeErr = m;
      else if (!isPlainObject(body.rules)) typeErr = fail("INVALID_FIELD");
      break;
    }
    case "ANALYST_VERDICT":
      typeErr =
        validateIntField(body, "ref_seq", { min: 1 }) ||
        validateEnumField(body, "verdict", VALID_VERDICTS);
      break;
    case "BENEFICIARY_ADD":
      typeErr = validateCustomerBlock(body) || validateBeneficiaryBlock(body);
      break;
    case "BILL_PAY":
      typeErr =
        validateCustomerBlock(body) ||
        validateStringField(body, "account_id") ||
        validateIntField(body, "amount", { min: 1 }) ||
        validateStringField(body, "biller_category");
      break;
    case "CARD_TXN":
      typeErr =
        validateCustomerBlock(body) ||
        validateStringField(body, "account_id") ||
        validateIntField(body, "amount", { min: 1 }) ||
        validateStringField(body, "card_id") ||
        validateMerchantBlock(body) ||
        validateEnumField(body, "entry_mode", VALID_ENTRY_MODES);
      break;
    case "DEVICE_CHANGE":
      typeErr =
        validateCustomerBlock(body) ||
        validateStringField(body, "old_device_id") ||
        validateStringField(body, "new_device_id");
      break;
    case "LOGIN":
      typeErr =
        validateCustomerBlock(body) ||
        validateStringField(body, "device_id") ||
        validateStringField(body, "geo") ||
        validateBoolField(body, "success");
      break;
    case "MFS_CASHOUT":
      typeErr =
        validateCustomerBlock(body) ||
        validateStringField(body, "account_id") ||
        validateIntField(body, "amount", { min: 1 }) ||
        validateStringField(body, "agent_id") ||
        validateStringField(body, "geo") ||
        validateMemoOptional(body);
      break;
    case "PASSWORD_RESET":
      typeErr =
        validateCustomerBlock(body) ||
        validateStringField(body, "device_id") ||
        validateStringField(body, "method");
      break;
    case "REMITTANCE_IN":
      typeErr =
        validateCustomerBlock(body) ||
        validateStringField(body, "account_id") ||
        validateIntField(body, "amount", { min: 1 }) ||
        validateStringField(body, "source_country");
      break;
    case "SALARY_CREDIT":
      typeErr =
        validateCustomerBlock(body) ||
        validateStringField(body, "account_id") ||
        validateIntField(body, "amount", { min: 1 }) ||
        validateStringField(body, "source");
      break;
    case "SIM_SWAP":
      typeErr = validateCustomerBlock(body);
      break;
    case "TRANSFER":
      typeErr =
        validateCustomerBlock(body) ||
        validateStringField(body, "account_id") ||
        validateIntField(body, "amount", { min: 1 }) ||
        validateEnumField(body, "rail", VALID_RAILS) ||
        validateStringField(body, "device_id") ||
        validateStringField(body, "geo") ||
        validateCounterpartyBlock(body) ||
        validateMemoOptional(body);
      break;
  }
  if (typeErr) return typeErr;

  return { ok: true, tsSec };
}

/**
 * Validate account references against the session's config.accounts (PS §8.4 UNKNOWN_ACCOUNT).
 */
export function validateSessionAccounts(event, accountIdsSet) {
  if (!MONEY_TYPES.has(event.type)) return null;
  if (!accountIdsSet.has(event.account_id)) {
    return fail("UNKNOWN_ACCOUNT");
  }
  if (event.type === "TRANSFER" && event.rail === "INTERNAL") {
    if (!accountIdsSet.has(event.counterparty.account_id)) {
      return fail("UNKNOWN_ACCOUNT");
    }
  }
  return null;
}

/**
 * Canonical JSON serialization for idempotency / PAYLOAD_MISMATCH comparison.
 * Excludes `received_at` since network delivery timestamps may differ across duplicate deliveries.
 */
function canonicalize(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map(canonicalize).join(",") + "]";
  }
  const keys = Object.keys(value).sort();
  return (
    "{" +
    keys
      .filter((k) => value[k] !== undefined)
      .map((k) => JSON.stringify(k) + ":" + canonicalize(value[k]))
      .join(",") +
    "}"
  );
}

export function hashPayload(body) {
  const clone = { ...body };
  delete clone.received_at;
  return crypto.createHash("sha256").update(canonicalize(clone)).digest("hex");
}
