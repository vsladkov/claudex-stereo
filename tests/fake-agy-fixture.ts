import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

import { AGY_TEMP_DIR_PREFIX } from '../plugins/stereo/src/runtime/agy-runner.ts';
import { makeTempDir, writeExecutable } from './helpers.ts';
import { initializeBasicRepo, readJsonIfReadable } from './runtime-helpers.ts';

// A fake `agy` binary for spawn-level tests of the Antigravity runtime. It
// answers `--version`, `models`, `usage`, and `acp`: an Agent Client Protocol
// server over stdio that records every server start into fake-agy-state.json
// (its flags, the session it opened or resumed, the system prompt appended,
// the config options set, and each prompt) and plays one scripted turn per
// prompt. A turn asks the client's permission where the real CLI would.
//
// Behaviors: default (a read-only turn: it reads a file and answers, with a
// structured answer when the prompt carries a JSON Schema), 'old-version',
// 'models-fail', 'models-empty', 'usage-fail', 'signed-out' (the model list,
// the quota, and a session each answer as the CLI does without a login),
// 'git-diff' (runs `git diff`),
// 'ungranted-command' (asks to run `ls -la`), 'granted-command' (asks to run
// `npm test`), 'reviewer-write' (asks to write a file), 'invalid-then-valid'
// (prose first, a valid object when asked again), 'always-invalid' (prose
// every time), 'wrong-shape' (an object without the required fields),
// 'refusal-in-correction' (prose, then a refused command when corrected, then
// a valid object), 'narration-only' (text before a tool call and none after,
// until asked for the answer), 'config-ignored' (the server reports another
// effort than the one set), 'config-silent' (it reports nothing),
// 'error-result' (the prompt answers with a JSON-RPC error), 'empty-response',
// 'max-tokens' (the prompt stops on the token limit with part of an answer),
// 'trailing-call' (a tool call after the answer), 'keeps-asking' (asks for
// `ls -la` on every prompt, with some text first),
// 'die-mid-run' (exits 1 during the prompt), and 'interruptible' (never
// answers; records that it was terminated). A session in `accept-edits` mode
// is an implementer's: it edits a file, creates one, and runs the tests;
// 'failing-command' adds a command that exits 2, 'overlapping-edit' adds a
// subdirectory command an edit overlaps and an edit a command overlaps,
// 'outside-write' asks once to write outside the directory, and
// 'keeps-refusing' asks for that write on every prompt.
export const FAKE_AGY_VERSION = '1.5.22';

export const FAKE_AGY_MODELS = [
  'gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)',
  'gemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)',
  'gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)',
  'gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)',
  'gemini-3.8-flash-high\tGemini 3.8 Flash (High)',
  'gemini-3.8-flash-medium\tGemini 3.8 Flash (Medium)',
  'gemini-3.7-flash-medium\tGemini 3.7 Flash (Medium)',
  'gemini-pro-orchestrator\tOrchestrator',
];

// What each scripted prompt reports as its usage.
export const FAKE_AGY_PROMPT_USAGE = {
  inputTokens: 100,
  outputTokens: 20,
  cachedReadTokens: 40,
  cachedWriteTokens: 0,
  thoughtTokens: 5,
  totalTokens: 160,
};

