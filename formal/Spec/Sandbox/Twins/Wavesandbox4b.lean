import Spec.Twin
import Spec.Sandbox.Twins.Tools.Js

/-!
Twins for the functions listed in `.lake/worklist/assign4/sandbox4b.tsv`.
-/

namespace Spec.Sandbox.Wavesandbox4b

open Lean Spec

private def field (j : Json) (k : String) : Json :=
  (j.getObjVal? k).toOption.getD Twin.undefinedJson

private def undef (j : Json) : Bool := j == Twin.undefinedJson
private def str (j : Json) : String := j.getStr?.toOption.getD ""
private def truthy (j : Json) : Bool := !undef j && Tools.truthy j
private def nullish (j : Json) : Bool := undef j || j == .null
private def jsStr (s : String) : Json := toJson s
private def obj (kv : List (String × Json)) : Json :=
  Json.mkObj (kv.filter fun (_, v) => !undef v)
private def nothing : Json := Twin.undefinedJson

/-- The object's own keys, without the recorder's tags. -/
private def entries (j : Json) : List (String × Json) :=
  match j with
  | .obj kv => kv.toList.filter fun (k, _) => !k.startsWith "$"
  | _ => []

/-- `{...a, ...b}`. -/
private def spread (a b : Json) : Json :=
  let later := entries b
  Json.mkObj ((entries a).filter (fun (k, _) => !later.any (·.1 == k)) ++ later)

/-- The recorded shape of a thrown error of this class. -/
private def errorOf (cls message : String) (name : String := "Error") : Json :=
  Json.mkObj [("$error", Json.mkObj
    [("name", jsStr name), ("message", jsStr message), ("fields", Json.mkObj []),
     ("$class", jsStr cls)])]

private def fail (message : String) : Prog Json := Prog.fail (errorOf "Error" message)

/-- A field of an E2B command result, which is a `CommandExitError` for a non-zero exit. -/
private def e2bResultField (result : Json) (key : String) : Json :=
  match result.getObjVal? "$error" with
  | .ok error => field (field error "fields") key
  | .error _ => field result key

private def config (call : Json) : Json := Twin.field (Twin.self call) "#config"
private def accountOf (cfg : Json) : Json := field (field cfg "controlPlane") "accountId"

/-- `signal?.throwIfAborted()`: an effect only when the signal exists. -/
private def abortCheck (label : String) (signal : Json) : Prog Unit := do
  if !undef signal then
    let _ ← Prog.effect label
  pure ()

/-- `.catch(() => {})` around one effect. -/
private def ignoring (fn : String) (args : List Json) : Prog Unit := do
  let _ ← Prog.attempt fn args
  pure ()

/-- The `try`/`catch` of a provider's release: only a gone sandbox is forgotten. -/
private def goneOr (body : Prog Unit) : Prog Unit :=
  Prog.catchFail body fun error => do
    let gone ← Prog.effect "isSandboxGoneError" [error]
    if truthy gone then pure () else Prog.fail error

/-- `request.expectedExternalId ?? await getSandboxExternalId(provider, key)`. -/
private def releaseTarget (provider : String) (request key : Json) : Prog Json := do
  let expected := field request "expectedExternalId"
  if nullish expected then Prog.effect "getSandboxExternalId" [jsStr provider, key]
  else pure expected

private def releaseWith (provider : String) (cfg request : Json) (kill : Json → Prog Unit) :
    Prog Json := do
  let key ← Prog.effect "sandboxReservationKey" [request]
  if !truthy key then return nothing
  let externalId ← releaseTarget provider request key
  if !truthy externalId then return nothing
  goneOr (kill externalId)
  let ns := field request "namespace"
  let _ ← Prog.effect "revokeSandboxTokens" [if nullish ns then key else ns, externalId]
  ignoring "deleteSandboxInstance" [jsStr provider, key, accountOf cfg, externalId]
  return nothing

/-- `#drainBeforeRelease` of the E2B executor: ships what a reserved sandbox's mounts hold before
the kill. Only a failure that is not a gone sandbox is logged. -/
private def e2bDrainBeforeRelease (cfg externalId : Json) : Prog Unit :=
  Prog.catchFail
    (do
      let _ ← Prog.effect "e2bModule"
      let options ← Prog.effect "e2bApiOptions" [cfg]
      let sandbox ← Prog.effect "Sandbox.connect" [externalId, options]
      let script ← Prog.effect "byeolDrainAllScript"
      let drained ← Prog.effect "e2bExec" [sandbox, script, Json.mkObj []]
      if e2bResultField drained "exitCode" != toJson (0 : Nat) then
        let output ← Prog.effect "e2bOutput" [drained]
        let _ ← fail (str output))
    fun error => do
      let gone ← Prog.effect "isSandboxGoneError" [error]
      if !truthy gone then
        let _ ← Prog.effect "toErrorMessage" [error]

private def e2bRelease (call : Json) : Prog Json := do
  let cfg := config call
  let request := Twin.callArg call 0
  let key ← Prog.effect "sandboxReservationKey" [request]
  if !truthy key then return nothing
  let externalId ← releaseTarget "e2b" request key
  if !truthy externalId then return nothing
  let _ ← Prog.effect "e2bModule"
  e2bDrainBeforeRelease cfg externalId
  goneOr do
    let options ← Prog.effect "e2bApiOptions" [cfg]
    let _ ← Prog.effect "Sandbox.kill" [externalId, options]
  ignoring "deleteSandboxInstance" [jsStr "e2b", key, accountOf cfg, externalId]
  let ns := field request "namespace"
  let _ ← Prog.effect "revokeSandboxTokens" [if nullish ns then key else ns, externalId]
  return nothing

