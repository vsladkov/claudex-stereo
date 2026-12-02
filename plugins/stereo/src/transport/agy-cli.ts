import { spawnHeadlessCli } from './headless-cli.ts';
import type { HeadlessCliOutcome, SpawnHeadlessCliOptions } from './headless-cli.ts';
import { recordLike } from '../shared/json.ts';

// The headless Antigravity transport: one `agy` process per turn, the prompt
// as one stream-json `user` event on stdin, stream-json events on stdout. The
// child process itself is spawnHeadlessCli's.

export const AGY_BINARY = 'agy';

export interface AgyStreamEvent {
  event: string;
  conversation_id?: string;
  [key: string]: unknown;
}

export interface AgyUsage {
  input_tokens?: number;
  output_tokens?: number;
  thinking_tokens?: number;
  cache_read_tokens?: number;
  total_tokens?: number;
}

export interface AgyDeniedAction {
  action?: string;
  display_name?: string;
}

// The `result` event's payload. `usage` and `num_turns` count the whole
// conversation, and `structured_output` repeats an earlier turn's when the
// run named no schema.
export interface AgyResultRecord {
  conversation_id?: string;
  status?: string;
  response?: string;
  error?: string;
  num_turns?: number;
  structured_output?: unknown;
  usage?: AgyUsage;
  /** Tool calls headless mode could not ask about and so refused; the run then reports no response. */
  denied_actions?: AgyDeniedAction[];
}

export interface SpawnAgyRunOptions extends Omit<
  SpawnHeadlessCliOptions,
  'argv' | 'stdin' | 'eventKey' | 'onEvent'
> {
  /** Everything after the stream-json format flags. */
  args: readonly string[];
  prompt: string;
  onEvent?: (event: AgyStreamEvent) => void;
}

export interface AgyRunOutcome extends Omit<HeadlessCliOutcome, 'result'> {
  result: AgyResultRecord | null;
}

// With stream-json input the CLI runs one turn per stdin line and exits when
// stdin closes, so the prompt never appears on a command line.
export function agyUserEvent(text: string): string {
  return `${JSON.stringify({
    event: 'user',
    message: { role: 'user', content: [{ type: 'text', text }] },
  })}\n`;
}

export async function spawnAgyRun(options: SpawnAgyRunOptions): Promise<AgyRunOutcome> {
  const { args, prompt, onEvent, ...rest } = options;
  const outcome = await spawnHeadlessCli({
    ...rest,
    argv: ['--input-format', 'stream-json', '--output-format', 'stream-json', ...args],
    stdin: agyUserEvent(prompt),
    eventKey: 'event',
    onEvent: onEvent ? (event) => onEvent(event as AgyStreamEvent) : undefined,
  });
  return {
    ...outcome,
    result: outcome.result ? (recordLike(outcome.result.result) as AgyResultRecord | null) : null,
  };
}
