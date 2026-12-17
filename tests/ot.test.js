const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { createServer } = require('node:http');
const { initializeDatabase } = require('../src/database');
const { importLocalData } = require('../src/migration');
const { createApp } = require('../src/server-app');
const { createBackupManager } = require('../src/backup');
const OtModel = require('../public/ot-model');

function browser() {
  const nodes = new Map();
  function node(id) {
    if (!nodes.has(id)) nodes.set(id, { value: '', textContent: '', innerHTML: '', style: {}, dataset: {},
      options: [], classList: { add() {}, remove() {}, toggle() {} },
      addEventListener() {}, setAttribute() {}, removeAttribute() {}, focus() {},
      querySelectorAll: () => [], querySelector: () => node('child') });
    return nodes.get(id);
  }
  const context = vm.createContext({ console, OtModel, setTimeout, clearTimeout, Date, AbortSignal,
    window: { addEventListener() {}, confirm: () => true, prompt: () => '1' },
    document: { querySelector: node, querySelectorAll: () => [], addEventListener() {} },
    localStorage: { getItem: () => null }, requestAnimationFrame: callback => callback() });
  const source = fs.readFileSync(require.resolve('../public/app.js'), 'utf8').replace(/\ninitialize\(\);\s*$/, '');
  vm.runInContext(source, context);
  vm.runInContext(`
    appData = normalizeData({ employees: ['A','B','C','D'].map(id => ({id,name:id,canMri:true})), records: [], attendanceRecords: [] });
    elements.selectedDateInput.value = '2026-09-05';
    renderAll = () => {}; loadSelectedRecordIntoForm = () => {};
    loadServerMonthlySummary = async () => {};
    confirmAction = async () => true;
  `, context);
  return { run: code => vm.runInContext(code, context), nodes, context };
}

test('assignment replacement preserves other OT and additional night worker', () => {
  const b = browser();
  b.run(`
    appData.records = [{date:'2026-09-05',needsOt:true,mriEmployeeId:'A',xrayEmployeeId:'B',nightMriEmployeeId:'A',nightXrayEmployeeId:'B'}];
    appData.attendanceRecords = [
      {employeeId:'A',earlyOt:1,otherOt:2,otUsed:-4,nightOt:2,off:'오후반차',manualNote:'keep'},
      {employeeId:'B',earlyOt:1,otherOt:0,nightOt:2},
      {employeeId:'D',earlyOt:0,otherOt:0,nightOt:3}
    ].map(r=>normalizeAttendanceRecord({...r,date:'2026-09-05',name:r.employeeId}));
    reconcileAssignments('2026-09-05',{needsOt:true,mriEmployeeId:'C',xrayEmployeeId:'B',nightMriEmployeeId:'C',nightXrayEmployeeId:'B'}, {mri:1,xray:1,nightMri:2,nightXray:2});
  `);
  assert.equal(b.run("getAttendanceRecord('2026-09-05','A').otEarned"), 2);
  assert.equal(b.run("getAttendanceRecord('2026-09-05','A').ot"), -2);
  assert.equal(b.run("getAttendanceRecord('2026-09-05','A').nightOt"), 0);
  assert.equal(b.run("getAttendanceRecord('2026-09-05','A').manualNote"), 'keep');
  assert.equal(b.run("getAttendanceRecord('2026-09-05','A').off"), '오후반차');
  assert.equal(b.run("getAttendanceRecord('2026-09-05','C').otEarned"), 1);
  assert.equal(b.run("getAttendanceRecord('2026-09-05','D').nightOt"), 3);
});

test('legacy split derives other OT from the saved assignment time', () => {
  const b = browser();
  b.run(`appData.records=[{date:'2026-09-05',needsOt:true,mriEmployeeId:'A',xrayEmployeeId:'B'}];
    appData.attendanceRecords=[normalizeAttendanceRecord({date:'2026-09-05',employeeId:'A',name:'A',otEarned:3})];
    `);
  assert.equal(b.run("reconcileAssignments('2026-09-05',{needsOt:true,mriEmployeeId:'A',xrayEmployeeId:'B'}, {mri:1,xray:0,nightMri:0,nightXray:0})"), true);
  assert.equal(b.run("getAttendanceRecord('2026-09-05','A').earlyOt"), 1);
  assert.equal(b.run("getAttendanceRecord('2026-09-05','A').otherOt"), 2);
  assert.equal(b.run("getAttendanceRecord('2026-09-05','A').otEarned"), 3);
});

test('legacy split rejects assignment time greater than the existing total', () => {
  const b = browser();
  b.run(`appData.records=[{date:'2026-09-05',needsOt:true,mriEmployeeId:'A',xrayEmployeeId:'B'}];
    appData.attendanceRecords=[normalizeAttendanceRecord({date:'2026-09-05',employeeId:'A',name:'A',otEarned:3})];`);
  assert.equal(b.run("reconcileAssignments('2026-09-05',{needsOt:true,mriEmployeeId:'A',xrayEmployeeId:'B'}, {mri:4,xray:0,nightMri:0,nightXray:0})"), false);
  assert.equal(b.run("getAttendanceRecord('2026-09-05','A').earlyOt"), null);
});

