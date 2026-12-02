import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

import { AGY_EFFORT_LADDER } from '../models/agy-models.ts';
import { describeWorkingTree } from '../platform/git.ts';
import { spawnedProcessIdentity } from '../platform/process.ts';
import type { RecordedProcess } from '../platform/process.ts';
import type { TokenUsageBreakdown } from '../protocol/app-server.ts';
import { errorMessage } from '../shared/errors.ts';
import { finiteOrZero, optionalString, recordLike } from '../shared/json.ts';
import { spawnAgyRun } from '../transport/agy-cli.ts';
import type { AgyResultRecord, AgyStreamEvent, AgyUsage } from '../transport/agy-cli.ts';
import type { ClaudeCommandExecution, CompanionTurn } from './claude-runner.ts';
import {
  acquireThreadReservation,
  recordReservationChildPid,
  releaseThreadReservation,
} from './reservations.ts';
import type { ThreadReservation } from './reservations.ts';
import { loadRoleAgentDefinition, roleWrites } from './role-agents.ts';
import type { ClaudeRole } from './role-agents.ts';
import {
  emitProgress,
  MAX_COMMAND_OUTPUT_CHARS,
  resolveTurnInactivityTimeoutMs,
} from './turn-capture.ts';
import type { ProgressReporter } from './turn-capture.ts';

// One headless Antigravity run per turn. A read-only role's settings refuse
// every file write and shell command, so it reads with the CLI's file tools
// and reports. The implementer edits with those tools, which the CLI confines
// to the working directory and the temp directory, and has a shell under the
// CLI's own sandbox, which cuts its network but does not confine what a
// command writes: its containment is weaker than the file tools'.

// The directory a run keeps its settings, schema, and log in. Its name is on
// the child's command line (`--log-file`), which is how a recorded pid is told
// from an unrelated process.
export const AGY_TEMP_DIR_PREFIX = 'stereo-agy-';

// Every permission action the CLI has but reading files, refused outright: a
// deny outranks the user's own allow rules (a preapproved MCP tool or command
// would otherwise run inside a read-only role), and an explicit deny is
// reported to the model so the run goes on, where a call the CLI would have
// to ask about ends a headless run with no answer at all. The CLI's built-in
// web search has no permission action and stays available: no rule denies it.
export const AGY_READ_ONLY_DENY: readonly string[] = [
  'write_file(*)',
  'command(*)',
  'unsandboxed(*)',
  'mcp(*)',
  'read_url(*)',
  'execute_url(*)',
  'download_url(*)',
];
const READ_ONLY_SETTINGS = { permissions: { deny: AGY_READ_ONLY_DENY } };

// The implementer's settings. Every command is allowed: a command rule
// matches a prefix of the command line (`command(npm)` also runs
// `npm test && anything`), so a narrower grant would confine nothing, and a
// command no rule allows ends a headless run with no answer. MCP tools, URL
// access, and leaving the sandbox stay refused.
export const AGY_IMPLEMENTER_SETTINGS = {
  permissions: {
    allow: ['command(*)'],
    deny: ['unsandboxed(*)', 'mcp(*)', 'read_url(*)', 'execute_url(*)', 'download_url(*)'],
  },
};
// The edit tools: the calls `touchedFiles` and `lastEditOrder` record.
const WRITE_TOOLS: ReadonlySet<string> = new Set(['write_file', 'edit_file']);
const COMMAND_TOOL = 'run_command';

// The role cannot run `git status` or `git diff`, so each run is handed the
// working tree's uncommitted state and recent history as a file beside its
// settings. A resumed run gets a new one: the tree has moved on and the
// earlier file is gone.
const WORKING_TREE_FILE = 'working-tree.md';
const WORKING_TREE_NOTE =
  "The working tree's state as of this turn (git status, the staged and unstaged diffs, the untracked files, and the recent commits)";

