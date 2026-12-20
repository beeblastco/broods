# Storage

Where workspace files, memory and skills live, how the harness and a sandbox mount reach the same bytes, and what one turn reads and writes. The user-facing model is in [Workspaces](../guides/workspaces.md), [Memory and sessions](../guides/memory-and-sessions.md) and [Skills](../guides/skills.md). Paths are relative to `apps/core/`.

Every workspace lives on the deployment's Byeol server: a file server that owns one POSIX filesystem per disk and keeps it in object storage. There is no other workspace storage and no bucket mount: core, the config plane and every sandbox reach workspace files through Byeol. How to run it is in [self-hosting](self-hosting.md#byeol).

## Key layout

```mermaid
flowchart TD
  subgraph BY["Byeol server, BYEOL_URL"]
    Disk["disk fs-hash<br/>one workspace"]
    Disk --> Files["workspace files"]
    Disk --> Mem["memory/MEMORY.md<br/>memory/slug.md"]
    Disk --> Sk["staged skills<br/>.claude/skills/name<br/>.agents/skills/name"]
    Iso["disk fs-hash-suffix<br/>agent folder, partition,<br/>user conversation"]
  end
  subgraph SK["skills bucket, SKILLS_BUCKET_NAME"]
    Skill["accountId/skill-name/<br/>SKILL.md + resources"]
  end
  subgraph TB["tool-bundles bucket"]
    Bundle["account-mcp/accountId/bundles/sha256.mjs"]
  end
```

