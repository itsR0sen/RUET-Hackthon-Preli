/**
 * Exact Rule Evaluator (Rule Language §1.2–1.5, Problem Statement §8.2).
 * Strict JSON typing, missing-is-false semantics, Unicode NFC contains_any,
 * priority/id code-point ordering, and isolated multi-rule combine().
 */

import {
  EVENT_FIELD_KEYWORDS,
  isGradableFactKeyword,
} from "./keywords.js";
import { computeFactsMap, getEventField } from "./features.js";
import { isStrictInt } from "./validate.js";

export function codePointCompare(a, b) {
  const iterA = Array.from(a);
  const iterB = Array.from(b);
  const len = Math.min(iterA.length, iterB.length);
  for (let i = 0; i < len; i++) {
    const cpA = iterA[i].codePointAt(0);
    const cpB = iterB[i].codePointAt(0);
    if (cpA !== cpB) return cpA - cpB;
  }
  return iterA.length - iterB.length;
}

/**
 * Walk a condition AST and collect all gradable fact keywords in order of appearance.
 */
export function collectGradableFacts(condition, outSet) {
  if (!condition || typeof condition !== "object") return;
  if (Array.isArray(condition.all)) {
    for (const c of condition.all) collectGradableFacts(c, outSet);
    return;
  }
  if (Array.isArray(condition.any)) {
    for (const c of condition.any) collectGradableFacts(c, outSet);
    return;
  }
  if (condition.not !== undefined) {
    collectGradableFacts(condition.not, outSet);
    return;
  }
  if (typeof condition.fact === "string" && isGradableFactKeyword(condition.fact)) {
    outSet.add(condition.fact);
  }
}

function resolveFactValue(factName, event, computedFacts) {
  if (typeof factName !== "string") return undefined;
  if (factName.startsWith("event.")) {
    if (!EVENT_FIELD_KEYWORDS.has(factName)) return undefined;
    return getEventField(event, factName);
  }
  if (Object.prototype.hasOwnProperty.call(computedFacts, factName)) {
    const v = computedFacts[factName];
    return v === null ? undefined : v;
  }
  return undefined;
}

export function evalCondition(cond, event, computedFacts) {
  if (!cond || typeof cond !== "object") return false;

  if (Array.isArray(cond.all)) {
    for (const child of cond.all) {
      if (!evalCondition(child, event, computedFacts)) return false;
    }
    return true; // Empty all is true (RL §1.3)
  }

  if (Array.isArray(cond.any)) {
    for (const child of cond.any) {
      if (evalCondition(child, event, computedFacts)) return true;
    }
    return false; // Empty any is false (RL §1.3)
  }

  if (cond.not !== undefined) {
    return !evalCondition(cond.not, event, computedFacts);
  }

  // Leaf: { fact, op, value }
  const val = resolveFactValue(cond.fact, event, computedFacts);
  const op = cond.op;
  const target = cond.value;

  if (op === "is_missing") {
    return val === undefined || val === null;
  }

  // For EVERY operator except is_missing, missing or null fact -> false (RL §1.4)
  if (val === undefined || val === null) {
    return false;
  }

  switch (op) {
    case "eq":
      if (typeof val !== typeof target) return false;
      return val === target;

    case "neq":
      if (typeof val !== typeof target) return false;
      return val !== target;

    case "gt":
      if (!isStrictInt(val) || !isStrictInt(target)) return false;
      return val > target;

    case "gte":
      if (!isStrictInt(val) || !isStrictInt(target)) return false;
      return val >= target;

    case "lt":
      if (!isStrictInt(val) || !isStrictInt(target)) return false;
      return val < target;

    case "lte":
      if (!isStrictInt(val) || !isStrictInt(target)) return false;
      return val <= target;

    case "in":
      if (!Array.isArray(target)) return false;
      return target.some((el) => typeof el === typeof val && el === val);

    case "not_in":
      if (!Array.isArray(target)) return false;
      return !target.some((el) => typeof el === typeof val && el === val);

    case "contains_any": {
      if (typeof val !== "string" || !Array.isArray(target)) return false;
      const normFact = val.normalize("NFC").toLowerCase();
      return target.some((el) => {
        if (typeof el !== "string") return false;
        return normFact.includes(el.normalize("NFC").toLowerCase());
      });
    }

    default:
      return false;
  }
}

const DECISION_RANK = {
  APPROVE: 0,
  HOLD: 1,
  DECLINE: 2,
};

/**
 * Isolated multi-rule combination policy:
 * - Strictest decision wins (DECLINE > HOLD > APPROVE).
 * - reason_codes: unique non-NONE reasons from matched rules in evaluation order,
 *   or ["NONE"] if none.
 * - freeze: true if final decision is DECLINE and any matched DECLINE rule has freeze: true (PS §10.2 step 6).
 */
export function combineMatches(matchedRules, defaultOutcome) {
  if (matchedRules.length === 0) {
    return {
      decision: defaultOutcome.decision,
      reason_codes: [defaultOutcome.reason],
      freeze: false,
    };
  }

  let finalDecision = matchedRules[0].then.decision;
  for (const r of matchedRules) {
    if (DECISION_RANK[r.then.decision] > DECISION_RANK[finalDecision]) {
      finalDecision = r.then.decision;
    }
  }

  const reasons = [];
  for (const r of matchedRules) {
    const code = r.then.reason;
    if (code && code !== "NONE" && !reasons.includes(code)) {
      reasons.push(code);
    }
  }
  if (reasons.length === 0) {
    reasons.push("NONE");
  }

  const freeze =
    finalDecision === "DECLINE" &&
    matchedRules.some((r) => r.then.decision === "DECLINE" && r.then.freeze === true);

  return {
    decision: finalDecision,
    reason_codes: reasons,
    freeze,
  };
}

/**
 * Evaluate a compiled ruleset against a money-out event.
 * Returns { decision, reason_codes, matched_rules, freeze, facts }.
 */
export function evaluateRuleset(compiledRuleset, event, history, ledger) {
  const defaultOutcome = compiledRuleset.default || {
    decision: "APPROVE",
    reason: "NONE",
  };

  // Sort enabled rules by (priority ascending, id code-point ascending)
  const enabledRules = [...compiledRuleset.rules]
    .filter((r) => r.enabled !== false)
    .sort((a, b) => a.priority - b.priority || codePointCompare(a.id, b.id));

  // Union of all gradable facts read by ANY enabled rule in the live ruleset (PS §8.2)
  const factSet = new Set();
  for (const r of enabledRules) {
    collectGradableFacts(r.when, factSet);
  }
  const facts = computeFactsMap([...factSet], event, history, ledger);

  const matchedObjs = [];
  const matchedIds = [];

  for (const rule of enabledRules) {
    if (evalCondition(rule.when, event, facts)) {
      matchedObjs.push(rule);
      matchedIds.push(rule.id);
      if (rule.stop === true) {
        break;
      }
    }
  }

  const combined = combineMatches(matchedObjs, defaultOutcome);
  return {
    decision: combined.decision,
    reason_codes: combined.reason_codes,
    matched_rules: matchedIds,
    freeze: combined.freeze,
    facts,
  };
}
