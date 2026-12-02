import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  assertAgyEffortListed,
  defaultAgyEffort,
  describeAgyCatalogSource,
  describeAgyModels,
  isAgySelection,
  loadAgyCatalog,
  normalizeAgyEffort,
  parseAgyModelList,
  parseAgySelection,
  recordAgyCatalogFetchFailure,
  resolveAgyCatalogFile,
  resolveAgySelection,
  writeAgyCatalogCache,
} from '../plugins/stereo/src/models/agy-models.ts';
import type { AgyCatalog } from '../plugins/stereo/src/models/agy-models.ts';
import {
  defaultModelEffort,
  describeModels,
  normalizeReasoningEffort,
  parseModelSelection,
} from '../plugins/stereo/src/models/registry.ts';
import {
  parseRoleSelection,
  resolveLaunchEffort,
} from '../plugins/stereo/src/models/role-defaults.ts';
import { FAKE_AGY_MODELS } from './fake-agy-fixture.ts';
import { catalogFixture, makeTempDir } from './helpers.ts';

const LISTED = parseAgyModelList(`Fetching available models...\n${FAKE_AGY_MODELS.join('\n')}\n`);

function listed(): AgyCatalog {
  return catalogFixture(LISTED);
}

const NOT_FETCHED: AgyCatalog = {
  source: 'builtin',
  path: null,
  fetchedAt: null,
  models: [],
  problems: [],
};

test('parseAgyModelList folds the effort slugs of one model and keeps other slugs whole', () => {
  assert.deepEqual(LISTED, [
    {
      id: 'gemini-4-hydrogen',
      family: 'hydrogen',
      version: '4',
      efforts: ['low', 'medium', 'high', 'xhigh'],
    },
    { id: 'gemini-3.8-flash', family: 'flash', version: '3.8', efforts: ['medium', 'high'] },
    { id: 'gemini-3.7-flash', family: 'flash', version: '3.7', efforts: ['medium'] },
    { id: 'gemini-pro-orchestrator', family: null, version: null, efforts: [] },
  ]);
  // A line without a tab is not a model: the progress line, an error, a blank.
  assert.deepEqual(parseAgyModelList('Fetching available models...\n\nerror: nope\n'), []);
  // Windows line endings and a slug in another case.
  assert.deepEqual(
    parseAgyModelList('Gemini-4-Neon-Max\tGemini 4 Neon (Max)\r\n').map((model) => model.id),
    ['gemini-4-neon'],
  );
});

