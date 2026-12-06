import type { Request, Response } from "express";
import { prisma } from "@repo/db-prisma";
import { keys, ttl, cacheGet, cacheSet, cacheDel, setNX } from "@repo/redis";
import { publishIngest } from "../services/content-ingest";
import { config } from "../config/config";
import { sendIgMessage } from "../services/ig-messenger";


const LINK_CODE_RE = /^RS-[A-Z0-9]{6}$/;

// "Send more reels, then reply with a folder name (within 60s of the last one)".
const FOLDER_WINDOW_MS = 60_000;
const BATCH_LOOKBACK_MS = 30 * 60_000;

/**
 * The user's current DM batch, newest first: uncollected Instagram shares
 * where the newest is within FOLDER_WINDOW_MS of now and each older one is
 * within FOLDER_WINDOW_MS of the next. Derived from Postgres so the folder
 * flow does not depend on Redis.
 */
async function pendingBatch(userId: string): Promise<string[]> {
  const now = Date.now();
  const rows = await prisma.content.findMany({
    where: {
      userId,
      ingestSource: "instagram_dm",
      deletedAt: null,
      collections: { none: {} },
      createdAt: { gte: new Date(now - BATCH_LOOKBACK_MS) },
    },
    orderBy: { createdAt: "desc" },
    select: { id: true, createdAt: true },
    take: 100,
  });

  const batch: string[] = [];
  let prev = now;
  for (const r of rows) {
    if (prev - r.createdAt.getTime() > FOLDER_WINDOW_MS) break;
    batch.push(r.id);
    prev = r.createdAt.getTime();
  }
  return batch;
}

export const verifyWebhook = (req: Request, res: Response) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  if (mode === "subscribe" && token === config.ig.verifyToken) {
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
};

export const receiveWebhook = async (req: Request, res: Response) => {
  res.sendStatus(200);

  try {
    const body = JSON.parse((req.body as Buffer).toString("utf8"));
    for (const entry of body.entry ?? []) {
      for (const event of entry.messaging ?? []) {
        await handleEvent(event).catch((err) =>
          console.error("[ig-webhook] event failed", err)
        );
      }
    }
  } catch (err) {
    console.error("[ig-webhook] parse failed", err);
  }
};

async function resolveUserId(igUserId: string): Promise<string | null> {
  const cached = await cacheGet<string>(keys.igSender(igUserId));
  if (cached) return cached;

  const account = await prisma.instagramAccount.findUnique({
    where: { igUserId },
    select: { userId: true },
  });
  if (!account) return null;

  await cacheSet(keys.igSender(igUserId), account.userId, ttl.igSender);
  return account.userId;
}

async function isDuplicate(mid: string, event: any): Promise<boolean> {
  const first = await setNX(keys.webhook("instagram", mid), ttl.webhook);
  if (!first) return true;

  try {
    await prisma.webhookEvent.create({
      data: { platform: "instagram", externalId: mid, payload: event },
    });
    return false;
  } catch (err: any) {
    if (err?.code === "P2002") return true;
    throw err;
  }
}

async function releaseDedupe(mid: string) {
  await cacheDel(keys.webhook("instagram", mid)).catch(() => {});
  await prisma.webhookEvent
    .deleteMany({ where: { platform: "instagram", externalId: mid } })
    .catch(() => {});
}

