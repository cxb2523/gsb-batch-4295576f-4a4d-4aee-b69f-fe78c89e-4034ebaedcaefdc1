import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createImageLoadChain } from '../../site/js/image-load-chain.js';

// A controllable promise pair, so tests can settle decodes in any order.
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// A fake ImageBitmap: records close() calls and can make close() throw.
function fakeBitmap(label, { closeThrows = false } = {}) {
  const bitmap = { label, closed: 0, width: 10, height: 10 };
  bitmap.close = () => {
    bitmap.closed += 1;
    if (closeThrows) throw new Error('close failed');
  };
  return bitmap;
}

function makeHarness() {
  const commits = [];
  const resets = [];
  const releases = [];
  const chain = createImageLoadChain({
    commit: (resource, request) => commits.push({ label: resource.label, name: request.name, after: commits.length }),
    reset: (request, error) => resets.push({ name: request && request.name, message: error && error.message }),
    release: (resource) => {
      releases.push(resource.label);
      // Use the chain's default close semantics through the fake's close method.
      if (resource && typeof resource.close === 'function') resource.close();
    },
  });
  return { chain, commits, resets, releases };
}

test('out-of-order decodes: the later request commits and the late older bitmap is discarded and closed', async () => {
  const { chain, commits, resets, releases } = makeHarness();
  const decodeA = deferred();
  const decodeB = deferred();
  const bitmapA = fakeBitmap('A');
  const bitmapB = fakeBitmap('B');

  const resultA = chain.load({ name: 'first.png', decode: () => decodeA.promise });
  const resultB = chain.load({ name: 'second.png', decode: () => decodeB.promise });

  // The newer request finishes first.
  decodeB.resolve(bitmapB);
  assert.deepEqual(await resultB, { outcome: 'committed', generation: 2 });
  assert.deepEqual(commits, [{ label: 'B', name: 'second.png', after: 0 }]);
  assert.equal(bitmapB.closed, 1, 'committed bitmap is released after apply');
  assert.deepEqual(releases, ['B']);

  // The first request's bitmap arrives late: it must be dropped and closed,
  // and must not commit or reset anything.
  decodeA.resolve(bitmapA);
  assert.deepEqual(await resultA, { outcome: 'superseded', generation: 1 });
  assert.equal(bitmapA.closed, 1, 'late stale bitmap is closed exactly once');
  assert.deepEqual(commits.map((c) => c.label), ['B']);
  assert.deepEqual(resets, []);
  assert.deepEqual(releases, ['B', 'A']);
  assert.equal(chain.latestGeneration, 2);
});

test('a stale request that rejects after the newer image committed does not clear it', async () => {
  const { chain, commits, resets } = makeHarness();
  const decodeA = deferred();
  const decodeB = deferred();

  const resultA = chain.load({ name: 'slow.png', decode: () => decodeA.promise });
  const resultB = chain.load({ name: 'fast.png', decode: () => decodeB.promise });

  decodeB.resolve(fakeBitmap('B'));
  await resultB;
  assert.equal(commits.length, 1);

  decodeA.reject(new Error('decode exploded late'));
  const outcome = await resultA;
  assert.equal(outcome.outcome, 'superseded');
  assert.deepEqual(resets, [], 'stale failure must not reset the current image');
  assert.equal(commits.length, 1, 'the newer committed image is untouched');
});

test('a failure of the newest request routes through reset with the request and error', async () => {
  const { chain, commits, resets } = makeHarness();
  const decode = deferred();
  const result = chain.load({ name: 'broken.png', decode: () => decode.promise });

  decode.reject(new Error('The source image could not be decoded.'));
  const outcome = await result;

  assert.equal(outcome.outcome, 'failed');
  assert.equal(outcome.generation, 1);
  assert.deepEqual(commits, []);
  assert.deepEqual(resets, [{ name: 'broken.png', message: 'The source image could not be decoded.' }]);
});

