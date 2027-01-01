// Fully synthesized audio — no external files. Web Audio unlocks on the first click.
// A slow, mournful pentatonic koto pattern + low wind + distant taiko underscore
// every menu and duel, with punchy synthesized impacts for combat.

type SfxName =
  | 'slash' | 'heavySwing' | 'hit' | 'heavyHit' | 'deflect' | 'block' | 'break'
  | 'deathblow' | 'death' | 'resurrect' | 'heal' | 'healStart' | 'dodge' | 'jump' | 'guard'
  | 'ui' | 'uiBig' | 'count' | 'start' | 'win' | 'lose' | 'queue' | 'chat' | 'evade' | 'spawn'
  // trick weapons: draw telegraphs + comic impacts
  | 'trick' | 'squeak' | 'bonk' | 'gunshot' | 'rocket' | 'boom'
  // Sekiro-style cues: perilous warning sting + Mikiri Counter clang
  | 'perilous' | 'mikiri';

const PENTA = [146.83, 174.61, 196.0, 220.0, 261.63, 293.66, 349.23, 392.0, 440.0]; // D minor pentatonic-ish

export class AudioEngine {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private musicGain: GainNode | null = null;
  private sfxGain: GainNode | null = null;
  private noiseBuf: AudioBuffer | null = null;
  private started = false;
  private nextNote = 0;
  private nextDrum = 0;
  private noteIdx = 2;
  private muted = false;
  private musicTimer: number | null = null;
  volume = 0.8;

  init() {
    if (this.ctx) {
      if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
      return;
    }
    const Ctx = window.AudioContext || (window as any).webkitAudioContext;
    if (!Ctx) return;
    let ctx: AudioContext;
    try {
      ctx = new Ctx();
    } catch {
      return; // no audio device / blocked by policy: the game simply stays silent
    }
    this.ctx = ctx;
    // A missing or dying audio device (headless browsers, remote sessions, unplugged headsets) fires
    // an `error` event on the context; fold up quietly instead of letting every sound throw.
    ctx.addEventListener('error', () => this.shutdown());
    const master = ctx.createGain();
    master.gain.value = this.muted ? 0 : this.volume;
    master.connect(ctx.destination);
    this.master = master;

    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -16; comp.knee.value = 18; comp.ratio.value = 4; comp.attack.value = 0.004; comp.release.value = 0.22;
    comp.connect(master);
    this.sfxGain = ctx.createGain(); this.sfxGain.gain.value = 0.9; this.sfxGain.connect(comp);
    this.musicGain = ctx.createGain(); this.musicGain.gain.value = 0.55; this.musicGain.connect(comp);

    // noise buffer
    const len = ctx.sampleRate * 2;
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
    this.noiseBuf = buf;

    this.startAmbient();
    this.nextNote = ctx.currentTime + 1.8;
    this.nextDrum = ctx.currentTime + 3.2;
    this.started = true;
    this.musicTimer = window.setInterval(() => this.scheduleMusic(), 600);
  }

  setMuted(m: boolean) {
    this.muted = m;
    if (this.master && this.ctx) this.master.gain.setTargetAtTime(m ? 0 : this.volume, this.ctx.currentTime, 0.05);
  }

  /** Release the audio context after a device failure (the next init() may try a fresh one). */
  private shutdown() {
    if (this.musicTimer !== null) {
      window.clearInterval(this.musicTimer);
      this.musicTimer = null;
    }
    const ctx = this.ctx;
    this.ctx = null;
    this.master = null;
    this.musicGain = null;
    this.sfxGain = null;
    this.noiseBuf = null;
    this.started = false;
    if (ctx) {
      try { void ctx.close().catch(() => {}); } catch { /* already closed */ }
    }
  }

  private get t() { return this.ctx ? this.ctx.currentTime : 0; }

