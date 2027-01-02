# Ashen Oath — Blade of the Falling Moon

An original, browser-based third-person arena fighter built around fast deflect-and-posture sword combat,
rendered in a chunky pixel-art style. The fighters are voxel samurai driven by a small GLB model bundled in
the repo, and the arenas, props, effects and sound are generated in code. The game runs on a LAN with no
internet connection and downloads nothing at runtime; the bundled model is CC BY 4.0 and credited at the end
of this file.

- **Moonlit Melee** — free-for-all, first to 12 kills (or the highest score when the 6:00 clock runs out). Empty seats are filled by bots.
- **Duel of Blades** — winner-stays duels in a shared queue. Everyone else watches from the spectator rail with a cinematic camera, and the next challenger is called up automatically. A beaten fighter rejoins the back of the line.
- **Quiet Courtyard (Training)** — a private room with no clock and no score. Pick who shares the floor (below),
  a bot difficulty, and any arena, then begin.
- **The Armory** — optional sidearms (squeaky mallet, flintlock, bazooka) switched on for the whole server from
  the main menu. The default is **katana only**; nothing is ever drawn at random, and the menu itself explains the rules.
- **Resurrections** — before a LAN match the lobby picks how many second chances every fighter carries: None, 1, 2 or 3. Dying with a charge left spends it instead of ending the run (see *How the fight works*).
- **New Game (Story)** — announced on the menu as **Coming Soon** with five sealed chapters. There is no campaign to play yet.

## The main menu

The menu is a flat, high-contrast overlay — ink black, bone white, one vermilion accent — over a live, pixelated
view of the selected arena. A rail on the left switches between four panels:

| Panel | What it holds |
| --- | --- |
| **01 New Game** | A "COMING SOON" stamp and two shortcuts (Training, LAN Arena). |
| **02 Training** | Opponent, bot difficulty, the Armory, a one-line summary and **Begin training**. |
| **03 LAN Arena** (default) | Your name, the shared arena picker, the three mode cards, the Armory, the lobby-wide **Resurrections** selector (None / 1 / 2 / 3 charges), the live lobby strip and the Wi-Fi address. |
| **04 Options** | Graphics, control and audio settings plus a controls reference (see below). |

The sound and fullscreen buttons sit at the top right, next to the server status pill. The Armory, map picker,
Resurrections selector and mode cards all live on the LAN Arena panel, so that panel is always the one you land
on after leaving a session.

## Arenas

Five arenas ship with the game, each with its own geometry, sky, lighting and palette. The selected arena is
**shared by the whole lobby**, just like the Armory: whoever changes it in the menu changes it for everyone
connected to that server, and it is applied immediately — including as the menu backdrop.

| Arena | Look |
| --- | --- |
| **Moonlit Courtyard** | The original duelling ground under a falling moon: stone slabs, gold inlay, drifting petals, lanterns and braziers. |
| **Forest Shrine** | A cedar-ringed clearing at dusk with a lantern-lit shrine on a raised platform at the end of a flight of stairs. |
| **Sunset Shore** | A circular wooden deck over dark water, black rocks, a torii gate on the shore and a huge sun sinking into the sea. |
| **Blossom Field** | A grassy training field brushed with fallen petals, ringed by sakura trees, pale stone lanterns and straw targets. |
| **Lantern Dojo** | An octagonal hall of glowing shoji walls, timber beams, a tatami ring and hanging paper lanterns. The camera is kept inside the walls. |

The arena buttons appear on both the Training and the LAN Arena panels. The layout of the floor — the duel ring
(21.5 m radius) and the four brazier positions — is identical on every map, so combat and spawns are the same
wherever you play. The choice is mirrored on the server (`setMap` / `map` WebSocket messages) and sent again to
anyone who joins later.

## Training setups

Training is still a private room with no clock and no score, but you choose who is on the floor:

| Setup | Who is there | What they do |
| --- | --- | --- |
| **Three brothers** | Three sparring brothers | They take turns: one steps in to attack while the others circle at a distance, so you always face one blade at a time. They trade places when one is cut down. |
| **Empty floor** | Nobody | Walk the arena, test your swings, learn the reach of the blade. |
| **Dummy** | A silent brother | Never strikes back, never guards and **never regenerates** — every clean hit stays on his health bar until you reset him, so he works as a pure damage-and-posture testbed for swords and sidearms. |
| **Fighting bot** | One duellist | Fights freely — slashes, chains, guards, deflects and steps — at the chosen difficulty. |
| **Deflect partner** | One partner | Never attacks. He only raises his guard to meet your swings, timed by the difficulty: on Easy his guard comes down late enough to become a true deflect; the harder he reads you, the sooner he guards and simply blocks. |

