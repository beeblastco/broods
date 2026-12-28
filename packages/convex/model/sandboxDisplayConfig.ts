import { DEFAULT_SANDBOX_PROVIDER } from "./sandboxRules";
import { configObject, parseOr } from "./storedJson";

// Layouts are read back verbatim: never envVars or options, which hold credentials. A key
// the config tab edits belongs in this list, or a canvas save cannot clear it.
const DISPLAY_KEYS = [
  "image",
  "network",
  "permissionMode",
  "persistent",
  "provider",
  "snapshot",
] as const;

/**
 * The config a canvas save stores: what the card sent, plus the stored settings it never shows.
 * Another provider has its own options and limits, so only the env vars move to it.
 */
export function mergeCanvasSandboxConfig(
  stored: Record<string, unknown>,
  sent: Record<string, unknown>,
): Record<string, unknown> {
  if (Object.keys(stored).length === 0) return sent;
  const { provider = DEFAULT_SANDBOX_PROVIDER } = stored;
  if ((sent.provider ?? DEFAULT_SANDBOX_PROVIDER) !== provider) {
    return stored.envVars === undefined
      ? sent
      : { envVars: stored.envVars, ...sent };
  }

  const kept = { ...stored };
  for (const key of DISPLAY_KEYS) delete kept[key];
  // Neither a platform image nor a reserved sandbox can have a fallback.
  if (sent.image !== undefined || sent.persistent === true) {
    delete kept.fallbackProvider;
  }

  return { ...kept, ...sent };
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
