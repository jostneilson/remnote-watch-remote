/** All relay logic, free of Cloudflare APIs so it can be unit tested. */
import { CLOSE_REVOKED, type CardState, type Command, type CommandStatus, type PluginMessage, type RelayMessage, type RemoteView, isCommand } from '../../shared/protocol';

export interface Socket { send(data: string): void; close(code?: number): void }
export interface Plugin {
  socket: Socket; room: string; deviceId: string; name: string; state: CardState | null; lastActive: number;
  /** Plugin clock minus relay clock. */
  skew?: number;
}
export interface Store {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<unknown>;
  list<T>(options: { prefix: string }): Promise<Map<string, T>>;
}
export interface Auth { room: string; role: 'plugin' | 'watch' }

interface Pending { code: string; pollSecretHash: string; expires: number; watchToken?: string }
interface CommandReply { status: CommandStatus; view: RemoteView }

export const CODE_TTL_MS = 5 * 60_000;
export const MAX_ATTEMPTS = 10;      // per caller, per code lifetime
export const MAX_ATTEMPTS_ALL = 300; // everyone together, so guessing from many addresses is still bounded
export const COMMAND_TIMEOUT_MS = 5_000;
export const POLL_TIMEOUT_MS = 25_000;

const randomHex = (bytes: number) =>
  [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');

/** One home connection owns a whole IPv6 /64, so count it as one caller. */
export const callerKey = (ip: string) => (ip.includes(':') ? ip.split('::')[0].split(':').slice(0, 4).join(':') : ip);

export async function sha256(text: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export class Hub {
  private waiting = new Map<string, { room: string; deviceId: string; resolve: (s: CommandStatus) => void }>();
  private pollers = new Set<{ room: string; wake: () => void }>();

  constructor(
    private store: Store,
    /** The live plugin connections. The adapter owns them because sockets outlive hibernation. */
    private plugins: () => Plugin[],
    private now: () => number = Date.now,
    private timeouts = { command: COMMAND_TIMEOUT_MS, poll: POLL_TIMEOUT_MS },
  ) {}

  // ---- pairing ----

  /** Counted in memory: abuse must not be able to spend the storage write quota. */
  private attempts = new Map<string, number[]>();

  private rateLimited(kind: 'start' | 'claim', caller: string): boolean {
    const keys = [[`${kind}:${callerKey(caller)}`, MAX_ATTEMPTS], [kind, MAX_ATTEMPTS_ALL]] as const;
    const recent = keys.map(([key]) => (this.attempts.get(key) ?? []).filter((at) => this.now() - at < CODE_TTL_MS));
    if (keys.some(([, max], i) => recent[i].length >= max)) return true;
    keys.forEach(([key], i) => this.attempts.set(key, [...recent[i], this.now()]));
    return false;
  }

  /** Step 1, from the watch: get a code to show on screen. */
  async startPairing(caller = ''): Promise<{ code: string; pollSecret: string } | 'rate_limited'> {
    if (this.rateLimited('start', caller)) return 'rate_limited';
    // Sweep dead codes, and never hand out one that is still in use.
    const live = new Set<string>();
    for (const [key, p] of await this.store.list<Pending>({ prefix: 'pair:' })) {
      if (p.expires < this.now()) await this.store.delete(key);
      else live.add(p.code);
    }
    let code: string;
    do code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000).padStart(6, '0');
    while (live.has(code));
    const pollSecret = randomHex(32);
    const pending: Pending = { code, pollSecretHash: await sha256(pollSecret), expires: this.now() + CODE_TTL_MS };
    await this.store.put(`pair:${code}`, pending);
    return { code, pollSecret };
  }

  /** Step 2, from the plugin: the user typed the code in. */
  async claimPairing(code: string, previous: Auth | null, caller = ''): Promise<{ token: string } | 'bad_code' | 'rate_limited'> {
    if (this.rateLimited('claim', caller)) return 'rate_limited';
    const pending = await this.store.get<Pending>(`pair:${code}`);
    if (!pending || pending.expires < this.now() || pending.watchToken) return 'bad_code';
    const room = randomHex(16);
    const pluginToken = randomHex(32);
    const watchToken = randomHex(32);
    // Re-pairing revokes the old watch and plugin tokens.
    if (previous) await this.revoke(previous.room);
    const hashes = [await sha256(pluginToken), await sha256(watchToken)];
    await this.store.put(`token:${hashes[0]}`, { room, role: 'plugin' } satisfies Auth);
    await this.store.put(`token:${hashes[1]}`, { room, role: 'watch' } satisfies Auth);
    await this.store.put(`room:${room}`, hashes);
    await this.store.put(`pair:${code}`, { ...pending, watchToken });
    return { token: pluginToken };
  }

  /** Step 3, from the watch: collect its token once the code has been claimed. */
  async pollPairing(code: string, pollSecret: string): Promise<{ token: string } | 'waiting' | 'bad_code'> {
    const pending = await this.store.get<Pending>(`pair:${code}`);
    if (!pending || pending.expires < this.now() || pending.pollSecretHash !== (await sha256(pollSecret))) return 'bad_code';
    if (!pending.watchToken) return 'waiting';
    await this.store.delete(`pair:${code}`);
    return { token: pending.watchToken };
  }

  async authenticate(token: string | null): Promise<Auth | null> {
    if (!token) return null;
    return (await this.store.get<Auth>(`token:${await sha256(token)}`)) ?? null;
  }

  /** Forget a pairing: both tokens stop working and its devices are disconnected. */
  async revoke(room: string) {
    for (const hash of (await this.store.get<string[]>(`room:${room}`)) ?? []) await this.store.delete(`token:${hash}`);
    await this.store.delete(`room:${room}`);
    await this.store.delete(`seq:${room}`);
    await this.store.delete(`pin:${room}`);
    for (const key of (await this.store.list({ prefix: `active:${room}:` })).keys()) await this.store.delete(key);
    for (const p of this.plugins()) if (p.room === room) p.socket.close(CLOSE_REVOKED);
  }

  // ---- routing ----

  private connected(room: string) { return this.plugins().filter((p) => p.room === room); }

  /** The device the watch controls: a manual pick, else the most recently used one with a queue open. */
  private async target(room: string): Promise<Plugin | undefined> {
    const all = this.connected(room);
    const pin = await this.store.get<string>(`pin:${room}`);
    const pinned = all.find((p) => p.deviceId === pin);
    if (pinned) return pinned;
    const studying = all.filter((p) => p.state && p.state.phase !== 'none');
    return (studying.length ? studying : all).sort((a, b) => b.lastActive - a.lastActive)[0];
  }

  async view(room: string): Promise<RemoteView> {
    const target = await this.target(room);
    return {
      seq: (await this.store.get<number>(`seq:${room}`)) ?? 0,
      deviceId: target?.deviceId ?? null,
      state: target?.state ?? null,
      devices: this.connected(room).map((p) => ({ id: p.deviceId, name: p.name })),
    };
  }

  /** Call after anything that could change what the watch should show. */
  async changed(room: string) {
    await this.store.put(`seq:${room}`, ((await this.store.get<number>(`seq:${room}`)) ?? 0) + 1);
    for (const p of [...this.pollers]) if (p.room === room) p.wake();
  }

  async select(room: string, deviceId: string) {
    await this.store.put(`pin:${room}`, deviceId);
    await this.changed(room);
  }

  /** A plugin connected. A reconnect keeps its place in the "last used" order. */
  async joined(plugin: Plugin) {
    plugin.lastActive = (await this.store.get<number>(`active:${plugin.room}:${plugin.deviceId}`)) ?? 0;
    await this.changed(plugin.room);
  }

  /** Long poll: answer at once if the watch is behind, otherwise wait for a change. */
  async poll(room: string, since: number): Promise<RemoteView> {
    const current = await this.view(room);
    if (current.seq !== since) return current;
    await new Promise<void>((done) => {
      const poller = { room, wake: () => { clearTimeout(timer); this.pollers.delete(poller); done(); } };
      const timer = setTimeout(poller.wake, this.timeouts.poll);
      this.pollers.add(poller);
    });
    return this.view(room);
  }

  async command(room: string, command: unknown): Promise<CommandReply | 'bad_command'> {
    if (!isCommand(command)) return 'bad_command';
    const target = await this.target(room);
    if (!target) return { status: 'offline', view: await this.view(room) };
    const key = `${room}:${command.cmdId}`;
    if (this.waiting.has(key)) return { status: 'unknown', view: await this.view(room) };
    const status = await new Promise<CommandStatus>((resolve) => {
      const finish = (s: CommandStatus) => { clearTimeout(timer); this.waiting.delete(key); resolve(s); };
      const timer = setTimeout(() => finish('unknown'), this.timeouts.command);
      this.waiting.set(key, { room, deviceId: target.deviceId, resolve: finish });
      try {
        const deadline = this.now() + (target.skew ?? 0) + this.timeouts.command;
        target.socket.send(JSON.stringify({ type: 'cmd', command: command as Command, deadline } satisfies RelayMessage));
      } catch {
        finish('offline');
      }
    });
    return { status, view: await this.view(room) };
  }

  /** A message from a plugin socket. The adapter persists `plugin` afterwards. */
  async fromPlugin(plugin: Plugin, raw: string) {
    let msg: PluginMessage;
    try { msg = JSON.parse(raw); } catch { return; }
    if ((msg.type !== 'state' && msg.type !== 'result') || !msg.state) return;
    plugin.state = msg.state;
    if (typeof msg.now === 'number') plugin.skew = msg.now - this.now();
    if (msg.type === 'result' || msg.activity) {
      plugin.lastActive = this.now();
      await this.store.put(`active:${plugin.room}:${plugin.deviceId}`, plugin.lastActive);
      // Using another device directly overrides a manual pick.
      const pin = await this.store.get<string>(`pin:${plugin.room}`);
      if (msg.type === 'state' && pin && pin !== plugin.deviceId) await this.store.delete(`pin:${plugin.room}`);
    }
    await this.changed(plugin.room);
    if (msg.type === 'result') {
      const w = this.waiting.get(`${plugin.room}:${msg.cmdId}`);
      if (w && w.deviceId === plugin.deviceId) w.resolve(msg.status);
    }
  }

  async disconnected(plugin: Plugin) {
    for (const w of [...this.waiting.values()]) {
      if (w.room === plugin.room && w.deviceId === plugin.deviceId) w.resolve('unknown');
    }
    await this.changed(plugin.room);
  }
}
