'use strict';
const fs = require('fs');
const path = require('path');
const Fastify = require('fastify');
const config = require('./config');
const dbm = require('./db');
const { createAuth } = require('./auth');
const { createEvents } = require('./events');
const { createSkills } = require('./skills');
const { createOrchestrator } = require('./orchestrator');
const { runRoutes } = require('./routes-runs');
const { adminRoutes } = require('./routes-admin');
const { createLegacyImporter } = require('./legacy');
const { now, sendError, HttpError, clientIp } = require('./util');
const llm = require('./llm');

const ROOT = path.join(__dirname, '..');

function loadTelegram(log) {
  try { return require('./telegram'); } catch (e) {
    if (e.code !== 'MODULE_NOT_FOUND') log.error({ err: e.message }, 'telegram module failed to load');
    return null;
  }
}

const CSP = [
  "default-src 'self'",
  // wasm-unsafe-eval — только компиляция WebAssembly (распознавание текста на скриншотах), не eval JS
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self' data:",
  "img-src 'self' data: blob:",
  "manifest-src 'self'",
  "connect-src 'self'",
  "frame-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "object-src 'none'",
].join('; ');

async function buildApp(opts = {}) {
  // Маскирование обязано работать до приёма первого запроса (иначе — не стартуем)
  llm.selfTest();
  const app = Fastify({
    logger: opts.logger !== undefined ? opts.logger : { level: config.isProd ? 'info' : 'warn' },
    trustProxy: false, // адрес клиента — см. util.clientIp (X-Real-IP Railway)
    bodyLimit: 2 * 1024 * 1024,
    // В production не пишем строки запросов: в URL бывают токены приглашений
    logController: new Fastify.LogController({ disableRequestLogging: config.isProd }),
  });
  const log = app.log;
  const dataDir = opts.dataDir || config.dataDir;
  const db = dbm.open(dataDir);

  const auditStmt = db.prepare('INSERT INTO audit(ts, user_id, action, target, ip, details) VALUES (?,?,?,?,?,?)');
  const audit = (userId, action, target, details, ip) => {
    try { auditStmt.run(now(), userId || null, action, target == null ? null : String(target).slice(0, 300), ip || null, details ? JSON.stringify(details) : null); } catch (e) { log.warn({ err: e.message }, 'audit failed'); }
  };

  const events = createEvents(db, { perUser: config.limits.maxSsePerUser, total: config.limits.maxSseTotal });
  const skills = createSkills(db, log, { dataDir });
  const auth = createAuth({ db, log, audit, onRevoke: () => events.recheckAll(), onSecurityEvent: (e) => events.bus.emit('security:event', e) });
  const orch = createOrchestrator({ db, events, skills, log });
  const telegram = opts.telegram === false ? null : loadTelegram(log);
  const importLegacy = createLegacyImporter({ db, log, file: opts.legacyFile !== undefined ? opts.legacyFile : config.legacySessionsFile });

  app.decorateRequest('clientIp', { getter() { return clientIp(this); } });
  await app.register(require('@fastify/cookie'));
  // Общий лимит — только на API и вебхук (статика не ограничивается: офис за одним NAT-адресом).
  // Ключ — пользователь действующей сессии, иначе адрес; входы и приглашения — всегда по адресу (authRate).
  const qSessionUser = db.prepare('SELECT user_id, expires_at FROM sessions WHERE id_hash = ?');
  const rateKey = (req) => {
    const sid = req.cookies && req.cookies.sid;
    if (typeof sid === 'string' && sid.length <= 100) {
      const s = qSessionUser.get(require('./util').sha256(sid));
      if (s && Date.parse(s.expires_at) > Date.now()) return `u:${s.user_id}`;
    }
    return `ip:${clientIp(req)}`;
  };
  await app.register(require('@fastify/rate-limit'), {
    global: true,
    max: 600,
    timeWindow: '1 minute',
    keyGenerator: rateKey,
    // решаем по шаблону найденного маршрута, а не по сырому URL: «/%61pi/…» маршрутизатор декодирует в «/api/…»
    allowList: (req) => {
      const u = req.routeOptions && req.routeOptions.url;
      return typeof u === 'string' && !/^\/(?:api|tg\/webhook|proto)(?:\/|$)/.test(u);
    },
    errorResponseBuilder: (req, ctx) => ({ statusCode: 429, error: { code: 'rate_limited', message: `Слишком много запросов. Повторите через ${Math.ceil(ctx.ttl / 1000)} с` } }),
  });
  await app.register(require('@fastify/helmet'), {
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false,
    crossOriginResourcePolicy: { policy: 'same-origin' },
    originAgentCluster: false,
    hsts: config.isProd ? { maxAge: 31536000 } : false,
  });

  // CSP по умолчанию; Mini App должен открываться внутри Telegram Web (iframe)
  app.addHook('onSend', async (request, reply, payload) => {
    const url = request.url;
    if (!reply.getHeader('content-security-policy')) {
      if (url.startsWith('/tg/') || url === '/tg') {
        // скрипт Telegram WebApp нужен только Mini App
        reply.header('Content-Security-Policy', CSP
          .replace("script-src 'self' 'wasm-unsafe-eval'", "script-src 'self' 'wasm-unsafe-eval' https://telegram.org")
          .replace("frame-ancestors 'none'", 'frame-ancestors https://web.telegram.org https://*.telegram.org'));
        reply.removeHeader('x-frame-options');
      } else {
        reply.header('Content-Security-Policy', CSP);
        reply.header('X-Frame-Options', 'DENY');
      }
    }
    if (url.startsWith('/api/')) reply.header('Cache-Control', 'no-store');
    return payload;
  });

  app.setErrorHandler((err, request, reply) => {
    if (err instanceof HttpError) return sendError(reply, err.status, err.code, err.message);
    if (err.statusCode === 429) return reply.code(429).send({ error: { code: 'rate_limited', message: (err.error && err.error.message) || 'Слишком много запросов' } });
    if (err.validation || err.code === 'FST_ERR_CTP_INVALID_JSON_BODY' || err.statusCode === 400) return sendError(reply, 400, 'validation', 'Некорректный запрос');
    if (err.statusCode === 413) return sendError(reply, 413, 'validation', 'Слишком большой запрос');
    if (err.statusCode === 415) return sendError(reply, 415, 'validation', 'Неподдерживаемый формат запроса — нужен JSON');
    if (err.statusCode >= 400 && err.statusCode < 500) return sendError(reply, err.statusCode, 'validation', 'Некорректный запрос');
    // в журнал — без токенов из пути (приглашения, вебхук)
    const safeUrl = String(request.url).replace(/(\/api\/invites\/|\/tg\/webhook\/)[^/?#]+/g, '$1***').split('?')[0];
    log.error({ err: err.message, stack: err.stack, url: safeUrl }, 'unhandled');
    return sendError(reply, 500, 'internal', 'Внутренняя ошибка сервера');
  });
  app.setNotFoundHandler((request, reply) => {
    if (request.url.startsWith('/api/')) return sendError(reply, 404, 'not_found', 'Не найдено');
    return reply.code(404).type('text/plain; charset=utf-8').send('Не найдено');
  });

  // Статика: только public/, shared/mask.js и браузерная сборка WebAuthn
  await app.register(require('@fastify/static'), { root: path.join(ROOT, 'public'), index: ['index.html'], dotfiles: 'deny' });
  const fileRoute = (url, file, type) => {
    const body = fs.existsSync(file) ? fs.readFileSync(file) : null; // читаем один раз при старте
    app.get(url, async (request, reply) => {
      if (!body) return reply.code(404).send('Не найдено');
      reply.header('Cache-Control', 'public, max-age=300');
      return reply.type(type).send(body);
    });
  };
  fileRoute('/shared/mask.js', path.join(ROOT, 'shared', 'mask.js'), 'application/javascript; charset=utf-8');
  fileRoute('/vendor/simplewebauthn-browser.js', path.join(ROOT, 'node_modules', '@simplewebauthn', 'browser', 'dist', 'bundle', 'index.umd.min.js'), 'application/javascript; charset=utf-8');
  // Распознавание текста на скриншотах — в браузере; файлы библиотеки и языковые модели раздаём сами
  // (без CDN): путь с версией, кэш на год. Только перечисленные файлы, потоком с диска.
  const OCR_VER = require('tesseract.js/package.json').version;
  const NM = path.join(ROOT, 'node_modules');
  const OCR_FILES = {
    'tesseract.min.js': [path.join(NM, 'tesseract.js', 'dist', 'tesseract.min.js'), 'application/javascript; charset=utf-8'],
    'worker.min.js': [path.join(NM, 'tesseract.js', 'dist', 'worker.min.js'), 'application/javascript; charset=utf-8'],
    'core/tesseract-core-lstm.wasm.js': [path.join(NM, 'tesseract.js-core', 'tesseract-core-lstm.wasm.js'), 'application/javascript; charset=utf-8'],
    'core/tesseract-core-simd-lstm.wasm.js': [path.join(NM, 'tesseract.js-core', 'tesseract-core-simd-lstm.wasm.js'), 'application/javascript; charset=utf-8'],
    'core/tesseract-core-relaxedsimd-lstm.wasm.js': [path.join(NM, 'tesseract.js-core', 'tesseract-core-relaxedsimd-lstm.wasm.js'), 'application/javascript; charset=utf-8'],
    'lang/rus.traineddata.gz': [path.join(NM, '@tesseract.js-data', 'rus', '4.0.0_best_int', 'rus.traineddata.gz'), 'application/octet-stream'],
    'lang/uzb.traineddata.gz': [path.join(NM, '@tesseract.js-data', 'uzb', '4.0.0_best_int', 'uzb.traineddata.gz'), 'application/octet-stream'],
  };
  for (const [name, [file, type]] of Object.entries(OCR_FILES)) {
    const ok = fs.existsSync(file);
    if (!ok) log.warn({ name }, 'OCR asset missing — screenshot auto-redaction will fall back to manual');
    app.get(`/vendor/ocr/${OCR_VER}/${name}`, async (request, reply) => {
      if (!ok) return reply.code(404).send('Не найдено');
      reply.header('Cache-Control', 'public, max-age=31536000, immutable');
      return reply.type(type).send(fs.createReadStream(file));
    });
  }
  app.get('/vendor/ocr/version.json', async (request, reply) => {
    reply.header('Cache-Control', 'no-cache');
    return { version: OCR_VER, langs: ['rus', 'uzb'] };
  });
  app.get('/healthz', { config: { rateLimit: false } }, async () => ({ ok: true }));

  // Маршруты
  await auth.routes(app, { getBotUsername: () => (telegram && telegram.getBotUsername ? telegram.getBotUsername() : null) });
  let tgCtx = null;
  const runsApi = await runRoutes(app, { db, auth, orch, events, telegram, telegramCtx: () => tgCtx, config, audit, importLegacy });
  await adminRoutes(app, { db, auth, skills, audit, onRevoke: () => events.recheckAll() });

  if (telegram && telegram.register) {
    const ctx = {
      config: { botToken: config.telegram.botToken, webhookSecret: config.telegram.webhookSecret, origin: config.origin, isProd: config.isProd },
      db, log,
      requireUser: auth.requireUser,
      issueSession: auth.issueSession,
      publicUser: auth.publicUser,
      getArtifactForUser: runsApi.artifactForUser,
      bus: events.bus,
      audit,
      sendError,
      stepup: auth.stepup(),
      approveRun: (runId, userId, removeSteps) => orch.approve(runId, { userId, via: 'telegram', removeSteps }),
      revoked: () => events.recheckAll(),
    };
    tgCtx = ctx;
    await telegram.register(app, ctx);
    app.addHook('onReady', async () => { if (telegram.init && opts.telegramInit !== false) telegram.init(ctx).catch((e) => log.warn({ err: e.message }, 'telegram init failed')); });
  }

  app.addHook('onClose', async () => events.closeAll());
  app.decorate('studio', { db, orch, events, auth, skills, importLegacy });
  return app;
}

async function start() {
  const app = await buildApp();
  const { db, orch, auth, importLegacy, events } = app.studio;
  importLegacy();
  orch.resumeAll();
  setInterval(() => { try { auth.cleanup(); } catch (e) { app.log.warn({ err: e.message }, 'cleanup failed'); } }, 15 * 60_000).unref();
  const doBackup = () => dbm.backup(db, config.dataDir, app.log);
  setTimeout(doBackup, 60_000).unref();
  setInterval(doBackup, 6 * 3600_000).unref();
  await app.listen({ port: config.port, host: '0.0.0.0' });
  app.log.info(`Agent Studio v5: ${config.origin}`);
  if (!config.anthropic.apiKey) app.log.warn('ANTHROPIC_API_KEY не задан');
  else {
    // итог — в журнал, запуск не ждёт: ключ, затем формат запросов на настоящем API
    llm.checkKey(app.log).then((k) => (k && k.ok ? require('./smoke').smoke(app.log) : null)).catch(() => {});
  }
  const shutdown = async (sig) => {
    app.log.info({ sig }, 'shutting down');
    events.closeAll();
    const force = setTimeout(() => process.exit(0), 8000);
    try { await app.close(); db.close(); } finally { clearTimeout(force); process.exit(0); }
  };
  process.on('unhandledRejection', (e) => app.log.error({ err: e && e.message, stack: e && e.stack }, 'unhandled rejection'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

if (require.main === module) {
  start().catch((e) => { console.error(e); process.exit(1); });
}

module.exports = { buildApp };
