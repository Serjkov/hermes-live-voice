import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readdir, readFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod/v3";
import {
  VoiceTranscript,
  type VoiceHistoryCapture,
  type VoiceHistoryMessage,
} from "../../../application/live-gateway/voice-history.js";
import type { AppConfig } from "../../../config.js";
import type { Logger } from "../../../logger.js";

const RETRY_INTERVAL_MS = 30_000;
const IMPORT_TIMEOUT_MS = 20_000;
const MAX_CHECKPOINT_BYTES = 2 * 1024 * 1024;
const SESSION_ID = /^\d{8}_\d{6}_[0-9a-f]{8}$/u;
const TranscriptSchema = z.object({
  id: z.string().regex(SESSION_ID),
  requestId: z.string().uuid(),
  startedAt: z.number().finite(),
  endedAt: z.number().finite(),
  messages: z.array(z.object({
    role: z.enum(["user", "assistant"]),
    content: z.string().min(1).max(20_000),
    timestamp: z.number().finite(),
  })).min(1).max(512),
});
type Transcript = z.infer<typeof TranscriptSchema>;

const IMPORT_EXIT_CODES = {
  dependency_activation_failed: 10,
  dependency_missing: 11,
  gateway_client_load_failed: 12,
  gateway_discovery_failed: 13,
  gateway_unavailable: 14,
  profile_mismatch: 15,
  gateway_connection_failed: 16,
  gateway_import_rejected: 17,
  gateway_import_failed: 18,
  session_exists_unconfirmed: 19,
  invalid_import_receipt: 20,
  invalid_import_input: 21,
} as const;

class VoiceImportError extends Error {
  constructor(readonly reason: keyof typeof IMPORT_EXIT_CODES | "python_start_failed" | "python_terminated"
    | "python_failed" | "python_input_failed") {
    super(reason);
  }
}

// Talk to the already-running local owner using Hermes' own same-user client.
// Do not start another gateway, impersonate a principal, or load transcript text as code.
const IMPORT_TRANSCRIPT = `
import asyncio
from importlib.util import find_spec
import json
from pathlib import Path
import sys

CODES = json.loads('${JSON.stringify(IMPORT_EXIT_CODES)}')

def fail(reason):
    raise SystemExit(CODES[reason])

try:
    if sys.argv[1]:
        root = Path(sys.argv[1]).resolve()
        sys.path.insert(0, str(root))
        # Use the checkout's PM activation, as the Hermes launcher does, without
        # running launch preparation (which can provision a new environment).
        spec = find_spec("pm")
        if spec and spec.submodule_search_locations and str(root / "pm") in spec.submodule_search_locations:
            if find_spec("pm.environments"):
                from pm.environments import activate_dependencies
                activate_dependencies(root)
except ModuleNotFoundError:
    fail("dependency_missing")
except Exception:
    fail("dependency_activation_failed")

try:
    from hermes_cli.gateway_client import GatewayRPCError, connect_gateway
    from hermes_cli.gateway_runtime import attachable, discover_gateway_endpoint
except ModuleNotFoundError:
    fail("dependency_missing")
except Exception:
    fail("gateway_client_load_failed")

async def main():
    try:
        entry, request_id = json.load(sys.stdin)
    except (ValueError, OSError):
        fail("invalid_import_input")
    try:
        home = Path(sys.argv[2]).resolve()
        discovery = await asyncio.to_thread(discover_gateway_endpoint, home, timeout=3)
    except ModuleNotFoundError:
        fail("dependency_missing")
    except Exception:
        fail("gateway_discovery_failed")
    if not attachable(discovery):
        fail("profile_mismatch" if discovery.reason_code == "profile_mismatch" else "gateway_unavailable")
    if Path(discovery.endpoint.profile_id).resolve() != home:
        fail("profile_mismatch")
    stage = "gateway_connection_failed"
    try:
        async with connect_gateway(endpoint=discovery.endpoint) as client:
            stage = "gateway_import_failed"
            result = await client.rpc(
                "session.mutate", session_id=entry["id"], request_id=request_id,
                expected_revision=0, operation="import", payload={"sessions": [entry]},
            )
    except ModuleNotFoundError:
        fail("dependency_missing")
    except GatewayRPCError:
        fail("gateway_import_rejected")
    except Exception:
        fail(stage)
    if (not isinstance(result, dict) or result.get("ok") is not True or result.get("operation") != "import"
            or result.get("session_id") != entry["id"] or result.get("imported") != 1
            or result.get("imported_ids") != [entry["id"]] or result.get("skipped") != 0
            or result.get("errors")):
        if (isinstance(result, dict) and result.get("ok") is True and result.get("operation") == "import"
                and result.get("session_id") == entry["id"] and result.get("imported") == 0
                and result.get("skipped") == 1 and result.get("skipped_ids") == [entry["id"]]):
            fail("session_exists_unconfirmed")
        fail("invalid_import_receipt")

asyncio.run(main())
`;

