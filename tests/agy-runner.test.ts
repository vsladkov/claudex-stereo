import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import test from 'node:test';

import { loadAgyCatalog } from '../plugins/stereo/src/models/agy-models.ts';
import {
  AGY_MIN_VERSION,
  getAgyAvailability,
  refreshAgyCatalog,
  resetAgyAvailabilityCache,
} from '../plugins/stereo/src/runtime/agy-availability.ts';
import {
  AGY_TEMP_DIR_PREFIX,
  agySchemaInstruction,
  agyToolRules,
  pruneAgySessions,
  resolveAgyStateDir,
  runAgyTurn,
} from '../plugins/stereo/src/runtime/agy-runner.ts';
import type { AgyTurnOptions } from '../plugins/stereo/src/runtime/agy-runner.ts';
import {
  acquireThreadReservation,
  releaseThreadReservation,
} from '../plugins/stereo/src/runtime/reservations.ts';
import { loadRoleAgentDefinition } from '../plugins/stereo/src/runtime/role-agents.ts';
import {
  agySessionRefusedForLogin,
  agySignedOut,
} from '../plugins/stereo/src/runtime/agy-availability.ts';
import { TURN_INACTIVITY_TIMEOUT_ENV } from '../plugins/stereo/src/runtime/turn-capture.ts';
import {
  readReservationRecord,
  threadReservationPath,
} from '../plugins/stereo/src/workspace/thread-lock-io.ts';
import {
  FAKE_AGY_PROMPT_USAGE,
  FAKE_AGY_VERSION,
  agyFixture,
  readFakeAgyState,
} from './fake-agy-fixture.ts';
import { makeTempDir, waitFor } from './helpers.ts';
import { withCodexHome } from './runtime-helpers.ts';

// The Antigravity runner on the fake `agy acp` server: how a session is
// opened and configured, what each role may do, how a refusal and an invalid
// answer are followed up, and how each way a run can end maps onto a turn
// result. No command here starts a broker.

const REVIEW_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  type: 'object',
  additionalProperties: false,
  required: ['acceptable', 'summary', 'fixes'],
  properties: {
    acceptable: { type: 'boolean' },
    summary: { type: 'string', minLength: 1 },
    fixes: { type: 'array', items: { type: 'string' } },
  },
};

function turn(
  fixture: ReturnType<typeof agyFixture>,
  options: Partial<AgyTurnOptions> = {},
): ReturnType<typeof runAgyTurn> {
  return runAgyTurn(fixture.repo, {
    binary: fixture.binary,
    model: 'gemini-4-hydrogen',
    effort: 'high',
    role: 'planner',
    prompt: 'Plan the change.',
    env: fixture.env,
    ...options,
  });
}

test("every role is told this runtime's tools in place of Claude Code's", () => {
  for (const role of [
    'planner',
    'plan-reviewer',
    'implementation-reviewer',
    'reviewer',
    'adversarial-reviewer',
    'implementer',
  ] as const) {
    // The role as Claude Code gets it: its own tool rules, no marker left.
    const own = loadRoleAgentDefinition(role).prompt;
    assert.doesNotMatch(own, /runtime-tools/, role);
    assert.match(own, /\b(Bash|Read, Glob)/, role);
    // The same role for Antigravity: none of those tool rules, its own instead.
    const forAgy = loadRoleAgentDefinition(role, { runtimeTools: agyToolRules(role) }).prompt;
    assert.doesNotMatch(forAgy, /runtime-tools|Use Read, Glob|Use Bash only/, role);
    assert.ok(forAgy.includes(`Operating rules:\n\n${agyToolRules(role)}\n`), role);
    // Everything outside the tool rules is the same text.
    assert.equal(forAgy.split('Operating rules:')[0], own.split('Operating rules:')[0], role);
  }
  assert.match(
    agyToolRules('reviewer'),
    /^- Work read-only\. File writes, MCP tools, and URL fetches are refused/,
  );
  assert.match(agyToolRules('reviewer'), /a refusal ends your turn/);
  assert.match(agyToolRules('implementation-reviewer'), /\n- Never edit files, commit, or push\./);
  assert.match(agyToolRules('implementer'), /^- Implement only the supplied plan and fix list\./);
  assert.match(agyToolRules('implementer'), /Your shell has no network in this run/);
  // The schema travels without its draft marker.
  assert.equal(
    agySchemaInstruction({ $schema: 'x', $id: 'y', type: 'object' }),
    'Return your final answer as exactly one JSON object that matches this JSON Schema, with no prose and no code fence around it:\n{"type":"object"}',
  );
});

