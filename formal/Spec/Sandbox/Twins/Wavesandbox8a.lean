import Spec.Twin
import Spec.Sandbox.Twins.Tools.Js

/-!
Twins for the functions listed in `.lake/worklist/assign8/sandbox8a.tsv`.
-/

namespace Spec.Sandbox.Wavesandbox8a

open Lean Spec

private def undef : Json := Twin.undefinedJson

private def field (value : Json) (name : String) : Json :=
  (value.getObjVal? name).toOption.getD undef

private def same (a b : Json) : Bool := a.compress == b.compress

private def isUndef (value : Json) : Bool := same value undef

private def isNullish (value : Json) : Bool := isUndef value || same value Json.null

private def truthy (value : Json) : Bool :=
  match value with
  | .null | .bool false => false
  | .str "" => false
  | .num n => n.mantissa != 0
  | other => !isUndef other

private def isTrue (value : Json) : Bool := same value (toJson true)

private def orElse (value fallback : Json) : Json :=
  if isNullish value then fallback else value

private def str (value : Json) : String := value.getStr?.toOption.getD ""

private def asInt (value : Json) : Option Int := value.getInt?.toOption

private def fnRef : Json := Json.mkObj [("$fn", toJson "")]

private def promiseRef : Json := Json.mkObj [("$opaque", toJson "Promise")]

/-- Keeps the entries whose value is set, as a spread of `cond ? {k: v} : {}` does. -/
private def objWhen (entries : List (String × Json × Bool)) : Json :=
  Json.mkObj (entries.filterMap fun (key, value, keep) => if keep then some (key, value) else none)

/-- JSON drops a key whose value is `undefined`. -/
private def present (entries : List (String × Json)) : Json :=
  Json.mkObj (entries.filter fun entry => !isUndef entry.2)

private def config (call : Json) : Json := Twin.field (Twin.self call) "#config"

private def options (call : Json) : Json := orElse (field (config call) "options") (Json.mkObj [])

private def controlPlaneField (call : Json) (name : String) : Json :=
  field (field (config call) "controlPlane") name

/-- `shellQuote`, for the one site that passes it to `map` where the recorder cannot see it. -/
private def shellQuoted (text : String) : String :=
  "'" ++ text.replace "'" "'\\''" ++ "'"

/-- Removes the trailing slashes `replace(/\/+$/, "")` strips. -/
private def dropTrailingSlashes (text : String) : String :=
  String.ofList (text.toList.reverse.dropWhile (· == '/')).reverse

/-- `sandbox.id`: the SDK reads it from the sandbox's record. -/
private def sandboxData (sandbox : Json) : Json := Twin.field sandbox "data"

private def sandboxId (sandbox : Json) : Json := field (sandboxData sandbox) "id"

private def sandboxState (sandbox : Json) : Json := field (sandboxData sandbox) "state"

private def errorInfo (error : Json) : Json := field error "$error"

private def errorMessage (error : Json) : String := str (field (errorInfo error) "message")

/-- `#persistent`: the key is only computed for a persistent config. -/
def persistent (call request : Json) : Prog Bool := do
  if !isTrue (field (config call) "persistent") then return false
  return truthy (← Prog.effect "sandboxReservationKey" [request])

/-- `#workspaceRoot`. -/
private def workspaceRoot (call : Json) : Prog Json := do
  let configured ← Prog.effect "configString" [field (options call) "workspaceRoot"]
  Prog.effect "stripTrailingSlashes" [orElse configured (toJson "/mnt/workspaces")]

private def workDir (call : Json) (key : Json) : Prog String := do
  return s!"{str (← workspaceRoot call)}/{str key}"

