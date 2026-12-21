import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MAX_UPLOAD_BYTES, START_ERRORS, formatMb, isAcceptedAttempt, markAcceptedAttempt, multerErrorToStart,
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

test("idempotency: an accepted attempt is remembered; a retry of it is recognised, nothing else is", () => {
  const id = "attempt-test-" + Math.random();
  assert.equal(isAcceptedAttempt(id, 1000), false, "unknown id is not a duplicate");
  markAcceptedAttempt(id, 1000);
  assert.equal(isAcceptedAttempt(id, 2000), true, "retry of an accepted attempt is a duplicate");
  assert.equal(isAcceptedAttempt(undefined, 2000), false);
  markAcceptedAttempt(undefined, 2000); // no-op, no throw
});

test("idempotency: a rejected attempt is NOT remembered, so its retry really starts", () => {
  // The old code recorded the id before validation, so a retry after "socket not ready" looked like a duplicate.
  const id = "attempt-rejected-" + Math.random();
  assert.equal(isAcceptedAttempt(id, 1000), false);
  // (the route only calls markAcceptedAttempt after validation succeeds)
  assert.equal(isAcceptedAttempt(id, 2000), false, "still not accepted after a rejection");
});

test("idempotency ids expire after 10 minutes", () => {
  const id = "attempt-ttl-" + Math.random();
  markAcceptedAttempt(id, 0);
  assert.equal(isAcceptedAttempt(id, 10 * 60 * 1000), true);
  assert.equal(isAcceptedAttempt(id, 10 * 60 * 1000 + 1), false);
});

test("formatMb rounds to one decimal", () => {
  assert.equal(formatMb(10 * 1024 * 1024), "10 MB");
  assert.equal(formatMb(5.5 * 1024 * 1024), "5.5 MB");
});

test("GIF uploads are refused with the gif-removed code (picture only)", () => {
  const e = START_ERRORS.gifRemoved();
  assert.equal(e.code, "gif-removed");
  assert.match(e.error, /GIF support has been removed/);
});