test('a run opens an isolated session with the role appended, configures it, and reports the turn', async () => {
  const fixture = agyFixture();
  const progress: unknown[] = [];
  const result = await turn(fixture, { onProgress: (update) => progress.push(update) });

  assert.equal(result.status, 0, result.error?.message);
  assert.equal(result.error, null);
  assert.equal(result.finalMessage, 'Handled the requested task.');
  assert.equal(result.servedModel, 'gemini-4-hydrogen');
  assert.deepEqual(result.agy, { numTurns: 1, deniedActions: [] });
  assert.deepEqual(
    [result.touchedFiles, result.commandExecutions, result.lastEditOrder],
    [[], [], null],
  );
  // Cache reads count as input, as on the other runtimes.
  const usage = {
    totalTokens: 160,
    inputTokens: 140,
    cachedInputTokens: 40,
    cacheWriteInputTokens: 0,
    outputTokens: 20,
    reasoningOutputTokens: 5,
  };
  assert.equal(FAKE_AGY_PROMPT_USAGE.inputTokens + FAKE_AGY_PROMPT_USAGE.cachedReadTokens, 140);
  assert.deepEqual(result.tokenUsage, { job: usage, thread: usage, modelContextWindow: null });

  const [run] = readFakeAgyState(fixture.binDir).runs;
  assert.ok(run);
  assert.equal(result.threadId, run.session);
  assert.equal(run.cwd, fixture.repo);
  assert.equal(run.args[0], 'acp');
  // Antigravity's state for Stereo roles is the plugin's own, not ~/.gemini.
  assert.equal(run.flags['gemini-dir'], resolveAgyStateDir());
  assert.equal(run.flags.sandbox, undefined);
  assert.deepEqual(run.config, {
    model: 'gemini-4-hydrogen',
    thought_level: 'high',
    mode: 'default',
  });
  // The role is appended to the harness's system prompt; the brief is the prompt.
  assert.match(run.systemPrompt ?? '', /^You are the planner for/);
  assert.ok(run.systemPrompt?.includes(agyToolRules('planner')));
  assert.deepEqual(run.prompts, ['Plan the change.']);
  // The run's log sits in a marked temp directory, gone once it ends, and the
  // session's reservation is released.
  const runDir = path.dirname(String(run.flags['log-file']));
  assert.ok(path.basename(runDir).startsWith(AGY_TEMP_DIR_PREFIX));
  assert.equal(fs.existsSync(runDir), false);
  assert.equal(readReservationRecord(threadReservationPath(result.threadId as string)), null);

  // The answer is the text after the last tool call. A turn that ends on a
  // tool call, or with text only before one, has given none: the run asks
  // for it once.
  for (const behavior of ['trailing-call', 'narration-only']) {
    const asked = agyFixture(behavior);
    const completed = await turn(asked);
    assert.equal(completed.status, 0, behavior);
    assert.equal(completed.finalMessage, 'Handled the requested task.', behavior);
    assert.deepEqual(
      readFakeAgyState(asked.binDir).runs[0]?.prompts,
      [
        'Plan the change.',
        'Your turn ended without a final answer. Give your complete final answer now, without calling a tool after it.',
      ],
      behavior,
    );
  }

  const messages = progress.map((update) =>
    typeof update === 'string' ? update : (update as { message: string }).message,
  );
  assert.equal(messages[0], 'Starting Antigravity planner on gemini-4-hydrogen (effort high).');
  assert.ok(messages.includes(`Using read_file ${path.join(fixture.repo, 'README.md')}.`));
  assert.equal(messages.at(-1), 'Antigravity run finished (answered).');
  const started = progress.find(
    (update) => typeof update === 'object' && update !== null && 'childPid' in update,
  ) as { childPid: number };
  assert.equal(started.childPid, run.pid);
});

