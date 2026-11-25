import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { IEC_PROVINCES } from '../../saElections/iec.js';
import { csvRecords } from '../../saElections/results.js';
import { pool, runResults } from './resultsStep.js';

// Synthetic ids only (99999xxx); no real district, ward or party value.

const HEADER =
  'Municipality,Ward,VotingDistrict,RegisteredVoters,BallotType,SpoiltVotes,PartyName,TotalValidVotes';
const PREFIX = {
  EC: 'EC',
  FS: 'FS',
  GP: 'GT',
  KN: 'KZN',
  NP: 'LIM',
  MP: 'MP',
  NW: 'NW',
  NC: 'NC',
  WP: 'WC',
};
const vdOf = (code) =>
  `99999${String(IEC_PROVINCES.indexOf(code)).padStart(3, '0')}`;

async function fixture(shapeCodes = IEC_PROVINCES, extraShapes = []) {
  const out = await mkdtemp(path.join(os.tmpdir(), 'vd-step-'));
  await mkdir(path.join(out, 'tiles'));
  await mkdir(path.join(out, 'stations'));
  const districts = shapeCodes.map((code) => ({
    vd: vdOf(code),
    muniCode: `${PREFIX[code]}001`,
  }));
  districts.push(...extraShapes);
  await writeFile(
    path.join(out, 'tiles', '0_0.json'),
    JSON.stringify({ districts }),
  );
  await writeFile(
    path.join(out, 'stations', '0_0.json'),
    JSON.stringify({ stations: [{}, {}, {}] }),
  );
  return out;
}

/** A fake `streamProvince`: runs the real aggregate over invented CSV lines. */
function fakeStream(vdFor = vdOf, extra = {}) {
  return async (code, { aggregate, signal }) => {
    if (extra[code]) return extra[code](signal);
    const rows = [
      HEADER,
      `X - Y,99990${IEC_PROVINCES.indexOf(code)},${vdFor(code)},100,Ward,1,ALPHA,40`,
      `X - Y,99990${IEC_PROVINCES.indexOf(code)},${vdFor(code)},100,Ward,1,BETA,10`,
    ];
    return aggregate(
      csvRecords(
        (async function* () {
          yield* rows;
        })(),
      ),
    );
  };
}

const written = async (out) =>
  (await readdir(out)).filter((n) => n.endsWith('.json') || n.endsWith('.tmp'));

test('pool: the first failure in time wins over a later abort rejection', async () => {
  const slow = (signal) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, 5000);
      signal.addEventListener('abort', () => {
        clearTimeout(timer);
        reject(signal.reason);
      });
    });
  await assert.rejects(
    pool(['a', 'b', 'c'], 2, async (item, signal) => {
      if (item === 'a') return slow(signal);
      await new Promise((r) => setTimeout(r, 10));
      throw Object.assign(new Error('x'), { code: 'FIRST' });
    }),
    { code: 'FIRST' },
  );
});

test('pool: runs at most the limit at once and finishes every item', async () => {
  let live = 0;
  let peak = 0;
  let done = 0;
  await pool([1, 2, 3, 4, 5], 2, async () => {
    peak = Math.max(peak, ++live);
    await new Promise((r) => setTimeout(r, 5));
    live--;
    done++;
  });
  assert.equal(done, 5);
  assert.equal(peak, 2);
});

test('runResults writes results and index when every province joins', async () => {
  const out = await fixture();
  try {
    const lines = [];
    const index = await runResults({
      out,
      stream: fakeStream(),
      log: (l) => lines.push(l),
    });
    assert.deepEqual(index.counts, {
      districts: 9,
      stations: 3,
      joined: 9,
      withResult: 9,
      csvOnly: 0,
    });
    const results = JSON.parse(
      await readFile(path.join(out, 'results.json'), 'utf8'),
    );
    assert.equal(Object.keys(results.byVd).length, 9);
    assert.equal(results.byVd[vdOf('EC')].winner.party, 'ALPHA');
    assert.deepEqual(index.coverage.EC, { both: 1, csvOnly: 0, shapeOnly: 0 });
    assert.ok(lines.some((l) => /skipped 0 csv rows/.test(l)));
  } finally {
    await rm(out, { recursive: true, force: true });
  }
});

test('runResults: NO_JOIN when a province CSV district has no shape', async () => {
  const out = await fixture();
  try {
    const stream = fakeStream((code) =>
      code === 'EC' ? '99999900' : vdOf(code),
    );
    await assert.rejects(runResults({ out, stream, log() {} }), {
      code: 'NO_JOIN',
    });
    assert.deepEqual(await written(out), []);
  } finally {
    await rm(out, { recursive: true, force: true });
  }
});

