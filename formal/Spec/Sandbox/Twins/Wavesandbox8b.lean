import Spec.Twin
import Spec.Sandbox.Twins.Tools.Js
import Spec.Sandbox.Twins.Runtime.Basics
import Spec.Sandbox.Twins.Wavesandbox4a

namespace Spec.Sandbox.Wavesandbox8b

open Lean Spec

private def field (value : Json) (name : String) : Json :=
  (value.getObjVal? name).toOption.getD Twin.undefinedJson

private def string (value : Json) : String :=
  value.getStr?.toOption.getD ""

private def bytes (value : Json) : ByteArray :=
  ByteArray.mk ((Tools.fromBase64 (string (field value "$bytes"))).map UInt8.ofNat)

private def bytesJson (value : ByteArray) : Json :=
  Json.mkObj [("$bytes", toJson (Rt.base64 value.toList))]

/-- Restores the packed filesystem header and consumes file payloads in header order. -/
private def decodeState (call : Json) : Prog Json := do
  let packed ← Prog.effect "gunzipSync" [Twin.callArg call 0]
  let data := bytes packed
  let _ ← Prog.effect "new DataView" [packed, toJson (0 : Nat), toJson (4 : Nat)]
  let length ← Prog.effect "new DataView( packed.buffer, packed.byteOffset, HEADER_LENGTH_BYTES, ).getUint32"
    [toJson (0 : Nat)]
  let headerLength := length.getNat?.toOption.getD 0
  let header := String.fromUTF8! (data.extract 4 (4 + headerLength))
  let entries ← match Json.parse header with
    | .ok (.arr entries) => pure entries
    | _ => Prog.unsupported "invalid packed filesystem header"
  let fs ← Prog.effect "emptyFs"
  let mut offset := 4 + headerLength
  for entry in entries do
    let path := field entry "path"
    let mode := field entry "mode"
    if field entry "kind" == toJson "dir" then
      let _ ← Prog.effect "fs.mkdirSync" [path, Json.mkObj [("recursive", toJson true)]]
      let _ ← Prog.effect "fs.chmod" [path, mode]
    else if field entry "kind" == toJson "file" then
      let size := (field entry "size").getNat?.toOption.getD 0
      let chunk := bytesJson (data.extract offset (offset + size))
      let _ ← Prog.effect "fs.writeFileSync" [path, chunk, Twin.undefinedJson,
        Json.mkObj [("mode", mode), ("mtime", Json.mkObj [("$date", field entry "mtime")])]]
      offset := offset + size
    else
      let _ ← Prog.effect "fs.symlink" [field entry "target", path]
  return Json.mkObj [("fs", fs), ("packed", packed)]

/-- Constructs the AI SDK tool without invoking its deferred execute callback. -/
private def filesystemTool (name description : String) (call : Json) : Prog Json := do
  let schema ← Prog.effect "inputSchema" [Twin.callArg call 0]
  let inputSchema ← Prog.effect "jsonSchema" [schema]
  let tool ← Prog.effect "tool" [Json.mkObj [("description", toJson description),
    ("inputSchema", inputSchema), ("execute", Json.mkObj [("$fn", toJson "execute")])]]
  return Json.mkObj [(name, tool)]

private def memoryTool (call : Json) : Prog Json :=
  filesystemTool "memory_save" "Saves one durable fact to your persistent memory so it survives future conversations.\n\nUsage notes:\n- The entry is written to memory/<slug>.md and indexed in memory/MEMORY.md (loaded into your context every turn).\n- Its metadata records the conversation scope it was learned in (originSessionId), so you can tell where a memory came from when reading it later.\n- Check the memory index already in your context first: saving an existing title updates that entry instead of duplicating it." call

private def memoryDeleteTool (call : Json) : Prog Json :=
  filesystemTool "memory_delete" "Deletes one memory that no longer holds: its file and its memory/MEMORY.md line.\n\nUsage notes:\n- Pass the title as the index shows it.\n- To correct a memory instead, save it again with memory_save under the same title." call

private def globTool (call : Json) : Prog Json :=
  filesystemTool "glob" "Fast file pattern matching in the workspace. Supports glob patterns like `**/*.ts` or `src/**/*.py`.\n\nUsage notes:\n- Returns matching paths (relative to the search root) sorted by modification time, newest first.\n- path is the directory to search in, relative to the workspace root; it defaults to the root.\n- Prefer this over `bash find` for locating files by name." call