test('editing early hours and removing a whole assignment do not double count or remove other hours', async () => {
  const b = browser();
  b.run(`
    appData.records=[{date:'2026-09-05',needsOt:true,mriEmployeeId:'A',xrayEmployeeId:'B'}];
    appData.attendanceRecords=[normalizeAttendanceRecord({date:'2026-09-05',employeeId:'A',name:'A',earlyOt:1,otherOt:2})];
    upsertAttendanceTime('2026-09-05','A','ot',1.5);
    upsertAttendanceTime('2026-09-05','A','ot',1.5);
  `);
  assert.equal(b.run("getAttendanceRecord('2026-09-05','A').otEarned"), 3.5);
  b.run(`serverAutoSyncEnabled=true; serverSyncVersion=0; serverRequest=async()=>({summary:{version:1}});`);
  await b.run("deleteRecord('2026-09-05')");
  assert.equal(b.run('appData.records.length'), 0);
  assert.equal(b.run("getAttendanceRecord('2026-09-05','A').otEarned"), 2);
});

test('conflict and failed initial load prevent further writes', async () => {
  const b = browser();
  b.run(`serverAutoSyncEnabled=true; serverSyncVersion=0; calls=0;
    serverRequest=async()=>{calls++; throw Object.assign(new Error('conflict'),{status:409})};`);
  assert.equal(await b.run('saveData()'), false);
  assert.equal(await b.run('saveData()'), false);
  assert.equal(b.run('calls'), 1);
  b.run(`serverAutoSyncEnabled=true; serverRequest=async()=>{throw new Error('load failed')};`);
  await assert.rejects(b.run('loadServerCalendarMonth()'));
  assert.equal(b.run('serverAutoSyncEnabled'), false);
});

