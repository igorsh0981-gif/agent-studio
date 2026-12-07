'use strict';
// Тесты модуля маскирования shared/mask.js. Запуск: node --test test/mask.test.js
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC_PATH = path.join(__dirname, '..', 'shared', 'mask.js');
const Mask = require(SRC_PATH);
const { mask, unmask, newState, summarize, TYPES } = Mask;

// Тестовые номера карт, проходящие проверку Луна
const CARD = {
  uzcard: '8600 1234 5678 9012',
  uzcardRaw: '8600123456789012',
  humo: '9860 1234 5678 9015',
  visa: '4111 1111 1111 1111',
  mc: '5555 5555 5555 4444',
  mc2: '2221 0000 0000 0009',
  amex: '3782 822463 10005',
  visa13: '4222222222222',
};
const BAD_LUHN = '8600 1234 5678 9013';

/** mask со свежим state; возвращает { text, state, found, types } */
function m(text, state) {
  const r = mask(text, state || newState());
  return { ...r, types: r.found.map((f) => f.type) };
}
/** round-trip на свежем state */
function roundTrip(text) {
  const r = mask(text, newState());
  return unmask(r.text, r.state);
}
function assertUnchanged(text) {
  const r = m(text);
  assert.equal(r.text, text, `ложное срабатывание: ${JSON.stringify(text)} → ${JSON.stringify(r.text)}`);
  assert.deepEqual(r.found, []);
}

