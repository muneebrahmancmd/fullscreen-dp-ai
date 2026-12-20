// Shared contract for POST /api/start failures. Every failure carries a stable
// `code` so the UI can show a specific message and the proof log can name it.
// The limit here must match MAX_UPLOAD_BYTES in the page (index.html).

export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

export type StartErrorCode =
  | "session-expired"
  | "access-denied"
  | "payload-too-large"
  | "no-file"
  | "not-gif"
  | "bad-dp-type"
  | "missing-socket"
  | "bad-phone"
  | "burst-not-confirmed";

export interface StartError {
  error: string;
  code: StartErrorCode;
  limitBytes?: number;
}

export function formatMb(bytes: number): string {
  return `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB`;
}

export const START_ERRORS = {
  sessionExpired: (): StartError => ({
    code: "session-expired",
    error: "Session expired — log in again",
  }),
  accessDenied: (): StartError => ({
    code: "access-denied",
    error: "Access has not been granted for this account",
  }),
  tooLarge: (): StartError => ({
    code: "payload-too-large",
    error: `File too large. The limit is ${formatMb(MAX_UPLOAD_BYTES)}. Choose a smaller image or a GIF with fewer frames.`,
    limitBytes: MAX_UPLOAD_BYTES,
  }),
  noFile: (): StartError => ({ code: "no-file", error: "No image uploaded" }),
  notGif: (): StartError => ({
    code: "not-gif",
    error: "GIF mode needs an animated .gif file. Choose a GIF, or switch to Picture mode for photos.",
  }),
  badDpType: (): StartError => ({
    code: "bad-dp-type",
    error: "Unknown DP type. Choose Picture or GIF.",
  }),
  burstNotConfirmed: (): StartError => ({
    code: "burst-not-confirmed",
    error: "Burst needs confirmation: higher limit/ban risk — test account only, not main account. Choose Ban-safe, or confirm Burst on your test account.",
  }),
  missingSocket: (): StartError => ({
    code: "missing-socket",
    error: "Connection to the server was not ready. Wait a moment and press Start again.",
  }),
};

// Remembers recently accepted attempt ids so an automatic client retry after a
// dropped response does not start a second flow. Entries expire after 10 minutes.
const ATTEMPT_TTL_MS = 10 * 60 * 1000;
const recentAttempts = new Map<string, number>();

export function isDuplicateAttempt(attemptId: string | undefined, now = Date.now()): boolean {
  if (!attemptId) return false;
  for (const [id, at] of recentAttempts) {
    if (now - at > ATTEMPT_TTL_MS) recentAttempts.delete(id);
  }
  if (recentAttempts.has(attemptId)) return true;
  recentAttempts.set(attemptId, now);
  return false;
}

// Map a multer error to a start error. Returns null for non-size errors.
export function multerErrorToStart(err: unknown): StartError | null {
  const e = err as { code?: string } | undefined;
  if (e && e.code === "LIMIT_FILE_SIZE") return START_ERRORS.tooLarge();
  return null;
}
