// Ingest retry flow against a live DB + Kafka + running api-backend:
//   1. the sweeper claims each due row exactly once, even with concurrent sweeps
//      (no Redis lock), gives up on exhausted rows, and leaves fresh rows alone;
//   2. the content-processed consumer requeues retryable failures until
//      MAX_INGEST_ATTEMPTS and fails the rest;
//   3. POST /content/:id/retry restarts a failed item;
//   4. limitHit survives mlChatResponseSchema parsing.
// Run: bun run test:retry   (works with Redis stopped, too)
import jwt from "jsonwebtoken";
import { prisma } from "@repo/db-prisma";
import { publish, Topics, disconnectProducer } from "@repo/kafka";
import { mlChatResponseSchema } from "@repo/types";
import { sweep } from "../services/ingest-sweeper";
import { MAX_INGEST_ATTEMPTS } from "../services/content-ingest";

const API = `http://localhost:${process.env.API_BACKEND_PORT ?? "4002"}/api/v1`;

let passed = 0;
let failed = 0;
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || detail === undefined ? "" : `  -> ${JSON.stringify(detail)}`}`);
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const suffix = Date.now().toString(36);

const user = await prisma.user.create({
  data: { username: `retry-${suffix}`, email: `retry-${suffix}@example.test` },
});

// Unresolvable host: if the worker picks a published job up, it fails it
// without touching anything real.
let n = 0;
const make = async (status: "pending" | "processing" | "failed", attempts: number, idleMin = 0) => {
  const row = await prisma.content.create({
    data: {
      userId: user.id,
      type: "reel",
      sourceUrl: `https://example.invalid/reel/${suffix}-${n++}`,
      ingestSource: "instagram_dm",
      status,
      ingestAttempts: attempts,
    },
  });
  if (idleMin) {
    await prisma.$executeRaw`UPDATE "Content" SET "updatedAt" = (now() AT TIME ZONE 'UTC') - make_interval(mins => ${idleMin}) WHERE id = ${row.id}`;
  }
  return row.id;
};
const get = (id: string) =>
  prisma.content.findUniqueOrThrow({
    where: { id },
    select: { status: true, ingestAttempts: true, updatedAt: true },
  });

try {
  // ===== 1. sweeper =====
  const due = [await make("pending", 1, 10), await make("pending", 1, 10), await make("pending", 2, 10)];
  const exhausted = await make("pending", MAX_INGEST_ATTEMPTS, 10);
  const fresh = await make("pending", 1);

  await Promise.all([sweep(), sweep(), sweep()]); // three "replicas" at once

  const after = await Promise.all(due.map(get));
  check(
    "concurrent sweeps claim each due row exactly once",
    after[0]!.ingestAttempts === 2 && after[1]!.ingestAttempts === 2 && after[2]!.ingestAttempts === 3,
    after.map((r) => r.ingestAttempts),
  );
  check(
    "claimed rows get a fresh updatedAt (republish cooldown)",
    after.every((r) => Date.now() - r.updatedAt.getTime() < 60_000),
  );
  check("exhausted idle row is marked failed", (await get(exhausted)).status === "failed");
  const freshRow = await get(fresh);
  check(
    "recently touched pending row is left alone",
    freshRow.status === "pending" && freshRow.ingestAttempts === 1,
    freshRow,
  );

  // ===== 2. consumer =====
  const retryable = await make("processing", 2);
  const retryableSpent = await make("processing", MAX_INGEST_ATTEMPTS);
  const permanent = await make("processing", 1);
  const fail = (contentId: string, retryable: boolean) =>
    publish({
      topic: Topics.CONTENT_PROCESSED,
      key: contentId,
      payload: { contentId, userId: user.id, status: "failed", error: "test", retryable },
    });
  await fail(retryable, true);
  await fail(retryableSpent, true);
  await fail(permanent, false);

  const want = { [retryable]: "pending", [retryableSpent]: "failed", [permanent]: "failed" };
  let got: Record<string, string> = {};
  for (let i = 0; i < 40; i++) {
    got = Object.fromEntries(
      await Promise.all(Object.keys(want).map(async (id) => [id, (await get(id)).status])),
    );
    if (Object.keys(want).every((id) => got[id] === want[id])) break;
    await sleep(250);
  }
  check("retryable failure with attempts left is requeued as pending", got[retryable] === "pending", got[retryable]);
  check("retryable failure with attempts used up is failed", got[retryableSpent] === "failed", got[retryableSpent]);
  check("non-retryable failure is failed", got[permanent] === "failed", got[permanent]);

  // ===== 3. retry endpoint =====
  const token = jwt.sign({ sub: user.id, type: "access" }, process.env.JWT_ACCESS_SECRET!, {
    algorithm: "HS256",
    expiresIn: "5m",
  });
  const retry = (id: string) =>
    fetch(`${API}/content/${id}/retry`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });

  const failedId = await make("failed", MAX_INGEST_ATTEMPTS);
  const r1 = await retry(failedId);
  const row = await get(failedId);
  check(
    "retry on a failed item returns 202 and restarts it with attempts=1",
    r1.status === 202 && row.ingestAttempts === 1 && row.status !== "failed",
    { status: r1.status, row },
  );
  const r2 = await retry(await make("pending", 1));
  check("retry on a non-failed item returns 409", r2.status === 409, r2.status);
  const r3 = await retry(crypto.randomUUID());
  check("retry on an unknown item returns 404", r3.status === 404, r3.status);

  // ===== 4. limitHit =====
  const base = { answer: "a", sources: [], toolsUsed: [] };
  check("limitHit: true survives parsing", mlChatResponseSchema.parse({ ...base, limitHit: true }).limitHit === true);
  check("limitHit defaults to false when absent", mlChatResponseSchema.parse(base).limitHit === false);
} finally {
  await prisma.user.delete({ where: { id: user.id } }); // cascades to the test rows
  await disconnectProducer();
  await prisma.$disconnect();
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
