import Spec.Twin
import Spec.Sandbox.Twins.Prelude
import Spec.Sandbox.Twins.Tools.Js
import Spec.Sandbox.Twins.Wavesandbox4a

namespace Spec.Sandbox.Wavesandbox8a

open Lean Spec
open Spec.Sandbox.Prelude (field isNullish isTrue isUndef orElse same str truthy undef)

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

/-- `sandbox.id`: the SDK reads it from the sandbox's record. -/
private def sandboxData (sandbox : Json) : Json := Twin.field sandbox "data"

private def sandboxId (sandbox : Json) : Json := field (sandboxData sandbox) "id"

private def sandboxState (sandbox : Json) : Json := field (sandboxData sandbox) "state"

private def errorInfo (error : Json) : Json := field error "$error"

private def errorMessage (error : Json) : String := str (field (errorInfo error) "message")

/-- `#persistent`: the key is only computed for a persistent config. -/
def persistent (call request : Json) : Prog Bool := do
  if !isTrue (field (config call) "persistent") then return false
  return truthy (← Prog.effect "sandboxReservationKey" [request, config call])

/-- `#workspaceRoot`. -/
private def workspaceRoot (call : Json) : Prog Json := do
  let configured ← Prog.effect "configString" [field (options call) "workspaceRoot"]
  Prog.effect "stripTrailingSlashes" [orElse configured (toJson "/mnt/workspaces")]

/-- `#workDir` and `#jobsDir` read the config's root only without a `mountRoot`. -/
def rootOf (call mountRoot : Json) : Prog String := do
  return str (← if isUndef mountRoot then workspaceRoot call else pure mountRoot)

/-- `#createOptions`. Each conditional spread reads its value twice, and the recording shows both. -/
private def createOptions (call request : Json) (isPersistent : Bool) : Prog Json := do
  let opts := options call
  let network ← Prog.effect "workdirNetwork"
    [field (config call) "network", toJson (truthy (field request "namespace"))]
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

/-- `EXEC_GRACE_MS` in sandbox/utils.ts. -/
private def execGraceMs : Int := 15000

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

/-- `#withinReconnectBudget`: a call raced against a timer that rejects after the budget. -/
private def withinReconnectBudget (externalId : Json) (body : Prog (Option Json)) : Prog Json := do
  let executor : Prog (Option (String × Json)) := .input .done
  match ← executor with
  | some ("arg0", _) => pure ()
  | _ => Prog.unsupported "the promise executor did not run first"
  let timer ← Prog.effect "setTimeout" [fnRef, toJson reconnectBudgetMs]
  let entered : Prog (Option (String × Json)) := .input .done
  match ← entered with
  | some ("arg1", _) => pure ()
  | _ => Prog.unsupported "the raced call did not start after the timer"
  let raced ← tryCatch body fun error => do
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
       ("message", toJson (s!"workdir host did not answer for sandbox {str externalId} " ++
         s!"within {reconnectBudgetMs / 1000}s; it may still be busy, try again")),
       ("fields", Json.mkObj []), ("$class", toJson "Error")])]
    let _ ← Prog.effect "reject" [expired]
    let _ ← Prog.effect "clearTimeout" [timer]
    Prog.fail expired

/-- `#reconnect`. -/
def reconnect (call externalId : Json) : Prog Json :=
  withinReconnectBudget externalId (reconnectStored call externalId)

/-- `#lookUp`. -/
def lookUp (externalId : Json) : Prog Json :=
  withinReconnectBudget externalId (awaitEffect "this.#client.sandboxes.get" [externalId])

/-- `#deleteFromHost`: only the host's "not_found" settles a delete that failed. -/
def deleteFromHost (sandbox : Json) : Prog Unit := do
  let state ← Prog.effect "mapWorkdirState" [sandboxState sandbox]
  if same state (toJson "terminating") then return
  let _ ← tryCatch
    (withinReconnectBudget (sandboxId sandbox) (awaitEffect "sandbox.delete" []))
    fun error => do
      if isUnsupported error then Prog.fail error
      if !truthy (← Prog.effect "hostAnswersGone" [error]) then Prog.fail error
      return Json.null

private def metadataOf (request : Json) : Json := field request "metadata"

private def releaseRequest (request key externalId : Json) : Json :=
  present [("namespace", field request "namespace"), ("reservationKey", key),
    ("expectedExternalId", externalId)]

