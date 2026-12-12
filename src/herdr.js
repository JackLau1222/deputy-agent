import { execFile, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

/**
 * Thin bridge to the herdr CLI. Only promptAgentAsync writes to a live agent.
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
  const local = path.join(HOME, '.local/bin/herdr');
  return process.env.HERDR_BIN || (existsSync(local) ? local : 'herdr');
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
    const json = JSON.parse(stdout);
    if (json?.error) return { error: json.error.message || String(json.error) };
    return { json };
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

// Only recognize the native main-session paths supported by sessions.js.
// Never open a path supplied by a hook, or treat an arbitrary basename as an ID.
function transcriptId(kind, file) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || path.normalize(file) !== file) return null;
  const relative = path.relative(HOME, file);
  const id = kind === 'claude'
    ? /^\.claude\/projects\/[^/]+\/([^/]+)\.jsonl$/.exec(relative)?.[1]
    : kind === 'codex'
      ? /^\.codex\/sessions\/\d{4}\/\d\d\/\d\d\/rollout-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-(.+)\.jsonl$/.exec(relative)?.[1]
      : null;
  return /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id) ? id : null;
}

/** Optional evidence for unhooked CLIs: one writable main transcript on this PID. */
export async function writableSessionId(kind, pid, exec = promisify(execFile)) {
  if (!['claude', 'codex'].includes(kind) || !Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    const { stdout } = await exec('lsof', ['-nP', '-p', String(pid), '-Fpfan'], { timeout: 3000 });
    const ids = new Set();
    let owner, writable;
    for (const line of stdout.split('\n')) {
      if (line.startsWith('p')) owner = Number(line.slice(1));
      if (/^[pf]/.test(line)) writable = false;
      if (line.startsWith('a')) writable = line === 'aw' || line === 'au';
      if (owner === pid && writable && line.startsWith('n')) {
        const id = transcriptId(kind, line.slice(1));
        if (id) ids.add(id);
      }
    }
    return ids.size === 1 ? [...ids][0] : null;
  } catch { return null; }
}

/** AgentInfo and PaneInfo can both carry the official agent_session hook. */
export function nativeIdentity(agent, panes) {
  const rows = [agent];
  if (panes !== undefined) {
    const matches = panes.filter(p => p.pane_id === agent.pane_id || p.terminal_id === agent.terminal_id);
    const [pane] = matches;
    if (matches.length !== 1 || !agent.terminal_id || pane.pane_id !== agent.pane_id ||
        pane.terminal_id !== agent.terminal_id || pane.agent !== agent.agent) return { identityError: true };
    rows.push(pane);
  }
  const ids = new Set();
  for (const row of rows) {
    const ref = row.agent_session;
    if (ref?.session_id && ref.kind == null && ref.value == null && (!ref.agent || ref.agent === agent.agent)) {
      ids.add(ref.session_id);
    } else if (ref != null) {
      if (ref.agent !== agent.agent || !ref.source) return { identityError: true };
      const id = ref.kind === 'id' ? ref.value : ref.kind === 'path' ? transcriptId(ref.agent, ref.value) : null;
      if (!id) return { identityError: true };
      ids.add(id);
    }
    if (row.agent_session_id != null) ids.add(row.agent_session_id);
  }
  const [nativeId = null] = ids;
  if (ids.size > 1 || (nativeId !== null && (typeof nativeId !== 'string' || !/^[\w][\w.-]*$/.test(nativeId)))) {
    return { identityError: true };
  }
  // An idle agent snapshot must not mask a newer blocked or busy pane.
  const unavailable = rows.find(r => !['idle', 'done'].includes(r.agent_status));
  return { nativeId, status: unavailable ? unavailable.agent_status || 'unknown' : agent.agent_status };
}

export function mapAgents(json, error, panes) {
  if (error) return { error, agents: [] };
  const raw = json?.result?.agents;
  if (!Array.isArray(raw)) return { error: 'herdr 未返回 agent 列表', agents: [] };
  return {
    agents: raw.map((a) => ({
      paneId: a.pane_id,
      tabId: a.tab_id ?? null,
      terminalId: a.terminal_id ?? null,
      ...nativeIdentity(a, panes),
      name: a.agent_name || a.name || '',
      cwd: a.foreground_cwd || a.cwd || '',
      title: a.terminal_title_stripped ?? '',
      agent: a.agent ?? '',
      completionSeq: Number(a.completion_seq) || 0,
    })),
  };
}

export function mapPanePid(json, error, paneId) {
  if (error) return { error };
  const info = json?.result?.process_info;
  if (paneId && info?.pane_id !== paneId) return { error: '前台进程不属于指定 pane' };
  const procs = info?.foreground_processes ?? [];
  if (procs.length !== 1) return { error: '无法确定 pane 的唯一前台进程' };
  const pid = Number(procs[0]?.pid);
  if (!Number.isSafeInteger(pid) || pid <= 0) return { error: '这个 pane 里没有有效的前台进程' };
  return { pid, name: procs[0].name, argv0: procs[0].argv0, argv: procs[0].argv ?? [], terminalId: info.terminal_id ?? null };
}

/** Darwin truncates process names and may report a versioned binary instead of the CLI. */
export function foregroundAgent(info) {
  const executable = info?.argv?.[0] || info?.argv0 || info?.name;
  const name = typeof executable === 'string' ? path.basename(executable).toLowerCase() : '';
  return name === 'dsh-tui' ? 'dsh' : name;
}

function inventory(agents, panes) {
  const records = panes.json?.result?.panes;
  const error = agents.error || panes.error || (!Array.isArray(records) && 'herdr 未返回 pane 列表');
  return mapAgents(agents.json, error, records);
}

/** All agents herdr knows about, flattened (sync). */
export function listAgents() {
  return inventory(run(['agent', 'list']), run(['pane', 'list']));
}

/** Non-blocking variant of {@link listAgents} for the supervisor loop. */
export async function listAgentsAsync(runFn = runAsync) {
  const [agents, panes] = await Promise.all([runFn(['agent', 'list']), runFn(['pane', 'list'])]);
  return inventory(agents, panes);
}

/** The pid of the program running in a pane (sync). */
export function panePid(paneId) {
  if (!paneId) return { error: '没有 pane id' };
  const { json, error } = run(['pane', 'process-info', '--pane', paneId]);
  return mapPanePid(json, error, paneId);
}

/** Non-blocking variant of {@link panePid} for the supervisor loop. */
export async function panePidAsync(paneId) {
  if (!paneId) return { error: '没有 pane id' };
  const { json, error } = await runAsync(['pane', 'process-info', '--pane', paneId]);
  return mapPanePid(json, error, paneId);
}

/** Herdr 0.9.5 expects literal text as a single argument (no extra "--"). */
export async function promptAgentAsync(paneId, text, runFn = runAsync) {
  if (!paneId || typeof text !== 'string' || !text.trim() || /[\0\x1b]/.test(text)) {
    return { ok: false, error: '无效的 pane 或提示内容' };
  }
  try {
    const { json, error } = await runFn(['agent', 'prompt', paneId, text]);
    if (error || json?.error || json?.result?.type !== 'agent_prompted') {
      return { ok: false, uncertain: !json?.error, error: error || json?.error?.message || 'herdr 未确认投递，请核对原窗口' };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, uncertain: true, error: err.message };
  }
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
