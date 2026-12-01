/** Diagnose the Feishu WS handshake: dumps control frames + connection status. */
import * as Lark from '@larksuiteoapi/node-sdk';
import { config } from '../src/config.js';

const seconds = Number(process.argv[2] || 15);
const ws = new Lark.WSClient({
  appId: config.feishu.appId,
  appSecret: config.feishu.appSecret,
  loggerLevel: Lark.LoggerLevel.trace,
  autoReconnect: false,
  onReady: () => {
    console.log('>>> READY');
    setTimeout(() => console.log('>>> STATUS', JSON.stringify(ws.getConnectionStatus())), 3000);
  },
  onError: (e) => console.log('>>> ERROR', e?.message),
});

const dispatcher = new Lark.EventDispatcher({}).register({
  'im.message.receive_v1': async (data) => {
    console.log('>>> EVENT RECEIVED', JSON.stringify(data).slice(0, 600));
  },
});

await ws.start({ eventDispatcher: dispatcher });
setTimeout(() => {
  try { ws.close({ force: true }); } catch {}
  process.exit(0);
}, seconds * 1000);