test('the companion checks a structured answer against the schema and asks again', async () => {
  // A valid object at once: one prompt, the brief with the schema after it.
  const direct = agyFixture();
  const valid = await turn(direct, {
    role: 'implementation-reviewer',
    outputSchema: REVIEW_SCHEMA,
  });
  assert.equal(valid.status, 0, valid.error?.message);
  assert.deepEqual(JSON.parse(valid.finalMessage), {
    acceptable: true,
    summary: 'Implementation matches the plan.',
    fixes: [],
  });
  const [prompt] = readFakeAgyState(direct.binDir).runs[0]?.prompts ?? [];
  assert.ok(
    prompt?.startsWith(
      'Plan the change.\n\n---\n\nReturn your final answer as exactly one JSON object',
    ),
  );
  assert.doesNotMatch(prompt ?? '', /\$schema/);

  // Prose first: the run names what is wrong and gets the object.
  const retried = agyFixture('invalid-then-valid');
  const second = await turn(retried, {
    role: 'implementation-reviewer',
    outputSchema: REVIEW_SCHEMA,
  });
  assert.equal(second.status, 0, second.error?.message);
  assert.equal(JSON.parse(second.finalMessage).acceptable, true);
  assert.equal(second.agy.numTurns, 2);
  const followUp = readFakeAgyState(retried.binDir).runs[0]?.prompts[1] ?? '';
  assert.match(
    followUp,
    /^Your answer does not match the required JSON Schema:\n- the answer is not a JSON object\n/,
  );
  // Both prompts count toward the job's usage.
  assert.equal(second.tokenUsage?.job.totalTokens, 320);

  // An answer that never matches fails the job after two corrections, and
  // says what is still wrong. That holds for prose and for an object that
  // parses but lacks the required fields. The answer stays in the result.
  const never = agyFixture('always-invalid');
  const third = await turn(never, { role: 'implementation-reviewer', outputSchema: REVIEW_SCHEMA });
  assert.equal(third.status, 1);
  assert.equal(
    third.error?.message,
    'Antigravity answer did not match the required JSON Schema after 2 corrections: the answer is not a JSON object.',
  );
  assert.equal(third.finalMessage, 'Here is my review: it looks fine to me.');
  assert.equal(third.agy.numTurns, 3);
  const shapeless = await turn(agyFixture('wrong-shape'), {
    role: 'implementation-reviewer',
    outputSchema: REVIEW_SCHEMA,
  });
  assert.equal(shapeless.status, 1);
  assert.equal(
    shapeless.error?.message,
    'Antigravity answer did not match the required JSON Schema after 2 corrections: $.acceptable is required; $.summary is required; $.fixes is required.',
  );
  assert.equal(shapeless.finalMessage, '{}');

  // A schema the companion cannot check in full never reaches the server.
  const unchecked = agyFixture();
  await assert.rejects(
    turn(unchecked, { outputSchema: { type: 'object', oneOf: [{ required: ['a'] }] } }),
    /^Error: An Antigravity run cannot check this output schema: oneOf at \$\. /,
  );
  await assert.rejects(
    turn(unchecked, { outputSchema: { type: 'array', items: { type: 'string' } } }),
    /^Error: An Antigravity run cannot check this output schema: its root must be `"type": "object"`\.$/,
  );
  assert.deepEqual(readFakeAgyState(unchecked.binDir).runs, []);

  // A call refused while the answer is being corrected is followed up like
  // any other refusal: each kind of follow-up has its own count.
  const corrected = agyFixture('refusal-in-correction');
  const fourth = await turn(corrected, {
    role: 'implementation-reviewer',
    outputSchema: REVIEW_SCHEMA,
  });
  assert.equal(fourth.status, 0, fourth.error?.message);
  assert.equal(JSON.parse(fourth.finalMessage).acceptable, true);
  assert.deepEqual(fourth.agy, { numTurns: 3, deniedActions: ['ls -la'] });
  assert.deepEqual(
    readFakeAgyState(corrected.binDir).runs[0]?.prompts.map((prompt) => prompt.slice(0, 26)),
    ['Plan the change.\n\n---\n\nRet', 'Your answer does not match', 'These calls were refused a'],
  );
});

