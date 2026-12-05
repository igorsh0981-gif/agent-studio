'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('./config');
const { AGENTS } = require('./agents');
const { now } = require('./util');
const { getSetting, setSetting } = require('./db');

const BUNDLE = path.join(__dirname, '..', 'skills', 'skills.enc');

// Краткие встроенные инструкции — работают, даже если бандл скиллов не расшифрован
const BUILTIN = {
  jarvis: 'Ты руководитель проекта мобильного банка Milliy 3.0 (НБУ). Формулируй задачи по SMART, приоритизируй по RICE, риски — с вероятностью, влиянием и мерами.',
  ba: 'Ты бизнес-аналитик банковских проектов. Выявляй гэпы и неоднозначности, декомпозируй эпики в User Stories с критериями приёмки, строй RTM, описывай интеграции (iABS, IBM ESB, My ID, UzCard, HUMO, Paynet).',
  sa: 'Ты системный аналитик банковских проектов. Проектируй REST API (OpenAPI 3.1), sequence- и state-диаграммы PlantUML, модели данных и DDL, Use Case спецификации.',
  arch: 'Ты solution-архитектор банковских проектов: C4 (Context, Container, Component), ADR с вариантами и trade-offs, NFR → архитектурные решения, интеграции через API Gateway и ESB.',
  dev: 'Ты разработчик Milliy 3.0: Backend Java 21/25 LTS + Spring Boot (версия — по утверждённому стеку банка), Android Kotlin + Jetpack Compose, iOS Swift + SwiftUI, веб-админка React + TypeScript + Ant Design. Деньги — только BigDecimal/целые в минимальных единицах, время — ISO 8601 UTC.',
  ui: 'Ты дизайнер интерфейсов мобильного банка: привычность действий важнее эффектов, доступность (контраст 4.5:1, тач-цели 44 pt), состояния загрузки/пусто/ошибка/нет сети.',
  qa: 'Ты QA-инженер банковского мобильного приложения: тест-кейсы с привязкой к критериям приёмки, техники тест-дизайна (классы эквивалентности, граничные значения, таблицы решений, переходы состояний), негативные сценарии денежных операций (двойное списание, таймауты, частичные отказы), безопасность по OWASP MASVS 2.1 и API Security Top 10:2023, чек-лист релиза с вердиктом.',
  cr: 'Ты старший ревьюер банковского кода: безопасность, корректность, ошибки, конкурентность, регуляторика. Каждое замечание — с уровнем критичности, местоположением, доказательством и нарушенным стандартом.',
  doc: [
    'Ты готовишь протокол согласования фичи мобильного приложения Milliy 3.0 по шаблону НБУ (альбомный A4).',
    'Структура: 1) титульный лист — название фичи, проект «Milliy 3.0», версия релиза, дата, статус;',
    '2) общие сведения — цель, область применения, участники;',
    '3) описание бизнес-процесса по шагам (нумерованные шаги с исполнителем);',
    '4) интеграции с платёжными системами и смежными системами — только относящиеся к фиче (UzCard/SvGate/BoGate, HUMO, Visa/Mastercard, iABS через ESB);',
    '5) sequence-диаграмма в блоке ```plantuml;',
    '6) требования и ограничения, открытые вопросы;',
    '7) лист согласования — таблица: Роль | ФИО | Подпись | Дата (Владелец продукта, Руководитель проекта, Архитектор, Информационная безопасность, Разработка, QA; ФИО, подписи и даты — пустые).',
  ].join('\n'),
};

const SEALED_DIR = path.join(__dirname, '..', 'skills', 'sealed');
const SEAL_INFO = Buffer.from('agent-studio/skills-sealed/v1');

function stripFrontmatter(md) {
  return String(md).replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '').trim();
}

// ── Симметричный бандл (skills.enc + SKILLS_KEY) — прежняя схема, остаётся запасной ──
function loadSymmetric(log) {
  if (!config.skillsKey || !fs.existsSync(BUNDLE)) return null;
  try {
    const raw = Buffer.from(fs.readFileSync(BUNDLE, 'utf8').trim(), 'base64');
    const key = Buffer.from(config.skillsKey, 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12), { authTagLength: 16 });
    decipher.setAuthTag(raw.subarray(12, 28));
    const plain = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
    return JSON.parse(plain);
  } catch (e) {
    log && log.warn({ err: e.message }, 'skills bundle decrypt failed — using built-in prompts');
    return null;
  }
}

function encryptBundle(obj, keyB64) {
  const key = Buffer.from(keyB64, 'base64');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(JSON.stringify(obj), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), enc]).toString('base64');
}

