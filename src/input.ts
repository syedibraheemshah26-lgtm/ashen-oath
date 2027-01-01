// Keyboard + mouse + touch input. Actions are queued and consumed by the game loop.

export type GameAction =
  | 'light' | 'heavy' | 'thrust' | 'art' | 'guardDown' | 'guardUp' | 'jump' | 'dodge'
  | 'heal' | 'deathblow' | 'lock' | 'pause'
  | 'use:mallet' | 'use:pistol' | 'use:bazooka';

/** Hold this long on the attack control and the tap becomes a charged thrust instead of a slash.
 *  Guard + Attack (tap or hold) is a Combat Art. */
const HOLD_MS = 280;

/** Tap Shift shorter than this = step dodge; holding it past this point = sprint (Sekiro style). */
const SHIFT_TAP_MS = 190;

/** Most presses honoured in a single frame (a burst beyond this is thinned by priority). */
const MAX_ACTIONS_PER_FRAME = 3;

export class Input {
  canvas: HTMLCanvasElement | null = null;
  enabled = false;
  locked = false;
  isTouch = false;

  /**
   * Wired by main.ts to the HUD: true when a deathblow would be accepted right now (broken foe,
   * close, inside the forward sector). The attack control then taps into EXECUTE instead of SLASH.
   */
  execReady: () => boolean = () => false;

  /** Mouse / touch look multipliers, set from Options. */
  lookSens = 1;
  invertY = false;

  /**
   * TPS trigger: true while a sidearm is drawn (Game mirrors the snapshot's `eq` here). The attack
   * control then fires the gun — tap fires at once, holding keeps firing — instead of slashing.
   */
  autoFire = false;
  autoFireRepeatMs = 240;

  private keys = new Set<string>();
  private actions: GameAction[] = [];
  private dx = 0;
  private dy = 0;
  /** True right after pointer lock engages: the first mousemove of a lock often carries a huge bogus delta. */
  private lookFresh = false;
  private guardHeldMouse = false;
  private guardHeldKey = false;
  // Tap-or-hold on the attack control is resolved once per frame in pollHold() from the live
  // press state — never from a timer. A timer can fire while the release event is still queued
  // behind a slow frame, which used to turn quick taps into surprise thrusts mid-combo.
  private holdSrc: 'mouse' | 'touch' | null = null; // press that can still grow into a hold
  private holdStart = 0; // event.timeStamp of that press
  private holdFired = false; // the hold attack has already been sent for this press
  private touchHoldBtn: HTMLButtonElement | null = null; // SLASH button (gets the "held" look)
  private mouseDown = false;
  private autoNext = 0; // next repeat of a held trigger while a firearm is drawn
  private keyAutoNext = 0;
  private shiftAt = 0;
  private shiftHeld = false;
  private shiftSprint = false;
  private shiftTimer = 0;
  // Touch sprint: dragging the stick into the pad above the joystick sprints; releasing there
  // locks sprint on (the pad stays lit) until the joystick is touched again.
  private touchSprint = false;
  private sprintLocked = false;

  // virtual controls
  private stickX = 0; // +1 = right
  private stickY = 0; // +1 = forward
  private joyId: number | null = null;
  private joyBase: HTMLElement | null = null;
  private joyKnob: HTMLElement | null = null;
  private lookId: number | null = null;
  private lookLastX = 0;
  private lookLastY = 0;
  private touchGuardHeld = false;

  onLockChange: ((locked: boolean) => void) | null = null;
  onAnyAction: (() => void) | null = null;

