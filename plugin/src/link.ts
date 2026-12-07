/** The plugin's WebSocket to the relay, with reconnect and keepalive. */
import { CLOSE_REPLACED, CLOSE_REVOKED, WS_PROTOCOL, type PluginMessage, type RelayMessage, type Command } from '../../shared/protocol';

export class Link {
  private ws: WebSocket | null = null;
  private retry = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private ping: ReturnType<typeof setInterval> | undefined;
  private lastHeard = 0;
  private openedAt = 0;
  private stopped = false;

  constructor(
    private url: string,
    private token: string,
    private onOpen: () => void,
    private onCommand: (command: Command, deadline?: number) => void,
  ) { this.connect(); }

  private connect() {
    clearTimeout(this.timer);
    if (this.stopped) return;
    const ws = new WebSocket(this.url, [WS_PROTOCOL, this.token]);
    this.ws = ws;
    ws.onopen = () => {
      this.openedAt = this.lastHeard = Date.now();
      this.ping = setInterval(() => this.check(), 15_000);
      this.onOpen();
    };
    ws.onmessage = (e) => {
      if (this.ws !== ws) return; // an abandoned socket must not drive the queue
      this.lastHeard = Date.now();
      if (e.data === 'pong') return;
      try {
        const msg = JSON.parse(e.data) as RelayMessage;
        if (msg.type === 'cmd') this.onCommand(msg.command, msg.deadline);
      } catch { /* ignore malformed messages */ }
    };
    ws.onclose = (e) => this.lost(ws, e.code);
  }

  private lost(ws: WebSocket, code?: number) {
    if (this.ws !== ws || this.stopped) return;
    this.ws = null;
    clearInterval(this.ping);
    if (code === CLOSE_REVOKED) return;
    // Only a connection that lasted resets the backoff, so a flapping one slows down.
    if (this.openedAt && Date.now() - this.openedAt > 30_000) this.retry = 0;
    this.openedAt = 0;
    // A second window of the same app would otherwise evict this one forever.
    const delay = code === CLOSE_REPLACED ? 60_000 : Math.min(15_000, 500 * 2 ** this.retry++);
    this.timer = setTimeout(() => this.connect(), delay);
  }

  /** After sleep a socket can look open while being dead; a missed pong reveals it. */
  private check() {
    const ws = this.ws;
    if (!ws) return;
    if (Date.now() - this.lastHeard > 40_000) { ws.close(); this.lost(ws); return; }
    if (ws.readyState === WebSocket.OPEN) ws.send('ping');
  }

  /** Call when the app returns to the foreground. */
  wake() {
    if (!this.ws) { this.retry = 0; this.connect(); } else this.check();
  }

  send(message: PluginMessage) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ ...message, now: Date.now() }));
  }

  close() {
    this.stopped = true;
    clearTimeout(this.timer);
    clearInterval(this.ping);
    this.ws?.close();
  }
}
