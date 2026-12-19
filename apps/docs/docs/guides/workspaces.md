# Workspaces

A workspace is a persistent folder of files. It lives on your deployment's file server, and each run mounts it into a sandbox as a normal folder. Everything the agent writes there survives the sandbox, including notes, generated files, `memory/` and staged skills. Agents, people and the API that use the same workspace share the same files, live.

A workspace alone stores files. The agent needs a [sandbox](sandboxes/index.md) to mount it with full read and write tools; without one it can only read.

```ts title="broods/index.ts"
import { defineAgent, defineSandbox, defineWorkspace } from "broods";

export const box = defineSandbox({ name: "box", provider: "sandbox" });

export const notes = defineWorkspace({ name: "notes" });

export const myAgent = defineAgent({
  name: "my-agent",
  sandboxes: [box],
  workspaces: [notes],
});
```

The first workspace is the default when a tool call leaves out the `workspace` argument.

## Which sandbox mounts a workspace

Each workspace entry resolves to an effective sandbox:

```ts
workspaces: [
  notes,                                   // inherit the agent's first sandbox
  { workspace: team, sandbox: lockedDown }, // pin its own sandbox
  { workspace: docs, sandbox: null },       // read-only, no compute
],
```

| Entry                | Effective sandbox                                               |
| -------------------- | --------------------------------------------------------------- |
| bare workspace       | the agent's first sandbox, or read-only when the agent has none |
| `sandbox: <sandbox>` | that sandbox, with its own `permissionMode`                     |
| `sandbox: null`      | none. Reads go straight to the file server, with no cold start  |

That lets one agent give different workspaces different sandboxes and approval rules, lets two agents reach one workspace through their own sandboxes, and makes a workspace read-only.

### Tools per workspace

| Effective sandbox | Tools                                                                                       |
| ----------------- | ------------------------------------------------------------------------------------------- |
| a sandbox         | `read`, `write`, `edit`, `glob`, `grep`, `bash`, `memory_save`, `memory_delete` (memory on) |
| none              | `read`, `glob` and `grep`, straight from the file server, which sees every write at once    |

### Mount path and subdirectory

An entry can set `path`, where its sandbox mounts it in place of the provider's workspace root, and `subdirectory`, a directory of the workspace the sandbox mounts as its root:

```ts
workspaces: [
  { workspace: repo, path: "/code" },
  { workspace: team, path: "/data/team", subdirectory: "projects/alpha" },
],
```

A path is absolute, with no whitespace, empty, `.` or `..` parts or trailing `/`. It is not `/`, may not be in a system directory (`/bin`, `/boot`, `/dev`, `/etc`, `/lib`, `/lib64`, `/opt`, `/proc`, `/run`, `/sbin`, `/sys`, `/usr`, `/var`) and may not overlap another entry's path. A `lambda` MicroVM mounts where its image does and refuses `path`. A `subdirectory` is enforced by the mount's token: the sandbox reaches nothing above it. Only a mounted sandbox can confine one, so an entry core reads for itself (`sandbox: null`, `worker`, `cloudflare`) refuses it, and the memory tools refuse such a workspace, since memory lives at the disk's root.

### Search

`grep` on a workspace with no mounted sandbox runs on the file server, next to the data, so a read-only workspace can be searched. The API does the same for any workspace: `POST /v1/workspaces/{workspaceId}/grep` (SDK `grepWorkspace`, MCP `workspace-files` action `grep`) takes a ripgrep regex, `directory`, `globs`, `types`, context lines and limits, and answers each match's path, line and text. A mounted workspace greps in its sandbox instead, which sees writes the mount has not shipped yet.

A workspace mounts on a `machine`, `sandbox`, `daytona`, `vercel`, `worker` or `lambda` sandbox. An `e2b`, `cloudflare` or `custom` sandbox cannot hold one yet: deploying an agent that puts a workspace there is refused, so give the workspace one of the six, or `sandbox: null`.

| Agent has                | Tools                                                              |
| ------------------------ | ------------------------------------------------------------------ |
| sandboxes, no workspace  | `bash`, a fresh machine each call unless the sandbox is persistent |
| sandboxes and workspaces | the workspace tools, plus `bash` on the other sandboxes by name    |
| neither                  | none                                                               |

The file tools list every workspace, so the model picks one with the `workspace` argument, and each call runs on that workspace's sandbox with its `permissionMode`. Writing to a read-only workspace returns "workspace is read-only", and `bash` there returns "no sandbox available for this command". Neither asks for approval.

