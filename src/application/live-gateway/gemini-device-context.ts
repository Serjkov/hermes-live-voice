import type { LiveModelResumePoint } from "./ports/realtime-model.port.js";

export interface GeminiDeviceContext {
  resumePoint: LiveModelResumePoint;
  notificationToken: string;
  activeResultOfferNotificationIds?: readonly string[];
  parkedAt: number;
}

interface ParkedContext {
  context: GeminiDeviceContext;
  expiresAt: number;
  expiry: ReturnType<typeof setTimeout>;
}

interface ClosingContext {
  finished: Promise<void>;
  resolve: () => void;
}

/** One writer per device/household. A concurrent connection starts fresh and
 * cannot overwrite the original connection's context when it closes. */
export class GeminiDeviceContextCache {
  private readonly active = new Map<string, ClosingContext | undefined>();
  private readonly parked = new Map<string, ParkedContext>();
  private isClosed = false;

  constructor(private readonly ttlMs: number, private readonly capacity: number) {}

  reserve(key: string) {
    if (this.isClosed || this.active.has(key)) return undefined;
    if (this.active.size >= this.capacity) return undefined;
    const parked = this.take(key);
    this.active.set(key, undefined);
    const context = parked && parked.expiresAt > Date.now() ? parked.context : undefined;
    let isReleased = false;
    return {
      context,
      markClosing: () => {
        if (isReleased || this.isClosed || this.active.get(key)) return;
        let resolve!: () => void;
        const finished = new Promise<void>((complete) => { resolve = complete; });
        this.active.set(key, { finished, resolve });
      },
      release: (replacement?: GeminiDeviceContext): boolean => {
        if (isReleased) return false;
        isReleased = true;
        const closing = this.active.get(key);
        this.active.delete(key);
        const isParked = replacement !== undefined && !this.isClosed && this.park(key, replacement);
        closing?.resolve();
        return isParked;
      },
    };
  }

  waitForClosing(key: string): Promise<void> | undefined {
    return this.active.get(key)?.finished;
  }

  close(): void {
    this.isClosed = true;
    for (const key of this.parked.keys()) this.take(key);
    for (const closing of this.active.values()) closing?.resolve();
    this.active.clear();
  }

  private park(key: string, context: GeminiDeviceContext): boolean {
    const expiresAt = context.parkedAt + this.ttlMs;
    const remainingMs = expiresAt - Date.now();
    if (remainingMs <= 0) return false;
    if (this.parked.size >= this.capacity) this.take(this.parked.keys().next().value!);
    const expiry = setTimeout(() => this.take(key), remainingMs);
    expiry.unref?.();
    this.parked.set(key, { context, expiresAt, expiry });
    return true;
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
