import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

import { canonicalPath, isWithin } from '../shared/fs.ts';
import { optionalString, recordLike } from '../shared/json.ts';

// What an Antigravity role may do, decided call by call. The protocol server
// asks before each command and each file write it is not already allowed to
// make, with the exact command line or path, and the companion answers. This
// is a decision about what the role is asked to do, not a sandbox: an allowed
// command runs with the user's own rights and their own git configuration.

export interface AgyPermissionPolicy {
  /** The implementer: it edits inside `cwd` and runs any command. */
  writes: boolean;
  /** The run's working directory. */
  cwd: string;
  /** Commands a read-only role was granted for this run, each matched exactly. */
  allowedCommands: readonly string[];
  /** The temp directory the implementer may also write in (the system's by default). */
  tempDir?: string;
  /** Whose shells read a command (this host's by default). */
  platform?: NodeJS.Platform;
}

export interface AgyToolCall {
  /** The tool's name as the server gives it (`run_command`, `write_file`, …). */
  name: string;
  /** The protocol's kind of call: `execute`, `edit`, `read`, or another. */
  kind: string;
  command: string | null;
  path: string | null;
}

// The parts of a protocol tool call a decision or a record needs.
export function readAgyToolCall(toolCall: unknown): AgyToolCall {
  const call = recordLike(toolCall);
  const input = recordLike(call?.rawInput) ?? recordLike(call?.args);
  const location = Array.isArray(call?.locations) ? recordLike(call.locations[0]) : null;
  // The command and the path as the server will use them, untrimmed: the
  // decision is about exactly that text.
  const text = (value: unknown): string | null =>
    typeof value === 'string' && value !== '' ? value : null;
  return {
    name: optionalString(call?.name) ?? 'tool',
    kind: optionalString(call?.kind) ?? '',
    command: text(input?.CommandLine),
    path: text(input?.Path) ?? text(location?.path),
  };
}

// What identifies a call in a message: its command, its path, or its name.
export function describeAgyToolCall(call: AgyToolCall): string {
  return call.command ?? call.path ?? call.name;
}

