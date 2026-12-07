/**
 * Turns RemNote's queue into a CardState and applies remote commands to it.
 * The one rule: never act unless the screen still matches what the remote saw.
 */
import type { Action, CardState, Command, CommandStatus, Rating } from '../../shared/protocol';

export interface Queue {
  getCurrentCard(): Promise<{ _id: string } | undefined>;
  getCurrentQueueScreenType(): Promise<number | undefined>;
  hasRevealedAnswer(): Promise<boolean>;
  showAnswer(): Promise<void>;
  rateCurrentCard(score: number): Promise<void>;
  goBackToPreviousCard(): Promise<void>;
}

/** QueueInteractionScore values from @remnote/plugin-sdk. */
export const SCORES: Record<Rating, number> = { again: 0, hard: 0.5, good: 1, easy: 1.5 };
/** QueueItemType values that are real flashcards: forward, backward, cloze. */
const CARD_SCREENS = new Set([1, 2, 5]);

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class Controller {
  private state: CardState = { phase: 'none', cardKey: '', optionCount: 0, canUndo: false };
  private cardId = '';
  private presentation = 0;
  private inQueue = false;
  private closed = false; // set by an explicit queue exit
  private hasRated = false;
  private loads = 0; // card-load events seen, counted as they arrive
  /** Presentations already rated or undone without a visible result. Never repeat those. */
  private spent = { rate: '', undo: '' };
  private chain: Promise<unknown> = Promise.resolve();
  private seen = new Map<string, CommandStatus>();

  constructor(
    private queue: Queue,
    private emit: (state: CardState, activity: boolean) => void,
    private instance = Math.random().toString(36).slice(2, 8),
    private settle = { step: 30, limit: 1500 },
    private clock: () => number = Date.now,
  ) {}

  get current(): CardState { return this.state; }

  /** Everything that reads or changes the queue runs one at a time. */
  private serial<T>(job: () => Promise<T>): Promise<T> {
    const next = this.chain.then(job, job);
    this.chain = next.catch(() => undefined);
    return next;
  }

  entered() { return this.serial(async () => { this.inQueue = true; this.closed = false; this.hasRated = false; await this.refresh(true, true); }); }
  exited() { return this.serial(async () => { this.inQueue = false; this.closed = true; await this.refresh(false, true); }); }
  loaded() { this.loads++; return this.serial(async () => { this.inQueue = true; this.closed = false; await this.refresh(true, true); }); }
  revealed() { return this.serial(() => this.refresh(false, true)); }
  completed() { return this.serial(async () => { this.hasRated = true; await this.refresh(false, true); }); }
  /** Periodic safety net for changes that fire no event (for example going back). */
  reconcile() { return this.serial(() => this.refresh(false, false)); }

  private async read(): Promise<{ cardId: string; phase: CardState['phase'] }> {
    // RemNote can keep reporting the last card briefly after the queue is closed.
    if (this.closed) return { cardId: '', phase: 'none' };
    const [card, screen] = await Promise.all([this.queue.getCurrentCard(), this.queue.getCurrentQueueScreenType()]);
    if (card && (screen === undefined || CARD_SCREENS.has(screen))) {
      return { cardId: card._id, phase: (await this.queue.hasRevealedAnswer()) ? 'revealed' : 'front' };
    }
    if (screen !== undefined) return { cardId: '', phase: 'other' };
    return { cardId: '', phase: this.inQueue ? 'done' : 'none' };
  }

  private async refresh(newPresentation: boolean, activity: boolean) {
    const { cardId, phase } = await this.read();
    // A card that was revealed and is now hidden again is a new presentation of it.
    if (newPresentation || cardId !== this.cardId || (phase === 'front' && this.state.phase === 'revealed')) {
      this.presentation++;
      this.cardId = cardId;
    }
    if (cardId) this.inQueue = true;
    const next: CardState = {
      phase,
      cardKey: `${this.instance}.${this.presentation}.${cardId}`,
      optionCount: 0,
      canUndo: this.hasRated && phase !== 'none',
    };
    if (next.cardKey === this.spent.undo) next.canUndo = false;
    const same = JSON.stringify(next) === JSON.stringify(this.state);
    this.state = next;
    // A change the poll noticed is still the user doing something on this device.
    if (!same) this.emit(next, true);
    else if (activity) this.emit(next, false);
  }

  handle(command: Command, deadline = Infinity): Promise<{ status: CommandStatus; state: CardState }> {
    return this.serial(async () => {
      const earlier = this.seen.get(command.cmdId);
      if (earlier) return { status: earlier, state: this.state };
      // A command that arrives late (after sleep, say) was already reported as not confirmed.
      const status = this.clock() > deadline ? 'stale' : await this.apply(command);
      this.seen.set(command.cmdId, status);
      if (this.seen.size > 100) this.seen.delete(this.seen.keys().next().value!);
      return { status, state: this.state };
    });
  }

  private async apply({ cardKey, phase, action }: Command): Promise<CommandStatus> {
    try {
      await this.refresh(false, false); // look at the real screen, not at memory
      if (cardKey !== this.state.cardKey || phase !== this.state.phase) return 'stale';
      if (action.type !== 'reveal' && action.type !== 'choose' && this.spent[action.type] === cardKey) return 'unknown';
      if (!this.allowed(action)) return 'stale';
      const before = this.state;
      const loadsBefore = this.loads;
      if (action.type === 'reveal') await this.queue.showAnswer();
      else if (action.type === 'rate') { await this.queue.rateCurrentCard(SCORES[action.rating]); this.hasRated = true; }
      else if (action.type === 'undo') await this.queue.goBackToPreviousCard();
      else return 'failed';
      if (await this.awaitChange(action, before, loadsBefore)) return 'applied';
      // The call returned but the screen never moved: never claim success, and
      // never send the same rating or undo again, since it may still land.
      if (action.type !== 'reveal') this.spent[action.type] = before.cardKey;
      await this.refresh(false, false);
      return 'unknown';
    } catch (error) {
      console.error('watch command failed', error);
      return 'failed';
    }
  }

  private allowed(action: Action): boolean {
    if (action.type === 'reveal') return this.state.phase === 'front';
    if (action.type === 'rate') return this.state.phase === 'revealed' || this.state.phase === 'mcVerdict';
    if (action.type === 'undo') return this.state.canUndo;
    return this.state.phase === 'mc';
  }

  /** RemNote updates the screen shortly after the call returns; wait so the reply is accurate. */
  private async awaitChange(action: Action, before: CardState, loadsBefore: number): Promise<boolean> {
    const beforeId = this.cardId;
    let moved = false;
    for (let waited = 0; waited < this.settle.limit; waited += this.settle.step) {
      const now = await this.read();
      moved = now.cardId !== beforeId || now.phase !== before.phase || this.loads !== loadsBefore;
      if (moved) break;
      await sleep(this.settle.step);
    }
    // After a rating the next card is a new presentation even if it is the same card.
    await this.refresh(moved && action.type !== 'reveal', false);
    return moved;
  }
}
