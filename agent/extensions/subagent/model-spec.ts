const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

/** Parse the subagent-only :fast suffix while preserving Pi's thinking suffix. */
export function parseModelSpec(spec: string | undefined) {
 const fast = !!spec && /^openai\/[^:]+(?::(?:off|minimal|low|medium|high|xhigh|max))?:fast$/.test(spec);
 const model = fast ? spec!.slice(0, -":fast".length) : spec;
 const slash = model?.indexOf("/") ?? -1;
 const provider = slash >= 0 ? model!.slice(0, slash) : "";
 let reference = slash >= 0 ? model!.slice(slash + 1) : model ?? "";
 const colon = reference.lastIndexOf(":");
 const suffix = colon >= 0 ? reference.slice(colon + 1) : "";
 const thinking = THINKING_LEVELS.has(suffix) ? suffix : undefined;
 if (thinking) reference = reference.slice(0, colon);
 return { model, provider, reference, thinking, fast };
}
