// Прогон: загрузка, подписка на SSE, модель чата (элементы) и их отрисовка. Карточка плана JARVIS.
import { html, raw, setHtml, fmt, fmtTime, fmtUsd, highlightTokens, initials, plural } from '../util.js';
import { get, post } from '../api.js';
import { agentInfo, avatar, T, STEP_STATUS, runStatusLabel } from '../themes.js';
import { store } from '../state.js';
import { unmask, loadState, maskText, saveState, seedState, tokenRegex } from '../masking.js';
import { Sound } from '../sound.js';
import { fx, stagger, reduced } from '../motion.js';
import { toast, showError, confirmDialog, promptText } from '../ui.js';

const EVENT_TYPES = ['run.status', 'plan.ready', 'step.status', 'step.delta', 'step.output', 'step.added', 'step.review', 'artifact', 'cost', 'log', 'run.done'];
const TERMINAL = ['done', 'failed', 'stopped', 'rejected'];
export const ACTIVE = ['planning', 'awaiting_approval', 'running'];

export class RunSession {
  /**
   * @param {string} id
   * @param {object} ui — { stream(): HTMLElement, changed(what), conn(state), localFound? }
   */
  constructor(id, ui) {
    this.id = id;
    this.ui = ui;
    this.run = null;
    this.steps = new Map();      // Step.id → Step (+ text по раундам)
    this.artifacts = new Map();  // id → Artifact
    this.items = [];
    this.byId = new Map();
    this.maxEventId = 0;
    this.es = null;
    this.replayUntil = 0;
    this.closed = false;
    this.dirty = new Set();
    this.frame = 0;
    this.seq = 0;
    this.latestPlanItem = null;
    this.planItemByStatus = null;
    this.pulseSteps = new Set();
    this.newArts = new Set();
    this.speaking = new Map();   // agent → timeout
    this.cur = new Map();        // «stepId:round» → id текущего сообщения шага (перезапуск создаёт новое)
    this.localFound = ui.localFound || null;
  }

  // ── Загрузка и подписка ────────────────────────────────────────────────────
  async load() {
    const r = await get(`/api/runs/${encodeURIComponent(this.id)}`);
    this.run = r.run;
    (r.steps || []).forEach((s) => this.steps.set(s.id, { ...s, outputs: {} }));
    (r.artifacts || []).forEach((a) => this.artifacts.set(a.id, a));
    this.items = [];
    this.byId.clear();
    this.add({ kind: 'user', text: this.run.task, owner: this.run.owner, ts: this.run.createdAt });
    if (this.run.legacy) this.add({ kind: 'notice', level: 'info', text: 'Сессия импортирована из Agent Studio v4: доступны задача и артефакты.' });
    this.ui.changed('all');
  }

  connect() {
    if (this.closed) return;
    this.disconnect();
    const es = new EventSource(`/api/runs/${encodeURIComponent(this.id)}/events`);
    this.es = es;
    es.onopen = () => { this.replayUntil = performance.now() + 450; this.ui.conn('ok'); };
    es.onerror = () => {
      if (this.closed) return;
      if (es.readyState === EventSource.CLOSED) this.ui.conn('closed');
      else this.ui.conn('reconnecting');
    };
    EVENT_TYPES.forEach((t) => es.addEventListener(t, (e) => this.onMessage(t, e)));
    // Сервер закрыл поток: сессия завершена или доступ к прогону отозван — не переподключаемся
    es.addEventListener('revoked', () => {
      if (this.closed) return;
      this.disconnect();
      this.ui.conn('revoked');
    });
  }

  disconnect() {
    if (this.es) { this.es.close(); this.es = null; }
  }

  close() {
    this.closed = true;
    this.disconnect();
    cancelAnimationFrame(this.frame);
    this.speaking.forEach((t) => clearTimeout(t));
  }

  get isLive() {
    const now = performance.now();
    if (now < this.replayUntil) { this.replayUntil = now + 150; return false; }
    return true;
  }

  onMessage(type, e) {
    let data;
    try { data = JSON.parse(e.data); } catch { return; }
    // Тело — это data события; на случай полного Event {type, data} — разворачиваем
    if (data && typeof data === 'object' && data.type === type && data.data && data.runId) data = data.data;
    if (type !== 'step.delta') {
      const id = Number(e.lastEventId);
      if (id && id <= this.maxEventId) return; // повтор
      if (id) this.maxEventId = id;
    }
    const live = type === 'step.delta' ? true : this.isLive;
    try { this.handle(type, data || {}, live); } catch (err) { console.error('event', type, err); }
  }

