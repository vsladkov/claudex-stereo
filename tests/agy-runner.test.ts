import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import test from 'node:test';

import { loadAgyCatalog } from '../plugins/stereo/src/models/agy-models.ts';
import { describeWorkingTree } from '../plugins/stereo/src/platform/git.ts';
import {
  AGY_MIN_VERSION,
  getAgyAvailability,
  refreshAgyCatalog,
  resetAgyAvailabilityCache,
} from '../plugins/stereo/src/runtime/agy-availability.ts';
import {
  AGY_IMPLEMENTER_SETTINGS,
  AGY_TEMP_DIR_PREFIX,
  agyToolRules,
  buildAgyArgs,
  buildAgyPrompt,
  runAgyTurn,
} from '../plugins/stereo/src/runtime/agy-runner.ts';
import type { AgyTurnOptions } from '../plugins/stereo/src/runtime/agy-runner.ts';
import { loadRoleAgentDefinition } from '../plugins/stereo/src/runtime/role-agents.ts';
import {
  readReservationRecord,
  threadReservationPath,
} from '../plugins/stereo/src/workspace/thread-lock-io.ts';
import { FAKE_AGY_VERSION, agyFixture, readFakeAgyState } from './fake-agy-fixture.ts';
import { makeTempDir, waitFor } from './helpers.ts';
import { withCodexHome } from './runtime-helpers.ts';

// The Antigravity runner on the fake `agy`: the flags and files a run passes,
// the role preamble, the read-only settings, and how each way a run can end
// maps onto a turn result. No command here starts a broker.

// Every action but reading files: a deny outranks whatever the user allowed.
const READ_ONLY_DENY = [
  'write_file(*)',
  'command(*)',
  'unsandboxed(*)',
  'mcp(*)',
  'read_url(*)',
  'execute_url(*)',
  'download_url(*)',
];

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

test('buildAgyArgs passes the model and its effort apart, and the run files by path', () => {
  assert.deepEqual(
    buildAgyArgs({
      model: 'gemini-4-hydrogen',
      effort: 'high',
      settingsFile: '/t/settings.json',
      logFile: '/t/agy.log',
      schemaFile: '/t/schema.json',
      resumeConversationId: 'conv-1',
    }),
    [
      '--model',
      'gemini-4-hydrogen',
      '--effort',
      'high',
      '--settings',
      '/t/settings.json',
      '--log-file',
      '/t/agy.log',
      '--json-schema',
      '/t/schema.json',
      '--conversation',
      'conv-1',
    ],
  );
  assert.deepEqual(
    buildAgyArgs({
      model: 'gemini-pro-orchestrator',
      effort: null,
      settingsFile: 's',
      logFile: 'l',
      schemaFile: null,
    }),
    ['--model', 'gemini-pro-orchestrator', '--settings', 's', '--log-file', 'l'],
  );
});

test('the tool rules name this runtime, and the prompt opens with the role or resumes with the files', () => {
  const note = 'The tree is in /t/working-tree.md.';
  const rules = agyToolRules('planner', [note]);
  assert.match(
    rules,
    /^- Work read-only\. In this run file writes, shell commands \(git included\), MCP tools, and URL fetches are refused: do not attempt them\.\n/,
  );
  assert.match(
    rules,
    /\n- You cannot run git\. The tree is in \/t\/working-tree\.md\. Read that file instead\. /,
  );
  assert.doesNotMatch(rules, /granted_commands/);
  // Two files are "those files"; none says nothing was collected.
  assert.match(
    agyToolRules('reviewer', [note, 'The diff is in /t/d.']),
    / Read those files instead\. /,
  );
  assert.match(
    agyToolRules('planner', []),
    /\n- You cannot run git\. No git state was collected for this run\. /,
  );
  // The implementation reviewer is told how to read its brief without commands.
  const reviewerRules = agyToolRules('implementation-reviewer', [note]);
  assert.match(reviewerRules, /\n- Never edit files, commit, or push\.\n/);
  assert.match(reviewerRules, /`granted_commands` block is `none` for you/);

  const input = { rolePrompt: 'ROLE', toolRules: 'RULES', fileNotes: [note], prompt: 'BRIEF' };
  assert.equal(buildAgyPrompt({ ...input, resuming: false }), 'ROLE\n\n---\n\nBRIEF');
  // Without a role the rules open the conversation themselves.
  assert.equal(
    buildAgyPrompt({ ...input, rolePrompt: null, resuming: false }),
    'RULES\n\n---\n\nBRIEF',
  );
  // A resume holds the role already: this turn's files, then the brief.
  assert.equal(buildAgyPrompt({ ...input, resuming: true }), `${note}\n\n---\n\nBRIEF`);
  assert.equal(buildAgyPrompt({ ...input, fileNotes: [], resuming: true }), 'BRIEF');
});