private def readTool (call : Json) : Prog Json :=
  filesystemTool "read" "Reads a file from the workspace, returning its contents with line numbers (cat -n style).\n\nUsage notes:\n- file_path is relative to the workspace root.\n- Reads up to 2000 lines from the start by default; use offset and limit to page through large files.\n- Lines are returned as `<line_number>\\t<content>`.\n- Prefer this over `bash cat` for reading files.\n- Reading an audio file returns its transcript rather than its bytes." call

private def editTool (call : Json) : Prog Json :=
  filesystemTool "edit" "Performs exact string replacements in a workspace file.\n\nUsage notes:\n- file_path is relative to the workspace root.\n- old_string must match the file contents exactly, including whitespace and indentation, and must be unique unless replace_all is true; otherwise the edit fails.\n- new_string must differ from old_string.\n- The edit fails if the file does not exist — use the `write` tool to create new files." call

private def writeTool (call : Json) : Prog Json :=
  filesystemTool "write" "Writes a file to the workspace, overwriting it if it already exists.\n\nUsage notes:\n- file_path is relative to the workspace root; missing parent directories are created.\n- Prefer editing an existing file with the `edit` tool over overwriting it with `write`.\n- Always prefer this over `bash` redirection for creating files." call

private def isUndef (value : Json) : Bool :=
  value == Twin.undefinedJson

private def truthy (value : Json) : Bool :=
  match value with
  | .null => false
  | .bool flag => flag
  | .str text => text != ""
  | .num number => number != 0
  | other => !isUndef other

private def intOf (value : Json) : Int :=
  value.getInt?.toOption.getD 0

private def spread (value : Json) : List (String × Json) :=
  match value with
  | .obj entries => entries.toArray.toList.filter (·.1 != "$keys")
  | _ => []

private def merged (value : Json) (extra : List (String × Json)) : Json :=
  Json.mkObj ((spread value).filter (fun entry => !(extra.any (·.1 == entry.1))) ++ extra)

private def present (key : String) (value : Json) : List (String × Json) :=
  if isUndef value then [] else [(key, value)]

/-- Runs `handler` on a thrown value, passing `Prog.unsupported` through untouched. -/
private def catching {α : Type} (body : Prog α) (handler : Json → Prog α) : Prog α :=
  Prog.catchFail body fun error =>
    if (error.getObjVal? "$unsupported").toOption.isSome then Prog.fail error else handler error

/-- A `.catch(() => {})` on a call whose rejection is deliberately dropped. -/
private def ignoring (fn : String) (args : List Json) : Prog Unit := do
  let _ ← Prog.attempt fn args

private def stripTrailingSlashes (text : String) : String :=
  String.ofList (text.toList.reverse.dropWhile (· == '/')).reverse

private def keepAliveSlackMs : Int := 60000

private def provider : Json := toJson "vercel"

/-- `#persistent`: the key is only computed for a persistent config. -/
private def vercelPersistent (config request : Json) : Prog Bool := do
  if field config "persistent" != toJson true then return false
  return truthy (← Prog.effect "sandboxReservationKey" [request, config])

private def vercelWorkspaceRoot (config : Json) : Prog String := do
  let options := field config "options"
  let root ← Prog.effect "configString" [field options "workspaceRoot"]
  return stripTrailingSlashes (if isUndef root || root == .null then "/mnt/workspaces" else string root)

/-- `#setup`: a failed setup command throws what `commandError` renders. -/
private def vercelSetup (config _sandbox : Json) (code : String)
    (cwd : Option String) (env : List (String × Json)) : Prog Unit := do
  let base ← Prog.effect "mergeSandboxEnv" [field config "envVars"]
  let result ← Prog.effect "sandbox.runCommand" [Json.mkObj
    ([("cmd", toJson "bash"), ("args", toJson [toJson "-lc", toJson code])] ++
      (match cwd with | some dir => [("cwd", toJson dir)] | none => []) ++
      [("env", merged base env)])]
  if field result "exitCode" != toJson (0 : Nat) then
    let message ← Prog.effect "commandError" [result, toJson "vercel sandbox setup command failed"]
    Prog.throwError "Error" (string message)

