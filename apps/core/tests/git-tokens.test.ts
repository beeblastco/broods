import { afterAll, expect, it, mock } from "bun:test";

const SECRET = "stage-secret";
const previousSecret = process.env.STAGE_TICKET_SECRET;
process.env.STAGE_TICKET_SECRET = SECRET;

const sessions: Record<string, { repoId: string; write: boolean } | null> = {
  "gt-live": { repoId: "repo_a", write: true },
  "gt-read": { repoId: "repo_a", write: false },
};
await mock.module("../src/shared/convex/client.ts", () => ({
  adminMutation: async (): Promise<null> => null,
  adminQuery: async (
    _ref: unknown,
    args: { sub: string },
  ): Promise<{ repoId: string; write: boolean } | null> =>
    sessions[args.sub] ?? null,
  internal: { git: { repos: { tokenSession: "tokenSession" } } },
}));

const { mintGitToken, openGitToken } = await import("../src/git/tokens.ts");
const { refUpdates } = await import("../src/git/protocol.ts");

afterAll((): void => {
  if (previousSecret === undefined) delete process.env.STAGE_TICKET_SECRET;
  else process.env.STAGE_TICKET_SECRET = previousSecret;
});

const NOW = 1_800_000_000_000;
const EXP = NOW / 1000 + 60;

it("opens a live token for its own repo, and the session can only narrow it", async (): Promise<void> => {
  const token = mintGitToken({
    sub: "gt-live",
    repoId: "repo_a",
    write: true,
    exp: EXP,
  });
  expect(await openGitToken(token, NOW)).toEqual({
    sub: "gt-live",
    repoId: "repo_a",
    write: true,
    exp: EXP,
  });
  const narrowed = mintGitToken({
    sub: "gt-read",
    repoId: "repo_a",
    write: true,
    exp: EXP,
  });
  expect((await openGitToken(narrowed, NOW))?.write).toBe(false);
});

it("refuses a tampered, expired, revoked or other repo's token", async (): Promise<void> => {
  const token = mintGitToken({
    sub: "gt-live",
    repoId: "repo_a",
    write: false,
    exp: EXP,
  });
  const [payload, signature] = token.slice("bgt_".length).split(".");
  const forged = Buffer.from(
    JSON.stringify({ sub: "gt-live", repoId: "repo_a", write: true, exp: EXP }),
  ).toString("base64url");
  expect(await openGitToken(`bgt_${forged}.${signature}`, NOW)).toBeNull();
  expect(await openGitToken(`bgt_${payload}.${signature}x`, NOW)).toBeNull();
  expect(await openGitToken(token, (EXP + 1) * 1000)).toBeNull();
  expect(
    await openGitToken(
      mintGitToken({
        sub: "gt-gone",
        repoId: "repo_a",
        write: false,
        exp: EXP,
      }),
      NOW,
    ),
  ).toBeNull();
  expect(
    await openGitToken(
      mintGitToken({
        sub: "gt-live",
        repoId: "repo_b",
        write: false,
        exp: EXP,
      }),
      NOW,
    ),
  ).toBeNull();
  expect(await openGitToken("bask_not_a_git_token", NOW)).toBeNull();
});

it("names created, moved and deleted refs with zeros for the missing side", (): void => {
  const zero = "0".repeat(40);
  expect(
    refUpdates(
      new Map([
        ["refs/heads/main", "a".repeat(40)],
        ["refs/heads/old", "b".repeat(40)],
        ["refs/tags/v1", "c".repeat(40)],
      ]),
      new Map([
        ["refs/heads/main", "d".repeat(40)],
        ["refs/heads/new", "e".repeat(40)],
        ["refs/tags/v1", "c".repeat(40)],
      ]),
    ),
  ).toEqual([
    { ref: "refs/heads/main", before: "a".repeat(40), after: "d".repeat(40) },
    { ref: "refs/heads/new", before: zero, after: "e".repeat(40) },
    { ref: "refs/heads/old", before: "b".repeat(40), after: zero },
  ]);
});
