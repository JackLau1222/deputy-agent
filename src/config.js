import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const HOME = os.homedir();
const ROOT = path.resolve(import.meta.dirname, '..');

/** Parse a KEY=VALUE / export KEY=VALUE env file, ignoring comments and blanks. */
export function parseEnvFile(text) {
  const out = {};
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let value = m[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out[m[1]] = value;
  }
  return out;
}

/**
 * Merge env files in priority order (later files win for keys not already set
 * in process.env). Reusing lark-mcp's env file keeps the app credentials in a
 * single place instead of duplicating a secret.
 */
function loadEnvChain() {
  const files = [
    path.join(ROOT, '.env'),
    path.join(HOME, '.config/deputy-agent/deputy-agent.env'),
    path.join(HOME, '.config/lark-mcp/lark-mcp.env'),
  ];
  for (const file of files) {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    for (const [key, value] of Object.entries(parseEnvFile(text))) {
      if (process.env[key] === undefined) process.env[key] = value;
    }
  }
}

/** dsh keeps the gateway key in its credential store; fall back to it. */
function readDshCredential(ref) {
  try {
    const text = fs.readFileSync(path.join(HOME, '.dsh/.credentials.yaml'), 'utf8');
    const re = new RegExp(`^\\s*${ref}\\s*:\\s*"?([^"\\n]+)"?\\s*$`, 'm');
    return re.exec(text)?.[1];
  } catch {
    return undefined;
  }
}

function csv(value) {
  return value ? value.split(',').map((s) => s.trim()).filter(Boolean) : [];
}

