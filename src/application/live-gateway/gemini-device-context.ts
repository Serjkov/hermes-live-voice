import type { LiveModelResumePoint } from "./ports/realtime-model.port.js";

export interface GeminiDeviceContext {
  resumePoint: LiveModelResumePoint;
  notificationToken: string;
  parkedAt: number;
}

interface ParkedContext {
  context: GeminiDeviceContext;
  expiresAt: number;
  expiry: ReturnType<typeof setTimeout>;
}

/** One writer per device/household. A concurrent connection starts fresh and
 * cannot overwrite the original connection's context when it closes. */
export class GeminiDeviceContextCache {
  private readonly active = new Set<string>();
  private readonly parked = new Map<string, ParkedContext>();
  private isClosed = false;

  constructor(private readonly ttlMs: number, private readonly capacity: number) {}

  reserve(key: string) {
    if (this.isClosed || this.active.has(key)) return undefined;
    const parked = this.take(key);
    if (this.active.size >= this.capacity) return undefined;
    this.active.add(key);
    const context = parked && parked.expiresAt > Date.now() ? parked.context : undefined;
    let isReleased = false;
    return {
      context,
      release: (replacement?: GeminiDeviceContext): boolean => {
        if (isReleased) return false;
        isReleased = true;
        this.active.delete(key);
        if (!replacement || this.isClosed) return false;
        const expiresAt = replacement.parkedAt + this.ttlMs;
        const remainingMs = expiresAt - Date.now();
        if (remainingMs <= 0) return false;
        if (this.parked.size >= this.capacity) this.take(this.parked.keys().next().value!);
        const expiry = setTimeout(() => this.take(key), remainingMs);
        expiry.unref?.();
        this.parked.set(key, { context: replacement, expiresAt, expiry });
        return true;
      },
    };
  }

  close(): void {
    this.isClosed = true;
    for (const key of this.parked.keys()) this.take(key);
    this.active.clear();
  }

  private take(key: string): ParkedContext | undefined {
    const parked = this.parked.get(key);
    if (parked) {
      clearTimeout(parked.expiry);
      this.parked.delete(key);
    }
    return parked;
  }
}
