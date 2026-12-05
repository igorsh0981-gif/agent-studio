'use strict';
const fs = require('fs');
const { now, uuid } = require('./util');
const { getSetting, setSetting } = require('./db');

// Однократный импорт архива v4 (sessions.json) в прогоны первого администратора
function createLegacyImporter({ db, log, file }) {
  return function importLegacy() {
    if (!file || getSetting(db, 'legacyImported', false)) return;
    const admin = db.prepare("SELECT id FROM users WHERE role = 'admin' ORDER BY created_at LIMIT 1").get();
    if (!admin) return;
    let sessions = [];
    try {
      if (!fs.existsSync(file)) { setSetting(db, 'legacyImported', true); return; }
      sessions = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!Array.isArray(sessions)) sessions = [];
    } catch (e) {
      log.warn({ err: e.message }, 'legacy archive unreadable — skip import');
      setSetting(db, 'legacyImported', true);
      return;
    }
    let n = 0;
    db.transaction(() => {
      for (const s of sessions) {
        if (!s || typeof s.query !== 'string') continue;
        const id = uuid();
        const ts = typeof s.timestamp === 'string' && !Number.isNaN(Date.parse(s.timestamp)) ? new Date(s.timestamp).toISOString() : now();
        db.prepare(`INSERT INTO runs(id, user_id, title, task, mode, depth, visibility, status, legacy, created_at, updated_at, finished_at)
          VALUES (?,?,?,?,?,?,?,?,1,?,?,?)`).run(id, admin.id, `[v4] ${s.query.split('\n')[0].slice(0, 75)}`, s.query.slice(0, 20000),
          'auto', 'standard', 'private', 'done', ts, ts, ts);
        const arts = s.artifacts && typeof s.artifacts === 'object' ? Object.entries(s.artifacts) : [];
        for (const [key, a] of arts) {
          if (!a || typeof a.content !== 'string') continue;
          const isHtml = key === 'proto' || /^\s*<!doctype html|^\s*<html/i.test(a.content);
          db.prepare('INSERT INTO artifacts(id, run_id, step_id, key, name, kind, version, content, created_at) VALUES (?,?,?,?,?,?,?,?,?)')
            .run(uuid(), id, null, String(key).slice(0, 40), String(a.name || key).slice(0, 120), isHtml ? 'html' : 'md', 1, a.content, ts);
        }
        n++;
      }
      setSetting(db, 'legacyImported', true);
    })();
    log.info({ count: n }, 'legacy v4 archive imported');
  };
}

module.exports = { createLegacyImporter };
