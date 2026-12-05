// Звук: WebAudio-синтез без файлов (расширение Sound из v4). Тембры зависят от темы.
import { store } from './state.js';

const LS_SOUND = 'studio:sound';

function readOn() {
  try { return localStorage.getItem(LS_SOUND) !== '0'; } catch { return true; }
}

export const Sound = {
  ctx: null,
  master: null,
  on: readOn(),
  last: {},
  volume: 0.55,

  init() {
    try {
      if (!this.ctx) {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return;
        this.ctx = new AC();
        this.master = this.ctx.createGain();
        this.master.gain.value = this.volume;
        // мягкий компрессор, чтобы аккорды не «клипали»
        const comp = this.ctx.createDynamicsCompressor();
        comp.threshold.value = -18;
        comp.ratio.value = 4;
        this.master.connect(comp).connect(this.ctx.destination);
      }
      if (this.ctx.state === 'suspended') this.ctx.resume();
    } catch { /* нет звука — не страшно */ }
  },

  /** Разблокировать AudioContext по первому жесту пользователя. */
  unlockOnGesture() {
    const h = () => {
      this.init();
      window.removeEventListener('pointerdown', h, true);
      window.removeEventListener('keydown', h, true);
    };
    window.addEventListener('pointerdown', h, true);
    window.addEventListener('keydown', h, true);
  },

  setOn(v) {
    this.on = !!v;
    try { localStorage.setItem(LS_SOUND, this.on ? '1' : '0'); } catch { /* */ }
    if (this.on) { this.init(); this.play('switch'); }
  },

  ready() {
    return this.on && this.ctx && this.ctx.state === 'running';
  },

  /** Тон (как в v4) + детюн и фильтр для «космических» тембров. */
  tone(freq, dur, type, gain, glideTo, delay, opt = {}) {
    if (!this.ready()) return;
    const c = this.ctx;
    const t = c.currentTime + (delay || 0);
    const o = c.createOscillator();
    const g = c.createGain();
    o.type = type || 'sine';
    o.frequency.setValueAtTime(freq, t);
    if (glideTo) o.frequency.exponentialRampToValueAtTime(glideTo, t + dur);
    if (opt.detune) o.detune.setValueAtTime(opt.detune, t);
    const peak = Math.max(0.0002, gain || 0.07);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(peak, t + (opt.attack || 0.02));
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    let node = o;
    if (opt.lp) {
      const f = c.createBiquadFilter();
      f.type = 'lowpass';
      f.frequency.setValueAtTime(opt.lp, t);
      f.Q.value = opt.q || 0.7;
      node.connect(f);
      node = f;
    }
    node.connect(g).connect(this.master);
    o.start(t);
    o.stop(t + dur + 0.05);
  },

  /** Шумовой «whoosh» с полосовым фильтром. */
  noise(dur, from, to, gain, delay = 0, q = 1.2) {
    if (!this.ready()) return;
    const c = this.ctx;
    const t = c.currentTime + delay;
    const len = Math.max(1, Math.floor(c.sampleRate * dur));
    const buf = c.createBuffer(1, len, c.sampleRate);
    const d = buf.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
    const src = c.createBufferSource();
    src.buffer = buf;
    const f = c.createBiquadFilter();
    f.type = 'bandpass';
    f.Q.value = q;
    f.frequency.setValueAtTime(from, t);
    f.frequency.exponentialRampToValueAtTime(to, t + dur);
    const g = c.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(gain, t + dur * 0.35);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(f).connect(g).connect(this.master);
    src.start(t);
    src.stop(t + dur + 0.05);
  },

  play(kind) {
    this.init();
    if (!this.ready()) return;
    const now = performance.now();
    if (this.last[kind] && now - this.last[kind] < 110) return; // без «пулемёта»
    this.last[kind] = now;
    const th = store.theme;
    const fn = (VOICES[th] || VOICES.office)[kind];
    if (fn) try { fn(this); } catch { /* */ }
  },
};