**Bot difficulty** has four steps — Easy, Normal, Hard, Master — and changes how quickly a bot reads your
swings, how often it attacks, and how reliably it defends and deflects. It applies to the Fighting bot and the
Deflect partner; the Empty floor and the Dummy ignore it.

## Options

Settings live on the Options panel and are saved in the browser on this device:

| Setting | Range | Effect |
| --- | --- | --- |
| Quality | Auto / Low / Medium / High (default Auto) | Graphics preset. **Low** and **Medium** use the lite arena (no shadows or brazier lights, 30 % / 65 % particles); **High** uses the full arena and shadows; **Auto** picks High on a real GPU and Low on a software renderer. Applied live to the menu backdrop and the arena. |
| Pixel size | 2× to 5× (default 3×) | Size of one rendered "pixel" on screen. Higher is chunkier and cheaper to draw. |
| Screen shake | 0% to 100% (default 100%) | Scales hit, deflect and blast camera shake. |
| Look sensitivity | 0.30 to 2.50 (default 1.00) | Mouse / touch look speed. |
| Invert vertical look | on / off | Flips mouse-look pitch. |
| Volume | 0% to 100% (default 80%) | Master output volume. |
| Mute all sound | on / off | Same switch as the speaker button and the `M` key. |

## Run it locally

### Windows desktop app (no browser)

`Ashen Oath.exe` in the project root is a standalone portable build: the game server runs inside the app, it
picks a free port starting at 5173 (`ASHEN_PORT` overrides it), opens its own window on `http://127.0.0.1:<port>/`
and shows that LAN address in the menu so Wi-Fi players can join from a browser. `F11` toggles fullscreen, `F12`
opens developer tools, and only one copy of the app runs at a time.

```bash
npm run app     # run the desktop shell from source (Electron)
npm run dist    # build the web bundle + release/Ashen-Oath-Portable.exe (store compression)
```

The desktop build uses the same graphics settings; on a machine without GPU acceleration leave Quality on
**Auto** (it falls back to Low).

### Android app (APK)

`Ashen-Oath.apk` is a complete standalone game, not a remote control for a PC: the phone app runs the same
server inside itself (a native HTTP/WebSocket server over the bundled game files, with the game simulation in a
background worker). **Training works with no PC at all**, and the phone can host a LAN game like the desktop exe:

- Open the app and pick **Start New Server** (the default) — the server card shows "Online — hosting on this
  phone", the port (5199, or the next free one if that is taken) and the address friends open.
- Friends on the same Wi-Fi — other phones, a tablet, a desktop browser or the exe's Join panel — enter the
  phone's address (for example `http://192.168.1.20:5199`) in their browser or **Join a server**, and land in
  the same rooms.
- **Join a server** on the phone works the same way in reverse: type a PC's or another phone's address. The
  address is remembered. If the in-app server ever fails to start, the app falls back to join-only mode.

To build it locally: `npm run dist:apk` (`vite build` → `cap sync android` → Gradle release APK).

### Browser / development server

Requires Node.js 20 or newer.

```bash
npm install
npm run dev
```

Open <http://localhost:5173>. The server prints the addresses it is listening on:

```
  ⚔  ASHEN OATH — Blade of the Falling Moon
  Local:   http://localhost:5173
  LAN:     http://192.168.x.x:5173
  Mode:    development (Vite HMR)
```

### Play on your LAN

Everyone on the same network opens the **LAN** address in a browser and picks a mode. All players land in
the same rooms, so no accounts are needed. If other devices cannot connect, allow Node.js through the Windows
firewall (private networks) the first time it asks.

The LAN Arena panel has two connection tabs — **Create server here** (the default: this PC hosts) and
**Join a server** (type the host's address such as `192.168.1.20:5173`, press Connect, and the server pill
switches to `REMOTE · address`). The host address is remembered between visits, and pressing **Create server
here** switches back to this PC. In join mode an empty or malformed address stops the launch with a hint
instead of silently joining nothing.

Below that, **Bots fill the lobby** (the default) gives you an instant match with bots making up the
numbers. **Wait for friends** joins a separate humans-only **waiting room** for Moonlit Melee or Duel of
Blades instead: nobody is shot at, you can walk, jump, guard and dodge around the arena, and the countdown
starts the moment a second human arrives. After the round, the room drops back to waiting until two players are
there again. The HUD shows a `WAITING ROOM` banner and says how the round begins ("starts at 2 fighters").

