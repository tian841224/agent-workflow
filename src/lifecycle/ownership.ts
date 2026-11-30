import { normalizeRepoPath } from "../core.js";

export const covers = (scopes: string[], path: string): boolean => {
  const normalizedPath = normalizeRepoPath(path);
  return scopes.some((scope) => {
    const normalizedScope = normalizeRepoPath(scope);
    return normalizedPath === normalizedScope || normalizedPath.startsWith(normalizedScope.replace(/\/?$/, "/"));
  });
};
