import fs from 'node:fs';
import path from 'node:path';

import { catalogFamilyVersions, findCatalogModel, listCodexCatalogFamilies } from './catalog.ts';
import type { CatalogEffort, CodexCatalog, CodexCatalogModel } from './catalog.ts';
import {
  compareModelVersions,
  FALLBACK_EFFORT,
  familyModels,
  findModelVersion,
  parseFamilySelection,
} from './model-table.ts';
import type { FamilyModels } from './model-table.ts';
import { errorMessage } from '../shared/errors.ts';
import { readJsonFileTolerant, writeJsonAtomic } from '../shared/fs.ts';
import { optionalString, recordLike } from '../shared/json.ts';
import { COMPANION_STATE_DIR } from '../workspace/state.ts';
import { resolveCodexHome } from '../workspace/thread-lock-io.ts';

// The Antigravity runtime's models: the `agy:<family>[-<version>]` grammar
// and the model list `agy models` prints, cached beside the Codex catalog.
// The list is the only source of versions (it depends on the account), so
// nothing resolves before the first fetch.

export const AGY_PREFIX = 'agy:';

export const AGY_EFFORT_LADDER = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type AgyEffort = (typeof AGY_EFFORT_LADDER)[number];
const AGY_EFFORT_SET: ReadonlySet<string> = new Set(AGY_EFFORT_LADDER);

export const AGY_SELECTION_HINT =
  'Use agy:<family>[-<version>] with a family /stereo:setup lists (for example agy:hydrogen or agy:hydrogen-4).';

// An Antigravity catalog has the Codex catalog's shape: a model per id with
// its family, version, and efforts. Before the first fetch it lists nothing.
export type AgyCatalog = CodexCatalog;

const AGY_CATALOG_FILE = 'agy-models.json';
const AGY_CATALOG_VERSION = 1;

// `agy models` prints one slug per effort: `gemini-<version>-<family>-<effort>`.
// The model is the slug without the effort, which a launch passes with
// `--effort` (the CLI refuses a slug whose suffix disagrees with the flag).
const AGY_EFFORT_SLUG = new RegExp(
  `^(gemini-(\\d+(?:\\.\\d+)*)-([a-z][a-z0-9]*))-(${AGY_EFFORT_LADDER.join('|')})$`,
);

function effortRank(effort: string): number {
  return AGY_EFFORT_LADDER.indexOf(effort as AgyEffort);
}

// The models in `agy models` output: a line is `<slug>\t<display name>`, and
// anything else (the progress line) is skipped. Slugs that differ only in
// their effort are one model; a slug of another shape (an orchestrator, a
// non-Gemini model) is a model of its own with no family and no effort.
export function parseAgyModelList(stdout: string): CodexCatalogModel[] {
  const models = new Map<string, CodexCatalogModel>();
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.includes('\t')) {
      continue;
    }
    const slug = (line.split('\t')[0] as string).trim().toLowerCase();
    if (!slug || /\s/.test(slug)) {
      continue;
    }
    const match = AGY_EFFORT_SLUG.exec(slug);
    const id = match ? (match[1] as string) : slug;
    const model = models.get(id) ?? {
      id,
      family: match ? (match[3] as string) : null,
      version: match ? (match[2] as string) : null,
      efforts: [],
    };
    const effort = match?.[4] as AgyEffort | undefined;
    if (effort && !model.efforts.includes(effort)) {
      model.efforts.push(effort);
      model.efforts.sort((left, right) => effortRank(left) - effortRank(right));
    }
    models.set(id, model);
  }
  return [...models.values()];
}

export function resolveAgyCatalogFile(codexHome = resolveCodexHome()): string {
  return path.join(codexHome, COMPANION_STATE_DIR, AGY_CATALOG_FILE);
}

function emptyAgyCatalog(): AgyCatalog {
  return { source: 'builtin', path: null, fetchedAt: null, models: [], problems: [] };
}

