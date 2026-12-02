import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { errorCode } from '../shared/errors.ts';
import { isProbablyText } from '../shared/fs.ts';
import {
  formatCommandFailure,
  PROBE_TIMEOUT_MS,
  runCommand,
  runCommandChecked,
} from './process.ts';
import type { CommandResult, RunCommandOptions } from './process.ts';

const MAX_UNTRACKED_BYTES = 24 * 1024;
const DEFAULT_INLINE_DIFF_MAX_FILES = 2;
// Also the most a review context carries inline when a caller asks for the
// whole diff, whatever the file count.
export const DEFAULT_INLINE_DIFF_MAX_BYTES = 256 * 1024;
const DEFAULT_REPOSITORY_FILES_MAX_BUFFER_BYTES = 1024 * 1024;
const COLLECT_MAX_BUFFER_BYTES = 64 * 1024 * 1024;

export interface WorkingTreeReviewTarget {
  mode: 'working-tree';
  label: string;
  explicit: boolean;
}

export interface BranchReviewTarget {
  mode: 'branch';
  label: string;
  baseRef: string;
  explicit: boolean;
}

export type ReviewTarget = WorkingTreeReviewTarget | BranchReviewTarget;

export interface ResolveReviewTargetOptions {
  scope?: string;
  base?: string | null;
}

export interface WorkingTreeState {
  staged: string[];
  unstaged: string[];
  untracked: string[];
  isDirty: boolean;
}

export interface BranchComparison {
  mergeBase: string;
  commitRange: string;
  reviewRange: string;
}

export interface RepositoryFilesListing {
  root: string;
  files: string[];
  truncated: boolean;
}

export interface RepositoryFilesRunResult {
  error?: NodeJS.ErrnoException | null;
  status: number | null;
  stdout: unknown;
  stderr?: unknown;
}

export type RepositoryFilesRunImpl = (
  command: string,
  args: readonly string[],
  options: { encoding: 'buffer'; maxBuffer: number; shell: false; windowsHide: true },
) => RepositoryFilesRunResult;

export interface ListRepositoryFilesOptions {
  maxBufferBytes?: number;
  runImpl?: RepositoryFilesRunImpl;
}

export interface WorkingTreeReviewDetails {
  mode: 'working-tree';
  summary: string;
  content: string;
  changedFiles: string[];
}

export interface BranchReviewDetails {
  mode: 'branch';
  summary: string;
  content: string;
  changedFiles: string[];
  comparison: BranchComparison;
}

export interface CollectReviewContextOptions {
  includeDiff?: boolean;
  maxInlineFiles?: number | string;
  maxInlineDiffBytes?: number | string;
}

export type ReviewContext = {
  cwd: string;
  repoRoot: string;
  branch: string;
  target: ReviewTarget;
  fileCount: number;
  diffBytes: number;
  inputMode: 'inline-diff' | 'self-collect';
  collectionGuidance: string;
} & (WorkingTreeReviewDetails | BranchReviewDetails);

export interface WorktreeEntry {
  path: string;
  head: string | null;
  detached: boolean;
  branch: string | null;
}

export interface WorktreeListing {
  available: boolean;
  entries: WorktreeEntry[];
  detail: string | null;
}

// Git is directly executable on Windows. Repository-derived arguments must never pass through a shell.
export function git(
  cwd: string,
  args: readonly string[],
  options: RunCommandOptions = {},
): CommandResult {
  return runCommand('git', args, { cwd, ...options, shell: false });
}

export function parseWorktreePorcelain(stdout: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = [];
  let current: WorktreeEntry | null = null;
  const finishRecord = (): void => {
    if (current) {
      entries.push(current);
      current = null;
    }
  };

  for (const line of stdout.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      finishRecord();
      current = {
        path: line.slice('worktree '.length),
        head: null,
        detached: false,
        branch: null,
      };
      continue;
    }
    if (!current) {
      continue;
    }
    if (line.startsWith('HEAD ')) {
      current.head = line.slice('HEAD '.length) || null;
    } else if (line.startsWith('branch ')) {
      current.branch = line.slice('branch '.length) || null;
    } else if (line === 'detached') {
      current.detached = true;
    }
    // Unknown porcelain attributes (bare, locked, prunable, and future
    // additions) belong to the current record and are intentionally ignored.
  }
  finishRecord();

  return entries;
}

