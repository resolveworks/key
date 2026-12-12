// Expose Key’s context files and installed record types without mounting node_modules.
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const dir = join(homedir(), ".key");
const recall = join(dir, "RECALL.md");
const host = join(dir, "HOST.md");

export const CONTEXT_MOUNTS = [
  [fileURLToPath(new URL("../context/RECALL.md", import.meta.url)), recall],
  [fileURLToPath(new URL("../context/HOST.md", import.meta.url)), host],
  [
    fileURLToPath(new URL("types.d.ts", import.meta.resolve("@earendil-works/pi-durable"))),
    join(dir, "pi-durable.d.ts"),
  ],
  [
    fileURLToPath(new URL("types.d.ts", import.meta.resolve("@earendil-works/pi-ai"))),
    join(dir, "pi-ai.d.ts"),
  ],
] as const;

export const RECALL = `Read ${recall} to trace conversation ancestry or recall what was discussed, decided, or tried.`;
export const HOST = `Read ${host} when you need to interact with the running Key host on the user's behalf.`;
