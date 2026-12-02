import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import test from 'node:test';

import {
  decideAgyPermission,
  describeAgyToolCall,
  isReadOnlyGitCommand,
  readAgyToolCall,
  readOnlyGitRefusal,
  splitPlainCommand,
} from '../plugins/stereo/src/runtime/agy-permissions.ts';
import type { AgyPermissionPolicy } from '../plugins/stereo/src/runtime/agy-permissions.ts';
import {
  extractJsonObject,
  unsupportedSchemaKeywords,
  validateJsonSchema,
} from '../plugins/stereo/src/shared/json-schema.ts';
import { makeTempDir } from './helpers.ts';

// What an Antigravity role may do, decided per call, and the schema check the
// companion runs on a structured answer. No process is started.

const cwd = makeTempDir();
// Commands are read as a POSIX shell reads them unless a test says otherwise:
// the rules for Windows shells have a test of their own.
const reader: AgyPermissionPolicy = {
  writes: false,
  cwd,
  allowedCommands: ['npm test'],
  platform: 'linux',
};
const writer: AgyPermissionPolicy = { writes: true, cwd, allowedCommands: [], platform: 'linux' };
const command = (line: string) => ({
  name: 'run_command',
  kind: 'execute',
  command: line,
  path: null,
});
const edit = (target: string | null) => ({
  name: 'write_file',
  kind: 'edit',
  command: null,
  path: target,
});
const GENERAL =
  'this role runs only read-only git inspection as one plain command, and the commands it was granted';

test('a plain command is read as the words a shell would run, or not at all', () => {
  assert.deepEqual(splitPlainCommand('  git  log -n 5 ', 'linux'), ['git', 'log', '-n', '5']);
  assert.deepEqual(splitPlainCommand(`git log --format='%h %s' "a b"c ''`, 'linux'), [
    'git',
    'log',
    '--format=%h %s',
    'a bc',
    '',
  ]);
  // Quotes make a glob, a brace, or a comment literal.
  assert.deepEqual(splitPlainCommand("git show 'HEAD@{1}:a.txt' '*.ts'", 'linux'), [
    'git',
    'show',
    'HEAD@{1}:a.txt',
    '*.ts',
  ]);
  for (const refused of [
    'a; b',
    'a && b',
    'a | b',
    'a > b',
    'a < b',
    'a $(b)',
    'a `b`',
    'a \\ b',
    'a\tb',
    'a\nb',
    'a *',
    'a ?',
    'a [b]',
    'a {b,c}',
    'a # b',
    'a (b)',
    'a !b',
    "a 'unclosed",
    'a "unclosed',
  ]) {
    assert.equal(splitPlainCommand(refused, 'linux'), null, JSON.stringify(refused));
  }
});