test('an agy: selection is its own grammar, and the codex: prefix never wraps it', () => {
  assert.equal(isAgySelection(' AGY:hydrogen '), true);
  assert.equal(isAgySelection('codex:hydrogen'), false);
  assert.deepEqual(parseAgySelection(' agy:Hydrogen-4 '), {
    normalized: 'agy:Hydrogen-4',
    key: 'hydrogen-4',
  });
  for (const bad of ['agy:', 'agy:  ', 'agy:a b', 'agy:x@y', 'agy:claude:opus']) {
    assert.throws(() => parseAgySelection(bad), /^Error: Unsupported model "agy:/, bad);
  }
  assert.throws(
    () => parseAgySelection('agy:', { flag: 'planner' }),
    /^Error: Unsupported model "agy:" for --planner\. Use agy:<family>\[-<version>\]/,
  );
  assert.deepEqual(parseModelSelection('agy:hydrogen'), {
    runtime: 'agy',
    agy: { normalized: 'agy:hydrogen', key: 'hydrogen' },
  });
  assert.throws(
    () => parseModelSelection('codex:agy:hydrogen'),
    /agy: selections are not Codex models/,
  );
});

test('a selection resolves to the newest listed version, a pinned one, or a listed id', () => {
  const catalog = listed();
  const resolve = (model: string) => resolveAgySelection(parseAgySelection(model), catalog);
  assert.equal(resolve('agy:hydrogen'), 'gemini-4-hydrogen');
  assert.equal(resolve('agy:hydrogen-4'), 'gemini-4-hydrogen');
  assert.equal(resolve('agy:flash'), 'gemini-3.8-flash');
  assert.equal(resolve('agy:flash-3.7'), 'gemini-3.7-flash');
  assert.equal(resolve('agy:flash-3-7'), 'gemini-3.7-flash');
  // The id a dry run pins resolves to itself; so does a slug with no family.
  assert.equal(resolve('agy:gemini-4-hydrogen'), 'gemini-4-hydrogen');
  assert.equal(resolve('agy:Gemini-Pro-Orchestrator'), 'gemini-pro-orchestrator');
  const hint =
    'Use agy:<family>[-<version>] with a family /stereo:setup lists (for example agy:hydrogen or agy:hydrogen-4).';
  for (const unknown of ['agy:neon', 'agy:hydrogen-5', 'agy:gemini-4-hydrogen-high']) {
    assert.throws(
      () => resolve(unknown),
      new Error(
        `Cannot resolve "${unknown}": the Antigravity model list lists agy:flash, agy:hydrogen. ${hint}`,
      ),
    );
  }
  assert.throws(
    () => resolveAgySelection(parseAgySelection('agy:hydrogen'), NOT_FETCHED),
    new Error(
      `Cannot resolve "agy:hydrogen": no Antigravity model list has been fetched yet (/stereo:setup fetches it). ${hint}`,
    ),
  );
  assert.throws(
    () =>
      resolveAgySelection(parseAgySelection('agy:hydrogen'), {
        ...NOT_FETCHED,
        fetchFailure: 'exit 1',
      }),
    new Error(
      `Cannot resolve "agy:hydrogen": fetching the Antigravity model list failed (exit 1). ${hint}`,
    ),
  );
});

test('efforts follow the Antigravity ladder and what the model lists', () => {
  const catalog = listed();
  assert.equal(normalizeAgyEffort(' XHigh '), 'xhigh');
  assert.equal(normalizeAgyEffort(''), null);
  assert.equal(normalizeReasoningEffort('max', 'agy'), 'max');
  assert.throws(
    () => normalizeReasoningEffort('ultra', 'agy', '--planner-effort'),
    new Error(
      'Unsupported reasoning effort "ultra" for an Antigravity-routed role (--planner-effort). Use one of: low, medium, high, xhigh, max.',
    ),
  );
  assertAgyEffortListed('gemini-4-hydrogen', 'xhigh', catalog);
  assertAgyEffortListed('gemini-4-hydrogen', null, catalog);
  assertAgyEffortListed('not-listed', 'max', catalog);
  assert.throws(
    () => assertAgyEffortListed('gemini-4-hydrogen', 'max', catalog),
    new Error(
      'Effort max is not a tier gemini-4-hydrogen lists; the model list has low, medium, high, xhigh.',
    ),
  );
  assert.throws(
    () => assertAgyEffortListed('gemini-pro-orchestrator', 'high', catalog),
    new Error('gemini-pro-orchestrator takes no effort; drop the effort high.'),
  );
  // The fallback tier when the model lists it, else its highest tier below.
  // Gemini 4 Hydrogen has a version row: its top tier costs far more than it adds.
  assert.equal(defaultAgyEffort('gemini-4-hydrogen', catalog), 'high');
  // A version without a row takes the fallback tier when it lists it.
  const unlisted = catalogFixture(
    parseAgyModelList('gemini-9-xenon-high\tX (High)\ngemini-9-xenon-xhigh\tX (XHigh)\n'),
  );
  assert.equal(defaultAgyEffort('gemini-9-xenon', unlisted), 'xhigh');
  // A row's tier the account does not list steps down to one it does, and a
  // model that lists only tiers above the preferred one takes no default.
  const narrow = catalogFixture(
    parseAgyModelList(
      'gemini-4-hydrogen-low\tH (Low)\ngemini-4-hydrogen-medium\tH (Medium)\ngemini-4-neon-xhigh\tN (XHigh)\n',
    ),
  );
  assert.equal(defaultAgyEffort('gemini-4-hydrogen', narrow), 'medium');
  assert.equal(defaultAgyEffort('gemini-4-neon', narrow), null);
  assertAgyEffortListed('gemini-4-hydrogen', defaultAgyEffort('gemini-4-hydrogen', narrow), narrow);
  assert.equal(defaultAgyEffort('gemini-3.8-flash', catalog), 'high');
  assert.equal(defaultAgyEffort('gemini-pro-orchestrator', catalog), null);
  // A listed model with no tier takes no default whatever its name: the
  // Codex rule that gives an unknown `gpt-*` id the fallback is not this one.
  const other = catalogFixture(
    parseAgyModelList('gpt-oss-120b\tGPT-OSS 120B\ngemini-9-neon-max\tGemini 9 Neon (Max)\n'),
  );
  assert.equal(defaultAgyEffort('gpt-oss-120b', other), null);
  assert.equal(defaultModelEffort('gpt-oss-120b', { runtime: 'agy', agyCatalog: other }), null);
  assert.throws(() => assertAgyEffortListed('gpt-oss-120b', 'xhigh', other), /takes no effort/);
  // Nor does a default climb above the fallback, or exist for an unlisted id.
  assert.equal(defaultAgyEffort('gemini-9-neon', other), null);
  assert.equal(defaultAgyEffort('gpt-9-unlisted', other), null);
  assert.equal(
    defaultModelEffort('gemini-3.7-flash', { runtime: 'agy', agyCatalog: catalog }),
    'medium',
  );
});

test('the model list cache round-trips, memoizes per home, and names what it could not use', () => {
  const home = makeTempDir();
  const empty = loadAgyCatalog({ codexHome: home });
  assert.equal(empty.source, 'builtin');
  assert.deepEqual(empty.models, []);
  assert.equal(loadAgyCatalog({ codexHome: home }), empty, 'memoized per CODEX_HOME');
  assert.equal(
    describeAgyCatalogSource(empty),
    'no Antigravity model list fetched yet (/stereo:setup fetches it)',
  );

  const written = writeAgyCatalogCache(LISTED, {
    codexHome: home,
    fetchedAt: '2026-12-02T00:00:00.000Z',
  });
  assert.equal(written.path, resolveAgyCatalogFile(home));
  assert.equal(loadAgyCatalog({ codexHome: home }), written, 'the write replaces the memo');
  assert.equal(
    describeAgyCatalogSource(written),
    'Antigravity model list fetched 2026-12-02T00:00:00.000Z',
  );
  // Another home reading the same file gets the same models back.
  const copy = makeTempDir();
  fs.mkdirSync(path.dirname(resolveAgyCatalogFile(copy)), { recursive: true });
  fs.copyFileSync(resolveAgyCatalogFile(home), resolveAgyCatalogFile(copy));
  const reread = loadAgyCatalog({ codexHome: copy });
  assert.equal(reread.source, 'companion');
  assert.deepEqual(reread.models, LISTED);

  const broken = makeTempDir();
  fs.mkdirSync(path.dirname(resolveAgyCatalogFile(broken)), { recursive: true });
  fs.writeFileSync(resolveAgyCatalogFile(broken), '{"version":1,"models":[]}');
  const ignored = loadAgyCatalog({ codexHome: broken });
  assert.equal(ignored.source, 'builtin');
  assert.deepEqual(ignored.problems, [
    `Ignored ${resolveAgyCatalogFile(broken)}: not a usable model list cache; /stereo:setup rewrites it.`,
  ]);

  recordAgyCatalogFetchFailure('exit 1', home);
  assert.equal(written.fetchFailure, 'exit 1');
  assert.deepEqual(written.problems, [
    'agy models failed (exit 1); showing the list fetched 2026-12-02T00:00:00.000Z.',
  ]);
});

test('describeModels lists the Antigravity families only when a model list is given', () => {
  assert.deepEqual(describeModels(null).agy, {});
  assert.deepEqual(describeModels(null, listed()).agy, describeAgyModels(listed()));
  assert.deepEqual(describeAgyModels(listed()), {
    flash: {
      latest: '3.8',
      versions: {
        '3.8': { id: 'gemini-3.8-flash', effort: 'high' },
        '3.7': { id: 'gemini-3.7-flash', effort: 'medium' },
      },
    },
    hydrogen: {
      latest: '4',
      versions: { '4': { id: 'gemini-4-hydrogen', effort: 'high' } },
    },
  });
});

test('an agy: selection is a role default for every role, the implementer included', () => {
  for (const flag of ['planner', 'plan-reviewer', 'implementer', 'implementation-reviewer']) {
    assert.deepEqual(parseRoleSelection(flag, 'agy:hydrogen'), {
      selection: 'agy:hydrogen',
      route: 'agy',
      inline: false,
    });
  }
  assert.throws(
    () => parseRoleSelection('planner', 'agy:'),
    /^Error: Unsupported model "agy:" for --planner/,
  );
  // An explicit effort the ladder names passes through; a launch without a
  // role default takes none.
  assert.equal(
    resolveLaunchEffort({
      runtime: 'agy',
      model: 'gemini-9-unlisted',
      requested: 'high',
      roleDefault: null,
    }),
    'high',
  );
  assert.equal(
    resolveLaunchEffort({
      runtime: 'agy',
      model: 'gemini-9-unlisted',
      requested: null,
      roleDefault: null,
    }),
    null,
  );
});
