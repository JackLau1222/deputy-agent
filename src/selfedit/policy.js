import { config } from '../config.js';

/**
 * What a self-edit is allowed to touch.
 *
 * Deliberately pure: the rules that decide whether the bot may rewrite itself
 * are the last thing that should depend on git, sqlite or a running service,
 * so they can be exhaustively unit tested.
 */

/** Normalise a repo-relative path and strip a leading `./`. */
export function normalizePath(file) {
  return String(file ?? '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .trim();
}

/**
 * @param {string} file repo-relative path
 * @returns {{allowed: boolean, reason?: string}}
 */
export function isPathAllowed(file, rules = config.selfedit) {
  const p = normalizePath(file);
  if (!p) return { allowed: false, reason: '空路径' };

  if (p.startsWith('/') || p.includes('../')) {
    return { allowed: false, reason: `越界路径：${p}` };
  }
  if (rules.denyPaths.some((d) => p === d || p.startsWith(`${d}/`))) {
    return { allowed: false, reason: `禁止修改：${p}` };
  }
  if (!rules.allowPaths.some((a) => p.startsWith(a))) {
    return { allowed: false, reason: `不在允许目录内：${p}` };
  }
  return { allowed: true };
}

/**
 * Filter a `git status --porcelain` style file list into accepted/rejected.
 * @param {string[]} files
 */
export function classifyChanges(files, rules = config.selfedit) {
  const allowed = [];
  const denied = [];
  for (const f of files) {
    const verdict = isPathAllowed(f, rules);
    if (verdict.allowed) allowed.push(normalizePath(f));
    else denied.push({ file: normalizePath(f), reason: verdict.reason });
  }
  return { allowed, denied };
}

/**
 * Decide whether a proposed change set is acceptable.
 *
 * @param {object} input
 * @param {string[]} input.files        changed repo-relative paths
 * @param {number}   input.addedLines
 * @param {number}   input.removedLines
 * @param {number}   input.recentEdits  self-edit attempts in the last hour
 */
export function checkPolicy({ files, addedLines = 0, removedLines = 0, recentEdits = 0 }, rules = config.selfedit) {
  const { allowed, denied } = classifyChanges(files, rules);

  if (!files.length) return { ok: false, reason: '没有任何改动' };
  if (denied.length) {
    return {
      ok: false,
      reason: `改到了不允许的位置：\n${denied.map((d) => `· ${d.reason}`).join('\n')}`,
      denied,
    };
  }
  if (allowed.length > rules.maxFiles) {
    return { ok: false, reason: `改动文件过多：${allowed.length} 个（上限 ${rules.maxFiles}）` };
  }
  const lines = addedLines + removedLines;
  if (lines > rules.maxLines) {
    return { ok: false, reason: `改动行数过多：${lines} 行（上限 ${rules.maxLines}）` };
  }
  if (recentEdits >= rules.maxPerHour) {
    return { ok: false, reason: `一小时内已经自改 ${recentEdits} 次（上限 ${rules.maxPerHour}）` };
  }
  return { ok: true, files: allowed };
}

/**
 * Should the updater keep the new version or roll back?
 * Split out so the timing rule is testable without restarting anything.
 */
export function decideAfterHealth({ healthy, elapsedMs, timeoutMs }) {
  if (healthy) return 'keep';
  if (elapsedMs >= timeoutMs) return 'rollback';
  return 'wait';
}