  private noiseSource(dur: number, filterType: BiquadFilterType, freq: number, q: number, gainPeak: number, dest: AudioNode, attack = 0.002, freqEnd?: number) {
    if (!this.ctx || !this.noiseBuf) return null;
    const ctx = this.ctx;
    const src = ctx.createBufferSource();
    src.buffer = this.noiseBuf;
    src.loop = true;
    const filter = ctx.createBiquadFilter();
    filter.type = filterType; filter.frequency.setValueAtTime(freq, ctx.currentTime); filter.Q.value = q;
    if (freqEnd !== undefined) filter.frequency.exponentialRampToValueAtTime(Math.max(20, freqEnd), ctx.currentTime + dur);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, ctx.currentTime);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, gainPeak), ctx.currentTime + Math.max(0.002, attack));
    g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + dur);
    src.connect(filter); filter.connect(g); g.connect(dest);
    src.start(); src.stop(ctx.currentTime + dur + 0.03);
    return g;
  }

  private tone(type: OscillatorType, f0: number, f1: number, dur: number, gainPeak: number, dest: AudioNode, delay = 0, attack = 0.004) {
    if (!this.ctx) return;
    const ctx = this.ctx;
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = type;
    const t0 = ctx.currentTime + delay;
    osc.frequency.setValueAtTime(Math.max(20, f0), t0);
    if (f1 !== f0) osc.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t0 + dur);
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, gainPeak), t0 + Math.max(0.002, attack));
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    osc.connect(g); g.connect(dest);
    osc.start(t0); osc.stop(t0 + dur + 0.04);
  }

  /** Player-relative gain for spatialized combat sounds. */
  private spatial(dist: number, base: number): number {
    const k = Math.max(0.12, 1 - dist / 32);
    return base * k * k;
  }

  sfx(name: SfxName, dist = 0, arg = 0) {
    if (!this.ctx || !this.sfxGain) return;
    const out = this.sfxGain;
    const s = this.spatial(dist, 1);
    switch (name) {
      case 'slash': {
        // katana whoosh: three layers of moving air — a rising "fwoosh", a falling body sweep and
        // a thin high hiss at the tip. Pure filtered noise, no pitched beep. arg = combo step so
        // each hit of the string has a slightly different pitch (0 = first, 4 = finisher).
        const k = 1 + (arg % 5) * 0.055;
        this.noiseSource(0.19, 'bandpass', 380 * k, 0.85, 0.38 * s, out, 0.042, 2700 * k);
        this.noiseSource(0.26, 'bandpass', 1400 * k, 0.65, 0.32 * s, out, 0.052, 430 * k);
        this.noiseSource(0.17, 'highpass', 4300, 0.5, 0.075 * s, out, 0.048, 2300);
        break;
      }
      case 'heavySwing':
        // heavier, slower arc: big low "whoom" with a darker air sweep and pressure thump
        this.noiseSource(0.44, 'bandpass', 210, 0.8, 0.52 * s, out, 0.095, 1350);
        this.noiseSource(0.36, 'bandpass', 980, 0.6, 0.38 * s, out, 0.105, 210);
        this.noiseSource(0.28, 'highpass', 3200, 0.5, 0.07 * s, out, 0.1, 1900);
        this.tone('sine', 128, 56, 0.32, 0.15 * s, out, 0.06, 0.08);
        break;
      case 'hit':
        // wet blade-on-body impact: low thump, mid bandpass "thwack" that falls in pitch, skin slap
        this.tone('sine', 168, 46, 0.17, 0.5 * s, out, 0, 0.003);
        this.noiseSource(0.13, 'bandpass', 640, 0.9, 0.56 * s, out, 0.002, 190);
        this.noiseSource(0.05, 'highpass', 3300, 0.6, 0.22 * s, out, 0.001, 1900);
        break;
      case 'heavyHit':
        // deep cleaving blow: long sub drop, fat wet noise body, crunch on top
        this.tone('sine', 104, 30, 0.4, 0.72 * s, out, 0, 0.003);
        this.noiseSource(0.24, 'bandpass', 470, 0.8, 0.7 * s, out, 0.002, 120);
        this.noiseSource(0.1, 'highpass', 2300, 0.6, 0.32 * s, out, 0.001, 1400);
        this.noiseSource(0.08, 'lowpass', 900, 0.7, 0.34 * s, out, 0.012, 200);
        break;
      case 'deflect': {
        // PERFECT deflect: a bright, ringing, almost bell-like steel "SHING" — inharmonic high
        // partials with a long shimmering tail, a hard transient click and a short low "thock".
        const heavy = arg > 0;
        const base = heavy ? 1480 : 1860;
        const partials = heavy ? [1, 1.51, 2.05, 2.63, 3.42, 4.37, 5.6] : [1, 1.58, 2.24, 2.92, 3.86, 4.9, 6.3];
        partials.forEach((q, i) => {
          const f = base * q;
          const dur = (heavy ? 0.72 : 0.6) * (1 - i * 0.09);
          const g = (heavy ? 0.25 : 0.22) / Math.pow(i + 1, 0.72) * s;
          this.tone('sine', f, f * 0.994, dur, g, out, 0, 0.001);
          if (i < 3) this.tone('triangle', f * 1.003, f * 0.992, dur * 0.7, g * 0.28, out, 0.002, 0.001);
        });
        this.noiseSource(0.055, 'highpass', 6200, 0.7, (heavy ? 0.62 : 0.48) * s, out, 0.001, 3600);
        this.tone('triangle', 280, 118, 0.1, 0.26 * s, out, 0, 0.001);
        this.tone('sine', 150, 62, 0.16, 0.3 * s, out, 0, 0.002);
        break;
      }
      case 'block':
        // ORDINARY block: a dull, short, low metallic "clank" — clipped partials, a woody thud and
        // a small noise scrape, deliberately much shorter and darker than the deflect ring.
        [1, 2.36, 3.71, 5.23].forEach((q, i) => {
          const f = 780 * q;
          this.tone('triangle', f, f * 0.985, 0.14 - i * 0.022, (0.13 / (i + 1)) * s, out, 0, 0.001);
        });
        this.tone('triangle', 215, 108, 0.11, 0.3 * s, out, 0, 0.002);
        this.noiseSource(0.075, 'bandpass', 1700, 1.4, 0.34 * s, out, 0.001, 820);
        break;
      case 'break':
        this.tone('sine', 160, 38, 0.65, 0.55 * s, out, 0, 0.004);
        this.noiseSource(0.5, 'lowpass', 1100, 0.7, 0.45 * s, out, 0.002, 140);
        this.tone('sine', 1760, 1560, 0.85, 0.14 * s, out, 0.02, 0.002);
        this.tone('sine', 2637, 2400, 0.6, 0.08 * s, out, 0.02, 0.002);
        break;
      case 'deathblow': {
        // DEATHBLOW: a piercing steel "shing" as the blade drives in, a wet tearing stab, then a
        // huge sub-heavy boom that rings out and a bright shimmering overtone over the top.
        this.noiseSource(0.07, 'highpass', 5200, 0.8, 0.7, out, 0.001);
        [1, 1.52, 2.31, 3.17, 4.44].forEach((q, i) => {
          const f = 2140 * q;
          this.tone('sine', f, f * 1.012, 1.15 - i * 0.1, 0.2 / Math.pow(i + 1, 0.8), out, 0.012 + i * 0.004, 0.002);
        });
        this.noiseSource(0.2, 'bandpass', 700, 0.9, 0.8, out, 0.006, 150);
        this.tone('sine', 86, 26, 1.15, 0.85, out, 0, 0.004);
        this.tone('triangle', 130, 44, 0.55, 0.32, out, 0.004, 0.003);
        this.noiseSource(0.75, 'lowpass', 760, 0.7, 0.62, out, 0.012, 90);
        this.noiseSource(0.4, 'highpass', 3200, 0.6, 0.2, out, 0.08, 1800);
        break;
      }
      case 'death':
        this.tone('sine', 210, 52, 0.7, 0.34 * s, out, 0, 0.005);
        this.noiseSource(0.5, 'lowpass', 900, 0.6, 0.3 * s, out, 0.01, 160);
        break;
      case 'heal':
        [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => this.tone('sine', f, f, 0.4, 0.11, out, i * 0.075, 0.02));
        this.noiseSource(0.4, 'bandpass', 2500, 0.6, 0.05, out, 0.1);
        break;
      case 'healStart':
        this.tone('sine', 392, 523.25, 0.3, 0.07 * s, out, 0, 0.02);
        break;
      case 'resurrect': {
        // RESURRECTION: a low swell that rises like a drawn breath, a bright bell chord blooming
        // over it, and a soft low drum pulse. arg 0 = self, 1 = someone else in the arena (fuller).
        const full = arg === 0 ? 1 : 0.75;
        this.tone('sine', 73.42, 146.83, 1.1, 0.3 * full, out, 0, 0.45);
        this.tone('triangle', 146.83, 293.66, 1.0, 0.13 * full, out, 0.08, 0.4);
        this.noiseSource(1.05, 'bandpass', 380, 0.7, 0.2 * full, out, 0.5, 2400);
        this.tone('sine', 62, 28, 0.9, 0.55 * full, out, 0.02, 0.006);
        // D minor add9 bell-ish chord, staggered bloom with long tails
        [293.66, 440, 587.33, 698.46, 880, 1174.66].forEach((f, i) => {
          const d = 0.06 + i * 0.055;
          this.tone('sine', f, f, 1.5, 0.13 * full / (1 + i * 0.18), out, d, 0.03);
          this.tone('sine', f * 2.01, f * 2.01, 0.9, 0.045 * full, out, d + 0.01, 0.02);
        });
        this.noiseSource(0.06, 'highpass', 5600, 0.7, 0.24 * full, out, 0.32);
        break;
      }
      case 'dodge':
        this.noiseSource(0.2, 'bandpass', 900, 0.8, 0.24 * s, out, 0.025, 2400);
        break;
      case 'jump':
        this.tone('sine', 240, 420, 0.12, 0.07 * s, out, 0, 0.01);
        this.noiseSource(0.1, 'highpass', 1800, 0.6, 0.08 * s, out, 0.005);
        break;
      case 'guard':
        this.tone('triangle', 900, 1050, 0.04, 0.035, out, 0, 0.002);
        break;
      case 'evade':
        this.noiseSource(0.14, 'highpass', 3000, 0.8, 0.1, out, 0.01, 6000);
        break;
      case 'spawn':
        this.tone('sine', 293.66, 440, 0.6, 0.09, out, 0, 0.08);
        this.tone('sine', 440, 587.33, 0.6, 0.06, out, 0.12, 0.08);
        break;
      case 'ui':
        this.tone('triangle', 880, 760, 0.06, 0.055, out, 0, 0.002);
        break;
      case 'uiBig':
        this.tone('triangle', 440, 660, 0.14, 0.09, out, 0, 0.003);
        this.tone('sine', 660, 990, 0.18, 0.06, out, 0.05, 0.004);
        break;
      case 'count':
        this.tone('sine', 440, 440, 0.22, 0.16, out, 0, 0.003);
        this.noiseSource(0.08, 'highpass', 2400, 0.6, 0.06, out, 0.002);
        break;
      case 'start':
        this.tone('sine', 523.25, 523.25, 0.7, 0.18, out, 0, 0.004);
        this.tone('sine', 783.99, 783.99, 0.9, 0.13, out, 0.06, 0.004);
        this.tone('sine', 1046.5, 1046.5, 1.1, 0.09, out, 0.12, 0.004);
        this.drum(0.8, 0, true);
        break;
      case 'win':
        [293.66, 349.23, 440, 587.33, 698.46].forEach((f, i) => this.tone('triangle', f, f, 0.6, 0.13, out, i * 0.1, 0.01));
        this.drum(0.9, 0, true);
        break;
      case 'lose':
        [220, 196, 174.61, 146.83].forEach((f, i) => this.tone('sine', f, f * 0.98, 0.7, 0.13, out, i * 0.16, 0.02));
        this.drum(0.7, 0.1, false);
        break;
      case 'queue':
        this.tone('sine', 587.33, 698.46, 0.14, 0.08, out, 0, 0.008);
        break;
      case 'chat':
        this.tone('triangle', 1040, 880, 0.05, 0.04, out, 0, 0.002);
        break;
      case 'trick': {
        // Draw telegraph — tells the table what just came out of the sleeve before it lands.
        // arg: 0 mallet (squeak-squeak), 1 pistol (cock-clack), 2 bazooka (ominous horn).
        if (arg === 0) {
          this.tone('sine', 1500, 2400, 0.09, 0.2 * s, out, 0, 0.004);
          this.tone('sine', 2400, 1700, 0.1, 0.18 * s, out, 0.11, 0.004);
        } else if (arg === 1) {
          this.noiseSource(0.035, 'highpass', 2600, 0.9, 0.3 * s, out, 0.001);
          this.noiseSource(0.035, 'highpass', 2000, 0.9, 0.34 * s, out, 0.001);
          this.tone('triangle', 700, 520, 0.05, 0.08 * s, out, 0, 0.002);
        } else {
          this.tone('sawtooth', 62, 128, 0.75, 0.2 * s, out, 0, 0.05);
          this.tone('square', 62, 128, 0.75, 0.07 * s, out, 0, 0.05);
          this.tone('sawtooth', 186, 384, 0.75, 0.045 * s, out, 0.02, 0.06);
        }
        break;
      }
      case 'squeak':
        this.tone('sine', 1900, 2700, 0.07, 0.24 * s, out, 0, 0.004);
        this.tone('sine', 2500, 1750, 0.1, 0.2 * s, out, 0.075, 0.004);
        break;
      case 'bonk':
        this.tone('sine', 230, 86, 0.2, 0.55 * s, out, 0, 0.003);
        this.tone('triangle', 520, 240, 0.09, 0.2 * s, out, 0, 0.002);
        this.noiseSource(0.07, 'bandpass', 760, 1.2, 0.28 * s, out, 0.002, 420);
        break;
      case 'gunshot':
        this.noiseSource(0.18, 'highpass', 900, 0.7, 0.75 * s, out, 0.001, 260);
        this.tone('square', 190, 48, 0.12, 0.3 * s, out, 0, 0.002);
        this.tone('sine', 120, 40, 0.2, 0.4 * s, out, 0, 0.003);
        break;
      case 'rocket':
        this.noiseSource(0.75, 'bandpass', 420, 0.8, 0.5 * s, out, 0.03, 1900);
        this.tone('sawtooth', 80, 240, 0.55, 0.2 * s, out, 0, 0.02);
        this.tone('sine', 110, 46, 0.3, 0.45 * s, out, 0, 0.004);
        break;
      case 'boom':
        this.noiseSource(1.0, 'lowpass', 900, 0.6, 1.0 * s, out, 0.004, 70);
        this.tone('sine', 96, 26, 0.7, 0.8 * s, out, 0, 0.004);
        this.noiseSource(0.35, 'bandpass', 2400, 0.8, 0.35 * s, out, 0.002, 280);
        break;
      case 'perilous': {
        // sharp, dissonant warning sting: a rising metallic shriek over a low pulse
        this.tone('sawtooth', 740, 1480, 0.3, 0.2 * s, out, 0, 0.004);
        this.tone('sawtooth', 1050, 2100, 0.3, 0.11 * s, out, 0.01, 0.004);
        this.tone('sine', 92, 60, 0.34, 0.38 * s, out, 0, 0.006);
        this.noiseSource(0.22, 'highpass', 3600, 0.7, 0.28 * s, out, 0.003);
        break;
      }
      case 'mikiri': {
        // huge low clang + stomp thud: blade stamped down, enemy staggered
        this.tone('sine', 1180, 1090, 0.7, 0.2 * s, out, 0, 0.002);
        this.tone('sine', 1960, 3220, 0.5, 0.12 * s, out, 0, 0.002);
        this.tone('triangle', 290, 280, 0.9, 0.16 * s, out, 0.012, 0.002);
        this.tone('sine', 110, 36, 0.42, 0.6 * s, out, 0, 0.003);
        this.noiseSource(0.1, 'highpass', 4800, 0.8, 0.4 * s, out, 0.001);
        break;
      }
    }
  }

  private drum(gain: number, delay: number, strike = false) {
    if (!this.ctx || !this.musicGain) return;
    const ctx = this.ctx;
    const t0 = ctx.currentTime + delay;
    const osc = ctx.createOscillator(); const g = ctx.createGain();
    osc.type = 'sine'; osc.frequency.setValueAtTime(strike ? 96 : 82, t0); osc.frequency.exponentialRampToValueAtTime(38, t0 + 0.42);
    g.gain.setValueAtTime(0.0001, t0); g.gain.exponentialRampToValueAtTime(Math.max(0.0002, gain), t0 + 0.008); g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.62);
    osc.connect(g); g.connect(this.musicGain); osc.start(t0); osc.stop(t0 + 0.7);
    // skin noise
    const src = ctx.createBufferSource(); src.buffer = this.noiseBuf; src.loop = true;
    const f = ctx.createBiquadFilter(); f.type = 'lowpass'; f.frequency.value = 240;
    const ng = ctx.createGain(); ng.gain.setValueAtTime(0.0001, t0); ng.gain.exponentialRampToValueAtTime(Math.max(0.0002, gain * 0.45), t0 + 0.006); ng.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.22);
    src.connect(f); f.connect(ng); ng.connect(this.musicGain); src.start(t0); src.stop(t0 + 0.25);
  }

  private koto(freq: number, when: number, gain = 0.12) {
    if (!this.ctx || !this.musicGain) return;
    const ctx = this.ctx;
    const osc = ctx.createOscillator(); const osc2 = ctx.createOscillator();
    const g = ctx.createGain(); const f = ctx.createBiquadFilter();
    osc.type = 'triangle'; osc2.type = 'sine';
    osc.frequency.setValueAtTime(freq, when); osc2.frequency.setValueAtTime(freq * 2.005, when);
    f.type = 'bandpass'; f.frequency.setValueAtTime(freq * 3.2, when); f.frequency.exponentialRampToValueAtTime(freq * 1.2, when + 0.5); f.Q.value = 1.3;
    g.gain.setValueAtTime(0.0001, when);
    g.gain.exponentialRampToValueAtTime(gain, when + 0.012);
    g.gain.exponentialRampToValueAtTime(gain * 0.3, when + 0.35);
    g.gain.exponentialRampToValueAtTime(0.0001, when + 2.4);
    const g2 = ctx.createGain(); g2.gain.value = 0.22;
    osc.connect(f); osc2.connect(g2); g2.connect(f); f.connect(g); g.connect(this.musicGain);
    osc.start(when); osc2.start(when); osc.stop(when + 2.6); osc2.stop(when + 2.6);
  }

  private scheduleMusic() {
    if (!this.ctx || !this.musicGain || this.ctx.state !== 'running') return;
    const now = this.ctx.currentTime;
    // queue notes up to ~1.5s ahead
    while (this.nextNote < now + 1.4) {
      if (this.nextNote < now - 0.5) this.nextNote = now + 0.15;
      const step = Math.random() < 0.28 ? (Math.random() < 0.5 ? -2 : 2) : (Math.random() < 0.5 ? -1 : 1);
      this.noteIdx = Math.max(0, Math.min(PENTA.length - 1, this.noteIdx + step));
      const f = PENTA[this.noteIdx];
      this.koto(f, this.nextNote, 0.075 + Math.random() * 0.05);
      if (Math.random() < 0.22) this.koto(f * 1.5, this.nextNote + 0.16, 0.035);
      this.nextNote += [0.62, 0.74, 0.86, 1.12, 1.3][(Math.random() * 5) | 0];
    }
    while (this.nextDrum < now + 1.2) {
      if (this.nextDrum < now - 0.5) this.nextDrum = now + 0.4;
      this.drum(0.32, Math.max(0, this.nextDrum - now));
      if (Math.random() < 0.35) this.drum(0.2, Math.max(0, this.nextDrum - now + 0.24));
      this.nextDrum += 3.6 + Math.random() * 2.6;
    }
  }

  private startAmbient() {
    if (!this.ctx || !this.noiseBuf || !this.musicGain) return;
    const ctx = this.ctx;
    // wind bed
    const src = ctx.createBufferSource(); src.buffer = this.noiseBuf; src.loop = true;
    const f = ctx.createBiquadFilter(); f.type = 'lowpass'; f.frequency.value = 320; f.Q.value = 0.4;
    const g = ctx.createGain(); g.gain.value = 0.11;
    const lfo = ctx.createOscillator(); lfo.frequency.value = 0.09;
    const lfoGain = ctx.createGain(); lfoGain.gain.value = 0.045;
    lfo.connect(lfoGain); lfoGain.connect(g.gain);
    src.connect(f); f.connect(g); g.connect(this.musicGain);
    src.start(); lfo.start();
    // low drone
    for (const [freq, gain, detune] of [[73.42, 0.045, 0], [110, 0.028, 7], [146.83, 0.018, -6]] as const) {
      const osc = ctx.createOscillator(); osc.type = 'sine'; osc.frequency.value = freq; osc.detune.value = detune;
      const og = ctx.createGain(); og.gain.value = gain;
      const slow = ctx.createOscillator(); slow.frequency.value = 0.05 + Math.random() * 0.05;
      const slowG = ctx.createGain(); slowG.gain.value = gain * 0.55;
      slow.connect(slowG); slowG.connect(og.gain);
      osc.connect(og); og.connect(this.musicGain);
      osc.start(); slow.start();
    }
  }
}
