const { createReadStream, existsSync, statSync } = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { hashPassword, verifyPassword, getSyncVersion, writeAuditLog, getAuditLogs } = require("./database");
const { importLocalData, applyChanges, deleteEmployeeCompletely } = require("./migration");
const { createLogger } = require("./logger");
const { createBackupManager } = require("./backup");
const { createAuthThrottle, loginThrottleKey, formatRetryMinutes } = require("./auth-throttle");
const { httpError, badRequest } = require("./http-error");
const { createSessionStore } = require("./session-store");

const MAX_BODY_BYTES = Number(process.env.MAX_BODY_BYTES) > 0 ? Number(process.env.MAX_BODY_BYTES) : 10 * 1024 * 1024;

const publicDirectory = path.join(__dirname, "..", "public");
const SESSION_MAX_AGE_SECONDS = 8 * 60 * 60;
const ROLE_RANK = { user: 1, calendar_admin: 2, admin: 3 };
const integrationKey = process.env.INTEGRATION_KEY || "local-integration-key";
const integrationKeyDigest = crypto.createHash("sha256").update(integrationKey).digest();
// Transition switch: lets a remote client keep sending ?key= until it moves to the header.
const allowRemoteQueryKey = process.env.INTEGRATION_ALLOW_QUERY_KEY === "1";
const PROXY_HEADERS = ["cf-connecting-ip", "cf-ray", "x-forwarded-for", "x-real-ip"];

function createApp({ database, logger, backupManager, authThrottle, sessionStore }) {
  const appLogger = logger || createLogger();
  const backups = backupManager || createBackupManager(database);
  const throttle = authThrottle || createAuthThrottle(database);
  const sessions = sessionStore || createSessionStore(database, { maxAgeMs: SESSION_MAX_AGE_SECONDS * 1000 });
  throttle.prune();
  sessions.prune();
  return async function app(request, response) {
    const startedAt = Date.now();
    const requestPath = String(request.url || "").split("?", 1)[0] || "/";
    response.on("finish", () => {
      appLogger.access({
        method: request.method,
        path: requestPath,
        status: response.statusCode,
        durationMs: Date.now() - startedAt
      });
    });

    try {
      request.sessionStore = sessions;
      const url = new URL(request.url, "http://localhost");

      if (url.pathname.startsWith("/api/")) {
        await handleApiRequest({ request, response, url, database, logger: appLogger, backups, throttle, sessions });
        return;
      }

      serveStaticFile(url.pathname, response);
    } catch (rawError) {
      const error = classifyError(rawError);
      const statusCode = Number(error.statusCode || 500);
      if (statusCode >= 500) console.error(rawError);
      appLogger.error({
        method: request.method,
        path: requestPath,
        status: statusCode,
        message: rawError.message || "unknown error"
      });
      // Internal error details stay in the log; the client gets them only when marked safe.
      const exposeMessage = error.expose || statusCode < 500;
      const payload = { error: exposeMessage && error.message ? error.message : "서버 오류가 발생했습니다. 잠시 후 다시 시도해 주세요." };
      if (error.latestVersion !== undefined) payload.latestVersion = error.latestVersion;
      if (error.conflicts !== undefined) payload.conflicts = error.conflicts;
      if (response.headersSent) {
        response.end();
        return;
      }
      sendJson(response, statusCode, payload);
    }
  };
}

