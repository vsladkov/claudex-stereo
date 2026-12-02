import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

import { AGY_TEMP_DIR_PREFIX } from '../plugins/stereo/src/runtime/agy-runner.ts';
import { makeTempDir, writeExecutable } from './helpers.ts';
import { initializeBasicRepo, readJsonIfReadable } from './runtime-helpers.ts';

// A fake `agy` binary for spawn-level tests of the Antigravity runtime. It
// answers `--version`, `models`, and stream-json runs: the prompt is the one
// `user` event on stdin, every flag the companion passed is recorded into
// fake-agy-state.json (with the settings and schema files it named, and the
// working-tree file beside them), and a
// stream-json event sequence is written to stdout. Behaviors switch the
// sequence: default (a text answer, or a structured verdict when
// --json-schema is present), 'old-version', 'models-fail' (`agy models` exits
// 1), 'models-empty' (it lists nothing), 'usage-fail' (`agy usage` exits 1),
// 'denied' (a tool call headless mode
// could not ask about: no response and a denied_actions entry), 'denied-write'
// (an implementer run refused a write outside its directory), 'failing-command'
// (an implementer run whose last command exits 2), 'overlapping-edit' (an
// implementer run with a command in a subdirectory that an edit overlaps),
// 'error-result'
// (status ERROR with an error text), 'empty-response', 'die-mid-run' (exits 1
// after init, no result), and 'interruptible' (emits init, then waits for
// SIGTERM and records that it was terminated).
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

