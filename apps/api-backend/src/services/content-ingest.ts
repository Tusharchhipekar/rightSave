import { publish, Topics } from "@repo/kafka";

/**
 * Publishes (initial + automatic retries) allowed per ingest run before a
 * pending/retryable row is given up on and marked failed. A user-initiated
 * retry starts a new run (attempts reset to 1).
 */
export const MAX_INGEST_ATTEMPTS = 5;

export interface IngestJob {
  id: string;
  userId: string;
  sourceUrl: string;
  type: string;
  caption?: string | null;
  createdAt: Date;
}

// receivedAt is when the source URL was obtained (the row's createdAt), not
// the publish time: the worker uses it to detect expired CDN links.
export const publishIngest = (c: IngestJob) =>
  publish({
    topic: Topics.CONTENT_INGEST,
    key: c.id,
    payload: {
      contentId: c.id,
      userId: c.userId,
      sourceUrl: c.sourceUrl,
      type: c.type,
      receivedAt: c.createdAt.toISOString(),
      caption: c.caption ?? null,
    },
  });
