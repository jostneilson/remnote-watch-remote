/** Cloudflare adapter: HTTP routes and hibernating WebSockets around the Hub. */
import { DurableObject } from 'cloudflare:workers';
import { Hub, type Plugin } from './hub';
import { CLOSE_REPLACED, WS_PROTOCOL } from '../../shared/protocol';
import remotePage from './remote.html';

interface Env { HUB: DurableObjectNamespace<RelayHub> }
type Attachment = Omit<Plugin, 'socket'>;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

/** Reads at most `limit` bytes; a missing or false Content-Length cannot get past this. */
async function readSmall(request: Request, limit = 2_000): Promise<string | null> {
  const reader = request.body?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder();
  let text = '', size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    if ((size += value.byteLength) > limit) { await reader.cancel(); return null; }
    text += decoder.decode(value, { stream: true });
  }
}

export class RelayHub extends DurableObject<Env> {
  private live = new Map<WebSocket, Plugin>();
  private hub: Hub;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.hub = new Hub(ctx.storage, () => [...this.live.values()]);
    for (const ws of ctx.getWebSockets()) this.track(ws, ws.deserializeAttachment() as Attachment);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  private track(ws: WebSocket, a: Attachment): Plugin {
    const plugin: Plugin = { ...a, socket: { send: (d) => ws.send(d), close: (code) => this.drop(ws, code) } };
    this.live.set(ws, plugin);
    return plugin;
  }

  private drop(ws: WebSocket, code = 1000) {
    this.live.delete(ws);
    try { ws.close(code); } catch { /* already closed */ }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === '/plugin/socket') {
      // The token travels in the subprotocol header so it never appears in a URL or log.
      const [protocol, token] = (request.headers.get('Sec-WebSocket-Protocol') ?? '').split(',').map((s) => s.trim());
      const auth = await this.hub.authenticate(token ?? null);
      if (protocol !== WS_PROTOCOL || auth?.role !== 'plugin') return json({ error: 'unauthorized' }, 401);
      const deviceId = (url.searchParams.get('device') ?? '').slice(0, 64);
      const name = (url.searchParams.get('name') ?? 'Device').slice(0, 32);
      if (!deviceId) return json({ error: 'device required' }, 400);
      for (const [ws, p] of this.live) if (p.room === auth.room && p.deviceId === deviceId) this.drop(ws, CLOSE_REPLACED);
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1]);
      const attachment: Attachment = { room: auth.room, deviceId, name, state: null, lastActive: 0 };
      pair[1].serializeAttachment(attachment);
      const joined = this.track(pair[1], attachment);
      await this.hub.joined(joined);
      this.save(pair[1], joined);
      return new Response(null, { status: 101, webSocket: pair[0], headers: { 'Sec-WebSocket-Protocol': WS_PROTOCOL } });
    }

    const caller = request.headers.get('CF-Connecting-IP') ?? '';
    // Every real request is tiny.
    const text = request.method === 'POST' ? await readSmall(request) : '';
    if (text === null) return json({ error: 'too large' }, 413);
    let body: any = {};
    try { body = JSON.parse(text || '{}') ?? {}; } catch { /* treated as empty */ }
    const bearer = request.headers.get('Authorization')?.replace(/^Bearer /, '') ?? null;
    const auth = await this.hub.authenticate(bearer);

    if (request.method === 'POST' && path === '/pair/start') {
      const r = await this.hub.startPairing(caller);
      return r === 'rate_limited' ? json({ error: r }, 429) : json(r);
    }
    if (request.method === 'POST' && path === '/pair/claim') {
      const r = await this.hub.claimPairing(String(body.code ?? ''), auth?.role === 'plugin' ? auth : null, caller);
      return typeof r === 'string' ? json({ error: r }, r === 'rate_limited' ? 429 : 400) : json(r);
    }
    if (request.method === 'POST' && path === '/pair/poll') {
      const r = await this.hub.pollPairing(String(body.code ?? ''), String(body.pollSecret ?? ''));
      if (r === 'waiting') return json({ waiting: true }, 202);
      return r === 'bad_code' ? json({ error: r }, 400) : json(r);
    }

    if (auth?.role !== 'watch') return json({ error: 'unauthorized' }, 401);
    if (request.method === 'GET' && path === '/watch/state') {
      return json(await this.hub.poll(auth.room, Number(url.searchParams.get('since') ?? -1)));
    }
    if (request.method === 'POST' && path === '/watch/command') {
      const r = await this.hub.command(auth.room, body);
      return r === 'bad_command' ? json({ error: r }, 400) : json(r);
    }
    if (request.method === 'POST' && path === '/watch/unpair') {
      await this.hub.revoke(auth.room);
      return json({ ok: true });
    }
    if (request.method === 'POST' && path === '/watch/select') {
      await this.hub.select(auth.room, String(body.deviceId ?? ''));
      return json(await this.hub.view(auth.room));
    }
    return json({ error: 'not found' }, 404);
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    const plugin = this.live.get(ws);
    if (!plugin || typeof message !== 'string' || message.length > 2_000) return;
    await this.hub.fromPlugin(plugin, message);
    console.log(`plugin ${plugin.name}: ${plugin.state?.phase} undo=${plugin.state?.canUndo}`);
    this.save(ws, plugin);
  }

  /** What survives hibernation. */
  private save(ws: WebSocket, plugin: Plugin) {
    const { socket: _, ...attachment } = plugin;
    ws.serializeAttachment(attachment);
  }

  async webSocketClose(ws: WebSocket) { await this.gone(ws); }
  async webSocketError(ws: WebSocket) { await this.gone(ws); }

  private async gone(ws: WebSocket) {
    const plugin = this.live.get(ws);
    if (!plugin) return;
    this.drop(ws);
    await this.hub.disconnected(plugin);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (new URL(request.url).pathname === '/remote') {
      return new Response(remotePage, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    }
    // One user, one hub: pairing keeps separate rooms inside it.
    return env.HUB.get(env.HUB.idFromName('hub')).fetch(request);
  },
};