test('read-only git inspection is one plain command with only listed options', () => {
  for (const allowed of [
    'git status',
    'git status -sb',
    'git status --porcelain=v2 --untracked-files=all',
    'git diff',
    'git diff --stat --cached',
    'git diff HEAD~1 -- src/a.ts',
    'git diff -U10 -M90% --no-ext-diff --no-textconv main...HEAD',
    "git log --format='%h %s' -n 5",
    'git log --oneline -20 --since=2.weeks --author=someone -- src',
    'git log -p -S needle -L1,20:README.md',
    "git show 'HEAD@{1}:README.md'",
    'git show --stat HEAD^',
    'git blame -L 1,20 -w README.md',
    'git ls-files -mo --exclude-standard',
    'git rev-parse --abbrev-ref HEAD',
    'git merge-base --is-ancestor main HEAD',
    'git describe --tags --always',
    'git branch --show-current',
    'git branch -a --contains=HEAD',
    '  git status  ',
  ]) {
    assert.equal(readOnlyGitRefusal(allowed, 'linux'), null, allowed);
    assert.equal(isReadOnlyGitCommand(allowed, 'linux'), true, allowed);
  }
  const option = (name: string, subcommand = 'diff') =>
    `the git ${subcommand} option ${name} is not one this role may use`;
  const listing = 'git branch takes only its listing options in this role';
  const cases: Array<[string, string]> = [
    // Options that write a file or run a program, however they are spelled.
    ['git diff --output=patch.txt', option('--output')],
    ['git diff --output patch.txt', option('--output')],
    ['git diff "--output=/tmp/owned"', option('--output')],
    ["git diff '--output=/tmp/owned'", option('--output')],
    ['git diff --outp=/tmp/owned', option('--outp')],
    ['git log --ext-diff', option('--ext-diff', 'log')],
    ['git show --textconv', option('--textconv', 'show')],
    ['git diff -pO/tmp/order', option('-pO/tmp/order')],
    // An option that takes the next word can swallow `--`, so a word after it
    // is checked like any other.
    ['git blame -L -- --output=/tmp/owned HEAD -- README.md', option('--output', 'blame')],
    ['git log -S -- --output=/tmp/owned', option('--output', 'log')],
    ['git diff -- --output=x', option('--output')],
    ['git log --no-index', option('--no-index', 'log')],
    ['git branch new-branch', listing],
    ['git branch -D main', option('-D', 'branch')],
    ['git branch -- new-branch', listing],
    // Not a listed subcommand, not git, or not a plain command.
    ['git', GENERAL],
    ['git push', GENERAL],
    ['git commit -m x', GENERAL],
    ['git checkout main', GENERAL],
    ['git -c core.pager=x log', GENERAL],
    ['git --git-dir=/x status', GENERAL],
    ['git diff\t--output=/tmp/owned', GENERAL],
    ['git diff {--output=/tmp/x,HEAD}', GENERAL],
    ['git show HEAD@{1}:README.md', GENERAL],
    ['git log *', GENERAL],
    ['git status && rm -rf x', GENERAL],
    ['git status; touch x', GENERAL],
    ['git diff | tee out', GENERAL],
    ['git diff > out', GENERAL],
    ['git log $(touch x)', GENERAL],
    ['git log `touch x`', GENERAL],
    ['git status\ntouch x', GENERAL],
    ['git status \\', GENERAL],
    ['gitk', GENERAL],
    ['ls -la', GENERAL],
    ['FOO=bar git status', GENERAL],
  ];
  for (const [refused, reason] of cases) {
    assert.equal(isReadOnlyGitCommand(refused, 'linux'), false, JSON.stringify(refused));
    assert.equal(readOnlyGitRefusal(refused, 'linux'), reason, JSON.stringify(refused));
  }
});

test('on Windows a command is plain only as cmd, PowerShell, and a POSIX shell all read it', () => {
  assert.deepEqual(splitPlainCommand('git log "a b" -n 5 src/a.ts', 'win32'), [
    'git',
    'log',
    'a b',
    '-n',
    '5',
    'src/a.ts',
  ]);
  for (const allowed of [
    'git status --short',
    'git diff --stat HEAD~1 -- src/a.ts',
    'git blame "-L1,20" README.md',
    'git show "HEAD@{1}:README.md"',
    'git log --oneline -- "src/*.ts" "docs/[a-c]?.md"',
    'git log "--grep=fix #12, part 2"',
    'git log --oneline -20 "--author=a b"',
  ]) {
    assert.equal(readOnlyGitRefusal(allowed, 'win32'), null, allowed);
    // Nothing is plain on Windows that is not plain everywhere.
    assert.equal(readOnlyGitRefusal(allowed, 'linux'), null, allowed);
  }
  for (const refused of [
    // cmd does not group with single quotes: it would pass two words, the
    // second an option.
    "git log 'x --output=/tmp/owned'",
    // PowerShell splits a bare word at a comma, and reads a bare @.
    'git log x,--output=/tmp/owned',
    'git blame -L1,20 README.md',
    'git show HEAD@{1}',
    'git log @args',
    // cmd expands %NAME% and escapes with ^, inside double quotes too.
    'git log --format=%h',
    'git log "--format=%h %s"',
    'git show HEAD^',
    'git log "a^b"',
    // cmd expands !NAME! inside quotes when delayed expansion is on: an unset
    // name would vanish and leave the option at the start of the word.
    'git log "!UNSET!--output=owned"',
    'git log "a!b"',
    'git log "(a)"',
    // PowerShell reads typographic quotes and dashes as the plain ones, so
    // these would close the quoted word and leave an option outside it.
    'git log "HEAD\u201d --output=owned \u201cHEAD"',
    'git log "HEAD\u2019 --output=owned \u2018HEAD"',
    'git log \u2014output=owned',
    'git log "caf\u00e9"',
    // A backslash is an escape to a POSIX shell, on any platform.
    'git diff -- src\\a.ts',
    'git diff --output=x',
  ]) {
    assert.notEqual(readOnlyGitRefusal(refused, 'win32'), null, refused);
  }
  // To a POSIX shell a typographic quote inside quotes is a letter like any other.
  assert.equal(readOnlyGitRefusal('git log "HEAD\u201d --output=owned \u201cHEAD"', 'linux'), null);
  const policy: AgyPermissionPolicy = { ...reader, platform: 'win32' };
  assert.equal(decideAgyPermission(command('git show HEAD^'), policy).allow, false);
  assert.equal(decideAgyPermission(command('git show HEAD^'), reader).allow, true);
  // A granted command is matched as written, whatever the platform.
  assert.equal(decideAgyPermission(command('npm test'), policy).allow, true);
});

