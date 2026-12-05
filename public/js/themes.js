// Темы оформления (из v4) + имена и иконки агентов v5.
// jarvis — бывший PM; arch, ui, cr, doc — новые агенты с нейтральными ролевыми названиями в тоне темы.
import { store } from './state.js';
import { html, escHtml, safeColor } from './util.js';

export const AGENT_ORDER = ['jarvis', 'ba', 'sa', 'arch', 'dev', 'ui', 'qa', 'cr', 'doc'];

export const THEMES = {
  ironman: {
    label: 'Железный человек', icon: '🦾',
    logo: 'STARK · AGENT OS', logoSub: 'MILLIY 3.0 // NBU', mark: '◈',
    paneAgents: 'Активные ИИ', paneArts: 'Спецификации',
    headTitle: 'ВСЕ СИСТЕМЫ В СБОРЕ', headSub: 'JARVIS › ПЛАН › УТВЕРЖДЕНИЕ › СБОРКА › ПРИЁМКА › ПАКЕТ', target: 'Весь массив ИИ',
    railH: 'Реактор · Сводка систем', railSub: 'Энергия 94 %', core: '94%',
    railCap: 'Мощность реактора: номинал.<br>Конструктор брони на связи.',
    coords: [['Сессия', 'ARC-4471'], ['Канал', 'STARK-NET'], ['Шифр', 'AES-256'], ['Статус', '● ALL SYSTEMS GO']],
    dock: 'Введите директиву, сэр…', hint: '⏎ запустить сборку',
    planTitle: 'План сборки', teamName: 'Весь массив', teamSub: 'Оркестровка JARVIS',
    stages: ['План', 'Утверждение', 'Сборка', 'Приёмка', 'Пакет'],
    empty: 'Команда готова к работе', emptySub: 'Опишите задачу — JARVIS составит план, вы утвердите его, и агенты соберут пакет артефактов',
    sessionPrefix: 'ARC',
    agents: {
      jarvis: { name: 'J.A.R.V.I.S.', sub: 'Оркестратор', glyph: 'im-pm' },
      ba: { name: 'F.R.I.D.A.Y.', sub: 'Аналитика', glyph: 'im-ba' },
      sa: { name: 'Конструктор', sub: 'Armor design', glyph: 'im-sa' },
      arch: { name: 'Чертёжный модуль', sub: 'Blueprint lab', glyph: 'im-arch' },
      dev: { name: 'Цех Дум-ботов', sub: 'Fabrication', glyph: 'im-dev' },
      ui: { name: 'HUD-мастерская', sub: 'Interface lab', glyph: 'im-ui' },
      qa: { name: 'E.D.I.T.H.', sub: 'Diagnostics', glyph: 'im-qa' },
      cr: { name: 'Протокол аудита', sub: 'Code audit', glyph: 'sg-shield' },
      doc: { name: 'Бортовой архив', sub: 'Documentation', glyph: 'im-doc' },
    },
  },
  starwars: {
    label: 'Звёздные войны', icon: '⚔️',
    logo: 'AGENT STUDIO', logoSub: 'СОВЕТ · MILLIY 3.0', mark: '⟡',
    paneAgents: 'Совет джедаев', paneArts: 'Голокроны',
    headTitle: 'СОВЕТ В СБОРЕ', headSub: 'Магистр › план › Совет › миссия › приёмка › голокрон', target: 'Весь Орден',
    railH: 'Зал Совета', railSub: 'Голопроекция', core: 'ВЫСШИЙ СОВЕТ',
    railCap: 'Голографическое заседание.<br>Архитектор держит слово.',
    coords: [['Сессия', 'HOLO-4471'], ['Канал', 'HYPERSPACE'], ['Шифр', 'JEDI-AES256'], ['Статус', '● связь устойчива']],
    dock: 'Передайте волю Совету, магистр…', hint: '⏎ созвать совет',
    planTitle: 'План миссии', teamName: 'Весь Орден', teamSub: 'Совет под руководством Магистра',
    stages: ['План', 'Совет', 'Миссия', 'Приёмка', 'Голокрон'],
    empty: 'Совет готов к заседанию', emptySub: 'Опишите задачу — Магистр составит план миссии, вы утвердите его, и Орден соберёт голокроны',
    sessionPrefix: 'HOLO',
    agents: {
      jarvis: { name: 'Магистр Совета', sub: 'Оркестровка', glyph: 'sw-pm' },
      ba: { name: 'Джедай-консул', sub: 'Бизнес-анализ', glyph: 'sw-ba' },
      sa: { name: 'Мастер-архитектор', sub: 'Системный анализ', glyph: 'sw-sa' },
      arch: { name: 'Зодчий Храма', sub: 'Архитектура решений', glyph: 'sg-compass' },
      dev: { name: 'Астромех R2', sub: 'Разработка', glyph: 'sw-dev' },
      ui: { name: 'Мастер голограмм', sub: 'Интерфейсы', glyph: 'sg-star' },
      qa: { name: 'Храмовый страж', sub: 'Тестирование', glyph: 'sw-qa' },
      cr: { name: 'Хранитель кодекса', sub: 'Ревью кода', glyph: 'sg-scales' },
      doc: { name: 'Летописец архивов', sub: 'Документация', glyph: 'sw-doc' },
    },
  },
  office: {
    label: 'Офис', icon: '💼',
    logo: 'Agent Studio', logoSub: 'MILLIY 3.0 · NBU', mark: '▦',
    paneAgents: 'Команда', paneArts: 'Документы',
    headTitle: 'Рабочее пространство', headSub: 'План › Утверждение › Работа › Приёмка › Пакет', target: 'Вся команда',
    railH: 'Сводка', railSub: 'Готовность прогона', core: '',
    railCap: '',
    meta: [['Прогон', '—'], ['Команда', '9 агентов'], ['Статус', '● ожидание']],
    coords: [],
    dock: 'Напишите команде…', hint: 'Enter — отправить · Shift+Enter — перенос строки',
    planTitle: 'План работ', teamName: 'Вся команда', teamSub: 'Координирует менеджер проекта',
    stages: ['План', 'Утверждение', 'Работа', 'Приёмка', 'Пакет'],
    empty: 'Команда готова к работе', emptySub: 'Опишите задачу — менеджер составит план, вы утвердите его, и команда подготовит пакет документов',
    sessionPrefix: 'RUN',
    agents: {
      jarvis: { name: 'Менеджер проекта', sub: 'Планирование и приёмка', mono: 'PM' },
      ba: { name: 'Бизнес-аналитик', sub: 'Требования', mono: 'BA' },
      sa: { name: 'Системный аналитик', sub: 'API и данные', mono: 'SA' },
      arch: { name: 'Архитектор решений', sub: 'Архитектура', mono: 'ARC' },
      dev: { name: 'Разработчик', sub: 'Реализация', mono: 'DEV' },
      ui: { name: 'UI/UX-дизайнер', sub: 'Интерфейсы', mono: 'UI' },
      qa: { name: 'QA-инженер', sub: 'Тестирование', mono: 'QA' },
      cr: { name: 'Ревьюер кода', sub: 'Code review', mono: 'CR' },
      doc: { name: 'Технический писатель', sub: 'Документация', mono: 'DOC' },
    },
  },
};