/** A non-negative finite number from env, or `fallback` when unset/invalid. */
function nonNegativeNumber(value, fallback) {
  if (value === undefined || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

loadEnvChain();

const DATA_DIR = path.join(ROOT, 'state');
fs.mkdirSync(DATA_DIR, { recursive: true });

export const CLI_BACKENDS = Object.freeze(['grok', 'claude', 'codex', 'custom']);
export const ALL_BACKENDS = Object.freeze(['llm', ...CLI_BACKENDS]);

function defaultCodexBin() {
  const bin = path.join(path.dirname(process.execPath), 'codex');
  return fs.existsSync(bin) ? bin : 'codex';
}

const cliAgents = {
  grok: {
    bin: process.env.GROK_BIN || path.join(HOME, '.local/bin/grok'),
    model: process.env.GROK_MODEL || '',
    permissionMode: process.env.GROK_PERMISSION_MODE || 'auto',
    maxTurns: nonNegativeNumber(process.env.GROK_MAX_TURNS, 0),
    timeoutMs: Number(process.env.GROK_TIMEOUT_MS || 300_000),
  },
  claude: {
    bin: process.env.CLAUDE_BIN || path.join(HOME, '.local/bin/claude'),
    model: process.env.CLAUDE_MODEL || '',
    permissionMode: process.env.CLAUDE_PERMISSION_MODE || 'acceptEdits',
    maxTurns: nonNegativeNumber(process.env.CLAUDE_MAX_TURNS, 0),
    timeoutMs: Number(process.env.CLAUDE_TIMEOUT_MS || 300_000),
  },
  codex: {
    bin: process.env.CODEX_BIN || defaultCodexBin(),
    model: process.env.CODEX_MODEL || '',
    sandbox: process.env.CODEX_SANDBOX || 'workspace-write',
    timeoutMs: Number(process.env.CODEX_TIMEOUT_MS || 300_000),
  },
  custom: {
    bin: process.env.AGENT_CUSTOM_BIN || '',
    argsJson: process.env.AGENT_CUSTOM_ARGS_JSON || '["{prompt}"]',
    model: process.env.AGENT_CUSTOM_MODEL || '',
    timeoutMs: Number(process.env.AGENT_CUSTOM_TIMEOUT_MS || 300_000),
  },
};

export const config = {
  modules: {
    configPath: process.env.DEPUTY_MODULES_CONFIG || path.join(HOME, '.config/deputy-agent/modules.json'),
    rpcTimeoutMs: Number(process.env.MODULE_RPC_TIMEOUT_MS || 120_000),
    rpcMaxConcurrency: Math.max(1, Number(process.env.MODULE_RPC_MAX_CONCURRENCY || 2)),
  },
  root: ROOT,
  dataDir: DATA_DIR,
  /** Default cwd for bash/read/write tools. */
  workspace: process.env.AGENT_WORKSPACE || path.join(HOME, 'Workspace'),

  backend: (process.env.AGENT_BACKEND || 'llm').toLowerCase(),
  cliAgents,
  grok: cliAgents.grok,
  models: { choices: csv(process.env.MODEL_CHOICES) },
  spawn: {
    mode: (process.env.SPAWN_MODE || 'auto').toLowerCase(),
    agent: (process.env.SPAWN_AGENT || 'grok').toLowerCase(),
    terminalApp: process.env.SPAWN_TERMINAL_APP || 'Terminal',
    cmd: process.env.SPAWN_CMD || '',
  },

  feishu: {
    appId: process.env.LARK_APP_ID,
    appSecret: process.env.LARK_APP_SECRET,
  },

  llm: {
    baseUrl: (process.env.MODEL_BASE_URL || 'https://ai.cviauto.cn/ai/transit').replace(/\/+$/, ''),
    apiKey: process.env.CVIAUTO_API_KEY || readDshCredential('CVIAUTO_API_KEY'),
    model: process.env.MODEL_NAME || 'deepseek-v4-flash',
    maxTokens: Number(process.env.MODEL_MAX_TOKENS || 8192),
    timeoutMs: Number(process.env.MODEL_TIMEOUT_MS || 300_000),
    promptCache: process.env.MODEL_PROMPT_CACHE !== '0',
  },

  agent: {
    maxSteps: Number(process.env.AGENT_MAX_STEPS || 12),
    maxToolResultChars: Number(process.env.AGENT_MAX_TOOL_RESULT || 12_000),
    historyMessages: Number(process.env.AGENT_HISTORY_MESSAGES || 16),
    maxDelegateDepth: Number(process.env.AGENT_MAX_DELEGATE_DEPTH || 2),
    approvalGate: process.env.APPROVAL_GATE_ENABLED !== '0',
    approvalExemptTools: csv(process.env.APPROVAL_EXEMPT_TOOLS),
    approvalTtlMs: nonNegativeNumber(process.env.APPROVAL_TTL_MINUTES, 15) * 60_000,
  },

  feishuUi: {
    cardsEnabled: process.env.FEISHU_CARDS_ENABLED !== '0',
  },

  retention: {
    seenEventsDays: nonNegativeNumber(process.env.RETENTION_SEEN_DAYS, 7),
    runsDays: nonNegativeNumber(process.env.RETENTION_RUNS_DAYS, 30),
  },

  security: {
    allowedOpenIds: csv(process.env.ALLOWED_OPEN_IDS),
    adminOpenIds: csv(process.env.ADMIN_OPEN_IDS ?? process.env.ALLOWED_OPEN_IDS),
    /** Only private chats are served unless a chat id is explicitly allowed. */
    allowedChatIds: csv(process.env.ALLOWED_CHAT_IDS),
  },

  /** Where proactive notifications (daily report) are delivered. */
  adminChatId: process.env.ADMIN_CHAT_ID || '',

  schedule: {
    enabled: process.env.SCHEDULE_ENABLED !== '0',
    jiraDailyTime: process.env.JIRA_DAILY_TIME || '08:00',
    /**
     * One-off reminders: how late a missed trigger may still be delivered.
     * Past this it becomes `missed` and is never sent. Default 30 minutes.
     */
    onceGraceMs: nonNegativeNumber(process.env.ONCE_CATCHUP_GRACE_MINUTES, 30) * 60_000,
  },

  ws: { enabled: process.env.WS_ENABLED !== '0' },

  /**
   * Self-editing: let the bot rewrite its own source, verify, then restart.
   * Off by default — turn it on deliberately with SELFEDIT_ENABLED=1.
   */
  selfedit: {
    enabled: process.env.SELFEDIT_ENABLED === '1',
    maxFiles: Number(process.env.SELFEDIT_MAX_FILES || 10),
    maxLines: Number(process.env.SELFEDIT_MAX_LINES || 400),
    maxPerHour: Number(process.env.SELFEDIT_MAX_PER_HOUR || 3),
    verifyTimeoutMs: Number(process.env.SELFEDIT_VERIFY_TIMEOUT_MS || 180_000),
    healthTimeoutMs: Number(process.env.SELFEDIT_HEALTH_TIMEOUT_MS || 25_000),
    /** Only these prefixes may be touched. */
    allowPaths: ['src/', 'tests/', 'docs/', 'scripts/'],
    /** Never touch these, even if a prefix above would allow them. */
    denyPaths: [
      'package.json',
      'package-lock.json',
      '.gitignore',
      '.env',
      '.env.example',
      'README.md',
    ],
  },

  /**
   * Polling fallback. The tick is fast, but while the long connection is
   * healthy only every `slowFactor`-th tick actually calls the API — so the
   * steady-state cost is one request per intervalMs*slowFactor, and a broken
   * socket degrades to intervalMs instead of waiting a full slow interval.
   */
  poll: {
    enabled: process.env.POLL_ENABLED !== '0',
    intervalMs: Number(process.env.POLL_INTERVAL_MS || 5000),
    slowFactor: Number(process.env.POLL_SLOW_FACTOR || 6),
  },

  mcp: {
    lark: process.env.MCP_LARK_URL || 'http://127.0.0.1:3001/mcp',
    atlassian: process.env.MCP_ATLASSIAN_URL || 'http://127.0.0.1:3002/mcp',
  },
};

export function assertConfig(cfg = config) {
  if (!ALL_BACKENDS.includes(cfg.backend)) {
    throw new Error(`不支持的 AGENT_BACKEND: ${cfg.backend}（可选 ${ALL_BACKENDS.join('、')}）`);
  }
  const missing = [];
  if (!cfg.feishu?.appId) missing.push('LARK_APP_ID');
  if (!cfg.feishu?.appSecret) missing.push('LARK_APP_SECRET');
  if (cfg.backend === 'llm' && !cfg.llm?.apiKey) missing.push('CVIAUTO_API_KEY');
  if (cfg.backend === 'custom' && !cfg.cliAgents?.custom?.bin) missing.push('AGENT_CUSTOM_BIN');
  if (missing.length) {
    throw new Error(`缺少必需配置: ${missing.join(', ')}（可在 .env 或 ~/.config/deputy-agent/deputy-agent.env 中设置）`);
  }
}
