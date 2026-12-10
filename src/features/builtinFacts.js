import { MONEY_OUT_TYPES } from "../constants.js";
import { getDhakaCalendarDayDiff, getDhakaHour, parseTsToSec } from "../utils/time.js";

export const BUILTIN_FACT_NAMES = new Set([
  "account.balance",
  "txn.hour",
  "txn.geo_is_home",
  "txn.amount_pct_of_monthly_avg",
  "counterparty.is_new",
  "counterparty.first_seen_days",
  "counterparty.confirmed_fraud",
  "counterparty.mins_since_beneficiary_add",
]);

/**
 * Computes a built-in fact for the current event, returning null if missing/inapplicable.
 */
export function computeBuiltinFact(name, session, event) {
  const isMoneyOut = MONEY_OUT_TYPES.has(event.type);
  const isTransfer = event.type === "TRANSFER";

  switch (name) {
    case "account.balance": {
      if (!isMoneyOut) return null;
      const acc = session.accounts.get(event.account_id);
      return acc ? acc.balance : null;
    }
    case "txn.hour": {
      if (!isMoneyOut) return null;
      return getDhakaHour(event.ts);
    }
    case "txn.geo_is_home": {
      if (!isMoneyOut) return null;
      if (typeof event.geo !== "string" || typeof event.customer?.home_geo !== "string") {
        return null;
      }
      return event.geo === event.customer.home_geo;
    }
    case "txn.amount_pct_of_monthly_avg": {
      if (!isMoneyOut) return null;
      const denom = BigInt(Math.max(1, event.customer.avg_monthly_out));
      return Number((BigInt(event.amount) * 100n) / denom);
    }
    case "counterparty.is_new": {
      if (!isTransfer) return null;
      return event.counterparty.first_seen === null;
    }
    case "counterparty.first_seen_days": {
      if (!isTransfer || event.counterparty.first_seen === null) return null;
      return getDhakaCalendarDayDiff(event.ts, event.counterparty.first_seen);
    }
    case "counterparty.confirmed_fraud": {
      if (!isTransfer) return null;
      return session.confirmedFraudPayees.has(event.counterparty.account_id);
    }
    case "counterparty.mins_since_beneficiary_add": {
      if (!isTransfer) return null;
      const custId = event.customer?.id;
      const payeeAcc = event.counterparty?.account_id;
      if (!custId || !payeeAcc) return null;
      const curSec = parseTsToSec(event.ts);
      for (let i = session.history.length - 1; i >= 0; i--) {
        const h = session.history[i];
        if (
          h.type === "BENEFICIARY_ADD" &&
          h.customer?.id === custId &&
          h.beneficiary?.account_id === payeeAcc
        ) {
          return Math.floor((curSec - parseTsToSec(h.ts)) / 60);
        }
      }
      return null;
    }
    default:
      return null;
  }
}
