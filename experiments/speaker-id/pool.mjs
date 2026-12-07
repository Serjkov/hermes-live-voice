import { createRequire } from "node:module";
import { Worker } from "node:worker_threads";

const maxPending = 8;
const jobTimeoutMs = 120_000;
const require = createRequire(import.meta.url);

export function createPool(size) {
  // Keep the N-API binary mapped in the parent. Recreating batches of workers
  // after terminating the last loader intermittently failed to reload 2.0.3.
  // Model sessions and all inference still live exclusively inside workers.
  require("sherpa-onnx-node");
  const slots = new Set();
  const queue = [];
  let isClosed = false;

  function discard(slot, error) {
    if (!slots.delete(slot)) return;
    if (slot.job) {
      clearTimeout(slot.job.timer);
      slot.job.reject(error);
      slot.job = undefined;
    }
    slot.worker.terminate().catch((terminationError) => console.error(terminationError.message));
    dispatch();
  }

  function createSlot() {
    const worker = new Worker(new URL("./worker.mjs", import.meta.url));
    const slot = { worker, job: undefined };
    slots.add(slot);
    worker.on("message", ({ result, error }) => {
      if (!slot.job) return;
      const job = slot.job;
      slot.job = undefined;
      clearTimeout(job.timer);
      if (error) job.reject(new Error(error));
      else job.resolve({ ...result, elapsedMs: performance.now() - job.start });
      dispatch();
    });
    worker.on("error", (error) => discard(slot, error));
    worker.on("exit", (code) => discard(slot, new Error(`Inference worker exited (${code}).`)));
    return slot;
  }

  function dispatch() {
    while (!isClosed && queue.length) {
      let slot = [...slots].find(({ job }) => !job);
      if (!slot && slots.size >= size) return;
      const job = queue.shift();
      try {
        slot ??= createSlot();
        slot.job = job;
        job.timer = setTimeout(() => discard(slot, new Error("Inference worker timed out.")), jobTimeoutMs);
        slot.worker.postMessage(job.payload);
      } catch (error) {
        if (slot?.job === job) discard(slot, error);
        else job.reject(error);
      }
    }
  }

  return {
    run(payload) {
      return new Promise((resolve, reject) => {
        if (isClosed || queue.length >= maxPending) {
          reject(new Error("Inference is busy or closed. Try again later."));
          return;
        }
        queue.push({ payload, resolve, reject, start: performance.now() });
        dispatch();
      });
    },
    async close() {
      isClosed = true;
      const error = new Error("Inference pool closed.");
      for (const job of queue.splice(0)) job.reject(error);
      const workers = [...slots].map((slot) => {
        slots.delete(slot);
        if (slot.job) {
          clearTimeout(slot.job.timer);
          slot.job.reject(error);
          slot.job = undefined;
        }
        return slot.worker.terminate();
      });
      await Promise.all(workers);
    },
  };
}