/-- `#createOptions`. Each conditional spread reads its value twice, and the recording shows both. -/
private def createOptions (call request : Json) (isPersistent : Bool) : Prog Json := do
  let opts := options call
  let network ← Prog.effect "workdirNetwork"
    [field (config call) "network", ← Prog.effect "reachesByeol" [request]]
  let image ← Prog.effect "configString" [field (config call) "snapshot"]
  let firstResources ← Prog.effect "workdirResources" [config call]
  let resources ← if truthy firstResources then Prog.effect "workdirResources" [config call]
    else pure undef
  let firstVersion ← Prog.effect "configString" [field opts "imageVersion"]
  let version ← if truthy firstVersion then Prog.effect "configString" [field opts "imageVersion"]
    else pure undef
  let autoStop : Option Int ← if isPersistent then do
      let lifecycle ← Prog.effect "resolveSandboxLifecycle" [field (config call) "lifecycle"]
      match asInt (field lifecycle "idleTimeoutSeconds") with
      | some idle => pure (some (min (max idle 30) 3600))
      | none => Prog.unsupported "an idle timeout that is not an integer"
    else pure none
  let startup := objWhen [("network", network, truthy network)]
  let hasStartup := truthy network
  return objWhen
    [("resources", resources, truthy firstResources),
     ("image", image, truthy image),
     ("image_version", version, truthy firstVersion),
     ("docker", Json.mkObj [("enabled", toJson true)], isTrue (field opts "docker")),
     ("auto_stop_seconds", toJson (autoStop.getD 0), autoStop.isSome),
     ("startup", startup, hasStartup)]

/-- What `#create` does with the SDK's answer: an admission refusal becomes a capacity error. -/
private def createOutcome : Outcome → Prog Json
  | .ok sandbox => pure sandbox
  | .threw error _ => do
    let status := asInt (field (field (errorInfo error) "fields") "status")
    if same (field (errorInfo error) "$class") (toJson "SandboxError") &&
        (status == some 429 || status == some 503) then
      let capacity ← Prog.effect "new SandboxCapacityError" [toJson (errorMessage error)]
      Prog.fail capacity
    else
      Prog.fail error
  | .pending => Prog.unsupported "sandbox creation never finished"

/-- `#create`. -/
private def create (call : Json) (createOpts : Json) : Prog Json := do
  let _ ← Prog.effect "assertSnapshotBootable" [field (config call) "controlPlane", field createOpts "image"]
  createOutcome (← Prog.attempt "this.#client.sandboxes.create" [createOpts])

/-- `RECONNECT_BUDGET_MS` in workdir-executor.ts. -/
private def reconnectBudgetMs : Nat := 60000

private def isUnsupported (error : Json) : Bool := (error.getObjVal? "$unsupported").toOption.isSome

/-- The entry `resumesInFlight` held for this sandbox when the call began, if any. -/
private def resumeInFlight (call externalId : Json) : Option Json :=
  let pairs := (field (Twin.moduleValue call "resumesInFlight") "$map").getArr?.toOption.getD #[]
  (pairs.toList.find? (fun pair => same (Twin.arg pair 0) externalId)).map (Twin.arg · 1)

/-- An awaited effect: `none` when the recording never saw it settle: the budget ran out. -/
private def awaitEffect (fn : String) (args : List Json) : Prog (Option Json) := do
  match ← Prog.attempt fn args with
  | .ok value => return some value
  | .threw error _ => Prog.fail error
  | .pending => return none

/-- `#reconnectStored`: `none` when an answer never came before the budget ran out. -/
private def reconnectStored (call externalId : Json) : Prog (Option Json) := do
  match resumeInFlight call externalId with
  | none => pure ()
  | some promise =>
    let settled := ((field promise "$fields").getObjVal? "$resolved").toOption.isSome
    if !settled then
      Prog.unsupported "a resume in flight the recording does not show resolved"
  let some sandbox ← awaitEffect "this.#client.sandboxes.get" [externalId] | return none
  let rawState := sandboxState sandbox
  let state ← Prog.effect "mapWorkdirState" [rawState]
  if same state (toJson "error") || same state (toJson "terminating") then
    let reason ← Prog.effect "workdirRecordError" [sandbox]
    let suffix := if truthy reason then s!": {str reason}" else ""
    let gone ← Prog.effect "new SandboxGoneError"
      [toJson s!"workdir sandbox {str externalId} is {str rawState}{suffix}"]
    Prog.fail gone
  if same rawState (toJson "stopped") || same rawState (toJson "standby") then
    let some _ ← awaitEffect "resumeWithClock" [sandbox] | return none
  return some sandbox

