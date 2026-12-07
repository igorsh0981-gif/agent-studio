'use strict';
// Скриншоты к задаче. Персональные данные закрашиваются на устройстве пользователя
// (распознавание текста и закраска — в браузере, см. public/js/shots.js); сюда приходит
// только закрашенная копия. Сервер проверяет формат и размеры по заголовку, вырезает
// метаданные (EXIF, текстовые блоки, комментарии) и хранит изображение вместе с прогоном.

const crypto = require('crypto');
const { HttpError } = require('./util');
const { getSetting } = require('./db');

const LIMITS = Object.freeze({
  maxCount: 4,            // скриншотов на задачу
  maxBytes: 1536 * 1024,  // на один скриншот после декодирования base64
  maxSide: 2000,          // px по большей стороне (браузер ужимает до 1568)
  minSide: 16,
});
const MEDIA = Object.freeze(['image/png', 'image/jpeg']);
// Маркер изображения, которое собрал сервер из run_images: только такие блоки уходят в API
const SERVER_IMAGE = Symbol('agent-studio.server-image');

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
// Блоки PNG, нужные для отображения. Текст (tEXt/iTXt/zTXt), eXIf, время, ICC-профиль (iCCP несёт
// произвольное имя и сжатые данные) и прочие вспомогательные блоки вырезаем.
const PNG_KEEP = new Set(['IHDR', 'PLTE', 'tRNS', 'gAMA', 'cHRM', 'sRGB', 'IDAT', 'IEND']);
// Допустимая длина сохраняемых служебных блоков: в них нельзя пронести посторонние байты
const PNG_LEN_OK = {
  PLTE: (n) => n > 0 && n <= 768 && n % 3 === 0,
  tRNS: (n) => n <= 256,
  gAMA: (n) => n === 4,
  cHRM: (n) => n === 32,
  sRGB: (n) => n === 1,
  IEND: (n) => n === 0,
};

function bad(msg) { return new HttpError(400, 'validation', msg); }

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** PNG: структура и контрольные суммы блоков, размеры из IHDR, только нужные блоки; всё после IEND отбрасывается. */
function cleanPng(buf) {
  if (buf.length < 45 || !buf.subarray(0, 8).equals(PNG_SIG)) throw bad('Скриншот повреждён или не PNG');
  const parts = [PNG_SIG];
  let pos = 8;
  let width = 0;
  let height = 0;
  let idat = 0;
  let sawEnd = false;
  let first = true;
  while (pos + 12 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('latin1', pos + 4, pos + 8);
    const end = pos + 12 + len;
    if (len > buf.length || end > buf.length || !/^[A-Za-z]{4}$/.test(type)) throw bad('Скриншот повреждён');
    if (crc32(buf.subarray(pos + 4, pos + 8 + len)) !== buf.readUInt32BE(pos + 8 + len)) throw bad('Скриншот повреждён');
    if (first) {
      if (type !== 'IHDR' || len !== 13) throw bad('Скриншот повреждён');
      width = buf.readUInt32BE(pos + 8);
      height = buf.readUInt32BE(pos + 12);
      first = false;
    } else if (type === 'IHDR') {
      throw bad('Скриншот повреждён');
    }
    if (type === 'IDAT') idat++;
    if (PNG_LEN_OK[type] && !PNG_LEN_OK[type](len)) throw bad('Скриншот повреждён');
    if (PNG_KEEP.has(type)) parts.push(buf.subarray(pos, end));
    pos = end;
    if (type === 'IEND') { sawEnd = true; break; }
  }
  if (!sawEnd || !idat) throw bad('Скриншот повреждён');
  return { data: Buffer.concat(parts), width, height };
}

// APP0 «JFIF» ровно 16 байт — без встроенной миниатюры (она могла бы быть незакрашенной копией)
function isPlainJfif(buf, pos, len) {
  return len === 16 && buf.toString('latin1', pos + 4, pos + 9) === 'JFIF\0' && buf[pos + 16] === 0 && buf[pos + 17] === 0;
}

/**
 * JPEG: проход по всем маркерам, включая промежутки между сканами (прогрессивный JPEG),
 * размеры из SOF, без APP-блоков (EXIF, XMP, ICC, миниатюры) и комментариев; всё после EOI отбрасывается.
 */