export function installFakeAgy(binDir: string, behavior = 'default'): void {
  const statePath = path.join(binDir, 'fake-agy-state.json');
  const scriptPath = path.join(binDir, 'agy');
  const source = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const crypto = require("node:crypto");
const path = require("node:path");
const readline = require("node:readline");

const STATE_PATH = ${JSON.stringify(statePath)};
const BEHAVIOR = ${JSON.stringify(behavior)};
const MODELS = ${JSON.stringify(FAKE_AGY_MODELS)};
const USAGE = ${JSON.stringify(FAKE_AGY_PROMPT_USAGE)};

function loadState() {
  if (!fs.existsSync(STATE_PATH)) {
    return { runs: [], sessions: {}, modelFetches: 0 };
  }
  return JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
}
function saveState(state) {
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
}

const args = process.argv.slice(2);
if (args[0] === "--version") {
  console.log(BEHAVIOR === "old-version" ? "1.4.0" : ${JSON.stringify(FAKE_AGY_VERSION)});
  process.exit(0);
}
if (args[0] === "models") {
  const state = loadState();
  state.modelFetches += 1;
  saveState(state);
  process.stderr.write("Fetching available models...\n");
  if (BEHAVIOR === "signed-out") {
    process.stderr.write("Error: Please sign in to view available models. Launch the CLI without arguments to sign in.\n");
    process.exit(1);
  }
  if (BEHAVIOR === "models-fail") {
    process.stderr.write("error: could not reach the model service\n");
    process.exit(1);
  }
  if (BEHAVIOR !== "models-empty") {
    process.stdout.write(MODELS.join("\n") + "\n");
  }
  process.exit(0);
}
if (args[0] === "usage") {
  if (BEHAVIOR === "signed-out") {
    process.stderr.write("Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.\n");
    process.exit(1);
  }
  if (BEHAVIOR === "usage-fail") {
    process.stderr.write("error: HTTP 407 Proxy Authentication Required\n");
    process.exit(1);
  }
  process.stdout.write("Gemini Models\tWeekly Limit Remaining\t80%\t2026-12-09T00:00:00Z\n");
  process.exit(0);
}
if (args[0] !== "acp") {
  process.stderr.write("fake agy: unsupported invocation " + args.join(" ") + "\n");
  process.exit(2);
}

const flags = {};
for (let index = 1; index < args.length; index += 1) {
  const arg = args[index];
  if (arg.startsWith("--")) {
    const next = args[index + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags[arg.slice(2)] = next;
      index += 1;
    } else {
      flags[arg.slice(2)] = true;
    }
  }
}

const run = {
  pid: process.pid,
  args,
  flags,
  cwd: process.cwd(),
  session: null,
  resumed: false,
  systemPrompt: null,
  config: {},
  prompts: [],
  permissions: [],
  terminated: false,
};
let runIndex = -1;
function record() {
  const state = loadState();
  if (runIndex === -1) {
    runIndex = state.runs.length;
  }
  state.runs[runIndex] = run;
  if (run.session) {
    state.sessions[run.session] = Math.max(state.sessions[run.session] || 0, run.prompts.length);
  }
  saveState(state);
}
record();

const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const update = (payload) => send({ method: "session/update", params: { sessionId: run.session, update: payload } });
// An answer arrives in pieces: the first ends in a space, and a line break
// at the end is a piece of its own.
const chunk = (text) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
const say = (text) => {
  const body = text.endsWith("\n") ? text.slice(0, -1) : text;
  const cut = body.indexOf(" ") + 1;
  if (cut > 0) {
    chunk(body.slice(0, cut));
  }
  chunk(body.slice(cut));
  if (body !== text) {
    chunk("\n");
  }
};

// Requests to the client, answered by a later line with the same id.
const waiting = new Map();
let nextRequestId = 1000;
function askPermission(toolCall) {
  const id = nextRequestId;
  nextRequestId += 1;
  send({
    id,
    method: "session/request_permission",
    params: {
      sessionId: run.session,
      toolCall: { ...toolCall, status: "pending" },
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "deny", name: "Deny", kind: "reject_once" },
      ],
    },
  });
  return new Promise((resolve) => waiting.set(id, resolve)).then((reply) => {
    const allowed = reply.result && reply.result.outcome && reply.result.outcome.optionId === "allow";
    run.permissions.push({ call: toolCall.rawInput.CommandLine || toolCall.rawInput.Path, allowed });
    record();
    return allowed;
  });
}