async function handleApiRequest({ request, response, url, database, logger, backups, throttle, sessions }) {
  if (request.method === "GET" && url.pathname === "/api/health") {
    sendJson(response, 200, { ok: true, features: { otSplit: true, backups: true, changeSave: true, sessionStore: true }, pid: process.pid });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/integration/attendance") {
    if (!requireIntegrationKey(request, response, url, logger, throttle)) return;

    const month = getRequestedMonth(url);
    const rows = getIntegrationAttendanceRows(database, month);
    logger.info("integration.attendance_json", { month, rowCount: rows.length });
    sendJson(response, 200, {
      month,
      rows
    });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/integration/attendance.csv") {
    if (!requireIntegrationKey(request, response, url, logger, throttle)) return;

    const month = getRequestedMonth(url);
    const rows = getIntegrationAttendanceRows(database, month);
    logger.info("integration.attendance_csv", { month, rowCount: rows.length });
    sendCsv(response, `attendance-${month}.csv`, buildAttendanceCsv(rows));
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/auth/login") {
    const body = await readJsonBody(request);
    const throttleKey = loginThrottleKey(body.username);
    const lock = throttle.getStatus(throttleKey);
    if (lock.locked) {
      recordAudit(database, "auth.login_blocked", null, {
        details: { username: String(body.username || "").trim() }
      });
      sendLockedResponse(response, lock.retryAfterMs);
      return;
    }

    const user = database.prepare("SELECT id, username, password_hash, role, employee_id FROM users WHERE username = ?").get(body.username || "");

    if (!user || !verifyPassword(body.password || "", user.password_hash)) {
      const failure = throttle.recordFailure(throttleKey);
      recordAudit(database, failure.locked ? "auth.login_locked" : "auth.login_failed", null, {
        details: { username: String(body.username || "").trim(), remaining: failure.remaining }
      });
      if (failure.locked) {
        sendLockedResponse(response, failure.retryAfterMs);
        return;
      }
      sendJson(response, 401, { error: `아이디 또는 비밀번호가 올바르지 않습니다. (남은 시도 ${failure.remaining}회)` });
      return;
    }

    throttle.reset(throttleKey);
    const sessionId = sessions.create(user.id);

    recordAudit(database, "auth.login_success", { userId: user.id, username: user.username, role: user.role });
    response.setHeader("Set-Cookie", buildSessionCookie(sessionId));
    sendJson(response, 200, { user: serializeUser(user) });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/auth/logout") {
    const sessionId = getSessionId(request);
    const session = sessions.get(sessionId);
    if (session && !session.expired) recordAudit(database, "auth.logout", session);
    sessions.remove(sessionId);
    response.setHeader("Set-Cookie", "session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0");
    sendJson(response, 200, { ok: true });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/auth/password") {
    const session = requireSession(request, response);
    if (!session) return;

    const body = await readJsonBody(request);
    const throttleKey = loginThrottleKey(session.username);
    const lock = throttle.getStatus(throttleKey);
    if (lock.locked) {
      sendLockedResponse(response, lock.retryAfterMs);
      return;
    }
    try {
      updateOwnPassword(database, session.userId, body.currentPassword, body.newPassword);
    } catch (error) {
      if (error.code !== "INVALID_CURRENT_PASSWORD") throw error;
      const failure = throttle.recordFailure(throttleKey);
      if (failure.locked) {
        sendLockedResponse(response, failure.retryAfterMs);
        return;
      }
      sendJson(response, 400, { error: `${error.message} (남은 시도 ${failure.remaining}회)` });
      return;
    }
    throttle.reset(throttleKey);
    const expiredSessions = sessions.expireUser(session.userId, getSessionId(request));
    recordAudit(database, "user.password_changed", session, {
      details: { targetUserId: session.userId, self: true, expiredSessions }
    });
    sendJson(response, 200, { ok: true, expiredSessions });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/auth/me") {
    const session = requireSession(request, response);
    if (!session) return;
    sendJson(response, 200, { user: session });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/calendar") {
    const session = requireSession(request, response);
    if (!session) return;

    const month = getRequestedMonth(url);
    sendJson(response, 200, { month, viewerEmployeeId: session.employeeId ? String(session.employeeId) : "", data: getUserCalendarData(database, month, session.employeeId) });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/admin/monthly-summary") {
    const session = requireCalendarAdmin(request, response);
    if (!session) return;

    const month = getRequestedMonth(url);
    sendJson(response, 200, { month, rows: getMonthlySummary(database, month) });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/admin/employees") {
    const session = requireCalendarAdmin(request, response);
    if (!session) return;

    sendJson(response, 200, { employees: getEmployees(database) });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/admin/data") {
    const session = requireCalendarAdmin(request, response);
    if (!session) return;

    sendJson(response, 200, { data: getFullData(database), version: getSyncVersion(database) });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/admin/users") {
    const session = requireRole(request, response, "admin");
    if (!session) return;

    sendJson(response, 200, { users: getUsers(database) });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/admin/sync-state") {
    const session = requireCalendarAdmin(request, response);
    if (!session) return;

    sendJson(response, 200, { version: getSyncVersion(database) });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/admin/audit-logs") {
    const session = requireRole(request, response, "admin");
    if (!session) return;

    const limit = url.searchParams.get("limit") || "100";
    const eventType = url.searchParams.get("eventType") || "";
    sendJson(response, 200, { logs: getAuditLogs(database, { limit, eventType }) });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/admin/backups") {
    const session = requireRole(request, response, "admin");
    if (!session) return;
    sendJson(response, 200, { backups: backups.listBackups().map(({ fileName }) => ({ fileName })) });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/admin/backups") {
    const session = requireRole(request, response, "admin");
    if (!session) return;
    const backup = backups.createBackup("manual");
    recordAudit(database, "data.backup_created", session, { details: { fileName: backup.fileName } });
    sendJson(response, 201, { ok: true, backup: { fileName: backup.fileName } });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/admin/backups/restore") {
    const session = requireRole(request, response, "admin");
    if (!session) return;
    const body = await readJsonBody(request);
    const fileName = String(body.fileName || "");
    recordAudit(database, "data.backup_restore_started", session, { details: { fileName } });
    const backup = backups.restoreBackup(fileName);
    sendJson(response, 202, { ok: true, backup, restarting: true });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/admin/date-memos") {
    const session = requireCalendarAdmin(request, response);
    if (!session) return;

    sendJson(response, 200, { memos: getDateMemos(database) });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/admin/date-memos") {
    const session = requireCalendarAdmin(request, response);
    if (!session) return;

    const body = await readJsonBody(request);
    const memo = saveDateMemo(database, body?.date, body?.memo);
    recordAudit(database, "date_memo.saved", session, {
      targetDate: memo.date,
      details: { hasMemo: Boolean(memo.memo) }
    });
    sendJson(response, 200, { ok: true, memo });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/admin/users") {
    const session = requireRole(request, response, "admin");
    if (!session) return;

    const body = await readJsonBody(request);
    const user = createUser(database, body);
    recordAudit(database, "user.created", session, {
      targetEmployeeId: user.employeeId,
      details: { targetUserId: user.id, role: user.role, username: user.username }
    });
    sendJson(response, 201, { user });
    return;
  }

  const passwordChangeMatch = url.pathname.match(/^\/api\/admin\/users\/(\d+)\/password$/);
  if (request.method === "POST" && passwordChangeMatch) {
    const session = requireRole(request, response, "admin");
    if (!session) return;

    const body = await readJsonBody(request);
    const targetUserId = Number(passwordChangeMatch[1]);
    const target = updateUserPassword(database, targetUserId, body.password);
    throttle.reset(loginThrottleKey(target.username));
    const expiredSessions = sessions.expireUser(targetUserId, getSessionId(request));
    recordAudit(database, "user.password_changed", session, {
      details: { targetUserId, self: targetUserId === session.userId, expiredSessions }
    });
    sendJson(response, 200, { ok: true, expiredSessions });
    return;
  }

  const roleChangeMatch = url.pathname.match(/^\/api\/admin\/users\/(\d+)\/role$/);
  if (request.method === "POST" && roleChangeMatch) {
    const session = requireRole(request, response, "admin");
    if (!session) return;

    const body = await readJsonBody(request);
    const targetUserId = Number(roleChangeMatch[1]);
    const roleChange = updateUserRole(database, targetUserId, body.role, session.userId, sessions);
    recordAudit(database, "user.role_changed", session, {
      details: { targetUserId, role: roleChange.role, previousRole: roleChange.previousRole, expiredSessions: roleChange.expiredSessions }
    });
    sendJson(response, 200, { ok: true, expiredSessions: roleChange.expiredSessions });
    return;
  }

  const employeeDeleteMatch = url.pathname.match(/^\/api\/admin\/employees\/(\d+)\/delete$/);
  if (request.method === "POST" && employeeDeleteMatch) {
    const session = requireRole(request, response, "admin");
    if (!session) return;

    const body = await readJsonBody(request);
    const employeeId = Number(employeeDeleteMatch[1]);
    // Re-authenticate: the credentials must belong to the admin who is logged in now.
    const admin = database.prepare("SELECT id, username, password_hash, role FROM users WHERE id = ?").get(session.userId);
    const throttleKey = loginThrottleKey(session.username);
    const lock = throttle.getStatus(throttleKey);
    if (lock.locked) {
      sendLockedResponse(response, lock.retryAfterMs);
      return;
    }
    const credentialsValid = Boolean(admin)
      && admin.role === "admin"
      && String(body.username || "").trim() === admin.username
      && verifyPassword(String(body.password || ""), admin.password_hash);
    if (!credentialsValid) {
      const failure = throttle.recordFailure(throttleKey);
      recordAudit(database, "employee.delete_auth_failed", session, { targetEmployeeId: employeeId, details: { remaining: failure.remaining } });
      if (failure.locked) {
        sendLockedResponse(response, failure.retryAfterMs);
        return;
      }
      sendJson(response, 403, { error: `관리자 ID 또는 비밀번호가 올바르지 않습니다. 현재 로그인한 관리자 계정으로 확인해 주세요. (남은 시도 ${failure.remaining}회)` });
      return;
    }
    throttle.reset(throttleKey);

    const backup = backups.createBackup("before-delete");
    const linkedUserIds = database.prepare("SELECT id FROM users WHERE employee_id = ?").all(employeeId).map(row => row.id);
    const summary = deleteEmployeeCompletely(database, employeeId);
    linkedUserIds.forEach(userId => sessions.expireUser(userId, getSessionId(request)));
    recordAudit(database, "employee.deleted", session, {
      details: { ...summary, backupFileName: backup.fileName }
    });
    sendJson(response, 200, { ok: true, summary, backup: { fileName: backup.fileName } });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/admin/calendar") {
    const session = requireCalendarAdmin(request, response);
    if (!session) return;

    const month = getRequestedMonth(url);
    sendJson(response, 200, { month, data: getCalendarData(database, month) });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/admin/changes") {
    const session = requireCalendarAdmin(request, response);
    if (!session) return;

    const body = await readJsonBody(request);
    let result;
    try {
      result = applyChanges(database, body.changes, { allowEmployeeChanges: session.role === "admin" });
    } catch (error) {
      if (error.statusCode === 409) {
        recordAudit(database, "data.sync_conflict", session, { details: { conflicts: error.conflicts || [] } });
      }
      throw error;
    }
    if (result.auditEntries.length) {
      recordAudit(database, "data.changed", session, {
        targetDate: result.auditEntries.length === 1 ? result.auditEntries[0].date : undefined,
        details: { summary: result.summary, changes: result.auditEntries, truncated: result.auditTruncated }
      });
    }
    sendJson(response, 200, { ok: true, summary: result.summary, revisions: result.revisions, deleted: result.deleted, idMap: result.idMap });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/admin/import-local-data") {
    const session = requireCalendarAdmin(request, response);
    if (!session) return;

    const body = await readJsonBody(request);
    const replace = url.searchParams.get("replace") === "true";
    const localData = body && typeof body === "object" && body.data ? body.data : body;
    if (session.role === "calendar_admin") assertCalendarDataOnly(database, localData);
    let summary;
    try {
      summary = importLocalData(database, localData, {
        replace,
        expectedVersion: body && typeof body === "object" ? body.baseVersion : null
      });
    } catch (error) {
      if (error.statusCode === 409) {
        recordAudit(database, "data.sync_conflict", session, {
          details: { replace }
        });
      }
      throw error;
    }
    recordAudit(database, "data.imported", session, {
      details: {
        replace,
        employees: summary.employees,
        workRecords: summary.workRecords,
        attendanceRecords: summary.attendanceRecords,
        deletedWorkRecords: summary.deletedWorkRecords,
        deletedAttendanceRecords: summary.deletedAttendanceRecords,
        deletedEmployees: summary.deletedEmployees,
        version: summary.version
      }
    });
    sendJson(response, 200, { ok: true, summary });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/me/monthly-summary") {
    const session = requireSession(request, response);
    if (!session) return;
    if (!session.employeeId) {
      sendJson(response, 400, { error: "사용자와 연결된 직원 정보가 없습니다." });
      return;
    }

    const month = getRequestedMonth(url);
    const rows = getMonthlySummary(database, month, session.employeeId);
    sendJson(response, 200, { month, summary: rows[0] || null });
    return;
  }

  sendJson(response, 404, { error: "API 경로를 찾을 수 없습니다." });
}