type ImportTranscript = (transcript: Transcript, signal: AbortSignal) => Promise<void>;

export class LocalVoiceHistory {
  private readonly active = new Set<string>();
  private readonly abort = new AbortController();
  private readonly directory: string;
  private readonly importTranscript: ImportTranscript;
  private timer?: ReturnType<typeof setInterval>;
  private isDraining = false;

  constructor(
    settings: NonNullable<AppConfig["voiceHistory"]>,
    stateFile: string,
    private readonly logger: Logger,
    importTranscript?: ImportTranscript,
  ) {
    const scope = createHash("sha256").update(settings.hermesHome).update("\0").update(stateFile).digest("hex");
    this.directory = join(dirname(stateFile), `voice-history-${scope.slice(0, 24)}`);
    this.importTranscript = importTranscript ?? ((transcript, signal) => runHermesImport(settings, transcript, signal));
  }

  start(): void {
    this.timer = setInterval(() => void this.drain(), RETRY_INTERVAL_MS);
    this.timer.unref();
    void this.drain();
  }

  stop(): void {
    clearInterval(this.timer);
    this.abort.abort();
  }

  capture(): VoiceHistoryCapture {
    const started = new Date();
    const stamp = started.toISOString().replace(/[-:]/gu, "").replace("T", "_").slice(0, 15);
    const requestId = randomUUID();
    const id = `${stamp}_${requestId.slice(0, 8)}`;
    this.active.add(id);
    let snapshot: Transcript | undefined;
    let saving: Promise<void> | undefined;
    let isFinished = false;

    const flush = async () => {
      while (snapshot) {
        const checkpoint = snapshot;
        snapshot = undefined;
        try {
          await this.write(checkpoint);
        } catch {
          this.logger.warn("Could not checkpoint voice history", { sessionId: id });
        }
      }
      saving = undefined;
    };
    const save = (messages: readonly VoiceHistoryMessage[], endedAt: number) => {
      if (messages.length === 0) return;
      snapshot = { id, requestId, startedAt: started.getTime() / 1_000, endedAt, messages: [...messages] };
      saving ??= flush();
    };
    const transcript = new VoiceTranscript(
      (messages) => save(messages, messages[messages.length - 1].timestamp),
      () => this.logger.warn("Voice history reached its capture limit", { sessionId: id }),
    );
    let finalized: Promise<void> | undefined;
    return {
      accept: (event) => { if (!isFinished) transcript.accept(event); },
      interrupt: () => transcript.interrupt(),
      suppressNotification: () => transcript.suppressNotification(),
      prepareDelegation: (message) => transcript.prepareDelegation(message),
      markDelegatedReply: () => transcript.markDelegatedReply(),
      finish: () => finalized ??= (async () => {
        isFinished = true;
        save(transcript.finish(), Date.now() / 1_000);
        await saving;
        this.active.delete(id);
        void this.drain();
      })(),
    };
  }

