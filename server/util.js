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

module.exports = { now, uuid, sha256, randomToken, safeEqual, HttpError, sendError, json, monthKey, round6 };