- The namespace is `fs-` plus the first 40 hex of a scoped SHA-256 of `accountId:workspaceId` (`workspaceNamespace()` in `src/shared/workspaces.ts`, `normalizeFilesystemNamespace()` in `src/shared/runtime-keys.ts`).
- `isolatedWorkspaceNamespace()` adds child folders for agent isolation, conversation partitions and user conversations. Each namespace is one disk (`byeolDiskId` in `packages/convex/model/byeol.ts`): the base namespace is the disk id as it is, an isolated one is `fs-<hash>-<20 hex of the suffix's sha256>`, so every disk of one workspace shares a prefix. A managed disk is made on first use with mode 0777. Core makes an isolated disk with its folder as `label` (the namespace suffix, `agent/fs-…/`, `users/fs-…/` or `<alias>/fs-…/`), and `GET /v1/disks` answers each disk's label.
- The workspace file browser (the dashboard's Files tab and `/v1/workspaces/{id}/files`, which the CLI, SDK and MCP use) lists each labelled isolated disk as a folder at that path, and reads and writes a path inside one on that disk (`workspacePathDisk` in `model/workspaceFs.ts`): a path is in an isolated folder when its segments pair as `<folder>/fs-<hash>` and that disk exists. A file cannot move between an isolated folder and the shared files. Listing reads the whole disk list once.
- Attachments, skills and tool bundles stay in their S3 buckets. Only workspace files moved to Byeol.

## Two doors to the same bytes

```mermaid
flowchart LR
  subgraph Sandbox["sandbox"]
    Agent["agent: bash, read,<br/>glob, grep, write, edit"] --> Mount["byeol mount"]
  end
  subgraph Core["core and config plane"]
    Api["ByeolDisk<br/>packages/convex/model/byeol.ts"]
  end
  Mount -->|"token, BYEOL_MOUNT_ADDRESS"| B[("Byeol disk")]
  Api -->|"admin API, BYEOL_URL"| B
  Dash["dashboard Files tab<br/>files API, download links"] --> Api
```

- Door one, the mount: a `machine`, `sandbox`, `daytona`, `vercel`, `e2b`, `cloudflare` or `lambda` sandbox mounts the disk (`sandboxHoldsWorkspace` in `packages/convex/model/sandboxProviders.ts`). Core makes the disk ready, mints a mount token (`mintByeolToken` in `src/harness/sandbox/byeol-mount.ts`, the format of Byeol's `verify_token`) and runs `byeolMountScript`, which mounts the disk when it is not mounted and stands in it. A machine runs it before each command, at `~/.broods/workspaces/<disk>`; `sandbox`, `daytona` and `vercel` run it as a setup command of its own at `/mnt/workspaces/<namespace>`, the path their `cwd`, lifecycle hooks and jobs already use. The token rides only the env of the command that mounts, which writes it to `<mount>.token` (mode 0600, beside the mount, never in it) and starts `byeol mount --token-file` on it; it is unset before the agent's code runs. A `lambda` MicroVM mounts by itself: core sends the server, disk and token in the `/run` hook payload (`byeolMountTarget`) and the image keeps the token in a file the same way (see [sandboxes](sandboxes.md)). `BYEOL_MOUNT_ADDRESS` is the `host:port` a sandbox dials; `tls://host:port` makes it dial TLS. Each image needs `byeol` and `fusermount3` on its `PATH`, and FUSE.
- A token lasts 24 hours and says it is for a mount (`aud: "mount"`, the only audience Byeol's mount port takes) and when it was issued (`iat`). `byeol mount` reads its token file on every reconnect and again a minute before the token expires, and the server ends a connection 5 seconds after its token's expiry. The next command that finds the file 12 hours old rewrites it, under a lock, with the fresh token core sent, so a mount always has at least 12 hours of token after the last command and is never replaced; one whose process died is mounted again. A `lambda` VM gets a new token from core at most every 12 hours of use (`POST /workspace/token`), which only rewrites its file. A background job that keeps writing more than 12 hours after the last command loses its mount when the token runs out.
- Every token names the sandbox it was minted for (`sub`): the sandbox id for `sandbox`, `daytona`, `vercel` and `worker`, the sandbox record id for a machine. Deleting an ephemeral sandbox and releasing a reserved one sends `POST /v1/disks/{id}/revoke {"sub": "<sandbox id>"}` (`revokeSandboxTokens` in `byeol-mount.ts`), so a token copied out of the sandbox stops working with it. Best effort: a failure only logs. A `lambda` MicroVM boots before its id exists, so its boot token names a random session: an ephemeral VM's is revoked once the VM is gone, and a reserved VM gets a token naming its id right after its first mount, then the boot one is revoked; release revokes the VM id. An ephemeral `worker` token dies with its command and is not revoked. A machine is the user's own computer and has no release, so its tokens are never revoked by sandbox; deleting the workspace or the account still revokes them.
- A managed disk is made with `limits` (`workspaceDiskLimits` in `harness/plan-limits.ts`): `bytes` is the plan's storage cap when the account has a plan, else the operator's `WORKSPACE_MAX_BYTES`, and `inodes` the operator's `WORKSPACE_MAX_INODES`; both are off by default and an own-bucket disk has none. Core sends them with every token it mints. A write past either is refused with EDQUOT on a mount and 507 over HTTP, which `ByeolDisk` throws as "The workspace is full: …" and a worker command fails with; `bash` adds the same words after a command whose output says `Disk quota exceeded`. A disk the config plane made first has no limits until a sandbox or worker uses it.
- Disabling an account (the first step of its delete, `DELETE /v1/account`) revokes its workspaces' tokens: core calls `POST /v1/disks/{id}/revoke` with `{"before": <now + 1 s>}` on each of their disks, which refuses every token issued before then (one minted this second too) and ends the live mounts holding one within Byeol's 5 s token grace. Every disk delete (`ByeolDisk.destroy`: a workspace, an account, a conversation's disk, the orphan sweep) revokes the same way first, so a live mount stops writing, and waits up to 15 s for its lease to go. It is best effort, three tries, and never stops the delete (`revokeAccountWorkspaceTokens` in `src/accounts/cleanup.ts`).
- A `worker` sandbox has no FUSE: its just-bash shell mounts the disk as a filesystem over the file API instead, through core (see [sandboxes](sandboxes.md#worker)). Core mints it a token like a mount's, for that disk, that lasts as long as the command.
- Networking: a workspace sandbox reaches the Byeol host whatever its `network` says. Vercel and workdir allow-lists get the host (an IP as `/32`), and Daytona, which enforces CIDRs only, gets the host's resolved addresses.
- Door two, the admin file API: `ByeolDisk` is the one client, for core (file tools without a sandbox, media links, inbound attachments, the memory index, skill staging, cleanup) and the config plane (`model/workspaceFs.ts`: the Files panel and `/v1/workspaces/{id}/files`). A rename is one `POST /v1/disks/{id}/rename`, one commit, so a mount sees the whole move at once. Files it makes are mode 0666 (0777 for a skill script) so the sandbox user can edit them; a write with `mode: "keep"` sends no mode, so a file that exists keeps its own (the `write` tool and a worker shell overwrite that way); folders it makes take the owner and mode of their parent. A delete is one call that Byeol refuses on a folder with entries (409, `directory not empty`), so `rmdir` never removes a file another writer added after it looked.
- A read answers the file's version in `x-byeol-version`, and a write, delete, append, chmod or rename can name it as `if_version`: Byeol answers 412 when the file changed since, which `ByeolDisk` throws as `ByeolChangedError`. The `edit` tool and the memory index use it: an edit fails with "changed since it was read; read it again and retry", and a memory save or delete, which core always does on Byeol whatever the sandbox, reads the index again and retries. Inside a sandbox, where the edit runs as a script on the mount, it resolves symlinks first and checks the file's size, mtime and hash just before its rename; a write landing between that check and the rename can still be lost. The rename swaps in a new file, so it keeps the mode but not the owner or any hard link. The `write` tool does not read the file, so the last writer wins.
- A disk has many writers. A lone mount holds the whole write lease; an API write asks it to share, waits until it has, then commits, and the mount picks the change up within seconds. Byeol answers 503 when the mount has not shared within 45 seconds, and `ByeolDisk` turns that into a `service_unavailable` client error to retry. Two mounts of one disk see each other's writes the same way.
- A deployment without `BYEOL_URL` and `BYEOL_ADMIN_SECRET` (and, to mount, `BYEOL_MOUNT_ADDRESS` and `BYEOL_TOKEN_SECRET`) boots and runs everything else; the first use of a workspace fails with a message naming the variables.

## Bring-your-own bucket

A workspace can set `storage.provider` (`s3`, `gcs`, `azure`), `bucket`, `prefix`, `region` (`s3` only), `account` (`azure` only, the storage account), optional `endpoint`, and an `auth` its provider takes: `assumeRole` and `r2` (`s3`), `keys` (`s3`, static keys on any S3-compatible store), `gcs` (a service account key), `azure` (an account key, or tenant, client id and client secret), or `anonymous` (any provider, a public bucket read-only). It is then a plain disk: Byeol keeps its files as plain objects under `bucket/prefix/` (and `bucket/prefix/<suffix>/` for an isolated namespace), on keys Broods hands it. `ownBucketStore` in `model/workspaceRules.ts` builds the store Byeol is given (`s3://`, `gs://`, `az://account/container/prefix`), so core and the config plane name it the same way.

```mermaid
flowchart TD
  Storage["workspace.storage"] --> Resolve["withStorageAccess()<br/>core's workspaceDisk()"]
  Resolve -->|"assumeRole"| STS["STS AssumeRole roleArn<br/>ExternalId: account's storageExternalId<br/>session policy: bucket/prefix*"]
  Resolve -->|"r2, keys, gcs, azure"| Mint["Convex workspace.configs.bucketCredentials<br/>R2: temporary credentials JWT<br/>others: the env values"]
  Resolve -->|"anonymous"| None["no keys: plain.anonymous"]
  STS --> Plain["PUT /v1/disks/id/credentials<br/>or PUT /v1/disks/id with plain"]
  Mint --> Plain
  None --> Plain
```

- `ByeolDisk.attachPlain` sends the keys with the store they are for (`store`, `region`, `endpoint`) to `PUT /v1/disks/{id}/credentials`, and Byeol answers 409 `store mismatch` when they differ from the disk's own. A 404 there means no disk: a use of the workspace creates it with `PUT /v1/disks/{id}` and `{"plain": {store, region, endpoint, credentials}}`, the background renewal never does. A plain disk refuses snapshots, branches and restore with 409. An isolated namespace of an own-bucket workspace is its own plain disk under `prefix/<suffix>/`, inside the base disk's prefix, so the base disk leaves exactly those folders to them: making an isolated plain disk adds its folder to the base disk's exclude list (`POST /v1/disks/{base}/exclude {"add": [...]}`), destroying it removes it again, and a base disk made later starts with the folders of the labelled isolated disks there. A shared folder that only shares an alias's name stays visible. Byeol answers a file call under an excluded prefix with 403, which `ByeolDisk` throws as "Permission denied: …" and a worker shell reads as EACCES; a mount gets EACCES. Only an empty folder at the prefix itself may exist there. A base disk with `exclude` gets no whole lease and no delegations, so work that touches many paths there is slower.
- A workspace's store (bucket, prefix, endpoint, region, own bucket or managed) cannot change once it exists: the config API, `broods deploy` and the canvas refuse it with 409 (`assertWorkspaceStoreUnchanged` in `model/workspaceRules.ts`), since its disk id comes from the workspace, not the store. New storage needs a new workspace; nothing moves files between stores. Core also keys the keys it remembers by disk and store.
- Byeol holds a plain disk's keys in memory only, so a restarted Byeol has none: uploads pause and bucket reads fail until Broods sends them again. Core (`workspaceDisk` in `src/harness/sandbox/byeol-mount.ts`) remembers each plain disk's key expiry and every minute checks each disk used within the last 24 hours (a token's life), since a mount reads and writes through Byeol and never through core: it sends new keys within 15 minutes of expiry, or when the disk's status reports them `expired` or `missing`. It only renews: a disk that answers 404 (its workspace was deleted) leaves the sweep and is never made again by it. Any 502 from a plain disk, in core or the config plane, sends the keys again once and retries. The config plane mints keys for each file action (`withStorageAccess`); the HTTP download routes ask the `aws/workspaceFiles.attach` Node action to do it.
- Validation refuses a BYO bucket unless: `auth.type` is one of its provider's (`managed` or no auth is valid only without `bucket`); every key (`r2` and `keys` access keys, `serviceAccountKey`, `accountKey`, `clientSecret`) is a single `${NAME}` env ref, indexed on the row (`r2AccessKeyEnv`, `r2SecretAccessKeyEnv` hold the first and second, whatever the type) so deleting an env var a workspace uses is refused; `r2` `endpoint` is the account's `https://<account id>.r2.cloudflarestorage.com`; `bucket` is not a platform bucket and `roleArn` is outside the platform AWS account; `auth.externalId` is absent; `prefix` is set; `endpoint` is public `https` (`ALLOW_PRIVATE_STORAGE_ENDPOINTS=true` on core and Convex allows private hosts such as MinIO on a self-hosted cluster). The config API, `broods deploy` and the canvas check on save; core and the config plane check again every time storage resolves.
- Every AssumeRole of an `assumeRole` role sends `ExternalId` = the account's `accounts.storageExternalId`: `broods-` plus 24 random bytes, minted on first need by `ensureStorageExternalId` (`model/storageTrust.ts`) and never accepted from a customer. One AWS principal assumes every customer's role, so this id is what keeps one account from reaching another's role (confused deputy). `GET /v1/account/storage-trust` and the dashboard show it with the principal and a trust policy.
- IAM side (`apps/core/sst.config.ts`, `CUSTOMER_STORAGE_ROLE_PERMISSIONS`): the core runtime user and `ConvexAwsRole` may `sts:AssumeRole` any role only when the call carries an `sts:ExternalId`, and are denied that for roles in the platform account.
- Every assumed session lasts one hour and allows object reads and writes on `bucket/prefix*` and `ListBucket` under that prefix only. R2: Convex decrypts the two env values and signs Cloudflare's temporary-credential JWT (`model/r2Credentials.ts`, HS256, `object-read-write`, one prefix, one hour). The parent secret never leaves Convex. Core finds the row through `storage.owner`, which only core stamps on its in-memory copy.
- Deleting the workspace, its stage or its account drops the plain disk from Byeol and leaves the objects in the customer's bucket: Byeol waits for pending uploads, then removes only its own state, and answers 503 while the bucket cannot be reached. Creating an existing disk id with another store answers 409. Ending a partitioned conversation deletes that conversation's files first, then its disk.

- A plain disk's status lists `not_mirrored` (names that cannot be object keys, kept on the disk) and `not_imported` (bucket keys the tree cannot take, kept in the bucket), at most 1,000 each with whole counts; the workspace status passes them on as `notMirrored` and `notImported`. `POST /v1/workspaces/{id}/relist` runs Byeol's `POST /v1/disks/{id}/relist` through the `aws/workspaceFiles.relist` Node action, which mints the keys first. An `anonymous` disk gets no keys: `attachPlain` reads its status instead of sending credentials, since a `PUT` of the disk would reset its exclude list.

## Cutover import

Before Byeol, a managed workspace kept its files as plain objects under `<namespace>/` (`fs-<hash>/`, and `fs-<hash>/<folder>/` for an isolated namespace) in the platform bucket. While `LEGACY_WORKSPACE_BUCKET` names that bucket on core and Convex, the first create of a managed disk (`ByeolDisk.create`, which every create path calls) makes it with Byeol's `import` source at that prefix: the files show at once, read from their objects by range, and copy into the store behind. The keys are platform keys scoped to the prefix (Convex: `ConvexAwsRole` with a session policy, `platformBucketKeys` in `model/aws.ts`; core: `SANDBOX_MOUNT_ROLE_ARN`, `shared/legacy-import.ts`; a self-host gives `LEGACY_WORKSPACE_BUCKET_ACCESS_KEY_ID` and `_SECRET_ACCESS_KEY` instead, and `LEGACY_WORKSPACE_BUCKET_ENDPOINT` for an S3-compatible store). Only Byeol gets them, never a sandbox. Each process asks a disk's status once: a disk made without an import, or done copying, is never asked again. An unfinished copy gets fresh keys at every create while Byeol lacks valid ones, and the `refresh workspace import keys` cron sends them to every unfinished import every 20 minutes, since Byeol keeps them in memory and they last an hour. A prefix with no objects makes an import that is complete at once; the workspace status leaves it out.

Nothing deletes the old objects on its own. The operator actions in `workspace/legacyImport.ts` are internal functions, on no account route:

1. Set `LEGACY_WORKSPACE_BUCKET` (the old `FILESYSTEM_BUCKET_NAME`) on core and Convex, with `AWS_REGION`. Deploy.
2. Make every managed workspace's disk now, so files show before anything else makes one: `npx convex run workspace/legacyImport:start '{}'`. It pages through itself.
3. Watch one workspace: `npx convex run workspace/legacyImport:status '{"accountId": "…", "workspaceId": "…"}'` shows each of its disks' `state` (`listing`, `copying`, `complete`), files and bytes copied, and `errorCount`: an object changed or removed before its copy, whose file reads EIO. The workspace's own status shows the same `import`.
4. Verify: `workspace/legacyImport:verify` checks, per disk, that each copy hashes to the checksum taken while copying and that the bucket still holds the object with the etag and size listed. It changes nothing.
5. Only when asked for that workspace: `workspace/legacyImport:deleteSource` verifies again and deletes the listed objects (never `dir/` or symlink objects) only when every disk of the workspace verifies; Byeol refuses it otherwise. A write to one of those keys between the verify and the delete is lost with it, and nothing writes there once Byeol serves the workspace. An isolated workspace is refused: its base disk's import holds its folders' files too, so delete those by hand once each folder's disk verifies.
6. Once every workspace is verified, unset `LEGACY_WORKSPACE_BUCKET`: creates stop asking, and the cron stops.

## Dashboard Files panel

The Files tab lists and mutates the workspace's base disk through Convex file actions (`packages/convex/workspace/filesPublic.ts`). API uploads go through a Convex upload URL instead, one `uploadGrants` row each, at most 20 open per account per hour; blobs no file references are deleted after a day.

```mermaid
sequenceDiagram
  participant D as Files tab
  participant CV as Convex file actions
  participant B as Byeol disk

  D->>D: paint cached tree from sessionStorage
  loop every 5 s while visible, and on focus
    D->>CV: list
    CV->>B: GET files, folder by folder
    B-->>CV: entries
    CV-->>D: tree, an older answer never overwrites a newer change
  end
  D->>CV: upload action, base64, 512 KiB cap
  CV->>B: PUT file
  B-->>D: pending row confirmed
```

- Rename and delete update optimistically and restore server state on failure. File contents and download links are never cached.
- An agent write shows within seconds, as soon as the mount shares it.
- Byeol has no presigned URL. `GET /v1/workspaces/:id/files?path=` returns a 5 minute token link and `POST /v1/workspaces/:id/download-links` mints `/v1/downloads/:token`, valid 24 hours by default and at most 30 days, both stored in `workspaceDownloadTokens` and revoked with the workspace or account (`packages/convex/workspace/files.ts`). The config plane redeems the token itself and streams the bytes from Byeol, up to the 20 MiB a Convex HTTP action answers (`packages/convex/config/routes/workspaceFiles.ts`).
- The panel shows the base disk only, not a partition's, agent folder's or user conversation's disk.

## Sessions and memory

`Session` in `src/harness/session.ts` owns the runtime path. What one turn reads and writes:

```mermaid
sequenceDiagram
  participant H as handler.ts
  participant S as Session
  participant CVX as Convex
  participant B as Byeol disk
  participant M as harness.ts

  H->>CVX: admit through runtimeIngress, dedup by identity, lease + ownerGeneration
  H->>S: appendIngressEvents(events)
  S->>CVX: persist to runtimeConversationEvents
  Note over S: persist: false system messages stay in memory for this turn
  H->>S: createTurnContext()
  par loaded at once
    S->>CVX: history pages
    S->>B: memory/MEMORY.md per workspace
    S->>S: resolve workspaces, skill and subagent metadata
  end
  S->>S: system prompt parts, pruning
  S-->>M: messages + system for streamText
  M->>CVX: persistModelMessages each step, fenced by ownerGeneration
```

- Admission dedups a turn by ingress identity. `claim()` in `runtimeClaims` guards only channel commands such as `/clear` and context-only messages. The lease is in [queue and steer](queue-and-steer.md).
- `compactConversation()` (`compaction.ts`) folds history into a summary on `/compact`, after a turn passes `session.autoCompaction.maxContextLength`, on idle timeout before prompt cache expiry (`idle-compaction.ts`), and after a context-length refusal. Idle compactions replay the warm chat prefix (system prompt, tools without executors, and messages) to read from cache. If the provider refuses or returns an incomplete summary, the history stays intact.

Structured memory is one markdown file per fact, indexed by `memory/MEMORY.md`:

```mermaid
flowchart LR
  Model["model calls memory_save<br/>or memory_delete"] --> Tool["memory.tool.ts<br/>memory-delete.tool.ts"]
  Tool -->|"write or remove memory/slug.md,<br/>rewrite MEMORY.md"| Mount["sandbox mount"]
  Mount --> Disk[("disk memory/")]
  Disk -->|"next turn, admin API"| Load["Session.loadMemoryFile"]
  Load --> Prompt["system prompt<br/>memory index block"]
```

`Session.loadMemoryFile` reads `memory/MEMORY.md` over the admin API with one ranged read of 1 MiB, so a workspace with no sandbox still serves memory. A conversation reuses its last read (an in-process map in `session.ts`, at most 512 entries) until 5 minutes pass without a model call, the history is compacted, or an hour has passed, so a memory write never breaks the cached prompt mid-conversation.

## Skills

Skills live in the skills bucket under `<accountId>/<skill-name>`, named by the `SKILL.md` frontmatter, not the upload folder.

```mermaid
flowchart LR
  Owner -->|"POST /v1/skills"| Config["Convex config plane"]
  Config -->|"validate"| Store[("skills bucket")]
  Store -->|"metadata only"| Session["session.ts<br/>skill panel"]
  Session --> Model
  Model -->|"load_skill(path)"| Loader["load-skill.tool.ts"]
  Loader -->|"SKILL.md + resources"| Store
  Loader -->|"write onto the workspace's disk"| Ws["workspace disk<br/>.claude/skills + .agents/skills"]
```

- `load_skill` returns `SKILL.md` and requested resources over the S3 API, so it works with no workspace.
- With a workspace, every `load_skill` re-stages a fresh copy to `.claude/skills/<name>` and mirrors it to `.agents/skills/<name>` (`SKILL_CANONICAL_DIR`, `SKILL_MIRROR_DIRS` in `src/harness/skills.ts`), deleting each folder first. No sandbox mounts the skills bucket; the staged copy on the workspace's disk is how scripts reach one.
- Script files (`.sh`, `.bash`, `.zsh`, `.py`, `.js`, `.mjs`, `.ts`) are staged executable.
- `src/shared/skills.ts` and `packages/convex/model/skillRules.ts` validate: names of lowercase letters, digits and hyphens, at most 64 characters, no `anthropic`, `claude` or XML tags; text files only, 5 MiB each, 30 MiB per bundle, any number of files (`packages/convex/model/skillLimits.ts`). The backend refuses Node action arguments over about 6 MiB of JSON (its error says 5 MiB), so the CLI sends skill files base64 inside the manifest only up to `MAX_CLI_SKILL_SYNC_BYTES`, 4 MiB across all skills. Past that, `BroodsSyncClient` uploads the largest skills first, each as one blob of its files' bytes back to back (`POST .../stages/{stage}/skill-uploads`, an upload grant of kind `skill`), and sends that skill's files without `contentBase64` plus `filesStorageId`. The config plane claims the blob (`claimUploadedBlob`, which refuses one over 30 MiB before any read), and the Node actions read it from file storage, check every file's `sha256`, write the skill to S3 and split it into the canvas files; the sync deletes the blob when it ends, pass or fail. `SKILL.md` carries a hash of every file's path and `sha256` as S3 metadata, and is deleted first and written last, so a replace that failed part way leaves no hash. A skill whose definition matches what the stage last synced is sent with no content and no upload. Before it claims the stage's revision, the config plane checks that hash and the project's canvas files against the declared files, and answers 409 `skill_upload_required` with the differing skills in `skills` (another stage, the dashboard or a failed sync changed them); the CLI uploads only those and sends the manifest once more, with the same revision. It checks again once it holds the stage, so a sync of the same stage that replaced a held skill in between gets the same 409, after the revision moved. A stage-scoped project key that names a skill another stage manages is refused before either check. Two syncs that write the same skill name at the same moment, from two stages, can leave the skill holding a mix of both files while `SKILL.md` carries one hash; it stays mixed until the next sync that changes the skill. A GitHub import (`source: "github"`) downloads the archive inside the action, so only the 30 MiB bundle limit applies to it.
- Skill CRUD is Node actions in the config plane (`packages/convex/config/http.ts`, `packages/convex/model/skills.ts`). There is no Convex skills table. Editing a skill goes through an editable workspace and the file tools, never `load_skill`.

## Checkpoints

A checkpoint is a Byeol snapshot of the workspace's base disk (`packages/convex/model/workspaceCheckpoints.ts`, on `ByeolDisk` in `model/byeol.ts`). The config plane serves `/v1/workspaces/{id}/checkpoints` straight from its HTTP action (`config/routes/workspaceCheckpoints.ts`) and the History tab calls the same model through `workspace/filesPublic.ts`; neither mints storage keys, since only a managed disk has checkpoints.

- Byeol's routes are `POST|GET /v1/disks/{id}/snapshots`, `DELETE /v1/disks/{id}/snapshots/{name}`, `POST .../{name}/restore?save_as=` and `GET /v1/disks/{id}/diff?from=&to=`. Broods checks the name first, so a refusal names a checkpoint, not a snapshot.
- Restore is one Byeol call: `save_as=before-restore-<UTC time>-<random>` has Byeol snapshot live and restore in one step, so no write lands between the two and is in neither. A refusal (404, 409, 503) changed nothing. Any other failure may have restored, so the safety checkpoint is never deleted and the error names it. A restore works while sandboxes have the disk mounted: Byeol has the writers send what they hold, applies the checkpoint as one commit, and every mount reloads to it within about a second. A writer that does not answer within 45 s makes Byeol answer 503, which Broods passes on as a retryable error.
- An own-bucket workspace answers 409 before any Byeol call: Byeol refuses snapshots on a plain disk.
- A fork (`POST /v1/workspaces/{id}/checkpoints/{name}/fork`, `forkWorkspace` in `model/workspaceCheckpoints.ts`) makes a new account-scoped workspace row with the source's config, then `POST /v1/disks/{source}/branches {"new_disk", "from_snapshot"}` makes its disk a Byeol branch at the checkpoint; a failed branch removes the row again. A branch reads its parent's data, so Byeol refuses to delete the parent's disk while a fork exists: the source workspace's purge then retries until the forks are gone.

## Metering and deletion

- The nightly storage snapshot (`packages/convex/aws/storageMeter.ts`) lists Byeol's disks once per run, hands each account the disks of its workspaces, and bills each managed workspace the `bytes` its disks report (`GET /v1/disks/{id}`). An own-bucket workspace is not listed: its files are the customer's to pay for.
- Deleting a workspace, a stage or an account deletes every disk with the workspace's prefix (`destroyByeolWorkspace`); ending a partitioned conversation deletes that conversation's disk. A delete is a plain `DELETE /v1/disks/{id}`, which moves the disk to Byeol's trash: closed, data kept, purged after 7 days, and an operator can bring it back with `POST /v1/disks/{id}/undelete` (the workspace record is gone, so the sweep below trashes it again unless one is made for it). `DELETE /v1/workspaces/{id}?purge=1` (`deleteWorkspace(id, { purge: true })` in the SDK) is the one path that sends `DELETE ?purge=1`, which deletes now. Byeol refuses to delete a disk a mount still holds (409), and keeps a writer 5 s after its connection drops, so a delete retries a 409 for 8 s. A workspace delete terminates its reserved sandboxes first. A stage delete removes the records and then purges in the background (`purgeDeleted`), retrying six times over about an hour.
- A daily sweep (`sweepOrphanDisks`) finds every `fs-` disk whose workspace record is gone, which also catches a CLI delete or prune that removed only the record, and schedules itself 24 hours later with those ids; that run moves to the trash only the ids it finds orphaned again. So a disk goes only after two sightings at least a day apart, and stays undoable 7 days after. It lists the disks before the records, and a disk is only ever made for a workspace that exists, so a workspace made during the sweep is in the second list. It assumes the Byeol server serves this deployment alone.
- Not there yet: the dashboard browses the base disk only; Byeol branches are not called.

## Git repos

A repo (`apps/core/src/git/`, rows in `gitRepos`) is a bare git directory on a managed Byeol disk of its own, `git-<random>`, outside the `fs-` prefix, so the orphan sweep never sees it. Core serves smart HTTP and Git LFS from it with the `git` binary in its image (`upload-pack` and `receive-pack --stateless-rpc`, `fast-import` for an API commit), never hand-written pack code.

- git needs a local directory, so core keeps a copy of each repo under `GIT_CACHE_DIR` (default the OS temp dir; give it a writable volume). Only `HEAD`, `packed-refs`, `refs/` and `objects/` cross between disk and copy; core writes its own `config`, with no hooks and `receive.fsckObjects`. A `broods-generation` file on the disk changes with every write; a request whose copy names another generation lists the disk and fetches what differs, so a restart or a lost copy costs one sync.
- Core runs one replica, so an in-process lock per repo serializes every write: readers share it, a push or commit holds it alone. A write uploads its new packs before their indexes and objects before the refs that name them, then a new generation; a failed upload drops the copy so the next request reads the disk again. Over 32 packs, core repacks before the upload.
- LFS objects sit at `lfs/objects/<2>/<2>/<sha256>` on the disk, written in chunks and hashed as they stream; a body that is not its oid is deleted. They never enter the copy.
- Tokens (`bgt_`) are HMAC-signed by core with a key HKDF-derived from `STAGE_TICKET_SECRET` (info `broods-git-token`) and carry `{sub, repoId, write, exp}`. Convex keeps the session row (`gitRepoTokens`, by `sub`), which a revoke marks; core rechecks it every 5 s.
- A fork checkpoints the source disk under its lock and branches it (`POST /v1/disks/{id}/branches`), then gives the fork a new generation. Byeol refuses to delete a disk a branch reads, which `has_forks` and `cascade` mirror; an account delete deletes forks first.
- A push or API commit writes one `gitPushEvents` row per push for the webhooks that watch the repo before it answers, then core delivers it with the same signature and public-address check as lifecycle webhooks. A repo's events go oldest first; a failure retries with backoff for 24 hours, and a 30-second sweep picks up what a restart left. `ALLOW_PRIVATE_WEBHOOK_URLS=true` on core lets a receiver sit on a private address (the local stack sets it).
- `GIT_MAX_PUSH_BYTES` (default 2 GiB) caps one push body and one LFS object.

## Future external storage

Other S3-compatible stores (MinIO, Wasabi, B2) need scoped credentials Broods can mint, as R2 has; `endpoint` is already in the contract. Any of them would be another plain disk store, behind Byeol, never a second path to workspace files.
