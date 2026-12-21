import { test } from "node:test";
import assert from "node:assert/strict";
import { variantSequence, type PictureVariant } from "../src/lib/picture-variants.js";
import { runPictureAttempts, attemptPercent, type AttemptDeps, type AttemptPayload } from "../src/lib/picture-attempts.js";

const payload = (): AttemptPayload => ({ buf: Buffer.alloc(1024), width: 405, height: 720, encoder: "sharp", fill: "extend-lr" });

function harness(over: Partial<AttemptDeps> & { reject?: (v: PictureVariant, n: number) => string | null; hang?: (v: PictureVariant) => boolean } = {}) {
  const events: { event: string; payload: { percent: number; message: string } }[] = [];
  const logs: { msg: string; extra?: Record<string, unknown> }[] = [];
  const sends: string[] = [];
  const sleeps: number[] = [];
  let n = 0;
  const deps: AttemptDeps = {
    variants: variantSequence(),
    lidJid: undefined,
    jimpAvailable: true,
    render: async () => payload(),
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

test("progress: percent moves 65 → 95 in order, one event per attempt, names attempt x/N and the variant", async () => {
  const h = harness({ reject: () => "info query returned status 406: not-acceptable" });
  const out = await runPictureAttempts(h.deps);
  assert.equal(out.ok, false);
  const pcts = h.events.map((e) => e.payload.percent);
  assert.deepEqual([...pcts].sort((a, b) => a - b), pcts, "never goes backwards");
  assert.equal(Math.min(...pcts), 65);
  assert.equal(Math.max(...pcts), 95);
  for (const name of h.sends) {
    assert.ok(h.events.some((e) => e.payload.message.includes(name)), `progress names ${name}`);
  }
  assert.ok(h.events.some((e) => /Picture attempt 1\/10: D1 tall 405x720 9:16 — sending/.test(e.payload.message)));
  assert.ok(h.events.some((e) => /rejected \(info query returned status 406/.test(e.payload.message)));
});

test("countdown: a 15 s pacing shows Next picture attempt … in 15 s … 1 s before the next send", async () => {
  const h = harness({ reject: (_v, n) => (n === 1 ? "info query returned status 406: not-acceptable" : null) });
  const out = await runPictureAttempts(h.deps);
  assert.equal(out.ok, true);
  const countdown = h.events.filter((e) => /Next picture attempt 2\/10 in \d+ s/.test(e.payload.message)).map((e) => e.payload.message);
  assert.equal(countdown[0], "Next picture attempt 2/10 in 15 s");
  assert.equal(countdown.length, 15);
  assert.equal(h.sleeps.filter((ms) => ms === 1000).length, 15, "one real second per countdown step");
});

test("query timeout: a hung send counts as rejected after the timeout, and the ladder moves on", async () => {
  const h = harness({ hang: (v) => v.name.startsWith("D1 "), timeoutMs: 20, paceMs: 1000 });
  const out = await runPictureAttempts(h.deps);
  assert.equal(out.ok, true, "second variant accepted");
  assert.ok(out.ok && out.variant.startsWith("D2 "));
  const rejected = h.logs.find((l) => l.msg === "picture attempt" && l.extra?.variant === h.sends[0]);
  assert.match(String(rejected?.extra?.reason), /timed out after 20ms/);
  assert.equal(rejected?.extra?.accepted, false);
});

test("success stops the ladder: later variants are not sent, progress ends at the accepted attempt", async () => {
  const h = harness({ reject: (_v, n) => (n <= 2 ? "info query returned status 406: not-acceptable" : null), paceMs: 1000 });
  const out = await runPictureAttempts(h.deps);
  assert.equal(out.ok, true);
  assert.equal(h.sends.length, 3);
  assert.ok(out.ok && out.attempts === 3);
  assert.ok(h.events.some((e) => e.payload.message.startsWith("Picture attempt 3/10 accepted")));
  assert.equal(h.logs.filter((l) => l.msg === "picture attempt" && l.extra?.accepted === true).length, 1);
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
  assert.equal(out.ok, false);
  assert.ok(!out.ok && out.stopped === "closed");
  assert.equal(h.sends.length, 1);
});

test("socket already closed before the first attempt: nothing is sent", async () => {
  const h = harness({ isClosed: () => true });
  const out = await runPictureAttempts(h.deps);
  assert.ok(!out.ok && out.stopped === "closed");
  assert.equal(h.sends.length, 0);
});

test("skipped variants: no LID means D7 is skipped (logged, no pacing); no jimp means D8 is skipped", async () => {
  const h = harness({ reject: () => "info query returned status 406: not-acceptable", jimpAvailable: false, paceMs: 1000 });
  const out = await runPictureAttempts(h.deps);
  assert.equal(out.ok, false);
  assert.ok(!h.sends.some((s) => s.startsWith("D7 ")), "D7 not sent without a LID");
  assert.ok(!h.sends.some((s) => s.startsWith("D8 ")), "D8 not sent without jimp");
  assert.equal(h.logs.filter((l) => l.msg === "picture attempt skipped").length, 2);
  assert.equal(h.sends.length, 8, "8 variants actually sent: D1–D6, D10, D9");
  assert.equal(h.sends[h.sends.length - 1], variantSequence()[9]!.name, "D9 native is the last send");
});

test("with a LID, D7 is sent with target = own LID and targetJidType lid in the log", async () => {
  const h = harness({ reject: () => "info query returned status 406: not-acceptable", lidJid: "123456789@lid", paceMs: 1000 });
  const targets: (string | undefined)[] = [];
  h.deps.send = async (v, _p, target) => { targets.push(v.name.startsWith("D7 ") ? target : undefined); h.sends.push(v.name); throw new Error("info query returned status 406: not-acceptable"); };
  await runPictureAttempts(h.deps);
  assert.ok(targets.includes("123456789@lid"));
  const d7 = h.logs.find((l) => l.extra?.variant?.toString().startsWith("D7 "));
  assert.equal(d7?.extra?.targetJidType, "lid");
  assert.equal(d7?.extra?.toJidType, "server");
});

test("a render error is a rejected attempt with its reason, and the ladder continues", async () => {
  const h = harness({ paceMs: 1000 });
  h.deps.render = async (v) => { if (v.name.startsWith("D1 ")) throw new Error("boom render"); return payload(); };
  const out = await runPictureAttempts(h.deps);
  assert.equal(out.ok, true);
  assert.ok(out.ok && out.variant.startsWith("D2 "));
});

test("every attempt log line carries the variant, toJidType, encoder, dims and KB fields", async () => {
  const h = harness({ reject: () => "info query returned status 406: not-acceptable", paceMs: 1000 });
  await runPictureAttempts(h.deps);
  const lines = h.logs.filter((l) => l.msg === "picture attempt");
  assert.ok(lines.length >= 8);
  for (const l of lines) {
    assert.equal(l.extra?.toJidType, "server");
    assert.ok("encoder" in (l.extra ?? {}) && "variant" in (l.extra ?? {}) && "reason" in (l.extra ?? {}));
  }
  assert.ok(lines.some((l) => l.extra?.KB === 1 && l.extra?.output === "405x720"));
});

test("progress percent helper: 65 at start, 95 after the last of N attempts, never above 95", () => {
  assert.equal(attemptPercent(0, 10, false), 65);
  assert.equal(attemptPercent(9, 10, true), 95);
  for (let i = 0; i < 10; i++) assert.ok(attemptPercent(i, 10, true) <= 95);
});

test("square last: D10 square-fallback comes before the D9 Baileys native last resort", () => {
  const seq = variantSequence();
  assert.equal(seq.at(-2)!.kind, "square");
  assert.equal(seq.at(-1)!.kind, "native");
});
