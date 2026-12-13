import type { BetterAuthOptions } from "better-auth";
import type { AdapterFactory } from "better-auth/adapters";
import type { FunctionReturnType } from "convex/server";
import type { internal } from "../_generated/api";
import { cipherFromKeys } from "../model/accountKeys";
import type { SsoProviderRow } from "../model/ssoRules";

type SealedSecrets = (
  providerIds: string[],
) => Promise<FunctionReturnType<typeof internal.sso.settings.sealedSecrets>>;

// The plugin reads a connection through the adapter: its OIDC client secret is opened here only,
// from the row `sso/settings.ts` sealed, and never written back.
export function withClientSecrets(
  sealedSecrets: SealedSecrets,
  factory: AdapterFactory<BetterAuthOptions>,
): AdapterFactory<BetterAuthOptions> {
  return (options) => {
    const adapter = factory(options);

    return {
      ...adapter,
      findOne: async <T>(
        data: Parameters<typeof adapter.findOne>[0],
      ): Promise<T | null> => {
        const row = await adapter.findOne<T>(data);
        if (data.model !== "ssoProvider" || row === null) return row;
        const [opened] = await openSecrets(sealedSecrets, [
          row as SsoProviderRow,
        ]);

        return opened as T;
      },
      findMany: async <T>(
        data: Parameters<typeof adapter.findMany>[0],
      ): Promise<T[]> => {
        const rows = await adapter.findMany<T>(data);
        if (data.model !== "ssoProvider") return rows;

        return (await openSecrets(
          sealedSecrets,
          rows as SsoProviderRow[],
        )) as T[];
      },
    };
  };
}

async function openSecrets(
  sealedSecrets: SealedSecrets,
  rows: SsoProviderRow[],
): Promise<SsoProviderRow[]> {
  const providerIds = rows
    .filter((row) => row.oidcConfig)
    .map((row) => row.providerId);
  if (providerIds.length === 0) return rows;
  const sealed = await sealedSecrets(providerIds);
  const secrets = new Map<string, string>();
  for (const entry of sealed) {
    const opened = await cipherFromKeys(entry.accountId, entry.keys).decrypt(
      "ssoSecrets:encryptedSecret",
      entry.blob,
    );
    if (typeof opened?.clientSecret === "string") {
      secrets.set(entry.providerId, opened.clientSecret);
    }
  }

  return rows.map((row) => {
    const clientSecret = secrets.get(row.providerId);
    if (!row.oidcConfig || clientSecret === undefined) return row;
    const config: Record<string, unknown> = JSON.parse(row.oidcConfig);

    return {
      ...row,
      oidcConfig: JSON.stringify({ ...config, clientSecret: clientSecret }),
    };
  });
}
