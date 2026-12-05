'use strict';
// Второй слой маскирования на сервере (server/llm.js) — регрессия по ревью 🔴1 / 🟠4
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const llm = require('../server/llm');

const RAW = ['8600123456789012', '8600 1234 5678 9012', '901234567', '3120 1234 5678 90', 'aa1234567', 'Иванов Иван Иванович'];

describe('serverMask / maskRequest', () => {
  test('самопроверка при старте проходит', () => {
    assert.equal(llm.selfTest(), true);
  });

  test('поддельный «токен» с номером карты внутри не защищается щитом', () => {
    const r = llm.serverMask('[КАРТА-8600123456789012]');
    assert.doesNotMatch(r.text, /8600123456789012/);
  });

  test('настоящие токены клиента сохраняются, новые получают префикс S', () => {
    const r = llm.serverMask('[КАРТА-1], [ТЕЛЕФОН-2] и тел: 901234567');
    assert.equal(r.text, '[КАРТА-1], [ТЕЛЕФОН-2] и тел: [ТЕЛЕФОН-S1]');
  });

  test('номера S не повторяют уже выданные в прогоне', () => {
    const r = llm.serverMask('карта 8600 1234 5678 9012', ['ранее: [КАРТА-S1], [КАРТА-S4]']);
    assert.equal(r.text, 'карта [КАРТА-S5]');
  });

  test('маскируются и system (скиллы), и сообщения; один state на запрос', () => {
    const system = [{ type: 'text', text: 'Пример клиента: Иванов Иван Иванович, тел 901234567', cache_control: { type: 'ephemeral' } }];
    const messages = [
      { role: 'user', content: 'PAN-8600123456789012, ПИНФЛ 3120 1234 5678 90, паспорт aa1234567' },
      { role: 'assistant', content: [{ type: 'text', text: 'снова 901234567' }] },
    ];
    const r = llm.maskRequest(system, messages);
    const all = JSON.stringify(r);
    for (const raw of RAW) assert.ok(!all.includes(raw), `не замаскировано: ${raw}`);
    assert.equal(r.system[0].cache_control.type, 'ephemeral');
    // одно значение → один токен во всех частях запроса
    const tok = /тел (\[ТЕЛЕФОН-S\d+\])/.exec(r.system[0].text)[1];
    assert.equal(r.messages[1].content[0].text, `снова ${tok}`);
  });
});
