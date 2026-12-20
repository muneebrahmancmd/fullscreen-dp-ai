import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MAX_UPLOAD_BYTES, START_ERRORS, formatMb, isDuplicateAttempt, multerErrorToStart,
} from "../src/lib/start-errors.js";

test("session expiry has the exact user-facing message and a code", () => {
  const e = START_ERRORS.sessionExpired();
  assert.equal(e.code, "session-expired");
  assert.equal(e.error, "Session expired — log in again");
});

test("upload limit is 10 MB and the 413 message names it", () => {
  assert.equal(MAX_UPLOAD_BYTES, 10 * 1024 * 1024);
  const e = START_ERRORS.tooLarge();
  assert.equal(e.code, "payload-too-large");
  assert.equal(e.limitBytes, MAX_UPLOAD_BYTES);
  assert.match(e.error, /The limit is 10 MB/);
});

test("multer LIMIT_FILE_SIZE maps to payload-too-large, other errors do not", () => {
  assert.equal(multerErrorToStart({ code: "LIMIT_FILE_SIZE" })?.code, "payload-too-large");
  assert.equal(multerErrorToStart({ code: "LIMIT_UNEXPECTED_FILE" }), null);
  assert.equal(multerErrorToStart(new Error("boom")), null);
});

test("duplicate attempt ids are accepted once, then flagged as duplicates", () => {
  const id = "attempt-test-" + Math.random();
  assert.equal(isDuplicateAttempt(id, 1000), false);
  assert.equal(isDuplicateAttempt(id, 2000), true);
  assert.equal(isDuplicateAttempt(undefined, 2000), false);
});

test("duplicate ids expire after 10 minutes", () => {
  const id = "attempt-ttl-" + Math.random();
  assert.equal(isDuplicateAttempt(id, 0), false);
  assert.equal(isDuplicateAttempt(id, 10 * 60 * 1000 + 1), false);
});

test("formatMb rounds to one decimal", () => {
  assert.equal(formatMb(10 * 1024 * 1024), "10 MB");
  assert.equal(formatMb(5.5 * 1024 * 1024), "5.5 MB");
});

test("burst without confirmation has its own code and the test-account warning", () => {
  const e = START_ERRORS.burstNotConfirmed();
  assert.equal(e.code, "burst-not-confirmed");
  assert.match(e.error, /test account only, not main account/);
});

test("ban-safe mode auto-stops after 3 rate-overlimits; burst after 2", async () => {
  const { SAFE_MAX_RATE_LIMITS, BURST_MAX_RATE_LIMITS } = await import("../src/lib/dp-proof.js");
  assert.equal(SAFE_MAX_RATE_LIMITS, 3);
  assert.equal(BURST_MAX_RATE_LIMITS, 2);
});