test("every read-only role is told this runtime's tools in place of Claude Code's", () => {
  for (const role of [
    'planner',
    'plan-reviewer',
    'implementation-reviewer',
    'reviewer',
    'adversarial-reviewer',
  ] as const) {
    // The role as Claude Code gets it: its own tool rules, no marker left.
    const own = loadRoleAgentDefinition(role).prompt;
    assert.doesNotMatch(own, /runtime-tools/, role);
    assert.match(own, /\b(Bash|Read, Glob)/, role);
    // The same role for Antigravity: none of those tool names, its rules instead.
    const forAgy = loadRoleAgentDefinition(role, { runtimeTools: agyToolRules(role, []) }).prompt;
    assert.doesNotMatch(forAgy, /runtime-tools|\bBash\b|\bGlob\b|\bGrep\b/, role);
    assert.match(forAgy, /Operating rules:\n\n- Work read-only\. In this run file writes/, role);
    // Everything outside the tool rules is the same text.
    assert.equal(forAgy.split('Operating rules:')[0], own.split('Operating rules:')[0], role);
  }
});

test('a run sends the prompt on stdin, contains the role read-only, and reports the turn', async () => {
  const fixture = agyFixture();
  // Uncommitted work the role cannot ask git about.
  fs.writeFileSync(path.join(fixture.repo, 'README.md'), 'changed line\n');
  fs.writeFileSync(path.join(fixture.repo, 'notes.txt'), 'an untracked note\n');
  const progress: unknown[] = [];
  const result = await turn(fixture, { onProgress: (update) => progress.push(update) });

  assert.equal(result.status, 0, result.error?.message);
  assert.equal(result.error, null);
  assert.equal(result.finalMessage, 'Handled the requested task.');
  assert.equal(result.servedModel, 'gemini-4-hydrogen');
  assert.deepEqual(result.agy, { numTurns: 1, deniedActions: [] });
  // Cache reads count as input, as on the other runtimes.
  const usage = {
    totalTokens: 160,
    inputTokens: 140,
    cachedInputTokens: 40,
    cacheWriteInputTokens: 0,
    outputTokens: 20,
    reasoningOutputTokens: 5,
  };
  assert.deepEqual(result.tokenUsage, { job: usage, thread: usage, modelContextWindow: null });

  const [run] = readFakeAgyState(fixture.binDir).runs;
  assert.ok(run);
  assert.equal(result.threadId, Object.keys(readFakeAgyState(fixture.binDir).conversations)[0]);
  assert.equal(run.cwd, fixture.repo);
  assert.equal(run.flags['input-format'], 'stream-json');
  assert.equal(run.flags['output-format'], 'stream-json');
  assert.equal(run.model, 'gemini-4-hydrogen');
  assert.equal(run.effort, 'high');
  assert.equal(run.conversation, null);
  assert.equal(run.jsonSchema, null);
  assert.deepEqual(run.settings, { permissions: { deny: READ_ONLY_DENY } });
  // The prompt never rides the command line: it is the one stdin event.
  assert.ok(!run.args.some((arg) => arg.includes('Plan the change.')));
  assert.equal(JSON.parse(run.stdin).event, 'user');
  assert.match(run.prompt, /planner/);
  assert.match(run.prompt, /- Work read-only\. In this run file writes/);
  assert.doesNotMatch(run.prompt, /\bBash\b|\bGlob\b/);
  assert.ok(run.prompt.endsWith('\n\n---\n\nPlan the change.'));
  // The run's files sit in a marked temp directory, gone once it ends, and
  // the conversation's reservation is released.
  const runDir = path.dirname(String(run.flags.settings));
  assert.ok(path.basename(runDir).startsWith(AGY_TEMP_DIR_PREFIX));
  assert.equal(path.dirname(String(run.flags['log-file'])), runDir);
  // The role is handed the tree's uncommitted state as a file beside them.
  assert.ok(
    run.prompt.includes(
      `and the recent commits) is in ${path.join(runDir, 'working-tree.md')}. Read that file instead.`,
    ),
  );
  assert.match(run.workingTree ?? '', /## Recent Commits\n\n[0-9a-f]{7,} \d{4}-\d\d-\d\d /);
  assert.match(run.workingTree ?? '', /\+changed line\n/);
  assert.match(run.workingTree ?? '', /notes\.txt/);
  assert.match(run.workingTree ?? '', /an untracked note/);
  assert.equal(fs.existsSync(runDir), false);
  assert.equal(readReservationRecord(threadReservationPath(result.threadId as string)), null);

  const messages = progress.map((update) =>
    typeof update === 'string' ? update : (update as { message: string }).message,
  );
  assert.equal(messages[0], 'Starting Antigravity planner on gemini-4-hydrogen (effort high).');
  assert.ok(messages.includes('Using read_file README.md.'));
  assert.equal(messages.at(-1), 'Antigravity run finished (SUCCESS).');
  const started = progress.find(
    (update) => typeof update === 'object' && update !== null && 'childPid' in update,
  ) as { childPid: number };
  assert.equal(started.childPid, run.pid);
});

test('a schema is passed as a file and the structured answer is the final message', async () => {
  const fixture = agyFixture();
  const schema = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    properties: { acceptable: { type: 'boolean' } },
  };
  const result = await turn(fixture, { role: 'implementation-reviewer', outputSchema: schema });
  assert.equal(result.status, 0, result.error?.message);
  assert.deepEqual(JSON.parse(result.finalMessage), {
    acceptable: true,
    summary: 'Implementation matches the plan.',
    fixes: [],
  });
  assert.deepEqual(readFakeAgyState(fixture.binDir).runs[0]?.jsonSchema, schema);
});

