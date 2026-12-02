import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  FAKE_AGY_VERSION,
  agyFixture,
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
  assert.equal(state.runs[0]?.effort, 'xhigh');
  assert.ok(state.runs[0]?.prompt.endsWith('Plan the change.'));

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
  assert.equal(reviewRun?.model, 'gemini-3.8-flash');
  assert.equal(reviewRun?.effort, 'high', 'the highest tier the model lists below xhigh');
  assert.ok((reviewRun?.jsonSchema?.properties as Record<string, unknown>).findings);
  assert.equal(planRun?.effort, 'medium');
  assert.ok((planRun?.jsonSchema?.properties as Record<string, unknown>).revision_instructions);
  assert.deepEqual(
    requireCompanionState(repo, env).jobs.map((job) => [job.runtime, job.title]),
    [
      ['agy', 'Antigravity Plan Review'],
      ['agy', 'Antigravity Review'],
    ],
  );
});

test('a review is given its whole target diff: in the brief when it fits, else as a file', () => {
  const { repo, env, binDir } = fixture();
  const git = (...args: string[]) => {
    const result = run('git', args, { cwd: repo });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const base = git('rev-parse', '--abbrev-ref', 'HEAD');
  const files = ['a.txt', 'b.txt', 'c.txt'];
  for (const file of files) {
    fs.writeFileSync(path.join(repo, file), `first ${file}\n`);
  }
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'three files');
  git('checkout', '-q', '-b', 'feature');
  for (const file of files) {
    fs.writeFileSync(path.join(repo, file), `second ${file}\n`);
  }

  // Three changed files: over the count a Codex or Claude review is given
  // inline, since those reviewers can run git and this one cannot.
  const workingTree = companion(['review', '--json', '--model', 'agy:hydrogen'], repo, env);
  assert.equal(workingTree.status, 0, workingTree.stderr);
  const [treeRun] = readFakeAgyState(binDir).runs;
  for (const file of files) {
    assert.ok(treeRun?.prompt.includes(`+second ${file}`), file);
  }
  assert.match(treeRun?.prompt ?? '', /Use the repository context below as primary evidence\./);
  assert.doesNotMatch(treeRun?.prompt ?? '', /lightweight summary|read-only git commands before/);
  // The brief carries the target, so the run is handed no working-tree file.
  assert.equal(treeRun?.workingTree, null);

  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'second');
  const branch = companion(
    ['adversarial-review', '--json', '--model', 'agy:hydrogen', '--base', base],
    repo,
    env,
  );
  assert.equal(branch.status, 0, branch.stderr);
  const branchRun = readFakeAgyState(binDir).runs[1];
  for (const file of files) {
    assert.ok(branchRun?.prompt.includes(`+second ${file}`), file);
  }

  // A diff the brief cannot hold is handed over as a file, on either target:
  // the brief keeps its summary and points at the file.
  fs.writeFileSync(path.join(repo, 'a.txt'), `${'x'.repeat(70)}\n`.repeat(4000));
  const large = companion(['review', '--json', '--model', 'agy:hydrogen'], repo, env);
  assert.equal(large.status, 0, large.stderr);
  const largeRun = readFakeAgyState(binDir).runs[2];
  const largeDir = path.dirname(String(largeRun?.flags.settings));
  assert.ok(
    largeRun?.prompt.includes(
      `The complete working tree diff of this review is in ${path.join(largeDir, 'review-target.diff')}. Read that file instead.`,
    ),
  );
  assert.match(largeRun?.prompt ?? '', /The complete target diff is in the review-target file/);
  assert.doesNotMatch(largeRun?.prompt ?? '', /read-only git commands before|x{70}/);
  const largeDiff = largeRun?.files['review-target.diff'] ?? '';
  assert.match(largeDiff, /## Unstaged Diff\n\n/);
  assert.ok(largeDiff.includes(`+${'x'.repeat(70)}`));
  assert.ok(Buffer.byteLength(largeDiff) > 256 * 1024);

  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'large');
  const largeBranch = companion(
    ['review', '--json', '--model', 'agy:hydrogen', '--base', base],
    repo,
    env,
  );
  assert.equal(largeBranch.status, 0, largeBranch.stderr);
  const branchFile = readFakeAgyState(binDir).runs[3]?.files['review-target.diff'] ?? '';
  assert.match(branchFile, /^## Branch Diff\n\n/);
  assert.ok(branchFile.includes(`+${'x'.repeat(70)}`));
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
      /an Antigravity role takes none \(its read-only roles run no command, and its implementer may run any\)\.$/,
    ],
    [['--model', 'agy:hydrogen', 'x'], /^An Antigravity selection needs --role\. /],
    [
      [...PLANNER, '--allow', 'Bash(npm test)', 'x'],
      /^--allow grants permission rules to a Claude role; an Antigravity role takes none /,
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
  for (const [args, message] of refused) {
    const result = companion(['task', '--json', ...args], repo, env);
    assert.equal(result.status, 1, args.join(' '));
    assert.match(errorOf(result), message, args.join(' '));
  }
  assert.deepEqual(readCompanionState(repo, env)?.jobs ?? [], []);
  assert.deepEqual(readFakeAgyState(binDir).runs, []);
});