test('a resume reopens the session by id, sends the brief alone, and an unknown session fails', async () => {
  const fixture = agyFixture();
  const first = await turn(fixture);
  const second = await turn(fixture, { prompt: 'Continue.', resumeConversationId: first.threadId });
  assert.equal(second.status, 0, second.error?.message);
  assert.equal(second.threadId, first.threadId);
  assert.equal(second.finalMessage, 'Resumed the prior session.');
  const resumed = readFakeAgyState(fixture.binDir).runs[1];
  assert.equal(resumed?.resumed, true);
  assert.equal(resumed?.session, first.threadId);
  // The session already holds the role: nothing is appended again.
  assert.equal(resumed?.systemPrompt, null);
  assert.deepEqual(resumed?.prompts, ['Continue.']);
  assert.equal(resumed?.config.mode, 'default');

  const unknown = await turn(fixture, { resumeConversationId: 'no-such-session' });
  assert.equal(unknown.status, 1);
  assert.equal(unknown.error?.message, 'Antigravity Session not found: no-such-session');
  assert.equal(unknown.threadId, 'no-such-session');
  assert.equal(readReservationRecord(threadReservationPath('no-such-session')), null);
});

test('a read-only role runs read-only git and granted commands; anything else is refused and followed up', async () => {
  const git = agyFixture('git-diff');
  const inspected = await turn(git, { role: 'reviewer' });
  assert.equal(inspected.status, 0, inspected.error?.message);
  assert.deepEqual(readFakeAgyState(git.binDir).runs[0]?.permissions, [
    { call: 'git diff', allowed: true },
  ]);
  assert.deepEqual(inspected.agy, { numTurns: 1, deniedActions: [] });
  assert.deepEqual(
    inspected.commandExecutions.map(({ durationMs: _durationMs, ...execution }) => execution),
    [{ command: 'git diff', cwd: git.repo, status: 'completed', exitCode: 0, order: 1 }],
  );

  // A command nobody granted is refused; the refusal ends the model's turn,
  // so the run says what stays refused and the role finishes.
  const ungranted = agyFixture('ungranted-command');
  const refused = await turn(ungranted, { role: 'reviewer' });
  assert.equal(refused.status, 0, refused.error?.message);
  assert.equal(refused.finalMessage, 'Continued without the refused call.');
  assert.deepEqual(refused.agy, { numTurns: 2, deniedActions: ['ls -la'] });
  assert.equal(refused.commandExecutions[0]?.status, 'denied');
  assert.equal(refused.commandExecutions[0]?.exitCode, null);
  assert.equal(
    readFakeAgyState(ungranted.binDir).runs[0]?.prompts[1],
    'These calls were refused and stay refused:\n- ls -la (this role runs only read-only git inspection as one plain command, and the commands it was granted)\nDo not try them again or work around them. Continue the task without them and give your complete answer.',
  );

  // The same command, granted for this run, runs; a different one does not.
  const granted = agyFixture('granted-command');
  const ran = await turn(granted, {
    role: 'implementation-reviewer',
    allowedCommands: ['npm test'],
  });
  assert.equal(ran.status, 0, ran.error?.message);
  assert.deepEqual(ran.agy, { numTurns: 1, deniedActions: [] });
  assert.equal(ran.commandExecutions[0]?.exitCode, 0);
  const narrower = await turn(granted, {
    role: 'implementation-reviewer',
    allowedCommands: ['npm run lint'],
  });
  assert.deepEqual(narrower.agy.deniedActions, ['npm test']);

  // A turn a refusal cut short left no answer, whatever text came before the
  // call: a role that never stops asking fails the job.
  const asking = agyFixture('keeps-asking');
  const unfinished = await turn(asking, { role: 'reviewer' });
  assert.equal(unfinished.status, 1);
  assert.equal(unfinished.finalMessage, '');
  assert.equal(
    unfinished.error?.message,
    'Antigravity kept asking for calls it was refused (ls -la) and did not finish.',
  );
  assert.equal(unfinished.agy.numTurns, 4);

  // A read-only role never writes.
  const writer = agyFixture('reviewer-write');
  const kept = await turn(writer, { role: 'reviewer' });
  assert.equal(kept.status, 0, kept.error?.message);
  assert.deepEqual(kept.agy.deniedActions, [path.join(writer.repo, 'review-notes.txt')]);
  assert.deepEqual(kept.touchedFiles, []);
});