function getDateMemos(database) {
  return Object.fromEntries(database.prepare(`
    SELECT date, memo
    FROM date_memos
    WHERE memo <> ''
    ORDER BY date ASC
  `).all().map(row => [row.date, row.memo]));
}

function saveDateMemo(database, date, memo) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ""))) {
    const error = new Error("메모 날짜 형식이 올바르지 않습니다.");
    error.statusCode = 400;
    throw error;
  }

  const normalizedMemo = String(memo || "").trim();
  if (normalizedMemo.length > 10000) {
    const error = new Error("메모는 10,000자 이내로 입력해 주세요.");
    error.statusCode = 400;
    throw error;
  }

  if (!normalizedMemo) {
    database.prepare("DELETE FROM date_memos WHERE date = ?").run(date);
    return { date, memo: "" };
  }

  database.prepare(`
    INSERT INTO date_memos (date, memo)
    VALUES (?, ?)
    ON CONFLICT(date) DO UPDATE SET
      memo = excluded.memo,
      updated_at = CURRENT_TIMESTAMP
  `).run(date, normalizedMemo);
  return { date, memo: normalizedMemo };
}

function getMonthlySummary(database, month, employeeId = null) {
  const params = [`${month}-%`];
  const employeeFilter = employeeId ? "AND e.id = ?" : "";
  if (employeeId) params.push(employeeId);

  return database.prepare(`
    SELECT
      e.id AS employeeId,
      e.name AS name,
      COALESCE(SUM(a.ot_earned + a.holiday_ot + a.ot_used), 0) AS totalOt,
      COALESCE(SUM(a.ot_earned), 0) AS otEarned,
      COALESCE(SUM(a.ot_used), 0) AS otUsed,
      COALESCE(SUM(a.night_ot), 0) AS nightOt,
      COALESCE(SUM(a.holiday_ot), 0) AS holidayOt,
      COALESCE(SUM(a.flex_ot), 0) AS flexOt,
      SUM(CASE WHEN a.off = '연차' THEN 1 ELSE 0 END) AS annualLeaveCount,
      SUM(CASE WHEN a.off = '오전반차' THEN 1 ELSE 0 END) AS morningHalfCount,
      SUM(CASE WHEN a.off = '오후반차' THEN 1 ELSE 0 END) AS afternoonHalfCount
    FROM employees e
    LEFT JOIN attendance_records a ON a.employee_id = e.id AND a.date LIKE ?
    WHERE 1 = 1 ${employeeFilter}
    GROUP BY e.id, e.name
    ORDER BY e.display_order ASC, e.id ASC
  `).all(...params);
}