export function listWorktrees(cwd: string): WorktreeListing {
  const result = git(cwd, ['worktree', 'list', '--porcelain'], { timeout: PROBE_TIMEOUT_MS });
  if (result.error) {
    return {
      available: false,
      entries: [],
      detail: result.error.message,
    };
  }
  if (result.status !== 0) {
    return {
      available: false,
      entries: [],
      detail: formatCommandFailure(result),
    };
  }

  return { available: true, entries: parseWorktreePorcelain(result.stdout), detail: null };
}

export function gitChecked(
  cwd: string,
  args: readonly string[],
  options: RunCommandOptions = {},
): CommandResult {
  return runCommandChecked('git', args, { cwd, ...options, shell: false });
}

export function gitCollect(
  cwd: string,
  args: readonly string[],
  maxBuffer = COLLECT_MAX_BUFFER_BYTES,
): CommandResult {
  try {
    return gitChecked(cwd, args, { maxBuffer });
  } catch (error) {
    if (errorCode(error) === 'ENOBUFS') {
      throw new Error(
        `git ${args[0]} produced more than 64 MiB of output; narrow the review scope (--scope working-tree or --base <ref>).`,
      );
    }
    throw error;
  }
}

function listUniqueFiles(...groups: string[][]): string[] {
  return [...new Set(groups.flat().filter(Boolean))].sort();
}

function normalizeMaxInlineFiles(value: unknown): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_INLINE_DIFF_MAX_FILES;
  }
  return Math.floor(parsed);
}

function normalizeMaxInlineDiffBytes(value: unknown): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_INLINE_DIFF_MAX_BYTES;
  }
  return Math.floor(parsed);
}

function measureGitOutputBytes(cwd: string, args: readonly string[], maxBytes: number): number {
  const result = git(cwd, args, { maxBuffer: maxBytes + 1 });
  if (result.error && result.error.code === 'ENOBUFS') {
    return maxBytes + 1;
  }
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(formatCommandFailure(result));
  }
  return Buffer.byteLength(result.stdout, 'utf8');
}

function measureCombinedGitOutputBytes(cwd: string, argSets: string[][], maxBytes: number): number {
  let totalBytes = 0;
  for (const args of argSets) {
    const remainingBytes = maxBytes - totalBytes;
    if (remainingBytes < 0) {
      return maxBytes + 1;
    }
    totalBytes += measureGitOutputBytes(cwd, args, remainingBytes);
    if (totalBytes > maxBytes) {
      return totalBytes;
    }
  }
  return totalBytes;
}

function buildBranchComparison(cwd: string, baseRef: string): BranchComparison {
  const mergeBase = gitChecked(cwd, ['merge-base', 'HEAD', baseRef]).stdout.trim();
  return {
    mergeBase,
    commitRange: `${mergeBase}..HEAD`,
    reviewRange: `${baseRef}...HEAD`,
  };
}

// The working-tree root `cwd` lies in. `notRepository` is the refusal for a
// directory outside every working tree.
export function ensureGitRepository(
  cwd: string,
  notRepository = 'This command must run inside a Git repository.',
): string {
  // Probes are bounded: a hung git (a credential helper, a network
  // filesystem) must fail the launch, not stall it.
  const result = git(cwd, ['rev-parse', '--show-toplevel'], { timeout: PROBE_TIMEOUT_MS });
  const errorCode = result.error && 'code' in result.error ? result.error.code : null;
  if (errorCode === 'ENOENT') {
    throw new Error('git is not installed. Install Git and retry.');
  }
  if (errorCode === 'ETIMEDOUT') {
    throw new Error(`git rev-parse timed out after ${PROBE_TIMEOUT_MS} ms in ${cwd}.`);
  }
  if (result.status !== 0) {
    throw new Error(notRepository);
  }
  return result.stdout.trim();
}

export function getRepoRoot(cwd: string): string {
  return gitChecked(cwd, ['rev-parse', '--show-toplevel'], {
    timeout: PROBE_TIMEOUT_MS,
  }).stdout.trim();
}

function normalizeRepositoryFilesMaxBufferBytes(value: unknown): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_REPOSITORY_FILES_MAX_BUFFER_BYTES;
  }
  return Math.floor(parsed);
}

function toOutputBuffer(output: unknown): Buffer {
  if (Buffer.isBuffer(output)) {
    return output;
  }
  if (output instanceof Uint8Array) {
    return Buffer.from(output);
  }
  return Buffer.from(String(output ?? ''), 'utf8');
}

