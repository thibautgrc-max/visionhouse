import { createHash, timingSafeEqual } from "node:crypto";
export const EVENTS = Object.freeze(["view","click_shop","click_tiktok","click_whatnot"]);
export function validEvent(event) { return EVENTS.includes(event); }
export function tokenMatches(header, token) {
  if (typeof token !== "string" || token.length < 32 || typeof header !== "string") return false;
  const digest = value => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(header), digest("Bearer " + token));
}
export function allowedOrigin(origin, expected) {
  if (!origin || !expected) return false;
  try { const url = new URL(expected); return url.protocol === "https:" && url.origin === expected && origin === expected; }
  catch { return false; }
}