The lobby strip on the LAN Arena panel lists the rooms that currently have human players in them
(`GET /api/lobby`, refreshed every few seconds while that panel is open) — for example
"Free-for-all · Moonlit Courtyard · 2 fighters (+2 bots)", or "Free-for-all · waiting room · Moonlit Courtyard · 1 fighter · needs 1 more"
(the waiting rooms are listed first) — or says the lobby is quiet when nobody is in yet.

The server listens on `0.0.0.0` by default. Change it with environment variables:

```bash
PORT=5200 HOST=0.0.0.0 npm run dev
```

## Controls

| Action | Keyboard / mouse | Touch |
| --- | --- | --- |
| Move | `W A S D` (or arrows) | left joystick |
| Look | Mouse | drag on the right side of the screen |
| Light slash (5-hit chain, finisher spin) | `LMB` / `J` | tap ATTACK |
| Charged thrust (long reach, unblockable — deflect or Mikiri it) | hold `LMB` / hold `J` | hold ATTACK |
| Thrust — unblockable pierce (deflect it, or Mikiri Counter it) | `Q` | — |
| Combat Art (wide spinning cut) | `RMB` + `LMB` / `K` + `J` | BLOCK + tap ATTACK |
| Block (hold) · tap just before impact = deflect | `RMB` / `K` | BLOCK (arms the deflect on press, then holds the block) |
| Step / dodge | `Ctrl` / `C` | STEP button |
| Leap | `Space` | LEAP button |
| Lock on / cycle target (camera lock: the camera keeps the target framed, left/right orbits, up/down closes in or backs off; your fighter turns freely with movement, and swings, guard and shots still aim at the locked target) | `Tab` | LOCK chip |
| Deathblow (on a Broken foe in front of you) | `F` (or a tap on attack while it reads EXECUTE) | tap ATTACK while it reads EXECUTE |
| Drink gourd | `R` | GOURD chip |
| Sidearm — Squeaky Mallet | `1` | MALLET chip |
| Sidearm — Flintlock | `2` | FLINTLOCK chip |
| Sidearm — Bazooka | `3` | BAZOOKA chip |
| Chat | `Enter` | — |
| Mute / unmute sound | `M` | speaker button on the menu |
| Open menu / release the mouse | `Esc` | MENU button |

**One attack control.** On touch, ATTACK is a single button: tap for a slash, hold for a charged thrust, and a
tap becomes the deathblow while the button reads EXECUTE (which only lights up when a Broken foe is within reach
and inside your forward arc). Holding BLOCK while you tap or hold ATTACK turns it into a Combat Art. Gourd, lock and any armed sidearms sit in the top strip, away from the combat cluster: once the Armory enables the mallet, flintlock or bazooka, each one gets its own MALLET / FLINTLOCK / BAZOOKA chip there (with its round count) that fires exactly like the number keys. The board
collapses to a compact strip on phones, which play in landscape only — in portrait the page shows a rotate hint.
Held sideways, the menu itself compacts to the three mode cards with the **Armory** directly beneath them, so a
touch-only player can arm sidearms before joining. The arena picker, player name and Resurrections selector are
set up from a wider screen (desktop or tablet) and the choice is mirrored to the phones that join.

A sidearm slot (and its touch chip) only appears once the Armory has enabled that weapon. Each sidearm carries a
fixed magazine per spawn — mallet 2, flintlock 3, bazooka 1 — shown as the number beside the slot: pressing its
key spends one round, does nothing while the Armory has it off or the magazine is empty, and the tool greys out
until the next spawn refills it. The katana is always there: `LMB`/`J` slashes (hold it for the charged thrust,
hold guard for the Combat Art) and `Q` is always the thrust, never a random weapon.

**Rebindable keys.** Options → Controls lists every keyboard action as a key tile: click a tile, press the key
you want, and it is saved on this device (the mouse buttons and touch pad stay fixed). Binding a key another
action already uses swaps the two instead of leaving one unbound; `Esc` cancels while a tile waits for input, and
**Reset keys** restores the defaults. The same Options panel is also reachable in the middle of a match — the
pause card offers **Options** next to *Return to the fight* / *Leave to menu*, and **Back to the match** (or `Esc`)
returns to the pause card.

**Touch layout editor.** On phones, Options → Touch controls shows a preview of the arena with the touch
controls drawn on it — the joystick, SLASH, BLOCK, STEP, LEAP and LOCK. Drag any control to where your thumb
rests and press **Save layout**: the in-game touch controls move to those spots (the sprint pad follows the
joystick), and the layout is stored on the device. The sliders still resize the joystick and action buttons,
**Reset touch layout** restores the standard arrangement, and saving is per device.

The browser captures the mouse while you fight. Pressing `Esc` (or the MENU button) opens the pause card,
where you can return to the fight, open Options, or leave to the main menu.

