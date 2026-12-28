import type { TestConvex } from "convex-test";
import type { Id } from "../_generated/dataModel";
import { accountCipher, accountCipherForWrite } from "../model/accountKeys";
import type schema from "../schema";

type T = TestConvex<typeof schema>;

export const RETIRED_MOUNT_OPTIONS = {
  mountAwsS3Buckets: true,
  s3Endpoint: "https://s3.example.com",
};

/** Puts both options in the row, past the rules, as a deployment from before they went has it. */
export async function saveRetiredMountOptions(
  t: T,
  sandboxId: Id<"sandboxConfigs">,
): Promise<Record<string, unknown>> {
  const saved = {
    ...(await storedConfig(t, sandboxId)),
    options: { ...RETIRED_MOUNT_OPTIONS, region: "eu" },
  };
  await t.run(async (ctx): Promise<void> => {
    const row = (await ctx.db.get(sandboxId))!;
    const cipher = await accountCipherForWrite(ctx, row.accountId);
    const config = await cipher.encrypt(
      "sandboxConfigs:encryptedConfig",
      saved,
    );
    const source = await cipher.encrypt(
      "sandboxConfigs:encryptedSourceConfig",
      saved,
    );
    await ctx.db.patch(sandboxId, {
      encryptedConfig: config.ciphertext,
      encryptionIv: config.iv,
      encryptionTag: config.tag,
      encryptedSourceConfig: source.ciphertext,
      sourceEncryptionIv: source.iv,
      sourceEncryptionTag: source.tag,
    });
  });

  return saved;
}

export async function storedConfig(
  t: T,
  sandboxId: Id<"sandboxConfigs">,
): Promise<Record<string, unknown> | null> {
  return await t.run(async (ctx) => {
    const row = (await ctx.db.get(sandboxId))!;
    const cipher = await accountCipher(ctx, row.accountId);

    return await cipher.decrypt("sandboxConfigs:encryptedConfig", {
      ciphertext: row.encryptedConfig!,
      iv: row.encryptionIv!,
      tag: row.encryptionTag!,
    });
  });
}