// Тембры по темам: ironman — синтетика (square/sine, чёткие атаки), starwars — «космос» (saw + детюн + глайды),
// office — мягкие (sine/triangle, низкая громкость, фильтр).
const VOICES = {
  ironman: {
    team: (s) => { s.tone(400, 0.1, 'square', 0.05, null, 0, { lp: 3200 }); s.tone(600, 0.13, 'square', 0.05, null, 0.09, { lp: 3200 }); },
    switch: (s) => s.tone(880, 0.06, 'square', 0.04, null, 0, { lp: 4000 }),
    nav: (s) => { s.noise(0.28, 600, 3200, 0.05); s.tone(1320, 0.05, 'square', 0.018, null, 0.16, { lp: 3500 }); },
    boot: (s) => { s.noise(0.6, 300, 4200, 0.05); [392, 523, 659, 784].forEach((f, i) => s.tone(f, 0.12, 'square', 0.03, null, 0.12 + i * 0.08, { lp: 3000 })); },
    plan: (s) => { [523, 659, 784].forEach((f) => s.tone(f, 0.55, 'sine', 0.035, null, 0.02)); s.tone(1046, 0.4, 'square', 0.012, null, 0.12, { lp: 2600 }); },
    approve: (s) => { s.tone(660, 0.1, 'square', 0.04, null, 0, { lp: 3000 }); s.tone(990, 0.16, 'square', 0.04, null, 0.11, { lp: 3000 }); },
    accept: (s) => s.tone(1760, 0.04, 'square', 0.025, null, 0, { lp: 5000 }),
    rework: (s) => { s.tone(110, 0.22, 'sawtooth', 0.04, 98, 0, { lp: 700 }); s.tone(116, 0.22, 'square', 0.02, 104, 0, { lp: 500 }); },
    artifact: (s) => s.tone(520, 0.09, 'sine', 0.06, 1040, 0),
    done: (s) => { s.tone(523, 0.12, 'sine', 0.05); s.tone(700, 0.12, 'sine', 0.05, null, 0.11); s.tone(940, 0.24, 'sine', 0.06, null, 0.22); s.tone(1400, 0.3, 'square', 0.015, null, 0.3, { lp: 3000 }); },
    error: (s) => s.tone(520, 0.38, 'square', 0.035, 160, 0, { lp: 1800 }),
  },
  starwars: {
    team: (s) => s.tone(150, 0.4, 'sawtooth', 0.06, 95, 0, { lp: 1400 }),
    switch: (s) => s.tone(700, 0.13, 'triangle', 0.05, 430),
    nav: (s) => { s.noise(0.42, 2400, 300, 0.05, 0, 0.8); s.tone(220, 0.4, 'sawtooth', 0.02, 110, 0, { lp: 900 }); },
    boot: (s) => { s.noise(0.9, 200, 5200, 0.06, 0, 0.6); s.tone(98, 1.0, 'sawtooth', 0.04, 392, 0, { lp: 1200, detune: 7 }); s.tone(98, 1.0, 'sawtooth', 0.03, 392, 0, { lp: 1200, detune: -9 }); },
    plan: (s) => { [330, 415, 495].forEach((f, i) => { s.tone(f, 0.9, 'sawtooth', 0.022, null, i * 0.05, { lp: 1600, detune: 6, attack: 0.08 }); s.tone(f, 0.9, 'sawtooth', 0.018, null, i * 0.05, { lp: 1600, detune: -6, attack: 0.08 }); }); },
    approve: (s) => { s.tone(330, 0.16, 'sawtooth', 0.05, null, 0, { lp: 1800 }); s.tone(495, 0.32, 'sawtooth', 0.05, null, 0.15, { lp: 1800 }); },
    accept: (s) => s.tone(1200, 0.08, 'triangle', 0.035, 1500),
    rework: (s) => { s.tone(90, 0.3, 'sawtooth', 0.045, 70, 0, { lp: 520, detune: 12 }); },
    artifact: (s) => { s.tone(880, 0.14, 'triangle', 0.05, 1320); s.tone(1760, 0.1, 'sine', 0.015, null, 0.05); },
    done: (s) => { [392, 523, 659].forEach((f, i) => s.tone(f, 0.22, 'sawtooth', 0.04, null, i * 0.14, { lp: 2200, detune: 5 })); s.tone(784, 0.7, 'sawtooth', 0.045, null, 0.42, { lp: 2400, detune: -5, attack: 0.05 }); },
    error: (s) => s.tone(400, 0.5, 'sawtooth', 0.04, 90, 0, { lp: 1200 }),
  },
  office: {
    team: (s) => { s.tone(523, 0.12, 'sine', 0.03); s.tone(659, 0.14, 'sine', 0.03, null, 0.08); },
    switch: (s) => s.tone(740, 0.07, 'sine', 0.025),
    nav: (s) => s.noise(0.22, 900, 1800, 0.018, 0, 0.9),
    boot: (s) => { s.tone(392, 0.35, 'sine', 0.03); s.tone(523, 0.45, 'sine', 0.03, null, 0.12); },
    plan: (s) => { [523, 659, 784].forEach((f, i) => s.tone(f, 0.6, 'sine', 0.025, null, i * 0.04, { attack: 0.03 })); },
    approve: (s) => { s.tone(587, 0.1, 'sine', 0.035); s.tone(880, 0.16, 'sine', 0.035, null, 0.1); },
    accept: (s) => s.tone(1320, 0.05, 'triangle', 0.02),
    rework: (s) => s.tone(165, 0.22, 'triangle', 0.035, 150, 0, { lp: 600 }),
    artifact: (s) => s.tone(660, 0.08, 'sine', 0.04, 990),
    done: (s) => { s.tone(523, 0.14, 'sine', 0.03); s.tone(659, 0.14, 'sine', 0.03, null, 0.12); s.tone(784, 0.3, 'sine', 0.035, null, 0.24); },
    error: (s) => s.tone(440, 0.32, 'triangle', 0.03, 220),
  },
};
