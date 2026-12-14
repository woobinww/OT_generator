const OtModel = require("../public/ot-model");
const { badRequest, httpError } = require("./http-error");

const MAX_AUDITED_CHANGES = 200;

function importLocalData(database, localData, options = {}) {
  validateLocalData(localData);
  const expectedVersion = Number.isFinite(Number(options.expectedVersion))
    ? Number(options.expectedVersion)
    : null;

  const employeeIdMap = new Map();
  const summary = {
    employees: 0,
    workRecords: 0,
    attendanceRecords: 0,
    deletedWorkRecords: 0,
    deletedAttendanceRecords: 0,
    deletedEmployees: 0,
    version: 0
  };

  database.exec("BEGIN IMMEDIATE");
  try {
    const currentVersion = getSyncVersion(database);
    if (expectedVersion !== null && expectedVersion !== currentVersion) {
      const error = new Error("서버 데이터가 다른 PC에서 먼저 변경되었습니다. 서버에서 다시 불러온 뒤 다시 저장해 주세요.");
      error.statusCode = 409;
      error.latestVersion = currentVersion;
      throw error;
    }

    if (options.replace) {
      const deleteSummary = deleteMissingRows(database, localData);
      summary.deletedWorkRecords = deleteSummary.deletedWorkRecords;
      summary.deletedAttendanceRecords = deleteSummary.deletedAttendanceRecords;
      summary.deletedEmployees = deleteSummary.deletedEmployees;
    }

    localData.employees.forEach((employee, index) => {
      const employeeId = upsertEmployee(database, employee, index);
      employeeIdMap.set(employee.id, employeeId);
      employeeIdMap.set(employee.name, employeeId);
      summary.employees += 1;
    });

    localData.records.forEach(record => {
      upsertWorkRecord(database, record, employeeIdMap);
      summary.workRecords += 1;
    });

    localData.attendanceRecords.forEach(record => {
      const employeeId = employeeIdMap.get(record.employeeId) || employeeIdMap.get(record.name);
      if (!employeeId) return;
      upsertAttendanceRecord(database, record, employeeId);
      summary.attendanceRecords += 1;
    });

    const nextVersion = currentVersion + 1;
    database.prepare(`
      UPDATE sync_meta
      SET version = ?,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = 1
    `).run(nextVersion);
    summary.version = nextVersion;

    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }

  return summary;
}

function deleteMissingRows(database, localData) {
  const employeeIds = new Set(localData.employees
    .map(employee => String(employee.id || ""))
    .filter(id => /^\d+$/.test(id)));
  const employeeNames = new Set(localData.employees.map(employee => employee.name).filter(Boolean));
  const recordDates = new Set(localData.records.map(record => record.date).filter(Boolean));
  const attendanceKeys = new Set(localData.attendanceRecords
    .filter(record => record.date && (record.employeeId || record.name))
    .map(record => `${record.date}|${record.employeeId || record.name}`));

  let deletedWorkRecords = 0;
  let deletedAttendanceRecords = 0;
  let deletedEmployees = 0;

  const existingAttendanceRecords = database.prepare(`
    SELECT a.date, a.employee_id AS employeeId, e.name
    FROM attendance_records a
    JOIN employees e ON e.id = a.employee_id
  `).all();

  existingAttendanceRecords.forEach(record => {
    if (attendanceKeys.has(`${record.date}|${record.employeeId}`) || attendanceKeys.has(`${record.date}|${record.name}`)) return;
    const result = database.prepare(`
      DELETE FROM attendance_records
      WHERE date = ? AND employee_id = ?
    `).run(record.date, record.employeeId);
    deletedAttendanceRecords += Number(result.changes || 0);
  });

  const existingWorkRecords = database.prepare("SELECT date FROM work_records").all();
  existingWorkRecords.forEach(record => {
    if (recordDates.has(record.date)) return;
    const result = database.prepare("DELETE FROM work_records WHERE date = ?").run(record.date);
    deletedWorkRecords += Number(result.changes || 0);
  });

  // Employee deletion wipes attendance history, so a sync payload that omits an
  // employee is rejected; deletion goes through deleteEmployeeCompletely with re-authentication.
  const missingEmployees = database.prepare("SELECT id, name FROM employees").all()
    .filter(employee => !employeeIds.has(String(employee.id)) && !employeeNames.has(employee.name));
  if (missingEmployees.length) {
    const error = new Error(`저장할 데이터에 없는 직원이 있습니다(${missingEmployees.map(employee => employee.name).join(", ")}). 직원 삭제는 직원 관리의 삭제 기능에서 관리자 확인 후에만 할 수 있습니다. 서버 최신본을 다시 불러와 주세요.`);
    error.statusCode = 409;
    throw error;
  }

  return { deletedWorkRecords, deletedAttendanceRecords, deletedEmployees };
}