function getIntegrationAttendanceRows(database, month) {
  return database.prepare(`
    SELECT
      a.date,
      e.name,
      a.ot,
      a.night_ot AS nightOt,
      a.holiday_ot AS holidayOt,
      a.flex_ot AS flexOt,
      CASE
        WHEN a.internal_off = '토요일OFF' THEN ''
        WHEN a.off = '토요일OFF' THEN ''
        ELSE a.off
      END AS off,
      a.note
    FROM attendance_records a
    JOIN employees e ON e.id = a.employee_id
    WHERE a.date LIKE ?
      AND NOT (
        (a.internal_off = '토요일OFF' OR a.off = '토요일OFF')
        AND a.ot = 0
        AND a.night_ot = 0
        AND a.holiday_ot = 0
        AND a.flex_ot = 0
        AND a.manual_note = ''
        AND a.note = ''
      )
    ORDER BY a.date ASC, e.display_order ASC, e.id ASC
  `).all(`${month}-%`).map(row => ({
    date: row.date,
    name: row.name,
    ot: normalizeNumber(row.ot),
    nightOt: normalizeNumber(row.nightOt),
    holidayOt: normalizeNumber(row.holidayOt),
    flexOt: normalizeNumber(row.flexOt),
    off: row.off || "",
    note: row.note || ""
  }));
}

