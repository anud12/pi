// Keep this identity helper in sync with ../local-api.ts.
export function agent(declaration) {
  return declaration;
}

export const __piLocalApi = true;

/**
 * Read the saved configuration values for an agent. Under the Pi loader
 * `@acriha/pi-local` is aliased to the extension, which provides the real
 * implementation; this standalone copy cannot locate the config file, so it
 * throws to surface misuse outside Pi.
 */
export function loadAgentConfig(name) {
  throw new Error("loadAgentConfig is only available when loaded through the Pi extension loader");
}

export default { agent, loadAgentConfig };
