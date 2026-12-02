#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { isMainModule } from '../plugins/stereo/src/shared/is-main.ts';

// Part of `npm run lint`: no tracked text file may hold a long dash. That is
// the figure dash, the en dash, the em dash, and the horizontal bar (U+2012
// to U+2015), or an HTML entity for one. Write a comma, a colon, parentheses,
// or a full stop instead. With file arguments (the pre-commit hook passes the
// staged files) only those are checked; with none, every tracked file is.
const LONG_DASH = /[\u2012-\u2015]|&(?:[mn]dash|#821[12]|#x201[34]);/gi;

// The lockfile is generated, and holds other projects' text.
const SKIPPED = new Set(['package-lock.json']);

export interface LongDash {
  line: number;
  column: number;
  found: string;
}

export function findLongDashes(text: string): LongDash[] {
  const found: LongDash[] = [];
  text.split('\n').forEach((line, index) => {
    for (const match of line.matchAll(LONG_DASH)) {
      found.push({ line: index + 1, column: match.index + 1, found: match[0] });
    }
  });
  return found;
}

function describe(found: string): string {
  return found.length === 1
    ? `U+${found.codePointAt(0)?.toString(16).toUpperCase().padStart(4, '0')}`
    : found;
}

if (isMainModule(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const named = process.argv.slice(2);
  const files =
    named.length > 0
      ? named.map((file) => path.relative(root, path.resolve(file)))
      : spawnSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' })
          .stdout.split('\0')
          .filter(Boolean);
  let count = 0;
  for (const file of files) {
    if (SKIPPED.has(file.split(path.sep).join('/'))) {
      continue;
    }
    let bytes: Buffer;
    try {
      bytes = fs.readFileSync(path.join(root, file));
    } catch {
      // Deleted in the working tree, or not a file.
      continue;
    }
    // A NUL byte marks a binary file.
    if (bytes.includes(0)) {
      continue;
    }
    for (const dash of findLongDashes(bytes.toString('utf8'))) {
      count += 1;
      console.error(`${file}:${dash.line}:${dash.column}  long dash (${describe(dash.found)})`);
    }
  }
  if (count > 0) {
    console.error(
      `\n${count} long dash${count === 1 ? '' : 'es'} found. Use a comma, a colon, parentheses, or a full stop instead.`,
    );
    process.exitCode = 1;
  }
}