/-- `#reconnect`: `#reconnectStored` raced against a timer that rejects after the budget. -/
def reconnect (call externalId : Json) : Prog Json := do
  let executor : Prog (Option (String × Json)) := .input .done
  match ← executor with
  | some ("arg0", _) => pure ()
  | _ => Prog.unsupported "the promise executor did not run first"
  let timer ← Prog.effect "setTimeout" [fnRef, toJson reconnectBudgetMs]
  let raced ← tryCatch (reconnectStored call externalId) fun error => do
    if isUnsupported error then Prog.fail error
    let _ ← Prog.effect "clearTimeout" [timer]
    Prog.fail error
  match raced with
  | some sandbox =>
    let _ ← Prog.effect "clearTimeout" [timer]
    return sandbox
  | none =>
    let fired : Prog (Option (String × Json)) := .input .done
    match ← fired with
    | some ("arg0", _) => pure ()
    | _ => Prog.unsupported "an answer that never came while the timer did not fire"
    let expired := Json.mkObj [("$error", Json.mkObj
      [("name", toJson "Error"),
       ("message", toJson (s!"workdir host did not answer a reconnect to sandbox {str externalId} " ++
         s!"within {reconnectBudgetMs / 1000}s; it may still be resuming, try again")),
       ("fields", Json.mkObj []), ("$class", toJson "Error")])]
    let _ ← Prog.effect "reject" [expired]
    let _ ← Prog.effect "clearTimeout" [timer]
    Prog.fail expired

private def metadataOf (request : Json) : Json := field request "metadata"

private def releaseRequest (key externalId : Json) : Json :=
  Json.mkObj [("reservationKey", key), ("expectedExternalId", externalId)]

/-- The reservation left behind when a claim is lost or rejected. -/
private def createAndClaim (call request key : Json) : Prog (Json × Bool) := do
  let opts ← createOptions call request true
  let created ← create call opts
  let accountId := controlPlaneField call "accountId"
  let idle := controlPlaneField call "releaseAfterIdleSeconds"
  let claim : Prog (Option (Json × Bool)) := do
    let claimed ← Prog.effect "claimSandboxInstance"
      [toJson "sandbox", key, sandboxId created, accountId, idle]
    if !truthy claimed then return none
    let specs ← Prog.effect "configuredSandboxSpecs" [config call]
    Prog.spawn "queueMirrorUpsert"
      [Tools.mirrorUpsert (field (config call) "controlPlane") (toJson "sandbox") key
        (sandboxId created) (metadataOf request) (some [("specs", specs)])]
    return some (created, true)
  let claimed ← tryCatch claim fun error => do
    if (error.getObjVal? "$unsupported").toOption.isSome then Prog.fail error
    let _ ← Prog.all
      [("created.delete", []),
       ("deleteSandboxInstance", [toJson "sandbox", key, accountId, sandboxId created])]
    Prog.fail error
  if let some reservation := claimed then return reservation
  let winner ← Prog.effect "getSandboxExternalId" [toJson "sandbox", key]
  match ← Prog.attempt "created.delete" with
  | .threw error _ => let _ ← Prog.effect "toErrorMessage" [error]
  | _ => pure ()
  if !truthy winner then
    Prog.throwError "Error" "failed to reserve workdir sandbox (lost create race)"
  return (← reconnect call winner, false)

/-- Uses a stored sandbox, and falls through to a new one when it is gone for good. -/
private def reuseReserved (call request key externalId : Json) : Prog (Option (Json × Bool)) := do
  let attempt : Prog (Option (Json × Bool)) := do
    let sandbox ← reconnect call externalId
    Prog.spawn "saveSandboxInstance"
      [toJson "sandbox", key, externalId, controlPlaneField call "accountId",
       controlPlaneField call "releaseAfterIdleSeconds"]
    Prog.spawn "queueMirrorUpsert"
      [Tools.mirrorUpsert (field (config call) "controlPlane") (toJson "sandbox") key externalId
        (metadataOf request) none]
    return some (sandbox, false)
  tryCatch attempt fun error => do
    if (error.getObjVal? "$unsupported").toOption.isSome then Prog.fail error
    if !truthy (← Prog.effect "isSandboxGoneError" [error]) then Prog.fail error
    let _ ← Prog.effect "this.release" [releaseRequest key externalId]
    return none