/-- The reservation left behind when a claim is lost or rejected. -/
private def createAndClaim (call request key configured : Json) : Prog (Json × Bool × Json) := do
  let opts ← createOptions call request true
  let created ← create call opts
  let accountId := controlPlaneField call "accountId"
  let idle := controlPlaneField call "releaseAfterIdleSeconds"
  let mirrorCreated : Prog Unit := do
    let specs ← Prog.effect "workdirSpecs" [created]
    Prog.spawn "queueMirrorUpsert"
      [Tools.mirrorUpsert (field (config call) "controlPlane") (toJson "sandbox") key
        (sandboxId created) (metadataOf request) (some [("specs", specs)])]
  let claim : Prog (Option (Json × Bool × Json)) := do
    let claimed ← Prog.effect "claimSandboxInstance"
      [toJson "sandbox", key, sandboxId created, accountId, idle, present [("mountRoot", configured)]]
    if !truthy claimed then return none
    mirrorCreated
    return some (created, true, configured)
  let claimed ← tryCatch claim fun error => do
    if isUnsupported error then Prog.fail error
    let undo : Prog Unit := do
      deleteFromHost created
      let _ ← Prog.attempt "deleteSandboxInstance"
        [toJson "sandbox", key, accountId, sandboxId created]
    tryCatch undo fun failure => do
      if isUnsupported failure then Prog.fail failure
      let _ ← Prog.effect "toErrorMessage" [failure]
      mirrorCreated
    Prog.fail error
  if let some reservation := claimed then return reservation
  tryCatch (deleteFromHost created) fun error => do
    if isUnsupported error then Prog.fail error
    let _ ← Prog.effect "toErrorMessage" [error]
    pure ()
  let winner ← Prog.effect "getSandboxReservationRecord" [toJson "sandbox", key]
  if !truthy winner then
    Prog.throwError "Error" "failed to reserve workdir sandbox (lost create race)"
  return (← reconnect call (field winner "externalId"), false,
    orElse (field winner "mountRoot") configured)

/-- `#retireGone`: only the host's own answer drops the record, a dead state or "not_found". -/
def retireGone (call key externalId cause namespace_ : Json) : Prog Unit := do
  if !truthy (← Prog.effect "isSandboxGoneError" [cause]) then Prog.fail cause
  let why ← Prog.effect "toErrorMessage" [cause]
  let unconfirmed := Json.mkObj [("$error", Json.mkObj
    [("name", toJson "Error"),
     ("message", toJson (s!"workdir did not confirm that sandbox {str externalId} is gone ({str why}), " ++
       "so it is kept; try again")),
     ("fields", Json.mkObj []), ("$class", toJson "Error")])]
  let look ← tryCatch
    (some <$> lookUp externalId)
    fun error => do
      if isUnsupported error then Prog.fail error
      if truthy (← Prog.effect "hostAnswersGone" [error]) then return none
      Prog.fail unconfirmed
  if let some sandbox := look then
    let state ← Prog.effect "mapWorkdirState" [sandboxState sandbox]
    if !same state (toJson "error") && !same state (toJson "terminating") then
      Prog.fail unconfirmed
    deleteFromHost sandbox
  let ns ← if isNullish namespace_ then Prog.effect "keyNamespace" [key] else pure namespace_
  let _ ← Prog.effect "revokeSandboxTokens" [ns, externalId]
  let _ ← Prog.attempt "deleteSandboxInstance"
    [toJson "sandbox", key, controlPlaneField call "accountId", externalId]

/-- Uses a stored sandbox, and falls through to a new one when it is gone for good. -/
private def reuseReserved (call request key reserved configured : Json) :
    Prog (Option (Json × Bool × Json)) := do
  let externalId := field reserved "externalId"
  let attempt : Prog (Option (Json × Bool × Json)) := do
    let sandbox ← reconnect call externalId
    Prog.spawn "saveSandboxInstance"
      [toJson "sandbox", key, externalId, controlPlaneField call "accountId",
       controlPlaneField call "releaseAfterIdleSeconds", configured]
    let specs ← Prog.effect "workdirSpecs" [sandbox]
    Prog.spawn "queueMirrorUpsert"
      [Tools.mirrorUpsert (field (config call) "controlPlane") (toJson "sandbox") key externalId
        (metadataOf request) (some [("specs", specs)])]
    return some (sandbox, false, orElse (field reserved "mountRoot") configured)
  tryCatch attempt fun error => do
    if (error.getObjVal? "$unsupported").toOption.isSome then Prog.fail error
    if !truthy (← Prog.effect "isSandboxGoneError" [error]) then Prog.fail error
    let _ ← Prog.effect "assertNamesWorkspace" [request, key]
    retireGone call key externalId error (field request "namespace")
    return none

