import { ClientError } from "./clientError";
import { stableJson } from "./objects";
import { normalizeSandboxConfig } from "./sandboxRules";
import { configObject, parseOr } from "./storedJson";

// Layouts are read back verbatim: never envVars or options, which hold credentials. A key
// the config tab edits belongs in this list, or its change is lost on the next load.
const DISPLAY_KEYS = [
  "image",
  "network",
  "permissionMode",
  "persistent",
  "provider",
  "snapshot",
] as const;

/**
 * The config a canvas save stores: the stored one with only what the card changed, `null` or a
 * missing key being a removal. A setting the card never shows goes only when the change makes the
 * rules refuse it, or as `options` when the provider they belong to changed.
 */
export function mergeCanvasSandboxConfig(
  stored: Record<string, unknown>,
  previous: Record<string, unknown>,
  sent: Record<string, unknown>,
): Record<string, unknown> {
  const next = { ...stored };
  for (const key of Object.keys({ ...previous, ...sent })) {
    if (stableJson(previous[key] ?? null) === stableJson(sent[key] ?? null)) {
      continue;
    }
    if (sent[key] == null) delete next[key];
    else next[key] = sent[key];
  }
  if (next.provider !== stored.provider && sent.options === undefined) {
    delete next.options;
  }

  const before = sandboxDisplayConfig(stored);
  const after = sandboxDisplayConfig(next);
  if (!isAllowed(after)) return next;
  for (const key of Object.keys(next)) {
    const setting = { [key]: next[key] };
    if (
      isAllowed({ ...before, ...setting }) &&
      !isAllowed({ ...after, ...setting })
    ) {
      delete next[key];
    }
  }

  return next;
}

export function sandboxDisplayConfig(value: unknown): Record<string, unknown> {
  const config = parseOr(configObject, value);
  if (!config) {
    return {};
  }

  const display: Record<string, unknown> = {};
  for (const key of DISPLAY_KEYS) {
    if (config[key] !== undefined) {
      display[key] = config[key];
    }
  }

  return display;
}

function isAllowed(config: Record<string, unknown>): boolean {
  try {
    normalizeSandboxConfig(config);

    return true;
  } catch (error) {
    if (error instanceof ClientError) return false;
    throw error;
  }
}
