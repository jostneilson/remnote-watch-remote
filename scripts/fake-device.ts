// A stand-in RemNote for exercising a remote: `npm run fake-device -- <pairing code>`.
// STATE=revealed|mc|mcVerdict|done pins one screen instead of running a fake deck.
import { Controller } from '../plugin/src/controller';
import { Link } from '../plugin/src/link';
import type { CardState } from '../shared/protocol';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const base = process.env.RELAY ?? 'http://localhost:8787';
// The token is remembered in dist/ (git-ignored) so later runs need no code.
const saved = 'dist/fake-device.token';
let token = '';
if (process.argv[2]) {
  const reply = (await (await fetch(`${base}/pair/claim`, { method: 'POST', body: JSON.stringify({ code: process.argv[2] }) })).json()) as { token?: string };
  if (reply.token) writeFileSync(saved, (token = reply.token), { mode: 0o600 });
} else if (existsSync(saved)) token = readFileSync(saved, 'utf8');
if (!token) throw new Error('pairing failed: pass the code shown on the remote');

let index = 0, shown = false;
const queue = {
  async getCurrentCard() { return { _id: `card${index % 5}` }; },
  async getCurrentQueueScreenType() { return 1; },
  async hasRevealedAnswer() { return shown; },
  async showAnswer() { shown = true; console.log('reveal'); },
  async rateCurrentCard(score: number) { console.log('rate', score); index++; shown = false; },
  async goBackToPreviousCard() { console.log('undo'); index--; shown = false; },
};
const pinned = process.env.STATE as CardState['phase'] | undefined;
const fixed: CardState | undefined = pinned && { phase: pinned, cardKey: 'pinned', optionCount: 4, verdict: 'correct', canUndo: true };

let link: Link;
const controller = new Controller(queue, (state, activity) => link?.send({ type: 'state', state: fixed ?? state, activity }));
link = new Link(`${base.replace('http', 'ws')}/plugin/socket?device=fake&name=Mac`, token,
  () => link.send({ type: 'state', state: fixed ?? controller.current, activity: true }),
  async (c, deadline) => link.send({ type: 'result', cmdId: c.cmdId, ...(await controller.handle(c, deadline)) }));
if (!fixed) await controller.entered();
console.log('fake device connected');
