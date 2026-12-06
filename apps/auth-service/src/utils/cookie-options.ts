import type { Response } from "express";
import { config } from "../config/config";
import type { IssuedRefreshToken } from "../services/refresh-tokens";

const isProduction = config.NODE_ENV === "production";

export const REFRESH_COOKIE_OPTIONS = {
  httpOnly: true,
  secure: isProduction,
  sameSite: "strict" as const,
  maxAge: 7 * 24 * 60 * 60 * 1000,
};

/** Set the refresh cookie so it expires together with the token it carries. */
export const setRefreshCookie = (res: Response, refresh: IssuedRefreshToken) => {
  res.cookie("refreshToken", refresh.token, {
    ...REFRESH_COOKIE_OPTIONS,
    maxAge: Math.max(0, refresh.expiresAt.getTime() - Date.now()),
  });
};
