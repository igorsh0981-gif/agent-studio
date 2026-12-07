/**
 * shared/mask.js — маскирование чувствительных банковских данных (Agent Studio v5, НБУ, Узбекистан).
 *
 * Текст задачи маскируется на устройстве пользователя ДО отправки на сервер и в Anthropic API:
 * чувствительные значения заменяются токенами вида [КАРТА-1], а карта «токен → значение»
 * остаётся в localStorage, чтобы показывать результат с реальными данными (unmask).
 * Контракт — docs/API.md, «Общие правила → Маскирование».
 *
 * UMD: в Node — module.exports, в браузере — глобал window.Mask.
 * Без зависимостей, без динамического исполнения кода, без сетевых вызовов (совместим со строгим CSP).
 * Регулярные выражения намеренно без lookbehind и без флага «u»: контекст слева проверяется в коде,
 * поэтому модуль работает и в старых WebView (Telegram Mini App на iOS < 16.4).
 *
 *   newState()           → { v: 1, map: {}, rev: {}, counters: {} }
 *   mask(text, state?)   → { text, state, found: [{ type, token, label }] }   (state изменяется на месте и возвращается)
 *   unmask(text, state)  → текст с реальными значениями; неизвестные токены остаются как есть
 *   summarize(found)     → «Замаскировано: 2 номера карты, 1 телефон» | ""
 *   spans(text)          → [{ start, end, type }] — где в тексте чувствительные значения (для скриншотов)
 *   TYPES                → справочник типов: { 'КАРТА': { label, forms, restorable, numbered }, ... }
 */
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module === 'object' && module !== null && typeof module.exports === 'object') {
    module.exports = api;
  } else if (root) {
    root.Mask = api;
  }
}(typeof globalThis !== 'undefined' ? globalThis
  : typeof self !== 'undefined' ? self
    : typeof window !== 'undefined' ? window : this, function () {
  'use strict';

  // ---------------------------------------------------------------------------
  // Справочник типов. Порядок = порядок частей в summarize().
  // forms — русские формы для 1 / 2–4 / 5+ (1 номер, 2 номера, 5 номеров).
  // restorable:false — значение не сохраняется в state и не восстанавливается.
  // ---------------------------------------------------------------------------
  var TYPE_DEFS = [
    ['КАРТА', ['номер карты', 'номера карты', 'номеров карты'], true],
    ['CVV', ['код CVV', 'кода CVV', 'кодов CVV'], false],
    ['СЧЁТ', ['счёт', 'счёта', 'счетов'], true],
    ['ПИНФЛ', ['ПИНФЛ', 'ПИНФЛ', 'ПИНФЛ'], true],
    ['ПАСПОРТ', ['паспорт', 'паспорта', 'паспортов'], true],
    ['ТЕЛЕФОН', ['телефон', 'телефона', 'телефонов'], true],
    ['ИНН', ['ИНН', 'ИНН', 'ИНН'], true],
    ['EMAIL', ['адрес e-mail', 'адреса e-mail', 'адресов e-mail'], true],
    ['ФИО', ['ФИО', 'ФИО', 'ФИО'], true],
    ['АДРЕС', ['адрес', 'адреса', 'адресов'], true],
    ['СЕКРЕТ', ['секрет', 'секрета', 'секретов'], false]
  ];

  var TYPES = {};
  var TYPE_ORDER = [];
  for (var ti = 0; ti < TYPE_DEFS.length; ti++) {
    var def = TYPE_DEFS[ti];
    TYPE_ORDER.push(def[0]);
    TYPES[def[0]] = Object.freeze({
      label: def[1][0],
      forms: Object.freeze(def[1].slice()),
      restorable: def[2],
      numbered: def[0] !== 'CVV'
    });
  }
  Object.freeze(TYPES);

  var SECRET_HIDDEN = '[секрет скрыт]';
  var CVV_TOKEN = '[CVV]';

  // ---------------------------------------------------------------------------
  // Заглушки (slots). Уже существующие и только что выданные токены заменяются
  // на непрозрачные последовательности без цифр и букв: U+FDD0 + индекс в символах
  // U+E000–U+EFFF + U+FDD1. Поэтому следующие проходы их не видят и не дробят.
  // ---------------------------------------------------------------------------
  var OPEN = '\uFDD0';
  var CLOSE = '\uFDD1';
  var SLOT_RE = /\uFDD0([\uE000-\uEFFF]+)\uFDD1/g;

  var TOKEN_TYPES = 'КАРТА|ТЕЛЕФОН|ПИНФЛ|ПАСПОРТ|СЧЁТ|ИНН|EMAIL|СЕКРЕТ|ФИО|АДРЕС';
  // Что защищаем от повторного маскирования: наши токены (в т. ч. серверные [ТИП-S1]),
  // [CVV], «[секрет скрыт]», служебные символы U+FDD0/U+FDD1 и экранирование сервера \u0000N\u0000.
  var PROTECT_RE = new RegExp(
    '\\[(?:' + TOKEN_TYPES + ')-S?\\d{1,9}\\]|\\[CVV\\]|\\[секрет скрыт\\]|\\u0000\\d{1,9}\\u0000|[\\uFDD0\\uFDD1]', 'g');
  var UNMASK_RE = new RegExp('\\[(' + TOKEN_TYPES + ')-(\\d{1,9})\\]', 'g');

  // Классы символов (строки для сборки RegExp).
  var SP = '[ \\t\\u00A0\\u2009\\u202F]'; // горизонтальный пробел
  // разделитель групп цифр: пробел (в том числе двойной — копия из PDF), таб, точка, дефис, тире
  var GS = '(?:[ \\t\\u00A0\\u2009\\u202F.\\-\\u2013\\u2014]|  )';
  var PS = GS + '?'; // необязательный разделитель внутри телефона

  var RE_LETTER = /[A-Za-zА-Яа-яЁёЎўҚқҒғҲҳ]/;
  var RE_ALNUM = /[0-9A-Za-zА-Яа-яЁёЎўҚқҒғҲҳ_]/;
  var RE_LATIN_W = /[0-9A-Za-z_]/;
  var RE_LATIN_L = /[A-Za-z_]/;
  var RE_DIGIT = /[0-9]/;
  var RE_SEP_CH = /[ \t\u00A0\u2009\u202F.\-\u2013\u2014]/;

  function hasOwn(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }
  function ch(s, i) { return i >= 0 && i < s.length ? s.charAt(i) : ''; }
  function count(s, c) { return s.split(c).length - 1; }

  function encodeIdx(i) {
    var s = '';
    do { s = String.fromCharCode(0xE000 + (i % 4096)) + s; i = Math.floor(i / 4096); } while (i > 0);
    return s;
  }
  function decodeIdx(s) {
    var n = 0;
    for (var k = 0; k < s.length; k++) n = n * 4096 + (s.charCodeAt(k) - 0xE000);
    return n;
  }

  /**
   * Глобальная замена через exec: fn(m, str) возвращает строку-замену или null (оставить как есть,
   * продолжить поиск после совпадения). Контекст слева/справа fn проверяет сама.
   */
  function sub(str, re, fn) {
    re.lastIndex = 0;
    var out = '';
    var last = 0;
    var m;
    while ((m = re.exec(str)) !== null) {
      if (m[0] === '') { re.lastIndex++; continue; }
      var r = fn(m, str);
      if (r !== null && r !== undefined) {
        out += str.slice(last, m.index) + r;
        last = m.index + m[0].length;
      }
    }
    re.lastIndex = 0;
    return last === 0 ? str : out + str.slice(last);
  }

  // ---------------------------------------------------------------------------
  // Нормализация значений (ключ rev): одно значение в разных форматах → один токен.
  // ---------------------------------------------------------------------------
  var LOOKALIKE = { 'А': 'A', 'В': 'B', 'Е': 'E', 'К': 'K', 'М': 'M', 'Н': 'H', 'О': 'O', 'Р': 'P', 'С': 'C', 'Т': 'T', 'Х': 'X' };

  function digitsOnly(s) { return String(s).replace(/\D+/g, ''); }
  function normText(s) {
    return String(s).toLowerCase().replace(/[ʻʼ'‘’`]/g, "'").replace(/\s+/g, ' ').trim();
  }
  function normPhone(s) {
    var raw = String(s).trim();
    var d = digitsOnly(raw);
    if (d.length === 12 && d.slice(0, 3) === '998') return d;
    if (raw.charAt(0) !== '+') {
      if (d.length === 10 && d.charAt(0) === '8') return '998' + d.slice(1); // 8 9X XXX XX XX
      if (d.length === 9) return '998' + d; // 90 123 45 67
    }
    return d;
  }
  function normPassport(s) {
    return String(s).replace(/[^0-9A-Za-zА-Яа-яЁё]+/g, '').toUpperCase()
      .replace(/[АВЕКМНОРСТХ]/g, function (c) { return LOOKALIKE[c]; });
  }
  var NORM = {
    'КАРТА': digitsOnly,
    'СЧЁТ': digitsOnly,
    'ПИНФЛ': digitsOnly,
    'ИНН': digitsOnly,
    'ТЕЛЕФОН': normPhone,
    'ПАСПОРТ': normPassport,
    'EMAIL': function (s) { return String(s).trim().toLowerCase(); },
    'ФИО': normText,
    'АДРЕС': normText
  };

  // ---------------------------------------------------------------------------
  // Состояние
  // ---------------------------------------------------------------------------
  function newState() {
    return { v: 1, map: {}, rev: {}, counters: {} };
  }

  function parseToken(tok) {
    var m = /^\[([^\]-]+)-(\d+)\]$/.exec(tok);
    return m ? { type: m[1], n: parseInt(m[2], 10) } : null;
  }

  /** Приводит state (например, из localStorage) к рабочему виду; изменяет его на месте. */
  function ensureState(st) {
    if (!st || typeof st !== 'object' || Array.isArray(st)) return newState();
    if (!st.map || typeof st.map !== 'object') st.map = {};
    if (!st.counters || typeof st.counters !== 'object') st.counters = {};
    var rebuild = !st.rev || typeof st.rev !== 'object';
    if (rebuild) st.rev = {};
    st.v = 1;
    for (var tok in st.map) {
      if (!hasOwn(st.map, tok)) continue;
      var p = parseToken(tok);
      if (!p) continue;
      if (!(st.counters[p.type] >= p.n)) st.counters[p.type] = p.n;
      if (rebuild && NORM[p.type]) {
        var key = p.type + ':' + NORM[p.type](st.map[tok]);
        if (!hasOwn(st.rev, key)) st.rev[key] = tok;
      }
    }
    return st;
  }

  // ---------------------------------------------------------------------------
  // Контекст одного вызова mask()
  // ---------------------------------------------------------------------------
  function Ctx(state) {
    this.state = state;
    this.slots = [];
    this.existing = {}; // токены, уже стоявшие в тексте: их номера не выдаём повторно
    this.found = [];
    this.seen = {};
    this.secrets = {}; // секреты в пределах вызова: одно значение → один токен (в state не пишется)
  }

  Ctx.prototype.hold = function (str) {
    var i = this.slots.length;
    this.slots.push(str);
    return OPEN + encodeIdx(i) + CLOSE;
  };

  Ctx.prototype.restore = function (str) {
    if (str.indexOf(OPEN) < 0) return str;
    var slots = this.slots;
    return str.replace(SLOT_RE, function (m, code) {
      var i = decodeIdx(code);
      return i < slots.length ? slots[i] : m;
    });
  };

  Ctx.prototype.nextToken = function (type) {
    var st = this.state;
    var n = st.counters[type] | 0;
    var tok;
    do {
      n++;
      tok = '[' + type + '-' + n + ']';
    } while (hasOwn(st.map, tok) || hasOwn(this.existing, tok));
    st.counters[type] = n;
    return tok;
  };

  Ctx.prototype.report = function (type, tok) {
    if (type !== 'CVV') {
      if (hasOwn(this.seen, tok)) return;
      this.seen[tok] = true;
    }
    this.found.push({ type: type, token: tok, label: TYPES[type].label });
  };

  /** Восстанавливаемое значение: токен из state (или новый) → заглушка. */
  Ctx.prototype.put = function (type, raw) {
    var st = this.state;
    var value = this.restore(raw);
    var key = type + ':' + NORM[type](value);
    var tok = hasOwn(st.rev, key) ? st.rev[key] : null;
    if (!tok || !hasOwn(st.map, tok)) {
      tok = this.nextToken(type);
      st.map[tok] = value;
      st.rev[key] = tok;
    }
    this.report(type, tok);
    return this.hold(tok);
  };

  /** Секрет: значение отбрасывается, в state только счётчик. */
  Ctx.prototype.secret = function (raw) {
    var tok = hasOwn(this.secrets, raw) ? this.secrets[raw] : null;
    if (!tok) {
      tok = this.nextToken('СЕКРЕТ');
      this.secrets[raw] = tok;
    }
    this.report('СЕКРЕТ', tok);
    return this.hold(tok);
  };

  Ctx.prototype.cvv = function () {
    this.report('CVV', CVV_TOKEN);
    return this.hold(CVV_TOKEN);
  };

  // ---------------------------------------------------------------------------
  // Вспомогательные проверки
  // ---------------------------------------------------------------------------
  function luhn(d) {
    var sum = 0;
    var dbl = false;
    for (var i = d.length - 1; i >= 0; i--) {
      var x = d.charCodeAt(i) - 48;
      if (dbl) { x *= 2; if (x > 9) x -= 9; }
      sum += x;
      dbl = !dbl;
    }
    return sum % 10 === 0;
  }

  /** Отделяет от значения хвостовую пунктуацию предложения и непарные закрывающие скобки/кавычки. */
  function splitTail(v) {
    var c = { '(': count(v, '('), ')': count(v, ')'), '[': count(v, '['), ']': count(v, ']'), '«': count(v, '«'), '"': count(v, '"'), "'": count(v, "'") };
    var end = v.length;
    while (end > 1) {
      var x = v.charAt(end - 1);
      var cut = x === '.' || x === ',' || x === ';' ||
        (x === ')' && c['('] < c[')']) ||
        (x === ']' && c['['] < c[']']) ||
        (x === '»' && c['«'] === 0) ||
        ((x === '"' || x === "'") && c[x] % 2 === 1);
      if (!cut) break;
      if (hasOwn(c, x)) c[x]--;
      end--;
    }
    return [v.slice(0, end), v.slice(end)];
  }

  /** Длина хвоста из символов re (по одному символу), без регулярки с «$» — линейно. */
  function tailLen(v, re) {
    var i = v.length;
    while (i > 0 && re.test(v.charAt(i - 1))) i--;
    return v.length - i;
  }

  // Слова-описания типов и заглушки, которые встречаются в ТЗ после «password:», «token:» и т. п.
  var NON_SECRET_WORDS = {};
  ('string str text number numeric integer int int32 int64 long float double decimal boolean bool null none nil ' +
    'undefined true false object array list map required optional uuid guid hash base64 jwt varchar char bytes ' +
    'binary secret password token empty masked hidden redacted n/a na tbd todo example sample value')
    .split(' ').forEach(function (w) { NON_SECRET_WORDS[w] = true; });

  function isNonSecretValue(v, strong) {
    if (!v) return true;
    if (hasOwn(NON_SECRET_WORDS, v.toLowerCase())) return true;
    if (/^[<{[(]/.test(v)) return true; // <token>, {token}, [..], (см. ниже)
    if (/^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/.test(v) || /^%[A-Za-z_][A-Za-z0-9_]*%$/.test(v)) return true; // ${TOKEN}
    if (/^(?:\*+|x+|•+|\.{2,}|…+|-+|_+|\?+)$/i.test(v)) return true; // ****, xxx, ...
    if (/^[А-Яа-яЁё-]+$/.test(v)) return true; // русское слово: «Пароль: минимум 12 символов»
    if (/^\d{1,3}$/.test(v)) return true; // «PIN-код: 4 цифры», «пароль: 12 символов»
    if (!strong) {
      // «пароль Qwerty123» без двоеточия — только если похоже на секрет
      if (v.length < 6 || !/\d/.test(v) || /[А-Яа-яЁё]/.test(v)) return true;
      if (/^v?\d+(?:\.\d+)+$/i.test(v) || /^\d{1,4}[./-]\d{1,2}[./-]\d{1,4}$/.test(v)) return true;
    }
    return false;
  }

  // ---------------------------------------------------------------------------
  // 1. СЕКРЕТ: ключи по формату (без ключевого слова)
  // ---------------------------------------------------------------------------
  var SECRET_PATTERN_RE = new RegExp('(?:' + [
    'sk-ant-[A-Za-z0-9_\\-]{8,}', // Anthropic
    'sk-(?:proj-)?[A-Za-z0-9_\\-]{20,}', // OpenAI и т. п.
    'github_pat_[A-Za-z0-9_]{20,}',
    'gh[pousr]_[A-Za-z0-9]{20,}', // GitHub
    'xox[abposr]-[A-Za-z0-9\\-]{10,}', // Slack
    'eyJ[A-Za-z0-9_\\-]{5,}\\.eyJ[A-Za-z0-9_\\-]{5,}\\.[A-Za-z0-9_\\-]*', // JWT
    'AKIA[0-9A-Z]{16}', // AWS access key id
    '\\d{6,12}:AA[A-Za-z0-9_\\-]{30,}' // токен Telegram-бота
  ].join('|') + ')', 'g');

  function passSecretPatterns(s, ctx) {
    return sub(s, SECRET_PATTERN_RE, function (m, str) {
      var a = ch(str, m.index - 1);
      var b = ch(str, m.index + m[0].length);
      if (/[0-9A-Za-z_\-]/.test(a) || /[0-9A-Za-z_\-]/.test(b)) return null;
      return ctx.secret(m[0]);
    });
  }

  // 2. СЕКРЕТ: «Bearer <token>», «Basic <base64>»
  var BEARER_RE = new RegExp('(Bearer|Basic)(' + SP + '+)([A-Za-z0-9\\-._~+/]+=*)', 'gi');

  function passBearer(s, ctx) {
    return sub(s, BEARER_RE, function (m, str) {
      if (RE_ALNUM.test(ch(str, m.index - 1))) return null;
      var t = splitTail(m[3]);
      var v = t[0];
      if (v.length < (m[1].toLowerCase() === 'basic' ? 8 : 12)) return null;
      if (!/\d/.test(v) && !(/[a-z]/.test(v) && /[A-Z]/.test(v))) return null;
      return m[1] + m[2] + ctx.secret(v) + t[1];
    });
  }

  // 3. СЕКРЕТ: значение после ключевого слова (пароль/password/pwd/токен/token/secret/api_key/ключ API/PIN)
  var SECRET_KW_RE = new RegExp(
    '(' + [
      'парол(?:ь|я|ем)', 'password', 'passwd', 'passphrase', 'pwd',
      'токен(?:а|ом)?', 'token',
      'секрет(?:а)?', 'secret(?:[_-]?key)?',
      'api[_-]?key', 'access[_-]?key', 'private[_-]?key',
      'ключ(?:а)?' + SP + '+api', 'api[ -]?ключ(?:а)?',
      'пин(?:[ -]?код(?:а)?)?', 'pin(?:[ _-]?(?:code|код))?'
    ].join('|') + ')' +
    '(["\']?)' +
    '(' + SP + '*[:=—–]' + SP + '*|' + SP + '+)' +
    '("[^"\\n]*"|\'[^\'\\n]*\'|[^\\s\\uFDD0\\uFDD1]+)', 'gi');

  function passSecretKeywords(s, ctx) {
    return sub(s, SECRET_KW_RE, function (m, str) {
      var prev = ch(str, m.index - 1);
      if (RE_ALNUM.test(prev)) return null; // «passwordHash», «spin»
      var sep = m[3];
      var val = m[4];
      var strong = /[:=—–]/.test(sep);
      var open = '';
      var close = '';
      var core = val;
      var tail = '';
      var q = val.charAt(0);
      if ((q === '"' || q === "'") && val.length >= 2 && val.charAt(val.length - 1) === q) {
        open = close = q;
        core = val.slice(1, -1);
      } else {
        var t = splitTail(core);
        core = t[0];
        tail = t[1];
        // URL-параметр: ?token=abc&user=1 — значение до «&»
        var amp = core.indexOf('&');
        if (sep === '=' && amp > 0) { tail = core.slice(amp) + tail; core = core.slice(0, amp); }
      }
      if (!core || core.indexOf(OPEN) >= 0 || core.indexOf('\u0000') >= 0) return null;
      if (isNonSecretValue(core, strong)) return null;
      return m[1] + m[2] + sep + open + ctx.secret(core) + close + tail;
    });
  }

  // 4. CVV: 3–4 цифры только после CVV/CVC/CVV2/CVC2/«код безопасности»; значение отбрасывается
  var CVV_RE = new RegExp(
    '((?:CVV2?|CVC2?)(?:' + SP + '{0,3}\\/' + SP + '{0,3}(?:CVV2?|CVC2?)){0,3}(?:[ -]?код)?' +
    '|код(?:а|ом)?' + SP + '+безопасности(?:' + SP + '+карты)?)' +
    '(' + SP + '{0,3}(?:\\((?:CVV2?|CVC2?)\\))?' + SP + '{0,3}[:=\\-–—]?' + SP + '{0,3})' +
    '(\\d{3,4})(?!\\d)(?![.,]\\d)', 'gi');

  function passCvv(s, ctx) {
    return sub(s, CVV_RE, function (m, str) {
      if (RE_ALNUM.test(ch(str, m.index - 1))) return null;
      return m[1] + m[2] + ctx.cvv();
    });
  }

  // 5. EMAIL. Локальная часть берётся целиком, домен — необязательной группой: так каждая
  // последовательность символов просматривается один раз (без квадратичного перебора на длинных словах).
  var EMAIL_RE = /[A-Za-z0-9._%+\-]+(@(?:[A-Za-z0-9А-Яа-яЁё](?:[A-Za-z0-9А-Яа-яЁё\-]{0,61}[A-Za-z0-9А-Яа-яЁё])?\.)+[A-Za-zА-Яа-яЁё]{2,24}(?![A-Za-z0-9А-Яа-яЁё\-]))?/g;

  function passEmail(s, ctx) {
    return sub(s, EMAIL_RE, function (m) {
      if (!m[1]) return null;
      var v = m[0];
      var lead = /^[.\-+%_]+/.exec(v);
      var pre = lead ? lead[0] : '';
      v = v.slice(pre.length);
      if (!/^[A-Za-z0-9]/.test(v) || v.charAt(0) === '@') return null;
      return pre + ctx.put('EMAIL', v);
    });
  }

  // ---------------------------------------------------------------------------
  // 6. Длинные числа: КАРТА (Луна) → СЧЁТ (20 цифр) → ПИНФЛ (14 цифр подряд).
  // Ищем максимальную цепочку групп цифр, разделённых одиночным пробелом/дефисом,
  // и разбираем её целиком, чтобы длинные числа не дробились на частичные совпадения.
  // ---------------------------------------------------------------------------
  var CHAIN_RE = new RegExp('\\d+(?:' + GS + '\\d+)*', 'g');

  function classify(groups, i, j, digits) {
    var n = digits.length;
    var multi = j > i;
    if (n === 20) {
      // несколько карт подряд через пробел («8600 1234 5678 9012 8600 …», «2200 …», с опечаткой):
      // если за первыми четырьмя группами-картой идёт ещё одна запись 4-4-4-4, это не счёт
      // 4-4-4-4-4 — отдаём их карте, остаток разберётся следующим шагом (иначе хвост второй карты
      // остался бы открытым). Одиночная цепочка 4-4-4-4-4 остаётся счётом и закрывается целиком.
      // Следом должна идти ещё одна запись 4-4-4-4 (вторая карта): «счёт 2261 8000 1234 5678 9012 1 500 000»
      // остаётся счётом целиком.
      var fours = groups.length >= i + 8;
      for (var f = i; fours && f < i + 8; f++) if (groups[f].d.length !== 4) fours = false;
      if (multi && j - i === 4 && fours && classify(groups, i, i + 3, digits.slice(0, 16)) === 'КАРТА') return null;
      // счёт: подряд или группами (первая группа не короче 4 цифр — не сумма и не телефон)
      return !multi || groups[i].d.length >= 4 ? 'СЧЁТ' : null;
    }
    if (n === 14) {
      if (!multi) return 'ПИНФЛ';
      // группами («3120 1234 5678 90»): первая цифра 1–6, группы не короче 2 цифр,
      // и это не сумма с разрядами (все группы после первой — ровно по 3 цифры)
      var c = digits.charAt(0);
      if (c >= '1' && c <= '6' && groups[i].d.length >= 2) {
        var thousands = true;
        var ok = true;
        for (var u = i + 1; u <= j; u++) {
          if (groups[u].d.length < 2) ok = false;
          if (groups[u].d.length !== 3) thousands = false;
        }
        if (ok && !thousands && !luhnCardGroups(groups, i, j, digits)) return 'ПИНФЛ';
      }
    }
    if (n < 13 || n > 19) return null;
    var c0 = digits.charAt(0);
    if (c0 === '0' || c0 === '1') return null; // MII 0/1 — не платёжные карты (отсекает метки времени в мс)
    if (n === 13 && c0 !== '4') return null; // 13 цифр бывает только у Visa
    if (multi) {
      // группами: 4-4-4-4, 4-4-4-4-3, 4-6-5, 4-4-4-1 …
      if (groups[i].d.length !== 4) return null;
      for (var t = i + 1; t < j; t++) {
        var len = groups[t].d.length;
        if (len < 4 || len > 6) return null;
      }
      if (groups[j].d.length > 6) return null;
    }
    // карты UzCard / HUMO (BIN 8600, 5614, 6262, 9860): 16 цифр маскируем и без проверки Луна —
    // опечатка или тестовая карта всё равно не должна уйти открытым текстом
    if (n === 16 && /^(?:8600|5614|6262|9860)/.test(digits)) return 'КАРТА';
    // ровно 4-4-4-4 — так записывают только карты: маскируем и с опечаткой
    if (n === 16 && multi && j - i === 3 && /^(?:4|5[1-5]|2[2-7]|62|6011|9860)/.test(digits)
      && !/^(?:(?:19|20)\d\d){4}$/.test(digits) && !/^(?:\d\d00){4}$/.test(digits)) return 'КАРТА';
    return luhn(digits) ? 'КАРТА' : null;
  }

  // 14 цифр группами, которые одновременно похожи на карту (Diners: 4-6-4, Луна) — это карта, не ПИНФЛ
  function luhnCardGroups(groups, i, j, digits) {
    if (groups[i].d.length !== 4) return false;
    for (var t = i + 1; t <= j; t++) if (groups[t].d.length < 4 || groups[t].d.length > 6) return false;
    return luhn(digits);
  }

  function passNumbers(s, ctx) {
    return sub(s, CHAIN_RE, function (m, str) {
      var text = m[0];
      var start = m.index;
      var groups = [];
      var gre = /\d+/g;
      var g;
      while ((g = gre.exec(text)) !== null) groups.push({ s: g.index, e: g.index + g[0].length, d: g[0] });
      var k = groups.length;
      var p1 = ch(str, start - 1);
      var p2 = ch(str, start - 2);
      var n1 = ch(str, start + text.length);
      var n2 = ch(str, start + text.length + 1);

      var minStart = 0;
      if (p1 === '+') {
        // международный телефон: первые 10–15 цифр оставляем проходу телефонов
        var acc = 0;
        minStart = k;
        for (var t = 0; t < k; t++) {
          acc += groups[t].d.length;
          if (acc >= 10) { minStart = t + 1; break; }
        }
      } else if (/[.,]/.test(p1) && RE_DIGIT.test(p2)) {
        minStart = 1; // дробная часть «1.5»
      }
      // Буква перед/после цепочки («PAN-8600…», «card8600…», «…9012x») больше не отключает разбор:
      // классификатор принимает только длинные значения (карта по Луну, 14/20 цифр), поэтому
      // короткие идентификаторы вида «NBU-1234», «v1.5» не затрагиваются.
      var maxEnd = (/[.,]/.test(n1) && RE_DIGIT.test(n2)) ? k - 2 : k - 1;

      var out = '';
      var cursor = 0;
      var i = minStart;
      while (i <= maxEnd) {
        var cands = [];
        var digits = '';
        for (var j = i; j <= maxEnd; j++) {
          digits += groups[j].d;
          if (digits.length > 20) break;
          cands.push(digits);
        }
        var best = -1;
        var type = null;
        // после точки идёт дробная часть («0.8600…»), а не начало номера
        if (i > 0 && i === k - 1 && text.slice(groups[i - 1].e, groups[i].s) === '.') { i++; continue; }
        for (var c = cands.length - 1; c >= 0; c--) { // самый длинный вариант — первым
          // точки как разделитель допускаем только в записи 4.4.4.4 (иначе это дроби, даты, версии)
          var dotted = false;
          var fours = true;
          for (var g = i; g <= i + c; g++) {
            if (g > i && text.slice(groups[g - 1].e, groups[g].s) === '.') dotted = true;
            if (groups[g].d.length !== 4) fours = false;
          }
          if (dotted && !fours) continue;
          type = classify(groups, i, i + c, cands[c]);
          if (type) { best = i + c; break; }
        }
        if (best < 0) { i++; continue; }
        out += text.slice(cursor, groups[i].s) + ctx.put(type, text.slice(groups[i].s, groups[best].e));
        cursor = groups[best].e;
        i = best + 1;
      }
      return cursor === 0 ? null : out + text.slice(cursor);
    });
  }

  // 7. ПАСПОРТ / ID-карта: 2 заглавные латинские буквы (или кириллические двойники) + 7 цифр
  var PASSPORT_RE = /([A-ZАВЕКМНОРСТХ]{2})([ \u00A0\-]?№?[ \u00A0]?)(\d{7})(?!\d)/g;
  // Ключевые слова ищем отдельно, а серию и номер — только в коротком окне после них:
  // так нет квадратичного перебора на длинных повторах («паспортпаспорт…»).
  var PASSPORT_KW_HEAD = /паспорт|серия|passport|pasport|документ|id[ \-]?карт|id[ \-]?card/gi;
  var PASSPORT_NEAR_RE = /([A-Za-zА-Яа-яЁё]{2})([ \u00A0\-,]{0,3}(?:№|N|No\.?|номер)?[ \u00A0]{0,2})(\d{7})(?!\d)/gi;
  // «на 1234567 сум», «по 1234567» — предлоги, а не серия
  var PASSPORT_NOT_SERIES = { на: 1, по: 1, до: 1, за: 1, от: 1, из: 1, во: 1, со: 1, не: 1, но: 1, да: 1, же: 1, ли: 1, бы: 1, то: 1, ко: 1, об: 1 };
  var PASSPORT_WINDOW = 40;
  var PASSPORT_STOP = { ID: 1, OK: 1, PR: 1, MR: 1, QA: 1, UI: 1, UX: 1, VS: 1, HR: 1, IT: 1, PM: 1, DB: 1, OS: 1, NO: 1 };

  function passPassportKeywords(s, ctx) {
    var out = '';
    var last = 0;
    var km;
    PASSPORT_KW_HEAD.lastIndex = 0;
    while ((km = PASSPORT_KW_HEAD.exec(s)) !== null) {
      if (RE_LETTER.test(ch(s, km.index - 1)) && km[0].charAt(0) !== 'i') continue; // часть другого слова
      var from = km.index + km[0].length;
      if (from < last) continue;
      var win = s.slice(from, from + PASSPORT_WINDOW);
      var nm;
      PASSPORT_NEAR_RE.lastIndex = 0;
      while ((nm = PASSPORT_NEAR_RE.exec(win)) !== null) {
        if (win.slice(0, nm.index).indexOf('\n') >= 0) break;
        var before = nm.index > 0 ? win.charAt(nm.index - 1) : '';
        if (before && RE_LETTER.test(before)) { PASSPORT_NEAR_RE.lastIndex = nm.index + 1; continue; } // середина слова
        if (hasOwn(PASSPORT_NOT_SERIES, nm[1].toLowerCase()) && !/№|N|номер/.test(nm[2])) { PASSPORT_NEAR_RE.lastIndex = nm.index + 1; continue; }
        var after = s.charAt(from + nm.index + nm[0].length);
        if (after && RE_ALNUM.test(after)) { PASSPORT_NEAR_RE.lastIndex = nm.index + 1; continue; }
        var start = from + nm.index;
        out += s.slice(last, start) + ctx.put('ПАСПОРТ', nm[0]);
        last = start + nm[0].length;
        PASSPORT_KW_HEAD.lastIndex = last;
        break;
      }
      PASSPORT_NEAR_RE.lastIndex = 0;
    }
    PASSPORT_KW_HEAD.lastIndex = 0;
    return last === 0 ? s : out + s.slice(last);
  }

  function passPassport(s, ctx) {
    s = passPassportKeywords(s, ctx);
    return sub(s, PASSPORT_RE, function (m, str) {
      if (RE_ALNUM.test(ch(str, m.index - 1))) return null;
      var a = ch(str, m.index + m[0].length);
      var b = ch(str, m.index + m[0].length + 1);
      if (RE_ALNUM.test(a) || (/[.,]/.test(a) && RE_DIGIT.test(b))) return null;
      if (hasOwn(PASSPORT_STOP, normPassport(m[1]))) return null;
      return ctx.put('ПАСПОРТ', m[0]);
    });
  }

  // ---------------------------------------------------------------------------
  // 8. ТЕЛЕФОН
  // ---------------------------------------------------------------------------
  var UZ_CODES = '(?:20|33|50|55|71|77|88|90|91|93|94|95|97|98|99)';
  var UZ_TAIL = PS + '\\d{3}' + PS + '\\d{2}' + PS + '\\d{2}';
  // +998 90 123 45 67, +998 (90) 123-45-67, +998901234567
  var PHONE_PLUS998_RE = new RegExp('\\+998' + PS + '\\(?\\d{2}\\)?' + UZ_TAIL + '(?!\\d)', 'g');
  // 998901234567, 998 90 123 45 67
  var PHONE_998_RE = new RegExp('998' + PS + '\\(?\\d{2}\\)?' + UZ_TAIL + '(?!' + PS + '\\d)', 'g');
  // 8 90 123 45 67, 8 (90) 123-45-67
  var PHONE_8_RE = new RegExp('8' + PS + '\\(?(?:9\\d|' + UZ_CODES + ')\\)?' + UZ_TAIL + '(?!' + PS + '\\d)', 'g');
  // 90 123 45 67, (90) 123-45-67 — только с разделителем после кода оператора
  var PHONE_LOCAL_RE = new RegExp('(?:\\(' + UZ_CODES + '\\)' + PS + '|' + UZ_CODES + GS + ')\\d{3}' + PS + '\\d{2}' + PS + '\\d{2}(?!' + PS + '\\d)', 'g');
  // 901234567 — 9 цифр слитно с кодом оператора (не часть более длинного числа и не сумма)
  var PHONE_BARE_RE = new RegExp(UZ_CODES + '\\d{7}(?!\\d)', 'g');
  // после «тел.», «телефон», «phone», «моб.» — любой формат с 9–12 цифрами
  var PHONE_KW_RE = new RegExp(
    '((?:тел(?:ефон)?|моб(?:ильный)?|phone|tel|mobile|whatsapp|telegram|телеграм)\\.?' + SP + '*[:№#\\-–—]?' + SP + '*)' +
    '(\\(?\\d[\\d \\u00A0\\u2009\\u202F\\-()]{7,18}\\d)', 'gi');
  var CURRENCY_AFTER_RE = /^[ \t\u00A0\u2009\u202F]*(?:сум|сўм|so[ʻʼ'‘’`]?m|sum(?![a-z])|uzs|руб|rub|usd|eur|\$|€|%|тийин|тыйин|тыс|млн|млрд)/i;
  var CURRENCY_BEFORE_RE = /(?:\$|€|сумм[аеуы]|amount|итого|баланс)[ \t\u00A0:]*$/i;
  // 9 цифр без «+998/998/8»: признаки телефона рядом — маскируем всегда;
  // иначе после слов «лимит», «сумма», «id», «заказ»… (или такого же ключа JSON / key=value) — это не телефон
  var PHONE_HINT_RE = /(?:тел|phone|msisdn|mobile|моб|номер|contact|контакт|звон|sms|смс|whatsapp|telegram|телеграм)/i;
  var NOT_PHONE_BEFORE_RE = /(?:^|[^a-zа-яё])(?:лимит\S*|limit\S*|id|ид|order\S*|заказ\S*|код|code|сумм\S*|amount|итог\S*|total|баланс\S*|balance|сч[её]т\S*|account\S*|invoice\S*|txn|ref|price|цена|стоимост\S*)[^\n\d\wа-яё]{0,6}["']?[ \t]*[:=]?[ \t]*["']?$/i;

  // любой международный: +<код> …, 10–15 цифр
  var PHONE_INTL_RE = /\+\d+(?:(?:[ \u00A0\u2009\u202F\-]|[ \u00A0\u2009\u202F\-]?\(|\)[ \u00A0\u2009\u202F\-]?)\d+)*/g;

  function phoneLeftOk(str, idx, allowPlus) {
    var a = ch(str, idx - 1);
    var b = ch(str, idx - 2);
    if (RE_LATIN_W.test(a)) return false;
    if (!allowPlus && a === '+') return false;
    if (RE_SEP_CH.test(a) && RE_DIGIT.test(b)) return false; // продолжение более длинного числа
    if (/[.,]/.test(a) && RE_DIGIT.test(b)) return false;
    return true;
  }
  function phoneRightOk(str, end) {
    var a = ch(str, end);
    var b = ch(str, end + 1);
    return !RE_LATIN_W.test(a) && !(/[.,]/.test(a) && RE_DIGIT.test(b));
  }

  function passPhones(s, ctx) {
    s = sub(s, PHONE_PLUS998_RE, function (m, str) {
      if (!phoneLeftOk(str, m.index, true) || !phoneRightOk(str, m.index + m[0].length)) return null;
      return ctx.put('ТЕЛЕФОН', m[0]);
    });
    s = sub(s, PHONE_998_RE, function (m, str) {
      if (!phoneLeftOk(str, m.index, false) || !phoneRightOk(str, m.index + m[0].length)) return null;
      return ctx.put('ТЕЛЕФОН', m[0]);
    });
    s = sub(s, PHONE_8_RE, function (m, str) {
      if (!/\D/.test(m[0])) return null; // 89XXXXXXXX слитно — не считаем телефоном
      if (!phoneLeftOk(str, m.index, false) || !phoneRightOk(str, m.index + m[0].length)) return null;
      return ctx.put('ТЕЛЕФОН', m[0]);
    });
    s = sub(s, PHONE_LOCAL_RE, function (m, str) {
      if (!phoneLeftOk(str, m.index, false) || !phoneRightOk(str, m.index + m[0].length)) return null;
      return ctx.put('ТЕЛЕФОН', m[0]);
    });
    s = sub(s, PHONE_INTL_RE, function (m, str) {
      var n = digitsOnly(m[0]).length;
      if (n < 10 || n > 15) return null;
      if (!phoneLeftOk(str, m.index, true) || !phoneRightOk(str, m.index + m[0].length)) return null;
      return ctx.put('ТЕЛЕФОН', m[0]);
    });
    s = sub(s, PHONE_KW_RE, function (m, str) {
      if (RE_LETTER.test(ch(str, m.index - 1))) return null; // «отель», «Hotel»
      var num = m[2];
      var n = digitsOnly(num).length;
      if (n < 9 || n > 12) return null;
      if (!phoneRightOk(str, m.index + m[0].length) || RE_DIGIT.test(ch(str, m.index + m[0].length))) return null;
      if (CURRENCY_AFTER_RE.test(str.slice(m.index + m[0].length, m.index + m[0].length + 12))) return null;
      return m[1] + ctx.put('ТЕЛЕФОН', num);
    });
    s = sub(s, PHONE_BARE_RE, function (m, str) {
      var end = m.index + m[0].length;
      if (RE_ALNUM.test(ch(str, m.index - 1)) || RE_ALNUM.test(ch(str, end))) return null;
      if (/[.,]/.test(ch(str, m.index - 1)) && RE_DIGIT.test(ch(str, m.index - 2))) return null;
      if (/[.,]/.test(ch(str, end)) && RE_DIGIT.test(ch(str, end + 1))) return null;
      if (RE_SEP_CH.test(ch(str, m.index - 1)) && RE_DIGIT.test(ch(str, m.index - 2))) return null; // хвост группы цифр
      if (RE_SEP_CH.test(ch(str, end)) && RE_DIGIT.test(ch(str, end + 1))) return null;
      if (CURRENCY_AFTER_RE.test(str.slice(end, end + 12))) return null; // «901234567 сум»
      var before = str.slice(Math.max(0, m.index - 40), m.index);
      if (!PHONE_HINT_RE.test(before) && (CURRENCY_BEFORE_RE.test(before) || NOT_PHONE_BEFORE_RE.test(before.slice(-24)))) return null;
      return ctx.put('ТЕЛЕФОН', m[0]);
    });
    return s;
  }

  // 9. ИНН: 9 цифр только рядом с ИНН/STIR/СТИР/TIN (до 20 символов между ними)
  var INN_RE = new RegExp(
    '(ИНН|СТИР|STIR|TIN)([^\\d\\n\\uFDD0\\uFDD1]{0,20}?)(\\d{3}[ \\u00A0]?\\d{3}[ \\u00A0]?\\d{3})(?!' + PS + '\\d)(?![.,]\\d)', 'gi');

  function passInn(s, ctx) {
    return sub(s, INN_RE, function (m, str) {
      if (RE_ALNUM.test(ch(str, m.index - 1))) return null; // «Martin»
      if (RE_LETTER.test(m[2].charAt(0))) return null; // «TINY», «ИННы»
      if (RE_LATIN_L.test(ch(str, m.index + m[0].length))) return null;
      return m[1] + m[2] + ctx.put('ИНН', m[3]);
    });
  }

  // 10. ФИО.
  // а) после «ФИО:», «Ф.И.О.», «Клиент:», «Получатель:», «Отправитель:» и др. — 1–3 слова с заглавной;
  // б) без ключевого слова — по признакам: отчество (-ович/-овна, o'g'li/qizi), инициалы + фамилия,
  //    известное имя + фамилия (-ов/-ова/-ин/-ский…). Ложное срабатывание лучше пропуска: значение
  //    восстанавливается на устройстве пользователя, а модель видит только токен.
  var FIRST_NAMES = {};
  (function () {
    var list = [
    'гульнора гульнара дильфуза дилфуза юлдуз ' +
    'abdulla abror ahmad akmal aleksandr aleksey alexander alexey alina alisher anastasia andrey anna anton anvar',
    'artem azamat aziz aziza bahodir bahrom bahtiyor barno baxtiyor behzod bekzod bobur boris botir daria darya',
    'davron denis dilfuza dilnoza dilshod diyora dmitriy dmitry doston ekaterina eldor elena elyor erkin evgeniy',
    'evgeny farhod farrukh farrux farxod feruza fotima furkat gavhar gulnora gulnoza hamid hasan hilola hurshid',
    'husan igor ikrom ilhom ilya irina iskandar islom ismoil ivan jahongir jamshid jasur javohir julia kamila kamol',
    'kamola kirill komil konstantin ksenia laziz lola madina maksim malika mansur maria marina mariya maxim mikhail',
    'mohinur mohira muhammad munira munisa murod nafisa nargiza natalia natalya nigora nikita nikolay nilufar nina',
    'nodir nodira nozima nurbek odil oleg olga otabek oybek ozoda pavel polina rahim ravshan roman ruslan rustam',
    'sabina said saida sanjar sardor sarvar sayyora sergei sergey sevara shahlo shahnoza shahzod shavkat sherzod',
    'shohruh shohrux shuhrat shuxrat stanislav svetlana tatiana tatyana temur timur tohir ulugbek umid umida vadim',
    'valentina victoria viktor viktoria vladimir vladislav xurshid yulduz yulia yuri yuriy yusuf zafar zarina',
    'zilola zulfiya абдулазиз абдулла абдурахмон абдурашид аброр аваз азамат азиз азиза акбар акмал александр',
    'александра алексей алижон алина алишер алла альбина анастасия анатолий анвар андрей анна антон аркадий артем',
    'артур артём аслиддин ахмад ахмед барно бахадыр баходир бахром бахтияр бахтиёр бекзод бехзод бобомурод бобур',
    'борис ботир вадим валентин валентина валерий валерия валижон василий вера вероника виктор виктория виталий',
    'владимир владислав вячеслав гавхар гайрат галина геннадий георгий глеб григорий гулноза гулнора гулчехра',
    'гульнара гульноза даврон дамир даниил данил дарья денис диана дилноза дилором дилфуза дилшод дильноза диёра',
    'дмитрий достон евгений евгения егор екатерина елена елизавета жавохир жамшид жанна жасур жахонгир журабек',
    'зарина зафар зилола зиёд зокир зоя зулфия иброхим иван игорь икром илхом ильхом илья илёс инна ирина искандар',
    'исмоил камила камол камола карина кахрамон кирилл комил константин кристина ксения лазиз лариса латиф лейла',
    'леонид лидия лилия лола любовь людмила мадина максим малика мансур марат маргарита марина мария марк мафтуна',
    'мирзо михаил мохинур мохира мунира муниса мурод муродбек мухаммад мухаммадали мухиддин мухлиса надежда наргиза',
    'наталия наталья нафиса нигора никита николай нилуфар нилуфара нина нодир нодира нозима носир нурбек нуриддин',
    'одил озода ойбек оксана олег ольга отабек павел парвиз петр полина пётр равшан рахим рахмон регина ренат ринат',
    'робия роман руслан рустам сабина саид саида сайдулла сайёра санжар сарвар сарвиноз сардор светлана севара',
    'сергей собир софия софья станислав степан сурайё тамара татьяна темур тимофей тимур толиб тохир улугбек ульяна',
    'умид умида файзулла фаррух фарход федор феруза фотима фуркат фёдор хайрулла хамид хасан хилола хуршид хуршида',
    'хусан шавкат шамсиддин шахзод шахло шахноза шерали шерзод ширин шоира шохжахон шохрух шухрат эдуард элдор',
    'эльвира эльдар эльмира элёр эркин юлдуз юлия юрий юсуф яна ярослав ёркин'
    ].join(' ').split(' ');
    for (var q = 0; q < list.length; q++) FIRST_NAMES[list[q]] = true;
  })();
  // фамилии и отчества — с падежными окончаниями («Иванову Ивану Ивановичу», «Петровой Анны Сергеевны»)
  var SURNAME_END = /(?:ов|ев|ёв)(?:а|у|ым|ом|е|ой|ою|ых|ы)?$|(?:ин|ын)а?$|(?:ск|цк)(?:ий|ая|ого|ому|им|ой|ую)$|енко$|янц?$|швили$|дзе$|(?:ov|ev|in)a?$|(?:skiy|skaya|sky|enko|yan|shvili|dze)$/;
  var STRONG_SURNAME_END = /(?:ов|ев|ёв)(?:а|у|ым|ом|е|ой|ою|ых|ы)?$|(?:ск|цк)(?:ий|ая|ого|ому|им|ой|ую)$|(?:ov|ev)a?$/;
  var PATRONYMIC_END = /(?:ович|евич|ьич)(?:а|у|ем|е)?$|(?:овн|евн|ичн|иничн)(?:а|ы|е|у|ой|ою)$|(?:ovich|evich|ovna|evna|ichna)$/;
  // узбекские имена вне словаря: Жасурбек, Sardorbek, Алижон, Nurxon, Шерзодмурод, Нуриддин
  var GIVEN_UZ_END = /(?:бек|жон|хон|мурод|улло|иддин|bek|jon|xon|murod|ullo|iddin)$/;
  // слова, похожие на фамилию по окончанию, но не фамилии
  var NAME_STOP = {};
  ('login admin plugin domain origin margin main chain join coin kotlin linkedin bitcoin signin checkin cabin berlin begin within latin ' +
    'магазин бензин керосин банк банка сервис отдел группа bank service panel card lock mobile app pay online api group team portal ' +
    // частые существительные экранов и документов, города: «История переводов», «Город Саратов» — не ФИО
    'история лимиты лимит реестр город область район улица проспект станция список справка выписка сумма журнал раздел экран модуль ' +
    'услуги тарифы курсы оплата перевод переводы платежи платёж платеж вклады кредиты депозиты карты счета операции детали настройки ' +
    'архив статистика анализ сводка отчет отчёт перечень остаток остатки баланс комиссия комиссии продукты продукт заявки заявка ' +
    'chess club city street avenue project system systems services solutions tech labs studio').split(' ')
    .forEach(function (w) { NAME_STOP[w] = true; });
  // короткие корейские фамилии (Ким, Ли, Пак, Цой…) — как фамилии с явным окончанием
  var KOREAN_SURNAMES = {};
  'ким ли пак цой тен хан шин хегай когай огай лим kim li lee pak park choi tsoy ten han shin'.split(' ').forEach(function (w) { KOREAN_SURNAMES[w] = true; });
  var CASE_ENDS = ['ою', 'ею', 'ом', 'ем', 'ой', 'ей', 'а', 'у', 'е', 'ы', 'и', 'ю', 'я'];
  function nameKey(w) { return w.toLowerCase().replace(/ё/g, 'е').replace(/[ʻʼ'‘’`]/g, ''); }
  function isFirstName(k) {
    if (hasOwn(FIRST_NAMES, k) || hasOwn(FIRST_NAMES, k.replace(/е/g, 'ё'))) return true;
    for (var q = 0; q < CASE_ENDS.length; q++) { // Ивану, Алишера, Анны, Марии, Сергея, Николаю
      var e = CASE_ENDS[q];
      if (k.length - e.length < 3 || k.slice(-e.length) !== e) continue;
      var stem = k.slice(0, -e.length);
      if (hasOwn(FIRST_NAMES, stem) || hasOwn(FIRST_NAMES, stem + 'а') || hasOwn(FIRST_NAMES, stem + 'я') || hasOwn(FIRST_NAMES, stem + 'й')) return true;
    }
    return false;
  }
  function nameKind(tok) {
    if (/\.$/.test(tok)) return /^[^.]+\.[ \t\u00A0\u2009\u202F]?[^.]+\.$/.test(tok) ? 'INIT2' : 'INIT';
    var k = nameKey(tok);
    if (hasOwn(NAME_STOP, k)) return 'OTHER';
    if (hasOwn(KOREAN_SURNAMES, k) && tok.charAt(1) && tok.charAt(1) === tok.charAt(1).toLowerCase()) return 'SUR!';
    if (k.length >= 6 && PATRONYMIC_END.test(k)) return 'PAT';
    if (isFirstName(k) || (k.length >= 6 && GIVEN_UZ_END.test(k))) return 'FIRST';
    if (k.length >= 4 && SURNAME_END.test(k)) return k.length >= 5 && STRONG_SURNAME_END.test(k) ? 'SUR!' : 'SUR';
    return 'OTHER';
  }
  var IS_LATIN_RE = /^[A-Za-z]/;
  var CAP = 'A-ZА-ЯЁЎҚҒҲ';
  var LOW = 'a-zа-яёўқғҳ';
  var APOS = 'ʻʼ\'‘’`';
  // длина слова ограничена: без этого длинная серия заглавных букв давала квадратичный перебор
  var NAME_WORD = '[' + CAP + '][' + CAP + LOW + APOS + ']{1,30}(?:-[' + CAP + '][' + CAP + LOW + APOS + ']{1,30})?';
  var NAME_INIT = '[' + CAP + ']\\.(?:' + SP + '?[' + CAP + ']\\.)?';
  var NAME_TOKEN = '(?:' + NAME_WORD + '|' + NAME_INIT + ')';
  var PATRONYMIC = '(?:o[ʻʼ\'‘’`]g[ʻʼ\'‘’`]li|qizi|ўғли|угли|қизи|кизи)';
  var FIO_KW = 'ФИО|Ф\\.' + SP + '?И\\.' + SP + '?О\\.?|' +
    '[Кк]лиент(?:ка)?|КЛИЕНТ|[Пп]олучатель|ПОЛУЧАТЕЛЬ|[Оо]тправитель|ОТПРАВИТЕЛЬ|[Сс]отрудни(?:к|ца)|[Зз]а[её]мщик|' +
    '[Зз]аявитель|[Вв]ладелец|[Пп]лательщик|[Дд]ержатель|[Гг]ражданин|[Гг]ражданка|[Аа]бонент|' +
    '[Cc]lient|[Cc]ustomer|[Rr]ecipient|[Ss]ender|[Ff]ull' + SP + '+name|[Cc]ardholder|[Hh]older';
  var FIO_RE = new RegExp(
    '(' + FIO_KW + ')' +
    '(' + SP + '{0,3}[:\\-–—]' + SP + '{0,3}|' + SP + '{1,3})' + // альтернативы не пересекаются — без квадратичного перебора
    '(' + NAME_TOKEN + '(?:' + SP + '{1,3}' + NAME_TOKEN + '){0,2}(?:' + SP + '{1,3}' + PATRONYMIC + ')?)', 'g');
  // последовательность из 2–4 «именных» слов без ключевого слова
  var NAME_SEQ_RE = new RegExp(NAME_TOKEN + '(?:' + SP + '{1,3}' + NAME_TOKEN + '){1,3}(?:' + SP + '{1,3}' + PATRONYMIC + ')?', 'g');
  var NAME_TOKEN_RE = new RegExp(PATRONYMIC + '|' + NAME_INIT + '|' + NAME_WORD, 'g');
  var UZ_PATRONYMIC_RE = new RegExp('^' + PATRONYMIC + '$', 'i');
  var HAS_NAME_WORD_RE = new RegExp('[' + CAP + '][' + CAP + LOW + APOS + ']+');

  /** Разбор последовательности «именных» слов: [{t, s, e, kind}] */
  function nameTokens(seq) {
    var out = [];
    var mm;
    NAME_TOKEN_RE.lastIndex = 0;
    while ((mm = NAME_TOKEN_RE.exec(seq)) !== null) {
      var t = mm[0];
      out.push({ t: t, s: mm.index, e: mm.index + t.length, kind: UZ_PATRONYMIC_RE.test(t) ? 'UZPAT' : nameKind(t) });
    }
    NAME_TOKEN_RE.lastIndex = 0;
    // Неизвестное имя рядом с явной фамилией («Святослав Петров», «Ғуломов Шуҳрат») — тоже часть ФИО
    for (var q = 0; q < out.length; q++) {
      if (out[q].kind !== 'SUR!') continue;
      out[q].kind = 'SUR';
      var nb = [out[q - 1], out[q + 1]];
      for (var r = 0; r < 2; r++) {
        var o = nb[r];
        if (!o || o.kind !== 'OTHER' || o.t.length < 3 || /\./.test(o.t)) continue;
        if (o.t === o.t.toUpperCase() && o.t.length <= 5) continue; // аббревиатуры: ООО, НБУ, API
        if (/[ыи]$/.test(nameKey(o.t)) && !IS_LATIN_RE.test(o.t)) continue; // множественное число: «Лимиты», «Платежи»
        if (IS_LATIN_RE.test(o.t) !== IS_LATIN_RE.test(out[q].t)) continue;
        if (hasOwn(NAME_STOP, nameKey(o.t))) continue;
        o.kind = 'GIVEN';
      }
    }
    for (var w = 0; w < out.length; w++) if (out[w].kind === 'SUR!') out[w].kind = 'SUR';
    return out;
  }
  function hasKind(toks, kind) {
    for (var q = 0; q < toks.length; q++) if (toks[q].kind === kind) return true;
    return false;
  }
  /** Есть ли признаки имени человека (без ключевого слова) */
  function looksLikePerson(toks) {
    if (toks.length < 2) return false;
    if (hasKind(toks, 'PAT') || hasKind(toks, 'UZPAT')) return true;
    if (hasKind(toks, 'INIT2')) return true;
    if (hasKind(toks, 'INIT') && hasKind(toks, 'SUR')) return true;
    if (hasKind(toks, 'FIRST') && (hasKind(toks, 'SUR') || toks.length >= 3)) return true;
    if (hasKind(toks, 'GIVEN') && hasKind(toks, 'SUR')) return true;
    return false;
  }

  function passFio(s, ctx) {
    s = sub(s, FIO_RE, function (m, str) {
      if (RE_LETTER.test(ch(str, m.index - 1))) return null;
      var kw = m[1];
      var sep = m[2];
      if (!sep) return null;
      var isFio = kw.charAt(0) === 'Ф';
      var formSep = /[:\-–—]/.test(sep);
      var toks = nameTokens(m[3]);
      if (!HAS_NAME_WORD_RE.test(m[3])) return null; // одни инициалы
      var strong = false;
      for (var q = 0; q < toks.length; q++) if (toks[q].kind !== 'OTHER') strong = true;
      var ok = (isFio || formSep) ? (toks.length >= 2 || strong) : strong; // «Клиент: ООО …» — нет; «Клиент Иванов» — да
      if (!ok) return null;
      return kw + sep + ctx.put('ФИО', m[3]);
    });
    return sub(s, NAME_SEQ_RE, function (m, str) {
      if (RE_LETTER.test(ch(str, m.index - 1)) || RE_LETTER.test(ch(str, m.index + m[0].length))) return null;
      var toks = nameTokens(m[0]);
      // обрезаем по краям слова без признаков («Привет Иван Петров» → «Иван Петров»)
      var a = 0;
      var b = toks.length - 1;
      while (a <= b && toks[a].kind === 'OTHER') a++;
      while (b >= a && toks[b].kind === 'OTHER') b--;
      if (b - a < 1) return null;
      var core = toks.slice(a, b + 1);
      if (!looksLikePerson(core)) return null;
      var from = core[0].s;
      var to = core[core.length - 1].e;
      return m[0].slice(0, from) + ctx.put('ФИО', m[0].slice(from, to)) + m[0].slice(to);
    });
  }

  // 11. АДРЕС: после «адрес:», «прописка:», «address:» — до конца строки или «;»
  var ADDR_RE = new RegExp(
    '((?:(?:юридический|фактический|почтовый|домашний)' + SP + '+)?' +
    '(?:адрес(?:' + SP + '+(?:регистрации|проживания|места' + SP + '+жительства|доставки|клиента))?|прописка|address))' +
    '(' + SP + '*:' + SP + '*)([^\\n;]+)', 'gi');

  function passAddress(s, ctx) {
    return sub(s, ADDR_RE, function (m, str) {
      if (RE_LETTER.test(ch(str, m.index - 1))) return null;
      var raw = m[3];
      var cut = tailLen(raw, /[\s.,]/);
      var tail = raw.slice(raw.length - cut);
      var core = raw.slice(0, raw.length - cut);
      if (!core) return null;
      var plain = core.replace(SLOT_RE, '');
      if (!/[0-9A-Za-zА-Яа-яЁё]/.test(plain)) return null; // уже замаскировано
      if (/^[»"'”)\]]/.test(core)) return null; // «Поле "адрес:" обязательно»
      if (/^(?:https?:\/\/|www\.|\/|(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s)/i.test(core)) return null; // URL, путь API
      if (/^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?$/.test(core)) return null; // IP-адрес
      var first = /^[A-Za-zА-Яа-яЁё]+/.exec(core);
      if (first && hasOwn(NON_SECRET_WORDS, first[0].toLowerCase())) return null; // «address: string»
      return m[1] + m[2] + ctx.put('АДРЕС', core) + tail;
    });
  }

  var PASSES = [
    passSecretPatterns,
    passBearer,
    passSecretKeywords,
    passCvv,
    passEmail,
    passNumbers,
    passPassport,
    passInn, // до телефонов: 9 цифр после «ИНН/STIR» — это ИНН, а не номер оператора
    passPhones,
    passFio,
    passAddress
  ];

  // ---------------------------------------------------------------------------
  // Публичное API
  // ---------------------------------------------------------------------------
  function mask(text, state) {
    var st = ensureState(state);
    var src = text == null ? '' : String(text);
    var ctx = new Ctx(st);
    var s = src.replace(PROTECT_RE, function (m) {
      if (m.charAt(0) === '[') ctx.existing[m] = true;
      return ctx.hold(m);
    });
    for (var i = 0; i < PASSES.length; i++) s = PASSES[i](s, ctx);
    return { text: ctx.restore(s), state: st, found: ctx.found };
  }

  function unmaskDepth(text, st, depth) {
    return text.replace(UNMASK_RE, function (m, type, n) {
      if (hasOwn(st.map, m)) {
        var v = String(st.map[m]);
        return depth < 3 && v.indexOf('[') >= 0 ? unmaskDepth(v, st, depth + 1) : v;
      }
      if (type === 'СЕКРЕТ') {
        var max = st.counters && typeof st.counters === 'object' ? (st.counters['СЕКРЕТ'] | 0) : 0;
        var k = parseInt(n, 10);
        if (k >= 1 && k <= max) return SECRET_HIDDEN;
      }
      return m;
    });
  }

  function unmask(text, state) {
    if (text == null) return '';
    var s = String(text);
    if (!state || typeof state !== 'object' || !state.map || typeof state.map !== 'object') return s;
    return unmaskDepth(s, state, 0);
  }

  // ---------------------------------------------------------------------------
  // spans(text) — где в исходном тексте стоят чувствительные значения.
  // Нужен для скриншотов: распознанный текст строки → диапазоны → прямоугольники слов.
  // Маскирование заменяет значения токенами и не трогает остальной текст, поэтому выход
  // раскладывается на «литерал, токен, литерал…» и сопоставляется с исходником.
  // Если сопоставить не удалось — вся строка считается чувствительной (лучше закрасить лишнее).
  // ---------------------------------------------------------------------------
  var SPANS_MAX_LEN = 600;
  var SPANS_MAX_TOKENS = 8;
  function escRe(x) { return x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
  function spans(text) {
    var src = text == null ? '' : String(text);
    if (!src) return [];
    var st = newState();
    var r = mask(src, st);
    if (!r.found.length) return [];
    var whole = [{ start: 0, end: src.length, type: r.found[0].type }];
    if (src.length > SPANS_MAX_LEN) return whole;
    var typeOf = {};
    for (var i = 0; i < r.found.length; i++) typeOf[r.found[i].token] = r.found[i].type;
    var parts = []; // чередование: литерал, токен, литерал, …, литерал
    var lit = '';
    var out = r.text;
    var re = /\[[^\[\]\s]{1,40}\]/g;
    var last = 0;
    var m;
    while ((m = re.exec(out))) {
      if (!hasOwn(typeOf, m[0])) continue;
      lit += out.slice(last, m.index);
      parts.push(lit, m[0]);
      lit = '';
      last = m.index + m[0].length;
    }
    parts.push(lit + out.slice(last));
    var tokens = (parts.length - 1) / 2;
    if (!tokens || tokens > SPANS_MAX_TOKENS) return whole;
    // Значение восстанавливаемого токена известно точно (state.map) — ищем его самого, без догадок.
    // Для CVV и секретов значение не хранится: группа подбирается и затем проверяется маскированием.
    var exact = '^' + escRe(parts[0]);
    for (var k = 1; k < parts.length; k += 2) {
      var tok = parts[k];
      exact += (hasOwn(st.map, tok) ? '(' + escRe(String(st.map[tok])) + ')' : '([\\s\\S]+?)') + escRe(parts[k + 1]);
    }
    var mm = new RegExp(exact + '$').exec(src);
    if (!mm) return whole;
    var res = [];
    var pos = parts[0].length;
    for (var g = 1; g <= tokens; g++) {
      var val = mm[g];
      var t = parts[2 * g - 1];
      var type = typeOf[t];
      if (!hasOwn(st.map, t)) { // проверка подобранной группы: она сама по себе должна маскироваться тем же типом
        var chk = mask(val, newState());
        var okType = false;
        for (var c = 0; c < chk.found.length; c++) if (chk.found[c].type === type) okType = true;
        if (!okType) return whole;
      }
      res.push({ start: pos, end: pos + val.length, type: type });
      pos += val.length + parts[2 * g].length;
    }
    return res;
  }

  function plural(n, forms) {
    var a = Math.abs(n) % 100;
    var b = a % 10;
    if (a > 10 && a < 20) return forms[2];
    if (b === 1) return forms[0];
    if (b > 1 && b < 5) return forms[1];
    return forms[2];
  }

  function summarize(found) {
    if (!Array.isArray(found) || !found.length) return '';
    var counts = {};
    var seen = {};
    for (var i = 0; i < found.length; i++) {
      var f = found[i];
      if (!f || !hasOwn(TYPES, f.type)) continue;
      if (f.type !== 'CVV' && f.token) {
        if (hasOwn(seen, f.token)) continue;
        seen[f.token] = true;
      }
      counts[f.type] = (counts[f.type] || 0) + 1;
    }
    var parts = [];
    for (var j = 0; j < TYPE_ORDER.length; j++) {
      var type = TYPE_ORDER[j];
      if (counts[type]) parts.push(counts[type] + ' ' + plural(counts[type], TYPES[type].forms));
    }
    return parts.length ? 'Замаскировано: ' + parts.join(', ') : '';
  }

  return Object.freeze({
    mask: mask,
    unmask: unmask,
    newState: newState,
    summarize: summarize,
    spans: spans,
    TYPES: TYPES,
    // шаблон «уже замаскированного» (токены, [CVV], служебные символы) — для второго слоя на сервере
    PROTECT_SOURCE: PROTECT_RE.source
  });
}));