/-- `#shell`: a setup command's stdout. -/
private def vercelShell (config sandbox : Json) (code : String)
    (cwd : Option String) (env : List (String × Json)) : Prog Json := do
  vercelSetup config sandbox code cwd env
  Prog.effect "result.stdout"

/-- `#keepAlive`: the session is extended only when it would end inside the call's window. -/
private def vercelKeepAlive (self sandbox : Json) (seconds : Int) : Prog Unit := do
  let expires := field (field sandbox "expiresAt") "$date"
  if isUndef expires then return
  let now ← Prog.effect "Date.now"
  let idle := intOf (field (Twin.field self "#lifecycle") "idleTimeoutSeconds")
  let shortMs := intOf now + (idle + seconds) * 1000 - intOf expires
  if shortMs <= 0 then return
  match ← Prog.attempt "sandbox.extendTimeout" [toJson (shortMs + keepAliveSlackMs)] with
  | .threw error _ =>
    let _ ← Prog.effect "toErrorMessage" [error]
  | _ => pure ()

private def vercelMount (config sandbox request sessions : Json) : Prog Json :=
  Prog.effect "mountWorkspace" [sessions, config, request, field sandbox "name"]

private def vercelUpsert (config sandbox request key name : Json) : Prog Unit := do
  let specs ← Prog.effect "vercelSpecs" [sandbox]
  Prog.spawn "queueMirrorUpsert"
    [Tools.mirrorUpsert (field config "controlPlane") provider key name (field request "metadata")
      (some [("specs", specs)])]

private def vercelForget (config key name : Json) : Prog Unit :=
  ignoring "deleteSandboxInstance"
    [provider, key, field (field config "controlPlane") "accountId", name]

/-- Reattaches to a stored sandbox, or says the caller must create a new one: it is gone, or past
its lifetime. -/
private def vercelReattach (self config request key storedName configured : Json) :
    Prog (Option Json) := do
  let auth ← Prog.effect "vercelAuthOptions" [config]
  let stored ← catching
    (some <$> Prog.effect "Sandbox.get" [merged (Json.mkObj [("name", storedName)]) (spread auth)])
    fun error => do
      if !truthy (← Prog.effect "isSandboxGoneError" [error]) then Prog.fail error
      return none
  let some sandbox := stored | return none
  let outlived ← Prog.effect "outlivedMaxLifetime"
    [Twin.field self "#lifecycle", field (field sandbox "createdAt") "$date"]
  if truthy outlived then return none
  let networkId ← Prog.effect "configString" [field (field config "options") "networkId"]
  if field sandbox "networkId" != networkId then
    let target := if isUndef networkId then Json.null else networkId
    let _ ← Prog.effect "sandbox.update" [Json.mkObj [("networkId", target)]]
  Prog.spawn "saveSandboxInstance"
    [provider, key, storedName, field (field config "controlPlane") "accountId",
      Twin.undefinedJson, configured]
  vercelUpsert config sandbox request key storedName
  return some sandbox

/-- Creates a fresh named sandbox and settles the claim race for its reservation. -/
private def vercelCreateClaimed (config request key configured : Json) : Prog (Json × Json) := do
  let name ← Prog.effect "vercelSandboxName" [key]
  let _ ← Prog.effect "assertSnapshotBootable" [field config "controlPlane", field config "snapshot"]
  let options ← Prog.effect "vercelCreateOptions" [config, request, toJson true]
  let sandbox ← Prog.effect "Sandbox.create" [merged options [("name", name)]]
  let accountId := field (field config "controlPlane") "accountId"
  let claimed : Prog Bool := catching (do
    let won ← Prog.effect "claimSandboxInstance" [provider, key, name, accountId,
      Twin.undefinedJson, Json.mkObj (present "mountRoot" configured)]
    if truthy won then vercelUpsert config sandbox request key name
    return truthy won) fun error => do
    vercelForget config key name
    ignoring "sandbox.delete" []
    Prog.fail error
  if ← claimed then return (sandbox, configured)
  let winner ← Prog.effect "getSandboxReservationRecord" [provider, key]
  ignoring "sandbox.delete" []
  if !truthy winner then
    Prog.throwError "Error" "failed to reserve vercel sandbox (lost create race)"
  let auth ← Prog.effect "vercelAuthOptions" [config]
  let sandbox ← Prog.effect "Sandbox.get"
    [merged (Json.mkObj [("name", field winner "externalId")]) (spread auth)]
  let mountRoot := field winner "mountRoot"
  return (sandbox, if isUndef mountRoot then configured else mountRoot)

