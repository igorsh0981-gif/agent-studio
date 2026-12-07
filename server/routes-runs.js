'use strict';
const { sendError, HttpError, json } = require('./util');
const { publicAgents } = require('./agents');

function canRead(user, run) {
  return run && (run.user_id === user.id || run.visibility === 'team' || user.role === 'admin');
}
function canWrite(user, run) {
  return run && (run.user_id === user.id || user.role === 'admin');
}

async function runRoutes(app, { db, auth, orch, events, telegram, telegramCtx = () => null, config, audit, importLegacy }) {
  const { requireUser } = auth;
  const getRun = (id) => (typeof id === 'string' && id.length <= 64 ? db.prepare('SELECT * FROM runs WHERE id = ?').get(id) : null);
  const notFound = (reply) => sendError(reply, 404, 'not_found', 'Прогон не найден');
  const handle = (reply, e) => {
    if (e instanceof HttpError) return sendError(reply, e.status, e.code, e.message);
    throw e;
  };
  const noViewer = async (request, reply) => {
    if (request.user.role === 'viewer') return sendError(reply, 403, 'forbidden', 'У наблюдателя нет права запускать агентов');
  };

  app.get('/api/agents', { preHandler: requireUser }, async () => ({ agents: publicAgents() }));

  app.get('/api/runs', { preHandler: requireUser }, async (request) => {
    if (importLegacy) importLegacy();
    const u = request.user;
    const scope = ['mine', 'team', 'all'].includes(request.query.scope) ? request.query.scope : 'mine';
    let rows;
    if (scope === 'all' && u.role === 'admin') rows = db.prepare('SELECT * FROM runs ORDER BY created_at DESC LIMIT 100').all();
    else if (scope === 'team') rows = db.prepare("SELECT * FROM runs WHERE visibility = 'team' OR user_id = ? ORDER BY created_at DESC LIMIT 100").all(u.id);
    else rows = db.prepare('SELECT * FROM runs WHERE user_id = ? ORDER BY created_at DESC LIMIT 100').all(u.id);
    return { runs: rows.map((r) => orch.publicRun(r, false)) };
  });

  // Тело больше обычного: до 4 закрашенных скриншотов в base64
  // Политика скриншотов для клиента (кнопка «Прикрепить», требование автопоиска)
  app.get('/api/screenshots/policy', { preHandler: requireUser }, async () => {
    const { getPolicy, LIMITS } = require('./images');
    return { ...getPolicy(db), maxCount: LIMITS.maxCount };
  });

  // Вход проверяется до чтения тела (onRequest), чтобы большие тела не разбирались без сессии
  app.post('/api/runs', { onRequest: requireUser, preHandler: [noViewer], bodyLimit: 9 * 1024 * 1024, config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (request, reply) => {
    try {
      const body = request.body || {};
      const run = orch.create(request.user, body);
      const details = { mode: run.mode, depth: run.depth };
      if (Array.isArray(body.images) && body.images.length) {
        // в журнал — только счётчики закраски, без самих изображений
        details.images = body.images.map((im) => {
          const r = (im && im.redaction) || {};
          return { auto: Number(r.auto) | 0, manual: Number(r.manual) | 0, ocr: String(r.ocr || 'unknown').slice(0, 12) };
        });
      }
      audit(request.user.id, 'run.created', run.id, details, request.clientIp);
      return { run: orch.publicRun(run) };
    } catch (e) { return handle(reply, e); }
  });

  // Закрашенный скриншот прогона — тем, кто может читать прогон
  app.get('/api/runs/:id/images/:idx', { preHandler: requireUser }, async (request, reply) => {
    const run = getRun(request.params.id);
    if (!canRead(request.user, run)) return notFound(reply);
    const idx = Number(request.params.idx);
    const im = Number.isInteger(idx) && idx >= 1 && idx <= 10 ? orch.imageStore.one(run.id, idx) : null;
    if (!im) return notFound(reply);
    reply.header('Cache-Control', 'private, no-store');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Content-Disposition', `inline; filename="screenshot-${idx}.${im.mediaType === 'image/png' ? 'png' : 'jpg'}"`);
    return reply.type(im.mediaType).send(Buffer.from(im.data));
  });

  app.get('/api/runs/:id', { preHandler: requireUser }, async (request, reply) => {
    const run = getRun(request.params.id);
    if (!canRead(request.user, run)) return notFound(reply);
    const steps = db.prepare('SELECT * FROM steps WHERE run_id = ? ORDER BY idx').all(run.id).map(orch.publicStep);
    const artifacts = db.prepare('SELECT id, run_id, step_id, key, name, kind, version, created_at FROM artifacts WHERE run_id = ? ORDER BY created_at').all(run.id)
      .map((a) => ({ id: a.id, runId: a.run_id, stepId: a.step_id, key: a.key, name: a.name, kind: a.kind, version: a.version, createdAt: a.created_at }));
    return { run: orch.publicRun(run), steps, artifacts };
  });

  const qSessUser = db.prepare(`SELECT u.*, s.expires_at s_expires, s.last_seen_at s_seen FROM sessions s
    JOIN users u ON u.id = s.user_id WHERE s.id_hash = ?`);
  app.get('/api/runs/:id/events', { preHandler: requireUser, config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (request, reply) => {
    const run = getRun(request.params.id);
    if (!canRead(request.user, run)) return notFound(reply);
    if (!events.canSubscribe(request.user.id)) return sendError(reply, 429, 'rate_limited', 'Открыто слишком много вкладок с прогонами — закройте лишние');
    const hash = request.sessionHash;
    const runId = run.id;
    // право читать перепроверяется каждые 20 с и при выходе/отключении/смене видимости
    const check = () => {
      const u = qSessUser.get(hash);
      const t = Date.now();
      if (!u || u.status !== 'active' || Date.parse(u.s_expires) < t || Date.parse(u.s_seen) + config.session.idleMs < t) return false;
      return !!canRead(u, getRun(runId));
    };
    events.subscribe(request, reply, runId, { userId: request.user.id, check });
  });

  app.post('/api/runs/:id/approve', { preHandler: [requireUser, noViewer] }, async (request, reply) => {
    const run = getRun(request.params.id);
    if (!canWrite(request.user, run)) return notFound(reply);
    const body = request.body || {};
    const via = body.via === 'telegram' ? 'telegram' : 'web';
    if (via === 'telegram') {
      // Из Mini App план не утверждается сразу: бот присылает в чат одноразовую кнопку,
      // и утверждение происходит по её нажатию (callback_query от серверов Telegram).
      if (request.session.via !== 'telegram' || !telegram || !telegram.validateInitData || !telegram.requestApproval) return sendError(reply, 403, 'forbidden', 'Подтверждение через Telegram доступно только в Mini App');
      const v = telegram.validateInitData(String(body.initData || ''), config.telegram.botToken, 3600);
      const link = v.ok && db.prepare('SELECT * FROM telegram_links WHERE user_id = ?').get(request.user.id);
      if (!v.ok || !link || Number(link.tg_user_id) !== Number(v.user.id)) return sendError(reply, 403, 'forbidden', 'Подтверждение Telegram не прошло проверку — откройте Mini App заново');
      if (run.status !== 'awaiting_approval') return sendError(reply, 409, 'conflict', 'План уже не ждёт утверждения');
      const removeSteps = Array.isArray(body.removeSteps) ? body.removeSteps.map(String).slice(0, 20) : [];
      try { orch.checkApproval(run.id, removeSteps); } catch (e) { return handle(reply, e); }
      try {
        const r = await telegram.requestApproval(telegramCtx(), { run, userId: request.user.id, removeSteps });
        if (!r.ok) return sendError(reply, 503, 'internal', r.reason);
      } catch (e) {
        request.log.warn({ err: e.message }, 'telegram approval request failed');
        return sendError(reply, 502, 'internal', 'Telegram не принял сообщение — попробуйте ещё раз');
      }
      audit(request.user.id, 'run.approval_requested', run.id, { via: 'telegram', removed: removeSteps }, request.clientIp);
      return reply.code(202).send({ pending: 'telegram_confirm', message: 'Подтвердите утверждение кнопкой в чате с ботом', run: orch.publicRun(run) });
    } else {
      const s = await auth.checkStepup(request);
      if (!s.ok && s.loggedOut) return sendError(reply, 401, 'unauthorized', s.message);
      if (!s.ok) return reply.code(403).send({ error: { code: 'stepup_required', message: s.message, method: s.needPassword ? 'password' : 'passkey' } });
    }
    try {
      const updated = await orch.approve(run.id, { userId: request.user.id, via, removeSteps: body.removeSteps });
      audit(request.user.id, 'run.approved', run.id, { via, removed: body.removeSteps || [] }, request.clientIp);
      return { run: orch.publicRun(updated) };
    } catch (e) { return handle(reply, e); }
  });

  for (const action of ['replan', 'reject', 'stop']) {
    app.post(`/api/runs/:id/${action}`, { preHandler: [requireUser, noViewer] }, async (request, reply) => {
      const run = getRun(request.params.id);
      if (!canWrite(request.user, run)) return notFound(reply);
      try {
        const r = action === 'replan' ? orch.replan(run.id, (request.body || {}).feedback) : orch[action](run.id);
        audit(request.user.id, `run.${action}`, run.id, {}, request.clientIp);
        return { run: orch.publicRun(r) };
      } catch (e) { return handle(reply, e); }
    });
  }

  app.post('/api/runs/:id/steps/:stepId/rerun', { preHandler: [requireUser, noViewer] }, async (request, reply) => {
    const run = getRun(request.params.id);
    if (!canWrite(request.user, run)) return notFound(reply);
    try {
      const r = orch.rerun(run.id, request.params.stepId, (request.body || {}).note);
      audit(request.user.id, 'run.rerun_step', run.id, { stepId: request.params.stepId }, request.clientIp);
      return { run: orch.publicRun(r) };
    } catch (e) { return handle(reply, e); }
  });

  app.patch('/api/runs/:id', { preHandler: requireUser }, async (request, reply) => {
    const run = getRun(request.params.id);
    if (!run || run.user_id !== request.user.id) return notFound(reply);
    const v = (request.body || {}).visibility;
    if (!['private', 'team'].includes(v)) return sendError(reply, 400, 'validation', 'Видимость: private или team');
    db.prepare('UPDATE runs SET visibility = ? WHERE id = ?').run(v, run.id);
    if (v !== run.visibility) audit(request.user.id, 'run.visibility', run.id, { from: run.visibility, to: v }, request.clientIp);
    if (v === 'private') events.recheckAll(); // закрыть потоки коллег, у которых пропал доступ
    return { run: orch.publicRun(getRun(run.id)) };
  });

  app.delete('/api/runs/:id', { preHandler: [requireUser, auth.stepup()] }, async (request, reply) => {
    const run = getRun(request.params.id);
    if (!canWrite(request.user, run)) return notFound(reply);
    if (['planning', 'running'].includes(run.status)) return sendError(reply, 409, 'conflict', 'Сначала остановите прогон');
    db.prepare('DELETE FROM runs WHERE id = ?').run(run.id);
    audit(request.user.id, 'run.deleted', run.id, { title: run.title }, request.clientIp);
    return { ok: true };
  });

  const artifactForUser = (user, id) => {
    if (typeof id !== 'string' || id.length > 64) return null;
    const a = db.prepare('SELECT * FROM artifacts WHERE id = ?').get(id);
    if (!a) return null;
    return canRead(user, getRun(a.run_id)) ? a : null;
  };
  const publicArtifact = (a, withContent) => ({
    id: a.id, runId: a.run_id, stepId: a.step_id, key: a.key, name: a.name, kind: a.kind, version: a.version, createdAt: a.created_at,
    ...(withContent ? { content: a.content } : {}),
  });

  app.get('/api/artifacts/:id', { preHandler: requireUser }, async (request, reply) => {
    const a = artifactForUser(request.user, request.params.id);
    if (!a) return sendError(reply, 404, 'not_found', 'Артефакт не найден');
    return { artifact: publicArtifact(a, true) };
  });

  app.get('/api/runs/:id/bundle', { preHandler: requireUser }, async (request, reply) => {
    const run = getRun(request.params.id);
    if (!canRead(request.user, run)) return notFound(reply);
    const arts = db.prepare('SELECT * FROM artifacts WHERE run_id = ? ORDER BY created_at').all(run.id);
    return { run: orch.publicRun(run), artifacts: arts.map((a) => publicArtifact(a, true)) };
  });

  // HTML-прототип в изолированном origin: CSP sandbox запрещает доступ к cookie и API студии
  // Прототип открывается только внутри iframe студии: на странице верхнего уровня скрипт от модели
  // мог бы уйти навигацией на внешний адрес (CSP навигацию не ограничивает). Поэтому прямой заход
  // (Sec-Fetch-Dest: document) получает обёртку с тем же iframe-песочницей, где наружу не пускает frame-src.
  app.get('/proto/:id/view', { preHandler: requireUser }, async (request, reply) => {
    const a = artifactForUser(request.user, request.params.id);
    if (!a || a.kind !== 'html') return reply.code(404).type('text/plain; charset=utf-8').send('Прототип не найден');
    const src = `/proto/${encodeURIComponent(a.id)}?embed=1`;
    const title = String(a.name || 'Прототип').replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));
    reply.header('Cache-Control', 'no-store');
    return reply.type('text/html; charset=utf-8').send(`<!doctype html><html lang="ru"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title>
<style>html,body{margin:0;height:100%;background:#0d1117}iframe{border:0;width:100%;height:100%;display:block;background:#fff}</style>
</head><body><iframe src="${src}" sandbox="allow-scripts allow-forms" title="${title}"></iframe></body></html>`);
  });

  app.get('/proto/:id', { preHandler: requireUser }, async (request, reply) => {
    const a = artifactForUser(request.user, request.params.id);
    if (!a || a.kind !== 'html') return reply.code(404).type('text/plain; charset=utf-8').send('Прототип не найден');
    // Сам прототип — только во фрейме: Sec-Fetch-Dest: iframe, а у старых браузеров без этого
    // заголовка — по метке ?embed=1, которую ставит студия во фрейме. Всё остальное — в обёртку.
    const dest = request.headers['sec-fetch-dest'];
    const framed = dest === 'iframe' || (dest === undefined && request.query && request.query.embed === '1');
    if (!framed) return reply.redirect(`/proto/${encodeURIComponent(a.id)}/view`, 302);
    // form-action 'none' и base-uri 'none': прототип (код от модели) не может отправить данные формой
    reply.header('Content-Security-Policy', "sandbox allow-scripts allow-forms; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; font-src data:; img-src data: blob:; media-src data: blob:; form-action 'none'; base-uri 'none'; frame-ancestors 'self'");
    reply.header('X-Frame-Options', 'SAMEORIGIN');
    reply.header('Cache-Control', 'no-store');
    return reply.type('text/html; charset=utf-8').send(a.content);
  });

  return { artifactForUser: (user, id) => { const a = artifactForUser(user, id); return a ? publicArtifact(a, true) : null; }, canRead };
}

module.exports = { runRoutes, canRead, canWrite };
void json;
