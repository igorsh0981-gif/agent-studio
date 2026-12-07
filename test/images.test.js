'use strict';
// Скриншоты: проверка формата и размеров, вырезание метаданных, лимиты, маркер серверных блоков
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { png, chunk } = require('./fixtures');
const { parseImages, cleanPng, cleanJpeg, imageTokens, LIMITS, SERVER_IMAGE } = require('../server/images');
const llm = require('../server/llm');

function seg(marker, payload) {
  const len = Buffer.alloc(2); len.writeUInt16BE(payload.length + 2);
  return Buffer.concat([Buffer.from([0xff, marker]), len, payload]);
}
function jpeg(w, h) {
  const sof = Buffer.from([8, h >> 8, h & 255, w >> 8, w & 255, 1, 1, 0x11, 0]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]),
    seg(0xe0, Buffer.from('JFIF\0\x01\x01\0\0\x01\0\x01\0\0', 'latin1')),
    seg(0xe1, Buffer.from('Exif\0\0GPS 41.31N 69.24E Каримов', 'utf8')),
    seg(0xfe, Buffer.from('comment: телефон', 'utf8')),
    seg(0xdb, Buffer.alloc(65, 1)), seg(0xc0, sof), seg(0xc4, Buffer.alloc(20, 0)),
    seg(0xda, Buffer.from([1, 1, 0, 0, 63, 0])), Buffer.from([0x12, 0x34, 0xff, 0xd9])]);
}
const ok = (buf, mediaType = 'image/png', redaction = { auto: 2, manual: 1, ocr: 'ok', confirmed: true }) => ({ mediaType, data: buf.toString('base64'), redaction });

describe('скриншоты: формат и метаданные', () => {
  test('PNG: размеры из IHDR, текстовые блоки и eXIf вырезаются', () => {
    const src = png(40, 30, [chunk('tEXt', Buffer.from('Comment\0Каримов +998901234567')), chunk('eXIf', Buffer.from('MM\0*GPS'))]);
    const c = cleanPng(src);
    assert.equal(c.width, 40);
    assert.equal(c.height, 30);
    assert.ok(!c.data.includes(Buffer.from('tEXt')) && !c.data.includes(Buffer.from('eXIf')));
    assert.ok(c.data.length < src.length);
  });

  test('JPEG: размеры из SOF, APP1 (EXIF) и комментарии вырезаются, JFIF остаётся', () => {
    const c = cleanJpeg(jpeg(64, 48));
    assert.equal(c.width, 64);
    assert.equal(c.height, 48);
    assert.ok(!c.data.includes(Buffer.from('Exif')));
    assert.ok(!c.data.includes(Buffer.from('GPS')));
    assert.ok(!c.data.includes(Buffer.from('comment')));
    assert.ok(c.data.includes(Buffer.from('JFIF')));
  });

  test('parseImages: тип, размер, стороны, количество, подтверждение закраски', () => {
    assert.deepEqual(parseImages(undefined), []);
    const [im] = parseImages([ok(png(100, 50))]);
    assert.equal(im.mediaType, 'image/png');
    assert.equal(im.width, 100);
    assert.deepEqual(im.redaction, { auto: 2, manual: 1, ocr: 'ok', confirmed: true });
    assert.throws(() => parseImages([ok(png(10, 10), 'image/gif')]), /PNG или JPEG/);
    assert.throws(() => parseImages([ok(png(100, 50), 'image/jpeg')]), /повреждён/);
    assert.throws(() => parseImages([ok(Buffer.from('not an image'))]), /повреждён/);
    assert.throws(() => parseImages([ok(png(2100, 20))]), /до 2000 px/);
    assert.throws(() => parseImages([ok(png(8, 8))]), /размер/);
    assert.throws(() => parseImages(Array(LIMITS.maxCount + 1).fill(ok(png(20, 20)))), /Не больше 4/);
    assert.throws(() => parseImages([ok(png(20, 20), 'image/png', { auto: 0, manual: 0, ocr: 'ok' })]), /подтвердите/);
    assert.throws(() => parseImages([{ mediaType: 'image/png', data: 'not base64!!', redaction: { confirmed: true } }]), /повреждён|КБ/);
    const big = Buffer.alloc(LIMITS.maxBytes + 10, 1);
    assert.throws(() => parseImages([ok(big)]), /КБ/);
    assert.throws(() => parseImages('x'), /список/);
  });

  test('оценка токенов изображения', () => {
    assert.equal(imageTokens(1568, 882), Math.ceil(1568 * 882 / 750));
  });
});

describe('маскирование запроса и изображения', () => {
  test('в API уходят только изображения, собранные сервером; чужой нетекстовый блок — отказ', () => {
    const own = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } };
    Object.defineProperty(own, SERVER_IMAGE, { value: true, enumerable: true });
    const r = llm.maskRequest('sys', [{ role: 'user', content: [own, { type: 'text', text: 'Карта 8600 1234 5678 9012' }] }]);
    assert.equal(r.messages[0].content[0], own);
    assert.match(r.messages[0].content[1].text, /\[КАРТА-S1\]/);
    const foreign = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } };
    assert.throws(() => llm.maskRequest('sys', [{ role: 'user', content: [foreign] }]), /нельзя отправить/);
    assert.throws(() => llm.maskRequest('sys', [{ role: 'user', content: [{ type: 'document', source: {} }] }]), /нельзя отправить/);
  });
});
