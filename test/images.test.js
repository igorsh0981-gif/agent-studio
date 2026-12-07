'use strict';
// Скриншоты: проверка формата и размеров, вырезание метаданных, лимиты, маркер серверных блоков
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { png, chunk } = require('./fixtures');
const { parseImages, cleanPng, cleanJpeg, imageTokens, LIMITS, SERVER_IMAGE, DEFAULT_POLICY } = require('../server/images');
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

  test('PNG: контрольная сумма, обязательный IDAT, без iCCP, без хвоста после IEND', () => {
    const good = png(20, 20);
    const broken = Buffer.from(good); broken[broken.length - 20] ^= 0xff; // байт внутри IDAT
    assert.throws(() => cleanPng(broken), /повреждён/);
    const crc = Buffer.from(good); crc[8 + 8 + 13] ^= 1; // CRC блока IHDR
    assert.throws(() => cleanPng(crc), /повреждён/);
    const sig = good.subarray(0, 8);
    const ihdr = good.subarray(8, 8 + 25);
    const iend = good.subarray(good.length - 12);
    assert.throws(() => cleanPng(Buffer.concat([sig, ihdr, chunk('tEXt', Buffer.from('x\0y')), iend])), /повреждён/);
    assert.throws(() => cleanPng(Buffer.concat([sig, ihdr, ihdr, good.subarray(33)])), /повреждён/);
    const icc = png(20, 20, [chunk('iCCP', Buffer.from('Каримов Алишер\0\0xxxx'))]);
    const tail = Buffer.concat([icc, Buffer.from('после IEND: +998901234567')]);
    const c = cleanPng(tail);
    assert.ok(!c.data.includes(Buffer.from('iCCP')));
    assert.ok(!c.data.includes(Buffer.from('998901234567')));
    assert.ok(c.data.subarray(c.data.length - 12).equals(iend));
  });

  test('посторонние байты в сохраняемых блоках не проходят: раздутый gAMA, зарезервированные маркеры JPEG', () => {
    assert.throws(() => cleanPng(png(20, 20, [chunk('gAMA', Buffer.alloc(400, 0x41))])), /повреждён/);
    assert.throws(() => cleanPng(png(20, 20, [chunk('PLTE', Buffer.alloc(10))])), /повреждён/);
    const c = cleanPng(png(20, 20, [chunk('gAMA', Buffer.from([0, 0, 0xb1, 0x8f])), chunk('sRGB', Buffer.from([0]))]));
    assert.ok(c.data.includes(Buffer.from('gAMA')));
    const sof = Buffer.from([8, 0, 32, 0, 32, 1, 1, 0x11, 0]);
    const j = Buffer.concat([Buffer.from([0xff, 0xd8]), seg(0xfd, Buffer.from('ПИНФЛ 31234567890123', 'utf8')), seg(0xdc, Buffer.from([0, 32])),
      seg(0xdb, Buffer.alloc(65, 1)), seg(0xc0, sof), seg(0xdd, Buffer.from([0, 4])), seg(0xc4, Buffer.alloc(20, 0)),
      seg(0xda, Buffer.from([1, 1, 0, 0, 63, 0])), Buffer.from([0x12, 0xff, 0xd9])]);
    const cj = cleanJpeg(j);
    assert.ok(!cj.data.includes(Buffer.from('31234567890123')));
    assert.ok(cj.data.includes(seg(0xdd, Buffer.from([0, 4]))), 'DRI сохранён');
  });

  test('JPEG: APP и комментарии между сканами, миниатюра JFIF и хвост после EOI вырезаются', () => {
    const sof = Buffer.from([8, 0, 32, 0, 32, 1, 1, 0x11, 0]);
    const thumbJfif = seg(0xe0, Buffer.concat([Buffer.from('JFIF\0\x01\x01\0\0\x01\0\x01', 'latin1'), Buffer.from([2, 1]), Buffer.alloc(6, 0x77)]));
    const scan = Buffer.from([0x11, 0xff, 0x00, 0x22, 0xff, 0xd0, 0x33]); // байт-вставка и RST остаются
    const src = Buffer.concat([Buffer.from([0xff, 0xd8]), thumbJfif, seg(0xdb, Buffer.alloc(65, 1)), seg(0xc2, sof),
      seg(0xc4, Buffer.alloc(20, 0)), seg(0xda, Buffer.from([1, 1, 0, 0, 63, 0])), scan,
      seg(0xfe, Buffer.from('между сканами: ПИНФЛ 31234567890123', 'utf8')),
      seg(0xe1, Buffer.from('Exif\0\0после скана', 'utf8')),
      seg(0xc4, Buffer.alloc(20, 0)), seg(0xda, Buffer.from([1, 1, 0, 0, 63, 0])), Buffer.from([0x44, 0x55]),
      Buffer.from([0xff, 0xd9]), Buffer.from('хвост: 8600123456789012', 'utf8')]);
    const c = cleanJpeg(src);
    assert.equal(c.width, 32);
    assert.ok(!c.data.includes(Buffer.from('31234567890123')));
    assert.ok(!c.data.includes(Buffer.from('Exif')));
    assert.ok(!c.data.includes(Buffer.from('JFIF')), 'APP0 с миниатюрой удалён');
    assert.ok(!c.data.includes(Buffer.from('8600123456789012')));
    assert.ok(c.data.includes(scan));
    assert.deepEqual([...c.data.subarray(c.data.length - 2)], [0xff, 0xd9]);
    // без EOI, скан до SOF, RST вне скана — отказ
    assert.throws(() => cleanJpeg(src.subarray(0, src.indexOf(Buffer.from([0xff, 0xd9]))) ), /повреждён/);
    assert.throws(() => cleanJpeg(Buffer.concat([Buffer.from([0xff, 0xd8]), seg(0xda, Buffer.from([1, 1, 0, 0, 63, 0])), Buffer.from([1, 0xff, 0xd9])])), /повреждён/);
    assert.throws(() => cleanJpeg(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xd0]), seg(0xc0, sof)])), /повреждён/);
  });

  test('политика администратора: выключено — 403; автопоиск обязателен — без него 400', () => {
    assert.deepEqual(DEFAULT_POLICY, { enabled: true, requireOcr: true });
    const failed = ok(png(20, 20), 'image/png', { auto: 0, manual: 3, ocr: 'failed', confirmed: true });
    assert.throws(() => parseImages([ok(png(20, 20))], { enabled: false, requireOcr: false }), (e) => e.status === 403 && /отключены/.test(e.message));
    assert.deepEqual(parseImages([], { enabled: false, requireOcr: true }), [], 'без скриншотов политика не мешает');
    assert.throws(() => parseImages([failed]), /автопоиск/);
    assert.throws(() => parseImages([{ ...failed, redaction: { confirmed: true } }]), /автопоиск/, 'ocr не указан');
    const [im] = parseImages([failed], { enabled: true, requireOcr: false });
    assert.equal(im.redaction.ocr, 'failed');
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

describe('ошибки Anthropic API — понятный текст', () => {
  test('401, 403, баланс, 400 и прочие коды', () => {
    assert.match(llm.apiErrorText(401, '{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}'), /ключ.*недействителен.*Claude Console.*Railway/);
    assert.match(llm.apiErrorText(403, ''), /прав/);
    assert.match(llm.apiErrorText(400, '{"error":{"message":"Your credit balance is too low to access the Anthropic API."}}'), /закончились средства/);
    assert.match(llm.apiErrorText(400, '{}'), /отклонил запрос/);
    assert.equal(llm.apiErrorText(418, ''), 'Anthropic API вернул ошибку 418');
  });
});
