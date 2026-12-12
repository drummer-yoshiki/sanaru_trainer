// Lightweight Web Audio API sound effects (no external audio files needed)

class SoundEngine {
  constructor() {
    this.ctx = null;
    this.enabled = true;
  }

  setEnabled(flag) {
    this.enabled = Boolean(flag);
  }

  ensureContext() {
    if (!this.enabled) return null;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return null;
    if (!this.ctx) this.ctx = new AudioCtx();
    if (this.ctx.state === "suspended") {
      this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  playTone(freq, duration, { type = "sine", gain = 0.14, delay = 0 } = {}) {
    const ctx = this.ensureContext();
    if (!ctx) return;
    const now = ctx.currentTime + delay;
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);
    g.gain.setValueAtTime(0.001, now);
    g.gain.exponentialRampToValueAtTime(gain, now + 0.015);
    g.gain.exponentialRampToValueAtTime(0.001, now + duration);
    osc.connect(g);
    g.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + duration + 0.02);
  }

  tap() {
    this.playTone(520, 0.055, { type: "triangle", gain: 0.07 });
  }

  correct(combo = 1) {
    const boost = Math.min(4, Math.max(0, combo - 1)) * 35;
    this.playTone(523.25 + boost, 0.11, { type: "triangle", gain: 0.14, delay: 0 });
    this.playTone(659.25 + boost, 0.14, { type: "triangle", gain: 0.15, delay: 0.08 });
    this.playTone(783.99 + boost, 0.22, { type: "sine", gain: 0.14, delay: 0.15 });
  }

  wrong() {
    this.playTone(280, 0.14, { type: "sawtooth", gain: 0.07, delay: 0 });
    this.playTone(215, 0.22, { type: "sawtooth", gain: 0.07, delay: 0.11 });
  }

  fanfare() {
    const notes = [523.25, 659.25, 783.99, 1046.5];
    notes.forEach((n, idx) => {
      this.playTone(n, idx === notes.length - 1 ? 0.4 : 0.13, {
        type: "triangle",
        gain: 0.15,
        delay: idx * 0.1
      });
    });
  }
}

export const sound = new SoundEngine();
