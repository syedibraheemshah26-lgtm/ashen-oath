import type { SidearmId } from './types';

export interface SidearmInfo {
  id: SidearmId;
  name: string;
  short: string;
  /** KeyboardEvent.code that triggers this sidearm. */
  key: string;
  /** Key label shown in the UI. */
  code: string;
  blurb: string;
  /** Uses carried per round (refilled on every spawn) — mirrors SIDEARMS in server/game.mjs. */
  ammo: number;
}

/** The lobby armory, in key order (1/2/3). The katana is always available and is not listed here. */
export const SIDEARMS: SidearmInfo[] = [
  { id: 'mallet', name: 'Squeaky Mallet', short: 'Mallet', key: 'Digit1', code: '1', blurb: 'Two swings. Posture damage only — unless the target is under 25% vitality, then the bonk finishes for 10%.', ammo: 2 },
  { id: 'pistol', name: 'Flintlock', short: 'Flintlock', key: 'Digit2', code: '2', blurb: 'Three shots, 20% vitality each. Blocking costs posture; deflecting staggers the shooter.', ammo: 3 },
  { id: 'bazooka', name: 'Bazooka', short: 'Bazooka', key: 'Digit3', code: '3', blurb: 'One rocket: 75% vitality on a hit, 75% posture if blocked, nothing if deflected.', ammo: 1 },
];
