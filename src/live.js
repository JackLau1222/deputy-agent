import { listAllSessions } from './sessions.js';
import { injectPrompt } from './dsh.js';
import { foregroundAgent, listAgentsAsync, panePidAsync, promptAgentAsync, writableSessionId } from './herdr.js';

export function agentKind(label) {
  const kind = String(label || '').toLowerCase();
  return kind === 'dsh-tui' ? 'dsh' : kind;
}

// argv identifies a pinned Claude or resumed Codex independently of the
// newest transcript in the directory. Never treat a literal task as flags.
function processSessionId(kind, argv) {
  if (!Array.isArray(argv)) return null;
  const args = argv.slice(1, argv.includes('--') ? argv.indexOf('--') : undefined);
  // Both CLIs also accept display names for resume, not just session IDs.
  const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
  if (kind === 'codex') return args[0] === 'resume' && uuid.test(args[1]) ? args[1] : null;
  if (kind !== 'claude' || args.includes('--fork-session')) return null;
  const index = args.findIndex(a => ['--session-id', '--resume', '-r'].includes(a));
  if (index === -1) return null;
  const format = args[index] === '--session-id' ? /^[\w][\w.-]*$/ : uuid;
  return format.test(args[index + 1] || '') ? args[index + 1] : null;
}

/** Merge only foreground identities. cwd, title and name are display metadata. */
export async function discoverLive({
  listSessions = listAllSessions, listAgents = listAgentsAsync, panePid = panePidAsync,
  fileId = writableSessionId,
} = {}) {
  const [{ agents, error }, sessions] = await Promise.all([
    Promise.resolve().then(listAgents).catch(err => ({ error: err.message })),
    Promise.resolve().then(listSessions),
  ]);
  if (error) return { sessions, error };
  const panes = await Promise.all(agents.map(async a => {
    let info;
    try { info = await panePid(a.paneId); } catch { info = null; }
    const kind = agentKind(a.agent);
    const pid = info?.error ? null : info?.pid ?? null;
    const cli = kind === 'claude' || kind === 'codex';
    const registered = kind === 'grok' || kind === 'dsh';
    const pinned = processSessionId(kind, info?.argv);
    let nativeId = a.nativeId || pinned || null;
    if (cli && !nativeId && !a.identityError && pid) nativeId = await fileId(kind, pid);
    const processKind = foregroundAgent(info);
    const verified = !a.identityError && (!info?.terminalId || info.terminalId === a.terminalId) &&
      (!pinned || pinned === nativeId) && (!processKind || processKind === kind);
    const standalone = kind && !registered && nativeId && processKind === kind && !sessions.some(s => s.pid === pid);
    return { pane: { ...a, kind, pid, nativeId }, verified, standalone, cli, registered };
  }));

  // A cwd guess cannot identify a Herdr task by PID, or reserve a hook ID
  // for some other process when listAllSessions has deduplicated the rows.
  const merged = sessions.map(s => {
    if (!['claude', 'codex'].includes(s.kind) || !panes.some(({ pane }) =>
      pane.pid === s.pid || (pane.kind === s.kind && pane.nativeId === s.sessionId))) return s;
    const { transcriptFile, ...process } = s;
    return { ...process, sessionId: `${s.kind}-pid-${s.pid}`, synthetic: true };
  });
  for (const { pane, verified, standalone, cli, registered } of panes) {
    const { kind, pid, nativeId, paneId, terminalId } = pane;
    const matches = sessions.filter(s => s.kind === kind && s.pid === pid &&
      (cli || !nativeId || s.sessionId === nativeId));
    const unique = panes.filter(({ pane: p }) => p.paneId === paneId || p.pid === pid ||
      p.terminalId === terminalId || (nativeId && p.kind === kind && p.nativeId === nativeId)).length === 1;
    if (paneId && terminalId && verified && unique && Number.isSafeInteger(pid) && pid > 0 &&
        (standalone || (matches.length === 1 && (nativeId || (registered && !matches[0].synthetic))))) {
      const [session] = matches;
      const resolved = { ...session, ...pane, cwd: session?.cwd || pane.cwd,
        sessionId: nativeId || session.sessionId, synthetic: false };
      if (cli && session?.sessionId !== nativeId) delete resolved.transcriptFile;
      if (session) merged[sessions.indexOf(session)] = resolved;
      else merged.push(resolved);
    } else {
      merged.push({ ...pane, sessionId: `herdr:${paneId}`, synthetic: true });
    }
  }
  return { sessions: merged };
}

const failed = error => ({ ok: false, error });
const submitting = new Set();

/** A single submission, with no retry or fallback if the write is uncertain. */
export async function sendLive(session, text, {
  submit = true, discover = discoverLive, prompt = promptAgentAsync, inject = injectPrompt,
} = {}) {
  if (!session?.sessionId || session.synthetic || !Number.isSafeInteger(session.pid) || session.pid <= 0) {
    return failed('无法确认原会话身份，未发送');
  }
  if (typeof text !== 'string' || !text.trim()) return failed('缺少指令');
  const dsh = session.kind === 'dsh';
  if (!dsh && !submit) return failed('Herdr 不支持仅填入草稿，未发送');
  if (!dsh && !session.paneId) return failed('原会话不在 Herdr 中，未发送');
  const key = session.paneId || `dsh:${session.sessionId}`;
  if (submitting.has(key)) return { ...failed('原窗口正在投递其他指令，未发送'), busy: true };
  submitting.add(key);
  try {
    const { sessions, error } = await discover();
    if (error && session.paneId) return failed(`Herdr 连接失败，未发送：${error}`);
    const matches = sessions.filter(s => s.kind === session.kind && s.sessionId === session.sessionId);
    const [fresh] = matches;
    if (matches.length !== 1 || fresh.synthetic || fresh.pid !== session.pid ||
        fresh.paneId !== session.paneId || fresh.terminalId !== session.terminalId ||
        (!session.paneId && sessions.some(s => s.paneId && s.pid === session.pid)) ||
        (session.nativeId && fresh.nativeId !== session.nativeId) ||
        (session.paneId && (!fresh.terminalId || agentKind(fresh.agent) !== session.kind))) {
      return failed('原窗口或会话身份已变化，未发送');
    }
    if ((fresh.paneId || fresh.status) && !['idle', 'done'].includes(fresh.status)) {
      return { ...failed(`原窗口未就绪（${fresh.status || 'unknown'}），未发送`), busy: true };
    }
    const result = dsh
      ? await inject(fresh.sessionId, text, { submit })
      : await prompt(fresh.paneId, text);
    if (result?.ok) return { ok: true, mode: 'inject' };
    return { ...failed(result?.error || '未确认投递，请核对原窗口'), uncertain: result?.uncertain === true };
  } catch (err) {
    return { ...failed(`无法确认投递，请核对原窗口：${err.message}`), uncertain: true };
  } finally {
    submitting.delete(key);
  }
}