test('a read-only role runs git inspection and its exact grants, and never writes', () => {
  assert.deepEqual(decideAgyPermission(command('git diff'), reader), { allow: true, reason: null });
  assert.equal(decideAgyPermission(command(' npm test '), reader).allow, true);
  for (const refused of ['npm test -- --watch', 'npm run lint', 'ls', 'npm test && rm -rf x']) {
    assert.deepEqual(
      decideAgyPermission(command(refused), reader),
      { allow: false, reason: GENERAL },
      refused,
    );
  }
  assert.deepEqual(decideAgyPermission(command('git diff --output=x'), reader), {
    allow: false,
    reason: 'the git diff option --output is not one this role may use',
  });
  assert.deepEqual(decideAgyPermission(edit(path.join(cwd, 'a.txt')), reader), {
    allow: false,
    reason: 'this role is read-only',
  });
  // Reading is never the question; anything else the protocol offers is.
  const read = { name: 'read_file', kind: 'read', command: null, path: '/etc/hosts' };
  assert.equal(decideAgyPermission(read, reader).allow, true);
  for (const kind of ['fetch', 'other', '']) {
    const call = { name: 'call_mcp_tool', kind, command: null, path: null };
    assert.equal(decideAgyPermission(call, reader).allow, false, kind);
    assert.equal(decideAgyPermission(call, writer).allow, false, kind);
  }
});

test('the implementer runs any command and writes only inside its directory or the temp directory', () => {
  assert.equal(decideAgyPermission(command('npm test && npm run build'), writer).allow, true);
  for (const inside of [
    path.join(cwd, 'a.txt'),
    path.join(cwd, 'src', 'new', 'b.ts'),
    'relative.txt',
    path.join(os.tmpdir(), 'scratch.txt'),
  ]) {
    assert.equal(decideAgyPermission(edit(inside), writer).allow, true, inside);
  }
  for (const outside of [
    path.join(os.homedir(), 'a.txt'),
    path.join(cwd, '..', '..', '..', 'etc', 'hosts'),
    path.resolve('/etc/hosts'),
    null,
  ]) {
    assert.deepEqual(
      decideAgyPermission(edit(outside), writer),
      { allow: false, reason: 'a write outside the working directory' },
      String(outside),
    );
  }
});

test(
  'a write is judged by where it lands once symbolic links are followed',
  { skip: process.platform === 'win32' },
  () => {
    // Every test directory is under the system temp directory, so the
    // policy's temp directory is one of them and another stands for outside.
    const scratch = makeTempDir();
    const outside = makeTempDir();
    const policy = { ...writer, tempDir: scratch };
    fs.mkdirSync(path.join(cwd, 'real'));
    fs.symlinkSync(outside, path.join(cwd, 'linked'));
    fs.symlinkSync(path.join(outside, 'missing'), path.join(cwd, 'dangling'));
    fs.symlinkSync(path.join(cwd, 'real'), path.join(cwd, 'inner'));
    fs.symlinkSync(outside, path.join(scratch, 'tmp-link'));
    for (const target of [
      path.join(cwd, 'linked', 'file.txt'),
      path.join(cwd, 'linked', 'new', 'deep', 'file.txt'),
      path.join(cwd, 'dangling'),
      path.join(cwd, 'dangling', 'file.txt'),
      path.join(scratch, 'tmp-link', 'file.txt'),
      path.join(outside, 'file.txt'),
      // `..` is taken from where the link leads, not from where it stands.
      `${cwd}/linked/../file.txt`,
      `${cwd}/linked/deeper/../../file.txt`,
      'linked/../file.txt',
      // And cannot follow a part that does not exist.
      `${cwd}/missing/../../file.txt`,
    ]) {
      assert.deepEqual(
        decideAgyPermission(edit(target), policy),
        { allow: false, reason: 'a write outside the working directory' },
        target,
      );
    }
    // A link that stays inside, and a path whose directories do not exist yet.
    for (const target of [
      path.join(cwd, 'inner', 'file.txt'),
      path.join(cwd, 'inner', 'new', 'file.txt'),
      path.join(scratch, 'scratch.txt'),
      `${cwd}/real/../file.txt`,
      `${cwd}/inner/../real/./file.txt`,
      `${cwd}//real///file.txt`,
    ]) {
      assert.equal(decideAgyPermission(edit(target), policy).allow, true, target);
    }
  },
);