  // ── Обработка событий ──────────────────────────────────────────────────────
  handle(type, d, live) {
    const run = this.run;
    switch (type) {
      case 'run.status': {
        const prev = run.status;
        run.status = d.status;
        if (d.error) run.error = d.error;
        if (d.status === 'planning') {
          this.add({ kind: 'thinking', agent: 'jarvis', text: 'Составляю план работ…' });
        } else {
          this.finishThinking();
        }
        if (d.status === 'running' && prev !== 'running') {
          this.add({ kind: 'sep', label: `${agentInfo('jarvis').name}: команда за работой` });
          if (live) Sound.play('team');
        }
        if (d.status === 'failed') { this.add({ kind: 'notice', level: 'error', text: d.error || 'Прогон завершился ошибкой.' }); if (live) Sound.play('error'); }
        if (d.status === 'stopped') this.add({ kind: 'notice', level: 'warn', text: 'Прогон остановлен.' });
        if (d.status === 'rejected') this.add({ kind: 'notice', level: 'warn', text: 'План отклонён. Можно попросить JARVIS изменить план или поставить новую задачу.' });
        if (this.latestPlanItem) this.touch(this.latestPlanItem);
        this.ui.changed('run');
        break;
      }
      case 'plan.ready': {
        this.finishThinking();
        run.plan = d.plan;
        if (d.estimate) run.estimate = d.estimate;
        if (d.title) run.title = d.title;
        if (this.latestPlanItem) { this.latestPlanItem.superseded = true; this.touch(this.latestPlanItem); }
        const it = this.add({ kind: 'plan', plan: d.plan, estimate: d.estimate, title: d.title, removed: new Set(), fbOpen: false, fbText: '', fresh: live });
        this.latestPlanItem = it;
        if (live) Sound.play('plan');
        this.ui.changed('run');
        break;
      }
      case 'step.added': {
        const s = d.step;
        if (!s) break;
        this.steps.set(s.id, { ...(this.steps.get(s.id) || {}), ...s, outputs: this.steps.get(s.id)?.outputs || {} });
        if (live) { this.pulseSteps.add(s.id); }
        this.ui.changed('steps');
        break;
      }
      case 'step.status': {
        const s = this.ensureStep(d);
        const prev = s.status;
        s.status = d.status;
        if (d.round != null) s.round = d.round;
        if (d.agent) s.agent = d.agent;
        if (d.title) s.title = d.title;
        if (d.planId) s.planId = d.planId;
        if (d.status === 'running' || d.status === 'rework') {
          const round = s.round || 1;
          const label = d.status === 'rework'
            ? `Доработка — ${s.title || ''} · раунд ${round}`
            : `Шаг ${this.stepNo(s)} — ${s.title || ''}`;
          this.add({ kind: 'sep', label, agent: s.agent });
          const it = this.stepItem(s, round, true, true);
          it.streaming = true;
          it.text = it.text || '';
          this.touch(it);
          if (live && d.status === 'rework') Sound.play('rework');
        } else {
          const it = this.stepItem(s, s.round || 1, false);
          if (it) { it.streaming = false; this.touch(it); }
          if (live && d.status === 'accepted' && prev !== 'accepted') Sound.play('accept');
          if (live && d.status === 'failed') Sound.play('error');
        }
        if (live && prev !== d.status) this.pulseSteps.add(s.id);
        this.ui.changed('steps');
        break;
      }
      case 'step.delta': {
        const s = this.steps.get(d.stepId);
        if (!s) break;
        const it = this.stepItem(s, s.round || 1, true);
        it.text = (it.text || '') + (d.text || '');
        it.streaming = true;
        this.touch(it, 'text');
        this.markSpeaking(s.agent);
        break;
      }
      case 'step.output': {
        const s = this.ensureStep(d);
        if (d.agent) s.agent = d.agent;
        const round = d.round || s.round || 1;
        const it = this.stepItem(s, round, true);
        it.text = d.text || '';
        it.streaming = false;
        it.final = true;
        this.touch(it);
        break;
      }
      case 'step.review': {
        const s = this.ensureStep(d);
        s.review = { accepted: d.accepted, remarks: d.remarks || [], summary: d.summary || '' };
        this.add({ kind: 'review', stepId: s.id, accepted: !!d.accepted, remarks: d.remarks || [], summary: d.summary || '', round: d.round, forced: d.forced });
        if (live && !d.accepted) Sound.play('rework');
        this.ui.changed('steps');
        break;
      }
      case 'artifact': {
        const a = d.artifact;
        if (!a) break;
        this.artifacts.set(a.id, a);
        if (live) { this.newArts.add(a.id); Sound.play('artifact'); }
        if (a.stepId) {
          const s = this.steps.get(a.stepId);
          if (s) {
            const it = this.stepItem(s, s.round || 1, false);
            if (it) this.touch(it);
          }
        }
        this.ui.changed('artifacts');
        break;
      }
      case 'cost': {
        if (d.runCostUsd != null) run.costUsd = d.runCostUsd;
        if (d.stepId && this.steps.get(d.stepId)) {
          const s = this.steps.get(d.stepId);
          s.costUsd = (Number(s.costUsd) || 0) + (Number(d.stepCostUsd) || 0);
        }
        this.ui.changed('cost');
        break;
      }
      case 'log': {
        const last = this.items[this.items.length - 1];
        const line = { text: d.text || '', level: d.level || 'info', agent: d.agent || 'jarvis', ts: Date.now() };
        if (last && last.kind === 'log' && last.agent === line.agent && last.lines.length < 12) {
          last.lines.push(line);
          this.touch(last);
        } else {
          this.add({ kind: 'log', agent: line.agent, lines: [line] });
        }
        if (live && line.level === 'error') Sound.play('error');
        break;
      }
      case 'run.done': {
        this.finishThinking();
        run.costUsd = d.costUsd ?? run.costUsd;
        if (d.status) run.status = d.status;
        else if (!TERMINAL.includes(run.status)) run.status = 'done';
        this.add({ kind: 'done', summary: d.summary || '', costUsd: d.costUsd });
        if (live) Sound.play(run.status === 'failed' ? 'error' : 'done');
        this.ui.changed('run');
        break;
      }
      default:
    }
  }

