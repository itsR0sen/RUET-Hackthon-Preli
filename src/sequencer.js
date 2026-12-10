import { ACK_RESPONSE, MONEY_TYPES } from "./constants.js";
import { payloadKey } from "./utils/canonicalJson.js";

function clearGapTimer(session) {
  if (session.gapTimer) {
    clearTimeout(session.gapTimer);
    session.gapTimer = null;
  }
}

/**
 * Fallback response if an unexpected bug throws during event processing,
 * so a seq never stays stuck in buffer or hangs the 8s HTTP request.
 */
function safeFallback(session, event) {
  if (!MONEY_TYPES.has(event.type)) {
    return { status: 200, body: ACK_RESPONSE };
  }
  const account = session.accounts.get(event.account_id);
  const def = session.activeRuleset?.default || { decision: "APPROVE", reason: "NONE" };
  return {
    status: 200,
    body: {
      decision: def.decision,
      reason_codes: [def.reason],
      matched_rules: [],
      actions: [],
      balance_after: account ? account.balance : 0,
      facts: {},
      explanation: "Fallback decision after unexpected processing error.",
    },
  };
}

function startGapTimer(session, store, processEventFn) {
  clearGapTimer(session);
  const timeoutMs = session.config?.gap_timeout_ms ?? 1500;
  session.gapTimer = setTimeout(() => {
    session.gapTimer = null;
    if (session.buffer.size === 0 || session.processing) return;
    let minBuffered = Infinity;
    for (const seq of session.buffer.keys()) {
      if (seq < minBuffered) minBuffered = seq;
    }
    if (minBuffered > session.nextExpectedSeq) {
      session.nextExpectedSeq = minBuffered;
    }
    drainSession(session, store, processEventFn);
  }, timeoutMs);
}

async function drainSession(session, store, processEventFn) {
  if (session.processing) return;
  session.processing = true;
  try {
    while (session.buffer.has(session.nextExpectedSeq)) {
      clearGapTimer(session);
      const entry = session.buffer.get(session.nextExpectedSeq);
      let result;
      try {
        result = await processEventFn(session, entry.event);
      } catch (err) {
        console.error(`[sequencer] Unhandled error on session=${session.sessionId} seq=${entry.seq}:`, err);
        result = safeFallback(session, entry.event);
      }

      session.processed.set(entry.seq, {
        key: entry.key,
        status: result.status,
        body: result.body,
      });
      // Delete from buffer ONLY AFTER storing in processed so mid-await duplicates join waiters
      session.buffer.delete(entry.seq);
      session.nextExpectedSeq += 1;

      for (const resolve of entry.waiters) {
        resolve(result);
      }

      if (entry.event.type === "SESSION_END") {
        store.scheduleCompaction(session);
      }
    }

    if (session.buffer.size > 0 && !session.gapTimer) {
      startGapTimer(session, store, processEventFn);
    }
  } finally {
    session.processing = false;
  }
}

/**
 * Handles idempotency, out-of-order buffering, gap timeouts, and per-session serialization.
 */
export function handleEvent(event, store, processEventFn) {
  const key = payloadKey(event);
  const { session_id: sessionId, seq, type } = event;

  let session = store.getSession(sessionId);
  if (!session) {
    // Only SESSION_START can reach here without an existing session (validator guarantees this)
    if (type === "SESSION_START") {
      session = store.createSession(event);
    } else {
      return Promise.resolve({ status: 400, body: { error: "UNKNOWN_SESSION" } });
    }
  }

  // 1. Already processed -> idempotency or PAYLOAD_MISMATCH
  if (session.processed.has(seq)) {
    const prev = session.processed.get(seq);
    if (prev.key !== key) {
      return Promise.resolve({ status: 409, body: { error: "PAYLOAD_MISMATCH" } });
    }
    return Promise.resolve({ status: prev.status, body: prev.body });
  }

  // 2. Currently buffered or mid-await -> attach waiter or PAYLOAD_MISMATCH
  if (session.buffer.has(seq)) {
    const entry = session.buffer.get(seq);
    if (entry.key !== key) {
      return Promise.resolve({ status: 409, body: { error: "PAYLOAD_MISMATCH" } });
    }
    return new Promise((resolve) => {
      entry.waiters.push(resolve);
    });
  }

  // 3. Previously skipped after gap timeout -> STALE_SEQ
  if (seq < session.nextExpectedSeq) {
    return Promise.resolve({ status: 409, body: { error: "STALE_SEQ" } });
  }

  // 4. Buffer and trigger serial drain
  return new Promise((resolve) => {
    session.buffer.set(seq, {
      seq,
      event,
      key,
      waiters: [resolve],
    });
    drainSession(session, store, processEventFn);
  });
}
