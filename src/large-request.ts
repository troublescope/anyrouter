const LARGE_REQUEST_BYTES = 256 * 1024;
const DEFAULT_LARGE_SLOTS = 2;
const WAIT_MS = 300;
// Bound retained request handles and timers even when streams stall.
const MAX_WAITERS = 8;

let inFlight = 0;
const waiters = new Set<() => void>();

export function largeRequestSlots(env?: { LARGE_REQ_SLOTS?: string | null }): number {
  const raw = Number(env?.LARGE_REQ_SLOTS);
  return Number.isInteger(raw) && raw >= 1 && raw <= 64 ? raw : DEFAULT_LARGE_SLOTS;
}

export function isLargeRequest(request: Request): boolean {
  if (request.method !== "POST") return false;
  const length = request.headers.get("content-length");
  if (length === null || !/^\d+$/.test(length)) return true;
  return Number(length) >= LARGE_REQUEST_BYTES;
}

export function requestSizeBucket(request: Request): string {
  const length = request.headers.get("content-length");
  const bytes = length === null ? Number.NaN : Number(length);
  if (!Number.isFinite(bytes)) return "unknown";
  if (bytes < 16 * 1024) return "<16KB";
  if (bytes < 256 * 1024) return "16-256KB";
  if (bytes < 1024 * 1024) return "256KB-1MB";
  return ">1MB";
}

function tryAcquire(slots: number): boolean {
  if (inFlight >= slots) return false;
  inFlight += 1;
  return true;
}

export async function acquireLargeSlot(env?: { LARGE_REQ_SLOTS?: string | null }, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return false;
  const slots = largeRequestSlots(env);
  if (tryAcquire(slots)) return true;
  if (waiters.size >= MAX_WAITERS) return false;
  const deadline = Date.now() + WAIT_MS;
  let cleanup = () => {};
  try {
    return await new Promise<boolean>((resolve) => {
      const finish = (granted: boolean) => {
        if (!waiters.delete(onWaiter)) return;
        resolve(granted);
      };
      const onWaiter = () => {
        if (signal?.aborted || Date.now() >= deadline) finish(false);
        else if (tryAcquire(slots)) finish(true);
      };
      const onAbort = () => finish(false);
      const timer = setTimeout(onAbort, WAIT_MS);
      waiters.add(onWaiter);
      signal?.addEventListener("abort", onAbort, { once: true });
      // A different request can wake this waiter; clean up in the owning request.
      cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
    });
  } finally {
    cleanup();
  }
}

export function releaseLargeSlot(): void {
  inFlight = Math.max(0, inFlight - 1);
  for (const wake of waiters) {
    const before = inFlight;
    wake();
    if (inFlight > before) break;
  }
}

export function largeSlotInFlight(): number {
  return inFlight;
}

export function holdUntilStreamEnds(response: Response, signal: AbortSignal, release: () => void): Response {
  if (!response.body) {
    release();
    return response;
  }
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  // Keep backpressure and cancellation tied to the response body.
  void response.body.pipeTo(writable, { signal }).finally(release).catch(() => {});
  return new Response(readable, response);
}

export function resetLargeSlotsForTests(): void {
  inFlight = 0;
  waiters.clear();
}