  ensureStep(d) {
    const id = d.stepId || d.id;
    let s = this.steps.get(id);
    if (!s) {
      const ps = d.planId && this.run.plan?.steps?.find((p) => p.id === d.planId);
      s = {
        id, planId: d.planId || null, agent: d.agent || ps?.agent || 'jarvis', title: d.title || ps?.title || 'Шаг',
        status: 'pending', round: 0, idx: this.steps.size, dependsOn: ps?.dependsOn || [], criteria: ps?.criteria || [], costUsd: 0, outputs: {},
      };
      this.steps.set(id, s);
    }
    return s;
  }

  orderedSteps() {
    return Array.from(this.steps.values()).sort((a, b) => (a.idx ?? 0) - (b.idx ?? 0));
  }

  stepNo(s) {
    const list = this.orderedSteps();
    return list.indexOf(s) + 1;
  }

  /** Текущее сообщение шага для раунда. fresh — новый запуск: если прошлый ответ уже завершён, создаётся новое сообщение. */
  stepItem(s, round, create, fresh = false) {
    const k = `${s.id}:${round}`;
    const id = this.cur.get(k);
    let it = id ? this.byId.get(id) : null;
    if ((!it && create) || (fresh && it && it.final)) {
      it = this.add({ kind: 'step', stepId: s.id, round, text: '', streaming: false });
      this.cur.set(k, it.id);
    }
    return it;
  }

  finishThinking() {
    this.items.forEach((it) => {
      if (it.kind === 'thinking' && !it.done) { it.done = true; this.touch(it); }
    });
  }

  markSpeaking(agent) {
    if (!agent) return;
    const was = this.speaking.has(agent);
    clearTimeout(this.speaking.get(agent));
    this.speaking.set(agent, setTimeout(() => { this.speaking.delete(agent); this.ui.speaking(agent, false); }, 1500));
    if (!was) this.ui.speaking(agent, true);
  }

  // ── Модель чата ────────────────────────────────────────────────────────────
  add(item) {
    item.id = item.id || `i${++this.seq}`;
    item.ts = item.ts || Date.now();
    this.items.push(item);
    this.byId.set(item.id, item);
    this.touch(item);
    return item;
  }

  touch(item, part) {
    this.dirty.add(part === 'text' ? item.id + '\x01text' : item.id);
    if (!this.frame) this.frame = requestAnimationFrame(() => this.flush());
  }

  /** Полная перерисовка чата (смена темы, открытие прогона). */
  renderAll() {
    const stream = this.ui.stream();
    if (!stream) return;
    this.dirty.clear();
    setHtml(stream, html`<div class="sep">${T().logo} · Agent Studio v5</div>${this.items.map((it) => this.wrap(it, false))}`);
    stream.scrollTop = stream.scrollHeight;
  }

