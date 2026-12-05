'use strict';
// Открытые ключи (Ed25519, SPKI DER в base64), которыми может быть подписан запечатанный бандл скиллов.
// Добавить или убрать ключ — только изменением этого файла через обычное ревью кода.
// Закрытый ключ хранится у упаковщика и в репозиторий не попадает (scripts/skills-signer.js).
const SIGNERS = Object.freeze([
  'MCowBQYDK2VwAyEAljPmrndZroU/axqDxHA0qVjOF7YW3JPM/pireIJfnu4=', // упаковщик Agent Studio, 05.12.2026
]);

module.exports = { SIGNERS };