/-- `#acquire`: the sandbox and the folder its workspace is under. -/
private def vercelAcquire (self config request : Json) : Prog (Json × Json) :=
  catching (do
    let configured ← if truthy (field request "namespace")
      then toJson <$> vercelWorkspaceRoot config else pure Twin.undefinedJson
    if !(← vercelPersistent config request) then
      let _ ← Prog.effect "assertSnapshotBootable"
        [field config "controlPlane", field config "snapshot"]
      let options ← Prog.effect "vercelCreateOptions" [config, request, toJson false]
      return (← Prog.effect "Sandbox.create" [options], configured)
    let key ← Prog.effect "sandboxReservationKey" [request, config]
    let reserved ← Prog.effect "getSandboxReservationRecord" [provider, key]
    let storedName := field reserved "externalId"
    if truthy reserved then
      if let some sandbox ← vercelReattach self config request key storedName configured then
        let mountRoot := field reserved "mountRoot"
        return (sandbox, if isUndef mountRoot then configured else mountRoot)
      let _ ← Prog.effect "assertNamesWorkspace" [request, key]
      let _ ← Prog.effect "this.release" [Json.mkObj
        ((if isUndef (field request "namespace") then [] else [("namespace", field request "namespace")]) ++
          [("reservationKey", key), ("expectedExternalId", storedName)])]
    else
      let _ ← Prog.effect "assertNamesWorkspace" [request, key]
    vercelCreateClaimed config request key configured) fun error => do
    Prog.fail (← Prog.effect "classifyVercelError" [error])

/-- `VercelSandboxExecutor.run`. Its command runs as an `inSandbox` callback, which answers for it: the
trace shows what that calls, but not the executor's private methods (L33). -/
private def vercelRun (call : Json) : Prog Json := do
  let self := Twin.self call
  let config := Twin.field self "#config"
  let request := Twin.callArg call 0
  let seconds := intOf (field request "timeoutSeconds")
  let _ ← Prog.effect "Date.now"
  let persistent ← vercelPersistent config request
  if isUndef (Twin.field self "#sandboxClass") then
    Prog.setState "self.#sandboxClass" (Json.mkObj [("$opaque", toJson "Promise")])
  let (sandbox, mountRoot) ← vercelAcquire self config request
  let sessions ← Prog.effect "vercelSessions" [sandbox, toJson (← vercelWorkspaceRoot config), mountRoot]
  let endMeter ← if persistent then pure Twin.undefinedJson else do
    Prog.drain (fun label _ =>
      if label == "arg4" then do let _ ← Prog.effect "vercelSpecs" [sandbox]
      else Prog.unsupported s!"callback {label}") 4
    Prog.effect "meterEphemeralSandbox"
      [field config "controlPlane", provider, field sandbox "name", field request "metadata",
        Json.mkObj [("$fn", toJson "")]]
  let command : Prog Unit := do
    let key ← if persistent then Prog.effect "sandboxReservationKey" [request, config]
      else pure Twin.undefinedJson
    let _ ← vercelMount config sandbox request sessions
    let dir := if persistent
      then toJson (Wavesandbox4a.rootInCallback config ++ "/" ++ Wavesandbox4a.namespaceOfKey (string key)) else Twin.undefinedJson
    let point ← Prog.effect "workspacePoint" [mountRoot, request]
    if !isUndef mountRoot && !truthy (field request "namespace") && truthy (field config "onCreate") then
      -- The hook refuses where nothing is mounted, and L33 hides it.
      Prog.unsupported "a hook in a workspace the request does not name"
    let folder ← if persistent then pure dir else Prog.effect "workspacePath" [request]
    let cwd := if truthy point then Twin.undefinedJson else folder
    if truthy cwd then
      let _ ← Prog.effect "shellQuote" [cwd]
    let code ← Prog.effect "inWorkspace" [point, field request "code"]
    let principal := field request "principal"
    let env ← Prog.effect "mergeSandboxEnv" [field config "envVars",
      Json.mkObj (if isUndef principal then [] else [("principal", principal)])]
    let _ ← Prog.effect "sandbox.runCommand" [Json.mkObj
      ([("cmd", toJson "bash"), ("args", toJson [toJson "-lc", code])] ++
        (if truthy cwd then [("cwd", cwd)] else []) ++
        [("env", env), ("timeoutMs", toJson (seconds * 1000))])]
  let throwaway := if !persistent && truthy (field request "namespace") then sessions
    else Twin.undefinedJson
  let cleanup : Prog Unit := do
    if persistent then return
    match ← Prog.attempt "sandbox.stop" with
    | .ok _ => if truthy endMeter then
        let _ ← Prog.effect "endMeter"
    | _ => pure ()
    let _ ← Prog.effect "revokeSandboxTokens" [field request "namespace", field sandbox "name"]
  let result ← catching
    (Wavesandbox4a.runsLast "inSandbox" [field sandbox "name"] command [throwaway]) fun error => do
      cleanup
      Prog.fail error
  cleanup
  return result

