// SPDX-License-Identifier: AGPL-3.0-or-later
// Print the CHANGELOG.md section of one version plus install instructions.
// Usage: node scripts/release-notes.mjs 1.0.0
import fs from "node:fs";

const version = process.argv[2];
if (!/^\d+\.\d+\.\d+$/.test(version ?? "")) {
  console.error("usage: release-notes.mjs <X.Y.Z>");
  process.exit(2);
}
const lines = fs.readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8").split("\n");
const start = lines.findIndex((line) => new RegExp(`^## ${version.replace(/\./g, "\\.")}(\\s|$)`).test(line));
if (start < 0) {
  console.error(`CHANGELOG.md has no "## ${version}" section`);
  process.exit(1);
}
let end = lines.findIndex((line, index) => index > start && /^## /.test(line));
if (end < 0) end = lines.length;
const section = lines.slice(start + 1, end).join("\n").trim();
console.log(`${section}

## Install

\`\`\`
openclaw plugins install npm-pack:./kleinclaw-server-${version}.tgz
\`\`\`

Check the download with the attached \`.sha256\` file. Source:
https://github.com/x3muha/kleinclaw-server/tree/v${version} (AGPL-3.0-or-later).`);