export function installFakeAgy(binDir: string, behavior = 'default'): void {
  const statePath = path.join(binDir, 'fake-agy-state.json');
  const scriptPath = path.join(binDir, 'agy');
  const source = `#!/usr/bin/env node
const fs = require("node:fs");
const crypto = require("node:crypto");
const path = require("node:path");

const STATE_PATH = ${JSON.stringify(statePath)};
const BEHAVIOR = ${JSON.stringify(behavior)};
const MODELS = ${JSON.stringify(FAKE_AGY_MODELS)};

function loadState() {
  if (!fs.existsSync(STATE_PATH)) {
    return { runs: [], conversations: {}, modelFetches: 0 };
  }
  return JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
}
function saveState(state) {
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
}
function emit(event) {
  process.stdout.write(JSON.stringify(event) + "\\n");
}
function readText(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}
function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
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
  process.stderr.write("Fetching available models...\\n");
  if (BEHAVIOR === "models-fail") {
    process.stderr.write("error: could not reach the model service\\n");
    process.exit(1);
  }
  if (BEHAVIOR !== "models-empty") {
    process.stdout.write(MODELS.join("\\n") + "\\n");
  }
  process.exit(0);
}

const flags = {};
for (let index = 0; index < args.length; index += 1) {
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

if (args[0] === "usage") {
  if (BEHAVIOR === "usage-fail") {
    process.stderr.write("error: authentication required\\n");
    process.exit(1);
  }
  process.stdout.write("Gemini Models\\tWeekly Limit Remaining\\t80%\\t2026-12-09T00:00:00Z\\n");
  process.exit(0);
}

const input = fs.readFileSync(0, "utf8");
let prompt = "";
try {
  prompt = JSON.parse(input.split("\\n")[0]).message.content[0].text;
} catch {
  prompt = "";
}
const state = loadState();
const resumed = typeof flags.conversation === "string";
const conversationId = resumed ? flags.conversation : crypto.randomUUID();
const turns = (state.conversations[conversationId] || 0) + 1;
state.conversations[conversationId] = turns;
const schema = typeof flags["json-schema"] === "string" ? readJson(flags["json-schema"]) : null;
const run = {
  pid: process.pid,
  args,
  flags,
  cwd: process.cwd(),
  prompt,
  stdin: input,
  model: flags.model || null,
  effort: flags.effort || null,
  conversation: resumed ? conversationId : null,
  settings: typeof flags.settings === "string" ? readJson(flags.settings) : null,
  workingTree: typeof flags.settings === "string" ? readText(path.join(path.dirname(flags.settings), "working-tree.md")) : null,
  files: typeof flags.settings === "string" ? Object.fromEntries(fs.readdirSync(path.dirname(flags.settings)).filter((name) => !["settings.json", "schema.json", "agy.log"].includes(name)).map((name) => [name, readText(path.join(path.dirname(flags.settings), name))])) : {},
  jsonSchema: schema,
  terminated: false,
};
state.runs.push(run);
saveState(state);

emit({
  event: "init",
  conversation_id: conversationId,
  init: { model: run.model, cwd: run.cwd, tools: ["view_file"], permission_mode: "request-review" },
});

const stepUsage = { input_tokens: 100, output_tokens: 20, thinking_tokens: 5, cache_read_tokens: 40, total_tokens: 120 };
function result(fields) {
  emit({
    event: "result",
    result: {
      conversation_id: conversationId,
      status: "SUCCESS",
      response: "",
      duration_seconds: 0.1,
      num_turns: turns,
      usage: {
        input_tokens: 100 * turns,
        output_tokens: 20 * turns,
        thinking_tokens: 5 * turns,
        cache_read_tokens: 40 * turns,
        total_tokens: 120 * turns,
      },
      ...fields,
    },
  });
}

if (BEHAVIOR === "die-mid-run") {
  process.stderr.write("fatal: the run crashed\\n");
  process.exit(1);
}
if (BEHAVIOR === "interruptible") {
  process.on("SIGTERM", () => {
    const latest = loadState();
    latest.runs[latest.runs.length - 1].terminated = true;
    saveState(latest);
    process.exit(143);
  });
  setInterval(() => {}, 1000);
} else {
  emit({ event: "step_update", step_update: { conversation_id: conversationId, step_index: 0, state: "DONE", step_type: "user_input" } });
  emit({ event: "step_update", step_update: { conversation_id: conversationId, step_index: 1, state: "ACTIVE", step_type: "tool", tool_name: "read_file", tool_info: { name: "read_file", parameters: { Path: "README.md" } } } });
  emit({ event: "step_update", step_update: { conversation_id: conversationId, step_index: 1, state: "DONE", step_type: "tool", tool_name: "read_file", tool_info: { name: "read_file", parameters: { Path: "README.md" }, output: "1 lines" } } });
  if (BEHAVIOR === "error-result") {
    process.stderr.write("error: quota exhausted\\n");
    result({ status: "ERROR", error: "quota exhausted for this account" });
    process.exit(1);
  }
  if (BEHAVIOR === "denied") {
    process.stderr.write("jetski: no output produced — a tool required the \\"command\\" permission that headless mode cannot prompt for, so it was auto-denied.\\n");
    result({ denied_actions: [{ action: "command", display_name: "Bash" }] });
    process.exit(0);
  }
  // A write-role run (the companion starts it under the sandbox) edits a
  // file, creates one, and then runs the tests.
  if (flags.sandbox === true) {
    const tool = (index, name, parameters, output) => {
      emit({ event: "step_update", step_update: { conversation_id: conversationId, step_index: index, state: "ACTIVE", step_type: "tool", tool_name: name, tool_info: { name, parameters } } });
      emit({ event: "step_update", step_update: { conversation_id: conversationId, step_index: index, state: "DONE", step_type: "tool", tool_name: name, tool_info: { name, parameters, ...(output === undefined ? {} : { output }) } } });
    };
    const ran = (code, text) => "Created At: 2026-12-02T00:00:00Z\\nCompleted At: 2026-12-02T00:00:01Z\\nCommand exited with code " + code + ".\\n\\n" + text;
    tool(10, "edit_file", { Path: run.cwd + "/README.md" });
    if (BEHAVIOR === "denied-write") {
      process.stderr.write("jetski: no output produced — a tool required the \\"write_file\\" permission that headless mode cannot prompt for, so it was auto-denied.\\n");
      result({ denied_actions: [{ action: "write_file", display_name: "Edit" }] });
      process.exit(0);
    }
    tool(11, "write_file", { Path: run.cwd + "/notes.txt" });
    tool(12, "update_steps", { steps: [] }, "OK");
    tool(13, "run_command", { CommandLine: "npm test" }, ran(0, "Command output:\\nok\\r\\n"));
    if (BEHAVIOR === "overlapping-edit") {
      // A command in a subdirectory that is still running when an edit lands.
      const step = (state, index, name, parameters, output) => emit({ event: "step_update", step_update: { conversation_id: conversationId, step_index: index, state, step_type: "tool", tool_name: name, tool_info: { name, parameters, ...(output === undefined ? {} : { output }) } } });
      const slow = { CommandLine: "npm run build", Cwd: run.cwd + "/packages/app" };
      step("ACTIVE", 14, "run_command", slow);
      tool(15, "edit_file", { Path: run.cwd + "/late.txt" });
      step("DONE", 14, "run_command", slow, ran(0, "No output from the command."));
      // And the other way round: an edit still open when a command starts and ends.
      step("ACTIVE", 16, "edit_file", { Path: run.cwd + "/slow-edit.txt" });
      tool(17, "run_command", { CommandLine: "npm run check" }, ran(0, "No output from the command."));
      step("DONE", 16, "edit_file", { Path: run.cwd + "/slow-edit.txt" });
    }
    if (BEHAVIOR === "failing-command") {
      tool(14, "run_command", { CommandLine: "npm run lint" }, ran(2, "Command output:\\nlint failed: unused variable\\r\\n"));
    }
  }
  emit({ event: "step_update", step_update: { conversation_id: conversationId, step_index: 2, state: "ACTIVE", step_type: "agent_response", text_delta: "Handled" } });
  emit({ event: "step_update", step_update: { conversation_id: conversationId, step_index: 2, state: "DONE", step_type: "agent_response", text_delta: "\\n", usage: stepUsage } });
  if (BEHAVIOR === "empty-response") {
    result({});
    process.exit(0);
  }
  // A resumed run that names no schema still repeats the conversation's last
  // structured output, as the real CLI does.
  const stale = { structured_output: { verdict: "stale" } };
  if (schema) {
    const properties = schema.properties || {};
    let structured;
    if (properties.verdict && properties.revision_instructions) {
      structured = { verdict: resumed ? "approve" : "needs-revision", summary: resumed ? "Revised plan is acceptable." : "Plan needs a verification step.", findings: [], revision_instructions: resumed ? [] : ["Add a test step."], residual_risks: [] };
    } else if (properties.acceptable) {
      structured = { acceptable: true, summary: "Implementation matches the plan.", fixes: [] };
    } else {
      structured = { verdict: "approve", summary: "No blocking issues found.", findings: [], next_steps: [] };
    }
    result({ response: JSON.stringify(structured), structured_output: structured, json_schema: schema });
  } else {
    result({ response: resumed ? "Resumed the prior conversation.\\n" : "Handled the requested task.\\n", ...(resumed ? stale : {}) });
  }
  process.exit(0);
}
`;
  writeExecutable(scriptPath, source);
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(binDir, 'agy.cmd'), `@echo off\r\nnode "%~dp0agy" %*\r\n`, {
      encoding: 'utf8',
    });
  }
}