test(
  'on Windows a path with a drive-relative part, a stream, or a trailing dot or space is refused',
  { skip: process.platform !== 'win32' },
  () => {
    for (const target of [
      'D:file.txt',
      path.join(cwd, 'file.txt:stream'),
      path.join(cwd, 'dir.', 'file.txt'),
      path.join(cwd, 'dir ', 'file.txt'),
      `${cwd}\\.. \\..\\file.txt`,
    ]) {
      assert.deepEqual(
        decideAgyPermission(edit(target), writer),
        { allow: false, reason: 'a write outside the working directory' },
        target,
      );
    }
    assert.equal(decideAgyPermission(edit(`${cwd}\\sub/new\\file.txt`), writer).allow, true);
  },
);

test('a protocol tool call is read from its raw input, its args, or its location', () => {
  assert.deepEqual(
    readAgyToolCall({
      name: 'run_command',
      kind: 'execute',
      rawInput: { CommandLine: 'npm test' },
    }),
    { name: 'run_command', kind: 'execute', command: 'npm test', path: null },
  );
  assert.deepEqual(
    readAgyToolCall({ name: 'write_file', kind: 'edit', args: { Path: '/r/a.txt' } }),
    { name: 'write_file', kind: 'edit', command: null, path: '/r/a.txt' },
  );
  assert.equal(
    readAgyToolCall({ name: 'edit_file', locations: [{ path: '/r/b.txt' }] }).path,
    '/r/b.txt',
  );
  assert.deepEqual(readAgyToolCall(null), { name: 'tool', kind: '', command: null, path: null });
  // The command is kept as the server will run it. White space around it
  // changes nothing; a line break inside it is a second command.
  const padded = readAgyToolCall({ kind: 'execute', rawInput: { CommandLine: ' git status\n' } });
  assert.equal(padded.command, ' git status\n');
  assert.equal(decideAgyPermission(padded, reader).allow, true);
  const second = readAgyToolCall({ rawInput: { CommandLine: 'git status\ngit push' } });
  assert.equal(decideAgyPermission({ ...second, kind: 'execute' }, reader).allow, false);
  assert.equal(describeAgyToolCall(command('npm test')), 'npm test');
  assert.equal(describeAgyToolCall(edit('/r/a.txt')), '/r/a.txt');
  assert.equal(describeAgyToolCall(readAgyToolCall({ name: 'call_mcp_tool' })), 'call_mcp_tool');
});

test('the schema check names each departure by its path', () => {
  const schema = {
    type: 'object',
    additionalProperties: false,
    required: ['verdict', 'findings'],
    properties: {
      verdict: { type: 'string', enum: ['approve', 'needs-attention'] },
      summary: { type: 'string', minLength: 1 },
      findings: {
        type: 'array',
        items: {
          type: 'object',
          required: ['line'],
          properties: {
            line: { type: 'integer', minimum: 1 },
            confidence: { type: 'number', maximum: 1 },
          },
        },
      },
      note: { type: ['string', 'null'] },
    },
  };
  assert.deepEqual(
    validateJsonSchema({ verdict: 'approve', findings: [], note: null }, schema),
    [],
  );
  assert.deepEqual(
    validateJsonSchema(
      {
        verdict: 'maybe',
        summary: '',
        findings: [{ line: 0, confidence: 2 }, { line: 1.5 }, 'x'],
        extra: 1,
      },
      schema,
    ),
    [
      '$.verdict must be one of "approve", "needs-attention"',
      '$.summary must have at least 1 character(s)',
      '$.findings[0].line must be at least 1',
      '$.findings[0].confidence must be at most 1',
      '$.findings[1].line must be integer, not number',
      '$.findings[2] must be object, not string',
      '$.extra is not an allowed property',
    ],
  );
  assert.deepEqual(validateJsonSchema({}, schema), [
    '$.verdict is required',
    '$.findings is required',
  ]);
  assert.deepEqual(validateJsonSchema([], schema), ['$ must be object, not array']);
  // A string's length is counted in characters, and a number JSON cannot
  // hold is a departure wherever it is, declared or not.
  assert.deepEqual(validateJsonSchema('\u{1F600}', { type: 'string', minLength: 2 }), [
    '$ must have at least 2 character(s)',
  ]);
  assert.deepEqual(validateJsonSchema('ab', { type: 'string', minLength: 2 }), []);
  assert.deepEqual(
    validateJsonSchema(JSON.parse('{"n":1e400,"other":{"list":[1,-1e400]}}'), {
      type: 'object',
      properties: { n: { type: 'number' } },
    }),
    [
      '$.n is a number too large to represent',
      '$.other.list[1] is a number too large to represent',
    ],
  );
  // An integer is a number; no schema is no constraint.
  assert.deepEqual(validateJsonSchema(3, { type: 'number' }), []);
  assert.deepEqual(validateJsonSchema('anything', null), []);
});