  flush() {
    this.frame = 0;
    const stream = this.ui.stream();
    if (!stream) { this.dirty.clear(); return; }
    const nearBottom = stream.scrollHeight - stream.scrollTop - stream.clientHeight < 160;
    const ids = Array.from(this.dirty);
    this.dirty.clear();
    for (const key of ids) {
      const textOnly = key.endsWith('\x01text');
      const id = textOnly ? key.slice(0, -5) : key;
      const it = this.byId.get(id);
      if (!it) continue;
      let el = stream.querySelector(`[data-item="${CSS.escape(id)}"]`);
      if (el && textOnly && !ids.includes(id)) {
        const bub = el.querySelector('.bub');
        if (bub) { setHtml(bub, this.stepBody(it)); continue; }
      }
      const tmp = document.createElement('div');
      setHtml(tmp, this.wrap(it, !el));
      const node = tmp.firstElementChild;
      if (!node) continue;
      if (el) {
        // сохранить открытые <details>
        const open = new Set(Array.from(el.querySelectorAll('details[open]')).map((d) => d.dataset.k));
        el.replaceWith(node);
        node.querySelectorAll('details').forEach((d) => { if (open.has(d.dataset.k)) d.open = true; });
      } else stream.appendChild(node);
      if (it.kind === 'plan' && it.fresh) { it.fresh = false; stagger(node.querySelector('.plan-steps')); }
      if (it.kind === 'plan' && it.fbOpen) {
        const ta = node.querySelector('.plan-fb textarea');
        if (ta && it.focusFb) { it.focusFb = false; ta.focus(); }
      }
    }
    if (nearBottom) stream.scrollTop = stream.scrollHeight;
  }

  wrap(it, isNew) {
    const inner = this.renderItem(it);
    if (!inner) return html``;
    return html`<div class="ci ${isNew ? 'ci-new' : ''}" data-item="${it.id}">${inner}</div>`;
  }

  // ── Отрисовка элементов ────────────────────────────────────────────────────
  um(text) { return unmask(text, this.id); }

  md(text) {
    const safe = fmt(this.um(text));
    return store.showMasked ? highlightTokens(safe, tokenRegex()) : safe;
  }

  renderItem(it) {
    switch (it.kind) {
      case 'user': return this.rUser(it);
      case 'sep': return html`<div class="sep" ${it.agent ? raw(`style="--ac:${agentInfo(it.agent).color}"`) : ''}>${this.um(it.label)}</div>`;
      case 'thinking': return this.rMsg('jarvis', it.ts, html`${it.done ? html`<span class="muted">План составлен.</span>` : html`<span class="think-l">${it.text}</span> <span class="dots"><span></span><span></span><span></span></span>`}`, '', it.done ? '' : 'speaking');
      case 'log': return this.rLog(it);
      case 'plan': return this.rPlan(it);
      case 'step': return this.rStep(it);
      case 'review': return this.rReview(it);
      case 'notice': return html`<div class="notice ${it.level}" role="${it.level === 'error' ? 'alert' : 'status'}">${this.um(it.text)}</div>`;
      case 'done': return this.rDone(it);
      default: return html``;
    }
  }

  rMsg(agent, ts, body, tags = '', avCls = '', extraCls = '') {
    const a = agentInfo(agent);
    return html`<div class="msg ${extraCls}" data-agent="${agent}">
      ${avatar(agent, 'msgav ' + avCls)}
      <div class="mb"><div class="mh"><span class="mn" style="color:${a.color}">${a.name}</span><span class="mt">${fmtTime(ts)}</span>${tags}</div>
      <div class="bub">${body}</div></div></div>`;
  }

  rUser(it) {
    const name = it.owner?.name || store.user?.name || 'Вы';
    const lf = it.isFeedback ? null : this.localFound;
    const st = loadState(this.id);
    let chip = html``;
    if (lf && lf.items && lf.items.length) {
      chip = html`<details class="mask-chip" data-k="mask"><summary>🔒 ${lf.summary}</summary>
        <ul class="mask-list">${lf.items.map((f) => html`<li><span class="mk-t">${f.type || 'значение'}</span><span class="mk-v">${f.value}</span>${f.token ? html`<span class="mk-k">${f.token}</span>` : ''}</li>`)}</ul>
        <p class="fld-h">Исходные значения видны только на этом устройстве и на сервер не отправлялись.</p></details>`;
    } else if (st && !it.isFeedback) {
      chip = html`<div class="mask-chip static">🔒 Маски сняты локально${store.showMasked ? ' — сейчас показан замаскированный текст' : ''}</div>`;
    }
    return html`<div class="msg me"><span class="msgav av user" style="--c:var(--txt3)" aria-hidden="true">${initials(name)}</span>
      <div class="mb"><div class="mh"><span class="mn" style="color:var(--txt2)">${name}</span><span class="mt">${fmtTime(it.ts)}</span></div>
      <div class="bub">${this.md(it.text)}</div>${this.shotThumbs(it)}${chip}</div></div>`;
  }

