'use strict';
const crypto = require('crypto');

const now = () => new Date().toISOString();
const uuid = () => crypto.randomUUID();
const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function sendError(reply, status, code, message) {
  return reply.code(status).send({ error: { code, message } });
}

const json = (v, fallback = null) => {
  if (v === null || v === undefined || v === '') return fallback;
  try { return JSON.parse(v); } catch { return fallback; }
};

const monthKey = (d = new Date()) => d.toISOString().slice(0, 7);

const round6 = (n) => Math.round(n * 1e6) / 1e6;
// Деньги храним и считаем в целых микродолларах (1 USD = 1 000 000). Округление — HALF_UP (только неотрицательные).
const MICRO = 1_000_000;
const toMicro = (usd) => {
  const n = Number(usd);
  if (!Number.isFinite(n) || n < 0) throw new HttpError(400, 'validation', 'Сумма должна быть неотрицательным числом');
  return Math.floor(n * MICRO + 0.5);
};
const fromMicro = (m) => Number(m || 0) / MICRO; // только для ответа API и текста

const IP_RE = /^(?:\d{1,3}(?:\.\d{1,3}){3}|[0-9a-fA-F:.]{2,45})$/;
/** Адрес клиента: X-Real-IP от прокси Railway (если включено доверие), иначе адрес сокета. */
function clientIp(request) {
  const cfg = require('./config');
  if (cfg.trustRealIp) {
    const h = request.headers['x-real-ip'];
    if (typeof h === 'string' && IP_RE.test(h.trim())) return h.trim();
  }
  return (request.raw && request.raw.socket && request.raw.socket.remoteAddress) || request.socket?.remoteAddress || '0.0.0.0';
}

module.exports = { now, uuid, sha256, randomToken, safeEqual, HttpError, sendError, json, monthKey, round6, clientIp, MICRO, toMicro, fromMicro };