### Own machine or borrowed

It matters whether the workspace's sandbox is the agent's own first sandbox:

| Setup                                           | What the agent gets                                                                                        |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `sandboxes: [a]`, workspace on `a` or inherited | Its own machine with the workspace mounted. On a persistent `a`, `bash` may write anywhere on the machine  |
| workspace on `b`, no `sandboxes`                | `b` only runs the workspace. `bash` writes outside the workspace are refused, except `/tmp` and `/var/tmp` |
| `sandboxes: [a]`, workspace on `b`              | Both. The workspace is scoped as above, and `a` stays reachable with `bash` `sandbox: "<name>"`            |

The refusal exists because the workspace is the only storage that outlives a sandbox. `sandboxes: [a, b]` with a workspace on `b` is rejected, since `b` would be reachable both with and without the mount.

### Shared live

Every mount of a workspace, the dashboard and the files API read and write the same files at once. Two agents working in one workspace, or an agent and a person, see each other's changes within seconds, with no sync step and no last-write-wins copy.

- An upload, rename or delete made while a sandbox has the workspace mounted shows up in the mount within seconds, and what the agent writes shows up in the dashboard the same way. If a mount does not share the files within 45 seconds, the change answers 503: retry it.
- `mv`, `sed -i` and `>>` work on workspace files.
- A folder made through the dashboard or the API takes the owner and mode of the folder it is made in, so the agent can add and remove files there too.
- A sandbox image needs the `byeol` binary and `fusermount3` on its `PATH`, and FUSE. On a `machine` that is your computer (Linux); see the [sandbox providers](sandboxes/providers.md) for the others.

## Partitioning

By default every run mounts the same folder. Partitioning gives each conversation, ticket or team its own folder under one workspace, so a GitHub issue cannot read another issue's files. It separates files, `memory/` and `TASKS.md`. The agent's prompt, tools, credentials and skills stay shared.

Turn it on with `partitioned: "conversation"` on the workspace and a `partition` on every connection the agent uses:

```ts
export const support = defineWorkspace({
  name: "support",
  partitioned: "conversation",
});

export const slack = defineSlackConnection({
  partition: { by: "shared" },
  botToken: env("SLACK_BOT_TOKEN"),
  signingSecret: env("SLACK_SIGNING_SECRET"),
});

export const github = defineGitHubConnection({
  partition: { by: "conversation", alias: "support" },
  webhookSecret: env("GITHUB_WEBHOOK_SECRET"),
  appId: env("GITHUB_APP_ID"),
  privateKey: env("GITHUB_PRIVATE_KEY"),
});
```

- `by: "shared"` mounts the workspace root. That run sees root files and every child folder.
- `by: "conversation"` mounts only a private child folder under `alias/`. It cannot see the root or its siblings.
- `alias` is the folder name under the root. It may contain letters, digits, dots, underscores and hyphens.

| Run                           | Agent sees          | Mounted folder                      |
| ----------------------------- | ------------------- | ----------------------------------- |
| Direct API or cron            | workspace `support` | root                                |
| Direct API with a user token  | workspace `support` | `users/<hash of the conversation>/` |
| Slack, any thread in `C456`   | workspace `support` | root                                |
| GitHub issue `owner/repo#123` | workspace `support` | `support/<hash of owner/repo#123>/` |
| GitHub issue `owner/repo#456` | workspace `support` | `support/<hash of owner/repo#456>/` |

