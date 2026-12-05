// Глобальное состояние клиента + простая подписка на изменения.

const LS_THEME = 'studio:theme';
const LS_MASKED = 'studio:showMasked';

function lsGet(k, d) {
  try { const v = localStorage.getItem(k); return v == null ? d : v; } catch { return d; }
}
function lsSet(k, v) {
  try { localStorage.setItem(k, v); } catch { /* приватный режим */ }
}

const initialTheme = (() => {
  const t = lsGet(LS_THEME, 'ironman');
  return ['ironman', 'starwars', 'office'].includes(t) ? t : 'ironman';
})();

export const store = {
  theme: initialTheme,
  user: null,          // User
  setupRequired: false,
  telegramBot: null,
  rpId: null,
  agents: [],          // [Agent] из /api/agents
  agentsById: {},
  showMasked: lsGet(LS_MASKED, '0') === '1',
};

const subs = new Set();
export function subscribe(fn) { subs.add(fn); return () => subs.delete(fn); }
export function emit(what) { subs.forEach((fn) => { try { fn(what); } catch (e) { console.error(e); } }); }

export function setTheme(t) {
  if (!['ironman', 'starwars', 'office'].includes(t) || t === store.theme) return;
  store.theme = t;
  lsSet(LS_THEME, t);
  document.body.dataset.theme = t;
  emit('theme');
}

export function setUser(u) {
  store.user = u || null;
  emit('user');
}

export function setAgents(list) {
  store.agents = Array.isArray(list) ? list : [];
  store.agentsById = Object.fromEntries(store.agents.map((a) => [a.id, a]));
  emit('agents');
}

export function setShowMasked(v) {
  store.showMasked = !!v;
  lsSet(LS_MASKED, v ? '1' : '0');
  emit('masked');
}

export const isAdmin = () => store.user?.role === 'admin';
export const isViewer = () => store.user?.role === 'viewer';