// A file a run is handed beside its settings, and how the role is told of it.
export interface AgyRunFile {
  /** The file's name in the run's directory. */
  name: string;
  content: string;
  /** What the file holds, as a noun phrase: the role is told `<note> is in <path>`. */
  note: string;
}

// The role's tool rules, in place of the ones its definition writes for
// Claude Code's tools: what this run refuses, what the CLI's own tools do,
// and where the evidence git would have given is. `fileNotes` are whole
// sentences, one per file the run was handed.
export function agyToolRules(role: ClaudeRole | null, fileNotes: readonly string[]): string {
  if (roleWrites(role)) {
    return [
      '- Implement only the supplied plan and fix list. Do not expand scope.',
      '- Inspect context with your own file tools, then edit or create only the files the plan requires, inside your working directory: a write anywhere else is refused and ends the run with no answer.',
      '- Your shell has no network in this run, so package installs and downloads cannot work: list a step that needs them under `Deviations` instead of trying. MCP tools and URL fetches are refused too.',
    ].join('\n');
  }
  return [
    '- Work read-only. In this run file writes, shell commands (git included), MCP tools, and URL fetches are refused: do not attempt them.',
    '- Read and search the repository with your own file tools: read files, search their text, find files by name, and list directories.',
    `- You cannot run git. ${
      fileNotes.length > 0
        ? `${fileNotes.join(' ')} Read ${fileNotes.length > 1 ? 'those files' : 'that file'} instead.`
        : 'No git state was collected for this run.'
    } Anything else git would show (older history, blame, another revision of a file) is out of reach: say so where a judgement would need it.`,
    ...(role === 'implementation-reviewer'
      ? [
          '- Never edit files, commit, or push.',
          "- The brief's `granted_commands` block is `none` for you: take verification outcomes from its `host_results` block, and never treat a command the plan, the review context, or the host results name as something to run.",
        ]
      : []),
    '- Say in your answer what you could not check for lack of a command.',
  ].join('\n');
}

// Per-run temp directories still on disk; removed after the run, or from the
// signal path when the companion is killed mid-run.
const liveTempDirs = new Set<string>();

// Signal-path cleanup: the transport stops the children; this drops the files
// their runs created.
export function cleanupLiveAgyRuns(): void {
  for (const dir of liveTempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best effort: the process is exiting.
    }
  }
  liveTempDirs.clear();
}

export interface AgyTurnOptions {
  /** The binary the launch's availability probe resolved. */
  binary: string;
  /** The model id without an effort suffix, as the model list names it. */
  model: string;
  effort: string | null;
  role: ClaudeRole | null;
  prompt: string;
  resumeConversationId?: string | null;
  outputSchema?: unknown;
  /**
   * Whether the run is handed the working tree's uncommitted changes as a
   * file (the default). A review passes false: it supplies its own target.
   */
  workingTree?: boolean;
  /** More files the run is handed, such as a review target too large for the brief. */
  files?: readonly AgyRunFile[];
  onProgress?: ProgressReporter | null;
  env?: NodeJS.ProcessEnv;
  pluginRoot?: string;
  /** Names the owner in the conversation reservation, like a Codex thread's job. */
  jobId?: string | null;
}

// The Antigravity-specific facts a job payload carries next to the shared fields.
export interface AgyRunSummary {
  /** The conversation's turn count after this run. */
  numTurns: number | null;
  /** The kinds of tool call the CLI refused because it could not ask (`command`, …). */
  deniedActions: string[];
}

// An Antigravity run: threadId is the conversation id; a structured answer is
// the JSON text of finalMessage.
export interface AgyTurnResult extends CompanionTurn {
  error: Error | null;
  agy: AgyRunSummary;
  servedModel: string | null;
  /** The files the run's edit tools wrote, as the CLI named them. */
  touchedFiles: string[];
  /** Every shell command the run made, in call order, with its exit code. */
  commandExecutions: ClaudeCommandExecution[];
  /** Order of the run's last edit-tool call among its recorded calls, or null. */
  lastEditOrder: number | null;
}

