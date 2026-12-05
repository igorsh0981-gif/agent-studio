'use strict';
// Ключ подписи бандлов скиллов (Ed25519).
//   node scripts/skills-signer.js init <файл>   — создать закрытый ключ (права 600) и вывести открытый
//   node scripts/skills-signer.js pub <файл>    — вывести открытый ключ существующего
// Открытый ключ добавляется в server/skill-signers.js; закрытый в репозиторий не попадает.
const fs = require('fs');
const crypto = require('crypto');

const [cmd, file] = process.argv.slice(2);
if (!['init', 'pub'].includes(cmd) || !file) { console.error('Использование: init|pub <файл ключа>'); process.exit(1); }
if (cmd === 'init') {
  const { privateKey } = crypto.generateKeyPairSync('ed25519');
  fs.writeFileSync(file, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' });
}
const pk = crypto.createPrivateKey(fs.readFileSync(file));
if (pk.asymmetricKeyType !== 'ed25519') { console.error('Нужен ключ Ed25519'); process.exit(1); }
console.log(crypto.createPublicKey(pk).export({ type: 'spki', format: 'der' }).toString('base64'));
