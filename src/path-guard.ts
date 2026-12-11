import { lstatSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";

// Returns the first symbolic link at `path` or any ancestor up to and including the outermost of `roots`
// that contains it, so a redirected managed directory never leads writes or deletion outside it.
// Ancestors above that root belong to the system or the user who chose it (macOS keeps temp under the
// `/var` link). A path inside no root is checked up to the filesystem root.
export function linkedWithin(path: string, roots: string[]): string | undefined {
  const key = (value: string): string => process.platform === "win32" ? value.toLowerCase() : value;
  const full = resolve(path);
  const top = roots.map((root) => resolve(root))
    .filter((root) => key(full) === key(root) || key(full).startsWith(key(root).endsWith(sep) ? key(root) : key(root) + sep))
    .sort((a, b) => a.length - b.length)[0];
  for (let current = full; ; current = dirname(current)) {
    if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) return current;
    if ((top !== undefined && key(current) === key(top)) || dirname(current) === current) return undefined;
  }
}
