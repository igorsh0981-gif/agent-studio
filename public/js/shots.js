/**
 * Скриншоты к задаче: распознавание текста и закраска персональных данных на устройстве.
 *
 * Исходный скриншот не покидает устройство. Текст на нём распознаётся в браузере (tesseract.js,
 * файлы с нашего сервера), найденные шаблоном маскирования (window.Mask.spans) значения
 * закрашиваются автоматически, остальное пользователь закрашивает сам. На сервер уходит
 * только закрашенная копия, перерисованная на canvas (без EXIF и прочих метаданных).
 *
 * Классический скрипт (веб-студия и Mini App): window.Shots.
 *   Shots.edit(file)            → Promise<result | null>   (null — пользователь отменил)
 *   Shots.filesFromClipboard(e) → File[] изображений из события paste
 *   Shots.filesFromDrop(e)      → File[] изображений из события drop
 *   Shots.MAX_COUNT             → сколько скриншотов можно приложить к задаче
 *   result = { mediaType, data (base64), width, height, url (blob: для миниатюры), redaction }
 */
(function () {
  'use strict';

  var MAX_COUNT = 4;
  var SEND_SIDE = 1568;          // большая сторона отправляемой копии
  var OCR_SIDE = 2400;           // большая сторона для распознавания
  var MAX_BYTES = 1400 * 1024;   // предел отправляемой копии
  var MAX_INPUT_BYTES = 25 * 1024 * 1024;
  var PAD = 4;                   // запас вокруг найденного слова, px отправляемой копии
  var MIN_BOX = 6;
  var IDLE_MS = 120000;
  var OCR_TIMEOUT_MS = 90000;
  var MAX_PIXELS = 40e6;
  var editors = new Set(); // открытые редакторы — закрываются при выходе из аккаунта

  // ── Распознавание текста ──────────────────────────────────────────────────
  var ocr = { promise: null, worker: null, idle: null, progress: null };

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = src;
      s.async = true;
      s.onload = function () { resolve(); };
      s.onerror = function () { reject(new Error('Не удалось загрузить ' + src)); };
      document.head.appendChild(s);
    });
  }

  function getWorker() {
    clearTimeout(ocr.idle); // идёт новое распознавание — воркер не выгружаем
    if (ocr.worker) return Promise.resolve(ocr.worker);
    if (!ocr.promise) {
      ocr.promise = fetch('/vendor/ocr/version.json', { credentials: 'same-origin' })
        .then(function (r) { if (!r.ok) throw new Error('OCR недоступен'); return r.json(); })
        .then(function (info) {
          var base = '/vendor/ocr/' + encodeURIComponent(info.version);
          var ready = window.Tesseract ? Promise.resolve() : loadScript(base + '/tesseract.min.js');
          return ready.then(function () {
            return window.Tesseract.createWorker(info.langs.join('+'), 1 /* LSTM */, {
              workerPath: base + '/worker.min.js',
              corePath: base + '/core',
              langPath: base + '/lang',
              workerBlobURL: false,
              gzip: true,
              cachePath: 'agent-studio-ocr-' + info.version, // кэш моделей в IndexedDB — по версии
              logger: function (m) { if (ocr.progress) ocr.progress(m); },
            });
          });
        })
        .then(function (w) { ocr.worker = w; return w; })
        .catch(function (e) { ocr.promise = null; throw e; });
    }
    return ocr.promise;
  }

  /** Завис или упал — выгружаем сразу, следующий скриншот поднимет свежий воркер. */
  function killWorker() {
    clearTimeout(ocr.idle);
    var w = ocr.worker;
    ocr.worker = null;
    ocr.promise = null;
    if (w) w.terminate().catch(function () {});
  }

  /** Площадь пересечения к площади объединения: почти совпадающие закраски не дублируем. */
  function iou(a, b) {
    var x = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
    var y = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
    var inter = x * y;
    var uni = a.w * a.h + b.w * b.h - inter;
    return uni > 0 ? inter / uni : 0;
  }
  function inside(a, b) { return a.x >= b.x && a.y >= b.y && a.x + a.w <= b.x + b.w && a.y + a.h <= b.y + b.h; }
  /** Добавить закраски, пропуская те, что уже закрыты включённой закраской или почти совпадают с ней. */
  function addUnique(boxes, list) {
    var added = [];
    list.forEach(function (b) {
      var dup = boxes.concat(added).some(function (o) { return o.on && (inside(b, o) || iou(b, o) > 0.7); });
      if (!dup) added.push(b);
    });
    added.forEach(function (b) { boxes.push(b); });
    return added;
  }

  function releaseLater() {
    clearTimeout(ocr.idle);
    ocr.idle = setTimeout(function () {
      var w = ocr.worker;
      ocr.worker = null;
      ocr.promise = null;
      if (w) w.terminate().catch(function () {});
    }, IDLE_MS);
  }

  // Цифры, которые OCR часто путает с буквами, — только внутри «цифровых» слов (длина не меняется)
  var DIGIT_LIKE = { 'O': '0', 'o': '0', 'О': '0', 'о': '0', 'D': '0', 'I': '1', 'l': '1', '|': '1', 'З': '3', 'з': '3' };
  function normWord(t) {
    var digits = (t.match(/\d/g) || []).length;
    var alnum = (t.match(/[0-9A-Za-zА-Яа-яЁё|]/g) || []).length;
    if (digits < 2 || digits * 2 < alnum) return t;
    return t.replace(/[OoОоDIl|Зз]/g, function (ch) { return DIGIT_LIKE[ch]; });
  }
  var CURRENCY_RE = /(сум|so['ʻ‘’`]?m|uzs|usd|eur|rub|руб|\$|€|₽|сўм)/i;
  var DOB_RE = /(рожд|tug['ʻ‘’`]?il|birth|д\.?\s?р\.)/i;

  /** Слова строк OCR → тексты для маскирования; диапазоны → прямоугольники (по строкам). */
  function findBoxes(blocks, k) {
    var boxes = [];
    var Mask = window.Mask;
    var lines = []; // { words: [{ t, bb }], para }
    (blocks || []).forEach(function (b, bi) {
      (b.paragraphs || []).forEach(function (p, pi) {
        (p.lines || []).forEach(function (ln) {
          var ws = (ln.words || []).map(function (w) { return { t: normWord(String(w.text || '').trim()), bb: w.bbox }; })
            .filter(function (w) { return w.t && w.bb; });
          if (ws.length) lines.push({ words: ws, para: bi + ':' + pi });
        });
      });
    });
    function boxOf(list, type, auto) {
      var r = null;
      list.forEach(function (w) {
        if (!r) r = { x0: w.bb.x0, y0: w.bb.y0, x1: w.bb.x1, y1: w.bb.y1 };
        r.x0 = Math.min(r.x0, w.bb.x0); r.y0 = Math.min(r.y0, w.bb.y0);
        r.x1 = Math.max(r.x1, w.bb.x1); r.y1 = Math.max(r.y1, w.bb.y1);
      });
      if (r) boxes.push({ x: r.x0 * k - PAD, y: r.y0 * k - PAD, w: (r.x1 - r.x0) * k + 2 * PAD, h: (r.y1 - r.y0) * k + 2 * PAD, auto: auto !== false, on: true, type: type });
    }
    // Текст из группы строк: сep — разделитель строк; в строке большой разрыв → « | » (ячейки таблицы)
    function run(group, sep) {
      var text = '';
      var words = [];
      group.forEach(function (ln, li) {
        var h = 0;
        ln.words.forEach(function (w) { h = Math.max(h, w.bb.y1 - w.bb.y0); });
        ln.words.forEach(function (w, wi) {
          if (text) {
            var gap = wi ? w.bb.x0 - ln.words[wi - 1].bb.x1 : 0;
            text += wi === 0 ? sep : (gap > Math.max(h * 1.5, 24) ? ' | ' : ' ');
          }
          var st = text.length;
          text += w.t;
          words.push({ st: st, en: text.length, li: li, w: w });
        });
      });
      if (!text || !Mask || typeof Mask.spans !== 'function') return;
      Mask.spans(text).forEach(function (sp) {
        var perLine = {};
        words.forEach(function (x) {
          if (x.st >= sp.end || x.en <= sp.start) return;
          (perLine[x.li] = perLine[x.li] || []).push(x.w);
        });
        Object.keys(perLine).forEach(function (li) { boxOf(perLine[li], sp.type); });
      });
    }
    // 1) каждая строка отдельно (ячейки разделены); 2) абзац целиком (ФИО и номера на двух строках)
    lines.forEach(function (ln) { run([ln], '\n'); });
    var paras = {};
    lines.forEach(function (ln) { (paras[ln.para] = paras[ln.para] || []).push(ln); });
    Object.keys(paras).forEach(function (key) { if (paras[key].length > 1) run(paras[key], ' '); });
    // 3) страховка: длинные цифровые последовательности (≥ 7 цифр подряд через пробелы/точки/дефисы),
    //    кроме сумм рядом с валютой; машиночитаемые строки паспорта (<<); даты рядом с «рождения»
    lines.forEach(function (ln) {
      var line = ln.words.map(function (w) { return w.t; }).join(' ');
      if (/<</.test(line)) { boxOf(ln.words, 'ПАСПОРТ'); return; }
      var dob = DOB_RE.test(line);
      var runW = [];
      var flush = function () {
        if (!runW.length) return;
        var txt = runW.map(function (w) { return w.t; }).join(' ');
        var digits = (txt.match(/\d/g) || []).length;
        var isDate = /\b\d{1,2}[./-]\d{1,2}[./-]\d{2,4}\b/.test(txt);
        var money = CURRENCY_RE.test(line) && /^\d{1,3}([ \u00a0]\d{3})*([.,]\d{1,2})?$/.test(txt);
        if ((digits >= 7 && !money && !isDate) || (dob && isDate)) boxOf(runW, isDate ? 'ДАТА' : 'НОМЕР');
        runW = [];
      };
      ln.words.forEach(function (w) {
        if (/^[+(]?[\d*•·.\-/()]*\d[\d*•·.\-/()]*[,.;:]?$/.test(w.t) || (/\d{5,}/.test(w.t) && /^[A-ZА-Я]{0,3}\d+$/i.test(w.t))
          || (/^[A-Z0-9<]{9,}$/.test(w.t) && (w.t.match(/\d/g) || []).length >= 7)) runW.push(w); // и вторая строка MRZ без «<<»
        else flush();
      });
      flush();
    });
    return boxes;
  }

  // ── Изображения ───────────────────────────────────────────────────────────
  function isImage(f) { return !!f && /^image\//.test(f.type || ''); }

  function filesFromClipboard(e) {
    var out = [];
    var items = (e.clipboardData && e.clipboardData.items) || [];
    for (var i = 0; i < items.length; i++) {
      if (items[i].kind === 'file') {
        var f = items[i].getAsFile();
        if (isImage(f)) out.push(f);
      }
    }
    return out;
  }

  function filesFromDrop(e) {
    var list = (e.dataTransfer && e.dataTransfer.files) || [];
    var out = [];
    for (var i = 0; i < list.length; i++) if (isImage(list[i])) out.push(list[i]);
    return out;
  }

  function decode(file) {
    if (file.size > MAX_INPUT_BYTES) return Promise.reject(new Error('Файл больше 25 МБ'));
    if (window.createImageBitmap) {
      return createImageBitmap(file).catch(function () { return decodeViaImg(file); });
    }
    return decodeViaImg(file);
  }
  function decodeViaImg(file) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = function () { URL.revokeObjectURL(url); reject(new Error('Не удалось открыть изображение')); };
      img.src = url;
    });
  }
  function scaled(src, side, allowUp) {
    var w = src.width;
    var h = src.height;
    var k = side / Math.max(w, h);
    if (!allowUp) k = Math.min(1, k);
    var c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w * k));
    c.height = Math.max(1, Math.round(h * k));
    var g = c.getContext('2d');
    g.fillStyle = '#ffffff'; // прозрачные области — белым, чтобы JPEG не почернел
    g.fillRect(0, 0, c.width, c.height);
    g.drawImage(src, 0, 0, c.width, c.height);
    return c;
  }
  function toBlob(canvas, type, q) {
    return new Promise(function (resolve) { canvas.toBlob(resolve, type, q); });
  }
  function blobToBase64(blob) {
    return new Promise(function (resolve, reject) {
      var r = new FileReader();
      r.onload = function () { resolve(String(r.result).replace(/^data:[^,]*,/, '')); };
      r.onerror = function () { reject(new Error('Не удалось прочитать изображение')); };
      r.readAsDataURL(blob);
    });
  }

  // ── Редактор ──────────────────────────────────────────────────────────────
  var TYPE_LABEL = { 'НОМЕР': 'длинный номер', 'ДАТА': 'дата рождения', 'ТЕКСТ': 'текст', 'КАРТА': 'номер карты', 'ТЕЛЕФОН': 'телефон', 'ФИО': 'ФИО', 'ПИНФЛ': 'ПИНФЛ', 'ПАСПОРТ': 'паспорт', 'СЧЁТ': 'счёт', 'ИНН': 'ИНН', 'EMAIL': 'e-mail', 'АДРЕС': 'адрес', 'СЕКРЕТ': 'секрет', 'CVV': 'CVV' };

  function el(tag, attrs, kids) {
    var n = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) {
      if (k === 'text') n.textContent = attrs[k];
      else n.setAttribute(k, attrs[k]);
    });
    (kids || []).forEach(function (c) { if (c) n.appendChild(c); });
    return n;
  }

  // Политика администратора. Не удалось узнать (нет сети, сессия обновляется) — самый строгий вариант:
  // автопоиск обязателен; выключенные скриншоты всё равно отклонит сервер.
  var STRICT = { enabled: true, requireOcr: true, maxCount: MAX_COUNT };
  var policyCache = { at: 0, value: null };
  function policy() {
    if (policyCache.value && Date.now() - policyCache.at < 60000) return Promise.resolve(policyCache.value);
    return fetch('/api/screenshots/policy', { credentials: 'same-origin', cache: 'no-store' })
      .then(function (r) { if (!r.ok) throw new Error('policy ' + r.status); return r.json(); })
      .then(function (v) {
        var p = { enabled: v.enabled !== false, requireOcr: v.requireOcr !== false, maxCount: MAX_COUNT };
        policyCache = { at: Date.now(), value: p };
        return p;
      }, function () { return STRICT; });
  }

  function edit(file) {
    if (!isImage(file)) return Promise.reject(new Error('Это не изображение'));
    var pol = null;
    return policy().then(function (p) {
      pol = p;
      if (!p.enabled) throw new Error('скриншоты к задачам отключены администратором');
      return decode(file);
    }).then(function (src) {
      if (src.width * src.height > MAX_PIXELS) {
        if (src.close) try { src.close(); } catch (e) { /* ImageBitmap */ }
        throw new Error('изображение больше 40 мегапикселей');
      }
      var work = scaled(src, SEND_SIDE);
      var big = Math.max(src.width, src.height);
      // мелкий текст распознаётся лучше в увеличенном виде; крупный — в исходном разрешении до OCR_SIDE
      var forOcr = big < 1000 ? scaled(src, Math.min(OCR_SIDE, big * 2), true) : big > SEND_SIDE ? scaled(src, OCR_SIDE) : work;
      var kOcr = work.width / forOcr.width; // координаты распознавания → координаты отправляемой копии
      if (src.close) try { src.close(); } catch (e) { /* ImageBitmap */ }
      return openEditor(work, forOcr, kOcr, !!pol.requireOcr);
    });
  }

  function openEditor(work, forOcr, kOcr, requireOcr) {
    return new Promise(function (resolve) {
      var prevFocus = document.activeElement;
      var boxes = [];
      var history = [];
      var ocrState = 'running';
      var drag = null;
      var done = false;

      var title = el('h2', { id: 'shots-title', class: 'shots-title', text: 'Закрасьте персональные данные' });
      var status = el('p', { class: 'shots-status', 'aria-live': 'polite', text: 'Готовлю распознавание текста…' });
      var canvas = el('canvas', { class: 'shots-canvas', width: String(work.width), height: String(work.height), 'aria-label': 'Скриншот. Проведите по области, чтобы закрасить её; нажмите на закраску, чтобы снять.' });
      var stage = el('div', { class: 'shots-stage' }, [canvas]);
      var undoBtn = el('button', { type: 'button', class: 'shots-btn', 'data-a': 'undo', text: '↶ Отменить действие' });
      var allBtn = el('button', { type: 'button', class: 'shots-btn', 'data-a': 'all', text: '▇ Закрасить весь текст' });
      allBtn.disabled = true;
      var zoomBtn = el('button', { type: 'button', class: 'shots-btn', 'data-a': 'zoom', 'aria-pressed': 'false', text: '🔍 Увеличить' });
      var moveBtn = el('button', { type: 'button', class: 'shots-btn', 'data-a': 'move', 'aria-pressed': 'false', text: '✋ Двигать' });
      moveBtn.hidden = true;
      var help = el('span', { class: 'shots-help', text: 'Проведите по области — закрасится. Нажмите на закраску — снимется.' });
      var check = el('input', { type: 'checkbox', id: 'shots-confirm' });
      check.disabled = true;
      var confirmRow = el('label', { class: 'shots-confirm', for: 'shots-confirm' }, [check, el('span', { text: 'Я проверил: персональных данных на скриншоте не осталось' })]);
      var cancelBtn = el('button', { type: 'button', class: 'shots-btn', 'data-a': 'cancel', text: 'Отмена' });
      var okBtn = el('button', { type: 'button', class: 'shots-btn primary', 'data-a': 'ok', text: 'Прикрепить' });
      okBtn.disabled = true;
      var panel = el('div', { class: 'shots-panel' }, [
        el('header', { class: 'shots-head' }, [title, status]),
        stage,
        el('div', { class: 'shots-tools' }, [undoBtn, allBtn, zoomBtn, moveBtn, help]),
        confirmRow,
        el('footer', { class: 'shots-foot' }, [cancelBtn, okBtn]),
      ]);
      var overlay = el('div', { class: 'shots-overlay', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'shots-title' }, [panel]);
      // остальная страница недоступна для фокуса и экранного диктора, пока открыт редактор
      var inerted = [];
      Array.prototype.forEach.call(document.body.children, function (c) {
        if (c !== overlay && !c.inert) { c.inert = true; inerted.push(c); }
      });
      document.body.appendChild(overlay);
      cancelBtn.focus();
      var words = []; // все распознанные слова (для «Закрасить весь текст»)
      var moveMode = false;

      var g = canvas.getContext('2d');
      function draw() {
        g.drawImage(work, 0, 0);
        boxes.forEach(function (b) {
          if (b.on) {
            g.fillStyle = '#000';
            g.fillRect(b.x, b.y, b.w, b.h);
          } else {
            g.save();
            g.setLineDash([6, 4]);
            g.lineWidth = 2;
            g.strokeStyle = '#e0352b';
            g.strokeRect(b.x, b.y, b.w, b.h);
            g.restore();
          }
        });
        if (drag && drag.moved) {
          var r = rectOf(drag);
          g.save();
          g.fillStyle = 'rgba(0,0,0,.55)';
          g.fillRect(r.x, r.y, r.w, r.h);
          g.restore();
        }
        undoBtn.disabled = !history.length;
      }
      function rectOf(d) {
        return { x: Math.min(d.x0, d.x1), y: Math.min(d.y0, d.y1), w: Math.abs(d.x1 - d.x0), h: Math.abs(d.y1 - d.y0) };
      }
      function pt(e) {
        var r = canvas.getBoundingClientRect();
        return { x: (e.clientX - r.left) * (canvas.width / r.width), y: (e.clientY - r.top) * (canvas.height / r.height) };
      }
      function hit(p) {
        for (var i = boxes.length - 1; i >= 0; i--) {
          var b = boxes[i];
          if (p.x >= b.x && p.x <= b.x + b.w && p.y >= b.y && p.y <= b.y + b.h) return b;
        }
        return null;
      }
      function counts() {
        var on = boxes.filter(function (b) { return b.on; });
        return { auto: on.filter(function (b) { return b.auto; }).length, manual: on.filter(function (b) { return !b.auto; }).length };
      }
      function summary() {
        var byType = {};
        boxes.forEach(function (b) { if (b.auto) byType[b.type] = (byType[b.type] || 0) + 1; });
        return Object.keys(byType).map(function (t) { return (TYPE_LABEL[t] || t) + ' — ' + byType[t]; }).join(', ');
      }
      function setStatus(text) { status.textContent = text; }
      function syncOk() { okBtn.disabled = !(check.checked && ocrState !== 'running' && (ocrState === 'ok' || !requireOcr)); }

      canvas.addEventListener('pointerdown', function (e) {
        if (moveMode) return;
        if (e.button !== undefined && e.button !== 0) return;
        var p = pt(e);
        drag = { x0: p.x, y0: p.y, x1: p.x, y1: p.y, moved: false, target: hit(p) };
        try { canvas.setPointerCapture(e.pointerId); } catch (err) { /* старые WebView */ }
        e.preventDefault();
      });
      canvas.addEventListener('pointermove', function (e) {
        if (!drag) return;
        var p = pt(e);
        drag.x1 = p.x; drag.y1 = p.y;
        if (Math.abs(drag.x1 - drag.x0) > MIN_BOX || Math.abs(drag.y1 - drag.y0) > MIN_BOX) drag.moved = true;
        draw();
      });
      function finishDrag() {
        if (!drag) return;
        var d = drag;
        drag = null;
        if (d.moved) {
          var r = rectOf(d);
          if (r.w >= MIN_BOX && r.h >= MIN_BOX) {
            var b = { x: r.x, y: r.y, w: r.w, h: r.h, auto: false, on: true, type: '' };
            boxes.push(b);
            history.push({ kind: 'add', box: b });
            check.checked = false; // после правки подтверждение — заново
          }
        } else if (d.target) {
          d.target.on = !d.target.on;
          history.push({ kind: 'toggle', box: d.target });
          check.checked = false;
        }
        syncOk();
        draw();
      }
      canvas.addEventListener('pointerup', finishDrag);
      canvas.addEventListener('pointercancel', function () { drag = null; draw(); });

      function undo() {
        var h = history.pop();
        if (!h) return;
        if (h.kind === 'add') boxes.splice(boxes.indexOf(h.box), 1);
        else if (h.kind === 'batch') h.boxes.forEach(function (b) { boxes.splice(boxes.indexOf(b), 1); });
        else h.box.on = !h.box.on;
        check.checked = false;
        syncOk();
        draw();
      }
      function close(result) {
        if (done) return;
        done = true;
        clearTimeout(ocrTimer);
        editors.delete(api);
        ocr.progress = null;
        document.removeEventListener('keydown', onKey, true);
        overlay.remove();
        inerted.forEach(function (c) { c.inert = false; });
        if (prevFocus && prevFocus.focus) try { prevFocus.focus(); } catch (e) { /* элемент удалён */ }
        resolve(result);
      }
      function onKey(e) {
        if (e.key === 'Escape') { e.preventDefault(); close(null); }
        else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); undo(); }
        else if (e.key === 'Tab') { // фокус не выходит из окна
          var f = overlay.querySelectorAll('button:not([disabled]), input:not([disabled])');
          if (!f.length) return;
          var first = f[0];
          var last = f[f.length - 1];
          if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
          else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
        }
      }
      document.addEventListener('keydown', onKey, true);
      var api = { close: function () { close(null); } };
      editors.add(api);
      undoBtn.addEventListener('click', undo);
      allBtn.addEventListener('click', function () {
        var added = words.map(function (w) {
          return { x: w.x0 * kOcr - PAD, y: w.y0 * kOcr - PAD, w: (w.x1 - w.x0) * kOcr + 2 * PAD, h: (w.y1 - w.y0) * kOcr + 2 * PAD, auto: false, on: true, type: 'ТЕКСТ' };
        });
        added = addUnique(boxes, added);
        if (!added.length) { setStatus('Весь распознанный текст уже закрашен.'); return; }
        history.push({ kind: 'batch', boxes: added });
        check.checked = false;
        syncOk();
        draw();
      });
      zoomBtn.addEventListener('click', function () {
        var on = !stage.classList.contains('zoomed');
        if (on) canvas.style.width = Math.round(canvas.getBoundingClientRect().width * 2) + 'px';
        else canvas.style.width = '';
        stage.classList.toggle('zoomed', on);
        zoomBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
        zoomBtn.textContent = on ? '🔍 Уменьшить' : '🔍 Увеличить';
        moveBtn.hidden = !on;
        if (!on && moveMode) moveBtn.click();
      });
      moveBtn.addEventListener('click', function () {
        moveMode = !moveMode;
        moveBtn.setAttribute('aria-pressed', moveMode ? 'true' : 'false');
        canvas.classList.toggle('moving', moveMode);
        help.textContent = moveMode ? 'Режим просмотра: двигайте изображение. Нажмите «Двигать» ещё раз, чтобы закрашивать.' : 'Проведите по области — закрасится. Нажмите на закраску — снимется.';
      });
      cancelBtn.addEventListener('click', function () { close(null); });
      check.addEventListener('change', syncOk);
      okBtn.addEventListener('click', function () {
        if (okBtn.disabled) return;
        okBtn.disabled = true;
        okBtn.textContent = 'Готовлю…';
        exportImage(work, boxes).then(function (out) {
          var c = counts();
          out.redaction = { auto: c.auto, manual: c.manual, ocr: ocrState, confirmed: true };
          close(out);
        }).catch(function (err) {
          okBtn.textContent = 'Прикрепить';
          syncOk();
          setStatus('Не удалось подготовить скриншот: ' + err.message);
        });
      });
      draw();

      // Автопоиск
      ocr.progress = function (m) {
        if (done || !m) return;
        var pct = typeof m.progress === 'number' ? Math.round(m.progress * 100) : null;
        if (m.status === 'recognizing text') setStatus('Ищу персональные данные на скриншоте… ' + (pct != null ? pct + '%' : ''));
        else if (/load|initializ/.test(m.status || '')) setStatus('Загружаю распознавание текста (первый раз — несколько мегабайт)… ' + (pct != null ? pct + '%' : ''));
      };
      var ocrTimer = setTimeout(function () { killWorker(); failOcr(new Error('timeout')); }, OCR_TIMEOUT_MS);
      getWorker()
        .then(function (w) { return w.recognize(forOcr, {}, { blocks: true, text: false }); })
        .then(function (r) { applyOcr(r && r.data && r.data.blocks); }, failOcr)
        .then(releaseLater, releaseLater);
      function applyOcr(blocks) {
        if (done || ocrState !== 'running') return;
        clearTimeout(ocrTimer);
        (blocks || []).forEach(function (b) { (b.paragraphs || []).forEach(function (p) { (p.lines || []).forEach(function (ln) {
          (ln.words || []).forEach(function (w) { if (w.bbox && String(w.text || '').trim()) words.push(w.bbox); });
        }); }); });
        allBtn.disabled = !words.length;
        var found = addUnique(boxes, findBoxes(blocks, kOcr));
        ocrState = 'ok';
        check.disabled = false;
        setStatus(found.length
          ? 'Закрашено автоматически: ' + summary() + '. Проверьте скриншот и закрасьте то, что пропущено (лица, подписи, QR-коды, суммы — по необходимости).'
          : 'Автоматически ничего не найдено. Проверьте скриншот и закрасьте персональные данные сами.');
        syncOk();
        draw();
      }
      function failOcr(err) {
        if (done || ocrState !== 'running') return;
        clearTimeout(ocrTimer);
        ocrState = /загрузить|недоступен|Failed|fetch|network/i.test(String(err && err.message)) ? 'unavailable' : 'failed';
        if (requireOcr) {
          setStatus('Автопоиск не сработал на этом устройстве, а в студии разрешены только скриншоты после автопоиска. Попробуйте ещё раз или с другого устройства.');
        } else {
          check.disabled = false;
          setStatus('Автопоиск недоступен на этом устройстве — закрасьте персональные данные вручную.');
        }
        syncOk();
      }
    });
  }

  function exportImage(work, boxes) {
    var c = document.createElement('canvas');
    c.width = work.width;
    c.height = work.height;
    var g = c.getContext('2d');
    g.drawImage(work, 0, 0);
    g.fillStyle = '#000';
    boxes.forEach(function (b) {
      if (!b.on) return;
      var x = Math.max(0, Math.floor(b.x));
      var y = Math.max(0, Math.floor(b.y));
      g.fillRect(x, y, Math.ceil(b.x + b.w) - x, Math.ceil(b.y + b.h) - y);
    });
    return toBlob(c, 'image/png').then(function (blob) {
      if (blob && blob.size <= MAX_BYTES) return { blob: blob, type: 'image/png' };
      return toBlob(c, 'image/jpeg', 0.9).then(function (j) {
        if (j && j.size <= MAX_BYTES) return { blob: j, type: 'image/jpeg' };
        return toBlob(c, 'image/jpeg', 0.75).then(function (j2) {
          if (!j2 || j2.size > MAX_BYTES) throw new Error('скриншот слишком большой');
          return { blob: j2, type: 'image/jpeg' };
        });
      });
    }).then(function (r) {
      return blobToBase64(r.blob).then(function (b64) {
        return { mediaType: r.type, data: b64, width: c.width, height: c.height, url: URL.createObjectURL(r.blob) };
      });
    });
  }

  /** Закрыть открытые редакторы (выход из аккаунта, истекшая сессия): исходный скриншот не остаётся на экране. */
  function closeAll() { Array.from(editors).forEach(function (e) { e.close(); }); }

  window.Shots = Object.freeze({
    MAX_COUNT: MAX_COUNT,
    closeAll: closeAll,
    _addUnique: addUnique,
    policy: policy,
    edit: edit,
    filesFromClipboard: filesFromClipboard,
    filesFromDrop: filesFromDrop,
    isImage: isImage,
    _findBoxes: findBoxes, // для тестов
  });
}());