export interface FakeAgyRun {
  pid: number;
  args: string[];
  flags: Record<string, string | boolean>;
  cwd: string;
  prompt: string;
  stdin: string;
  model: string | null;
  effort: string | null;
  conversation: string | null;
  settings: { permissions?: { allow?: string[]; deny?: string[] } } | null;
  /** The working-tree file the run was handed, as it read at launch; null when it got none. */
  workingTree: string | null;
  /** Every other file the run was handed, by name. */
  files: Record<string, string | null>;
  jsonSchema: Record<string, unknown> | null;
  terminated: boolean;
}

export interface FakeAgyState {
  runs: FakeAgyRun[];
  conversations: Record<string, number>;
  modelFetches: number;
}

// The state file is rewritten by live fake processes: read it tolerantly.
export function readFakeAgyState(binDir: string): FakeAgyState {
  return (
    readJsonIfReadable<FakeAgyState>(path.join(binDir, 'fake-agy-state.json')) ?? {
      runs: [],
      conversations: {},
      modelFetches: 0,
    }
  );
}

// A run whose worker was killed outright never removes its temp directory:
// the test that killed it does, by the settings path the fake recorded.
export function removeFakeAgyRunDirs(binDir: string): void {
  for (const run of readFakeAgyState(binDir).runs) {
    const settings = run.flags.settings;
    const dir = typeof settings === 'string' ? path.dirname(settings) : null;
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
