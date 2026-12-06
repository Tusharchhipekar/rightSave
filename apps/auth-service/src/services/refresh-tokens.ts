import { randomUUID } from "node:crypto";
import jwt from "jsonwebtoken";
import prisma from "@repo/db-prisma";
import { auth } from "@repo/types";
import { config } from "../config/config";

/*
 * Refresh tokens are JWTs backed by a RefreshToken row (row id = jti).
 *
 * - Every /refresh revokes the presented token and issues a new one in the same
 *   family. The new token keeps the family's original expiry, so a session still
 *   ends 7 days after login, as before.
 * - Presenting a token that was already rotated is treated as theft: the whole
 *   family is revoked and the caller gets 401. The one exception is a short grace
 *   window, for two tabs refreshing with the same cookie at the same moment: the
 *   loser gets an access token but no new cookie, because the browser already
 *   holds the winner's.
 * - Logout and password changes revoke for real, so a copied token stops working.
 */

export const REFRESH_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const REUSE_GRACE_MS = 20_000;

type Row = {
  id: string;
  userId: string;
  familyId: string;
  expiresAt: Date;
  revokedAt: Date | null;
  replacedById: string | null;
};

export type IssuedRefreshToken = { token: string; expiresAt: Date };

export type RotateResult =
  | { ok: true; userId: string; refresh: IssuedRefreshToken | null }
  | { ok: false; reason: "invalid" | "expired" | "revoked" | "reused" };

const sign = (userId: string, jti: string, expiresAt: Date) =>
  jwt.sign(
    {
      sub: userId,
      type: "refresh",
      jti,
      exp: Math.floor(expiresAt.getTime() / 1000),
    },
    config.JWT_REFRESH_SECRET,
    { algorithm: "HS256" },
  );

const verify = (token: string, ignoreExpiration = false) => {
  try {
    const decoded = jwt.verify(token, config.JWT_REFRESH_SECRET, {
      algorithms: ["HS256"],
      ignoreExpiration,
    });
    const parsed = auth.JwtPayloadSchema.safeParse(decoded);
    if (!parsed.success || parsed.data.type !== "refresh" || !parsed.data.jti) {
      return null;
    }
    return { userId: parsed.data.sub, jti: parsed.data.jti };
  } catch {
    return null;
  }
};

const findRow = (id: string): Promise<Row | null> =>
  prisma.refreshToken.findUnique({ where: { id } });

const revokeFamily = (familyId: string) =>
  prisma.refreshToken.updateMany({
    where: { familyId, revokedAt: null },
    data: { revokedAt: new Date() },
  });

/** Start a new session (signup, signin, OAuth, password change). */
export async function issueRefreshToken(userId: string): Promise<IssuedRefreshToken> {
  const id = randomUUID();
  const expiresAt = new Date(Date.now() + REFRESH_TTL_MS);

  await prisma.$transaction([
    // Rows past their expiry can no longer be presented, so prune them here.
    prisma.refreshToken.deleteMany({
      where: { userId, expiresAt: { lt: new Date() } },
    }),
    prisma.refreshToken.create({
      data: { id, userId, familyId: id, expiresAt },
    }),
  ]);

  return { token: sign(userId, id, expiresAt), expiresAt };
}

async function handleReuse(row: Row): Promise<RotateResult> {
  const rotatedRecently =
    row.replacedById !== null &&
    row.revokedAt !== null &&
    Date.now() - row.revokedAt.getTime() < REUSE_GRACE_MS;

  if (rotatedRecently) {
    const next = await findRow(row.replacedById!);
    if (next && !next.revokedAt) {
      return { ok: true, userId: row.userId, refresh: null };
    }
  }

  await revokeFamily(row.familyId);
  if (row.replacedById === null) return { ok: false, reason: "revoked" };

  console.warn("[refresh] rotated token reused, family revoked", {
    userId: row.userId,
    familyId: row.familyId,
  });
  return { ok: false, reason: "reused" };
}

/** Exchange a refresh token for a new one (rotation with reuse detection). */
export async function rotateRefreshToken(token: string): Promise<RotateResult> {
  const claims = verify(token);
  if (!claims) return { ok: false, reason: "invalid" };

  let row = await findRow(claims.jti);
  if (!row || row.userId !== claims.userId) return { ok: false, reason: "invalid" };
  if (row.expiresAt.getTime() <= Date.now()) return { ok: false, reason: "expired" };

  if (!row.revokedAt) {
    const nextId = randomUUID();
    const { expiresAt, userId, familyId } = row;

    const claimed = await prisma.$transaction(async (tx) => {
      // Conditional update: of two concurrent refreshes, exactly one wins.
      const { count } = await tx.refreshToken.updateMany({
        where: { id: row!.id, revokedAt: null },
        data: { revokedAt: new Date(), replacedById: nextId },
      });
      if (count === 0) return false;
      await tx.refreshToken.create({
        data: { id: nextId, userId, familyId, expiresAt },
      });
      return true;
    });

    if (claimed) {
      return {
        ok: true,
        userId,
        refresh: { token: sign(userId, nextId, expiresAt), expiresAt },
      };
    }

    // Lost the race to a concurrent refresh: re-read and treat it as reuse.
    row = await findRow(claims.jti);
    if (!row) return { ok: false, reason: "invalid" };
  }

  return handleReuse(row);
}

/** Logout: revoke the session this token belongs to. Unknown tokens are ignored. */
export async function revokeRefreshToken(token: string): Promise<void> {
  const claims = verify(token, true);
  if (!claims) return;
  const row = await findRow(claims.jti);
  if (row && row.userId === claims.userId) await revokeFamily(row.familyId);
}

/** Password change: sign out every session of this user. */
export async function revokeAllRefreshTokens(userId: string): Promise<void> {
  await prisma.refreshToken.updateMany({
    where: { userId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
}
