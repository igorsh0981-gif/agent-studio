'use strict';
const argon2 = require('argon2');
const {
  generateRegistrationOptions, verifyRegistrationResponse,
  generateAuthenticationOptions, verifyAuthenticationResponse,
} = require('@simplewebauthn/server');
const config = require('./config');
const { now, uuid, sha256, randomToken, safeEqual, sendError, monthKey, HttpError, fromMicro, MICRO } = require('./util');

const COMMON_PASSWORDS = new Set(['123456789012', 'qwertyuiopas', 'password1234', 'parol1234567', 'administrator', '1234567890qw', 'qwerty123456', 'passwordpassword']);
const COOKIE = 'sid';
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,255}\.[^\s@]{2,}$/;

function createAuth({ db, log, audit, onRevoke = () => {}, onSecurityEvent = () => {} }) {
  const q = {
    userById: db.prepare('SELECT * FROM users WHERE id = ?'),
    userByEmail: db.prepare('SELECT * FROM users WHERE lower(email) = lower(?)'),
    userCount: db.prepare('SELECT COUNT(*) n FROM users'),
    sessionByHash: db.prepare('SELECT * FROM sessions WHERE id_hash = ?'),
    insertSession: db.prepare(`INSERT INTO sessions(id_hash, user_id, csrf, via, created_at, last_seen_at, expires_at, ip, ua)
      VALUES (@id_hash, @user_id, @csrf, @via, @created_at, @last_seen_at, @expires_at, @ip, @ua)`),
    touchSession: db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id_hash = ?'),
    deleteSession: db.prepare('DELETE FROM sessions WHERE id_hash = ?'),
    deleteUserSessions: db.prepare('DELETE FROM sessions WHERE user_id = ?'),
    deleteExpiredSessions: db.prepare('DELETE FROM sessions WHERE expires_at < ?'),
    credsByUser: db.prepare('SELECT * FROM credentials WHERE user_id = ? ORDER BY created_at'),
    credById: db.prepare('SELECT * FROM credentials WHERE id = ?'),
    spent: db.prepare('SELECT COALESCE(SUM(cost_micro), 0) s FROM usage WHERE user_id = ? AND month = ?'),
    tgLinked: db.prepare('SELECT 1 FROM telegram_links WHERE user_id = ?'),
  };

  // ── Пользователь в формате API ─────────────────────────────────────────────
  function publicUser(u) {
    if (!u) return null;
    return {
      id: u.id, email: u.email, name: u.name, role: u.role, status: u.status,
      monthlyBudgetUsd: fromMicro(u.monthly_budget_micro),
      spentThisMonthUsd: fromMicro(q.spent.get(u.id, monthKey()).s),
      hasPasskey: q.credsByUser.all(u.id).length > 0,
      telegramLinked: !!q.tgLinked.get(u.id),
      createdAt: u.created_at, lastLoginAt: u.last_login_at,
    };
  }

  // ── Пароли ────────────────────────────────────────────────────────────────
  function passwordProblem(pw, email) {
    if (typeof pw !== 'string' || pw.length < 12) return 'Пароль должен быть не короче 12 символов';
    if (pw.length > 200) return 'Пароль слишком длинный';
    if (COMMON_PASSWORDS.has(pw.toLowerCase())) return 'Этот пароль слишком распространён';
    if (email && pw.toLowerCase().includes(String(email).split('@')[0].toLowerCase()) && String(email).split('@')[0].length >= 4) return 'Пароль не должен содержать имя почты';
    if (/^(.)\1+$/.test(pw)) return 'Пароль из одного повторяющегося символа не подойдёт';
    return null;
  }
  // Argon2 занимает потоки libuv: ограничиваем параллельность и очередь, чтобы подбор не клал сервер
  const ARGON = { max: 4, queue: 64 };
  let argonActive = 0;
  const argonWaiters = [];
  async function withArgon(fn) {
    if (argonActive >= ARGON.max) {
      if (argonWaiters.length >= ARGON.queue) throw new HttpError(429, 'rate_limited', 'Сервер занят проверкой паролей — повторите через минуту');
      await new Promise((resolve) => argonWaiters.push(resolve));
    }
    argonActive++;
    try { return await fn(); } finally {
      argonActive--;
      const next = argonWaiters.shift();
      if (next) next();
    }
  }
  const hashPassword = (pw) => withArgon(() => argon2.hash(pw, { type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 }));
  let dummyHash = null; // для выравнивания времени ответа, когда пользователя нет или он отключён
  async function verifyPassword(hash, pw) {
    if (typeof pw !== 'string' || pw.length > 200) return false;
    if (!hash) {
      if (!dummyHash) dummyHash = await hashPassword('timing-equalizer-' + randomToken(8));
      hash = dummyHash;
      await withArgon(() => argon2.verify(hash, pw).catch(() => false));
      return false;
    }
    try { return await withArgon(() => argon2.verify(hash, pw)); } catch (e) {
      if (e instanceof HttpError) throw e;
      return false;
    }
  }

  // ── Сессии ───────────────────────────────────────────────────────────────
  function issueSession(reply, userId, meta = {}) {
    const token = randomToken(32);
    const csrf = randomToken(24);
    const t = Date.now();
    q.insertSession.run({
      id_hash: sha256(token), user_id: userId, csrf, via: meta.via || 'web',
      created_at: new Date(t).toISOString(), last_seen_at: new Date(t).toISOString(),
      expires_at: new Date(t + config.session.absoluteMs).toISOString(),
      ip: meta.ip || null, ua: meta.ua ? String(meta.ua).slice(0, 300) : null,
    });
    // Только что введённый пароль или passkey — свежая аутентификация: 5 минут без повторного подтверждения
    // (например, включить Face ID сразу после входа). Сессия Telegram такого окна не получает.
    // Окно открывается только если вход был тем же фактором, которого потребовал бы step-up:
    // у пользователя с passkey — только вход по passkey; вход паролем окна ему не даёт.
    const hasKeys = q.credsByUser.all(userId).length > 0;
    if (meta.fresh && meta.via !== 'telegram' && (!hasKeys || meta.method === 'passkey')) {
      db.prepare('UPDATE sessions SET stepup_until = ? WHERE id_hash = ?').run(new Date(t + config.session.stepupMs).toISOString(), sha256(token));
    }
    db.prepare('UPDATE users SET last_login_at = ?, failed_logins = 0, locked_until = NULL WHERE id = ?').run(now(), userId);
    // Telegram Web открывает Mini App в iframe (сторонний контекст): там нужна SameSite=None + Partitioned.
    // CSRF всё равно закрыт заголовком X-CSRF-Token.
    const tg = meta.via === 'telegram';
    reply.setCookie(COOKIE, token, {
      httpOnly: true, path: '/',
      sameSite: tg ? 'none' : 'strict',
      secure: tg ? true : config.isProd,
      ...(tg ? { partitioned: true } : {}),
      maxAge: Math.floor(config.session.absoluteMs / 1000),
    });
    return { csrf };
  }

  function loadSession(request) {
    const token = request.cookies && request.cookies[COOKIE];
    if (!token || token.length > 100) return null;
    const hash = sha256(token);
    const s = q.sessionByHash.get(hash);
    if (!s) return null;
    const t = Date.now();
    if (Date.parse(s.expires_at) < t || Date.parse(s.last_seen_at) + config.session.idleMs < t) {
      q.deleteSession.run(hash);
      return null;
    }
    const user = q.userById.get(s.user_id);
    if (!user || user.status !== 'active') return null;
    if (t - Date.parse(s.last_seen_at) > 60_000) q.touchSession.run(new Date(t).toISOString(), hash);
    return { session: s, user, hash };
  }

  function csrfOk(request, session) {
    const h = request.headers['x-csrf-token'];
    return typeof h === 'string' && safeEqual(h, session.csrf);
  }

  async function requireUser(request, reply) {
    const ctx = loadSession(request);
    if (!ctx) return sendError(reply, 401, 'unauthorized', 'Войдите в студию');
    if (!['GET', 'HEAD'].includes(request.method) && !csrfOk(request, ctx.session)) {
      return sendError(reply, 403, 'csrf', 'Сессия устарела — обновите страницу');
    }
    request.user = ctx.user;
    request.session = ctx.session;
    request.sessionHash = ctx.hash;
  }

  function requireRole(...roles) {
    return async (request, reply) => {
      if (!request.user || !roles.includes(request.user.role)) return sendError(reply, 403, 'forbidden', 'Недостаточно прав');
    };
  }

  // Повторное подтверждение опасных действий: passkey (5 минут) или пароль, если passkey нет
  async function checkStepup(request) {
    const until = request.session.stepup_until;
    if (until && Date.parse(until) > Date.now()) return { ok: true };
    const creds = q.credsByUser.all(request.user.id);
    if (creds.length) return { ok: false, message: 'Подтвердите действие биометрией' };
    const pw = request.body && request.body.password;
    if (!pw) return { ok: false, message: 'Подтвердите действие паролем', needPassword: true };
    if (!reserveSessionAttempt(request.sessionHash)) {
      audit(request.user.id, 'auth.stepup_locked', null, {}, request.clientIp);
      q.deleteSession.run(request.sessionHash);
      onRevoke();
      return { ok: false, message: 'Слишком много неверных паролей — войдите заново', needPassword: true, loggedOut: true };
    }
    if (await verifyPassword(request.user.password_hash, pw)) {
      clearSessionAttempts(request.sessionHash);
      if (request.session.via !== 'telegram') {
        db.prepare('UPDATE sessions SET stepup_until = ? WHERE id_hash = ?').run(new Date(Date.now() + config.session.stepupMs).toISOString(), request.sessionHash);
      }
      audit(request.user.id, 'auth.stepup', 'password', {}, request.clientIp);
      return { ok: true };
    }
    audit(request.user.id, 'auth.stepup_failed', 'password', {}, request.clientIp);
    return { ok: false, message: 'Неверный пароль', needPassword: true };
  }
  function stepup() {
    return async (request, reply) => {
      const r = await checkStepup(request);
      if (!r.ok && r.loggedOut) return sendError(reply, 401, 'unauthorized', r.message);
      if (!r.ok) return reply.code(403).send({ error: { code: 'stepup_required', message: r.message, method: r.needPassword ? 'password' : 'passkey' } });
    };
  }

  // ── Защита от подбора пароля ──────────────────────────────────────────
  // Попытка резервируется атомарно ДО проверки пароля (параллельные запросы не обходят счётчик).
  // Ключи: e-mail+IP (10 попыток / 15 мин) и e-mail со всех адресов (50 / час). Считаем одинаково
  // для существующих и несуществующих адресов — ответ не раскрывает, есть ли такой пользователь.
  // Вход по passkey блокировкой не затрагивается: ключ устойчив к подбору.
  const LIMITS = {
    pair: { max: 10, windowMs: 15 * 60_000, lockMs: 15 * 60_000 },
    email: { max: 50, windowMs: 60 * 60_000, lockMs: 30 * 60_000 },
  };
  const normEmail = (e) => String(e || '').trim().toLowerCase().slice(0, 320);
  const attemptKeys = (email, ip) => ({ pair: 'p:' + sha256(normEmail(email) + '|' + ip), email: 'e:' + sha256(normEmail(email)) });
  const qAttempt = {
    get: db.prepare('SELECT * FROM login_attempts WHERE key = ?'),
    put: db.prepare(`INSERT INTO login_attempts(key, fails, window_start, locked_until) VALUES (?,?,?,?)
      ON CONFLICT(key) DO UPDATE SET fails = excluded.fails, window_start = excluded.window_start, locked_until = excluded.locked_until`),
    del: db.prepare('DELETE FROM login_attempts WHERE key = ?'),
    purge: db.prepare('DELETE FROM login_attempts WHERE window_start < ? AND (locked_until IS NULL OR locked_until < ?)'),
  };
  const bumpOne = (key, lim, t) => {
    const row = qAttempt.get.get(key);
    if (row && row.locked_until && Date.parse(row.locked_until) > t) return false;
    const fresh = !row || Date.parse(row.window_start) + lim.windowMs <= t || (row.locked_until && Date.parse(row.locked_until) <= t);
    const fails = fresh ? 1 : row.fails + 1;
    const locked = fails > lim.max ? new Date(t + lim.lockMs).toISOString() : null;
    qAttempt.put.run(key, fails, fresh ? new Date(t).toISOString() : row.window_start, locked);
    return !locked;
  };
  /** Зарезервировать попытку; false — вход паролем временно заблокирован. */
  const lockedNow = (key, t) => {
    const row = qAttempt.get.get(key);
    return !!(row && row.locked_until && Date.parse(row.locked_until) > t);
  };
  const reserveAttempt = db.transaction((email, ip) => {
    const k = attemptKeys(email, ip);
    const t = Date.now();
    // сначала блокировки: заблокированная пара не накручивает счётчик e-mail (иначе один адрес
    // за минуты блокирует вход владельцу со всех адресов)
    if (lockedNow(k.pair, t) || lockedNow(k.email, t)) return false;
    const a = bumpOne(k.pair, LIMITS.pair, t);
    const b = bumpOne(k.email, LIMITS.email, t);
    return a && b;
  });
  // Пароль внутри уже открытой сессии (step-up, смена пароля) считается по сессии, а не по e-mail:
  // посторонний не может заблокировать эти действия, а 5 ошибок подряд закрывают сессию.
  const SESSION_PW = { max: 5, windowMs: 15 * 60_000, lockMs: 15 * 60_000 };
  const reserveSessionAttempt = db.transaction((sessionHash) => bumpOne('s:' + sessionHash, SESSION_PW, Date.now()));
  const clearSessionAttempts = (sessionHash) => qAttempt.del.run('s:' + sessionHash);
  function clearAttempts(email, ip) {
    const k = attemptKeys(email, ip);
    qAttempt.del.run(k.pair);
    qAttempt.del.run(k.email);
  }
  const LOCKED_MSG = 'Слишком много неудачных попыток. Вход паролем временно заблокирован — повторите позже или войдите по Face ID / отпечатку';

  // ── Challenges WebAuthn ─────────────────────────────────────────────────
  function saveChallenge(kind, challenge, { userId = null, sessionHash = null } = {}) {
    const id = uuid();
    db.prepare('DELETE FROM challenges WHERE expires_at < ?').run(now());
    db.prepare('INSERT INTO challenges(id, user_id, session_hash, kind, challenge, expires_at) VALUES (?,?,?,?,?,?)')
      .run(id, userId, sessionHash, kind, challenge, new Date(Date.now() + 5 * 60_000).toISOString());
    return id;
  }
  function takeChallenge(id, kind) {
    if (typeof id !== 'string') return null;
    const row = db.prepare('SELECT * FROM challenges WHERE id = ? AND kind = ?').get(id, kind);
    if (!row) return null;
    db.prepare('DELETE FROM challenges WHERE id = ?').run(id);
    if (Date.parse(row.expires_at) < Date.now()) return null;
    return row;
  }
  // Идентификатор челленджа живёт в httpOnly cookie, чтобы клиенту не нужно было его передавать
  const CH_COOKIE = 'wach';
  function setChallengeCookie(reply, id) {
    reply.setCookie(CH_COOKIE, id, { httpOnly: true, sameSite: 'strict', secure: config.isProd, path: '/api/auth', maxAge: 300 });
  }

  const expectedOrigins = () => [config.origin];

  async function verifyAssertion(response, challengeRow, credRow) {
    const r = await verifyAuthenticationResponse({
      response,
      expectedChallenge: challengeRow.challenge,
      expectedOrigin: expectedOrigins(),
      expectedRPID: config.rpId,
      credential: {
        id: credRow.id, publicKey: new Uint8Array(credRow.public_key), counter: credRow.counter,
        transports: credRow.transports ? JSON.parse(credRow.transports) : undefined,
      },
      requireUserVerification: true,
    });
    if (r.verified) {
      db.prepare('UPDATE credentials SET counter = ?, last_used_at = ? WHERE id = ?').run(r.authenticationInfo.newCounter, now(), credRow.id);
    }
    return r.verified;
  }

  // ── Маршруты ─────────────────────────────────────────────────────────────
  async function routes(app, { getBotUsername }) {
    const authRate = { config: { rateLimit: { max: 10, timeWindow: '1 minute', keyGenerator: (req) => `ip:${req.clientIp}` } } };
    const meta = (request) => ({ ip: request.clientIp, ua: request.headers['user-agent'], fresh: true });

    app.get('/api/auth/state', async (request) => {
      const setupRequired = q.userCount.get().n === 0;
      const ctx = loadSession(request);
      return {
        setupRequired,
        user: ctx ? publicUser(ctx.user) : null,
        csrf: ctx ? ctx.session.csrf : null,
        telegramBot: getBotUsername ? getBotUsername() : null,
        rpId: config.rpId,
      };
    });

    app.post('/api/setup', authRate, async (request, reply) => {
      const { token, email, name, password } = request.body || {};
      if (q.userCount.get().n > 0) return sendError(reply, 409, 'setup_done', 'Студия уже настроена — войдите');
      if (!config.setupToken) return sendError(reply, 503, 'internal', 'На сервере не задан SETUP_TOKEN');
      if (config.isProd && config.setupToken.length < 20) return sendError(reply, 503, 'internal', 'SETUP_TOKEN слишком короткий (нужно не меньше 20 символов) — задайте случайный токен');
      if (!token || !safeEqual(token, config.setupToken)) {
        audit(null, 'setup.bad_token', null, {}, request.clientIp);
        return sendError(reply, 401, 'unauthorized', 'Неверный токен настройки');
      }
      if (!EMAIL_RE.test(email || '')) return sendError(reply, 400, 'validation', 'Укажите корректный email');
      if (!name || String(name).trim().length < 2) return sendError(reply, 400, 'validation', 'Укажите имя');
      const problem = passwordProblem(password, email);
      if (problem) return sendError(reply, 400, 'validation', problem);
      const id = uuid();
      const hash = await hashPassword(password);
      const created = db.transaction(() => {
        if (q.userCount.get().n > 0) return false;
        db.prepare(`INSERT INTO users(id, email, name, role, password_hash, monthly_budget_usd, monthly_budget_micro, created_at)
          VALUES (?, ?, ?, 'admin', ?, ?, ?, ?)`).run(id, String(email).trim(), String(name).trim().slice(0, 100), hash, 200, 200 * MICRO, now());
        return true;
      })();
      if (!created) return sendError(reply, 409, 'setup_done', 'Студия уже настроена — войдите');
      audit(id, 'setup.admin_created', email, {}, request.clientIp);
      const { csrf } = issueSession(reply, id, meta(request));
      return { user: publicUser(q.userById.get(id)), csrf };
    });

    app.post('/api/auth/login', authRate, async (request, reply) => {
      const { email, password } = request.body || {};
      if (typeof email !== 'string' || !email.trim() || typeof password !== 'string') {
        return sendError(reply, 400, 'validation', 'Укажите почту и пароль');
      }
      if (!reserveAttempt(email, request.clientIp)) {
        audit(null, 'auth.login_locked', normEmail(email), {}, request.clientIp);
        return sendError(reply, 423, 'locked', LOCKED_MSG);
      }
      const user = q.userByEmail.get(email.trim());
      const active = user && user.status === 'active';
      // argon2 выполняется всегда (и для неизвестных/отключённых) — время ответа не раскрывает учётную запись
      const ok = await verifyPassword(active ? user.password_hash : null, password);
      if (!ok) {
        audit(user ? user.id : null, 'auth.login_failed', normEmail(email), {}, request.clientIp);
        return sendError(reply, 401, 'unauthorized', 'Неверная почта или пароль');
      }
      clearAttempts(email, request.clientIp);
      audit(user.id, 'auth.login', 'password', {}, request.clientIp);
      const { csrf } = issueSession(reply, user.id, meta(request));
      return { user: publicUser(q.userById.get(user.id)), csrf };
    });

    app.post('/api/auth/logout', { preHandler: requireUser }, async (request, reply) => {
      q.deleteSession.run(request.sessionHash);
      reply.clearCookie(COOKIE, { path: '/' });
      onRevoke();
      return { ok: true };
    });

    app.post('/api/auth/logout-all', { preHandler: requireUser }, async (request, reply) => {
      q.deleteUserSessions.run(request.user.id);
      audit(request.user.id, 'auth.logout_all', null, {}, request.clientIp);
      onRevoke();
      reply.clearCookie(COOKIE, { path: '/' });
      return { ok: true };
    });

    // Регистрация passkey
    // Новый passkey — новый способ входа: нужен step-up (свежий вход, пароль или уже существующий ключ)
    app.post('/api/auth/passkey/register/options', { preHandler: [requireUser, stepup()] }, async (request, reply) => {
      const u = request.user;
      const existing = q.credsByUser.all(u.id);
      const options = await generateRegistrationOptions({
        rpName: config.rpName, rpID: config.rpId,
        userName: u.email, userDisplayName: u.name,
        userID: new TextEncoder().encode(u.id),
        attestationType: 'none',
        excludeCredentials: existing.map((c) => ({ id: c.id, transports: c.transports ? JSON.parse(c.transports) : undefined })),
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      });
      setChallengeCookie(reply, saveChallenge('reg', options.challenge, { userId: u.id, sessionHash: request.sessionHash }));
      return options;
    });

    app.post('/api/auth/passkey/register/verify', { preHandler: [requireUser, stepup()] }, async (request, reply) => {
      const ch = takeChallenge(request.cookies[CH_COOKIE], 'reg');
      if (!ch || ch.user_id !== request.user.id) return sendError(reply, 400, 'validation', 'Запрос устарел, попробуйте ещё раз');
      let r;
      try {
        r = await verifyRegistrationResponse({
          response: request.body && request.body.response,
          expectedChallenge: ch.challenge, expectedOrigin: expectedOrigins(), expectedRPID: config.rpId,
          requireUserVerification: true,
        });
      } catch (e) {
        log.warn({ err: e.message }, 'passkey register verify failed');
        return sendError(reply, 400, 'validation', 'Не удалось проверить ключ устройства');
      }
      if (!r.verified) return sendError(reply, 400, 'validation', 'Не удалось проверить ключ устройства');
      const c = r.registrationInfo.credential;
      const name = String((request.body && request.body.name) || 'Устройство').slice(0, 60);
      db.prepare(`INSERT INTO credentials(id, user_id, public_key, counter, transports, device_type, backed_up, name, created_at)
        VALUES (?,?,?,?,?,?,?,?,?)`).run(c.id, request.user.id, Buffer.from(c.publicKey), c.counter,
        JSON.stringify(c.transports || []), r.registrationInfo.credentialDeviceType, r.registrationInfo.credentialBackedUp ? 1 : 0, name, now());
      audit(request.user.id, 'passkey.added', name, {}, request.clientIp);
      onSecurityEvent({ userId: request.user.id, kind: 'passkey_added', name });
      return { ok: true, passkey: { id: c.id, name, createdAt: now() } };
    });

    // Вход по passkey (discoverable)
    app.post('/api/auth/passkey/login/options', authRate, async (request, reply) => {
      const options = await generateAuthenticationOptions({ rpID: config.rpId, userVerification: 'required' });
      setChallengeCookie(reply, saveChallenge('auth', options.challenge));
      return options;
    });

    app.post('/api/auth/passkey/login/verify', authRate, async (request, reply) => {
      const ch = takeChallenge(request.cookies[CH_COOKIE], 'auth');
      const response = request.body && request.body.response;
      if (!ch || !response || typeof response.id !== 'string') return sendError(reply, 400, 'validation', 'Запрос устарел, попробуйте ещё раз');
      const cred = q.credById.get(response.id);
      if (!cred) return sendError(reply, 401, 'unauthorized', 'Этот ключ не зарегистрирован в студии');
      const user = q.userById.get(cred.user_id);
      if (!user || user.status !== 'active') return sendError(reply, 401, 'unauthorized', 'Учётная запись отключена');
      let ok = false;
      try { ok = await verifyAssertion(response, ch, cred); } catch (e) { log.warn({ err: e.message }, 'passkey login verify failed'); }
      if (!ok) {
        audit(user.id, 'auth.passkey_failed', null, {}, request.clientIp);
        return sendError(reply, 401, 'unauthorized', 'Не удалось подтвердить вход');
      }
      audit(user.id, 'auth.login', 'passkey', {}, request.clientIp);
      const { csrf } = issueSession(reply, user.id, { ...meta(request), method: 'passkey' });
      return { user: publicUser(q.userById.get(user.id)), csrf };
    });

    // Step-up
    app.post('/api/auth/stepup/options', { preHandler: requireUser }, async (request, reply) => {
      const creds = q.credsByUser.all(request.user.id);
      if (!creds.length) return sendError(reply, 400, 'validation', 'У вас нет зарегистрированных устройств — подтвердите паролем');
      const options = await generateAuthenticationOptions({
        rpID: config.rpId, userVerification: 'required',
        allowCredentials: creds.map((c) => ({ id: c.id, transports: c.transports ? JSON.parse(c.transports) : undefined })),
      });
      setChallengeCookie(reply, saveChallenge('stepup', options.challenge, { userId: request.user.id, sessionHash: request.sessionHash }));
      return options;
    });

    app.post('/api/auth/stepup/verify', { preHandler: requireUser }, async (request, reply) => {
      const ch = takeChallenge(request.cookies[CH_COOKIE], 'stepup');
      const response = request.body && request.body.response;
      if (!ch || ch.session_hash !== request.sessionHash || !response) return sendError(reply, 400, 'validation', 'Запрос устарел, попробуйте ещё раз');
      const cred = q.credById.get(response.id);
      if (!cred || cred.user_id !== request.user.id) return sendError(reply, 401, 'unauthorized', 'Ключ не принадлежит вам');
      let ok = false;
      try { ok = await verifyAssertion(response, ch, cred); } catch (e) { log.warn({ err: e.message }, 'stepup verify failed'); }
      if (!ok) {
        audit(request.user.id, 'auth.stepup_failed', 'passkey', {}, request.clientIp);
        return sendError(reply, 401, 'unauthorized', 'Не удалось подтвердить');
      }
      const until = new Date(Date.now() + config.session.stepupMs).toISOString();
      db.prepare('UPDATE sessions SET stepup_until = ? WHERE id_hash = ?').run(until, request.sessionHash);
      audit(request.user.id, 'auth.stepup', 'passkey', {}, request.clientIp);
      return { ok: true, validUntil: until };
    });

    // Приглашения
    const inviteByToken = (token) => (typeof token === 'string' && token.length < 100)
      ? db.prepare('SELECT * FROM invites WHERE token_hash = ?').get(sha256(token)) : null;
    const inviteValid = (inv) => inv && !inv.used_at && !inv.revoked_at && Date.parse(inv.expires_at) > Date.now();

    // Токен приглашения передаётся в теле запроса, а не в пути: пути попадают в журналы прокси.
    async function inspectInvite(token, reply) {
      const inv = inviteByToken(token);
      if (!inv) return sendError(reply, 404, 'not_found', 'Приглашение не найдено');
      return { email: inv.email, role: inv.role, valid: inviteValid(inv), expiresAt: inv.expires_at };
    }
    app.post('/api/invites/check', authRate, async (request, reply) => inspectInvite((request.body || {}).token, reply));
    app.get('/api/invites/:token', authRate, async (request, reply) => inspectInvite(request.params.token, reply)); // совместимость

    app.post('/api/invites/accept', authRate, async (request, reply) => acceptInvite((request.body || {}).token, request, reply));
    app.post('/api/invites/:token/accept', authRate, async (request, reply) => acceptInvite(request.params.token, request, reply)); // совместимость

    async function acceptInvite(token, request, reply) {
      const inv = inviteByToken(token);
      if (!inviteValid(inv)) return sendError(reply, 410, 'not_found', 'Приглашение недействительно или истекло — попросите новое');
      const { name, password } = request.body || {};
      if (!name || String(name).trim().length < 2) return sendError(reply, 400, 'validation', 'Укажите имя');
      const problem = passwordProblem(password, inv.email);
      if (problem) return sendError(reply, 400, 'validation', problem);
      if (q.userByEmail.get(inv.email)) return sendError(reply, 409, 'conflict', 'Пользователь с этой почтой уже есть — войдите');
      const id = uuid();
      const hash = await hashPassword(password);
      const budget = inv.monthly_budget_micro != null ? inv.monthly_budget_micro
        : require('./db').getSetting(db, 'defaultUserBudgetMicro', config.limits.defaultUserBudgetUsd * MICRO);
      const ok = db.transaction(() => {
        // одновременное принятие одной ссылки: выигрывает первый, остальные получают 409, а не 500
        const claim = db.prepare('UPDATE invites SET used_at = ? WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL').run(now(), inv.id);
        if (claim.changes !== 1 || q.userByEmail.get(inv.email)) return false;
        db.prepare(`INSERT INTO users(id, email, name, role, password_hash, monthly_budget_usd, monthly_budget_micro, created_at) VALUES (?,?,?,?,?,?,?,?)`)
          .run(id, inv.email, String(name).trim().slice(0, 100), inv.role, hash, fromMicro(budget), budget, now());
        db.prepare('UPDATE invites SET used_by = ? WHERE id = ?').run(id, inv.id);
        return true;
      })();
      if (!ok) return sendError(reply, 409, 'conflict', 'Приглашение уже использовано — войдите или попросите новое');
      audit(id, 'invite.accepted', inv.email, { inviteId: inv.id }, request.clientIp);
      const { csrf } = issueSession(reply, id, meta(request));
      return { user: publicUser(q.userById.get(id)), csrf };
    }

    // Профиль
    app.get('/api/me', { preHandler: requireUser }, async (request) => ({
      user: publicUser(request.user),
      passkeys: q.credsByUser.all(request.user.id).map((c) => ({ id: c.id, name: c.name, createdAt: c.created_at, lastUsedAt: c.last_used_at })),
    }));

    app.delete('/api/me/passkeys/:id', { preHandler: [requireUser, stepup()] }, async (request, reply) => {
      const c = q.credById.get(request.params.id);
      if (!c || c.user_id !== request.user.id) return sendError(reply, 404, 'not_found', 'Ключ не найден');
      db.prepare('DELETE FROM credentials WHERE id = ?').run(c.id);
      audit(request.user.id, 'passkey.removed', c.name, {}, request.clientIp);
      return { ok: true };
    });

    app.post('/api/me/password', { preHandler: requireUser, config: { rateLimit: { max: 5, timeWindow: '1 minute' } } }, async (request, reply) => {
      const { current, next, revokeFactors } = request.body || {};
      // У кого есть passkey, тот меняет пароль (и тем более отзывает устройства) только после
      // подтверждения passkey: иначе знание одного пароля позволило бы снять второй фактор.
      if (q.credsByUser.all(request.user.id).length) {
        const until = request.session.stepup_until;
        if (!(until && Date.parse(until) > Date.now())) {
          return reply.code(403).send({ error: { code: 'stepup_required', message: 'Подтвердите смену пароля биометрией', method: 'passkey' } });
        }
      }
      if (!reserveSessionAttempt(request.sessionHash)) {
        q.deleteSession.run(request.sessionHash);
        onRevoke();
        return sendError(reply, 401, 'unauthorized', 'Слишком много неверных паролей — войдите заново');
      }
      if (!await verifyPassword(request.user.password_hash, current)) return sendError(reply, 400, 'validation', 'Текущий пароль неверен');
      clearSessionAttempts(request.sessionHash);
      const problem = passwordProblem(next, request.user.email);
      if (problem) return sendError(reply, 400, 'validation', problem);
      db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(await hashPassword(next), request.user.id);
      db.prepare('DELETE FROM sessions WHERE user_id = ? AND id_hash != ?').run(request.user.id, request.sessionHash);
      if (revokeFactors === true) {
        // «Меня взломали»: убрать все passkey и привязку Telegram, оставить только новый пароль
        db.prepare('DELETE FROM credentials WHERE user_id = ?').run(request.user.id);
        db.prepare('DELETE FROM telegram_links WHERE user_id = ?').run(request.user.id);
      }
      audit(request.user.id, 'auth.password_changed', null, { revokeFactors: revokeFactors === true }, request.clientIp);
      onRevoke();
      return { ok: true };
    });
  }

  function cleanup() {
    q.deleteExpiredSessions.run(now());
    db.prepare('DELETE FROM challenges WHERE expires_at < ?').run(now());
    db.prepare('DELETE FROM link_codes WHERE expires_at < ?').run(new Date(Date.now() - 86400_000).toISOString());
    const hourAgo = new Date(Date.now() - 2 * 3600_000).toISOString();
    qAttempt.purge.run(hourAgo, now());
  }

  return { routes, requireUser, requireRole, stepup, checkStepup, issueSession, publicUser, verifyPassword, hashPassword, passwordProblem, cleanup, EMAIL_RE };
}

module.exports = { createAuth };
