'use strict';
// Автопоиск на скриншоте: из слов распознавания (как их отдаёт tesseract.js) — прямоугольники закраски.
// Браузер не нужен: shots.js загружается в изолированный контекст с настоящим маскировщиком.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const Mask = require('../shared/mask.js');
const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'shots.js'), 'utf8');
const sandbox = { window: { Mask }, setTimeout, clearTimeout, console };
vm.createContext(sandbox);
vm.runInContext(src, sandbox, { filename: 'shots.js' });
const Shots = sandbox.window.Shots;

// Строка: [[текст, x0, x1], …] на высоте y; высота слова 20 px
function line(y, words) {
  return { words: words.map(([text, x0, x1]) => ({ text, bbox: { x0, y0: y, x1, y1: y + 20 } })) };
}
function para(...lines) { return { lines }; }
function page(...paras) { return [{ paragraphs: paras }]; }
// Слово закрыто, если его рамка целиком внутри какой-нибудь закраски
function covered(boxes, x0, x1, y, k = 1) {
  return boxes.some((b) => b.on && b.x <= x0 * k && b.x + b.w >= x1 * k && b.y <= y * k && b.y + b.h >= (y + 20) * k);
}
const find = (blocks, k = 1) => Shots._findBoxes(blocks, k);

describe('скриншоты: автопоиск по словам распознавания', () => {
  test('номер карты в строке — закрыт целиком, подпись рядом — нет', () => {
    const b = find(page(para(line(100, [['Карта:', 10, 80], ['8600', 90, 140], ['1234', 150, 200], ['5678', 210, 260], ['9012', 270, 320]]))));
    assert.ok(covered(b, 90, 320, 100), JSON.stringify(b));
    assert.ok(!covered(b, 10, 80, 100), 'слово «Карта:» не закрашено');
    assert.ok(b.some((x) => x.type === 'КАРТА' && x.auto));
  });

  test('ячейки таблицы с большим разрывом: телефон в соседней ячейке найден', () => {
    const b = find(page(para(line(50, [['Иванов', 10, 80], ['+998901234567', 400, 560], ['Активен', 800, 880]]))));
    assert.ok(covered(b, 400, 560, 50), JSON.stringify(b));
    assert.ok(!covered(b, 800, 880, 50));
  });

  test('OCR перепутал цифры с буквами (O/О/l/З) — карта всё равно найдена', () => {
    const b = find(page(para(line(10, [['86OO', 10, 60], ['l234', 70, 120], ['5678', 130, 180], ['9О1З', 190, 240]]))));
    assert.ok(covered(b, 10, 240, 10), JSON.stringify(b));
  });

  test('ФИО на двух строках одного абзаца — закрыто на обеих', () => {
    const b = find(page(para(
      line(10, [['Получатель:', 10, 120], ['Каримов', 130, 210]]),
      line(40, [['Азиз', 10, 60], ['Рустамович', 70, 180]]),
    )));
    assert.ok(covered(b, 130, 210, 10), JSON.stringify(b));
    assert.ok(covered(b, 10, 180, 40));
  });

  test('машиночитаемая строка паспорта (<<) — закрыта вся', () => {
    const b = find(page(para(line(300, [['P<UZBKARIMOV<<AZIZ<<<<<<<<<<<<', 10, 600]]), line(330, [['AA12345674UZB9003121M3001017', 10, 600]]))));
    assert.ok(covered(b, 10, 600, 300), JSON.stringify(b));
    assert.ok(covered(b, 10, 600, 330));
  });

  test('страховка: длинный номер без подписи; дата рождения; суммы и обычные даты — нет', () => {
    const b = find(page(
      para(line(10, [['Договор', 10, 90], ['№', 95, 110], ['12345678', 115, 210]])),
      para(line(40, [['Дата', 10, 60], ['рождения:', 65, 160], ['12.03.1990', 165, 270]])),
      para(line(70, [['Баланс', 10, 80], ['1', 85, 95], ['250', 100, 130], ['000', 135, 165], ['сум', 170, 210]])),
      para(line(100, [['Дата', 10, 60], ['платежа:', 65, 150], ['12.03.2024', 155, 260]])),
    ));
    assert.ok(covered(b, 115, 210, 10), 'номер договора');
    assert.ok(covered(b, 165, 270, 40), 'дата рождения');
    assert.ok(!covered(b, 85, 165, 70), 'сумма с валютой не закрашивается');
    assert.ok(!covered(b, 155, 260, 100), 'обычная дата не закрашивается');
  });

  test('серия документа не портится заменой букв; номер рядом с датой и с запятой; значение в правой колонке', () => {
    const b = find(page(
      para(line(10, [['ID-карта', 10, 100], ['AD1234567,', 110, 230], ['до', 240, 270], ['01.01.2030', 280, 390]])),
      para(line(40, [['Документ:', 10, 120], ['AD1234567', 400, 520], ['01.01.2030', 900, 1010]])),
      para(line(70, [['CVV', 10, 60], ['123', 600, 640]])),
      para(line(100, [['Пароль', 10, 90], ['Qwerty123!', 600, 720]])),
    ));
    assert.ok(covered(b, 110, 230, 10), 'серия с запятой');
    assert.ok(covered(b, 400, 520, 40), 'серия рядом с датой');
    assert.ok(!covered(b, 280, 390, 10), 'срок действия не закрашивается');
    assert.ok(covered(b, 600, 640, 70), 'CVV в правой колонке');
    assert.ok(covered(b, 600, 720, 100), 'пароль в правой колонке');
  });

  test('счёт 4-4-4-4-4: закрыт до последней группы', () => {
    const b = find(page(para(line(10, [['Счёт', 10, 60], ['5541', 70, 120], ['2000', 130, 180], ['1234', 190, 240], ['5675', 250, 300], ['9012', 310, 360]]))));
    assert.ok(covered(b, 70, 360, 10), JSON.stringify(b));
  });

  test('координаты распознавания переводятся в координаты отправляемой копии (k)', () => {
    const blocks = page(para(line(200, [['Тел', 10, 50], ['+998901234567', 100, 300]])));
    const b = find(blocks, 0.5);
    assert.ok(covered(b, 100, 300, 200, 0.5), JSON.stringify(b));
    assert.ok(b.every((x) => x.w > 0 && x.h > 0));
  });

  test('пустой ответ распознавания и мусор — без ошибок и без закрасок', () => {
    // массивы из другого контекста vm — сравниваем длину
    assert.equal(find(null).length, 0);
    assert.equal(find([{ paragraphs: [{ lines: [{ words: [{ text: '', bbox: null }] }] }] }]).length, 0);
    assert.equal(find(page(para(line(0, [['Привет', 0, 50], ['мир', 60, 90]])))).length, 0);
  });
});

describe('скриншоты: закраски не дублируются', () => {
  test('пропускается только закраска целиком внутри включённой; выходящая за край — добавляется', () => {
    const boxes = [{ x: 10, y: 10, w: 100, h: 30, on: true }];
    const added = Shots._addUnique(boxes, [
      { x: 12, y: 11, w: 98, h: 29, on: true }, // внутри
      { x: 20, y: 15, w: 30, h: 10, on: true }, // внутри
      { x: 10, y: 10, w: 130, h: 30, on: true }, // на 77% совпадает, но выходит вправо — хвост номера
      { x: 300, y: 10, w: 50, h: 30, on: true }, // новая
      { x: 300, y: 10, w: 50, h: 30, on: true }, // дубль только что добавленной
    ]);
    assert.equal(added.length, 2);
    assert.equal(boxes.length, 3);
    // выключенная закраска не считается закрывающей
    const off = [{ x: 0, y: 0, w: 100, h: 100, on: false }];
    assert.equal(Shots._addUnique(off, [{ x: 10, y: 10, w: 10, h: 10, on: true }]).length, 1);
  });
});