let callNumber = 0;
function toolCall(name, kind, rawInput) {
  callNumber += 1;
  const call = { toolCallId: "call_" + callNumber, name, kind, rawInput, title: name };
  if (rawInput.Path) {
    call.locations = [{ path: rawInput.Path }];
  }
  return call;
}
// A command the client is asked about first. Returns whether it ran.
async function command(commandLine, exitCode = 0, output = "ok\n", extra = {}) {
  const call = toolCall("run_command", "execute", { CommandLine: commandLine, ...extra });
  update({ sessionUpdate: "tool_call", ...call, status: "in_progress" });
  if (!(await askPermission(call))) {
    update({ sessionUpdate: "tool_call_update", ...call, status: "failed", rawOutput: "user denied permission to run command" });
    return false;
  }
  update({ sessionUpdate: "tool_call_update", ...call, status: "completed", rawOutput: { output, exit_code: exitCode } });
  return true;
}
// A file write. Inside the directory of an accept-edits session it needs no
// question; anywhere else, or in any other mode, the client is asked.
async function write(name, filePath) {
  const call = toolCall(name, "edit", { Path: filePath });
  update({ sessionUpdate: "tool_call", ...call, status: "in_progress" });
  const inside = filePath.startsWith(run.cwd + path.sep);
  if (!(run.config.mode === "accept-edits" && inside) && !(await askPermission(call))) {
    update({ sessionUpdate: "tool_call_update", ...call, status: "failed" });
    return false;
  }
  update({ sessionUpdate: "tool_call_update", ...call, status: "completed", rawOutput: {} });
  return true;
}
function read(filePath) {
  const call = toolCall("read_file", "read", { Path: filePath });
  update({ sessionUpdate: "tool_call", ...call, status: "in_progress" });
  update({ sessionUpdate: "tool_call_update", ...call, status: "completed", rawOutput: "1 lines" });
}

function structuredAnswer(text) {
  const marker = "matches this JSON Schema, with no prose and no code fence around it:\n";
  const at = text.lastIndexOf(marker);
  if (at === -1) {
    return null;
  }
  const properties = JSON.parse(text.slice(at + marker.length).split("\n")[0]).properties || {};
  if (properties.verdict && properties.revision_instructions) {
    return run.resumed
      ? { verdict: "approve", summary: "Revised plan is acceptable.", findings: [], revision_instructions: [], open_questions: [], residual_risks: [] }
      : { verdict: "needs-revision", summary: "Plan needs a verification step.", findings: [], revision_instructions: ["Add a test step."], open_questions: [], residual_risks: [] };
  }
  if (properties.acceptable) {
    return { acceptable: true, summary: "Implementation matches the plan.", fixes: [] };
  }
  return { verdict: "approve", summary: "No blocking issues found.", findings: [], next_steps: [] };
}

