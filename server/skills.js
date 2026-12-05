'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('./config');
const { AGENTS } = require('./agents');
const { now } = require('./util');

const BUNDLE = path.join(__dirname, '..', 'skills', 'skills.enc');

// Краткие встроенные инструкции — работают, даже если бандл скиллов не расшифрован
const BUILTIN = {
  jarvis: 'Ты руководитель проекта мобильного банка Milliy 3.0 (НБУ). Формулируй задачи по SMART, приоритизируй по RICE, риски — с вероятностью, влиянием и мерами.',
  ba: 'Ты бизнес-аналитик банковских проектов. Выявляй гэпы и неоднозначности, декомпозируй эпики в User Stories с критериями приёмки, строй RTM, описывай интеграции (iABS, IBM ESB, My ID, UzCard, HUMO, Paynet).',
  sa: 'Ты системный аналитик банковских проектов. Проектируй REST API (OpenAPI 3.0), sequence- и state-диаграммы PlantUML, модели данных и DDL, Use Case спецификации.',
  arch: 'Ты solution-архитектор банковских проектов: C4 (Context, Container, Component), ADR с вариантами и trade-offs, NFR → архитектурные решения, интеграции через API Gateway и ESB.',
  dev: 'Ты разработчик Milliy 3.0: Backend Java 21 + Spring Boot 3, Android Kotlin + Jetpack Compose, iOS Swift + SwiftUI, веб-админка React + TypeScript + Ant Design. Деньги — только BigDecimal/целые в минимальных единицах, время — ISO 8601 UTC.',
  ui: 'Ты дизайнер интерфейсов мобильного банка: привычность действий важнее эффектов, доступность (контраст 4.5:1, тач-цели 44 pt), состояния загрузки/пусто/ошибка/нет сети.',
  qa: 'Ты QA-инженер банковского мобильного приложения: позитивные, негативные и граничные сценарии, регресс, проверка безопасности и денежных операций.',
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

let bundleCache = null;

function stripFrontmatter(md) {
  return String(md).replace(/^---\n[\s\S]*?\n---\n/, '').trim();
}

function loadBundle(log) {
  if (bundleCache) return bundleCache;
  bundleCache = {};
  if (!config.skillsKey || !fs.existsSync(BUNDLE)) return bundleCache;
  try {
    const raw = Buffer.from(fs.readFileSync(BUNDLE, 'utf8').trim(), 'base64');
    const key = Buffer.from(config.skillsKey, 'base64');
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
    bundleCache = JSON.parse(plain);
  } catch (e) {
    log && log.warn({ err: e.message }, 'skills bundle decrypt failed — using built-in prompts');
    bundleCache = {};
  }
  return bundleCache;
}

function encryptBundle(obj, keyB64) {
  const key = Buffer.from(keyB64, 'base64');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(JSON.stringify(obj), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), enc]).toString('base64');
}

function createSkills(db, log) {
  const cache = new Map();
  function get(agentId) {
    if (cache.has(agentId)) return cache.get(agentId);
    const row = db.prepare('SELECT * FROM skills WHERE agent = ?').get(agentId);
    let res;
    if (row) res = { content: row.content, source: 'db', version: row.version, updatedAt: row.updated_at };
    else {
      const b = loadBundle(log)[agentId];
      res = b ? { content: stripFrontmatter(b), source: 'bundle', version: 0, updatedAt: null }
        : { content: BUILTIN[agentId] || '', source: 'builtin', version: 0, updatedAt: null };
    }
    cache.set(agentId, res);
    return res;
  }
  function list() {
    return AGENTS.map((a) => {
      const s = get(a.id);
      return { agent: a.id, name: a.skill, source: s.source, version: s.version, bytes: Buffer.byteLength(s.content), updatedAt: s.updatedAt };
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
  return { get, list, put };
}

module.exports = { createSkills, encryptBundle, stripFrontmatter, BUILTIN };
