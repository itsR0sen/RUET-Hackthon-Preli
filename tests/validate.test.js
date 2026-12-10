import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { validateEventShape, parseDhakaTimestamp } from "../src/validate.js";

const VALID_CUSTOMER = {
  id: "C-1",
  segment: "SALARIED",
  age_band: "26-35",
  account_age_days: 100,
  last_active_days: 1,
  avg_monthly_out: 10000,
  home_geo: "Dhaka",
};

describe("validateEventShape", () => {
  it("rejects non-object bodies as MALFORMED_JSON", () => {
    assert.equal(validateEventShape(null).error, "MALFORMED_JSON");
    assert.equal(validateEventShape([]).error, "MALFORMED_JSON");
    assert.equal(validateEventShape("hi").error, "MALFORMED_JSON");
  });

  it("rejects missing or null required fields as MISSING_FIELD", () => {
    const res = validateEventShape({
      session_id: "S-1",
      seq: 2,
      type: "SIM_SWAP",
      ts: "2026-12-10T22:30:00+06:00",
      received_at: "2026-12-10T22:30:00+06:00",
      customer: null,
    });
    assert.equal(res.status, 400);
    assert.equal(res.error, "MISSING_FIELD");
  });

  it("rejects unknown event type as UNKNOWN_TYPE", () => {
    const res = validateEventShape({
      session_id: "S-1",
      seq: 2,
      type: "CRYPTO_BUY",
      ts: "2026-12-10T22:30:00+06:00",
      received_at: "2026-12-10T22:30:00+06:00",
    });
    assert.equal(res.error, "UNKNOWN_TYPE");
  });

  it("rejects booleans as integers, non-positive amounts, and bad timestamps", () => {
    assert.equal(parseDhakaTimestamp("2026-02-30T10:00:00+06:00"), null);
    assert.equal(parseDhakaTimestamp("2026-12-10T22:30:00Z"), null);

    const res1 = validateEventShape({
      session_id: "S-1",
      seq: true,
      type: "SESSION_END",
      ts: "2026-12-10T22:30:00+06:00",
      received_at: "2026-12-10T22:30:00+06:00",
    });
    assert.equal(res1.error, "INVALID_FIELD");

    const res2 = validateEventShape({
      session_id: "S-1",
      seq: 2,
      type: "BILL_PAY",
      ts: "2026-12-10T22:30:00+06:00",
      received_at: "2026-12-10T22:30:00+06:00",
      customer: VALID_CUSTOMER,
      account_id: "A-1",
      amount: 0,
      biller_category: "ELECTRICITY",
    });
    assert.equal(res2.error, "INVALID_FIELD");
  });

  it("requires counterparty.first_seen key (nullable) and ignores unknown extra fields", () => {
    const base = {
      session_id: "S-1",
      seq: 2,
      type: "TRANSFER",
      ts: "2026-12-10T22:30:00+06:00",
      received_at: "2026-12-10T22:30:00+06:00",
      customer: VALID_CUSTOMER,
      account_id: "A-1",
      amount: 500,
      rail: "NPSB",
      device_id: "D-1",
      geo: "Dhaka",
      counterparty: { account_id: "X-1", bank: "EBL", name: "Test" },
      extra_field_from_grader: 12345,
    };
    assert.equal(validateEventShape(base).error, "MISSING_FIELD");

    base.counterparty.first_seen = null;
    assert.equal(validateEventShape(base).ok, true);
  });

  it("treats empty string type as UNKNOWN_TYPE and rejects SESSION_START with seq !== 1", () => {
    const emptyType = validateEventShape({
      session_id: "S-1",
      seq: 2,
      type: "",
      ts: "2026-12-10T22:30:00+06:00",
      received_at: "2026-12-10T22:30:00+06:00",
    });
    assert.equal(emptyType.error, "UNKNOWN_TYPE");

    const badStart = validateEventShape({
      session_id: "S-1",
      seq: 2,
      type: "SESSION_START",
      ts: "2026-12-10T22:30:00+06:00",
      received_at: "2026-12-10T22:30:00+06:00",
      config: {
        night_start: "2026-12-10T22:00:00+06:00",
        night_end: "2026-12-11T04:00:00+06:00",
        hold_capacity_per_hour: 5,
        gap_timeout_ms: 1500,
        accounts: [{ account_id: "A-1", customer_id: "C-1", balance: 1000 }],
        rules: { version: "R-1", default: { decision: "APPROVE", reason: "NONE" }, rules: [] },
      },
    });
    assert.equal(badStart.error, "INVALID_FIELD");
  });
});
