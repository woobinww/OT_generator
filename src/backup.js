const { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, unlinkSync } = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const defaultBackupDirectory = path.join(__dirname, "..", "data", "backups");
const defaultDatabasePath = path.join(__dirname, "..", "data", "work-attendance.sqlite");
const DEFAULT_RETENTION = 30;
// Kept per backup kind so frequent restarts cannot push daily or manual backups out.
const DEFAULT_KIND_RETENTION = {
  startup: 10,
  daily: 30,
  manual: 30,
  "before-restore": 10,
  "before-delete": 20
};
const BACKUP_NAME_PATTERN = /^work-attendance-(\d{8}T\d{6,9}Z)-(.+)\.sqlite$/;
const REQUIRED_TABLES = ["employees", "work_records", "attendance_records", "users"];

function createBackupManager(database, options = {}) {
  const directory = options.directory || process.env.BACKUP_DIR || defaultBackupDirectory;
  const databasePath = options.databasePath || process.env.DB_PATH || defaultDatabasePath;
  const exitProcess = options.exit || (code => process.exit(code));
  const retentionFor = buildRetentionLookup(options.retention);
  if (!existsSync(directory)) mkdirSync(directory, { recursive: true });

  function createBackup(reason = "manual") {
    const safeReason = String(reason).replace(/[^a-zA-Z0-9_-]/g, "_") || "manual";
    let time = Date.now();
    let target = backupPathFor(time, safeReason);
    while (existsSync(target)) target = backupPathFor(++time, safeReason);
    const escaped = target.replaceAll("'", "''");
    database.exec(`VACUUM INTO '${escaped}'`);
    prune();
    return { fileName: path.basename(target), path: target };
  }

  function backupPathFor(time, reason) {
    const stamp = new Date(time).toISOString().replace(/[-:.]/g, "");
    return path.join(directory, `work-attendance-${stamp}-${reason}.sqlite`);
  }

  function listBackups() {
    if (!existsSync(directory)) return [];
    return readdirSync(directory)
      .filter(name => BACKUP_NAME_PATTERN.test(name))
      .map(fileName => ({ fileName, kind: fileName.match(BACKUP_NAME_PATTERN)[2], path: path.join(directory, fileName) }))
      .sort((a, b) => b.fileName.localeCompare(a.fileName));
  }

  function prune() {
    const byKind = new Map();
    listBackups().forEach(item => {
      if (!byKind.has(item.kind)) byKind.set(item.kind, []);
      byKind.get(item.kind).push(item);
    });
    byKind.forEach((items, kind) => {
      items.slice(Math.max(0, retentionFor(kind))).forEach(item => unlinkSync(item.path));
    });
  }

  function restoreBackup(fileName) {
    const item = listBackups().find(candidate => candidate.fileName === fileName);
    if (!item) throw withStatus(new Error("선택한 백업 파일을 찾을 수 없습니다."), 404);

    // 1. Secure the chosen file first so pruning or deletion cannot remove it mid-restore.
    const stagingPath = path.join(directory, `.restore-staging-${Date.now()}.sqlite`);
    copyFileSync(item.path, stagingPath);
    try {
      verifyBackupFile(stagingPath);
      clearSessions(stagingPath);
    } catch (error) {
      removeDatabaseFile(stagingPath);
      throw error;
    }

    // 2. Keep the live data, then swap files while the database is closed.
    let preRestoreBackup;
    try {
      preRestoreBackup = createBackup("before-restore");
    } catch (error) {
      removeDatabaseFile(stagingPath);
      throw error;
    }

    database.close();
    try {
      // A stale WAL from the old database would be replayed onto the restored file.
      removeSidecarFiles(databasePath);
      copyFileSync(stagingPath, databasePath);
    } catch (error) {
      let rolledBack = false;
      try {
        removeSidecarFiles(databasePath);
        copyFileSync(preRestoreBackup.path, databasePath);
        rolledBack = true;
      } catch {
        rolledBack = false;
      }
      removeDatabaseFile(stagingPath);
      // The connection is closed either way, so restart to reopen whatever is on disk.
      setTimeout(() => exitProcess(1), 100);
      throw withStatus(new Error(rolledBack
        ? `복원에 실패해 복원 전 상태(${preRestoreBackup.fileName})로 되돌렸습니다. 서버를 재시작합니다. (${error.message})`
        : `복원에 실패했고 자동 되돌리기도 실패했습니다. 서버를 재시작합니다. 백업 ${preRestoreBackup.fileName}을 확인해 주세요. (${error.message})`), 500);
    }

    removeDatabaseFile(stagingPath);
    setTimeout(() => exitProcess(0), 100);
    return { fileName: item.fileName, preRestoreBackup: preRestoreBackup.fileName };
  }

  return { createBackup, listBackups, prune, restoreBackup };
}

function buildRetentionLookup(retentionOption) {
  const envDefault = Number(process.env.BACKUP_RETENTION);
  return kind => {
    if (typeof retentionOption === "number") return retentionOption;
    if (retentionOption && typeof retentionOption === "object" && Number.isFinite(Number(retentionOption[kind]))) {
      return Number(retentionOption[kind]);
    }
    const envValue = Number(process.env[`BACKUP_RETENTION_${kind.toUpperCase().replace(/-/g, "_")}`]);
    if (Number.isFinite(envValue) && envValue > 0) return envValue;
    if (DEFAULT_KIND_RETENTION[kind]) return DEFAULT_KIND_RETENTION[kind];
    return Number.isFinite(envDefault) && envDefault > 0 ? envDefault : DEFAULT_RETENTION;
  };
}

function verifyBackupFile(filePath) {
  let check;
  try {
    check = new DatabaseSync(filePath, { readOnly: true });
    const integrity = check.prepare("PRAGMA integrity_check").get();
    if (Object.values(integrity || {})[0] !== "ok") throw new Error("무결성 검사 실패");
    const tables = new Set(check.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => row.name));
    const missing = REQUIRED_TABLES.filter(name => !tables.has(name));
    if (missing.length) throw new Error(`필수 테이블 없음: ${missing.join(", ")}`);
  } catch (error) {
    throw withStatus(new Error(`백업 파일이 손상되었거나 이 프로그램의 DB가 아닙니다. 복원하지 않았습니다. (${error.message})`), 422);
  } finally {
    try { check?.close(); } catch {}
  }
}

// Logins saved in an old backup must not come back to life after a restore.
function clearSessions(filePath) {
  const staged = new DatabaseSync(filePath);
  try {
    const hasSessions = staged.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sessions'").get();
    if (hasSessions) staged.exec("DELETE FROM sessions");
  } finally {
    staged.close();
  }
}

function removeDatabaseFile(filePath) {
  rmSync(filePath, { force: true });
  removeSidecarFiles(filePath);
}

function removeSidecarFiles(databasePath) {
  rmSync(`${databasePath}-wal`, { force: true });
  rmSync(`${databasePath}-shm`, { force: true });
}

function withStatus(error, statusCode) {
  error.statusCode = statusCode;
  error.expose = true;
  return error;
}

module.exports = { createBackupManager };