  constructor() {
    const params = new URLSearchParams(location.search);
    this.isTouch = params.has('touch') || matchMedia('(pointer: coarse)').matches;
    if (this.isTouch) document.body.classList.add('touch');

    window.addEventListener('keydown', (e) => this.onKeyDown(e));
    window.addEventListener('keyup', (e) => this.onKeyUp(e));
    window.addEventListener('blur', () => this.releaseAll());
    document.addEventListener('contextmenu', (e) => {
      if (this.enabled) e.preventDefault();
    });

    window.addEventListener('mousemove', (e) => {
      if (!this.enabled || !this.locked) return;
      // The browser sometimes reports one enormous delta when the lock engages (or warps the
      // cursor back to the centre). Swallow that first event and clamp single-event spikes so
      // the camera never snaps round on its own; real flicks stay well inside the cap even at 10 FPS.
      if (this.lookFresh) { this.lookFresh = false; return; }
      const LOOK_SPIKE = 420;
      this.dx += Math.max(-LOOK_SPIKE, Math.min(LOOK_SPIKE, e.movementX || 0));
      this.dy += Math.max(-LOOK_SPIKE, Math.min(LOOK_SPIKE, e.movementY || 0));
    });
    // Attack is one control: tap = slash (chains), hold = heavy, and a tap while EXECUTE is armed
    // becomes the deathblow. Guard arms the parry window on press, then falls back to held block.
    window.addEventListener('mousedown', (e) => {
      if (!this.enabled || !this.locked) return;
      if (e.button === 0) this.attackDown();
      else if (e.button === 1) { e.preventDefault(); this.push('lock'); }
      else if (e.button === 2) { this.guardHeldMouse = true; this.push('guardDown'); }
    });
    window.addEventListener('mouseup', (e) => {
      if (e.button === 0) this.attackUp();
      else if (e.button === 2 && this.guardHeldMouse) {
        this.guardHeldMouse = false;
        if (this.enabled) this.push('guardUp');
      }
    });
    document.addEventListener('pointerlockchange', () => {
      const locked = this.locked = document.pointerLockElement === this.canvas;
      if (locked) { this.lookFresh = true; this.dx = 0; this.dy = 0; }
      this.onLockChange?.(locked);
      if (!locked) {
        this.keys.clear();
        this.attackCancel();
        if (this.guardHeldMouse) { this.guardHeldMouse = false; if (this.enabled) this.push('guardUp'); }
      }
    });
    document.addEventListener('pointerlockerror', () => {
      this.locked = false;
      this.onLockChange?.(false);
    });

    this.buildTouchUi();
  }

  attachCanvas(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    canvas.addEventListener('click', () => {
      if (this.enabled && !this.locked && !this.isTouch) this.requestLock();
    });
  }