test('the implementer edits inside its directory under the sandbox, and its edits and commands are recorded', async () => {
  const fixture = agyFixture('failing-command');
  const result = await turn(fixture, { role: 'implementer', prompt: 'Implement the plan.' });
  assert.equal(result.status, 0, result.error?.message);
  const [run] = readFakeAgyState(fixture.binDir).runs;
  // Its commands run in the CLI's sandbox, and its edits need no question.
  assert.equal(run?.flags.sandbox, true);
  assert.equal(run?.config.mode, 'accept-edits');
  assert.ok(run?.systemPrompt?.includes(agyToolRules('implementer')));
  assert.deepEqual(run?.permissions, [
    { call: 'npm test', allowed: true },
    { call: 'npm run lint', allowed: true },
  ]);

  // Edits and commands are numbered together in call order; a planning call
  // (`update_steps`) is neither.
  assert.deepEqual(result.touchedFiles, [
    path.join(fixture.repo, 'README.md'),
    path.join(fixture.repo, 'notes.txt'),
  ]);
  assert.equal(result.lastEditOrder, 2);
  assert.deepEqual(
    result.commandExecutions.map(({ durationMs: _durationMs, ...execution }) => execution),
    [
      { command: 'npm test', cwd: fixture.repo, status: 'completed', exitCode: 0, order: 3 },
      {
        command: 'npm run lint',
        cwd: fixture.repo,
        status: 'completed',
        exitCode: 2,
        order: 4,
        output: 'lint failed: unused variable',
      },
    ],
  );

  // A command keeps the directory its call named and the number it started
  // with. One that overlaps an edit, whichever started first, did not verify
  // that edit: the last edit's order is never below such a command's.
  const overlapping = agyFixture('overlapping-edit');
  const overlapped = await turn(overlapping, { role: 'implementer' });
  assert.equal(overlapped.status, 0, overlapped.error?.message);
  assert.deepEqual(
    overlapped.commandExecutions.map((execution) => [
      execution.command,
      execution.cwd,
      execution.order,
    ]),
    [
      ['npm test', overlapping.repo, 3],
      ['npm run build', path.join(overlapping.repo, 'packages', 'app'), 4],
      ['npm run check', overlapping.repo, 7],
    ],
  );
  assert.equal(overlapped.lastEditOrder, 7);
  assert.ok(overlapped.touchedFiles.includes(path.join(overlapping.repo, 'late.txt')));

  // A write outside the working directory is refused and followed up.
  const outside = agyFixture('outside-write');
  const followed = await turn(outside, { role: 'implementer' });
  assert.equal(followed.status, 0, followed.error?.message);
  assert.equal(followed.finalMessage, 'Finished without the refused write.');
  assert.deepEqual(followed.agy, { numTurns: 2, deniedActions: ['/etc/stereo-outside.txt'] });
  assert.ok(!followed.touchedFiles.includes('/etc/stereo-outside.txt'));

  // A role that keeps asking gives no answer: the job fails and says why.
  const stubborn = agyFixture('keeps-refusing');
  const failed = await turn(stubborn, { role: 'implementer' });
  assert.equal(failed.status, 1);
  assert.equal(
    failed.error?.message,
    'Antigravity kept asking for calls it was refused (/etc/stereo-outside.txt) and did not finish; the working tree may be incomplete.',
  );
  assert.equal(failed.agy.numTurns, 4);
  assert.deepEqual(failed.touchedFiles, [
    path.join(stubborn.repo, 'README.md'),
    path.join(stubborn.repo, 'notes.txt'),
  ]);
});

test('a session is reserved with its child while it runs, fresh or resumed', async () => {
  for (const resume of [false, true]) {
    const fixture = agyFixture('interruptible');
    let session = 'held-session';
    if (resume) {
      // The fake resumes only a session it has seen.
      fs.writeFileSync(
        path.join(fixture.binDir, 'fake-agy-state.json'),
        JSON.stringify({ runs: [], sessions: { [session]: 1 }, modelFetches: 0 }),
      );
    }
    const running = turn(fixture, resume ? { resumeConversationId: session } : {});
    await waitFor(() => (readFakeAgyState(fixture.binDir).runs[0]?.prompts.length ?? 0) === 1);
    const [run] = readFakeAgyState(fixture.binDir).runs;
    session = run?.session as string;
    // The lock names the child: a later run that finds this owner dead still
    // refuses the session while the child may be driving it.
    await waitFor(
      () => readReservationRecord(threadReservationPath(session))?.childPid === run?.pid,
    );
    assert.equal(
      typeof readReservationRecord(threadReservationPath(session))?.childPidStart,
      'string',
      String(resume),
    );
    process.kill(run?.pid as number, 'SIGTERM');
    const result = await running;
    assert.equal(result.status, 1, String(resume));
    assert.match(result.error?.message ?? '', /^Antigravity exited with /, String(resume));
    assert.equal(readReservationRecord(threadReservationPath(session)), null, String(resume));
  }
});

