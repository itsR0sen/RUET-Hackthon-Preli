/**
 * Replay Harness for Night JSON files (e.g., problem_set/Night_Watch_Night_0.json).
 * Respects `waves` (firing ooo blocks concurrently in specified order) and compares
 * every graded field: HTTP status, decision, reason_codes, matched_rules, actions,
 * balance_after, and every key inside facts.
 *
 * Usage:
 *   node tools/replay.js problem_set/Night_Watch_Night_0.json --base http://localhost:8000
 */

import fs from "node:fs";
import assert from "node:assert/strict";

const args = process.argv.slice(2);
const filePath = args[0] || "problem_set/Night_Watch_Night_0.json";
const baseIdx = args.indexOf("--base");
const baseUrl = (baseIdx >= 0 && args[baseIdx + 1] ? args[baseIdx + 1] : "http://localhost:8000").replace(/\/$/, "");

const night = JSON.parse(fs.readFileSync(filePath, "utf8"));

async function sendDelivery(delivery, delayMs = 0) {
  if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
  const t0 = Date.now();
  const resp = await fetch(`${baseUrl}/decide`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(delivery.event),
  });
  const body = await resp.json();
  return { delivery, status: resp.status, body, ms: Date.now() - t0 };
}

function compareDelivery(result) {
  const { delivery, status, body, ms } = result;
  const expStatus = delivery.status;
  const expBody = delivery.body;
  const seq = delivery.event.seq;
  const type = delivery.event.type;
  const diffs = [];

  if (status !== expStatus) {
    diffs.push(`status: got ${status}, expected ${expStatus}`);
  }
  if (expStatus === 200) {
    for (const field of ["decision", "reason_codes", "matched_rules", "actions"]) {
      try {
        assert.deepStrictEqual(body[field], expBody[field]);
      } catch {
        diffs.push(`${field}: got ${JSON.stringify(body[field])}, expected ${JSON.stringify(expBody[field])}`);
      }
    }
    if (expBody.balance_after !== undefined) {
      if (body.balance_after !== expBody.balance_after) {
        diffs.push(`balance_after: got ${body.balance_after}, expected ${expBody.balance_after}`);
      }
    }
    if (expBody.facts !== undefined) {
      try {
        assert.deepStrictEqual(body.facts, expBody.facts);
      } catch {
        diffs.push(`facts: got ${JSON.stringify(body.facts)}, expected ${JSON.stringify(expBody.facts)}`);
      }
    }
  } else if (expBody && expBody.error && body.error !== expBody.error) {
    diffs.push(`error: got ${body.error}, expected ${expBody.error}`);
  }

  const tag = diffs.length === 0 ? "PASS" : "FAIL";
  console.log(`[${tag}] seq=${seq} ${type} -> HTTP ${status} (${ms}ms)`);
  for (const d of diffs) console.log(`       DIFF: ${d}`);
  return diffs.length === 0;
}

async function main() {
  // Health check first
  const h = await fetch(`${baseUrl}/health`);
  const hb = await h.json();
  if (h.status !== 200 || hb.status !== "ok") {
    console.error(`Health check FAILED: HTTP ${h.status} ${JSON.stringify(hb)}`);
    process.exit(1);
  }
  console.log(`[PASS] GET /health -> 200 {"status":"ok"} (${baseUrl})`);

  const deliveries = night.deliveries;
  const waves = night.waves || [];
  let allPassed = true;
  let i = 0;

  while (i < deliveries.length) {
    const d = deliveries[i];
    if (d.wave === "ooo") {
      const blockId = d.block;
      const group = [];
      while (i < deliveries.length && deliveries[i].wave === "ooo" && deliveries[i].block === blockId) {
        group.push(deliveries[i]);
        i++;
      }
      // Order per wave spec (e.g. [4, 3]) with 40ms stagger
      const waveDef = waves[blockId];
      const ordered = waveDef?.order
        ? waveDef.order.map((seq) => group.find((g) => g.event.seq === seq)).filter(Boolean)
        : group;
      const results = await Promise.all(
        ordered.map((item, idx) => sendDelivery(item, idx * 40))
      );
      for (const res of results) {
        if (!compareDelivery(res)) allPassed = false;
      }
    } else {
      const res = await sendDelivery(d);
      if (!compareDelivery(res)) allPassed = false;
      i++;
    }
  }

  console.log(allPassed ? "\nALL DELIVERIES PASSED!" : "\nSOME DELIVERIES FAILED!");
  process.exit(allPassed ? 0 : 1);
}

main().catch((err) => {
  console.error("Replay error:", err);
  process.exit(1);
});
