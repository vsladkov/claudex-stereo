import assert from 'node:assert/strict';
import test from 'node:test';

import { findLongDashes } from '../scripts/check-dashes.ts';

// The lint check that keeps long dashes out of the repository's text. This
// file must pass that check itself, so the characters are written as escapes
// and the entities are put together from their parts.
const EM = '\u2014';
const EN = '\u2013';
const FIGURE = '\u2012';
const BAR = '\u2015';
const entity = (name: string): string => `&${name};`;

test('every long dash and its HTML entity is found, with its line and column', () => {
  const text = [
    'a plain line',
    `an em dash ${EM} here`,
    `a range 2${EN}3 and a bar ${BAR}`,
    `entities ${entity('mdash')} ${entity('ndash')} ${entity('#8212')} ${entity('#x2013')} and a figure dash ${FIGURE}`,
  ].join('\n');
  assert.deepEqual(
    findLongDashes(text).map(({ line, column, found }) => [line, column, found]),
    [
      [2, 12, EM],
      [3, 10, EN],
      [3, 23, BAR],
      [4, 10, entity('mdash')],
      [4, 18, entity('ndash')],
      [4, 26, entity('#8212')],
      [4, 34, entity('#x2013')],
      [4, 61, FIGURE],
    ],
  );
});

test('hyphens, flags, the argument separator, and other marks are left alone', () => {
  for (const fine of [
    'a well-known word, a --flag, and `git diff -- path`',
    'a minus \u2212 sign, a middle dot \u00b7, an ellipsis \u2026, and an arrow \u2192',
    `${entity('amp')} ${entity('middot')} ${entity('hellip')}`,
    '',
  ]) {
    assert.deepEqual(findLongDashes(fine), [], fine);
  }
});
