/** Set by the gateway on every upstream request; the service token is refused with it. */
export const VIA_GATEWAY_HEADER = "x-broods-via-gateway";

/** Core removes the account's files, sandboxes and rows. False when it could not finish. */
export async function deleteAccountInCore(accountId: string): Promise<boolean> {
  const url = process.env.BROODS_ACCOUNT_MANAGE_URL?.replace(/\/+$/, "");
  const secret = process.env.ADMIN_ACCOUNT_SECRET;
  if (!url || !secret) {
    console.error(
      "Account cleanup skipped: BROODS_ACCOUNT_MANAGE_URL or ADMIN_ACCOUNT_SECRET is missing",
    );

    return false;
  }
  try {
    const response = await fetch(
      `${url}/v1/accounts/${encodeURIComponent(accountId)}`,
      {
        method: "DELETE",
        headers: { Authorization: `Bearer ${secret}` },
      },
    );
    if (response.ok) return true;
    const answer = await response.text();
    // A repeat finds the account gone. A bare 404 is a wrong address, not a deleted account.
    if (response.status === 404 && answer.includes('"account_not_found"')) {
      return true;
    }
    console.error(
      `Core cleanup failed for account ${accountId}: ${response.status} ${answer}`,
    );
  } catch (error) {
    console.error(`Core cleanup failed for account ${accountId}`, error);
  }

  return false;
}

export function serviceEnv(): { url: string; secret: string } {
  const url = process.env.BROODS_ACCOUNT_MANAGE_URL;
  const secret = process.env.SERVICE_AUTH_SECRET;
  if (!url || !secret) {
    throw new Error("BROODS_ACCOUNT_MANAGE_URL or SERVICE_AUTH_SECRET missing");
  }

  return { url: url.replace(/\/+$/, ""), secret: secret };
}

export function serviceHeaders(
  accountId: string,
  secret: string,
): Record<string, string> {
  return {
    Authorization: `Bearer ${secret}`,
    "X-Account-Id": accountId,
    "Content-Type": "application/json",
  };
}