test('every way a run fails is a failed turn that says why', async () => {
  const cases: Array<[string, RegExp]> = [
    ['error-result', /^Antigravity quota exhausted for this account$/],
    ['signed-out', /^Antigravity is not signed in: run `agy` once and sign in\.$/],
    ['empty-response', /^Antigravity run reported no answer\.$/],
    [
      'die-mid-run',
      /^Antigravity exited with code 1 before answering; stderr: fatal: the run crashed$/,
    ],
  ];
  for (const [behavior, message] of cases) {
    const fixture = agyFixture(behavior);
    const result = await turn(fixture);
    assert.equal(result.status, 1, behavior);
    assert.equal(result.finalMessage, '', behavior);
    assert.match(result.error?.message ?? '', message, behavior);
    const run = readFakeAgyState(fixture.binDir).runs[0];
    assert.equal(fs.existsSync(path.dirname(String(run?.flags['log-file']))), false, behavior);
    assert.equal(
      readReservationRecord(threadReservationPath(String(run?.session))),
      null,
      behavior,
    );
  }

  // A server that reports another effort than the one asked for never gets
  // the brief: the run does not go on at a tier nobody chose.
  const ignored = agyFixture('config-ignored');
  const wrongTier = await turn(ignored);
  assert.equal(wrongTier.status, 1);
  assert.equal(
    wrongTier.error?.message,
    'Antigravity did not confirm thought_level high (it reports medium)',
  );
  const quiet = agyFixture('config-silent');
  const unconfirmed = await turn(quiet);
  assert.equal(
    unconfirmed.error?.message,
    'Antigravity did not confirm model gemini-4-hydrogen (it reports nothing)',
  );
  assert.deepEqual(readFakeAgyState(quiet.binDir).runs[0]?.prompts, []);
  assert.deepEqual(readFakeAgyState(ignored.binDir).runs[0]?.prompts, []);
  const unlisted = await turn(agyFixture(), { effort: 'max' });
  assert.equal(
    unlisted.error?.message,
    'Antigravity Thinking level "max" is not offered for model "Gemini 4 Hydrogen"',
  );

  // A turn the server cut short is no answer, whatever text it left.
  const cut = await turn(agyFixture('max-tokens'));
  assert.equal(cut.status, 1);
  assert.equal(cut.error?.message, 'Antigravity stopped before finishing (max_tokens).');
  assert.equal(cut.finalMessage, 'Handled the requested task.');
  assert.equal(cut.agy.numTurns, 1);
  const cutWrite = await turn(agyFixture('max-tokens'), { role: 'implementer' });
  assert.equal(
    cutWrite.error?.message,
    'Antigravity stopped before finishing (max_tokens); the working tree may be incomplete.',
  );

  // A server that goes silent is stopped, and the failure says for how long.
  const silent = agyFixture('interruptible');
  const stalled = await turn(silent, {
    env: { ...silent.env, [TURN_INACTIVITY_TIMEOUT_ENV]: '400' },
  });
  assert.equal(stalled.status, 1);
  assert.equal(stalled.error?.message, 'Antigravity produced no output for 400 ms and was stopped');

  const missing = await turn(agyFixture(), { binary: path.join(makeTempDir(), 'no-such-agy') });
  assert.equal(missing.status, 1);
  assert.match(missing.error?.message ?? '', /^Antigravity could not start /);
});