test('a schema constraint the check does not enforce is named, so the schema can be refused', () => {
  // The plugin's own schemas stay inside the subset.
  const directory = path.join(import.meta.dirname, '..', 'plugins', 'stereo', 'schemas');
  const files = fs.readdirSync(directory).filter((name) => name.endsWith('.json'));
  assert.ok(files.length >= 3);
  for (const file of files) {
    const schema = JSON.parse(fs.readFileSync(path.join(directory, file), 'utf8'));
    assert.deepEqual(unsupportedSchemaKeywords(schema), [], file);
  }
  assert.deepEqual(
    unsupportedSchemaKeywords({
      $schema: 'x',
      title: 't',
      description: 'd',
      type: 'object',
      additionalProperties: true,
      properties: { a: { type: 'string', enum: ['x', null, 1] } },
    }),
    [],
  );
  assert.deepEqual(
    unsupportedSchemaKeywords({
      type: 'object',
      anyOf: [{ required: ['a'] }],
      additionalProperties: { type: 'string' },
      properties: {
        code: { type: 'string', pattern: '^[A-Z]+$', maxLength: 3 },
        list: { type: 'array', items: [{ type: 'string' }], minItems: 1 },
        nested: { type: 'array', items: { type: 'object', properties: { n: { const: 1 } } } },
        choice: { enum: [{ a: 1 }] },
        open: true,
      },
    }),
    [
      'anyOf at $',
      'additionalProperties at $ (not in a form that is checked)',
      'pattern at $.code',
      'maxLength at $.code',
      '$.list[] (not a schema object)',
      'minItems at $.list',
      'const at $.nested[].n',
      'enum at $.choice (not in a form that is checked)',
      '$.open (not a schema object)',
    ],
  );
  assert.deepEqual(unsupportedSchemaKeywords(true), ['$ (not a schema object)']);
  // A listed keyword in a form the check would skip is no better than an
  // unlisted one.
  const malformed: Array<[string, unknown]> = [
    ['type', {}],
    ['type', 'text'],
    ['type', []],
    ['type', ['string', 1]],
    ['enum', 'a'],
    ['minLength', '2'],
    ['minLength', -1],
    ['minLength', 1.5],
    ['minimum', '2'],
    ['maximum', null],
    ['required', 'name'],
    ['required', [1]],
    ['additionalProperties', 'false'],
    ['properties', []],
  ];
  for (const [key, value] of malformed) {
    assert.deepEqual(
      unsupportedSchemaKeywords({ properties: { p: { [key]: value } } }),
      [`${key} at $.p (not in a form that is checked)`],
      `${key}: ${JSON.stringify(value)}`,
    );
  }
  assert.deepEqual(unsupportedSchemaKeywords({ items: 'x' }), ['$[] (not a schema object)']);
});

test('the JSON object is read from the whole answer, a fenced block, or the braces inside prose', () => {
  assert.deepEqual(extractJsonObject(' {"a":1} '), { a: 1 });
  assert.deepEqual(extractJsonObject('Here it is:\n```json\n{"a":2}\n```\nDone.'), { a: 2 });
  assert.deepEqual(extractJsonObject('Result: {"a":{"b":3}} as asked'), { a: { b: 3 } });
  for (const none of ['', 'no object here', '[1,2]', '{"a":', '"text"']) {
    assert.equal(extractJsonObject(none), null, none);
  }
});