function parseCompleteNullTerminatedPaths(output: unknown): string[] {
  const buffer = toOutputBuffer(output);
  const files: string[] = [];
  let start = 0;

  while (start < buffer.length) {
    const terminator = buffer.indexOf(0, start);
    if (terminator === -1) {
      break;
    }
    if (terminator > start) {
      files.push(buffer.subarray(start, terminator).toString('utf8'));
    }
    start = terminator + 1;
  }

  return files;
}

export function listRepositoryFiles(
  cwd: string,
  {
    maxBufferBytes = DEFAULT_REPOSITORY_FILES_MAX_BUFFER_BYTES,
    runImpl = spawnSync,
  }: ListRepositoryFilesOptions = {},
): RepositoryFilesListing | null {
  try {
    const root = getRepoRoot(cwd);
    const result = runImpl(
      'git',
      ['-C', root, 'ls-files', '--cached', '--others', '--exclude-standard', '-z'],
      {
        encoding: 'buffer',
        maxBuffer: normalizeRepositoryFilesMaxBufferBytes(maxBufferBytes),
        shell: false,
        windowsHide: true,
      },
    );
    const files = parseCompleteNullTerminatedPaths(result.stdout);
    const overflowed = result.error && result.error.code === 'ENOBUFS';

    if (overflowed) {
      return files.length > 0 ? { root, files, truncated: true } : null;
    }
    if (result.error || result.status !== 0) {
      return null;
    }

    return { root, files, truncated: false };
  } catch {
    return null;
  }
}

export function detectDefaultBranch(cwd: string): string {
  const symbolic = git(cwd, ['symbolic-ref', 'refs/remotes/origin/HEAD']);
  if (symbolic.status === 0) {
    const remoteHead = symbolic.stdout.trim();
    if (remoteHead.startsWith('refs/remotes/origin/')) {
      return remoteHead.replace('refs/remotes/origin/', '');
    }
  }

  const candidates = ['main', 'master', 'trunk'];
  for (const candidate of candidates) {
    const local = git(cwd, ['show-ref', '--verify', '--quiet', `refs/heads/${candidate}`]);
    if (local.status === 0) {
      return candidate;
    }
    const remote = git(cwd, [
      'show-ref',
      '--verify',
      '--quiet',
      `refs/remotes/origin/${candidate}`,
    ]);
    if (remote.status === 0) {
      return `origin/${candidate}`;
    }
  }

  throw new Error(
    'Unable to detect the repository default branch. Pass --base <ref> or use --scope working-tree.',
  );
}

export function getCurrentBranch(cwd: string): string {
  return gitChecked(cwd, ['branch', '--show-current']).stdout.trim() || 'HEAD';
}

function gitPathList(cwd: string, args: readonly string[]): string[] {
  // -z output is NUL-delimited and never C-quoted, so newline and non-ASCII
  // path text survives quotePath. Buffer output skips a wasteful
  // decode/re-encode round trip and matches listRepositoryFiles; JS strings
  // still replace invalid UTF-8 bytes either way.
  const result = spawnSync('git', [...args, '-z'], {
    cwd,
    encoding: 'buffer',
    shell: false,
    windowsHide: true,
  });
  if (result.error || result.status !== 0) {
    const stderr = result.stderr ? result.stderr.toString('utf8').trim() : '';
    throw new Error(
      stderr || `git ${args[0]} failed${result.status != null ? ` (exit ${result.status})` : ''}.`,
    );
  }
  return parseCompleteNullTerminatedPaths(result.stdout);
}

export function getWorkingTreeState(cwd: string): WorkingTreeState {
  const staged = gitPathList(cwd, ['diff', '--cached', '--name-only']);
  const unstaged = gitPathList(cwd, ['diff', '--name-only']);
  const untracked = gitPathList(cwd, ['ls-files', '--others', '--exclude-standard']);

  return {
    staged,
    unstaged,
    untracked,
    isDirty: staged.length > 0 || unstaged.length > 0 || untracked.length > 0,
  };
}

