import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import process from 'node:process';
import readline from 'node:readline';

import { resolveCommandLaunch } from '../platform/process.ts';
import { recordLike } from '../shared/json.ts';
import {
  killHeadlessChild,
  killLeftoverHeadlessGroup,
  trackHeadlessChild,
  untrackHeadlessChild,
} from './headless-cli.ts';

// The Antigravity transport: `agy acp`, the CLI run as an Agent Client
// Protocol server. One process per run speaks JSON-RPC over stdio: the
// companion sends requests (`session/new`, `session/prompt`), the server
// sends notifications (`session/update`) and its own requests
// (`session/request_permission`), which the companion answers. It is the same
// harness as the interactive CLI: only what the model is asked, and what it
// may do, comes from here.

export const AGY_BINARY = 'agy';
const MAX_STDERR_BYTES = 64 * 1024;
// How long the server has to exit once its input closes before it is killed.
const DEFAULT_CLOSE_GRACE_MS = 3000;
// How long an exited server's pipes may stay open before they are dropped.
const EXIT_DRAIN_MS = 2000;

export type AcpParams = Record<string, unknown>;

// A JSON-RPC error answer, or the server going away with a request open.
export class AcpError extends Error {
  code: number | null;

  constructor(message: string, code: number | null = null) {
    super(message);
    this.name = 'AcpError';
    this.code = code;
  }
}

export interface OpenAgyAcpOptions {
  /** The binary to run, as the availability probe resolved it. */
  binary: string;
  /** Everything after `acp`. */
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** A notification from the server (`session/update`). A throw is kept as the callback error. */
  onNotification?: (method: string, params: AcpParams) => void;
  /**
   * A request from the server (`session/request_permission`): its result. A
   * throw answers with a JSON-RPC error.
   */
  onRequest?: (method: string, params: AcpParams) => unknown;
  /** The child's pid, once it exists: recorded on the job so a cancel can reach it. */
  onSpawn?: (pid: number) => void;
  /** Called on every line the server writes, for an inactivity timer. */
  onActivity?: () => void;
  closeGraceMs?: number;
  /** How long an exited server's pipes may stay open (EXIT_DRAIN_MS by default). */
  exitDrainMs?: number;
}

export interface AgyAcpConnection {
  /** Rejects with an AcpError on an error answer, or when the server exits first. */
  request(method: string, params: AcpParams): Promise<AcpParams>;
  /** Ends the server: closes its input, waits for it to exit, and kills what is left. */
  close(): Promise<void>;
  /** Stops the server and its process group at once. */
  kill(): void;
  /** What the server wrote to stderr (bounded). */
  stderr(): string;
  /** Why the server is gone, once it is: an exit code, a signal, or a spawn error. */
  exit(): { code: number | null; signal: NodeJS.Signals | null; error: Error | null } | null;
  /** The first error a notification callback threw; the stream was still read. */
  callbackError(): Error | null;
}