describe('API и окружение', () => {
  test('экспортирует mask, unmask, newState, summarize, TYPES', () => {
    for (const k of ['mask', 'unmask', 'newState', 'summarize']) assert.equal(typeof Mask[k], 'function', k);
    assert.equal(typeof TYPES, 'object');
    for (const t of ['КАРТА', 'CVV', 'ТЕЛЕФОН', 'ПИНФЛ', 'ПАСПОРТ', 'СЧЁТ', 'ИНН', 'EMAIL', 'СЕКРЕТ', 'ФИО', 'АДРЕС']) {
      assert.ok(TYPES[t], `тип ${t}`);
      assert.equal(typeof TYPES[t].label, 'string');
      assert.equal(TYPES[t].forms.length, 3);
    }
    assert.equal(TYPES['CVV'].restorable, false);
    assert.equal(TYPES['СЕКРЕТ'].restorable, false);
    assert.equal(TYPES['КАРТА'].restorable, true);
  });

  test('newState() — чистый JSON нужной формы, каждый раз новый объект', () => {
    const a = newState();
    assert.deepEqual(a, { v: 1, map: {}, rev: {}, counters: {} });
    assert.notEqual(newState(), a);
    assert.notEqual(newState().map, a.map);
  });

  test('mask без state создаёт state; found имеет форму { type, token, label }', () => {
    const r = mask('Карта ' + CARD.uzcard);
    assert.equal(r.text, 'Карта [КАРТА-1]');
    assert.equal(r.state.v, 1);
    assert.deepEqual(r.found, [{ type: 'КАРТА', token: '[КАРТА-1]', label: 'номер карты' }]);
  });

  test('state переживает JSON (localStorage) и продолжает выдавать те же токены', () => {
    const r1 = mask('Карта ' + CARD.uzcard + ', тел. +998901234567');
    const restored = JSON.parse(JSON.stringify(r1.state));
    const r2 = mask('Повтор: ' + CARD.uzcardRaw + ' и +998 90 123 45 67, новая ' + CARD.humo, restored);
    assert.equal(r2.text, 'Повтор: [КАРТА-1] и [ТЕЛЕФОН-1], новая [КАРТА-2]');
    assert.equal(unmask(r2.text, restored), 'Повтор: 8600 1234 5678 9012 и +998901234567, новая 9860 1234 5678 9015');
  });

  test('state без rev/counters (повреждённый) восстанавливается из map', () => {
    const st = { map: { '[КАРТА-3]': CARD.uzcard } };
    const r = mask('Снова ' + CARD.uzcardRaw + ' и ' + CARD.visa, st);
    assert.equal(r.text, 'Снова [КАРТА-3] и [КАРТА-4]');
  });

  test('нестроковый вход: null/undefined → "", число → строка', () => {
    assert.equal(mask(null).text, '');
    assert.equal(mask(undefined).text, '');
    assert.equal(mask(12345).text, '12345');
    assert.equal(unmask(null, newState()), '');
    assert.equal(unmask('[КАРТА-1]', null), '[КАРТА-1]');
    assert.equal(unmask('[КАРТА-1]', undefined), '[КАРТА-1]');
  });

  test('UMD: в браузере (без module) создаётся глобал Mask с тем же API', () => {
    const src = fs.readFileSync(SRC_PATH, 'utf8');
    const sandbox = {};
    vm.createContext(sandbox);
    vm.runInContext(src, sandbox);
    assert.equal(typeof sandbox.Mask, 'object');
    assert.deepEqual(Object.keys(sandbox.Mask).sort(), ['PROTECT_SOURCE', 'TYPES', 'mask', 'newState', 'spans', 'summarize', 'unmask']);
    assert.equal(sandbox.Mask.mask('Карта ' + CARD.uzcard).text, 'Карта [КАРТА-1]');
  });

  test('исходник без eval/new Function/сетевых вызовов/require и без lookbehind (старые WebView)', () => {
    const src = fs.readFileSync(SRC_PATH, 'utf8');
    assert.doesNotMatch(src, /\beval\s*\(/);
    assert.doesNotMatch(src, /new\s+Function/);
    assert.doesNotMatch(src, /\bfetch\s*\(|XMLHttpRequest|WebSocket|sendBeacon/);
    assert.doesNotMatch(src, /\brequire\s*\(|\bimport\s*\(/);
    assert.doesNotMatch(src, /\(\?<[=!]/);
  });

  test('служебные символы и экранирование сервера (\\u0000N\\u0000) сохраняются как есть', () => {
    const text = 'a﷐b﷑c  Токен: \u00000\u0000 конец';
    assertUnchanged(text);
  });
});

describe('КАРТА', () => {
  test('UzCard группами → [КАРТА-1], round-trip', () => {
    const text = `Карта клиента ${CARD.uzcard} заблокирована`;
    const r = m(text);
    assert.equal(r.text, 'Карта клиента [КАРТА-1] заблокирована');
    assert.deepEqual(r.types, ['КАРТА']);
    assert.equal(unmask(r.text, r.state), text);
  });

  test('одна карта в разных форматах → один токен', () => {
    const r = m(`${CARD.uzcard}, ${CARD.uzcardRaw}, 8600-1234-5678-9012, 8600 1234 5678 9012`);
    assert.equal(r.text, '[КАРТА-1], [КАРТА-1], [КАРТА-1], [КАРТА-1]');
    assert.equal(r.found.length, 1);
  });

  test('HUMO, Visa, Mastercard (51–55 и 2221–2720), Amex 4-6-5, Visa 13 цифр', () => {
    const list = [CARD.humo, CARD.visa, CARD.mc, CARD.mc2, CARD.amex, CARD.visa13, '9860123456789015'];
    const r = m(list.join('; '));
    assert.equal(r.text, '[КАРТА-1]; [КАРТА-2]; [КАРТА-3]; [КАРТА-4]; [КАРТА-5]; [КАРТА-6]; [КАРТА-1]');
  });

  test('16 цифр без проверки Луна не маскируются (кроме BIN UzCard/HUMO)', () => {
    assertUnchanged('Номер 4111111111111112 и 5555555555554445');
    // а запись 4-4-4-4 — всегда карта (опечатка в номере не повод отправить его открытым)
    assert.equal(m('Номер 4276 3801 2345 6789').text, 'Номер [КАРТА-1]');
    // 8600… с ошибкой Луна — всё равно карта UzCard
    assert.equal(m(`Номер ${BAD_LUHN}`).text, 'Номер [КАРТА-1]');
  });

  test('карта рядом с другими числами: счёт, срок действия, телефон', () => {
    const text = `20208000900100001001 ${CARD.uzcardRaw} 12/27, +998901234567 ${CARD.humo}`;
    const r = m(text);
    assert.equal(r.text, '[СЧЁТ-1] [КАРТА-1] 12/27, [ТЕЛЕФОН-1] [КАРТА-2]');
    assert.equal(unmask(r.text, r.state), text);
  });

  test('часть более длинного числа не маскируется (22 цифры, дробь)', () => {
    assertUnchanged('Число 8600123456789012345678 и 0.8600123456789012');
  });

  test('UzCard/HUMO без проверки Луна (опечатка, тестовая карта) маскируются (QA)', () => {
    assert.equal(m('карта 8600 3129 0000 0004 и 9860 1234 5678 9010').text, 'карта [КАРТА-1] и [КАРТА-2]');
  });

  test('карта сразу после букв или «PAN-» маскируется (ревью 🔴1)', () => {
    assert.equal(m('PAN-8600123456789012').text, 'PAN-[КАРТА-1]');
    assert.equal(m('card8600123456789012').text, 'card[КАРТА-1]');
    assert.equal(m('v8600123456789012 и id8600123456789012').text, 'v[КАРТА-1] и id[КАРТА-1]');
    assert.equal(m('8600123456789012x').text, '[КАРТА-1]x');
  });
});

describe('CVV', () => {
  test('после CVV/CVC/CVV2/CVC2/«код безопасности» → [CVV], регистр не важен', () => {
    const r = m('CVV: 123, cvc2=456, CVV2 789, Cvc 0123, код безопасности 7890, Код безопасности: 321, CVV2/CVC2 654');
    assert.equal(r.text, 'CVV: [CVV], cvc2=[CVV], CVV2 [CVV], Cvc [CVV], код безопасности [CVV], Код безопасности: [CVV], CVV2/CVC2 [CVV]');
    assert.equal(r.found.length, 7);
    assert.ok(r.found.every((f) => f.type === 'CVV' && f.token === '[CVV]'));
  });

  test('значение CVV не попадает в state и не восстанавливается', () => {
    const r = m(`Карта ${CARD.uzcard}, CVV 987`);
    assert.equal(r.text, 'Карта [КАРТА-1], CVV [CVV]');
    assert.ok(!JSON.stringify(r.state).includes('987'));
    assert.equal(unmask(r.text, r.state), 'Карта 8600 1234 5678 9012, CVV [CVV]');
  });

  test('без ключевого слова и с неверной длиной — не маскируется', () => {
    assertUnchanged('Код 123, CVV не логируется, CVV 12, CVV 12345, MCVV 123');
  });
});

describe('ТЕЛЕФОН', () => {
  test('узбекские форматы одного номера → один токен', () => {
    const r = m('+998901234567; 998901234567; +998 90 123 45 67; +998 (90) 123-45-67; 998 90 123-45-67; 8 90 123 45 67; 8 (90) 123-45-67; (90) 123-45-67; 90 123 45 67');
    assert.equal(r.text, Array(9).fill('[ТЕЛЕФОН-1]').join('; '));
    assert.equal(r.found.length, 1);
  });

  test('международные номера +<код> 10–15 цифр', () => {
    const text = 'Москва +7 (495) 123-45-67, США +1 650 253 0000, Лондон +44 20 7946 0958, Казахстан +77011234567';
    const r = m(text);
    assert.equal(r.text, 'Москва [ТЕЛЕФОН-1], США [ТЕЛЕФОН-2], Лондон [ТЕЛЕФОН-3], Казахстан [ТЕЛЕФОН-4]');
    assert.equal(unmask(r.text, r.state), text);
  });

  test('round-trip сохраняет исходный формат номера', () => {
    const text = 'Звонить на +998 (90) 123-45-67 после 18:00';
    assert.equal(roundTrip(text), text);
  });

  test('не телефоны: проценты, суммы, часовой пояс, время, сумма из 9 цифр, часть 10-значного числа', () => {
    assertUnchanged('Рост +15%, премия +1 000 000 сум, UTC+05:00, в 10:30, сумма 901234567 сум, код 8901234567');
  });

  test('9 цифр слитно с кодом оператора и номер после «тел.» маскируются (ревью 🔴1)', () => {
    assert.equal(m('номер 901234567').text, 'номер [ТЕЛЕФОН-1]');
    assert.equal(m('тел: 901234567').text, 'тел: [ТЕЛЕФОН-1]');
    assert.equal(m('тел.901234567').text, 'тел.[ТЕЛЕФОН-1]');
    assert.equal(m('телефон 90-123-45-67').text, 'телефон [ТЕЛЕФОН-1]');
    const r = m('Тел. 8 (90) 123 45 67');
    assert.equal(r.text, 'Тел. [ТЕЛЕФОН-1]');
    assert.equal(unmask(r.text, r.state), 'Тел. 8 (90) 123 45 67');
  });
});

describe('ПИНФЛ', () => {
  test('ровно 14 цифр подряд → [ПИНФЛ-1], round-trip', () => {
    const text = 'ПИНФЛ клиента: 31234567890123.';
    const r = m(text);
    assert.equal(r.text, 'ПИНФЛ клиента: [ПИНФЛ-1].');
    assert.equal(unmask(r.text, r.state), text);
  });

  test('14 цифр с успешной проверкой Луна остаются ПИНФЛ, а не картой', () => {
    const r = m('ПИНФЛ 30000000000004');
    assert.deepEqual(r.types, ['ПИНФЛ']);
  });

  test('13/15 цифр и часть 16-значного числа — не ПИНФЛ; сумма с разрядами — не ПИНФЛ', () => {
    assertUnchanged('1234567890123 и 123456789012345 и 3123456789012345 и 12 345 678 901 234 сум');
  });

  test('ПИНФЛ группами и после латиницы маскируется (ревью 🔴1)', () => {
    assert.equal(m('3123 4567 8901 23').text, '[ПИНФЛ-1]');
    const r = m('ПИНФЛ 3120 1234 5678 90 и PINFL31201234567890');
    assert.equal(r.text, 'ПИНФЛ [ПИНФЛ-1] и PINFL[ПИНФЛ-1]');
  });
});

describe('ПАСПОРТ', () => {
  test('AA1234567, AB 1234567, ID-карта AD1234567 → токены; одинаковые значения — один токен', () => {
    const r = m('Паспорт AA1234567, паспорт AB 1234567, ID-карта AD1234567, снова AB1234567');
    assert.equal(r.text, 'Паспорт [ПАСПОРТ-1], паспорт [ПАСПОРТ-2], ID-карта [ПАСПОРТ-3], снова [ПАСПОРТ-2]');
  });

  test('серия, набранная кириллицей (АА), совпадает с латинской', () => {
    const r = m('AA1234567 и АА1234567');
    assert.equal(r.text, '[ПАСПОРТ-1] и [ПАСПОРТ-1]');
  });

  test('не паспорт: 3 буквы, 6/8 цифр, строчные без контекста, ID/QA-префиксы, предлоги', () => {
    assertUnchanged('NBU1234567, AB123456, AB12345678, ab1234567, ID 1234567, QA1234567, на 1234567 сум, паспортные данные 1234567');
  });

  test('паспорт строчными, через дефис и после «паспорт/серия» маскируется (ревью 🔴1)', () => {
    assert.equal(m('паспорт aa1234567').text, 'паспорт [ПАСПОРТ-1]');
    assert.equal(m('AA-1234567').text, '[ПАСПОРТ-1]');
    assert.equal(m('Паспорт: серия AB № 1234567').text, 'Паспорт: серия [ПАСПОРТ-1]');
    assert.equal(m('passport ab 1234567').text, 'passport [ПАСПОРТ-1]');
  });
});

describe('СЧЁТ', () => {
  test('20 цифр подряд и группами (5-3-1-8-3, 4×5) → один токен', () => {
    const r = m('Счёт 20208000900100001001, он же 20208 000 9 00100001 001 и 2020 8000 9001 0000 1001');
    assert.equal(r.text, 'Счёт [СЧЁТ-1], он же [СЧЁТ-1] и [СЧЁТ-1]');
    assert.deepEqual(r.types, ['СЧЁТ']);
  });

  test('round-trip счёта', () => {
    const text = 'Перевод на счёт 22618 000 9 05123456 001 в НБУ';
    assert.equal(roundTrip(text), text);
  });

  test('19 и 21 цифра — не счёт; 20 цифр не путаются с картой', () => {
    assertUnchanged('1020800090010000100 и 202080009001000010011');
    const r = m('8600123456789012 0000');
    assert.deepEqual(r.types, ['СЧЁТ']); // 4-4-4-4-4 = 20 цифр — это счёт, а не карта с хвостом
  });
});

describe('ИНН', () => {
  test('9 цифр рядом с ИНН/СТИР/STIR/TIN (до 20 символов между)', () => {
    const r = m('ИНН 123456789; СТИР: 305123456; STIR 207123456; TIN 123 456 789; ИНН организации: 301234567');
    assert.equal(r.text, 'ИНН [ИНН-1]; СТИР: [ИНН-2]; STIR [ИНН-3]; TIN [ИНН-1]; ИНН организации: [ИНН-4]');
  });

  test('round-trip ИНН', () => {
    const text = 'Клиент — юрлицо, ИНН: 305123456.';
    assert.equal(roundTrip(text), text);
  });

  test('без ключевого слова, слишком далеко, 10/12 цифр — не ИНН', () => {
    assertUnchanged('Номер 123456789. ИНН указывается в карточке клиента банка: 123456789. ИНН 1234567890, ИНН 123456789012, Martin 123456789');
  });
});

describe('EMAIL', () => {
  test('адреса почты маскируются, регистр не влияет на токен', () => {
    const r = m('Пишите на Ivan.Petrov@NBU.uz или ivan.petrov@nbu.uz, копия: ops-team+alerts@bank.co.uz.');
    assert.equal(r.text, 'Пишите на [EMAIL-1] или [EMAIL-1], копия: [EMAIL-2].');
  });

  test('round-trip сохраняет исходный регистр', () => {
    const text = 'Контакт: Ivan.Petrov@NBU.uz';
    assert.equal(roundTrip(text), text);
  });

  test('не email: @username, user@localhost, @types/node', () => {
    assertUnchanged('Бот @GYMASH_bot, user@localhost, пакет @types/node');
  });
});

describe('СЕКРЕТ', () => {
  const SECRETS = [
    ['password: Qwerty123!', 'password: [СЕКРЕТ-1]'],
    ['пароль=Secr3t', 'пароль=[СЕКРЕТ-1]'],
    ['api_key: abcdef', 'api_key: [СЕКРЕТ-1]'],
    ['X-API-Key: 9f8e7d6c5b', 'X-API-Key: [СЕКРЕТ-1]'],
    ['ключ API: xyz123', 'ключ API: [СЕКРЕТ-1]'],
    ['токен: abc.def.123', 'токен: [СЕКРЕТ-1]'],
    ['secret Zx9Qw8Er7', 'secret [СЕКРЕТ-1]'],
    ['ключ sk-ant-api03-AbCdEf123456_xyz', 'ключ [СЕКРЕТ-1]'],
    ['ghp_abcdefghijklmnopqrstuvwxyz0123', '[СЕКРЕТ-1]'],
    ['xoxb-12345-67890-abcdefghij', '[СЕКРЕТ-1]'],
    ['eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJl', '[СЕКРЕТ-1]'],
    ['Authorization: Bearer abcDEF1234567890xyz', 'Authorization: Bearer [СЕКРЕТ-1]'],
    ['{"password": "p@ss w0rd"}', '{"password": "[СЕКРЕТ-1]"}'],
    ['https://host/cb?token=abc123&user=1', 'https://host/cb?token=[СЕКРЕТ-1]&user=1'],
  ];
  for (const [input, expected] of SECRETS) {
    test(`маскируется: ${input}`, () => {
      const r = m(input);
      assert.equal(r.text, expected);
      assert.deepEqual(r.types, ['СЕКРЕТ']);
    });
  }

  test('значения секретов не сохраняются в state; unmask → «[секрет скрыт]»', () => {
    const text = 'password: Qwerty123!; token sk-ant-api03-SECRETVALUE42; Bearer abcDEF1234567890xyz';
    const r = m(text);
    const json = JSON.stringify(r.state);
    for (const v of ['Qwerty123', 'SECRETVALUE42', 'abcDEF1234567890xyz']) assert.ok(!json.includes(v), v);
    assert.deepEqual(r.state.map, {});
    assert.equal(unmask(r.text, r.state), 'password: [секрет скрыт]; token [секрет скрыт]; Bearer [секрет скрыт]');
    assert.equal(unmask('[СЕКРЕТ-99]', r.state), '[СЕКРЕТ-99]'); // не выдавался этим state
  });

  test('не секреты: текст ТЗ про пароли/токены, типы полей, заглушки', () => {
    assertUnchanged('Токен доступа выдаётся на 15 минут. Пароль: не короче 12 символов. Пароль должен содержать цифры.');
    assertUnchanged('Поля: login: string, password: string, token: <token>, api_key: ${API_KEY}, пароль: ********.');
    assertUnchanged('Заголовок Authorization: Bearer <token>, Bearer-токен, PIN-код: 4 цифры, passwordHash: bcrypt.');
  });
});

describe('ФИО', () => {
  test('после ключевых слов — 2–3 слова с заглавной (кириллица, латиница, узбекские буквы)', () => {
    const text = [
      'ФИО: Иванов Иван Иванович',
      'Клиент: Karimov Aziz',
      'Получатель: Gʻulomov Oʻktam Abdulla oʻgʻli',
      'Отправитель: Петров-Водкин Кузьма',
      'Ф.И.О. Иванов И. И.',
      'Клиент — Ўринбоева Гулнора',
    ].join('\n');
    const r = m(text);
    assert.equal(r.text, 'ФИО: [ФИО-1]\nКлиент: [ФИО-2]\nПолучатель: [ФИО-3]\nОтправитель: [ФИО-4]\nФ.И.О. [ФИО-5]\nКлиент — [ФИО-6]');
    assert.equal(unmask(r.text, r.state), text);
  });

  test('одно лицо в разном регистре → один токен', () => {
    const r = m('ФИО: Иванов Иван; Получатель: ИВАНОВ ИВАН');
    assert.equal(r.text, 'ФИО: [ФИО-1]; Получатель: [ФИО-1]');
  });

  test('юрлица, строчные слова и названия продуктов — не маскируются', () => {
    assertUnchanged('Клиент: ООО «Ромашка». Клиент получает SMS. Получатель уведомления — владелец карты. Admin Panel Login, Iron Man, Milliy 3.0, Paynet, Сервис Card Lock.');
  });

  test('ФИО без ключевого слова и без двоеточия маскируется (ревью 🔴1)', () => {
    const cases = [
      ['Клиент Иванов Иван Иванович', 'Клиент [ФИО-1]'],
      ['Иванов Иван Иванович, тел 901234567', '[ФИО-1], тел [ТЕЛЕФОН-1]'],
      ['Иванов Иван открыл счёт', '[ФИО-1] открыл счёт'],
      ['ФИО: Иванов', 'ФИО: [ФИО-1]'],
      ['Привет Иван Петров!', 'Привет [ФИО-1]!'],
      ["Karimov Akmal Rustam o'g'li", '[ФИО-1]'],
      ['Akmal Karimov', '[ФИО-1]'],
      ['Иванов И.И. подписал', '[ФИО-1] подписал'],
      ['И. И. Иванов', '[ФИО-1]'],
      ['ИВАНОВ ИВАН ИВАНОВИЧ', '[ФИО-1]'],
      ['Гульнора Юсупова', '[ФИО-1]'],
      ['Руководитель проекта Ширыкалов Игорь', 'Руководитель проекта [ФИО-1]'],
    ];
    for (const [src, want] of cases) {
      const r = m(src);
      assert.equal(r.text, want, src);
      assert.equal(unmask(r.text, r.state), src);
    }
  });
});

describe('АДРЕС', () => {
  test('до «;» или конца строки; адрес регистрации, прописка, address', () => {
    const text = 'Адрес: г. Ташкент, ул. Навои, д. 5, кв. 10; далее текст\naddress: 12 Amir Temur St, Tashkent\nАдрес регистрации: Самарканд, ул. Регистан 1\nпрописка: Бухара';
    const r = m(text);
    assert.equal(r.text, 'Адрес: [АДРЕС-1]; далее текст\naddress: [АДРЕС-2]\nАдрес регистрации: [АДРЕС-3]\nпрописка: [АДРЕС-4]');
    assert.equal(unmask(r.text, r.state), text);
  });

  test('телефон внутри адреса: вложенный токен восстанавливается', () => {
    const text = 'Прописка: Самарканд, тел. +998 91 234 56 78';
    const r = m(text);
    assert.equal(r.text, 'Прописка: [АДРЕС-1]');
    assert.deepEqual(r.types.sort(), ['АДРЕС', 'ТЕЛЕФОН']);
    assert.equal(unmask(r.text, r.state), text);
  });

  test('не адрес: URL, путь API, IP, тип поля, адрес без двоеточия', () => {
    assertUnchanged('Адрес: https://nbu.uz/api; address: /api/v1/cards; IP-адрес: 10.0.0.1; address: string; адрес эндпоинта задаётся в конфиге');
  });
});

describe('Общие свойства', () => {
  const MIXED = [
    `Клиент: Каримов Азиз Рустамович, ПИНФЛ 31234567890123, паспорт AB 1234567.`,
    `Карта UzCard ${CARD.uzcard}, HUMO ${CARD.humo}, CVV2: 123, счёт 20208 000 9 00100001 001.`,
    `Тел. +998 (90) 123-45-67, e-mail Aziz.Karimov@mail.uz, ИНН 305123456.`,
    `Адрес: г. Ташкент, Юнусабадский р-н, кв. 4; токен: sk-ant-api03-XyZ123456789.`,
  ].join('\n');

  test('идемпотентность: повторный mask замаскированного текста ничего не меняет', () => {
    const r1 = mask(MIXED, newState());
    const snapshot = JSON.stringify(r1.state);
    const r2 = mask(r1.text, r1.state);
    assert.equal(r2.text, r1.text);
    assert.deepEqual(r2.found, []);
    assert.equal(JSON.stringify(r2.state), snapshot);
    const r3 = mask(r1.text, newState()); // и со свежим state тоже
    assert.equal(r3.text, r1.text);
  });

  test('существующие токены не трогаются, их номера не выдаются повторно', () => {
    const r = mask(`Было [КАРТА-1] и [ТЕЛЕФОН-S2], стало ${CARD.visa}`, newState());
    assert.equal(r.text, 'Было [КАРТА-1] и [ТЕЛЕФОН-S2], стало [КАРТА-2]');
    assert.equal(unmask(r.text, r.state), `Было [КАРТА-1] и [ТЕЛЕФОН-S2], стало ${CARD.visa}`);
  });

  test('стабильность: одно значение в разных вызовах и форматах → один токен', () => {
    const st = newState();
    const a = mask(`Карта ${CARD.uzcard}, тел. +998901234567, AA1234567`, st);
    const b = mask(`Та же карта ${CARD.uzcardRaw}, тел. 8 90 123 45 67, AA 1234567`, st);
    assert.equal(a.text, 'Карта [КАРТА-1], тел. [ТЕЛЕФОН-1], [ПАСПОРТ-1]');
    assert.equal(b.text, 'Та же карта [КАРТА-1], тел. [ТЕЛЕФОН-1], [ПАСПОРТ-1]');
    assert.equal(st.counters['КАРТА'], 1);
  });

  test('round-trip для всех восстанавливаемых типов: unmask(mask(x).text) === x', () => {
    const samples = [
      `Карта ${CARD.uzcard}`, 'Тел. +998 (90) 123-45-67', 'ПИНФЛ 31234567890123', 'Паспорт AB 1234567',
      'Счёт 20208 000 9 00100001 001', 'ИНН 305123456', 'Почта Aziz.Karimov@mail.uz', 'ФИО: Каримов Азиз Рустамович',
      'Адрес: г. Ташкент, ул. Навои, 5',
    ];
    for (const s of samples) assert.equal(roundTrip(s), s, s);
    const withoutSecrets = MIXED.replace('CVV2: 123, ', '').replace('; токен: sk-ant-api03-XyZ123456789', '');
    assert.equal(roundTrip(withoutSecrets), withoutSecrets);
  });

  test('смешанный текст: CVV и секрет не восстанавливаются, остальное — да', () => {
    const r = mask(MIXED, newState());
    const back = unmask(r.text, r.state);
    assert.equal(back, MIXED.replace('CVV2: 123', 'CVV2: [CVV]').replace('sk-ant-api03-XyZ123456789', '[секрет скрыт]'));
    assert.ok(!JSON.stringify(r.state).includes('XyZ123456789'));
    assert.equal(summarize(r.found),
      'Замаскировано: 2 номера карты, 1 код CVV, 1 счёт, 1 ПИНФЛ, 1 паспорт, 1 телефон, 1 ИНН, 1 адрес e-mail, 1 ФИО, 1 адрес, 1 секрет');
  });

  test('unmask оставляет неизвестные токены как есть', () => {
    const st = mask(`Карта ${CARD.uzcard}`, newState()).state;
    assert.equal(unmask('[КАРТА-1], [КАРТА-99], [ФОО-1], [CVV], [карта-1]', st), '8600 1234 5678 9012, [КАРТА-99], [ФОО-1], [CVV], [карта-1]');
  });
});

describe('summarize', () => {
  const mk = (type, n, from = 1) => Array.from({ length: n }, (_, i) => ({ type, token: `[${type}-${from + i}]`, label: TYPES[type].label }));

  test('пустой список и мусор → ""', () => {
    assert.equal(summarize([]), '');
    assert.equal(summarize(null), '');
    assert.equal(summarize(undefined), '');
    assert.equal(summarize([{ type: 'НЕИЗВЕСТНО', token: '[X-1]' }]), '');
  });

  test('пример из ТЗ: «Замаскировано: 2 номера карты, 1 телефон»', () => {
    assert.equal(summarize([...mk('ТЕЛЕФОН', 1), ...mk('КАРТА', 2)]), 'Замаскировано: 2 номера карты, 1 телефон');
    const r = mask(`Карты ${CARD.uzcard} и ${CARD.humo}, тел. +998901234567`, newState());
    assert.equal(summarize(r.found), 'Замаскировано: 2 номера карты, 1 телефон');
  });

  test('склонения: 1 / 2–4 / 5–20 / 21 / 22 / 25 / 101 / 111', () => {
    const card = (n) => summarize(mk('КАРТА', n));
    assert.equal(card(1), 'Замаскировано: 1 номер карты');
    assert.equal(card(3), 'Замаскировано: 3 номера карты');
    assert.equal(card(5), 'Замаскировано: 5 номеров карты');
    assert.equal(card(11), 'Замаскировано: 11 номеров карты');
    assert.equal(card(14), 'Замаскировано: 14 номеров карты');
    assert.equal(card(21), 'Замаскировано: 21 номер карты');
    assert.equal(card(22), 'Замаскировано: 22 номера карты');
    assert.equal(card(25), 'Замаскировано: 25 номеров карты');
    assert.equal(card(101), 'Замаскировано: 101 номер карты');
    assert.equal(card(111), 'Замаскировано: 111 номеров карты');
    assert.equal(summarize(mk('СЧЁТ', 2)), 'Замаскировано: 2 счёта');
    assert.equal(summarize(mk('СЧЁТ', 5)), 'Замаскировано: 5 счетов');
    assert.equal(summarize(mk('ТЕЛЕФОН', 3)), 'Замаскировано: 3 телефона');
    assert.equal(summarize(mk('СЕКРЕТ', 7)), 'Замаскировано: 7 секретов');
    assert.equal(summarize(mk('ПИНФЛ', 2)), 'Замаскировано: 2 ПИНФЛ');
  });

  test('повтор одного токена считается один раз, CVV — каждое вхождение', () => {
    const one = mk('КАРТА', 1);
    const cvv = { type: 'CVV', token: '[CVV]', label: 'код CVV' };
    assert.equal(summarize([...one, ...one, cvv, cvv]), 'Замаскировано: 1 номер карты, 2 кода CVV');
  });
});

describe('Нет ложных срабатываний на тексте ТЗ НБУ', () => {
  const TZ = `ТЗ NBU-1234: блокировка карты в Milliy 3.0 (релиз 1.5.0–1.5.1, сборка v1.5.1-rc.2 от 05.12.2026 14:30).
Клиент блокирует карту в приложении; лимит операций — 1 000 000 сум в сутки, комиссия 0,5% (не более 25 000 сум), сумма 12 500 000,00 сум.
Сервис card-lock (POST /api/v1/cards/{cardId}/block) отвечает 200 OK, 409 Conflict при повторной блокировке и 500 при сбое процессинга UzCard/HUMO; таймаут 30 с, 3 попытки.
Идентификатор запроса — UUID 3f2b8c1e-9a4d-4e6f-8b7a-2c1d0e9f8a7b, X-Request-Id: 550e8400-e29b-41d4-a716-446655440000.
Согласно ст. 15 Закона № ЗРУ-560 и п. 3.2.1 регламента, push-уведомление уходит в течение 5 минут; SLA 99,95%; RPS 1500.
Срок — Q1 2027, оценка 120 ч, эпик MIL-77, связанные задачи NBU-1235, NBU-1240. Метка времени 2026-12-05T10:15:00Z, ts=1733390400000.
Пароль: не короче 12 символов. Токен доступа живёт 15 минут, refresh-токен — 30 дней. Поля запроса: login: string, password: string.
Заголовок Authorization: Bearer <token>. PIN-код: 4 цифры. CVV не логируется. Код ошибки E1001, статусы 200/409/500.
Телефон поддержки указывается в профиле. ИНН и ПИНФЛ не передаются. Адрес эндпоинта задаётся в конфиге. Версия API 2.0.1, порт 8443, IP 10.0.0.1.
В 2024 году заблокировано 15 320 карт, в 2025 — 18 900. Получатель уведомления — владелец карты. Курс 12 850,50 сум за 1 USD.`;

  test('абзац ТЗ про блокировку карты не меняется', () => {
    assertUnchanged(TZ);
  });

  test('отдельные шаблоны: суммы, даты, версии, коды HTTP, Jira, время, проценты, статьи, UUID', () => {
    for (const s of ['1 000 000 сум', '1 234 567 890 123 456 сум', '05.12.2026', '2026-12-05', 'v1.5.0', '1.5.0–1.5.1',
      'HTTP 409', '200/409/500', 'NBU-1234', '14:30:00', '99,95%', 'ст. 1234', 'п. 3.2.1',
      '123e4567-e89b-12d3-a456-426614174000', '1733390400000']) {
      assertUnchanged(s);
    }
  });

  test('реальные данные внутри ТЗ маскируются, текст ТЗ вокруг сохраняется', () => {
    const text = TZ + `\nПример: клиент с картой ${CARD.uzcard} и телефоном +998 90 123 45 67 получил ответ 409.`;
    const r = m(text);
    assert.deepEqual(r.types, ['КАРТА', 'ТЕЛЕФОН']);
    assert.ok(r.text.startsWith(TZ));
    assert.ok(r.text.endsWith('Пример: клиент с картой [КАРТА-1] и телефоном [ТЕЛЕФОН-1] получил ответ 409.'));
    assert.equal(unmask(r.text, r.state), text);
  });

  test('производительность: 250 КБ текста и патологические входы — быстро', () => {
    const big = (TZ + `\nКарта ${CARD.uzcard}, тел. +998 90 123 45 67\n`).repeat(200);
    let t = Date.now();
    const r = mask(big, newState());
    assert.equal(summarize(r.found), 'Замаскировано: 1 номер карты, 1 телефон');
    assert.ok(Date.now() - t < 1500, `big: ${Date.now() - t} мс`);
    for (const s of ['1 '.repeat(50000), 'a'.repeat(50000) + '@', '9'.repeat(100000), 'CVV/'.repeat(30000),
      'ФИО' + ' '.repeat(100000) + 'Иван', 'адрес: ' + ' . '.repeat(30000) + 'x', '+' + '1 '.repeat(50000)]) {
      t = Date.now();
      mask(s, newState());
      assert.ok(Date.now() - t < 1500, `патологический вход ${JSON.stringify(s.slice(0, 12))}: ${Date.now() - t} мс`);
    }
  });
});

describe('Повторное ревью: пропуски, ложные срабатывания, скорость', () => {
  test('падежи ФИО, узбекские имена вне словаря, неизвестное имя рядом с фамилией', () => {
    for (const [src, want] of [
      ['Передать карту клиенту Иванову Ивану Ивановичу', 'Передать карту клиенту [ФИО-1]'],
      ['обращение от Петровой Анны Сергеевны', 'обращение от [ФИО-1]'],
      ['со слов Каримова Алишера', 'со слов [ФИО-1]'],
      ['Jasurbek Toshmatov', '[ФИО-1]'],
      ['Тошматов Жасурбек', '[ФИО-1]'],
      ['Сардорбек Хамидов', '[ФИО-1]'],
      ['Abdullayev Sanjarbek', '[ФИО-1]'],
      ['Ғуломов Шуҳрат', '[ФИО-1]'],
      ['Святослав Петров', '[ФИО-1]'],
    ]) {
      const r = m(src);
      assert.equal(r.text, want, src);
      assert.equal(unmask(r.text, r.state), src);
    }
  });

  test('карты с двойными пробелами, табуляцией, точками и тире; паспорт с «№» и «номер»; телефон с точками', () => {
    for (const [src, want] of [
      ['карта 8600  1234  5678  9012', 'карта [КАРТА-1]'],
      ['8600\t1234\t5678\t9012', '[КАРТА-1]'],
      ['8600.1234.5678.9012', '[КАРТА-1]'],
      ['8600–1234–5678–9012', '[КАРТА-1]'],
      ['AA №1234567', '[ПАСПОРТ-1]'],
      ['документ AA № 1234567', 'документ [ПАСПОРТ-1]'],
      ['серия AA номер 1234567', 'серия [ПАСПОРТ-1]'],
      ['pasport aa1234567', 'pasport [ПАСПОРТ-1]'],
      ['+998.90.123.45.67', '[ТЕЛЕФОН-1]'],
    ]) assert.equal(m(src).text, want, src);
  });

  test('суммы, лимиты, идентификаторы и JSON-значения из 9 цифр — не телефоны; дроби, даты, версии, IP не трогаются', () => {
    assertUnchanged('"amount": 901234567, Лимит 900000000 в месяц, orderId 950000123, id=930000001');
    assertUnchanged('0.8600123456789012, 05.12.2026, v1.5.0, 10.0.0.1, 12.345.678,90');
    assertUnchanged('Сервис Laziz Login Admin');
  });

  test('враждебный ввод 60 000 символов маскируется быстро (нет квадратичного перебора)', () => {
    for (const s of ['паспорт'.repeat(8572), 'А'.repeat(60000), 'QUFB'.repeat(15000), 'Абв '.repeat(15000), 'серия '.repeat(10000), '8600.'.repeat(12000)]) {
      const t = Date.now();
      mask(s, newState());
      assert.ok(Date.now() - t < 300, `${JSON.stringify(s.slice(0, 10))}…: ${Date.now() - t} мс`);
    }
  });
});

describe('Проверка исправлений (N10, N11)', () => {
  test('телефон в JSON, key=value и рядом со словами «номер», «SMS», «звонить» маскируется всегда', () => {
    for (const [src, want] of [
      ['{"phone": "901234567"}', '{"phone": "[ТЕЛЕФОН-1]"}'],
      ['{"msisdn":"901234567"}', '{"msisdn":"[ТЕЛЕФОН-1]"}'],
      ['phone=901234567&otp=1234', 'phone=[ТЕЛЕФОН-1]&otp=1234'],
      ['tel=901234567', 'tel=[ТЕЛЕФОН-1]'],
      ['Отправить SMS-код на номер 901234567', 'Отправить SMS-код на номер [ТЕЛЕФОН-1]'],
      ['№ телефона 901234567', '№ телефона [ТЕЛЕФОН-1]'],
      ['по договору звонить 901234567', 'по договору звонить [ТЕЛЕФОН-1]'],
      ['на номер #901234567', 'на номер #[ТЕЛЕФОН-1]'],
    ]) assert.equal(m(src).text, want, src);
  });

  test('корейские фамилии, «серия АА, номер», карта после дроби', () => {
    assert.equal(m('Kim Viktoriya').text, '[ФИО-1]');
    assert.equal(m('Ли Анна и Пак Сергей').text, '[ФИО-1] и [ФИО-2]');
    assert.equal(m('паспорт: серия АА, номер 1234567').text, 'паспорт: серия [ПАСПОРТ-1]');
    assert.equal(m('1.8600 1234 5678 9012').text, '1.[КАРТА-1]');
  });

  test('годы, порты, названия экранов, города и «документ на … сум» — без масок', () => {
    assertUnchanged('Годы 2021 2022 2023 2024; Порты 3000 4000 5000 6000; История Переводов; Лимиты Депозитов; Реестр Кредитов Банка; Город Саратов; Kasparov Chess; Документ на 1234567 сум');
  });
});

describe('spans — где в тексте персональные данные (для скриншотов)', () => {
  const M = require('../shared/mask.js');
  const cut = (t) => M.spans(t).map((s) => [s.type, t.slice(s.start, s.end)]);
  test('карта, телефон, e-mail и ФИО — точные диапазоны', () => {
    assert.deepEqual(cut('Перевод на карту 8600 1234 5678 9012 выполнен'), [['КАРТА', '8600 1234 5678 9012']]);
    assert.deepEqual(cut('Тел +998 90 123 45 67, email a.karimov@mail.uz'), [['ТЕЛЕФОН', '+998 90 123 45 67'], ['EMAIL', 'a.karimov@mail.uz']]);
    assert.deepEqual(cut('Получатель: Каримов Азиз Рустамович'), [['ФИО', 'Каримов Азиз Рустамович']]);
  });
  test('нет персональных данных — пусто; суммы не закрашиваются', () => {
    assert.deepEqual(M.spans('Баланс 1 250 000 сум'), []);
    assert.deepEqual(M.spans(''), []);
    assert.deepEqual(M.spans(null), []);
  });
  test('уже стоящие токены не считаются; несколько значений подряд покрыты целиком', () => {
    assert.deepEqual(cut('Уже [КАРТА-1] и новая 8600 1234 5678 9012'), [['КАРТА', '8600 1234 5678 9012']]);
    const t = 'Каримов Азиз +998901234567';
    const covered = new Set();
    for (const s of M.spans(t)) for (let i = s.start; i < s.end; i++) covered.add(i);
    for (const i of [0, 3, 8, 11, 13, 25]) assert.ok(covered.has(i), `символ ${i} «${t[i]}» закрыт`);
  });
  test('после закраски по spans текстовый маскировщик в остатке ничего не находит', () => {
    const blackout = (t) => {
      const a = Array.from(t);
      for (const sp of M.spans(t)) for (let i = sp.start; i < sp.end; i++) a[i] = '█';
      return a.join('');
    };
    const cases = [
      'Карта:8600123456789012Тел:+998901234567',
      'Тел +998 90 123 45 67 и ещё +998 90 123 45 67, карта 8600 1234 5678 9012 / 8600-1234-5678-9012',
      'Получатель Каримов Азиз Рустамович, ПИНФЛ 31234567890123, паспорт AA1234567',
      'Счёт 20208000900123456001 ИНН 301234567 карта 9860123456789015',
      'CVV 123, срок 12/27, карта 4111 1111 1111 1111',
      'пароль: Qwerty!2024 токен sk-ant-api03-abcdefghijklmnopqrstuvwxyz012345',
      'a.karimov@mail.uz,b.aliev@mail.uz;+998901112233',
      '8600 1234 5678 9012 8600 1234 5678 9012',
      '2200 1234 5678 9016 2200 1234 5678 9016', // «Мир»
      '6200 1234 5678 9012 4111 1111 1111 1112 9860 1234 5678 9015', // UnionPay, Visa с опечаткой, HUMO
      'Счёт 5541 2000 1234 5675 9012',
      'Счёт 2261 8000 1234 5678 9012 1 500 000', // счёт и сумма в одной цепочке — счёт закрыт целиком
    ];
    for (const t of cases) {
      const rest = blackout(t);
      const r = M.mask(rest, M.newState());
      assert.deepEqual(r.found, [], `осталось видно в «${rest}»: ${JSON.stringify(r.found)}`);
      // и хвосты номеров не видны (раньше вторая карта подряд оставалась открытой на 12 цифр)
      const digitsOf = (x) => x.replace(/\D/g, '');
      for (const v of ['8600123456789012', '998901234567', '31234567890123', '20208000900123456001', '4111111111111111', '2200123456789016', '6200123456789012', '4111111111111112', '55412000123456759012', '22618000123456789012']) {
        if (digitsOf(t).includes(v)) assert.ok(!digitsOf(rest).includes(v.slice(-8)), `хвост «${v}» виден в «${rest}»`);
      }
    }
  });

  test('слишком длинная строка — закрывается целиком (лучше лишнее, чем пропуск)', () => {
    const t = 'x'.repeat(700) + ' 8600 1234 5678 9012';
    assert.deepEqual(M.spans(t), [{ start: 0, end: t.length, type: 'КАРТА' }]);
  });
});
