'use strict';
// Упаковка скиллов агентов в зашифрованный бандл.
//
// Основной способ — запечатанный бандл для конкретного сервера (ключ не покидает сервер):
//   node scripts/pack-skills.js <папка со скиллами> --sign-key <ключ Ed25519> --recipient <открытый ключ сервера> [--recipient …] [--out-dir <папка>]
//   Открытый ключ сервер печатает в лог при старте (строка «skills bundle», поле publicKey).
//   Ключ подписи: scripts/skills-signer.js; его открытая часть должна быть в server/skill-signers.js.
//   Результат: skills/sealed/<kid>.json — по файлу на каждый сервер.
//
// Прежний способ — симметричный бандл skills/skills.enc:
//   SKILLS_KEY=<base64 32 байта> node scripts/pack-skills.js <папка со скиллами> [файл бандла]
//
// В папке ожидаются подпапки с SKILL.md (см. MAP). Агенту можно собрать несколько скиллов —
// они склеиваются по порядку, без frontmatter. Не хватает скилла — ошибка (или --allow-partial).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { encryptBundle, sealBundle, stripFrontmatter } = require('../server/skills');

const MAP = {
  jarvis: ['jarvis-orchestrator', 'nbu-pm-assistant'], ba: ['ba-analyst'], sa: ['sa-analyst'],
  arch: ['solution-architect'], dev: ['dev-spec-skillmd'], qa: ['qa-engineer'], ui: ['design-direction'],
  cr: ['cr-code-reviewer'], doc: ['nbu-protocol'],
};

const args = process.argv.slice(2);
const recipients = [];
const positional = [];
let signKeyFile = null;
let outDir = null;
let allowPartial = false;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--recipient') recipients.push(args[++i]);
  else if (args[i] === '--sign-key') signKeyFile = args[++i];
  else if (args[i] === '--out-dir') outDir = args[++i];
  else if (args[i] === '--allow-partial') allowPartial = true;
  else positional.push(args[i]);
}
const [src, outArg] = positional;
const key = process.env.SKILLS_KEY;
const keyOk = key && Buffer.from(key, 'base64').length === 32;
if (!src || (!recipients.length && !keyOk) || recipients.some((r) => !r) || (recipients.length && !signKeyFile)) {
  console.error('Нужны: путь к папке со скиллами и --recipient <открытый ключ сервера> с --sign-key <ключ подписи> (или SKILLS_KEY: base64, 32 байта)');
  process.exit(1);
}
const missing = [];

const out = {};
for (const [agent, skills] of Object.entries(MAP)) {
  const parts = [];
  for (const skill of skills) {
    const file = path.join(src, skill, 'SKILL.md');
    if (!fs.existsSync(file)) { missing.push(file); continue; }
    parts.push(stripFrontmatter(fs.readFileSync(file, 'utf8')));
  }
  if (parts.length) out[agent] = parts.join('\n\n---\n\n');
}
if (missing.length) {
  console.error(`Нет скиллов:\n${missing.join('\n')}`);
  if (!allowPartial || !Object.keys(out).length) process.exit(1);
  console.warn('--allow-partial: агенты без скилла возьмут прежний бандл или встроенную инструкцию');
}

const skillsDir = path.join(__dirname, '..', 'skills');
if (recipients.length && outArg) { console.error('С --recipient путь вывода задаётся через --out-dir <папка>'); process.exit(1); }
const signKey = signKeyFile ? crypto.createPrivateKey(fs.readFileSync(signKeyFile)) : null;
for (const r of recipients) {
  const sealed = sealBundle(out, r, signKey);
  const dir = outDir ? path.resolve(outDir) : path.join(skillsDir, 'sealed');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${sealed.kid}.json`);
  fs.writeFileSync(file, JSON.stringify(sealed) + '\n');
  console.log(`Запечатано скиллов: ${Object.keys(out).length} → ${file}`);
}
if (!recipients.length) {
  const target = outArg ? path.resolve(outArg) : path.join(skillsDir, 'skills.enc');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, encryptBundle(out, key) + '\n');
  console.log(`Упаковано скиллов: ${Object.keys(out).length} → ${target}`);
}