function getEmployees(database) {
  return database.prepare(`
    SELECT
      id,
      name,
      display_order AS displayOrder,
      hire_date AS hireDate,
      retire_date AS retireDate
    FROM employees
    ORDER BY display_order ASC, id ASC
  `).all();
}

function getUsers(database) {
  return database.prepare(`
    SELECT
      u.id,
      u.username,
      u.role,
      u.employee_id AS employeeId,
      e.name AS employeeName
    FROM users u
    LEFT JOIN employees e ON e.id = u.employee_id
    ORDER BY u.role ASC, u.username ASC
  `).all();
}

function createUser(database, body) {
  const username = String(body.username || "").trim();
  const password = String(body.password || "");
  const role = normalizeRole(body.role) || "user";
  const employeeId = body.employeeId ? Number(body.employeeId) : null;

  if (!username) {
    throw badRequest("사용자 ID를 입력해 주세요.");
  }
  if (!password) {
    throw badRequest("비밀번호를 입력해 주세요.");
  }
  if (role === "user" && !employeeId) {
    throw badRequest("일반 유저는 연결할 직원을 선택해야 합니다.");
  }
  if (employeeId) {
    const employee = database.prepare("SELECT id FROM employees WHERE id = ?").get(employeeId);
    if (!employee) {
      throw httpError(404, "선택한 직원을 찾을 수 없습니다.");
    }
  }

  try {
    const result = database.prepare(`
      INSERT INTO users (username, password_hash, role, employee_id)
      VALUES (?, ?, ?, ?)
    `).run(username, hashPassword(password), role, employeeId);

    return {
      id: Number(result.lastInsertRowid),
      username,
      role,
      employeeId
    };
  } catch (error) {
    if (String(error.message || "").includes("UNIQUE")) {
      throw httpError(409, "이미 사용 중인 사용자 ID입니다.");
    }
    throw error;
  }
}