// The cache this plugin writes. A missing file is silent; one that yields no
// model is named in `problems`.
function readAgyCatalog(filePath: string, problems: string[]): AgyCatalog | null {
  const read = readJsonFileTolerant(filePath);
  if (read.missing) {
    return null;
  }
  const record = recordLike(read.record);
  const listed =
    record?.version === AGY_CATALOG_VERSION && Array.isArray(record.models) ? record.models : [];
  const models: CodexCatalogModel[] = [];
  for (const value of listed) {
    const entry = recordLike(value);
    const id = optionalString(entry?.id);
    if (!entry || !id) {
      continue;
    }
    models.push({
      id,
      family: optionalString(entry.family),
      version: optionalString(entry.version),
      efforts: (Array.isArray(entry.efforts) ? entry.efforts : []).filter(
        (effort): effort is AgyEffort => typeof effort === 'string' && AGY_EFFORT_SET.has(effort),
      ),
    });
  }
  if (models.length === 0) {
    problems.push(`Ignored ${filePath}: not a usable model list cache; /stereo:setup rewrites it.`);
    return null;
  }
  return {
    source: 'companion',
    path: filePath,
    fetchedAt: optionalString(record?.fetchedAt),
    models,
    problems: [],
  };
}

// One catalog per CODEX_HOME per process; the writer replaces the entry after
// a live fetch.
const catalogMemo = new Map<string, AgyCatalog>();

export function loadAgyCatalog(options: { codexHome?: string } = {}): AgyCatalog {
  const codexHome = options.codexHome ?? resolveCodexHome();
  const cached = catalogMemo.get(codexHome);
  if (cached) {
    return cached;
  }
  const problems: string[] = [];
  const catalog = readAgyCatalog(resolveAgyCatalogFile(codexHome), problems) ?? emptyAgyCatalog();
  catalog.problems = problems;
  catalogMemo.set(codexHome, catalog);
  return catalog;
}

// Publishes a fetched model list. The memo takes it before the write, so a
// read-only CODEX_HOME degrades to "not persisted", never to stale data.
export function writeAgyCatalogCache(
  models: readonly CodexCatalogModel[],
  options: { codexHome?: string; fetchedAt?: string } = {},
): AgyCatalog {
  const codexHome = options.codexHome ?? resolveCodexHome();
  const filePath = resolveAgyCatalogFile(codexHome);
  const catalog: AgyCatalog = {
    source: 'companion',
    path: filePath,
    fetchedAt: options.fetchedAt ?? new Date().toISOString(),
    models: [...models],
    problems: [],
  };
  catalogMemo.set(codexHome, catalog);
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    writeJsonAtomic(filePath, {
      version: AGY_CATALOG_VERSION,
      fetchedAt: catalog.fetchedAt,
      models: catalog.models,
    });
  } catch (error) {
    catalog.path = null;
    catalog.problems.push(
      `Could not write the Antigravity model list cache ${filePath}: ${errorMessage(error)}. The live list applies to this command only.`,
    );
  }
  return catalog;
}

// A failed `agy models` keeps whatever list is loaded, but is never silent.
export function recordAgyCatalogFetchFailure(reason: string, codexHome?: string): void {
  const catalog = loadAgyCatalog({ codexHome });
  catalog.fetchFailure = reason;
  catalog.problems.push(
    `agy models failed (${reason}); ${
      catalog.source === 'companion'
        ? `showing the list fetched ${catalog.fetchedAt ?? 'earlier'}`
        : 'no Antigravity model is known'
    }.`,
  );
}

export function describeAgyCatalogSource(
  catalog: Pick<AgyCatalog, 'source' | 'fetchedAt' | 'path'>,
): string {
  if (catalog.source === 'companion') {
    return `Antigravity model list fetched ${catalog.fetchedAt ?? 'at an unknown time'}${
      catalog.path ? '' : ' (not persisted)'
    }`;
  }
  return 'no Antigravity model list fetched yet (/stereo:setup fetches it)';
}

export function isAgySelection(model: unknown): boolean {
  return typeof model === 'string' && model.trim().toLowerCase().startsWith(AGY_PREFIX);
}

export interface AgySelection {
  /** The trimmed text as the user wrote it, for messages. */
  normalized: string;
  /** What follows the prefix, lowercased: a family, a family and version, or a model id. */
  key: string;
}

export interface ParseAgySelectionOptions {
  /** Names the flag in messages, e.g. `--planner`. */
  flag?: string;
}

// Checks the grammar only: which models exist is the catalog's to say, when a
// launch resolves the selection.
export function parseAgySelection(
  model: string,
  options: ParseAgySelectionOptions = {},
): AgySelection {
  const normalized = String(model).trim();
  const where = options.flag ? ` for --${options.flag}` : '';
  const key = normalized.toLowerCase().startsWith(AGY_PREFIX)
    ? normalized.slice(AGY_PREFIX.length).trim().toLowerCase()
    : '';
  if (!key || /[\s:@]/.test(key)) {
    throw new Error(`Unsupported model "${normalized}"${where}. ${AGY_SELECTION_HINT}`);
  }
  return { normalized, key };
}

