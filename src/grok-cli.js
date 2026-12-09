import { config } from './config.js';
import { buildGrokArgs as buildArgs, runCliAgent } from './cli-agents.js';
export { parseGrokOutput } from './cli-agents.js';

// Compatibility API for callers that supply individual Grok settings.
export function buildGrokArgs(options = {}) {
  return buildArgs({ ...config.grok, ...options });
}

export function runGrok({ prompt, cwd, sessionId, runImpl, ...options }) {
  return runCliAgent({ backend: 'grok', prompt, cwd, sessionId, runImpl,
    cfg: { workspace: config.workspace, cliAgents: { grok: { ...config.grok, ...options } } },
  });
}
