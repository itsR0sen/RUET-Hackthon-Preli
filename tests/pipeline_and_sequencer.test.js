import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { SessionManager } from "../src/session.js";
import { parseDhakaTimestamp } from "../src/validate.js";

// Hand-compiled rules matching Rule Language p. 8 for Night 0 deterministic unit test
async function mockNight0Compiler(rawRuleset) {
  if (rawRuleset.version === "FAIL_ME") {
    throw new Error("Simulated compile error");
  }
  const compiled = rawRuleset.rules
    .filter((r) => r.enabled !== false)
    .map((r) => {
      if (r.id === "R-ATO-02") {
        return {
          id: r.id,
          priority: r.priority,
          enabled: true,
          when: {
            all: [
              { fact: "f.mins_since_sim_swap", op: "lte", value: 60 },
              { fact: "counterparty.is_new", op: "eq", value: true },
              {
                any: [
                  { fact: "event.amount", op: "gte", value: 50000 },
                  { fact: "f.out_count_10m", op: "gte", value: 1 },
                ],
              },
            ],
          },
          then: { decision: "DECLINE", reason: "ACCOUNT_TAKEOVER", freeze: true },
          stop: true,
        };
      }
      if (r.id === "R-ATO-03") {
        return {
          id: r.id,
          priority: r.priority,
          enabled: true,
          when: {
            all: [
              { fact: "f.failed_logins_45m", op: "gte", value: 2 },
              { fact: "f.mins_since_sim_swap", op: "lte", value: 60 },
            ],
          },
          then: { decision: "HOLD", reason: "ACCOUNT_TAKEOVER", freeze: false },
          stop: false,
        };
      }
      if (r.id === "R-HOLD-ALL") {
        return {
          id: r.id,
          priority: r.priority,
          enabled: true,
          when: { all: [] },
          then: { decision: "HOLD", reason: "MULE_ACTIVITY", freeze: false },
          stop: true,
        };
      }
      if (r.id === "R-FREEZE-ALL") {
        return {
          id: r.id,
          priority: r.priority,
          enabled: true,
          when: { all: [] },
          then: { decision: "DECLINE", reason: "ACCOUNT_TAKEOVER", freeze: true },
          stop: true,
        };
      }
      return {
        id: r.id,
        priority: r.priority,
        enabled: true,
        when: { any: [] },
        then: { decision: "APPROVE", reason: "NONE", freeze: false },
        stop: false,
      };
    });
  return { version: rawRuleset.version, default: rawRuleset.default, rules: compiled };
}

function send(mgr, ev) {
  return mgr.handleEvent(structuredClone(ev), parseDhakaTimestamp(ev.ts));
}

