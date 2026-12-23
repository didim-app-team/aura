'use strict';

/**
 * Runs the bundle scan in a worker thread with a time and memory limit, one at a time, so a hostile
 * bundle cannot stop the server. Every way it can go wrong becomes status 'failed', never a pass.
 */

const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
const { scanBundle } = require('./bundle-scan');

const DEFAULTS = { timeoutMs: 10_000, heapMb: 96, maxWaiting: 4 };

function failed(error) {
  return { status: 'failed', error, files: 0, findings: [], skipped: [] };
}

function createScanRunner(overrides = {}) {
  const o = { ...DEFAULTS, ...overrides };
  let waiting = 0;
  let tail = Promise.resolve();

  const run = (buf, opts) =>
    new Promise((resolve) => {
      let worker;
      try {
        worker = new Worker(__filename, {
          workerData: { bundleScan: true, bytes: new Uint8Array(buf), opts },
          resourceLimits: { maxOldGenerationSizeMb: o.heapMb, maxYoungGenerationSizeMb: 16 },
          env: {}, // no credentials next to untrusted input
        });
      } catch {
        resolve(failed('scan_error'));
        return;
      }
      let settled = false;
      const done = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        // The next scan starts only after this worker's memory is released.
        worker.terminate().then(() => resolve(result), () => resolve(result));
      };
      const timer = setTimeout(() => done(failed('scan_timeout')), o.timeoutMs);
      worker.once('message', done);
      worker.once('error', (err) =>
        done(failed(err && err.code === 'ERR_WORKER_OUT_OF_MEMORY' ? 'scan_out_of_memory' : 'scan_error'))
      );
      worker.once('exit', () => done(failed('scan_error')));
    });

  /** @returns {Promise<ReturnType<typeof scanBundle>>} never rejects */
  return function scan(buf, opts) {
    if (waiting >= o.maxWaiting) return Promise.resolve(failed('scan_busy'));
    waiting += 1;
    const result = tail.then(() => run(buf, opts));
    tail = result.then(() => {
      waiting -= 1;
    });
    return result;
  };
}

if (!isMainThread && workerData && workerData.bundleScan) {
  parentPort.postMessage(scanBundle(Buffer.from(workerData.bytes), workerData.opts));
}

module.exports = { createScanRunner };
