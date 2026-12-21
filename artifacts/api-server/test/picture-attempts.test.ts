import { test } from "node:test";
import assert from "node:assert/strict";
import { planRatio } from "../src/lib/picture-ratio.js";
import { variantSequence, type PictureVariant } from "../src/lib/picture-variants.js";
import { runPictureAttempts, attemptPercent, type AttemptDeps, type AttemptPayload } from "../src/lib/picture-attempts.js";

const plan920 = planRatio(1080, 2400);
const REJECT = "info query returned status 406: not-acceptable";

// Payload of the requested rung: the size and quality come from the variant, so the log checks are real.
const payloadFor = (v: PictureVariant): AttemptPayload => {
  const h = Math.round(v.width / v.targetRatio);
  return { buf: Buffer.alloc(v.width * 4), width: v.width, height: h, quality: v.kind === "exact" && v.passthroughIfSame ? "as-received" : v.quality, fill: "none", passthrough: v.passthroughIfSame };
};

type Over = Partial<AttemptDeps> & { reject?: (v: PictureVariant, n: number) => string | null; hang?: (v: PictureVariant) => boolean };

function harness(over: Over = {}) {
  const events: { event: string; payload: { percent: number; message: string } }[] = [];
  const logs: { msg: string; extra?: Record<string, unknown> }[] = [];
  const sends: string[] = [];
  const sleeps: number[] = [];
  let n = 0;
  const deps: AttemptDeps = {
    variants: variantSequence(plan920),
    render: async (v) => payloadFor(v),
    send: async (v) => {
      n++;
      sends.push(v.name);
      if (over.hang?.(v)) return new Promise<void>(() => { /* never resolves */ });
      const why = over.reject?.(v, n);
      if (why) throw new Error(why);
    },
    emit: (event, p) => events.push({ event, payload: p as { percent: number; message: string } }),
    log: (msg, extra) => logs.push({ msg, extra }),
    sleep: async (ms) => { sleeps.push(ms); },
    isClosed: () => false,
    ...over,
  };
  return { deps, events, logs, sends, sleeps };
}

test("the first send is E1: the exact 1080x2400 rung at q92, before any fallback", async () => {
  const h = harness();
  const out = await runPictureAttempts(h.deps);
  assert.equal(out.ok, true);
  assert.equal(h.sends[0], "E1 exact 1080x2400 q92");
  assert.ok(out.ok && out.width === 1080 && out.height === 2400 && out.quality === "as-received" && out.passthrough);
});

test("step down only on rejection: E1 refused → E2 (q85) accepted, no other rungs sent", async () => {
  const h = harness({ reject: (_v, n) => (n === 1 ? REJECT : null) });
  const out = await runPictureAttempts(h.deps);
  assert.equal(out.ok, true);
  assert.deepEqual(h.sends, ["E1 exact 1080x2400 q92", "E2 exact 1080x2400 q85"]);
  assert.ok(out.ok && out.quality === 85 && out.attempts === 2);
});

