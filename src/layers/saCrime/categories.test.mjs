import test from 'node:test';
import assert from 'node:assert/strict';
import { HEADLINES, isIndividual } from './categories.js';
import { HEADLINE_CODES } from '../../../server/providers/saCrime/headlines.js';

test('the headline codes equal the server list, in order', () => {
  assert.deepEqual(
    HEADLINES.map((h) => h.code),
    [...HEADLINE_CODES],
  );
});

test('each headline has a chip label and a title', () => {
  assert.deepEqual(
    HEADLINES.map((h) => h.label()),
    ['Serious 17', 'Contact', 'Property', 'Murder', 'Sexual offences', 'TRIO'],
  );
  assert.equal(HEADLINES[0].title(), '17 community-reported serious crimes');
  assert.equal(
    HEADLINES[5].title(),
    'TRIO crime (carjacking, house and business robbery)',
  );
  assert.ok(HEADLINES.every((h) => h.title()));
});

test('only all-digit codes are individual offences', () => {
  for (const code of ['1', '27', '103']) assert.equal(isIndividual(code), true);
  for (const code of ['Cat 01', 'Full 17', 'A 02', '', '1a', ' 1'])
    assert.equal(isIndividual(code), false);
});
