import { spawnSync } from 'node:child_process';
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

function run(args, { timeout = 20_000 } = {}) {
  const res = spawnSync(herdrBin(), args, {
    encoding: 'utf8',
    timeout,
    env: {
      ...process.env,
      PATH: `${path.join(HOME, '.local/bin')}:${process.env.PATH ?? ''}`,
    },
  });
  if (res.error) return { error: res.error.message };
  if (res.status !== 0) {
    return { error: (res.stderr || res.stdout || '').trim().slice(-400) || `herdr exit ${res.status}` };
  }
  try {
    return { json: JSON.parse(res.stdout) };
  } catch {
    return { error: 'herdr 返回了非 JSON 输出' };
  }
}

/**
 * All agents herdr knows about, flattened.
 *
 * `completion_seq` increments every time an agent finishes a prompt — that is
 * the "this round is over" signal the transcript alone cannot give us when a
 * task has not written a turn boundary yet.
 */
export function listAgents() {
  const { json, error } = run(['agent', 'list']);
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

/**
 * The pid of the program running in a pane.
 *
 * This is the only reliable pane → dsh session link: `servers.json` is keyed
 * by pid, and the pane's foreground process *is* that pid.
 */
export function panePid(paneId) {
  if (!paneId) return { error: '没有 pane id' };
  const { json, error } = run(['pane', 'process-info', '--pane', paneId]);
  if (error) return { error };
  const procs = json?.result?.process_info?.foreground_processes ?? [];
  for (const proc of procs) {
    const pid = Number(proc?.pid);
    if (Number.isInteger(pid) && pid > 0) return { pid, argv: proc.argv ?? [] };
  }
  return { error: '这个 pane 里没有前台进程' };
}

/** Terminal tail, used only when no transcript can be found. */
export function readPane(paneId, lines = 60) {
  if (!paneId) return { error: '没有 pane id' };
  const res = spawnSync(
    herdrBin(),
    ['pane', 'read', paneId, '--source', 'recent-unwrapped', '--lines', String(lines)],
    {
      encoding: 'utf8',
      timeout: 20_000,
      env: {
        ...process.env,
        PATH: `${path.join(HOME, '.local/bin')}:${process.env.PATH ?? ''}`,
      },
    },
  );
  if (res.error) return { error: res.error.message };
  if (res.status !== 0) return { error: (res.stderr || '').trim().slice(-300) || `exit ${res.status}` };
  return { text: (res.stdout ?? '').trim() };
}
