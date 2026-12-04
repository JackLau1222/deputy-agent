import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { config } from '../config.js';
import { log } from '../log.js';
import { store } from '../store.js';
import { runAgent } from '../agent-loop.js';
import { checkPolicy } from './policy.js';

const REPO = config.root;

function git(args, { timeout = 60_000 } = {}) {
  const res = spawnSync('git', args, { cwd: REPO, encoding: 'utf8', timeout });
  return {
    ok: res.status === 0,
    code: res.status ?? -1,
    out: (res.stdout ?? '').trim(),
    err: (res.stderr ?? '').trim(),
  };
}

export function headCommit() {
  const r = git(['rev-parse', '--short', 'HEAD']);
  return r.ok ? r.out : 'unknown';
}

function workingTreeDirty() {
  const r = git(['status', '--porcelain']);
  return r.out.length > 0;
}

function parsePorcelain(out) {
  return out
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const rest = line.slice(2).trim();
      const arrow = rest.indexOf(' -> ');
      return arrow === -1 ? rest : rest.slice(arrow + 4);
    });
}

/** Undo everything the edit did, keeping the patch for later inspection. */
function restoreWorkingTree(savedPatch) {
  git(['reset', '-q']);
  git(['checkout', '--', '.']);
  git(['clean', '-fd', ...config.selfedit.allowPaths]);
  log.warn(`已还原工作区${savedPatch ? `（补丁：${savedPatch}）` : ''}`);
}

function runVerify() {
  const started = Date.now();
  const res = spawnSync('npm', ['run', 'verify'], {
    cwd: REPO,
    encoding: 'utf8',
    timeout: config.selfedit.verifyTimeoutMs,
  });
  const combined = `${res.stdout ?? ''}\n${res.stderr ?? ''}`.trim();
  const tail = combined.split('\n').slice(-40).join('\n');
  return {
    ok: res.status === 0 && !res.error,
    timedOut: Boolean(res.error && res.error.code === 'ETIMEDOUT'),
    elapsedMs: Date.now() - started,
    tail,
  };
}

function editPrompt(request) {
  return `你要修改 deputy-agent 这个项目自己的源码。项目根目录：${REPO}

用户需求：
${request}

硬性规则：
1. 只允许改这些目录下的文件：${config.selfedit.allowPaths.join('、')}
2. 绝对不要改：${config.selfedit.denyPaths.join('、')}，也不要改 systemd unit、env 文件、.git 里的任何东西
3. 不要执行 git commit / git checkout / git reset，也不要重启任何服务——提交和重启由外部流程负责
4. 改动要小而聚焦，总数不超过 ${config.selfedit.maxLines} 行、${config.selfedit.maxFiles} 个文件
5. 如果改动涉及新行为，必须在 docs/REQUIREMENTS.md 加一条 REQ 并在 tests/ 补对应测试（测试名前缀 [REQ-xxx]），否则 npm run verify 会失败
6. 改完自己跑一次 \`npm run verify\` 确认通过；不通过就继续修，直到通过或确认做不到

最后用一两句话说明：改了哪些文件、为什么这么改。做不到就直接说做不到，不要硬凑。`;
}

/**
 * One full self-edit attempt: edit → policy → verify → commit → await confirm.
 * Never restarts anything; that is the updater's job.
 */