test('a resume names the conversation, sends the brief alone, and ignores a stale structured answer', async () => {
  const fixture = agyFixture();
  const first = await turn(fixture);
  const second = await turn(fixture, {
    prompt: 'Continue.',
    resumeConversationId: first.threadId,
  });
  assert.equal(second.status, 0, second.error?.message);
  assert.equal(second.threadId, first.threadId);
  // The fake repeats an earlier structured output, as the CLI does: a run
  // that named no schema answers with its text.
  assert.equal(second.finalMessage, 'Resumed the prior conversation.');
  assert.deepEqual(second.agy, { numTurns: 2, deniedActions: [] });
  // The job counts this run; the thread counts the conversation.
  assert.equal(second.tokenUsage?.job.totalTokens, 160);
  assert.equal(second.tokenUsage?.thread.totalTokens, 320);
  const resumed = readFakeAgyState(fixture.binDir).runs[1];
  assert.equal(resumed?.conversation, first.threadId);
  // No role and no tool rules again: this turn's working-tree file, then the brief.
  const resumedDir = path.dirname(String(resumed?.flags.settings));
  assert.equal(
    resumed?.prompt,
    `The working tree's state as of this turn (git status, the staged and unstaged diffs, the untracked files, and the recent commits) is in ${path.join(resumedDir, 'working-tree.md')}.\n\n---\n\nContinue.`,
  );
  // A caller that supplies its own evidence asks for no working-tree file,
  // and the files it hands over are written beside the settings and named.
  const bare = await turn(fixture, {
    workingTree: false,
    files: [{ name: 'review-target.diff', content: 'THE DIFF', note: 'The complete diff' }],
  });
  assert.equal(bare.status, 0, bare.error?.message);
  const bareRun = readFakeAgyState(fixture.binDir).runs[2];
  assert.equal(bareRun?.workingTree, null);
  assert.doesNotMatch(bareRun?.prompt ?? '', /working-tree\.md/);
  const bareDir = path.dirname(String(bareRun?.flags.settings));
  assert.ok(
    bareRun?.prompt.includes(
      `The complete diff is in ${path.join(bareDir, 'review-target.diff')}. Read that file instead.`,
    ),
  );
  assert.equal(bareRun?.files['review-target.diff'], 'THE DIFF');
});

