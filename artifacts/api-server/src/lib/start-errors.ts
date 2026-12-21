// Shared contract for POST /api/start failures. Every failure carries a stable
// `code` so the UI can show a specific message and the proof log can name it.
// Picture only: GIF was removed (RATIO-7 correction). The limit must match MAX_UPLOAD_BYTES in the page.

export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

export type StartErrorCode =
  | "session-expired"
  | "access-denied"
  | "payload-too-large"
  | "no-file"
  | "gif-removed"
  | "missing-socket"
  | "bad-phone"
  | "unreadable-picture";

export interface StartError {
  error: string;
  code: StartErrorCode;
  limitBytes?: number;
  reason?: string;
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
    error: `File too large. The limit is ${formatMb(MAX_UPLOAD_BYTES)}. Choose a smaller picture.`,
    limitBytes: MAX_UPLOAD_BYTES,
  }),
  noFile: (): StartError => ({ code: "no-file", error: "No picture uploaded" }),
  unreadable: (reason: string): StartError => ({
    code: "unreadable-picture",
    error: "This file could not be read as a picture. Use a JPEG, PNG or WebP picture (GIF, HEIC, BMP and other formats are not supported).",
    reason,
  }),
  gifRemoved: (): StartError => ({
    code: "gif-removed",
    error: "GIF support has been removed. Upload a picture (JPEG or PNG) instead.",
  }),
  missingSocket: (): StartError => ({
    code: "missing-socket",
    error: "Connection to the server was not ready. Wait a moment and press Start again.",
  }),
};

// Idempotency for POST /api/start. Only ACCEPTED attempts are remembered, so a rejected first try
// (missing socket, bad phone, too large) can be retried for real. A retry of an accepted attempt
// returns the same answer without starting a second WhatsApp flow. Entries expire after 10 minutes.
const ATTEMPT_TTL_MS = 10 * 60 * 1000;
const acceptedAttempts = new Map<string, number>();

function pruneAccepted(now: number): void {
  for (const [id, at] of acceptedAttempts) {
    if (now - at > ATTEMPT_TTL_MS) acceptedAttempts.delete(id);
  }
}

export function isAcceptedAttempt(attemptId: string | undefined, now = Date.now()): boolean {
  if (!attemptId) return false;
  pruneAccepted(now);
  return acceptedAttempts.has(attemptId);
}

export function markAcceptedAttempt(attemptId: string | undefined, now = Date.now()): void {
  if (!attemptId) return;
  pruneAccepted(now);
  acceptedAttempts.set(attemptId, now);
}

// Map a multer error to a start error. Returns null for non-size errors.
export function multerErrorToStart(err: unknown): StartError | null {
  const e = err as { code?: string } | undefined;
  if (e && e.code === "LIMIT_FILE_SIZE") return START_ERRORS.tooLarge();
  return null;
}