/-- `#acquireWithState`. -/
def acquireWithState (call request : Json) : Prog (Json × Bool × Json) := do
  let configured ← if truthy (field request "namespace") then workspaceRoot call else pure undef
  if !(← persistent call request) then
    let opts ← createOptions call request false
    return (← create call opts, true, configured)
  let key ← Prog.effect "sandboxReservationKey" [request, config call]
  let reserved ← Prog.effect "getSandboxReservationRecord" [toJson "sandbox", key]
  let expired ← if same reserved Json.null then pure false else do
    let lifecycle ← Prog.effect "resolveSandboxLifecycle" [field (config call) "lifecycle"]
    pure (truthy (← Prog.effect "outlivedMaxLifetime" [lifecycle, field reserved "claimedAt"]))
  if expired || same reserved Json.null then
    let _ ← Prog.effect "assertNamesWorkspace" [request, key]
  if expired then
    let _ ← Prog.effect "this.release" [releaseRequest request key (field reserved "externalId")]
  let externalId := if expired || same reserved Json.null then Json.null else field reserved "externalId"
  if truthy externalId then
    if let some reservation ← reuseReserved call request key reserved configured then
      return reservation
  createAndClaim call request key configured

/-- `#runLifecycle`. -/
def runLifecycle (call key mountRoot : Json) : Prog Unit := do
  let root ← rootOf call mountRoot
  let dir := s!"{root}/{str (← Prog.effect "keyNamespace" [key])}"
  let script ← Prog.effect "lifecycleScript"
    [toJson dir, field (config call) "onCreate", field (config call) "onResume"]
  if !truthy script then return ()
  let point ← Prog.effect "workspacePoint" [mountRoot, Json.mkObj [("reservationKey", key)]]
  let result ← Prog.effect "sandbox.exec" [← Prog.effect "inWorkspace" [point, script]]
  if !same (field result "exit_code") (toJson (0 : Nat)) then
    let stderr := field result "stderr"
    let stdout := field result "stdout"
    Prog.throwError "Error"
      (if truthy stderr then str stderr else if truthy stdout then str stdout
       else "workdir lifecycle hook failed")

private def mounted (call sandbox request sessions : Json) : Prog Json :=
  Prog.effect "mountWorkspace" [sessions, config call, request, sandboxId sandbox]

/-- Handles the metering callback, which reads the size the host gave. -/
private def meterCallback (sandbox : Json) (label : String) (_args : Json) : Prog Unit :=
  match label with
  | "arg4" => do
    let _ ← Prog.effect "workdirSpecs" [sandbox]
    pure ()
  | other => Prog.unsupported s!"callback {other}"

/-- `WorkdirSandboxExecutor.run`. Its command runs as an `inSandbox` callback, which answers for it: the trace
shows what that calls, but not the executor's private methods (L33). -/
def workdirRun (call : Json) : Prog Json := do
  let request := Twin.callArg call 0
  let _ ← Prog.effect "Date.now"
  let isPersistent ← persistent call request
  let (sandbox, _, mountRoot) ← acquireWithState call request
  let sessions ← Prog.effect "workdirSessions" [sandbox, ← workspaceRoot call, mountRoot]
  if !same (sandboxState sandbox) (toJson "running") then
    Prog.unsupported "a resume that changes the SDK's sandbox in place"
  let endMeter ← if isPersistent then pure Twin.undefinedJson else do
    Prog.drain (meterCallback sandbox) 2
    Prog.effect "meterEphemeralSandbox"
      [field (config call) "controlPlane", toJson "sandbox", sandboxId sandbox, metadataOf request, fnRef]
  let throwaway := if !isPersistent && truthy (field request "namespace") then sessions
    else Twin.undefinedJson
  let command : Prog Unit := do
    let _ ← mounted call sandbox request sessions
    let point ← Prog.effect "workspacePoint" [mountRoot, request]
    if isPersistent then
      let _ ← Prog.effect "sandboxReservationKey" [request, config call]
    let _ ← Prog.effect "Date.now"
    let guarded ← Prog.effect "inWorkspace" [point, field request "code"]
    let quoted ← Prog.effect "shellQuote" [guarded]
    let env ← Prog.effect "mergeSandboxEnv" [field (config call) "envVars",
      objWhen [("principal", field request "principal", !isUndef (field request "principal"))]]
    let limit := (field request "timeoutSeconds").getInt?.toOption.getD 0
    let execed ← Prog.attempt "sandbox.exec"
      [toJson s!"timeout -k 5 {limit} bash -c {str quoted}", Json.mkObj [("env", env)]]
    let late ← Prog.attempt "answerAfter" [toJson (limit * 1000 + execGraceMs),
      Json.mkObj [("exit_code", toJson 124), ("stdout", ""), ("stderr", "")]]
    let result ← match execed, late with
      | .ok value, _ => pure value
      | .threw error _, _ => Prog.fail error
      | .pending, .ok value => pure value
      | _, _ => Prog.unsupported "a race nobody won"
    for stream in ["stdout", "stderr"] do
      let text := orElse (field result stream) (toJson "")
      let _ ← Prog.effect "truncateText" [text, field request "outputLimitBytes"]
    let _ ← Prog.effect "Date.now"
    let _ ← Prog.effect "Date.now"
  let cleanup : Prog Unit := do
    if isPersistent then return
    let _ := endMeter
    Prog.spawn "sandbox.delete"
    let _ ← Prog.effect "waitUntil" [Json.mkObj [("$opaque", toJson "Promise")]]
    Prog.spawn "revokeSandboxTokens" [field request "namespace", sandboxId sandbox]
    let _ ← Prog.effect "waitUntil" [Json.mkObj [("$opaque", toJson "Promise")]]
  let result ← tryCatch
    (Wavesandbox4a.runsLast "inSandbox" [sandboxId sandbox] command [throwaway]) fun error => do
      if (error.getObjVal? "$unsupported").toOption.isNone then cleanup
      Prog.fail error
  cleanup
  return result

