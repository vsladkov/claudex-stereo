import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  FAKE_AGY_VERSION,
  agyFixture,
  installFakeAgy,
  readFakeAgyState,
  removeFakeAgyRunDirs,
} from './fake-agy-fixture.ts';
import { makeTempDir, run, waitFor } from './helpers.ts';
import {
  companion,
  errorOf,
  readCompanionState,
  registerBrokerReaping,
  requireCompanionState,
} from './runtime-helpers.ts';

// The Antigravity runtime end to end, through the companion CLI and the fake
// `agy`: launches, the model list, refusals, resumes, cancel, config, and
// setup. Each test has a CODEX_HOME of its own, so no model list carries over.

registerBrokerReaping();

function fixture(behavior = 'default') {
  const base = agyFixture(behavior);
  return { ...base, env: { ...base.env, CODEX_HOME: makeTempDir() } };
}

const PLANNER = ['--role', 'planner', '--model', 'agy:hydrogen'];

test('a dry run needs a fetched model list; a launch fetches it, runs the role, and records the job', () => {
  const { repo, env, binDir } = fixture();
  const early = companion(['task', '--dry-run', '--json', ...PLANNER], repo, env);
  assert.equal(early.status, 1);
  assert.match(
    errorOf(early),
    /^Cannot resolve "agy:hydrogen": no Antigravity model list has been fetched yet \(\/stereo:setup fetches it\)\./,
  );
  assert.equal(readFakeAgyState(binDir).modelFetches, 0, 'a dry run never fetches');

  const ran = companion(['task', '--json', ...PLANNER, 'Plan the change.'], repo, env);
  assert.equal(ran.status, 0, ran.stderr);
  const payload = JSON.parse(ran.stdout);
  assert.equal(payload.rawOutput, 'Handled the requested task.');
  assert.deepEqual(payload.agy, { numTurns: 1, deniedActions: [] });
  assert.deepEqual(payload.touchedFiles, []);
  const [job] = requireCompanionState(repo, env).jobs;
  assert.equal(job?.status, 'completed');
  assert.equal(job?.runtime, 'agy');
  assert.equal(job?.model, 'gemini-4-hydrogen');
  assert.equal(job?.role, 'planner');
  assert.equal(job?.threadId, payload.threadId);
  const state = readFakeAgyState(binDir);
  assert.equal(state.modelFetches, 1);
  // No effort flag and no stored default: the model's own default tier.
  assert.equal(state.runs[0]?.config.thought_level, 'high');
  assert.ok(state.runs[0]?.prompts[0]?.endsWith('Plan the change.'));

  const dry = companion(['task', '--dry-run', '--json', ...PLANNER, '--effort', 'low'], repo, env);
  assert.equal(dry.status, 0, dry.stderr);
  const launchArgs = {
    selection: 'agy:gemini-4-hydrogen',
    effort: 'low',
    role: 'planner',
    allowRules: [],
    sandbox: false,
  };
  assert.deepEqual(JSON.parse(dry.stdout), {
    ok: true,
    runtime: 'agy',
    selection: launchArgs.selection,
    model: 'gemini-4-hydrogen',
    effort: 'low',
    role: 'planner',
    sandbox: false,
    launchArgs,
  });
  // The pinned selection resolves to itself.
  const pinned = companion(
    ['task', '--dry-run', '--json', '--role', 'planner', '--model', launchArgs.selection],
    repo,
    env,
  );
  assert.equal(JSON.parse(pinned.stdout).model, 'gemini-4-hydrogen');
  assert.equal(readFakeAgyState(binDir).runs.length, 1, 'no dry run started the CLI');
});