  shotThumbs(it) {
    const imgs = !it.isFeedback && this.run && Array.isArray(this.run.images) ? this.run.images : [];
    if (!imgs.length) return html``;
    const base = `/api/runs/${encodeURIComponent(this.id)}/images/`;
    return html`<div class="shots-thumbs" aria-label="Скриншоты к задаче">${imgs.map((im) => html`<a class="shots-thumb" href="${base + im.idx}" target="_blank" rel="noopener" title="Скриншот ${im.idx} — данные закрашены"><img src="${base + im.idx}" alt="Скриншот ${im.idx}, данные закрашены" loading="lazy" width="64" height="64"></a>`)}</div>`;
  }

  rLog(it) {
    const lines = it.lines.map((l) => html`<div class="log-line ${l.level}"><span class="log-ic" aria-hidden="true">${l.level === 'error' ? '✕' : l.level === 'warn' ? '!' : '›'}</span>${this.um(l.text)}</div>`);
    return this.rMsg(it.agent, it.ts, html`${lines}`, html`<span class="mtag log">журнал</span>`, '', 'log-msg');
  }

  stepBody(it) {
    if (!it.text) return it.streaming ? html`<span class="dots"><span></span><span></span><span></span></span>` : html`<span class="muted">Нет текста ответа.</span>`;
    return html`${this.md(it.text)}${it.streaming ? html`<span class="caret" aria-hidden="true"></span>` : ''}`;
  }

  rStep(it) {
    const s = this.steps.get(it.stepId);
    if (!s) return html``;
    const a = agentInfo(s.agent);
    const st = STEP_STATUS[s.status] || STEP_STATUS.pending;
    const isCurrentRound = (s.round || 1) === it.round && this.cur.get(`${s.id}:${it.round}`) === it.id;
    const tags = [];
    tags.push(html`<span class="mtag step">шаг ${this.stepNo(s)}</span>`);
    if (it.round > 1) tags.push(html`<span class="mtag fix">доработка · раунд ${it.round}</span>`);
    if (isCurrentRound && s.status === 'review') tags.push(html`<span class="mtag rv">на приёмке</span>`);
    if (isCurrentRound && s.status === 'accepted') tags.push(html`<span class="mtag art">принят</span>`);
    if (isCurrentRound && s.status === 'failed') tags.push(html`<span class="mtag rev">ошибка</span>`);
    const canRerun = this.canControl() && isCurrentRound && ['accepted', 'failed', 'skipped'].includes(s.status);
    if (canRerun) tags.push(html`<button type="button" class="mbtn" data-action="rerun" data-step="${s.id}" title="Перезапустить шаг и зависимые">↻ Перезапустить шаг</button>`);
    const arts = isCurrentRound ? Array.from(this.artifacts.values()).filter((x) => x.stepId === s.id) : [];
    const chips = arts.length
      ? html`<div class="chips">${arts.map((x) => html`<button type="button" class="chip" data-action="open-art" data-art="${x.id}">📄 ${this.um(x.name)}${x.version > 1 ? ` · v${x.version}` : ''}</button>`)}</div>`
      : '';
    const focus = this.ui.focusAgent && this.ui.focusAgent() === s.agent ? 'focus' : '';
    return html`<div class="msg step-msg ${focus}" data-agent="${s.agent}" data-step="${s.id}" style="--c:${a.color}">
      ${avatar(s.agent, 'msgav ' + (it.streaming ? 'speaking' : ''))}
      <div class="mb"><div class="mh"><span class="mn" style="color:${a.color}">${a.name}</span><span class="mt">${fmtTime(it.ts)}</span>${tags}</div>
      <div class="bub">${this.stepBody(it)}</div>${chips}</div></div>`;
  }

  rReview(it) {
    const s = this.steps.get(it.stepId);
    const title = s ? this.um(s.title) : '';
    const head = it.accepted
      ? html`<div class="rv-h ok">✓ Приёмка: «${title}» — принято${it.forced ? ' (с оговорками)' : ''}</div>`
      : html`<div class="rv-h bad">↺ Приёмка: «${title}» — возвращено с замечаниями</div>`;
    const remarks = it.remarks && it.remarks.length
      ? html`<ul class="rv-list">${it.remarks.map((r) => html`<li>${this.um(r)}</li>`)}</ul>` : '';
    const body = html`${head}${it.summary ? html`<div class="rv-sum">${this.md(it.summary)}</div>` : ''}${remarks}`;
    return this.rMsg('jarvis', it.ts, body, html`<span class="mtag ${it.accepted ? 'art' : 'rev'}">приёмка</span>`, '', 'review-msg ' + (it.accepted ? 'ok' : 'bad'));
  }