function cleanJpeg(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) throw bad('Скриншот повреждён или не JPEG');
  const parts = [buf.subarray(0, 2)];
  let pos = 2;
  let width = 0;
  let height = 0;
  let scans = 0;
  for (;;) {
    if (pos + 2 > buf.length || buf[pos] !== 0xff) throw bad('Скриншот повреждён');
    while (pos + 2 < buf.length && buf[pos + 1] === 0xff) pos++; // заполняющие 0xFF
    const marker = buf[pos + 1];
    if (marker === 0xd9) { // EOI
      if (!scans) throw bad('Скриншот повреждён');
      parts.push(buf.subarray(pos, pos + 2));
      break;
    }
    if ((marker >= 0xd0 && marker <= 0xd8) || marker === 0x00 || marker === 0x01) throw bad('Скриншот повреждён');
    if (pos + 4 > buf.length) throw bad('Скриншот повреждён');
    const len = buf.readUInt16BE(pos + 2);
    const end = pos + 2 + len;
    if (len < 2 || end > buf.length) throw bad('Скриншот повреждён');
    const isSof = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
    if (isSof) {
      if (len < 8) throw bad('Скриншот повреждён');
      height = buf.readUInt16BE(pos + 5);
      width = buf.readUInt16BE(pos + 7);
    }
    // Сохраняем только то, что нужно для декодирования: SOFn, DHT, DAC, DQT, DRI, SOS и APP0 «JFIF»
    // без миниатюры. APP-блоки, комментарии, зарезервированные и прочие маркеры вырезаются.
    const keep = isSof || marker === 0xc4 || marker === 0xcc || marker === 0xdb || marker === 0xdd || marker === 0xda
      || (marker === 0xe0 && isPlainJfif(buf, pos, len));
    if (keep) parts.push(buf.subarray(pos, end));
    pos = end;
    if (marker === 0xda) { // SOS: сжатые данные скана до следующего маркера
      if (!width || !height) throw bad('Скриншот повреждён');
      scans++;
      const start = pos;
      for (;;) {
        if (pos + 1 >= buf.length) throw bad('Скриншот повреждён'); // нет EOI
        if (buf[pos] !== 0xff) { pos++; continue; }
        const n = buf[pos + 1];
        if (n === 0x00 || (n >= 0xd0 && n <= 0xd7)) { pos += 2; continue; } // байт-вставка или RST
        if (n === 0xff) { pos++; continue; }
        break;
      }
      parts.push(buf.subarray(start, pos));
    }
  }
  if (!width || !height) throw bad('Скриншот повреждён');
  return { data: Buffer.concat(parts), width, height };
}

/**
 * Проверяет и очищает скриншоты из тела запроса.
 * @param {Array} list — [{ mediaType, data (base64), redaction: { auto, manual, ocr } }]
 * @returns {Array<{ mediaType, data: Buffer, width, height, bytes, redaction }>}
 */