test('runResults: NO_JOIN when a province has no shape and writes nothing', async () => {
  const out = await fixture(IEC_PROVINCES.filter((c) => c !== 'WP'));
  try {
    await assert.rejects(runResults({ out, stream: fakeStream(), log() {} }), {
      code: 'NO_JOIN',
    });
    assert.deepEqual(await written(out), []);
  } finally {
    await rm(out, { recursive: true, force: true });
  }
});

test('runResults: first error wins and nothing is written', async () => {
  const out = await fixture();
  try {
    const stream = fakeStream(vdOf, {
      EC: (signal) =>
        new Promise((_, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason)),
        ),
      FS: async () => {
        throw Object.assign(new Error('too many'), {
          code: 'TOO_MANY_DISTRICTS',
        });
      },
    });
    await assert.rejects(runResults({ out, stream, log() {} }), {
      code: 'TOO_MANY_DISTRICTS',
    });
    assert.deepEqual(await written(out), []);
  } finally {
    await rm(out, { recursive: true, force: true });
  }
});

test('runResults: an empty province fails with NO_RESULTS', async () => {
  const out = await fixture();
  try {
    const stream = fakeStream(vdOf, { GP: async () => new Map() });
    await assert.rejects(runResults({ out, stream, log() {} }), {
      code: 'NO_RESULTS',
    });
    assert.deepEqual(await written(out), []);
  } finally {
    await rm(out, { recursive: true, force: true });
  }
});

/** `count` extra invented EC districts 99999900.. with a shape each. */
const extraEc = (count) =>
  Array.from({ length: count }, (_, i) => ({
    vd: String(99999900 + i),
    muniCode: 'EC901',
  }));

/** A stream that adds the extra EC districts to the EC tally. */
function withExtraEc(count, tweak = () => {}) {
  const base = fakeStream();
  return async (code, opts) => {
    const tally = await base(code, opts);
    if (code === 'EC') {
      for (const { vd } of extraEc(count))
        tally.set(vd, { ...tally.get(vdOf('EC')) });
      tweak(tally);
    }
    return tally;
  };
}

test('runResults: a ward conflict leaves that district without a result', async () => {
  // 21 EC shapes, one under two wards: 20 of 21 join, which is over the floor.
  const out = await fixture(IEC_PROVINCES, extraEc(20));
  try {
    const stream = withExtraEc(20, (tally) => tally.conflicts.add(vdOf('EC')));
    const lines = [];
    const index = await runResults({ out, stream, log: (l) => lines.push(l) });
    const { byVd } = JSON.parse(
      await readFile(path.join(out, 'results.json'), 'utf8'),
    );
    assert.equal(byVd[vdOf('EC')], undefined);
    assert.ok(byVd['99999900']);
    assert.equal(index.counts.joined, 28);
    assert.ok(lines.some((l) => /1 districts under two wards/.test(l)));
  } finally {
    await rm(out, { recursive: true, force: true });
  }
});

test('runResults: LOW_COVERAGE under 95% in one province, nothing written', async () => {
  // 20 EC shapes, 19 in the CSV: 95% passes. Two missing of 21 is 90.5%.
  const out = await fixture(IEC_PROVINCES, extraEc(20));
  try {
    const lines = [];
    const stream = withExtraEc(20, (tally) => {
      tally.conflicts.add(vdOf('EC'));
      tally.delete('99999900');
    });
    await assert.rejects(
      runResults({ out, stream, log: (l) => lines.push(l) }),
      (error) => {
        assert.equal(error.code, 'LOW_COVERAGE');
        assert.match(error.message, /^EC: 19 of 21$/);
        return true;
      },
    );
    assert.deepEqual(await written(out), []);
  } finally {
    await rm(out, { recursive: true, force: true });
  }
});

test('runResults: exactly 95% coverage is accepted', async () => {
  // 19 of 20 shapes join in EC (the extra 18 plus the base one, one dropped).
  const out = await fixture(IEC_PROVINCES, extraEc(19));
  try {
    const stream = withExtraEc(19, (tally) => tally.delete('99999900'));
    const index = await runResults({ out, stream, log() {} });
    assert.equal(index.coverage.EC.both, 19);
    assert.equal(index.coverage.EC.shapeOnly, 1);
  } finally {
    await rm(out, { recursive: true, force: true });
  }
});

test('runResults: no geometry cache fails with NO_GEOMETRY', async () => {
  const out = await mkdtemp(path.join(os.tmpdir(), 'vd-step-'));
  try {
    await assert.rejects(runResults({ out, stream: fakeStream(), log() {} }), {
      code: 'NO_GEOMETRY',
    });
  } finally {
    await rm(out, { recursive: true, force: true });
  }
});