  rDone(it) {
    const arts = Array.from(this.artifacts.values());
    const failed = this.run.status === 'failed';
    const body = html`${it.summary ? this.md(it.summary) : html`<p>${failed ? 'Прогон завершён с ошибками.' : 'Прогон завершён.'}</p>`}
      <div class="pkg-block">
        <div class="pkg-title">📦 ${failed ? 'Итог прогона' : 'Финальный пакет'} — ${arts.length} ${plural(arts.length, 'артефакт', 'артефакта', 'артефактов')} · ${fmtUsd(it.costUsd ?? this.run.costUsd)}</div>
        ${arts.length ? html`<div class="pkg-grid">${arts.map((a) => html`<button type="button" class="pkg-item" data-action="open-art" data-art="${a.id}">📄 ${this.um(a.name)}</button>`)}</div>` : ''}
        <div class="pkg-actions">
          <button type="button" class="pkg-btn" data-action="bundle-md">⬇ Пакет .md</button>
          <button type="button" class="pkg-btn" data-action="bundle-zip">⬇ Файлы .zip</button>
          <button type="button" class="pkg-btn primary" data-action="bundle-copy">📋 Копировать</button>
        </div>
      </div>`;
    return this.rMsg('jarvis', it.ts, body, html`<span class="mtag art">итог</span>`);
  }

  // ── Карточка плана ─────────────────────────────────────────────────────────
  canControl() {
    const u = store.user;
    if (!u || !this.run || u.role === 'viewer') return false;
    return this.run?.owner?.id === u.id || u.role === 'admin';
  }

  planIsActive(it) {
    return it === this.latestPlanItem && !it.superseded && this.run.status === 'awaiting_approval';
  }

  rPlan(it) {
    const p = it.plan || { steps: [] };
    const steps = p.steps || [];
    const active = this.planIsActive(it);
    const can = active && this.canControl();
    const idx = Object.fromEntries(steps.map((s, i) => [s.id, i + 1]));
    const est = it.estimate || {};
    const removed = it.removed || new Set();
    const left = steps.length - removed.size;
    const stepsHtml = steps.map((s, i) => {
      const a = agentInfo(s.agent);
      const deps = (s.dependsOn || []).map((d) => idx[d]).filter(Boolean);
      const rm = removed.has(s.id);
      const crit = s.criteria || [];
      return html`<li class="plan-step ${rm ? 'removed' : ''}" style="--c:${a.color};--i:${i}">
        ${avatar(s.agent, 'ps-av')}
        <div class="ps-main">
          <div class="ps-top"><span class="ps-no">${i + 1}</span><span class="ps-agent" style="color:${a.color}">${a.name}</span>
            <span class="ps-dep">${deps.length ? `после шага ${deps.join(', ')}` : 'старт сразу'}</span></div>
          <div class="ps-title">${this.um(s.title)}</div>
          ${(crit.length || s.instructions) ? html`<details class="ps-crit" data-k="c-${s.id}"><summary>Критерии приёмки${crit.length ? ` (${crit.length})` : ''}</summary>
            ${crit.length ? html`<ul>${crit.map((c) => html`<li>${this.um(c)}</li>`)}</ul>` : ''}
            ${s.instructions ? html`<p class="ps-instr"><b>Задание:</b> ${this.um(s.instructions)}</p>` : ''}
            ${s.artifacts && s.artifacts.length ? html`<p class="ps-instr"><b>Артефакты:</b> ${s.artifacts.join(', ')}</p>` : ''}</details>` : ''}
        </div>
        ${can ? html`<button type="button" class="ps-rm" data-action="plan-toggle" data-plan="${it.id}" data-step="${s.id}" aria-pressed="${rm ? 'true' : 'false'}">${rm ? '↺ Вернуть шаг' : '✕ Убрать шаг'}</button>` : ''}
      </li>`;
    });
    const excluded = p.excluded || [];
    // После отклонения план можно пересобрать по отзыву (сервер разрешает replan из rejected) —
    // уведомление «План отклонён» прямо это предлагает, значит, нужна и кнопка.
    const canRevise = !active && it === this.latestPlanItem && !it.superseded && this.run.status === 'rejected' && this.canControl();
    const fbForm = it.fbOpen ? html`<form class="plan-fb" data-plan="${it.id}">
          <label class="fld"><span class="fld-l">Что изменить в плане</span>
          <textarea class="inp" rows="3" name="fb" data-plan="${it.id}" placeholder="Например: добавь шаг ревью кода, убери UI-прототип…">${it.fbText || ''}</textarea></label>
          <p class="fld-h">Отзыв маскируется так же, как задача.</p>
          <div class="m-actions"><button type="button" class="btn ghost" data-action="plan-fb-cancel" data-plan="${it.id}">Отмена</button>
          <button type="submit" class="btn primary" ${it.busy ? 'disabled' : ''}>${it.busy === 'replan' ? 'Отправляю…' : 'Отправить JARVIS'}</button></div></form>` : '';
    let state = '';
    if (!active) {
      if (it.superseded) state = 'План заменён новой версией.';
      else if (this.run.status === 'rejected') state = 'План отклонён.';
      else if (['running', 'done', 'failed', 'stopped'].includes(this.run.status)) state = `План утверждён${this.run.approvedVia === 'telegram' ? ' в Telegram' : ''}.`;
      else if (this.run.status === 'planning') state = 'JARVIS пересобирает план…';
    }
    const body = html`<div class="plan-card ${active ? 'active' : 'inactive'}">
      <div class="plan-h">${T().planTitle}${it.title ? html`: <span>${this.um(it.title)}</span>` : ''}</div>
      ${p.summary ? html`<div class="plan-sum">${this.md(p.summary)}</div>` : ''}
      <ol class="plan-steps">${stepsHtml}</ol>
      ${excluded.length ? html`<div class="plan-excl"><div class="pe-h">Не привлечены</div><ul>${excluded.map((x) => html`<li><span class="pe-a" style="color:${agentInfo(x.agent).color}">${agentInfo(x.agent).name}</span> — ${this.um(x.reason)}</li>`)}</ul></div>` : ''}
      <div class="plan-est">Оценка: <b>${fmtUsd(est.lowUsd, 2)}–${fmtUsd(est.highUsd, 2)}</b> · ${left} ${plural(left, 'шаг', 'шага', 'шагов')}${removed.size ? html` <span class="muted">(без ${removed.size} — оценка уточнится при запуске)</span>` : ''}</div>
      ${can ? html`<div class="plan-actions">
          <button type="button" class="pkg-btn primary" data-action="plan-approve" data-plan="${it.id}" ${it.busy || !left ? 'disabled' : ''}>${it.busy === 'approve' ? 'Запускаю…' : 'Утвердить и запустить'}</button>
          <button type="button" class="pkg-btn" data-action="plan-change" data-plan="${it.id}" aria-expanded="${it.fbOpen ? 'true' : 'false'}" ${it.busy ? 'disabled' : ''}>Попросить изменить</button>
          <button type="button" class="pkg-btn danger" data-action="plan-reject" data-plan="${it.id}" ${it.busy ? 'disabled' : ''}>Отклонить</button>
        </div>
        ${fbForm}`
        : canRevise ? html`<div class="plan-actions">
          <button type="button" class="pkg-btn" data-action="plan-change" data-plan="${it.id}" aria-expanded="${it.fbOpen ? 'true' : 'false'}" ${it.busy ? 'disabled' : ''}>Попросить изменить</button>
        </div>
        ${fbForm}`
        : active && !this.canControl() ? html`<p class="plan-state">Ждёт утверждения владельцем прогона.</p>` : ''}
      ${state ? html`<p class="plan-state">${state}</p>` : ''}
    </div>`;
    return this.rMsg('jarvis', it.ts, body, html`<span class="mtag plan">план</span>`, '', 'plan-msg');
  }