private def e2bSnapshot (call : Json) : Prog Json := do
  let cfg := config call
  let request := Twin.callArg call 0
  let key ← Prog.effect "sandboxReservationKey" [request]
  let externalId ← if truthy key then Prog.effect "getSandboxExternalId" [jsStr "e2b", key]
    else pure .null
  if !truthy externalId then
    return ← Prog.fail (← Prog.effect "new ClientError"
      [jsStr "no reserved e2b sandbox to snapshot for this sandbox", jsStr "not_found"])
  let _ ← Prog.effect "e2bModule"
  let options ← Prog.effect "e2bApiOptions" [cfg]
  let snapshot ← Prog.effect "Sandbox.createSnapshot" [externalId, options]
  return Json.mkObj [("snapshotId", field snapshot "snapshotId")]

private def workdirState (sandbox : Json) : Json := field (Twin.field sandbox "data") "state"

/-- `#reconnect`'s budget: a 60 s timer armed in the expiry promise's executor, raced against the
reconnect, and cleared once the race ends either way. -/
private def withReconnectBudget (inner : Prog Json) : Prog Json := do
  Prog.drain (fun label _ => do
    if label != "arg0" then Prog.unsupported s!"callback {label}"
    let _ ← Prog.effect "setTimeout" [Json.mkObj [("$fn", toJson "")], toJson (60000 : Nat)]) 1
  let timer := Json.mkObj [("$opaque", toJson "Timeout"), ("$fields", Json.mkObj [])]
  let result ← Prog.catchFail inner fun error => do
    -- A timer that fired ran its callback, which rejects the race, before the clear.
    Prog.drain (fun _ _ => Prog.unsupported "a reconnect past its 60 s budget") 1
    Prog.spawn "clearTimeout" [timer]
    Prog.fail error
  Prog.spawn "clearTimeout" [timer]
  return result

/-- `#reconnectStored`. -/
private def workdirReconnectStored (externalId : Json) : Prog Json := do
  let sandbox ← Prog.effect "this.#client.sandboxes.get" [externalId]
  let state := workdirState sandbox
  let mapped ← Prog.effect "mapWorkdirState" [state]
  if mapped == jsStr "error" || mapped == jsStr "terminating" then
    return ← Prog.unsupported "workdirRecordError on a dead sandbox"
  if state == jsStr "stopped" || state == jsStr "standby" then
    let _ ← Prog.effect "resumeWithClock" [sandbox]
  return sandbox

/-- `#reconnect`: `#reconnectStored` within its budget. -/
private def workdirReconnect (externalId : Json) : Prog Json :=
  withReconnectBudget (workdirReconnectStored externalId)

/-- `#workDir`. -/
private def workDir (cfg : Json) (namespace_ : Json) : Prog String := do
  let root ← Prog.effect "configString" [field (field cfg "options") "workspaceRoot"]
  let chosen := if nullish root then jsStr "/mnt/workspaces" else root
  let stripped ← Prog.effect "stripTrailingSlashes" [chosen]
  return str stripped ++ "/" ++ str namespace_

/-- `#runLifecycle`. -/
private def runLifecycle (cfg : Json) (dir : String) : Prog Unit := do
  let services ← Prog.effect "declaredServices" [cfg]
  let script ← Prog.effect "lifecycleScript" [jsStr dir, field cfg "onCreate", field cfg "onResume", services]
  if !truthy script then return
  let result ← Prog.effect "sandbox.exec" [script]
  if field result "exit_code" != toJson (0 : Nat) then
    let stderr := field result "stderr"
    let stdout := field result "stdout"
    let message := if truthy stderr then str stderr else if truthy stdout then str stdout
      else "workdir lifecycle hook failed"
    let _ ← fail message

private def harnessGuard (request : Json) : Prog Unit := do
  abortCheck "request.abortSignal?.throwIfAborted" (field request "abortSignal")

private def notPersistent : String :=
  "Harness sessions require a persistent workdir sandbox reservation key"

/-- `#persistent`: the key is only computed for a persistent config. -/
private def persistent (cfg request : Json) : Prog Bool := do
  if field cfg "persistent" != toJson true then return false
  let key ← Prog.effect "sandboxReservationKey" [request]
  return truthy key

private def workdirResume (call : Json) : Prog Json := do
  let cfg := config call
  let request := Twin.callArg call 0
  harnessGuard request
  if !(← persistent cfg request) then return ← fail notPersistent
  let key := field request "reservationKey"
  let externalId ← Prog.effect "getSandboxExternalId" [jsStr "sandbox", key]
  if !truthy externalId then
    let error ← Prog.effect "new SandboxGoneError"
      [jsStr "no reserved workdir sandbox for this Harness session"]
    return ← Prog.fail error
  let sandbox ← workdirReconnect externalId
  runLifecycle cfg (← workDir cfg key)
  let plane := field cfg "controlPlane"
  ignoring "saveSandboxInstance"
    [jsStr "sandbox", key, externalId, accountOf cfg, field plane "releaseAfterIdleSeconds"]
  Prog.spawn "queueMirrorUpsert"
    [Tools.mirrorUpsert plane (jsStr "sandbox") key externalId (field request "metadata") none]
  harnessGuard request
  return sandbox

private def workdirRelease (call : Json) : Prog Json :=
  let cfg := config call
  releaseWith "sandbox" cfg (Twin.callArg call 0) fun externalId => do
    let sandbox ← Prog.effect "this.#client.sandboxes.get" [externalId]
    let mapped ← Prog.effect "mapWorkdirState" [workdirState sandbox]
    -- A running sandbox's mounts ship what they hold first; a failed drain only logs.
    if mapped == jsStr "running" then
      let script ← Prog.effect "byeolDrainAllScript"
      let failed : Option Json ← match ← Prog.attempt "sandbox.exec" [script] with
        | .ok result =>
          if (field result "exit_code").getInt?.toOption == some 0 then pure none
          else
            let text (name : String) : String := (field result name).getStr?.toOption.getD ""
            let message := if text "stderr" != "" then text "stderr"
              else if text "stdout" != "" then text "stdout" else "workdir workspace drain failed"
            pure (some (Prog.errorJson "Error" message))
        | .threw error _ => pure (some error)
        | .pending => Prog.unsupported "a drain that never settled"
      if let some error := failed then
        let _ ← Prog.effect "toErrorMessage" [error]
    if mapped != jsStr "terminating" then
      let _ ← Prog.effect "sandbox.delete"