// Цвета по умолчанию, если API не прислал цвет (берутся из v4 для старых ролей).
const FALLBACK_COLORS = {
  jarvis: '#4fd6ff', ba: '#8fe8ff', sa: '#ffb43c', arch: '#7a8cff', dev: '#ffce7a',
  ui: '#ff7ad9', qa: '#ff6a4d', cr: '#46e08a', doc: '#c9a878',
};

export const T = () => THEMES[store.theme] || THEMES.ironman;

/** Описание агента в текущей теме: имя/подпись/иконка из темы, цвет и роль — из API. */
export function agentInfo(id) {
  const th = T();
  const api = store.agentsById[id] || {};
  const loc = th.agents[id] || {};
  return {
    id,
    name: loc.name || api.name || String(id || '').toUpperCase(),
    sub: loc.sub || api.role || '',
    short: api.short || loc.mono || String(id || '').slice(0, 3).toUpperCase(),
    mono: loc.mono || api.short || String(id || '?').slice(0, 2).toUpperCase(),
    glyph: loc.glyph || null,
    color: safeColor(api.color, FALLBACK_COLORS[id] || 'var(--accent)'),
    role: api.role || '',
    model: api.model || '',
    apiName: api.name || '',
  };
}

/** Список id агентов для отображения: порядок v5, затем неизвестные из API. */
export function agentIds() {
  const fromApi = store.agents.map((a) => a.id);
  const ids = AGENT_ORDER.filter((id) => !fromApi.length || fromApi.includes(id));
  fromApi.forEach((id) => { if (!ids.includes(id)) ids.push(id); });
  return ids;
}

/** Аватар агента (SVG-символ темы или монограмма в «Офисе»). → SafeHtml */
export function avatar(id, cls = '') {
  const a = agentInfo(id);
  const glyph = store.theme === 'office' ? null : (id === 'all' ? 'g-team' : a.glyph);
  const inner = glyph
    ? html`<svg class="sig" viewBox="0 0 24 24" aria-hidden="true"><use href="#${glyph}"></use></svg>`
    : html`<span class="mono">${id === 'all' ? 'Вс' : a.mono}</span>`;
  return html`<span class="av ${cls}" style="--c:${a.color}" data-av="${id}" aria-hidden="true">${inner}</span>`;
}

export function teamColor() {
  return agentInfo('jarvis').color;
}

/** Номер артефакта в стиле темы (как artNo в v4). */
export function artNo(i) {
  const t = store.theme;
  const n = String(i + 1).padStart(2, '0');
  if (t === 'ironman') return 'M·' + n;
  if (t === 'office') return 'DOC-' + n;
  return n;
}

export function chatBackdrop() {
  if (store.theme === 'starwars') return html`<div class="chatbg sw" aria-hidden="true"><div class="planet"></div><div class="cruiser"></div><div class="streaks"><i></i><i></i><i></i><i></i></div></div>`;
  if (store.theme === 'ironman') return html`<div class="chatbg im" aria-hidden="true"><div class="reactor"><span class="rr r1"></span><span class="rr r2"></span><span class="rr r3"></span><span class="spokes"></span><span class="tri"></span><span class="rcore"></span></div></div>`;
  return html``;
}

export const STEP_STATUS = {
  pending: { label: 'ждёт', pip: 'idle', node: '' },
  running: { label: 'работает', pip: 'live', node: 'run' },
  review: { label: 'на приёмке', pip: 'review', node: 'review' },
  rework: { label: 'доработка', pip: 'rework', node: 'rework' },
  accepted: { label: 'принят', pip: 'done', node: 'done' },
  failed: { label: 'ошибка', pip: 'fail', node: 'error' },
  skipped: { label: 'пропущен', pip: 'idle', node: 'skip' },
};

export const RUN_STATUS = {
  planning: 'JARVIS составляет план',
  awaiting_approval: 'Ждёт утверждения',
  running: 'В работе',
  done: 'Готово',
  failed: 'Ошибка',
  stopped: 'Остановлен',
  rejected: 'Отклонён',
};

export function runStatusLabel(s) { return RUN_STATUS[s] || s || '—'; }
export { escHtml };
