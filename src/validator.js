import {
  AGE_BANDS,
  CUSTOMER_EVENT_TYPES,
  ENTRY_MODES,
  EVENT_TYPES,
  MONEY_TYPES,
  RAILS,
  SEGMENTS,
  VERDICTS,
} from "./constants.js";
import { isValidDateString, isValidDhakaTimestamp, parseTsToSec } from "./utils/time.js";

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function isNonEmptyString(v) {
  return typeof v === "string" && v.length > 0;
}

function isNonNegativeInt(v) {
  return Number.isSafeInteger(v) && v >= 0;
}

function isPositiveInt(v) {
  return Number.isSafeInteger(v) && v >= 1;
}

function err(code) {
  return { status: 400, body: { error: code } };
}

function requireField(obj, key) {
  if (!(key in obj) || obj[key] === undefined || obj[key] === null) {
    return err("MISSING_FIELD");
  }
  return null;
}

function validateCustomer(customer) {
  if (!isPlainObject(customer)) return err("INVALID_FIELD");
  const required = [
    "id",
    "segment",
    "age_band",
    "account_age_days",
    "last_active_days",
    "avg_monthly_out",
    "home_geo",
  ];
  for (const k of required) {
    const missing = requireField(customer, k);
    if (missing) return missing;
  }
  if (!isNonEmptyString(customer.id)) return err("INVALID_FIELD");
  if (!SEGMENTS.has(customer.segment)) return err("INVALID_FIELD");
  if (!AGE_BANDS.has(customer.age_band)) return err("INVALID_FIELD");
  if (!isNonNegativeInt(customer.account_age_days)) return err("INVALID_FIELD");
  if (!isNonNegativeInt(customer.last_active_days)) return err("INVALID_FIELD");
  if (!isNonNegativeInt(customer.avg_monthly_out)) return err("INVALID_FIELD");
  if (!isNonEmptyString(customer.home_geo)) return err("INVALID_FIELD");
  return null;
}

function validateSessionStartConfig(config) {
  if (!isPlainObject(config)) return err("INVALID_FIELD");
  const required = [
    "night_start",
    "night_end",
    "hold_capacity_per_hour",
    "gap_timeout_ms",
    "accounts",
    "rules",
  ];
  for (const k of required) {
    const missing = requireField(config, k);
    if (missing) return missing;
  }
  if (!isValidDhakaTimestamp(config.night_start)) return err("INVALID_FIELD");
  if (!isValidDhakaTimestamp(config.night_end)) return err("INVALID_FIELD");
  if (!isNonNegativeInt(config.hold_capacity_per_hour)) return err("INVALID_FIELD");
  if (!isNonNegativeInt(config.gap_timeout_ms)) return err("INVALID_FIELD");
  if (!Array.isArray(config.accounts)) return err("INVALID_FIELD");

  for (const acc of config.accounts) {
    if (!isPlainObject(acc)) return err("INVALID_FIELD");
    for (const k of ["account_id", "customer_id", "balance"]) {
      const missing = requireField(acc, k);
      if (missing) return missing;
    }
    if (!isNonEmptyString(acc.account_id)) return err("INVALID_FIELD");
    if (!isNonEmptyString(acc.customer_id)) return err("INVALID_FIELD");
    if (!isNonNegativeInt(acc.balance)) return err("INVALID_FIELD");
  }

  // Rule Language §1.1: Validate rules object and default decision if provided.
  if (!isPlainObject(config.rules)) return err("INVALID_FIELD");
  if (
    config.rules.default !== undefined &&
    (!isPlainObject(config.rules.default) ||
      !["APPROVE", "HOLD", "DECLINE"].includes(config.rules.default.decision))
  ) {
    return err("INVALID_FIELD");
  }
  return null;
}

/**
 * Stateless request validator. Never mutates state or consumes a seq turn.
 * Returns null if valid, or { status: 400, body: { error } }.
 */