export function resolveReviewTarget(
  cwd: string,
  options: ResolveReviewTargetOptions = {},
): ReviewTarget {
  ensureGitRepository(cwd);

  const requestedScope = options.scope ?? 'auto';
  const baseRef = options.base ?? null;
  const state = getWorkingTreeState(cwd);
  const supportedScopes = new Set(['auto', 'working-tree', 'branch']);

  if (baseRef) {
    return {
      mode: 'branch',
      label: `branch diff against ${baseRef}`,
      baseRef,
      explicit: true,
    };
  }

  if (requestedScope === 'working-tree') {
    return {
      mode: 'working-tree',
      label: 'working tree diff',
      explicit: true,
    };
  }

  if (!supportedScopes.has(requestedScope)) {
    throw new Error(
      `Unsupported review scope "${requestedScope}". Use one of: auto, working-tree, branch, or pass --base <ref>.`,
    );
  }

  if (requestedScope === 'branch') {
    const detectedBase = detectDefaultBranch(cwd);
    return {
      mode: 'branch',
      label: `branch diff against ${detectedBase}`,
      baseRef: detectedBase,
      explicit: true,
    };
  }

  if (state.isDirty) {
    return {
      mode: 'working-tree',
      label: 'working tree diff',
      explicit: false,
    };
  }

  const detectedBase = detectDefaultBranch(cwd);
  return {
    mode: 'branch',
    label: `branch diff against ${detectedBase}`,
    baseRef: detectedBase,
    explicit: false,
  };
}

function formatSection(title: string, body: string): string {
  return [`## ${title}`, '', body.trim() ? body.trim() : '(none)', ''].join('\n');
}

function formatUntrackedFile(cwd: string, relativePath: string): string {
  const absolutePath = path.join(cwd, relativePath);
  let stat;
  try {
    // lstat: a symbolic link is never followed, so an untracked link to a
    // file outside the repository cannot land in a reviewer prompt.
    stat = fs.lstatSync(absolutePath);
  } catch {
    return `### ${relativePath}\n(skipped: unreadable file)`;
  }
  if (stat.isSymbolicLink()) {
    return `### ${relativePath}\n(skipped: symbolic link)`;
  }
  if (stat.isDirectory()) {
    return `### ${relativePath}\n(skipped: directory)`;
  }
  if (stat.size > MAX_UNTRACKED_BYTES) {
    return `### ${relativePath}\n(skipped: ${stat.size} bytes exceeds ${MAX_UNTRACKED_BYTES} byte limit)`;
  }

  let buffer;
  try {
    buffer = fs.readFileSync(absolutePath);
  } catch {
    return `### ${relativePath}\n(skipped: broken symlink or unreadable file)`;
  }
  if (!isProbablyText(buffer)) {
    return `### ${relativePath}\n(skipped: binary file)`;
  }

  return [`### ${relativePath}`, '```', buffer.toString('utf8').trimEnd(), '```'].join('\n');
}

function formatUntrackedFiles(cwd: string, files: string[], budgetBytes: number): string {
  const sections: string[] = [];
  let usedBytes = 0;
  for (let index = 0; index < files.length; index += 1) {
    const section = formatUntrackedFile(cwd, files[index] as string);
    const sectionBytes = Buffer.byteLength(section, 'utf8');
    if (usedBytes + sectionBytes > budgetBytes) {
      sections.push(
        `(+${files.length - index} more untracked file(s) omitted: aggregate limit of ${budgetBytes} bytes reached)`,
      );
      break;
    }
    sections.push(section);
    usedBytes += sectionBytes;
  }
  return sections.join('\n\n');
}

