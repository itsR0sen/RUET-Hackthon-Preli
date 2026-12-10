const sessions = new Map();

export function hasSession(sessionId) {
  return sessions.has(sessionId);
}

export function getSession(sessionId) {
  return sessions.get(sessionId);
}

/**
 * Creates and registers an isolated SessionState for one simulated night.
 * Synchronous so concurrent or queued events see the session immediately.
 */
export function createSession(event) {
  const { session_id: sessionId, config } = event;
  const accounts = new Map();
  for (const acc of config.accounts) {
    accounts.set(acc.account_id, {
      accountId: acc.account_id,
      customerId: acc.customer_id,
      balance: acc.balance,
      frozen: false,
    });
  }

  const session = {
    sessionId,
    config: {
      night_start: config.night_start,
      night_end: config.night_end,
      hold_capacity_per_hour: config.hold_capacity_per_hour,
      gap_timeout_ms: config.gap_timeout_ms,
    },
    accounts,
    holds: new Map(),
    confirmedFraudPayees: new Set(),
    holdCountByHour: new Map(),
    activeRuleset: null,
    history: [],

    // Sequencing & Idempotency
    nextExpectedSeq: 1,
    processed: new Map(),
    buffer: new Map(),
    gapTimer: null,
    processing: false,
    endedAt: null,
    compacted: false,
    compactionTimer: null,
  };

  sessions.set(sessionId, session);
  return session;
}

/**
 * Compacts heavy per-night state after SESSION_END while preserving
 * `processed`, `nextExpectedSeq`, and `accounts` so late duplicates
 * or stale seq checks never falsely return 400 UNKNOWN_SESSION.
 */
export function compactSession(session) {
  if (session.compacted) return;
  session.compacted = true;
  session.history = [];
  session.holds.clear();
  session.confirmedFraudPayees.clear();
  session.holdCountByHour.clear();
  session.buffer.clear();
  if (session.gapTimer) {
    clearTimeout(session.gapTimer);
    session.gapTimer = null;
  }
}

/**
 * Schedules session compaction 10 minutes after SESSION_END.
 */
export function scheduleCompaction(session, ttlMs = 10 * 60 * 1000) {
  if (session.compactionTimer) return;
  session.endedAt = Date.now();
  session.compactionTimer = setTimeout(() => {
    session.compactionTimer = null;
    compactSession(session);
  }, ttlMs);
  session.compactionTimer.unref();
}

export const sessionStore = {
  hasSession,
  getSession,
  createSession,
  compactSession,
  scheduleCompaction,
};
