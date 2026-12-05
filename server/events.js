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

  function write(raw, id, type, data) {
    try {
      raw.write(`${id ? `id: ${id}\n` : ''}event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch { /* клиент ушёл */ }
  }

  function emit(runId, type, data) {
    let id = null;
    if (type !== 'step.delta') id = Number(insert.run(runId, now(), type, JSON.stringify(data)).lastInsertRowid);
    const set = subs.get(runId);
    if (set) for (const raw of set) write(raw, id, type, data);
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
    const rows = db.prepare('SELECT id, type, data FROM events WHERE run_id = ? AND id > ? ORDER BY id').all(runId, last);
    for (const r of rows) write(raw, r.id, r.type, JSON.parse(r.data));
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

  return { emit, subscribe, bus };
}

module.exports = { createEvents };
