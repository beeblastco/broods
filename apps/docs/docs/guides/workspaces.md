---
title: Persistent workspaces and shared agent files
description: Mount persistent object-storage workspaces into AI agent sandboxes, partition files per user, share folders across agents or bring your own S3 bucket.
sidebar_label: Workspaces
---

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
| none              | `read` and `glob`, straight from the file server, which sees every write at once            |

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
- `mv`, `sed -i` and `>>` work on workspace files. A file a program opened for append cannot be mapped as shared memory (`mmap` with `MAP_SHARED`); one opened to read and write can.
- A folder made through the dashboard or the API takes the owner and mode of the folder it is made in, so the agent can add and remove files there too.
- A sandbox image needs the `file-system` binary and `fusermount3` on its `PATH`, and FUSE. On a `machine` that is your computer (Linux); see the [sandbox providers](sandboxes/providers.md) for the others.

## Partitioning

By default every run mounts the same folder. Partitioning gives each conversation, ticket or team its own folder under one workspace, so a GitHub issue cannot read another issue's files. It separates files, `memory/` and `TASKS.md`. The agent's prompt, tools, credentials and skills stay shared.

:::warning
No partitioning, per conversation, user or agent, separates files on a [`machine` sandbox](sandboxes/machine.md#limits). Every run there is the same user of that computer, so `bash` can read each folder that is mounted on it. Use another provider when they must not read each other's files.
:::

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

- `by: "shared"` mounts the workspace root. That run sees the shared files only: every child folder is a disk of its own, which the root mount does not show.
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

`partitioned: "agent"` splits the workspace by agent instead of by conversation. Every agent that attaches it gets its own folder under `agent/`, with its own sandbox and mount, so two agents on one workspace cannot read each other's files, except on a `machine` sandbox. It needs no `partition` on the connections, and every conversation of one agent shares that agent's folder. The folder comes with the agent's first run. Until then, a file someone makes at that path on a mount of the shared files is listed there as if the agent had made it. It gives no access to the agent's real folder.

```ts
export const scratch = defineWorkspace({
  name: "scratch",
  partitioned: "agent",
});
```

### When a child folder is deleted

| Channel                                                                                                                    | End of conversation       | Folder deleted |
| -------------------------------------------------------------------------------------------------------------------------- | ------------------------- | -------------- |
| GitHub issue or pull request                                                                                               | closed                    | yes            |
| Slack, Discord, Telegram, Pancake, Zalo, Linear, Notion, Gmail, WhatsApp, Teams, Google Chat, Twilio, Messenger, Instagram | never, threads do not end | no             |

Only `conversation` folders are ever deleted, shortly after the close event. On chat channels they pile up one per thread, or use `shared` there. The folder is deleted for good, with its checkpoints, and a reopened conversation starts with an empty one. A folder that a new message is already using again is kept, also when GitHub delivers the close late: a message more than a minute after the close counts as new. The dashboard Files view and the files API show the shared files and each child folder that exists, at the path it has under the root.

## Several runs writing at once

Nothing locks a shared folder. When two runs save the same file at the same time, the last save wins: it replaces the whole file, the other change is lost, and usually neither run gets an error. This can happen between any runs that mount the same folder: two agents on one workspace, two conversations of one agent, parallel subagents or cron jobs. An upload from the dashboard or the API replaces a file the same way. Turns of one conversation run one at a time.

- `write` replaces the whole file, so it also undoes changes made since the agent last read it.
- `edit` reads the file again first. It fails when the text it should replace is gone, or when another run changed the file before the edit was saved, so nothing is lost. Prefer it for shared files.
- `memory_save` and `memory_delete` rewrite `memory/MEMORY.md`. When another run changed it first, they read it again and retry, so no line is lost.

| When                                         | Do this                                                                                                                          |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Agents do not need each other's files        | Give each its own workspace, or set [`partitioned: "agent"`](#per-agent). Conversations of one agent still share its folder      |
| Conversations do not need each other's files | Use [`partitioned: "conversation"`](#partitioning). API runs without a user token and cron jobs still share the root             |
| One agent writes and the others read         | Attach the workspace to the readers with `sandbox: null`                                                                         |
| Several runs must write to one folder        | Tell each in its instructions to write its own file, such as `reports/<topic>.md`, and let one agent combine them afterwards     |
| A file must be created only once             | Tell the agent to call `write` with `createOnly: true`, which fails when the file exists. It does not work on a `worker` sandbox |

## When a save counts

The `write` and `edit` tools, an upload over the API and any program that calls `fsync` (git and SQLite do) wait until their save counts. By default that is once it is in the deployment's bucket, so the loss of the file server and its disk takes nothing that was answered. A program that never asks, such as `echo x > file`, is not told either way.

`saves: "fast"` answers once the save is on the file server's own disk, and the bucket gets it right after. Losing that disk then loses the last saves:

```ts
export const scratch = defineWorkspace({
  name: "scratch",
  storage: { provider: "s3", saves: "fast" }, // default: "safe"
});
```

A safe save costs one PUT and one GET in the bucket, about $5 per million at the prices of AWS S3; saves that wait at the same time share them. How long it takes depends on how far the bucket is:

| Median time                                  | safe, bucket beside it | fast, bucket beside it | safe, bucket 44 ms away | fast, bucket 44 ms away |
| -------------------------------------------- | ---------------------- | ---------------------- | ----------------------- | ----------------------- |
| One `fsync` in a sandbox, or one 2 KB upload | 8 ms                   | 2 ms                   | 108 ms                  | 1 ms                    |
| The `write` tool                             | 37 ms                  | 23 ms                  | 235 ms                  | 23 ms                   |
| The `edit` tool                              | 68 ms                  | 50 ms                  | 367 ms                  | 50 ms                   |
| `git clone`, 2,593 files                     | 0.9 s                  | 0.8 s                  | 1.2 s                   | 0.9 s                   |
| `npm ci`, npm cache already full             | 2.1 s                  | 2.4 s                  | 1.9 s                   | 2.1 s                   |
| SQLite, 100 commits                          | 3.5 s                  | 0.8 s                  | 52 s                    | 0.6 s                   |
| SQLite in WAL mode, 100 commits              | 1.4 s                  | 0.4 s                  | 19 s                    | 0.4 s                   |

Measured on 2026-12-26 on one 4-core machine with MinIO, the 44 ms added by a proxy, both ways in turns (5 rounds beside it, 3 rounds away). Against S3 in Ireland from the Netherlands one save took 94 ms. `write`, `edit` and a SQLite commit each wait for several saves. Work that writes many files and waits for few of them, such as an install, costs about the same both ways. A database that commits often is what `fast` is for, or put many changes in one transaction.

On a slow line a safe save can take minutes. When the bucket takes nothing at all for 30 seconds, `fsync` fails with an I/O error and the API answers 503 `service_unavailable`; it answers the same after 4 minutes without a word from the file server. The change may still arrive, as the file server goes on sending what it has, so look at the file before you send it again.

Change it at any time, in code, over the API or in the workspace's settings in the dashboard: the files stay as they are, and going back to `safe` also puts everything saved before in the bucket. Private folders of a `partitioned` workspace, forks and files imported from the old storage follow the workspace.

A workspace in [your own bucket](#bring-your-own-bucket) has only the fast way: a save is answered from the file server's disk and your bucket gets it after that. `saves: "safe"` is refused there with 400. `GET /v1/workspaces/{id}` tells whether every change has reached the bucket.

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

With `assumeRole`, the platform assumes your role and narrows the session to `bucket/prefix*`, and only the file server holds those credentials, renewed before they expire. Code in a sandbox never sees them: a sandbox only dials the file server, whatever the workspace's storage. With a `deny-all` or `restricted` network that works on `sandbox` and `worker`, and on `daytona` and `vercel` Broods adds the file server to what the sandbox may reach. On `lambda` it works where the deployment has [a closed network to the file server](../internals/operations.md#a-closed-lambda-network). Elsewhere a `lambda` sandbox needs `network: { mode: "allow-all" }` to use a workspace: on a closed network the first command fails after about 30 seconds and the error names the network. No access keys are stored. Deleting the workspace leaves its files in your bucket. With `isolation`, each agent's, user's or conversation's folder under the prefix belongs to it alone: sandboxes mounting the shared workspace no longer see it, while the Files tab and the files API still list it at its path. A workspace's storage (bucket, prefix, endpoint, region, or your bucket instead of the managed one) cannot change after it is created: a change is refused with 409. Create a new workspace for new storage; files are not moved.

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

### When another tool changes the same file

A change made in the bucket and one made in the workspace at about the same time can cost you one of the two. Before it writes, the file server asks the store to check that the object is still the one it saw, and not every store can: AWS S3 and Azure check every write, R2 all but deletes, Google Cloud Storage all but files over 64 MiB, which go up in parts, and other S3-compatible stores such as MinIO none, nor Google Cloud Storage when you connect it as `s3`. Turn on versioning in the bucket to keep both.

### What stays on one side

A file name that cannot be an object key (not UTF-8, a control character, a key over 1,024 bytes) stays on the disk and out of the bucket, and a bucket key the files cannot hold (below a key that is a file, an empty or `.` segment) stays in the bucket and off the disk. The workspace's status lists both, as `notMirrored` and `notImported`, with a reason each.

A mode that another tool stored with an object is ignored, so its script arrives without the executable bit. Start it with its interpreter (`sh run.sh`), or run `chmod +x run.sh` once: later sandboxes keep the bit, also when the other tool writes the script again. A sandbox whose user is not root may not change that file, so replace it there: `cp run.sh new.sh && chmod +x new.sh && mv new.sh run.sh`.

Changes made in the bucket by other tools arrive within 5 minutes, at the next listing. `POST /v1/workspaces/{id}/relist` (`broods workspace relist`, the SDK's `relistWorkspace`, MCP `workspace-file` `relist`) lists the bucket now and answers the workspace with its status.

These rules are checked when you save and again whenever the storage is used, so a workspace saved before a rule existed fails with the same error until you fix it.

## Files and sharing

The dashboard Files tab lists, previews, uploads, renames and deletes the same files the agent mounts, live. Selecting a file previews it below the tree, and Enter keeps it open as a tab so several files can be reviewed side by side. Uploads and previews are capped at 512 KiB per file; agents can write larger files through the mount, and those offer Download instead of a preview.

A rename never overwrites: when the new name is taken, it is refused and nothing moves. A folder does not merge into a folder that has files; move its files one by one instead. An `mv` in a sandbox replaces a file, as on any Linux machine.

To hand a file to a person, mint a download link:

```bash
curl -X POST "$BROODS_BASE_URL/v1/workspaces/$WORKSPACE_ID/download-links" \
  -H "Authorization: Bearer $ACCOUNT_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"path": "documents/report.docx", "expiresInSeconds": 86400}'
```

It returns a short `downloadPath` such as `/v1/downloads/K3n8…`. Join it to the base URL. It lasts as long as you asked, 24 hours by default and 30 days at most, and anyone holding it can download that one file, of any size, with `Range` for a part of it. Add `"inline": true` to have the browser show the file instead of saving it; images, audio and PDFs show, and text, code, HTML and SVG show as plain text; it is served sandboxed, so it runs no script. Deleting the workspace or the account revokes it.

`POST /v1/workspaces/{id}/upload-links` mints the other way round: a `/v1/uploads/…` path anyone holding it can `PUT` one file's bytes to, up to 64 MiB, until it expires. Mounted sandboxes see the file at once.

`GET /v1/workspaces/{id}/files?path=…` returns such a `downloadPath` that expires in five minutes, for machine fetches you make right away.

### Files API

`/v1/workspaces/{id}/file?path=…` reads and writes bytes directly, streamed, with the account key, a `broods login`, or a key or role allowed `workspaces:read` or `workspaces:write`:

| Method | What it does                                                                                                                      |
| ------ | --------------------------------------------------------------------------------------------------------------------------------- |
| `GET`  | The bytes; `Range` answers 206 with a part                                                                                        |
| `HEAD` | `Content-Length` and `ETag`, the file's version                                                                                   |
| `PUT`  | Replaces the file, up to 64 MiB a call. `mode`, `uid` and `gid` set what a mount's `stat` shows; `If-Match` refuses a stale write |
| `POST` | Appends to the end, creating the file. Appends never overwrite each other                                                         |

A file `PUT`, `POST` or an upload link makes is writable by every sandbox user (mode 0666) unless you send a `mode`, and a file that exists keeps its mode. A write into an isolated agent's or user's folder (`agent/fs-…`) that does not exist yet answers 404: its first run makes it.

A role or scoped key with only `workspaces:write` puts files in and makes upload links, but gets nothing that reads: a download link, a fork and a mount token need `workspaces:read` as well. One that had only write and made those until now must be given read.

A write, an append or an upload link's `PUT` that names an old version in `If-Match` answers 409, and so does one past the workspace's storage limit, with "The workspace is full": what was there stays, and deleting files makes room. On a `GET`, a `HEAD` or a download link an old version answers 412. `If-None-Match` on a write answers 400 and writes nothing: there is no write that only makes a new file.

`GET /v1/workspaces/{id}/files` takes `prefix`, `delimiter=/` for one level, `limit` and `cursor` to page through a large workspace, and `DELETE` with `paths` deletes up to 2,000 in one call, one result per path.

| Interface | Files                                                                                                                                                                                               |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SDK       | `readWorkspaceFile`, `statWorkspaceFile`, `writeWorkspaceFile`, `appendWorkspaceFile`, `listWorkspaceFilesPage`, `deleteWorkspaceFiles`, `createWorkspaceDownloadLink`, `createWorkspaceUploadLink` |
| CLI       | `broods workspace ls`, `put`, `append`, `cat`, `link`, `upload-link`, `rm`                                                                                                                          |
| MCP       | the `workspace-file` tool of `broods mcp`                                                                                                                                                           |

### Status

`GET /v1/workspaces/{id}` (`broods workspace get`, the SDK's `getWorkspace`, MCP `get-resource`) carries the disk now: its bytes and entries, how many mounts write it, whether every change is in the store, and for your own bucket how many changes it does not hold yet and which names stay on one side. A managed workspace whose files the deployment kept as plain objects before its file server shows `import`: the files show at once and copy in behind, with `state`, files and bytes copied, and files that cannot be copied.

## Mount a workspace anywhere

A mount token mounts one workspace on any Linux machine with `file-system` and FUSE, such as a laptop or a CI runner, the same way a sandbox mounts it. The deployment must allow it: on the managed service, or when its operator sets `FILE_SYSTEM_PUBLIC_MOUNT_ADDRESS` on a self-hosted one. Otherwise the call answers 409.

```bash
broods workspace mount notes ./notes            # until Ctrl-C or the token expires
broods workspace mount notes ./notes --read-only --expires 2h
broods workspace token create notes --read-only --name ci
broods workspace token list notes
broods workspace token revoke notes <token-id>
```

| Interface | Mount tokens                                                                               |
| --------- | ------------------------------------------------------------------------------------------ |
| API       | `POST`, `GET /v1/workspaces/{id}/mount-tokens`, `DELETE …/mount-tokens/{tokenId}`          |
| SDK       | `createWorkspaceMountToken`, `listWorkspaceMountTokens`, `revokeWorkspaceMountToken`       |
| CLI       | `broods workspace token create`, `list`, `revoke`, and `broods workspace mount`            |
| MCP       | the `workspace-file` tool's `mount-token-create`, `mount-token-list`, `mount-token-revoke` |

- A token lives up to 24 hours, the default. It is shown once; Broods keeps only its session, so the list shows each token as active, expired or revoked.
- A token outlives the login or role that made it: removing that person, role or key does not end it. It works until it expires, you revoke it, or the workspace is deleted.
- A role or scoped key needs `workspaces:read` to mint a read-only token, and `workspaces:write` too for one that writes. To revoke one it needs `workspaces:write`.
- A read-only token mounts read-only: the file server answers `EROFS` to a write.
- Revoking refuses the token from then on. Within seconds its mounts take no write and open no folder they had not listed, but they stay up: what that computer has already read, and files in folders it had listed, can stay readable there until it is unmounted. A CLI login lent to an agent can list tokens but not make or revoke one. `broods workspace mount` revokes its own token when the mount stops.
- `broods workspace mount` makes the folder when it is not there, and takes it away again once the mount ended. It refuses a folder with files in it: the mount would hide them, and they are not in the workspace. A folder you made yourself stays, so stop what writes there before the mount ends.

## Checkpoints

A checkpoint keeps the workspace's files as they are, so you can see what changed since and put them back. Take one before you let agents loose on a big change.

```bash
broods workspace checkpoint create docs before-refactor
broods workspace checkpoint changes docs before-refactor
broods workspace checkpoint restore docs before-refactor --yes
broods workspace fork docs before-refactor docs-experiment
```

`changes` prints each file added (A), changed (M), deleted (D) or renamed (R, old path first) since the checkpoint. `restore` checkpoints the files as they are now, as `before-restore-<UTC time>-<random>`, in the same step, so a restore can be undone too. If a restore fails without a clear answer, the error says it may have happened and names that checkpoint. `fork` makes a new workspace in the same project and stage with the same config, whose files start as the checkpoint holds them; the two then change apart. A role or scoped key needs `workspaces:read` and `workspaces:write` on this workspace, and the right to create workspaces there. Without a name it is `<workspace>-<checkpoint>`.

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

- `tool` gives the agent a `workspace_checkpoint` tool that checkpoints the files it writes now, under a name it picks or `agent-<UTC time>-<random>`. Restoring stays outside the run.
- `eachTurn` checkpoints the files the agent writes before each turn, as `turn-<UTC time>-<random>`, so every turn can be undone with a restore. A checkpoint that fails is logged and the turn goes on. Each workspace keeps its newest 20 automatic checkpoints (`turn-` and `before-restore-`), and older ones are deleted. A checkpoint you or an agent named is kept until you delete it, and its name may not start with `turn-` or `before-restore-`. Only a workspace the run can write is checkpointed: one attached read-only (`sandbox: null`) gets neither.

A workspace in your own bucket refuses both (400).

Gotchas:

- A restore works while sandboxes have the workspace mounted: they send their writes first and see the restored files within about a second. The list shows how many write now (`writers`).
- With `isolation` set, each agent's, user's or conversation's own folder is a disk with checkpoints of its own, and a run's `tool` and `eachTurn` checkpoints are of the folder it writes. Name the folder to list, compare, restore or delete them: `--folder agent/fs-…` in the CLI, `folder` in the SDK, MCP tool and HTTP query, as the files list shows it. Without it you get the shared files' checkpoints, which is also what the dashboard's History tab shows and what a fork copies.
- A folder that does not exist answers 404: its first run makes it.
- `changes` compares to now, or with `--to <name>` (`to` in the API) to another checkpoint.
- A workspace in your own bucket has no checkpoints: its files are plain objects in that bucket, and every checkpoint call answers 409.
- A fork shares the stored data of the workspace it came from, so that workspace cannot be purged before its forks, forks in the trash included: the purge answers 409 and names them. A fork stays out of the project's canvas until you add it to an agent there.

## Deleted workspaces

Deleting a workspace, also by taking it off the canvas or with `broods deploy --prune`, moves it to the trash for 7 days. It reads as not found and no sandbox mounts it, but its files are kept, and restoring it brings back the same workspace id, config and files, so agents that list it mount it again. After 7 days the workspace and its files are gone for good. Delete with purge to skip the trash: nothing brings a purged workspace back.

| Where | How                                                                                                       |
| ----- | --------------------------------------------------------------------------------------------------------- |
| CLI   | `broods workspace trash`, `broods workspace undelete <id>`, `broods workspace delete <id> --purge`        |
| SDK   | `listDeletedWorkspaces`, `undeleteWorkspace`, `deleteWorkspace(id, { purge: true })`                      |
| MCP   | the `workspace-trash` tool of `broods mcp` (list, restore)                                                |
| HTTP  | `GET /v1/workspaces?deleted=1`, `POST /v1/workspaces/{id}/undelete`, `DELETE /v1/workspaces/{id}?purge=1` |

Gotchas:

- A restore answers 409 when a live workspace in the same stage, or in the account when it belongs to no stage, took the name meanwhile: rename that one first.
- A restored workspace that your code does not declare goes back to the trash at the next `broods deploy --prune`.
- Mount tokens issued before the delete stay revoked after a restore. A sandbox mounts the restored workspace with a new one.
- A restore answers 409 when any of the files are gone from the trash already, says how many disks are missing, and the workspace stays there.
- A delete is done for you as soon as it answers. With `filesPending: true` the file server did not answer yet, and Broods deletes the files as soon as it does. A run that was already working on the workspace may write a little longer; what it still makes is deleted within two hours.
- A workspace that was taken off the canvas comes back without its card, as one made with the API. Add it to an agent there to see it again.
- A delete answers 409 `workspace_unsaved` and changes nothing while one of its sandboxes holds writes it cannot save. Try again, or purge: a purge does not wait for them.
- A purge works on a workspace in the trash too. Files in your own bucket are never deleted: Broods forgets the disk, the objects stay yours.

## Freshness

Everyone sees the same files: the agent's mount, the dashboard, the API, `memory/MEMORY.md` loaded at the start of a turn and another sandbox all read one copy, and a write shows up everywhere within seconds. Details are in [Storage internals](../internals/storage.md).

See [Memory and sessions](memory-and-sessions.md) for what the agent stores in a workspace on its own.
