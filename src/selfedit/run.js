import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { log } from '../log.js';
import { store } from '../store.js';
import { runAgent } from '../agent-loop.js';
import { runGrouped } from '../proc.js';
import { checkPolicy } from './policy.js';

const REPO = config.root;

function git(args, { repo = REPO, timeout = 60_000 } = {}) {
  const res = spawnSync('git', args, { cwd: repo, encoding: 'utf8', timeout, maxBuffer: 64 * 1024 * 1024 });
  return {
    ok: res.status === 0,
    code: res.status ?? -1,
    out: (res.stdout ?? '').trim(),
    raw: res.stdout ?? '',
    err: res.error?.message ?? (res.stderr ?? '').trim(),
  };
}

function requireGit(args, opts) {
  const result = git(args, opts);
  if (!result.ok) throw new Error(`git ${args[0]} 失败：${result.err || result.code}`);
  return result.raw;
}

function stageAllowedPaths() {
  const allowed = config.selfedit.allowPaths;
  if (!allowed.length) return;
  const tracked = requireGit(['ls-files', '-z', '--', ...allowed]).split('\0').filter(Boolean);
  const paths = allowed.filter((p) => {
    const prefix = p.replace(/\/+$/, '');
    return fs.existsSync(path.join(REPO, p)) ||
      tracked.some((file) => file === prefix || file.startsWith(`${prefix}/`));
  });
  if (paths.length) requireGit(['add', '-A', '--', ...paths]);
}

export function headCommit() {
  const r = git(['rev-parse', '--short', 'HEAD']);
  return r.ok ? r.out : 'unknown';
}

function workingTreeDirty() {
  return requireGit(['status', '--porcelain']).length > 0;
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

/** Restore tracked files, remove allowed scratch files, and preserve other additions. */
export function restoreWorkingTree(options = {}) {
  const {
    repo = REPO, id = 'unknown', savedPatch = null,
    allowPaths = config.selfedit.allowPaths, dataDir = config.dataDir,
  } = typeof options === 'string' ? { savedPatch: options } : (options ?? {});

  requireGit(['reset', '-q'], { repo });
  requireGit(['checkout', '--', '.'], { repo });
  if (allowPaths.length) requireGit(['clean', '-fd', '--', ...allowPaths], { repo });
  const quarantine = path.resolve(dataDir, 'selfedit', `${id}-untracked`);
  const patchPath = savedPatch ? path.resolve(repo, savedPatch) : null;
  const quarantined = [];
  for (const relPath of requireGit(['ls-files', '--others', '--exclude-standard', '-z'], { repo }).split('\0').filter(Boolean)) {
    const source = path.resolve(repo, relPath);
    if (source === patchPath || source === quarantine || source.startsWith(`${quarantine}${path.sep}`)) continue;
    const destination = path.join(quarantine, relPath);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    let target = destination;
    for (let suffix = 1; fs.lstatSync(target, { throwIfNoEntry: false }); suffix++) {
      target = `${destination}.${suffix}`;
    }
    try {
      fs.renameSync(source, target);
    } catch (err) {
      if (err.code !== 'EXDEV') throw err;
      fs.cpSync(source, target, { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false });
      fs.rmSync(source, { recursive: true });
    }
    quarantined.push(relPath);
  }
  log.warn(`已还原工作区${savedPatch ? `（补丁：${savedPatch}）` : ''}`);
  return { quarantined };
}

async function runVerifyAsync() {
  const started = Date.now();
  const r = await runGrouped('npm', ['run', 'verify'], { cwd: REPO, timeoutMs: config.selfedit.verifyTimeoutMs });
  const combined = [r.stdout, r.stderr, r.error?.message].filter(Boolean).join('\n').trim();
  return {
    ok: r.code === 0 && !r.timedOut && !r.error,
    timedOut: r.timedOut,
    elapsedMs: Date.now() - started,
    tail: combined.split('\n').slice(-40).join('\n'),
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
  function fail({ status, reason, verifyTail = reason, verifyOk = null, diffStat = null }) {
    let quarantined = [];
    try {
      const savedPatch = savePatch(id);
      ({ quarantined } = restoreWorkingTree({ id, savedPatch }));
    } catch (err) {
      reason += `；保存补丁或还原工作区失败：${err?.message ?? err}`;
      log.error(`自改 #${id} 还原失败：`, err?.stack ?? err);
    }
    store.updateSelfedit(id, { status, verifyTail, verifyOk, diffStat });
    return { ok: false, id, reason, verifyTail, summary, quarantined };
  }

  try {
    const out = await runAgent({
      agentName: 'code',
      task: editPrompt(request),
      ctx: { ...ctx, depth: 1, workspace: REPO, bypassApproval: ['write_file', 'bash'] },
      history: [],
    });
    summary = out.text?.trim() ?? '';
  } catch (err) {
    return fail({ status: 'failed', reason: `改代码阶段失败：${err?.message ?? err}` });
  }

  // Stage only the allowed trees so the diff includes new files.
  let statusOut;
  let numstat;
  try {
    stageAllowedPaths();
    statusOut = requireGit(['status', '--porcelain']);
    numstat = requireGit(['diff', '--cached', '--numstat']);
  } catch (err) {
    return fail({ status: 'failed', reason: `检查改动失败：${err?.message ?? err}` });
  }
  const changedFiles = parsePorcelain(statusOut);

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
    return fail({ status: 'rejected', reason: verdict.reason, diffStat: `${changedFiles.length} 文件` });
  }

  const verify = await runVerifyAsync();
  if (!verify.ok) {
    return fail({
      status: 'verify_failed',
      reason: `verify ${verify.timedOut ? '超时' : '未通过'}（${verify.elapsedMs}ms）`,
      verifyOk: 0,
      verifyTail: verify.tail,
      diffStat: `+${addedLines} −${removedLines} / ${changedFiles.length} 文件`,
    });
  }

  const message = `self-edit #${id}: ${request.split('\n')[0].slice(0, 60)}`;
  const commit = git(['commit', '-q', '-m', message]);
  if (!commit.ok) {
    return fail({ status: 'failed', reason: `提交失败：${commit.err.slice(0, 300)}`, verifyTail: commit.err.slice(0, 800) });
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
  stageAllowedPaths();
  const patch = requireGit(['diff', 'HEAD', '--binary']);
  const dir = path.join(config.dataDir, 'selfedit');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}-${Date.now()}.patch`);
  fs.writeFileSync(file, patch, 'utf8');
  return file;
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
  if (process.platform !== 'darwin') {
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
  }
  const child = spawn(process.execPath, [script, String(id)], {
    cwd: REPO,
    detached: true,
    stdio: 'ignore',
    env: process.env,
  });
  child.unref();
  return { ok: true, id, unit: `detached-${child.pid}` };
}