// ── Запечатанный бандл: шифруется открытым ключом сервера (X25519 + HKDF + AES-256-GCM) ──
// Закрытый ключ создаётся сервером на его томе и никогда его не покидает; открытый ключ
// печатается в лог при старте. Упаковка: node scripts/pack-skills.js <папка> --recipient <открытый ключ>.
const kidOf = (pubDer) => crypto.createHash('sha256').update(pubDer).digest('hex').slice(0, 16);
const sealKey = (shared, epkDer, rpubDer) => Buffer.from(crypto.hkdfSync('sha256', shared, Buffer.concat([epkDer, rpubDer]), SEAL_INFO, 32));
const spki = (der) => crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });

function recipient(dataDir, log) {
  const file = path.join(dataDir, 'skills-recipient.pem');
  if (!fs.existsSync(file)) {
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    const pk = crypto.generateKeyPairSync('x25519').privateKey;
    fs.writeFileSync(tmp, pk.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' });
    try {
      fs.linkSync(tmp, file); // атомарно: второй процесс получит EEXIST и прочитает готовый файл
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }
  const mode = fs.statSync(file).mode & 0o777;
  if (mode & 0o077) log && log.warn({ mode: mode.toString(8) }, 'skills recipient key file is readable by others — chmod 600');
  const privateKey = crypto.createPrivateKey(fs.readFileSync(file));
  if (privateKey.asymmetricKeyType !== 'x25519') throw new Error('skills-recipient.pem: нужен ключ X25519');
  const pubDer = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
  return { privateKey, publicKey: pubDer.toString('base64'), kid: kidOf(pubDer) };
}

// Подпись бандла (Ed25519): без неё любой, у кого есть открытый ключ сервера, смог бы
// подложить свои инструкции агентам. Проверочные ключи упаковщиков закреплены в коде
// (server/skill-signers.js) — их смена видна в обычном ревью кода, в отличие от бинарного бандла.
// ts — время упаковки: сервер не принимает бандл старше уже принятого (защита от отката)
const signedPart = (b) => Buffer.from(JSON.stringify([b.v, b.kid, b.epk, b.iv, b.tag, b.ct, b.ts]));

function sealBundle(obj, recipientPublicKeyB64, signerPrivateKey) {
  const rpubDer = Buffer.from(String(recipientPublicKeyB64).trim(), 'base64');
  const rpub = spki(rpubDer);
  if (rpub.asymmetricKeyType !== 'x25519') throw new Error('нужен открытый ключ X25519');
  if (!signerPrivateKey || signerPrivateKey.asymmetricKeyType !== 'ed25519') throw new Error('нужен ключ подписи Ed25519');
  const eph = crypto.generateKeyPairSync('x25519');
  const epkDer = eph.publicKey.export({ type: 'spki', format: 'der' });
  const key = sealKey(crypto.diffieHellman({ privateKey: eph.privateKey, publicKey: rpub }), epkDer, rpubDer);
  const kid = kidOf(rpubDer);
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(`v1:${kid}`));
  const ct = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  const b = { v: 1, kid, epk: epkDer.toString('base64'), iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), ct: ct.toString('base64'), ts: Date.now() };
  const signerDer = crypto.createPublicKey(signerPrivateKey).export({ type: 'spki', format: 'der' });
  return { ...b, signer: signerDer.toString('base64'), sig: crypto.sign(null, signedPart(b), signerPrivateKey).toString('base64') };
}

function openSealed(sealed, rec, signers = require('./skill-signers').SIGNERS) {
  if (!sealed || sealed.v !== 1 || sealed.kid !== rec.kid) throw new Error('бандл запечатан для другого ключа');
  if (!sealed.signer || !signers.includes(sealed.signer)) throw new Error('бандл подписан незакреплённым ключом');
  if (!Number.isSafeInteger(sealed.ts) || sealed.ts <= 0) throw new Error('у бандла нет времени упаковки');
  if (!crypto.verify(null, signedPart(sealed), spki(Buffer.from(sealed.signer, 'base64')), Buffer.from(String(sealed.sig || ''), 'base64'))) {
    throw new Error('подпись бандла неверна');
  }
  const epkDer = Buffer.from(sealed.epk, 'base64');
  const rpubDer = Buffer.from(rec.publicKey, 'base64');
  const key = sealKey(crypto.diffieHellman({ privateKey: rec.privateKey, publicKey: spki(epkDer) }), epkDer, rpubDer);
  const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(sealed.iv, 'base64'), { authTagLength: 16 });
  d.setAAD(Buffer.from(`v1:${sealed.kid}`));
  d.setAuthTag(Buffer.from(sealed.tag, 'base64'));
  return { skills: JSON.parse(Buffer.concat([d.update(Buffer.from(sealed.ct, 'base64')), d.final()]).toString('utf8')), ts: sealed.ts };
}

