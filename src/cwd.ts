import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";

export const isHomePath = (path: string): boolean => path === "~" || path.startsWith("~/");

/** `~` names the host's home, not the client's. */
export function hostPath(path: string): string {
  const expanded = isHomePath(path) ? `${homedir()}${path.slice(1)}` : path;
  if (!isAbsolute(expanded)) throw new Error(`no directory to resolve ${path} against`);
  return resolve(expanded);
}
