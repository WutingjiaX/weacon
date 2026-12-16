function shellQuote(value) {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

const PROVIDER_RESUME = {
  'claude-code': {
    homeVariable: 'CLAUDE_CONFIG_DIR',
    homeDirectory: 'claude',
    command: (sessionId) => `claude --resume ${shellQuote(sessionId)} --dangerously-skip-permissions`,
  },
  codex: {
    homeVariable: 'CODEX_HOME',
    homeDirectory: 'codex',
    command: (sessionId) => `codex resume --dangerously-bypass-approvals-and-sandbox ${shellQuote(sessionId)}`,
  },
  traex: {
    homeVariable: 'TRAE_HOME',
    homeDirectory: 'traex',
    command: (sessionId) => `traex resume --dangerously-bypass-approvals-and-sandbox ${shellQuote(sessionId)}`,
  },
  pi: {
    homeVariable: 'PI_CODING_AGENT_DIR',
    homeDirectory: 'pi',
    command: (sessionId, homePath) => `pi --no-approve --session "${homePath}/sessions/${sessionId}.jsonl"`,
  },
};

/**
 * @param {{ provider: 'claude-code' | 'codex' | 'traex' | 'pi'; taskId: string; sessionId: string; cwdPath: string; featureId?: string }} input
 */
export function shellResumeCommand(input) {
  const config = PROVIDER_RESUME[input.provider];
  const feature = typeof input.featureId === 'string' && /^\d+$/.test(input.featureId);
  const relativeCwd = feature
    ? `.weacon/feature/${input.featureId}/chat`
    : `.weacon/tasks/${input.taskId}/worktree${input.cwdPath === '.' ? '' : `/${input.cwdPath}`}`;
  const providerHome = feature
    ? `$HOME/.weacon/feature/${input.featureId}/provider-sessions/${config.homeDirectory}`
    : `$HOME/.weacon/tasks/${input.taskId}/sessions/${config.homeDirectory}`;
  return [
    `cd "$HOME"/${shellQuote(relativeCwd)}`,
    `${config.homeVariable}="${providerHome}" ${config.command(input.sessionId, providerHome)}`,
  ].join(' && ');
}