function collectWorkingTreeContext(
  cwd: string,
  state: WorkingTreeState,
  options: { includeDiff?: boolean; maxUntrackedTotalBytes: number },
): WorkingTreeReviewDetails {
  const includeDiff = options.includeDiff !== false;
  const status = gitCollect(cwd, ['status', '--short', '--untracked-files=all']).stdout.trim();
  const changedFiles = listUniqueFiles(state.staged, state.unstaged, state.untracked);

  let parts;
  if (includeDiff) {
    const stagedDiff = gitCollect(cwd, [
      'diff',
      '--cached',
      '--binary',
      '--no-ext-diff',
      '--submodule=diff',
    ]).stdout;
    const unstagedDiff = gitCollect(cwd, [
      'diff',
      '--binary',
      '--no-ext-diff',
      '--submodule=diff',
    ]).stdout;
    const untrackedBody = formatUntrackedFiles(
      cwd,
      state.untracked,
      options.maxUntrackedTotalBytes,
    );
    parts = [
      formatSection('Git Status', status),
      formatSection('Staged Diff', stagedDiff),
      formatSection('Unstaged Diff', unstagedDiff),
      formatSection('Untracked Files', untrackedBody),
    ];
  } else {
    const stagedStat = gitCollect(cwd, ['diff', '--shortstat', '--cached']).stdout.trim();
    const unstagedStat = gitCollect(cwd, ['diff', '--shortstat']).stdout.trim();
    const untrackedBody = formatUntrackedFiles(
      cwd,
      state.untracked,
      options.maxUntrackedTotalBytes,
    );
    parts = [
      formatSection('Git Status', status),
      formatSection('Staged Diff Stat', stagedStat),
      formatSection('Unstaged Diff Stat', unstagedStat),
      formatSection('Changed Files', changedFiles.join('\n')),
      formatSection('Untracked Files', untrackedBody),
    ];
  }

  return {
    mode: 'working-tree',
    summary: `Reviewing ${state.staged.length} staged, ${state.unstaged.length} unstaged, and ${state.untracked.length} untracked file(s).`,
    content: parts.join('\n'),
    changedFiles,
  };
}

function collectBranchContext(
  cwd: string,
  baseRef: string,
  options: { includeDiff?: boolean; comparison?: BranchComparison } = {},
): BranchReviewDetails {
  const includeDiff = options.includeDiff !== false;
  const comparison = options.comparison ?? buildBranchComparison(cwd, baseRef);
  const currentBranch = getCurrentBranch(cwd);
  const changedFiles = gitCollect(cwd, ['diff', '--name-only', comparison.commitRange])
    .stdout.trim()
    .split('\n')
    .filter(Boolean);
  const logOutput = gitCollect(cwd, [
    'log',
    '--oneline',
    '--decorate',
    comparison.commitRange,
  ]).stdout.trim();
  const diffStat = gitCollect(cwd, ['diff', '--stat', comparison.commitRange]).stdout.trim();

  return {
    mode: 'branch',
    summary: `Reviewing branch ${currentBranch} against ${baseRef} from merge-base ${comparison.mergeBase}.`,
    content: includeDiff
      ? [
          formatSection('Commit Log', logOutput),
          formatSection('Diff Stat', diffStat),
          formatSection(
            'Branch Diff',
            gitCollect(cwd, [
              'diff',
              '--binary',
              '--no-ext-diff',
              '--submodule=diff',
              comparison.commitRange,
            ]).stdout,
          ),
        ].join('\n')
      : [
          formatSection('Commit Log', logOutput),
          formatSection('Diff Stat', diffStat),
          formatSection('Changed Files', changedFiles.join('\n')),
        ].join('\n'),
    changedFiles,
    comparison,
  };
}

function buildAdversarialCollectionGuidance(options: { includeDiff?: boolean } = {}): string {
  if (options.includeDiff !== false) {
    return 'Use the repository context below as primary evidence.';
  }

  return 'The repository context below is a lightweight summary. Inspect the target diff yourself with read-only git commands before finalizing findings.';
}

// The most diff text a working-tree description carries. Past it the
// description keeps the status, the per-file statistics, and the changed
// files, and says the diffs were left out.
const WORKING_TREE_DIFF_MAX_BYTES = 8 * 1024 * 1024;

// A working tree's uncommitted state as text (its status, the staged and
// unstaged diffs, and the untracked files), for a role that cannot run git.
// Null only outside a repository, where there is no such state. Any failure
// inside one throws: a role handed nothing would judge changes it never saw.
export function describeWorkingTree(
  cwd: string,
  options: { maxDiffBytes?: number } = {},
): string | null {
  const probe = git(cwd, ['rev-parse', '--show-toplevel'], { timeout: PROBE_TIMEOUT_MS });
  if (probe.error) {
    throw probe.error;
  }
  if (probe.status !== 0) {
    if (/not a git repository/i.test(probe.stderr)) {
      return null;
    }
    throw new Error(formatCommandFailure(probe));
  }
  const repoRoot = probe.stdout.trim();
  const maxDiffBytes = options.maxDiffBytes ?? WORKING_TREE_DIFF_MAX_BYTES;
  const diffFlags = ['--binary', '--no-ext-diff', '--submodule=diff'];
  const includeDiff =
    measureCombinedGitOutputBytes(
      repoRoot,
      [
        ['diff', '--cached', ...diffFlags],
        ['diff', ...diffFlags],
      ],
      maxDiffBytes,
    ) <= maxDiffBytes;
  const details = collectWorkingTreeContext(repoRoot, getWorkingTreeState(repoRoot), {
    includeDiff,
    maxUntrackedTotalBytes: DEFAULT_INLINE_DIFF_MAX_BYTES,
  });
  const content = includeDiff
    ? details.content
    : [
        details.content,
        formatSection(
          'Diffs Omitted',
          `The staged and unstaged diffs are over ${maxDiffBytes} bytes and were left out: read the changed files listed above directly, and say that you judged them without their diffs.`,
        ),
      ].join('\n');
  // What `git log` would have told the role. A repository with no commit yet
  // has no history, which is not a failure.
  const log = git(repoRoot, ['log', '-n', '20', '--date=short', '--format=%h %ad %s'], {
    timeout: PROBE_TIMEOUT_MS,
  });
  const history = log.error || log.status !== 0 ? '' : log.stdout.trim();
  return [content, formatSection('Recent Commits', history)].join('\n');
}

