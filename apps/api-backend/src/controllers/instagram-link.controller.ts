import crypto from "crypto";
import type { Request, Response } from "express";
import { prisma } from "@repo/db-prisma";

const LINK_CODE_TTL_S = 10 * 60;

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

const generateCode = (): string => {
  const bytes = crypto.randomBytes(6);
  let out = "";
  for (const b of bytes) out += ALPHABET.charAt(b % ALPHABET.length);
  return `RS-${out}`;
};

export const createLinkCode = async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: "Unauthorized", code: "NO_USER" });
    }

    // Opportunistic cleanup; redemption checks expiresAt anyway.
    await prisma.instagramLinkCode.deleteMany({
      where: { expiresAt: { lt: new Date() } },
    });

    for (let i = 0; i < 5; i++) {
      const code = generateCode();
      try {
        await prisma.instagramLinkCode.create({
          data: {
            code,
            userId,
            expiresAt: new Date(Date.now() + LINK_CODE_TTL_S * 1000),
          },
        });
        return res
          .status(201)
          .json({ code, expiresInSeconds: LINK_CODE_TTL_S });
      } catch (err: any) {
        if (err?.code !== "P2002") throw err; // collision: try another code
      }
    }

    return res
      .status(500)
      .json({ message: "Could not generate code", code: "CODE_GEN_FAILED" });
  } catch (err) {
    console.error("[ig-link] createLinkCode failed", err);
    return res
      .status(500)
      .json({ message: "Internal server error", code: "INTERNAL" });
  }
};

export const getLinkStatus = async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: "Unauthorized", code: "NO_USER" });
    }

    const account = await prisma.instagramAccount.findFirst({
      where: { userId },
      select: { igUserId: true, username: true, connectedAt: true },
    });

    return res.status(200).json({
      linked: !!account,
      username: account?.username ?? null,
      connectedAt: account?.connectedAt ?? null,
    });
  } catch (err) {
    console.error("[ig-link] getLinkStatus failed", err);
    return res
      .status(500)
      .json({ message: "Internal server error", code: "INTERNAL" });
  }
};