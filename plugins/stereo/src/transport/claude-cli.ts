import path from 'node:path';
import process from 'node:process';

import { PROBE_TIMEOUT_MS, runCommand } from '../platform/process.ts';
import type { CommandResult, RunCommandFn } from '../platform/process.ts';
import { spawnHeadlessCli } from './headless-cli.ts';
import type { HeadlessCliOutcome, SpawnHeadlessCliOptions } from './headless-cli.ts';

// The headless Claude Code transport: one `claude -p` process per turn,
// prompt on stdin, `--output-format stream-json` events on stdout. The child
// process itself is spawnHeadlessCli's.

export const CLAUDE_EXECPATH_ENV = 'CLAUDE_CODE_EXECPATH';

// Claude Code answers `--version` with `<version> (Claude Code)`.
const CLAUDE_CODE_VERSION = /\(Claude Code\)/;

export interface ClaudeBinaryProbe {
  /** The binary a launch runs. */
  binary: string;
  /** Its `--version` answer. */
  version: CommandResult;
}

export interface ProbeClaudeBinaryOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  run?: RunCommandFn;
}

// The binary Claude runs use, and its `--version` answer, asked once. A
// nested session inherits the parent's exact binary through
// CLAUDE_CODE_EXECPATH (an .exe on Windows, so no shell shim is needed);
// outside Claude Code the CLI on PATH is used. A parent started as
// `node cli.js` (an npm install, a source checkout, a wrapper) names its Node
// binary here under whatever name it has (`node`, `nodejs`, `node24`), which
// is no Claude at all; the CLI on PATH is. So the exec path counts only when
// its `--version` names Claude Code; one that fails to answer is kept, so the
// failure is reported against it.
export function probeClaudeBinary(options: ProbeClaudeBinaryOptions = {}): ClaudeBinaryProbe {
  const env = options.env ?? process.env;
  const run = options.run ?? runCommand;
  const askVersion = (binary: string): CommandResult =>
    run(binary, ['--version'], { cwd: options.cwd, env, timeout: PROBE_TIMEOUT_MS });
  const execPath = env[CLAUDE_EXECPATH_ENV]?.trim();
  const base = execPath ? path.basename(execPath).toLowerCase() : '';
  if (execPath && base !== 'node' && base !== 'node.exe') {
    const version = askVersion(execPath);
    if (version.error || version.status !== 0 || CLAUDE_CODE_VERSION.test(version.stdout)) {
      return { binary: execPath, version };
    }
  }
  return { binary: 'claude', version: askVersion('claude') };
}

export interface ClaudeStreamEvent {
  type: string;
  subtype?: string;
  [key: string]: unknown;
}

export interface ClaudePermissionDenial {
  tool_name: string;
  tool_use_id?: string;
  tool_input?: unknown;
}

export interface ClaudeModelUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  contextWindow?: number;
  costUSD?: number;
  canonicalModel?: string;
}

export interface ClaudeResultRecord extends ClaudeStreamEvent {
  type: 'result';
  subtype: string;
  is_error?: boolean;
  result?: string;
  structured_output?: unknown;
  session_id?: string;
  total_cost_usd?: number;
  usage?: Record<string, unknown>;
  modelUsage?: Record<string, ClaudeModelUsage>;
  permission_denials?: ClaudePermissionDenial[];
  terminal_reason?: string;
  errors?: string[];
}

export interface SpawnClaudePrintOptions extends Omit<
  SpawnHeadlessCliOptions,
  'argv' | 'stdin' | 'eventKey' | 'onEvent'
> {
  /** Everything after `-p`. */
  args: readonly string[];
  prompt: string;
  onEvent?: (event: ClaudeStreamEvent) => void;
}

export interface ClaudePrintOutcome extends Omit<HeadlessCliOutcome, 'result'> {
  result: ClaudeResultRecord | null;
}

export async function spawnClaudePrint(
  options: SpawnClaudePrintOptions,
): Promise<ClaudePrintOutcome> {
  const { args, prompt, onEvent, ...rest } = options;
  const outcome = await spawnHeadlessCli({
    ...rest,
    argv: ['-p', ...args],
    stdin: prompt,
    eventKey: 'type',
    onEvent: onEvent ? (event) => onEvent(event as ClaudeStreamEvent) : undefined,
  });
  return { ...outcome, result: outcome.result as ClaudeResultRecord | null };
}