A run that carries a [user token](../internals/security.md#end-user-tokens) always mounts its own conversation's folder under `users/`, whatever `partitioned` says, so one end user never sees another's files. Its subagents mount that user folder too, under their own agent folder when the workspace is `partitioned: "agent"`. A persistent agent sandbox gets one reservation per user conversation too, unless its `options.reservationKey` pins one to share.

A new child folder starts empty. Files at the root are not copied in. A [channel record](../channels/channel-records.md) can also set `partition` for one place.

`broods dev` checks the rules. A workspace with `partitioned: "conversation"` needs `partition` on every attached connection, and a connection with `partition` needs at least one partitioned workspace.

### Per agent

`partitioned: "agent"` splits the workspace by agent instead of by conversation. Every agent that attaches it gets its own folder under `agent/`, with its own sandbox and mount, so two agents on one workspace cannot read each other's files. It needs no `partition` on the connections, and every conversation of one agent shares that agent's folder.

```ts
export const scratch = defineWorkspace({
  name: "scratch",
  partitioned: "agent",
});
```

### When a child folder is deleted

| Channel                                                                                                     | End of conversation       | Folder deleted |
| ----------------------------------------------------------------------------------------------------------- | ------------------------- | -------------- |
| GitHub issue or pull request                                                                                | closed                    | yes            |
| Slack, Discord, Telegram, Pancake, Zalo, Linear, WhatsApp, Teams, Google Chat, Twilio, Messenger, Instagram | never, threads do not end | no             |

Only `conversation` folders are ever deleted, shortly after the close event. On chat channels they pile up one per thread, or use `shared` there. The dashboard Files view and the files API show the workspace root, not the child folders.

## Bring your own bucket

A workspace can keep its files in an S3 bucket you own, as plain objects your other tools can read. Sandboxes still mount it through the file server, which reaches your bucket with your credentials, so sharing works the same. Your bucket needs your credentials:

```ts
export const notes = defineWorkspace({
  name: "notes",
  storage: {
    provider: "s3",
    bucket: "acme-workspaces",
    region: "us-west-2",
    prefix: "agents/", // required, the files live under bucket/prefix/
    auth: {
      type: "assumeRole",
      roleArn: "arn:aws:iam::111122223333:role/broods-mount",
    },
  },
});
```

| `provider` | `auth.type`        | Credentials                                 | Use                                                                          |
| ---------- | ------------------ | ------------------------------------------- | ---------------------------------------------------------------------------- |
| `s3`       | `managed`, default | none                                        | the deployment's own disks                                                   |
| `s3`       | `assumeRole`       | your IAM role, assumed for each run         | an AWS `bucket`                                                              |
| `s3`       | `r2`               | your R2 API token, from env vars            | a Cloudflare R2 `bucket`                                                     |
| `s3`       | `keys`             | static access keys, from env vars           | AWS, MinIO, Wasabi, Backblaze B2, DigitalOcean Spaces, Tigris, GCS HMAC, ... |
| `gcs`      | `gcs`              | a service account JSON key, from an env var | a Google Cloud Storage `bucket` on its own API                               |
| `azure`    | `azure`            | the account key, or an app's client secret  | an Azure Blob container in storage `account`                                 |
| any        | `anonymous`        | none                                        | a public bucket, read-only                                                   |

A workspace with `bucket` is rejected unless:

- its `auth.type` is one its `provider` takes, and an `assumeRole` `roleArn` is a role outside the platform's AWS account.
- `bucket` is not one of the platform's own buckets.
- `endpoint`, if set, is a public `https` URL.

With `assumeRole`, the platform assumes your role and narrows the session to `bucket/prefix*`, and only the file server holds those credentials, renewed before they expire. Code in a sandbox never sees them, and a `deny-all` sandbox works, since it only dials the file server. No access keys are stored. Deleting the workspace leaves its files in your bucket. With `isolation`, each agent's, user's or conversation's folder under the prefix belongs to it alone: sandboxes mounting the shared workspace no longer see it, while the Files tab and the files API still list it at its path. A workspace's storage (bucket, prefix, endpoint, region, or your bucket instead of the managed one) cannot change after it is created: a change is refused with 409. Create a new workspace for new storage; files are not moved.

### Trusting Broods

Broods reaches every customer's role as the same AWS principal, so your role's trust policy must also require an external id that only your account's calls carry. Broods assigns that id to your account and sends it every time it assumes your role. You cannot set it yourself: a workspace whose `auth` sets `externalId` is rejected with a 400. Without this, another Broods account that learned your role ARN could mount your bucket (the [confused deputy problem](https://docs.aws.amazon.com/IAM/latest/UserGuide/confused-deputy.html)).

Read the id, the principal to trust and a ready-to-paste trust policy from the workspace's storage settings in the dashboard, `GET /v1/account/storage-trust`, or the SDK:

```ts
const { externalId, principalArn, trustPolicy } =
  await account.getStorageTrust();
```

Set the role's trust policy to it:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": { "AWS": "arn:aws:iam::<Broods account id>:root" },
      "Action": "sts:AssumeRole",
      "Condition": {
        "StringEquals": { "sts:ExternalId": "<your external id>" }
      }
    }
  ]
}
```

The id is the same for every workspace of the account and does not change.

:::warning Migrating an existing `assumeRole` workspace

Workspaces created before Broods assigned the id used the `externalId` you chose, or none. Do this once per account:

1. Read your id as above and put it in each role's trust policy, replacing any `sts:ExternalId` you set yourself.
2. Drop `externalId` from each workspace's `auth`: remove it from your `defineWorkspace` and deploy, send `"externalId": null` in a `PATCH /v1/workspaces/{workspaceId}`, or press **Remove** in the dashboard.

Until the trust policy names the new id, every use of that workspace's files fails. A workspace still storing `externalId` is rejected on its next save and its files cannot be browsed from the dashboard. R2 workspaces and the managed bucket are not affected.

:::

### Cloudflare R2

Create an R2 API token with Object Read & Write on the bucket, store its S3 keys as env vars, and point the workspace at your account's R2 endpoint:

```ts
import { defineWorkspace, env } from "broods";