  // ── Действия ───────────────────────────────────────────────────────────────
  planItem(id) { const it = this.byId.get(id); return it && it.kind === 'plan' ? it : null; }

  togglePlanStep(planId, stepId) {
    const it = this.planItem(planId);
    if (!it || !this.planIsActive(it)) return;
    if (it.removed.has(stepId)) it.removed.delete(stepId); else it.removed.add(stepId);
    Sound.play('switch');
    this.touch(it);
    this.ui.changed('steps');
  }

  async approve(planId) {
    const it = this.planItem(planId);
    if (!it || it.busy) return;
    it.busy = 'approve';
    this.touch(it);
    try {
      const r = await post(`/api/runs/${encodeURIComponent(this.id)}/approve`, { removeSteps: Array.from(it.removed), via: 'web' });
      if (r.run) Object.assign(this.run, r.run);
      Sound.play('approve');
      toast('План утверждён — команда приступила к работе.', 'ok');
    } catch (e) {
      if (e.code === 'budget_exceeded') toast(e.message || 'Оценка превышает остаток бюджета месяца.', 'error', 9000);
      else showError(e, 'Не удалось утвердить план');
    } finally {
      it.busy = false;
      this.touch(it);
      this.ui.changed('run');
    }
  }

  openFeedback(planId, open = true) {
    const it = this.planItem(planId);
    if (!it) return;
    it.fbOpen = open;
    it.focusFb = open;
    this.touch(it);
  }

