'use strict';
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const MIGRATIONS = [
  // 1 — исходная схема v5
  `
  CREATE TABLE users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    name TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin','member','viewer')),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
    password_hash TEXT,
    monthly_budget_usd REAL NOT NULL DEFAULT 50,
    failed_logins INTEGER NOT NULL DEFAULT 0,
    locked_until TEXT,
    created_at TEXT NOT NULL,
    last_login_at TEXT
  );
  CREATE TABLE sessions (
    id_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    csrf TEXT NOT NULL,
    via TEXT NOT NULL DEFAULT 'web',
    created_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    stepup_until TEXT,
    ip TEXT,
    ua TEXT
  );
  CREATE INDEX sessions_user ON sessions(user_id);
  CREATE TABLE credentials (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    public_key BLOB NOT NULL,
    counter INTEGER NOT NULL DEFAULT 0,
    transports TEXT,
    device_type TEXT,
    backed_up INTEGER,
    name TEXT,
    created_at TEXT NOT NULL,
    last_used_at TEXT
  );
  CREATE INDEX credentials_user ON credentials(user_id);
  CREATE TABLE challenges (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    session_hash TEXT,
    kind TEXT NOT NULL,
    challenge TEXT NOT NULL,
    expires_at TEXT NOT NULL
  );
  CREATE TABLE invites (
    id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    email TEXT NOT NULL COLLATE NOCASE,
    role TEXT NOT NULL,
    monthly_budget_usd REAL,
    created_by TEXT REFERENCES users(id),
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    used_at TEXT,
    used_by TEXT,
    revoked_at TEXT
  );
  CREATE TABLE runs (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id),
    title TEXT NOT NULL,
    task TEXT NOT NULL,
    mode TEXT NOT NULL,
    depth TEXT NOT NULL,
    agents TEXT,
    visibility TEXT NOT NULL DEFAULT 'private',
    status TEXT NOT NULL,
    plan TEXT,
    feedback TEXT,
    estimate_low REAL,
    estimate_high REAL,
    cost_usd REAL NOT NULL DEFAULT 0,
    error TEXT,
    legacy INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    approved_at TEXT,
    approved_by TEXT,
    approved_via TEXT,
    finished_at TEXT
  );
  CREATE INDEX runs_user ON runs(user_id, created_at);
  CREATE INDEX runs_status ON runs(status);
  CREATE TABLE steps (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    plan_id TEXT NOT NULL,
    idx INTEGER NOT NULL,
    agent TEXT NOT NULL,
    title TEXT NOT NULL,
    instructions TEXT NOT NULL,
    depends_on TEXT NOT NULL DEFAULT '[]',
    criteria TEXT NOT NULL DEFAULT '[]',
    artifact_names TEXT NOT NULL DEFAULT '[]',
    model TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    round INTEGER NOT NULL DEFAULT 0,
    output TEXT,
    review TEXT,
    note TEXT,
    cost_usd REAL NOT NULL DEFAULT 0,
    tokens_in INTEGER NOT NULL DEFAULT 0,
    tokens_out INTEGER NOT NULL DEFAULT 0,
    started_at TEXT,
    finished_at TEXT
  );
  CREATE INDEX steps_run ON steps(run_id, idx);
  CREATE TABLE artifacts (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    step_id TEXT,
    key TEXT NOT NULL,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    content TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX artifacts_run ON artifacts(run_id);
  CREATE TABLE events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    ts TEXT NOT NULL,
    type TEXT NOT NULL,
    data TEXT NOT NULL
  );
  CREATE INDEX events_run ON events(run_id, id);
  CREATE TABLE usage (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    run_id TEXT,
    step_id TEXT,
    model TEXT NOT NULL,
    tokens_in INTEGER NOT NULL,
    tokens_out INTEGER NOT NULL,
    cache_read INTEGER NOT NULL DEFAULT 0,
    cache_write INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL NOT NULL,
    month TEXT NOT NULL,
    ts TEXT NOT NULL
  );
  CREATE INDEX usage_month ON usage(month, user_id);
  CREATE TABLE audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL,
    user_id TEXT,
    action TEXT NOT NULL,
    target TEXT,
    ip TEXT,
    details TEXT
  );
  CREATE TABLE skills (
    agent TEXT PRIMARY KEY,
    content TEXT NOT NULL,
    version INTEGER NOT NULL,
    updated_at TEXT NOT NULL,
    updated_by TEXT
  );
  CREATE TABLE telegram_links (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    tg_user_id INTEGER UNIQUE NOT NULL,
    tg_username TEXT,
    chat_id INTEGER NOT NULL,
    linked_at TEXT NOT NULL
  );
  CREATE TABLE link_codes (
    code_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL,
    used_at TEXT
  );
  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  `,
  // 2 — при отвязке Telegram закрываем сессии, открытые через Mini App
  `
  CREATE TRIGGER telegram_unlink_sessions AFTER DELETE ON telegram_links
  BEGIN
    DELETE FROM sessions WHERE user_id = OLD.user_id AND via = 'telegram';
  END;
  `,
  // 3 — счётчики неудачных входов по e-mail и по паре e-mail+IP, независимо от существования учётной записи
  `
  CREATE TABLE login_attempts (
    key TEXT PRIMARY KEY,
    fails INTEGER NOT NULL DEFAULT 0,
    window_start TEXT NOT NULL,
    locked_until TEXT
  );
  `,
  // 4 — утверждение плана из Telegram: одноразовая кнопка в чате бота (callback_query приходит от серверов Telegram)
  `
  CREATE TABLE tg_approvals (
    nonce_hash TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    plan_hash TEXT NOT NULL,
    remove_steps TEXT,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    used_at TEXT
  );
  CREATE INDEX tg_approvals_run ON tg_approvals(run_id);
  `,
  // 5 — деньги в целых микродолларах (старые REAL-колонки остаются только для истории)
  `
  ALTER TABLE users ADD COLUMN monthly_budget_micro INTEGER NOT NULL DEFAULT 50000000;
  UPDATE users SET monthly_budget_micro = CAST(ROUND(monthly_budget_usd * 1000000) AS INTEGER);
  ALTER TABLE invites ADD COLUMN monthly_budget_micro INTEGER;
  UPDATE invites SET monthly_budget_micro = CASE WHEN monthly_budget_usd IS NULL THEN NULL ELSE CAST(ROUND(monthly_budget_usd * 1000000) AS INTEGER) END;
  ALTER TABLE runs ADD COLUMN cost_micro INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE runs ADD COLUMN estimate_low_micro INTEGER;
  ALTER TABLE runs ADD COLUMN estimate_high_micro INTEGER;
  UPDATE runs SET cost_micro = CAST(ROUND(cost_usd * 1000000) AS INTEGER),
    estimate_low_micro = CASE WHEN estimate_low IS NULL THEN NULL ELSE CAST(ROUND(estimate_low * 1000000) AS INTEGER) END,
    estimate_high_micro = CASE WHEN estimate_high IS NULL THEN NULL ELSE CAST(ROUND(estimate_high * 1000000) AS INTEGER) END;
  ALTER TABLE steps ADD COLUMN cost_micro INTEGER NOT NULL DEFAULT 0;
  UPDATE steps SET cost_micro = CAST(ROUND(cost_usd * 1000000) AS INTEGER);
  ALTER TABLE usage ADD COLUMN cost_micro INTEGER NOT NULL DEFAULT 0;
  UPDATE usage SET cost_micro = CAST(ROUND(cost_usd * 1000000) AS INTEGER);
  UPDATE settings SET key = 'globalMonthlyBudgetMicro', value = CAST(ROUND(CAST(value AS REAL) * 1000000) AS INTEGER)
    WHERE key = 'globalMonthlyBudgetUsd' AND value != 'null';
  DELETE FROM settings WHERE key = 'globalMonthlyBudgetUsd';
  UPDATE settings SET key = 'defaultUserBudgetMicro', value = CAST(ROUND(CAST(value AS REAL) * 1000000) AS INTEGER)
    WHERE key = 'defaultUserBudgetUsd' AND value != 'null';
  DELETE FROM settings WHERE key = 'defaultUserBudgetUsd';
  CREATE INDEX IF NOT EXISTS runs_user_status ON runs(user_id, status);
  `,
  // 6 — скриншоты к задаче (уже закрашенные на устройстве пользователя)
  `
  CREATE TABLE run_images (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    idx INTEGER NOT NULL,
    media_type TEXT NOT NULL,
    width INTEGER NOT NULL,
    height INTEGER NOT NULL,
    bytes INTEGER NOT NULL,
    data BLOB NOT NULL,
    redaction TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (run_id, idx)
  );
  `,
];

function open(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new Database(path.join(dataDir, 'studio.db'));
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  const current = db.pragma('user_version', { simple: true });
  for (let v = current; v < MIGRATIONS.length; v++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[v]);
      db.pragma(`user_version = ${v + 1}`);
    })();
  }
  return db;
}

function getSetting(db, key, fallback) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  if (!row) return fallback;
  try { return JSON.parse(row.value); } catch { return fallback; }
}

function setSetting(db, key, value) {
  db.prepare('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, JSON.stringify(value));
}

// Ежедневная резервная копия рядом с базой (хранится 7 последних)
async function backup(db, dataDir, log) {
  try {
    const dir = path.join(dataDir, 'backups');
    fs.mkdirSync(dir, { recursive: true });
    const name = `studio-${new Date().toISOString().slice(0, 10)}.db`;
    const target = path.join(dir, name);
    if (!fs.existsSync(target)) await db.backup(target);
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.db')).sort();
    for (const f of files.slice(0, Math.max(0, files.length - 7))) fs.unlinkSync(path.join(dir, f));
  } catch (e) {
    log && log.warn({ err: e.message }, 'backup failed');
  }
}

module.exports = { open, getSetting, setSetting, backup };