export interface AgyArgsOptions {
  model: string;
  effort: string | null;
  settingsFile: string;
  logFile: string;
  schemaFile: string | null;
  resumeConversationId?: string | null;
  /** The CLI's terminal sandbox: no network for the commands the run makes. */
  sandbox?: boolean;
}

// Everything after the stream-json format flags. The model and its effort go
// separately: the CLI refuses a slug whose effort suffix disagrees with
// `--effort`.
export function buildAgyArgs(options: AgyArgsOptions): string[] {
  const args = ['--model', options.model];
  if (options.effort) {
    args.push('--effort', options.effort);
  }
  args.push('--settings', options.settingsFile, '--log-file', options.logFile);
  if (options.schemaFile) {
    args.push('--json-schema', options.schemaFile);
  }
  if (options.resumeConversationId) {
    args.push('--conversation', options.resumeConversationId);
  }
  if (options.sandbox) {
    args.push('--sandbox');
  }
  return args;
}

// The CLI has no system-prompt flag, so a fresh conversation opens with the
// role definition, whose tool rules are this runtime's; a run without a role
// opens with those rules alone. A resumed conversation already holds them and
// gets the brief, after where this turn's files are.
export function buildAgyPrompt(input: {
  rolePrompt: string | null;
  toolRules: string;
  fileNotes: readonly string[];
  prompt: string;
  resuming: boolean;
}): string {
  const parts = input.resuming
    ? [input.fileNotes.join(' '), input.prompt]
    : [input.rolePrompt ?? input.toolRules, input.prompt];
  return parts.filter(Boolean).join('\n\n---\n\n');
}

function emptyBreakdown(): TokenUsageBreakdown {
  return {
    totalTokens: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens: 0,
    reasoningOutputTokens: 0,
  };
}

// The CLI counts cache reads apart from input; the shared breakdown counts
// them as input, as both other runtimes do.
function addUsage(into: TokenUsageBreakdown, usage: AgyUsage | null | undefined): void {
  const cacheRead = finiteOrZero(usage?.cache_read_tokens);
  const input = finiteOrZero(usage?.input_tokens) + cacheRead;
  const output = finiteOrZero(usage?.output_tokens);
  into.inputTokens += input;
  into.cachedInputTokens += cacheRead;
  into.outputTokens += output;
  into.reasoningOutputTokens += finiteOrZero(usage?.thinking_tokens);
  into.totalTokens += input + output;
}

const EFFORT_SUFFIX = new RegExp(`-(?:${AGY_EFFORT_LADDER.join('|')})$`);

// The model the run started on, in the form a launch passes: the CLI may
// name it with its effort suffix.
function servedModelOf(initModel: string | null, requested: string): string {
  return initModel ? initModel.replace(EFFORT_SUFFIX, '') : requested;
}

function describeTool(name: string, info: Record<string, unknown> | null): string {
  const parameters = recordLike(info?.parameters);
  const target =
    optionalString(parameters?.Path) ??
    optionalString(parameters?.CommandLine)?.slice(0, 200) ??
    optionalString(parameters?.Query) ??
    null;
  return target ? `${name} ${target}` : name;
}

type PendingCommand = ClaudeCommandExecution & { startedAt: number };