// A plain command is one a shell runs as exactly the words it reads as:
// nothing chains, redirects, substitutes, or escapes, no control character
// (a tab or a line break included), and a word outside quotes holds only
// characters no shell expands (no glob, brace, or comment). Quotes group
// characters literally. The result is the argument list, or null.
//
// Which shell the CLI hands a command to is not known, so the reading is the
// one every likely shell shares. On Windows that is cmd, PowerShell, or a
// POSIX shell: only double quotes group in all three, `%` and `^` are cmd's
// expansion and escape, and PowerShell splits a bare word at a comma and
// reads a bare `@`, so none of those is plain there. Quotes do not stop
// cmd's `%NAME%` and `!NAME!` expansions, and PowerShell reads typographic
// quotes and dashes as the plain ones, so on Windows a quoted word holds only
// the listed characters too.
const SHELL_CONTROL = /[;&|<>`$\\]/;
const BARE_CHARACTER = /[A-Za-z0-9_./:@^~=,+%-]/;
const WINDOWS_NEVER_PLAIN = /['%^!]/;
const WINDOWS_BARE_CHARACTER = /[A-Za-z0-9_./:~=+-]/;
const WINDOWS_QUOTED_CHARACTER = /[A-Za-z0-9_./:~=+\-, @{}*?[\]#]/;

export function splitPlainCommand(
  command: string,
  platform: NodeJS.Platform = process.platform,
): string[] | null {
  const windows = platform === 'win32';
  if (SHELL_CONTROL.test(command) || (windows && WINDOWS_NEVER_PLAIN.test(command))) {
    return null;
  }
  const bare = windows ? WINDOWS_BARE_CHARACTER : BARE_CHARACTER;
  const words: string[] = [];
  let word: string | null = null;
  let quote: string | null = null;
  for (const character of command) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) {
      return null;
    }
    if (quote) {
      if (character === quote) {
        quote = null;
      } else if (windows && !WINDOWS_QUOTED_CHARACTER.test(character)) {
        return null;
      } else {
        word += character;
      }
    } else if (character === "'" || character === '"') {
      quote = character;
      word ??= '';
    } else if (character === ' ') {
      if (word !== null) {
        words.push(word);
        word = null;
      }
    } else if (bare.test(character)) {
      word = (word ?? '') + character;
    } else {
      return null;
    }
  }
  if (quote) {
    return null;
  }
  if (word !== null) {
    words.push(word);
  }
  return words;
}

// The options of each git subcommand a read-only role may use: `flags` stand
// alone (or take their value as the next word), `valued` may also carry
// `=value`, and `patterns` are the short forms with a value attached. An
// option is matched whole, so no abbreviation of one that is not listed gets
// through. Left out on purpose: everything that writes a file (`--output`) or
// runs a program (`--ext-diff`, `--textconv`, a pager), and every option of
// `git` itself, which would come before the subcommand.
interface GitRule {
  flags: ReadonlySet<string>;
  valued: ReadonlySet<string>;
  patterns: readonly RegExp[];
  /** False where a word that is no option would change something (`git branch <name>`). */
  positionals: boolean;
}

function gitRule(
  flags: string,
  valued = '',
  patterns: readonly RegExp[] = [],
  positionals = true,
): GitRule {
  const words = (text: string): string[] => text.split(/\s+/).filter(Boolean);
  return { flags: new Set(words(flags)), valued: new Set(words(valued)), patterns, positionals };
}

const DIFF_FLAGS = `-p -u --patch -s --no-patch --stat --numstat --shortstat --dirstat --summary
  --patch-with-stat --compact-summary --name-only --name-status --raw --cached --staged
  --merge-base --no-color --no-ext-diff --no-textconv --no-prefix --no-renames --full-index
  --binary -a --text -R -w -b --ignore-all-space --ignore-space-change --ignore-space-at-eol
  --ignore-blank-lines --ignore-cr-at-eol --minimal --patience --histogram -M -C --find-renames
  --find-copies --find-copies-harder -W --function-context --exit-code --quiet --check -z
  --word-diff --color-words --cc --no-abbrev --abbrev --submodule --pickaxe-regex --pickaxe-all
  -S -G`;
const DIFF_VALUED = `--stat --unified --diff-filter --word-diff --word-diff-regex --color
  --submodule --find-renames --find-copies --abbrev --inter-hunk-context --diff-algorithm
  --relative --ignore-submodules --dirstat --src-prefix --dst-prefix --line-prefix
  --ws-error-highlight --color-moved --anchored --stat-width --stat-name-width --stat-count
  --find-object`;
const DIFF_PATTERNS = [/^-U\d+$/, /^-[MCB]\d*%?$/, /^-[SG].+$/];
const LOG_FLAGS = `${DIFF_FLAGS} --oneline --graph --all --branches --tags --remotes --decorate
  --no-decorate --follow --merges --no-merges --first-parent --reverse --abbrev-commit
  --no-abbrev-commit --topo-order --date-order --author-date-order --left-right --left-only
  --right-only --cherry-pick --cherry-mark --cherry --source --full-history --simplify-merges
  --ancestry-path -i --regexp-ignore-case -E --extended-regexp -F --fixed-strings -P
  --perl-regexp --all-match --invert-grep -g --walk-reflogs --no-walk --boundary --parents
  --children --show-pulls --relative-date --no-notes -n -L`;
const LOG_VALUED = `${DIFF_VALUED} --format --pretty --date --since --after --until --before
  --author --committer --grep --max-count --skip --decorate --min-parents --max-parents
  --branches --tags --remotes --glob --exclude --decorate-refs --decorate-refs-exclude --no-walk`;
const LOG_PATTERNS = [...DIFF_PATTERNS, /^-\d+$/, /^-n\d+$/, /^-L.+$/];

const READ_ONLY_GIT: Readonly<Record<string, GitRule>> = {
  status: gitRule(
    `-s --short -b --branch --long --porcelain -z -u -uall -uno -unormal --ignored --renames
     --no-renames --ahead-behind --no-ahead-behind --show-stash -v --verbose`,
    '--porcelain --untracked-files --ignored --ignore-submodules --find-renames',
  ),
  diff: gitRule(DIFF_FLAGS, DIFF_VALUED, DIFF_PATTERNS),
  log: gitRule(LOG_FLAGS, LOG_VALUED, LOG_PATTERNS),
  show: gitRule(LOG_FLAGS, LOG_VALUED, LOG_PATTERNS),
  blame: gitRule(
    `-w -M -C -l -s -e -f -n -p -c -t -b --porcelain --line-porcelain --root --first-parent
     --show-email --show-name --show-number -L`,
    '--date --abbrev',
    [/^-L.+$/, /^-[MC]\d+$/],
  ),
  'ls-files': gitRule(
    `-c --cached -d --deleted -m --modified -o --others -i --ignored -s --stage -u --unmerged
     -k --killed -z -t -v -f --full-name --exclude-standard --error-unmatch
     --recurse-submodules --deduplicate --eol`,
    '--abbrev --exclude --format',
  ),
  'rev-parse': gitRule(
    `--show-toplevel --show-prefix --show-cdup --git-dir --absolute-git-dir --git-common-dir
     --is-inside-work-tree --is-inside-git-dir --is-bare-repository --is-shallow-repository
     --abbrev-ref --symbolic --symbolic-full-name --short --verify -q --quiet --all --branches
     --tags --remotes --show-superproject-working-tree --show-object-format`,
    '--short --abbrev-ref --default --branches --tags --remotes --glob --path-format',
  ),
  'merge-base': gitRule('-a --all --octopus --independent --is-ancestor --fork-point'),
  describe: gitRule(
    '--tags --all --always --long --dirty --contains --exact-match --first-parent',
    '--abbrev --match --exclude --dirty --candidates',
  ),
  // Listing only: a word that is no option would name a branch to create.
  branch: gitRule(
    '--show-current -a --all -r --remotes -v -vv --list -l --no-color',
    '--contains --no-contains --merged --no-merged --sort --points-at --format',
    [],
    false,
  ),
};

// Several one-letter flags written as one word (`-sb`), each of them listed.
function isFlagCluster(option: string, rule: GitRule): boolean {
  return (
    /^-[A-Za-z]{2,}$/.test(option) &&
    [...option.slice(1)].every((letter) => rule.flags.has(`-${letter}`))
  );
}

// Why a command is not read-only git inspection, or null when it is.
export function readOnlyGitRefusal(
  command: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const general =
    'this role runs only read-only git inspection as one plain command, and the commands it was granted';
  // White space around the whole command changes nothing a shell runs.
  const words = splitPlainCommand(command.trim(), platform);
  if (!words || words[0] !== 'git' || words.length < 2) {
    return general;
  }
  const subcommand = words[1] as string;
  const rule = Object.hasOwn(READ_ONLY_GIT, subcommand) ? READ_ONLY_GIT[subcommand] : undefined;
  if (!rule) {
    return general;
  }
  // Every word that starts with a dash must be a listed option, wherever it
  // stands: git may read one as an option even after `--`, when an option
  // before it takes the `--` as its value.
  for (const word of words.slice(2)) {
    if (!word.startsWith('-')) {
      if (!rule.positionals) {
        return `git ${subcommand} takes only its listing options in this role`;
      }
      continue;
    }
    if (word === '--') {
      if (!rule.positionals) {
        return `git ${subcommand} takes only its listing options in this role`;
      }
      continue;
    }
    const equals = word.indexOf('=');
    const listed =
      equals === -1
        ? rule.flags.has(word) ||
          rule.valued.has(word) ||
          rule.patterns.some((pattern) => pattern.test(word)) ||
          isFlagCluster(word, rule)
        : rule.valued.has(word.slice(0, equals));
    if (!listed) {
      return `the git ${subcommand} option ${equals === -1 ? word : word.slice(0, equals)} is not one this role may use`;
    }
  }
  return null;
}

export function isReadOnlyGitCommand(
  command: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return readOnlyGitRefusal(command, platform) === null;
}

// Where a write would land, read as the filesystem reads the path: one part
// at a time from the root, each symbolic link followed where it stands and
// each `..` taken from the directory reached so far (so `link/../file` is
// beside the link's target, not beside the link). Parts that do not exist yet
// are appended as written. Null for a path that cannot be placed: a link
// that points at nothing, or a `..` after a part that does not exist.
function canonicalWriteTarget(cwd: string, target: string): string | null {
  const absolute = path.isAbsolute(target) ? target : `${cwd}${path.sep}${target}`;
  const root = path.parse(absolute).root;
  const parts = absolute
    .slice(root.length)
    .split(path.sep === '\\' ? /[\\/]+/ : /\/+/)
    .filter((part) => part !== '' && part !== '.');
  // Windows reads more into a name than its letters: a colon names another
  // drive's current directory or a stream of a file, and a trailing dot or
  // space is dropped (so `.. ` is `..`). None of those can be placed.
  if (
    process.platform === 'win32' &&
    parts.some((part) => part !== '..' && (part.includes(':') || /[. ]$/.test(part)))
  ) {
    return null;
  }
  let current: string;
  try {
    current = fs.realpathSync.native(root);
  } catch {
    return null;
  }
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index] as string;
    if (part === '..') {
      current = path.dirname(current);
      continue;
    }
    const next = path.join(current, part);
    try {
      current = fs.realpathSync.native(next);
      continue;
    } catch {
      try {
        fs.lstatSync(next);
        return null;
      } catch {
        // Nothing is there: the rest of the path is new.
      }
    }
    const rest = parts.slice(index);
    return rest.includes('..') ? null : path.join(current, ...rest);
  }
  return current;
}

export interface AgyPermissionDecision {
  allow: boolean;
  /** Why a call is refused, for the follow-up that tells the role. */
  reason: string | null;
}

export function decideAgyPermission(
  call: AgyToolCall,
  policy: AgyPermissionPolicy,
): AgyPermissionDecision {
  const refuse = (reason: string): AgyPermissionDecision => ({ allow: false, reason });
  const allow: AgyPermissionDecision = { allow: true, reason: null };
  if (call.kind === 'read') {
    return allow;
  }
  if (call.kind === 'execute') {
    if (policy.writes) {
      return allow;
    }
    const command = call.command ?? '';
    if (policy.allowedCommands.includes(command.trim())) {
      return allow;
    }
    const refusal = readOnlyGitRefusal(command, policy.platform);
    return refusal === null ? allow : refuse(refusal);
  }
  if (call.kind === 'edit') {
    if (!policy.writes) {
      return refuse('this role is read-only');
    }
    const target = call.path ? canonicalWriteTarget(policy.cwd, call.path) : null;
    if (
      target &&
      (isWithin(target, canonicalPath(policy.cwd)) ||
        isWithin(target, canonicalPath(policy.tempDir ?? os.tmpdir())))
    ) {
      return allow;
    }
    return refuse('a write outside the working directory');
  }
  return refuse('this kind of call is not available to a Stereo role');
}