function unresolvedAgyMessage(selection: AgySelection, catalog: AgyCatalog): string {
  const families = listCodexCatalogFamilies(catalog).map((family) => `${AGY_PREFIX}${family}`);
  const source =
    catalog.source === 'companion'
      ? `the Antigravity model list lists ${families.join(', ') || 'no model family'}`
      : catalog.fetchFailure
        ? `fetching the Antigravity model list failed (${catalog.fetchFailure})`
        : 'no Antigravity model list has been fetched yet (/stereo:setup fetches it)';
  return `Cannot resolve "${selection.normalized}": ${source}. ${AGY_SELECTION_HINT}`;
}

// `<family>[-<version>]` against the list (the newest version, or the pinned
// one), else a listed model id as written. Anything the list does not hold is
// refused before any job record: the CLI would refuse it too.
export function resolveAgySelection(selection: AgySelection, catalog: AgyCatalog): string {
  const family = parseFamilySelection(selection.key);
  if (family) {
    const versions = catalogFamilyVersions(catalog, family.family);
    const version = family.version;
    const match =
      version === null
        ? versions[0]
        : versions.find((model) => compareModelVersions(model.version as string, version) === 0);
    if (match) {
      return match.id;
    }
  }
  const listed = findCatalogModel(catalog, selection.key);
  if (!listed) {
    throw new Error(unresolvedAgyMessage(selection, catalog));
  }
  return listed.id;
}

// `source` names where the effort came from, as normalizeClaudeEffort does.
export function normalizeAgyEffort(effort: unknown, source = '--effort'): AgyEffort | null {
  if (effort == null) {
    return null;
  }
  const normalized = String(effort).trim().toLowerCase();
  if (!normalized) {
    return null;
  }
  if (!AGY_EFFORT_SET.has(normalized)) {
    throw new Error(
      `Unsupported reasoning effort "${effort}" for an Antigravity-routed role (${source}). Use one of: ${AGY_EFFORT_LADDER.join(', ')}.`,
    );
  }
  return normalized as AgyEffort;
}

// An effort the model does not list would fail inside the CLI after the job
// record exists; refuse it here. A model the list does not know cannot be
// checked.
export function assertAgyEffortListed(
  model: string,
  effort: string | null | undefined,
  catalog: AgyCatalog,
  { source = 'Effort', remedy = '' }: { source?: string; remedy?: string } = {},
): void {
  const entry = effort ? findCatalogModel(catalog, model) : null;
  if (!entry || entry.efforts.includes(effort as CatalogEffort)) {
    return;
  }
  throw new Error(
    entry.efforts.length === 0
      ? `${entry.id} takes no effort; drop the effort ${effort}.${remedy}`
      : `${source} ${effort} is not a tier ${entry.id} lists; the model list has ${entry.efforts.join(', ')}.${remedy}`,
  );
}

// The default effort for an Antigravity model: none for a model that lists
// no tier (the CLI refuses an effort on it) or that the list does not hold.
// Otherwise the tier its version row prefers, or the fallback tier without a
// row, stepped down to the highest tier the account's list holds at or below
// it: a default is never a tier the model does not list, nor one above the
// tier it prefers.
export function defaultAgyEffort(model: string, catalog: AgyCatalog): CatalogEffort | null {
  const entry = findCatalogModel(catalog, model);
  if (!entry || entry.efforts.length === 0) {
    return null;
  }
  const row =
    entry.family && entry.version ? findModelVersion('agy', entry.family, entry.version) : null;
  const preferred = row?.effort ?? FALLBACK_EFFORT;
  return (
    entry.efforts.filter((effort) => effortRank(effort) <= effortRank(preferred)).at(-1) ?? null
  );
}

// Every family the list holds with its versions and default efforts, the
// Antigravity part of the model listing setup and config render.
export function describeAgyModels(catalog: AgyCatalog): Record<string, FamilyModels> {
  return Object.fromEntries(
    listCodexCatalogFamilies(catalog).map((family) => [
      family,
      familyModels(
        catalogFamilyVersions(catalog, family).map((model) => ({
          version: model.version as string,
          id: model.id,
          effort: defaultAgyEffort(model.id, catalog),
        })),
      ),
    ]),
  );
}
