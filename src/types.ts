import type { MapId } from './game/maps';

export type Mode = 'ffa' | 'duel' | 'training';

/** Training-room variants: 3 sparring brothers, empty floor, a training dummy, a fighting bot, or a deflect-only partner. */
export type TrainVariant = 'spar' | 'solo' | 'dummy' | 'bot' | 'deflect';
export type Difficulty = 'easy' | 'normal' | 'hard' | 'master';
export const TRAIN_VARIANTS: TrainVariant[] = ['spar', 'solo', 'dummy', 'bot', 'deflect'];
export const DIFFICULTIES: Difficulty[] = ['easy', 'normal', 'hard', 'master'];

export type FighterState =
  | 'idle' | 'attack' | 'hit' | 'broken' | 'dodge' | 'dead'
  | 'heal' | 'deathblow' | 'resurrect' | 'mikiri';

/** The katana, or one of the optional lobby sidearms (enabled from the Armory). */
export type SidearmId = 'mallet' | 'pistol' | 'bazooka';
export type WeaponKind = 'sword' | SidearmId;

export interface PlayerSnap {
  id: string;
  name: string;
  bot: boolean;
  color: string;
  x: number; y: number; z: number; yaw: number;
  hp: number; post: number; guard: 0 | 1;
  state: FighterState;
  st: number; sd: number;
  kind: 'light' | 'heavy' | 'thrust' | 'art' | 'aerial' | 'perilous' | 'side' | '';
  /** Perilous attack flavour while kind === 'perilous' (thrust / sweep / grab). */
  peril?: 'thrust' | 'sweep' | 'grab';
  /** While state === 'hit': which stagger clip fits — clean cut, heavy blow, deflect recoil, or a
   *  heavy blow merely blocked. */
  hk?: 'light' | 'heavy' | 'deflect' | 'guard';
  wp?: WeaponKind;
  /** TPS: the sidearm currently drawn in hand ('' = katana out). */
  eq?: SidearmId | '';
  /** Sidearm ammo left per tool (refilled on spawn; absent on very old snapshots). */
  ammo?: Partial<Record<SidearmId, number>>;
  step: number;
  heal: number;
  kills: number; deaths: number; score: number; wins: number;
  inv: 0 | 1;
  spec: 0 | 1;
  /** 1 while the fighter is sprinting (Shift held by the player, or a bot chasing from afar). */
  sprint?: 0 | 1;
  cd: number;
  dead: 0 | 1;
  aimYaw?: number;
}

/** An in-flight sidearm shot: k 0 = flintlock bullet, 1 = bazooka rocket. */
export interface ProjSnap {
  id: string; o: string; k: 0 | 1; wp: WeaponKind;
  x: number; y: number; z: number; yaw: number;
  pitch?: number;
}

export interface RoomTopEntry {
  id: string; name: string; score: number; kills: number; deaths: number; bot: boolean;
}
export interface QueueEntry { id: string; name: string; pos: number; }

export interface RoomState {
  /** `lobby`: a LAN wait-room — humans can walk and spar-queue, the round starts once enough have joined. */
  phase: 'idle' | 'lobby' | 'countdown' | 'live' | 'roundEnd' | 'ended';
  /** LAN wait-room: no bots, the match starts once enough humans have joined. */
  wait?: boolean;
  startIn: number;
  timeLeft: number | null;
  winnerId: string | null;
  winnerName: string | null;
  roundMessage: string;
  fighterIds: string[];
  championId: string | null;
  queue: QueueEntry[];
  queueInfo: QueueEntry[];
  humans: number;
  top: RoomTopEntry[];
  scoreLimit: number;
  /** Sidearms currently enabled for the whole lobby (empty = katana only). */
  arsenal?: SidearmId[];
  /** Resurrections per fighter for the whole lobby (0..3). */
  res?: number;
  /** Duel series length of the current match (1 = single duel, 3 = best of 3, 5 = best of 5). */
  duelRounds?: number;
  /** Round wins for the two fighters in `fighterIds` order during a duel series. */
  roundWins?: number[];
  projs?: ProjSnap[];
  /** Arena selected for the lobby. */
  map?: MapId;
}

export interface WelcomeMsg {
  type: 'welcome';
  id: string; roomId: string; mode: Mode; tickRate: number;
  arenaRadius: number; deflectWindow: number; scoreLimit: number;
  you: PlayerSnap;
  room: RoomState;
  map?: MapId;
  res?: number;
  /** Echo of the training options this room was created with. */
  train?: TrainVariant;
  difficulty?: Difficulty;
}

export interface SnapMsg {
  type: 'snap';
  t: number;
  /** Local-clock estimate of the server sample instant (attached by net.ts, not sent by the server). */
  lt?: number;
  players: PlayerSnap[];
  room: RoomState;
  events?: ServerEvent[];
}

