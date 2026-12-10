/**
 * Decision Pipeline for Money & Non-Money Events (Problem Statement §8.2, §10.1–10.2).
 */

import { MONEY_IN_TYPES, MONEY_TYPES } from "./keywords.js";
import { evaluateRuleset } from "./evaluator.js";

export const ACK_BODY = Object.freeze({
  decision: "ACK",
  reason_codes: ["NONE"],
  matched_rules: [],
  actions: [],
});

function formatFactsSummary(facts) {
  const entries = Object.entries(facts);
  if (entries.length === 0) return "";
  return (
    "; facts: " +
    entries.map(([k, v]) => `${k}=${v === null ? "null" : String(v)}`).join(", ")
  );
}

/**
 * Execute the 7-step decision pipeline for a valid, new money event (PS §10.2).
 */
export function runMoneyPipeline(event, session) {
  const { ledger, history, ruleset } = session;
  const accountId = event.account_id;
  const amount = event.amount;

  // Step 1: Money coming in (SALARY_CREDIT, REMITTANCE_IN)
  if (MONEY_IN_TYPES.has(event.type)) {
    ledger.credit(accountId, amount);
    const balanceAfter = ledger.getAvailableBalance(accountId);
    return {
      decision: "APPROVE",
      reason_codes: ["NONE"],
      matched_rules: [],
      actions: [],
      balance_after: balanceAfter,
      explanation: `APPROVE credit of ${amount} to ${accountId} (${event.type}).`,
    };
  }

  // Step 2: Frozen account
  if (ledger.isFrozen(accountId)) {
    const balanceAfter = ledger.getAvailableBalance(accountId);
    return {
      decision: "DECLINE",
      reason_codes: ["ACCOUNT_FROZEN"],
      matched_rules: [],
      actions: [],
      balance_after: balanceAfter,
      explanation: `DECLINE because account ${accountId} is frozen (ACCOUNT_FROZEN).`,
    };
  }

  // Step 3: Funds check
  const availBefore = ledger.getAvailableBalance(accountId);
  if (availBefore < amount) {
    return {
      decision: "DECLINE",
      reason_codes: ["INSUFFICIENT_FUNDS"],
      matched_rules: [],
      actions: [],
      balance_after: availBefore,
      explanation: `DECLINE because available balance ${availBefore} is lower than ${amount} (INSUFFICIENT_FUNDS).`,
    };
  }

  // Step 4: Rule engine
  const evalResult = evaluateRuleset(ruleset, event, history, ledger);
  let decision = evalResult.decision;
  let reasonCodes = evalResult.reason_codes;
  const matchedRules = evalResult.matched_rules;
  const facts = evalResult.facts;

  // Step 5: Hold capacity (PS §10.2 step 5, §10.3)
  if (decision === "HOLD") {
    if (!ledger.hasHoldCapacity(event._tsSec)) {
      decision = "APPROVE";
      reasonCodes = ["HOLD_CAPACITY_EXCEEDED"];
      // matched_rules does NOT change (PS §10.2 step 5)
    } else {
      ledger.consumeHoldCapacity(event._tsSec);
    }
  }

  // Step 6: Freeze (PS §10.2 step 6)
  const actions = [];
  if (decision === "DECLINE" && evalResult.freeze) {
    actions.push({ type: "FREEZE", account_id: accountId });
    ledger.freezeAccount(accountId);
  }

  // Step 7: Apply money effect & balance_after (PS §10.1, §10.2 step 7)
  if (decision === "APPROVE") {
    ledger.debit(accountId, amount);
    if (event.type === "TRANSFER" && event.rail === "INTERNAL") {
      ledger.credit(event.counterparty.account_id, amount);
    }
  } else if (decision === "HOLD") {
    ledger.debit(accountId, amount);
    ledger.recordOpenHold(event.seq, event);
  }
  // DECLINE changes no balance.

  const balanceAfter = ledger.getAvailableBalance(accountId);
  const byPart =
    matchedRules.length > 0 ? `by ${matchedRules.join(", ")}` : "by default";
  const explanation = `${decision} ${byPart} (${reasonCodes.join(", ")})${formatFactsSummary(facts)}.`;

  return {
    decision,
    reason_codes: reasonCodes,
    matched_rules: matchedRules,
    actions,
    balance_after: balanceAfter,
    facts,
    explanation,
  };
}

export function isMoneyEvent(event) {
  return MONEY_TYPES.has(event.type);
}
