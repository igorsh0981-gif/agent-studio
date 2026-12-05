'use strict';
const { EventEmitter } = require('events');
const { now } = require('./util');

// Хаб событий прогонов: запись в БД (для повтора по Last-Event-ID) + рассылка подписчикам SSE.
// step.delta не сохраняется (слишком много), остальное — сохраняется.
function createEvents(db) {
  const subs = new Map(); // runId → Set<raw response>
  const bus = new EventEmitter();
  bus.setMaxListeners(50);
  const insert = db.prepare('INSERT INTO events(run_id, ts, type, data) VALUES (?,?,?,?)');

  function write(raw, id, type, data, ts) {
    try {
      const payload = ts && data && typeof data === 'object' && !Array.isArray(data) ? { ...data, ts } : data;
      raw.write(`${id ? `id: ${id}\n` : ''}event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`);
    } catch { /* клиент ушёл */ }
  }

  function emit(runId, type, data) {
    let id = null;
    const ts = now();
    if (type !== 'step.delta') id = Number(insert.run(runId, ts, type, JSON.stringify(data)).lastInsertRowid);
    const set = subs.get(runId);
    if (set) for (const raw of set) write(raw, id, type, data, ts);
  }

  // Закрыть все SSE-соединения (при остановке сервера)
  function closeAll() {
    for (const set of subs.values()) for (const raw of set) { try { raw.end(); } catch { /* ignore */ } }
    subs.clear();
  }

  function subscribe(request, reply, runId) {
    const raw = reply.raw;
    reply.hijack();
    raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    raw.write('retry: 3000\n\n');
    const last = Number(request.headers['last-event-id'] || request.query.lastEventId || 0) || 0;
    const rows = db.prepare('SELECT id, type, data, ts FROM events WHERE run_id = ? AND id > ? ORDER BY id').all(runId, last);
    for (const r of rows) write(raw, r.id, r.type, { ...JSON.parse(r.data), replay: true }, r.ts);
    // Маркер конца повтора: дальше — живые события (клиент включает звук и анимации)
    write(raw, null, 'sync', { lastId: rows.length ? rows[rows.length - 1].id : last, ts: now() });
    if (!subs.has(runId)) subs.set(runId, new Set());
    subs.get(runId).add(raw);
    const ping = setInterval(() => write(raw, null, 'ping', { ts: now() }), 20_000);
    const close = () => {
      clearInterval(ping);
      const set = subs.get(runId);
      if (set) { set.delete(raw); if (!set.size) subs.delete(runId); }
    };
    request.raw.on('close', close);
    raw.on('error', close);
  }

  return { emit, subscribe, bus, closeAll };
}

module.exports = { createEvents };