test('sessions nothing has used for a month are removed, at most once a day', () => {
  const stateDir = makeTempDir();
  const data = path.join(stateDir, 'antigravity-cli');
  for (const directory of ['conversations', 'annotations', 'brain']) {
    fs.mkdirSync(path.join(data, directory), { recursive: true });
  }
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  const session = (id: string, ageDays: number, walAgeDays: number | null = null): void => {
    const database = path.join(data, 'conversations', `${id}.db`);
    const files = [database, path.join(data, 'annotations', `${id}.pbtxt`)];
    fs.mkdirSync(path.join(data, 'brain', id));
    fs.writeFileSync(path.join(data, 'brain', id, 'notes.md'), 'x');
    for (const file of files) {
      fs.writeFileSync(file, 'x');
      fs.utimesSync(file, (now - ageDays * day) / 1000, (now - ageDays * day) / 1000);
    }
    if (walAgeDays !== null) {
      fs.writeFileSync(`${database}-wal`, 'x');
      const at = (now - walAgeDays * day) / 1000;
      fs.utimesSync(`${database}-wal`, at, at);
    }
  };
  const [old, recent, inUse, held] = [1, 2, 3, 4].map(
    (digit) => `${String(digit).repeat(8)}-aaaa-bbbb-cccc-${String(digit).repeat(12)}`,
  ) as [string, string, string, string];
  session(old, 40);
  session(recent, 20);
  // An old database whose write-ahead log was written yesterday is in use.
  session(inUse, 40, 1);
  // An old session a run holds right now.
  session(held, 40);
  fs.writeFileSync(path.join(data, 'conversations', 'not-a-session.db'), 'x');
  fs.utimesSync(path.join(data, 'conversations', 'not-a-session.db'), 0, 0);
  const reservation = acquireThreadReservation(held, { jobId: null });
  try {
    assert.deepEqual(pruneAgySessions(stateDir, { now }), [old]);
  } finally {
    releaseThreadReservation(reservation);
  }
  assert.deepEqual(fs.readdirSync(path.join(data, 'conversations')).sort(), [
    `${recent}.db`,
    `${inUse}.db`,
    `${inUse}.db-wal`,
    `${held}.db`,
    'not-a-session.db',
  ]);
  assert.deepEqual(fs.readdirSync(path.join(data, 'brain')).sort(), [recent, inUse, held]);
  assert.deepEqual(fs.readdirSync(path.join(data, 'annotations')).length, 3);

  // Within the day nothing is looked at again; after it, the held one goes.
  assert.deepEqual(pruneAgySessions(stateDir, { now: now + day / 2 }), []);
  assert.deepEqual(pruneAgySessions(stateDir, { now: now + 2 * day }), [held]);
  // Nothing is left reserved by the pass itself.
  for (const id of [old, recent, inUse, held]) {
    assert.equal(readReservationRecord(threadReservationPath(id)), null, id);
  }
  // A directory with no such layout, or none at all, is left alone.
  assert.deepEqual(pruneAgySessions(makeTempDir(), { now }), []);
  assert.deepEqual(pruneAgySessions(path.join(makeTempDir(), 'missing'), { now }), []);
});

test(
  'the clean-up never follows a linked directory out of the state directory',
  { skip: process.platform === 'win32' },
  () => {
    const id = '55555555-aaaa-bbbb-cccc-555555555555';
    const old = (file: string): void => {
      fs.writeFileSync(file, 'x');
      fs.utimesSync(file, 0, 0);
    };
    for (const linked of ['brain', 'annotations', 'conversations', 'antigravity-cli']) {
      const stateDir = makeTempDir();
      const elsewhere = makeTempDir();
      const data = path.join(stateDir, 'antigravity-cli');
      // Someone else's files, under the same names a session's would have.
      fs.mkdirSync(path.join(elsewhere, id));
      old(path.join(elsewhere, id, 'notes.md'));
      old(path.join(elsewhere, `${id}.pbtxt`));
      old(path.join(elsewhere, `${id}.db`));
      if (linked === 'antigravity-cli') {
        for (const directory of ['conversations', 'annotations', 'brain']) {
          fs.mkdirSync(path.join(elsewhere, directory));
        }
        old(path.join(elsewhere, 'conversations', `${id}.db`));
        fs.symlinkSync(elsewhere, data);
      } else {
        for (const directory of ['conversations', 'annotations', 'brain']) {
          if (directory === linked) {
            fs.mkdirSync(data, { recursive: true });
            fs.symlinkSync(elsewhere, path.join(data, directory));
          } else {
            fs.mkdirSync(path.join(data, directory), { recursive: true });
          }
        }
        if (linked !== 'conversations') {
          old(path.join(data, 'conversations', `${id}.db`));
        }
      }
      const before = fs.readdirSync(elsewhere, { recursive: true }).sort();
      assert.deepEqual(pruneAgySessions(stateDir), [], linked);
      assert.deepEqual(fs.readdirSync(elsewhere, { recursive: true }).sort(), before, linked);
    }
    // The once-a-day marker is replaced, never written through: a link in
    // its place leaves the file it names as it was.
    const marked = makeTempDir();
    const victim = path.join(makeTempDir(), 'keep.txt');
    fs.writeFileSync(victim, 'important');
    fs.utimesSync(victim, 0, 0);
    fs.symlinkSync(victim, path.join(marked, '.stereo-pruned'));
    assert.deepEqual(pruneAgySessions(marked), []);
    assert.equal(fs.readFileSync(victim, 'utf8'), 'important');
    assert.equal(fs.statSync(victim).mtimeMs, 0);
    assert.equal(fs.lstatSync(path.join(marked, '.stereo-pruned')).isFile(), true);
    assert.deepEqual(fs.readdirSync(marked), ['.stereo-pruned']);

    // The state directory itself may be reached through a link (a temp
    // directory often is): its own files are still removed.
    const real = makeTempDir();
    const link = path.join(makeTempDir(), 'state');
    fs.symlinkSync(real, link);
    for (const directory of ['conversations', 'annotations', 'brain']) {
      fs.mkdirSync(path.join(real, 'antigravity-cli', directory), { recursive: true });
    }
    old(path.join(real, 'antigravity-cli', 'conversations', `${id}.db`));
    assert.deepEqual(pruneAgySessions(link), [id]);
  },
);

