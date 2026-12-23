import type { NextFunction, Request, Response } from "express";
import { timingSafeEqual } from "crypto";
import { useApiKey } from "./db.js";

// /api: the website's server sends the one shared key
export const requireSharedKey = (apiKey: string) => (req: Request, res: Response, next: NextFunction): void => {
  if (!apiKey) return next(); // local dev
  const key = Buffer.from(String(req.headers["x-api-key"] ?? ""));
  const want = Buffer.from(apiKey);
  if (key.length === want.length && timingSafeEqual(key, want)) return next();
  res.status(401).json({ error: "unauthorized" });
};

// /v1: each customer's own key, rate limited per key
const V1_PER_MINUTE = 60;
// shortcut: in memory, so a restart resets every key's minute; move to SQLite if customers abuse restarts
const windows = new Map<string, { start: number; count: number }>();

// Per IP, before the key check, so guessing keys is throttled. Counts only failures.
// shortcut: in memory and single instance; use a shared store if scaled out
const badKeys = new Map<string, { start: number; count: number }>();
const BAD_KEYS_PER_MINUTE = 20;

export function requireCustomerKey(req: Request, res: Response, next: NextFunction): void {
  const ip = req.ip ?? "?", t = Date.now();
  let b = badKeys.get(ip);
  if (!b || t - b.start >= 60_000) {
    if (badKeys.size > 10_000) badKeys.clear(); // bound memory
    badKeys.set(ip, (b = { start: t, count: 0 }));
  }
  if (b.count >= BAD_KEYS_PER_MINUTE) {
    res.setHeader("Retry-After", String(Math.ceil((b.start + 60_000 - t) / 1000)));
    res.status(429).json({ error: "too many invalid keys" });
    return;
  }
  const bearer = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization ?? ""))?.[1];
  const key = bearer ?? String(req.headers["x-api-key"] ?? "");
  const hash = key ? useApiKey(key) : null;
  if (!hash) {
    b.count++;
    res.status(401).json({ error: "missing or invalid API key: send it as 'Authorization: Bearer <key>'" });
    return;
  }
  const now = Date.now();
  let w = windows.get(hash);
  if (!w || now - w.start >= 60_000) windows.set(hash, (w = { start: now, count: 0 }));
  if (++w.count > V1_PER_MINUTE) {
    res.setHeader("Retry-After", String(Math.ceil((w.start + 60_000 - now) / 1000)));
    res.status(429).json({ error: `rate limit: ${V1_PER_MINUTE} requests per minute` });
    return;
  }
  res.setHeader("X-RateLimit-Limit", String(V1_PER_MINUTE));
  res.setHeader("X-RateLimit-Remaining", String(V1_PER_MINUTE - w.count));
  next();
}
