import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runBenchmark } from "./benchmark.mjs";
import { models, verifyModels } from "./models.mjs";
import { createPool } from "./pool.mjs";
import { encodeWav, sampleRate } from "./wave.mjs";

try {
  const args = process.argv.slice(2);
  const path = args.find((value) => value !== "--load");
  await verifyModels();
  const pool = createPool(2);
  try {
    const silence = Buffer.from(encodeWav(new Float32Array(sampleRate)));
    const clean = await pool.run({ wav: silence, mode: "windows" });
    assert.equal(clean.rows.length, models.length);
    assert.ok(clean.rows.every(({ speechSeconds, embedding }) => speechSeconds === 0 && embedding === null));
    console.log("Worker: Silero loaded and rejected silence.");
    if (path) {
      const wav = await readFile(path);
      const runs = await Promise.all([pool.run({ wav, mode: "windows" }), pool.run({ wav, mode: "windows" })]);
      for (const run of runs) {
        const full = run.rows.filter(({ window }) => window === "full");
        assert.ok(full.every(({ embedding }) => embedding?.length > 0 && embedding.every(Number.isFinite)));
        assert.ok(run.rows.some(({ window }) => window === "0.5"));
      }
      assert.deepEqual(runs[0].rows.map(({ embedding }) => embedding), runs[1].rows.map(({ embedding }) => embedding));
      console.log(JSON.stringify({ runtime: runs[0].runtime, mode: "technical smoke (no accuracy)",
        testedWorkers: 2, models: runs[0].rows.filter(({ window }) => window === "full").map(({ model, embedding, speechSeconds }) =>
          ({ model, dimension: embedding.length, speechSeconds })) }, null, 2));
    }
  } finally {
    await pool.close();
  }
  if (args.includes("--load")) {
    if (!path) throw new Error("Provide a canonical mono 16 kHz PCM16 WAV to measure load.");
    console.log(JSON.stringify(await runBenchmark(await readFile(path)), null, 2));
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