test('a fresh conversation is reserved with its child while it runs, like a resumed one', async () => {
  for (const resume of [false, true]) {
    const fixture = agyFixture('interruptible');
    const running = turn(fixture, resume ? { resumeConversationId: 'conv-held' } : {});
    await waitFor(() => readFakeAgyState(fixture.binDir).runs.length === 1);
    const [run] = readFakeAgyState(fixture.binDir).runs;
    const conversation = Object.keys(readFakeAgyState(fixture.binDir).conversations)[0] as string;
    // The lock names the child: a later run that finds this owner dead still
    // refuses the conversation while the child may be driving it.
    await waitFor(
      () => readReservationRecord(threadReservationPath(conversation))?.childPid === run?.pid,
    );
    assert.equal(
      typeof readReservationRecord(threadReservationPath(conversation))?.childPidStart,
      'string',
      String(resume),
    );
    process.kill(run?.pid as number, 'SIGTERM');
    const result = await running;
    assert.equal(result.status, 1, String(resume));
    assert.equal(readReservationRecord(threadReservationPath(conversation)), null, String(resume));
  }
});

test('a run starts without its working-tree file only outside a repository; a git failure stops it', async () => {
  // No repository: there is no uncommitted state to hand over.
  const plain = agyFixture();
  const outside = await turn({ ...plain, repo: makeTempDir() });
  assert.equal(outside.status, 0, outside.error?.message);
  const [outsideRun] = readFakeAgyState(plain.binDir).runs;
  assert.equal(outsideRun?.workingTree, null);
  assert.doesNotMatch(outsideRun?.prompt ?? '', /working-tree\.md/);

  // A repository git cannot read: the role would judge changes it never saw.
  const broken = agyFixture();
  fs.writeFileSync(path.join(broken.repo, '.git', 'index'), 'not an index');
  await assert.rejects(
    turn(broken, { resumeConversationId: 'conv-broken' }),
    /^Error: Could not collect the working tree's changes for the Antigravity role: /,
  );
  assert.deepEqual(readFakeAgyState(broken.binDir).runs, [], 'the CLI never started');
  assert.equal(readReservationRecord(threadReservationPath('conv-broken')), null);
  // A caller that supplies the evidence itself is not stopped by it.
  const supplied = await turn(broken, { workingTree: false });
  assert.equal(supplied.status, 0, supplied.error?.message);
});

