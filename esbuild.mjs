import { build } from "esbuild";
import { readFile } from "node:fs/promises";

const notices = await Promise.all([
  "node_modules/@fullcalendar/core/LICENSE.md",
  "node_modules/ical.js/LICENSE",
  "node_modules/luxon/LICENSE.md",
  "node_modules/preact/LICENSE",
  "node_modules/timezones-ical-library/LICENSE",
  "node_modules/yaml/LICENSE",
].map(path => readFile(new URL(path, import.meta.url), "utf8")));

await build({
  entryPoints: ["src/main.ts"],
  outfile: "main.js",
  bundle: true,
  external: ["obsidian"],
  format: "cjs",
  platform: "browser",
  target: "es2020",
  minify: true,
  legalComments: "eof",
  footer: { js: `/* Third-party license notices\nical.js 2.2.1 source: https://www.npmjs.com/package/ical.js/v/2.2.1\n\n${notices.join("\n\n")}\n*/` },
});
