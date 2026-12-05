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
const { now, sendError, HttpError } = require('./util');

const ROOT = path.join(__dirname, '..');

function loadTelegram(log) {
  try { return require('./telegram'); } catch (e) {
    if (e.code !== 'MODULE_NOT_FOUND') log.error({ err: e.message }, 'telegram module failed to load');
    return null;
  }
}

const CSP = [
  "default-src 'self'",
  "script-src 'self' https://telegram.org",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com data:",
  "img-src 'self' data: blob:",
  "connect-src 'self'",
  "frame-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "object-src 'none'",
].join('; ');

async function buildApp(opts = {}) {
  const app = Fastify({
    logger: opts.logger !== undefined ? opts.logger : { level: config.isProd ? 'info' : 'warn' },
    trustProxy: true,
    bodyLimit: 2 * 1024 * 1024,
    disableRequestLogging: config.isProd,
  });
  const log = app.log;
  const dataDir = opts.dataDir || config.dataDir;
  const db = dbm.open(dataDir);

  const auditStmt = db.prepare('INSERT INTO audit(ts, user_id, action, target, ip, details) VALUES (?,?,?,?,?,?)');
  const audit = (userId, action, target, details, ip) => {
    try { auditStmt.run(now(), userId || null, action, target == null ? null : String(target).slice(0, 300), ip || null, details ? JSON.stringify(details) : null); } catch (e) { log.warn({ err: e.message }, 'audit failed'); }
  };

  const events = createEvents(db);
  const skills = createSkills(db, log);
  const auth = createAuth({ db, log, audit });
  const orch = createOrchestrator({ db, events, skills, log });
  const telegram = opts.telegram === false ? null : loadTelegram(log);
  const importLegacy = createLegacyImporter({ db, log, file: opts.legacyFile !== undefined ? opts.legacyFile : config.legacySessionsFile });

  await app.register(require('@fastify/cookie'));
  await app.register(require('@fastify/rate-limit'), {
    global: true,
    max: 600,
    timeWindow: '1 minute',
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
        reply.header('Content-Security-Policy', CSP.replace("frame-ancestors 'none'", 'frame-ancestors https://web.telegram.org https://*.telegram.org'));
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
    log.error({ err: err.message, stack: err.stack, url: request.url }, 'unhandled');
    return sendError(reply, 500, 'internal', 'Внутренняя ошибка сервера');
  });
  app.setNotFoundHandler((request, reply) => {
    if (request.url.startsWith('/api/')) return sendError(reply, 404, 'not_found', 'Не найдено');
    return reply.code(404).type('text/plain; charset=utf-8').send('Не найдено');
  });

  // Статика: только public/, shared/mask.js и браузерная сборка WebAuthn
  await app.register(require('@fastify/static'), { root: path.join(ROOT, 'public'), index: ['index.html'], dotfiles: 'deny' });
  const fileRoute = (url, file, type) => {
    app.get(url, async (request, reply) => {
      if (!fs.existsSync(file)) return reply.code(404).send('Не найдено');
      reply.header('Cache-Control', 'public, max-age=300');
      return reply.type(type).send(fs.readFileSync(file));
    });
  };
  fileRoute('/shared/mask.js', path.join(ROOT, 'shared', 'mask.js'), 'application/javascript; charset=utf-8');
  fileRoute('/vendor/simplewebauthn-browser.js', path.join(ROOT, 'node_modules', '@simplewebauthn', 'browser', 'dist', 'bundle', 'index.umd.min.js'), 'application/javascript; charset=utf-8');
  app.get('/healthz', { config: { rateLimit: false } }, async () => ({ ok: true }));

  // Маршруты
  await auth.routes(app, { getBotUsername: () => (telegram && telegram.getBotUsername ? telegram.getBotUsername() : null) });
  const runsApi = await runRoutes(app, { db, auth, orch, events, telegram, config, audit, importLegacy });
  await adminRoutes(app, { db, auth, skills, audit });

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
    };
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
  const shutdown = async (sig) => {
    app.log.info({ sig }, 'shutting down');
    events.closeAll();
    const force = setTimeout(() => process.exit(0), 8000);
    try { await app.close(); db.close(); } finally { clearTimeout(force); process.exit(0); }
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

if (require.main === module) {
  start().catch((e) => { console.error(e); process.exit(1); });
}

module.exports = { buildApp };
