'use strict';
const { EventEmitter } = require('events');
const { now } = require('./util');

// Хаб событий прогонов: запись в БД (для повтора по Last-Event-ID) + рассылка подписчикам SSE.
// step.delta не сохраняется (слишком много), остальное — сохраняется.
function createEvents(db, limits = { perUser: 8, total: 300 }) {
  const subs = new Map(); // runId → Set<Sub>; Sub = { raw, userId, check, close }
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
    if (set) for (const sub of set) write(sub.raw, id, type, data, ts);
  }

  // Закрыть все SSE-соединения (при остановке сервера)
  function closeAll() {
    for (const set of subs.values()) for (const sub of [...set]) sub.close(true);
    subs.clear();
  }

  /** Перепроверить права всех подписчиков (выход, отключение пользователя, смена видимости) */
  function recheckAll() {
    for (const set of [...subs.values()]) {
      for (const sub of [...set]) {
        let ok = false;
        try { ok = sub.check(); } catch { ok = false; }
        if (!ok) sub.close(true);
      }
    }
  }

  function count(userId) {
    let mine = 0;
    let total = 0;
    for (const set of subs.values()) for (const sub of set) { total++; if (sub.userId === userId) mine++; }
    return { mine, total };
  }
  /** Можно ли открыть ещё один поток: лимит на пользователя и на сервер */
  function canSubscribe(userId) {
    const c = count(userId);
    return c.mine < limits.perUser && c.total < limits.total;
  }

  /**
   * @param {{userId: string, check: () => boolean}} who — check() перепроверяет сессию и право чтения;
   *   вызывается при каждом ping (20 с) и по recheckAll(). Поток закрывается, как только право пропало.
   */
  function subscribe(request, reply, runId, who) {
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
    let closed = false;
    const sub = {
      raw,
      userId: who.userId,
      check: who.check,
      close(end) {
        if (closed) return;
        closed = true;
        clearInterval(ping);
        const set = subs.get(runId);
        if (set) { set.delete(sub); if (!set.size) subs.delete(runId); }
        if (end) { try { write(raw, null, 'revoked', { ts: now() }); raw.end(); } catch { /* ignore */ } }
      },
    };
    subs.get(runId).add(sub);
    const ping = setInterval(() => {
      let ok = false;
      try { ok = sub.check(); } catch { ok = false; }
      if (!ok) { sub.close(true); return; }
      write(raw, null, 'ping', { ts: now() });
    }, 20_000);
    request.raw.on('close', () => sub.close(false));
    raw.on('error', () => sub.close(false));
  }

  return { emit, subscribe, canSubscribe, recheckAll, bus, closeAll };
}

module.exports = { createEvents };
