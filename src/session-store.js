const crypto = require("node:crypto");

// Login sessions kept in SQLite so they survive PM2 restarts and deploys.
// Only a SHA-256 hash of the cookie token is stored, so a copied database or backup
// cannot be used to take over a session. Role, username and linked employee are read
// from the users table on every request, so account changes apply immediately.
function createSessionStore(database, options = {}) {
  const maxAgeMs = options.maxAgeMs || 8 * 60 * 60 * 1000;
  const now = options.now || (() => Date.now());

  function create(userId) {
    const token = crypto.randomBytes(24).toString("hex");
    const current = now();
    database.prepare(`
      INSERT INTO sessions (token_hash, user_id, created_at, expires_at)
      VALUES (?, ?, ?, ?)
    `).run(hashToken(token), userId, current, current + maxAgeMs);
    return token;
  }

  // Returns the session, null when unknown, or { expired: true } when it has run out.
  function get(token) {
    if (!token) return null;
    const row = database.prepare(`
      SELECT s.user_id AS userId, s.expires_at AS expiresAt, u.username, u.role, u.employee_id AS employeeId
      FROM sessions s
      JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ?
    `).get(hashToken(token));
    if (!row) return null;
    if (row.expiresAt <= now()) {
      remove(token);
      return { expired: true };
    }
    return {
      userId: row.userId,
      username: row.username,
      role: row.role,
      employeeId: row.employeeId || null,
      expiresAt: row.expiresAt
    };
  }

  function remove(token) {
    if (!token) return;
    database.prepare("DELETE FROM sessions WHERE token_hash = ?").run(hashToken(token));
  }

  function expireUser(userId, exceptToken = "") {
    const result = exceptToken
      ? database.prepare("DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?").run(userId, hashToken(exceptToken))
      : database.prepare("DELETE FROM sessions WHERE user_id = ?").run(userId);
    return Number(result.changes || 0);
  }

  function prune() {
    database.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(now());
  }

  return { create, get, remove, expireUser, prune, maxAgeMs };
}

function hashToken(token) {
  return crypto.createHash("sha256").update(String(token)).digest("hex");
}

module.exports = { createSessionStore };
