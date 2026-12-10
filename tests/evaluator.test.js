import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { evalCondition, evaluateRuleset } from "../src/evaluator.js";
import { validateCompiledRule } from "../src/compiler.js";
import { Ledger } from "../src/ledger.js";
import { parseDhakaTimestamp } from "../src/validate.js";

describe("Rule Evaluator (RL §1.3–1.5)", () => {
  it("enforces strict JSON types: bool !== number", () => {
    const facts = { "counterparty.is_new": true };
    const event = { type: "TRANSFER", amount: 5000 };
    assert.equal(
      evalCondition({ fact: "counterparty.is_new", op: "eq", value: 1 }, event, facts),
      false
    );
    assert.equal(
      evalCondition({ fact: "counterparty.is_new", op: "neq", value: 1 }, event, facts),
      false // Type mismatch -> false even for neq!
    );
    assert.equal(
      evalCondition({ fact: "counterparty.is_new", op: "eq", value: true }, event, facts),
      true
    );
  });

  it("treats missing facts as false for all operators except is_missing, and not flips false to true", () => {
    const facts = { "f.mins_since_sim_swap": null };
    const event = { type: "TRANSFER" };
    assert.equal(evalCondition({ fact: "f.mins_since_sim_swap", op: "is_missing", value: true }, event, facts), true);
    assert.equal(evalCondition({ fact: "f.mins_since_sim_swap", op: "neq", value: 10 }, event, facts), false);
    assert.equal(evalCondition({ fact: "f.mins_since_sim_swap", op: "not_in", value: [1, 2] }, event, facts), false);
    assert.equal(
      evalCondition({ not: { fact: "f.mins_since_sim_swap", op: "lte", value: 60 } }, event, facts),
      true
    );
    // Unknown keyword counts as missing
    assert.equal(evalCondition({ fact: "unknown.risk_score", op: "gt", value: 0 }, event, facts), false);
    assert.equal(evalCondition({ fact: "unknown.risk_score", op: "is_missing", value: true }, event, facts), true);
  });

  it("handles Unicode NFC + case-insensitive contains_any and empty collections", () => {
    // NFD decomposed string vs NFC
    const nfdMemo = "Cafe\u0301 জরুরি";
    const event = { type: "TRANSFER", memo: nfdMemo };
    assert.equal(
      evalCondition({ fact: "event.memo", op: "contains_any", value: ["caf\u00e9"] }, event, {}),
      true
    );
    assert.equal(
      evalCondition({ fact: "event.memo", op: "contains_any", value: ["জরুরি"] }, event, {}),
      true
    );
    assert.equal(
      evalCondition({ fact: "event.memo", op: "contains_any", value: [""] }, event, {}),
      true
    );
    assert.equal(evalCondition({ all: [] }, event, {}), true);
    assert.equal(evalCondition({ any: [] }, event, {}), false);
    assert.equal(evalCondition({ fact: "event.type", op: "in", value: [] }, event, {}), false);
    assert.equal(evalCondition({ fact: "event.type", op: "not_in", value: [] }, event, {}), true);
  });

  it("excludes disabled rules and unknown/event.* facts from output facts and respects priority/id/stop", () => {
    const ledger = new Ledger({
      hold_capacity_per_hour: 5,
      accounts: [{ account_id: "A-1", customer_id: "C-1", balance: 50000 }],
    });
    const event = {
      type: "TRANSFER",
      _tsSec: parseDhakaTimestamp("2026-12-10T23:20:00+06:00"),
      account_id: "A-1",
      amount: 15000,
      customer: { id: "C-1", avg_monthly_out: 30000, home_geo: "Dhaka" },
      geo: "Dhaka",
      counterparty: { account_id: "X-1", bank: "EBL", name: "A", first_seen: null },
    };
    const ruleset = {
      version: "R-T",
      default: { decision: "APPROVE", reason: "NONE" },
      rules: [
        {
          id: "R-B",
          priority: 10,
          enabled: true,
          when: { fact: "event.amount", op: "gte", value: 1000 },
          then: { decision: "DECLINE", reason: "MULE_ACTIVITY", freeze: true },
          stop: true,
        },
        {
          id: "R-A",
          priority: 10, // Same priority, R-A comes before R-B by codepoint!
          enabled: true,
          when: { fact: "counterparty.is_new", op: "eq", value: true },
          then: { decision: "HOLD", reason: "ACCOUNT_TAKEOVER", freeze: false },
          stop: false,
        },
        {
          id: "R-DISABLED",
          priority: 1,
          enabled: false,
          when: { fact: "txn.hour", op: "gte", value: 0 },
          then: { decision: "DECLINE", reason: "CARD_TESTING", freeze: false },
          stop: true,
        },
      ],
    };

    const res = evaluateRuleset(ruleset, event, [], ledger);
    assert.deepEqual(res.matched_rules, ["R-A", "R-B"]);
    assert.equal(res.decision, "DECLINE");
    assert.deepEqual(res.reason_codes, ["ACCOUNT_TAKEOVER", "MULE_ACTIVITY"]);
    assert.equal(res.freeze, true);
    assert.deepEqual(res.facts, { "counterparty.is_new": true }); // No event.amount, no txn.hour!
  });

  it("rejects hallucinated non-unknown fact keywords and accepts flexible freeze phrasing in validateCompiledRule", () => {
    const typoRule = {
      when: { fact: "f.out_count_60m", op: "gte", value: 1 },
      then: { decision: "DECLINE", reason: "ACCOUNT_TAKEOVER", freeze: true },
      stop: true,
    };
    const resTypo = validateCompiledRule(typoRule, "decline it as an account takeover, freezing the account, and don't check any further rules.");
    assert.equal(resTypo.ok, false);
    assert.match(resTypo.error, /Unknown fact keyword/);

    const validRule = {
      when: {
        all: [
          { fact: "f.out_cnt_60m", op: "gte", value: 1 },
          { fact: "unknown.risk_score", op: "gte", value: 80 },
        ],
      },
      then: { decision: "DECLINE", reason: "ACCOUNT_TAKEOVER", freeze: true },
      stop: true,
    };
    const resValid = validateCompiledRule(
      validRule,
      "decline it as an account takeover, freezing the account, and don't check any further rules."
    );
    assert.equal(resValid.ok, true);
    assert.equal(resValid.compiled.then.freeze, true);
    assert.equal(resValid.compiled.stop, true);

    const resNoFreeze = validateCompiledRule(
      validRule,
      "decline it as an account takeover, and don't check any further rules."
    );
    assert.equal(resNoFreeze.ok, true);
    assert.equal(resNoFreeze.compiled.then.freeze, false);
  });
});
