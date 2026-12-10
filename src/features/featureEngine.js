import { parseTsToSec } from "../utils/time.js";
import { BUILTIN_FACT_NAMES, computeBuiltinFact } from "./builtinFacts.js";
import { FEATURE_DEFS } from "./featureDefs.js";

export const ALLOWED_EVENT_FIELDS = new Set([
  "event.type",
  "event.amount",
  "event.account_id",
  "event.customer.id",
  "event.customer.segment",
  "event.customer.age_band",
  "event.customer.account_age_days",
  "event.customer.last_active_days",
  "event.customer.avg_monthly_out",
  "event.customer.home_geo",
  "event.geo",
  "event.device_id",
  "event.rail",
  "event.memo",
  "event.counterparty.account_id",
  "event.counterparty.bank",
  "event.counterparty.name",
  "event.counterparty.first_seen",
  "event.agent_id",
  "event.card_id",
  "event.merchant.id",
  "event.merchant.category",
  "event.merchant.country",
  "event.entry_mode",
  "event.biller_category",
  "event.source",
  "event.source_country",
  "event.success",
  "event.old_device_id",
  "event.new_device_id",
  "event.method",
  "event.beneficiary.account_id",
  "event.beneficiary.bank",
  "event.beneficiary.name",
  "event.ref_seq",
  "event.verdict",
]);

/**
 * Resolves a dotted path from an object.
 * Returns undefined if missing, null, non-object, or encountering an array
 * (Rule Language §1.5: "Array elements cannot be addressed").
 */
export function getPath(obj, dottedPath) {
  if (!obj || typeof obj !== "object" || !dottedPath) return undefined;
  const parts = dottedPath.split(".");
  let cur = obj;
  for (const part of parts) {
    if (cur === null || cur === undefined || typeof cur !== "object" || Array.isArray(cur)) {
      return undefined;
    }
    if (!Object.prototype.hasOwnProperty.call(cur, part)) {
      return undefined;
    }
    cur = cur[part];
  }
  return cur === undefined || cur === null ? undefined : cur;
}

function collectConditionFacts(node, out) {
  if (!node || typeof node !== "object") return;
  if (typeof node.fact === "string") {
    out.add(node.fact);
    return;
  }
  if (Array.isArray(node.all)) {
    for (const c of node.all) collectConditionFacts(c, out);
  }
  if (Array.isArray(node.any)) {
    for (const c of node.any) collectConditionFacts(c, out);
  }
  if (node.not) {
    collectConditionFacts(node.not, out);
  }
}

/**
 * Collects all fact keywords referenced across enabled rules in the ruleset.
 */
export function collectRuleFacts(rules) {
  const facts = new Set();
  if (!Array.isArray(rules)) return facts;
  for (const rule of rules) {
    if (rule && rule.enabled !== false) {
      collectConditionFacts(rule.when, facts);
    }
  }
  return facts;
}

/**
 * Computes a single f.* feature over session.history for the current event.
 * Returns null if the feature is undefined or the current event lacks its keyPath.
 */
export function computeFeature(name, session, event) {
  const def = FEATURE_DEFS[name];
  if (!def) return null;

  const curKey = getPath(event, def.keyPath);
  if (curKey === undefined || curKey === null) {
    return null;
  }

  const curTsSec = parseTsToSec(event.ts);
  const windowStartSec = def.windowMins !== null ? curTsSec - def.windowMins * 60 : -Infinity;
  const candidates = [];

  for (const h of session.history) {
    if (!def.types.has(h.type)) continue;
    const hKey = getPath(h, def.keyPath);
    if (hKey === undefined || hKey !== curKey) continue;
    if (def.windowMins !== null) {
      const hSec = parseTsToSec(h.ts);
      if (hSec < windowStartSec || hSec > curTsSec) continue;
    }
    if (def.filter && !def.filter(h)) continue;
    candidates.push(h);
  }

  if (def.includeCurrent && def.types.has(event.type)) {
    if (!def.filter || def.filter(event)) {
      candidates.push(event);
    }
  }

  if (candidates.length === 0) {
    return def.emptyValue;
  }

  switch (def.agg) {
    case "count":
      return candidates.length;

    case "sum": {
      let total = 0;
      for (const e of candidates) {
        const val = getPath(e, def.valuePath);
        if (typeof val === "number") {
          total += val;
        }
      }
      return total;
    }

    case "max": {
      let best = null;
      for (const e of candidates) {
        const val = getPath(e, def.valuePath);
        if (typeof val === "number") {
          if (best === null || val > best) best = val;
        }
      }
      return best;
    }

    case "distinct": {
      const seen = new Set();
      for (const e of candidates) {
        const val = getPath(e, def.valuePath);
        if (val !== undefined && val !== null) {
          seen.add(`${typeof val}:${String(val)}`);
        }
      }
      return seen.size;
    }

    case "latest": {
      // Only inspect the latest qualifying event; do not fall back to earlier ones if field is missing.
      const last = candidates[candidates.length - 1];
      const val = getPath(last, def.valuePath);
      return val === undefined ? null : val;
    }

    case "mins_since": {
      const last = candidates[candidates.length - 1];
      return Math.floor((curTsSec - parseTsToSec(last.ts)) / 60);
    }

    default:
      return null;
  }
}

/**
 * Computes responseFacts (only known built-in facts and known f.* features read by enabled rules)
 * and a fast resolveFact(factName) lookup for the rule evaluator.
 */
export function computeEventFacts(session, event, ruleset) {
  const referenced = collectRuleFacts(ruleset?.rules);
  const responseFacts = {};
  const cache = new Map();

  for (const name of referenced) {
    if (BUILTIN_FACT_NAMES.has(name)) {
      const val = computeBuiltinFact(name, session, event);
      responseFacts[name] = val;
      cache.set(name, val);
    } else if (Object.prototype.hasOwnProperty.call(FEATURE_DEFS, name)) {
      const val = computeFeature(name, session, event);
      responseFacts[name] = val;
      cache.set(name, val);
    }
  }

  function resolveFact(factName) {
    if (typeof factName !== "string") return undefined;
    if (cache.has(factName)) return cache.get(factName);
    if (ALLOWED_EVENT_FIELDS.has(factName)) {
      const path = factName.slice(6);
      const val = getPath(event, path);
      cache.set(factName, val);
      return val;
    }
    if (BUILTIN_FACT_NAMES.has(factName)) {
      const val = computeBuiltinFact(factName, session, event);
      cache.set(factName, val);
      return val;
    }
    if (Object.prototype.hasOwnProperty.call(FEATURE_DEFS, factName)) {
      const val = computeFeature(factName, session, event);
      cache.set(factName, val);
      return val;
    }
    // Unknown keyword (not in Keyword Table) counts as missing
    return undefined;
  }

  return { responseFacts, resolveFact };
}