## How the fight works

- **Deflect on the edge.** Tapping guard just before a blow lands (0.2 s — twelve frames at 60 FPS) is a
  perfect deflect: no vitality is lost, the **defender pays no posture at all**, the attacker takes posture
  damage instead, their swing recoils into a stagger, and any follow-up they had queued is lost — the
  attacker's combo priority is broken. The bell rings and the deflector's blade flashes. Holding guard still
  blocks (zero vitality loss, moderate posture), but a guard raised too early is just a block.
- **Don't tap-spam guard.** A tapped block stays up for at least 0.3 s before it lowers, so it cannot be
  flicked on and off frame by frame. Releasing guard without a successful deflect also shortens your next
  deflect window (0.2 s → 0.067 s → none for rapid taps); it resets after 0.5 s without a tap, or on a
  successful deflect.
- **Clean hits hurt health, and shake posture.** A clean hit takes vitality and adds the swing's full
  posture value to the victim's bar, plus a longer hit-stun that leaves them reeling long enough for a follow-up.
  Posture can sit at 100% without breaking; it **only breaks** when the fighter takes a clean hit or blocks
  without a deflect while already at full posture. A perfect deflect never breaks the deflector.
- **Your own posture sits at the top centre.** Your posture bar is centred under the objective at the top of
  the screen and only appears while it is above zero — at rest, or while it is draining away, there is no bar
  in the corner to read. It fills as you block and gets a pulsing amber warning past 75% (the kill feed steps
  down so the two never overlap).
- **Break the will.** Blocked hits fill the posture bar, and a perfect deflect throws the attacker's own
  posture back at them (a finisher or heavy deflect hits hardest). Posture holds for about a second and a
  third after any hit before it starts to recover, recovers faster while guarding, and its recovery rate
  scales with vitality: full at 100–75% health, reduced at 74–50%, near-zero below 50%. When it shatters the
  foe is *Broken* for about two seconds: a pulsing crimson **deathblow dot** appears over their head wherever
  they are on screen, and once you are close and facing them the attack prompt reads EXECUTE. Press `F` (or tap
  attack while it reads EXECUTE) for a deathblow — a piercing two-handed thrust that takes half a vitality bar.
- **Lock on to keep the camera on a foe.** Press `Tab` to lock onto the nearest foe: the camera stays
  locked on them while you move freely — left/right orbits them, up/down closes in or backs away, and your
  fighter turns into whichever way you run, so you can back off with your back to them. Swings and guard
  still square up on the locked target, and a flintlock or bazooka shot is aimed at their chest (with a
  little lead on a moving target) instead of the crosshair.
- **Never swing blind.** The light string is five hits — four cuts ending in a spinning finisher — each with
  its own lunge and animation. A press at any point of a swing fills a one-slot buffer: the next strike starts
  the moment the current animation ends (animation-locked pacing), and each clip's last pose is the next
  clip's opening pose. Light chains 0→1→2→3→4→0; the thrust, Combat Art and a ready sidearm can be
  woven in anywhere. Mashing never restarts the first cut — extra presses during a swing only fill the single
  queued slot. Raising guard during a swing always cancels it and the queued follow-up (so answering a blow with
  deflect is never eaten by a buffered attack); Step and Leap can cut a swing short only before the blade goes
  live, and once the active frames start the swing is committed until its recovery tail.
- **Charged thrust and Combat Art.** Holding attack throws a lunging thrust with extra reach and heavy
  posture damage — a plain guard does not stop it, so deflect it or step forward through it. Guard + Attack
  is a Combat Art: a wide spinning cut that is easy to weave into a string.
- **Red perilous attacks.** A red 危 warning and a sharp audio sting announce three unblockable strikes:
  **thrust** — never blockable; deflect it, or forward-step *into* it for a **Mikiri Counter** (the blade is
  stamped down: 42 posture and a long stagger on the attacker). **sweep** — never blockable or deflectable;
  leap over it, then leap again above the attacker for a **Head Stomp** (38 posture). **grab** — cannot be
  blocked, deflected or countered; step, sprint or leap clear.
- **Step where you mean to go.** Step has brief invulnerability and travels the way you are holding the
  stick: sideways is a side-step with a lateral roll, backwards is a short backstep hop, and standing still
  is a full roll. A forward step into a thrust is a Mikiri Counter. It can slide out during a swing once the
  blade has passed the cancel window, to dodge a bullet or rocket.
- **Sidearms are chosen, not rolled.** Heavy draws are always the katana. The sidearms are separate
  abilities with their own keys and a fixed magazine per spawn, and only exist when the lobby's Armory turns
  them on (see below).
