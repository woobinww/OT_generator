const fs = require('fs');
const path = require('path');

// Secrets live in server-secrets.json next to this file on the operating PC only.
// It is git-ignored, and the deploy step (robocopy without /PURGE) leaves it in place.
const SECRET_KEYS = [
  'INTEGRATION_KEY',
  'INTEGRATION_ALLOW_QUERY_KEY',
  'ADMIN_USERNAME',
  'ADMIN_PASSWORD',
  'LOGIN_MAX_ATTEMPTS',
  'LOGIN_LOCK_MINUTES'
];

function loadServerSecrets() {
  const file = path.join(__dirname, 'server-secrets.json');
  if (!fs.existsSync(file)) return {};
  let parsed;
  try {
    // Notepad may save with a BOM; strip it before parsing.
    parsed = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    // Fail loudly: starting with the default integration key would silently undo the setting.
    throw new Error(`server-secrets.json을 읽지 못했습니다. JSON 형식을 확인하세요. (${error.message})`);
  }
  const unknown = Object.keys(parsed).filter(key => !SECRET_KEYS.includes(key));
  if (unknown.length) {
    throw new Error(`server-secrets.json에 알 수 없는 항목이 있습니다: ${unknown.join(', ')}`);
  }
  return Object.fromEntries(Object.entries(parsed).map(([key, value]) => [key, String(value)]));
}

module.exports = {
  apps: [{
    name: 'attendance-server',
    script: './server.js',
    cwd: __dirname,
    instances: 1,
    exec_mode: 'fork',
    autorestart: true,
    watch: false,
    max_restarts: 10,
    restart_delay: 3000,
    time: true,
    out_file: './logs/attendance-server-out.log',
    error_file: './logs/attendance-server-error.log',
    env: {
      NODE_ENV: 'production',
      HOST: '127.0.0.1',
      PORT: 3000,
      DB_PATH: 'D:/user/documents/OT_generator/data/work-attendance.sqlite',
      BACKUP_DIR: 'D:/user/documents/OT_generator/data/backups',
      ...loadServerSecrets()
    }
  }]
};