test('a working tree too large to describe in full keeps its summary and says the diffs were left out', () => {
  const { repo } = agyFixture();
  fs.writeFileSync(path.join(repo, 'README.md'), 'a changed line\n');
  const full = describeWorkingTree(repo) ?? '';
  assert.match(full, /## Unstaged Diff\n\n[\s\S]*\+a changed line/);
  assert.doesNotMatch(full, /Diffs Omitted/);
  const capped = describeWorkingTree(repo, { maxDiffBytes: 10 }) ?? '';
  assert.doesNotMatch(capped, /\+a changed line/);
  assert.match(capped, /## Changed Files\n\nREADME\.md\n/);
  assert.match(
    capped,
    /## Diffs Omitted\n\nThe staged and unstaged diffs are over 10 bytes and were left out/,
  );
  assert.match(capped, /## Recent Commits\n/);
});

test('every way a run fails is a failed turn that says why', async () => {
  const cases: Array<[string, RegExp, string[]]> = [
    [
      'denied',
      /^Antigravity refused a tool call it could not ask about \(command\) and reported no answer\.$/,
      ['command'],
    ],
    ['error-result', /^Antigravity run ended with ERROR: quota exhausted for this account$/, []],
    ['empty-response', /^Antigravity run reported no answer\.$/, []],
    [
      'die-mid-run',
      /^Antigravity exited with code 1 before reporting a result; stderr: fatal: the run crashed$/,
      [],
    ],
  ];
  for (const [behavior, message, denied] of cases) {
    const fixture = agyFixture(behavior);
    const result = await turn(fixture);
    assert.equal(result.status, 1, behavior);
    assert.equal(result.finalMessage, '', behavior);
    assert.match(result.error?.message ?? '', message, behavior);
    assert.deepEqual(result.agy.deniedActions, denied, behavior);
    const run = readFakeAgyState(fixture.binDir).runs[0];
    assert.equal(fs.existsSync(path.dirname(String(run?.flags.settings))), false, behavior);
  }
});

test('the implementer runs under the sandbox with every command allowed, and its edits and commands are recorded', async () => {
  const fixture = agyFixture('failing-command');
  const result = await turn(fixture, { role: 'implementer', prompt: 'Implement the plan.' });
  assert.equal(result.status, 0, result.error?.message);
  const [run] = readFakeAgyState(fixture.binDir).runs;
  // No narrower grant would confine anything, and the shell has no network.
  assert.equal(run?.flags.sandbox, true);
  assert.deepEqual(run?.settings, AGY_IMPLEMENTER_SETTINGS);
  assert.deepEqual(run?.settings?.permissions?.allow, ['command(*)']);
  assert.ok(!run?.settings?.permissions?.deny?.includes('write_file(*)'));
  // It has a shell, so it reads git itself: no working-tree file.
  assert.equal(run?.workingTree, null);
  assert.match(
    run?.prompt ?? '',
    /Operating rules:\n\n- Implement only the supplied plan and fix list\./,
  );
  assert.match(run?.prompt ?? '', /Your shell has no network in this run/);
  assert.doesNotMatch(run?.prompt ?? '', /Use Read, Glob, and Grep|runtime-tools/);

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
        output:
          'Created At: 2026-12-02T00:00:00Z\nCompleted At: 2026-12-02T00:00:01Z\nCommand exited with code 2.\n\nCommand output:\nlint failed: unused variable',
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
  assert.ok(
    overlapped.commandExecutions.every(
      (execution) => execution.order <= (overlapped.lastEditOrder as number),
    ),
    'no command counts as run after the last edit',
  );
  assert.ok(overlapped.touchedFiles.includes(path.join(overlapping.repo, 'late.txt')));

  // A write the CLI would have to ask about ends the run: the job fails and
  // keeps what was recorded before it.
  const denied = agyFixture('denied-write');
  const refused = await turn(denied, { role: 'implementer' });
  assert.equal(refused.status, 1);
  assert.equal(
    refused.error?.message,
    'Antigravity was refused a write outside its working directory and reported no answer; the working tree may be incomplete.',
  );
  assert.deepEqual(refused.touchedFiles, [path.join(denied.repo, 'README.md')]);

  // A read-only role is recorded too, and has nothing to record.
  const reader = await turn(fixture);
  assert.deepEqual(
    [reader.touchedFiles, reader.commandExecutions, reader.lastEditOrder],
    [[], [], null],
  );
});

test('a missing binary is a failed turn', async () => {
  const fixture = agyFixture();
  const missing = await turn(fixture, { binary: path.join(fixture.binDir, 'no-such-agy') });
  assert.equal(missing.status, 1);
  assert.match(missing.error?.message ?? '', /^Antigravity could not start /);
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
