// Expose the guide and the installed record definitions without mounting node_modules.
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const recallDir = join(homedir(), ".key-recall");
const guide = join(recallDir, "RECALL.md");

export const RECALL_MOUNTS = [
  [fileURLToPath(new URL("../recall/RECALL.md", import.meta.url)), guide],
  [
    fileURLToPath(new URL("types.d.ts", import.meta.resolve("@earendil-works/pi-durable"))),
    join(recallDir, "pi-durable.d.ts"),
  ],
  [
    fileURLToPath(new URL("types.d.ts", import.meta.resolve("@earendil-works/pi-ai"))),
    join(recallDir, "pi-ai.d.ts"),
  ],
] as const;

export const RECALL = `Read ${guide} to trace conversation ancestry or recall what was discussed, decided, or tried.`;