test('a conversation resumes only as its role and on its runtime, and status names how', () => {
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
  assert.equal(JSON.parse(resumed.stdout).rawOutput, 'Resumed the prior conversation.');
  const second = readFakeAgyState(binDir).runs[1];
  assert.equal(second?.conversation, conversation);
  assert.match(second?.prompt ?? '', /working-tree\.md\.\n\n---\n\nContinue\.$/);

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
  assert.match(
    errorOf(otherRole),
    new RegExp(`^Conversation ${conversation} belongs to planner job`),
  );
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
  assert.match(status.stdout, new RegExp(`Antigravity conversation ID: ${conversation}\n`));
  assert.match(
    status.stdout,
    new RegExp(`Resume in Antigravity: agy --conversation ${conversation}\n`),
  );
  assert.doesNotMatch(status.stdout, /Cost:/);
});

test('a run the CLI answers without output is a failed job that names the refused call', () => {
  const { repo, env } = fixture('denied');
  const result = companion(['task', '--json', ...PLANNER, 'Plan the change.'], repo, env);
  assert.equal(result.status, 1);
  const [job] = requireCompanionState(repo, env).jobs;
  assert.equal(job?.status, 'failed');
  assert.equal(
    job?.errorMessage,
    'Antigravity refused a tool call it could not ask about (command) and reported no answer.',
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
  // A quota the CLI will not report is the nearest thing to a login check:
  // setup says why and what to do, and stays ready or not as before.
  const signedOut = fixture('usage-fail');
  const noQuota = JSON.parse(companion(['setup', '--json'], signedOut.repo, signedOut.env).stdout);
  assert.deepEqual(noQuota.agy.usage, {
    available: false,
    detail: 'usage unavailable (error: authentication required)',
  });
  assert.ok(
    noQuota.nextSteps.includes(
      "Antigravity's quota could not be read: usage unavailable (error: authentication required). If the CLI is not signed in, run `agy` once and sign in: agy: roles fail until it is.",
    ),
  );
  assert.equal(noQuota.ready, report.ready);
  assert.match(
    report.rendered,
    /\n- agy:flash → gemini-3\.8-flash \(effort high; also 3\.7 medium\)\n- agy:hydrogen → gemini-4-hydrogen \(effort xhigh\)\n/,
  );
  assert.equal(readFakeAgyState(binDir).modelFetches, 1);

  const implementer = companion(['config', '--implementer', 'agy:hydrogen', '--json'], repo, env);
  assert.equal(implementer.status, 0, implementer.stderr);
  assert.match(
    JSON.parse(implementer.stdout).rendered,
    /\n- implementer: agy:hydrogen → gemini-4-hydrogen \(effort xhigh\)\n/,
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
  assert.equal(run?.model, 'gemini-4-hydrogen');
  assert.equal(run?.effort, 'high');
  // An effort the ladder does not name is refused when it is stored.
  const badEffort = companion(['config', '--plan-reviewer-effort', 'ultra', '--json'], repo, env);
  assert.equal(badEffort.status, 1);
  assert.match(errorOf(badEffort), /for an Antigravity-routed role/);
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