async function handleEvent(event: any) {
  console.log("[ig]", JSON.stringify(event));
  const senderId: string | undefined = event?.sender?.id;
  const message = event?.message;
  if (!senderId || !message || message.is_echo) return;

  const mid: string | undefined = message.mid;
  if (!mid) return;
  if (await isDuplicate(mid, event)) return;

  try {
    const text: string =
      typeof message.text === "string" ? message.text.trim() : "";

    if (text && LINK_CODE_RE.test(text.toUpperCase())) {
      await handleLinkCode(senderId, text.toUpperCase());
      return;
    }

    const userId = await resolveUserId(senderId);
    if (!userId) return;

    const attachment = (message.attachments ?? []).find((a: any) =>
      ["ig_reel", "share", "video", "ig_post"].includes(a.type)
    );

    if (attachment) {
      await handleShare(userId, senderId, attachment);
      return;
    }

    if (text) {
      await handleFolderText(userId, senderId, text);
    }
  } catch (err) {
    await releaseDedupe(mid);
    throw err;
  }
}
async function handleShare(userId: string, senderId: string, attachment: any) {
  const sourceUrl: string | undefined = attachment?.payload?.url;
  if (!sourceUrl) return;

  const isReel =
    attachment.type === "ig_reel" ||
    attachment.type === "video" ||
    sourceUrl.includes("/reel/");
  const type = isReel ? "reel" : "post";

  const select = {
    id: true,
    userId: true,
    sourceUrl: true,
    type: true,
    createdAt: true,
  } as const;

  let content;
  try {
    content = await prisma.content.create({
      data: {
        userId,
        type,
        sourceUrl,
        ingestSource: "instagram_dm",
        status: "pending",
        ingestAttempts: 1,
      },
      select,
    });
  } catch (err: any) {
    if (err?.code !== "P2002") throw err;

    const existing = await prisma.content.findUnique({
      where: { userId_sourceUrl: { userId, sourceUrl } },
      select: { id: true, deletedAt: true },
    });
    if (!existing || !existing.deletedAt) return;

    content = await prisma.content.update({
      where: { id: existing.id },
      data: {
        deletedAt: null,
        status: "pending",
        ingestAttempts: 1,
        createdAt: new Date(),
      },
      select,
    });
  }

  const batch = await pendingBatch(userId);
  if (batch.length === 1 && batch[0] === content.id) {
    await sendIgMessage(
      senderId,
      "Saved ✅ Send more reels if you like, then reply with a folder name (within 60s of the last one).",
    );
  }

  await publishIngest(content).catch((err) =>
    console.error(
      "[ig-webhook] publish failed, sweeper will retry",
      (err as Error).message,
    ),
  );
}

async function handleFolderText(userId: string, senderId: string, text: string) {
  const contentIds = await pendingBatch(userId);
  if (contentIds.length === 0) return;

  const name = text.slice(0, 60);

  const collection = await prisma.collection.upsert({
    where: { userId_name: { userId, name } },
    update: {},
    create: { userId, name },
    select: { id: true },
  });

  // Once collected, these drop out of pendingBatch, so a later message
  // doesn't file them again.
  await prisma.contentCollection.createMany({
    data: contentIds.map((contentId) => ({
      contentId,
      collectionId: collection.id,
    })),
    skipDuplicates: true,
  });

  await sendIgMessage(senderId, `Added ${contentIds.length} to "${name}" ✅`);
}

async function handleLinkCode(senderId: string, code: string) {
  // Deleting returns the row, so concurrent redemptions can't both succeed.
  const row = await prisma.instagramLinkCode
    .delete({ where: { code }, select: { userId: true, expiresAt: true } })
    .catch((err: any) => {
      if (err?.code === "P2025") return null;
      throw err;
    });
  const userId = row && row.expiresAt > new Date() ? row.userId : null;
  if (!userId) {
    await sendIgMessage(
      senderId,
      "That code didn't work or has expired. Generate a new one in the app.",
    );
    return;
  }

  const existing = await prisma.instagramAccount.findUnique({
    where: { igUserId: senderId },
    select: { userId: true },
  });

  if (existing) {
    if (existing.userId !== userId) {
      console.warn("[ig-link] igUserId already linked to another user");
      await sendIgMessage(
        senderId,
        "This Instagram account is already linked to another account.",
      );
    } else {
      await sendIgMessage(senderId, "Already linked ✅ Send me reels to save.");
    }
    return;
  }

  try {
    await prisma.instagramAccount.create({
      data: { userId, igUserId: senderId },
    });
  } catch (err: any) {
    if (err?.code === "P2002") {
      await sendIgMessage(
        senderId,
        "This Instagram account is already linked.",
      );
      return;
    }
    throw err;
  }

  await cacheDel(keys.igSender(senderId));
  console.log("[ig-link] linked", senderId, "->", userId);
  await sendIgMessage(senderId, "Linked ✅ Send me reels and I'll save them.");
}