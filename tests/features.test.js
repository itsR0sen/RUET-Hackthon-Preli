import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { computeBuiltinFact, computeFeature } from "../src/features.js";
import { Ledger } from "../src/ledger.js";
import { parseDhakaTimestamp } from "../src/validate.js";

function ev(type, ts, extra = {}) {
  return { type, _tsSec: parseDhakaTimestamp(ts), ...extra };
}

describe("Facts & Features Engine (RL §1.5–1.6, §2)", () => {
  it("computes Dhaka calendar first_seen_days, txn.hour, amount_pct_of_monthly_avg, mins_since_beneficiary_add", () => {
    const ledger = new Ledger({
      hold_capacity_per_hour: 5,
      accounts: [{ account_id: "A-1", customer_id: "C-1", balance: 40000 }],
    });
    const history = [
      ev("BENEFICIARY_ADD", "2026-12-10T22:00:00+06:00", {
        customer: { id: "C-1" },
        beneficiary: { account_id: "X-9" },
      }),
    ];
    const cur = ev("TRANSFER", "2026-12-11T00:15:59+06:00", {
      account_id: "A-1",
      amount: 500,
      customer: { id: "C-1", avg_monthly_out: 0, home_geo: "Dhaka" },
      geo: "Chattogram",
      counterparty: { account_id: "X-9", first_seen: "2026-12-10" },
    });

    assert.equal(computeBuiltinFact("txn.hour", cur, history, ledger), 0);
    assert.equal(computeBuiltinFact("txn.geo_is_home", cur, history, ledger), false);
    assert.equal(computeBuiltinFact("txn.amount_pct_of_monthly_avg", cur, history, ledger), 50000);
    assert.equal(computeBuiltinFact("counterparty.first_seen_days", cur, history, ledger), 1);
    assert.equal(computeBuiltinFact("counterparty.mins_since_beneficiary_add", cur, history, ledger), 135);
    assert.equal(computeBuiltinFact("account.balance", cur, history, ledger), 40000);
  });

  it("enforces inclusive window [t-W, t], includeCurrent, missing key -> null, and last_memo strictness", () => {
    const history = [
      ev("TRANSFER", "2026-12-10T22:00:00+06:00", { account_id: "A-1", amount: 1000, memo: "old" }),
      ev("TRANSFER", "2026-12-10T22:10:00+06:00", { account_id: "A-1", amount: 2000, memo: null }),
      ev("MFS_CASHOUT", "2026-12-10T22:00:00+06:00", { account_id: "A-1", agent_id: "AG-1", amount: 500 }),
    ];
    const cur = ev("MFS_CASHOUT", "2026-12-10T22:30:00+06:00", {
      account_id: "A-1",
      agent_id: "AG-2",
      amount: 3000,
    });

    // Window [22:00, 22:30] inclusive includes 22:00 events!
    assert.equal(computeFeature("f.out_count_30m", cur, history), 3);
    assert.equal(computeFeature("f.out_sum_30m", cur, history), 3500);
    assert.equal(computeFeature("f.out_sum_30m_inc", cur, history), 6500);
    // Current event counts for f.agents_90m -> AG-1 + AG-2 = 2
    assert.equal(computeFeature("f.agents_90m", cur, history), 2);
    // Latest earlier TRANSFER had memo: null -> f.last_memo MUST be null (not "old")!
    assert.equal(computeFeature("f.last_memo", cur, history), null);
    // Current MFS_CASHOUT lacks card_id -> f.card_30m MUST be null (missing), NOT 0!
    assert.equal(computeFeature("f.card_30m", cur, history), null);
  });

  it("ignores unknown extra geo field on CARD_TXN for txn.geo_is_home", () => {
    const ledger = new Ledger({
      hold_capacity_per_hour: 5,
      accounts: [{ account_id: "A-1", customer_id: "C-1", balance: 40000 }],
    });
    const cardWithExtraGeo = ev("CARD_TXN", "2026-12-10T22:30:00+06:00", {
      account_id: "A-1",
      amount: 500,
      customer: { id: "C-1", avg_monthly_out: 10000, home_geo: "Dhaka" },
      geo: "Dhaka", // Extra non-schema field on CARD_TXN must be ignored
    });
    assert.equal(computeBuiltinFact("txn.geo_is_home", cardWithExtraGeo, [], ledger), null);
  });
});