// One scripted turn. Returns false when a refusal ended it without an answer.
async function turn(text) {
  const followUp = text.startsWith("These calls were refused");
  if (BEHAVIOR === "die-mid-run") {
    process.stderr.write("fatal: the run crashed\n");
    process.exit(1);
  }
  if (BEHAVIOR === "interruptible") {
    await new Promise(() => {});
  }
  if (BEHAVIOR === "error-result") {
    throw new Error("quota exhausted for this account");
  }
  if (BEHAVIOR === "empty-response") {
    return true;
  }
  if (run.config.mode === "accept-edits") {
    if (!followUp) {
      await write("edit_file", path.join(run.cwd, "README.md"));
      await write("write_file", path.join(run.cwd, "notes.txt"));
      update({ sessionUpdate: "tool_call", ...toolCall("update_steps", "other", { steps: [] }), status: "completed" });
      await command("npm test");
    }
    if (BEHAVIOR === "failing-command" && !followUp) {
      await command("npm run lint", 2, "lint failed: unused variable\n");
    }
    if (BEHAVIOR === "overlapping-edit" && !followUp) {
      // A command in a subdirectory that is still running when an edit lands.
      const slow = toolCall("run_command", "execute", { CommandLine: "npm run build", Cwd: path.join(run.cwd, "packages", "app") });
      update({ sessionUpdate: "tool_call", ...slow, status: "in_progress" });
      await askPermission(slow);
      await write("edit_file", path.join(run.cwd, "late.txt"));
      update({ sessionUpdate: "tool_call_update", ...slow, status: "completed", rawOutput: { output: "", exit_code: 0 } });
      // And the other way round: an edit still open when a command starts and ends.
      const edit = toolCall("edit_file", "edit", { Path: path.join(run.cwd, "slow-edit.txt") });
      update({ sessionUpdate: "tool_call", ...edit, status: "in_progress" });
      await command("npm run check");
      update({ sessionUpdate: "tool_call_update", ...edit, status: "completed", rawOutput: {} });
    }
    if ((BEHAVIOR === "outside-write" && !followUp) || BEHAVIOR === "keeps-refusing") {
      if (!(await write("write_file", "/etc/stereo-outside.txt"))) {
        return false;
      }
    }
    say(followUp ? "Finished without the refused write.\n" : "Files touched:\n- README.md\n");
    return true;
  }
  const completing = text.startsWith("Your turn ended without a final answer");
  const asksAgain = text.startsWith("Your answer does not match");
  if (!followUp && !completing) {
    // What the model writes before a tool call is not its answer.
    say("Let me read the README first.");
    read(path.join(run.cwd, "README.md"));
  }
  if (BEHAVIOR === "narration-only" && !completing) {
    return true;
  }
  if (BEHAVIOR === "refusal-in-correction" && asksAgain && !(await command("ls -la"))) {
    return false;
  }
  if (BEHAVIOR === "git-diff" && !followUp) {
    await command("git diff", 0, "diff --git a/README.md b/README.md\n");
  }
  if (BEHAVIOR === "ungranted-command" && !followUp && !(await command("ls -la"))) {
    return false;
  }
  if (BEHAVIOR === "keeps-asking") {
    say("I will list the directory.");
    if (!(await command("ls -la"))) {
      return false;
    }
  }
  if (BEHAVIOR === "granted-command" && !followUp && !(await command("npm test"))) {
    return false;
  }
  if (BEHAVIOR === "reviewer-write" && !followUp && !(await write("write_file", path.join(run.cwd, "review-notes.txt")))) {
    return false;
  }
  const structured = structuredAnswer(run.prompts[0]);
  let valid = BEHAVIOR !== "always-invalid" && BEHAVIOR !== "wrong-shape";
  if (BEHAVIOR === "invalid-then-valid") {
    valid = asksAgain;
  }
  if (BEHAVIOR === "refusal-in-correction") {
    valid = followUp;
  }
  if (structured && valid) {
    say(JSON.stringify(structured));
  } else if (structured && BEHAVIOR === "wrong-shape") {
    say("{}");
  } else if (structured) {
    say("Here is my review: it looks fine to me.\n");
  } else if (followUp) {
    say("Continued without the refused call.\n");
  } else {
    say(run.resumed ? "Resumed the prior session.\n" : "Handled the requested task.\n");
  }
  if (BEHAVIOR === "trailing-call" && !completing) {
    read(path.join(run.cwd, "README.md"));
  }
  return true;
}

async function handle(message) {
  const params = message.params || {};
  if (message.method === "initialize") {
    return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
  }
  if (BEHAVIOR === "signed-out" && (message.method === "session/new" || message.method === "session/resume")) {
    const error = new Error("Authentication required");
    error.code = -32000;
    throw error;
  }
  if (message.method === "session/new") {
    run.session = crypto.randomUUID();
    run.cwd = params.cwd;
    const meta = params._meta && params._meta.antigravity && params._meta.antigravity.systemPrompt;
    run.systemPrompt = meta ? meta.append : null;
    record();
    return { sessionId: run.session };
  }
  if (message.method === "session/resume") {
    if (!(params.sessionId in loadState().sessions)) {
      const error = new Error("Session not found: " + params.sessionId);
      error.code = -32002;
      throw error;
    }
    run.session = params.sessionId;
    run.cwd = params.cwd;
    run.resumed = true;
    record();
    return { sessionId: run.session };
  }
  if (message.method === "session/set_config_option") {
    if (params.configId === "thought_level" && !["low", "medium", "high", "xhigh"].includes(params.value)) {
      const error = new Error('Thinking level "' + params.value + '" is not offered for model "Gemini 4 Hydrogen"');
      error.code = -32602;
      throw error;
    }
    // 'config-ignored' answers as if the effort had not been applied, and
    // 'config-silent' does not say what is set.
    run.config[params.configId] =
      BEHAVIOR === "config-ignored" && params.configId === "thought_level" ? "medium" : params.value;
    record();
    if (BEHAVIOR === "config-silent") {
      return {};
    }
    return {
      configOptions: Object.entries(run.config).map(([id, currentValue]) => ({ id, currentValue })),
    };
  }
  if (message.method === "session/prompt") {
    const text = params.prompt[0].text;
    run.prompts.push(text);
    record();
    await turn(text);
    return { stopReason: BEHAVIOR === "max-tokens" ? "max_tokens" : "end_turn", usage: USAGE };
  }
  const error = new Error("Method not found: " + message.method);
  error.code = -32601;
  throw error;
}