export const files = defineWorkspace({
  name: "r2-files",
  storage: {
    provider: "s3",
    bucket: "agent-files",
    prefix: "broods/", // required
    endpoint: "https://<ACCOUNT_ID>.r2.cloudflarestorage.com",
    auth: {
      type: "r2",
      accessKeyId: env("R2_ACCESS_KEY_ID"),
      secretAccessKey: env("R2_SECRET_ACCESS_KEY"),
    },
  },
});
```

```sh
broods env set R2_ACCESS_KEY_ID
broods env set R2_SECRET_ACCESS_KEY
```

Over the API, write the keys as `"${R2_ACCESS_KEY_ID}"` references to account env vars set under `/v1/env`. A literal key is rejected, and so is any endpoint other than `https://<32-character account id>.r2.cloudflarestorage.com` (the `eu` and `fedramp` jurisdiction hosts work too). Leave `region` unset or `auto`. Only the two keys take `env()`. The config plane signs R2 [temporary credentials](https://developers.cloudflare.com/r2/api/s3/temporary-credentials/) that last one hour and only reach `bucket/prefix`, and hands them to the file server. The token's own keys never enter a sandbox. Revoking the token stops every credential minted from it. An env var the keys reference cannot be deleted while the workspace uses it.

### Static keys, GCS and Azure

Every key is an `env()` reference to an account env var, encrypted like every other one; the config never holds a key, and an env var a workspace's keys use cannot be deleted. Only the file server receives the keys, never a sandbox.

```ts
import { defineWorkspace, env } from "broods";

// Any S3-compatible store; leave endpoint out for AWS. GCS HMAC keys: https://storage.googleapis.com
export const minio = defineWorkspace({
  name: "minio-files",
  storage: {
    provider: "s3",
    bucket: "agent-files",
    prefix: "broods/",
    endpoint: "https://minio.example.com",
    auth: {
      type: "keys",
      accessKeyId: env("S3_ACCESS_KEY_ID"),
      secretAccessKey: env("S3_SECRET_ACCESS_KEY"),
    },
  },
});

export const gcs = defineWorkspace({
  name: "gcs-files",
  storage: {
    provider: "gcs",
    bucket: "agent-files",
    prefix: "broods/",
    auth: { type: "gcs", serviceAccountKey: env("GCS_SERVICE_ACCOUNT_KEY") },
  },
});

export const azure = defineWorkspace({
  name: "azure-files",
  storage: {
    provider: "azure",
    account: "acmefiles", // the storage account; bucket is the container
    bucket: "workspaces",
    prefix: "broods/",
    auth: { type: "azure", accountKey: env("AZURE_ACCOUNT_KEY") },
    // or { type: "azure", tenantId: "…", clientId: "…", clientSecret: env("AZURE_CLIENT_SECRET") }
  },
});
```

Static keys are used as given, so scope them to the bucket yourself. Leave `region` out and the file server asks the bucket for its region; a store that names none is signed for `us-east-1`. `region` is for `s3` only; `endpoint` on `azure` replaces `https://<account>.blob.core.windows.net`. Only `s3` keeps empty folders, as `folder/` objects.

### A public bucket

`auth: { type: "anonymous" }` reads a public bucket with no keys, on any provider. The workspace is read-only: a mount answers `EROFS` to every change, and the files API refuses writes with 403. The file server lists the bucket again every 5 minutes; `POST /v1/workspaces/{id}/relist` lists it now.

```ts
export const noaa = defineWorkspace({
  name: "noaa",
  storage: {
    provider: "s3",
    bucket: "noaa-ghcn-pds",
    region: "us-east-1",
    prefix: "csv/",
    auth: { type: "anonymous" },
  },
});
```

### What stays on one side

