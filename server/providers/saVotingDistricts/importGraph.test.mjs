import assert from 'node:assert/strict';
import { readFileSync, existsSync, statSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// Vite bundles everything vite.config imports. A script with a `#!` line, or
// anything under scripts/, reached from the provider breaks the config load
// (`Syntax error "!"`) and the dev server fails to restart.
const root = path.resolve(fileURLToPath(import.meta.url), '../../../..');
const entry = path.join(root, 'server/providers/saVotingDistricts/index.js');
const SPEC =
  /(?:^|[\n;])\s*(?:import|export)\s[^'"`;]*?from\s*['"]([^'"]+)['"]|(?:^|[\n;])\s*import\s*['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;

function reachable(start) {
  const seen = new Set();
  const stack = [start];
  while (stack.length) {
    const file = stack.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const source = readFileSync(file, 'utf8');
    for (const m of source.matchAll(SPEC)) {
      const spec = m[1] ?? m[2] ?? m[3];
      if (!spec.startsWith('.')) continue;
      const target = path.resolve(path.dirname(file), spec);
      if (existsSync(target) && statSync(target).isFile()) stack.push(target);
    }
  }
  return seen;
}

test('the provider reaches no scripts/ module and no #! file', () => {
  const files = [...reachable(entry)].map((f) => path.relative(root, f));
  assert.ok(files.length >= 3, `walked ${files.length} modules`);
  assert.ok(files.includes('server/providers/saVotingDistricts/tiles.js'));
  for (const file of files) {
    assert.ok(!`/${file}`.includes('/scripts/'), `${file} is under scripts/`);
    assert.ok(
      !readFileSync(path.join(root, file), 'utf8').startsWith('#!'),
      `${file} starts with #!`,
    );
  }
});
