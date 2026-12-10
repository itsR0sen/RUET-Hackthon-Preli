/**
 * Built-in facts and Feature Engine (Rule Language §1.5, §1.6, §2).
 * All calendar & hour calculations use exact Dhaka time (UTC+06:00).
 */

import {
  BUILTIN_FACT_KEYWORDS,
  FEATURE_SPECS,
  MONEY_OUT_TYPES,
} from "./keywords.js";

const DHAKA_OFFSET_SEC = 6 * 3600;

export function getFieldPath(obj, dottedPath) {
  const parts = dottedPath.split(".");
  let cur = obj;
  for (const p of parts) {
    if (cur === null || cur === undefined || typeof cur !== "object" || Array.isArray(cur)) {
      return undefined;
    }
    if (!Object.prototype.hasOwnProperty.call(cur, p)) {
      return undefined;
    }
    cur = cur[p];
  }
  return cur;
}

export function getEventField(event, keyword) {
  // keyword starts with "event."
  const path = keyword.slice(6);
  const val = getFieldPath(event, path);
  return val === undefined || val === null ? undefined : val;
}

export function dhakaDateParts(tsSec) {
  const d = new Date((tsSec + DHAKA_OFFSET_SEC) * 1000);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
  };
}

export function dhakaHourBucket(tsSec) {
  const { year, month, day, hour } = dhakaDateParts(tsSec);
  const mm = String(month).padStart(2, "0");
  const dd = String(day).padStart(2, "0");
  const hh = String(hour).padStart(2, "0");
  return `${year}-${mm}-${dd}:${hh}`;
}

export function dhakaDaysDiff(tsSec, dateStr) {
  const { year, month, day } = dhakaDateParts(tsSec);
  const [fy, fm, fd] = dateStr.split("-").map(Number);
  const eventDayMs = Date.UTC(year, month - 1, day);
  const firstSeenMs = Date.UTC(fy, fm - 1, fd);
  return Math.floor((eventDayMs - firstSeenMs) / 86400000);
}

/**
 * Compute one of the 8 built-in facts (RL §1.5, §2).
 * Returns null if the fact does not apply or is missing.
 */
export function computeBuiltinFact(name, event, history, ledger) {
  const isMoneyOut = MONEY_OUT_TYPES.has(event.type);
  const isTransfer = event.type === "TRANSFER";

  switch (name) {
    case "account.balance":
      if (!isMoneyOut) return null;
      return ledger.getAvailableBalance(event.account_id);

    case "txn.hour":
      if (!isMoneyOut) return null;
      return dhakaDateParts(event._tsSec).hour;

    case "txn.geo_is_home":
      if (event.type !== "TRANSFER" && event.type !== "MFS_CASHOUT") return null;
      if (event.geo === undefined || event.geo === null) return null;
      return event.geo === event.customer.home_geo;

    case "txn.amount_pct_of_monthly_avg": {
      if (!isMoneyOut) return null;
      const denom = Math.max(1, event.customer.avg_monthly_out);
      return Math.floor((event.amount * 100) / denom);
    }

    case "counterparty.is_new":
      if (!isTransfer) return null;
      return event.counterparty.first_seen === null;

    case "counterparty.first_seen_days":
      if (!isTransfer) return null;
      if (event.counterparty.first_seen === null) return null;
      return dhakaDaysDiff(event._tsSec, event.counterparty.first_seen);

    case "counterparty.confirmed_fraud":
      if (!isTransfer) return null;
      return ledger.isConfirmedFraudPayee(event.counterparty.account_id);

    case "counterparty.mins_since_beneficiary_add": {
      if (!isTransfer) return null;
      const custId = event.customer.id;
      const payeeId = event.counterparty.account_id;
      for (let i = history.length - 1; i >= 0; i--) {
        const past = history[i];
        if (
          past.type === "BENEFICIARY_ADD" &&
          past.customer &&
          past.customer.id === custId &&
          past.beneficiary &&
          past.beneficiary.account_id === payeeId
        ) {
          return Math.floor((event._tsSec - past._tsSec) / 60);
        }
      }
      return null;
    }

    default:
      return null;
  }
}

function strictEqual(a, b) {
  return typeof a === typeof b && a === b;
}

/**
 * Compute one f.* feature from the keyword table (RL §1.6, §2).
 * Returns null if the current event lacks the feature's key or if empty-value is Missing.
 */
export function computeFeature(name, event, history) {
  const spec = FEATURE_SPECS[name];
  if (!spec) return null;

  const curKey = getFieldPath(event, spec.key);
  if (curKey === undefined || curKey === null) {
    return null;
  }

  const typesSet = new Set(spec.types);
  const tNow = event._tsSec;

  const matchesCandidate = (ev) => {
    if (!typesSet.has(ev.type)) return false;
    const k = getFieldPath(ev, spec.key);
    if (k === undefined || k === null || !strictEqual(k, curKey)) return false;
    if (spec.filter && !spec.filter(ev)) return false;
    return true;
  };

  if (spec.kind === "mins_since") {
    for (let i = history.length - 1; i >= 0; i--) {
      const past = history[i];
      if (matchesCandidate(past)) {
        return Math.floor((tNow - past._tsSec) / 60);
      }
    }
    return null;
  }

  if (spec.kind === "last_field") {
    for (let i = history.length - 1; i >= 0; i--) {
      const past = history[i];
      if (matchesCandidate(past)) {
        const val = getFieldPath(past, spec.field);
        return val === undefined || val === null ? null : val;
      }
    }
    return null;
  }

  // Windowed aggregations: [tNow - windowMin*60, tNow] inclusive (RL §1.6 item 4)
  const windowStart = tNow - spec.windowMin * 60;
  const candidates = [];
  for (let i = 0; i < history.length; i++) {
    const past = history[i];
    if (past._tsSec < windowStart || past._tsSec > tNow) continue;
    if (matchesCandidate(past)) {
      candidates.push(past);
    }
  }
  if (spec.includeCurrent && matchesCandidate(event)) {
    candidates.push(event);
  }

  if (spec.kind === "count") {
    return candidates.length;
  }

  if (spec.kind === "sum") {
    let total = 0;
    for (const ev of candidates) {
      const val = getFieldPath(ev, spec.field);
      if (typeof val === "number" && Number.isInteger(val)) {
        total += val;
      }
    }
    return total;
  }

  if (spec.kind === "max") {
    let best = null;
    for (const ev of candidates) {
      const val = getFieldPath(ev, spec.field);
      if (typeof val === "number" && Number.isInteger(val)) {
        if (best === null || val > best) best = val;
      }
    }
    return best;
  }

  if (spec.kind === "distinct") {
    const seen = new Set();
    for (const ev of candidates) {
      const val = getFieldPath(ev, spec.field);
      if (val === undefined || val === null) continue;
      // Values of different JSON types differ (RL §2)
      seen.add(`${typeof val}:${String(val)}`);
    }
    return seen.size;
  }

  return null;
}

/**
 * Compute all requested gradable facts (built-ins and f.* features) for an event.
 */
export function computeFactsMap(factNames, event, history, ledger) {
  const facts = {};
  for (const name of factNames) {
    if (BUILTIN_FACT_KEYWORDS.has(name)) {
      facts[name] = computeBuiltinFact(name, event, history, ledger);
    } else if (Object.prototype.hasOwnProperty.call(FEATURE_SPECS, name)) {
      facts[name] = computeFeature(name, event, history);
    }
  }
  return facts;
}
