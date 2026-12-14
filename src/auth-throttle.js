// Counts failed password checks per key (e.g. "login:<username>") in SQLite, so the
// count survives restarts and deploys. After maxAttempts consecutive failures the key
// is locked for lockMs; a success or an admin password reset clears it.
const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_LOCK_MINUTES = 15;

function createAuthThrottle(database, options = {}) {
  const maxAttempts = positiveNumber(options.maxAttempts ?? process.env.LOGIN_MAX_ATTEMPTS, DEFAULT_MAX_ATTEMPTS);
  const lockMs = positiveNumber(options.lockMinutes ?? process.env.LOGIN_LOCK_MINUTES, DEFAULT_LOCK_MINUTES) * 60 * 1000;
  const now = options.now || (() => Date.now());

  function read(key) {
    return database.prepare("SELECT failures, last_failed_at AS lastFailedAt, locked_until AS lockedUntil FROM auth_throttle WHERE key = ?").get(key);
  }

  function getStatus(key) {
    const row = read(key);
    const current = now();
    if (row && row.lockedUntil > current) {
      return { locked: true, retryAfterMs: row.lockedUntil - current };
    }
    return { locked: false, retryAfterMs: 0 };
  }

  function recordFailure(key) {
    const current = now();
    const row = read(key);
    // Failures older than the lock window, or from before an expired lock, start a fresh count.
    const stale = !row || row.lastFailedAt < current - lockMs || (row.lockedUntil && row.lockedUntil <= current);
    const failures = (stale ? 0 : row.failures) + 1;
    const locked = failures >= maxAttempts;
    database.prepare(`
      INSERT INTO auth_throttle (key, failures, last_failed_at, locked_until)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        failures = excluded.failures,
        last_failed_at = excluded.last_failed_at,
        locked_until = excluded.locked_until
    `).run(key, locked ? 0 : failures, current, locked ? current + lockMs : 0);
    return {
      locked,
      remaining: locked ? 0 : maxAttempts - failures,
      retryAfterMs: locked ? lockMs : 0
    };
  }

  function reset(key) {
    database.prepare("DELETE FROM auth_throttle WHERE key = ?").run(key);
  }

  function prune() {
    const current = now();
    database.prepare("DELETE FROM auth_throttle WHERE locked_until <= ? AND last_failed_at < ?").run(current, current - lockMs);
  }

  return { getStatus, recordFailure, reset, prune, maxAttempts, lockMs };
}

function loginThrottleKey(username) {
  return `login:${String(username || "").trim().toLowerCase()}`;
}

function formatRetryMinutes(retryAfterMs) {
  return Math.max(1, Math.ceil(retryAfterMs / 60000));
}

function positiveNumber(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

module.exports = { createAuthThrottle, loginThrottleKey, formatRetryMinutes };
