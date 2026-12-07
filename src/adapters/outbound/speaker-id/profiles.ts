import { randomUUID } from "node:crypto";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod/v3";
import { SpeakerIdSchema, SpeakerNameSchema } from "../../../domain/speaker.js";
import { EMBEDDING_PIPELINE, makeCentroid } from "./embedding.mjs";

const dimensions = 192;
const maxProfiles = 30;
const maxSamples = 20;
const maxFileBytes = 20 * 1024 * 1024;
const labFingerprint = `${EMBEDDING_PIPELINE}:78d4730ad5a6dc1ed86914e2d76c796c6bfc6852f558dd1cbb9b16abd3c3f672:eda0bf86422a9725a3523d5a1d3d75dedf340664e0ba65cfc1c7b2a78b6cf0b5`;
const vector = z.array(z.number().finite().min(-1).max(1)).length(dimensions)
  .refine((value) => Math.abs(Math.hypot(...value) - 1) < 0.001);
const profileSchema = z.object({
  id: SpeakerIdSchema, name: SpeakerNameSchema, vectors: z.array(vector).min(1).max(maxSamples),
});
const catalogSchema = z.object({
  fingerprint: z.literal(EMBEDDING_PIPELINE),
  profiles: z.array(profileSchema).max(maxProfiles).refine((profiles) =>
    new Set(profiles.map(({ id }) => id.toLowerCase())).size === profiles.length),
});
const labSchema = z.object({
  fingerprint: z.literal(labFingerprint),
  profiles: z.array(z.object({
    id: SpeakerIdSchema, name: SpeakerNameSchema,
    samples: z.array(z.object({ embeddings: z.object({ cam: vector }) })).max(maxSamples),
  })).max(maxProfiles),
});
type Catalog = z.infer<typeof catalogSchema>;
type Profile = z.infer<typeof profileSchema>;

async function readJson(path: string, isPrivate: boolean): Promise<unknown> {
  const file = await open(path, "r");
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > maxFileBytes || (isPrivate && process.platform !== "win32" && (stat.mode & 0o077))) {
      throw new Error("Speaker catalog must be a bounded private file (0600).");
    }
    const buffer = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await file.read({ buffer });
    if (bytesRead !== stat.size) throw new Error("Speaker catalog changed while reading.");
    return JSON.parse(buffer.toString("utf8", 0, bytesRead)) as unknown;
  } finally {
    await file.close();
  }
}

async function loadCatalog(path: string): Promise<Catalog> {
  try {
    return catalogSchema.parse(await readJson(path, true));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { fingerprint: EMBEDDING_PIPELINE, profiles: [] };
    throw new Error("Invalid or incompatible CAM++ speaker catalog; check format and permissions.");
  }
}

export async function loadGallery(path: string) {
  const { profiles } = await loadCatalog(path);
  return profiles.flatMap(({ id, name, vectors }) => {
    const centroid = makeCentroid(vectors);
    return centroid ? [{ id, name, vector: centroid }] : [];
  });
}

export async function importCatalog(path: string, source: string): Promise<number> {
  if (path === source) throw new Error("The import source must differ from the gateway catalog.");
  let candidates: Profile[];
  try {
    const payload = await readJson(source, false);
    const existing = catalogSchema.safeParse(payload);
    candidates = existing.success ? existing.data.profiles : labSchema.parse(payload).profiles
      .filter(({ samples }) => samples.length)
      .map(({ id, name, samples }) => ({ id, name, vectors: samples.map(({ embeddings }) => embeddings.cam) }));
  } catch {
    throw new Error("Import requires a compatible Speaker Lab profiles.json or gateway catalog, not an experiment report.");
  }
  if (!candidates.length) throw new Error("The import file has no enrolled CAM++ profiles.");
  const validated = catalogSchema.parse({ fingerprint: EMBEDDING_PIPELINE, profiles: candidates });
  await updateCatalog(path, (profiles) => {
    const updated = new Map(profiles.map((profile) => [profile.id.toLowerCase(), profile]));
    for (const profile of validated.profiles) updated.set(profile.id.toLowerCase(), { ...profile, id: profile.id.toLowerCase() });
    return [...updated.values()];
  });
  return validated.profiles.length;
}

export async function listProfiles(path: string) {
  return (await loadCatalog(path)).profiles.map(({ id, name, vectors }) => ({ id, name, samples: vectors.length }));
}

export async function editProfile(path: string, inputId: string, displayName?: string): Promise<void> {
  const id = SpeakerIdSchema.parse(inputId).toLowerCase();
  const name = displayName === undefined ? undefined : SpeakerNameSchema.parse(displayName);
  await updateCatalog(path, (profiles) => {
    if (!profiles.some((profile) => profile.id.toLowerCase() === id)) throw new Error("Speaker profile not found.");
    if (!name) return profiles.filter((profile) => profile.id.toLowerCase() !== id);
    return profiles.map((profile) => profile.id.toLowerCase() === id ? { ...profile, name } : profile);
  });
}

async function updateCatalog(path: string, update: (profiles: Profile[]) => Profile[]): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const lockPath = `${path}.lock`;
  const lock = await open(lockPath, "wx", 0o600);
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const catalog = await loadCatalog(path);
    const next = catalogSchema.parse({ ...catalog, profiles: update(catalog.profiles) });
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(`${JSON.stringify(next)}\n`);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
  } finally {
    try {
      await rm(temporary, { force: true });
    } finally {
      await lock.close();
      await rm(lockPath, { force: true });
    }
  }
}
