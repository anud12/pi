import * as fs from "node:fs";
import * as path from "node:path";

/** The parent grants only this exact canonical task cwd to a delegated child. */
export const LOCAL_TRUST_ENV = "PI_SUBAGENT_LOCAL_APPROVED_CWD";

export interface LocalTrustContext {
  hasUI: boolean;
  ui: { confirm: (title: string, message: string) => Promise<boolean> };
}

export type LocalAuthorizer = (cwd: string, ctx: LocalTrustContext) => Promise<boolean>;

export function canonicalCwd(cwd: string): string {
  return fs.realpathSync(path.resolve(cwd));
}

export function localTrustKey(cwd: string): string {
  const root = canonicalCwd(cwd);
  const localDir = path.join(root, ".pi_local");
  let packagePath: string;
  try { packagePath = fs.realpathSync(localDir); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    packagePath = localDir;
  }
  return JSON.stringify([root, packagePath]);
}

/** In-memory approval belongs to this extension instance/session, not Pi project trust. */
export function createLocalTrust(): LocalAuthorizer {
  const approved = new Set<string>();
  const pending = new Map<string, Promise<boolean>>();
  const inherited = process.env[LOCAL_TRUST_ENV];
  return async (cwd, ctx) => {
    const root = canonicalCwd(cwd);
    // Authorize even if the package does not exist yet: it could appear between
    // this check and discovery, and must not gain implicit approval.
    const localDir = path.join(root, ".pi_local");
    // Include the physical package directory so retargeting a symlink cannot reuse approval.
    const key = localTrustKey(root);
    if (approved.has(key)) return true;
    if (inherited === key) {
      approved.add(key);
      return true;
    }
    if (!ctx.hasUI) return false;
    let request = pending.get(key);
    if (!request) {
      request = ctx.ui.confirm(
        "Allow project-local code?",
        `Loading ${localDir} executes repository-controlled TypeScript with your permissions. Approve it for this session?`,
      ).then((ok) => {
        if (ok) approved.add(key);
        return ok;
      }).finally(() => pending.delete(key));
      pending.set(key, request);
    }
    return request;
  };
}