function parseImages(list, policy = DEFAULT_POLICY) {
  if (list == null || (Array.isArray(list) && !list.length)) return [];
  if (!Array.isArray(list)) throw bad('Некорректный список скриншотов');
  if (!policy.enabled) throw new HttpError(403, 'forbidden', 'Скриншоты к задачам отключены администратором');
  if (list.length > LIMITS.maxCount) throw bad(`Не больше ${LIMITS.maxCount} скриншотов на задачу`);
  return list.map((it, i) => {
    const n = i + 1;
    if (!it || typeof it !== 'object') throw bad(`Скриншот ${n}: некорректные данные`);
    const mediaType = String(it.mediaType || '');
    if (!MEDIA.includes(mediaType)) throw bad(`Скриншот ${n}: нужен PNG или JPEG`);
    const b64 = String(it.data || '');
    if (!b64 || b64.length > Math.ceil(LIMITS.maxBytes / 3) * 4 + 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) {
      throw bad(`Скриншот ${n}: больше ${Math.round(LIMITS.maxBytes / 1024)} КБ или повреждён`);
    }
    const raw = Buffer.from(b64, 'base64');
    if (!raw.length || raw.length > LIMITS.maxBytes) throw bad(`Скриншот ${n}: больше ${Math.round(LIMITS.maxBytes / 1024)} КБ`);
    let c;
    try {
      c = mediaType === 'image/png' ? cleanPng(raw) : cleanJpeg(raw);
    } catch (e) {
      if (e instanceof HttpError) throw bad(`Скриншот ${n}: ${e.message.replace(/^Скриншот /, '').toLowerCase()}`);
      throw bad(`Скриншот ${n}: повреждён`);
    }
    if (c.width < LIMITS.minSide || c.height < LIMITS.minSide || c.width > LIMITS.maxSide || c.height > LIMITS.maxSide) {
      throw bad(`Скриншот ${n}: размер ${c.width}×${c.height}, допустимо до ${LIMITS.maxSide} px по стороне`);
    }
    const r = it.redaction && typeof it.redaction === 'object' ? it.redaction : {};
    const redaction = {
      auto: Math.max(0, Math.min(500, Number(r.auto) | 0)),
      manual: Math.max(0, Math.min(500, Number(r.manual) | 0)),
      ocr: ['ok', 'unavailable', 'failed'].includes(r.ocr) ? r.ocr : 'unknown',
      confirmed: r.confirmed === true,
    };
    if (!redaction.confirmed) throw bad(`Скриншот ${n}: подтвердите, что персональные данные закрашены`);
    if (policy.requireOcr && redaction.ocr !== 'ok') throw bad(`Скриншот ${n}: автопоиск персональных данных не выполнен, а администратор требует его — приложите скриншот с устройства, где автопоиск работает`);
    return { mediaType, data: c.data, width: c.width, height: c.height, bytes: c.data.length, redaction };
  });
}

/** Политика студии (кабинет администратора): скриншоты разрешены; приложить можно только после автопоиска. */
const DEFAULT_POLICY = Object.freeze({ enabled: true, requireOcr: true });
function getPolicy(db) {
  const v = getSetting(db, 'screenshotsPolicy', null);
  return {
    enabled: v && typeof v.enabled === 'boolean' ? v.enabled : DEFAULT_POLICY.enabled,
    requireOcr: v && typeof v.requireOcr === 'boolean' ? v.requireOcr : DEFAULT_POLICY.requireOcr,
  };
}

/** Примерная цена изображения во входных токенах (формула Anthropic: ширина × высота / 750). */
function imageTokens(width, height) {
  return Math.ceil((width * height) / 750);
}

function createImageStore(db) {
  const ins = db.prepare(`INSERT INTO run_images(id, run_id, idx, media_type, width, height, bytes, data, redaction, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`);
  const qList = db.prepare('SELECT id, idx, media_type, width, height, bytes FROM run_images WHERE run_id = ? ORDER BY idx');
  const qData = db.prepare('SELECT media_type, data FROM run_images WHERE run_id = ? ORDER BY idx');
  const qOne = db.prepare('SELECT media_type, data FROM run_images WHERE run_id = ? AND idx = ?');
  return {
    save(runId, images, ts) {
      images.forEach((im, i) => ins.run(crypto.randomUUID(), runId, i + 1, im.mediaType, im.width, im.height, im.bytes, im.data, JSON.stringify(im.redaction), ts));
    },
    list(runId) {
      return qList.all(runId).map((r) => ({ idx: r.idx, mediaType: r.media_type, width: r.width, height: r.height, bytes: r.bytes }));
    },
    tokens(runId) {
      return qList.all(runId).reduce((s, r) => s + imageTokens(r.width, r.height), 0);
    },
    one(runId, idx) {
      const r = qOne.get(runId, idx);
      return r ? { mediaType: r.media_type, data: r.data } : null;
    },
    /** Блоки для Messages API; помечены, чтобы llm.js пропустил только серверные изображения. */
    blocks(runId) {
      return qData.all(runId).map((r) => {
        const b = { type: 'image', source: { type: 'base64', media_type: r.media_type, data: Buffer.from(r.data).toString('base64') } };
        Object.defineProperty(b, SERVER_IMAGE, { value: true, enumerable: true });
        return b;
      });
    },
  };
}

module.exports = { LIMITS, MEDIA, SERVER_IMAGE, DEFAULT_POLICY, getPolicy, parseImages, imageTokens, createImageStore, cleanPng, cleanJpeg };