- **Three sips only.** Each gourd charge restores 38 vitality, but the drink is slow and can be interrupted
  before the gulp lands (the charge is still spent).
- **Respawns.** In Moonlit Melee you return after three seconds. In Duel of Blades a single fall ends the duel —
  unless the fallen fighter still carries a resurrection charge, which is spent instead.
- **Resurrections (optional, lobby-wide).** The RESURRECTIONS selector on the LAN Arena panel sets how many
  second chances every fighter carries: **None**, **1 charge**, **2 charges** or **3 charges**. It applies to
  every room with an opponent — Moonlit Melee, Duel of Blades and training against the brothers or a fighting
  bot (the dummy and deflect partner never fight back, so they get none). With charges set, a lethal blow from
  an opponent spends one charge instead of counting as a kill: the fighter drops to a knee and pushes back up
  over 1.3 s with ember rings, a crimson flash and a spray of blood, rises at **half vitality** with posture
  cleared, and is briefly invulnerable. Until the last charge is spent nothing is scored — no death, no kill,
  and a duel carries on. Charges are refilled on every spawn: an FFA respawn, a new duel round, or entering a
  room. A toast reports it ("RETURNED FROM THE DEAD — 1 charge left", or "YOUR FOE RISES AGAIN — 1 charge left"
  when an opponent gets back up).

## Animation and camera

Fighters come from the bundled voxel samurai model. Their katana and movement animation is a set of clips
built on the voxel ronin's own skeleton and baked once per page into ordinary `THREE.AnimationClip`s, so they
play through the same mixer as the model's own clips and cross-fade freely between states. The registry in
`src/game/voxelClips.ts` merges two sources: 21 clips retargeted from the real Sekiro animations onto the
voxel rig (`src/game/sekiroClips.ts`) replace the procedural clip of the same name — stance, gait, dodges,
parry, light 1–5, heavy, thrust, art, aerial, guard-walk and deathblow — while the rest (block, hit, broken,
backstep, air/jump/land, death, heal, resurrect) stay procedural:

- **Stance and gait** — `K_Idle` (relaxed katana-low stance), `K_Guard` (blade raised), `K_GuardWalk` (a
  guarded shuffle used whenever guard is held while moving, so holding block never glides you along in the
  standing guard pose), `K_Walk`, `K_Run` and `K_Sprint`, plus `K_Jump` / `K_Air` / `K_Land`.
- **Katana** — every swing is its own clip, sped up or slowed to the server's exact swing duration so the
  blade's contact instant lands on the hit frame: `K_Light1`–`K_Light5` are the steps of the five-hit light
  string (opening diagonal cut, rising cut, overhead chop, low answer and a full 360° spinning finisher),
  each ending on the opening pose of the next so a buffered chain flows without snapping back to neutral.
  `K_Thrust` (the Q / hold-attack strike) is a lunging pierce, `K_Aerial` the jumping cut and `K_Art`
  the spinning sword art. A bot's perilous attacks reuse the clips that fit them (sweep, grab, thrust).
- **Defence and reactions** — `K_Block` for an ordinary block, `K_Parry` (0.4 s) for a perfect deflect,
  `K_Broken` while posture is broken, `K_Hit` / `K_HitHeavy` for light and heavy flinches, `K_Heal` for a
  gourd sip and `K_Resurrect` (1.3 s) for rising from a spent resurrection charge.
- **Step** — the rig picks the dodge clip from the direction of travel: `K_Dodge` (full roll), `K_DodgeL` /
  `K_DodgeR` (side-steps), `K_DodgeB` (backward dodge) and `K_Backstep`.
- **Deathblow and death** — `K_Deathblow` (1.25 s) is the piercing execution, `K_Death` the fall.
- **Squeaky Mallet** — stays on the voxel samurai: the model's bundled `Sword_Attack` clip drives the arm
  while the mallet rides the model's weapon bone (its handle laid along the blade axis), with a torso twist,
  a heavy overhead drop and a hip dip timed to its 0.55 s contact.
- **Flintlock and Bazooka** — also stay on the voxel samurai: the bundled `Punch_Jab` clip throws the arm
  forward, the barrel follows the aim pitch, and a torso twist, the wind-up, shot and recoil are timed to the
  sidearm's contact frame.

The 21 clips in `src/game/sekiroClips.ts` are **retargeted Sekiro animations** (auto-generated onto the
voxel rig, see the file header for the source clip and time window of every entry). The remaining clips are
original procedural keyframes authored in-engine on the bundled CC BY 4.0 voxel samurai's skeleton, and the
mallet and sidearms layer the model's own bundled clips. If the bundled model cannot be loaded, a procedural
voxel ronin takes its place with the same state set.

