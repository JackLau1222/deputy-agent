import { config } from './config.js';
import { log } from './log.js';

const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

let timer;
let lastFiredDate = null;

/**
 * Fire `task` once per day at HH:MM (local time). A 20s tick is cheap and
 * survives clock adjustments better than a single long setTimeout.
 *
 * `once` is optional and independent: `{ tick() }` is called on the same tick
 * (and once immediately, to catch reminders that came due while we were down).
 * It is fire-and-forget so a slow Feishu call can never delay the daily check;
 * its own `tick` is responsible for swallowing errors.
 */
export function startScheduler(task, { once = null } = {}) {
  if (!config.schedule.enabled) {
    log.info('定时任务已禁用（SCHEDULE_ENABLED=0）');
    return null;
  }
  const target = config.schedule.jiraDailyTime;
  log.info(`定时任务已启用：每天 ${target} 执行 Jira 巡检`);

  const tickOnce = () => {
    if (!once) return;
    Promise.resolve()
      .then(() => once.tick())
      .catch((err) => log.error('一次性定时任务执行失败:', err?.stack ?? err));
  };

  timer = setInterval(async () => {
    tickOnce();
    const now = new Date();
    const hhmm = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
    const today = ymd(now);
    if (hhmm !== target || lastFiredDate === today) return;

    lastFiredDate = today;
    log.info(`触发定时任务（${today} ${target}）`);
    try {
      await task();
    } catch (err) {
      log.error('定时任务执行失败:', err?.stack ?? err);
    }
  }, 20_000);

  // Startup catch-up: don't make a reminder that is already due wait 20s.
  tickOnce();

  timer.unref?.();
  return timer;
}

export function stopScheduler() {
  if (timer) clearInterval(timer);
  timer = null;
}
