// Every request re-reads the files, so an edit patches the system prompt
// without a restart.
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { defineExtension, section } from "@earendil-works/pi-durable";
import { configDir } from "./config.ts";

/** First match wins: an override shadows the ordinary file in the same directory. */
const CANDIDATES = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"];

function isFile(path: string): boolean {
  return existsSync(path) && statSync(path).isFile();
}

/** Key-wide instructions first, then project files from least to most specific. */
function instructions(cwd: string | undefined): string | undefined {
  const global = join(configDir(), "AGENTS.md");
  const files: string[] = [];
  for (let dir = cwd; dir !== undefined; dir = dirname(dir)) {
    const path = CANDIDATES.map((name) => join(dir, name)).find(isFile);
    if (path !== undefined && path !== global) files.unshift(path);
    if (dirname(dir) === dir) break;
  }
  if (isFile(global)) files.unshift(global);
  if (files.length === 0) return undefined;
  return [
    "Instructions and guidelines:",
    ...files.map((path) => {
      const content = readFileSync(path, "utf8").replace(/^\uFEFF/, "");
      return `<project_instructions path="${path}">\n${content}\n</project_instructions>`;
    }),
  ].join("\n\n");
}

export const Agents = defineExtension({
  name: "agents",
  sections: [section("project_context", (input) => instructions(input.agent.cwd))],
});