A file name that cannot be an object key (not UTF-8, a control character, a key over 1,024 bytes) stays on the disk and out of the bucket, and a bucket key the files cannot hold (below a key that is a file, an empty or `.` segment) stays in the bucket and off the disk. The workspace's status lists both, as `notMirrored` and `notImported`, with a reason each.

Changes made in the bucket by other tools arrive within 5 minutes, at the next listing. `POST /v1/workspaces/{id}/relist` (`broods workspace relist`, the SDK's `relistWorkspace`, MCP `workspace-files` `relist`) lists the bucket now and answers the workspace with its status.

These rules are checked when you save and again whenever the storage is used, so a workspace saved before a rule existed fails with the same error until you fix it.

## Files and sharing

The dashboard Files tab lists, previews, uploads, renames and deletes the same files the agent mounts, live. Selecting a file previews it below the tree, and Enter keeps it open as a tab so several files can be reviewed side by side. Uploads and previews are capped at 512 KiB per file; agents can write larger files through the mount, and those offer Download instead of a preview.

To hand a file to a person, mint a download link:

```bash
curl -X POST "$BROODS_BASE_URL/v1/workspaces/$WORKSPACE_ID/download-links" \
  -H "Authorization: Bearer $ACCOUNT_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"path": "documents/report.docx", "expiresInSeconds": 86400}'
```

It returns a short `downloadPath` such as `/v1/downloads/K3n8…`. Join it to the base URL. It lasts as long as you asked, 24 hours by default and 30 days at most, and anyone holding it can download that one file, of any size, with `Range` for a part of it. Add `"inline": true` to have the browser show the file instead of saving it; it is served sandboxed, so it runs no script. Deleting the workspace or the account revokes it.

`POST /v1/workspaces/{id}/upload-links` mints the other way round: a `/v1/uploads/…` path anyone holding it can `PUT` one file's bytes to, up to 64 MiB, until it expires. Mounted sandboxes see the file at once.

`GET /v1/workspaces/{id}/files?path=…` returns a link that expires in five minutes and serves up to 20 MiB, for machine fetches you make right away.

### Files API

`/v1/workspaces/{id}/file?path=…` reads and writes bytes directly, streamed, with the account key, a `broods login`, or a key or role allowed `workspaces:read` or `workspaces:write`:

| Method | What it does                                                                                                                      |
| ------ | --------------------------------------------------------------------------------------------------------------------------------- |
| `GET`  | The bytes; `Range` answers 206 with a part                                                                                        |
| `HEAD` | `Content-Length` and `ETag`, the file's version                                                                                   |
| `PUT`  | Replaces the file, up to 64 MiB a call. `mode`, `uid` and `gid` set what a mount's `stat` shows; `If-Match` refuses a stale write |
| `POST` | Appends to the end, creating the file. Appends never overwrite each other                                                         |

`GET /v1/workspaces/{id}/files` takes `prefix`, `delimiter=/` for one level, `limit` and `cursor` to page through a large workspace, and `DELETE` with `paths` deletes up to 2,000 in one call, one result per path.

| Interface | Files                                                                                                                                                                                               |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SDK       | `readWorkspaceFile`, `statWorkspaceFile`, `writeWorkspaceFile`, `appendWorkspaceFile`, `listWorkspaceFilesPage`, `deleteWorkspaceFiles`, `createWorkspaceDownloadLink`, `createWorkspaceUploadLink` |
| CLI       | `broods workspace ls`, `put`, `append`, `cat`, `link`, `upload-link`, `rm`                                                                                                                          |
| MCP       | the `workspace-files` tool of `broods mcp`                                                                                                                                                          |

### Status and usage

`GET /v1/workspaces/{id}` (`broods workspace get`, the SDK's `getWorkspace`, MCP `get-resource`) carries the disk now: its bytes and entries, how many mounts write it, whether every change is in the store, and for your own bucket how many changes it does not hold yet and which names stay on one side. A managed workspace whose files the deployment kept as plain objects before its file server shows `import`: the files show at once and copy in behind, with `state`, files and bytes copied, and files that cannot be copied. `GET /v1/usage?workspaceId={id}&range=30d` (`broods workspace usage`, `readWorkspaceUsage`, MCP `read-usage`) answers its size at each daily storage snapshot.

## Run a command on a workspace

`POST /v1/exec` runs one bash command on a sandbox made for that call, with workspaces mounted, then throws the sandbox away. Only what the command writes to a workspace lasts, and it is saved before the call answers, so the next call reads it at once. Calls run in parallel on the same workspace.

```bash
broods workspace exec notes -- 'wc -l docs/*.txt'
broods workspace exec --mount out=notes --mount ref=handbook:ro -- 'cp ref/policy.md out/'
```

| Interface | Workspace exec                                           |
| --------- | -------------------------------------------------------- |
| SDK       | `execWorkspace`, `execWorkspaces`, `execWorkspaceStream` |
| CLI       | `broods workspace exec`                                  |
| MCP       | the `workspace-files` tool's `exec` action               |

- One workspace is the working directory. Several each mount at their own path under it; all mount or none do.
- A read-only workspace (`:ro`, `readOnly`) answers `EROFS` to a write. Byeol refuses it, not the sandbox.
- Each workspace mounts on its own token, a read-only one refused writes by the file server. Any provider that holds workspaces mounts them, even with egress denied: the sandbox still reaches the file server. Cloudflare and e2b need allow-all.
- `--sandbox` (`sandbox`) picks the sandbox config that runs it, so its size, image and network apply. Without it, the deployment's default provider runs it with no network. `network` per call can only narrow what the config allows.
- The answer has `exitCode`, `stdout`, `stderr` and `timing` (`mountMs`, `commandMs`, `totalMs`); `--changes` (`listChanges`) adds the files the command created or changed, up to 200.
- A save that fails makes the exit code non-zero and says so in `stderr`.
- `env` sets variables for this command only, over the sandbox config's `envVars`.
- `stream: true` (SDK `execWorkspaceStream`) answers once the command starts: output streams as it comes, stdin stays open (`sendInput`, `closeStdin`), and `kill` stops it. Its sandbox lives as long as the command, and closing the stream stops both; the workspace writes are saved either way. The MCP tool has no stream.

## Mount a workspace anywhere

A mount token mounts one workspace on any Linux machine with `byeol` and FUSE, such as a laptop or a CI runner, the same way a sandbox mounts it. The deployment must allow it: on the managed service, or when its operator sets `BYEOL_PUBLIC_MOUNT_ADDRESS` on a self-hosted one. Otherwise the call answers 409.

```bash
broods workspace mount notes ./notes            # until Ctrl-C or the token expires
broods workspace mount notes ./notes --read-only --expires 2h
broods workspace token create notes --read-only --name ci
broods workspace token list notes
broods workspace token revoke notes <token-id>
```

| Interface | Mount tokens                                                                                |
| --------- | ------------------------------------------------------------------------------------------- |
| API       | `POST`, `GET /v1/workspaces/{id}/mount-tokens`, `DELETE …/mount-tokens/{tokenId}`           |
| SDK       | `createWorkspaceMountToken`, `listWorkspaceMountTokens`, `revokeWorkspaceMountToken`        |
| CLI       | `broods workspace token create`, `list`, `revoke`, and `broods workspace mount`             |
| MCP       | the `workspace-files` tool's `mount-token-create`, `mount-token-list`, `mount-token-revoke` |

- A token lives up to 24 hours, the default. It is shown once; Broods keeps only its session, so the list shows each token as active, expired or revoked.
- A read-only token mounts read-only: Byeol answers `EROFS` to a write.
- Revoking ends its mounts within seconds and refuses it from then on. `broods workspace mount` revokes its own token when the mount stops.
- `once` makes a token mount once: the first mount takes it, a second is refused.
- `allowedIps` sets where outside mounts of the workspace may dial from (IPs or CIDRs, empty allows any). It belongs to the workspace, so it holds every outside token alike; a self-hosted operator sets the default with `BYEOL_MOUNT_ALLOWED_IPS` on core. Sandbox mounts are never held to it: their provider picks their address.

### Read-only workspaces

`PUT /v1/workspaces/{id}/immutable` with `{"immutable": true}` (SDK `setWorkspaceImmutable`, MCP `workspace-files` action `immutable`) makes a workspace read-only for every writer: mounts answer `EROFS`, the files API 403. Reads, grep and checkpoints go on, and `false` lets writes in again. The workspace's status shows `immutable`.

## Checkpoints

A checkpoint keeps the workspace's files as they are, so you can see what changed since and put them back. Take one before you let agents loose on a big change.

```bash
broods workspace checkpoint create docs before-refactor
broods workspace checkpoint changes docs before-refactor
broods workspace checkpoint restore docs before-refactor --yes
broods workspace fork docs before-refactor docs-experiment
```

`changes` prints each file added (A), changed (M) or deleted (D) since the checkpoint. `restore` checkpoints the files as they are now, as `before-restore-<UTC time>-<random>`, in the same step, so a restore can be undone too. If a restore fails without a clear answer, the error says it may have happened and names that checkpoint. `fork` makes a new workspace with the same config whose files start as the checkpoint holds them; the two then change apart. Without a name it is `<workspace>-<checkpoint>`.

| Where     | How                                                                                                                                                                   |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Dashboard | The workspace's History tab: create, expand a checkpoint to see what changed, restore, fork, delete                                                                   |
| CLI       | `broods workspace checkpoint list\|create\|changes\|restore\|delete <workspace> [name]`, `broods workspace fork <workspace> <checkpoint> [name]`                      |
| SDK       | `listWorkspaceCheckpoints`, `createWorkspaceCheckpoint`, `listWorkspaceChanges`, `restoreWorkspaceCheckpoint`, `forkWorkspaceCheckpoint`, `deleteWorkspaceCheckpoint` |
| MCP       | the `workspace-checkpoint` tool of `broods mcp`                                                                                                                       |
| HTTP      | `/v1/workspaces/{id}/checkpoints`, see the [API reference](/api-reference)                                                                                            |

### From inside a run

Two workspace settings, both off by default, take checkpoints from the agent's side:

```ts
export const docs = defineWorkspace({
  name: "docs",
  checkpoints: { tool: true, eachTurn: true },
});
```

- `tool` gives the agent a `workspace_checkpoint` tool that checkpoints the workspace now, under a name it picks or `agent-<UTC time>-<random>`. Restoring stays outside the run.
- `eachTurn` checkpoints the workspace before each turn, as `turn-<UTC time>-<random>`, so every turn can be undone with a restore. A checkpoint that fails is logged and the turn goes on. Turn checkpoints are kept until you delete them.

A workspace in your own bucket refuses both (400).

Gotchas:

- A restore works while sandboxes have the workspace mounted: they send their writes first and see the restored files within about a second. The list shows how many write now (`writers`).
- A checkpoint holds the workspace's shared files only. With `isolation` set, each agent's or conversation's own folder is a disk of its own, and no checkpoint covers it. The Files tab and the files API still list those folders at their paths.
- `changes` compares to now, or with `--to <name>` (`to` in the API) to another checkpoint.
- A workspace in your own bucket has no checkpoints: its files are plain objects in that bucket, and every checkpoint call answers 409.
- A fork shares the stored data of the workspace it came from, so that workspace's files stay stored until its forks are deleted too. A fork made over the API or CLI belongs to the account, not to a project's canvas.

## Sources

A source pulls files from outside into one folder of the workspace, now and then on a schedule. The folder then mirrors the source: a file the source drops is deleted there, and the rest of the workspace is left alone.

```ts
await account.setEnvVar("HF_TOKEN", "hf_...");
await account.updateWorkspace(workspaceId, {
  config: {
    sources: [
      {
        name: "docs",
        kind: "http",
        url: "https://example.com/docs.tar.gz",
        folder: "docs",
      },
      {
        name: "app",
        kind: "github",
        repo: "acme/app",
        ref: "main",
        folder: "code",
        everyMinutes: 15,
      },
      {
        name: "weights",
        kind: "huggingface",
        repo: "acme/model",
        folder: "models/acme",
        token: "${HF_TOKEN}",
      },
    ],
  },
});
(await account.getWorkspace(workspaceId))?.sources; // [{ name: "docs", syncedAt, files: 42 }, ...]
```

| Kind          | Pulls                                                              | Skips the download when           |
| ------------- | ------------------------------------------------------------------ | --------------------------------- |
| `http`        | One file, or a `.tar` / `.tar.gz` archive unpacked into the folder | the URL answers the same ETag     |
| `github`      | A repo at `ref` (default branch), without its `.git`               | the ref points at the same commit |
| `huggingface` | A model, dataset or space (`repoType`) at `ref` (default `main`)   | the ref points at the same commit |

A config write syncs every source at once; after that each syncs every `everyMinutes` (default 60, 5 to 10,080). `broods workspace get` and `getWorkspace` show each source's last sync and its error, if any.

Gotchas:

- `token` is one `${NAME}` env reference: an account env var, or the stage's for a workspace a project deploys. Broods sends it as a bearer token to the source's own host only, never on a redirect to another host. A token written out is refused.
- URLs must be public https. A self-hosted deployment that sets `ALLOW_PRIVATE_STORAGE_ENDPOINTS` may also pull from its own network.
- At most 8 sources, each in its own folder (not the root, not inside another source's). A sync takes at most 10,000 files and 1 GiB, each file at most 64 MiB; past that it fails and the folder keeps what the last good sync left.
- Removing a source stops its syncs and leaves its folder as it was.
- An operator can point `github` at GitHub Enterprise with `GITHUB_API_URL` and `huggingface` at a mirror with `HF_ENDPOINT` (Convex env).
- S3, GCS, R2 and Azure buckets are not sources: a workspace in [your own bucket](#bring-your-own-bucket) reads and writes the bucket itself.

## Search

Set `config.search` and Broods indexes the workspace's folders, then follows every change within a few seconds: a write from a sandbox, a mount or the files API is found by its words almost at once.

```ts
await account.updateWorkspace(workspaceId, {
  config: { search: { folders: ["docs", "notes"], vectors: true } },
});
const { results, index } = await account.searchWorkspace(
  workspaceId,
  "refund policy",
);
// results: [{ path: "docs/billing.md", line: 41, text: "..." }], index.upToDate: true
```

`folders` defaults to `["/"]`, the whole workspace. `text` search (the default) matches words. With `vectors: true` each chunk is also embedded, and `mode: "vector"` finds text by meaning, words it never spells. Vectors need an embedding model the deployment's operator sets (`BROODS_EMBEDDING_URL` and `BROODS_EMBEDDING_MODEL`, any OpenAI-compatible `/embeddings` API); without one Broods never calls a model and only text search works.

| Where | How                                                                                                              |
| ----- | ---------------------------------------------------------------------------------------------------------------- |
| CLI   | `broods workspace search <workspace> <query> [--vector] [--folder <path>] [--limit <n>]`, printed as `path:line` |
| SDK   | `searchWorkspace(id, query, { mode, folder, limit })`; Python `search_workspace`                                 |
| MCP   | the `workspace-files` tool of `broods mcp`, action `search`                                                      |
| HTTP  | `GET /v1/workspaces/{id}/search?query=&mode=text\|vector&folder=&limit=`                                         |

Gotchas:

- Files up to 1 MiB of UTF-8 text are indexed, at most 10,000 per workspace; binary files are skipped. `index.error` says when the folders hold more.
- Each match is a chunk of about 1,500 characters with the line it starts at. A phrase split across two chunks is not found as one.
- With `isolation` set, only the shared files are indexed, not each agent's or conversation's own folder.
- Changing `search` walks the folders again. Turning `vectors` on embeds every indexed file once, which the operator's model bills.
- `index.upToDate` is false while the index catches up with the latest change.
- The index checks for changes every 2 seconds while the workspace changes, and slows down to once a minute while it stays quiet. A search that finds the index behind makes it catch up at once, so the next search sees the change. A workspace without `search` is never checked.

## Deleted workspaces

Deleting a workspace moves it to the trash for 7 days. It reads as not found and no sandbox mounts it, but its files are kept, and restoring it brings back the same workspace id, config and files, so agents that list it mount it again. After 7 days the workspace and its files are gone for good. Delete with purge to skip the trash.

| Where | How                                                                                                       |
| ----- | --------------------------------------------------------------------------------------------------------- |
| CLI   | `broods workspace trash`, `broods workspace undelete <id>`                                                |
| SDK   | `listDeletedWorkspaces`, `undeleteWorkspace`, `deleteWorkspace(id, { purge: true })`                      |
| MCP   | the `workspace-trash` tool of `broods mcp` (list, restore)                                                |
| HTTP  | `GET /v1/workspaces?deleted=1`, `POST /v1/workspaces/{id}/undelete`, `DELETE /v1/workspaces/{id}?purge=1` |

Gotchas:

- A restore answers 409 when a live workspace in the same stage took the name meanwhile: rename that one first.
- Mount tokens issued before the delete stay revoked after a restore. A sandbox mounts the restored workspace with a new one.
- A purge works on a workspace in the trash too. Files in your own bucket are never deleted: Broods forgets the disk, the objects stay yours.

## Freshness

Everyone sees the same files: the agent's mount, the dashboard, the API, `memory/MEMORY.md` loaded at the start of a turn and another sandbox all read one copy, and a write shows up everywhere within seconds. Details are in [Storage internals](../internals/storage.md).

See [Memory and sessions](memory-and-sessions.md) for what the agent stores in a workspace on its own.