private def sessionField (call : Json) (name : String) : Json :=
  Twin.field (Twin.self call) ("#" ++ name)

/-- `stop` and `destroy` differ only in the executor method and its message. -/
private def endSession (method message : String) (call : Json) : Prog Json := do
  if sessionField call "shared" == toJson true then return nothing
  if undef (field (sessionField call "executor") method) then return ← fail message
  let _ ← Prog.effect s!"this.#executor.{method}"
    [Json.mkObj [("reservationKey", sessionField call "reservationKey")]]
  return nothing

private def isUrlSafe (c : Char) : Bool :=
  c.isAlphanum || c == '-' || c == '_' || c == '.' || c == '*'

private def sessionGetPortUrl (call : Json) : Prog Json := do
  let options := Twin.callArg call 0
  let previewKey := sessionField call "previewKey"
  if !truthy previewKey then return ← fail "Workdir Harness port exposure requires an API key"
  let exposed ← Prog.effect "this.#sandbox.exposePort" [field options "port"]
  let parts := (str exposed).splitOn "://"
  match parts with
  | [scheme, rest] =>
    if !rest.contains '/' || rest.contains '?' || rest.contains '#' ||
        !(str previewKey).all isUrlSafe then
      return ← Prog.unsupported "URL normalisation beyond a plain path"
    let protocol := field options "protocol"
    let next :=
      if protocol == jsStr "ws" then (if scheme == "https" then "wss" else "ws")
      else if truthy protocol then str protocol else scheme
    return jsStr (next ++ "://" ++ rest ++ "?key=" ++ str previewKey)
  | _ => Prog.unsupported "not an absolute URL"

private def sessionSpawn (call : Json) : Prog Json := do
  let options := Twin.callArg call 0
  let dir := field options "workingDirectory"
  Prog.effect "HarnessShellProcess.start" [obj
    [("executor", sessionField call "shell"), ("command", field options "command"),
     ("workingDirectory", if nullish dir then sessionField call "defaultWorkingDirectory" else dir),
     ("env", spread (sessionField call "env") (field options "env")),
     ("abortSignal", if truthy (field options "abortSignal") then field options "abortSignal" else nothing)]]

private def driverOptions (call : Json) : Json := Twin.field (Twin.self call) "#options"