// Applies only the rows the client changed. Every row carries the revision the client last
// saw; if another save changed that row since, nothing is written and the conflicts are returned.
function applyChanges(database, changes, options = {}) {
  const input = normalizeChanges(changes);
  if (!options.allowEmployeeChanges && (input.employees.length || input.employeeOrder)) {
    throw httpError(403, "근무 관리자 계정은 직원 정보를 변경할 수 없습니다.");
  }

  const conflicts = [];
  const auditEntries = [];
  const revisions = { employees: {}, records: {}, attendance: {} };
  const deleted = { records: [], attendance: [] };
  const idMap = {};

  database.exec("BEGIN IMMEDIATE");
  try {
    const employeeIdMap = new Map();
    database.prepare("SELECT id, name FROM employees").all().forEach(row => {
      employeeIdMap.set(String(row.id), row.id);
      employeeIdMap.set(row.name, row.id);
    });
    const employeeName = id => database.prepare("SELECT name FROM employees WHERE id = ?").get(id)?.name || String(id);
    const check = (type, key, label, currentRevision, expectedRevision) => {
      const current = currentRevision ?? null;
      const expected = expectedRevision ?? null;
      if (current !== expected) conflicts.push({ type, key, label });
    };

    // Employees: existing rows keep their position unless a new order is sent; new rows go last.
    let nextOrder = Number(database.prepare("SELECT COALESCE(MAX(display_order), -1) + 1 AS next FROM employees").get().next);
    input.employees.forEach(({ employee, expectedRevision }) => {
      const clientId = String(employee.id || "");
      const existing = /^\d+$/.test(clientId)
        ? database.prepare("SELECT id, name, display_order AS displayOrder, revision FROM employees WHERE id = ?").get(Number(clientId))
        : null;
      if (!existing) {
        const sameName = database.prepare("SELECT id FROM employees WHERE name = ?").get(employee.name || "");
        if (sameName) {
          conflicts.push({ type: "employee", key: clientId, label: `${employee.name} (같은 이름의 직원이 이미 있음)` });
          return;
        }
      }
      check("employee", clientId, employee.name || clientId, existing?.revision, expectedRevision);
      if (conflicts.length) return;
      const before = existing ? readEmployeeForAudit(database, existing.id) : null;
      const index = existing ? existing.displayOrder : nextOrder++;
      const savedId = upsertEmployee(database, existing ? { ...employee, id: String(existing.id) } : { ...employee, id: "" }, index);
      if (!existing) idMap[clientId] = String(savedId);
      employeeIdMap.set(clientId, savedId);
      employeeIdMap.set(String(savedId), savedId);
      employeeIdMap.set(employee.name, savedId);
      auditEntries.push({ type: "employee", op: existing ? "update" : "create", name: employee.name, before, after: readEmployeeForAudit(database, savedId) });
    });

    if (!conflicts.length && input.employeeOrder) {
      input.employeeOrder.forEach((clientId, index) => {
        const id = employeeIdMap.get(String(clientId));
        if (id) database.prepare("UPDATE employees SET display_order = ? WHERE id = ?").run(index, id);
      });
      auditEntries.push({ type: "employee", op: "reorder" });
    }

    input.recordDeletes.forEach(({ date, expectedRevision }) => {
      const current = database.prepare("SELECT revision FROM work_records WHERE date = ?").get(date);
      if (!current) return; // already gone: nothing to protect
      check("record", date, `${date} 조출·야간 배정`, current.revision, expectedRevision);
    });
    input.records.forEach(({ record, expectedRevision }) => {
      const current = database.prepare("SELECT revision FROM work_records WHERE date = ?").get(record.date);
      check("record", record.date, `${record.date} 조출·야간 배정`, current?.revision, expectedRevision);
    });

    const resolveAttendance = item => {
      const employeeId = employeeIdMap.get(String(item.employeeId || "")) || employeeIdMap.get(item.name || "");
      return employeeId || null;
    };
    input.attendanceDeletes.forEach(item => {
      const employeeId = resolveAttendance(item);
      if (!employeeId) return;
      const current = database.prepare("SELECT revision FROM attendance_records WHERE date = ? AND employee_id = ?").get(item.date, employeeId);
      if (!current) return;
      check("attendance", `${item.date}|${item.employeeId}`, `${item.date} ${employeeName(employeeId)} 근태`, current.revision, item.expectedRevision);
    });
    input.attendance.forEach(({ record, expectedRevision }) => {
      const employeeId = resolveAttendance(record);
      if (!employeeId) {
        conflicts.push({ type: "attendance", key: `${record.date}|${record.employeeId}`, label: `${record.date} ${record.name || ""} 근태 (직원을 찾을 수 없음)` });
        return;
      }
      const current = database.prepare("SELECT revision FROM attendance_records WHERE date = ? AND employee_id = ?").get(record.date, employeeId);
      check("attendance", `${record.date}|${record.employeeId}`, `${record.date} ${employeeName(employeeId)} 근태`, current?.revision, expectedRevision);
    });

    if (conflicts.length) {
      throw httpError(409, `다른 화면에서 먼저 바뀐 항목이 있어 저장하지 않았습니다: ${conflicts.slice(0, 5).map(item => item.label).join(", ")}${conflicts.length > 5 ? ` 외 ${conflicts.length - 5}건` : ""}. 서버 최신본을 다시 불러온 뒤 다시 입력해 주세요.`, { conflicts });
    }

    input.recordDeletes.forEach(({ date }) => {
      const before = readRecordForAudit(database, date, employeeName);
      if (!before) return;
      database.prepare("DELETE FROM work_records WHERE date = ?").run(date);
      deleted.records.push(date);
      auditEntries.push({ type: "record", op: "delete", date, before, after: null });
    });
    input.records.forEach(({ record }) => {
      const before = readRecordForAudit(database, record.date, employeeName);
      upsertWorkRecord(database, record, employeeIdMap);
      revisions.records[record.date] = database.prepare("SELECT revision FROM work_records WHERE date = ?").get(record.date).revision;
      auditEntries.push({ type: "record", op: before ? "update" : "create", date: record.date, before, after: readRecordForAudit(database, record.date, employeeName) });
    });
    input.attendanceDeletes.forEach(item => {
      const employeeId = resolveAttendance(item);
      if (!employeeId) return;
      const before = readAttendanceForAudit(database, item.date, employeeId);
      if (!before) return;
      database.prepare("DELETE FROM attendance_records WHERE date = ? AND employee_id = ?").run(item.date, employeeId);
      deleted.attendance.push(`${item.date}|${item.employeeId}`);
      auditEntries.push({ type: "attendance", op: "delete", date: item.date, name: employeeName(employeeId), before, after: null });
    });
    input.attendance.forEach(({ record }) => {
      const employeeId = resolveAttendance(record);
      const before = readAttendanceForAudit(database, record.date, employeeId);
      upsertAttendanceRecord(database, record, employeeId);
      const key = `${record.date}|${record.employeeId}`;
      revisions.attendance[key] = database.prepare("SELECT revision FROM attendance_records WHERE date = ? AND employee_id = ?").get(record.date, employeeId).revision;
      auditEntries.push({ type: "attendance", op: before ? "update" : "create", date: record.date, name: employeeName(employeeId), before, after: readAttendanceForAudit(database, record.date, employeeId) });
    });

    input.employees.forEach(({ employee }) => {
      const clientId = String(employee.id || "");
      const id = employeeIdMap.get(idMap[clientId] || clientId);
      if (id) revisions.employees[idMap[clientId] || clientId] = database.prepare("SELECT revision FROM employees WHERE id = ?").get(id).revision;
    });

    let version = getSyncVersion(database);
    const changed = auditEntries.length > 0;
    if (changed) {
      version += 1;
      database.prepare("UPDATE sync_meta SET version = ?, updated_at = CURRENT_TIMESTAMP WHERE id = 1").run(version);
    }
    database.exec("COMMIT");

    return {
      summary: {
        version,
        employees: input.employees.length,
        workRecords: input.records.length,
        attendanceRecords: input.attendance.length,
        deletedWorkRecords: deleted.records.length,
        deletedAttendanceRecords: deleted.attendance.length
      },
      revisions,
      deleted,
      idMap,
      auditEntries: auditEntries.slice(0, MAX_AUDITED_CHANGES),
      auditTruncated: Math.max(0, auditEntries.length - MAX_AUDITED_CHANGES)
    };
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

function normalizeChanges(changes) {
  if (!changes || typeof changes !== "object") throw badRequest("changes 객체가 필요합니다.");
  const list = (value, name) => {
    if (value === undefined) return [];
    if (!Array.isArray(value)) throw badRequest(`changes.${name}는 배열이어야 합니다.`);
    return value;
  };
  const datePattern = /^\d{4}-\d{2}-\d{2}$/;
  const requireDate = (date, name) => {
    if (!datePattern.test(String(date || ""))) throw badRequest(`changes.${name}의 날짜 형식이 올바르지 않습니다.`);
    return String(date);
  };
  const revision = value => (value === null || value === undefined ? null : Number(value));
  return {
    employees: list(changes.employees, "employees").map(item => {
      if (!item?.employee?.name) throw badRequest("이름이 없는 직원 데이터가 있습니다.");
      return { employee: item.employee, expectedRevision: revision(item.expectedRevision) };
    }),
    employeeOrder: changes.employeeOrder === undefined || changes.employeeOrder === null ? null : list(changes.employeeOrder, "employeeOrder").map(String),
    records: list(changes.records, "records").map(item => {
      requireDate(item?.record?.date, "records");
      return { record: item.record, expectedRevision: revision(item.expectedRevision) };
    }),
    recordDeletes: list(changes.recordDeletes, "recordDeletes").map(item => ({ date: requireDate(item?.date, "recordDeletes"), expectedRevision: revision(item.expectedRevision) })),
    attendance: list(changes.attendance, "attendance").map(item => {
      requireDate(item?.record?.date, "attendance");
      return { record: item.record, expectedRevision: revision(item.expectedRevision) };
    }),
    attendanceDeletes: list(changes.attendanceDeletes, "attendanceDeletes").map(item => ({
      date: requireDate(item?.date, "attendanceDeletes"),
      employeeId: item.employeeId,
      name: item.name,
      expectedRevision: revision(item.expectedRevision)
    }))
  };
}

function readEmployeeForAudit(database, id) {
  return database.prepare(`
    SELECT name, hire_date AS hireDate, retire_date AS retireDate, mri_start_date AS mriStartDate,
      ot_start_date AS otStartDate, night_start_date AS nightStartDate
    FROM employees WHERE id = ?
  `).get(id) || null;
}

function readRecordForAudit(database, date, employeeName) {
  const row = database.prepare(`
    SELECT mri_employee_id AS mri, xray_employee_id AS xray, night_mri_employee_id AS nightMri,
      night_xray_employee_id AS nightXray, memo
    FROM work_records WHERE date = ?
  `).get(date);
  if (!row) return null;
  const name = id => (id ? employeeName(id) : "");
  return { mri: name(row.mri), xray: name(row.xray), nightMri: name(row.nightMri), nightXray: name(row.nightXray), memo: row.memo };
}

function readAttendanceForAudit(database, date, employeeId) {
  const row = database.prepare(`
    SELECT ot, early_ot AS earlyOt, other_ot AS otherOt, ot_used AS otUsed, night_ot AS nightOt,
      holiday_ot AS holidayOt, flex_ot AS flexOt,
      CASE WHEN internal_off = '토요일OFF' THEN '토요일OFF' ELSE off END AS off, note
    FROM attendance_records WHERE date = ? AND employee_id = ?
  `).get(date, employeeId);
  return row ? { ...row } : null;
}

function deleteEmployeeCompletely(database, employeeId) {
  const id = Number(employeeId);
  const employee = database.prepare("SELECT id, name FROM employees WHERE id = ?").get(id);
  if (!employee) {
    const error = new Error("삭제할 직원을 찾을 수 없습니다.");
    error.statusCode = 404;
    throw error;
  }

  database.exec("BEGIN IMMEDIATE");
  try {
    const clearedAssignments = Number(database.prepare(`
      SELECT
        SUM(CASE WHEN mri_employee_id = ? THEN 1 ELSE 0 END)
        + SUM(CASE WHEN xray_employee_id = ? THEN 1 ELSE 0 END)
        + SUM(CASE WHEN night_mri_employee_id = ? THEN 1 ELSE 0 END)
        + SUM(CASE WHEN night_xray_employee_id = ? THEN 1 ELSE 0 END) AS count
      FROM work_records
    `).get(id, id, id, id)?.count || 0);
    database.prepare(`
      UPDATE work_records
      SET mri_employee_id = CASE WHEN mri_employee_id = ? THEN NULL ELSE mri_employee_id END,
          xray_employee_id = CASE WHEN xray_employee_id = ? THEN NULL ELSE xray_employee_id END,
          night_mri_employee_id = CASE WHEN night_mri_employee_id = ? THEN NULL ELSE night_mri_employee_id END,
          night_xray_employee_id = CASE WHEN night_xray_employee_id = ? THEN NULL ELSE night_xray_employee_id END
    `).run(id, id, id, id);
    const unlinkedUsers = Number(database.prepare("UPDATE users SET employee_id = NULL WHERE employee_id = ?").run(id).changes || 0);
    const deletedAttendanceRecords = Number(database.prepare("DELETE FROM attendance_records WHERE employee_id = ?").run(id).changes || 0);
    database.prepare("DELETE FROM employees WHERE id = ?").run(id);
    const version = getSyncVersion(database) + 1;
    database.prepare("UPDATE sync_meta SET version = ?, updated_at = CURRENT_TIMESTAMP WHERE id = 1").run(version);
    database.exec("COMMIT");
    return { employeeId: id, name: employee.name, deletedAttendanceRecords, clearedAssignments, unlinkedUsers, version };
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

function validateLocalData(localData) {
  if (!localData || typeof localData !== "object") {
    throw badRequest("가져올 JSON 데이터 구조가 올바르지 않습니다.");
  }
  if (!Array.isArray(localData.employees)) {
    throw badRequest("employees 배열이 필요합니다.");
  }
  if (!Array.isArray(localData.records)) {
    throw badRequest("records 배열이 필요합니다.");
  }
  if (!Array.isArray(localData.attendanceRecords)) {
    localData.attendanceRecords = [];
  }
}

function getSyncVersion(database) {
  const row = database.prepare("SELECT version FROM sync_meta WHERE id = 1").get();
  return Number(row?.version || 0);
}

function upsertEmployee(database, employee, index) {
  const normalizedEmployee = {
    name: employee.name || "",
    displayOrder: index,
    hireDate: employee.hireDate || "",
    retireDate: employee.retireDate || "",
    mriStartDate: employee.mriStartDate || (employee.canMri ? employee.hireDate || "1900-01-01" : ""),
    otStartDate: employee.otStartDate || (employee.isOtEligible !== false ? employee.hireDate || "1900-01-01" : ""),
    nightStartDate: employee.nightStartDate || (employee.isNightEligible !== false ? employee.hireDate || "1900-01-01" : "")
  };

  if (!normalizedEmployee.name) {
    throw badRequest("이름이 없는 직원 데이터가 있습니다.");
  }

  const existingEmployee = /^\d+$/.test(String(employee.id || ""))
    ? database.prepare("SELECT id FROM employees WHERE id = ?").get(Number(employee.id))
    : database.prepare("SELECT id FROM employees WHERE name = ?").get(normalizedEmployee.name);

  if (existingEmployee) {
    database.prepare(`
      UPDATE employees
      SET name = ?,
          display_order = ?,
          hire_date = NULLIF(?, ''),
          retire_date = NULLIF(?, ''),
          mri_start_date = NULLIF(?, ''),
          ot_start_date = NULLIF(?, ''),
          night_start_date = NULLIF(?, ''),
          revision = revision + 1,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(
      normalizedEmployee.name,
      normalizedEmployee.displayOrder,
      normalizedEmployee.hireDate,
      normalizedEmployee.retireDate,
      normalizedEmployee.mriStartDate,
      normalizedEmployee.otStartDate,
      normalizedEmployee.nightStartDate,
      existingEmployee.id
    );
    return existingEmployee.id;
  }

  const result = database.prepare(`
    INSERT INTO employees (
      name,
      display_order,
      hire_date,
      retire_date,
      mri_start_date,
      ot_start_date,
      night_start_date
    )
    VALUES (?, ?, NULLIF(?, ''), NULLIF(?, ''), NULLIF(?, ''), NULLIF(?, ''), NULLIF(?, ''))
  `).run(
    normalizedEmployee.name,
    normalizedEmployee.displayOrder,
    normalizedEmployee.hireDate,
    normalizedEmployee.retireDate,
    normalizedEmployee.mriStartDate,
    normalizedEmployee.otStartDate,
    normalizedEmployee.nightStartDate
  );

  return Number(result.lastInsertRowid);
}

function upsertWorkRecord(database, record, employeeIdMap) {
  const date = record.date || "";
  if (!date) return;

  const mriEmployeeId = record.needsOt ? employeeIdMap.get(record.mriEmployeeId) || null : null;
  const xrayEmployeeId = record.needsOt ? employeeIdMap.get(record.xrayEmployeeId) || null : null;
  const nightMriEmployeeId = employeeIdMap.get(record.nightMriEmployeeId) || null;
  const nightXrayEmployeeId = employeeIdMap.get(record.nightXrayEmployeeId) || null;

  database.prepare(`
    INSERT INTO work_records (
      date,
      mri_employee_id,
      xray_employee_id,
      night_mri_employee_id,
      night_xray_employee_id,
      memo
    )
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(date) DO UPDATE SET
      mri_employee_id = excluded.mri_employee_id,
      xray_employee_id = excluded.xray_employee_id,
      night_mri_employee_id = excluded.night_mri_employee_id,
      night_xray_employee_id = excluded.night_xray_employee_id,
      memo = excluded.memo,
      revision = work_records.revision + 1,
      updated_at = CURRENT_TIMESTAMP
  `).run(
    date,
    mriEmployeeId,
    xrayEmployeeId,
    nightMriEmployeeId,
    nightXrayEmployeeId,
    record.memo || ""
  );
}

function upsertAttendanceRecord(database, record, employeeId) {
  const date = record.date || "";
  if (!date) return;

  let otParts;
  let flexParts;
  let noteParts;
  try {
    otParts = getOtParts(record);
    flexParts = getFlexParts(record);
    noteParts = getNoteParts(record, otParts, flexParts);
  } catch (error) {
    // OT values come from the client, so an invalid value is a bad request, not a server fault.
    throw badRequest(`${date} ${record.name || ""} 근태: ${error.message}`.replace(/\s+/g, " "));
  }
  const ot = otParts.otEarned + otParts.otUsed;
  const flexOt = flexParts.flexEarned + flexParts.flexUsed;
  const internalOff = record.off === "토요일OFF" ? "토요일OFF" : "";
  const exportOff = record.off === "토요일OFF" ? "" : record.off || "";

  database.prepare(`
    INSERT INTO attendance_records (
      date,
      employee_id,
      ot,
      ot_earned,
      early_ot,
      other_ot,
      ot_used,
      night_ot,
      holiday_ot,
      flex_ot,
      flex_earned,
      flex_used,
      flex_reason,
      off,
      internal_off,
      manual_note,
      auto_note,
      note
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(date, employee_id) DO UPDATE SET
      ot = excluded.ot,
      ot_earned = excluded.ot_earned,
      early_ot = excluded.early_ot,
      other_ot = excluded.other_ot,
      ot_used = excluded.ot_used,
      night_ot = excluded.night_ot,
      holiday_ot = excluded.holiday_ot,
      flex_ot = excluded.flex_ot,
      flex_earned = excluded.flex_earned,
      flex_used = excluded.flex_used,
      flex_reason = excluded.flex_reason,
      off = excluded.off,
      internal_off = excluded.internal_off,
      manual_note = excluded.manual_note,
      auto_note = excluded.auto_note,
      note = excluded.note,
      revision = attendance_records.revision + 1,
      updated_at = CURRENT_TIMESTAMP
  `).run(
    date,
    employeeId,
    ot,
    otParts.otEarned,
    OtModel.getSplit(record)?.earlyOt ?? null,
    OtModel.getSplit(record)?.otherOt ?? null,
    otParts.otUsed,
    toNumberOrZero(record.nightOt),
    toNumberOrZero(record.holidayOt),
    flexOt,
    flexParts.flexEarned,
    flexParts.flexUsed,
    record.flexReason || "",
    exportOff,
    internalOff,
    noteParts.manualNote,
    noteParts.autoNote,
    noteParts.note
  );
}

function getOtParts(record) {
  const split = OtModel.getSplit(record);
  if (split) return { otEarned: split.otEarned, otUsed: normalizeOtUsedValue(record.otUsed) };
  const legacyOt = toNumberOrZero(record.ot);
  const hasStoredParts = record.otEarned !== undefined || record.otUsed !== undefined;

  if (hasStoredParts) {
    return {
      otEarned: toNumberOrZero(record.otEarned),
      otUsed: normalizeOtUsedValue(record.otUsed)
    };
  }

  return {
    otEarned: legacyOt > 0 ? legacyOt : 0,
    otUsed: legacyOt < 0 ? legacyOt : 0
  };
}

function normalizeOtUsedValue(value) {
  const numberValue = toNumberOrZero(value);
  if (numberValue === 0) return 0;
  return -Math.abs(numberValue);
}

function getFlexParts(record) {
  const hasStoredParts = record.flexEarned !== undefined || record.flexUsed !== undefined;
  const legacyFlexOt = toNumberOrZero(record.flexOt);
  const storedFlexEarned = toNumberOrZero(record.flexEarned);
  const storedFlexUsed = normalizeOtUsedValue(record.flexUsed);

  if (hasStoredParts && (storedFlexEarned !== 0 || storedFlexUsed !== 0 || legacyFlexOt === 0)) {
    return {
      flexEarned: storedFlexEarned,
      flexUsed: storedFlexUsed
    };
  }

  return {
    flexEarned: legacyFlexOt > 0 ? legacyFlexOt : 0,
    flexUsed: legacyFlexOt < 0 ? legacyFlexOt : 0
  };
}

function getNoteParts(record, otParts, flexParts) {
  const autoNote = buildAttendanceAutoNote(otParts, flexParts, record.flexReason || "").trim();
  const manualNote = getManualNote(record, autoNote);

  return {
    manualNote,
    autoNote,
    note: [manualNote, autoNote].filter(Boolean).join(" + ")
  };
}

function getManualNote(record, autoNote) {
  if (record.manualNote !== undefined) {
    return String(record.manualNote || "").trim();
  }

  const existingNote = String(record.note || "").trim();
  if (!existingNote) return "";
  if (!autoNote) return existingNote;
  if (existingNote.endsWith(autoNote)) {
    return existingNote.slice(0, -autoNote.length).replace(/\s*\+\s*$/, "").trim();
  }
  return existingNote;
}

function buildAttendanceAutoNote(otParts, flexParts, flexReason) {
  const parts = [];

  if (otParts.otEarned !== 0 && otParts.otUsed !== 0) {
    parts.push(`OT(${formatNumberForNote(otParts.otEarned)})`);
  }
  if (otParts.otUsed !== 0) {
    const absoluteUsedValue = Math.abs(otParts.otUsed);
    if (absoluteUsedValue === 4) {
      parts.push(`OT사용 반차(${formatNumberForNote(otParts.otUsed)})`);
    } else if (absoluteUsedValue === 8) {
      parts.push(`OT사용 off(${formatNumberForNote(otParts.otUsed)})`);
    } else {
      parts.push(`OT사용(${formatNumberForNote(otParts.otUsed)})`);
    }
  }
  if (flexParts.flexEarned !== 0) {
    const cleanReason = String(flexReason || "").trim();
    parts.push(`탄력 ${cleanReason}(${formatNumberForNote(flexParts.flexEarned)})`);
  }
  if (flexParts.flexUsed !== 0) {
    parts.push(`탄력사용(${formatNumberForNote(flexParts.flexUsed)})`);
  }

  return parts.join(" + ");
}

function formatNumberForNote(value) {
  return Number.isInteger(value) ? String(value) : String(value);
}

function toNumberOrZero(value) {
  const numberValue = Number(value);
  return Number.isFinite(numberValue) ? numberValue : 0;
}

module.exports = { importLocalData, applyChanges, deleteEmployeeCompletely };