test('a throw while applying a decoded image falls back to reset and releases the bitmap', async () => {
  const resets = [];
  const chain = createImageLoadChain({
    commit: () => {
      throw new Error('getImageData failed');
    },
    reset: (request, error) => resets.push({ name: request.name, message: error.message }),
  });
  const bitmap = fakeBitmap('boom');
  const outcome = await chain.load({ name: 'weird.png', decode: async () => bitmap });

  assert.equal(outcome.outcome, 'failed');
  assert.deepEqual(resets, [{ name: 'weird.png', message: 'getImageData failed' }]);
  assert.equal(bitmap.closed, 1);
});

test('clear() cancels an in-flight request and moves to the empty state', async () => {
  const { chain, commits, resets } = makeHarness();
  const decodeA = deferred();
  const bitmapA = fakeBitmap('A');
  const resultA = chain.load({ name: 'a.jpg', decode: () => decodeA.promise });

  const cleared = chain.clear({ kind: 'file', name: 'notes.txt', emptyMessage: "notes.txt isn't an image." });
  assert.equal(cleared.outcome, 'cleared');
  assert.equal(chain.latestGeneration, 2);
  assert.equal(resets.length, 1);
  assert.equal(resets[0].name, 'notes.txt');

  // The cancelled decode then succeeds late: discarded and closed.
  decodeA.resolve(bitmapA);
  const outcomeA = await resultA;
  assert.equal(outcomeA.outcome, 'superseded');
  assert.equal(bitmapA.closed, 1);
  assert.deepEqual(commits, []);
  assert.equal(resets.length, 1, 'the clear sink ran once');
});

test('the chain is reusable: commit, reset on failure, then commit a reload', async () => {
  const { chain, commits, resets } = makeHarness();

  const first = await chain.load({ name: 'one.jpg', decode: async () => fakeBitmap('one') });
  assert.equal(first.outcome, 'committed');
  assert.deepEqual(commits.map((c) => c.name), ['one.jpg']);

  const broken = await chain.load({ name: 'two.png', decode: async () => {
    throw new Error('bad');
  } });
  assert.equal(broken.outcome, 'failed');
  assert.equal(resets.length, 1);

  const reloaded = await chain.load({ name: 'three.jpg', decode: async () => fakeBitmap('three') });
  assert.equal(reloaded.outcome, 'committed');
  assert.deepEqual(commits.map((c) => c.name), ['one.jpg', 'three.jpg']);
  assert.equal(chain.latestGeneration, 3);
});

test('the default release tolerates resources without close and close() throwing', async () => {
  const chain = createImageLoadChain({ commit: () => {} });
  // A plain image source (e.g. an HTMLImageElement adapter) has no close().
  const plain = { width: 1, height: 1 };
  const outcome = await chain.load({ name: 'plain', decode: async () => plain });
  assert.equal(outcome.outcome, 'committed');

  // A bitmap whose close() throws must not turn a successful commit into a failure.
  const throwing = fakeBitmap('throwing', { closeThrows: true });
  const outcome2 = await chain.load({ name: 'throwing', decode: async () => throwing });
  assert.equal(outcome2.outcome, 'committed');
  assert.equal(throwing.closed, 1);
});

test('each new load supersedes all earlier generations even without settling order', async () => {
  const { chain, commits } = makeHarness();
  const d1 = deferred();
  const d2 = deferred();
  const d3 = deferred();
  const p1 = chain.load({ name: '1', decode: () => d1.promise });
  const p2 = chain.load({ name: '2', decode: () => d2.promise });
  const p3 = chain.load({ name: '3', decode: () => d3.promise });

  // Settle in reverse selection order.
  d3.resolve(fakeBitmap('3'));
  d2.resolve(fakeBitmap('2'));
  d1.resolve(fakeBitmap('1'));

  assert.equal((await p3).outcome, 'committed');
  assert.equal((await p2).outcome, 'superseded');
  assert.equal((await p1).outcome, 'superseded');
  assert.deepEqual(commits.map((c) => c.name), ['3']);
});
