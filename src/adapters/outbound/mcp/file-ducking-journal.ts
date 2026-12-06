import { createHash, randomUUID } from "node:crypto";
import { lstat, open, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod/v3";
import type { DuckingJournal, DuckingVolumeRecord } from "../../../application/live-gateway/ports/ducking-journal.port.js";
import { syncDirectoryHandle } from "../task-store/file-task-store.js";

const MAX_JOURNAL_BYTES = 512 * 1_024;
const level = z.number().int().min(0).max(100);
const documentSchema = z.object({
  version: z.literal(1),
  players: z.array(z.tuple([
    z.string().regex(/^[^\s\p{C}]{1,256}$/u),
    z.object({
      user: level, applied: level, previousApplied: level.optional(),
      phase: z.enum(["duck", "restore", "conflict"]), writtenAt: z.number().int().nonnegative(),
    }).strict(),
  ])),
}).strict();

export class FileDuckingJournal implements DuckingJournal {
  private readonly path: string;
  private records = new Map<string, DuckingVolumeRecord>();
  private pending = Promise.resolve();
  private isUnavailable = false;

  constructor(taskStateFile: string, musicUrl: string) {
    const endpoint = createHash("sha256").update(musicUrl).digest("hex");
    this.path = `${taskStateFile}.ducking-${endpoint}.json`;
  }

  async load(): Promise<ReadonlyMap<string, DuckingVolumeRecord>> {
    try {
      const metadata = await lstat(this.path);
      if (!metadata.isFile() || metadata.size > MAX_JOURNAL_BYTES) throw new Error("Invalid audio ducking journal.");
      const handle = await open(this.path, "r");
      try {
        const document = documentSchema.parse(JSON.parse(await handle.readFile("utf8")));
        const records = new Map(document.players);
        if (records.size !== document.players.length) throw new Error("Duplicate audio ducking journal entry.");
        this.records = records;
      } finally {
        await handle.close();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.isUnavailable = true;
        throw error;
      }
    }
    return this.records;
  }

  save(playerId: string, record: DuckingVolumeRecord | undefined): Promise<void> {
    const operation = this.pending.then(async () => {
      if (this.isUnavailable) throw new Error("Audio ducking journal is unavailable until restart.");
      const records = new Map(this.records);
      if (record) records.set(playerId, record);
      else if (!records.delete(playerId)) return;
      await this.persist(records);
      this.records = records;
    });
    this.pending = operation.catch(() => undefined);
    return operation;
  }

  private async persist(records: Map<string, DuckingVolumeRecord>): Promise<void> {
    const payload = JSON.stringify(documentSchema.parse({ version: 1, players: [...records] }));
    if (Buffer.byteLength(payload) > MAX_JOURNAL_BYTES) throw new Error("Audio ducking journal exceeds its size limit.");
    const temporary = `${this.path}.${randomUUID()}.tmp`;
    let renamed = false;
    try {
      const handle = await open(temporary, "wx", 0o600);
      try {
        await handle.writeFile(payload, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temporary, this.path);
      renamed = true;
      const directory = await open(dirname(this.path), "r");
      try {
        await syncDirectoryHandle(directory);
      } finally {
        await directory.close();
      }
    } catch (error) {
      if (renamed) this.isUnavailable = true;
      throw error;
    } finally {
      if (!renamed) await unlink(temporary).catch(() => undefined);
    }
  }
}