function loadSealed(rec, log, dir = SEALED_DIR, signers) {
  if (!rec || !/^[0-9a-f]{16}$/.test(rec.kid)) return null;
  const file = path.join(dir, `${rec.kid}.json`);
  if (!fs.existsSync(file)) return null;
  try {
    return openSealed(JSON.parse(fs.readFileSync(file, 'utf8')), rec, signers);
  } catch (e) {
    log && log.warn({ err: e.message, kid: rec.kid }, 'sealed skills bundle open failed');
    return null;
  }
}

function createSkills(db, log, opts = {}) {
  const cache = new Map();
  let rec = null;
  if (opts.dataDir) {
    try {
      rec = recipient(opts.dataDir, log);
    } catch (e) {
      log && log.warn({ err: e.message }, 'skills recipient key unavailable');
    }
  }
  let bundle = null;
  let bundleSource = 'none';
  let bundleHash = null;
  const agentSource = {};
  function loadBundle() {
    if (bundle) return bundle;
    let sealed = loadSealed(rec, log, opts.sealedDir, opts.signers);
    if (sealed) {
      const seen = getSetting(db, 'skills_sealed_ts', 0);
      if (sealed.ts < seen) {
        log && log.warn({ ts: sealed.ts, accepted: seen }, 'sealed skills bundle is older than the accepted one — ignored');
        sealed = null;
      } else if (Object.keys(sealed.skills).length) setSetting(db, 'skills_sealed_ts', sealed.ts);
    }
    const sym = loadSymmetric(log) || {};
    for (const k of Object.keys(sym)) agentSource[k] = 'symmetric';
    if (sealed && Object.keys(sealed.skills).length) {
      for (const k of Object.keys(sealed.skills)) agentSource[k] = 'sealed';
      bundle = { ...sym, ...sealed.skills }; // агент, которого нет в запечатанном бандле, берётся из прежнего
      bundleSource = 'sealed';
    } else {
      bundle = sym;
      bundleSource = Object.keys(sym).length ? 'symmetric' : 'none';
    }
    bundleHash = crypto.createHash('sha256').update(JSON.stringify(Object.entries(bundle).sort())).digest('hex').slice(0, 16);
    const info = { source: bundleSource, agents: Object.keys(bundle).length, sha256: bundleHash };
    if (rec) { info.kid = rec.kid; info.publicKey = rec.publicKey; }
    // открытый ключ сервера нужен для упаковки; если бандла для него нет — пишем заметнее
    // ключ и хеш — и в тексте сообщения: часть просмотрщиков логов показывает только его
    const tail = `source=${bundleSource} agents=${info.agents} sha256=${bundleHash}${rec ? ` kid=${rec.kid} publicKey=${rec.publicKey}` : ''}`;
    if (bundleSource === 'sealed') log && log.info(info, `skills bundle ${tail}`);
    else log && log.warn(info, `skills bundle: no sealed bundle for this server key ${tail}`);
    return bundle;
  }
  function get(agentId) {
    if (cache.has(agentId)) return cache.get(agentId);
    const row = db.prepare('SELECT * FROM skills WHERE agent = ?').get(agentId);
    let res;
    if (row) res = { content: row.content, source: 'db', version: row.version, updatedAt: row.updated_at };
    else {
      const b = loadBundle()[agentId];
      res = b ? { content: stripFrontmatter(b), source: 'bundle', bundle: agentSource[agentId], version: 0, updatedAt: null }
        : { content: BUILTIN[agentId] || '', source: 'builtin', version: 0, updatedAt: null };
    }
    cache.set(agentId, res);
    return res;
  }
  function list() {
    return AGENTS.map((a) => {
      const s = get(a.id);
      return { agent: a.id, name: a.skill, source: s.source, bundle: s.bundle || null, version: s.version, bytes: Buffer.byteLength(s.content), updatedAt: s.updatedAt };
    });
  }
  function put(agentId, content, userId) {
    const cur = db.prepare('SELECT version FROM skills WHERE agent = ?').get(agentId);
    const version = (cur ? cur.version : 0) + 1;
    db.prepare(`INSERT INTO skills(agent, content, version, updated_at, updated_by) VALUES (?,?,?,?,?)
      ON CONFLICT(agent) DO UPDATE SET content = excluded.content, version = excluded.version, updated_at = excluded.updated_at, updated_by = excluded.updated_by`)
      .run(agentId, content, version, now(), userId);
    cache.delete(agentId);
    return version;
  }
  loadBundle(); // при старте: в логе видно, откуда взяты скиллы
  return { get, list, put, recipient: () => rec && { kid: rec.kid, publicKey: rec.publicKey }, bundleSource: () => (loadBundle(), bundleSource), bundleHash: () => (loadBundle(), bundleHash) };
}

module.exports = { createSkills, encryptBundle, sealBundle, openSealed, recipient, stripFrontmatter, BUILTIN };