export async function startSelfEdit({ request, ctx }) {
  const rules = config.selfedit;

  if (workingTreeDirty()) {
    return { ok: false, reason: '工作区不干净，先提交或还原再自改' };
  }

  const recent = store.countSelfeditSince(Date.now() - 3_600_000);
  const precheck = checkPolicy({ files: ['src/x.js'], addedLines: 0, removedLines: 0, recentEdits: recent });
  if (!precheck.ok) return { ok: false, reason: precheck.reason };

  const headBefore = headCommit();
  const id = store.createSelfedit({ request, status: 'editing', headBefore });
  log.info(`自改 #${id} 开始（HEAD ${headBefore}）`);

  let summary = '';
  try {
    const out = await runAgent({
      agentName: 'code',
      task: editPrompt(request),
      ctx: { ...ctx, depth: 1 },
      history: [],
    });
    summary = out.text?.trim() ?? '';
  } catch (err) {
    restoreWorkingTree(null);
    store.updateSelfedit(id, { status: 'failed', verifyTail: String(err?.message ?? err) });
    return { ok: false, id, reason: `改代码阶段失败：${err?.message ?? err}` };
  }

  // Stage only the allowed trees so the diff includes new files.
  git(['add', '-A', '--', ...config.selfedit.allowPaths]);
  const statusOut = git(['status', '--porcelain']).out;
  const changedFiles = parsePorcelain(statusOut);

  const numstat = git(['diff', '--cached', '--numstat']).out;
  let addedLines = 0;
  let removedLines = 0;
  for (const line of numstat.split('\n').filter(Boolean)) {
    const [a, d] = line.split('\t');
    addedLines += Number(a) || 0;
    removedLines += Number(d) || 0;
  }

  const verdict = checkPolicy({
    files: changedFiles,
    addedLines,
    removedLines,
    recentEdits: recent,
  });

  if (!verdict.ok) {
    const patch = savePatch(id);
    restoreWorkingTree(patch);
    store.updateSelfedit(id, { status: 'rejected', verifyTail: verdict.reason, diffStat: `${changedFiles.length} 文件` });
    return { ok: false, id, reason: verdict.reason, summary };
  }

  const verify = runVerify();
  if (!verify.ok) {
    const patch = savePatch(id);
    restoreWorkingTree(patch);
    store.updateSelfedit(id, {
      status: 'verify_failed',
      verifyOk: 0,
      verifyTail: verify.tail,
      diffStat: `+${addedLines} −${removedLines} / ${changedFiles.length} 文件`,
    });
    return { ok: false, id, reason: `verify 未通过（${verify.elapsedMs}ms）`, verifyTail: verify.tail, summary };
  }

  const message = `self-edit #${id}: ${request.split('\n')[0].slice(0, 60)}`;
  const commit = git(['commit', '-q', '-m', message]);
  if (!commit.ok) {
    const patch = savePatch(id);
    restoreWorkingTree(patch);
    store.updateSelfedit(id, { status: 'failed', verifyTail: commit.err.slice(0, 800) });
    return { ok: false, id, reason: `提交失败：${commit.err.slice(0, 300)}`, summary };
  }

  const headAfter = headCommit();
  const diffStat = `+${addedLines} −${removedLines} / ${changedFiles.length} 文件 · ${verify.elapsedMs}ms`;
  store.updateSelfedit(id, { status: 'awaiting_confirm', headAfter, verifyOk: 1, verifyTail: verify.tail, diffStat });

  return {
    ok: true,
    id,
    headBefore,
    headAfter,
    files: changedFiles,
    diffStat,
    summary,
    verifyTail: verify.tail,
  };
}

function savePatch(id) {
  try {
    const dir = path.join(config.dataDir, 'selfedit');
    spawnSync('mkdir', ['-p', dir]);
    const file = path.join(dir, `${id}-${Date.now()}.patch`);
    const r = git(['diff', '--cached', '--binary']);
    spawnSync('bash', ['-c', `cat > ${JSON.stringify(file)}`], { input: r.out });
    return file;
  } catch {
    return null;
  }
}

/** Launch the detached updater that restarts the service and checks health. */
export function confirmSelfEdit(id) {
  const rec = store.getSelfedit(id);
  if (!rec) return { ok: false, reason: `没有 #${id} 记录` };
  if (rec.status !== 'awaiting_confirm') return { ok: false, reason: `#${id} 当前状态是 ${rec.status}` };

  store.updateSelfedit(id, {
    status: 'applying',
    headAfter: rec.head_after,
    verifyOk: rec.verify_ok,
    verifyTail: rec.verify_tail,
    diffStat: rec.diff_stat,
  });

  const script = path.join(REPO, 'scripts', 'apply-update.mjs');
  const unit = `deputy-update-${id}-${Date.now()}`;
  const viaSystemd = spawnSync(
    'systemd-run',
    ['--user', '--collect', `--unit=${unit}`, '--working-directory', REPO, process.execPath, script, String(id)],
    { encoding: 'utf8', timeout: 10_000 },
  );

  if (viaSystemd.status === 0) {
    log.info(`自改 #${id}：updater 已由 systemd-run 拉起（${unit}）`);
    return { ok: true, id, unit };
  }

  // Fallback: detach ourselves so the updater survives the restart.
  log.warn(`systemd-run 失败（${viaSystemd.stderr?.trim().slice(0, 120)}），改用 detached 进程`);
  const child = spawn(process.execPath, [script, String(id)], {
    cwd: REPO,
    detached: true,
    stdio: 'ignore',
    env: process.env,
  });
  child.unref();
  return { ok: true, id, unit: `detached-${child.pid}` };
}