/-- `#requirePersistent`. -/
private def requirePersistent (call request : Json) : Prog Json := do
  if !(← persistent call request) then
    Prog.throwError "Error" "background jobs require a persistent workdir sandbox reservation key"
  Prog.effect "sandboxReservationKey" [request, config call]

/-- `WorkdirSandboxExecutor.runBackground`. -/
def workdirRunBackground (call : Json) : Prog Json := do
  let request := Twin.callArg call 0
  let key ← requirePersistent call request
  let (sandbox, _, mountRoot) ← acquireWithState call request
  Wavesandbox4a.runsLast "inSandbox" [sandboxId sandbox] do
    let configured := Wavesandbox4a.rootInCallback (config call)
    let root := if isUndef mountRoot then configured else str mountRoot
    let _ ← mounted call sandbox request
      (← Prog.effect "workdirSessions" [sandbox, toJson configured, mountRoot])
    let folder := Wavesandbox4a.namespaceOfKey (str key)
    let dir := s!"{root}/{folder}"
    let point ← Prog.effect "workspacePoint" [mountRoot, request]
    let jobsDir := s!"{root}/.fp-jobs/{folder}"
    let callback := field request "callback"
    let script ← Prog.effect "launchScript"
      [toJson jobsDir, field request "jobId", toJson dir, field request "code",
       objWhen [("maxConcurrentJobs", toJson (10 : Nat), true),
                ("callback", callback, truthy callback)]]
    let guarded ← Prog.effect "inWorkspace" [point, script]
    let merged ← Prog.effect "mergeSandboxEnv" [field (config call) "envVars"]
    let callbackVars ← Prog.effect "callbackEnv" [callback]
    let entries (value : Json) : List (String × Json) :=
      match value with
      | .obj items => items.toList
      | _ => []
    let keep := (entries merged).filter fun item => !(entries callbackVars).any (·.1 == item.1)
    let _ ← Prog.effect "sandbox.exec"
      [guarded, Json.mkObj [("env", Json.mkObj (keep ++ entries callbackVars))]]

/-- `WorkdirSandboxExecutor.acquireHarnessReservation`. A signal needs recorded aborts it lacks. -/
def workdirAcquireHarness (call : Json) : Prog Json := do
  let request := Twin.callArg call 0
  if !isUndef (field request "abortSignal") then Prog.unsupported "an abort signal"
  if !(← persistent call request) then
    Prog.throwError "Error" "Harness sessions require a persistent workdir sandbox reservation key"
  let (sandbox, isFirstCreate, mountRoot) ← acquireWithState call request
  let setup := runLifecycle call (field request "reservationKey") mountRoot
  tryCatch setup fun error => do
    if (error.getObjVal? "$unsupported").toOption.isSome then Prog.fail error
    if isFirstCreate && !isTrue (field request "shared") then
      let _ ← Prog.attempt "this.release" [request]
    Prog.fail error
  return present [("sandbox", sandbox), ("isFirstCreate", toJson isFirstCreate), ("mountRoot", mountRoot)]

/-- The twins in this file. -/
def twins : List Spec.Twin :=
  [Twin.traced "apps/core/src/harness/sandbox/workdir-executor.ts#WorkdirSandboxExecutor.run" workdirRun,
   Twin.traced "apps/core/src/harness/sandbox/workdir-executor.ts#WorkdirSandboxExecutor.runBackground" workdirRunBackground,
   Twin.traced "apps/core/src/harness/sandbox/workdir-executor.ts#WorkdirSandboxExecutor.acquireHarnessReservation" workdirAcquireHarness]

end Spec.Sandbox.Wavesandbox8a