/-- `#acquireWithState`. -/
def acquireWithState (call request : Json) : Prog (Json × Bool) := do
  if !(← persistent call request) then
    let opts ← createOptions call request false
    return (← create call opts, true)
  let key ← Prog.effect "sandboxReservationKey" [request]
  let reserved ← Prog.effect "getSandboxReservationRecord" [toJson "sandbox", key]
  let expired ← if same reserved Json.null then pure false else do
    let lifecycle ← Prog.effect "resolveSandboxLifecycle" [field (config call) "lifecycle"]
    pure (truthy (← Prog.effect "outlivedMaxLifetime" [lifecycle, field reserved "claimedAt"]))
  if expired then
    let _ ← Prog.effect "this.release" [releaseRequest key (field reserved "externalId")]
  let externalId := if expired || same reserved Json.null then Json.null else field reserved "externalId"
  if truthy externalId then
    if let some reservation ← reuseReserved call request key externalId then
      return reservation
  createAndClaim call request key

/-- `#runLifecycle`. -/
private def runLifecycle (call : Json) (dir : String) : Prog Unit := do
  let services ← Prog.effect "declaredServices" [config call]
  let script ← Prog.effect "lifecycleScript"
    [toJson dir, field (config call) "onCreate", field (config call) "onResume", services]
  if !truthy script then return ()
  let result ← Prog.effect "sandbox.exec" [script]
  if !same (field result "exit_code") (toJson (0 : Nat)) then
    let stderr := field result "stderr"
    let stdout := field result "stdout"
    Prog.throwError "Error"
      (if truthy stderr then str stderr else if truthy stdout then str stdout
       else "workdir lifecycle hook failed")

private def floorSeconds (now : Json) : Prog Int :=
  match asInt now with
  | some ms => pure (ms / 1000)
  | none => Prog.unsupported "a clock that is not an integer"

/-- `#ensureMount`: mounts the workspace in its own exec, so the token never reaches the command.
Answers the mount's drain script. -/
private def ensureMount (call sandbox request : Json) : Prog (Option Json) := do
  if !truthy (field request "namespace") then return none
  let attribution ← Prog.effect "mountAttribution" [config call, request]
  -- The recording shows only the callback's `shellQuote`, so the path is read off the config here.
  let mountPath := field (field request "mount") "path"
  let path ← if truthy mountPath then pure (str mountPath) else
    match field request "workspaceRoot", field (options call) "workspaceRoot" with
    | .str given, _ => pure s!"{dropTrailingSlashes given}/{str (field request "namespace")}"
    | given, configured =>
      if isUndef given && isUndef configured then pure s!"/mnt/workspaces/{str (field request "namespace")}"
      else Prog.unsupported "a mount root the recording does not show being read"
  let mountPathWord : String → Json → Prog Unit := fun label _ => do
    if label != "arg2" then Prog.unsupported s!"callback {label}"
    let _ ← Prog.effect "shellQuote" [toJson path]
  Prog.drain mountPathWord 1
  let mount ← Prog.effect "byeolMount"
    [field (config call) "storage", field request "namespace", fnRef, attribution, sandboxId sandbox,
     field (field request "mount") "root"]
  let result ← Prog.effect "sandbox.exec"
    [field mount "script", Json.mkObj [("env", field mount "env")]]
  if !same (field result "exit_code") (toJson (0 : Nat)) then
    let stderr := field result "stderr"
    let stdout := field result "stdout"
    Prog.throwError "Error"
      (if truthy stderr then str stderr else if truthy stdout then str stdout
       else "workdir workspace mount failed")
  return some (field mount "drain")

/-- Handles the metering callback, which reads the configured specs. -/
private def meterCallback (call : Json) (label : String) (_args : Json) : Prog Unit :=
  match label with
  | "arg4" => do
    let _ ← Prog.effect "configuredSandboxSpecs" [config call]
    pure ()
  | other => Prog.unsupported s!"callback {other}"

