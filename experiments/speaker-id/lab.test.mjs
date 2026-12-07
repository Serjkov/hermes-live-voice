import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildReport, fitPolicy, isCurrentPolicy } from "./evaluation.mjs";
import { getAudioHash, openStore, validateSplit } from "./store.mjs";
import { encodeWav, readPcmBytes, sampleRate } from "./wave.mjs";

const wav = Buffer.from(encodeWav(Float32Array.of(0, -0.5, 1)));

test("validates the bounded wire WAV; hashes PCM only", () => {
  assert.equal(readPcmBytes(wav).readInt16LE(2), -16384);
  const wrongRate = Buffer.from(wav);
  wrongRate.writeUInt32LE(24_000, 24);
  assert.throws(() => readPcmBytes(wrongRate), /PCM16/);
  assert.throws(() => readPcmBytes(wav.subarray(0, 40)), /PCM16/);
  assert.throws(() => readPcmBytes(Buffer.from(encodeWav(new Float32Array(17 * sampleRate)))), /PCM16/);
  assert.equal(getAudioHash(wav), getAudioHash(Buffer.from(wav)));
});

test("rejects duplicated PCM, known session leakage and guest leakage", () => {
  const store = {
    profiles: [{ id: "p1", samples: [{ hash: "a", session: "s1" }] }],
    trials: [{ guest: "g1", profileId: null, split: "calibration", hash: "b" }],
  };
  assert.throws(() => validateSplit(store, { hash: "a" }), /уже/);
  assert.throws(() => validateSplit(store, { hash: "c", profileId: "p1", session: "s1", split: "test" }), /сеансы/);
  assert.throws(() => validateSplit(store, { hash: "c", profileId: null, guest: "G1", split: "test" }), /участники/);
  assert.doesNotThrow(() => validateSplit(store, { hash: "c", profileId: "p1", session: "s2", split: "test" }));
});

function setupEvaluation() {
  const profiles = [
    { id: "p1", name: "One", samples: [{ id: "s1", embeddings: { cam: [1, 0] } }] },
    { id: "p2", name: "Two", samples: [{ id: "s2", embeddings: { cam: [0, 1] } }] },
  ];
  function trial(id, split, profileId, embedding, windows = ["full", "1.5", "2.5", "4"]) {
    return { id, split, profileId, kind: "long", conditions: { distance: "near", delivery: "natural", background: "quiet" },
      analysis: { rows: windows.map((window) => ({ model: "cam", window, embedding,
        speechSeconds: window === "full" ? 5 : Number(window), embeddingMs: 2 })) } };
  }
  return { profiles, trial };
}

test("fits only the calibration split, exposes top two and simulates early acceptance", () => {
  const { profiles, trial } = setupEvaluation();
  const calibration = [
    trial("a", "calibration", "p1", [1, 0]),
    trial("b", "calibration", "p2", [0, 1]),
    trial("guest-cal", "calibration", null, [0.8, 0.6]),
  ];
  const policy = fitPolicy(profiles, calibration);
  assert.ok(policy.rules["cam/prefix:1.5"]);
  const tests = [trial("c", "test", "p1", [1, 0]), trial("d", "test", null, [1, 0]),
    trial("e", "test", "p1", [0, 1])];
  assert.ok(isCurrentPolicy(policy, profiles, [...calibration, ...tests]));
  assert.deepEqual(fitPolicy(profiles, [...calibration, ...tests]).rules, policy.rules);
  const report = buildReport(profiles, [...calibration, ...tests], policy);
  assert.equal(report.summary.test["cam/prefix:1.5"].falseAccepts, 1);
  assert.equal(report.summary.test["cam/prefix:1.5"].confusion, 1);
  assert.equal(report.results.at(-1).adaptive[0].chosenWindow, "1.5");
  assert.equal(report.adaptiveComparison.find(({ model, fixedWindow }) => model === "cam" && fixedWindow === "4")
    .sameTrialCount, 3);
  const [full] = report.results.at(-1).rows;
  assert.equal(full.top2.id, "p1");
  assert.equal(full.margin, 1);
  assert.ok(!JSON.stringify(report).includes('"embedding"'));
});

test("does not claim zero FPIR without an applicable rule; rejects stale calibration", () => {
  const { profiles, trial } = setupEvaluation();
  const known = trial("a", "calibration", "p1", [1, 0]);
  const guest = trial("guest", "test", null, [0, 1], ["full"]);
  const policy = fitPolicy(profiles, [known]);
  assert.equal(policy.rules["cam/prefix:1.5"], null);
  const report = buildReport(profiles, [known, guest], policy);
  assert.equal(report.results.at(-1).rows[0].state, "uncalibrated");
  assert.equal(report.summary.test["cam/long:4–6"].fpir, null);
  assert.equal(buildReport(profiles, [], policy).hasStalePolicy, true);
});

test("separates short recordings, does not calibrate on ambiguous one-profile galleries", () => {
  const { profiles, trial } = setupEvaluation();
  const guest = { ...trial("guest", "calibration", null, [1, 0]), kind: "short" };
  const report = buildReport(profiles.slice(0, 1), [guest], fitPolicy(profiles.slice(0, 1), [guest]));
  const [row] = report.results[0].rows;
  assert.equal(report.results[0].rows.length, 1);
  assert.equal(row.state, "insufficient_gallery");
  assert.equal(row.margin, null);
  assert.equal(row.group, "short:4–6");
});

test("separates trial WAV from profiles, reloads, locks and removes clip data", async () => {
  const directory = await mkdtemp(join(tmpdir(), "speaker-lab-test-"));
  const id = "abc12345-1234-1234-1234-123456789012";
  let store;
  try {
    store = await openStore(directory);
    await assert.rejects(() => openStore(directory), { code: "EEXIST" });
    await store.saveProfiles([{ id: "p1", name: "Test", samples: [] }]);
    await store.addTrial({ id, createdAt: new Date().toISOString(), analysis: { rows: [] } }, wav);
    assert.deepEqual(await store.readTrialAudio(id), wav);
    await store.close();
    store = await openStore(directory);
    assert.equal(store.profiles.length, 1);
    assert.equal(store.trials.length, 1);
    await store.deleteTrial(id);
    assert.deepEqual(await readdir(join(directory, "trials")), []);
    assert.equal(store.profiles.length, 1);
  } finally {
    if (store) await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