  async replan(planId, text) {
    const it = this.planItem(planId);
    if (!it || it.busy) return;
    const fb = String(text || '').trim();
    if (!fb) { toast('Напишите, что изменить в плане.', 'warn'); return; }
    const st = loadState(this.id) || this.seed();
    const m = maskText(fb, st);
    if (!m) { toast('Модуль маскирования не загружен — отправка невозможна. Обновите страницу.', 'error'); return; }
    it.busy = 'replan';
    this.touch(it);
    try {
      const r = await post(`/api/runs/${encodeURIComponent(this.id)}/replan`, { feedback: m.text });
      saveState(this.id, m.state);
      if (r.run) Object.assign(this.run, r.run);
      it.fbOpen = false;
      it.fbText = '';
      this.add({ kind: 'user', text: m.text, owner: { name: store.user?.name }, isFeedback: true });
      Sound.play('approve');
    } catch (e) {
      showError(e, 'Не удалось отправить отзыв');
    } finally {
      it.busy = false;
      this.touch(it);
    }
  }

  async reject(planId) {
    const it = this.planItem(planId);
    if (!it || it.busy) return;
    const ok = await confirmDialog({ title: 'Отклонить план?', text: 'Агенты не будут запущены. Позже можно попросить JARVIS изменить план.', ok: 'Отклонить', danger: true });
    if (!ok) return;
    it.busy = 'reject';
    this.touch(it);
    try {
      const r = await post(`/api/runs/${encodeURIComponent(this.id)}/reject`, {});
      if (r.run) Object.assign(this.run, r.run);
    } catch (e) { showError(e, 'Не удалось отклонить план'); }
    finally { it.busy = false; this.touch(it); this.ui.changed('run'); }
  }

  async stop() {
    const ok = await confirmDialog({ title: 'Остановить прогон?', text: 'Текущие шаги будут прерваны. Готовые артефакты сохранятся.', ok: 'Остановить', danger: true });
    if (!ok) return;
    try {
      const r = await post(`/api/runs/${encodeURIComponent(this.id)}/stop`, {});
      if (r.run) Object.assign(this.run, r.run);
      this.ui.changed('run');
    } catch (e) { showError(e, 'Не удалось остановить'); }
  }

  async rerun(stepId) {
    const s = this.steps.get(stepId);
    if (!s) return;
    const note = await promptText({
      title: 'Перезапустить шаг',
      label: `Заметка для агента «${agentInfo(s.agent).name}» (необязательно)`,
      placeholder: 'Что учесть при повторе…',
      ok: 'Перезапустить',
      hint: 'Шаг и все зависящие от него шаги будут выполнены заново. Заметка маскируется.',
    });
    if (note == null) return;
    let body = {};
    if (note.trim()) {
      const m = maskText(note.trim(), loadState(this.id) || this.seed());
      if (!m) { toast('Модуль маскирования не загружен — отправка невозможна.', 'error'); return; }
      saveState(this.id, m.state);
      body = { note: m.text };
    }
    try {
      const r = await post(`/api/runs/${encodeURIComponent(this.id)}/steps/${encodeURIComponent(stepId)}/rerun`, body);
      if (r.run) Object.assign(this.run, r.run);
      Sound.play('approve');
      toast('Шаг поставлен на повтор.', 'ok');
      if (!this.es || this.es.readyState === EventSource.CLOSED) this.connect();
      this.ui.changed('run');
    } catch (e) { showError(e, 'Не удалось перезапустить шаг'); }
  }

  /** Своей таблицы масок на устройстве нет — продолжаем нумерацию токенов, уже стоящих в прогоне. */
  seed() {
    const plan = this.run?.plan ? JSON.stringify(this.run.plan) : '';
    return seedState(this.run?.task, plan, ...Array.from(this.steps.values()).map((s) => s.title));
  }

  // ── Сводные показатели ─────────────────────────────────────────────────────
  progress() {
    const list = this.orderedSteps().filter((s) => s.status !== 'skipped');
    if (!list.length) {
      const plan = this.run?.plan?.steps || [];
      return { total: plan.length, done: 0, running: 0, pending: plan.length, pct: 0 };
    }
    const done = list.filter((s) => s.status === 'accepted').length;
    const running = list.filter((s) => ['running', 'review', 'rework'].includes(s.status)).length;
    return { total: list.length, done, running, pending: list.length - done - running, pct: Math.round((done / list.length) * 100) };
  }

  agentStatus(agent) {
    const list = this.orderedSteps().filter((s) => s.agent === agent);
    if (!list.length) {
      const plan = this.run?.plan?.steps || [];
      if (plan.some((p) => p.agent === agent) && this.run.status === 'awaiting_approval') return 'pending';
      return null;
    }
    const pri = ['running', 'rework', 'review', 'failed', 'pending', 'accepted', 'skipped'];
    for (const st of pri) if (list.some((s) => s.status === st)) return st;
    return null;
  }

  isActive() { return this.run && ACTIVE.includes(this.run.status); }
}

export function stepStatusLabel(s) { return (STEP_STATUS[s] || {}).label || s; }
export { runStatusLabel };
export const motionReduced = reduced;
export { fx };
