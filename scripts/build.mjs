import { mkdir, copyFile, rm } from "node:fs/promises";
import { config } from "../qr-config.js";
import { destination } from "../qr-live.js";
// Explicit allowlist prevents serving backend sources, SQL, config or secrets.
const output = "dist";
await rm(output, { recursive: true, force: true });
await mkdir(output + "/assets", { recursive: true });
for (const file of [
  "index.html", "live-order.js", "live-order-model.js", "live-order-config.js", "live-order.css",
  "styles.css", "admin.html", "admin.js",
  "assets/logo.png", "assets/logo-mobile.webp"
]) await copyFile(file, output + "/" + file);
// Only local, existing brand assets; never expose contractual settings.
await copyFile("Mondial_Relay_France_idA8ymq_lt_0.svg", output + "/assets/mondial.svg");
await copyFile("Chronopost_idjZPOpPAO_0.svg", output + "/assets/chrono.svg");

// The unpublished QR draft is only included in local builds until links/domain are approved.
if (config.ready) {
  const origin = new URL(config.canonicalOrigin);
  if (origin.protocol !== "https:" || origin.origin !== config.canonicalOrigin ||
      !destination(config.tiktok, "tiktok") || !destination(config.whatnot, "whatnot") ||
      !destination(config.shop, "shop")) throw new Error("QR configuration incomplete");
}
if (config.ready || !process.env.VERCEL_ENV) {
  for (const file of ["live.html", "qr-live.css", "qr-live.js", "qr-config.js"])
    await copyFile(file, output + "/" + file);
}
