'use strict';
// Упаковка скиллов агентов в зашифрованный бандл.
//
// Основной способ — запечатанный бандл для конкретного сервера (ключ не покидает сервер):
//   node scripts/pack-skills.js <папка со скиллами> --recipient <открытый ключ сервера> [--recipient <ещё один>]
//   Открытый ключ сервер печатает в лог при старте: «skills recipient key (public)».
//   Результат: skills/sealed/<kid>.json — по файлу на каждый сервер.
//
// Прежний способ — симметричный бандл skills/skills.enc:
//   SKILLS_KEY=<base64 32 байта> node scripts/pack-skills.js <папка со скиллами> [файл бандла]
//
// В папке ожидаются подпапки с SKILL.md (см. MAP). Агенту можно собрать несколько скиллов —
// они склеиваются по порядку, без frontmatter.
const fs = require('fs');
const path = require('path');
const { encryptBundle, sealBundle, stripFrontmatter } = require('../server/skills');

const MAP = {
  jarvis: ['jarvis-orchestrator', 'nbu-pm-assistant'], ba: ['ba-analyst'], sa: ['sa-analyst'],
  arch: ['solution-architect'], dev: ['dev-spec-skillmd'], qa: ['qa-engineer'], ui: ['design-direction'],
  cr: ['cr-code-reviewer'], doc: ['nbu-protocol'],
};

const args = process.argv.slice(2);
const recipients = [];
const positional = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--recipient') recipients.push(args[++i]);
  else positional.push(args[i]);
}
const [src, outArg] = positional;
const key = process.env.SKILLS_KEY;
const keyOk = key && Buffer.from(key, 'base64').length === 32;
if (!src || (!recipients.length && !keyOk) || recipients.some((r) => !r)) {
  console.error('Нужны: путь к папке со скиллами и --recipient <открытый ключ сервера> (или SKILLS_KEY: base64, 32 байта)');
  process.exit(1);
}

const out = {};
for (const [agent, skills] of Object.entries(MAP)) {
  const parts = [];
  for (const skill of skills) {
    const file = path.join(src, skill, 'SKILL.md');
    if (!fs.existsSync(file)) { console.warn(`нет ${file}`); continue; }
    parts.push(stripFrontmatter(fs.readFileSync(file, 'utf8')));
  }
  if (parts.length) out[agent] = parts.join('\n\n---\n\n');
  else console.warn(`агент ${agent} будет со встроенной инструкцией`);
}

const skillsDir = path.join(__dirname, '..', 'skills');
for (const r of recipients) {
  const sealed = sealBundle(out, r);
  const dir = outArg ? path.resolve(outArg) : path.join(skillsDir, 'sealed');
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
