import { describe, expect, it } from 'vitest';
import { Hub, callerKey, MAX_ATTEMPTS, MAX_ATTEMPTS_ALL, CODE_TTL_MS, type Plugin, type Store } from '../src/hub';
import type { CardState, Command } from '../../shared/protocol';

const memory = (): Store => {
  const m = new Map<string, unknown>();
  return {
    async get<T>(k: string) { return structuredClone(m.get(k)) as T | undefined; },
    async put(k, v) { m.set(k, structuredClone(v)); },
    async delete(k) { m.delete(k); },
    async list<T>({ prefix }: { prefix: string }) { return new Map([...m].filter(([k]) => k.startsWith(prefix))) as Map<string, T>; },
  };
};
const card = (phase: CardState['phase'], key = 'k'): CardState => ({ phase, cardKey: key, optionCount: 0, canUndo: false });
const command: Command = { cmdId: '1', cardKey: 'k', phase: 'front', action: { type: 'reveal' } };

function setup() {
  const plugins: Plugin[] = [];
  const clock = { t: 1_000 };
  const hub = new Hub(memory(), () => plugins, () => clock.t, { command: 50, poll: 50 });
  const connect = (deviceId: string, room = 'r') => {
    const sent: string[] = [];
    const p: Plugin = { room, deviceId, name: deviceId, state: null, lastActive: 0,
      socket: { send: (d) => sent.push(d), close: () => plugins.splice(plugins.indexOf(p), 1) } };
    plugins.push(p);
    const say = async (state: CardState, activity = true) => { clock.t++; await hub.fromPlugin(p, JSON.stringify({ type: 'state', state, activity })); };
    return { p, sent, say };
  };
  return { hub, plugins, clock, connect };
}

async function pair(hub: Hub) {
  const start = await hub.startPairing();
  if (typeof start === 'string') throw new Error(start);
  expect(await hub.pollPairing(start.code, start.pollSecret)).toBe('waiting');
  const claim = await hub.claimPairing(start.code, null);
  const watch = await hub.pollPairing(start.code, start.pollSecret);
  if (typeof claim === 'string' || typeof watch === 'string') throw new Error('pairing failed');
  return { start, pluginToken: claim.token, watchToken: watch.token };
}

describe('pairing', () => {
  it('gives each side its own token in one shared room', async () => {
    const { hub } = setup();
    const { pluginToken, watchToken, start } = await pair(hub);
    const [a, b] = [await hub.authenticate(pluginToken), await hub.authenticate(watchToken)];
    expect([a?.role, b?.role]).toEqual(['plugin', 'watch']);
    expect(a?.room).toBe(b?.room);
    expect(await hub.pollPairing(start.code, start.pollSecret)).toBe('bad_code');
  });
  it('rejects strangers', async () => {
    const { hub } = setup();
    expect(await hub.authenticate('made-up')).toBeNull();
    const s = await hub.startPairing();
    if (typeof s === 'string') throw new Error(s);
    expect(await hub.pollPairing(s.code, 'wrong secret')).toBe('bad_code');
  });
  it('expires codes and limits guessing', async () => {
    const { hub, clock } = setup();
    const s = await hub.startPairing();
    if (typeof s === 'string') throw new Error(s);
    clock.t += CODE_TTL_MS + 1;
    expect(await hub.claimPairing(s.code, null)).toBe('bad_code');
    for (let i = 1; i < MAX_ATTEMPTS; i++) await hub.claimPairing('000000', null);
    expect(await hub.claimPairing('000000', null)).toBe('rate_limited');
  });
  it('limits one caller without locking out others, and caps everyone together', async () => {
    const { hub } = setup();
    for (let i = 0; i < MAX_ATTEMPTS; i++) await hub.startPairing('noisy');
    expect(await hub.startPairing('noisy')).toBe('rate_limited');
    expect(await hub.startPairing('owner')).not.toBe('rate_limited');
    for (let i = 0; i < MAX_ATTEMPTS_ALL; i++) await hub.claimPairing('000000', null, `c${i}`);
    expect(await hub.claimPairing('000000', null, 'fresh')).toBe('rate_limited');
  });
  it('unpairing kills both tokens', async () => {
    const { hub } = setup();
    const { pluginToken, watchToken } = await pair(hub);
    await hub.revoke((await hub.authenticate(watchToken))!.room);
    expect([await hub.authenticate(pluginToken), await hub.authenticate(watchToken)]).toEqual([null, null]);
  });
  it('revokes old tokens when re-pairing', async () => {
    const { hub } = setup();
    const first = await pair(hub);
    const s = await hub.startPairing();
    if (typeof s === 'string') throw new Error(s);
    await hub.claimPairing(s.code, await hub.authenticate(first.pluginToken));
    expect(await hub.authenticate(first.watchToken)).toBeNull();
  });
});