export function openAgyAcp(options: OpenAgyAcpOptions): AgyAcpConnection {
  const pending = new Map<
    number,
    { resolve: (value: AcpParams) => void; reject: (error: Error) => void }
  >();
  let nextId = 1;
  let stderr = '';
  let exit: ReturnType<AgyAcpConnection['exit']> = null;
  let callbackError: Error | null = null;
  let child: ChildProcess | null = null;
  let exited: Promise<void> = Promise.resolve();

  const failPending = (reason: string): void => {
    for (const { reject } of pending.values()) {
      reject(new AcpError(reason));
    }
    pending.clear();
  };
  const describeExit = (): string =>
    exit?.error
      ? `could not start ${exit.error.message}`
      : `exited with ${exit?.signal ?? `code ${exit?.code}`}`;
  const send = (message: AcpParams): void => {
    // A write racing the server's death fails on the stream; the exit handler
    // owns the failure.
    child?.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  };

  try {
    const launch = resolveCommandLaunch(options.binary, ['acp', ...options.args], {
      env: options.env,
    });
    child = spawn(launch.file, launch.args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: launch.shell,
      windowsHide: true,
      // A group of its own, so a stop reaches the commands the server started.
      detached: process.platform !== 'win32',
    });
  } catch (error) {
    exit = {
      code: null,
      signal: null,
      error: error instanceof Error ? error : new Error(String(error)),
    };
  }

  if (child) {
    const spawned = child;
    trackHeadlessChild(spawned);
    exited = new Promise((resolve) => {
      let drainTimer: ReturnType<typeof setTimeout> | null = null;
      const settle = (state: NonNullable<typeof exit>): void => {
        if (drainTimer) {
          clearTimeout(drainTimer);
          drainTimer = null;
        }
        if (!exit) {
          exit = state;
          untrackHeadlessChild(spawned);
          failPending(`Antigravity ${describeExit()} before answering`);
        }
        resolve();
      };
      spawned.on('error', (error) => settle({ code: null, signal: null, error }));
      spawned.on('exit', (code, signal) => {
        // A member of the group still holding the pipes would otherwise keep
        // the run open until it ended by itself.
        if (typeof spawned.pid === 'number') {
          killLeftoverHeadlessGroup(spawned.pid);
        }
        if (!exit && !drainTimer) {
          // What the server wrote before it exited is still read; only a
          // holder outside the group can keep the pipes open past this.
          drainTimer = setTimeout(() => {
            drainTimer = null;
            spawned.stdout?.destroy();
            spawned.stderr?.destroy();
            settle({ code, signal, error: null });
          }, options.exitDrainMs ?? EXIT_DRAIN_MS);
          drainTimer.unref?.();
        }
      });
      spawned.on('close', (code, signal) => settle({ code, signal, error: null }));
    });
    spawned.stdin?.on('error', () => {});
    spawned.stderr?.setEncoding('utf8');
    spawned.stderr?.on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-MAX_STDERR_BYTES);
      options.onActivity?.();
    });
    if (typeof spawned.pid === 'number') {
      try {
        options.onSpawn?.(spawned.pid);
      } catch (error) {
        callbackError ??= error instanceof Error ? error : new Error(String(error));
      }
    }
    if (spawned.stdout) {
      spawned.stdout.setEncoding('utf8');
      readline
        .createInterface({ input: spawned.stdout, crlfDelay: Infinity })
        .on('line', (line) => {
          options.onActivity?.();
          let message: AcpParams | null;
          try {
            message = recordLike(JSON.parse(line));
          } catch {
            return;
          }
          if (!message) {
            return;
          }
          const method = typeof message.method === 'string' ? message.method : null;
          const id = message.id;
          const params = recordLike(message.params) ?? {};
          if (method === null) {
            // An answer to one of our requests.
            const waiting = typeof id === 'number' ? pending.get(id) : undefined;
            if (!waiting) {
              return;
            }
            pending.delete(id as number);
            const failure = recordLike(message.error);
            if (failure) {
              waiting.reject(
                new AcpError(
                  typeof failure.message === 'string'
                    ? failure.message
                    : 'Antigravity reported an error',
                  typeof failure.code === 'number' ? failure.code : null,
                ),
              );
            } else {
              waiting.resolve(recordLike(message.result) ?? {});
            }
            return;
          }
          if (id === undefined || id === null) {
            try {
              options.onNotification?.(method, params);
            } catch (error) {
              callbackError ??= error instanceof Error ? error : new Error(String(error));
            }
            return;
          }
          // A request from the server: answer it, with an error when the
          // handler throws or nothing handles the method.
          try {
            if (!options.onRequest) {
              throw new Error(`unsupported request ${method}`);
            }
            send({ id, result: options.onRequest(method, params) ?? {} });
          } catch (error) {
            send({
              id,
              error: {
                code: -32000,
                message: error instanceof Error ? error.message : String(error),
              },
            });
          }
        });
    }
  }

  return {
    request(method, params) {
      if (exit) {
        return Promise.reject(new AcpError(`Antigravity ${describeExit()}`));
      }
      return new Promise((resolve, reject) => {
        const id = nextId;
        nextId += 1;
        pending.set(id, { resolve, reject });
        send({ id, method, params });
      });
    },
    async close() {
      if (!child || exit) {
        return;
      }
      const spawned = child;
      spawned.stdin?.end();
      const timer = setTimeout(
        () => killHeadlessChild(spawned),
        options.closeGraceMs ?? DEFAULT_CLOSE_GRACE_MS,
      );
      timer.unref?.();
      await exited;
      clearTimeout(timer);
    },
    kill() {
      if (child && !exit) {
        killHeadlessChild(child);
      }
    },
    stderr: () => stderr,
    exit: () => exit,
    callbackError: () => callbackError,
  };
}
