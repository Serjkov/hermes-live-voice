import type { SpeakerEvent } from "../../../application/live-gateway/speaker-session.js";
import type { SpeakerConfig } from "../../../speaker-config.js";

export type SpeakerWorkerInput =
  | { type: "configure"; config: SpeakerConfig; maxSessions: number }
  | { type: "audio"; session: string; epoch: number; frame: number; pcm: Buffer }
  | { type: "reset"; session: string };

export type SpeakerWorkerOutput =
  | { type: "ready"; profiles: number }
  | { type: "failed" }
  | { type: "result"; session: string; epoch: number; frame: number; events: SpeakerEvent[] };
