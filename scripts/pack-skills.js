'use strict';
// Упаковка скиллов агентов в зашифрованный бандл skills/skills.enc (AES-256-GCM).
// Использование: SKILLS_KEY=<base64 32 байта> node scripts/pack-skills.js <папка со скиллами>
// В папке ожидаются подпапки с SKILL.md: nbu-pm-assistant, ba-analyst, sa-analyst, solution-architect,
// dev-spec-skillmd, design-direction, cr-code-reviewer. Ключ генерируется: node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
const fs = require('fs');
const path = require('path');
const { encryptBundle } = require('../server/skills');

const MAP = {
  jarvis: 'nbu-pm-assistant', ba: 'ba-analyst', sa: 'sa-analyst', arch: 'solution-architect',
  dev: 'dev-spec-skillmd', qa: 'dev-spec-skillmd', ui: 'design-direction', cr: 'cr-code-reviewer',
};

const src = process.argv[2];
const key = process.env.SKILLS_KEY;
if (!src || !key) { console.error('Нужны: путь к папке со скиллами и SKILLS_KEY'); process.exit(1); }
const out = {};
for (const [agent, skill] of Object.entries(MAP)) {
  const file = path.join(src, skill, 'SKILL.md');
  if (!fs.existsSync(file)) { console.warn(`нет ${file} — агент ${agent} будет со встроенной инструкцией`); continue; }
  out[agent] = fs.readFileSync(file, 'utf8');
}
const target = path.join(__dirname, '..', 'skills', 'skills.enc');
fs.mkdirSync(path.dirname(target), { recursive: true });
fs.writeFileSync(target, encryptBundle(out, key) + '\n');
console.log(`Упаковано скиллов: ${Object.keys(out).length} → ${target}`);
