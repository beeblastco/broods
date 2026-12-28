import { ClientError } from "./clientError";
import { stableJson } from "./objects";
import {
  DEFAULT_SANDBOX_PROVIDER,
  normalizeSandboxConfig,
} from "./sandboxRules";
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
 * rules refuse it, or with the provider it belongs to.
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
  next.provider ??= DEFAULT_SANDBOX_PROVIDER;
  if (next.provider !== stored.provider) {
    if (sent.options === undefined) delete next.options;
    // A custom endpoint is the user's own server: no stored secret goes there unseen.
    if (next.provider === "custom" && sent.envVars === undefined) {
      delete next.envVars;
    }
  }

  const before = allowedBase(stored);
  const after = allowedBase(next);
  if (!after) return next;
  for (const key of Object.keys(next)) {
    const setting = { [key]: next[key] };
    if (isAllowed({ ...after, ...setting })) continue;
    if (before && !isAllowed({ ...before, ...setting })) continue;
    const options = key === "options" ? allowedOptions(after, next[key]) : {};
    if (Object.keys(options).length > 0) next[key] = options;
    else delete next[key];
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

/** What the card shows, with the options when the provider needs them; unset when refused. */
function allowedBase(
  config: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const shown = sandboxDisplayConfig(config);

  return [shown, { ...shown, options: config.options }].find(isAllowed);
}

function allowedOptions(
  shown: Record<string, unknown>,
  options: unknown,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(parseOr(configObject, options, {})).filter(([key, value]) =>
      isAllowed({ ...shown, options: { [key]: value } }),
    ),
  );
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
