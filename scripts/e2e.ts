// End to end: real relay (wrangler dev) + real plugin Link and Controller + a fake RemNote queue.
// Run with `npm run e2e` while `npm run relay:dev` is running.
import { Controller } from '../plugin/src/controller';
import { Link } from '../plugin/src/link';
import type { RemoteView } from '../shared/protocol';

const base = process.env.RELAY ?? 'http://localhost:8787';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const check = (ok: unknown, label: string) => { if (!ok) { console.error('FAIL', label); process.exit(1); } console.log('ok  ', label); };
const call = async (path: string, token?: string, body?: unknown) => {
  const r = await fetch(base + path, { method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined, headers: token ? { Authorization: `Bearer ${token}` } : {} });
  return { status: r.status, body: (await r.json()) as any };
};

const cards = ['a', 'b', 'c'];
const q = {
  index: 0, shown: false, ratings: [] as number[],
  async getCurrentCard() { return cards[q.index] ? { _id: cards[q.index] } : undefined; },
  async getCurrentQueueScreenType() { return cards[q.index] ? 1 : undefined; },
  async hasRevealedAnswer() { return q.shown; },
  async showAnswer() { q.shown = true; },
  async rateCurrentCard(s: number) { q.ratings.push(s); q.index++; q.shown = false; },
  async goBackToPreviousCard() { q.index--; q.shown = false; },
};

const start = (await call('/pair/start', undefined, {})).body;
check(/^\d{6}$/.test(start.code), 'watch gets a pairing code');
const claim = (await call('/pair/claim', undefined, { code: start.code })).body;
const watch = (await call('/pair/poll', undefined, { code: start.code, pollSecret: start.pollSecret })).body.token as string;
check(claim.token && watch, 'plugin and watch receive tokens');
check((await call('/watch/state?since=-1', 'nonsense')).status === 401, 'unpaired remote is rejected');
check((await call('/watch/state?since=-1', claim.token)).status === 401, 'plugin token cannot act as a watch');

let link: Link;
const controller = new Controller(q, (state, activity) => link?.send({ type: 'state', state, activity }));
const open = () => new Link(`${base.replace('http', 'ws')}/plugin/socket?device=test&name=Mac`, claim.token,
  () => link.send({ type: 'state', state: controller.current, activity: false }),
  async (c, deadline) => link.send({ type: 'result', cmdId: c.cmdId, ...(await controller.handle(c, deadline)) }));
link = open();
await sleep(500);
await controller.entered();
await sleep(200);

const view = async (): Promise<RemoteView> => (await call('/watch/state?since=-1', watch)).body;
const press = async (action: unknown, seen?: RemoteView) => {
  const v = seen ?? (await view());
  return (await call('/watch/command', watch, { cmdId: crypto.randomUUID(), cardKey: v.state!.cardKey, phase: v.state!.phase, action })).body;
};

check((await view()).state?.phase === 'front', 'watch sees the front of a card');
check((await press({ type: 'reveal' })).status === 'applied' && q.shown, 'reveal');
const seen = await view();
const [one, two] = await Promise.all([press({ type: 'rate', rating: 'good' }, seen), press({ type: 'rate', rating: 'good' }, seen)]);
check([one.status, two.status].sort().join() === 'applied,stale' && q.ratings.length === 1, 'double tap rates once');
check((await press({ type: 'undo' })).status === 'applied' && q.index === 0, 'undo');

const before = await view();
const waiting = call(`/watch/state?since=${before.seq}`, watch);
await sleep(200);
q.shown = true; await controller.revealed(); // revealed on the study device
check((await waiting).body.state.phase === 'revealed', 'long poll picks up a change made on the device');

const times: number[] = [];
for (let i = 0; i < 3; i++) {
  if ((await view()).state?.phase === 'front') await press({ type: 'reveal' });
  const t = performance.now();
  await press({ type: 'rate', rating: 'easy' });
  times.push(Math.round(performance.now() - t));
}
check((await view()).state?.phase === 'done', 'session finishes');
console.log('local round trips (ms, includes state read):', times.join(', '));

link.close();
await sleep(500);
check((await press({ type: 'reveal' }, before)).status === 'offline', 'offline is reported when the device is gone');
process.exit(0);
