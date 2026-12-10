import {
  ACK_RESPONSE,
  DECISION_SEVERITY,
  MONEY_IN_TYPES,
  MONEY_OUT_TYPES,
} from "../constants.js";
import { computeEventFacts } from "../features/featureEngine.js";
import { getDhakaHourKey } from "../utils/time.js";
import { evaluateCondition } from "./ruleEvaluator.js";

/**
 * Combines outcomes when multiple rules match without stopping.
 * [ASSUMPTION] Highest severity decision wins (DECLINE > HOLD > APPROVE);
 * reason_codes are deduplicated non-NONE reasons in evaluation order (or ["NONE"]).
 */
export function combineOutcome(matched, defaultOutcome) {
  if (!matched || matched.length === 0) {
    return {
      decision: defaultOutcome.decision,
      reason_codes: [defaultOutcome.reason],
      matched_rules: [],
    };
  }

  let bestDecision = "APPROVE";
  let bestSeverity = 0;
  const reasons = [];
  const seenReasons = new Set();

  for (const rule of matched) {
    const sev = DECISION_SEVERITY[rule.then.decision] ?? 0;
    if (sev > bestSeverity) {
      bestSeverity = sev;
      bestDecision = rule.then.decision;
    }
    const reason = rule.then.reason;
    if (reason && reason !== "NONE" && !seenReasons.has(reason)) {
      seenReasons.add(reason);
      reasons.push(reason);
    }
  }

  return {
    decision: bestDecision,
    reason_codes: reasons.length > 0 ? reasons : ["NONE"],
    matched_rules: matched.map((r) => r.id),
  };
}

function formatFactsSummary(facts) {
  const entries = Object.entries(facts);
  if (entries.length === 0) return "no facts";
  return entries.map(([k, v]) => `${k}=${v === null ? "null" : v}`).join(", ");
}

function handleAnalystVerdict(session, event) {
  const hold = session.holds.get(event.ref_seq);
  let refEvent = null;
  for (let i = session.history.length - 1; i >= 0; i--) {
    if (session.history[i].seq === event.ref_seq) {
      refEvent = session.history[i];
      break;
    }
  }

  if (hold && hold.status === "OPEN") {
    if (event.verdict === "FRAUD") {
      const sender = session.accounts.get(hold.accountId);
      if (sender) sender.balance += hold.amount;
      hold.status = "RELEASED";
    } else if (event.verdict === "LEGIT") {
      hold.status = "CAPTURED";
      if (hold.isInternal && hold.receiverAccountId) {
        const receiver = session.accounts.get(hold.receiverAccountId);
        if (receiver) receiver.balance += hold.amount;
      }
    }
  }

  // Problem Statement §10.4: FRAUD verdict on a TRANSFER flags payee as confirmed_fraud
  // regardless of the original decision made on that transfer.
  if (event.verdict === "FRAUD" && refEvent && refEvent.type === "TRANSFER") {
    session.confirmedFraudPayees.add(refEvent.counterparty.account_id);
  }

  session.history.push(event);
  return { status: 200, body: ACK_RESPONSE };
}

/**
 * Processes one valid, strictly-ordered event for a session.
 */
