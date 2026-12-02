// The runtimes a companion job can run on: the Codex app-server, a headless
// Claude Code session, or a headless Antigravity (`agy`) run. Records written
// before Claude jobs existed carry no runtime and count as Codex.
export type CompanionRuntime = 'claude' | 'codex' | 'agy';

// The runtimes that run one headless CLI child per turn, with no broker.
export type HeadlessRuntime = Exclude<CompanionRuntime, 'codex'>;

// The runtime a job record or request ran on: absent means Codex.
export function jobRuntime(record: { runtime?: unknown } | null | undefined): CompanionRuntime {
  const runtime = record?.runtime;
  return runtime === 'claude' || runtime === 'agy' ? runtime : 'codex';
}

export function isHeadlessRuntime(
  runtime: CompanionRuntime | null | undefined,
): runtime is HeadlessRuntime {
  return runtime === 'claude' || runtime === 'agy';
}

export function runtimeLabel(runtime: CompanionRuntime | null | undefined): string {
  return runtime === 'claude' ? 'Claude' : runtime === 'agy' ? 'Antigravity' : 'Codex';
}
