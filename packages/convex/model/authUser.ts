import { authKit, type AuthUser } from "../auth";

export async function requireAuthUser(
  ctx: Parameters<typeof authKit.getAuthUser>[0],
): Promise<AuthUser> {
  const user = await authKit.getAuthUser(ctx);
  if (!user) throw new Error("User not found or not authenticated");

  return user;
}
