import type { Request, Response } from "express";
import { prisma } from "@repo/db-prisma";
import { publishIngest } from "../services/content-ingest";

const STATUSES = ["pending", "processing", "ready", "failed"] as const;
type Status = (typeof STATUSES)[number];

const listSelect = {
  id: true,
  type: true,
  mediaType: true,
  ingestSource: true,
  sourceUrl: true,
  creatorUsername: true,
  caption: true,
  tags: true,
  hashtags: true,
  thumbnailUrl: true,
  status: true,
  createdAt: true,
} as const;

const detailSelect = {
  ...listSelect,
  summary: true,
  transcript: true,
  ocrText: true,
  visionCaption: true,
  duplicateOfId: true,
  updatedAt: true,
} as const;

export const listContent = async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: "Unauthorized", code: "NO_USER" });
    }

    const status = req.query.status as string | undefined;
    if (status && !STATUSES.includes(status as Status)) {
      return res
        .status(400)
        .json({ message: "Invalid status", code: "BAD_STATUS" });
    }

    const rawLimit = Number(req.query.limit);
    const limit = Number.isInteger(rawLimit)
      ? Math.min(Math.max(rawLimit, 1), 50)
      : 20;
    const cursor = req.query.cursor as string | undefined;

    const rows = await prisma.content.findMany({
      where: {
        userId,
        deletedAt: null,
        ...(status ? { status: status as Status } : {}),
      },
      select: listSelect,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit + 1,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });

    const hasMore = rows.length > limit;
    const items = hasMore ? rows.slice(0, limit) : rows;
    const last = items[items.length - 1];

    return res.status(200).json({
      items,
      nextCursor: hasMore && last ? last.id : null,
    });
  } catch (err) {
    console.error("[content] listContent failed", err);
    return res
      .status(500)
      .json({ message: "Internal server error", code: "INTERNAL" });
  }
};

export const getContent = async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: "Unauthorized", code: "NO_USER" });
    }

    const content = await prisma.content.findFirst({
      where: { id: String(req.params.id), userId, deletedAt: null },
      select: detailSelect,
    });
    if (!content) {
      return res.status(404).json({ message: "Not found", code: "NOT_FOUND" });
    }

    return res.status(200).json(content);
  } catch (err) {
    console.error("[content] getContent failed", err);
    return res
      .status(500)
      .json({ message: "Internal server error", code: "INTERNAL" });
  }
};

// Restarts ingest for a failed item: a fresh run with its own attempt budget.
export const retryContent = async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: "Unauthorized", code: "NO_USER" });
    }
    const id = String(req.params.id);

    const result = await prisma.content.updateMany({
      where: { id, userId, deletedAt: null, status: "failed" },
      data: { status: "pending", ingestAttempts: 1 },
    });
    if (result.count === 0) {
      const exists = await prisma.content.findFirst({
        where: { id, userId, deletedAt: null },
        select: { id: true },
      });
      return exists
        ? res.status(409).json({ message: "Only failed items can be retried", code: "NOT_FAILED" })
        : res.status(404).json({ message: "Not found", code: "NOT_FOUND" });
    }

    const job = await prisma.content.findUniqueOrThrow({
      where: { id },
      select: { id: true, userId: true, sourceUrl: true, type: true, caption: true, createdAt: true },
    });
    // If Kafka is down the row stays pending and the sweeper publishes it later.
    await publishIngest(job).catch((err) =>
      console.error("[content] retry publish failed, sweeper will retry", (err as Error).message),
    );

    return res.status(202).json({ id, status: "pending" });
  } catch (err) {
    console.error("[content] retryContent failed", err);
    return res
      .status(500)
      .json({ message: "Internal server error", code: "INTERNAL" });
  }
};

export const deleteContent = async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: "Unauthorized", code: "NO_USER" });
    }

    const result = await prisma.content.updateMany({
      where: { id: String(req.params.id), userId, deletedAt: null },
      data: { deletedAt: new Date() },
    });
    if (result.count === 0) {
      return res.status(404).json({ message: "Not found", code: "NOT_FOUND" });
    }

    return res.sendStatus(204);
  } catch (err) {
    console.error("[content] deleteContent failed", err);
    return res
      .status(500)
      .json({ message: "Internal server error", code: "INTERNAL" });
  }
};