test('reviews and plan reviews run on Antigravity with their schemas', () => {
  const { repo, env, binDir } = fixture();
  fs.writeFileSync(path.join(repo, 'README.md'), 'hello again\n');
  const review = companion(['review', '--json', '--model', 'agy:flash'], repo, env);
  assert.equal(review.status, 0, review.stderr);
  assert.equal(JSON.parse(review.stdout).result.verdict, 'approve');
  const planReview = companion(
    ['plan-review', '--json', '--model', 'agy:hydrogen', '--effort', 'medium', 'Review the plan'],
    repo,
    env,
  );
  assert.equal(planReview.status, 0, planReview.stderr);
  assert.equal(JSON.parse(planReview.stdout).result.verdict, 'needs-revision');

  const [reviewRun, planRun] = readFakeAgyState(binDir).runs;
  assert.equal(reviewRun?.config.model, 'gemini-3.8-flash');
  assert.equal(
    reviewRun?.config.thought_level,
    'high',
    'the highest tier the model lists below xhigh',
  );
  // The schema travels in the brief, and the companion checks the answer.
  assert.match(reviewRun?.prompts[0] ?? '', /matches this JSON Schema[^\n]*\n\{[^\n]*"findings"/);
  assert.equal(planRun?.config.thought_level, 'medium');
  assert.match(
    planRun?.prompts[0] ?? '',
    /matches this JSON Schema[^\n]*\n\{[^\n]*"revision_instructions"/,
  );
  assert.deepEqual(
    requireCompanionState(repo, env).jobs.map((job) => [job.runtime, job.title]),
    [
      ['agy', 'Antigravity Plan Review'],
      ['agy', 'Antigravity Review'],
    ],
  );
});

test('a review of many files gets the summary and inspects the diff with its own read-only git', () => {
  const { repo, env, binDir } = fixture('git-diff');
  for (const file of ['a.txt', 'b.txt', 'c.txt']) {
    fs.writeFileSync(path.join(repo, file), `changed ${file}\n`);
  }
  // Three changed files: over the count any review is given inline. Like a
  // Codex or a Claude reviewer, this one is told to read the diff itself.
  const review = companion(['review', '--json', '--model', 'agy:hydrogen'], repo, env);
  assert.equal(review.status, 0, review.stderr);
  const [reviewRun] = readFakeAgyState(binDir).runs;
  assert.match(
    reviewRun?.prompts[0] ?? '',
    /lightweight summary\. Inspect the target diff yourself with read-only git commands/,
  );
  assert.deepEqual(reviewRun?.permissions, [{ call: 'git diff', allowed: true }]);
  assert.equal(reviewRun?.config.mode, 'default');
  assert.equal(reviewRun?.flags.sandbox, undefined);
});

test('both reviews run on a working tree and on a branch, and the built-in reviewer is refused', () => {
  const { repo, env } = fixture();
  const git = (...args: string[]) => {
    const result = run('git', args, { cwd: repo });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const base = git('rev-parse', '--abbrev-ref', 'HEAD');
  fs.writeFileSync(path.join(repo, 'README.md'), 'changed\n');
  const adversarial = companion(
    ['adversarial-review', '--json', '--model', 'agy:hydrogen', 'focus on the README'],
    repo,
    env,
  );
  assert.equal(adversarial.status, 0, adversarial.stderr);
  assert.equal(JSON.parse(adversarial.stdout).result.verdict, 'approve');
  assert.equal(JSON.parse(adversarial.stdout).target.mode, 'working-tree');

  git('checkout', '-q', '-b', 'feature');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'change');
  const branch = companion(
    ['review', '--json', '--model', 'agy:hydrogen', '--base', base],
    repo,
    env,
  );
  assert.equal(branch.status, 0, branch.stderr);
  assert.equal(JSON.parse(branch.stdout).target.mode, 'branch');

  // The built-in reviewer is Codex's own: an Antigravity selection has none.
  const native = companion(['review', '--json', '--native', '--model', 'agy:hydrogen'], repo, env);
  assert.equal(native.status, 1);
  assert.equal(
    errorOf(native),
    "`--native` runs Codex's built-in reviewer; pass a Codex selection or drop `--native` to run this selection's structured review.",
  );

  const jobs = requireCompanionState(repo, env).jobs;
  assert.deepEqual(
    jobs.map((job) => [job.title, job.role]),
    [
      ['Antigravity Review', 'reviewer'],
      ['Antigravity Adversarial Review', 'adversarial-reviewer'],
    ],
  );
  // A finished job's result: its runtime in the heading, the exact model, its
  // usage, and the session id with no CLI resume command and no cost.
  const rendered = companion(['result', String(jobs[0]?.id)], repo, env);
  assert.equal(rendered.status, 0, rendered.stderr);
  assert.match(rendered.stdout, /^# Antigravity Review\n/);
  assert.match(rendered.stdout, /\nModel: gemini-4-hydrogen\nTokens: job /);
  assert.match(rendered.stdout, /\nAntigravity session ID: [0-9a-f-]{36}\n/);
  assert.doesNotMatch(rendered.stdout, /Cost:|Resume in/);
});

test('a plan review resumes its session on later rounds, with the same runtime', () => {
  const { repo, env, binDir } = fixture();
  const round = (...args: string[]) => companion(['plan-review', '--json', ...args], repo, env);
  const first = round('--model', 'agy:hydrogen', '--round', '1', 'First draft');
  assert.equal(first.status, 0, first.stderr);
  const firstPayload = JSON.parse(first.stdout);
  assert.equal(firstPayload.result.verdict, 'needs-revision');

  const second = round(
    '--model',
    'agy:hydrogen',
    '--thread',
    firstPayload.threadId,
    '--round',
    '2',
    'Second draft',
  );
  assert.equal(second.status, 0, second.stderr);
  const secondPayload = JSON.parse(second.stdout);
  assert.equal(secondPayload.threadId, firstPayload.threadId);
  assert.equal(secondPayload.result.verdict, 'approve');
  const [, resumed] = readFakeAgyState(binDir).runs;
  assert.equal(resumed?.resumed, true);
  assert.equal(resumed?.session, firstPayload.threadId);
  // The session holds the reviewer's role; the schema travels again.
  assert.equal(resumed?.systemPrompt, null);
  assert.match(resumed?.prompts[0] ?? '', /matches this JSON Schema/);

  // A round with no model would run the role default on another runtime.
  const other = round('--thread', firstPayload.threadId, '--round', '3', 'Third draft');
  assert.equal(other.status, 1);
  assert.match(
    errorOf(other),
    /belongs to an Antigravity job .*resume it with an Antigravity --model\.$/,
  );
});

test("the pair commands' launches replay from a launch-args file, in a worktree, and resume for fix turns", () => {
  const { repo, env, binDir } = fixture('granted-command');
  // A dry run resolves against the fetched model list and never fetches it.
  assert.equal(companion(['setup', '--json'], repo, env).status, 0);
  const launchArgs = (...args: string[]): string => {
    const dry = companion(['task', '--dry-run', '--json', ...args], repo, env);
    assert.equal(dry.status, 0, dry.stderr);
    const file = path.join(makeTempDir(), 'launch.json');
    fs.writeFileSync(file, JSON.stringify(JSON.parse(dry.stdout).launchArgs));
    return file;
  };
  // The reviewer's grant travels in the file.
  const reviewerArgs = launchArgs(
    '--role',
    'implementation-reviewer',
    '--model',
    'agy:hydrogen',
    '--allow',
    'Bash(npm test)',
  );
  const review = companion(
    ['task', '--json', '--launch-args-file', reviewerArgs, 'Review it.'],
    repo,
    env,
  );
  assert.equal(review.status, 0, review.stderr);
  assert.deepEqual(JSON.parse(review.stdout).agy, { numTurns: 1, deniedActions: [] });

  // The implementer works where --cwd points, and its job belongs to the
  // workspace --workspace names.
  const worktree = makeTempDir();
  assert.equal(
    run('git', ['worktree', 'add', '-q', '--detach', worktree], { cwd: repo }).status,
    0,
  );
  const implementerArgs = launchArgs('--role', 'implementer', '--write', '--model', 'agy:hydrogen');
  const isolated = ['--launch-args-file', implementerArgs, '--cwd', worktree, '--workspace', repo];
  const built = companion(['task', '--json', '--write', ...isolated, 'Build it.'], repo, env);
  assert.equal(built.status, 0, built.stderr);
  const builtPayload = JSON.parse(built.stdout);
  assert.deepEqual(builtPayload.touchedFiles, [
    path.join(worktree, 'README.md'),
    path.join(worktree, 'notes.txt'),
  ]);
  const fixed = companion(
    ['task', '--json', '--write', ...isolated, '--thread', builtPayload.threadId, 'Fix 1.'],
    repo,
    env,
  );
  assert.equal(fixed.status, 0, fixed.stderr);
  assert.equal(JSON.parse(fixed.stdout).threadId, builtPayload.threadId);

  const [reviewRun, buildRun, fixRun] = readFakeAgyState(binDir).runs;
  assert.deepEqual(reviewRun?.permissions, [{ call: 'npm test', allowed: true }]);
  assert.equal(reviewRun?.config.mode, 'default');
  for (const implementerRun of [buildRun, fixRun]) {
    assert.equal(implementerRun?.cwd, worktree);
    // A resumed session comes back in the default mode: it is set again.
    assert.equal(implementerRun?.config.mode, 'accept-edits');
    assert.equal(implementerRun?.flags.sandbox, true);
  }
  assert.equal(fixRun?.resumed, true);
  assert.deepEqual(
    requireCompanionState(repo, env).jobs.map((job) => [job.role, job.status]),
    [
      ['implementer', 'completed'],
      ['implementer', 'completed'],
      ['implementation-reviewer', 'completed'],
    ],
  );
});

test('a read-only role runs a command it was granted, and is refused any other', () => {
  const { repo, env, binDir } = fixture('granted-command');
  const reviewer = ['--role', 'implementation-reviewer', '--model', 'agy:hydrogen'];
  const granted = companion(
    ['task', '--json', ...reviewer, '--allow', 'Bash(npm test)', 'Review it.'],
    repo,
    env,
  );
  assert.equal(granted.status, 0, granted.stderr);
  assert.deepEqual(JSON.parse(granted.stdout).agy, { numTurns: 1, deniedActions: [] });
  // The dry run prints the grant back for a launch-args file.
  const dry = companion(
    ['task', '--dry-run', '--json', ...reviewer, '--allow', 'Bash(npm test)'],
    repo,
    env,
  );
  assert.deepEqual(JSON.parse(dry.stdout).launchArgs.allowRules, ['Bash(npm test)']);

  // Without the grant the same call is refused; the role is told and finishes.
  const ungranted = companion(['task', '--json', ...reviewer, 'Review it.'], repo, env);
  assert.equal(ungranted.status, 0, ungranted.stderr);
  const payload = JSON.parse(ungranted.stdout);
  assert.deepEqual(payload.agy, { numTurns: 2, deniedActions: ['npm test'] });
  assert.equal(payload.rawOutput, 'Continued without the refused call.');
  assert.deepEqual(
    readFakeAgyState(binDir).runs.map((entry) => entry.permissions),
    [[{ call: 'npm test', allowed: true }], [{ call: 'npm test', allowed: false }]],
  );
});

test('launches the runtime cannot run are refused before any job record', () => {
  const { repo, env, binDir } = fixture();
  // Fetch the list once, so the refusals below are about the launch itself.
  assert.equal(companion(['setup', '--json'], repo, env).status, 0);
  const refused: Array<[string[], RegExp]> = [
    [
      ['--role', 'implementer', '--model', 'agy:hydrogen', 'x'],
      /^--role implementer needs --write: it is the only role that edits files\.$/,
    ],
    [
      [
        '--role',
        'implementer',
        '--write',
        '--model',
        'agy:hydrogen',
        '--allow',
        'Bash(npm:*)',
        'x',
      ],
      /^--allow grants commands to a read-only Antigravity role; its implementer may run any command\.$/,
    ],
    [['--model', 'agy:hydrogen', 'x'], /^An Antigravity selection needs --role\. /],
    [
      [...PLANNER, '--allow', 'Bash(npm test && rm -rf x)', 'x'],
      /^Unsupported --allow rule "Bash\(npm test && rm -rf x\)": the command contains "&"/,
    ],
    [
      [...PLANNER, '--allow', 'Bash(npm:*)', 'x'],
      /a wildcard would let the read-only planner run commands beyond the one named/,
    ],
    [
      [...PLANNER, '--sandbox', 'x'],
      /an Antigravity implementer always runs under its CLI's own sandbox\.$/,
    ],
    [
      [...PLANNER, '--effort', 'max', 'x'],
      /^Effort max is not a tier gemini-4-hydrogen lists; the model list has low, medium, high, xhigh\.$/,
    ],
    [[...PLANNER, '--effort', 'ultra', 'x'], /for an Antigravity-routed role \(--effort\)/],
    [
      ['--role', 'planner', '--model', 'agy:neon', 'x'],
      /^Cannot resolve "agy:neon": the Antigravity model list lists agy:flash, agy:hydrogen\./,
    ],
    [['--model', 'agy:hydrogen', '--resume-last'], /^--resume-last takes no --role or claude:/],
  ];
  // A schema with a constraint the companion's own check would skip: nothing
  // else enforces a schema on this runtime, so the launch is refused.
  fs.writeFileSync(
    path.join(repo, 'strict.schema.json'),
    JSON.stringify({
      type: 'object',
      properties: { code: { type: 'string', pattern: '^[A-Z]+$' } },
    }),
  );
  refused.push([
    [...PLANNER, '--output-schema', 'strict.schema.json', 'x'],
    /^An Antigravity run cannot check this output schema: pattern at \$\.code\. It checks type, enum /,
  ]);
  for (const [args, message] of refused) {
    const result = companion(['task', '--json', ...args], repo, env);
    assert.equal(result.status, 1, args.join(' '));
    assert.match(errorOf(result), message, args.join(' '));
  }
  assert.deepEqual(readCompanionState(repo, env)?.jobs ?? [], []);
  assert.deepEqual(readFakeAgyState(binDir).runs, []);
});

test('a session resumes only as its role and on its runtime, and status names it', () => {
  const { repo, env, binDir } = fixture();
  const first = companion(['task', '--json', ...PLANNER, 'Plan the change.'], repo, env);
  assert.equal(first.status, 0, first.stderr);
  const conversation = JSON.parse(first.stdout).threadId as string;

  const resumed = companion(
    ['task', '--json', ...PLANNER, '--thread', conversation, 'Continue.'],
    repo,
    env,
  );
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(JSON.parse(resumed.stdout).rawOutput, 'Resumed the prior session.');
  const second = readFakeAgyState(binDir).runs[1];
  assert.equal(second?.session, conversation);
  assert.equal(second?.resumed, true);
  // The session holds the role already: the resume sends the brief alone.
  assert.equal(second?.systemPrompt, null);
  assert.deepEqual(second?.prompts, ['Continue.']);

  const [jobId] = requireCompanionState(repo, env).jobs.map((job) => job.id);
  const otherRole = companion(
    [
      'task',
      '--json',
      '--role',
      'plan-reviewer',
      '--model',
      'agy:hydrogen',
      '--thread',
      conversation,
      'x',
    ],
    repo,
    env,
  );
  assert.equal(otherRole.status, 1);
  assert.match(errorOf(otherRole), new RegExp(`^Session ${conversation} belongs to planner job`));
  const otherRuntime = companion(
    [
      'task',
      '--json',
      '--role',
      'planner',
      '--model',
      'claude:opus',
      '--thread',
      conversation,
      'x',
    ],
    repo,
    env,
  );
  assert.equal(otherRuntime.status, 1);
  assert.match(
    errorOf(otherRuntime),
    new RegExp(
      `^Thread ${conversation} belongs to an Antigravity job \\(${jobId}\\); resume it with an Antigravity --model\\.$`,
    ),
  );

  const status = companion(['status', jobId as string], repo, env);
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /\| Antigravity Task\n/);
  assert.match(status.stdout, new RegExp(`Antigravity session ID: ${conversation}\n`));
  // The session lives in the plugin's own Antigravity state: the user's CLI
  // does not list it, so no CLI resume command is offered.
  assert.doesNotMatch(status.stdout, /Resume in/);
  assert.doesNotMatch(status.stdout, /Cost:/);
});

test('a run that gives no answer is a failed job that says why', () => {
  const { repo, env } = fixture('empty-response');
  const result = companion(['task', '--json', ...PLANNER, 'Plan the change.'], repo, env);
  assert.equal(result.status, 1);
  const [job] = requireCompanionState(repo, env).jobs;
  assert.equal(job?.status, 'failed');
  assert.equal(job?.errorMessage, 'Antigravity run reported no answer.');

  // An implementer that keeps asking for a write outside its directory.
  const stubborn = fixture('keeps-refusing');
  const failed = companion(
    ['task', '--json', '--role', 'implementer', '--write', '--model', 'agy:hydrogen', 'Build it.'],
    stubborn.repo,
    stubborn.env,
  );
  assert.equal(failed.status, 1);
  assert.equal(
    requireCompanionState(stubborn.repo, stubborn.env).jobs[0]?.errorMessage,
    'Antigravity kept asking for calls it was refused (/etc/stereo-outside.txt) and did not finish; the working tree may be incomplete.',
  );
});

test('cancel stops a background run and its agy child, and skips the Codex interrupt', async (t) => {
  const { repo, env, binDir } = fixture('interruptible');
  t.after(() => removeFakeAgyRunDirs(binDir));
  const queued = companion(
    ['task', '--json', '--background', ...PLANNER, 'Plan the change.'],
    repo,
    env,
  );
  assert.equal(queued.status, 0, queued.stderr);
  const jobId = JSON.parse(queued.stdout).jobId as string;
  await waitFor(() => readFakeAgyState(binDir).runs.length === 1);
  // The child's pid is on the job record once the run reports it.
  await waitFor(
    () =>
      readCompanionState(repo, env)?.jobs.find((job) => job.id === jobId)?.claudePid ===
      readFakeAgyState(binDir).runs[0]?.pid,
  );

  const cancelled = companion(['cancel', jobId, '--json'], repo, env);
  assert.equal(cancelled.status, 0, cancelled.stderr);
  const payload = JSON.parse(cancelled.stdout);
  assert.equal(payload.status, 'cancelled');
  assert.equal(payload.turnInterruptAttempted, false);
  await waitFor(() => readFakeAgyState(binDir).runs[0]?.terminated === true);
});

test('an Antigravity implementer edits and tests, and its job records every command it ran', () => {
  const { repo, env, binDir } = fixture('failing-command');
  const ran = companion(
    ['task', '--json', '--role', 'implementer', '--write', '--model', 'agy:hydrogen', 'Build it.'],
    repo,
    env,
  );
  assert.equal(ran.status, 0, ran.stderr);
  const [job] = requireCompanionState(repo, env).jobs;
  assert.equal(job?.runtime, 'agy');
  assert.equal(job?.role, 'implementer');
  assert.equal(job?.write, true);
  assert.equal(readFakeAgyState(binDir).runs[0]?.flags.sandbox, true);

  const stored = companion(['result', String(job?.id), '--json'], repo, env);
  assert.equal(stored.status, 0, stored.stderr);
  const result = JSON.parse(stored.stdout).storedJob.result;
  assert.deepEqual(result.touchedFiles, [
    path.join(repo, 'README.md'),
    path.join(repo, 'notes.txt'),
  ]);
  assert.equal(result.lastEditOrder, 2);
  assert.deepEqual(
    result.commandExecutions.map((execution: Record<string, unknown>) => [
      execution.command,
      execution.exitCode,
      execution.order,
    ]),
    [
      ['npm test', 0, 3],
      ['npm run lint', 2, 4],
    ],
  );
  assert.match(result.commandExecutions[1].output, /lint failed: unused variable$/);
  assert.equal(result.commandExecutions[0].output, undefined);
});

test('config stores agy defaults for any role, and setup lists the runtime and its models', () => {
  const { repo, env, binDir } = fixture();

  const setup = companion(['setup', '--json'], repo, env);
  assert.equal(setup.status, 0, setup.stderr);
  const report = JSON.parse(setup.stdout);
  const usage = 'Gemini Models: Weekly Limit Remaining 80% (resets 2026-12-09T00:00:00Z)';
  assert.deepEqual(report.agy, {
    available: true,
    detail: FAKE_AGY_VERSION,
    version: FAKE_AGY_VERSION,
    usage: { available: true, detail: usage },
  });
  assert.ok(
    report.rendered.includes(`\n- agy: ${FAKE_AGY_VERSION} (Antigravity)\n- agy usage: ${usage}\n`),
  );
  // A quota the CLI will not report is said as it is, with the reason, and
  // setup stays ready or not as before. A proxy that wants credentials is not
  // a missing Antigravity login.
  const unreachable = fixture('usage-fail');
  const noQuota = JSON.parse(
    companion(['setup', '--json'], unreachable.repo, unreachable.env).stdout,
  );
  assert.deepEqual(noQuota.agy.usage, {
    available: false,
    detail: 'usage unavailable (error: HTTP 407 Proxy Authentication Required)',
  });
  assert.ok(
    noQuota.nextSteps.includes(
      "Antigravity's quota could not be read: usage unavailable (error: HTTP 407 Proxy Authentication Required).",
    ),
  );
  assert.equal(noQuota.ready, report.ready);
  assert.match(
    report.rendered,
    /\n- agy:flash → gemini-3\.8-flash \(effort high; also 3\.7 medium\)\n- agy:hydrogen → gemini-4-hydrogen \(effort high\)\n/,
  );
  assert.equal(readFakeAgyState(binDir).modelFetches, 1);

  const implementer = companion(['config', '--implementer', 'agy:hydrogen', '--json'], repo, env);
  assert.equal(implementer.status, 0, implementer.stderr);
  assert.match(
    JSON.parse(implementer.stdout).rendered,
    /\n- implementer: agy:hydrogen → gemini-4-hydrogen \(effort high\)\n/,
  );
  const stored = companion(
    ['config', '--plan-reviewer', 'agy:hydrogen', '--plan-reviewer-effort', 'high', '--json'],
    repo,
    env,
  );
  assert.equal(stored.status, 0, stored.stderr);
  assert.match(
    JSON.parse(stored.stdout).rendered,
    /\n- plan-reviewer: agy:hydrogen \(effort high\) → gemini-4-hydrogen \(effort high\)\n/,
  );
  // A model-less plan review now runs the stored default at its stored effort.
  const planReview = companion(['plan-review', '--json', 'Review the plan'], repo, env);
  assert.equal(planReview.status, 0, planReview.stderr);
  const run = readFakeAgyState(binDir).runs.at(-1);
  assert.equal(run?.config.model, 'gemini-4-hydrogen');
  assert.equal(run?.config.thought_level, 'high');
  // An effort the ladder does not name is refused when it is stored.
  const badEffort = companion(['config', '--plan-reviewer-effort', 'ultra', '--json'], repo, env);
  assert.equal(badEffort.status, 1);
  assert.match(errorOf(badEffort), /for an Antigravity-routed role/);
});

test('a CLI that is not signed in is named by setup, refused at launch, and fails a run at once', () => {
  const signedOut = fixture('signed-out');
  const setup = JSON.parse(companion(['setup', '--json'], signedOut.repo, signedOut.env).stdout);
  const steps = setup.nextSteps.filter((step: string) => /Antigravity|agy/.test(step));
  assert.deepEqual(setup.agy.usage, { available: false, detail: 'not signed in' });
  assert.ok(setup.rendered.includes('\n- agy usage: not signed in\n'));
  // Said once, as the login, not as a quota or a model-list problem.
  assert.deepEqual(steps, [
    'Antigravity is not signed in: run `agy` once and sign in. agy: roles are refused until then.',
  ]);

  // The launch asks for the model list, which needs the account: refused
  // before any job record, and before the server is started.
  const refused = companion(['task', '--json', ...PLANNER, 'x'], signedOut.repo, signedOut.env);
  assert.equal(refused.status, 1);
  assert.equal(
    errorOf(refused),
    'Antigravity is not signed in: run `agy` once and sign in. Claude and Codex roles are unaffected.',
  );
  assert.deepEqual(readCompanionState(signedOut.repo, signedOut.env)?.jobs ?? [], []);
  assert.deepEqual(readFakeAgyState(signedOut.binDir).runs, []);

  // While the fetched list is still current nothing is asked at launch: the
  // run then fails when the server refuses the session, before any prompt.
  const later = fixture();
  assert.equal(companion(['setup', '--json'], later.repo, later.env).status, 0);
  installFakeAgy(later.binDir, 'signed-out');
  const failed = companion(['task', '--json', ...PLANNER, 'x'], later.repo, later.env);
  assert.equal(failed.status, 1);
  const [job] = requireCompanionState(later.repo, later.env).jobs;
  assert.equal(job?.status, 'failed');
  assert.equal(job?.errorMessage, 'Antigravity is not signed in: run `agy` once and sign in.');
  assert.deepEqual(readFakeAgyState(later.binDir).runs.at(-1)?.prompts, []);
});

test('without the agy CLI the runtime is refused with the reason and setup stays silent about it', () => {
  // The decoy `agy` leads PATH here: no fake is installed.
  const { repo } = fixture();
  const env = { ...process.env, CODEX_HOME: makeTempDir() };
  const refused = companion(['task', '--json', ...PLANNER, 'x'], repo, env);
  assert.equal(refused.status, 1);
  assert.match(
    errorOf(refused),
    /^Antigravity roles need the agy CLI \(\d+\.\d+\.\d+ or newer\) on PATH: .*Claude and Codex roles are unaffected\.$/,
  );
  const setup = companion(['setup', '--json'], repo, env);
  const report = JSON.parse(setup.stdout);
  assert.equal(report.agy.available, false);
  assert.doesNotMatch(report.rendered, /agy/);
});