export async function processEvent(session, event, ruleCompiler) {
  const { type } = event;

  // 1. Ruleset lifecycle events
  if (type === "SESSION_START" || type === "RULES_UPDATE") {
    const rulesetInput = type === "SESSION_START" ? event.config.rules : event.rules;
    try {
      const compiled = await ruleCompiler.compileRuleset(rulesetInput);
      session.activeRuleset = compiled;
      session.history.push(event);
      return { status: 200, body: ACK_RESPONSE };
    } catch (err) {
      console.error(`[pipeline] Compilation failed on session=${session.sessionId} seq=${event.seq}:`, err.message);
      if (type === "SESSION_START") {
        session.activeRuleset = {
          version: rulesetInput.version,
          default: rulesetInput.default,
          rules: [],
        };
      }
      // On RULES_UPDATE failure, previous activeRuleset remains in force (Rule Language §1.8).
      // Still push event to history? Rule Language §1.8 says it takes its seq's turn;
      // ruleset events aren't read by any feature, so pushing or not doesn't affect features,
      // and pushing preserves full seq audit history.
      session.history.push(event);
      return { status: 422, body: { error: "COMPILATION_FAILED" } };
    }
  }

  // 2. ANALYST_VERDICT
  if (type === "ANALYST_VERDICT") {
    return handleAnalystVerdict(session, event);
  }

  // 3. Other non-money events
  if (!MONEY_IN_TYPES.has(type) && !MONEY_OUT_TYPES.has(type)) {
    session.history.push(event);
    return { status: 200, body: ACK_RESPONSE };
  }

  // 4. Money events — exact 7-step pipeline (Problem Statement §10.2)
  const account = session.accounts.get(event.account_id);

  // Step 1: Money coming in (always credited, even into a frozen account; no rules)
  if (MONEY_IN_TYPES.has(type)) {
    account.balance += event.amount;
    session.history.push(event);
    return {
      status: 200,
      body: {
        decision: "APPROVE",
        reason_codes: ["NONE"],
        matched_rules: [],
        actions: [],
        balance_after: account.balance,
        explanation: `Credited incoming ${event.amount} Taka via ${type}.`,
      },
    };
  }

  // Step 2: Frozen account
  if (account.frozen) {
    session.history.push(event);
    return {
      status: 200,
      body: {
        decision: "DECLINE",
        reason_codes: ["ACCOUNT_FROZEN"],
        matched_rules: [],
        actions: [],
        balance_after: account.balance,
        explanation: `Declined ${type} of ${event.amount} Taka because account ${account.accountId} is frozen.`,
      },
    };
  }

  // Step 3: Funds check
  if (account.balance < event.amount) {
    session.history.push(event);
    return {
      status: 200,
      body: {
        decision: "DECLINE",
        reason_codes: ["INSUFFICIENT_FUNDS"],
        matched_rules: [],
        actions: [],
        balance_after: account.balance,
        explanation: `Declined ${type} of ${event.amount} Taka due to insufficient balance (${account.balance}).`,
      },
    };
  }

  // Step 4: Rule engine
  const activeRuleset = session.activeRuleset || {
    version: "empty",
    default: { decision: "APPROVE", reason: "NONE" },
    rules: [],
  };

  const { responseFacts, resolveFact } = computeEventFacts(session, event, activeRuleset);
  const matched = [];

  for (const rule of activeRuleset.rules) {
    if (!rule.enabled) continue;
    if (evaluateCondition(rule.when, resolveFact)) {
      matched.push(rule);
      if (rule.stop) break;
    }
  }

  let { decision, reason_codes, matched_rules } = combineOutcome(matched, activeRuleset.default);

  // Step 5: Hold capacity (Dhaka clock hour)
  let holdCapacityExceeded = false;
  if (decision === "HOLD") {
    const hourKey = getDhakaHourKey(event.ts);
    const used = session.holdCountByHour.get(hourKey) ?? 0;
    if (used >= session.config.hold_capacity_per_hour) {
      decision = "APPROVE";
      reason_codes = ["HOLD_CAPACITY_EXCEEDED"];
      holdCapacityExceeded = true;
    } else {
      session.holdCountByHour.set(hourKey, used + 1);
    }
  }

  // Step 6: Freeze action
  let actions = [];
  if (
    decision === "DECLINE" &&
    matched.some((r) => r.then.decision === "DECLINE" && r.then.freeze === true)
  ) {
    account.frozen = true;
    actions = [{ type: "FREEZE", account_id: event.account_id }];
  }

  // Step 7: Apply ledger effect and store
  if (decision === "APPROVE") {
    account.balance -= event.amount;
    if (type === "TRANSFER" && event.rail === "INTERNAL") {
      const receiver = session.accounts.get(event.counterparty.account_id);
      if (receiver) receiver.balance += event.amount;
    }
  } else if (decision === "HOLD") {
    account.balance -= event.amount;
    session.holds.set(event.seq, {
      seq: event.seq,
      accountId: event.account_id,
      amount: event.amount,
      status: "OPEN",
      isInternal: type === "TRANSFER" && event.rail === "INTERNAL",
      receiverAccountId: type === "TRANSFER" ? event.counterparty.account_id : null,
    });
  }

  session.history.push(event);

  const ruleLabel = matched_rules.length > 0 ? matched_rules.join(", ") : "default";
  const capNote = holdCapacityExceeded ? " [overridden by HOLD_CAPACITY_EXCEEDED]" : "";
  const explanation = `${decision} by ${ruleLabel} (${reason_codes.join(", ")})${capNote}; facts: ${formatFactsSummary(responseFacts)}.`;

  return {
    status: 200,
    body: {
      decision,
      reason_codes,
      matched_rules,
      actions,
      balance_after: account.balance,
      facts: responseFacts,
      explanation,
    },
  };
}
