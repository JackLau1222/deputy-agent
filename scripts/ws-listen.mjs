/**
 * 独立监听器：只连长连接，把收到的每一帧打出来。
 * 用途：改完控制台配置后快速验证，不依赖常驻服务。
 *   node scripts/ws-listen.mjs [秒数]
 */
import * as Lark from '@larksuiteoapi/node-sdk';
import { config } from '../src/config.js';

const seconds = Number(process.argv[2] || 60);
let frames = 0;

const ws = new Lark.WSClient({
  appId: config.feishu.appId,
  appSecret: config.feishu.appSecret,
  loggerLevel: Lark.LoggerLevel.debug,
  autoReconnect: false,
  onReady: () => console.log(`>>> 已连接，监听 ${seconds}s …`),
  onError: (e) => console.log('>>> 连接错误', e?.message),
});

const dispatcher = new Lark.EventDispatcher({}).register({
  'im.message.receive_v1': async (data) => {
    frames += 1;
    console.log('>>> 🎉 收到 im.message.receive_v1:', JSON.stringify(data).slice(0, 500));
  },
});

// 任何事件帧都会先到这里，用来区分"没推"和"推了但类型不匹配"
const original = dispatcher.invokeWithHandle.bind(dispatcher);
dispatcher.invokeWithHandle = async (data, handle) => {
  frames += 1;
  console.log('>>> RAW FRAME:', JSON.stringify(data).slice(0, 600));
  return original(data, handle);
};

await ws.start({ eventDispatcher: dispatcher });
setTimeout(() => {
  console.log(`>>> 结束：共收到 ${frames} 帧`);
  try { ws.close({ force: true }); } catch {}
  process.exit(0);
}, seconds * 1000);
