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

- Door one, the mount: a `machine`, `sandbox`, `daytona`, `vercel` or `lambda` sandbox mounts the disk (`sandboxHoldsWorkspace` in `packages/convex/model/sandboxProviders.ts`). Core makes the disk ready, mints a mount token (`mintByeolToken` in `src/harness/sandbox/byeol-mount.ts`, the format of Byeol's `verify_token`) and runs `byeol session up` (`mountWorkspace` in `src/harness/sandbox/byeol-session.ts`). A machine runs it before each command, at `~/.broods/workspaces/<disk>`; `sandbox`, `daytona` and `vercel` run it as a setup command of its own at `<workspaceRoot>/<namespace>`. The token rides only the env of that command. Byeol keeps it with the cache and the log in `.<name>.byeol` (mode 0700) beside the mount, never in it. The agent's command then runs through `byeol session exec`. A `lambda` MicroVM mounts by itself: core sends the server, disk and token in the `/run` hook payload (`byeolMountTarget`), and the image runs the same commands (see [sandboxes](sandboxes.md)). `BYEOL_MOUNT_ADDRESS` is the `host:port` a sandbox dials; `tls://host:port` makes it dial TLS. Each image needs a `byeol` that knows `byeol session`, `fusermount3` on its `PATH`, and FUSE; an image without them fails the command with a sentence that says so.
- A token lasts 24 hours and says it is for a mount (`aud: "mount"`, the only audience Byeol's mount port takes) and when it was issued (`iat`). The mount reads its token on every reconnect and again a minute before it expires, and the server ends a connection 5 seconds after its token's expiry. Every command hands the mount a fresh one, so it has 24 hours of token after the last command and is never replaced for a token. That also brings back a mount whose token a workspace delete revoked, once the workspace is restored: until then it answers nothing. A mount for another server, disk or `sub`, as in a fork or on a computer whose daemon was restarted, saves what it holds and is replaced; while it cannot save, the command fails and can be tried again. A `lambda` VM gets a new token from core at most every 12 hours of use (`POST /workspace/token`). A background job that keeps writing more than 24 hours after the last command (12 on `lambda`) loses its mount when the token runs out.
- Every token names one session (`sub`), and Byeol drops what a mount had not shipped when it comes back under another one, so a mount keeps its `sub` for as long as it lives: the sandbox id for `sandbox`, `daytona`, `vercel` and `worker`, a random one for a MicroVM (made before the launch, kept as `mountSub` on its `sandboxReservations` row and used by every later token) and for a computer (one per daemon process, kept with the workspaces it mounted in Convex's `machineMounts`, written before the token is minted). Deleting an ephemeral sandbox, releasing a reserved one and replacing one found gone send `POST /v1/disks/{id}/revoke {"sub": "<session>"}` (`revokeSandboxTokens` in `byeol-mount.ts`), so a token copied out of the sandbox stops working with it. Best effort: a failure only logs. An ephemeral `worker` token dies with its command and is not revoked. A computer's session ends when its key or its sandbox record is removed, when core refuses its daemon, and when another daemon takes the record over; Convex sends that revoke itself (`sandbox/machineMounts.ts`), again for hours while Byeol does not answer, so it holds with core down or restarted. A daemon that only disconnects, such as on a laptop asleep, keeps its session, as a revoke would drop its unsent writes; its tokens then end with their 24 hours. A daemon that comes back to a restarted core with a login that no longer opens anything cannot be told apart from a stranger, so its session is one that lives out the 24 hours too.
- A managed disk is made with `limits` (`workspaceDiskLimits` in `harness/plan-limits.ts`): `bytes` is the plan's storage cap on the managed service, else the operator's `WORKSPACE_MAX_BYTES`, and `inodes` the operator's `WORKSPACE_MAX_INODES`; both are off by default and an own-bucket disk has none. Core sends them with every token it mints. A write past either is refused with EDQUOT on a mount and 507 over HTTP, which `ByeolDisk` throws as "The workspace is full: …" and a worker command fails with; `bash` adds the same words after a command whose output says `Disk quota exceeded`. The config plane sends the same limits with every managed disk it makes (`workspaceDiskCaps` in `model/planLimits.ts`), so an operator sets both variables on core and Convex.
- Disabling an account (the first step of its delete, `DELETE /v1/account`) revokes its workspaces' tokens: core calls `POST /v1/disks/{id}/revoke` with `{"before": <now + 1 s>}` on each of their disks, which refuses every token issued before then (one minted this second too) and ends the live mounts holding one within Byeol's 5 s token grace. Every disk delete (`ByeolDisk.destroy`: a workspace, an account, a conversation's disk, the orphan sweep) revokes the same way first, so a live mount stops writing, and waits up to 15 s for its lease to go. It is best effort, three tries, and never stops the delete (`revokeAccountWorkspaceTokens` in `src/accounts/cleanup.ts`).
- A `/v1/byeol` file call of a Worker comes through the edge on a router of its own with no per-address limit, as all Workers share a few addresses; the token is the gate. While an operator rotates `BYEOL_TOKEN_SECRET`, core also takes a files token signed with `BYEOL_TOKEN_SECRET_PREVIOUS`. A call that Byeol refuses (missing, permission, full, changed) is the shell's to handle; one it does not answer (429, 5xx, a dead token, no connection) stops the command and fails it, since a shell would take it for a missing file and `cat x || echo default > x` would overwrite x.
- A `worker` sandbox has no FUSE: its just-bash shell mounts the disk as a filesystem over the file API instead, through core (see [sandboxes](sandboxes.md#worker)). Core mints it a token like a mount's, for that disk, that lasts as long as the command.
- Networking: a workspace sandbox reaches the Byeol host whatever its `network` says. Vercel and workdir allow-lists get the host (an IP as `/32`), and Daytona, which enforces CIDRs only, gets the host's resolved addresses.
- Door two, the admin file API: `ByeolDisk` is the one client, for core (file tools without a sandbox, media links, inbound attachments, the memory index, skill staging, cleanup) and the config plane (`model/workspaceFs.ts`: the Files panel and `/v1/workspaces/{id}/files`). A rename is one `POST /v1/disks/{id}/rename`, one commit, so a mount sees the whole move at once. Files it makes are mode 0666 (0777 for a skill script) so the sandbox user can edit them; a write with `mode: "keep"` sends no mode, so a file that exists keeps its own (the `write` tool and a worker shell overwrite that way); folders it makes take the owner and mode of their parent. A delete is one call that Byeol refuses on a folder with entries (409, `directory not empty`), so `rmdir` never removes a file another writer added after it looked.
- A read answers the file's version in `x-byeol-version`, and a write, delete, append, chmod or rename can name it as `if_version`: Byeol answers 412 when the file changed since, which `ByeolDisk` throws as `ByeolChangedError`. The `edit` tool and the memory index use it: an edit fails with "changed since it was read; read it again and retry", and a memory save or delete, which core always does on Byeol whatever the sandbox, reads the index again and retries. Inside a sandbox, where the edit runs as a script on the mount, it takes the version with `byeol file-version` before it reads and swaps its file in with `byeol replace --if-version`: Byeol checks the version in that commit, so a write by another mount, a shell redirect or the files API in between refuses the edit instead of being lost. The edit also holds an flock on the file, which Byeol shares across every mount, only so that edit tools on one file wait for each other and each reads what the one before wrote. A sandbox image needs `byeol` and `flock` (util-linux) for the `edit` tool, which says so when one is missing. The edit resolves symlinks first, and the new file keeps the mode but not the owner or any hard link. The `write` tool takes no lock and does not read the file, so the last writer wins. A worker sandbox (`apps/cloudflare-worker`) keeps the version of each file a command read, and a write of that file names it, so it fails with "changed since it was read" instead of overwriting another writer's change.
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

- `ByeolDisk.attachPlain` sends the keys with the store they are for (`store`, `region`, `endpoint`) to `PUT /v1/disks/{id}/credentials`, and Byeol answers 409 `store mismatch` when they differ from the disk's own. A 404 there means no disk: a use of the workspace creates it with `PUT /v1/disks/{id}` and `{"plain": {store, region, endpoint, credentials}}`, the background renewal never does. A plain disk refuses snapshots, branches and restore with 409. An isolated namespace of an own-bucket workspace is its own plain disk under `prefix/<suffix>/`, inside the base disk's prefix, so no plain disk may show such a folder. Every plain disk is therefore made with one rule, `exclude_patterns: ["*/fs-[0-9a-f]{40}/"]` (`PRIVATE_FOLDERS` in `model/byeol.ts`): Byeol neither lists nor writes a folder of that name one level down, whether it has a disk of its own yet, comes into the bucket from outside or belongs to nobody. The same rule covers a user's folder inside an agent's, on the agent's disk. A disk from before the rule gets it at its next attach (`POST /v1/disks/{id}/exclude {"add_patterns": [...]}`), before anyone reads it; every attach looks, and so does each search tick. A folder never comes back to the disks around it: after a purge of its own disk, what is left of it stays in the bucket only. A Byeol that does not know the rule ignores it, so Broods compares the answer, purges a disk it just made that way (its objects stay) and answers 503 `service_unavailable`: see [Upgrading Byeol](operations.md#upgrading-byeol). Managed disks need none of this: each keeps its files in a store of its own. A shared folder that only shares an alias's name stays visible. Byeol answers a file call under an excluded prefix with 403, which `ByeolDisk` throws as "Permission denied: …" and a worker shell reads as EACCES; a mount gets EACCES. Only an empty folder at the prefix itself may exist there. A plain disk gets no whole lease and no delegations while it has the rule, so work that touches many paths there is slower.
- A workspace's store (bucket, prefix, endpoint, region, own bucket or managed) cannot change once it exists: the config API, `broods deploy` and the canvas refuse it with 409 (`assertWorkspaceStoreUnchanged` in `model/workspaceRules.ts`), since its disk id comes from the workspace, not the store. New storage needs a new workspace; nothing moves files between stores. Core also keys the keys it remembers by disk and store.
- Byeol holds a plain disk's keys in memory only, so a restarted Byeol has none: uploads pause and a read of a file whose bytes only the bucket holds fails with EIO in a mount (a file already in Byeol's store or the mount's cache still reads) until Broods sends them again. The same EIO answers a read of an object that was changed or deleted in the bucket since Byeol listed it, until the listing that read starts has finished. Core (`workspaceDisk` in `src/harness/sandbox/byeol-mount.ts`) remembers each plain disk's key expiry and every minute checks each disk used within the last 24 hours (a token's life), since a mount reads and writes through Byeol and never through core: it sends new keys within 15 minutes of expiry, every hour for static keys (`keys`, `gcs`, `azure`), so a rotated env var reaches Byeol within the hour, or when the disk's status reports them `expired` or `missing`. It only renews: a disk that answers 404 (its workspace was deleted) leaves the sweep and is never made again by it. That memory is core's own: after a core restart nothing renews a disk's keys until its workspace is used again, so once they run out (an hour) uploads of what a mount still writes pause until then; the writes stay on the disk. Any 502 from a plain disk, in core or the config plane, sends the keys again once and retries. The config plane mints keys for each file action (`withStorageAccess`); the HTTP download routes ask the `aws/workspaceFiles.attach` Node action to do it.
- Validation refuses a BYO bucket unless: `auth.type` is one of its provider's (`managed` or no auth is valid only without `bucket`); every key (`r2` and `keys` access keys, `serviceAccountKey`, `accountKey`, `clientSecret`) is a single `${NAME}` env ref, indexed on the row (`r2AccessKeyEnv`, `r2SecretAccessKeyEnv` hold the first and second, whatever the type) so deleting an env var a workspace uses is refused; `r2` `endpoint` is the account's `https://<account id>.r2.cloudflarestorage.com`; `bucket` is not a platform bucket and `roleArn` is outside the platform AWS account; `auth.externalId` is absent; `prefix` is set and holds no `*`, `?`, `#`, backslash, control character, percent-encoding or `.` and `..` segment; `endpoint` has no user, query or fragment and is public `https` (`ALLOW_PRIVATE_STORAGE_ENDPOINTS=true` on core and Convex allows private hosts such as MinIO on a self-hosted cluster). The config API, `broods deploy` and the canvas check on save; core and the config plane check again every time storage resolves.
- Every AssumeRole of an `assumeRole` role sends `ExternalId` = the account's `accounts.storageExternalId`: `broods-` plus 24 random bytes, minted on first need by `ensureStorageExternalId` (`model/storageTrust.ts`) and never accepted from a customer. One AWS principal assumes every customer's role, so this id is what keeps one account from reaching another's role (confused deputy). `GET /v1/account/storage-trust` and the dashboard show it with the principal and a trust policy.
- IAM side (`apps/core/sst.config.ts`, `CUSTOMER_STORAGE_ROLE_PERMISSIONS`): the core runtime user and `ConvexAwsRole` may `sts:AssumeRole` any role only when the call carries an `sts:ExternalId`, and are denied that for roles in the platform account.
- Every assumed session lasts one hour and allows object reads and writes on `bucket/prefix*` and `ListBucket` under that prefix only. R2: Convex decrypts the two env values and signs Cloudflare's temporary-credential JWT (`model/r2Credentials.ts`, HS256, `object-read-write`, one prefix, one hour). The parent secret never leaves Convex. Core finds the row through `storage.owner`, which only core stamps on its in-memory copy.
- Deleting the workspace, its stage or its account drops the plain disk from Byeol and leaves the objects in the customer's bucket: Byeol waits for pending uploads, then removes only its own state, and answers 503 while the bucket cannot be reached. Creating an existing disk id with another store answers 409. Ending a partitioned conversation deletes that conversation's files first, then purges its disk, so an issue that is opened again starts empty.

- A plain disk's status lists `not_mirrored` (names that cannot be object keys, kept on the disk) and `not_imported` (bucket keys the tree cannot take, kept in the bucket), at most 1,000 each with whole counts; the workspace status passes them on as `notMirrored` and `notImported`. `POST /v1/workspaces/{id}/relist` runs Byeol's `POST /v1/disks/{id}/relist` through the `aws/workspaceFiles.relist` Node action, which mints the keys first. An `anonymous` disk gets no keys: `attachPlain` reads its status instead of sending credentials.

## Cutover import

Before Byeol, a managed workspace kept its files as plain objects under `<namespace>/` (`fs-<hash>/`, and `fs-<hash>/<folder>/` for an isolated namespace) in the platform bucket. While `LEGACY_WORKSPACE_BUCKET` names that bucket on core and Convex, the first create of a managed disk (`ByeolDisk.create`, which every create path calls) makes it with Byeol's `import` source at that prefix: the files show at once, read from their objects by range, and copy into the store behind. The keys are platform keys scoped to the prefix (Convex: `ConvexAwsRole` with a session policy, `platformBucketKeys` in `model/aws.ts`; core: `SANDBOX_MOUNT_ROLE_ARN`, `shared/legacy-import.ts`; a self-host gives `LEGACY_WORKSPACE_BUCKET_ACCESS_KEY_ID` and `_SECRET_ACCESS_KEY` instead, and `LEGACY_WORKSPACE_BUCKET_ENDPOINT` for an S3-compatible store). Only Byeol gets them, never a sandbox. Each process asks a disk's status once: a disk made without an import, or done copying, is never asked again. An unfinished copy gets fresh keys at every create while Byeol lacks valid ones, and the `refresh workspace import keys` cron sends them to every unfinished import every 20 minutes, since Byeol keeps them in memory and they last an hour. A prefix with no objects makes an import that is complete at once; the workspace status leaves it out.

Each old object goes to one disk. A create gives the import the rule plain disks have, `exclude_patterns: ["*/fs-[0-9a-f]{40}/"]`, so Byeol does not list, copy or delete the private folders inside for that disk; each one's own disk imports them. When Byeol cannot list the old bucket, or Broods gets no keys for it, the call answers 503 `service_unavailable` naming the `LEGACY_WORKSPACE_BUCKET` settings, and the log has the cause. Byeol keeps such a disk in state `listing` and refuses its files; Broods never opens it as an empty one either: a process with the old bucket's keys lists it first, any other answers the same 503. The first use of a workspace with no disk yet, a read or a checkpoint too, makes its disk over the old files the same way, never an empty one. That also holds after `LEGACY_WORKSPACE_BUCKET` was unset too early, or never set: before a first disk is made, Broods looks in the platform bucket (`FILESYSTEM_BUCKET_NAME`) for `fs-<40 hex>/` folders and answers the same 503 while there are any or the bucket cannot be listed. Core asks at its start and takes no request until the answer is no, every 10 seconds again with the reason in its log, so a rolling deploy keeps the old pod. A process that found none never asks again, so a new installation notices nothing; its core role and Convex keys need `s3:ListBucket` on that bucket. Each process looks once per managed disk, and also refuses one whose import does not have the rule, as an older Byeol makes it; such a disk is never deleted for it. Workspaces whose disk is done importing do not ask the bucket. The old path already names that disk, as neither the hash nor the disk id changed:

| Old path under `fs-<workspace>/`             | Disk                                    | Who opens it                          |
| -------------------------------------------- | --------------------------------------- | ------------------------------------- |
| `agent/fs-<agent>/…`                         | `<namespace>/agent/fs-<agent>`          | That agent                            |
| `users/fs-<conversation>/…`                  | `<namespace>/users/fs-<conversation>`   | That user token's conversation        |
| `agent/fs-<agent>/users/fs-<conversation>/…` | the two joined                          | That conversation with that agent     |
| `<alias>/fs-<conversation>/…`                | `<namespace>/<alias>/fs-<conversation>` | That channel conversation             |
| The same shapes, with no owner found         | none, listed as `unowned`               | Nobody                                |
| Everything else                              | the shared disk                         | Every agent and user of the workspace |

A subagent opens what core gave it before too: the user conversation's folder, its own agent's under `agent` isolation, else the shared disk, so what a channel conversation's subagent wrote is in the shared files.

A folder has an owner when its name is one core still gives: an agent the account has, `users/`, or the `partition.alias` of an agent's channel or an active channel record. A deleted agent's folder, a renamed alias and the older `channels/fs-…/conversations/fs-…` layout have none. If such a folder is opened again while the import is on, say after its alias is set back, its disk imports it then. An account key still reads every disk through the files API, as it read the whole prefix before. An own bucket is not imported: its files stay plain objects where they are. The shared disk hides the private folders from the start, owned or not, and the owner's first open makes a plain disk on the same objects. `workspace/legacyImport:status` lists them for an own bucket too, once the workspace was used, from what Byeol answers as `hidden`: `waiting` until their owner opens them, `unowned` for good. Byeol names at most 1,000 per disk; `unnamed` counts the rest. For the old bucket, `status` and `start` search it themselves, names only.

Two deletes take the old objects with them, each only those under the namespace it purges and with keys scoped to it: the end of a partitioned conversation, whose disk would import them again when it reopens, and an account delete, workspaces in the trash included. Nothing else deletes them on its own. A workspace purge (`?purge=1`) while `LEGACY_WORKSPACE_BUCKET` is set does not either: it deletes Byeol's copy, answers `oldFilesKept: true`, and leaves the `<namespace>/` objects for the operator to delete by hand, as the workspace that step 6 needs is gone. The operator actions in `workspace/legacyImport.ts` are internal functions, on no account route:

1. Before the deploy (see [Upgrading Byeol](operations.md#upgrading-byeol)), stop everything that writes to the old bucket. The import lists it once, so what an old core or a sandbox with the old mount writes there later stays hidden. Agents, channel messages and cron jobs do not run from the stop until the new core is up, about 10 minutes. Settings of step 2 that need a deploy of their own come before this step, as such a deploy starts the old core again.
   1. Release every reserved sandbox but those of [retired `disk` workspaces](#retired-disk-workspaces) (`broods sandbox terminate <sandbox> --key <key>`, or terminate on the dashboard's Instances) and wait for background jobs to end. Core does the release, so this comes before its stop.
   2. Stop core: `helm upgrade <release> <chart> -n <namespace> --reuse-values --set replicaCount=0`, then wait until no core pod is left, as an old one works on for up to its `terminationGracePeriodSeconds` (90 s on ours). Not `kubectl scale`: when the next deploy fails, Helm goes back to its last release, and that one would start the old core.
   3. Look at Instances again. For a sandbox reserved since the first look, start core, release it and stop core again.
   4. Note the time for step 5: `date -u +%Y-%m-%dT%H:%M:%SZ`.
2. Set `LEGACY_WORKSPACE_BUCKET` (the old `FILESYSTEM_BUCKET_NAME`) on core and Convex, with `AWS_REGION`. `FILESYSTEM_BUCKET_NAME` stays set on both the whole time: Convex looks there for old files, and with neither set it makes empty disks over them. Deploy Convex first, then core with its replicas back: the old Convex writes to the bucket for the Files tab and the files API until it is replaced. A merge to `dev` does both in that order, and its Helm deploy takes the replicas from the values file, so stop core before the merge and merge nothing in the infra repo in between. Without `LEGACY_WORKSPACE_BUCKET` the new core does not start and Convex refuses the workspaces.
3. Make every managed workspace's disks now, the shared one and each owned private folder's, so files show before anything else makes one: `npx convex run workspace/legacyImport:start '{}'`. Until then the files API lists no private folder, and answers a path in one with a 404 that says its first run brings the files it had before Byeol. It pages through itself, goes on past a disk that fails, and answers `failed` with each workspace and reason (the pages after the first and the private folders log theirs). Run it again for those, with `accountId` and `workspaceId` for one workspace: a disk that listed its files takes nothing in twice, so files written since stay, and one whose listing failed lists again. When Byeol says the import stopped while it took the listing in, that disk is of no use: delete it with `?purge=1` on Byeol's admin API and run it again. The cron answers the same.
4. Watch one workspace: `npx convex run workspace/legacyImport:status '{"accountId": "…", "workspaceId": "…"}'` shows each of its `disks` with its private `folder` (null for the shared one), `state` (`listing`, `copying`, `complete`), files and bytes copied, and `errorCount`: an object changed or removed before its copy, whose file reads EIO. `waiting` lists owned folders with no disk yet (run step 3 for the workspace) and `unowned` the folders kept out because nobody opens them. The workspace's own status shows the same `import`.
5. Verify: `workspace/legacyImport:verify` sends Byeol fresh keys and checks, per disk, that each copy hashes to the checksum taken while copying and that the bucket still holds the object with the etag and size listed. It changes nothing. Then compare counts before any delete: `aws s3 ls --recursive s3://<bucket>/<namespace>/<folder>/ | wc -l` against `files` of that folder's disk, and the whole `<namespace>/` against the sum of all disks plus the `unowned` folders. An agent's folder counts the `users/` folders inside it, which are disks of their own. Empty `dir/` objects are not counted as files, and Byeol's disk status lists keys it could not take under `import.not_imported`. No private folder may show in the shared disk's file list, except as the folder of its own disk. Last, list what was written to the old bucket after the time of step 1:

   ```bash
   aws s3api list-objects-v2 --bucket <bucket> --prefix fs- --output text \
     --query "Contents[?LastModified>='<time>'].[LastModified,Size,Key]"
   ```

   Nothing listed means nothing is hidden. A hit is still in the bucket: when the workspace does not show it, or shows an older version, copy it in by hand. `<path>` is the key without its first `fs-<40 hex>/`: `aws s3 cp "s3://<bucket>/<key>" - | broods workspace put <workspace> <path> --key <key>`. To find the workspace, compare that hash with `printf 'filesystem-namespace\0%s' "<accountId>:<workspaceId>" | sha256sum | cut -c1-40`. A delete in the old bucket is not listed: `errorCount` counts it when the file was not copied yet.

6. Only when asked for that workspace: `workspace/legacyImport:deleteSource` verifies again and deletes the listed objects (never `dir/` or symlink objects) only when every disk of the workspace verifies; Byeol refuses it otherwise. A write to one of those keys between the verify and the delete is lost with it, and nothing writes there once Byeol serves the workspace. `unowned` folders stay in the bucket: ask the account's owner what to do with them.
7. Keep `LEGACY_WORKSPACE_BUCKET` and `FILESYSTEM_BUCKET_NAME` on core and Convex until no `fs-<40 hex>/` folder is left in the bucket, those of `unowned` folders and purged workspaces included: with one left, core does not start without it. Then unset `LEGACY_WORKSPACE_BUCKET` only: creates stop asking, and the cron stops.

### Going back

Go forward if you can, as only core goes back. Convex refuses an older schema while a row has a field that schema does not know, such as `deletedAt` of a workspace in the trash or `mountRoot` of a reserved sandbox. So the Files tab and the files API keep showing the files in Byeol, while agents on the older core work on the old bucket. The import never writes there, so after step 3 they find the files as they were at the cutover, without what was written since, and nothing where step 6 deleted the old objects. What they write stays hidden once you go forward again, as each disk listed the bucket once.

If you must go back, first copy out what those agents need, while the new version runs: `broods workspace cat <workspace> <path> > <file>`, or a folder through `broods workspace mount <workspace> <dir>`. Then release the sandboxes, stop core and note the time as in step 1. Release and stop the same way before going forward again: the list of step 5 with the noted time shows what the older core wrote.

### Retired disk workspaces

A workspace stored with `storage.provider: "disk"`, from before Byeol, is not imported. Its only files are those its persistent `worker` sandbox keeps in the Worker's R2 bucket, and releasing that sandbox deletes them. The best time to copy them out is before the deploy, with an agent that still runs on the workspace.

After the deploy, every use of the workspace answers that `"disk"` was removed. Its canvas card says "Storage removed" and the rest of the canvas still saves (an agent that uses it still shows "Healthy", though none of its runs starts), a closed conversation leaves it alone, and the sandbox sweep keeps its sandbox. To copy the files out:

1. List these workspaces: `npx convex run workspace/configs:listStorageRuleViolations '{"paginationOpts": {"numItems": 100, "cursor": null}}'`.
2. Find the sandbox: the `sandboxReservations` row with provider `worker` whose `reservationKey` is the workspace's namespace (`workspaceNamespace(accountId, workspaceId)`), or starts with it for a workspace with private folders. Its `externalId` is the id to call.
3. Run commands in it through the Worker. Every field is required, and `script` is just-bash, which has no `tar`:

   ```bash
   curl -X POST "$CLOUDFLARE_WORKER_URL/v1/sandboxes/$EXTERNAL_ID/exec" \
     -H "Authorization: Bearer $CLOUDFLARE_WORKER_API_KEY" -H "Content-Type: application/json" \
     -d '{"script": "find . -type f", "args": [], "cwd": "/workspace", "env": {}, "timeoutMs": 60000, "outputLimitBytes": 1048576, "enableInternet": false, "persist": true}'
   ```

4. Read each file as `base64 -w 0 <path>`. An answer holds 1 MiB and says `"truncated": true` past it, so read a larger file in parts: `head -c 700000 <path> | tail -c 700000 | base64 -w 0`, then `head -c 1400000`, and so on. For the last part, `tail -c` takes what is left of `wc -c <path>`. Compare `md5sum <path>` at the end.
5. Take `storage` out of the config, for example with `PATCH /v1/workspaces/<id>` and `{"config": {"storage": null}}`. The workspace starts as an empty Byeol disk, and the sweep releases the old sandbox, with what it still holds, within 7 days.

## Dashboard Files panel

The Files tab lists and mutates the workspace's files through Convex file actions (`packages/convex/workspace/filesPublic.ts`). API uploads go through a Convex upload URL instead, one `uploadGrants` row each, at most 20 open per account per hour; blobs no file references are deleted after a day.

```mermaid
sequenceDiagram
  participant D as Files tab
  participant CV as Convex file actions
  participant B as Byeol disk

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
- Byeol has no presigned URL. `GET /v1/workspaces/:id/files?path=` returns a 5 minute token link and `POST /v1/workspaces/:id/download-links` mints `/v1/downloads/:token`, valid 24 hours by default and at most 30 days, both stored in `workspaceDownloadTokens` and revoked with the workspace or account (`packages/convex/workspace/files.ts`). Core redeems `/v1/downloads/:token` and `/v1/uploads/:token` and streams the bytes from Byeol, of any size and with `Range` (`src/workspace-files.ts`). Only the 5 minute link points at the config plane, which streams up to the 20 MiB a Convex HTTP action answers (`packages/convex/config/routes/workspaceFiles.ts`). Both refuse a disabled account's links.
- An isolated agent's, user's or conversation's folder is a disk of its own. The panel names each from the labels of `GET /v1/disks?prefix=` and asks for its files only while the folder is open; the files API lists those under the asked `prefix`, eight disks at a time. A write into such a folder while it has no disk is refused (404) on every files route, as is a checkpoint of it: on the shared disk the file would disappear behind the folder's own disk once a run makes that. Reads and deletes then ask the shared disk, which never holds such a folder: it shows and reads only once it has its disk.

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
  Tool -->|"write or remove memory/slug.md,<br/>rewrite MEMORY.md, admin API"| Disk[("disk memory/")]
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
- With a workspace, every `load_skill` re-stages a fresh copy to `.claude/skills/<name>` and mirrors it to `.agents/skills/<name>` (`SKILL_CANONICAL_DIR`, `SKILL_MIRROR_DIRS` in `src/harness/skills.ts`), writing the new files before it deletes stale ones, so a run that reads the skill meanwhile never finds it missing. No sandbox mounts the skills bucket; the staged copy on the workspace's disk is how scripts reach one.
- Script files (`.sh`, `.bash`, `.zsh`, `.py`, `.js`, `.mjs`, `.ts`) are staged executable.
- `src/shared/skills.ts` and `packages/convex/model/skillRules.ts` validate: names of lowercase letters, digits and hyphens, at most 64 characters, no `anthropic`, `claude` or XML tags; text files only, 5 MiB each, 30 MiB per bundle, any number of files (`packages/convex/model/skillLimits.ts`). The backend refuses Node action arguments over about 6 MiB of JSON (its error says 5 MiB), so the CLI sends skill files base64 inside the manifest only up to `MAX_CLI_SKILL_SYNC_BYTES`, 4 MiB across all skills. Past that, `BroodsSyncClient` uploads the largest skills first, each as one blob of its files' bytes back to back (`POST .../stages/{stage}/skill-uploads`, an upload grant of kind `skill`), and sends that skill's files without `contentBase64` plus `filesStorageId`. The config plane claims the blob (`claimUploadedBlob`, which refuses one over 30 MiB before any read), and the Node actions read it from file storage, check every file's `sha256`, write the skill to S3 and split it into the canvas files; the sync deletes the blob when it ends, pass or fail. `SKILL.md` carries a hash of every file's path and `sha256` as S3 metadata, and is deleted first and written last, so a replace that failed part way leaves no hash. A skill sent inline is written only when the bucket or the project's canvas files hold other bytes than the ones sent, compared by S3 ETag and by `sha256`, so an unchanged deploy leaves `SKILL.md` in place. A skill whose definition matches what the stage last synced is sent with no content and no upload. Before it claims the stage's revision, the config plane checks that hash and the project's canvas files against the declared files, and answers 409 `skill_upload_required` with the differing skills in `skills` (another stage, the dashboard or a failed sync changed them); the CLI uploads only those and sends the manifest once more, with the same revision. It checks again once it holds the stage, so a sync of the same stage that replaced a held skill in between gets the same 409, after the revision moved. A stage-scoped project key that names a skill another stage manages is refused before either check. Two syncs that write the same skill name at the same moment, from two stages, can leave the skill holding a mix of both files while `SKILL.md` carries one hash; it stays mixed until the next sync that changes the skill. A GitHub import (`source: "github"`) downloads the archive inside the action, so only the 30 MiB bundle limit applies to it.
- Skill CRUD is Node actions in the config plane (`packages/convex/config/http.ts`, `packages/convex/model/skills.ts`). There is no Convex skills table. Editing a skill goes through an editable workspace and the file tools, never `load_skill`.

## Checkpoints

A checkpoint is a Byeol snapshot of the workspace's base disk, or with `?folder=` of an isolated folder's disk, which is the one a run in that folder takes (`harness/workspace-checkpoints.ts`) (`packages/convex/model/workspaceCheckpoints.ts`, on `ByeolDisk` in `model/byeol.ts`). The config plane serves `/v1/workspaces/{id}/checkpoints` straight from its HTTP action (`config/routes/workspaceCheckpoints.ts`) and the History tab calls the same model through `workspace/filesPublic.ts`; neither mints storage keys, since only a managed disk has checkpoints.

- Byeol's routes are `POST|GET /v1/disks/{id}/snapshots`, `DELETE /v1/disks/{id}/snapshots/{name}`, `POST .../{name}/restore?save_as=` and `GET /v1/disks/{id}/diff?from=&to=`. Broods checks the name first, so a refusal names a checkpoint, not a snapshot.
- Restore is one Byeol call: `save_as=before-restore-<UTC time>-<random>` has Byeol snapshot live and restore in one step, so no write lands between the two and is in neither. A refusal (404, 409, 503) changed nothing. Any other failure may have restored, so the safety checkpoint is not deleted then and the error names it. After a turn checkpoint and after a restore, `pruneAutomaticCheckpoints` deletes all but the newest `AUTOMATIC_CHECKPOINTS_KEPT` (20) checkpoints named `turn-<time>-<random>` or `before-restore-<time>-<random>`; any other name is never pruned, and nobody else may take one that starts with `turn-` or `before-restore-`. A restore works while sandboxes have the disk mounted: Byeol has the writers send what they hold, applies the checkpoint as one commit, and every mount reloads to it within about a second. A writer that does not answer within 45 s makes Byeol answer 503, which Broods passes on as a retryable error.
- An own-bucket workspace answers 409 before any Byeol call: Byeol refuses snapshots on a plain disk.
- A fork (`POST /v1/workspaces/{id}/checkpoints/{name}/fork`, `forkWorkspace` in `model/workspaceCheckpoints.ts`) makes a new workspace row in the source's project and stage with its config (`managedBy: "api"`, or a canvas save would delete a row no node shows), then `POST /v1/disks/{source}/branches {"new_disk", "from_snapshot"}` makes its disk a Byeol branch at the checkpoint; a failed branch removes the row and the disk again. A branch reads the data of every disk it descends from, so Byeol refuses to purge those while it exists: the fork's row names them (`forkedFrom`), and a purge of one answers 409 with the forks' names before it touches anything.

## Metering and deletion

- The nightly storage snapshot (`packages/convex/aws/storageMeter.ts`) lists Byeol's disks with what they hold once per run (`GET /v1/disks?usage=1`), and bills each managed workspace the bytes of its disks. An own-bucket workspace is not listed: its files are the customer's to pay for.
- Deleting a workspace, a stage or an account deletes every disk with the workspace's prefix (`destroyByeolWorkspace`); ending a partitioned conversation purges that conversation's disk. A delete is a plain `DELETE /v1/disks/{id}`, which moves the disk to Byeol's trash: closed, data kept, purged after 7 days, and an operator can bring it back with `POST /v1/disks/{id}/undelete` (the workspace record is gone, so the sweep below trashes it again unless one is made for it). `DELETE /v1/workspaces/{id}?purge=1` (`deleteWorkspace(id, { purge: true })` in the SDK) and the end of a conversation send `DELETE ?purge=1`, which deletes now. The record keeps how many disks went to the trash (`trashedDisks`), so a restore of a managed workspace that would miss any brings none back, says how many are missing and leaves it in the trash. Byeol refuses to delete a disk a mount still holds (409), and keeps a writer 5 s after its connection drops, so a delete retries a 409 for 15 s. A workspace delete moves the record to the trash first, so no new run is admitted, then terminates its reserved sandboxes, then deletes the disks; the record comes back when that fails. A run admitted before may still make a disk, so `purgeDeleted` looks again eight times over two hours and stops early once the workspace is back. A stage delete removes the records and leaves the disks to those same passes.
- A daily sweep (`sweepOrphanDisks`) finds every `fs-` disk whose workspace record is gone, which also catches a CLI delete or prune that removed only the record, and schedules itself 24 hours later with those ids; that run moves to the trash only the ids it finds orphaned again. So a disk goes only after two sightings at least a day apart, and stays undoable 7 days after. It lists the disks before the records, and a disk is only ever made for a workspace that exists, so a workspace made during the sweep is in the second list. A disk names no deployment, so the sweep runs only while `BYEOL_SWEEP_ORPHAN_DISKS` is `true` on Convex, which an operator sets only when the Byeol server serves this deployment alone; otherwise it lists nothing and deletes nothing.

## Future external storage

Other S3-compatible stores (MinIO, Wasabi, B2) need scoped credentials Broods can mint, as R2 has; `endpoint` is already in the contract. Any of them would be another plain disk store, behind Byeol, never a second path to workspace files.
