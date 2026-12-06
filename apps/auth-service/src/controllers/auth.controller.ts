import type { Request, Response } from "express";
import prisma from "@repo/db-prisma";
import { auth } from "@repo/types";
import { publish, Topics, type AuthEventPayload } from "@repo/kafka";
import { generateAccessToken } from "../utils/token";
import { REFRESH_COOKIE_OPTIONS, setRefreshCookie } from "../utils/cookie-options";
import {
  issueRefreshToken,
  revokeAllRefreshTokens,
  revokeRefreshToken,
  rotateRefreshToken,
} from "../services/refresh-tokens";
import { config } from "../config/config";
import type { GoogleProfile } from "../types/google.type";

export const signupController = async (req: Request, res: Response) => {
  try {
    const result = auth.SignupApiRequestSchema.safeParse(req.body);

    if (!result.success) {
      res.status(400).json({ message: "Invalid input" });
      return;
    }

    const { username, fullName, email, password } = result.data;

    const userExist = await prisma.user.findFirst({
      where: { OR: [{ email }, { username }] },
    });

    if (userExist) {
      res.status(400).json({ message: "User already exists" });
      return;
    }

    const passwordHash = await Bun.password.hash(password, {
      algorithm: "bcrypt",
    });

    const newUser = await prisma.user.create({
      data: {
        username,
        fullName,
        email,
        accounts: {
          create: {
            provider: "credentials",
            providerAccountId: email,
            passwordHash,
          },
        },
      },
    });

    const accessToken = generateAccessToken(newUser.id);
    setRefreshCookie(res, await issueRefreshToken(newUser.id));

    const response: auth.AuthResponse = {
      accessToken,
      user: {
        id: newUser.id,
        username: newUser.username,
        fullName: newUser.fullName,
        email: newUser.email,
        avatarUrl: newUser.avatarUrl,
      },
    };

    res.status(201).json(response);
  } catch (error) {
    console.error("Signup error:", error);
    res
      .status(500)
      .json({ message: "Something went wrong. Please try again later." });
  }
};

export const signinController = async (req: Request, res: Response) => {
  try {
    const result = auth.SigninApiRequestSchema.safeParse(req.body);

    if (!result.success) {
      res.status(400).json({ message: "Invalid input" });
      return;
    }

    const { identifier, password } = result.data;

    const user = await prisma.user.findFirst({
      where: {
        OR: [{ email: identifier.toLowerCase() }, { username: identifier }],
      },
      include: {
        accounts: { where: { provider: "credentials" } },
      },
    });

    const passwordHash = user?.accounts[0]?.passwordHash;

    if (!user || !passwordHash) {
      res.status(401).json({ message: "Invalid credentials" });
      return;
    }

    const isValid = await Bun.password.verify(password, passwordHash, "bcrypt");

    if (!isValid) {
      res.status(401).json({ message: "Invalid credentials" });
      return;
    }

    const accessToken = generateAccessToken(user.id);
    setRefreshCookie(res, await issueRefreshToken(user.id));

    // Fire-and-forget: a Kafka failure must never block a successful signin.
    void publish<AuthEventPayload>({
      topic: Topics.AUTH_EVENTS,
      key: user.id,
      payload: {
        type: "login",
        userId: user.id,
        email: user.email,
        occurredAt: new Date().toISOString(),
        ip: req.ip ?? null,
        userAgent: req.get("user-agent") ?? null,
      },
    }).catch((err) => console.error("[auth-events] publish failed", err));

    const response: auth.AuthResponse = {
      accessToken,
      user: {
        id: user.id,
        username: user.username,
        fullName: user.fullName,
        email: user.email,
        avatarUrl: user.avatarUrl,
      },
    };

    res.status(200).json(response);
  } catch (error) {
    console.error("Signin error:", error);
    res
      .status(500)
      .json({ message: "Something went wrong. Please try again later." });
  }
};

export const logoutController = async (req: Request, res: Response) => {
  try {
    // Cleared first, so the browser drops the cookie even if revocation fails below.
    res.clearCookie("refreshToken", REFRESH_COOKIE_OPTIONS);

    const token = req.cookies?.refreshToken;
    if (token) await revokeRefreshToken(token);

    res.status(200).json({ message: "logged out successfully" });
  } catch (error) {
    console.error("Logout error:", error);
    res
      .status(500)
      .json({ message: "Something went wrong. Please try again later." });
  }
};

export const refreshController = async (req: Request, res: Response) => {
  try {
    const token = req.cookies?.refreshToken;

    if (!token) {
      res.status(401).json({ message: "No refresh token provided" });
      return;
    }

    // Rows cascade-delete with their user, so a deleted user fails here too.
    const result = await rotateRefreshToken(token);

    if (!result.ok) {
      // Drop the dead cookie so the browser stops sending it.
      res.clearCookie("refreshToken", REFRESH_COOKIE_OPTIONS);
      res.status(401).json({
        message:
          result.reason === "expired"
            ? "Refresh token expired"
            : "Invalid or revoked refresh token",
      });
      return;
    }

    // refresh is null inside the concurrent-refresh grace window: the browser
    // already holds the newer cookie, so only an access token is returned.
    if (result.refresh) setRefreshCookie(res, result.refresh);

    res.status(200).json({ accessToken: generateAccessToken(result.userId) });
  } catch (error) {
    console.error("Refresh error:", error);
    res
      .status(500)
      .json({ message: "Something went wrong. Please try again later." });
  }
};