The camera sits close **over the right shoulder** (about 4.25 m back, 0.72 m to the right, looking parallel to
the aim yaw) and follows the same interpolated position the fighter is drawn at. Snapshots arrive at 30 Hz;
every fighter — yours included — is drawn 40 ms in the past, blended between the last two snapshots, so motion
glides instead of stepping, and respawns snap rather than sliding across the arena. Your own movement is
**predicted locally**: walking, sprinting, guard, heal, attack lunges, dodge slides and facing all move the
instant you press a key (while locked on, the camera stays on the target and attacks, guard and dodges still aim at them), and the prediction
is reconciled with the server's snapshots by absorbing the small disagreement smoothly and snapping only when
it grows large (respawn, refused action). Clean hits, deflects and
deathblows add a short local **hit-stop** (the world drops to 8 % speed for 0.04–0.14 s). Camera shake is
trauma-based: light taps barely move the view, heavy hits and deathblows add position offsets plus a slight roll.

When you fire or aim a sidearm, the camera blends closer over the right shoulder (about 2.95 m back, 0.86 m
right, FOV 46) for the wind-up and shot, then eases back out; the aiming view stays parallel to the walking
view so the reticle centre is always the server-side aim yaw. A mallet swing pulls the camera back a little to
keep the big arc in frame. Bots and the sparring brothers stick to the katana — they never use sidearms.

## Pixel-art renderer

- The 3D scene is drawn into a low-resolution target (window size divided by the pixel size), never the full
  resolution.
- A full-screen pass then upscales it with nearest-neighbour sampling, applies tone mapping and gamma in one
  step, lays a 4×4 ordered (Bayer) dither pattern over it and quantises to a limited palette of levels — the
  chunky, banded pixel look.
- The canvas is drawn with `image-rendering: pixelated`; the HUD and menus stay crisp on top of it.
- All five arenas share this pipeline and tune their own exposure, fog, sky and light colours.

## The Armory (sidearms)

The **Armory** sits on the LAN Arena panel, under the three mode cards — on phones held sideways too, where the
rest of the LAN options are trimmed, so a touch-only player can arm sidearms and get their chips in the top
strip. Its toggles are server-wide: whatever is
enabled applies to every room (Moonlit Melee, Duel of Blades and Training) and to every player connected to that
server, and changes take effect immediately. A fresh server starts with **Katana only** — pure sword play, with
no sidearm slots, keys or chips on screen. Use **Katana only** / **All sidearms** for the two one-click presets,
or flip weapons individually. The Armory header shows the current state ("Katana only", "Katana + all sidearms", or
the names of the enabled ones).

Every sidearm is announced by its name on the wind-up and carries a **fixed magazine** instead of a cooldown: the
round is spent the moment the trigger is pulled, the HUD badge counts the rounds you have left (mallet 2,
flintlock 3, bazooka 1) and an emptied tool greys out. Magazines belong to the fighter and are refilled on every
spawn — each new duel round, each FFA respawn and each training reset. A sidearm press during a melee swing is
queued as that swing's follow-up once, so a pistol shot can be woven into a katana string; you cannot start one
while rolling, reeling from a hit or before a gourd sip has landed.

