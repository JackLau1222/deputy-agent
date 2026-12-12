// Only notifications in this chat count as context. An active session alone
// is not evidence that an unaddressed instruction belongs to that session.
const CONTEXT_MS = 30 * 60_000;

function isOffline(session) {
  return session.offline || session.status === 'offline';
}

function clarify(candidates) {
  const labels = candidates.slice(0, 6).map(s => {
    const ref = s.taskId != null ? `#${s.taskId}` : s.sessionId;
    return [s.name || s.kind, ref, isOffline(s) ? '（离线）' : ''].filter(Boolean).join(' ');
  });
  const choices = labels.length ? `候选：${labels.join('、')}。\n` : '';
  return {
    action: 'clarify',
    message: `请确认要操作哪个在线会话？${choices}请用 /send <任务号或会话ID> <指令> 下发，或用 /status <任务号或会话ID> 查看进度。`,
  };
}

function matches(session, ref) {
  if (/^#\d+$/.test(ref)) return ref === `#${session.taskId}`;
  const directory = session.cwd?.split('/').filter(Boolean).at(-1);
  return [session.name, session.sessionId, session.kind, directory]
    .some(value => value && value.toLowerCase() === ref);
}

function normalizeTarget(target) {
  return target.trim().toLowerCase().replace(/[:：,，]$/, '').trim()
    .replace(/^the\s+/, '').replace(/(?:\s+agent|助手|代理)$/, '').trim();
}

// Anchored queries only: "check status and rerun tests" is an instruction.
function progressTarget(text) {
  const query = text.replace(/[?？。!！]+$/, '').trim();
  const en = query.match(/^(?:(?:what(?:'s| is)|show me|get|check)\s+)?(?:the\s+)?(?:status|progress)(?:\s+(?:of|on|for)\s+(.+))?$/i)
    || query.match(/^how(?:'s| is)\s+(.+?)\s+(?:doing|going|progressing)$/i)
    || query.match(/^(.+?)(?:'s)?\s+(?:status|progress)$/i);
  if (en) return en[1] || '';
  const zh = query.match(/^(?:看看|看一下|查一下|查询|查看|汇报一下)?(.*?)(?:进度|进展|状态)(?:如何|怎么样|怎样|到哪|咋样)?了?$/)
    || query.match(/^(.*?)(?:进行到哪|做到哪|完成了吗|做完了吗|处理得怎么样|怎么样了)了?$/);
  return zh?.[1].trim().replace(/(?:当前|现在|最新)$/, '').trim().replace(/的$/, '');
}

function isFollowUp(request) {
  const text = request.replace(/^(?:可以|好的?|行|没问题|看起来不错|looks good|ok(?:ay)?|yes)[\s，,.。!！]+/i, '');
  return /^continue(?:[.!]?$| (?:working|testing|running|with that)\b)/i.test(text)
    || /^(?:implement|apply|try|go with|use) (?:that|it|(?:the )?(?:first|second|third|last|proposed) (?:option|solution|approach|fix))\b/i.test(text)
    || /^(?:按|照|就用|采用|试试)(?:这个|刚才的|上述|你说的|第?[一二三四\d]+个?方案)/.test(text)
    || /^(?:keep going|go ahead|run (?:it|them|the tests)|try again|add more tests|also (?:check|test|run|add)|check .+ as well)\b/i.test(text)
    || /^(?:继续|接着)(?:吧?[。！]?$|处理|执行|运行|做|跑|测|检查|修复|开发|分析)/.test(text)
    || /^(?:再(?:跑|试|查|看|检查|加|补|测)|也(?:检查|看看|跑)|补充测试|先跑一段时间)/.test(text);
}

function isNewTask(text) {
  return /^(?:start|spawn|create|launch) (?:a |an )?(?:new |another )?(?:task|agent|session)\b/i.test(text)
    || /^(?:build|implement|create|develop|write|design) (?:a |an |new )/i.test(text)
    || /^(?:新建|创建|开启|启动|安排)(?:一?个)?新?(?:任务|会话|代理|agent)/i.test(text)
    || /^(?:写|做|实现|开发|搭建|设计)(?:一?个|一套|一份|一款)/.test(text);
}

function isList(text) {
  const query = text.replace(/[?？。]$/, '');
  return /^(?:list|show)(?: me)?(?: all)?(?: running| active)? (?:agents|sessions|tasks)$/i.test(query)
    || /^(?:列出|查看|看看|有哪些|显示)?(?:所有|全部|当前|现在)?(?:正在运行的|运行中)?(?:会话|代理|任务|agents?)(?:列表|的进度|的状态|有哪些)?$/i.test(query);
}

/** Pure routing decision. Commands and quoted replies take precedence upstream. */
export function inferIntent(text, { sessions = [], recent = [], now = Date.now() } = {}) {
  const input = text.trim();
  if (!input || input.startsWith('/')) return { action: 'chat' };

  function route(target, instruction) {
    const ref = normalizeTarget(target);
    if (target && !ref) return clarify(sessions);
    let candidates;
    if (!ref || /^(?:it|that|那个|它|刚才的)$/.test(ref)) {
      if (instruction && /#\d+/.test(instruction)) return clarify(sessions);
      const ids = new Set(recent.filter(r => r.ts <= now && now - r.ts <= CONTEXT_MS).map(r => r.sessionId));
      // Even a recent notification whose session disappeared creates ambiguity.
      if (ids.size !== 1 || ids.has(undefined)) return clarify(sessions);
      candidates = sessions.filter(s => ids.has(s.sessionId));
      if (instruction && sessions.some(s => !ids.has(s.sessionId) && s.name && instruction.toLowerCase().includes(s.name.toLowerCase()))) {
        return clarify(sessions);
      }
    } else {
      candidates = sessions.filter(s => matches(s, ref));
    }
    const [session] = candidates;
    if (candidates.length !== 1 || !session.sessionId || isOffline(session)) {
      return clarify(candidates.length ? candidates : sessions);
    }
    return instruction ? { action: 'send', session, instruction } : { action: 'status', session };
  }

  const request = input.replace(/^(?:please\s+|请(?:帮我)?|帮我)\s*/i, '');
  if (isList(request)) return { action: 'list' };

  const tell = request.match(/^(?:tell|ask|get)\s+(?!me\b)(.+?)\s+to\s+(.+)$/is);
  if (tell) return route(tell[1], tell[2].trim());

  const delegate = request.match(/^(?:让|叫|通知|告诉)(?!我们|我|你)\s*(.+)$/s);
  const status = delegate ? undefined : progressTarget(request);
  if (status !== undefined) return route(status);

  const task = request.match(/^(?:任务\s*)?(#\d+)(?=$|[\s:：,，、]|\p{Script=Han})[\s:：,，、]*(.*)$/su);
  if (task) {
    if (/^(?:and|or|和|或)?\s*#\d+/i.test(task[2])) return clarify(sessions);
    return route(task[1], task[2]);
  }

  const body = delegate ? delegate[1] : request;
  // Require a verb boundary for undelimited Chinese names. Never select a
  // session just because its name occurs somewhere inside a sentence.
  const direct = body.match(/^([^,，:：\n]{1,100}?)[\s,，:：]*((?:继续|接着|处理|先跑|再跑|再看|检查|测试|修复|分析|更新|运行|暂停|停止|补充|添加).*)$/s)
    || body.match(/^([^,，:：\n]{1,100}?)[\s,，:：]+((?:continue|check|run|fix|add|update|review|test|stop|resume)\b.*)$/is);
  if (direct && (delegate || /[:：]/.test(body) || sessions.some(s => matches(s, normalizeTarget(direct[1]))))) {
    return route(direct[1], direct[2]);
  }
  const addressed = body.match(/^([^,，:：\n]{1,100}?)[:：]\s*(.+)$/s);
  if (addressed && (delegate || sessions.some(s => matches(s, normalizeTarget(addressed[1]))))) {
    return route(addressed[1], addressed[2]);
  }
  if (delegate) {
    if (/[,，]/.test(body)) return clarify(sessions);
    const parts = body.match(/^(\S+(?:\s+agent)?)\s+(.+)$/is);
    return parts ? route(parts[1], parts[2]) : clarify(sessions);
  }

  if (isFollowUp(request)) return route('', input);
  if (isNewTask(request)) {
    return { action: 'new', instruction: request, message: `要新建独立任务吗？请确认后发送 /new ${request}` };
  }
  return { action: 'chat' };
}
