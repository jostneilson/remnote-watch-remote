import { AppEvents, declareIndexPlugin, type ReactRNPlugin } from '@remnote/plugin-sdk';
import { Controller } from './controller';
import { Link } from './link';


const URL_SETTING = 'relay-url';
const CODE_SETTING = 'pairing-code';
const TOKEN = 'relayToken'; // synced, so pairing once covers every device

let link: Link | null = null;
let timer: ReturnType<typeof setInterval> | undefined;

async function deviceId(plugin: ReactRNPlugin): Promise<string> {
  let id = await plugin.storage.getLocal<string>('deviceId');
  if (!id) {
    id = crypto.randomUUID();
    await plugin.storage.setLocal('deviceId', id);
  }
  return id;
}

async function deviceName(plugin: ReactRNPlugin): Promise<string> {
  const os = String(await plugin.app.getOperatingSystem()).toLowerCase();
  if (os.includes('ios')) return /iphone/i.test(navigator.userAgent) ? 'iPhone' : 'iPad';
  if (os.includes('mac')) return /ipad/i.test(navigator.userAgent) || navigator.maxTouchPoints > 1 ? 'iPad' : 'Mac';
  return os || 'Device';
}

async function onActivate(plugin: ReactRNPlugin) {
  await plugin.settings.registerStringSetting({ id: URL_SETTING, title: 'Watch relay address', description: 'For example https://remnote-watch-relay.yourname.workers.dev', defaultValue: '' });
  await plugin.settings.registerStringSetting({ id: CODE_SETTING, title: 'Watch pairing code', description: 'Type the 6 digits shown on your watch.', defaultValue: '' });

  const [id, name] = [await deviceId(plugin), await deviceName(plugin)];
  const controller = new Controller(plugin.queue as any, (state, activity) => link?.send({ type: 'state', state, activity }));

  const base = async () => (await plugin.settings.getSetting<string>(URL_SETTING))?.trim().replace(/\/+$/, '');

  let connectedWith = '';
  const connect = async () => {
    const [url, token] = [await base(), await plugin.storage.getSynced<string>(TOKEN)];
    const key = `${url} ${token}`;
    if (key === connectedWith) return;
    connectedWith = key;
    link?.close();
    link = null;
    if (!url || !token) return;
    const socketUrl = `${url.replace(/^http/, 'ws')}/plugin/socket?device=${encodeURIComponent(id)}&name=${encodeURIComponent(name)}`;
    link = new Link(
      socketUrl,
      token,
      () => link?.send({ type: 'state', state: controller.current, activity: false }),
      async (command, deadline) => {
        const result = await controller.handle(command, deadline);
        link?.send({ type: 'result', cmdId: command.cmdId, ...result });
      },
    );
  };

  let lastCode = '';
  const claim = async () => {
    const code = (await plugin.settings.getSetting<string>(CODE_SETTING))?.replace(/\D/g, '');
    const url = await base();
    if (!url || code?.length !== 6 || code === lastCode || code === (await plugin.storage.getSynced('claimedCode'))) return;
    lastCode = code;
    const old = await plugin.storage.getSynced<string>(TOKEN);
    try {
      const response = await fetch(`${url}/pair/claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(old ? { Authorization: `Bearer ${old}` } : {}) },
        body: JSON.stringify({ code }),
      });
      const body = await response.json();
      if (!body.token) {
        await plugin.app.toast('Watch pairing failed: check the code, it expires after 5 minutes.');
        return;
      }
      await plugin.storage.setSynced(TOKEN, body.token);
      await plugin.storage.setSynced('claimedCode', code);
      await plugin.app.toast('Watch paired.');
      await connect();
    } catch {
      lastCode = '';
      await plugin.app.toast('Watch pairing failed: could not reach the relay.');
    }
  };

  const listen = (event: any, run: () => unknown) => plugin.event.addListener(event, undefined, () => void run());
  listen(AppEvents.QueueEnter, () => controller.entered());
  listen(AppEvents.QueueExit, () => controller.exited());
  listen(AppEvents.QueueLoadCard, () => controller.loaded());
  listen(AppEvents.RevealAnswer, () => controller.revealed());
  listen(AppEvents.QueueCompleteCard, () => controller.completed());

  // One slow tick covers settings changes, a token synced from another device, and missed events.
  let ticks = 0;
  const tick = async () => {
    if (ticks++ % 3 === 0) { await claim(); await connect(); }
    if (link) await controller.reconcile();
  };
  timer = setInterval(() => void tick().catch(console.error), 700);
  document.addEventListener('visibilitychange', () => link?.wake());
  window.addEventListener('online', () => link?.wake());
  await tick();
}

async function onDeactivate(_: ReactRNPlugin) {
  clearInterval(timer);
  link?.close();
  link = null;
}

declareIndexPlugin(onActivate, onDeactivate);