describe("Night 0 Replay, Sequencer, Ledger, Idempotency & Concurrency", () => {
  it("replays official Night_Watch_Night_0.json with out-of-order [4, 3] wave identically", async () => {
    const night0 = JSON.parse(fs.readFileSync("problem_set/Night_Watch_Night_0.json", "utf8"));
    const mgr = new SessionManager({ compileRuleset: mockNight0Compiler });

    // Deliveries: seq 1, seq 2, then ooo [4, 3], then 5, 6, 7
    const d = night0.deliveries;
    const r1 = await send(mgr, d[0].event);
    assert.deepEqual(r1, { status: 200, body: d[0].body });

    const r2 = await send(mgr, d[1].event);
    assert.deepEqual(r2, { status: 200, body: d[1].body });

    // Fire seq 4 before seq 3 concurrently!
    const p4 = send(mgr, d[3].event);
    await new Promise((r) => setTimeout(r, 30));
    const p3 = send(mgr, d[2].event);
    const [r4, r3] = await Promise.all([p4, p3]);
    assert.deepEqual(r3, { status: 200, body: d[2].body });
    assert.deepEqual(r4, { status: 200, body: d[3].body });

    const r5 = await send(mgr, d[4].event);
    assert.deepEqual(r5, { status: 200, body: d[4].body });

    const r6 = await send(mgr, d[5].event);
    assert.equal(r6.status, 200);
    assert.equal(r6.body.decision, d[5].body.decision);
    assert.deepEqual(r6.body.reason_codes, d[5].body.reason_codes);
    assert.deepEqual(r6.body.matched_rules, d[5].body.matched_rules);
    assert.deepEqual(r6.body.actions, d[5].body.actions);
    assert.equal(r6.body.balance_after, d[5].body.balance_after);
    assert.deepEqual(r6.body.facts, d[5].body.facts);

    const r7 = await send(mgr, d[6].event);
    assert.deepEqual(r7, { status: 200, body: d[6].body });

    // Duplicate of seq 6 returns EXACT first response, mismatched payload -> 409 PAYLOAD_MISMATCH
    const dup6 = await send(mgr, d[5].event);
    assert.deepEqual(dup6, r6);
    const bad6 = structuredClone(d[5].event);
    bad6.amount = 999;
    const mis6 = await send(mgr, bad6);
    assert.deepEqual(mis6, { status: 409, body: { error: "PAYLOAD_MISMATCH" } });
  });

  it("handles dropped seq via gap_timeout_ms and returns 409 STALE_SEQ for late copy", async () => {
    const mgr = new SessionManager({ compileRuleset: mockNight0Compiler });
    await send(mgr, {
      session_id: "S-GAP",
      seq: 1,
      type: "SESSION_START",
      ts: "2026-12-10T22:00:00+06:00",
      received_at: "2026-12-10T22:00:00+06:00",
      config: {
        night_start: "2026-12-10T22:00:00+06:00",
        night_end: "2026-12-11T04:00:00+06:00",
        hold_capacity_per_hour: 5,
        gap_timeout_ms: 80, // Fast timeout for unit test
        accounts: [{ account_id: "A-1", customer_id: "C-1", balance: 10000 }],
        rules: { version: "R-1", default: { decision: "APPROVE", reason: "NONE" }, rules: [] },
      },
    });

    // Skip seq 2, send seq 3
    const r3 = await send(mgr, {
      session_id: "S-GAP",
      seq: 3,
      type: "SESSION_END",
      ts: "2026-12-10T22:05:00+06:00",
      received_at: "2026-12-10T22:05:00+06:00",
    });
    assert.equal(r3.status, 200);

    // Now late seq 2 arrives -> 409 STALE_SEQ
    const r2 = await send(mgr, {
      session_id: "S-GAP",
      seq: 2,
      type: "SIM_SWAP",
      ts: "2026-12-10T22:02:00+06:00",
      received_at: "2026-12-10T22:10:00+06:00",
      customer: { id: "C-1", segment: "GENERAL", age_band: "26-35", account_age_days: 10, last_active_days: 1, avg_monthly_out: 1000, home_geo: "Dhaka" },
    });
    assert.deepEqual(r2, { status: 409, body: { error: "STALE_SEQ" } });
  });

  it("enforces HOLD capacity, ANALYST_VERDICT (LEGIT INTERNAL credit + FRAUD release & confirmed_fraud), FREEZE, and 30-request rush concurrency", async () => {
    const mgr = new SessionManager({ compileRuleset: mockNight0Compiler });
    const cust = { id: "C-1", segment: "SALARIED", age_band: "26-35", account_age_days: 100, last_active_days: 1, avg_monthly_out: 10000, home_geo: "Dhaka" };

    await send(mgr, {
      session_id: "S-LEDGER",
      seq: 1,
      type: "SESSION_START",
      ts: "2026-12-10T22:00:00+06:00",
      received_at: "2026-12-10T22:00:00+06:00",
      config: {
        night_start: "2026-12-10T22:00:00+06:00",
        night_end: "2026-12-11T04:00:00+06:00",
        hold_capacity_per_hour: 1,
        gap_timeout_ms: 1500,
        accounts: [
          { account_id: "A-1", customer_id: "C-1", balance: 10000 },
          { account_id: "A-2", customer_id: "C-2", balance: 1000 },
        ],
        rules: {
          version: "R-1",
          default: { decision: "APPROVE", reason: "NONE" },
          rules: [{ id: "R-HOLD-ALL", priority: 1, enabled: true, text: "hold all" }],
        },
      },
    });

    // seq 2: INTERNAL transfer 3000 -> HELD (uses the 1 hold slot for hour 22)
    const r2 = await send(mgr, {
      session_id: "S-LEDGER",
      seq: 2,
      type: "TRANSFER",
      ts: "2026-12-10T22:10:00+06:00",
      received_at: "2026-12-10T22:10:00+06:00",
      customer: cust,
      account_id: "A-1",
      amount: 3000,
      rail: "INTERNAL",
      device_id: "D-1",
      geo: "Dhaka",
      counterparty: { account_id: "A-2", bank: "Byte City", name: "B", first_seen: null },
    });
    assert.equal(r2.body.decision, "HOLD");
    assert.equal(r2.body.balance_after, 7000);
    // Receiver A-2 NOT credited yet!
    assert.equal(mgr.sessions.get("S-LEDGER").ledger.getAvailableBalance("A-2"), 1000);

    // seq 3: Next transfer in same hour -> HOLD_CAPACITY_EXCEEDED -> APPROVE, matched_rules kept!
    const r3 = await send(mgr, {
      session_id: "S-LEDGER",
      seq: 3,
      type: "TRANSFER",
      ts: "2026-12-10T22:20:00+06:00",
      received_at: "2026-12-10T22:20:00+06:00",
      customer: cust,
      account_id: "A-1",
      amount: 2000,
      rail: "NPSB",
      device_id: "D-1",
      geo: "Dhaka",
      counterparty: { account_id: "X-BAD", bank: "Other", name: "Bad", first_seen: null },
    });
    assert.equal(r3.body.decision, "APPROVE");
    assert.deepEqual(r3.body.reason_codes, ["HOLD_CAPACITY_EXCEEDED"]);
    assert.deepEqual(r3.body.matched_rules, ["R-HOLD-ALL"]);
    assert.equal(r3.body.balance_after, 5000);

    // seq 4: ANALYST_VERDICT LEGIT on seq 2 -> credits A-2 (+3000 -> 4000)
    await send(mgr, {
      session_id: "S-LEDGER",
      seq: 4,
      type: "ANALYST_VERDICT",
      ts: "2026-12-10T22:25:00+06:00",
      received_at: "2026-12-10T22:25:00+06:00",
      ref_seq: 2,
      verdict: "LEGIT",
    });
    assert.equal(mgr.sessions.get("S-LEDGER").ledger.getAvailableBalance("A-2"), 4000);

    // seq 5: ANALYST_VERDICT FRAUD on seq 3 (which was APPROVED, not HELD) -> no refund, but X-BAD is confirmed_fraud!
    await send(mgr, {
      session_id: "S-LEDGER",
      seq: 5,
      type: "ANALYST_VERDICT",
      ts: "2026-12-10T22:26:00+06:00",
      received_at: "2026-12-10T22:26:00+06:00",
      ref_seq: 3,
      verdict: "FRAUD",
    });
    assert.equal(mgr.sessions.get("S-LEDGER").ledger.getAvailableBalance("A-1"), 5000);
    assert.equal(mgr.sessions.get("S-LEDGER").ledger.isConfirmedFraudPayee("X-BAD"), true);

    // seq 6: Failed RULES_UPDATE -> 422 takes turn, duplicate gets 422, previous ruleset stays
    const badUpd = {
      session_id: "S-LEDGER",
      seq: 6,
      type: "RULES_UPDATE",
      ts: "2026-12-10T22:27:00+06:00",
      received_at: "2026-12-10T22:27:00+06:00",
      rules: { version: "FAIL_ME", default: { decision: "APPROVE", reason: "NONE" }, rules: [] },
    };
    const r6 = await send(mgr, badUpd);
    assert.deepEqual(r6, { status: 422, body: { error: "COMPILATION_FAILED" } });
    assert.deepEqual(await send(mgr, badUpd), r6);

    // 30-request single-account rush burst on a fresh session (balance 5000, 30 x 1000 -> 5 APPROVE, 25 INSUFFICIENT_FUNDS)
    await send(mgr, {
      session_id: "S-RUSH",
      seq: 1,
      type: "SESSION_START",
      ts: "2026-12-10T22:00:00+06:00",
      received_at: "2026-12-10T22:00:00+06:00",
      config: {
        night_start: "2026-12-10T22:00:00+06:00",
        night_end: "2026-12-11T04:00:00+06:00",
        hold_capacity_per_hour: 5,
        gap_timeout_ms: 1500,
        accounts: [{ account_id: "A-R", customer_id: "C-1", balance: 5000 }],
        rules: { version: "R-1", default: { decision: "APPROVE", reason: "NONE" }, rules: [] },
      },
    });
    const rushPromises = [];
    for (let s = 2; s <= 31; s++) {
      const mm = String(s).padStart(2, "0");
      rushPromises.push(
        send(mgr, {
          session_id: "S-RUSH",
          seq: s,
          type: "BILL_PAY",
          ts: `2026-12-10T22:${mm}:00+06:00`,
          received_at: `2026-12-10T22:${mm}:00+06:00`,
          customer: cust,
          account_id: "A-R",
          amount: 1000,
          biller_category: "ELECTRICITY",
        })
      );
    }
    const rushResults = await Promise.all(rushPromises);
    const approved = rushResults.filter((r) => r.body.decision === "APPROVE");
    const declined = rushResults.filter((r) => r.body.reason_codes[0] === "INSUFFICIENT_FUNDS");
    assert.equal(approved.length, 5);
    assert.equal(declined.length, 25);
    assert.equal(mgr.sessions.get("S-RUSH").ledger.getAvailableBalance("A-R"), 0);
  });
});
