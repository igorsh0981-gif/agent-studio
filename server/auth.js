'use strict';
const argon2 = require('argon2');
const {
  generateRegistrationOptions, verifyRegistrationResponse,
  generateAuthenticationOptions, verifyAuthenticationResponse,
} = require('@simplewebauthn/server');
const config = require('./config');
const { now, uuid, sha256, randomToken, safeEqual, sendError, monthKey } = require('./util');

const COMMON_PASSWORDS = new Set(['123456789012', 'qwertyuiopas', 'password1234', 'parol1234567', 'administrator', '1234567890qw', 'qwerty123456', 'passwordpassword']);
const COOKIE = 'sid';
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,255}\.[^\s@]{2,}$/;

function createAuth({ db, log, audit }) {
  const q = {
    userById: db.prepare('SELECT * FROM users WHERE id = ?'),
    userByEmail: db.prepare('SELECT * FROM users WHERE email = ?'),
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
    spent: db.prepare('SELECT COALESCE(SUM(cost_usd), 0) s FROM usage WHERE user_id = ? AND month = ?'),
    tgLinked: db.prepare('SELECT 1 FROM telegram_links WHERE user_id = ?'),
  };

  // ── Пользователь в формате API ─────────────────────────────────────────────
  function publicUser(u) {
    if (!u) return null;
    return {
      id: u.id, email: u.email, name: u.name, role: u.role, status: u.status,
      monthlyBudgetUsd: u.monthly_budget_usd,
      spentThisMonthUsd: Math.round(q.spent.get(u.id, monthKey()).s * 10000) / 10000,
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
  const hashPassword = (pw) => argon2.hash(pw, { type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 });
  async function verifyPassword(hash, pw) {
    if (!hash || typeof pw !== 'string') return false;
    try { return await argon2.verify(hash, pw); } catch { return false; }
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
    const creds = q.credsByUser.all(request.user.id);
    if (creds.length) {
      const until = request.session.stepup_until;
      if (until && Date.parse(until) > Date.now()) return { ok: true };
      return { ok: false, message: 'Подтвердите действие биометрией' };
    }
    const pw = request.body && request.body.password;
    if (pw && await verifyPassword(request.user.password_hash, pw)) return { ok: true };
    return { ok: false, message: pw ? 'Неверный пароль' : 'Подтвердите действие паролем', needPassword: true };
  }
  function stepup() {
    return async (request, reply) => {
      const r = await checkStepup(request);
      if (!r.ok) return reply.code(403).send({ error: { code: 'stepup_required', message: r.message, method: r.needPassword ? 'password' : 'passkey' } });
    };
  }

  function lockedMessage(user) {
    return user.locked_until && Date.parse(user.locked_until) > Date.now();
  }
  async function registerFailedLogin(user, ip) {
    const n = (user.failed_logins || 0) + 1;
    const lock = n >= 10 ? new Date(Date.now() + 15 * 60_000).toISOString() : null;
    db.prepare('UPDATE users SET failed_logins = ?, locked_until = COALESCE(?, locked_until) WHERE id = ?').run(lock ? 0 : n, lock, user.id);
    audit(user.id, 'auth.login_failed', user.email, { count: n, locked: !!lock }, ip);
  }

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
    const authRate = { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } };
    const meta = (request) => ({ ip: request.ip, ua: request.headers['user-agent'] });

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
      if (!token || !safeEqual(token, config.setupToken)) {
        audit(null, 'setup.bad_token', null, {}, request.ip);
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
        db.prepare(`INSERT INTO users(id, email, name, role, password_hash, monthly_budget_usd, created_at)
          VALUES (?, ?, ?, 'admin', ?, ?, ?)`).run(id, String(email).trim(), String(name).trim().slice(0, 100), hash, 200, now());
        return true;
      })();
      if (!created) return sendError(reply, 409, 'setup_done', 'Студия уже настроена — войдите');
      audit(id, 'setup.admin_created', email, {}, request.ip);
      const { csrf } = issueSession(reply, id, meta(request));
      return { user: publicUser(q.userById.get(id)), csrf };
    });

    app.post('/api/auth/login', authRate, async (request, reply) => {
      const { email, password } = request.body || {};
      const user = typeof email === 'string' ? q.userByEmail.get(email.trim()) : null;
      if (user && lockedMessage(user)) return sendError(reply, 423, 'locked', 'Слишком много неудачных попыток. Вход заблокирован на 15 минут');
      const ok = user && user.status === 'active' && await verifyPassword(user.password_hash, password);
      if (!ok) {
        if (user) await registerFailedLogin(user, request.ip);
        else await argon2.hash('timing-equalizer-' + Math.random()); // выравниваем время ответа
        return sendError(reply, 401, 'unauthorized', 'Неверная почта или пароль');
      }
      audit(user.id, 'auth.login', 'password', {}, request.ip);
      const { csrf } = issueSession(reply, user.id, meta(request));
      return { user: publicUser(q.userById.get(user.id)), csrf };
    });

    app.post('/api/auth/logout', { preHandler: requireUser }, async (request, reply) => {
      q.deleteSession.run(request.sessionHash);
      reply.clearCookie(COOKIE, { path: '/' });
      return { ok: true };
    });

    app.post('/api/auth/logout-all', { preHandler: requireUser }, async (request, reply) => {
      q.deleteUserSessions.run(request.user.id);
      audit(request.user.id, 'auth.logout_all', null, {}, request.ip);
      reply.clearCookie(COOKIE, { path: '/' });
      return { ok: true };
    });

    // Регистрация passkey
    app.post('/api/auth/passkey/register/options', { preHandler: requireUser }, async (request, reply) => {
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

    app.post('/api/auth/passkey/register/verify', { preHandler: requireUser }, async (request, reply) => {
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
      audit(request.user.id, 'passkey.added', name, {}, request.ip);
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
      if (lockedMessage(user)) return sendError(reply, 423, 'locked', 'Вход временно заблокирован');
      let ok = false;
      try { ok = await verifyAssertion(response, ch, cred); } catch (e) { log.warn({ err: e.message }, 'passkey login verify failed'); }
      if (!ok) { await registerFailedLogin(user, request.ip); return sendError(reply, 401, 'unauthorized', 'Не удалось подтвердить вход'); }
      audit(user.id, 'auth.login', 'passkey', {}, request.ip);
      const { csrf } = issueSession(reply, user.id, meta(request));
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
      if (!ok) return sendError(reply, 401, 'unauthorized', 'Не удалось подтвердить');
      const until = new Date(Date.now() + config.session.stepupMs).toISOString();
      db.prepare('UPDATE sessions SET stepup_until = ? WHERE id_hash = ?').run(until, request.sessionHash);
      return { ok: true, validUntil: until };
    });

    // Приглашения
    const inviteByToken = (token) => (typeof token === 'string' && token.length < 100)
      ? db.prepare('SELECT * FROM invites WHERE token_hash = ?').get(sha256(token)) : null;
    const inviteValid = (inv) => inv && !inv.used_at && !inv.revoked_at && Date.parse(inv.expires_at) > Date.now();

    app.get('/api/invites/:token', authRate, async (request, reply) => {
      const inv = inviteByToken(request.params.token);
      if (!inv) return sendError(reply, 404, 'not_found', 'Приглашение не найдено');
      return { email: inv.email, role: inv.role, valid: inviteValid(inv), expiresAt: inv.expires_at };
    });

    app.post('/api/invites/:token/accept', authRate, async (request, reply) => {
      const inv = inviteByToken(request.params.token);
      if (!inviteValid(inv)) return sendError(reply, 410, 'not_found', 'Приглашение недействительно или истекло — попросите новое');
      const { name, password } = request.body || {};
      if (!name || String(name).trim().length < 2) return sendError(reply, 400, 'validation', 'Укажите имя');
      const problem = passwordProblem(password, inv.email);
      if (problem) return sendError(reply, 400, 'validation', problem);
      if (q.userByEmail.get(inv.email)) return sendError(reply, 409, 'conflict', 'Пользователь с этой почтой уже есть — войдите');
      const id = uuid();
      const hash = await hashPassword(password);
      const budget = inv.monthly_budget_usd != null ? inv.monthly_budget_usd
        : require('./db').getSetting(db, 'defaultUserBudgetUsd', config.limits.defaultUserBudgetUsd);
      db.transaction(() => {
        db.prepare(`INSERT INTO users(id, email, name, role, password_hash, monthly_budget_usd, created_at) VALUES (?,?,?,?,?,?,?)`)
          .run(id, inv.email, String(name).trim().slice(0, 100), inv.role, hash, budget, now());
        db.prepare('UPDATE invites SET used_at = ?, used_by = ? WHERE id = ?').run(now(), id, inv.id);
      })();
      audit(id, 'invite.accepted', inv.email, { inviteId: inv.id }, request.ip);
      const { csrf } = issueSession(reply, id, meta(request));
      return { user: publicUser(q.userById.get(id)), csrf };
    });

    // Профиль
    app.get('/api/me', { preHandler: requireUser }, async (request) => ({
      user: publicUser(request.user),
      passkeys: q.credsByUser.all(request.user.id).map((c) => ({ id: c.id, name: c.name, createdAt: c.created_at, lastUsedAt: c.last_used_at })),
    }));

    app.delete('/api/me/passkeys/:id', { preHandler: [requireUser, stepup()] }, async (request, reply) => {
      const c = q.credById.get(request.params.id);
      if (!c || c.user_id !== request.user.id) return sendError(reply, 404, 'not_found', 'Ключ не найден');
      db.prepare('DELETE FROM credentials WHERE id = ?').run(c.id);
      audit(request.user.id, 'passkey.removed', c.name, {}, request.ip);
      return { ok: true };
    });

    app.post('/api/me/password', { preHandler: requireUser, config: { rateLimit: { max: 5, timeWindow: '1 minute' } } }, async (request, reply) => {
      const { current, next } = request.body || {};
      if (!await verifyPassword(request.user.password_hash, current)) return sendError(reply, 400, 'validation', 'Текущий пароль неверен');
      const problem = passwordProblem(next, request.user.email);
      if (problem) return sendError(reply, 400, 'validation', problem);
      db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(await hashPassword(next), request.user.id);
      db.prepare('DELETE FROM sessions WHERE user_id = ? AND id_hash != ?').run(request.user.id, request.sessionHash);
      audit(request.user.id, 'auth.password_changed', null, {}, request.ip);
      return { ok: true };
    });
  }

  function cleanup() {
    q.deleteExpiredSessions.run(now());
    db.prepare('DELETE FROM challenges WHERE expires_at < ?').run(now());
    db.prepare('DELETE FROM link_codes WHERE expires_at < ?').run(new Date(Date.now() - 86400_000).toISOString());
  }

  return { routes, requireUser, requireRole, stepup, checkStepup, issueSession, publicUser, verifyPassword, hashPassword, passwordProblem, cleanup, EMAIL_RE };
}

module.exports = { createAuth };
