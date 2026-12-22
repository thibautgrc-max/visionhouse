import { mkdir, copyFile, rm } from "node:fs/promises";
// Explicit allowlist prevents serving backend sources, SQL, config or secrets.
const output = "dist";
await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
for (const file of ["index.html", "app.js", "styles.css", "admin.html", "admin.js"])
  await copyFile(file, output + "/" + file);

await mkdir(output + "/assets", { recursive: true });
await copyFile("assets/logo.png", output + "/assets/logo.png");
