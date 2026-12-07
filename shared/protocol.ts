/** Wire protocol shared by the RemNote plugin and the relay. The watch app mirrors these shapes. */

export type Phase =
  | 'none'      // queue is not open
  | 'front'     // question showing
  | 'revealed'  // answer showing, waiting for a rating
  | 'mc'        // multiple choice, waiting for a letter
  | 'mcVerdict' // multiple choice answered, waiting for a rating
  | 'other'     // a queue screen that is not a card; use the device
  | 'done';     // queue finished

export type Rating = 'again' | 'hard' | 'good' | 'easy';

export interface CardState {
  phase: Phase;
  /** Opaque and unique per presentation of a card on one plugin instance. Never card content. */
  cardKey: string;
  optionCount: number;
  verdict?: 'correct' | 'wrong';
  canUndo: boolean;
}

export type Action =
  | { type: 'reveal' }
  | { type: 'rate'; rating: Rating }
  | { type: 'choose'; option: number }
  | { type: 'undo' };

export interface Command {
  cmdId: string;
  /** What the remote believed was on screen when the button was pressed. */
  cardKey: string;
  phase: Phase;
  action: Action;
}

export type CommandStatus =
  | 'applied' // the plugin did it
  | 'stale'   // the screen had moved on; nothing was done
  | 'failed'  // RemNote refused or threw
  | 'offline' // no study device connected; nothing was sent
  | 'unknown'; // sent, but no answer in time; resync before trusting anything

/** `now` is the plugin's clock, so the relay can express deadlines in it. */
export type PluginMessage = { now?: number } & (
  | { type: 'state'; state: CardState; activity: boolean }
  | { type: 'result'; cmdId: string; status: CommandStatus; state: CardState }
);

/** After `deadline` (plugin clock) the remote has given up, so the command must not run. */
export type RelayMessage = { type: 'cmd'; command: Command; deadline?: number };

/** WebSocket close codes the relay uses. */
export const CLOSE_REPLACED = 4000; // another connection with the same device id took over
export const CLOSE_REVOKED = 4001;  // the pairing no longer exists

export interface RemoteView {
  seq: number;
  /** null when no study device is connected. */
  deviceId: string | null;
  state: CardState | null;
  devices: { id: string; name: string }[];
}

export const WS_PROTOCOL = 'rnwr';

const PHASES: Phase[] = ['none', 'front', 'revealed', 'mc', 'mcVerdict', 'other', 'done'];
const RATINGS: Rating[] = ['again', 'hard', 'good', 'easy'];

export function isCommand(v: any): v is Command {
  if (!v || typeof v !== 'object') return false;
  if (typeof v.cmdId !== 'string' || !v.cmdId || v.cmdId.length > 64) return false;
  if (typeof v.cardKey !== 'string' || v.cardKey.length > 128) return false;
  if (!PHASES.includes(v.phase)) return false;
  const a = v.action;
  if (!a) return false;
  if (a.type === 'reveal' || a.type === 'undo') return true;
  if (a.type === 'rate') return RATINGS.includes(a.rating);
  if (a.type === 'choose') return Number.isInteger(a.option) && a.option >= 0 && a.option < 12;
  return false;
}