private def maxConcurrentBackgroundJobs : Nat := 10

/-- `#reserved`: finds the reservation's sandbox and keeps it alive for the call. -/
private def vercelReserved (self config request : Json) : Prog (Json × String) := do
  let key ← Prog.effect "sandboxReservationKey" [request, config]
  if !truthy key then
    return ← Prog.fail (← Prog.effect "new ClientError" [toJson "a persistent sandbox reservation key is required"])
  let row ← Prog.effect "getSandboxReservationRecord" [provider, key]
  if !truthy row then
    return ← Prog.fail (← Prog.effect "new ClientError"
      [toJson "no reserved vercel sandbox for this reservation", toJson "not_found"])
  if isUndef (Twin.field self "#sandboxClass") then
    Prog.setState "self.#sandboxClass" (Json.mkObj [("$opaque", toJson "Promise")])
  let auth ← Prog.effect "vercelAuthOptions" [config]
  let sandbox ← Prog.effect "Sandbox.get" [merged (Json.mkObj [("name", field row "externalId")]) (spread auth)]
  vercelKeepAlive self sandbox 0
  let mountRoot := field row "mountRoot"
  let root ← if isUndef mountRoot then vercelWorkspaceRoot config else pure (string mountRoot)
  return (sandbox, root ++ "/.fp-jobs/" ++ string (← Prog.effect "keyNamespace" [key]))

private def vercelJobStatus (call : Json) : Prog Json := do
  let self := Twin.self call
  let config := Twin.field self "#config"
  let request := Twin.callArg call 0
  let (sandbox, jobsDir) ← vercelReserved self config request
  let script ← Prog.effect "statusScript" [toJson jobsDir, field request "jobId"]
  let stdout ← vercelShell config sandbox (string script) none []
  Prog.effect "parseJobStatus" [field request "jobId", stdout]

private def vercelJobLogs (call : Json) : Prog Json := do
  let self := Twin.self call
  let config := Twin.field self "#config"
  let request := Twin.callArg call 0
  let limit := field request "outputLimitBytes"
  let bytes := if isUndef limit || limit == .null then toJson (65536 : Nat) else limit
  let (sandbox, jobsDir) ← vercelReserved self config request
  let script ← Prog.effect "logsScript" [toJson jobsDir, field request "jobId", bytes]
  let stdout ← vercelShell config sandbox (string script) none []
  let logs ← Prog.effect "truncateText" [stdout, bytes]
  return Json.mkObj
    [("jobId", field request "jobId"), ("logs", field logs "value"),
     ("truncated", field logs "truncated")]

private def vercelStopJob (call : Json) : Prog Json := do
  let self := Twin.self call
  let config := Twin.field self "#config"
  let request := Twin.callArg call 0
  let (sandbox, jobsDir) ← vercelReserved self config request
  let stop ← Prog.effect "stopScript" [toJson jobsDir, field request "jobId"]
  let _ ← vercelShell config sandbox (string stop) none []
  let script ← Prog.effect "statusScript" [toJson jobsDir, field request "jobId"]
  let stdout ← vercelShell config sandbox (string script) none []
  Prog.effect "parseJobStatus" [field request "jobId", stdout]