  private async write(transcript: Transcript): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await this.assertPrivateDirectory();
    const destination = join(this.directory, `${transcript.id}.json`);
    // The .tmp path is never imported. Each rename publishes a complete checkpoint.
    const temporary = join(this.directory, `${transcript.id}.${randomUUID()}.tmp`);
    const handle = await open(temporary, "wx", 0o600);
    try {
      try {
        await handle.writeFile(JSON.stringify(transcript));
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temporary, destination);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  private async assertPrivateDirectory(): Promise<void> {
    const stat = await lstat(this.directory);
    if (!stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))) {
      throw new Error("Voice history directory is not private.");
    }
  }

  private async drain(): Promise<void> {
    if (this.isDraining || this.abort.signal.aborted) return;
    this.isDraining = true;
    try {
      await this.assertPrivateDirectory();
      for (const file of await readdir(this.directory, { withFileTypes: true })) {
        if (this.abort.signal.aborted) break;
        const temporaryId = file.name.split(".")[0];
        if (file.isFile() && file.name.endsWith(".tmp") && SESSION_ID.test(temporaryId) && !this.active.has(temporaryId)) {
          await rm(join(this.directory, file.name), { force: true });
          continue;
        }
        const id = file.name.slice(0, -5);
        if (!file.isFile() || !file.name.endsWith(".json") || !SESSION_ID.test(id) || this.active.has(id)) continue;
        const path = join(this.directory, file.name);
        let stage = "checkpoint_invalid_or_unreadable";
        try {
          if ((await lstat(path)).size > MAX_CHECKPOINT_BYTES) throw new Error("Checkpoint exceeds limit.");
          const transcript = TranscriptSchema.parse(JSON.parse(await readFile(path, "utf8")));
          if (id !== transcript.id) throw new Error("Checkpoint identity mismatch.");
          stage = "import_failed";
          await this.importTranscript(transcript, this.abort.signal);
          stage = "checkpoint_cleanup_failed";
          await rm(path, { force: true });
          this.logger.info("Imported voice history into Hermes", { sessionId: id });
        } catch (error) {
          if (!this.abort.signal.aborted) {
            this.logger.warn("Voice history import unconfirmed; checkpoint retained", {
              sessionId: id,
              reason: error instanceof VoiceImportError ? error.reason : stage,
            });
          }
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.logger.warn("Could not read voice history checkpoints");
    } finally {
      this.isDraining = false;
    }
  }
}

function runHermesImport(
  settings: NonNullable<AppConfig["voiceHistory"]>,
  transcript: Transcript,
  signal: AbortSignal,
): Promise<void> {
  const entry = {
    id: transcript.id,
    source: "cli",
    title: `Voice · ${transcript.id}`,
    started_at: transcript.startedAt,
    ended_at: transcript.endedAt,
    messages: transcript.messages.map(({ role, content, timestamp }) => ({ role, content, timestamp, active: 1 })),
  };
  return new Promise((resolve, reject) => {
    const child = spawn(settings.python ?? "python3", ["-I", "-c", IMPORT_TRANSCRIPT, settings.hermesRoot ?? "", settings.hermesHome], {
      cwd: settings.hermesHome,
      env: { ...process.env, HERMES_HOME: settings.hermesHome },
      stdio: ["pipe", "ignore", "ignore"],
      signal,
      timeout: IMPORT_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    let didFailInput = false;
    child.once("error", () => reject(new VoiceImportError("python_start_failed")));
    child.stdin.on("error", () => { didFailInput = true; });
    child.once("close", (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }
      const reason = (Object.keys(IMPORT_EXIT_CODES) as Array<keyof typeof IMPORT_EXIT_CODES>)
        .find((key) => IMPORT_EXIT_CODES[key] === code);
      reject(new VoiceImportError(reason ?? (signal ? "python_terminated" : didFailInput ? "python_input_failed" : "python_failed")));
    });
    child.stdin.end(JSON.stringify([entry, transcript.requestId]));
  });
}
