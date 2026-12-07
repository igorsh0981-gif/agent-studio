'use strict';
const path = require('path');

const env = process.env;
const isProd = env.NODE_ENV === 'production' || !!env.RAILWAY_ENVIRONMENT;
const publicDomain = env.RAILWAY_PUBLIC_DOMAIN || '';
const port = Number(env.PORT) || 3000;
const origin = env.ORIGIN || (publicDomain ? `https://${publicDomain}` : `http://localhost:${port}`);

module.exports = {
  isProd,
  // Railway edge задаёт X-Real-IP с адресом клиента; X-Forwarded-For клиент может подделать — ему не доверяем
  trustRealIp: !!env.RAILWAY_ENVIRONMENT || env.TRUST_X_REAL_IP === '1',
  port,
  origin,
  rpId: env.RP_ID || (publicDomain || 'localhost'),
  rpName: 'Agent Studio',
  dataDir: env.DATA_DIR || (env.RAILWAY_VOLUME_MOUNT_PATH || path.join(__dirname, '..', 'data')),
  anthropic: {
    // ключ, вставленный в Railway с пробелами, переводом строки или в кавычках, Anthropic не примет (401)
    apiKey: String(env.ANTHROPIC_API_KEY || '').trim().replace(/^(["'])(.*)\1$/, '$2').trim(),
    baseUrl: (env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').replace(/\/$/, ''),
    version: '2023-06-01',
  },
  models: {
    opus: env.MODEL_OPUS || 'claude-opus-5-5',
    sonnet: env.MODEL_SONNET || 'claude-sonnet-5-5',
    haiku: env.MODEL_HAIKU || 'claude-haiku-5-5',
  },
  // $ за 1 млн токенов: вход / выход. Кэш: чтение 0.1×, запись 1.25× от входа.
  prices: {
    opus: { in: 4, out: 20 },
    sonnet: { in: 2, out: 10 },
    haiku: { in: 1, out: 5 },
  },
  setupToken: env.SETUP_TOKEN || '',
  skillsKey: env.SKILLS_KEY || '',
  telegram: {
    botToken: env.TELEGRAM_BOT_TOKEN || '',
    // Секрет вебхука можно не задавать: он выводится из токена бота (без токена его не вычислить)
    webhookSecret: env.TELEGRAM_WEBHOOK_SECRET || (env.TELEGRAM_BOT_TOKEN
      ? require('crypto').createHmac('sha256', env.TELEGRAM_BOT_TOKEN).update('agent-studio/webhook').digest('hex').slice(0, 48)
      : ''),
  },
  legacySessionsFile: env.LEGACY_SESSIONS_FILE || env.SESSIONS_FILE || '',
  session: {
    idleMs: 12 * 3600 * 1000,
    absoluteMs: 7 * 24 * 3600 * 1000,
    stepupMs: 5 * 60 * 1000,
  },
  limits: {
    maxConcurrentSteps: 4,
    maxTaskChars: 20000,
    maxUpstreamChars: 60000,
    defaultUserBudgetUsd: 50,
    maxActiveRunsPerUser: Number(env.MAX_ACTIVE_RUNS_PER_USER || 3),
    maxActiveRunsTotal: Number(env.MAX_ACTIVE_RUNS_TOTAL || 12),
    maxSsePerUser: 8,
    maxSseTotal: 300,
  },
};