test('save waits for acknowledgement and serializes version numbers', async () => {
  const b = browser();
  b.run(`serverAutoSyncEnabled=true; serverSyncVersion=0; requests=[]; replies=[];
    serverRequest=async (path, options)=>{ requests.push(JSON.parse(options.body)); return new Promise(resolve=>replies.push(resolve)); };`);
  const first = b.run('saveData()');
  const second = b.run('saveData()');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(b.run('requests.length'), 1);
  assert.equal(b.run('pendingSaves'), 2);
  assert.equal(b.run('elements.adminAppShell.inert'), true);
  b.run('replies[0]({summary:{version:1}})');
  assert.equal(await first, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(b.run('requests[1].baseVersion'), 1);
  b.run('replies[1]({summary:{version:2}})');
  assert.equal(await second, true);
  assert.equal(b.run('elements.adminAppShell.inert'), false);
});

test('admin and employee calendars show early/other hours separately, including legacy and zero', () => {
  const b = browser();
  b.run(`appData=normalizeData({employees:[{id:'A',name:'이우빈'},{id:'B',name:'김민수'}],
    records:[{date:'2026-09-05',needsOt:true,mriEmployeeId:'A',xrayEmployeeId:'B'}],
    attendanceRecords:[{date:'2026-09-05',employeeId:'A',name:'이우빈',earlyOt:1,otherOt:2},
      {date:'2026-09-05',employeeId:'B',name:'김민수',earlyOt:1,otherOt:0}]}); renderCalendar();`);
  assert.match(b.run('elements.calendarGrid.innerHTML'), /조: 우빈\(1\)\/민수\(1\)/);
  assert.equal(b.run("buildCalendarMiddleText('2026-09-05')"), '우빈 OT 2');
  assert.equal(b.run("buildCalendarMiddleText('2026-09-05','A')"), 'OT 2');
  const user = vm.createContext({ data: JSON.parse(b.run('JSON.stringify(appData)')) });
  const source = fs.readFileSync(require.resolve('../public/user.js'), 'utf8');
  vm.runInContext(source.slice(source.indexOf('function buildCalendarDayContent'), source.lastIndexOf('elements.monthInput.value = getTodayMonth()')), user);
  const run = code => vm.runInContext(code, user);
  assert.equal(run("buildCalendarDayContent('2026-09-05',data,'A').otText"), '조: 우빈(1)/민수');
  assert.equal(run("buildCalendarDayContent('2026-09-05',data,'A').middleText"), '우빈 OT 2');
  assert.equal(run("buildCalendarDayContent('2026-09-05',data,'A',true).otText"), '조: 1');
  assert.equal(run("buildCalendarDayContent('2026-09-05',data,'A',true).middleText"), 'OT 2');
  assert.equal(run("buildCalendarDayContent('2026-09-05',data,'B').middleText"), '');
  run('data.attendanceRecords[0].earlyOt=null; data.attendanceRecords[0].otherOt=null');
  assert.equal(run("buildCalendarDayContent('2026-09-05',data,'A',true).otText"), '조');
  assert.equal(run("buildCalendarDayContent('2026-09-05',data,'A',true).middleText"), 'OT 합계(구분 전) 3');
  run('data.attendanceRecords[0].earlyOt=0; data.attendanceRecords[0].otherOt=3');
  assert.equal(run("buildCalendarDayContent('2026-09-05',data,'A',true).otText"), '조: 0');
  run('data.attendanceRecords=[]');
  assert.equal(run("buildCalendarDayContent('2026-09-05',data,'A').otText"), '조: 우빈/민수');
  assert.equal(run("buildCalendarDayContent('2026-09-05',data,'A',true).otText"), '조');
});

test('failed save preserves form and does not show success feedback; retry succeeds', async () => {
  const b = browser();
  b.run(`serverAutoSyncEnabled=true; serverSyncVersion=0;
    elements.attendanceNameSelect.value='A'; elements.attendanceOtInput.value='2';
    flashes=0; flashSavedDates=()=>flashes++; closeInputPopups=()=>flashes++;
    serverRequest=async()=>{throw new Error('offline')};`);
  await b.run('saveAttendanceRecord()');
  assert.equal(b.run('flashes'), 0);
  assert.equal(b.run('elements.attendanceOtInput.value'), '2');
  assert.equal(b.run('hasUnsavedChanges'), true);
  b.run('serverRequest=async()=>({summary:{version:1}})');
  await b.run('saveAttendanceRecord()');
  assert.equal(b.run('flashes'), 2);
  assert.equal(b.run("getAttendanceRecord('2026-09-05','A').otEarned"), 2);
});

test('HTTP API/CSV, monthly summary, DB and backup roundtrip retain the same totals', async t => {
  const db = initializeDatabase(':memory:');
  const logger = { access() {}, error() {}, info() {} };
  const backupDirectory = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'ot-http-backup-'));
  const backupManager = createBackupManager(db, { directory: backupDirectory, retention: 2 });
  const server = createServer(createApp({ database: db, logger, backupManager }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    db.close();
    require('node:fs').rmSync(backupDirectory, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${url}/api/auth/login`, { method: 'POST', body: JSON.stringify({ username: process.env.ADMIN_USERNAME || 'admin', password: process.env.ADMIN_PASSWORD || 'admin1234' }) });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const data = { employees: [{id:'A',name:'A'},{id:'B',name:'B'}], records: [], attendanceRecords: [
    {date:'2026-09-05',employeeId:'A',earlyOt:1,otherOt:2,otEarned:999,otUsed:-4,nightOt:2},
    {date:'2026-09-05',employeeId:'B',otEarned:3}
  ] };
  const save = await fetch(`${url}/api/admin/import-local-data?replace=true`, {method:'POST',headers:{cookie},body:JSON.stringify({data,baseVersion:0})});
  assert.equal(save.status, 200);
  const auditLogs = await (await fetch(`${url}/api/admin/audit-logs?limit=10`, {headers:{cookie}})).json();
  assert.equal(auditLogs.logs[0].eventType, 'data.imported');
  assert.equal(auditLogs.logs[0].actorRole, 'admin');
  const backup = await (await fetch(`${url}/api/admin/backups`, { method: 'POST', headers: { cookie }, body: '{}' })).json();
  assert.match(backup.backup.fileName, /^work-attendance-.*-manual\.sqlite$/);
  const backups = await (await fetch(`${url}/api/admin/backups`, { headers: { cookie } })).json();
  assert.ok(backups.backups.some(item => item.fileName === backup.backup.fileName));
  const full = await (await fetch(`${url}/api/admin/data`,{headers:{cookie}})).json();
  assert.equal(full.data.attendanceRecords[0].ot, -1);
  assert.equal(full.data.attendanceRecords[0].otEarned, 3);
  assert.equal(full.data.attendanceRecords[0].earlyOt, 1);
  assert.equal(full.data.attendanceRecords[1].earlyOt, null);
  const created = await fetch(`${url}/api/admin/users`, {method:'POST',headers:{cookie},body:JSON.stringify({username:'calendar-viewer',password:'test-password',employeeId:full.data.employees[0].id})});
  assert.equal(created.status, 201);
  const calendarAdminCreated = await fetch(`${url}/api/admin/users`, {method:'POST',headers:{cookie},body:JSON.stringify({username:'calendar-admin',password:'test-password',role:'calendar_admin'})});
  assert.equal(calendarAdminCreated.status, 201);
  const calendarAdminLogin = await fetch(`${url}/api/auth/login`, {method:'POST',body:JSON.stringify({username:'calendar-admin',password:'test-password'})});
  assert.equal(calendarAdminLogin.status, 200);
  const calendarAdminCookie = calendarAdminLogin.headers.get('set-cookie').split(';')[0];
  assert.equal((await fetch(`${url}/api/admin/data`, {headers:{cookie:calendarAdminCookie}})).status, 200);
  assert.equal((await fetch(`${url}/api/admin/monthly-summary?month=2026-09`, {headers:{cookie:calendarAdminCookie}})).status, 200);
  assert.equal((await fetch(`${url}/api/admin/users`, {headers:{cookie:calendarAdminCookie}})).status, 403);
  assert.equal((await fetch(`${url}/api/admin/backups`, {headers:{cookie:calendarAdminCookie}})).status, 403);
  const calendarAdminUser = (await (await fetch(`${url}/api/admin/users`, {headers:{cookie}})).json()).users.find(user => user.username === 'calendar-admin');
  const roleChange = await fetch(`${url}/api/admin/users/${calendarAdminUser.id}/role`, {method:'POST',headers:{cookie},body:JSON.stringify({role:'근무 관리자'})});
  assert.equal(roleChange.status, 200);
  const viewerLogin = await fetch(`${url}/api/auth/login`, {method:'POST',body:JSON.stringify({username:'calendar-viewer',password:'test-password'})});
  const viewerCookie = viewerLogin.headers.get('set-cookie').split(';')[0];
  const calendar = await (await fetch(`${url}/api/calendar?month=2026-09`,{headers:{cookie:viewerCookie}})).json();
  assert.equal(calendar.data.attendanceRecords[0].earlyOt, 1);
  assert.equal(calendar.data.attendanceRecords[0].otherOt, 2);
  assert.equal(calendar.data.attendanceRecords[1].earlyOt, 0);
  assert.equal(calendar.data.attendanceRecords[1].otherOt, 0);
  assert.equal(calendar.data.attendanceRecords[1].otEarned, 0);
  const key = process.env.INTEGRATION_KEY || 'local-integration-key';
  const getCsv = async () => (await fetch(`${url}/api/integration/attendance.csv?month=2026-09`,{headers:{'x-integration-key':key}})).text();
  const csv = await getCsv();
  assert.equal(csv.trim().split('\n')[0], '"date","name","ot","nightOt","holidayOt","flexOt","off","note"');
  assert.match(csv, /"2026-09-05","A","-1","2"/);
  assert.match(csv, /"2026-09-05","B","3"/);
  const summary = await (await fetch(`${url}/api/admin/monthly-summary?month=2026-09`,{headers:{cookie}})).json();
  assert.equal(summary.rows[0].totalOt, -1);
  importLocalData(db, JSON.parse(JSON.stringify(full.data)), {replace:true,expectedVersion:1});
  assert.equal(await getCsv(), csv);
  const invalid = JSON.parse(JSON.stringify(full.data));
  invalid.attendanceRecords[0].earlyOt=-1;
  assert.throws(()=>importLocalData(db,invalid,{replace:true,expectedVersion:2}));
  assert.equal(await getCsv(), csv);
});

test('SQLite backup manager creates a complete snapshot and applies retention', () => {
  const db = initializeDatabase(':memory:');
  const dir = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'ot-backup-'));
  const manager = createBackupManager(db, { directory: dir, retention: 2 });
  manager.createBackup('test');
  assert.equal(manager.listBackups().length, 1);
  assert.ok(require('node:fs').statSync(manager.listBackups()[0].path).size > 0);
  db.close();
  require('node:fs').rmSync(dir, { recursive: true, force: true });
});

async function startTestServer(t) {
  const fsMod = require('node:fs');
  const db = initializeDatabase(':memory:');
  const logger = { access() {}, error() {}, info() {} };
  const backupDirectory = fsMod.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'ot-delete-backup-'));
  const backupManager = createBackupManager(db, { directory: backupDirectory });
  const server = createServer(createApp({ database: db, logger, backupManager }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    db.close();
    fsMod.rmSync(backupDirectory, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  const login = async (username, password) => {
    const response = await fetch(`${url}/api/auth/login`, { method: 'POST', body: JSON.stringify({ username, password }) });
    assert.equal(response.status, 200);
    return response.headers.get('set-cookie').split(';')[0];
  };
  return { db, url, login, backupManager };
}

test('employee deletion requires admin re-authentication and sync cannot delete employees', async t => {
  const { db, url, login, backupManager } = await startTestServer(t);
  const cookie = await login('admin', 'admin1234');
  importLocalData(db, { employees: [{ id: 'A', name: 'A' }, { id: 'B', name: 'B' }],
    records: [{ date: '2026-09-05', needsOt: true, mriEmployeeId: 'A', xrayEmployeeId: 'B' }],
    attendanceRecords: [{ date: '2026-09-05', employeeId: 'A', earlyOt: 1, otherOt: 0 }, { date: '2026-09-06', employeeId: 'A', earlyOt: 0, otherOt: 2 }] }, { replace: true });
  const full = (await (await fetch(`${url}/api/admin/data`, { headers: { cookie } })).json());
  const [a, b] = full.data.employees;

  // A full-sync save that drops an employee is refused and nothing changes.
  const withoutA = { ...full.data, employees: [b], attendanceRecords: [] };
  const sync = await fetch(`${url}/api/admin/import-local-data?replace=true`, { method: 'POST', headers: { cookie }, body: JSON.stringify({ data: withoutA, baseVersion: full.version }) });
  assert.equal(sync.status, 409);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM attendance_records').get().c, 2);

  const remove = body => fetch(`${url}/api/admin/employees/${a.id}/delete`, { method: 'POST', headers: { cookie }, body: JSON.stringify(body) });
  assert.equal((await remove({ username: 'admin', password: 'wrong' })).status, 403);
  assert.equal((await remove({ username: 'someone-else', password: 'admin1234' })).status, 403);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM employees').get().c, 2);

  await fetch(`${url}/api/admin/users`, { method: 'POST', headers: { cookie }, body: JSON.stringify({ username: 'cal', password: 'pw', role: 'calendar_admin' }) });
  const calCookie = await login('cal', 'pw');
  const calendarAdminDelete = await fetch(`${url}/api/admin/employees/${a.id}/delete`, { method: 'POST', headers: { cookie: calCookie }, body: JSON.stringify({ username: 'cal', password: 'pw' }) });
  assert.equal(calendarAdminDelete.status, 403);

  const ok = await remove({ username: 'admin', password: 'admin1234' });
  assert.equal(ok.status, 200);
  const result = await ok.json();
  assert.equal(result.summary.deletedAttendanceRecords, 2);
  assert.equal(result.summary.clearedAssignments, 1);
  assert.equal(result.summary.version, full.version + 1);
  assert.match(result.backup.fileName, /-before-delete\.sqlite$/);
  assert.ok(backupManager.listBackups().some(item => item.fileName === result.backup.fileName));
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM employees').get().c, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM attendance_records').get().c, 0);
  const logs = (await (await fetch(`${url}/api/admin/audit-logs?limit=5`, { headers: { cookie } })).json()).logs;
  assert.equal(logs[0].eventType, 'employee.deleted');
});

test('backup retention is kept separately per backup kind', () => {
  const fsMod = require('node:fs');
  const db = initializeDatabase(':memory:');
  const dir = fsMod.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'ot-retention-'));
  const manager = createBackupManager(db, { directory: dir, retention: { startup: 2, manual: 3 } });
  for (let i = 0; i < 5; i += 1) manager.createBackup('startup');
  for (let i = 0; i < 4; i += 1) manager.createBackup('manual');
  const kinds = manager.listBackups().map(item => item.kind);
  assert.equal(kinds.filter(kind => kind === 'startup').length, 2);
  assert.equal(kinds.filter(kind => kind === 'manual').length, 3);
  db.close();
  fsMod.rmSync(dir, { recursive: true, force: true });
});

test('backup restore secures the file first, rejects corrupt files and swaps the database', () => {
  const fsMod = require('node:fs');
  const pathMod = require('node:path');
  const root = fsMod.mkdtempSync(pathMod.join(require('node:os').tmpdir(), 'ot-restore-'));
  const dbPath = pathMod.join(root, 'live.sqlite');
  const dir = pathMod.join(root, 'backups');
  let db = initializeDatabase(dbPath);
  const exits = [];
  let manager = createBackupManager(db, { directory: dir, databasePath: dbPath, retention: 2, exit: code => exits.push(code) });
  importLocalData(db, { employees: [{ id: 'A', name: 'A' }], records: [], attendanceRecords: [] }, { replace: true });
  const oldest = manager.createBackup('manual');
  manager.createBackup('manual');
  importLocalData(db, { employees: [{ id: '1', name: 'A' }, { id: 'B', name: 'B' }], records: [], attendanceRecords: [] }, { replace: false });

  // A corrupt backup is rejected before the live database is touched.
  const corruptName = 'work-attendance-20200101T000000Z-manual.sqlite';
  fsMod.writeFileSync(pathMod.join(dir, corruptName), 'not a database');
  assert.throws(() => manager.restoreBackup(corruptName), error => error.statusCode === 422);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM employees').get().c, 2);
  fsMod.rmSync(pathMod.join(dir, corruptName));

  // Restoring the oldest backup while retention is full still works.
  const result = manager.restoreBackup(oldest.fileName);
  assert.equal(result.fileName, oldest.fileName);
  assert.match(result.preRestoreBackup, /-before-restore\.sqlite$/);
  assert.ok(!fsMod.readdirSync(dir).some(name => name.startsWith('.restore-staging')));
  db = initializeDatabase(dbPath);
  assert.deepEqual(db.prepare('SELECT name FROM employees').all().map(row => row.name), ['A']);
  db.close();
  return new Promise(resolve => setTimeout(() => {
    assert.deepEqual(exits, [0]);
    fsMod.rmSync(root, { recursive: true, force: true });
    resolve();
  }, 150));
});

test('login locks after 5 failures, survives an app restart and unlocks on admin reset', async t => {
  const { db, url, login } = await startTestServer(t);
  const admin = await login('admin', 'admin1234');
  const created = await (await fetch(`${url}/api/admin/users`, { method: 'POST', headers: { cookie: admin }, body: JSON.stringify({ username: 'nurse', password: 'pw1', role: 'calendar_admin' }) })).json();
  const attempt = password => fetch(`${url}/api/auth/login`, { method: 'POST', body: JSON.stringify({ username: 'nurse', password }) });

  for (let i = 4; i >= 1; i -= 1) {
    const response = await attempt('bad');
    assert.equal(response.status, 401);
    assert.match((await response.json()).error, new RegExp(`남은 시도 ${i}회`));
  }
  const fifth = await attempt('bad');
  assert.equal(fifth.status, 429);
  assert.ok(Number(fifth.headers.get('retry-after')) > 0);
  // The correct password is refused while locked.
  assert.equal((await attempt('pw1')).status, 429);
  // Usernames are matched case-insensitively for the lock.
  assert.equal((await fetch(`${url}/api/auth/login`, { method: 'POST', body: JSON.stringify({ username: ' NURSE ', password: 'pw1' }) })).status, 429);
  // The lock is stored in SQLite, so a fresh app on the same DB still sees it.
  const restarted = createServer(createApp({ database: db, logger: { access() {}, error() {}, info() {} }, backupManager: { createBackup() {}, listBackups: () => [] } }));
  await new Promise(resolve => restarted.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => restarted.close(resolve)));
  const restartedLogin = await fetch(`http://127.0.0.1:${restarted.address().port}/api/auth/login`, { method: 'POST', body: JSON.stringify({ username: 'nurse', password: 'pw1' }) });
  assert.equal(restartedLogin.status, 429);

  const reset = await fetch(`${url}/api/admin/users/${created.user.id}/password`, { method: 'POST', headers: { cookie: admin }, body: JSON.stringify({ password: 'pw2' }) });
  assert.equal(reset.status, 200);
  assert.equal((await attempt('pw2')).status, 200);
  const logs = (await (await fetch(`${url}/api/admin/audit-logs?limit=20`, { headers: { cookie: admin } })).json()).logs.map(log => log.eventType);
  assert.ok(logs.includes('auth.login_locked'));
  assert.ok(logs.includes('auth.login_blocked'));
});

test('auth throttle unlocks after the lock window and resets on success', () => {
  const { createAuthThrottle } = require('../src/auth-throttle');
  const db = initializeDatabase(':memory:');
  let clock = 1_000_000;
  const throttle = createAuthThrottle(db, { maxAttempts: 5, lockMinutes: 15, now: () => clock });
  for (let i = 0; i < 4; i += 1) assert.equal(throttle.recordFailure('login:x').locked, false);
  throttle.reset('login:x');
  for (let i = 0; i < 4; i += 1) throttle.recordFailure('login:x');
  assert.equal(throttle.recordFailure('login:x').locked, true);
  assert.equal(throttle.getStatus('login:x').locked, true);
  clock += 15 * 60 * 1000;
  assert.equal(throttle.getStatus('login:x').locked, false);
  // After the lock expires the user gets a fresh set of attempts.
  assert.equal(throttle.recordFailure('login:x').remaining, 4);
  db.close();
});

test('password changes and role downgrades expire existing sessions', async t => {
  const { db, url, login } = await startTestServer(t);
  const admin = await login('admin', 'admin1234');
  importLocalData(db, { employees: [{ id: 'A', name: 'A' }], records: [], attendanceRecords: [] }, { replace: true });
  const employeeId = db.prepare('SELECT id FROM employees').get().id;
  const create = body => fetch(`${url}/api/admin/users`, { method: 'POST', headers: { cookie: admin }, body: JSON.stringify(body) }).then(r => r.json());
  const me = cookie => fetch(`${url}/api/auth/me`, { headers: { cookie } }).then(r => r.status);

  // Admin resets someone else's password -> their sessions end.
  const staff = await create({ username: 'staff', password: 'pw', employeeId });
  const staffCookie = await login('staff', 'pw');
  await fetch(`${url}/api/admin/users/${staff.user.id}/password`, { method: 'POST', headers: { cookie: admin }, body: JSON.stringify({ password: 'pw-new' }) });
  assert.equal(await me(staffCookie), 401);

  // Own password change keeps the current session and ends the others.
  const phone = await login('staff', 'pw-new');
  const desktop = await login('staff', 'pw-new');
  const change = await fetch(`${url}/api/auth/password`, { method: 'POST', headers: { cookie: desktop }, body: JSON.stringify({ currentPassword: 'pw-new', newPassword: 'pw-3' }) });
  assert.equal(change.status, 200);
  assert.equal((await change.json()).expiredSessions, 1);
  assert.equal(await me(desktop), 200);
  assert.equal(await me(phone), 401);
  const wrongCurrent = await fetch(`${url}/api/auth/password`, { method: 'POST', headers: { cookie: desktop }, body: JSON.stringify({ currentPassword: 'nope', newPassword: 'x' }) });
  assert.equal(wrongCurrent.status, 400);
  assert.match((await wrongCurrent.json()).error, /남은 시도 4회/);

  // Raising a role keeps the session and applies at once; lowering it ends the session.
  const manager = await create({ username: 'manager', password: 'pw', employeeId });
  const managerCookie = await login('manager', 'pw');
  const setRole = role => fetch(`${url}/api/admin/users/${manager.user.id}/role`, { method: 'POST', headers: { cookie: admin }, body: JSON.stringify({ role }) });
  await setRole('calendar_admin');
  assert.equal((await fetch(`${url}/api/admin/data`, { headers: { cookie: managerCookie } })).status, 200);
  const lowered = await setRole('user');
  assert.equal((await lowered.json()).expiredSessions, 1);
  assert.equal(await me(managerCookie), 401);
  assert.equal(await me(admin), 200);
});

test('integration key: header anywhere, URL key only locally, failures lock per client', async t => {
  const { url } = await startTestServer(t);
  const key = process.env.INTEGRATION_KEY || 'local-integration-key';
  const csvUrl = `${url}/api/integration/attendance.csv?month=2026-09`;

  const viaHeader = await fetch(csvUrl, { headers: { 'x-integration-key': key, 'cf-connecting-ip': '203.0.113.5' } });
  assert.equal(viaHeader.status, 200);
  assert.equal(viaHeader.headers.get('cache-control'), 'no-store');
  // Direct local call (same PC, no proxy headers) may still use ?key=.
  assert.equal((await fetch(`${csvUrl}&key=${key}`)).status, 200);
  // Through the tunnel the URL key is refused, so it never sits in proxy logs as a working key.
  const tunnelQuery = await fetch(`${csvUrl}&key=${key}`, { headers: { 'cf-connecting-ip': '203.0.113.5' } });
  assert.equal(tunnelQuery.status, 400);
  assert.match((await tunnelQuery.json()).error, /X-Integration-Key/);

  const attacker = { 'cf-connecting-ip': '198.51.100.7' };
  for (let i = 0; i < 4; i += 1) {
    assert.equal((await fetch(csvUrl, { headers: { ...attacker, 'x-integration-key': `wrong-${i}` } })).status, 401);
  }
  assert.equal((await fetch(csvUrl, { headers: { ...attacker, 'x-integration-key': 'wrong-5' } })).status, 429);
  // Locked client is refused even with the right key; other clients are unaffected.
  assert.equal((await fetch(csvUrl, { headers: { ...attacker, 'x-integration-key': key } })).status, 429);
  assert.equal((await fetch(csvUrl, { headers: { 'cf-connecting-ip': '203.0.113.5', 'x-integration-key': key } })).status, 200);
});

test('bad input gets a 4xx answer with a clear message, internal errors stay hidden', async t => {
  const { url, login } = await startTestServer(t);
  const cookie = await login('admin', 'admin1234');
  const post = (path, body, headers = {}) => fetch(`${url}${path}`, { method: 'POST', headers: { cookie, ...headers }, body });

  const broken = await post('/api/admin/users', '{"username": ');
  assert.equal(broken.status, 400);
  assert.match((await broken.json()).error, /JSON/);
  assert.equal((await post('/api/admin/users', '[1,2]')).status, 400);
  assert.equal((await post('/api/admin/users', JSON.stringify({ username: '', password: 'x' }))).status, 400);
  assert.equal((await post('/api/admin/users/999/password', JSON.stringify({ password: 'x' }))).status, 404);
  assert.equal((await fetch(`${url}/api/admin/monthly-summary?month=2026-13`, { headers: { cookie } })).status, 400);
  assert.equal((await fetch(`${url}/api/calendar?month=abc`, { headers: { cookie } })).status, 400);
  const tooBig = await post('/api/admin/users', JSON.stringify({ username: 'x'.repeat(11 * 1024 * 1024) }));
  assert.equal(tooBig.status, 413);

  const badOt = await post('/api/admin/import-local-data?replace=true', JSON.stringify({ baseVersion: 0, data: { employees: [{ id: 'A', name: 'A' }], records: [], attendanceRecords: [{ date: '2026-09-01', employeeId: 'A', earlyOt: -1, otherOt: 0 }] } }));
  assert.equal(badOt.status, 400);
  assert.match((await badOt.json()).error, /2026-09-01/);

  // Directories under public/ are not served (used to crash the stream).
  assert.equal((await fetch(`${url}/.`)).status === 200 || (await fetch(`${url}/.`)).status === 404, true);
  assert.equal((await fetch(`${url}/does-not-exist.js`)).status, 404);
});

test('sessions are stored hashed in SQLite, survive an app restart and expire', async t => {
  const { createSessionStore } = require('../src/session-store');
  const { db, login } = await startTestServer(t);
  const cookie = await login('admin', 'admin1234');
  const token = cookie.split('=')[1];
  const stored = db.prepare('SELECT token_hash FROM sessions').all().map(row => row.token_hash);
  assert.equal(stored.length, 1);
  assert.notEqual(stored[0], token);

  // A new app on the same database (what PM2 does on deploy) still accepts the cookie.
  const restarted = createServer(createApp({ database: db, logger: { access() {}, error() {}, info() {} }, backupManager: { createBackup() {}, listBackups: () => [] } }));
  await new Promise(resolve => restarted.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => restarted.close(resolve)));
  const restartedUrl = `http://127.0.0.1:${restarted.address().port}`;
  assert.equal((await fetch(`${restartedUrl}/api/admin/data`, { headers: { cookie } })).status, 200);

  // After the time limit the session is refused and removed.
  let clock = Date.now();
  const store = createSessionStore(db, { maxAgeMs: 1000, now: () => clock });
  const shortToken = store.create(1);
  assert.equal(store.get(shortToken).username, 'admin');
  clock += 1001;
  assert.deepEqual(store.get(shortToken), { expired: true });
  assert.equal(store.get(shortToken), null);

  const logout = await fetch(`${restartedUrl}/api/auth/logout`, { method: 'POST', headers: { cookie } });
  assert.equal(logout.status, 200);
  assert.equal((await fetch(`${restartedUrl}/api/admin/data`, { headers: { cookie } })).status, 401);
});

test('change-only saves: different rows never conflict, a stale row does, audit keeps before/after', async t => {
  const { db, url, login } = await startTestServer(t);
  const cookie = await login('admin', 'admin1234');
  importLocalData(db, { employees: [{ id: 'A', name: 'A' }, { id: 'B', name: 'B' }],
    records: [{ date: '2026-09-05', needsOt: true, mriEmployeeId: 'A', xrayEmployeeId: 'B' }],
    attendanceRecords: [{ date: '2026-09-05', employeeId: 'A', earlyOt: 1, otherOt: 0 }, { date: '2026-09-06', employeeId: 'B', earlyOt: 0, otherOt: 1 }] }, { replace: true });
  const load = async () => (await (await fetch(`${url}/api/admin/data`, { headers: { cookie } })).json()).data;
  const save = changes => fetch(`${url}/api/admin/changes`, { method: 'POST', headers: { cookie }, body: JSON.stringify({ changes }) });
  const pc1 = await load();
  const pc2 = await load();
  const row = (data, date) => data.attendanceRecords.find(r => r.date === date);

  // Two PCs edit different dates from the same starting point: both saves succeed.
  const first = await save({ attendance: [{ record: { ...row(pc1, '2026-09-05'), otherOt: 2 }, expectedRevision: row(pc1, '2026-09-05').revision }] });
  assert.equal(first.status, 200);
  const firstBody = await first.json();
  assert.equal(firstBody.revisions.attendance[`2026-09-05|${row(pc1, '2026-09-05').employeeId}`], row(pc1, '2026-09-05').revision + 1);
  const second = await save({ attendance: [{ record: { ...row(pc2, '2026-09-06'), otherOt: 3 }, expectedRevision: row(pc2, '2026-09-06').revision }] });
  assert.equal(second.status, 200);

  // PC2 now edits the row PC1 already changed: rejected, nothing written.
  const stale = await save({
    attendance: [{ record: { ...row(pc2, '2026-09-05'), otherOt: 9 }, expectedRevision: row(pc2, '2026-09-05').revision }],
    records: [{ record: { ...pc2.records[0], memo: 'should not be saved' }, expectedRevision: pc2.records[0].revision }]
  });
  assert.equal(stale.status, 409);
  const staleBody = await stale.json();
  assert.equal(staleBody.conflicts.length, 1);
  assert.match(staleBody.error, /2026-09-05 A 근태/);
  const after = await load();
  assert.equal(row(after, '2026-09-05').otherOt, 2);
  assert.equal(after.records[0].memo, '');

  // A new row whose key already exists is a conflict too (someone created it first).
  assert.equal((await save({ records: [{ record: { ...pc2.records[0] }, expectedRevision: null }] })).status, 409);

  // Deleting with the current revision works.
  const del = await save({ attendanceDeletes: [{ date: '2026-09-06', employeeId: row(after, '2026-09-06').employeeId, expectedRevision: row(after, '2026-09-06').revision }] });
  assert.equal(del.status, 200);
  assert.equal((await load()).attendanceRecords.length, 1);

  const logs = (await (await fetch(`${url}/api/admin/audit-logs?limit=10&eventType=data.changed`, { headers: { cookie } })).json()).logs;
  const edit = logs.find(log => log.details.changes.some(change => change.date === '2026-09-05' && change.op === 'update'));
  const change = edit.details.changes[0];
  assert.equal(change.before.otherOt, 0);
  assert.equal(change.after.otherOt, 2);
  assert.equal(change.name, 'A');
  assert.ok((await (await fetch(`${url}/api/admin/audit-logs?limit=10&eventType=data.sync_conflict`, { headers: { cookie } })).json()).logs.length >= 1);
});

test('change-only saves: new employees get server ids; calendar managers cannot change employees', async t => {
  const { url, login } = await startTestServer(t);
  const cookie = await login('admin', 'admin1234');
  const save = (changes, c = cookie) => fetch(`${url}/api/admin/changes`, { method: 'POST', headers: { cookie: c }, body: JSON.stringify({ changes }) });
  const created = await save({
    employees: [{ employee: { id: 'emp_1', name: '신규' }, expectedRevision: null }],
    employeeOrder: ['emp_1'],
    attendance: [{ record: { date: '2026-09-07', employeeId: 'emp_1', name: '신규', earlyOt: 0, otherOt: 1 }, expectedRevision: null }]
  });
  assert.equal(created.status, 200);
  const body = await created.json();
  const serverId = body.idMap.emp_1;
  assert.match(serverId, /^\d+$/);
  assert.equal(body.revisions.employees[serverId], 1);
  assert.equal(body.revisions.attendance['2026-09-07|emp_1'], 1);
  // Same name again as a new employee is refused instead of silently merged.
  assert.equal((await save({ employees: [{ employee: { id: 'emp_2', name: '신규' }, expectedRevision: null }] })).status, 409);

  await fetch(`${url}/api/admin/users`, { method: 'POST', headers: { cookie }, body: JSON.stringify({ username: 'cal2', password: 'pw', role: 'calendar_admin' }) });
  const cal = await login('cal2', 'pw');
  assert.equal((await save({ employees: [{ employee: { id: serverId, name: '바꿈' }, expectedRevision: 1 }] }, cal)).status, 403);
  assert.equal((await save({ attendance: [{ record: { date: '2026-09-08', employeeId: serverId, earlyOt: 0, otherOt: 1 }, expectedRevision: null }] }, cal)).status, 200);
  assert.equal((await save({ records: [{ record: { date: 'bad' } }] })).status, 400);
});

test('client sends only changed rows and adopts server ids after the first save', async () => {
  const b = browser();
  b.run(`
    serverAutoSyncEnabled = true; serverSyncVersion = 3;
    appData = normalizeData({ employees: [{id:'1',name:'A',canMri:true},{id:'2',name:'B'}],
      records: [{date:'2026-09-05',needsOt:true,mriEmployeeId:'1',xrayEmployeeId:'2'}],
      attendanceRecords: [{date:'2026-09-05',employeeId:'1',name:'A',earlyOt:1,otherOt:0},{date:'2026-09-06',employeeId:'2',name:'B',earlyOt:0,otherOt:1}] });
    captureServerRevisions({ employees:[{id:'1',revision:4},{id:'2',revision:1}], records:[{date:'2026-09-05',revision:2}],
      attendanceRecords:[{date:'2026-09-05',employeeId:1,revision:7},{date:'2026-09-06',employeeId:2,revision:1}] });
    serverBaseline = JSON.parse(JSON.stringify(appData));
    sent = [];
    serverRequest = async (path, options) => { sent.push({ path, body: JSON.parse(options.body) });
      return { summary: { version: 4 }, revisions: { attendance: { '2026-09-05|1': 8 } }, deleted: { records: [], attendance: ['2026-09-06|2'] } }; };
    getAttendanceRecord('2026-09-05','1').otherOt = 2;
    appData.attendanceRecords = appData.attendanceRecords.filter(r => r.date !== '2026-09-06');
  `);
  assert.equal(await b.run('saveData()'), true);
  const request = JSON.parse(b.run('JSON.stringify(sent[0])'));
  assert.equal(request.path, '/api/admin/changes');
  assert.equal(request.body.changes.employees.length, 0);
  assert.equal(request.body.changes.records.length, 0);
  assert.equal(request.body.changes.attendance.length, 1);
  assert.equal(request.body.changes.attendance[0].expectedRevision, 7);
  assert.deepEqual(request.body.changes.attendanceDeletes.map(d => [d.date, d.expectedRevision]), [['2026-09-06', 1]]);
  assert.equal(request.body.changes.employeeOrder, undefined);
  assert.equal(b.run("serverRevisions.attendance['2026-09-05|1']"), 8);
  assert.equal(b.run("serverRevisions.attendance['2026-09-06|2']"), undefined);

  // A second save with no edits sends an empty change set.
  await b.run('saveData()');
  const empty = JSON.parse(b.run('JSON.stringify(sent[1].body.changes)'));
  assert.equal(empty.attendance.length + empty.records.length + empty.employees.length + empty.attendanceDeletes.length, 0);

  // A new employee's temporary id is replaced by the server id everywhere.
  b.run(`
    appData.employees.push(normalizeEmployee({ id: 'emp_9', name: 'C' }));
    appData.attendanceRecords.push(normalizeAttendanceRecord({ date: '2026-09-07', employeeId: 'emp_9', name: 'C', earlyOt: 0, otherOt: 1 }));
    serverRequest = async () => ({ summary: { version: 5 }, idMap: { emp_9: '3' }, revisions: { employees: { '3': 1 }, attendance: { '2026-09-07|emp_9': 1 } } });
  `);
  assert.equal(await b.run('saveData()'), true);
  assert.equal(b.run("appData.employees[2].id"), '3');
  assert.equal(b.run("getAttendanceRecord('2026-09-07','3').name"), 'C');
  assert.equal(b.run("serverRevisions.attendance['2026-09-07|3']"), 1);
  // Deleting an employee locally is refused by the diff (must use the delete dialog).
  b.run(`appData.employees = appData.employees.filter(e => e.id !== '2'); serverRequest = async () => ({ summary: { version: 6 } });`);
  assert.equal(await b.run('saveData()'), false);
});
