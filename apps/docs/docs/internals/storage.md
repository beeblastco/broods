# Storage

Where workspace files, memory and skills live, how the harness and a sandbox mount reach the same bytes, and what one turn reads and writes. The user-facing model is in [Workspaces](../guides/workspaces.md), [Memory and sessions](../guides/memory-and-sessions.md) and [Skills](../guides/skills.md). Paths are relative to `apps/core/`.

Every workspace lives on the Broods file system: a file server that owns one POSIX filesystem per disk and keeps it in object storage. There is no other workspace storage and no bucket mount: core, the config plane and every sandbox reach workspace files through it. How to run it is in [self-hosting](self-hosting.md#file-system).

## Key layout

```mermaid
flowchart TD
  subgraph FS["The file server, FILE_SYSTEM_URL"]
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
- `isolatedWorkspaceNamespace()` adds child folders for agent isolation, conversation partitions and user conversations. Each namespace is one disk (`fileSystemDiskId` in `packages/convex/model/fileSystem.ts`): the base namespace is the disk id as it is, an isolated one is `fs-<hash>-<20 hex of the suffix's sha256>`, so every disk of one workspace shares a prefix. A managed disk is made on first use with mode 0777. Core makes an isolated disk with its folder as `label` (the namespace suffix, `agent/fs-…/`, `users/fs-…/` or `<alias>/fs-…/`), and `GET /v1/disks` answers each disk's label.
- The workspace file browser (the dashboard's Files tab and `/v1/workspaces/{id}/files`, which the CLI, SDK and MCP use) lists each labelled isolated disk as a folder at that path, and reads and writes a path inside one on that disk (`workspacePathDisk` in `model/workspaceFs.ts`): a path is in an isolated folder when its segments pair as `<folder>/fs-<hash>` and that disk exists. A file cannot move between an isolated folder and the shared files. Listing reads the whole disk list once.
- Attachments, skills and tool bundles stay in their S3 buckets. Only workspace files moved to the file server.
- Every bucket is versioned, so a delete or overwrite first hides the old bytes. A lifecycle rule in `sst.config.ts` removes them after 30 days.
- Attachments, skills and bundles belong to the account, not to a project. Deleting an organization or a user makes Convex call core's `DELETE /v1/accounts/:id` (`deleteAccountInCore()` in `packages/convex/model/serviceBridge.ts`). Core clears them, ends the reserved sandboxes, destroys the workspaces' disks with what is left of them in the old bucket, then drops the rows. Files in a bring-your-own bucket stay.
- An organization disappears at once and its account is disabled; `org/orgCleanup.ts` calls core before it drops the projects, and tries again every hour until core has finished.

## Two doors to the same bytes

```mermaid
flowchart LR
  subgraph Sandbox["sandbox"]
    Agent["agent: bash, read,<br/>glob, grep, write, edit"] --> Mount["file-system mount"]
  end
  subgraph Core["core and config plane"]
    Api["FileSystemDisk<br/>packages/convex/model/fileSystem.ts"]
  end
  Mount -->|"token, FILE_SYSTEM_MOUNT_ADDRESS"| B[("File system disk")]
  Api -->|"admin API, FILE_SYSTEM_URL"| B
  Dash["dashboard Files tab<br/>files API, download links"] --> Api
```

- Door one, the mount: a `machine`, `sandbox`, `daytona`, `vercel` or `lambda` sandbox mounts the disk (`sandboxHoldsWorkspace` in `packages/convex/model/sandboxProviders.ts`). Core makes the disk ready, mints a mount token (`mintFileSystemToken` in `src/harness/sandbox/file-system-mount.ts`, the format of the file server's `verify_token`) and runs `file-system session up` (`mountWorkspace` in `src/harness/sandbox/file-system-session.ts`). A machine runs it before each command, at `~/.broods/workspaces/<disk>`; `sandbox`, `daytona` and `vercel` run it as a setup command of its own at `<workspaceRoot>/<namespace>`. The token rides only the env of that command. The file server keeps it with the cache and the log in `.<name>.file-system` (mode 0700) beside the mount, never in it. The agent's command then runs through `file-system session exec`. A `lambda` MicroVM mounts by itself: core sends the server, disk and token in the `/run` hook payload (`fileSystemMountTarget`), and the image runs the same commands (see [sandboxes](sandboxes.md)). `FILE_SYSTEM_MOUNT_ADDRESS` is the `host:port` a sandbox dials; `tls://host:port` makes it dial TLS. Each image needs a `file-system` that knows `file-system session`, `fusermount3` on its `PATH`, and FUSE; an image without them fails the command with a sentence that says so.
- A token lasts 24 hours and says it is for a mount (`aud: "mount"`, the only audience the file server's mount port takes) and when it was issued (`iat_ms`, in milliseconds; `iat` holds the same in seconds). A disk takes no token from before it was made, or from before its last delete or revoke, so core stamps a new one with the later of its own clock and the disk's `tokens_from`. The mount reads its token on every reconnect and again a minute before it expires, and the server ends a connection 5 seconds after its token's expiry. Every command hands the mount a fresh one, so it has 24 hours of token after the last command and is never replaced for a token. That also brings back a mount whose token a workspace delete revoked, once the workspace is restored: until then it answers nothing. A mount for another server, disk or `sub`, as in a fork or on a computer whose daemon was restarted, saves what it holds and is replaced; while it cannot save, the command fails and can be tried again. A `lambda` VM gets a new token from core at most every 12 hours of use (`POST /workspace/token`). A background job that keeps writing more than 24 hours after the last command (12 on `lambda`) loses its mount when the token runs out.
- Every token names one session (`sub`), and the file server drops what a mount had not shipped when it comes back under another one, so a mount keeps its `sub` for as long as it lives: the sandbox id for `sandbox`, `daytona`, `vercel` and `worker`, a random one for a MicroVM (made before the launch, kept as `mountSub` on its `sandboxReservations` row and used by every later token) and for a computer (one per daemon process, kept with the workspaces it mounted in Convex's `machineMounts`, written before the token is minted). Deleting an ephemeral sandbox, releasing a reserved one and replacing one found gone send `POST /v1/disks/{id}/revoke {"sub": "<session>"}` (`revokeSandboxTokens` in `file-system-mount.ts`), so a token copied out of the sandbox stops working with it. Best effort: a failure only logs. An ephemeral `worker` token dies with its command and is not revoked. A computer's session ends when its key or its sandbox record is removed, when core refuses its daemon, and when another daemon takes the record over; Convex sends that revoke itself (`sandbox/machineMounts.ts`), again for hours while the file server does not answer, so it holds with core down or restarted. A daemon that only disconnects, such as on a laptop asleep, keeps its session, as a revoke would drop its unsent writes; its tokens then end with their 24 hours. A daemon that comes back to a restarted core with a login that no longer opens anything cannot be told apart from a stranger, so its session is one that lives out the 24 hours too.
- A managed disk is made with `limits` (`workspaceDiskLimits` in `harness/plan-limits.ts`): `bytes` is the plan's storage cap on the managed service, else the operator's `WORKSPACE_MAX_BYTES`, and `inodes` the operator's `WORKSPACE_MAX_INODES`; both are off by default and an own-bucket disk has none. Core sends them with every token it mints. A write past either is refused with EDQUOT on a mount and 507 over HTTP, which `FileSystemDisk` throws as "The workspace is full: …" and a worker command fails with; `bash` adds the same words after a command whose output says `Disk quota exceeded`. The config plane sends the same limits with every managed disk it makes (`workspaceDiskCaps` in `model/planLimits.ts`), so an operator sets both variables on core and Convex.
- A managed disk is made with `ack: "store"`: the file server answers a durable save (an `fsync` on a mount, a file call) once it is in the bucket. A workspace with [`storage.saves: "fast"`](../guides/workspaces.md#when-a-save-counts) has `ack: "local"`, answered from the file server's own disk. A new disk always starts with `store`, and only `applySaves` in `aws/workspaceFiles.ts` changes it: a changed config sends `PATCH /v1/disks/{id}` to every disk the workspace has. A mount calls `create` first, which has a disk that missed the change put right by the config the caller has. A run that was under way when a workspace went from `fast` to `safe` keeps the old config, so when all tries of `applySaves` failed (about 2 h), its saves stay fast until it ends or something else opens the disk with the new config. One that is still `local` in a `safe` workspace is made `store` before it is used, or the use is refused with 503; one that is still `store` in a `fast` workspace is used at once and is only slower until then. A branch starts with `local`, so a fork is told before it is shown. The file server refuses `store` on a plain disk, so the config plane refuses `safe` with an own bucket. A save waits as long as the bucket takes data, so `FileSystemDisk` gives a change 240 s (`WAIT_SECONDS`), under the 255 s after which core's server drops a silent call, and then says that it may still arrive. Operators see a bucket that falls behind in the metric `file_system_disk_store_behind_seconds`.
- Disabling an account (the first step of its delete, `DELETE /v1/account`) revokes its workspaces' tokens: core calls `POST /v1/disks/{id}/revoke` with `{"before": <now + 1 ms>}` on each of their disks, which refuses every token issued before then (one minted right now too) and ends the live mounts holding one within the file server's 5 s token grace. Every disk delete (`FileSystemDisk.destroy`: a workspace, an account, a conversation's disk, the orphan sweep) revokes the same way first, so a live mount stops writing, and waits up to 15 s for its lease to go. It is best effort, three tries, and never stops the delete (`revokeAccountWorkspaceTokens` in `src/accounts/cleanup.ts`).
- A `/v1/file-system` file call of a Worker comes through the edge on a router of its own with no per-address limit, as all Workers share a few addresses; the token is the gate. While an operator rotates `FILE_SYSTEM_TOKEN_SECRET`, core also takes a files token signed with `FILE_SYSTEM_TOKEN_SECRET_PREVIOUS`. A call that the file server refuses (missing, permission, full, changed) is the shell's to handle; one it does not answer (429, 5xx, a dead token, no connection) stops the command and fails it, since a shell would take it for a missing file and `cat x || echo default > x` would overwrite x.
- A `worker` sandbox has no FUSE: its just-bash shell mounts the disk as a filesystem over the file API instead, through core (see [sandboxes](sandboxes.md#worker)). Core mints it a token like a mount's, for that disk, that lasts as long as the command.
- Networking: a `sandbox`, `daytona`, `vercel` or `worker` sandbox with a workspace reaches the file server host whatever its `network` says. Vercel and workdir allow-lists get the host (an IP as `/32`), and Daytona, which takes IPv4 CIDRs only, gets the host's IPv4 addresses, and its name when the sandbox has a domain list. Under a domain list Daytona ends the TLS of ports 80 and 443 itself, so core refuses to make a Daytona sandbox with `allowDomains` and a workspace when `FILE_SYSTEM_MOUNT_ADDRESS` names one of them: serve mounts on another port, such as 7070. A `lambda` sandbox whose network is not `allow-all` has only what its [connector](operations.md#a-closed-lambda-network) opens.
- Door two, the admin file API: `FileSystemDisk` is the one client, for core (file tools without a sandbox, media links, inbound attachments, the memory index, skill staging, cleanup) and the config plane (`model/workspaceFs.ts`: the Files panel and `/v1/workspaces/{id}/files`). A rename is one `POST /v1/disks/{id}/rename`, one commit, so a mount sees the whole move at once. One that a person or the API asks for sends `"replace": false` and is refused with 409 when the name is taken; only `mv` in a `worker` sandbox replaces. Files it makes are mode 0666 (0777 for a skill script) so the sandbox user can edit them; a write with `mode: "keep"` sends no mode, so a file that exists keeps its own (the `write` tool and a worker shell overwrite that way); folders it makes take the owner and mode of their parent. A delete is one call that the file server refuses on a folder with entries (409, `directory not empty`), so `rmdir` never removes a file another writer added after it looked.
- A read answers the file's version in `x-file-system-version`, and a write, delete, append, chmod or rename can name it as `if_version`: the file server answers 412 when the file changed since, which `FileSystemDisk` throws as `FileSystemChangedError`. The `edit` tool and the memory index use it: an edit fails with "changed since it was read; read it again and retry", and a memory save or delete, which core always does on the file system whatever the sandbox, reads the index again and retries. Inside a sandbox, where the edit runs as a script on the mount, it takes the version with `file-system file-version` before it reads and swaps its file in with `file-system replace --if-version`: the file server checks the version in that commit, so a write by another mount, a shell redirect or the files API in between refuses the edit instead of being lost. The edit also holds an flock on the file, which the file server shares across every mount, only so that edit tools on one file wait for each other and each reads what the one before wrote. A sandbox image needs `file-system` and `flock` (util-linux) for the `edit` tool, which says so when one is missing. The edit resolves symlinks first, and the new file keeps the mode but not the owner or any hard link. The `write` tool takes no lock and does not read the file, so the last writer wins. A worker sandbox (`apps/cloudflare-worker`) keeps the version of each file a command read, and a write of that file names it, so it fails with "changed since it was read" instead of overwriting another writer's change.
- A disk has many writers. A lone mount holds the whole write lease; an API write asks it to share, waits until it has, then commits, and the mount picks the change up within seconds. The file server answers 503 when the mount has not shared within 45 seconds, and `FileSystemDisk` turns that into a `service_unavailable` client error to retry. Two mounts of one disk see each other's writes the same way.
- A deployment without `FILE_SYSTEM_URL` and `FILE_SYSTEM_ADMIN_SECRET` (and, to mount, `FILE_SYSTEM_MOUNT_ADDRESS` and `FILE_SYSTEM_TOKEN_SECRET`) boots and runs everything else; the first use of a workspace fails with a message naming the variables.

## Bring-your-own bucket

A workspace can set `storage.provider` (`s3`, `gcs`, `azure`), `bucket`, `prefix`, `region` (`s3` only), `account` (`azure` only, the storage account), optional `endpoint`, and an `auth` its provider takes: `assumeRole` and `r2` (`s3`), `keys` (`s3`, static keys on any S3-compatible store), `gcs` (a service account key), `azure` (an account key, or tenant, client id and client secret), or `anonymous` (any provider, a public bucket read-only). It is then a plain disk: the file server keeps its files as plain objects under `bucket/prefix/` (and `bucket/prefix/<suffix>/` for an isolated namespace), on keys Broods hands it. `ownBucketStore` in `model/workspaceRules.ts` builds the store the file server is given (`s3://`, `gs://`, `az://account/container/prefix`), so core and the config plane name it the same way.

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

- `FileSystemDisk.attachPlain` sends the keys with the store they are for (`store`, `region`, `endpoint`) to `PUT /v1/disks/{id}/credentials`, and the file server answers 409 `store mismatch` when they differ from the disk's own. A 404 there means no disk: a use of the workspace creates it with `PUT /v1/disks/{id}` and `{"plain": {store, region, endpoint, credentials}}`, the background renewal never does. A plain disk refuses snapshots, branches and restore with 409. An isolated namespace of an own-bucket workspace is its own plain disk under `prefix/<suffix>/`, inside the base disk's prefix, so no plain disk may show such a folder. Every plain disk is therefore made with one rule, `exclude_patterns: ["*/fs-[0-9a-f]{40}/"]` (`PRIVATE_FOLDERS` in `model/fileSystem.ts`): the file server neither lists nor writes a folder of that name one level down, whether it has a disk of its own yet, comes into the bucket from outside or belongs to nobody. The same rule covers a user's folder inside an agent's, on the agent's disk. A disk from before the rule gets it at its next attach (`POST /v1/disks/{id}/exclude {"add_patterns": [...]}`), before anyone reads it; every attach looks, and so does each search tick. A folder never comes back to the disks around it: after a purge of its own disk, what is left of it stays in the bucket only. A file server that does not know the rule ignores it, so Broods compares the answer, purges a disk it just made that way (its objects stay) and answers 503 `service_unavailable`: see [Upgrading the file system](operations.md#upgrading-the-file-system). Managed disks need none of this: each keeps its files in a store of its own. A shared folder that only shares an alias's name stays visible. The file server answers a file call under an excluded prefix with 403, which `FileSystemDisk` throws as "Permission denied: …" and a worker shell reads as EACCES; a mount gets EACCES. Only an empty folder at the prefix itself may exist there. A plain disk gets no whole lease and no delegations while it has the rule, so work that touches many paths there is slower.
- A workspace's store (bucket, prefix, endpoint, region, own bucket or managed) cannot change once it exists: the config API, `broods deploy` and the canvas refuse it with 409 (`assertWorkspaceStoreUnchanged` in `model/workspaceRules.ts`), since its disk id comes from the workspace, not the store. New storage needs a new workspace; nothing moves files between stores. Core also keys the keys it remembers by disk and store.
- The file server holds a plain disk's keys in memory only, so a restarted file server has none: uploads pause and a read of a file whose bytes only the bucket holds fails with EIO in a mount (a file already in the file server's store or the mount's cache still reads) until Broods sends them again. The same EIO answers a read of an object that was changed or deleted in the bucket since the file server listed it, until the listing that read starts has finished. Core (`workspaceDisk` in `src/harness/sandbox/file-system-mount.ts`) remembers each plain disk's key expiry and every minute checks each disk used within the last 24 hours (a token's life), since a mount reads and writes through the file system and never through core: it sends new keys within 15 minutes of expiry, every hour for static keys (`keys`, `gcs`, `azure`), so a rotated env var reaches the file server within the hour, or when the disk's status reports them `expired` or `missing`. It only renews: a disk that answers 404 (its workspace was deleted) leaves the sweep and is never made again by it. That memory is core's own: after a core restart nothing renews a disk's keys until its workspace is used again, so once they run out (an hour) uploads of what a mount still writes pause until then; the writes stay on the disk. Any 502 from a plain disk, in core or the config plane, sends the keys again once and retries. A streamed write (`FileSystemDisk.forward`: the file routes, the upload links and a `worker` sandbox's calls) cannot be repeated, as its body is spent: it answers 503 with `Retry-After` and says that nothing was written. The config plane mints keys for each file action (`withStorageAccess`); the HTTP download routes ask the `aws/workspaceFiles.attach` Node action to do it.
- Validation refuses a BYO bucket unless: `auth.type` is one of its provider's (`managed` or no auth is valid only without `bucket`); every key (`r2` and `keys` access keys, `serviceAccountKey`, `accountKey`, `clientSecret`) is a single `${NAME}` env ref, indexed on the row (`r2AccessKeyEnv`, `r2SecretAccessKeyEnv` hold the first and second, whatever the type) so deleting an env var a workspace uses is refused; `r2` `endpoint` is the account's `https://<account id>.r2.cloudflarestorage.com`; `bucket` is not a platform bucket and `roleArn` is outside the platform AWS account; `auth.externalId` is absent; `prefix` is set and holds no `*`, `?`, `#`, backslash, control character, percent-encoding or `.` and `..` segment; `endpoint` has no user, query or fragment and is public `https` whose name resolves to public addresses only, which the file server checks when it connects (`ALLOW_PRIVATE_STORAGE_ENDPOINTS=true` on core and Convex allows private hosts such as MinIO on a self-hosted cluster). The config API, `broods deploy` and the canvas check on save; core and the config plane check again every time storage resolves.
- Every AssumeRole of an `assumeRole` role sends `ExternalId` = the account's `accounts.storageExternalId`: `broods-` plus 24 random bytes, minted on first need by `ensureStorageExternalId` (`model/storageTrust.ts`) and never accepted from a customer. One AWS principal assumes every customer's role, so this id is what keeps one account from reaching another's role (confused deputy). `GET /v1/account/storage-trust` and the dashboard show it with the principal and a trust policy.
- IAM side (`apps/core/sst.config.ts`, `CUSTOMER_STORAGE_ROLE_PERMISSIONS`): the core runtime user and `ConvexAwsRole` may `sts:AssumeRole` any role only when the call carries an `sts:ExternalId`, and are denied that for roles in the platform account.
- Every assumed session lasts one hour and allows object reads and writes on `bucket/prefix*` and `ListBucket` under that prefix only. R2: Convex decrypts the two env values and signs Cloudflare's temporary-credential JWT (`model/r2Credentials.ts`, HS256, `object-read-write`, one prefix, one hour). The parent secret never leaves Convex. Core finds the row through `storage.owner`, which only core stamps on its in-memory copy.
- Deleting the workspace, its stage or its account drops the plain disk from the file server and leaves the objects in the customer's bucket: the file server waits for pending uploads, then removes only its own state, and answers 503 while the bucket cannot be reached. Creating an existing disk id with another store answers 409. Ending a partitioned conversation deletes that conversation's files first, then purges its disk, so an issue that is opened again starts empty.

- A plain disk's status says in `plain.store_checks` (`put`, `large_put`, `copy`, `delete`) which writes its store refuses when another tool changed the object since the file server saw it. Where one is false, that change is lost unless the bucket keeps versions.
- A plain disk's status lists `not_mirrored` (names that cannot be object keys, kept on the disk) and `not_imported` (bucket keys the tree cannot take, kept in the bucket), at most 1,000 each with whole counts; the workspace status passes them on as `notMirrored` and `notImported`. `POST /v1/workspaces/{id}/relist` runs the file server's `POST /v1/disks/{id}/relist` through the `aws/workspaceFiles.relist` Node action, which mints the keys first. An `anonymous` disk gets no keys: `attachPlain` reads its status instead of sending credentials.

## Cutover import

Before the file system, a managed workspace kept its files as plain objects under `<namespace>/` (`fs-<hash>/`, and `fs-<hash>/<folder>/` for an isolated namespace) in the platform bucket. While `LEGACY_WORKSPACE_BUCKET` names that bucket on core and Convex, the first create of a managed disk (`FileSystemDisk.create`, which every create path calls) makes it with the file server's `import` source at that prefix: the files show at once, read from their objects by range, and copy into the store behind. The keys are platform keys scoped to the prefix (Convex: `ConvexAwsRole` with a session policy, `platformBucketKeys` in `model/aws.ts`; core: `SANDBOX_MOUNT_ROLE_ARN`, `shared/legacy-import.ts`; a self-host gives `LEGACY_WORKSPACE_BUCKET_ACCESS_KEY_ID` and `_SECRET_ACCESS_KEY` instead, and `LEGACY_WORKSPACE_BUCKET_ENDPOINT` for an S3-compatible store). Only the file server gets them, never a sandbox. Every create asks the disk's status first, so a disk that was purged is made over its old files again, and one made without an import, or done copying, imports nothing. An unfinished copy gets fresh keys at every create while the file server lacks valid ones, and the `refresh workspace import keys` cron sends them to every unfinished import every 20 minutes, since the file server keeps them in memory and they last an hour. A prefix with no objects makes an import that is complete at once; the workspace status leaves it out.

Each old object goes to one disk. A create gives the import the rule plain disks have, `exclude_patterns: ["*/fs-[0-9a-f]{40}/"]`, so the file server does not list, copy or delete the private folders inside for that disk; each one's own disk imports them. When the file server cannot list the old bucket, or Broods gets no keys for it, the call answers 503 `service_unavailable` naming the `LEGACY_WORKSPACE_BUCKET` settings, and the log has the cause. The file server keeps such a disk in state `listing` and refuses its files; Broods never opens it as an empty one either: a process with the old bucket's keys lists it first, any other answers the same 503. The first use of a workspace with no disk yet, a read or a checkpoint too, makes its disk over the old files the same way, never an empty one. That also holds while `LEGACY_WORKSPACE_BUCKET` is unset or names another bucket: before a first disk is made, Broods looks in the platform bucket (`FILESYSTEM_BUCKET_NAME`) for `fs-<40 hex>/` folders and answers the same 503 while there are any or the bucket cannot be listed. Core asks at its start and takes no request until the answer is no, every 10 seconds again with the reason in its log, so a rolling deploy keeps the old pod. A process that found none never asks again, so restart core and Convex after you correct a wrong `FILESYSTEM_BUCKET_NAME`; its core role and Convex keys need `s3:ListBucket` on that bucket. Each file call asks the disk's status first while the setting is set, and without it each process looks once per managed disk. Both also refuse one whose import does not have the rule, as an older file server makes it; `verify` and `deleteSource` refuse it too, as it holds other disks' old files, and such a disk is never deleted for it. The old path already names that disk, as neither the hash nor the disk id changed:

| Old path under `fs-<workspace>/`             | Disk                                    | Who opens it                          |
| -------------------------------------------- | --------------------------------------- | ------------------------------------- |
| `agent/fs-<agent>/…`                         | `<namespace>/agent/fs-<agent>`          | That agent                            |
| `users/fs-<conversation>/…`                  | `<namespace>/users/fs-<conversation>`   | That user token's conversation        |
| `agent/fs-<agent>/users/fs-<conversation>/…` | the two joined                          | That conversation with that agent     |
| `<alias>/fs-<conversation>/…`                | `<namespace>/<alias>/fs-<conversation>` | That channel conversation             |
| The same shapes, with no owner found         | none, listed as `unowned`               | Nobody                                |
| Everything else                              | the shared disk                         | Every agent and user of the workspace |

A subagent opens what core gave it before too: the user conversation's folder, its own agent's under `agent` isolation, else the shared disk, so what a channel conversation's subagent wrote is in the shared files.

A folder has an owner when its name is one core still gives: an agent the account has, `users/`, or the `partition.alias` of an agent's channel or an active channel record. A deleted agent's folder, a renamed alias and the older `channels/fs-…/conversations/fs-…` layout have none. If such a folder is opened again while the import is on, its disk imports it then. An account key still reads every disk through the files API. An own bucket is not imported: its files stay plain objects where they are. The shared disk hides the private folders from the start, owned or not, and the owner's first open makes a plain disk on the same objects. `workspace/legacyImport:status` lists them for an own bucket too, once the workspace was used, from what the file server answers as `hidden`: `waiting` until their owner opens them, `unowned` for good. The file server names at most 1,000 per disk; `unnamed` counts the rest. For the old bucket, `status` and `start` search it themselves, names only.

Two deletes take the old objects with them, each only those under the namespace it deletes and with keys scoped to it: the end of a partitioned conversation, whose disk would import them again when it reopens, and an account delete, for every workspace, also one in the trash or in its own bucket. In an own bucket nothing is deleted. The old objects go first, in up to three tries, and a disk goes only when none is left. An account delete that fails is repeated. A conversation whose folder could not be deleted keeps it, and core logs the error `Channel cleanup could not delete a conversation's folder` with the `namespace`. When a message came after the close, or the files still change, it logs the warning `Channel cleanup left a conversation's folder` with a `reason`. Nothing tries again until the next close. What the conversation's sandboxes had not saved is dropped, as at any end of a conversation. Closing the conversation again finishes it, or an operator does: `aws s3 rm "s3://$BUCKET/<namespace>/" --recursive`, then purge that disk (step 6). If core dies between the two, only the disk is left, without a log line, and a file its import had not copied yet does not open there. Core takes no webhook before the setting is there, so no conversation ends without it.

Nothing else deletes old objects on its own. A workspace purge (`?purge=1`) while `LEGACY_WORKSPACE_BUCKET` is set does not either: it deletes the file server's copy, answers `oldFilesKept: true`, and leaves the `<namespace>/` objects for the operator to delete by hand, as the workspace that `deleteSource` needs is gone. The operator actions in `workspace/legacyImport.ts` are internal functions, on no account route. Run the steps in `packages/convex`, with core's in-cluster address in `CORE` and `SERVICE_AUTH_SECRET` set: on core, past the gateway, that secret acts for any account. `broods workspace` reaches only your own. In bash, first define what the steps share:

```bash
rows() { # rows <table>: every row in <table>.all, one JSON object a line; fails when it did not get them all
  npx convex data "$1" --limit 8000 --format jsonl < /dev/null > "$1.all" && [ "$(wc -l < "$1.all")" -lt 8000 ] && return
  echo "$1: not all rows were read, STOP" >&2; return 1
}
api() { # api <account> <curl arguments>: a call as that account, its secret not in `ps`
  curl -sS -H @<(printf 'Authorization: Bearer %s\nX-Account-Id: %s\n' "$SERVICE_AUTH_SECRET" "$1") "${@:2}"
}
```

A list below is whole only when it ends with `end of list`. Without that line a call failed: nothing it shows, or does not show, counts. For a table of 8,000 rows or more, raise both numbers in `rows`. The `.all` files hold account data: delete them when you no longer need to go back.

1. Give core and Convex their new settings while the old version still runs, which ignores them: `LEGACY_WORKSPACE_BUCKET` (what `FILESYSTEM_BUCKET_NAME` names, which stays), `AWS_REGION`, `FILE_SYSTEM_URL` and `FILE_SYSTEM_ADMIN_SECRET` on both, `FILE_SYSTEM_TOKEN_SECRET` and `FILE_SYSTEM_MOUNT_ADDRESS` on core. For Convex: `npx convex env set`. For our core: `env` in infra's `kubernetes/charts/releases/core-dev.yaml` (`core.yaml` for prod), secrets in the Secret `core-dev-secrets`; its deploy restarts the old core. Our `deploy-convex.yaml` stops before the push when Convex has workspaces and lacks one of them, and the new core does not start while the old bucket has files that `LEGACY_WORKSPACE_BUCKET` does not name. Nothing checks core's `FILE_SYSTEM_*`: without them it starts, and every use of a workspace fails. Deploy the file server, the released v0.2.0 or later, before Convex and core get the new Broods (`file-system --version` shows the build, as `file-system 0.2.0 (<commit>)`): `docs/file-system-dev.md` in the infra repo for our dev, else `deploy/helm/file-system` in the file system's repo. Build the sandbox images with its `file-system`.

   A workspace over its plan's storage (`storageGb` in `model/planLimits.ts`), or over `WORKSPACE_MAX_BYTES` where Convex does not have `BROODS_MANAGED_SERVICE=true`, imports whole and then refuses every write that grows it. This lists those over `$limit` bytes, private folders counted in, which later count on their own. Run it with `limit=0` first: it must name every workspace that has files, or `$BUCKET` or the deployment is the wrong one. Then use the lowest cap, `limit=10000000000` for the free plan or your `WORKSPACE_MAX_BYTES`, and compare each hit with its own account's cap. Raise the plan or tell the owner first:

   ```bash
   ( set -o pipefail
     aws s3api list-objects-v2 --bucket "$BUCKET" --prefix fs- --query "Contents[].[Size, Key]" --output text > objects &&
       rows workspaceConfigs &&
       awk -v limit="${limit:?}" '{ split($2, path, "/"); size[path[1]] += $1 }
         END { for (name in size) if (size[name] > limit + 0) print name, size[name] }' objects > large &&
       jq -rs '.[] | [.accountId, ._id, .name] | @tsv' workspaceConfigs.all > list &&
       while read -r account workspace name; do
         hash=$(printf 'filesystem-namespace\0%s' "$account:$workspace" | sha256sum | cut -c1-40) &&
           { grep "^fs-$hash " large || [ $? = 1 ]; } | sed "s|\$| $account $workspace $name|" || exit 1
       done < list && echo "end of list" )
   ```

2. Release every sandbox that mounts the old bucket, through the old core. This ends its background jobs and loses its files outside the workspace. The `worker` sandboxes of [retired `disk` workspaces](#retired-disk-workspaces) are left alone:

   ```bash
   release() ( # release <time> [providers]: what was reserved before that time, then what still is
     before=$1 providers=${2:-daytona lambda sandbox vercel}
     old='.[] | select((._creationTime / 1000 | floor | todate) < $before)
       | select(.provider | IN($providers | split(" ")[]))'
     rows sandboxInstances &&
       jq -rs --arg before "$before" --arg providers "$providers" "$old"'
         | select(.ephemeral != true and .sandboxConfigId != null)
         | [.accountId, .sandboxConfigId, .reservationKey] | @tsv' sandboxInstances.all > list &&
       while read -r account sandbox key; do
         api "$account" "$CORE/v1/sandboxes/$sandbox/terminate" --json "{\"reservationKey\": \"$key\"}" || echo "no answer: $key"
       done < list &&
       rows sandboxReservations && echo && echo "still reserved:" &&
       jq -cs --arg before "$before" --arg providers "$providers" "$old"' | {provider, externalId, reservationKey}' \
         sandboxReservations.all && echo "end of list"
   )
   release "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
   ```

   Nothing may stay reserved but the dashboard's Apply sandbox, named `apply` in `sandboxInstances`: it has no sandbox config, so no call ends it, and it mounts no workspace. Delete any other at its provider by its `externalId`, or it goes on writing to the old bucket.

3. Stop core and wait until its last pod is gone, up to 90 seconds: `helm upgrade core-dev kubernetes/charts/app -n beeblast --skip-schema-validation --reuse-values --set replicaCount=0` for our dev release, `core` for prod. Not `kubectl scale`: a failed deploy goes back to Helm's last release, the old core. Nor push to infra's `main` without `[skip ci]` before step 4 is done, as its deploy starts the old core. Until then, about 10 minutes with CI, no agent, channel message or cron job runs.
4. Note the time, `stopped=$(date -u +%Y-%m-%dT%H:%M:%SZ); first=${first:-$stopped}`, and publish the images. Point core's values at the new MicroVM image (`MICROVM_IMAGE_IDENTIFIER`, and `MICROVM_IMAGE_VERSION` where pinned, as on prod). Deploy Convex, then core: a merge to `dev`, or "Promote dev to main" for prod, does both and starts one replica.
5. Release what a last run reserved, through the new core, or its jobs go on writing to the old bucket: `release "$stopped"`. Take new snapshots: older ones have no `file-system`.
6. Make the disks: `npx convex run workspace/legacyImport:start '{}'`. Run it again with `accountId` and `workspaceId` for each workspace in `failed`; nothing written since is lost. It answers for the first 100 workspaces and does the rest behind: step 7 shows those. To import a disk from the start, purge it with core stopped and run `start` at once. That throws away everything written to it since the cutover, its checkpoints too:

   ```bash
   curl -sS -w '%{http_code}\n' -X DELETE -H @<(printf 'Authorization: Bearer %s' "$FILE_SYSTEM_ADMIN_SECRET") \
     "$FILE_SYSTEM_URL/v1/disks/${disk:?}?purge=1" # it is gone only on a 2xx
   ```

7. Repeat until each `state` is `complete`, or null where nothing was imported, `waiting` is empty and no line says `FAILED`. `disks` is never empty: where it is, run `start` for that workspace. Only this shows what failed in private folders:

   ```bash
   rows workspaceConfigs &&
     jq -rs '.[] | select(.deletedAt == null and .config.storage.bucket == null) | [.accountId, ._id] | @tsv' \
       workspaceConfigs.all > list &&
     while read -r account workspace; do
       npx convex run workspace/legacyImport:status \
         "{\"accountId\": \"$account\", \"workspaceId\": \"$workspace\"}" < /dev/null > status &&
         jq -ce --arg workspace "$workspace" '{workspace: $workspace, waiting, unowned,
           disks: [.disks[] | {disk, folder, state: .import.state, errors: .import.errors,
             leftOut: .import.leftOut}]}' status || echo "$workspace: FAILED"
     done < list && echo "end of list"
   ```

   `unowned` folders belong to nobody and stay in the bucket. `errors` names old objects that changed or went away before their copy: such a file cannot be read (EIO) and holds the disk at `copying`. Delete the file, then copy the newer object in as in step 8 when there is one; one written only in part stays an error. Within about a minute the disk is `complete` and names the object in `leftOut`; step 10 never deletes it. An earlier checkpoint keeps the unreadable file.

8. Per workspace, list what was written to the old bucket after core first stopped and is missing. `$disk`, the shared one of step 7, is also the first folder of the old keys. The list also shows late files that were imported and that someone has deleted since, so ask the workspace's owner before you copy one.

   Nothing else may write to the workspace from this list to the last copy: core cannot refuse to replace a file that appeared in between. Agree a pause with its owner: no messages, API calls or dashboard edits, cron jobs off, outside mounts ended. Then end its sandboxes, as their background jobs write too. It is quiet when this prints the same numbers twice, a minute apart. Add the disk of every private folder that gets a copy, from step 7:

   ```bash
   for one in "${disk:?}"; do
     curl -sSf -H @<(printf 'Authorization: Bearer %s' "$FILE_SYSTEM_ADMIN_SECRET") "$FILE_SYSTEM_URL/v1/disks/$one" | jq -e .head_seq
   done
   ```

   The list:

   ```bash
   ( set -o pipefail
     aws s3api list-objects-v2 --bucket "$BUCKET" --prefix fs- --query "Contents[?LastModified>='${first:?}'].[Key]" --output text > late &&
       npx convex run aws/workspaceFiles:list \
         "{\"accountId\": \"$account\", \"workspaceId\": \"$workspace\"}" < /dev/null > files &&
       jq -r '.[] | select(.isFolder != true) | .path' files > present &&
       { grep "^${disk:?}/.*[^/]$" late || [ $? = 1 ]; } | cut -d/ -f2- |
       { grep -vxFf present || [ $? = 1 ]; } && echo "end of list" )
   ```

   Copy these paths in with `copy_in <path>`. Leave the rest, imported or written since; after going back compare it, as the old version may have changed a file. An own bucket is listed again by itself every 5 minutes.

   ```bash
   etag() { # etag <path>: the version of the file on the file system, or `none` when there is no such file
     api "$account" -I "$CORE/v1/workspaces/$workspace/file?path=$(jq -rn --arg path "$1" '$path | @uri')" | tr -d '\r' |
       awk 'NR == 1 { code = $2 } tolower($1) == "etag:" { tag = $2 }
         END { if (code == 404) print "none"; else if (code == 200 && tag) print tag; else exit 1 }'
   }
   copy_in() ( # copy_in <path> [etag]: a new file, or one in place of exactly that version
     set -o pipefail; trap 'rm -f part answer' EXIT; match=()
     [ -z "$2" ] || match=(-H "If-Match: $2")
     no() { echo "NOT copied: $1" >&2; exit 1; }
     node -e 'const path = process.argv[1]; process.exit(path === path.trim().replace(/^\/+|\/+$/g, "") ? 0 : 1)' -- "$1" ||
       no "core would change the name '$1', use mount_in"
     size=$(aws s3api head-object --bucket "$BUCKET" --key "${disk:?}/$1" --query ContentLength --output text) || no "$1"
     [ "$size" -le 67108864 ] || no "$1 is over the 64 MiB of one call, use mount_in"
     aws s3 cp --only-show-errors "s3://$BUCKET/$disk/$1" part && [ "$(wc -c < part)" -eq "$size" ] &&
       [ "$(etag "$1")" = "${2:-none}" ] &&
       api "$account" -T part "${match[@]}" -w '\n%{http_code}\n' \
         "$CORE/v1/workspaces/$workspace/file?path=$(jq -rn --arg path "$1" '$path | @uri')" > answer &&
       tail -1 answer | grep -q '^2..$' && echo "copied: $1" && exit
     echo "NOT copied: $1, which is now at version $(etag "$1")" >&2; cat answer 2> /dev/null; exit 1
   )
   ```

   A file over 64 MiB, or with white space at either end of its path, goes in through a mount in the same pause. That needs Linux with `fuse3` and the server's `file-system`, and the mount address in `MOUNT`. `token` needs the server's `FILE_SYSTEM_TOKEN_SECRET`, or let it run that command in the server's pod. Leave out `--tls` when the server has none. Saving may take 1800 s, enough at 5 Mbit/s for the 1 GiB a mount can hold unsent: raise it for a slower line, and the 14400 s of the token when the download takes hours. Ctrl-C takes the copy back, for which the mount first sends what it holds; a second one stops that and prints what to run later.

   A file in a private folder belongs on that folder's own disk, never on the shared one, where everyone in the workspace can read it. So name the folder too, as step 7 prints it: `mount_in agent/fs-…/big.bin agent/fs-…`. One in `unowned` has no disk: its files stay in the bucket. So does a path no disk can hold, with an empty, `.` or `..` part, and a shared file below an `fs-<40 hex>` folder at another depth (`a/b/fs-…/x`), refused with `no disk found`. To replace a file that is there, compare the two, rename it, copy, and delete the renamed one only after `copied`.

   ```bash
   token() { file-system token "$1" 14400; }
   mount_in() ( # mount_in <path> [private folder]
     no() { echo "NOT copied: '$path', $1" >&2; exit 1; }
     path=$1 folder=$(sed -nE 's#^((.*/)?fs-[0-9a-f]{40})/.*#\1#p' <<< "$1") id=${disk:?} rest=$1
     [ "$folder" = "$2" ] || no "its private folder is '$folder'"
     if [ "$folder" ]; then
       rest=${path#"$folder"/}
       id=$(npx convex run workspace/legacyImport:status \
         "{\"accountId\": \"$account\", \"workspaceId\": \"$workspace\"}" < /dev/null |
         jq -er --arg folder "$folder" '.disks[] | select(.folder == $folder) | .disk') || no "no disk found for '$folder'"
     fi
     trap : INT; umask 0; root=$(realpath "$(mktemp -d)") || no "no temporary folder"; to="$root/$rest"; part= ok=
     FILE_SYSTEM_TOKEN=$(token "$id") file-system session up --server "${MOUNT:?}" --tls "$root" || { file-system session down --clear "$root"; no "no mount"; }
     [ "$(realpath -m "$to")" = "$to" ] && [ ! -e "$to" ] && mkdir -p "$(dirname "$to")" && part=$(mktemp "$to.XXXXXX") &&
       size=$(aws s3api head-object --bucket "$BUCKET" --key "$disk/$path" --query ContentLength --output text) &&
       aws s3 cp --only-show-errors "s3://$BUCKET/$disk/$path" "$part" && [ "$(wc -c < "$part")" -eq "$size" ] &&
       file-system session flush --timeout 1800 "$root" && mv -nT "$part" "$to" && [ ! -e "$part" ] && ok=1
     [ "$ok" ] || rm -f "$part"
     file-system session down --clear --timeout 1800 "$root" || no "not saved: run 'file-system session down --clear --timeout 1800 $root' once the server answers, before the pause ends, then the late list again"
     [ "$ok" ] || no "see above, or it is there already"
     echo "copied: '$path' to disk $id"
   )
   ```

   After the last copy, still in the pause, run the list again: only the paths you left out on purpose may remain. One of them is a name that is a folder on the disk: its old object stays in the bucket.

9. Check the copies: `npx convex run workspace/legacyImport:verify '{"accountId": "…", "workspaceId": "…"}'` only compares. Every disk must say `verified: true`; `[]` means that nothing was imported. `mismatched` names an old object written again after its copy. Note `etag <path>` first, then compare the two. When the old bucket's is the right one, `copy_in <path> '<etag>'` replaces exactly the version you compared, in a pause as in step 8. It stays `mismatched`, so step 10 refuses the workspace. Tell users to reload an open dashboard.
10. Delete old objects only for a workspace whose owner asked: `workspace/legacyImport:deleteSource`, same arguments. It refuses when a disk does not verify. An old object changed or removed since its copy blocks it for good: delete that workspace's old objects by hand.
11. First deal with the workspaces in the trash, which step 7 leaves out: one brought back later still needs its old objects while its import is unfinished. This lists them:

    ```bash
    rows workspaceConfigs && jq -cs '.[] | select(.deletedAt != null) | {accountId, workspaceId: ._id}' workspaceConfigs.all &&
      echo "end of list"
    ```

    Bring each `$row` back and take it through step 7, purge it, or wait until its 7 days are over:

    ```bash
    npx convex run aws/workspaceFiles:restore "$row"
    npx convex run workspace/configs:purge "$row"
    ```

    Core does not start without the setting while the bucket holds a `fs-<40 hex>/` folder, also an `unowned` one or a purged workspace's. The first command lists the files still there, also those copied in by hand: deal with each. Once it prints only `end of list`, or `None` before it, the second removes the empty folders. Then unset the setting.

    ```bash
    aws s3api list-objects-v2 --bucket "$BUCKET" --prefix fs- --query "Contents[?!ends_with(Key, '/')].[Key]" --output text &&
      echo "end of list"
    aws s3 rm "s3://$BUCKET/" --recursive --exclude '*' --include 'fs-*/'
    ```

### Going back

Going back deletes nothing, but hides files both ways: the old version shows the files as at the cutover, and what it writes stays hidden after the next way forward until step 8. A workspace whose old objects were deleted has none there. An own bucket shows both sides' files once listed again.

1. Copy out what is needed from the new version: `api "$account" -f -o <file> "$CORE/v1/workspaces/$workspace/file?path=<path>" && echo saved`. Without `saved` the file is missing or cut short.
2. Release every sandbox but the `worker` ones, which hold no mount and may hold a retired `disk` workspace's only files: `release "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "cloudflare daytona e2b lambda sandbox vercel"`.
3. Bring back the workspaces in the trash, as in step 11 above: the old version has no trash and would show them. One whose purge stopped half way is refused, as disks of it are gone. The first command of step 11 now lists only those: finish each purge with the last one.
4. Stop core as above. Convex refuses the old schema while a row has a field that schema does not know, and names the row. This takes those fields out and keeps the rows, with two exceptions. All file links end, as the old version would answer an upload or preview link as a download, and a link from before a restore would work again. And the last night's memory changes can no longer be undone, as their undo copies are of files the old version does not show. The `.all` files are what the tables held; a dashboard change made in those seconds is lost. The first `rewrite` stops them all, before any change, while a workspace is in the trash. After any other stop, put the `.all` files aside, as the next run writes them anew, and run all five again:

   ```bash
   rewrite() { # rewrite <table> <jq filter>; an empty table is left alone
     rows "$1" && { [ ! -s "$1.all" ] ||
       { jq -cs "map($2)[]" "$1.all" > "$1.jsonl" && npx convex import --table "$1" --replace -y "$1.jsonl"; }; }
   }
   rewrite workspaceConfigs 'if .deletedAt then error("in the trash: " + ._id) else del(.deletedAt, .fence, .forkedFrom, .pending, .trashedDisks) end' &&
     rewrite sandboxReservations 'del(.mountRoot, .mountSub, .unsavedSince)' &&
     rewrite workspaceDownloadTokens 'empty' &&
     rewrite runtimeAsyncToolResults 'del(.jobWatch)' &&
     rewrite dreamFiles 'select(.diskIdentity == null)' && echo "all five are rewritten"
   ```

5. Point core back at the old sandbox images, `MICROVM_IMAGE_IDENTIFIER` and `MICROVM_IMAGE_VERSION` first: the new ones refuse the old mount. Keep `$first` from the first cutover for the next step 8. Only after `all five are rewritten`, deploy the old Convex, then the old core.

Two kinds of config pass the old schema, but the old version does not run them as they are:

- A workspace whose own bucket is on `gcs` or `azure`, or has the auth type `keys` or `anonymous`: the old version refuses every use of it, and no canvas with its card saves. Its files stay in the bucket. Take the card off the canvas, or delete the workspace before step 3 and purge it.
- A `daytona` sandbox config made or edited on the new version has no `options.mountAwsS3Buckets`, without which the old version mounts no workspace on Daytona. Set it to `true` again, and `options.s3Endpoint` if it had one.

Step 4 also takes off the number of a workspace's last delete or restore, which its disks keep. After the next way forward deletes, purges and restores work at once, as their number is the time. Only a conversation that closes keeps its folder, in a workspace that was ever deleted or restored before, until that workspace is deleted or restored again.

After the next way forward Broods no longer knows which workspaces are forks. The file server still does: the purge of a workspace whose forks are left answers "The purge did not finish" and leaves it in the trash, and the forks go on working. Purge the forks first, then repeat it.

### Retired disk workspaces

A workspace stored with `storage.provider: "disk"`, from before the file system, is not imported. Its only files are those its persistent `worker` sandbox keeps in the Worker's R2 bucket, and ending that sandbox deletes them. The new core refuses to, and the workspace goes only with a purge. The best time to copy them out is before the deploy, with an agent that still runs on the workspace.

After the deploy, every use of the workspace answers that `"disk"` was removed. Its canvas card says "Storage removed" and the rest of the canvas still saves (an agent that uses it still shows "Healthy", though none of its runs starts), a closed conversation leaves it alone, and the sandbox sweep keeps its sandbox. To copy the files out:

1. List these workspaces: `npx convex run workspace/configs:listStorageRuleViolations '{"paginationOpts": {"numItems": 100, "cursor": null}}'`. It reads 100 workspaces a call, so an empty `violations` is not the end: go on with its `continueCursor` as `cursor` until `isDone` is true.
2. Find the sandbox: the `sandboxReservations` row with provider `worker` whose `reservationKey` is the workspace's namespace (`workspaceNamespace(accountId, workspaceId)`), or starts with it for a workspace with private folders. Its `externalId` is the id to call.
3. Run commands in it through the Worker. Every field is required, and `script` is just-bash, which has no `tar`:

   ```bash
   curl -X POST "$CLOUDFLARE_WORKER_URL/v1/sandboxes/$EXTERNAL_ID/exec" \
     -H @<(printf 'Authorization: Bearer %s' "$CLOUDFLARE_WORKER_API_KEY") -H "Content-Type: application/json" \
     -d '{"script": "find . -type f", "args": [], "cwd": "/workspace", "env": {}, "timeoutMs": 60000, "outputLimitBytes": 1048576, "enableInternet": false, "persist": true}'
   ```

4. Read each file as `base64 -w 0 <path>`. An answer holds 1 MiB and says `"truncated": true` past it, so read a larger file in parts: `head -c 700000 <path> | tail -c 700000 | base64 -w 0`, then `head -c 1400000`, and so on. For the last part, `tail -c` takes what is left of `wc -c <path>`. Compare `md5sum <path>` at the end.
5. Take `storage` out of the config, for example with `PATCH /v1/workspaces/<id>` and `{"config": {"storage": null}}`. The workspace starts as an empty file system disk, and the sweep releases the old sandbox, with what it still holds, within 7 days.

## Dashboard Files panel

The Files tab lists and mutates the workspace's files through Convex file actions (`packages/convex/workspace/filesPublic.ts`). API uploads go through a Convex upload URL instead, one `uploadGrants` row each, at most 20 open per account per hour; blobs no file references are deleted after a day.

```mermaid
sequenceDiagram
  participant D as Files tab
  participant CV as Convex file actions
  participant B as File system disk

  D->>D: paint cached tree from sessionStorage
  loop every 15 s while visible, and on focus
    D->>CV: list, with the isolated folders open now
    CV->>B: GET files, one recursive call per disk
    B-->>CV: entries
    CV-->>D: tree, an older answer never overwrites a newer change
  end
  D->>CV: upload action, base64, 512 KiB cap
  CV->>B: PUT file
  B-->>D: pending row confirmed
```

- Rename and delete update optimistically and restore server state on failure. File contents and download links are never cached.
- An agent write shows within seconds, as soon as the mount shares it.
- The file server has no presigned URL. `GET /v1/workspaces/:id/files?path=` returns a `/v1/downloads/:token` path valid for 5 minutes and `POST /v1/workspaces/:id/download-links` mints one valid 24 hours by default and at most 30 days, both stored in `workspaceDownloadTokens` and revoked with the workspace or account (`packages/convex/workspace/files.ts`). A restore of the workspace brings no link back, for a download, an upload or a preview: one made before the record's `fence`, the time of its last delete or restore, stays refused. Core redeems `/v1/downloads/:token` and `/v1/uploads/:token` and streams the bytes from the file server, of any size and with `Range` (`src/workspace-files.ts`). Both answer a path, and the caller joins it to the API's public address, which Convex does not know: its own site host serves no links behind the edge. Without an edge in front, the config plane redeems a download itself, up to the 20 MiB a Convex HTTP action answers (`packages/convex/config/routes/workspaceFiles.ts`). Both refuse a disabled account's links.
- An isolated agent's, user's or conversation's folder is a disk of its own. The panel names each from the labels of `GET /v1/disks?prefix=` and asks for its files only while the folder is open; the files API lists those under the asked `prefix`, eight disks at a time. A write into such a folder while it has no disk is refused (404) on every files route, as is a checkpoint of it: on the shared disk the file would disappear behind the folder's own disk once a run makes that. Reads and deletes then ask the shared disk, which never holds such a folder: it shows and reads only once it has its disk.

## Sessions and memory

`Session` in `src/harness/session.ts` owns the runtime path. What one turn reads and writes:

```mermaid
sequenceDiagram
  participant H as handler.ts
  participant S as Session
  participant CVX as Convex
  participant B as File system disk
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
  Tool -->|"write or remove memory/slug.md,<br/>rewrite MEMORY.md, admin API"| Disk[("disk memory/")]
  Disk -->|"next turn, admin API"| Load["Session.loadMemoryFile"]
  Load --> Prompt["system prompt<br/>memory index block"]
```

`Session.loadMemoryFile` reads `memory/MEMORY.md` over the admin API with one ranged read of 1 MiB, so a workspace with no sandbox still serves memory. A conversation reuses its last read (an in-process map in `session.ts`, at most 512 entries) until 5 minutes pass without a model call, the history is compacted, or an hour has passed, so a memory write never breaks the cached prompt mid-conversation.

[Dreaming](../guides/memory-and-sessions.md#dreaming) rewrites the same files at night, over the same admin API:

```mermaid
sequenceDiagram
  participant C as Convex agent/dreams.ts
  participant D as core harness/dream.ts
  participant M as agent's model
  participant Disk as disk memory/

  C->>D: POST /v1/dreams, one per agent with dreaming on
  D->>C: begin: which chats are new
  D->>C: read each chat, resolve its folder as its run does
  loop each memory folder
    D->>Disk: read every memory
    D->>M: readers take notes when the chats are too long for one call
    D->>M: one writer returns the edits as JSON
    D->>C: saveFiles: the undo copies
    D->>Disk: write each file on the version just read, then the index the same way
  end
  D->>C: finish: changes and tokens
```

- The model has no tools here. It returns edits and core applies them, only to names inside `memory/`.
- One writer per folder in a dream, because two writers lose each other's facts. Two agents on one workspace each dream over it, and each write names the version it read, so the newer file stays. The index is read and written again when another save came between. A line someone wrote since the dream read it stays, in an undo too.
- A memory is removed only when every save of the same dream landed, since a merge moves its facts into one of them.
- A dream does not bring back a closed conversation's folder: it skips a `conversation` folder that has no disk, and undo answers `409` when no folder it changed is left. A conversation that opens again gets a new disk with the same id, which must not get the old one's memories. So a dream compares the disk's `identity` before it writes, and stores it with the undo copies (`diskIdentity`), which undo compares. While a workspace the dream changed is in the trash, undo answers `409` and keeps the copies, so it works again after a restore.
- Core runs two dreams at once and answers `503` to the rest. The nightly sweep asks again every two minutes for 12 hours.
- `begin` reads the agent's rows in `taskUsage`, so a chat counts as new when a run in it finished. A subagent's chat is left out: it may act for one user of its parent, and its key does not say which. So is a scheduled job with `context: "inherited"`, which answers from another conversation.
- `dreamFiles` holds the undo copies of the newest dream only. A row still `running` after an hour is marked failed by the next `begin`, and the next night covers the same chats. After three failed dreams that used tokens, those chats are given up.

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
- With a workspace, every `load_skill` re-stages a fresh copy to `.claude/skills/<name>` and mirrors it to `.agents/skills/<name>` (`SKILL_CANONICAL_DIR`, `SKILL_MIRROR_DIRS` in `src/harness/skills.ts`), writing the new files before it deletes stale ones, so a run that reads the skill meanwhile never finds it missing. No sandbox mounts the skills bucket; the staged copy on the workspace's disk is how scripts reach one.
- Script files (`.sh`, `.bash`, `.zsh`, `.py`, `.js`, `.mjs`, `.ts`) are staged executable.
- `src/shared/skills.ts` and `packages/convex/model/skillRules.ts` validate: names of lowercase letters, digits and hyphens, at most 64 characters, no `anthropic`, `claude` or XML tags; text files only, 5 MiB each, 30 MiB per bundle, any number of files (`packages/convex/model/skillLimits.ts`). The backend refuses Node action arguments over about 6 MiB of JSON (its error says 5 MiB), so the CLI sends skill files base64 inside the manifest only up to `MAX_CLI_SKILL_SYNC_BYTES`, 4 MiB across all skills. Past that, `BroodsSyncClient` uploads the largest skills first, each as one blob of its files' bytes back to back (`POST .../stages/{stage}/skill-uploads`, an upload grant of kind `skill`), and sends that skill's files without `contentBase64` plus `filesStorageId`. The config plane claims the blob (`claimUploadedBlob`, which refuses one over 30 MiB before any read), and the Node actions read it from file storage, check every file's `sha256`, write the skill to S3 and split it into the canvas files; the sync deletes the blob when it ends, pass or fail. `SKILL.md` carries a hash of every file's path and `sha256` as S3 metadata, and is deleted first and written last, so a replace that failed part way leaves no hash. A skill sent inline is written only when the bucket or the project's canvas files hold other bytes than the ones sent, compared by S3 ETag and by `sha256`, so an unchanged deploy leaves `SKILL.md` in place; one Node action checks every inline skill at once. A skill past the inline budget whose definition matches what the stage last synced is sent with no content and no upload. Before it claims the stage's revision, the config plane checks that hash and the project's canvas files against the declared files, and answers 409 `skill_upload_required` with the differing skills in `skills` (another stage, the dashboard or a failed sync changed them); the CLI uploads only those and sends the manifest once more, with the same revision. It checks again once it holds the stage, so a sync of the same stage that replaced a held skill in between gets the same 409, after the revision moved. A stage-scoped project key that names a skill another stage manages is refused before either check. Two syncs that write the same skill name at the same moment, from two stages, can leave the skill holding a mix of both files while `SKILL.md` carries one hash; it stays mixed until the next sync that changes the skill. A GitHub import (`source: "github"`) downloads the archive inside the action, so only the 30 MiB bundle limit applies to it.
- Skill CRUD is Node actions in the config plane (`packages/convex/config/http.ts`, `packages/convex/model/skills.ts`). There is no Convex skills table. Editing a skill goes through an editable workspace and the file tools, never `load_skill`.

## Checkpoints

A checkpoint is a file system snapshot of the workspace's base disk, or with `?folder=` of an isolated folder's disk, which is the one a run in that folder takes (`harness/workspace-checkpoints.ts`) (`packages/convex/model/workspaceCheckpoints.ts`, on `FileSystemDisk` in `model/fileSystem.ts`). The config plane serves `/v1/workspaces/{id}/checkpoints` straight from its HTTP action (`config/routes/workspaceCheckpoints.ts`) and the History tab calls the same model through `workspace/filesPublic.ts`; neither mints storage keys, since only a managed disk has checkpoints.

- The file server's routes are `POST|GET /v1/disks/{id}/snapshots`, `DELETE /v1/disks/{id}/snapshots/{name}`, `POST .../{name}/restore?save_as=` and `GET /v1/disks/{id}/diff?from=&to=`. Broods checks the name first, so a refusal names a checkpoint, not a snapshot.
- Restore is one file server call: `save_as=before-restore-<UTC time>-<random>` has the file system snapshot live and restore in one step, so no write lands between the two and is in neither. A refusal (404, 409, 503) changed nothing. Any other failure may have restored, so the safety checkpoint is not deleted then and the error names it. After a turn checkpoint and after a restore, `pruneAutomaticCheckpoints` deletes all but the newest `AUTOMATIC_CHECKPOINTS_KEPT` (20) checkpoints named `turn-<time>-<random>` or `before-restore-<time>-<random>`; any other name is never pruned, and nobody else may take one that starts with `turn-` or `before-restore-`. A restore works while sandboxes have the disk mounted: the file server has the writers send what they hold, applies the checkpoint as one commit, and every mount reloads to it within about a second. A writer that does not answer within 45 s makes the file server answer 503, which Broods passes on as a retryable error.
- An own-bucket workspace answers 409 before any file server call: the file server refuses snapshots on a plain disk.
- A fork (`POST /v1/workspaces/{id}/checkpoints/{name}/fork`, `forkWorkspace` in `model/workspaceCheckpoints.ts`) makes a new workspace row in the source's project and stage with its config (`managedBy: "api"`, or a canvas save would delete a row no node shows). The row reads as gone (`pending: "creating"`) until its disk is there, so nobody can write to it before. Then `POST /v1/disks/{source}/branches {"new_disk", "from_snapshot"}` makes its disk a file system branch at the checkpoint; a fork that fails, or whose call dies, is purged. A branch reads the data of every disk it descends from, so the file server refuses to purge those while it exists: the fork's row names them (`forkedFrom`), and a purge of one answers 409 with the forks' names before it touches anything.

## Metering and deletion

- The nightly storage snapshot (`packages/convex/aws/storageMeter.ts`) lists the file server's disks with what they hold once per run (`GET /v1/disks?usage=1`), and bills each managed workspace the bytes of its disks. An own-bucket workspace is not listed: its files are the customer's to pay for.
- Deleting a workspace, a stage or an account deletes every disk with the workspace's prefix (`destroyFileSystemWorkspace`); ending a partitioned conversation purges that conversation's disk, unless a message came after the close (`readBeforeClose`: after the last one there was as the close arrived, or more than a minute after the time the provider gives for the close) or the workspace is in the trash (core logs that, and a restore brings the folder back with the rest). A delete is a `DELETE /v1/disks/{id}`, which moves the disk to the file server's trash: closed, data kept, purged after 7 days. `DELETE /v1/workspaces/{id}?purge=1` (`deleteWorkspace(id, { purge: true })` in the SDK) and the end of a conversation send `DELETE ?purge=1`, which deletes now. The record keeps how many disks went to the trash (`trashedDisks`), so a restore of a managed workspace that would miss any brings none back, says how many are missing and leaves it in the trash. The file server refuses to delete a disk a mount still holds (409), and keeps a writer 5 s after its connection drops, so a delete retries a 409 for 15 s, and a 503 too: a purge that waits for the bucket. Opening a folder whose purge is not through ends that purge first and then makes the folder new (`#make`), so a conversation that reopens can go on at once. Only when the purge still waits for the bucket does it answer that the folder is being cleared and to try again.
- Every way to delete one workspace (API, SDK, CLI, canvas, `deploy --prune`) goes through `trashWorkspace` in `workspace/configs.ts`: from that mutation on the record reads as gone, its mount tokens are listed as revoked, and its disks follow. A purge sets `pending: "purging"` on the record, which nothing takes back. What the file server does not answer is left to `purgeDeleted`, which ends the workspace's sandboxes and looks for disks again eight times over two hours, as a run admitted before may still make one. Each pass first schedules another for 15 minutes later and calls it off at its end, so one whose action dies ends nothing. For a purge it goes on until every disk is gone, and only then the record goes. A stage delete removes the records and leaves the disks to those same passes.
- A request to the file server can arrive late: a disk's `DELETE` after its workspace was restored would take files written since. So each delete, purge and restore raises the record's `fence` in the mutation that changes its state, and sends it (`?fence=<n>`). The number is the time in ms, or one more than the last where that is higher, so a record that lost its number still sends one above any before. The file server keeps the highest one per disk and refuses a lower one with 409 `fenced`. A purge that a disk refuses so is not done: the record stays, and each pass says so in the log and tries again. Repeat the purge to get through: a repeat raises the `fence` and starts its own passes, also where the first ones never ran, and the older passes end by themselves. A restore (`aws/workspaceFiles.ts`) sends `POST /v1/disks/{id}/undelete?fence=<n>&before=<ms>` to every disk of the workspace, those a delete never reached too, and the record is live again only when all have answered. `before` ends every token the delete listed as revoked. A pass asks for the record's fence after it has listed the disks, so it leaves one made since a restore alone. The list also says the file server's own time (`now`), and each delete names the ms after it (`made_before=<ms>`), so no two clocks are compared. The file server refuses the delete of a disk made at or after that with 409 `changed`: a folder that was purged and made again since has the id of the old one but never saw its fence. A disk that is left so is logged, and a purge or the delete of an account fails with it and is tried again. While the workspace is still deleted, the next pass takes such a disk too. A restore that dies on the way is given up after 15 minutes: the workspace is still in the trash, for 7 more days. The 7 days never end while a restore is under way (`expireTrashed`).
- A daily sweep (`sweepOrphanDisks`) finds every `fs-` disk whose workspace record is gone and schedules itself 24 hours later with those ids; that run moves to the trash only the ids it finds orphaned again. So a disk goes only after two sightings at least a day apart, and stays undoable 7 days after. It lists the disks before the records, and a disk is only ever made for a workspace that exists, so a workspace made during the sweep is in the second list. A disk names no deployment, so the sweep runs only while `FILE_SYSTEM_SWEEP_ORPHAN_DISKS` is `true` on Convex, which an operator sets only when the file server serves this deployment alone; otherwise it lists nothing and deletes nothing.

## Future external storage

Other S3-compatible stores (MinIO, Wasabi, B2) need scoped credentials Broods can mint, as R2 has; `endpoint` is already in the contract. Any of them would be another plain disk store, behind the file server, never a second path to workspace files.
