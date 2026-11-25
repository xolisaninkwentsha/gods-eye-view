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

async function fixture(shapeCodes = IEC_PROVINCES) {
  const out = await mkdtemp(path.join(os.tmpdir(), 'vd-step-'));
  await mkdir(path.join(out, 'tiles'));
  await mkdir(path.join(out, 'stations'));
  const districts = shapeCodes.map((code) => ({
    vd: vdOf(code),
    muniCode: `${PREFIX[code]}001`,
  }));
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

test('runResults: a ward conflict leaves that district without a result', async () => {
  const out = await fixture();
  try {
    const base = fakeStream();
    const stream = async (code, opts) => {
      const tally = await base(code, opts);
      if (code === 'EC') {
        // A second district for EC so the province still joins, plus a conflict on the first.
        tally.conflicts.add(vdOf('EC'));
        tally.set('99999950', { ...tally.get(vdOf('EC')) });
      }
      return tally;
    };
    await writeFile(
      path.join(out, 'tiles', '0_0.json'),
      JSON.stringify({
        districts: [
          ...IEC_PROVINCES.map((c) => ({
            vd: vdOf(c),
            muniCode: `${PREFIX[c]}001`,
          })),
          { vd: '99999950', muniCode: 'EC002' },
        ],
      }),
    );
    const lines = [];
    const index = await runResults({ out, stream, log: (l) => lines.push(l) });
    const { byVd } = JSON.parse(
      await readFile(path.join(out, 'results.json'), 'utf8'),
    );
    assert.equal(byVd[vdOf('EC')], undefined);
    assert.ok(byVd['99999950']);
    assert.equal(index.counts.joined, 9);
    assert.ok(lines.some((l) => /1 districts under two wards/.test(l)));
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
