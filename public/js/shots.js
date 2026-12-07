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
              logger: function (m) { if (ocr.progress) ocr.progress(m); },
            });
          });
        })
        .then(function (w) { ocr.worker = w; return w; })
        .catch(function (e) { ocr.promise = null; throw e; });
    }
    return ocr.promise;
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

  /** Слова абзаца → текст; диапазоны маскирования → прямоугольники (по строкам). */
  function findBoxes(blocks, k) {
    var boxes = [];
    if (!window.Mask || typeof window.Mask.spans !== 'function') return boxes;
    (blocks || []).forEach(function (b) {
      (b.paragraphs || []).forEach(function (p) {
        var text = '';
        var words = [];
        (p.lines || []).forEach(function (ln, li) {
          (ln.words || []).forEach(function (w) {
            var t = String(w.text || '').trim();
            if (!t) return;
            if (text) text += ' ';
            var st = text.length;
            text += t;
            words.push({ st: st, en: text.length, li: li, bb: w.bbox });
          });
        });
        if (!text) return;
        window.Mask.spans(text).forEach(function (sp) {
          var perLine = {};
          words.forEach(function (x) {
            if (x.st >= sp.end || x.en <= sp.start) return;
            var r = perLine[x.li];
            if (!r) perLine[x.li] = r = { x0: x.bb.x0, y0: x.bb.y0, x1: x.bb.x1, y1: x.bb.y1 };
            r.x0 = Math.min(r.x0, x.bb.x0); r.y0 = Math.min(r.y0, x.bb.y0);
            r.x1 = Math.max(r.x1, x.bb.x1); r.y1 = Math.max(r.y1, x.bb.y1);
          });
          Object.keys(perLine).forEach(function (li) {
            var r = perLine[li];
            boxes.push({
              x: r.x0 * k - PAD, y: r.y0 * k - PAD, w: (r.x1 - r.x0) * k + 2 * PAD, h: (r.y1 - r.y0) * k + 2 * PAD,
              auto: true, on: true, type: sp.type,
            });
          });
        });
      });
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
  function scaled(src, side) {
    var w = src.width;
    var h = src.height;
    var k = Math.min(1, side / Math.max(w, h));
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
  var TYPE_LABEL = { 'КАРТА': 'номер карты', 'ТЕЛЕФОН': 'телефон', 'ФИО': 'ФИО', 'ПИНФЛ': 'ПИНФЛ', 'ПАСПОРТ': 'паспорт', 'СЧЁТ': 'счёт', 'ИНН': 'ИНН', 'EMAIL': 'e-mail', 'АДРЕС': 'адрес', 'СЕКРЕТ': 'секрет', 'CVV': 'CVV' };

  function el(tag, attrs, kids) {
    var n = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) {
      if (k === 'text') n.textContent = attrs[k];
      else n.setAttribute(k, attrs[k]);
    });
    (kids || []).forEach(function (c) { if (c) n.appendChild(c); });
    return n;
  }

  function edit(file) {
    if (!isImage(file)) return Promise.reject(new Error('Это не изображение'));
    return decode(file).then(function (src) {
      var work = scaled(src, SEND_SIDE);
      var forOcr = Math.max(src.width, src.height) > SEND_SIDE ? scaled(src, OCR_SIDE) : work;
      var kOcr = work.width / forOcr.width; // координаты распознавания → координаты отправляемой копии
      if (src.close) try { src.close(); } catch (e) { /* ImageBitmap */ }
      return openEditor(work, forOcr, kOcr);
    });
  }

  function openEditor(work, forOcr, kOcr) {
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
        el('div', { class: 'shots-tools' }, [undoBtn, help]),
        confirmRow,
        el('footer', { class: 'shots-foot' }, [cancelBtn, okBtn]),
      ]);
      var overlay = el('div', { class: 'shots-overlay', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'shots-title' }, [panel]);
      document.body.appendChild(overlay);
      cancelBtn.focus();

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
      function syncOk() { okBtn.disabled = !(check.checked && ocrState !== 'running'); }

      canvas.addEventListener('pointerdown', function (e) {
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
        else h.box.on = !h.box.on;
        check.checked = false;
        syncOk();
        draw();
      }
      function close(result) {
        if (done) return;
        done = true;
        ocr.progress = null;
        document.removeEventListener('keydown', onKey, true);
        overlay.remove();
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
      undoBtn.addEventListener('click', undo);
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
      getWorker()
        .then(function (w) { return w.recognize(forOcr, {}, { blocks: true, text: false }); })
        .then(function (r) { applyOcr(r && r.data && r.data.blocks); }, failOcr)
        .then(releaseLater, releaseLater);
      function applyOcr(blocks) {
        if (done) return;
        var found = findBoxes(blocks, kOcr);
        found.forEach(function (b) { boxes.push(b); });
        ocrState = 'ok';
        check.disabled = false;
        setStatus(found.length
          ? 'Закрашено автоматически: ' + summary() + '. Проверьте скриншот и закрасьте то, что пропущено (лица, подписи, QR-коды, суммы — по необходимости).'
          : 'Автоматически ничего не найдено. Проверьте скриншот и закрасьте персональные данные сами.');
        syncOk();
        draw();
      }
      function failOcr(err) {
        if (done) return;
        ocrState = /загрузить|недоступен|Failed|fetch|network/i.test(String(err && err.message)) ? 'unavailable' : 'failed';
        check.disabled = false;
        setStatus('Автопоиск недоступен на этом устройстве — закрасьте персональные данные вручную.');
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

  window.Shots = Object.freeze({
    MAX_COUNT: MAX_COUNT,
    edit: edit,
    filesFromClipboard: filesFromClipboard,
    filesFromDrop: filesFromDrop,
    isImage: isImage,
    _findBoxes: findBoxes, // для тестов
  });
}());
