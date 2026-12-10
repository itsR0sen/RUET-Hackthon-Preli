/**
 * Per-Session State, Idempotency Gate, Out-of-Order Sequencer & Gap Timer
 * (Problem Statement §6, §8.4, §10; Rule Language §1.8).
 */

import { Ledger } from "./ledger.js";
import { ACK_BODY, isMoneyEvent, runMoneyPipeline } from "./pipeline.js";
import { hashPayload, validateSessionAccounts } from "./validate.js";

function createDeferred() {
  let resolve;
  const promise = new Promise((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

export class SessionState {
  constructor(sessionId, config, compileRuleset) {
    this.sessionId = sessionId;
    this.config = config;
    this.gapTimeoutMs = config.gap_timeout_ms;
    this.compileRuleset = compileRuleset;

    this.ledger = new Ledger(config);
    // Initial default-only ruleset in case SESSION_START compilation fails (RL §1.8)
    this.ruleset = {
      version: config.rules?.version || "default",
      default: config.rules?.default || { decision: "APPROVE", reason: "NONE" },
      rules: [],
    };

    this.nextSeq = 1;
    this.processing = false;
    this.gapTimer = null;
    this.gapTimerForSeq = null;

    /** @type {Map<number, { status: number, body: object, payloadHash: string }>} */
    this.replies = new Map();
    /** @type {Set<number>} */
    this.givenUp = new Set();
    /** @type {Map<number, { seq: number, event: object, payloadHash: string, promise: Promise<any>, resolve: Function }>} */
    this.inFlight = new Map();
    /** @type {Map<number, { seq: number, event: object, payloadHash: string, promise: Promise<any>, resolve: Function }>} */
    this.parked = new Map();

    /** Valid, non-duplicate, processed events in seq order (RL §1.6) */
    this.history = [];
    /** @type {Map<number, object>} */
    this.eventsBySeq = new Map();
    this.ended = false;
    this.lastActivityAt = Date.now();
  }

  clearGapTimer() {
    if (this.gapTimer !== null) {
      clearTimeout(this.gapTimer);
      this.gapTimer = null;
      this.gapTimerForSeq = null;
    }
  }

  ensureGapTimer() {
    if (this.parked.size === 0) {
      this.clearGapTimer();
      return;
    }
    if (this.gapTimer !== null && this.gapTimerForSeq === this.nextSeq) {
      return; // Already timing this exact missing seq
    }
    this.clearGapTimer();
    const missingSeq = this.nextSeq;
    this.gapTimerForSeq = missingSeq;

    this.gapTimer = setTimeout(() => {
      this.gapTimer = null;
      this.gapTimerForSeq = null;
      if (this.processing || this.parked.size === 0 || this.parked.has(this.nextSeq)) {
        return;
      }
      let minParked = Infinity;
      for (const s of this.parked.keys()) {
        if (s < minParked) minParked = s;
      }
      if (!Number.isFinite(minParked) || minParked <= this.nextSeq) return;
      for (let s = this.nextSeq; s < minParked; s++) {
        this.givenUp.add(s);
      }
      this.nextSeq = minParked;
      this.scheduleDrain();
    }, this.gapTimeoutMs);
    if (typeof this.gapTimer.unref === "function") {
      this.gapTimer.unref();
    }
  }

  enqueue(event, payloadHash) {
    this.lastActivityAt = Date.now();
    const seq = event.seq;

    // 1. Already completed?
    if (this.replies.has(seq)) {
      const stored = this.replies.get(seq);
      if (stored.payloadHash !== payloadHash) {
        return Promise.resolve({ status: 409, body: { error: "PAYLOAD_MISMATCH" } });
      }
      return Promise.resolve({ status: stored.status, body: stored.body });
    }

    // 2. Currently in-flight or parked?
    if (this.inFlight.has(seq)) {
      const active = this.inFlight.get(seq);
      if (active.payloadHash !== payloadHash) {
        return Promise.resolve({ status: 409, body: { error: "PAYLOAD_MISMATCH" } });
      }
      return active.promise;
    }

    // 3. Stale (dropped/given up or behind nextSeq)?
    if (this.givenUp.has(seq) || seq < this.nextSeq) {
      return Promise.resolve({ status: 409, body: { error: "STALE_SEQ" } });
    }

    // 4. Park and trigger drain
    const { promise, resolve } = createDeferred();
    const entry = { seq, event, payloadHash, promise, resolve };
    this.inFlight.set(seq, entry);
    this.parked.set(seq, entry);
    this.scheduleDrain();
    return promise;
  }

  scheduleDrain() {
    if (this.processing) return;
    this._drain().catch(() => {
      this.processing = false;
    });
  }

  async _drain() {
    if (this.processing) return;
    this.processing = true;
    try {
      while (this.parked.has(this.nextSeq)) {
        this.clearGapTimer();
        const entry = this.parked.get(this.nextSeq);
        this.parked.delete(this.nextSeq);

        let reply;
        try {
          reply = await this._processSingleEvent(entry.event);
        } catch (err) {
          console.error(`[session ${this.sessionId}] unexpected error on seq ${entry.seq}:`, err?.message || err);
          this.inFlight.delete(entry.seq);
          entry.resolve({ status: 500, body: { error: "INTERNAL_ERROR" } });
          continue;
        }
        this.replies.set(entry.seq, {
          status: reply.status,
          body: reply.body,
          payloadHash: entry.payloadHash,
        });
        this.inFlight.delete(entry.seq);
        this.nextSeq = entry.seq + 1;
        this.lastActivityAt = Date.now();
        if (entry.event.type === "SESSION_END") {
          this.ended = true;
        }
        entry.resolve(reply);
      }
    } finally {
      this.processing = false;
    }

    // If parked events still wait for a missing nextSeq, arm gap timer
    if (this.parked.size > 0) {
      if (this.parked.has(this.nextSeq)) {
        this.scheduleDrain();
      } else {
        this.ensureGapTimer();
      }
    }
  }

  async _processSingleEvent(event) {
    // SESSION_START or RULES_UPDATE -> compile ruleset
    if (event.type === "SESSION_START" || event.type === "RULES_UPDATE") {
      const rawRuleset =
        event.type === "SESSION_START" ? event.config.rules : event.rules;
      try {
        const compiled = await this.compileRuleset(rawRuleset);
        this.ruleset = compiled;
        this.history.push(event);
        this.eventsBySeq.set(event.seq, event);
        return { status: 200, body: { ...ACK_BODY } };
      } catch (_err) {
        // RL §1.8: 422 takes seq's turn; SESSION_START keeps default-only,
        // RULES_UPDATE keeps previous ruleset.
        return { status: 422, body: { error: "COMPILATION_FAILED" } };
      }
    }

    // ANALYST_VERDICT
    if (event.type === "ANALYST_VERDICT") {
      this.ledger.applyAnalystVerdict(event, this.eventsBySeq);
      this.history.push(event);
      this.eventsBySeq.set(event.seq, event);
      return { status: 200, body: { ...ACK_BODY } };
    }

    // Money events (money-in & money-out)
    if (isMoneyEvent(event)) {
      const body = runMoneyPipeline(event, this);
      this.history.push(event);
      this.eventsBySeq.set(event.seq, event);
      return { status: 200, body };
    }

    // Non-money events (LOGIN, DEVICE_CHANGE, SIM_SWAP, PASSWORD_RESET, BENEFICIARY_ADD, SESSION_END)
    this.history.push(event);
    this.eventsBySeq.set(event.seq, event);
    return { status: 200, body: { ...ACK_BODY } };
  }
}

export class SessionManager {
  constructor({ compileRuleset }) {
    this.compileRuleset = compileRuleset;
    /** @type {Map<string, SessionState>} */
    this.sessions = new Map();
  }

  evictStaleSessions() {
    if (this.sessions.size <= 100) return;
    const cutoff = Date.now() - 30 * 60 * 1000;
    for (const [id, sess] of this.sessions.entries()) {
      if (sess.ended && !sess.processing && sess.parked.size === 0 && sess.lastActivityAt < cutoff) {
        sess.clearGapTimer();
        this.sessions.delete(id);
      }
    }
  }

  async handleEvent(event, tsSec) {
    const payloadHash = hashPayload(event);
    event._tsSec = tsSec;
    const sessionId = event.session_id;

    let session = this.sessions.get(sessionId);

    if (event.type === "SESSION_START") {
      if (event.seq !== 1) {
        return { status: 400, body: { error: "INVALID_FIELD" } };
      }
      if (!session) {
        this.evictStaleSessions();
        session = new SessionState(sessionId, event.config, this.compileRuleset);
        this.sessions.set(sessionId, session);
      }
      return session.enqueue(event, payloadHash);
    }

    if (!session) {
      return { status: 400, body: { error: "UNKNOWN_SESSION" } };
    }

    // Validate money event account references (PS §8.4 UNKNOWN_ACCOUNT)
    // Invalid 400 events change no state and do NOT consume their seq!
    const accErr = validateSessionAccounts(event, session.ledger.accountIds);
    if (accErr) {
      return { status: accErr.status, body: { error: accErr.error } };
    }

    return session.enqueue(event, payloadHash);
  }
}