test("progress: percent moves 65 → 95 in order, one event per attempt, names attempt x/N and the variant", async () => {
  const h = harness({ reject: () => REJECT });
  const out = await runPictureAttempts(h.deps);
  assert.equal(out.ok, false);
  const pcts = h.events.map((e) => e.payload.percent);
  assert.deepEqual([...pcts].sort((a, b) => a - b), pcts, "never goes backwards");
  assert.equal(Math.min(...pcts), 65);
  assert.equal(Math.max(...pcts), 95);
  for (const name of h.sends) assert.ok(h.events.some((e) => e.payload.message.includes(name)), `progress names ${name}`);
  assert.ok(h.events.some((e) => /Picture attempt 1\/13: E1 exact 1080x2400 q92 — sending/.test(e.payload.message)));
  assert.ok(h.events.some((e) => /rejected \(info query returned status 406/.test(e.payload.message)));
});

test("countdown: 15 s pacing shows Next picture attempt … in 15 s … 1 s before the next send", async () => {
  const h = harness({ reject: (_v, n) => (n === 1 ? REJECT : null) });
  const out = await runPictureAttempts(h.deps);
  assert.equal(out.ok, true);
  const countdown = h.events.filter((e) => /Next picture attempt 2\/13 in \d+ s/.test(e.payload.message)).map((e) => e.payload.message);
  assert.equal(countdown[0], "Next picture attempt 2/13 in 15 s");
  assert.equal(countdown.length, 15);
  assert.equal(h.sleeps.filter((ms) => ms === 1000).length, 15, "one real second per countdown step");
});

test("query timeout: a hung send counts as rejected after the timeout, and the ladder moves on", async () => {
  const h = harness({ hang: (v) => v.name.startsWith("E1 "), timeoutMs: 20, paceMs: 1000 });
  const out = await runPictureAttempts(h.deps);
  assert.equal(out.ok, true, "second rung accepted");
  assert.ok(out.ok && out.variant.startsWith("E2 "));
  const rejected = h.logs.find((l) => l.msg === "picture attempt" && l.extra?.variant === "E1 exact 1080x2400 q92");
  assert.match(String(rejected?.extra?.reason), /timed out after 20ms/);
  assert.equal(rejected?.extra?.accepted, false);
});

test("success stops the ladder: later rungs are not sent, progress ends at the accepted attempt", async () => {
  const h = harness({ reject: (_v, n) => (n <= 2 ? REJECT : null), paceMs: 1000 });
  const out = await runPictureAttempts(h.deps);
  assert.equal(out.ok, true);
  assert.equal(h.sends.length, 3);
  assert.ok(out.ok && out.attempts === 3);
  assert.ok(h.events.some((e) => e.payload.message.startsWith("Picture attempt 3/13 accepted")));
  assert.equal(h.logs.filter((l) => l.msg === "picture attempt" && l.extra?.accepted === true).length, 1);
});

test("accepted result carries the size, ratio, quality and KB that were actually sent", async () => {
  const h = harness({ reject: (_v, n) => (n === 1 ? REJECT : null), paceMs: 1000 });
  const out = await runPictureAttempts(h.deps);
  assert.ok(out.ok);
  if (!out.ok) return;
  assert.equal(out.variant, "E2 exact 1080x2400 q85");
  assert.equal(out.width, 1080);
  assert.equal(out.height, 2400);
  assert.equal(out.ratio, 0.45);
  assert.equal(out.quality, 85);
  assert.equal(out.KB, 4, "4320 bytes sent = 4 KB");
});

test("log: every accepted attempt logs output, ratio, quality, KB and accepted:true", async () => {
  const h = harness({ reject: (_v, n) => (n === 1 ? REJECT : null), paceMs: 1000 });
  await runPictureAttempts(h.deps);
  const ok = h.logs.find((l) => l.msg === "picture attempt" && l.extra?.accepted === true);
  assert.ok(ok);
  assert.equal(ok?.extra?.output, "1080x2400");
  assert.equal(ok?.extra?.ratio, 0.45);
  assert.equal(ok?.extra?.quality, 85);
  assert.ok(typeof ok?.extra?.KB === "number");
});

test("rate-overlimit stops at once: no further attempts and no retry inside the penalty", async () => {
  const h = harness({ reject: (_v, n) => (n === 1 ? "rate-overlimit" : null) });
  const out = await runPictureAttempts(h.deps);
  assert.deepEqual(out, { ok: false, reason: "rate-overlimit", attempts: 1, stopped: "rate-overlimit" });
  assert.equal(h.sends.length, 1);
  assert.ok(h.logs.some((l) => /rate-overlimit: picture attempts stopped/.test(l.msg)));
});

test("connection closed stops the ladder", async () => {
  const h = harness({ reject: () => "Connection Closed" });
  const out = await runPictureAttempts(h.deps);
  assert.ok(!out.ok && out.stopped === "closed");
  assert.equal(h.sends.length, 1);
});

test("socket already closed before the first attempt: nothing is sent", async () => {
  const h = harness({ isClosed: () => true });
  const out = await runPictureAttempts(h.deps);
  assert.ok(!out.ok && out.stopped === "closed");
  assert.equal(h.sends.length, 0);
});

test("a render error is a rejected attempt with its reason, and the ladder continues", async () => {
  const h = harness({ paceMs: 1000 });
  h.deps.render = async (v) => { if (v.name.startsWith("E1 ")) throw new Error("boom render"); return payloadFor(v); };
  const out = await runPictureAttempts(h.deps);
  assert.equal(out.ok, true);
  assert.ok(out.ok && out.variant.startsWith("E2 "));
  assert.ok(h.logs.some((l) => l.msg === "picture attempt" && l.extra?.reason === "boom render"));
});

test("full refusal sends the whole ladder once, square last, then exhausts", async () => {
  const h = harness({ reject: () => REJECT, paceMs: 1000 });
  const out = await runPictureAttempts(h.deps);
  assert.ok(!out.ok && out.stopped === "exhausted");
  assert.equal(h.sends.length, 13, "9:20 source: 9 exact + 2 at 9:18 + 9:16 + square = 13");
  assert.equal(h.sends.at(-1), "S1 square-fallback 1080x1080 q92");
});

test("every attempt log line carries variant, toJidType, output and quality fields", async () => {
  const h = harness({ reject: () => REJECT, paceMs: 1000 });
  await runPictureAttempts(h.deps);
  const lines = h.logs.filter((l) => l.msg === "picture attempt");
  assert.ok(lines.length >= 12);
  for (const l of lines) {
    assert.equal(l.extra?.toJidType, "server");
    assert.ok("variant" in (l.extra ?? {}) && "reason" in (l.extra ?? {}) && "output" in (l.extra ?? {}) && "quality" in (l.extra ?? {}));
  }
});

test("progress percent helper: 65 at start, 95 after the last of N attempts, never above 95", () => {
  assert.equal(attemptPercent(0, 13, false), 65);
  assert.equal(attemptPercent(12, 13, true), 95);
  for (let i = 0; i < 13; i++) assert.ok(attemptPercent(i, 13, true) <= 95);
});
