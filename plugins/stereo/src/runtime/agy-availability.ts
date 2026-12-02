import process from 'node:process';

import { availabilityOf, PROBE_TIMEOUT_MS, runCommand } from '../platform/process.ts';
import type { BinaryAvailability, RunCommandFn } from '../platform/process.ts';
import {
  loadAgyCatalog,
  parseAgyModelList,
  recordAgyCatalogFetchFailure,
  writeAgyCatalogCache,
} from '../models/agy-models.ts';
import type { AgyCatalog } from '../models/agy-models.ts';
import { CODEX_CATALOG_TTL_MS, isCodexCatalogFresh } from '../models/catalog.ts';
import { compareModelVersions } from '../models/model-table.ts';
import { AGY_BINARY } from '../transport/agy-acp.ts';

// The release the runner's protocol use was checked against (`agy acp` with
// a private `--gemini-dir`, the system-prompt append, session resume).
export const AGY_MIN_VERSION = '1.5.22';

export interface AgyAvailability extends BinaryAvailability {
  version: string | null;
  binary: string;
}

export interface AgyProbeOptions {
  runCommandImpl?: RunCommandFn;
  env?: NodeJS.ProcessEnv;
}

const availabilityCache = new Map<string, AgyAvailability>();

export function resetAgyAvailabilityCache(): void {
  availabilityCache.clear();
}

function timedOut(result: { error: NodeJS.ErrnoException | null }): boolean {
  return result.error?.code === 'ETIMEDOUT';
}

function probeAgyAvailability(cwd: string, options: AgyProbeOptions): AgyAvailability {
  const run = options.runCommandImpl ?? runCommand;
  const result = run(AGY_BINARY, ['--version'], {
    cwd,
    env: options.env ?? process.env,
    timeout: PROBE_TIMEOUT_MS,
  });
  const binary = AGY_BINARY;
  const answer: BinaryAvailability = timedOut(result)
    ? { available: false, detail: `agy --version timed out after ${PROBE_TIMEOUT_MS} ms` }
    : availabilityOf(result);
  if (!answer.available) {
    return { ...answer, version: null, binary };
  }
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(answer.detail);
  const version = match ? `${match[1]}.${match[2]}.${match[3]}` : null;
  if (!version) {
    return {
      available: false,
      detail: `${answer.detail}; version could not be parsed`,
      version: null,
      binary,
    };
  }
  if (compareModelVersions(version, AGY_MIN_VERSION) < 0) {
    return {
      available: false,
      detail: `${answer.detail}; Antigravity roles need agy ${AGY_MIN_VERSION} or newer (run \`agy update\`)`,
      version,
      binary,
    };
  }
  return { available: true, detail: answer.detail, version, binary };
}

// Cached per cwd like the other probes: a CLI process is short-lived. An
// injected command runner always runs so a test's intent is never hidden.
export function getAgyAvailability(cwd: string, options: AgyProbeOptions = {}): AgyAvailability {
  if (options.runCommandImpl) {
    return probeAgyAvailability(cwd, options);
  }
  const cached = availabilityCache.get(cwd);
  if (cached) {
    return cached;
  }
  const status = probeAgyAvailability(cwd, options);
  availabilityCache.set(cwd, status);
  return status;
}

export interface RefreshAgyCatalogOptions extends AgyProbeOptions {
  /** Fetch even when the cached list is fresh, as setup does. */
  force?: boolean;
}

// The model list a launch resolves against: `agy models`, cached for the
// catalog TTL. A fetch that fails, or lists nothing, keeps the loaded list
// and records why. The CLI has no command that reports its login, and the
// list is served without one, so this says nothing about authentication.
export function refreshAgyCatalog(cwd: string, options: RefreshAgyCatalogOptions = {}): AgyCatalog {
  const loaded = loadAgyCatalog();
  if (!options.force && isCodexCatalogFresh(loaded, CODEX_CATALOG_TTL_MS)) {
    return loaded;
  }
  const availability = getAgyAvailability(cwd, options);
  if (!availability.available) {
    return loaded;
  }
  const run = options.runCommandImpl ?? runCommand;
  const result = run(availability.binary, ['models'], {
    cwd,
    env: options.env ?? process.env,
    timeout: PROBE_TIMEOUT_MS,
  });
  const models = result.error || result.status !== 0 ? [] : parseAgyModelList(result.stdout);
  if (models.length === 0) {
    recordAgyCatalogFetchFailure(
      timedOut(result)
        ? `timed out after ${PROBE_TIMEOUT_MS} ms`
        : result.error
          ? result.error.message
          : result.stderr.trim().split(/\r?\n/).at(-1) ||
            (result.status === 0 ? 'it listed no model' : `exit ${result.status}`),
    );
    return loadAgyCatalog();
  }
  return writeAgyCatalogCache(models);
}

export interface AgyUsageLine {
  /** What is limited, e.g. `Gemini Models`. */
  label: string;
  /** The limit's name as the CLI prints it, e.g. `Weekly Limit Remaining`. */
  limit: string;
  /** Its value, e.g. `55%`. */
  value: string;
  /** When it resets, as the CLI prints it; null when it names no time. */
  resetsAt: string | null;
}

export interface AgyUsage {
  /** False when `agy usage` did not answer: the account's quota is then unknown. */
  available: boolean;
  lines: AgyUsageLine[];
  detail: string;
}

// The account's quota as `agy usage` prints it: one tab-separated line per
// limit. The CLI has no command that reports its login, and this one needs
// the account, so a failure here is the nearest thing setup has to a login
// check: it says the quota is unknown and why, never that the login is bad.
export function getAgyUsage(cwd: string, options: AgyProbeOptions = {}): AgyUsage {
  const run = options.runCommandImpl ?? runCommand;
  const result = run(getAgyAvailability(cwd, options).binary, ['usage'], {
    cwd,
    env: options.env ?? process.env,
    timeout: PROBE_TIMEOUT_MS,
  });
  const lines =
    result.error || result.status !== 0
      ? []
      : result.stdout
          .split(/\r?\n/)
          .map((line) => line.split('\t').map((cell) => cell.trim()))
          .filter((cells) => cells.length >= 3 && cells.slice(0, 3).every(Boolean))
          .map(([label, limit, value, resetsAt]): AgyUsageLine => ({
            label: label as string,
            limit: limit as string,
            value: value as string,
            resetsAt: resetsAt || null,
          }));
  if (lines.length === 0) {
    const reason = timedOut(result)
      ? `timed out after ${PROBE_TIMEOUT_MS} ms`
      : result.error
        ? result.error.message
        : result.stderr.trim().split(/\r?\n/).at(-1) ||
          (result.status === 0 ? 'it listed no limit' : `exit ${result.status}`);
    return { available: false, lines: [], detail: `usage unavailable (${reason})` };
  }
  return {
    available: true,
    lines,
    detail: lines
      .map(
        (line) =>
          `${line.label}: ${line.limit} ${line.value}${line.resetsAt ? ` (resets ${line.resetsAt})` : ''}`,
      )
      .join('; '),
  };
}
