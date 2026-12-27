import { configObject, parseOr } from "./storedJson";

/** The code hook ids an agent config lists. */
export function hookRefIds(config: { hooks?: unknown }): string[] {
  const code = parseOr(configObject, config.hooks)?.code;

  return Array.isArray(code)
    ? code.flatMap((entry): string[] => {
        const hookId = parseOr(configObject, entry)?.hookId;

        return typeof hookId === "string" ? [hookId] : [];
      })
    : [];
}

/** The same config with each listed hook id replaced by its entry in `ids`, when it has one. */
export function remapHookRefs<T extends { hooks?: unknown }>(
  config: T,
  ids: Record<string, string>,
): T {
  const hooks = parseOr(configObject, config.hooks);
  if (!hooks || !Array.isArray(hooks.code)) return config;

  return {
    ...config,
    hooks: {
      ...hooks,
      code: hooks.code.map((entry: unknown): unknown => {
        const hook = parseOr(configObject, entry);
        if (!hook || typeof hook.hookId !== "string") return entry;

        return { ...hook, hookId: ids[hook.hookId] ?? hook.hookId };
      }),
    },
  };
}