// A review target's whole diff as git prints it, for a reviewer that cannot
// run git and whose brief is too small to carry it.
export function collectReviewDiff(cwd: string, target: ReviewTarget): string {
  const repoRoot = getRepoRoot(cwd);
  const flags = ['--binary', '--no-ext-diff', '--submodule=diff'];
  if (target.mode === 'branch') {
    const { commitRange } = buildBranchComparison(repoRoot, target.baseRef);
    return formatSection(
      'Branch Diff',
      gitCollect(repoRoot, ['diff', ...flags, commitRange]).stdout,
    );
  }
  return [
    formatSection('Staged Diff', gitCollect(repoRoot, ['diff', '--cached', ...flags]).stdout),
    formatSection('Unstaged Diff', gitCollect(repoRoot, ['diff', ...flags]).stdout),
  ].join('\n');
}

export function collectReviewContext(
  cwd: string,
  target: ReviewTarget,
  options: CollectReviewContextOptions = {},
): ReviewContext {
  const repoRoot = getRepoRoot(cwd);
  const currentBranch = getCurrentBranch(repoRoot);
  const maxInlineFiles = normalizeMaxInlineFiles(options.maxInlineFiles);
  const maxInlineDiffBytes = normalizeMaxInlineDiffBytes(options.maxInlineDiffBytes);
  let details: WorkingTreeReviewDetails | BranchReviewDetails;
  let includeDiff: boolean;
  let diffBytes: number;

  if (target.mode === 'working-tree') {
    const state = getWorkingTreeState(repoRoot);
    diffBytes = measureCombinedGitOutputBytes(
      repoRoot,
      [
        ['diff', '--cached', '--binary', '--no-ext-diff', '--submodule=diff'],
        ['diff', '--binary', '--no-ext-diff', '--submodule=diff'],
      ],
      maxInlineDiffBytes,
    );
    includeDiff =
      options.includeDiff ??
      (listUniqueFiles(state.staged, state.unstaged, state.untracked).length <= maxInlineFiles &&
        diffBytes <= maxInlineDiffBytes);
    details = collectWorkingTreeContext(repoRoot, state, {
      includeDiff,
      maxUntrackedTotalBytes: maxInlineDiffBytes,
    });
  } else {
    const comparison = buildBranchComparison(repoRoot, target.baseRef);
    const fileCount = gitCollect(repoRoot, ['diff', '--name-only', comparison.commitRange])
      .stdout.trim()
      .split('\n')
      .filter(Boolean).length;
    diffBytes = measureGitOutputBytes(
      repoRoot,
      ['diff', '--binary', '--no-ext-diff', '--submodule=diff', comparison.commitRange],
      maxInlineDiffBytes,
    );
    includeDiff =
      options.includeDiff ?? (fileCount <= maxInlineFiles && diffBytes <= maxInlineDiffBytes);
    details = collectBranchContext(repoRoot, target.baseRef, { includeDiff, comparison });
  }

  return {
    cwd: repoRoot,
    repoRoot,
    branch: currentBranch,
    target,
    fileCount: details.changedFiles.length,
    diffBytes,
    inputMode: includeDiff ? 'inline-diff' : 'self-collect',
    collectionGuidance: buildAdversarialCollectionGuidance({ includeDiff }),
    ...details,
  };
}