  requestLock() {
    if (this.isTouch || !this.canvas) return;
    try {
      const p = this.canvas.requestPointerLock() as unknown as Promise<void> | undefined;
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch {}
  }

  releaseLock() {
    if (document.pointerLockElement) document.exitPointerLock();
  }

  private push(a: GameAction) {
    if (!this.enabled) return;
    // Bounded queue: a stalled frame must never hoard an unbounded backlog of presses.
    if (this.actions.length >= 16) this.actions.shift();
    this.actions.push(a);
    this.onAnyAction?.();
  }

  /** Fire the drawn sidearm on the press itself and arm the hold repeat. */
  private fireShot() {
    this.holdFired = true;
    this.autoNext = performance.now() + this.autoFireRepeatMs;
    this.push('light');
  }

  /** Is guard currently held (mouse, keyboard or touch)? Guard + Attack = Combat Art. */
  private guardHeld(): boolean {
    return this.guardHeldMouse || this.guardHeldKey || this.touchGuardHeld;
  }

  /** Tap or hold on the desktop attack control (LMB with pointer lock). */
  private attackDown() {
    if (this.mouseDown) return;
    this.mouseDown = true;
    this.holdSrc = 'mouse';
    this.holdFired = false;
    // Measured from when the press is HANDLED, not its e.timeStamp: after a stalled frame the
    // browser can deliver a quick press and its release a few tasks apart, and the press's own
    // timestamp would already read older than HOLD_MS at that point — turning the tap into a thrust.
    this.holdStart = performance.now();
    if (this.autoFire) this.fireShot();
  }

  /**
   * Turn a press that has been held past HOLD_MS into the charged thrust (or a Combat Art when
   * guard is held too). Runs at the top of every frame from consumeActions(): by the time a frame
   * runs, any release that already happened has been dispatched, so a press still down here was
   * genuinely held — a quick tap can never leak a thrust.
   */
  private pollHold() {
    if (!this.enabled || !this.holdSrc) return;
    const now = performance.now();
    if (this.autoFire) {
      // TPS trigger: the first shot already left on the press; a held control keeps firing.
      if (this.holdSrc === 'touch') this.touchHoldBtn?.classList.add('held');
      if (now >= this.autoNext) { this.autoNext = now + this.autoFireRepeatMs; this.holdFired = true; this.push('light'); }
      return;
    }
    if (this.holdFired) return;
    if (now - this.holdStart < HOLD_MS) return;
    this.holdFired = true;
    const kind = this.guardHeld() ? 'art' : 'thrust';
    if (this.holdSrc === 'touch') this.touchHoldBtn?.classList.add('held');
    this.push(kind);
  }

  private attackUp() {
    if (!this.mouseDown) return;
    this.mouseDown = false;
    if (this.holdSrc === 'mouse') this.holdSrc = null;
    if (this.holdFired) { this.holdFired = false; return; } // the hold already settled this press
    if (this.execReady()) { this.push('deathblow'); return; }
    this.push(this.guardHeld() ? 'art' : 'light');
  }

  private attackCancel() {
    this.mouseDown = false;
    if (this.holdSrc === 'mouse') this.holdSrc = null;
    this.holdFired = false;
  }

  private onKeyDown(e: KeyboardEvent) {
    if (!this.enabled) return;
    const code = e.code;
    if (['Tab', 'Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(code)) e.preventDefault();
    if (e.repeat) {
      // Held J with a sidearm drawn keeps firing (throttled to the trigger repeat).
      const now = performance.now();
      if (code === 'KeyJ' && this.autoFire && now >= this.keyAutoNext) {
        this.keyAutoNext = now + this.autoFireRepeatMs;
        this.push('light');
      }
      return;
    }
    this.keys.add(code);
    switch (code) {
      case 'KeyQ': this.push('thrust'); break; // the heavy slot is the thrust
      case 'Digit1': this.push('use:mallet'); break;
      case 'Digit2': this.push('use:pistol'); break;
      case 'Digit3': this.push('use:bazooka'); break;
      case 'KeyF': this.push('deathblow'); break;
      case 'KeyR': this.push('heal'); break;
      case 'Space': this.push('jump'); break;
      case 'ControlLeft': case 'ControlRight': case 'KeyC': this.push('dodge'); break;
      case 'Tab': this.push('lock'); break;
      case 'ShiftLeft': case 'ShiftRight': this.shiftDown(e.timeStamp); break;
      case 'KeyJ':
        this.keyAutoNext = performance.now() + this.autoFireRepeatMs;
        this.push(this.execReady() ? 'deathblow' : this.guardHeld() ? 'art' : 'light');
        break;
      case 'KeyK': this.guardHeldKey = true; this.push('guardDown'); break;
      case 'Escape':
        if (!this.locked) this.push('pause');
        break;
    }
  }

  private onKeyUp(e: KeyboardEvent) {
    const code = e.code;
    this.keys.delete(code);
    if (code === 'ShiftLeft' || code === 'ShiftRight') this.shiftUp(e.timeStamp);
    if (code === 'KeyK' && this.guardHeldKey) {
      this.guardHeldKey = false;
      if (this.enabled) this.push('guardUp');
    }
  }

  /** Shift press: start the tap-or-hold timer (a short tap becomes a step dodge on release). */
  private shiftDown(stamp: number) {
    if (this.shiftHeld) return;
    this.shiftHeld = true;
    this.shiftAt = stamp;
    this.shiftSprint = false;
    window.clearTimeout(this.shiftTimer);
    this.shiftTimer = window.setTimeout(() => {
      if (this.shiftHeld && this.enabled) this.shiftSprint = true;
    }, SHIFT_TAP_MS);
  }

  /** Shift release: a tap that never reached the hold threshold is a step dodge. */
  private shiftUp(stamp: number) {
    if (!this.shiftHeld) return;
    this.shiftHeld = false;
    window.clearTimeout(this.shiftTimer);
    const held = stamp - this.shiftAt;
    if (!this.shiftSprint && held < SHIFT_TAP_MS) this.push('dodge');
    this.shiftSprint = false;
  }

  releaseAll() {
    this.keys.clear();
    this.shiftHeld = false;
    this.shiftSprint = false;
    window.clearTimeout(this.shiftTimer);
    this.stickX = 0; this.stickY = 0;
    this.joyId = null;
    if (this.joyKnob) this.joyKnob.style.transform = 'translate(-50%, -50%)';
    this.lookId = null;
    this.attackCancel();
    this.cancelTouchAttack?.();
  }

  setEnabled(on: boolean) {
    this.enabled = on;
    document.body.classList.toggle('in-game', on);
    if (!on) {
      this.releaseAll();
      this.actions.length = 0;
      this.dx = 0; this.dy = 0;
      this.releaseLock();
    }
  }

  /** Queue rank used when a frame has more presses than it can honour (see consumeActions). */
  private actRank(a: GameAction): number {
    if (a === 'pause' || a === 'lock') return 3; // must always get through
    if (a === 'guardDown' || a === 'guardUp' || a === 'dodge' || a === 'jump' || a === 'deathblow' || a === 'heal' || a.startsWith('use:')) return 2;
    return 1; // attacks
  }

  /**
   * At most three presses are honoured per frame, so a slow frame with several keys landing at once
   * never queues a backlog that plays out late as lag or snap-back. When more than three piled up,
   * the three most important survive (pause/lock first, then guard/dodge/jump/heal/tool keys, then
   * attacks; the newest press wins a tie), and they are still applied in the order they were pressed.
   */
  consumeActions(): GameAction[] {
    this.pollHold();
    if (!this.actions.length) return [];
    let out = this.actions;
    this.actions = [];
    if (out.length > MAX_ACTIONS_PER_FRAME) {
      out = out
        .map((a, i) => ({ a, i, r: this.actRank(a) }))
        .sort((x, y) => y.r - x.r || y.i - x.i)
        .slice(0, MAX_ACTIONS_PER_FRAME)
        .sort((x, y) => x.i - y.i)
        .map((x) => x.a);
    }
    return out;
  }

  consumeLook(): { dx: number; dy: number } {
    const out = { dx: this.dx, dy: this.dy };
    this.dx = 0; this.dy = 0;
    return out;
  }

  /** Screen-space movement intent: right = +x, forward = +y. */
  moveAxes(): { x: number; y: number } {
    let x = 0, y = 0;
    if (this.keys.has('KeyD') || this.keys.has('ArrowRight')) x += 1;
    if (this.keys.has('KeyA') || this.keys.has('ArrowLeft')) x -= 1;
    if (this.keys.has('KeyW') || this.keys.has('ArrowUp')) y += 1;
    if (this.keys.has('KeyS') || this.keys.has('ArrowDown')) y -= 1;
    x += this.stickX;
    y += this.stickY;
    const m = Math.hypot(x, y);
    if (m > 1) { x /= m; y /= m; }
    return { x, y };
  }

  /** Shift held past the tap window (keyboard), the stick pushed into the sprint pad (touch),
   *  or the pad locked on after a release inside it. */
  get sprinting(): boolean {
    return this.shiftSprint || this.touchSprint || this.sprintLocked;
  }

  // ── Touch controls ────────────────────────────────────────────────────────

  private cancelTouchAttack: (() => void) | null = null;

  private buildTouchUi() {
    if (!this.isTouch) return;
    const root = document.createElement('div');
    root.id = 'touch-ui';
    // Landscape layout: left thumb = joystick (+ sprint pad above it), right thumb = the combat
    // cluster (STEP / LEAP / GUARD / ATTACK, with LOCK directly above LEAP). ATTACK is a single
    // control — tap slashes, hold heaves, and tap executes when the HUD arms it. Gourd lives in
    // the top strip, away from combat.
    root.innerHTML = `
      <div id="touch-look"></div>
      <div id="touch-top">
        <button class="tchip tb-heal" data-touch="heal" aria-label="Heal — drink from the gourd"><span>HEAL</span><b id="tb-heal-n">3</b></button>
        <button class="tchip tb-side" data-wp="mallet" data-touch="use:mallet" aria-label="Squeaky Mallet" hidden><span>MALLET</span><b></b></button>
        <button class="tchip tb-side" data-wp="pistol" data-touch="use:pistol" aria-label="Flintlock" hidden><span>FLINTLOCK</span><b></b></button>
        <button class="tchip tb-side" data-wp="bazooka" data-touch="use:bazooka" aria-label="Bazooka" hidden><span>BAZOOKA</span><b></b></button>
      </div>
      <div id="joy"><div id="joy-ring"></div><div id="joy-knob"></div></div>
      <div id="sprint-pad" aria-hidden="true"><span>▲</span><b>SPRINT</b></div>
      <div id="touch-buttons">
        <button class="tbtn tb-lock" data-touch="lock" aria-label="Lock on"><span>LOCK</span></button>
        <button class="tbtn tb-step" data-touch="dodge" aria-label="Step"><span>STEP</span></button>
        <button class="tbtn tb-jump" data-touch="jump" aria-label="Leap"><span>LEAP</span></button>
        <button class="tbtn tb-defend" data-touch="guard" aria-label="Guard — tap to parry"><span>GUARD</span><small>parry</small></button>
        <button class="tbtn tb-slash" data-touch="attack" aria-label="Attack — tap to slash, hold to heavy, tap to execute when armed">
          <span class="tb-l tb-l-slash">SLASH</span>
          <span class="tb-l tb-l-exec">EXECUTE</span>
          <small class="tb-s tb-s-slash">tap · hold = thrust</small>
          <small class="tb-s tb-s-exec">TAP NOW</small>
        </button>
      </div>
    `;
    // Mount inside #app (a fixed, isolated stacking context) so the HUD, overlays and toast keep
    // their z-order relative to the touch controls — appended to <body> the layer painted above everything.
    (document.getElementById('app') ?? document.body).appendChild(root);

    this.joyBase = root.querySelector('#joy');
    this.joyKnob = root.querySelector('#joy-knob');
    const pad = root.querySelector('#sprint-pad') as HTMLElement;
    const look = root.querySelector('#touch-look') as HTMLElement;

    // The sprint zone: stick pushed almost straight up to the rim (|x| <= 0.42, y >= 0.82).
    const sprintZone = () => this.stickY >= 0.82 && Math.abs(this.stickX) <= 0.42;
    const updateJoy = (e: PointerEvent) => {
      if (!this.joyBase) return;
      const r = this.joyBase.getBoundingClientRect();
      const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      let dx = e.clientX - cx, dy = e.clientY - cy;
      const max = r.width * 0.36;
      const m = Math.hypot(dx, dy);
      if (m > max) { dx = (dx / m) * max; dy = (dy / m) * max; }
      this.stickX = dx / max;
      this.stickY = -dy / max;
      this.touchSprint = sprintZone();
      pad.classList.toggle('on', this.touchSprint);
      this.joyKnob!.style.transform = `translate(calc(-50% + ${dx}px), calc(-50% + ${dy}px))`;
    };
    this.joyBase!.addEventListener('pointerdown', (e) => {
      if (!this.enabled) return;
      e.preventDefault();
      // touching the joystick again releases a locked sprint — walk speed until the pad is hit again
      this.sprintLocked = false;
      pad.classList.remove('locked', 'on');
      pad.classList.add('show');
      this.joyId = e.pointerId;
      this.joyBase!.setPointerCapture(e.pointerId);
      updateJoy(e);
    });
    this.joyBase!.addEventListener('pointermove', (e) => {
      if (e.pointerId !== this.joyId) return;
      updateJoy(e);
    });
    const endJoy = (e: PointerEvent) => {
      if (e.pointerId !== this.joyId) return;
      const hot = sprintZone();
      this.joyId = null; this.stickX = 0; this.stickY = 0;
      this.touchSprint = false;
      pad.classList.remove('on');
      if (hot && this.enabled) {
        // released inside the pad: sprint locks on (pad stays lit) until the joystick is touched
        this.sprintLocked = true;
        pad.classList.add('locked', 'show');
      } else if (!this.sprintLocked) {
        pad.classList.remove('show');
      }
      this.joyKnob!.style.transform = 'translate(-50%, -50%)';
    };
    this.joyBase!.addEventListener('pointerup', endJoy);
    this.joyBase!.addEventListener('pointercancel', endJoy);

    look.addEventListener('pointerdown', (e) => {
      if (!this.enabled) return;
      this.lookId = e.pointerId;
      this.lookLastX = e.clientX; this.lookLastY = e.clientY;
      look.setPointerCapture(e.pointerId);
    });
    look.addEventListener('pointermove', (e) => {
      if (e.pointerId !== this.lookId) return;
      const mx = e.clientX - this.lookLastX, my = e.clientY - this.lookLastY;
      this.lookLastX = e.clientX; this.lookLastY = e.clientY;
      this.dx += mx * 1.25;
      this.dy += my * 1.25;
    });
    const endLook = (e: PointerEvent) => { if (e.pointerId === this.lookId) this.lookId = null; };
    look.addEventListener('pointerup', endLook);
    look.addEventListener('pointercancel', endLook);

    root.querySelectorAll<HTMLButtonElement>('.tbtn, .tchip').forEach((btn) => {
      const action = btn.dataset.touch as string;
      let isDown = false;

      const finish = (send: boolean) => {
        if (!isDown) return;
        isDown = false;
        if (this.touchHoldBtn === btn) this.touchHoldBtn = null;
        btn.classList.remove('down', 'held');
        if (action === 'guard') {
          if (this.touchGuardHeld) {
            this.touchGuardHeld = false;
            if (send && this.enabled) this.push('guardUp');
          }
        } else if (action === 'attack') {
          // a hold that already fired (pollHold) settles the press; otherwise it is a tap
          const fired = this.holdSrc === 'touch' && this.holdFired;
          if (this.holdSrc === 'touch') { this.holdSrc = null; this.holdFired = false; }
          if (fired) return;
          if (send) this.push(this.execReady() ? 'deathblow' : this.guardHeld() ? 'art' : 'light');
        }
      };
      if (action === 'attack') this.cancelTouchAttack = () => finish(false);

      btn.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!this.enabled || isDown) return;
        isDown = true;
        // capture the pointer so a thumb that slides off the button mid-press keeps it held
        // (pointerup / pointercancel still arrive here instead of cancelling the press on leave)
        try { btn.setPointerCapture(e.pointerId); } catch {}
        btn.classList.add('down');
        if (action === 'guard') {
          this.touchGuardHeld = true;
          this.push('guardDown');
        } else if (action === 'attack') {
          // tap = slash, hold (resolved per frame in pollHold) = thrust; guard + attack = Combat Art
          this.holdSrc = 'touch';
          this.holdFired = false;
          this.holdStart = performance.now(); // handled-time, not e.timeStamp (see attackDown)
          this.touchHoldBtn = btn;
          if (this.autoFire) this.fireShot();
        } else {
          this.push(action as GameAction);
        }
      });
      const up = (e: PointerEvent) => { e.preventDefault(); finish(true); };
      btn.addEventListener('pointerup', up);
      btn.addEventListener('pointercancel', up);
      btn.addEventListener('lostpointercapture', () => finish(false));
    });
  }
}
