import { mkdir, copyFile, rm } from "node:fs/promises";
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
