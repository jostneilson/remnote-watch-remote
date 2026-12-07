import { describe, expect, it } from 'vitest';
import { Controller, type Queue } from '../src/controller';
import type { Action, CardState, Command } from '../../shared/protocol';

function fakeQueue(cards = ['a', 'b', 'c']) {
  const q = {
    index: 0, shown: false, ratings: [] as [string, number][], reveals: 0,
    async getCurrentCard() { return cards[q.index] ? { _id: cards[q.index] } : undefined; },
    async getCurrentQueueScreenType() { return cards[q.index] ? 1 : undefined; },
    async hasRevealedAnswer() { return q.shown; },
    async showAnswer() { q.reveals++; q.shown = true; },
    async rateCurrentCard(score: number) { q.ratings.push([cards[q.index], score]); q.index++; q.shown = false; },
    async goBackToPreviousCard() { q.index--; q.shown = false; },
  };
  return q satisfies Queue & Record<string, unknown>;
}

async function setup(cards?: string[]) {
  const queue = fakeQueue(cards);
  const emitted: CardState[] = [];
  const c = new Controller(queue, (s) => emitted.push(s), 'test', { step: 1, limit: 20 });
  await c.entered();
  let n = 0;
  const press = (action: Action, seen: CardState = c.current, cmdId = `c${n++}`) =>
    c.handle({ cmdId, cardKey: seen.cardKey, phase: seen.phase, action } satisfies Command);
  return { queue, c, press, emitted };
}

describe('Controller', () => {
  it('reveals and rates the card on screen', async () => {
    const { queue, press } = await setup();
    expect((await press({ type: 'reveal' })).state.phase).toBe('revealed');
    const r = await press({ type: 'rate', rating: 'good' });
    expect(r.status).toBe('applied');
    expect(r.state.phase).toBe('front');
    expect(queue.ratings).toEqual([['a', 1]]);
  });

  it('applies only one of two rapid taps', async () => {
    const { queue, c, press } = await setup();
    await press({ type: 'reveal' });
    const seen = c.current;
    const results = await Promise.all([press({ type: 'rate', rating: 'good' }, seen), press({ type: 'rate', rating: 'easy' }, seen)]);
    expect(results.map((r) => r.status)).toEqual(['applied', 'stale']);
    expect(queue.ratings).toEqual([['a', 1]]);
  });

  it('ignores a repeated command id', async () => {
    const { queue, c, press } = await setup();
    await press({ type: 'reveal' });
    const seen = c.current;
    await press({ type: 'rate', rating: 'again' }, seen, 'same');
    await press({ type: 'rate', rating: 'again' }, seen, 'same');
    expect(queue.ratings).toHaveLength(1);
  });

  it('refuses a command aimed at a card the user already answered on the device', async () => {
    const { queue, c, press } = await setup();
    await press({ type: 'reveal' });
    const seen = c.current;
    queue.index = 1; queue.shown = true; // answered on the Mac; no event has arrived yet
    expect((await press({ type: 'rate', rating: 'good' }, seen)).status).toBe('stale');
    expect(queue.ratings).toEqual([]);
  });

  it('treats the same card shown again as a new card', async () => {
    const { queue, c, press } = await setup(['a', 'a']);
    await press({ type: 'reveal' });
    const old = c.current;
    await press({ type: 'rate', rating: 'again' });
    await press({ type: 'reveal' });
    expect((await press({ type: 'rate', rating: 'good' }, old)).status).toBe('stale');
    expect(queue.ratings).toHaveLength(1);
  });

  it('will not rate before the answer is showing', async () => {
    const { queue, press } = await setup();
    expect((await press({ type: 'rate', rating: 'good' })).status).toBe('stale');
    expect(queue.ratings).toEqual([]);
  });

  it('undoes only after something was rated, and reaches done', async () => {
    const { press, c } = await setup(['a']);
    expect((await press({ type: 'undo' })).status).toBe('stale');
    await press({ type: 'reveal' });
    await press({ type: 'rate', rating: 'good' });
    expect(c.current.phase).toBe('done');
    expect(c.current.canUndo).toBe(true);
    const r = await press({ type: 'undo' });
    expect(r.status).toBe('applied');
    expect(r.state.phase).toBe('front');
  });

  it('reports a RemNote error as failed, never as applied', async () => {
    const { queue, press } = await setup();
    queue.showAnswer = async () => { throw new Error('nope'); };
    expect((await press({ type: 'reveal' })).status).toBe('failed');
  });

  it('does not claim success when the screen never changes', async () => {
    const { queue, press } = await setup();
    queue.showAnswer = async () => {};
    expect((await press({ type: 'reveal' })).status).toBe('unknown');
  });

  it('never sends a second rating while the first one has not shown up', async () => {
    const { queue, press } = await setup();
    await press({ type: 'reveal' });
    let sent = 0;
    queue.rateCurrentCard = async () => { sent++; }; // slow RemNote: nothing changes yet
    expect((await press({ type: 'rate', rating: 'good' })).status).toBe('unknown');
    expect((await press({ type: 'rate', rating: 'good' })).status).toBe('unknown');
    expect(sent).toBe(1);
  });

  it('does not repeat an undo that showed nothing, and hides the button', async () => {
    const { queue, press } = await setup();
    await press({ type: 'reveal' });
    await press({ type: 'rate', rating: 'good' });
    queue.goBackToPreviousCard = async () => {};
    const r = await press({ type: 'undo' });
    expect([r.status, r.state.canUndo]).toEqual(['unknown', false]);
  });

  it('drops a command that arrives after its deadline', async () => {
    const { queue, c } = await setup();
    const { cardKey, phase } = c.current;
    const r = await c.handle({ cmdId: 'late', cardKey, phase, action: { type: 'reveal' } }, Date.now() - 1);
    expect([r.status, queue.reveals]).toEqual(['stale', 0]);
  });

  it('stays closed after the queue exits even if RemNote still reports a card', async () => {
    const { c, press } = await setup();
    const seen = c.current;
    await c.exited();
    await c.reconcile();
    expect(c.current.phase).toBe('none');
    expect((await press({ type: 'reveal' }, seen)).status).toBe('stale');
  });
});
