# Git repos

Broods hosts git repos. Each repo lives on a disk of its own, and git reaches it over HTTPS with a repo token, never your login or account key. Agents and tools can also read a repo and commit to it without a clone.

```sh
broods repo create app
broods repo setup-git          # git signs in with your broods login from now on
git clone https://<your Broods host>/v1/git/<account id>/app.git
```

`broods repo list` prints each repo's remote URL. After `setup-git`, `clone`, `fetch` and `push` ask the CLI for a short-lived token for that one repo; nothing is written to `.git/config`.

## Repos

| Command                                      | What it does                                                         |
| -------------------------------------------- | -------------------------------------------------------------------- |
| `broods repo create <name>`                  | A new empty repo, default branch `main` (`--default-branch` to pick) |
| `broods repo list`, `get <repo>`             | Repos with their remote URLs                                         |
| `broods repo fork <repo> <name> [--ref <r>]` | A copy of every branch, tag and LFS object, ready at once            |
| `broods repo delete <repo> [--cascade]`      | Deletes the repo and its files now; `--cascade` deletes forks first  |

A name is 1 to 100 letters, digits, `.`, `_` or `-`, unique in the account. The SDK has the same calls (`createRepo`, `listRepos`, `forkRepo`, `deleteRepo`, ...), and so does the `repos` tool of `broods mcp`.

## Tokens

A repo token opens one repo for git and Git LFS. It reads (clone, fetch, LFS download) unless made with write, which also pushes. It lasts an hour unless you ask for up to 24 hours, and a revoke reaches git within 5 seconds.

```ts
import { BroodsAccountClient } from "broods/account";

const broods = new BroodsAccountClient();
const { token, remoteUrl } = await broods.createRepoToken("app", {
  write: true,
  ttlSeconds: 600,
});
```

git takes the token as the password with any username. To hand it to one command only, the way an agent's sandbox should, give it to the credential helper through the environment:

```sh
BROODS_GIT_TOKEN=$TOKEN git -c credential.helper='!broods repo credential' clone "$REMOTE_URL"
```

`broods repo token create|list|revoke` does the same from the CLI.

## Git LFS

Git LFS works with no setup: objects live on the repo's disk, and the repo token signs in to them too. A partial clone (`git clone --filter=blob:none`) works as well.

## Read and commit without a clone

```ts
await broods.repoTree("app", { path: "src" });
const file = await broods.readRepoFile("app", "README.md", { ref: "main" });
const { commits } = await broods.repoLog("app", { limit: 10 });
const diff = await broods.compareRepo("app", "main", "feature", {
  patch: true,
});

await broods.commitRepo("app", {
  branch: "main",
  message: "Update config",
  author: { name: "agent", email: "agent@example.com" },
  expectedHead: head,
  files: [
    { path: "config.json", content: "{}" },
    { path: "old.txt", delete: true },
  ],
});
```

A commit writes and deletes files in one step and moves the branch. Deletes apply first. A branch that does not exist starts from `baseRef`. With `expectedHead` it only lands if the branch is still there; otherwise it fails with `head_mismatch` and the head it found, so you can read again and retry. The client uses `fetch` only, so it runs in edge runtimes too. A refused call throws `BroodsGitError` with its `code`:

| Code                 | When                                               |
| -------------------- | -------------------------------------------------- |
| `head_mismatch`      | the branch moved past `expectedHead` (409)         |
| `has_forks`          | a delete of a repo with forks, without cascade     |
| `branch_not_found`   | the branch is missing and no `baseRef` was given   |
| `base_ref_not_found` | `baseRef` names nothing                            |
| `path_conflict`      | a file where a folder is, or a folder where a file |
| `path_not_found`     | a delete of a file that is not there               |
| `payload_too_large`  | over 10,000 files or 64 MiB in one commit          |

## Forks

A fork is a branch of the repo's disk: it is ready in about a second however big the repo is, and starts with everything the repo had at that moment, never half a push. It has its own id, remote URL, tokens and webhooks, and writes on either side stay there. A repo with forks is deleted only with `--cascade`, which deletes the forks first.

## Push webhooks

```sh
broods repo webhook add https://example.com/git-events --repo app
```

Every push and every commit through the API sends one `git.push` event to each webhook that watches the repo. Leave out `--repo` to watch every repo. The signing secret is shown once.

```json
{
  "type": "git.push",
  "timestamp": "2026-12-13T18:00:00.000Z",
  "accountId": "...",
  "eventId": "...",
  "payload": {
    "repoId": "...",
    "repoName": "app",
    "updates": [
      { "ref": "refs/heads/main", "before": "1f3c...", "after": "9a0b..." }
    ],
    "pushedAt": "2026-12-13T18:00:00.000Z"
  }
}
```

`before` is 40 zeros for a new ref and `after` is 40 zeros for a deleted one. The request carries `X-Webhook-Signature`, checked the same way as [lifecycle webhooks](webhooks.md), and `X-Broods-Event-Id` to drop a repeat. Delivery is at least once, in order per repo, retried with backoff for 24 hours. The URL must be public https.

## Limits

| Limit                | Value                                      |
| -------------------- | ------------------------------------------ |
| One push or LFS file | 2 GiB unless the operator sets another     |
| One API commit       | 10,000 files, 64 MiB                       |
| Live tokens per repo | 100                                        |
| Token lifetime       | 1 hour by default, up to 24 hours          |
| Webhooks per account | 20                                         |
| Repo storage         | counts against the account's storage limit |

On the local stack, a warm `ls-remote` takes about 140 ms at p50, a fetch about 145 ms and a one-commit push about 220 ms when nothing else runs, and about three times that while the whole test suite runs beside it; your deployment's network adds to that.
