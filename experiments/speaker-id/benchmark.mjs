import { availableParallelism, cpus, totalmem } from "node:os";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { readFile } from "node:fs/promises";
import { models } from "./models.mjs";
import { createPool } from "./pool.mjs";
import { percentile } from "./evaluation.mjs";

async function readCgroup(name) {
  try {
    return (await readFile(`/sys/fs/cgroup/${name}`, "utf8")).trim();
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "EACCES") return null;
    throw error;
  }
}

async function measure(pool, payload, streams, rounds) {
  const latency = [];
  const embeddingMs = [];
  const vadMs = [];
  const rssBeforeBytes = process.memoryUsage.rss();
  let maxRssBytes = rssBeforeBytes;
  const sampleRss = () => { maxRssBytes = Math.max(maxRssBytes, process.memoryUsage.rss()); };
  const rssTimer = setInterval(sampleRss, 20);
  const lag = monitorEventLoopDelay({ resolution: 10 });
  lag.enable();
  const cpu = process.cpuUsage();
  const started = performance.now();
  try {
    for (let round = 0; round < rounds; round++) {
      const results = await Promise.all(Array.from({ length: streams }, () => pool.run(payload)));
      for (const result of results) {
        const [row] = result.rows;
        if (!row.embedding) throw new Error("Для нагрузки нужна запись с речью.");
        latency.push(result.elapsedMs);
        embeddingMs.push(row.embeddingMs);
        vadMs.push(result.vadMs);
      }
    }
  } finally {
    lag.disable();
    clearInterval(rssTimer);
    sampleRss();
  }
  const elapsedMs = performance.now() - started;
  const usedCpu = process.cpuUsage(cpu);
  const cpuMs = (usedCpu.user + usedCpu.system) / 1000;
  return {
    jobs: latency.length, elapsedMs, cpuMs, averageCpuCores: cpuMs / elapsedMs,
    rssBeforeBytes, maxRssBytes, rssAfterBytes: process.memoryUsage.rss(),
    latencyP50Ms: percentile(latency, 0.5), latencyP95Ms: percentile(latency, 0.95),
    vadP95Ms: percentile(vadMs, 0.95), embeddingP95Ms: percentile(embeddingMs, 0.95),
    eventLoopLagP95Ms: lag.count ? lag.percentile(95) / 1e6 : null,
  };
}

export async function runBenchmark(wav, { streams = [1, 2, 4], rounds = 5, modelIds = models.map(({ id }) => id) } = {}) {
  const results = [];
  for (const modelId of modelIds) {
    for (const concurrency of streams) {
      const pool = createPool(concurrency);
      try {
        const payload = { wav, modelId, mode: "benchmark" };
        const cold = await measure(pool, payload, concurrency, 1);
        const warm = await measure(pool, payload, concurrency, rounds);
        results.push({ model: modelId, concurrency, cold, warm });
      } finally {
        await pool.close();
      }
    }
  }
  return {
    environment: {
      node: process.version, os: process.platform, arch: process.arch, availableParallelism: availableParallelism(),
      cpuModel: cpus()[0]?.model, totalRamBytes: totalmem(), cgroupCpu: await readCgroup("cpu.max"),
      cgroupRam: await readCgroup("memory.max"),
    },
    results,
  };
}
