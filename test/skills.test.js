'use strict';
// Скиллы агентов: каталог, общие нормы, упаковка составных скиллов в бандл
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { byId } = require('../server/agents');
const { PIPELINE_RULES, NORMS } = require('../server/norms');
const llm = require('../server/llm');
const { createSkills, sealBundle, openSealed, recipient } = require('../server/skills');
const dbm = require('../server/db');

function decrypt(file, keyB64) {
  const raw = Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', Buffer.from(keyB64, 'base64'), raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  return JSON.parse(Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8'));
}

describe('каталог агентов', () => {
  test('у QA и DOC свои скиллы, JARVIS — оркестратор, DOC на sonnet, лимит SA 20k', () => {
    assert.equal(byId.qa.skill, 'qa-engineer');
    assert.equal(byId.doc.skill, 'nbu-protocol');
    assert.equal(byId.doc.tier, 'sonnet');
    assert.equal(byId.jarvis.skill, 'jarvis-orchestrator');
    assert.equal(byId.sa.maxTokens, 20000);
    assert.match(byId.sa.extra, /OpenAPI 3\.1/);
    assert.doesNotMatch(byId.ui.extra, /Google Fonts/);
  });
});

describe('нормы', () => {
  test('действующие редакции перечислены', () => {
    for (const re of [/OWASP Top 10:2025/, /ASVS 5\.0/, /MASVS 2\.1/, /API Security Top 10:2023/, /PCI DSS v4\.0\.1/, /OpenAPI 3\.1/, /WCAG 2\.2/, /№ 1125 от 26\.03\.2026/]) {
      assert.match(NORMS, re);
    }
    assert.match(PIPELINE_RULES, /\/cr export/);
  });

  test('маскирование не портит правила и нормы', () => {
    assert.equal(llm.serverMask(`${PIPELINE_RULES}\n${NORMS}`).count, 0);
  });
});

describe('упаковка скиллов', () => {
  test('составной скилл склеивается по порядку без frontmatter, отсутствующие пропускаются', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-src-'));
    const put = (name, body) => {
      fs.mkdirSync(path.join(dir, name));
      fs.writeFileSync(path.join(dir, name, 'SKILL.md'), `---\nname: ${name}\ndescription: "d"\n---\n\n${body}\n`);
    };
    put('jarvis-orchestrator', '# Оркестратор');
    put('nbu-pm-assistant', '# PM-практики');
    put('qa-engineer', '# QA');
    const key = crypto.randomBytes(32).toString('base64');
    const out = path.join(dir, 'out.enc');
    execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'pack-skills.js'), dir, out], { env: { ...process.env, SKILLS_KEY: key }, stdio: 'pipe' });
    const b = decrypt(out, key);
    assert.equal(b.jarvis, '# Оркестратор\n\n---\n\n# PM-практики');
    assert.equal(b.qa, '# QA');
    assert.equal(b.sa, undefined);
    assert.doesNotMatch(b.jarvis, /^name:/m);
  });

  test('ключ не той длины отклоняется', () => {
    assert.throws(() => execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'pack-skills.js'), os.tmpdir(), path.join(os.tmpdir(), 'x.enc')], { env: { ...process.env, SKILLS_KEY: 'c2hvcnQ=' }, stdio: 'pipe' }));
  });
});

describe('запечатанный бандл (ключ не покидает сервер)', () => {
  const PACK = path.join(__dirname, '..', 'scripts', 'pack-skills.js');
  const quiet = { info() {}, warn() {} };

  test('сервер создаёт ключ один раз; запечатанное открывается только им', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-'));
    const a = recipient(dir);
    const again = recipient(dir);
    assert.equal(a.kid, again.kid);
    assert.equal(fs.statSync(path.join(dir, 'skills-recipient.pem')).mode & 0o777, 0o600);
    const sealed = sealBundle({ qa: '# QA' }, a.publicKey);
    assert.deepEqual(openSealed(sealed, a), { qa: '# QA' });
    const other = recipient(fs.mkdtempSync(path.join(os.tmpdir(), 'rec-')));
    assert.throws(() => openSealed(sealed, other));
    const forged = { ...sealed, kid: other.kid };
    assert.throws(() => openSealed(forged, other));
    const tampered = { ...sealed, ct: Buffer.from('x'.repeat(10)).toString('base64') };
    assert.throws(() => openSealed(tampered, a));
  });

  test('createSkills берёт запечатанный бандл своего ключа, чужой — игнорирует', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-'));
    const sealedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sealed-'));
    const db = dbm.open(dataDir);
    let s = createSkills(db, quiet, { dataDir, sealedDir });
    assert.equal(s.bundleSource(), 'none');
    const pub = s.recipient().publicKey;
    const src = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-src-'));
    fs.mkdirSync(path.join(src, 'qa-engineer'));
    fs.writeFileSync(path.join(src, 'qa-engineer', 'SKILL.md'), '---\nname: qa-engineer\n---\n\n# QA из бандла\n');
    const foreign = recipient(fs.mkdtempSync(path.join(os.tmpdir(), 'rec-'))).publicKey;
    execFileSync(process.execPath, [PACK, src, sealedDir, '--recipient', pub, '--recipient', foreign], { env: { ...process.env, SKILLS_KEY: '' }, stdio: 'pipe' });
    assert.equal(fs.readdirSync(sealedDir).length, 2);
    s = createSkills(db, quiet, { dataDir, sealedDir });
    assert.equal(s.bundleSource(), 'sealed');
    assert.equal(s.get('qa').content, '# QA из бандла');
    assert.equal(s.get('qa').source, 'bundle');
    assert.equal(s.get('sa').source, 'builtin');
  });
});
