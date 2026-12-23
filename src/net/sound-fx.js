/* =========================================================================
 * Zero-Dependency Web Audio API Sound Effects Engine
 * Synthesizes crisp, subtle arcade/party cues without external audio files.
 * ========================================================================= */

const SFX_KEY = "tanime_sfx_v1";

class SoundFxEngine {
  constructor() {
    this.ctx = null;
    this.enabled = true;
    try {
      const saved = localStorage.getItem(SFX_KEY);
      if (saved === "0") this.enabled = false;
    } catch (_) {}
  }

  _ensureCtx() {
    if (!this.ctx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (Ctx) this.ctx = new Ctx();
    }
    if (this.ctx && this.ctx.state === "suspended") {
      this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  unlock() {
    try {
      this._ensureCtx();
    } catch (_) {}
  }

  setEnabled(on) {
    this.enabled = Boolean(on);
    try {
      localStorage.setItem(SFX_KEY, this.enabled ? "1" : "0");
    } catch (_) {}
    return this.enabled;
  }

  toggle() {
    return this.setEnabled(!this.enabled);
  }

  _tone(freq, { type = "sine", start = 0, duration = 0.12, gain = 0.12, endFreq = null } = {}) {
    if (!this.enabled) return;
    const ctx = this._ensureCtx();
    if (!ctx) return;
    const now = ctx.currentTime + start;
    const osc = ctx.createOscillator();
    const amp = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);
    if (endFreq != null) {
      osc.frequency.exponentialRampToValueAtTime(Math.max(40, endFreq), now + duration);
    }
    amp.gain.setValueAtTime(0.0001, now);
    amp.gain.linearRampToValueAtTime(gain, now + 0.012);
    amp.gain.exponentialRampToValueAtTime(0.0001, now + duration);
    osc.connect(amp);
    amp.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + duration + 0.02);
  }

  click() {
    this._tone(620, { type: "triangle", duration: 0.055, gain: 0.06, endFreq: 760 });
  }

  lock() {
    this._tone(523.25, { type: "triangle", duration: 0.08, gain: 0.09 });
    this._tone(783.99, { type: "triangle", start: 0.055, duration: 0.1, gain: 0.08 });
  }

  correct() {
    this._tone(523.25, { type: "triangle", start: 0, duration: 0.12, gain: 0.12 });
    this._tone(659.25, { type: "triangle", start: 0.075, duration: 0.14, gain: 0.12 });
    this._tone(783.99, { type: "triangle", start: 0.15, duration: 0.22, gain: 0.13 });
  }

  wrong() {
    this._tone(270, { type: "sawtooth", start: 0, duration: 0.14, gain: 0.07, endFreq: 210 });
    this._tone(200, { type: "sawtooth", start: 0.11, duration: 0.2, gain: 0.07, endFreq: 145 });
  }

  buzz() {
    this._tone(880, { type: "square", start: 0, duration: 0.09, gain: 0.08 });
    this._tone(1174.66, { type: "square", start: 0.07, duration: 0.18, gain: 0.09 });
  }

  tick(urgent = false) {
    this._tone(urgent ? 980 : 660, { type: "sine", duration: 0.045, gain: urgent ? 0.075 : 0.04 });
  }

  roundStart() {
    this._tone(440, { type: "triangle", start: 0, duration: 0.09, gain: 0.09 });
    this._tone(659.25, { type: "triangle", start: 0.08, duration: 0.16, gain: 0.1 });
  }

  reveal() {
    this._tone(587.33, { type: "sine", start: 0, duration: 0.14, gain: 0.09 });
    this._tone(880, { type: "sine", start: 0.09, duration: 0.24, gain: 0.1 });
  }

  podium() {
    const notes = [523.25, 659.25, 783.99, 1046.5];
    notes.forEach((n, idx) => {
      this._tone(n, { type: "triangle", start: idx * 0.1, duration: idx === 3 ? 0.45 : 0.15, gain: 0.12 });
    });
  }
}

export const soundFx = new SoundFxEngine();