| Key | Sidearm | Rounds per spawn | Wind-up → hit | Effect | How to answer it |
| --- | --- | --- | --- | --- | --- |
| `1` | **Squeaky Mallet** | 2 swings | 1.0 s → 0.55 s | Melee swing, reach 3.2 m, 60 posture, no vitality damage and a 0.55 s stagger — pure posture pressure. Once the target is under 25% vitality the bonk turns into a finisher and adds 10 damage | Block or deflect it like a heavy sword blow: an ordinary block takes no chip and 82% posture (49.2); a perfect deflect costs the defender no posture, rebounds 105% of its posture (63) onto the swinger and staggers them for 0.42 s |
| `2` | **Flintlock** | 3 rounds | 0.95 s → 0.6 s | Bullet along your crosshair (or at the locked target's chest while locked on) at chest height, 90 m/s, range 80 m, drawn as a hot pixel tracer from a muzzle burst; a clean hit deals 20 damage — a fifth of a vitality bar, so five clean shots kill | Guard from the front: an ordinary block takes no chip and 82% posture (24.6); a perfect deflect costs the defender no posture, staggers the shooter for 0.5 s and rebounds 72% of the shot's posture (21.6) onto them; an unguarded hit is plain vitality damage. Side-step or roll out of the line of fire |
| `3` | **Bazooka** | 1 rocket | 1.65 s → 1.0 s | Slow rocket (15 m/s, range 80 m, 3.1 m blast) with a fire-and-smoke exhaust trail and a pixel fireball on impact; direct hit 75 damage, 100 posture, ~1.5 m knockback and a 0.7 s stagger, and splash falls off with distance from the burst | The rocket is **blockable and deflectable**: a steady guard takes no chip, 75% posture (75) and is shoved back 0.45 m; a guard raised inside the deflect window costs the defender no posture, rebounds 60% posture (60) onto the shooter and staggers them for 0.5 s. Roll through it with Step (the invulnerability frames beat the blast) or be well clear when it lands — anyone inside 3.1 m of the burst is caught |

**Hit feedback.** There are no floating damage numbers or combat text over the fighters — the fight is read
from the HUD, the reticle and the effects. Vitality damage throws pixel blood: square droplets, a splat where
it lands and dark decals that slowly fade; the HUD hit-marks pulse red, and a perilous attack flashes the
reticle red with 危. A blocked blade throws sparks and plays a dull low clang, a deflect flashes a ring, rings
like struck steel and briefly freezes the action, and a posture-broken foe drops to a knee with a pulsing
deathblow dot over them (press the deathblow key while it shows). The deathblow is a double blood burst with a
dark fan of spray, decals, expanding rings and a flash, paired with a sharp piercing sound. The flintlock
reports with a crack and tracer, the bazooka burst with layered fire blocks, embers, smoke, ground rings and a
light flash. The swing itself carries a filtered-noise whoosh that fires on the swing, not on the key press —
quiet for a light cut, deeper for the heavy. Sounds are synthesized in the browser (no audio files), and every
effect comes from pooled emitters sized by the Quality preset, so the Low preset keeps the same shapes but
draws far fewer pixels.

Bullets and rockets stop at arena walls and braziers, and only ever hurt the other fighters. If you enable just
the Flintlock (or only the guns), the katana is still in hand but the room turns into a careful ranged duel:
each clean hit takes a fifth of a bar, so the fight becomes about timing, cover and the deflect. Bots and the
sparring brothers stick to the katana — they never fire sidearms and do not dodge rockets, so the Armory is
really a tool for the human players in the room.

## Low-spec mode and URL options

| Option | Effect |
| --- | --- |
| `?lite=1` | Force the low-spec render path: no MSAA, 0.55 pixel ratio, no shadows or brazier lights, reduced effects. |
| `?lite=0` | Disable the low-spec path even if software rendering is detected. |
| *(no option)* | Low-spec turns on automatically when WebGL is software-rendered (for example, no GPU driver). |

On the **Auto** quality preset the game also watches its own frame time: if the average frame stays slower
than about 24 FPS over a second and a half, it steps detail down three times (fewer particles and chunkier
pixels, then the lite arena, then the thinnest particle budget) instead of letting the game crawl. Very slow
frames (down to 1.2 s each — a machine crawling at 1–2 FPS) still count, so the slowest PCs keep adapting
rather than being skipped for being too slow; only background tabs and alt-tab hitches are ignored. Explicit
Low / Medium / High choices are never changed behind your back, and the Auto steps reset when you re-apply the
preset.

## Production build

```bash
npm run build   # type-check + Vite production bundle into dist/
npm start       # serve dist/ and the game server from one process (port 5173)
```

`npm start` serves the static build (no HMR, no dev handle). `PORT` and `HOST` work the same way as in
development.

## Tests

```bash
npm run typecheck   # tsc --noEmit
npm run smoke       # end-to-end smoke test in headless Chrome
```

`npm run smoke` starts its own throwaway dev server on port 5199 with test hooks enabled
(`--dev --test`), drives the real app through Chrome via the DevTools protocol, and checks the menu,
training controls, touch layout, the Armory and the Resurrections selector (both are server-wide and mirrored
live to every client and `/api/lobby`), and the sidearms (keys do nothing while the Armory is empty; magazine
counts and HUD badges in training; then flintlock deflect/block/clean hit, mallet deflect/block, bazooka
block/deflect/dodged, against a second raw-WebSocket player who guards, deflects and rolls off his own
snapshots, with no floating combat text anywhere), chat and pause flow, FFA round end and the duel
queue/champion cycle. Screenshots and the latest log are written to `artifacts/smoke/`.

Useful variables:

- `ASHEN_SMOKE_PORT` — port for the throwaway server (default `5199`).
- `ASHEN_SMOKE_URL` — reuse a server you already started with `--test` (the smoke run refuses to use a
  server without test hooks).
- `ASHEN_ONLY` — development shortcut: run only the named steps, e.g. `ASHEN_ONLY=duel` or
  `ASHEN_ONLY=tricks` (choices: `menu`, `training`, `ffa`, `tricks`, `desktop`, `duel`, `narrow`).
- `CHROME_PATH` — Chrome or Edge executable, if it is not in a standard location.

`node scripts/shots.mjs [menu training ffa duel pause]` is a separate visual session that renders real frames
(low-spec path) and saves screenshots to `artifacts/shots/`. `node scripts/trick-shots.mjs [mallet pistol bazooka]`
does the same for the sidearm swings in training (`artifacts/tricks/`, frames plus the attack clock at each shot).

### Test hooks (never use on a public server)

| Hook | Purpose |
| --- | --- |
| `node server/index.mjs --test` (or `ASHEN_TEST=1`) | Enables the `debug` WebSocket message the smoke test uses: `ffaKills` fast-forwards a score, `duelKo` drops a duelist's vitality, `sparHold` makes the sparring brothers circle without swinging (released again for the "lands a hit" check), and `cool` refills the requester's sidearm magazines to full (mallet 2, flintlock 3, bazooka 1; `{ wp }` for one weapon, nothing for all) so a test can fire again without waiting for a respawn. Only the outcomes after these hooks run through the normal simulation. |
| `?manual=1` | No `requestAnimationFrame`; the page steps the game on a timer. Used for headless testing. |
| `?norender=1` | Skips only `renderer.render`; logic and HUD keep running. |
| `?touch=1` | Forces the touch layout even on desktop. |

`window.__ashen` is exposed only in development builds (`npm run dev`), not in `npm start`.

## Project layout

```
server/index.mjs     HTTP + WebSocket server, Vite middleware (dev) or static serving (production), /api/health, /api/lobby
server/game.mjs      Authoritative 30 Hz simulation: rooms, combat, bots, duel queue, scoring, training setups, map sync
src/main.ts          Bootstrap, menu panels, training/map/options wiring, session lifecycle, hotkeys, manual frame driver
src/ui.ts            HUD, scoreboards, banners, results and pause overlays
src/net.ts           WebSocket client, reconnect, snapshot handling, lobby map/arsenal/res mirroring
src/input.ts         Keyboard/mouse + touch input, pointer lock, look sensitivity/inversion
src/types.ts         Shared message and state types, training setups and difficulties
src/game/maps.ts     Arena catalogue shared by client and server (ids, names, blurbs)
src/game/Game.ts     Three.js scene, pixel-art post pass, snapshot interpolation, camera system and aim camera
src/game/fighter.ts  Fighter rig and animation (voxel samurai, clip selection, recoil, procedural fallback)
src/game/voxelClips.ts  Clip registry + procedural clips (block, hit, broken, backstep, air/jump/land, death, heal, resurrect)
src/game/sekiroClips.ts  Retargeted Sekiro clips (idle, guard, gait, dodges, parry, light 1-5, heavy, thrust, art, aerial, deathblow)
src/game/voxelModel.ts  Bundled voxel GLB loader, per-fighter recolour, clip playback
src/game/arena.ts    Five procedural voxel arenas (geometry, lighting, sky, weather, props)
src/game/effects.ts  Slashes, sparks, deflect rings, deathblow blood, projectiles, resurrection and fire bursts
src/game/audio.ts    Synthesized sound (whooshes, clashes, deflect bells, hits, deathblow, music bed)
src/weapons.ts       Sidearm metadata mirroring the server table (keys, names, magazine sizes)
src/styles.css       Base styling, HUD, touch layout and responsive rules
src/menu.css         The menu's own styling (panels, cards, compact landscape layout)
index.html           Menu, HUD and overlay markup
scripts/smoke.mjs    End-to-end smoke test
scripts/cdp.mjs      Dependency-free Chrome DevTools Protocol driver
scripts/shots.mjs    Visual screenshot session (real rendering, low-spec path)
public/models/voxel-ronin-samurai.glb  Bundled voxel samurai model (CC BY 4.0, see Credits)
```

## Credits

- **"Samurai in Red Armor"** by **Nikola** — <https://voxigen.io/en/community/258> — licensed under
  [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Bundled as `public/models/voxel-ronin-samurai.glb`.
  Changes: re-exported as binary glTF, scaled to arena size, accent colours recoloured per fighter, clips
  re-timed and mapped to game states (idle, walk, jog, sprint, jump, sword attack, punch, hit reaction, death), and
  the model's katana is swapped out while a sidearm is drawn.
- The arenas, props, effects, sound and UI are original work built in code in this repository.

## Roadmap

- The story campaign ("New Game") — the five sealed chapters on the menu.
- Android APK: the app hosts its own LAN server (see *Android app (APK)*), so it plays standalone as well as online.