/-- `WorkdirSandboxExecutor.run`. -/
def workdirRun (call : Json) : Prog Json := do
  let request := Twin.callArg call 0
  let startedAt ← match asInt (← Prog.effect "Date.now") with
    | some now => pure now
    | none => Prog.unsupported "a clock that is not an integer"
  let isPersistent ← persistent call request
  let (sandbox, _) ← acquireWithState call request
  if !isPersistent then
    Prog.drain (meterCallback call) 2
    let _ ← Prog.effect "meterEphemeralSandbox"
      [field (config call) "controlPlane", toJson "sandbox", sandboxId sandbox, metadataOf request, fnRef]
  -- The rest runs as a `withDrain` callback, whose own calls the recording shows only in part.
  let _ := startedAt
  Prog.unsupported "the command runs inside withDrain"

/-- `#requirePersistent`. -/
private def requirePersistent (call request : Json) : Prog Json := do
  if !(← persistent call request) then
    Prog.throwError "Error" "background jobs require a persistent workdir sandbox reservation key"
  Prog.effect "sandboxReservationKey" [request]

/-- `WorkdirSandboxExecutor.runBackground`. -/
def workdirRunBackground (call : Json) : Prog Json := do
  let request := Twin.callArg call 0
  let key ← requirePersistent call request
  let (sandbox, _) ← acquireWithState call request
  let _ ← ensureMount call sandbox request
  runLifecycle call (← workDir call key)
  let jobId := field request "jobId"
  let jobsDir := s!"{str (← workspaceRoot call)}/.fp-jobs/{str key}"
  let dir ← workDir call key
  let callback := field request "callback"
  let script ← Prog.effect "launchScript"
    [toJson jobsDir, jobId, toJson dir, field request "code",
     objWhen [("maxConcurrentJobs", toJson (10 : Nat), true),
              ("callback", callback, truthy callback)]]
  let merged ← Prog.effect "mergeSandboxEnv" [field (config call) "envVars"]
  let callbackVars ← Prog.effect "callbackEnv" [callback]
  let entries (value : Json) : List (String × Json) :=
    match value with
    | .obj items => items.toList
    | _ => []
  let keep := (entries merged).filter fun item => !(entries callbackVars).any (·.1 == item.1)
  let result ← Prog.effect "sandbox.exec"
    [script, Json.mkObj [("env", Json.mkObj (keep ++ entries callbackVars))]]
  if !same (field result "exit_code") (toJson (0 : Nat)) then
    let stderr := field result "stderr"
    let stdout := field result "stdout"
    Prog.throwError "Error"
      (if truthy stderr then str stderr else if truthy stdout then str stdout
       else "failed to launch background job")
  return Json.mkObj [("jobId", jobId), ("externalId", sandboxId sandbox)]

/-- `WorkdirSandboxExecutor.acquireHarnessReservation`. A signal needs recorded aborts it lacks. -/
def workdirAcquireHarness (call : Json) : Prog Json := do
  let request := Twin.callArg call 0
  if !isUndef (field request "abortSignal") then Prog.unsupported "an abort signal"
  if !(← persistent call request) then
    Prog.throwError "Error" "Harness sessions require a persistent workdir sandbox reservation key"
  let (sandbox, isFirstCreate) ← acquireWithState call request
  let setup : Prog Unit := do runLifecycle call (← workDir call (field request "reservationKey"))
  tryCatch setup fun error => do
    if (error.getObjVal? "$unsupported").toOption.isSome then Prog.fail error
    if isFirstCreate && !isTrue (field request "shared") then
      let _ ← Prog.attempt "this.release" [request]
    Prog.fail error
  return Json.mkObj [("sandbox", sandbox), ("isFirstCreate", toJson isFirstCreate)]

/-- This author's twins. -/
def twins : List Spec.Twin :=
  [Twin.traced "apps/core/src/harness/sandbox/workdir-executor.ts#WorkdirSandboxExecutor.run" workdirRun,
   Twin.traced "apps/core/src/harness/sandbox/workdir-executor.ts#WorkdirSandboxExecutor.runBackground" workdirRunBackground,
   Twin.traced "apps/core/src/harness/sandbox/workdir-executor.ts#WorkdirSandboxExecutor.acquireHarnessReservation" workdirAcquireHarness]

end Spec.Sandbox.Wavesandbox8a
