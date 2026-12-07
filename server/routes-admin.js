'use strict';
const config = require('./config');
const { sendError, now, uuid, sha256, randomToken, monthKey, toMicro, fromMicro, MICRO } = require('./util');
const { getSetting, setSetting } = require('./db');
const { getPolicy } = require('./images');
const { byId } = require('./agents');

async function adminRoutes(app, { db, auth, skills, audit, onRevoke = () => {} }) {
  const MAX_BUDGET_MICRO = 100000 * MICRO;
  const settingMicro = (key, fallbackMicro) => { const v = getSetting(db, key, fallbackMicro); return v == null ? null : Number(v); };
  const usdOrNull = (m) => (m == null ? null : fromMicro(m));
  const pre = [auth.requireUser, auth.requireRole('admin')];
  const preStep = [...pre, auth.stepup()];

  app.get('/api/admin/users', { preHandler: pre }, async () => ({
    users: db.prepare('SELECT * FROM users ORDER BY created_at').all().map(auth.publicUser),
  }));

  app.patch('/api/admin/users/:id', { preHandler: preStep }, async (request, reply) => {
    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(request.params.id);
    if (!u) return sendError(reply, 404, 'not_found', 'Пользователь не найден');
    const b = request.body || {};
    const upd = {};
    if (b.role !== undefined) {
      if (!['admin', 'member', 'viewer'].includes(b.role)) return sendError(reply, 400, 'validation', 'Неизвестная роль');
      upd.role = b.role;
    }
    if (b.status !== undefined) {
      if (!['active', 'disabled'].includes(b.status)) return sendError(reply, 400, 'validation', 'Неизвестный статус');
      upd.status = b.status;
    }
    if (b.monthlyBudgetUsd !== undefined) {
      const v = Number(b.monthlyBudgetUsd);
      if (!Number.isFinite(v) || v < 0 || v > 100000) return sendError(reply, 400, 'validation', 'Бюджет — число от 0 до 100000');
      upd.monthly_budget_micro = toMicro(v);
      upd.monthly_budget_usd = fromMicro(upd.monthly_budget_micro);
    }
    if (b.name !== undefined) {
      if (String(b.name).trim().length < 2) return sendError(reply, 400, 'validation', 'Имя слишком короткое');
      upd.name = String(b.name).trim().slice(0, 100);
    }
    if (u.id === request.user.id && (upd.role && upd.role !== 'admin' || upd.status === 'disabled')) {
      return sendError(reply, 400, 'validation', 'Нельзя снять права администратора или отключить самого себя');
    }
    const admins = db.prepare("SELECT COUNT(*) n FROM users WHERE role = 'admin' AND status = 'active'").get().n;
    // последний АКТИВНЫЙ администратор: отключённого админа понизить можно
    if (u.role === 'admin' && u.status === 'active' && admins <= 1 && ((upd.role && upd.role !== 'admin') || upd.status === 'disabled')) {
      return sendError(reply, 400, 'validation', 'Должен остаться хотя бы один активный администратор');
    }
    const keys = Object.keys(upd);
    if (!keys.length) return sendError(reply, 400, 'validation', 'Нечего менять');
    db.prepare(`UPDATE users SET ${keys.map((k) => `${k} = @${k}`).join(', ')} WHERE id = @id`).run({ ...upd, id: u.id });
    if (upd.status === 'disabled' || upd.role) {
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(u.id);
      db.prepare('DELETE FROM tg_approvals WHERE user_id = ? AND used_at IS NULL').run(u.id); // кнопки «Утвердить» в Telegram
      // приглашения, выданные бывшим администратором, больше не действуют
      if (u.role === 'admin' && (upd.status === 'disabled' || (upd.role && upd.role !== 'admin'))) {
        const n = db.prepare('UPDATE invites SET revoked_at = ? WHERE created_by = ? AND used_at IS NULL AND revoked_at IS NULL').run(now(), u.id).changes;
        if (n) audit(request.user.id, 'admin.invites_revoked', u.email, { count: n }, request.clientIp);
      }
      onRevoke();
    }
    audit(request.user.id, 'admin.user_updated', u.email, upd, request.clientIp);
    return { user: auth.publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(u.id)) };
  });

  const publicInvite = (i) => {
    const by = i.created_by ? db.prepare('SELECT name FROM users WHERE id = ?').get(i.created_by) : null;
    return { id: i.id, email: i.email, role: i.role, monthlyBudgetUsd: usdOrNull(i.monthly_budget_micro), createdAt: i.created_at, expiresAt: i.expires_at, usedAt: i.used_at, revokedAt: i.revoked_at, createdBy: by ? by.name : null };
  };

  app.get('/api/admin/invites', { preHandler: pre }, async () => ({
    invites: db.prepare('SELECT * FROM invites ORDER BY created_at DESC LIMIT 200').all().map(publicInvite),
  }));

  app.post('/api/admin/invites', { preHandler: preStep }, async (request, reply) => {
    const { email, role, monthlyBudgetUsd } = request.body || {};
    if (!auth.EMAIL_RE.test(String(email || ''))) return sendError(reply, 400, 'validation', 'Укажите корректный email');
    if (!['admin', 'member', 'viewer'].includes(role)) return sendError(reply, 400, 'validation', 'Выберите роль');
    if (db.prepare('SELECT 1 FROM users WHERE lower(email) = lower(?)').get(String(email).trim())) return sendError(reply, 409, 'conflict', 'Пользователь с этой почтой уже есть');
    let budget = null;
    if (monthlyBudgetUsd !== undefined && monthlyBudgetUsd !== null && monthlyBudgetUsd !== '') {
      const v = Number(monthlyBudgetUsd);
      if (!Number.isFinite(v) || v < 0 || v > 100000) return sendError(reply, 400, 'validation', 'Бюджет — число от 0 до 100000');
      budget = toMicro(v);
    }
    const token = randomToken(32);
    const id = uuid();
    const expires = new Date(Date.now() + 72 * 3600_000).toISOString();
    db.prepare(`INSERT INTO invites(id, token_hash, email, role, monthly_budget_usd, monthly_budget_micro, created_by, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(id, sha256(token), String(email).trim(), role, usdOrNull(budget), budget, request.user.id, now(), expires);
    audit(request.user.id, 'admin.invite_created', String(email).trim(), { role, budgetUsd: usdOrNull(budget) }, request.clientIp);
    return { invite: publicInvite(db.prepare('SELECT * FROM invites WHERE id = ?').get(id)), link: `${config.origin}/#invite=${token}` };
  });

  app.delete('/api/admin/invites/:id', { preHandler: preStep }, async (request, reply) => {
    const i = db.prepare('SELECT * FROM invites WHERE id = ?').get(request.params.id);
    if (!i) return sendError(reply, 404, 'not_found', 'Приглашение не найдено');
    db.prepare('UPDATE invites SET revoked_at = ? WHERE id = ?').run(now(), i.id);
    audit(request.user.id, 'admin.invite_revoked', i.email, {}, request.clientIp);
    return { ok: true };
  });

  app.get('/api/admin/usage', { preHandler: pre }, async (request) => {
    const month = /^\d{4}-\d{2}$/.test(request.query.month || '') ? request.query.month : monthKey();
    const total = db.prepare('SELECT COALESCE(SUM(cost_micro),0) s FROM usage WHERE month = ?').get(month).s;
    const byUser = db.prepare(`SELECT u.id userId, u.name, COALESCE(SUM(g.cost_micro),0) costMicro, COUNT(DISTINCT g.run_id) runs
      FROM usage g JOIN users u ON u.id = g.user_id WHERE g.month = ? GROUP BY u.id ORDER BY costMicro DESC`).all(month);
    const byModel = db.prepare(`SELECT model, SUM(cost_micro) costMicro, SUM(tokens_in) tokensIn, SUM(tokens_out) tokensOut
      FROM usage WHERE month = ? GROUP BY model ORDER BY costMicro DESC`).all(month);
    const months = db.prepare('SELECT DISTINCT month FROM usage ORDER BY month DESC LIMIT 24').all().map((r) => r.month);
    const usd = ({ costMicro, ...r }) => ({ ...r, costUsd: fromMicro(costMicro) });
    return {
      month, months, totalUsd: fromMicro(total),
      byUser: byUser.map(usd),
      byModel: byModel.map(usd),
      globalMonthlyBudgetUsd: usdOrNull(settingMicro('globalMonthlyBudgetMicro', null)),
    };
  });

  app.get('/api/admin/audit', { preHandler: pre }, async (request) => {
    const limit = Math.min(Math.max(Number(request.query.limit) || 100, 1), 500);
    const before = Number(request.query.before) || Number.MAX_SAFE_INTEGER;
    const rows = db.prepare(`SELECT a.*, u.name user_name, u.email user_email FROM audit a LEFT JOIN users u ON u.id = a.user_id
      WHERE a.id < ? ORDER BY a.id DESC LIMIT ?`).all(before, limit);
    return {
      items: rows.map((r) => ({
        id: r.id, ts: r.ts, user: r.user_id ? { id: r.user_id, name: r.user_name, email: r.user_email } : null,
        action: r.action, target: r.target, ip: r.ip, details: r.details ? JSON.parse(r.details) : null,
      })),
    };
  });

  app.get('/api/admin/skills', { preHandler: pre }, async () => ({ skills: skills.list(), bundle: { source: skills.bundleSource(), sha256: skills.bundleHash() } }));

  app.get('/api/admin/skills/:agent', { preHandler: pre }, async (request, reply) => {
    if (!Object.prototype.hasOwnProperty.call(byId, request.params.agent)) return sendError(reply, 404, 'not_found', 'Агент не найден');
    const s = skills.get(request.params.agent);
    return { agent: request.params.agent, content: s.content, source: s.source, version: s.version };
  });

  app.put('/api/admin/skills/:agent', { preHandler: preStep, bodyLimit: 1024 * 1024 }, async (request, reply) => {
    if (!Object.prototype.hasOwnProperty.call(byId, request.params.agent)) return sendError(reply, 404, 'not_found', 'Агент не найден');
    const content = String((request.body || {}).content || '');
    if (content.trim().length < 20) return sendError(reply, 400, 'validation', 'Скилл слишком короткий');
    if (content.length > 400_000) return sendError(reply, 400, 'validation', 'Скилл длиннее 400 000 символов');
    const version = skills.put(request.params.agent, content, request.user.id);
    audit(request.user.id, 'admin.skill_updated', request.params.agent, { version, bytes: content.length }, request.clientIp);
    return { ok: true, version };
  });

  app.get('/api/admin/settings', { preHandler: pre }, async () => {
    const sp = getPolicy(db);
    return {
      globalMonthlyBudgetUsd: usdOrNull(settingMicro('globalMonthlyBudgetMicro', null)),
      defaultUserBudgetUsd: fromMicro(settingMicro('defaultUserBudgetMicro', config.limits.defaultUserBudgetUsd * MICRO)),
      screenshotsEnabled: sp.enabled,
      screenshotsRequireOcr: sp.requireOcr,
    };
  });

  app.put('/api/admin/settings', { preHandler: preStep }, async (request, reply) => {
    const b = request.body || {};
    const num = (v) => (v === null || v === '' || v === undefined ? null : Number(v));
    const g = num(b.globalMonthlyBudgetUsd);
    const d = num(b.defaultUserBudgetUsd);
    if (g !== null && (!Number.isFinite(g) || g < 0 || g > 10 * 100000)) return sendError(reply, 400, 'validation', 'Общий бюджет — неотрицательное число или пусто');
    if (d === null || !Number.isFinite(d) || d < 0 || d * MICRO > MAX_BUDGET_MICRO) return sendError(reply, 400, 'validation', 'Бюджет по умолчанию — число от 0 до 100000');
    const gm = g === null ? null : toMicro(g);
    const dm = toMicro(d);
    for (const k of ['screenshotsEnabled', 'screenshotsRequireOcr']) {
      if (b[k] !== undefined && typeof b[k] !== 'boolean') return sendError(reply, 400, 'validation', 'Настройки скриншотов — да или нет');
    }
    const cur = getPolicy(db);
    const sp = { enabled: b.screenshotsEnabled ?? cur.enabled, requireOcr: b.screenshotsRequireOcr ?? cur.requireOcr };
    setSetting(db, 'globalMonthlyBudgetMicro', gm);
    setSetting(db, 'defaultUserBudgetMicro', dm);
    setSetting(db, 'screenshotsPolicy', sp);
    audit(request.user.id, 'admin.settings_updated', null, { globalMonthlyBudgetUsd: usdOrNull(gm), defaultUserBudgetUsd: fromMicro(dm), screenshots: sp }, request.clientIp);
    return { globalMonthlyBudgetUsd: usdOrNull(gm), defaultUserBudgetUsd: fromMicro(dm), screenshotsEnabled: sp.enabled, screenshotsRequireOcr: sp.requireOcr };
  });
}

module.exports = { adminRoutes };