export function validateRequest(body, store) {
  if (!isPlainObject(body)) {
    return err("MALFORMED_JSON");
  }

  const envelopeKeys = ["session_id", "seq", "type", "ts", "received_at"];
  for (const k of envelopeKeys) {
    const missing = requireField(body, k);
    if (missing) return missing;
  }

  if (!isNonEmptyString(body.session_id)) return err("INVALID_FIELD");
  if (!isPositiveInt(body.seq)) return err("INVALID_FIELD");
  if (typeof body.type !== "string") return err("INVALID_FIELD");
  if (!EVENT_TYPES.has(body.type)) return err("UNKNOWN_TYPE");
  if (!isValidDhakaTimestamp(body.ts)) return err("INVALID_FIELD");
  if (!isValidDhakaTimestamp(body.received_at)) return err("INVALID_FIELD");
  if (parseTsToSec(body.received_at) < parseTsToSec(body.ts)) return err("INVALID_FIELD");

  const { type, session_id: sessionId } = body;

  if (type !== "SESSION_START" && !store.hasSession(sessionId)) {
    return err("UNKNOWN_SESSION");
  }

  if (type !== "SESSION_START") {
    const existingSession = store.getSession(sessionId);
    if (existingSession && existingSession.history.length > 0) {
      const lastEvent = existingSession.history[existingSession.history.length - 1];
      if (body.seq > lastEvent.seq && parseTsToSec(body.ts) <= parseTsToSec(lastEvent.ts)) {
        return err("INVALID_FIELD");
      }
    }
  }

  // Customer block check
  if (CUSTOMER_EVENT_TYPES.has(type)) {
    const missing = requireField(body, "customer");
    if (missing) return missing;
    const custErr = validateCustomer(body.customer);
    if (custErr) return custErr;
  }

  // Money fields check
  if (MONEY_TYPES.has(type)) {
    for (const k of ["account_id", "amount"]) {
      const missing = requireField(body, k);
      if (missing) return missing;
    }
    if (!isNonEmptyString(body.account_id)) return err("INVALID_FIELD");
    if (!isPositiveInt(body.amount)) return err("INVALID_FIELD");
  }

  // Type-specific fields check
  switch (type) {
    case "SESSION_START": {
      if (body.seq !== 1) return err("INVALID_FIELD");
      const missing = requireField(body, "config");
      if (missing) return missing;
      const cfgErr = validateSessionStartConfig(body.config);
      if (cfgErr) return cfgErr;
      break;
    }
    case "RULES_UPDATE": {
      const missing = requireField(body, "rules");
      if (missing) return missing;
      if (!isPlainObject(body.rules)) return err("INVALID_FIELD");
      if (
        body.rules.default !== undefined &&
        (!isPlainObject(body.rules.default) ||
          !["APPROVE", "HOLD", "DECLINE"].includes(body.rules.default.decision))
      ) {
        return err("INVALID_FIELD");
      }
      break;
    }
    case "SESSION_END":
    case "SIM_SWAP":
      break;
    case "ANALYST_VERDICT": {
      for (const k of ["ref_seq", "verdict"]) {
        const missing = requireField(body, k);
        if (missing) return missing;
      }
      if (!isPositiveInt(body.ref_seq)) return err("INVALID_FIELD");
      if (!VERDICTS.has(body.verdict)) return err("INVALID_FIELD");
      break;
    }
    case "BENEFICIARY_ADD": {
      const missing = requireField(body, "beneficiary");
      if (missing) return missing;
      if (!isPlainObject(body.beneficiary)) return err("INVALID_FIELD");
      for (const k of ["account_id", "bank", "name"]) {
        const m = requireField(body.beneficiary, k);
        if (m) return m;
        if (typeof body.beneficiary[k] !== "string") return err("INVALID_FIELD");
      }
      break;
    }
    case "BILL_PAY": {
      const missing = requireField(body, "biller_category");
      if (missing) return missing;
      if (typeof body.biller_category !== "string") return err("INVALID_FIELD");
      break;
    }
    case "CARD_TXN": {
      for (const k of ["card_id", "merchant", "entry_mode"]) {
        const missing = requireField(body, k);
        if (missing) return missing;
      }
      if (typeof body.card_id !== "string") return err("INVALID_FIELD");
      if (!ENTRY_MODES.has(body.entry_mode)) return err("INVALID_FIELD");
      if (!isPlainObject(body.merchant)) return err("INVALID_FIELD");
      for (const k of ["id", "category", "country"]) {
        const m = requireField(body.merchant, k);
        if (m) return m;
        if (typeof body.merchant[k] !== "string") return err("INVALID_FIELD");
      }
      break;
    }
    case "DEVICE_CHANGE": {
      for (const k of ["old_device_id", "new_device_id"]) {
        const missing = requireField(body, k);
        if (missing) return missing;
        if (typeof body[k] !== "string") return err("INVALID_FIELD");
      }
      break;
    }
    case "LOGIN": {
      for (const k of ["device_id", "geo", "success"]) {
        const missing = requireField(body, k);
        if (missing) return missing;
      }
      if (typeof body.device_id !== "string") return err("INVALID_FIELD");
      if (typeof body.geo !== "string") return err("INVALID_FIELD");
      if (typeof body.success !== "boolean") return err("INVALID_FIELD");
      break;
    }
    case "MFS_CASHOUT": {
      for (const k of ["agent_id", "geo"]) {
        const missing = requireField(body, k);
        if (missing) return missing;
        if (typeof body[k] !== "string") return err("INVALID_FIELD");
      }
      if ("memo" in body && body.memo !== undefined && body.memo !== null && typeof body.memo !== "string") {
        return err("INVALID_FIELD");
      }
      break;
    }
    case "PASSWORD_RESET": {
      for (const k of ["device_id", "method"]) {
        const missing = requireField(body, k);
        if (missing) return missing;
        if (typeof body[k] !== "string") return err("INVALID_FIELD");
      }
      break;
    }
    case "REMITTANCE_IN": {
      const missing = requireField(body, "source_country");
      if (missing) return missing;
      if (typeof body.source_country !== "string") return err("INVALID_FIELD");
      break;
    }
    case "SALARY_CREDIT": {
      const missing = requireField(body, "source");
      if (missing) return missing;
      if (typeof body.source !== "string") return err("INVALID_FIELD");
      break;
    }
    case "TRANSFER": {
      for (const k of ["rail", "device_id", "geo", "counterparty"]) {
        const missing = requireField(body, k);
        if (missing) return missing;
      }
      if (!RAILS.has(body.rail)) return err("INVALID_FIELD");
      if (typeof body.device_id !== "string") return err("INVALID_FIELD");
      if (typeof body.geo !== "string") return err("INVALID_FIELD");
      if (!isPlainObject(body.counterparty)) return err("INVALID_FIELD");
      for (const k of ["account_id", "bank", "name"]) {
        const m = requireField(body.counterparty, k);
        if (m) return m;
        if (typeof body.counterparty[k] !== "string") return err("INVALID_FIELD");
      }
      // counterparty.first_seen key itself is required, value is date string or null
      if (!("first_seen" in body.counterparty) || body.counterparty.first_seen === undefined) {
        return err("MISSING_FIELD");
      }
      if (body.counterparty.first_seen !== null && !isValidDateString(body.counterparty.first_seen)) {
        return err("INVALID_FIELD");
      }
      if ("memo" in body && body.memo !== undefined && body.memo !== null && typeof body.memo !== "string") {
        return err("INVALID_FIELD");
      }
      break;
    }
    default:
      return err("UNKNOWN_TYPE");
  }

  // Account existence check for money events
  if (MONEY_TYPES.has(type)) {
    const session = store.getSession(sessionId);
    if (!session.accounts.has(body.account_id)) {
      return err("UNKNOWN_ACCOUNT");
    }
    if (type === "TRANSFER" && body.rail === "INTERNAL") {
      if (!session.accounts.has(body.counterparty.account_id)) {
        return err("UNKNOWN_ACCOUNT");
      }
    }
  }

  return null;
}