export const meController = async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;

    if (!userId) {
      res.status(401).json({ message: "Not authenticated" });
      return;
    }

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        username: true,
        fullName: true,
        email: true,
        avatarUrl: true,
      },
    });

    if (!user) {
      res.status(404).json({ message: "User not found" });
      return;
    }

    const response: auth.AuthUser = user;

    res.status(200).json({ user: response });
  } catch (error) {
    console.error("Me error:", error);
    res
      .status(500)
      .json({ message: "Something went wrong. Please try again later." });
  }
};

export const changePasswordController = async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;

    if (!userId) {
      res.status(401).json({ message: "Not authenticated" });
      return;
    }

    const { currentPassword, newPassword } = req.body ?? {};

    // Keep the min length in sync with your signup password rule.
    if (
      typeof currentPassword !== "string" ||
      typeof newPassword !== "string" ||
      newPassword.length < 8
    ) {
      res.status(400).json({ message: "Invalid input" });
      return;
    }

    if (currentPassword === newPassword) {
      res
        .status(400)
        .json({
          message: "New password must be different from the current one",
        });
      return;
    }

    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: {
        accounts: { where: { provider: "credentials" } },
      },
    });

    const currentHash = user?.accounts[0]?.passwordHash;

    if (!user || !currentHash) {
      res.status(400).json({ message: "Password change is not available" });
      return;
    }

    const isValid = await Bun.password.verify(
      currentPassword,
      currentHash,
      "bcrypt",
    );

    if (!isValid) {
      res.status(401).json({ message: "Current password is incorrect" });
      return;
    }

    const newHash = await Bun.password.hash(newPassword, {
      algorithm: "bcrypt",
    });

    await prisma.user.update({
      where: { id: userId },
      data: {
        accounts: {
          updateMany: {
            where: { provider: "credentials" },
            data: { passwordHash: newHash },
          },
        },
      },
    });

    // Sign out every other session (a stolen refresh token included), then
    // start a fresh one for the caller so they stay signed in here.
    await revokeAllRefreshTokens(user.id);
    setRefreshCookie(res, await issueRefreshToken(user.id));

    // Fire-and-forget: a Kafka failure must never block the password change.
    void publish<AuthEventPayload>({
      topic: Topics.AUTH_EVENTS,
      key: user.id,
      payload: {
        type: "password_changed",
        userId: user.id,
        email: user.email,
        occurredAt: new Date().toISOString(),
      },
    }).catch((err) => console.error("[auth-events] publish failed", err));

    res.status(200).json({ message: "Password changed successfully" });
  } catch (error) {
    console.error("Change password error:", error);
    res
      .status(500)
      .json({ message: "Something went wrong. Please try again later." });
  }
};

const generateUsername = async (email: string): Promise<string> => {
  const base =
    email
      .split("@")[0]!
      .toLowerCase()
      .replace(/[^a-z0-9_]/g, "")
      .slice(0, 20) || "user";

  let candidate = base;
  while (await prisma.user.findUnique({ where: { username: candidate } })) {
    candidate = `${base}${Math.floor(1000 + Math.random() * 9000)}`;
  }
  return candidate;
};

export const googleCallbackController = async (req: Request, res: Response) => {
  try {
    const profile = req.user as unknown as GoogleProfile;
    const emailEntry = profile.emails?.[0];
    const email = emailEntry?.value?.toLowerCase();

    if (!email) {
      res.redirect(`${config.FRONTEND_URL}/login?error=no_email`);
      return;
    }

    let user =
      (
        await prisma.account.findUnique({
          where: {
            provider_providerAccountId: {
              provider: "google",
              providerAccountId: profile.id,
            },
          },
          include: { user: true },
        })
      )?.user ?? null;

    if (!user) {
      const existingByEmail = await prisma.user.findUnique({
        where: { email },
      });

      if (existingByEmail) {
        if (!emailEntry?.verified) {
          res.redirect(`${config.FRONTEND_URL}/login?error=email_not_verified`);
          return;
        }

        await prisma.account.create({
          data: {
            userId: existingByEmail.id,
            provider: "google",
            providerAccountId: profile.id,
          },
        });
        user = existingByEmail;
      } else {
        const username = await generateUsername(email);

        user = await prisma.user.create({
          data: {
            username,
            fullName: profile.displayName || null,
            email,
            avatarUrl: profile.photos?.[0]?.value ?? null,
            accounts: {
              create: {
                provider: "google",
                providerAccountId: profile.id,
              },
            },
          },
        });
      }
    }

    setRefreshCookie(res, await issueRefreshToken(user.id));

    void publish<AuthEventPayload>({
      topic: Topics.AUTH_EVENTS,
      key: user.id,
      payload: {
        type: "login",
        userId: user.id,
        email: user.email,
        occurredAt: new Date().toISOString(),
        ip: req.ip ?? null,
        userAgent: req.get("user-agent") ?? null,
      },
    }).catch((err) => console.error("[auth-events] publish failed", err));

    res.redirect(`${config.FRONTEND_URL}/library`);
  } catch (error) {
    console.error("Google auth error:", error);
    res.redirect(`${config.FRONTEND_URL}/login?error=server_error`);
  }
};
