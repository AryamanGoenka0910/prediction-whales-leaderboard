import type { NextFunction, Request, Response } from "express";
import { timingSafeEqual } from "crypto";

// /api: the website's server sends the one shared key
export const requireSharedKey = (apiKey: string) => (req: Request, res: Response, next: NextFunction): void => {
  if (!apiKey) return next(); // local dev
  const key = Buffer.from(String(req.headers["x-api-key"] ?? ""));
  const want = Buffer.from(apiKey);
  if (key.length === want.length && timingSafeEqual(key, want)) return next();
  res.status(401).json({ error: "unauthorized" });
};