/-- `#session`. -/
private def driverSession (call : Json) (sandbox : Json) : Prog Json := do
  let opts := driverOptions call
  let env ← Prog.effect "stringRecord" [field (field opts "config") "envVars"]
  let previewKey ← Prog.effect "workdirPreviewKey" [field opts "config"]
  let dir := field opts "defaultWorkingDirectory"
  let ports := field opts "ports"
  Prog.effect "new WorkdirHarnessSession" [obj
    [("sandbox", sandbox), ("executor", Twin.field (Twin.self call) "#executor"),
     ("reservationKey", field opts "reservationKey"),
     ("description", jsStr ("Broods Workdir sandbox " ++ str (field sandbox "id"))),
     ("defaultWorkingDirectory", if nullish dir then jsStr "/workspace" else dir),
     ("env", env), ("ports", if nullish ports then .arr #[] else ports),
     ("previewKey", previewKey), ("shared", toJson (field opts "shared" == toJson true))]]

private def optionalSignal (options : Json) : List (String × Json) :=
  if truthy (field options "abortSignal") then [("abortSignal", field options "abortSignal")] else []

private def optionalMetadata (opts : Json) : List (String × Json) :=
  if truthy (field opts "metadata") then [("metadata", field opts "metadata")] else []

private def report (opts options session : Json) : Prog Unit := do
  let _ ← Prog.effect "reportSandboxUsage"
    [session, field opts "onUsage", field options "abortSignal"]

private def driverCreate (call : Json) : Prog Json := do
  let options := Twin.callArg call 0
  let opts := driverOptions call
  let signal := field options "abortSignal"
  let guard := abortCheck "options.abortSignal?.throwIfAborted" signal
  let identity := field options "identity"
  let expected := field opts "bootstrapIdentity"
  if !undef identity && !undef expected && identity != expected then
    return ← fail "Workdir Harness bootstrap identity does not match this reservation"
  guard
  let shared := truthy (field opts "shared")
  let reservation ← Prog.effect "this.#executor.acquireHarnessReservation" [Json.mkObj
    ([("reservationKey", field opts "reservationKey")] ++ optionalSignal options ++
      optionalMetadata opts ++ (if shared then [("shared", toJson true)] else []))]
  Prog.catchFail
    (do
      guard
      let session ← driverSession call (field reservation "sandbox")
      report opts options session
      guard
      return Json.mkObj
        [("session", session), ("isFirstCreate", field reservation "isFirstCreate")])
    fun error => do
      if truthy (field reservation "isFirstCreate") && field opts "shared" != toJson true then
        let executor := Twin.field (Twin.self call) "#executor"
        if !undef (field executor "release") then
          ignoring "this.#executor .release"
            [Json.mkObj [("reservationKey", field opts "reservationKey")]]
      Prog.fail error

private def driverResume (call : Json) : Prog Json := do
  let options := Twin.callArg call 0
  let opts := driverOptions call
  let guard := abortCheck "options.abortSignal?.throwIfAborted" (field options "abortSignal")
  guard
  let sandbox ← Prog.effect "this.#executor.resumeHarnessReservation" [Json.mkObj
    ([("reservationKey", field opts "reservationKey")] ++ optionalSignal options ++
      optionalMetadata opts)]
  guard
  let session ← driverSession call sandbox
  report opts options session
  guard
  return session

private def workerInstanceInfo (call : Json) : Prog Json := do
  let request := Twin.callArg call 0
  let key ← Prog.effect "sandboxReservationKey" [request]
  let id ← if truthy key then Prog.effect "getSandboxExternalId" [jsStr "worker", key]
    else pure .null
  if !truthy id then return .null
  let connection ← Prog.effect "workerConnection"
  let response ← Prog.effect "callPlatformWorker"
    [connection, jsStr "cloudflare v8 worker", jsStr ("/v1/sandboxes/" ++ str id), jsStr "GET"]
  let body ← Prog.effect "response.json"
  let parsed ← Prog.effect "statusResult.parse" [body]
  let _ := response
  if truthy (field parsed "exists") then
    return Json.mkObj [("externalId", id), ("state", jsStr "suspended")]
  return .null

/-- The `drop` callback handed to `releasePlatformSandbox`. -/
private def workerDrop (request args : Json) : Prog Unit := do
  let connection ← Prog.effect "workerConnection"
  let _ ← Prog.effect "callPlatformWorker"
    [connection, jsStr "cloudflare v8 worker", jsStr ("/v1/sandboxes/" ++ str (Twin.arg args 0)),
     jsStr "DELETE"]
  let ns := field request "namespace"
  let key ← if nullish ns then Prog.effect "sandboxReservationKey" [request] else pure ns
  let _ ← Prog.effect "revokeSandboxTokens" [key, Twin.arg args 0]

private def workerRelease (call : Json) : Prog Json := do
  let cfg := config call
  Prog.drain (fun _ args => workerDrop (Twin.callArg call 0) args) 8
  let _ ← Prog.effect "releasePlatformSandbox"
    [jsStr "worker", accountOf cfg, Twin.callArg call 0, Json.mkObj [("$fn", jsStr "")]]
  return nothing

private def fnRef : Json := Json.mkObj [("$fn", jsStr "")]

/-- A whole number of the recorded JSON, or nothing when it has a fraction. -/
private def wholeNumber (j : Json) : Option Nat := j.getNat?.toOption

private def checkReply (reply : Json) (wanted what : String) : Prog Unit := do
  if field reply "type" != jsStr wanted then
    let _ ← fail s!"machine sandbox answered {what} with {str (field reply "type")}"

/-- `#ensureServices`: a machine starts any declared service that is down before each command. -/
private def machineEnsureServices (cfg connection : Json) : Prog Unit := do
  let services ← Prog.effect "declaredServices" [cfg]
  if !truthy services then return
  let id ← Prog.effect "crypto.randomUUID"
  let code ← Prog.effect "ensureServicesScript" [field services "dir", field services "list"]
  let cwd ← Prog.effect "configString" [field (field cfg "options") "cwd"]
  let env ← Prog.effect "mergeSandboxEnv" [field cfg "envVars"]
  let reply ← Prog.effect "sendFrame"
    [connection, obj [("type", jsStr "exec"), ("id", id), ("code", code), ("cwd", cwd), ("env", env),
      ("timeoutSeconds", toJson (30 : Nat)), ("outputLimitBytes", toJson (65536 : Nat))],
     toJson (35000 : Nat)]
  if field reply "type" != jsStr "result" || field reply "exitCode" != toJson (0 : Nat) then
    let detail := if field reply "type" == jsStr "result" then str (field reply "stderr")
      else str (field reply "type")
    Prog.throwError "Error" s!"machine services did not start\n{detail}"

private def machineExecutorRun (call : Json) : Prog Json := do
  let cfg := config call
  let request := Twin.callArg call 0
  let connection ← Prog.effect "connectedMachine" [cfg]
  machineEnsureServices cfg connection
  -- Its own exec: a token in the command's env stays readable in /proc after `unset`.
  let mount : Option Json ← if truthy (field request "namespace") then do
      let attribution ← Prog.effect "mountAttribution" [cfg, request]
      let path := field (field request "mount") "path"
      Prog.drain (fun label _ => do
        if label != "arg2" then Prog.unsupported s!"callback {label}"
        if truthy path then
          let _ ← Prog.effect "shellQuote" [path]) 1
      let mount ← Prog.effect "byeolMount"
        [field cfg "storage", field request "namespace", fnRef, attribution,
         field (field cfg "controlPlane") "sandboxConfigId", field (field request "mount") "root"]
      let setupId ← Prog.effect "crypto.randomUUID"
      let mounted ← Prog.effect "sendFrame"
        [connection, obj [("type", jsStr "exec"), ("id", setupId), ("code", field mount "script"),
          ("env", field mount "env"), ("timeoutSeconds", toJson (30 : Nat)),
          ("outputLimitBytes", field request "outputLimitBytes")],
         toJson (35000 : Nat)]
      if field mounted "type" != jsStr "result" || field mounted "exitCode" != toJson (0 : Nat) then
        let detail := if field mounted "type" == jsStr "result" then str (field mounted "stderr")
          else str (field mounted "type")
        Prog.throwError "Error" s!"machine workspace mount failed\n{detail}"
      pure (some mount)
    else pure none
  let id ← Prog.effect "crypto.randomUUID"
  let cwd ← Prog.effect "configString" [field (field cfg "options") "cwd"]
  let env ← Prog.effect "mergeSandboxEnv"
    [field cfg "envVars", (Json.mkObj
      ((if field request "principal" == Twin.undefinedJson then [] else [("principal", field request "principal")]) ++
       (if truthy (field request "env") then [("requestEnv", field request "env")] else [])))]
  let seconds := field request "timeoutSeconds"
  let some whole := wholeNumber seconds | Prog.unsupported "a fractional timeout"
  let frame := obj
    [("type", jsStr "exec"), ("id", id),
     ("code", match mount with
       | some m => jsStr s!"cd {str (field m "path")} || exit 1\n{str (field request "code")}"
       | none => field request "code"),
     ("cwd", cwd), ("env", env),
     ("timeoutSeconds", seconds), ("outputLimitBytes", field request "outputLimitBytes")]
  let reply ← Prog.effect "sendFrame" [connection, frame, toJson (whole * 1000 + 5000)]
  checkReply reply "result" "an exec"
  let limit := field request "outputLimitBytes"
  let stdout ← Prog.effect "truncateText" [field reply "stdout", limit]
  let stderr ← Prog.effect "truncateText" [field reply "stderr", limit]
  return Json.mkObj
    [("ok", toJson (field reply "exitCode" == toJson (0 : Nat))),
     ("runtime", jsStr "bash"),
     ("exitCode", field reply "exitCode"), ("stdout", field stdout "value"),
     ("stderr", field stderr "value"), ("durationMs", field reply "durationMs"),
     ("timedOut", field reply "timedOut"),
     ("truncated", toJson (truthy (field reply "truncated") || truthy (field stdout "truncated") ||
       truthy (field stderr "truncated"))),
     ("provider", jsStr "machine")]

private def machineComputerAction (call : Json) : Prog Json := do
  let input := Twin.callArg call 1
  let connection ← Prog.effect "connectedMachine" [Twin.callArg call 0]
  if !truthy (field connection "computer") then
    let name := str (field connection "name")
    let error ← Prog.effect "new ClientError"
      [jsStr s!"computer use is off on machine sandbox \"{name}\". On that computer, turn on \"Let agents control the screen\" in the Broods menu, or restart a terminal session with `broods machine {name} --computer`.",
       jsStr "conflict"]
    return ← Prog.fail error
  let action := field input "action"
  let listed := match field (field connection "computerActions") "$set" with
    | .arr values => values.contains action
    | _ => false
  if !listed then
    let name := str (field connection "name")
    let error ← Prog.effect "new ClientError"
      [jsStr s!"the broods CLI on machine sandbox \"{name}\" is too old for {str action}. On that computer, update it with `npm install -g broods`, then restart it: `broods machine start`, or stop it in its terminal and rerun `broods machine {name} --computer`.",
       jsStr "conflict"]
    return ← Prog.fail error
  let id ← Prog.effect "crypto.randomUUID"
  let duration := field input "duration"
  let some seconds := (if nullish duration then some 0 else wholeNumber duration)
    | Prog.unsupported "a fractional duration"
  let frame := spread input (Json.mkObj [("type", jsStr "computer"), ("id", id)])
  let reply ← Prog.effect "sendFrame" [connection, frame, toJson (30000 + seconds * 1000)]
  checkReply reply "computer-result" "a computer action"
  return reply

private def machineMcpCall (call : Json) : Prog Json := do
  let record := Twin.callArg call 0
  let connection ← Prog.effect "machineServingMcp" [record, Twin.callArg call 3]
  let id ← Prog.effect "crypto.randomUUID"
  let reply ← Prog.effect "sendFrame" [connection, Json.mkObj
    [("type", jsStr "mcp-call"), ("id", id), ("server", field record "name"),
     ("tool", Twin.callArg call 1), ("args", Twin.callArg call 2)], toJson (60000 : Nat)]
  checkReply reply "mcp-result" "an MCP call"
  if !truthy (field reply "result") then
    let error := field reply "error"
    return ← fail (if nullish error then "machine sandbox returned no MCP result" else str error)
  return field reply "result"

private def machineMcpList (call : Json) : Prog Json := do
  let record := Twin.callArg call 0
  let connection ← Prog.effect "machineServingMcp" [record, Twin.callArg call 1]
  let id ← Prog.effect "crypto.randomUUID"
  let reply ← Prog.effect "sendFrame" [connection, Json.mkObj
    [("type", jsStr "mcp-list"), ("id", id), ("server", field record "name")], toJson (60000 : Nat)]
  checkReply reply "mcp-tools" "an MCP listing"
  if !truthy (field reply "tools") then
    let error := field reply "error"
    return ← fail (if nullish error then "machine sandbox returned no MCP listing" else str error)
  return field reply "tools"

private def workerLabel : Json := jsStr "cloudflare v8 worker"

/-- `#meter`: only a config with an account is metered. -/
private def workerMeter (cfg request duration : Json) : Prog Unit := do
  let plane := field cfg "controlPlane"
  if undef plane then return
  let metadata := field request "metadata"
  let _ ← Prog.effect "recordUsage" [field plane "accountId",
    Json.mkObj [("workerMs", duration), ("workerRequests", toJson (1 : Nat))],
    obj [("projectId", field plane "projectId"), ("agentId", field metadata "agentId"),
      ("workspaceId", field metadata "workspaceId")]]

private def minNat (a b : Nat) : Nat := if a < b then a else b

/-- `#workspace`: the Worker reaches the disk through core's `/v1/byeol` pass-through, with a token
that lasts as long as the call can. -/
private def workerWorkspace (id : String) (cfg request cwd : Json) (timeoutMs : Nat) :
    Prog (Option Json) := do
  let ns := field request "namespace"
  if !truthy ns then return none
  let baseUrl ← Prog.effect "getHarnessPublicUrl"
  if !truthy baseUrl then
    Prog.throwError "Error" "A worker sandbox reaches its workspace through core: set PUBLIC_BASE_URL"
  let account := field (field cfg "controlPlane") "accountId"
  if !truthy account then
    Prog.throwError "Error" "A worker sandbox's workspace needs the run's account"
  let attribution ← Prog.effect "mountAttribution" [cfg, request]
  let ttl := (timeoutMs + 15000 + 999) / 1000
  let minted ← Prog.effect "byeolDiskToken"
    [field cfg "storage", ns, toJson ttl,
     Json.mkObj [("aud", jsStr "files"), ("account", account), ("sub", jsStr id)], attribution]
  return some (Json.mkObj
    [("path", cwd), ("url", jsStr s!"{str baseUrl}/v1/byeol"),
     ("disk", field minted "disk"), ("token", field minted "token")])

/-- `#exec`. A Worker answer of 409, 413 or 500 (`RAN_STATUSES`) means the isolate ran, so it is
metered. -/
private def workerExec (cfg request : Json) (id : String) (persist : Bool) : Prog Json := do
  let some seconds := wholeNumber (field request "timeoutSeconds")
    | Prog.unsupported "a fractional timeout"
  let some limit := wholeNumber (field request "outputLimitBytes")
    | Prog.unsupported "a fractional output limit"
  let timeoutMs := minNat (seconds * 1000) 60000
  let startedAt ← Prog.effect "Date.now"
  let cwd ← Prog.effect "requiredWorkspacePath" [request, jsStr "/workspace"]
  let workspace ← workerWorkspace id cfg request cwd timeoutMs
  Prog.catchFail
    (do
      let connection ← Prog.effect "workerConnection"
      let env ← Prog.effect "mergeSandboxEnv"
        [field cfg "envVars", (Json.mkObj (if field request "principal" == Twin.undefinedJson then [] else [("principal", field request "principal")]))]
      let body := Json.mkObj <|
        [("script", field request "code"), ("args", .arr #[]),
         ("cwd", cwd), ("env", env), ("timeoutMs", toJson timeoutMs),
         ("outputLimitBytes", toJson (minNat limit 1048576)),
         ("enableInternet", toJson (field (field cfg "network") "mode" == jsStr "allow-all")),
         ("persist", toJson persist)] ++ (match workspace with
           | some value => [("workspace", value)]
           | none => [])
      let _ ← Prog.effect "callPlatformWorker"
        [connection, workerLabel, jsStr s!"/v1/sandboxes/{id}/exec", jsStr "POST", body,
         toJson (timeoutMs + 15000)]
      let text ← Prog.effect "response.text"
      let result ← Prog.effect "parseExecResponse" [text, workerLabel]
      workerMeter cfg request (field result "duration_ms")
      return result)
    fun error => do
      let failure := field error "$error"
      let status := field (field failure "fields") "status"
      if field failure "$class" == jsStr "PlatformWorkerError" &&
          [409, 413, 500].any (fun code => status == toJson (code : Nat)) then
        let now ← Prog.effect "Date.now"
        let elapsed := (now.getInt?.toOption.getD 0) - (startedAt.getInt?.toOption.getD 0)
        workerMeter cfg request (toJson elapsed)
      Prog.fail error

private def workerRun (call : Json) : Prog Json := do
  let cfg := config call
  let request := Twin.callArg call 0
  let startedAt ← Prog.effect "Date.now"
  let key ← Prog.effect "sandboxReservationKey" [request]
  let reserved ←
    if field cfg "persistent" == toJson true && !undef key then
      Prog.effect "reservePlatformSandbox" [jsStr "worker", accountOf cfg, key]
    else pure nothing
  let finish (result : Json) : Prog Json :=
    Prog.effect "execRunResult" [request, result, jsStr "worker", startedAt]
  if undef reserved || undef key then
    let uuid ← Prog.effect "crypto.randomUUID"
    return ← finish (← workerExec cfg request ("fp-e-" ++ str uuid) false)
  Prog.drain (fun _ _ => pure ()) 1
  let outcome ← Prog.attempt "serializedByReservation" [reserved, fnRef]
  let result ← match outcome with
    | .ok value => pure value
    | .threw error _ => Prog.fail error
    | .pending => Prog.unsupported "serialized command never finished"
  Prog.spawn "queueMirrorUpsert"
    [Tools.mirrorUpsert (field cfg "controlPlane") (jsStr "worker") key reserved
      (field request "metadata") none]
  finish result

/-- `error instanceof CommandExitError`, by the recorded class name: the recorder drops the
module's classes, so the e2b SDK's class or a stand-in named after it. -/
private def isCommandExitError (error : Json) : Bool :=
  (str (field (field error "$error") "$class")).endsWith "CommandExitError"

private def promiseRef : Json := Json.mkObj [("$opaque", toJson "Promise")]

/-- `e2bExec`: runs a command, and hands back a non-zero exit, which E2B throws as
`CommandExitError`, as its result. -/
private def e2bExec (call : Json) : Prog Json := do
  let _ ← Prog.effect "e2bModule"
  let sandbox := Twin.callArg call 0
  if undef sandbox then
    return ← Prog.fail
      (errorOf "TypeError" "undefined is not an object (evaluating 'sandbox.commands')" "TypeError")
  let ran ← Prog.attempt "sandbox.commands .run" [Twin.callArg call 1, Twin.callArg call 2]
  match ran with
  | .ok value => return value
  | .threw error _ => if isCommandExitError error then return error else Prog.fail error
  | .pending => Prog.unsupported "a command that never finished"

/-- `e2bOutput`: stderr and the error text, each when present. -/
private def e2bOutput (call : Json) : Prog Json := do
  let result := Twin.callArg call 0
  let parts := [e2bResultField result "stderr", e2bResultField result "error"].filter truthy
  if parts.any (fun part => part.getStr?.toOption.isNone) then
    return ← Prog.unsupported "output that is not text"
  return jsStr ("\n".intercalate (parts.map str))

/-- The next callback the outside entered, if any. -/
private def entered : Prog (Option (String × Json)) := .input pure

/-- What a body returned or threw. A call outside the model stays one. -/
private def captured (body : Prog Json) : Prog (Except Json Json) :=
  Prog.catchFail (body.bind fun value => pure (.ok value)) fun error =>
    if (error.getObjVal? "$unsupported").isOk then Prog.fail error else pure (.error error)

/-- `#persistent` of the E2B executor. -/
private def e2bAcquire (cfg request : Json) : Prog Json := do
  let plane := field cfg "controlPlane"
  let snapshot := field cfg "snapshot"
  let _ ← Prog.effect "e2bModule"
  if !(← persistent cfg request) then
    let _ ← Prog.effect "assertSnapshotBootable" [plane, snapshot]
    let options ← Prog.effect "e2bCreateOptions" [cfg, toJson false]
    return ← Prog.effect "Sandbox.create" [options]
  let ns ← Prog.effect "sandboxReservationKey" [request]
  let externalId ← Prog.effect "getSandboxExternalId" [jsStr "e2b", ns]
  let connected ←
    if truthy externalId then
      Prog.catchFail
        (do
          let options ← Prog.effect "e2bApiOptions" [cfg]
          let sandbox ← Prog.effect "Sandbox.connect" [externalId, options]
          ignoring "saveSandboxInstance" [jsStr "e2b", ns, externalId, accountOf cfg]
          Prog.spawn "queueMirrorUpsert"
            [Tools.mirrorUpsert plane (jsStr "e2b") ns externalId (field request "metadata") none]
          pure (some sandbox))
        fun error => do
          let gone ← Prog.effect "isSandboxGoneError" [error]
          if !truthy gone then
            let _ ← Prog.fail (α := Json) error
          ignoring "deleteSandboxInstance" [jsStr "e2b", ns, accountOf cfg, externalId]
          pure none
    else pure none
  if let some sandbox := connected then return sandbox
  let _ ← Prog.effect "assertSnapshotBootable" [plane, snapshot]
  let options ← Prog.effect "e2bCreateOptions" [cfg, toJson true]
  let created ← Prog.effect "Sandbox.create" [options]
  let createdId := field created "sandboxId"
  let claimed ← Prog.catchFail
    (do
      let won ← Prog.effect "claimSandboxInstance" [jsStr "e2b", ns, createdId, accountOf cfg]
      if truthy won then
        Prog.spawn "queueMirrorUpsert"
          [Tools.mirrorUpsert plane (jsStr "e2b") ns createdId (field request "metadata") none]
        if truthy (accountOf cfg) then
          Prog.spawn "e2bSpecs" [created]
      pure (truthy won))
    fun error => do
      let api ← Prog.effect "e2bApiOptions" [cfg]
      let _ ← Prog.all [("Sandbox.kill", [createdId, api]),
        ("deleteSandboxInstance", [jsStr "e2b", ns, accountOf cfg, createdId])]
      Prog.fail error
  if claimed then return created
  let winner ← Prog.effect "getSandboxExternalId" [jsStr "e2b", ns]
  let api ← Prog.effect "e2bApiOptions" [cfg]
  ignoring "Sandbox.kill" [createdId, api]
  if !truthy winner then return ← fail "failed to reserve e2b sandbox (lost create race)"
  let again ← Prog.effect "e2bApiOptions" [cfg]
  Prog.effect "Sandbox.connect" [winner, again]

private def e2bRun (call : Json) : Prog Json := do
  let cfg := config call
  let request := Twin.callArg call 0
  let startedAt ← Prog.effect "Date.now"
  let isPersistent ← persistent cfg request
  let sandbox ← e2bAcquire cfg request
  let endMeter ←
    if isPersistent then pure nothing
    else
      Prog.drain (fun _ _ => do let _ ← Prog.attempt "e2bSpecs" [sandbox]) 1
      let meter ← Prog.effect "meterEphemeralSandbox"
        [field cfg "controlPlane", jsStr "e2b", field sandbox "sandboxId", field request "metadata", fnRef]
      pure meter
  let cleanup : Prog Unit := do
    if !isPersistent then
      let killed ← Prog.attempt "sandbox.kill"
      let _ ← Prog.effect "waitUntil" [promiseRef]
      let _ ← Prog.effect "revokeSandboxTokens" [field request "namespace", field sandbox "sandboxId"]
      let _ ← Prog.effect "waitUntil" [promiseRef]
      match killed with
      | .ok _ => if truthy endMeter then
          let _ ← Prog.effect "endMeter"
      | .threw error _ => let _ ← Prog.effect "toErrorMessage" [error]
      | .pending => pure ()
  let some seconds := wholeNumber (field request "timeoutSeconds")
    | Prog.unsupported "a fractional timeout"
  -- `#mountWorkspace` runs inside withDrain's callback, and the recording does not show its calls.
  if truthy (field request "namespace") then
    return ← Prog.unsupported "a workspace mount inside withDrain"
  let some ("arg0", _) ← entered | Prog.unsupported "withDrain did not run its work"
  let work ← captured do
    let cwd ← Prog.effect "workspacePath" [request]
    let env := field request "env"
    let envs ← Prog.effect "mergeSandboxEnv"
      [field cfg "envVars", obj [("principal", field request "principal"),
        ("requestEnv", if truthy env then env else nothing)]]
    let result ← Prog.effect "e2bExec" [sandbox, field request "code",
      obj [("timeoutMs", toJson (seconds * 1000)), ("cwd", if truthy cwd then cwd else nothing),
        ("envs", envs)]]
    let limit := field request "outputLimitBytes"
    let out := e2bResultField result "stdout"
    let stdout ← Prog.effect "truncateText" [if nullish out then jsStr "" else out, limit]
    let output ← Prog.effect "e2bOutput" [result]
    let stderr ← Prog.effect "truncateText" [output, limit]
    let now ← Prog.effect "Date.now"
    let exitCode := e2bResultField result "exitCode"
    let code := if nullish exitCode then Json.null else exitCode
    let elapsed := (now.getInt?.toOption.getD 0) - (startedAt.getInt?.toOption.getD 0)
    pure (Json.mkObj
      [("ok", toJson (code == toJson (0 : Nat))),
       ("runtime", jsStr "bash"),
       ("exitCode", code), ("stdout", field stdout "value"), ("stderr", field stderr "value"),
       ("durationMs", toJson elapsed),
       ("truncated", toJson (truthy (field stdout "truncated") || truthy (field stderr "truncated"))),
       ("provider", jsStr "e2b")])
  let _ ← Prog.attempt "withDrain" [fnRef]
  cleanup
  match work with
  | .ok answer => return answer
  | .error error => Prog.fail error

private def e2bRunBackground (call : Json) : Prog Json := do
  let cfg := config call
  let request := Twin.callArg call 0
  if !(← persistent cfg request) then
    return ← fail "background jobs require a persistent e2b sandbox reservation key"
  let sandbox ← e2bAcquire cfg request
  let path ← Prog.effect "workspacePath" [request]
  if truthy (field request "namespace") && truthy path then
    return ← Prog.unsupported "a workspace mount, which no recording reaches"
  let jobId := field request "jobId"
  let command ← Prog.effect "e2bBackgroundCommand" [request, jobId]
  let merged ← Prog.effect "mergeSandboxEnv" [field cfg "envVars"]
  let callback ← Prog.effect "callbackEnv" [field request "callback"]
  let some seconds := wholeNumber (field request "timeoutSeconds")
    | Prog.unsupported "a fractional timeout"
  let _ ← Prog.effect "sandbox.commands.run" [command, Json.mkObj
    [("background", toJson true), ("timeoutMs", toJson (seconds * 1000)),
     ("envs", spread merged callback)]]
  ignoring "handle.disconnect" []
  return Json.mkObj [("jobId", jobId), ("externalId", field sandbox "sandboxId")]

private def sandboxSource (file name : String) : String :=
  s!"apps/core/src/harness/sandbox/{file}.ts#{name}"

/-- `workdirError`. The first non-empty of stderr and stdout, else the exit code. -/
private def workdirError (call : Json) : Prog Json := do
  let result := Twin.callArg call 1
  let stderr := str (field result "stderr")
  let stdout := str (field result "stdout")
  if stderr != "" then return errorOf "Error" stderr
  if stdout != "" then return errorOf "Error" stdout
  match (field result "exit_code").getInt? with
  | .ok code =>
    return errorOf "Error" s!"Workdir failed to {str (Twin.callArg call 0)} (exit {code})"
  | .error _ => Prog.unsupported "exit code is not an integer"

/-- This author's twins. -/
def twins : List Spec.Twin :=
  [Twin.traced (sandboxSource "e2b-executor" "E2BSandboxExecutor.release") e2bRelease,
   Twin.traced (sandboxSource "e2b-executor" "E2BSandboxExecutor.snapshot") e2bSnapshot,
   Twin.traced (sandboxSource "workdir-executor" "WorkdirSandboxExecutor.resumeHarnessReservation") workdirResume,
   Twin.traced (sandboxSource "workdir-executor" "WorkdirSandboxExecutor.release") workdirRelease,
   Twin.traced (sandboxSource "workdir-harness-driver" "workdirError") workdirError,
   Twin.traced (sandboxSource "workdir-harness-driver" "WorkdirHarnessSession.stop")
     (endSession "suspend" "Workdir Harness reservation cannot be suspended"),
   Twin.traced (sandboxSource "workdir-harness-driver" "WorkdirHarnessSession.destroy")
     (endSession "release" "Workdir Harness reservation cannot be released"),
   Twin.traced (sandboxSource "workdir-harness-driver" "WorkdirHarnessSession.getPortUrl") sessionGetPortUrl,
   Twin.traced (sandboxSource "workdir-harness-driver" "WorkdirHarnessSession.spawnCommand") sessionSpawn,
   Twin.traced (sandboxSource "workdir-harness-driver" "WorkdirHarnessDriver.createSession") driverCreate,
   Twin.traced (sandboxSource "workdir-harness-driver" "WorkdirHarnessDriver.resumeSession") driverResume,
   Twin.traced (sandboxSource "worker-executor" "WorkerSandboxExecutor.getInstanceInfo") workerInstanceInfo,
   Twin.traced (sandboxSource "worker-executor" "WorkerSandboxExecutor.release") workerRelease,
   Twin.traced (sandboxSource "worker-executor" "WorkerSandboxExecutor.run") workerRun,
   Twin.traced (sandboxSource "machine-executor" "MachineSandboxExecutor.run") machineExecutorRun,
   Twin.traced (sandboxSource "machine-executor" "runMachineComputerAction") machineComputerAction,
   Twin.traced (sandboxSource "machine-executor" "runMachineMcpCall") machineMcpCall,
   Twin.traced (sandboxSource "machine-executor" "runMachineMcpList") machineMcpList,
   Twin.traced (sandboxSource "e2b-executor" "E2BSandboxExecutor.run") e2bRun,
   Twin.traced (sandboxSource "e2b-executor" "E2BSandboxExecutor.runBackground") e2bRunBackground,
   Twin.traced (sandboxSource "e2b-executor" "e2bExec") e2bExec,
   Twin.traced (sandboxSource "e2b-executor" "e2bOutput") e2bOutput]

end Spec.Sandbox.Wavesandbox4b