private def vercelRunBackground (call : Json) : Prog Json := do
  let self := Twin.self call
  let config := Twin.field self "#config"
  let request := Twin.callArg call 0
  let seconds := intOf (field request "timeoutSeconds")
  if !(← vercelPersistent config request) then
    return ← Prog.throwError "Error" "background jobs require a persistent vercel sandbox reservation key"
  let ns := Wavesandbox4a.namespaceOfKey <| string (← Prog.effect "sandboxReservationKey" [request, config])
  if isUndef (Twin.field self "#sandboxClass") then
    Prog.setState "self.#sandboxClass" (Json.mkObj [("$opaque", toJson "Promise")])
  let (sandbox, mountRoot) ← vercelAcquire self config request
  Wavesandbox4a.runsLast "inSandbox" [field sandbox "name"] do
    let configured := Wavesandbox4a.rootInCallback config
    let root := if isUndef mountRoot then configured else string mountRoot
    let workDir := root ++ "/" ++ ns
    let _ ← vercelMount config sandbox request 
      (← Prog.effect "vercelSessions" [sandbox, toJson configured, mountRoot])
    let point ← Prog.effect "workspacePoint" [mountRoot, request]
    let jobsDir := root ++ "/.fp-jobs/" ++ ns
    let callback := field request "callback"
    let script ← Prog.effect "launchScript"
      [toJson jobsDir, field request "jobId", toJson workDir, field request "code", Json.mkObj
        ([("maxConcurrentJobs", toJson maxConcurrentBackgroundJobs)] ++
          (if truthy callback then [("callback", callback)] else []))]
    let guarded ← Prog.effect "inWorkspace" [point, script]
    let base ← Prog.effect "mergeSandboxEnv" [field config "envVars"]
    let extra ← Prog.effect "callbackEnv" [callback]
    let result ← Prog.effect "sandbox.runCommand" [Json.mkObj
      [("cmd", toJson "bash"), ("args", toJson [toJson "-lc", guarded]),
       ("env", merged base (spread extra)), ("timeoutMs", toJson (seconds * 1000))]]
    if field result "exitCode" != toJson (0 : Nat) then
      let _ ← Prog.effect "commandError" [result, toJson "failed to launch background job"]

/-- `commandError`: whatever the command printed, or the caller's fallback. -/
private def commandError (call : Json) : Prog Json := do
  let outcomes ← Prog.all [("result.stderr", []), ("result.stdout", [])]
  match outcomes with
  | [.ok stderr, .ok stdout] =>
    let printed := [stderr, stdout].filter truthy |>.map string
    return if printed.isEmpty then Twin.callArg call 1 else toJson ("\n".intercalate printed)
  | .threw error _ :: _ => Prog.fail error
  | _ :: .threw error _ :: _ => Prog.fail error
  | _ => Prog.unsupported "streams did not settle"

def twins : List Spec.Twin :=
  [Twin.traced "apps/core/src/harness/sandbox/vercel-executor.ts#VercelSandboxExecutor.runBackground" vercelRunBackground,
   Twin.traced "apps/core/src/harness/sandbox/vercel-executor.ts#VercelSandboxExecutor.jobStatus" vercelJobStatus,
   Twin.traced "apps/core/src/harness/sandbox/vercel-executor.ts#VercelSandboxExecutor.jobLogs" vercelJobLogs,
   Twin.traced "apps/core/src/harness/sandbox/vercel-executor.ts#VercelSandboxExecutor.stopJob" vercelStopJob,
   Twin.traced "apps/core/src/harness/sandbox/vercel-executor.ts#commandError" commandError,
   Twin.traced "apps/core/src/harness/sandbox/vercel-executor.ts#VercelSandboxExecutor.run" vercelRun,
   Twin.traced "apps/cloudflare-worker/src/vfs-state.ts#decodeState" decodeState,
   Twin.traced "apps/core/src/harness/tools/memory.tool.ts#memoryTool" memoryTool,
   Twin.traced "apps/core/src/harness/tools/memory-delete.tool.ts#memoryDeleteTool" memoryDeleteTool,
   Twin.traced "apps/core/src/harness/tools/glob.tool.ts#globTool" globTool,
   Twin.traced "apps/core/src/harness/tools/read.tool.ts#readTool" readTool,
   Twin.traced "apps/core/src/harness/tools/edit.tool.ts#editTool" editTool,
   Twin.traced "apps/core/src/harness/tools/write.tool.ts#writeTool" writeTool]

end Spec.Sandbox.Wavesandbox8b