test("only the CLI's own answers count as a missing login", () => {
  for (const signedOut of [
    'Error: Please sign in to view available models. Launch the CLI without arguments to sign in.',
    'Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.',
    '  error: please sign in to continue',
    'Please sign in to view account usage.',
  ]) {
    assert.equal(agySignedOut(signedOut), true, signedOut);
  }
  for (const other of [
    'HTTP 407 Proxy Authentication Required',
    'error: authentication required',
    'request failed: the server said: Please sign in to the proxy',
    'timed out after 5000 ms',
    '',
    null,
    undefined,
  ]) {
    assert.equal(agySignedOut(other), false, String(other));
  }
  assert.equal(
    agySessionRefusedForLogin({ code: -32000, message: 'Authentication required' }),
    true,
  );
  for (const other of [
    { code: -32000, message: 'HTTP 407 Proxy Authentication Required' },
    { code: -32603, message: 'Authentication required' },
    { code: null, message: 'Authentication required' },
    { message: 'Antigravity exited with code 1 before answering' },
  ]) {
    assert.equal(agySessionRefusedForLogin(other), false, JSON.stringify(other));
  }
});

test('availability reads the version, and the model list is fetched, cached, and reused while fresh', () => {
  const fixture = agyFixture();
  resetAgyAvailabilityCache();
  assert.deepEqual(getAgyAvailability(fixture.repo, { env: fixture.env }), {
    available: true,
    detail: FAKE_AGY_VERSION,
    version: FAKE_AGY_VERSION,
    binary: 'agy',
  });
  withCodexHome(makeTempDir(), () => {
    const fetched = refreshAgyCatalog(fixture.repo, { env: fixture.env });
    assert.equal(fetched.source, 'companion');
    assert.deepEqual(
      fetched.models.map((model) => model.id),
      ['gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.7-flash', 'gemini-pro-orchestrator'],
    );
    assert.equal(refreshAgyCatalog(fixture.repo, { env: fixture.env }), fetched);
    assert.equal(readFakeAgyState(fixture.binDir).modelFetches, 1, 'a fresh list is not refetched');
    refreshAgyCatalog(fixture.repo, { env: fixture.env, force: true });
    assert.equal(readFakeAgyState(fixture.binDir).modelFetches, 2);
  });

  const old = agyFixture('old-version');
  resetAgyAvailabilityCache();
  const tooOld = getAgyAvailability(old.repo, { env: old.env });
  assert.equal(tooOld.available, false);
  assert.equal(
    tooOld.detail,
    `1.4.0; Antigravity roles need agy ${AGY_MIN_VERSION} or newer (run \`agy update\`)`,
  );

  for (const [behavior, reason] of [
    ['models-fail', 'error: could not reach the model service'],
    ['models-empty', 'Fetching available models...'],
  ] as const) {
    const failing = agyFixture(behavior);
    resetAgyAvailabilityCache();
    withCodexHome(makeTempDir(), () => {
      const catalog = refreshAgyCatalog(failing.repo, { env: failing.env });
      assert.equal(catalog.source, 'builtin', behavior);
      assert.equal(catalog.fetchFailure, reason, behavior);
      assert.equal(loadAgyCatalog(), catalog, behavior);
    });
  }
  resetAgyAvailabilityCache();
});