function updateUserPassword(database, userId, password) {
  if (!password) {
    throw badRequest("새 비밀번호를 입력해 주세요.");
  }

  const target = database.prepare("SELECT id, username FROM users WHERE id = ?").get(userId);
  if (!target) {
    throw httpError(404, "사용자 계정을 찾을 수 없습니다.");
  }

  database.prepare(`
    UPDATE users
    SET password_hash = ?,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(hashPassword(password), userId);
  return target;
}

function updateUserRole(database, userId, role, currentAdminUserId, sessions) {
  const normalizedRole = normalizeRole(role);
  if (!normalizedRole) {
    throw badRequest("변경할 권한을 올바르게 선택해 주세요.");
  }

  const user = database.prepare("SELECT id, role, employee_id FROM users WHERE id = ?").get(userId);
  if (!user) {
    throw httpError(404, "사용자 계정을 찾을 수 없습니다.");
  }
  if (user.id === currentAdminUserId && normalizedRole !== "admin") {
    throw httpError(403, "현재 로그인한 관리자 본인의 권한은 변경할 수 없습니다.");
  }
  if (normalizedRole === "user" && !user.employee_id) {
    throw badRequest("일반 유저 권한을 사용하려면 먼저 직원과 연결된 계정이어야 합니다.");
  }

  database.prepare(`
    UPDATE users
    SET role = ?,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(normalizedRole, userId);

  // Lowering a role ends that user's sessions. Sessions read the role from the users
  // table on each request, so a raised role applies to open sessions at once.
  const lowered = (ROLE_RANK[normalizedRole] || 0) < (ROLE_RANK[user.role] || 0);
  const expiredSessions = lowered ? sessions.expireUser(userId) : 0;
  return { role: normalizedRole, previousRole: user.role, expiredSessions };
}

function normalizeRole(role) {
  const value = String(role || "").trim();
  if (value === "근무 관리자") return "calendar_admin";
  return ["admin", "calendar_admin", "user"].includes(value) ? value : "";
}

function updateOwnPassword(database, userId, currentPassword, newPassword) {
  if (!currentPassword) {
    throw badRequest("현재 비밀번호를 입력해 주세요.");
  }
  if (!newPassword) {
    throw badRequest("새 비밀번호를 입력해 주세요.");
  }

  const user = database.prepare("SELECT id, password_hash FROM users WHERE id = ?").get(userId);
  if (!user) {
    throw httpError(404, "사용자 계정을 찾을 수 없습니다.");
  }

  if (!verifyPassword(currentPassword, user.password_hash)) {
    throw httpError(400, "현재 비밀번호가 올바르지 않습니다.", { code: "INVALID_CURRENT_PASSWORD" });
  }

  database.prepare(`
    UPDATE users
    SET password_hash = ?,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(hashPassword(newPassword), userId);
}

function getCalendarData(database, month) {
  const data = getFullData(database);
  return {
    ...data,
    records: data.records.filter(record => record.date.startsWith(`${month}-`)),
    attendanceRecords: data.attendanceRecords.filter(record => record.date.startsWith(`${month}-`))
  };
}

function getUserCalendarData(database, month, viewerEmployeeId) {
  const data = getFullData(database);
  const viewerId = String(viewerEmployeeId || "");

  return {
    employees: data.employees.map(employee => ({
      id: employee.id,
      name: employee.name
    })),
    records: data.records
      .filter(record => record.date.startsWith(`${month}-`))
      .map(record => ({
        date: record.date,
        needsOt: record.needsOt,
        mriEmployeeId: record.mriEmployeeId,
        xrayEmployeeId: record.xrayEmployeeId,
        nightMriEmployeeId: record.nightMriEmployeeId,
        nightXrayEmployeeId: record.nightXrayEmployeeId
      })),
    attendanceRecords: data.attendanceRecords
      .filter(record => record.date.startsWith(`${month}-`))
      .map(record => {
        const isMine = String(record.employeeId || "") === viewerId;
        return {
          date: record.date,
          employeeId: record.employeeId,
          name: record.name,
          ot: isMine ? record.ot : 0,
          otEarned: isMine ? record.otEarned : 0,
          earlyOt: isMine ? record.earlyOt : 0,
          otherOt: isMine ? record.otherOt : 0,
          otUsed: isMine ? record.otUsed : 0,
          nightOt: isMine ? record.nightOt : 0,
          holidayOt: isMine ? record.holidayOt : 0,
          flexOt: isMine ? record.flexOt : 0,
          flexEarned: isMine ? record.flexEarned : 0,
          flexUsed: isMine ? record.flexUsed : 0,
          off: record.off,
          note: isMine ? record.note : ""
        };
      })
  };
}

function getFullData(database) {
  const employees = database.prepare(`
    SELECT
      id,
      name,
      hire_date AS hireDate,
      retire_date AS retireDate,
      mri_start_date AS mriStartDate,
      ot_start_date AS otStartDate,
      night_start_date AS nightStartDate,
      revision
    FROM employees
    ORDER BY display_order ASC, id ASC
  `).all().map(employee => ({
    id: String(employee.id),
    revision: employee.revision,
    name: employee.name,
    hireDate: employee.hireDate || "",
    retireDate: employee.retireDate || "",
    mriStartDate: employee.mriStartDate || "",
    otStartDate: employee.otStartDate || "",
    nightStartDate: employee.nightStartDate || "",
    canMri: Boolean(employee.mriStartDate),
    isOtEligible: Boolean(employee.otStartDate),
    isNightEligible: Boolean(employee.nightStartDate)
  }));

  const records = database.prepare(`
    SELECT
      date,
      mri_employee_id AS mriEmployeeId,
      xray_employee_id AS xrayEmployeeId,
      night_mri_employee_id AS nightMriEmployeeId,
      night_xray_employee_id AS nightXrayEmployeeId,
      memo,
      revision
    FROM work_records
    ORDER BY date ASC
  `).all().map(record => ({
    date: record.date,
    revision: record.revision,
    needsOt: Boolean(record.mriEmployeeId && record.xrayEmployeeId),
    mriEmployeeId: record.mriEmployeeId ? String(record.mriEmployeeId) : "",
    xrayEmployeeId: record.xrayEmployeeId ? String(record.xrayEmployeeId) : "",
    nightMriEmployeeId: record.nightMriEmployeeId ? String(record.nightMriEmployeeId) : "",
    nightXrayEmployeeId: record.nightXrayEmployeeId ? String(record.nightXrayEmployeeId) : "",
    memo: record.memo || ""
  }));

  const attendanceRecords = database.prepare(`
    SELECT
      a.date,
      e.id AS employeeId,
      e.name,
      a.ot,
      a.ot_earned AS otEarned,
      a.early_ot AS earlyOt,
      a.other_ot AS otherOt,
      a.ot_used AS otUsed,
      a.night_ot AS nightOt,
      a.holiday_ot AS holidayOt,
      a.flex_ot AS flexOt,
      a.flex_earned AS flexEarned,
      a.flex_used AS flexUsed,
      a.flex_reason AS flexReason,
      CASE WHEN a.internal_off = '토요일OFF' THEN '토요일OFF' ELSE a.off END AS off,
      a.manual_note AS manualNote,
      a.auto_note AS autoNote,
      a.note,
      a.revision
    FROM attendance_records a
    JOIN employees e ON e.id = a.employee_id
    ORDER BY a.date ASC, e.display_order ASC, e.id ASC
  `).all();

  return {
    employees,
    records,
    attendanceRecords,
    exceptions: [],
    settings: {}
  };
}

function serveStaticFile(pathname, response) {
  const safePathname = pathname === "/" ? "/index.html" : pathname;
  const filePath = path.normalize(path.join(publicDirectory, safePathname));

  if (!filePath.startsWith(publicDirectory + path.sep) || !existsSync(filePath) || !statSync(filePath).isFile()) {
    sendText(response, 404, "파일을 찾을 수 없습니다.");
    return;
  }

  response.writeHead(200, {
    "Content-Type": getContentType(filePath),
    "Cache-Control": "no-store"
  });
  createReadStream(filePath).pipe(response);
}

function getContentType(filePath) {
  const extension = path.extname(filePath).toLowerCase();
  if (extension === ".html") return "text/html; charset=utf-8";
  if (extension === ".css") return "text/css; charset=utf-8";
  if (extension === ".js") return "text/javascript; charset=utf-8";
  if (extension === ".json") return "application/json; charset=utf-8";
  return "application/octet-stream";
}

function serializeUser(user) {
  return {
    id: user.id,
    username: user.username,
    role: user.role,
    employeeId: user.employee_id || null
  };
}

function recordAudit(database, eventType, session, details = {}) {
  try {
    writeAuditLog(database, {
      eventType,
      actorUserId: session?.userId,
      actorUsername: session?.username,
      actorRole: session?.role,
      ...details
    });
  } catch (error) {
    console.error("감사 로그 기록 실패:", error);
  }
}

function requireRole(request, response, role) {
  const session = requireSession(request, response);
  if (!session) return null;
  if (session.role !== role) {
    sendJson(response, 403, { error: "권한이 없습니다." });
    return null;
  }
  return session;
}

function requireCalendarAdmin(request, response) {
  return requireAnyRole(request, response, ["admin", "calendar_admin"]);
}

function requireAnyRole(request, response, roles) {
  const session = requireSession(request, response);
  if (!session) return null;
  if (!roles.includes(session.role)) {
    sendJson(response, 403, { error: "권한이 없습니다." });
    return null;
  }
  return session;
}

function assertCalendarDataOnly(database, localData) {
  const currentEmployees = getFullData(database).employees
    .map(employee => ({
      id: String(employee.id),
      name: employee.name,
      hireDate: employee.hireDate || "",
      retireDate: employee.retireDate || "",
      mriStartDate: employee.mriStartDate || "",
      otStartDate: employee.otStartDate || "",
      nightStartDate: employee.nightStartDate || ""
    }));
  const incomingEmployees = Array.isArray(localData?.employees)
    ? localData.employees.map(employee => ({
      id: String(employee.id),
      name: employee.name,
      hireDate: employee.hireDate || "",
      retireDate: employee.retireDate || "",
      mriStartDate: employee.mriStartDate || "",
      otStartDate: employee.otStartDate || "",
      nightStartDate: employee.nightStartDate || ""
    }))
    : [];
  if (JSON.stringify(currentEmployees) !== JSON.stringify(incomingEmployees)) {
    const error = new Error("근무 관리자 계정은 직원 정보를 변경할 수 없습니다.");
    error.statusCode = 403;
    throw error;
  }
}

function requireSession(request, response) {
  const session = request.sessionStore.get(getSessionId(request));
  if (session?.expired) {
    sendJson(response, 401, { error: "로그인 시간이 만료되었습니다. 다시 로그인해 주세요." });
    return null;
  }
  if (!session) {
    sendJson(response, 401, { error: "로그인이 필요합니다." });
    return null;
  }
  return session;
}

function sendLockedResponse(response, retryAfterMs) {
  const minutes = formatRetryMinutes(retryAfterMs);
  response.setHeader("Retry-After", String(Math.ceil(retryAfterMs / 1000)));
  sendJson(response, 429, { error: `비밀번호를 여러 번 틀려 이 계정의 로그인이 잠겼습니다. ${minutes}분 후 다시 시도하거나 관리자에게 비밀번호 재설정을 요청하세요.` });
}

function requireIntegrationKey(request, response, url, logger, throttle) {
  const clientAddress = getClientAddress(request);
  const throttleKey = `integration:${clientAddress}`;
  const lock = throttle.getStatus(throttleKey);
  if (lock.locked) {
    logger.info("integration.blocked", { path: url.pathname, client: clientAddress });
    response.setHeader("Retry-After", String(Math.ceil(lock.retryAfterMs / 1000)));
    sendJson(response, 429, { error: `연동키 인증 실패가 반복되어 ${formatRetryMinutes(lock.retryAfterMs)}분 동안 연동이 차단되었습니다.` });
    return false;
  }

  const headerKey = request.headers["x-integration-key"];
  const queryKey = url.searchParams.get("key");
  let requestKey = headerKey;
  if (!headerKey && queryKey) {
    // A key in the URL can end up in proxy and tunnel logs, so it is only accepted on a
    // direct local connection unless the transition switch is on.
    if (!allowRemoteQueryKey && isProxiedRequest(request)) {
      logger.info("integration.query_key_rejected", { path: url.pathname, client: clientAddress });
      sendJson(response, 400, { error: "외부 접속에서는 연동키를 URL(key=)로 보낼 수 없습니다. X-Integration-Key 헤더로 보내 주세요." });
      return false;
    }
    requestKey = queryKey;
  }

  if (!isValidIntegrationKey(requestKey)) {
    const failure = throttle.recordFailure(throttleKey);
    logger.info("integration.authentication_failed", { path: url.pathname, client: clientAddress, locked: failure.locked });
    sendJson(response, failure.locked ? 429 : 401, { error: "연동키가 올바르지 않습니다." });
    return false;
  }
  throttle.reset(throttleKey);
  response.setHeader("Cache-Control", "no-store");
  return true;
}

function isValidIntegrationKey(value) {
  if (typeof value !== "string" || !value) return false;
  // Compare fixed-length digests so the check takes the same time for any input.
  const digest = crypto.createHash("sha256").update(value).digest();
  return crypto.timingSafeEqual(digest, integrationKeyDigest);
}

function isProxiedRequest(request) {
  return PROXY_HEADERS.some(name => request.headers[name]);
}

function getClientAddress(request) {
  // cloudflared sets CF-Connecting-IP; every tunnel request otherwise comes from 127.0.0.1.
  return String(request.headers["cf-connecting-ip"] || request.socket?.remoteAddress || "unknown").trim();
}

function getRequestedMonth(url) {
  const month = url.searchParams.get("month") || getCurrentMonth();
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw badRequest("month는 YYYY-MM 형식으로 입력해 주세요.");
  return month;
}

function getSessionId(request) {
  const cookie = request.headers.cookie || "";
  const match = cookie.match(/(?:^|;\s*)session=([^;]+)/);
  return match ? decodeURIComponent(match[1]) : "";
}

function buildSessionCookie(sessionId) {
  return `session=${encodeURIComponent(sessionId)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_MAX_AGE_SECONDS}`;
}

async function readJsonBody(request) {
  const declaredLength = Number(request.headers["content-length"] || 0);
  if (declaredLength > MAX_BODY_BYTES) {
    request.resume();
    throw httpError(413, "요청 데이터가 너무 큽니다.");
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw httpError(413, "요청 데이터가 너무 큽니다.");
    chunks.push(chunk);
  }
  const rawBody = Buffer.concat(chunks).toString("utf-8");
  if (!rawBody.trim()) return {};
  let body;
  try {
    body = JSON.parse(rawBody);
  } catch {
    throw badRequest("요청 데이터(JSON) 형식이 올바르지 않습니다.");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw badRequest("요청 데이터는 JSON 객체여야 합니다.");
  }
  return body;
}

function classifyError(error) {
  if (error && error.statusCode) return error;
  const message = String(error?.message || "");
  // SQLite constraint violations come from data the client sent, not from a server fault.
  if (/UNIQUE constraint failed: employees\.name/.test(message)) return httpError(409, "같은 이름의 직원이 이미 있습니다.");
  if (/UNIQUE constraint failed/.test(message)) return httpError(409, "이미 같은 데이터가 있습니다. 서버 최신본을 다시 불러와 주세요.");
  if (/FOREIGN KEY constraint failed/.test(message)) return httpError(409, "연결된 데이터가 없거나 바뀌었습니다. 서버 최신본을 다시 불러와 주세요.");
  return error;
}

function sendJson(response, statusCode, payload) {
  response.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(payload));
}

function sendCsv(response, fileName, csv) {
  response.writeHead(200, {
    "Content-Type": "text/csv; charset=utf-8",
    "Content-Disposition": `attachment; filename="${fileName}"`
  });
  response.end(`\ufeff${csv}`);
}

function sendText(response, statusCode, text) {
  response.writeHead(statusCode, { "Content-Type": "text/plain; charset=utf-8" });
  response.end(text);
}

function buildAttendanceCsv(rows) {
  const header = ["date", "name", "ot", "nightOt", "holidayOt", "flexOt", "off", "note"];
  const values = rows.map(row => header.map(key => row[key]));
  return [header, ...values].map(row => row.map(escapeCsvValue).join(",")).join("\n");
}

function escapeCsvValue(value) {
  return `"${String(value ?? "").replaceAll('"', '""')}"`;
}

function normalizeNumber(value) {
  const number = Number(value || 0);
  if (number === 0) return "";
  return Number.isInteger(number) ? number : number;
}

function getCurrentMonth() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
}

module.exports = { createApp };