export interface ChatEvent {
  type: 'chat'; from: string; name: string; text: string;
}

export type ServerEvent =
  | { type: 'hit'; attacker: string; victim: string; heavy: boolean; x: number; y: number; z: number; amount: number; killerStreak: number; wp?: WeaponKind }
  | { type: 'block'; attacker: string; defender: string; x: number; y: number; z: number; heavy?: boolean; wp?: WeaponKind; kind?: string; step?: number }
  | { type: 'deflect'; attacker: string; defender: string; x: number; y: number; z: number; heavy: boolean; wp?: WeaponKind; kind?: string; step?: number }
  | { type: 'perilous'; id: string; kind: 'thrust' | 'sweep' | 'grab'; x: number; y: number; z: number }
  | { type: 'mikiri'; attacker: string; defender: string; x: number; y: number; z: number; wp?: WeaponKind }
  | { type: 'postureEscape'; id: string }
  | { type: 'stomp'; attacker: string; target: string; x: number; y: number; z: number }
  | { type: 'sidearm'; id: string; wp: SidearmId; x: number; y: number; z: number }
  | { type: 'shoot'; id: string; owner: string; wp: WeaponKind; kind: 'bullet' | 'rocket'; x: number; y: number; z: number; yaw: number }
  | { type: 'shotEnd'; id: string; owner: string; wp: WeaponKind; kind: 'bullet' | 'rocket'; x: number; y: number; z: number }
  | { type: 'boom'; id: string; owner: string; x: number; y: number; z: number; r: number }
  | { type: 'postureBreak'; id: string; by: string; x: number; y: number; z: number }
  | { type: 'postureBreakEnd'; id: string }
  | { type: 'swing'; id: string; kind: string; step: number; weapon?: WeaponKind; x: number; z: number }
  | { type: 'resurrect'; id: string; x: number; y: number; z: number; left: number; by: string | null; cause?: string }
  | { type: 'deathblowStart'; attacker: string; target: string }
  | { type: 'deathblowHit'; attacker: string; target: string; x: number; y: number; z: number; amount: number }
  | { type: 'kill'; killerId: string; killerName: string; victimId: string; victimName: string; cause: string; x: number; z: number }
  | { type: 'heal'; id: string; x: number; z: number; amount: number }
  | { type: 'healStart'; id: string }
  | { type: 'guard'; id: string }
  | { type: 'jump'; id: string }
  | { type: 'dodge'; id: string }
  | { type: 'evade'; id: string; x: number; z: number }
  | { type: 'spawn'; id: string }
  | { type: 'join'; id: string; name: string }
  | { type: 'leave'; id: string; name: string; reason: string }
  | { type: 'queued'; id: string; name: string; position: number }
  | { type: 'countdown'; seconds: number }
  | { type: 'duelCountdown'; a: string; b: string; seconds: number }
  | { type: 'roundStart'; message: string }
  | { type: 'room'; message: string }
  | { type: 'roundEnd'; winnerId: string; winnerName: string; score: number; reason: string }
  | { type: 'duelEnd'; winnerId: string; loserId: string; winnerName: string; loserName: string; reason: string; wins: number; rounds?: number; roundsLost?: number; bestOf?: number }
  | { type: 'duelRound'; winnerId: string; loserId: string; winnerName: string; loserName: string; reason: string; round: number; wins: number; losses: number; need: number; bestOf: number }
  | { type: 'notice'; message: string }
  | { type: 'voteState'; open: boolean; endsIn: number; ready: string[]; votes: { id: string; map: MapId }[]; tally: Record<string, number>; wait: boolean }
  | ChatEvent;

export interface ErrorMsg { type: 'error'; message: string; }

/** Lobby-wide armory state; sent on connect and after every armory change. */
export interface ArsenalMsg { type: 'arsenal'; list: SidearmId[]; }

/** Lobby-wide arena selection; sent on connect and after every change. */
export interface MapMsg { type: 'map'; map: MapId; }

/** Lobby-wide resurrection charges per fighter (0..3); sent on connect and after every change. */
export interface ResMsg { type: 'res'; n: number; }

/** Lobby-wide duel series length (1 = single duel, 3 = best of 3, 5 = best of 5). */
export interface DuelRoundsMsg { type: 'duelRounds'; n: number; }

/** Roster entry from GET /api/lobby. */
export interface LobbyRoom {
  id: string; mode: Mode; map: MapId; phase: string; arsenal: SidearmId[]; res?: number; private: boolean;
  /** LAN wait-room: no bots, the match starts once a second human joins. */
  wait?: boolean;
  humans: { name: string }[]; bots: number; train?: TrainVariant; difficulty?: Difficulty;
}
