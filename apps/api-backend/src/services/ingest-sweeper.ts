import { prisma } from "@repo/db-prisma";
import { MAX_INGEST_ATTEMPTS, publishIngest, type IngestJob } from "./content-ingest";

const INTERVAL_MS = 60_000;
// A pending row untouched this long is (re)published. Doubles as the retry
// backoff: a retryable failure sets the row back to pending, bumping updatedAt.
const IDLE_SECONDS = 5 * 60;
const BATCH = 50;

// Prisma stores timestamp(3) without time zone in UTC.
const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

/**
 * Claims due rows in one statement. FOR UPDATE SKIP LOCKED gives each replica
 * a disjoint set, and bumping updatedAt hides a claimed row from every sweep
 * for IDLE_SECONDS, so no Redis lock or cooldown key is needed.
 */
async function claimDue(): Promise<IngestJob[]> {
  return prisma.$queryRawUnsafe<IngestJob[]>(
    `
    WITH due AS (
      SELECT id FROM "Content"
      WHERE status = 'pending'
        AND "deletedAt" IS NULL
        AND "ingestAttempts" < $1
        AND "updatedAt" < ${NOW_UTC} - make_interval(secs => $2)
      ORDER BY "updatedAt"
      LIMIT $3
      FOR UPDATE SKIP LOCKED
    )
    UPDATE "Content" c
    SET "updatedAt" = ${NOW_UTC}, "ingestAttempts" = c."ingestAttempts" + 1
    FROM due
    WHERE c.id = due.id
    RETURNING c.id, c."userId", c."sourceUrl", c.type::text AS type, c.caption, c."createdAt"
    `,
    MAX_INGEST_ATTEMPTS,
    IDLE_SECONDS,
    BATCH,
  );
}

export async function sweep() {
  // Out of attempts and idle: give up. Idempotent, so concurrent sweeps are fine.
  await prisma.$executeRawUnsafe(
    `
    UPDATE "Content"
    SET status = 'failed', "updatedAt" = ${NOW_UTC}
    WHERE status = 'pending'
      AND "deletedAt" IS NULL
      AND "ingestAttempts" >= $1
      AND "updatedAt" < ${NOW_UTC} - make_interval(secs => $2)
    `,
    MAX_INGEST_ATTEMPTS,
    IDLE_SECONDS,
  );

  const claimed = await claimDue();
  for (const [i, c] of claimed.entries()) {
    try {
      await publishIngest(c);
      console.log("[ingest-sweeper] published", c.id);
    } catch (err) {
      console.error("[ingest-sweeper] publish failed", (err as Error).message);
      // Kafka is unreachable: don't burn attempts on rows that never got out.
      await prisma.content.updateMany({
        where: {
          id: { in: claimed.slice(i).map((r) => r.id) },
          status: "pending",
        },
        data: { ingestAttempts: { decrement: 1 } },
      });
      break;
    }
  }
}

export const startIngestSweeper = () => {
  const t = setInterval(() => {
    sweep().catch((err) =>
      console.error("[ingest-sweeper] sweep failed", (err as Error).message),
    );
  }, INTERVAL_MS);
  t.unref();
  return t;
};