describe('routing', () => {
  it('follows the most recently used device that has a queue open', async () => {
    const { hub, connect } = setup();
    const mac = connect('Mac'), pad = connect('iPad');
    await mac.say(card('front'));
    await pad.say(card('front'));
    expect((await hub.view('r')).deviceId).toBe('iPad');
    await mac.say(card('revealed'));
    expect((await hub.view('r')).deviceId).toBe('Mac');
    await pad.say(card('none')); // closing a queue must not steal control
    expect((await hub.view('r')).deviceId).toBe('Mac');
    await pad.say(card('none'), false);
    expect((await hub.view('r')).deviceId).toBe('Mac');
  });
  it('honours a manual pick until the other device is used', async () => {
    const { hub, connect } = setup();
    const mac = connect('Mac'), pad = connect('iPad');
    await mac.say(card('front'));
    await pad.say(card('front'));
    await hub.select('r', 'Mac');
    expect((await hub.view('r')).deviceId).toBe('Mac');
    await pad.say(card('revealed'));
    expect((await hub.view('r')).deviceId).toBe('iPad');
  });
  it('remembers the pick and the order across a restart or reconnect', async () => {
    const { hub, connect, plugins } = setup();
    const mac = connect('Mac'), pad = connect('iPad');
    await pad.say(card('front'));
    await mac.say(card('front'));
    plugins.splice(plugins.indexOf(mac.p), 1); // network blip
    const again = connect('Mac');
    await hub.joined(again.p);
    await again.say(card('front'), false);
    expect((await hub.view('r')).deviceId).toBe('Mac');
  });
  it('counts one IPv6 network as one caller', () => {
    expect(callerKey('2001:db8:1:2:aaaa::1')).toBe(callerKey('2001:db8:1:2:bbbb::9'));
    expect(callerKey('203.0.113.4')).toBe('203.0.113.4');
  });
  it('keeps rooms apart', async () => {
    const { hub, connect } = setup();
    await connect('Mac', 'other').say(card('front'));
    expect((await hub.view('r')).deviceId).toBeNull();
    expect(await hub.command('r', command)).toMatchObject({ status: 'offline' });
  });
});

describe('commands and polling', () => {
  it('returns the plugin verdict with the new state', async () => {
    const { hub, connect } = setup();
    const mac = connect('Mac');
    await mac.say(card('front'));
    const reply = hub.command('r', command);
    await new Promise((r) => setTimeout(r, 5));
    expect(JSON.parse(mac.sent[0])).toMatchObject({ type: 'cmd', command, deadline: expect.any(Number) });
    await hub.fromPlugin(mac.p, JSON.stringify({ type: 'result', cmdId: '1', status: 'applied', state: card('revealed') }));
    expect(await reply).toMatchObject({ status: 'applied', view: { state: { phase: 'revealed' } } });
  });
  it('says unknown, not applied, when the plugin is silent', async () => {
    const { hub, connect } = setup();
    await connect('Mac').say(card('front'));
    expect(await hub.command('r', command)).toMatchObject({ status: 'unknown' });
  });
  it('rejects malformed commands', async () => {
    const { hub } = setup();
    expect(await hub.command('r', { ...command, action: { type: 'rate', rating: 'delete' } })).toBe('bad_command');
  });
  it('wakes a waiting poll when something changes', async () => {
    const { hub, connect } = setup();
    const mac = connect('Mac');
    const { seq } = await hub.view('r');
    const waiting = hub.poll('r', seq);
    await mac.say(card('front'));
    expect((await waiting).seq).toBeGreaterThan(seq);
  });
});