process.on("SIGTERM", () => {
  run.terminated = true;
  record();
  process.exit(143);
});
const lines = readline.createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === undefined) {
    const resolve = waiting.get(message.id);
    waiting.delete(message.id);
    if (resolve) {
      resolve(message);
    }
    return;
  }
  handle(message).then(
    (result) => send({ id: message.id, result }),
    (error) => send({ id: message.id, error: { code: error.code || -32603, message: error.message } }),
  );
});
lines.on("close", () => {
  if (BEHAVIOR !== "interruptible") {
    process.exit(0);
  }
});
`;
  writeExecutable(scriptPath, source);
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(binDir, 'agy.cmd'), `@echo off\r\nnode "%~dp0agy" %*\r\n`, {
      encoding: 'utf8',
    });
  }
}

// One start of the fake protocol server.
export interface FakeAgyRun {
  pid: number;
  args: string[];
  flags: Record<string, string | boolean>;
  cwd: string;
  session: string | null;
  resumed: boolean;
  /** The text appended to the system prompt when the session was opened. */
  systemPrompt: string | null;
  /** The config options the run set: `model`, `thought_level`, `mode`. */
  config: Record<string, string>;
  /** Every prompt of the run, in order: the brief, then any follow-up. */
  prompts: string[];
  /** Each permission the server asked for, and the client's answer. */
  permissions: Array<{ call: string; allowed: boolean }>;
  terminated: boolean;
}

export interface FakeAgyState {
  runs: FakeAgyRun[];
  sessions: Record<string, number>;
  modelFetches: number;
}

// The state file is rewritten by live fake processes: read it tolerantly.
export function readFakeAgyState(binDir: string): FakeAgyState {
  return (
    readJsonIfReadable<FakeAgyState>(path.join(binDir, 'fake-agy-state.json')) ?? {
      runs: [],
      sessions: {},
      modelFetches: 0,
    }
  );
}

// A run whose worker was killed outright never removes its temp directory:
// the test that killed it does, by the log path the fake recorded.
export function removeFakeAgyRunDirs(binDir: string): void {
  for (const run of readFakeAgyState(binDir).runs) {
    const log = run.flags['log-file'];
    const dir = typeof log === 'string' ? path.dirname(log) : null;
    if (
      dir &&
      path.basename(dir).startsWith(AGY_TEMP_DIR_PREFIX) &&
      path.dirname(dir) === fs.realpathSync.native(os.tmpdir())
    ) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

// The environment a companion or runner needs to find the fake first on PATH.
export function buildAgyEnv(binDir: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
    ...extra,
  };
}

export interface FakeAgyBin {
  binDir: string;
  /** The fake binary's path, as a launch passes it. */
  binary: string;
  env: NodeJS.ProcessEnv;
}

export function fakeAgyBin(behavior = 'default'): FakeAgyBin {
  const binDir = makeTempDir();
  installFakeAgy(binDir, behavior);
  const binary = path.join(binDir, process.platform === 'win32' ? 'agy.cmd' : 'agy');
  return { binDir, binary, env: buildAgyEnv(binDir) };
}

export function agyFixture(behavior = 'default'): FakeAgyBin & { repo: string } {
  return { ...fakeAgyBin(behavior), repo: initializeBasicRepo() };
}
