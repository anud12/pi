// Resolve peer packages relative to this extension, rather than relative to a
// project entry. Jiti may run this extension as CommonJS, where import.meta's
// resolve function is absent; createRequire is a portable fallback.
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

export async function createAliasResolver(specifier) {
  if (typeof import.meta.resolve === "function") {
    try {
      return fileURLToPath(import.meta.resolve(specifier));
    } catch { /* Try CommonJS resolution below. */ }
  }
  const base = typeof __filename === "string" ? pathToFileURL(__filename) : import.meta.url;
  return createRequire(base).resolve(specifier);
}
