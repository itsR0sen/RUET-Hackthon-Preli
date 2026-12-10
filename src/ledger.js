/**
 * Bank Ledger State per Session (Problem Statement §10.1, §10.3–10.5).
 * Tracks available balances, open holds, frozen accounts, hourly hold capacity,
 * and confirmed fraud payees.
 */

import { dhakaHourBucket } from "./features.js";

export class Ledger {
  constructor(config) {
    this.holdCapacityPerHour = config.hold_capacity_per_hour;
    /** @type {Map<string, { accountId: string, customerId: string, balance: number, frozen: boolean }>} */
    this.accounts = new Map();
    for (const acc of config.accounts) {
      this.accounts.set(acc.account_id, {
        accountId: acc.account_id,
        customerId: acc.customer_id,
        balance: acc.balance,
        frozen: false,
      });
    }
    /** @type {Set<string>} */
    this.accountIds = new Set(this.accounts.keys());
    /** @type {Map<string, number>} Dhaka YYYY-MM-DD:HH -> final HOLD count */
    this.hourlyHolds = new Map();
    /**
     * Open holds indexed by seq.
     * @type {Map<number, { accountId: string, amount: number, isInternal: boolean, receiverId: string | null, open: boolean }>}
     */
    this.holdsBySeq = new Map();
    /** @type {Set<string>} */
    this.confirmedFraudPayees = new Set();
  }

  getAvailableBalance(accountId) {
    const acc = this.accounts.get(accountId);
    return acc ? acc.balance : null;
  }

  isFrozen(accountId) {
    const acc = this.accounts.get(accountId);
    return acc ? acc.frozen : false;
  }

  freezeAccount(accountId) {
    const acc = this.accounts.get(accountId);
    if (acc) acc.frozen = true;
  }

  credit(accountId, amount) {
    const acc = this.accounts.get(accountId);
    if (acc) acc.balance += amount;
  }

  debit(accountId, amount) {
    const acc = this.accounts.get(accountId);
    if (acc) acc.balance -= amount;
  }

  hasHoldCapacity(tsSec) {
    const bucket = dhakaHourBucket(tsSec);
    const used = this.hourlyHolds.get(bucket) || 0;
    return used < this.holdCapacityPerHour;
  }

  consumeHoldCapacity(tsSec) {
    const bucket = dhakaHourBucket(tsSec);
    const used = this.hourlyHolds.get(bucket) || 0;
    this.hourlyHolds.set(bucket, used + 1);
  }

  recordOpenHold(seq, event) {
    const isInternal = event.type === "TRANSFER" && event.rail === "INTERNAL";
    this.holdsBySeq.set(seq, {
      accountId: event.account_id,
      amount: event.amount,
      isInternal,
      receiverId: isInternal ? event.counterparty.account_id : null,
      open: true,
    });
  }

  isConfirmedFraudPayee(payeeAccountId) {
    return this.confirmedFraudPayees.has(payeeAccountId);
  }

  /**
   * Apply ANALYST_VERDICT (PS §10.4).
   * @param {object} verdictEvent
   * @param {Map<number, object>} processedEventsBySeq
   */
  applyAnalystVerdict(verdictEvent, processedEventsBySeq) {
    const refSeq = verdictEvent.ref_seq;
    const verdict = verdictEvent.verdict;
    const refEvent = processedEventsBySeq.get(refSeq);

    // 1. FRAUD on any processed TRANSFER marks its payee confirmed_fraud,
    // regardless of the original decision on that transfer (PS §10.4).
    if (verdict === "FRAUD" && refEvent && refEvent.type === "TRANSFER") {
      this.confirmedFraudPayees.add(refEvent.counterparty.account_id);
    }

    // 2. Money effect only if ref_seq was an open HOLD (PS §10.4).
    const hold = this.holdsBySeq.get(refSeq);
    if (!hold || !hold.open) {
      return;
    }

    hold.open = false;
    if (verdict === "FRAUD") {
      // Release reserved amount back to sender
      this.credit(hold.accountId, hold.amount);
    } else if (verdict === "LEGIT") {
      // Reservation becomes a final debit; INTERNAL transfer credits receiver
      if (hold.isInternal && hold.receiverId) {
        this.credit(hold.receiverId, hold.amount);
      }
    }
  }
}
