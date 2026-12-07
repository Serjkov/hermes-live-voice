import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, open, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fingerprint } from "./models.mjs";
import { readPcmBytes } from "./wave.mjs";

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
export const trialLimit = 250;
export const sampleLimit = 20;
export const profileLimit = 30;

async function readJson(path, fallback) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return fallback;
  }
}

async function writeJson(path, value) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(JSON.stringify(value));
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function openStore(directory) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const lockPath = join(directory, "lab.lock");
  const lock = await open(lockPath, "wx", 0o600);
  const trialsPath = join(directory, "trials");
  const profilesPath = join(directory, "profiles.json");
  const policyPath = join(directory, "calibration.json");
  async function close() {
    try {
      await lock.close();
    } finally {
      await rm(lockPath, { force: true });
    }
  }
  let profiles;
  let trials;
  let policy;
  try {
    await lock.writeFile(`${process.pid}\n`);
    await mkdir(trialsPath, { recursive: true, mode: 0o700 });
    const catalog = await readJson(profilesPath, { fingerprint, profiles: [] });
    if (catalog.fingerprint !== fingerprint) throw new Error("Profiles were created with a different model or pipeline.");
    profiles = catalog.profiles;
    const files = await readdir(trialsPath, { withFileTypes: true });
    for (const file of files) {
      if (file.isDirectory() && /^\.clip-[A-Za-z0-9]{6}$/u.test(file.name)) {
        await rm(join(trialsPath, file.name), { recursive: true, force: true });
      }
    }
    trials = await Promise.all(files.filter((file) => file.isDirectory() && uuid.test(file.name))
      .map((file) => readJson(join(trialsPath, file.name, "trial.json"))));
    if (trials.some((trial) => !trial || trial.fingerprint !== fingerprint)) {
      throw new Error("Trials are incomplete or were created with a different model or pipeline.");
    }
    trials.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
    policy = await readJson(policyPath, null);
  } catch (error) {
    await close();
    throw error;
  }

  return {
    get profiles() { return profiles; },
    get trials() { return trials; },
    get policy() { return policy; },
    async saveProfiles(next) {
      await writeJson(profilesPath, { fingerprint, profiles: next });
      profiles = next;
    },
    async savePolicy(next) {
      await writeJson(policyPath, next);
      policy = next;
    },
    async addTrial(trial, wav) {
      const staging = await mkdtemp(join(trialsPath, ".clip-"));
      try {
        await writeFile(join(staging, "audio.wav"), wav, { flag: "wx", mode: 0o600, flush: true });
        const record = { fingerprint, ...trial };
        await writeJson(join(staging, "trial.json"), record);
        await rename(staging, join(trialsPath, record.id));
        trials.push(record);
      } finally {
        await rm(staging, { recursive: true, force: true });
      }
    },
    async deleteTrial(id) {
      if (!uuid.test(id)) throw new Error("Invalid trial ID.");
      await rm(join(trialsPath, id), { recursive: true, force: true });
      trials = trials.filter((trial) => trial.id !== id);
    },
    async readTrialAudio(id) {
      if (!uuid.test(id)) throw new Error("Invalid trial ID.");
      return readFile(join(trialsPath, id, "audio.wav"));
    },
    close,
  };
}

export function getAudioHash(wav) {
  return createHash("sha256").update(readPcmBytes(wav)).digest("hex");
}

export function validateSplit(store, { hash, profileId, guest, session, split }) {
  const samples = store.profiles.flatMap((profile) => profile.samples.map((sample) => ({
    ...sample, profileId: profile.id, split: "enrollment",
  })));
  const existing = [...samples, ...store.trials];
  if (existing.some((record) => record.hash === hash)) throw new Error("Эта запись уже присутствует в наборе.");
  if (existing.some((record) => record.split !== split && record.profileId === profileId &&
      (profileId ? record.session === session : record.guest?.toLowerCase() === guest?.toLowerCase()))) {
    throw new Error(profileId
      ? "Используйте разные сеансы записи для регистрации, калибровки и теста."
      : "Для калибровки и теста нужны разные незнакомые участники.");
  }
}
