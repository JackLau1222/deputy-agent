import { execFile, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

/**
 * Thin read-only bridge to the herdr CLI.
 *
 * The service runs from systemd, whose PATH does not include `~/.local/bin`
 * where herdr lives, so the binary path is resolved explicitly instead of
 * relying on `herdr` being on PATH.
 *
 * Everything here is best-effort: a task that cannot be inspected must not
 * crash the supervisor, so failures come back as `{ error }` rather than
 * throwing.
 */
const HOME = os.homedir();

export function herdrBin() {
  return process.env.HERDR_BIN || path.join(HOME, '.local/bin/herdr');
}

function herdrEnv() {
  return {
    ...process.env,
    PATH: `${path.join(HOME, '.local/bin')}:${process.env.PATH ?? ''}`,
  };
}

function parseJsonResult(stdout, stderr, status, err) {
  if (err) return { error: err.message };
  if (status !== 0) {
    return { error: (stderr || stdout || '').trim().slice(-400) || `herdr exit ${status}` };
  }
  try {
    return { json: JSON.parse(stdout) };
  } catch {
    return { error: 'herdr 返回了非 JSON 输出' };
  }
}

function run(args, { timeout = 20_000 } = {}) {
  const res = spawnSync(herdrBin(), args, {
    encoding: 'utf8',
    timeout,
    env: herdrEnv(),
  });
  return parseJsonResult(res.stdout ?? '', res.stderr ?? '', res.status, res.error);
}

function runAsync(args, { timeout = 20_000 } = {}) {
  return new Promise((resolve) => {
    execFile(
      herdrBin(),
      args,
      { encoding: 'utf8', timeout, maxBuffer: 4 * 1024 * 1024, env: herdrEnv() },
      (err, stdout, stderr) => {
        if (err && typeof err.code === 'number') {
          resolve(parseJsonResult(stdout ?? '', stderr ?? '', err.code, null));
        } else {
          resolve(parseJsonResult(stdout ?? '', stderr ?? '', err ? 1 : 0, err));
        }
      },
    );
  });
}

function mapAgents(json, error) {
  if (error) return { error, agents: [] };
  const raw = json?.result?.agents ?? [];
  return {
    agents: raw.map((a) => ({
      paneId: a.pane_id,
      tabId: a.tab_id ?? null,
      cwd: a.cwd ?? '',
      title: a.terminal_title_stripped ?? '',
      agent: a.agent ?? '',
      status: a.agent_status ?? 'unknown',
      completionSeq: Number(a.completion_seq) || 0,
    })),
  };
}

function mapPanePid(json, error) {
  if (error) return { error };
  const procs = json?.result?.process_info?.foreground_processes ?? [];
  for (const proc of procs) {
    const pid = Number(proc?.pid);
    if (Number.isInteger(pid) && pid > 0) return { pid, argv: proc.argv ?? [] };
  }
  return { error: '这个 pane 里没有前台进程' };
}

/** All agents herdr knows about, flattened (sync). */
export function listAgents() {
  const { json, error } = run(['agent', 'list']);
  return mapAgents(json, error);
}

/** Non-blocking variant of {@link listAgents} for the supervisor loop. */
export async function listAgentsAsync() {
  const { json, error } = await runAsync(['agent', 'list']);
  return mapAgents(json, error);
}

/** The pid of the program running in a pane (sync). */
export function panePid(paneId) {
  if (!paneId) return { error: '没有 pane id' };
  const { json, error } = run(['pane', 'process-info', '--pane', paneId]);
  return mapPanePid(json, error);
}

/** Non-blocking variant of {@link panePid} for the supervisor loop. */
export async function panePidAsync(paneId) {
  if (!paneId) return { error: '没有 pane id' };
  const { json, error } = await runAsync(['pane', 'process-info', '--pane', paneId]);
  return mapPanePid(json, error);
}

/** Terminal tail, used only when no transcript can be found. */
export function readPane(paneId, lines = 60) {
  if (!paneId) return { error: '没有 pane id' };
  const res = spawnSync(
    herdrBin(),
    ['pane', 'read', paneId, '--source', 'recent-unwrapped', '--lines', String(lines)],
    { encoding: 'utf8', timeout: 20_000, env: herdrEnv() },
  );
  if (res.error) return { error: res.error.message };
  if (res.status !== 0) return { error: (res.stderr || '').trim().slice(-300) || `exit ${res.status}` };
  return { text: (res.stdout ?? '').trim() };
}

/** Non-blocking variant of {@link readPane}. */
export function readPaneAsync(paneId, lines = 60) {
  if (!paneId) return Promise.resolve({ error: '没有 pane id' });
  return new Promise((resolve) => {
    execFile(
      herdrBin(),
      ['pane', 'read', paneId, '--source', 'recent-unwrapped', '--lines', String(lines)],
      { encoding: 'utf8', timeout: 20_000, maxBuffer: 4 * 1024 * 1024, env: herdrEnv() },
      (err, stdout, stderr) => {
        if (err) {
          resolve({ error: (stderr || err.message || '').trim().slice(-300) });
        } else {
          resolve({ text: (stdout ?? '').trim() });
        }
      },
    );
  });
}