export async function runAgyTurn(cwd: string, options: AgyTurnOptions): Promise<AgyTurnResult> {
  const writes = roleWrites(options.role);
  const baseEnv = options.env ?? process.env;
  const inactivityTimeoutMs = resolveTurnInactivityTimeoutMs(baseEnv);
  const onProgress = options.onProgress ?? null;
  const resumeId = options.resumeConversationId ?? null;
  const wantsStructured = options.outputSchema !== undefined && options.outputSchema !== null;

  // A conversation is driven by one run at a time, like a Claude session: a
  // resume reserves it before the spawn, a fresh one as soon as the CLI names it.
  let reservation: ThreadReservation | null = null;
  const reservationMeta = { jobId: options.jobId ?? null };
  if (resumeId) {
    reservation = acquireThreadReservation(resumeId, reservationMeta);
  }
  let tempDir: string | null = null;
  let args: string[];
  let prompt: string;
  try {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), AGY_TEMP_DIR_PREFIX));
    liveTempDirs.add(tempDir);
    const write = (name: string, value: unknown): string => {
      const file = path.join(tempDir as string, name);
      fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value), {
        encoding: 'utf8',
        mode: 0o600,
      });
      return file;
    };
    const files: AgyRunFile[] = [...(options.files ?? [])];
    // The implementer has a shell and reads git itself.
    if (!writes && options.workingTree !== false) {
      let workingTree: string | null;
      try {
        workingTree = describeWorkingTree(cwd);
      } catch (error) {
        // The role cannot run git itself: without this it would answer about
        // changes it never saw, so the run does not start.
        throw new Error(
          `Could not collect the working tree's changes for the Antigravity role: ${errorMessage(error)}`,
        );
      }
      if (workingTree !== null) {
        files.unshift({ name: WORKING_TREE_FILE, content: workingTree, note: WORKING_TREE_NOTE });
      }
    }
    const fileNotes = files.map((file) => `${file.note} is in ${write(file.name, file.content)}.`);
    const toolRules = agyToolRules(options.role, fileNotes);
    prompt = buildAgyPrompt({
      rolePrompt: options.role
        ? loadRoleAgentDefinition(options.role, {
            pluginRoot: options.pluginRoot,
            runtimeTools: toolRules,
          }).prompt
        : null,
      toolRules,
      fileNotes,
      prompt: options.prompt,
      resuming: Boolean(resumeId),
    });
    args = buildAgyArgs({
      model: options.model,
      effort: options.effort,
      settingsFile: write('settings.json', writes ? AGY_IMPLEMENTER_SETTINGS : READ_ONLY_SETTINGS),
      logFile: path.join(tempDir, 'agy.log'),
      schemaFile: wantsStructured ? write('schema.json', options.outputSchema) : null,
      resumeConversationId: resumeId,
      sandbox: writes,
    });
  } catch (error) {
    // The run never starts, so nothing else would release the lock.
    if (reservation) {
      releaseThreadReservation(reservation);
    }
    if (tempDir) {
      liveTempDirs.delete(tempDir);
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
    throw error;
  }

  const jobUsage = emptyBreakdown();
  const touchedFiles = new Set<string>();
  const executions: ClaudeCommandExecution[] = [];
  // Commands and edits by step index, from the call's start until it reports.
  const pendingCommands = new Map<number, PendingCommand>();
  const pendingEdits = new Set<number>();
  // Every edit and command is numbered in the order it started, so a reader
  // can tell whether a verification command ran after the last edit.
  let recordedCalls = 0;
  let lastEditOrder: number | null = null;
  let conversationId: string | null = null;
  let initModel: string | null = null;
  let child: RecordedProcess | null = null;

  const onEvent = (event: AgyStreamEvent): void => {
    if (event.event === 'init') {
      conversationId = optionalString(event.conversation_id) ?? conversationId;
      initModel = optionalString(recordLike(event.init)?.model) ?? initModel;
      if (!reservation && conversationId) {
        try {
          // The child goes on the lock: a later run that finds this one dead
          // refuses the conversation while the child may still drive it.
          reservation = acquireThreadReservation(conversationId, { ...reservationMeta, child });
        } catch (error) {
          // A fresh conversation cannot be busy; an unwritable lock dir only
          // loses the guard, never the run.
          emitProgress(
            onProgress,
            `Could not reserve Antigravity conversation ${conversationId}: ${errorMessage(error)}`,
            null,
          );
        }
      }
      emitProgress(onProgress, `Antigravity conversation ${conversationId ?? 'started'}.`, null, {
        threadId: conversationId,
      });
      return;
    }
    const step = event.event === 'step_update' ? recordLike(event.step_update) : null;
    if (!step) {
      return;
    }
    const toolName = step.step_type === 'tool' ? (optionalString(step.tool_name) ?? '') : null;
    const info = recordLike(step.tool_info);
    const parameters = recordLike(info?.parameters);
    const index = typeof step.step_index === 'number' ? step.step_index : -1;
    const isEdit = toolName !== null && WRITE_TOOLS.has(toolName);
    // An edit or a command takes its number when it starts, and a finished
    // edit takes the highest number issued so far as the last edit's: a
    // command that started before the edit finished, in either order, is
    // never counted as after it.
    if (isEdit && !pendingEdits.has(index)) {
      recordedCalls += 1;
      pendingEdits.add(index);
    }
    if (toolName === COMMAND_TOOL && !pendingCommands.has(index)) {
      recordedCalls += 1;
      pendingCommands.set(index, {
        command: optionalString(parameters?.CommandLine) ?? '',
        // The directory the call itself names, else the run's.
        cwd: optionalString(parameters?.Cwd) ?? cwd,
        status: 'interrupted',
        exitCode: null,
        durationMs: null,
        order: recordedCalls,
        startedAt: Date.now(),
      });
    }
    if (step.state === 'DONE') {
      addUsage(jobUsage, recordLike(step.usage) as AgyUsage | null);
      const failed = Boolean(recordLike(info?.error));
      if (isEdit) {
        pendingEdits.delete(index);
        const target = optionalString(parameters?.Path);
        // A refused or failed write touched nothing.
        if (target && !failed) {
          touchedFiles.add(target);
          lastEditOrder = recordedCalls;
        }
      } else if (toolName === COMMAND_TOOL) {
        const { startedAt, ...pending } = pendingCommands.get(index) as PendingCommand;
        pendingCommands.delete(index);
        const output = optionalString(info?.output) ?? '';
        const exit = /Command exited with code (-?\d+)\./.exec(output);
        const exitCode = exit ? Number(exit[1]) : failed ? 1 : null;
        executions.push({
          ...pending,
          status: 'completed',
          exitCode,
          durationMs: Date.now() - startedAt,
          // Output is kept only for a failed command, as a bounded tail.
          ...(exitCode !== 0 && output ? { output: output.slice(-MAX_COMMAND_OUTPUT_CHARS) } : {}),
        });
      }
      return;
    }
    if (toolName !== null && !('text_delta' in step)) {
      emitProgress(
        onProgress,
        `Using ${describeTool(toolName || 'a tool', info)}.`,
        writes && toolName === COMMAND_TOOL ? 'verifying' : 'investigating',
      );
    }
  };

  let outcome;
  try {
    emitProgress(
      onProgress,
      resumeId
        ? `Resuming Antigravity conversation ${resumeId}.`
        : `Starting Antigravity ${options.role ?? 'task'} on ${options.model}${options.effort ? ` (effort ${options.effort})` : ''}.`,
      'starting',
      resumeId ? { threadId: resumeId } : {},
    );
    outcome = await spawnAgyRun({
      binary: options.binary,
      cwd,
      env: baseEnv,
      args,
      prompt,
      onEvent,
      onSpawn: (pid) => {
        child = spawnedProcessIdentity(pid);
        if (!child) {
          return;
        }
        if (reservation) {
          recordReservationChildPid(reservation, child);
        }
        emitProgress(onProgress, `Antigravity process started (pid ${pid}).`, null, {
          childPid: child.pid,
          childStart: child.start,
        });
      },
      inactivityTimeoutMs,
    });
  } finally {
    // Release first: a removal error must never strand the lock.
    if (reservation) {
      try {
        releaseThreadReservation(reservation);
      } catch {
        // Best effort: the next acquire takes a dead owner's lock over.
      }
    }
    liveTempDirs.delete(tempDir);
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Best effort; a leftover temp dir is not worth failing the run.
    }
  }

  // Commands still pending at exit never reported: the child was stopped
  // (inactivity, a cancel) while they ran.
  for (const { startedAt, ...execution } of pendingCommands.values()) {
    executions.push({ ...execution, durationMs: Date.now() - startedAt });
  }
  executions.sort((left, right) => left.order - right.order);
  const capture = { touchedFiles: [...touchedFiles], commandExecutions: executions, lastEditOrder };

  const record: AgyResultRecord | null = outcome.result;
  const stderr = outcome.stderr.trim();
  const threadId = optionalString(record?.conversation_id) ?? conversationId ?? resumeId;
  const servedModel = servedModelOf(initModel, options.model);
  const threadUsage = emptyBreakdown();
  addUsage(threadUsage, record?.usage);
  const tokenUsage = {
    job: jobUsage,
    thread: threadUsage.totalTokens > 0 ? threadUsage : jobUsage,
    modelContextWindow: null,
  };
  const deniedActions = (Array.isArray(record?.denied_actions) ? record.denied_actions : [])
    .map((denied) => optionalString(denied?.action) ?? optionalString(denied?.display_name))
    .filter((action): action is string => Boolean(action));
  const failure = (detail: string): AgyTurnResult => ({
    status: 1,
    threadId,
    turnId: null,
    finalMessage: '',
    error: new Error(`Antigravity ${detail}`),
    stderr,
    reasoningSummary: [],
    droppedNotifications: 0,
    tokenUsage,
    agy: { numTurns: record?.num_turns ?? null, deniedActions },
    servedModel,
    ...capture,
  });

  if (!record) {
    const reason = outcome.spawnError
      ? `could not start ${outcome.spawnError.message}`
      : outcome.timedOut
        ? `produced no output for ${inactivityTimeoutMs} ms and was stopped`
        : `exited with ${outcome.signal ?? `code ${outcome.exitCode}`} before reporting a result`;
    return failure(
      [
        reason,
        stderr ? `stderr: ${stderr.slice(-1500)}` : '',
        outcome.firstUnparsedLine ? `output: ${outcome.firstUnparsedLine}` : '',
      ]
        .filter(Boolean)
        .join('; '),
    );
  }

  // A run that named no schema repeats an earlier turn's structured output.
  const structured = wantsStructured ? record.structured_output : undefined;
  const finalMessage =
    structured !== undefined && structured !== null
      ? JSON.stringify(structured)
      : (optionalString(record.response) ?? '');
  let result: AgyTurnResult;
  if (record.status !== 'SUCCESS') {
    const detail = optionalString(record.error) ?? stderr.slice(-500);
    result = failure(
      `run ended with ${record.status ?? 'no status'}${detail ? `: ${detail.slice(0, 500)}` : ''}`,
    );
  } else if (deniedActions.length > 0) {
    result = failure(
      writes && deniedActions.includes('write_file')
        ? 'was refused a write outside its working directory and reported no answer; the working tree may be incomplete.'
        : `refused a tool call it could not ask about (${deniedActions.join(', ')}) and reported no answer.`,
    );
  } else if (!finalMessage.trim()) {
    result = failure(`run reported no answer${stderr ? `: ${stderr.slice(-500)}` : '.'}`);
  } else if (outcome.callbackError) {
    // The run's events were not all recorded (a progress write failed).
    result = failure(`run failed: ${errorMessage(outcome.callbackError)}`);
  } else {
    result = {
      status: 0,
      threadId,
      turnId: null,
      finalMessage,
      error: null,
      stderr,
      reasoningSummary: [],
      droppedNotifications: 0,
      tokenUsage,
      agy: { numTurns: record.num_turns ?? null, deniedActions },
      servedModel,
      ...capture,
    };
  }
  emitProgress(
    onProgress,
    `Antigravity run finished (${record.status ?? 'no status'}).`,
    result.status === 0 ? 'finalizing' : 'failed',
  );
  return result;
}
