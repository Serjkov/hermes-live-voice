import { fork, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { MAX_SPEAKER_FRAME_BYTES, type SpeakerAudio, type SpeakerEvent, type SpeakerLane } from "../../../application/live-gateway/speaker-session.js";
import type { Logger } from "../../../logger.js";
import type { SpeakerConfig } from "../../../speaker-config.js";
import type { SpeakerWorkerInput, SpeakerWorkerOutput } from "./worker-protocol.js";

const STARTUP_TIMEOUT_MS = 15_000;
const MAX_SESSION_PENDING = 4;

interface Stream {
  epoch: number;
  pending: number;
  isOpen: boolean;
  receive: (event: SpeakerEvent) => void;
  unavailable: () => void;
}

export class SpeakerProcess implements SpeakerAudio {
  private readonly streams = new Map<string, Stream>();
  private readonly jobs = new Map<number, { session: string; timer: NodeJS.Timeout }>();
  private child?: ChildProcess;
  private nextFrame = 0;
  private isReady = false;
  private startup?: NodeJS.Timeout;
  private closing?: Promise<void>;

  constructor(private readonly config: SpeakerConfig, private readonly maxSessions: number, private readonly logger: Logger) {}

  start(): void {
    try {
      const source = import.meta.url.endsWith(".ts");
      const worker = new URL(source ? "./speaker-worker.ts" : "./speaker-worker.js", import.meta.url);
      this.child = fork(fileURLToPath(worker), {
        stdio: ["ignore", "ignore", "ignore", "ipc"], serialization: "advanced",
        execArgv: source ? process.execArgv : [],
        env: {
          PATH: process.env.PATH, LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH,
          DYLD_LIBRARY_PATH: process.env.DYLD_LIBRARY_PATH, SystemRoot: process.env.SystemRoot,
        },
      });
      this.child.on("error", () => this.fail("worker_error"));
      this.child.on("exit", () => this.fail("worker_exit"));
      this.child.on("message", (message: SpeakerWorkerOutput) => this.receive(message));
      this.startup = setTimeout(() => this.fail("startup_timeout"), STARTUP_TIMEOUT_MS).unref();
      this.send({ type: "configure", config: this.config, maxSessions: this.maxSessions });
    } catch {
      this.fail("worker_start_failed");
    }
  }

  open(session: string, receive: Stream["receive"], unavailable: Stream["unavailable"]): SpeakerLane {
    const stream: Stream = { epoch: 0, pending: 0, isOpen: false, receive, unavailable };
    this.streams.set(session, stream);
    const reset = () => {
      stream.epoch++;
      if (!stream.isOpen) return;
      stream.isOpen = false;
      this.send({ type: "reset", session });
    };
    return {
      push: (pcm) => this.push(session, stream, pcm),
      reset,
      close: () => {
        reset();
        this.streams.delete(session);
      },
    };
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    const child = this.child;
    this.child = undefined;
    this.isReady = false;
    clearTimeout(this.startup);
    for (const { timer } of this.jobs.values()) clearTimeout(timer);
    this.jobs.clear();
    if (!child) return Promise.resolve();
    this.closing = new Promise((resolve) => child.once("close", resolve));
    child.kill("SIGKILL");
    return this.closing;
  }

  private push(session: string, stream: Stream, pcm: Buffer): boolean {
    if (!this.isReady || this.jobs.size >= this.config.maxPendingFrames || stream.pending >= MAX_SESSION_PENDING ||
        pcm.length > MAX_SPEAKER_FRAME_BYTES || pcm.length % 2 !== 0) return false;
    const frame = ++this.nextFrame;
    const timer = setTimeout(() => this.fail("frame_timeout"), this.config.jobTimeoutMs).unref();
    this.jobs.set(frame, { session, timer });
    stream.pending++;
    stream.isOpen = true;
    this.send({ type: "audio", session, epoch: stream.epoch, frame, pcm });
    return true;
  }

  private receive(message: SpeakerWorkerOutput): void {
    if (!this.child) return;
    if (message.type === "failed") {
      this.fail("model_or_catalog_error");
      return;
    }
    if (message.type === "ready") {
      clearTimeout(this.startup);
      if (message.profiles < 2) {
        this.fail("insufficient_profiles");
        return;
      }
      this.isReady = true;
      this.logger.info("Speaker ID ready", { profiles: message.profiles });
      return;
    }
    const job = this.jobs.get(message.frame);
    if (!job || job.session !== message.session) return;
    clearTimeout(job.timer);
    this.jobs.delete(message.frame);
    const stream = this.streams.get(message.session);
    if (!stream) return;
    stream.pending--;
    if (stream.epoch === message.epoch) for (const event of message.events) stream.receive(event);
  }

  private send(message: SpeakerWorkerInput): void {
    try {
      this.child?.send(message, (error) => { if (error) this.fail("worker_ipc_error"); });
    } catch {
      this.fail("worker_ipc_error");
    }
  }

  private fail(reason: string): void {
    if (!this.child && reason !== "worker_start_failed") return;
    void this.close();
    this.logger.warn("Speaker ID unavailable; voice continues", { reason });
    for (const stream of this.streams.values()) stream.unavailable();
  }
}
