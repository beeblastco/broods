import Spec.Twin
import Spec.Sandbox.Twins.Tools.Js
import Spec.Sandbox.Twins.Wavesandbox4a
import Spec.Sandbox.Twins.Wavesandbox8a

/-!
Twins of the Daytona executor's reserved-sandbox paths: acquire with its claim race, background
jobs, job status, logs and stop, release, snapshot, and `run` for both reserved and ephemeral
sandboxes. The private
helpers (`#acquire`, `#reconnect`, `#reserved`, `#runLifecycle`, `#shell`) are inlined.
-/

namespace Spec.Sandbox.Wave11

open Lean Spec

private def field (value : Json) (name : String) : Json :=
  (value.getObjVal? name).toOption.getD Twin.undefinedJson

private def undef (value : Json) : Bool := value == Twin.undefinedJson
private def str (value : Json) : String := value.getStr?.toOption.getD ""
private def truthy (value : Json) : Bool := !undef value && Tools.truthy value
private def nullish (value : Json) : Bool := undef value || value == .null
private def jsStr (text : String) : Json := toJson text
private def nothing : Json := Twin.undefinedJson

/-- `value ?? fallback`. -/
private def orElse (value fallback : Json) : Json := if nullish value then fallback else value

private def errorOf (message : String) : Json :=
  Json.mkObj [("$error", Json.mkObj
    [("name", jsStr "Error"), ("message", jsStr message), ("fields", Json.mkObj []),
     ("$class", jsStr "Error")])]

private def fail {α : Type} (message : String) : Prog α := Prog.fail (errorOf message)

private def config (call : Json) : Json := Twin.field (Twin.self call) "#config"
private def accountOf (cfg : Json) : Json := field (field cfg "controlPlane") "accountId"

/-- `.catch(() => {})` around one effect. -/
private def ignoring (fn : String) (args : List Json) : Prog Unit := do
  let _ ← Prog.attempt fn args

/-- A `try`/`catch` that lets a model opt-out through untouched. -/
private def catching {α : Type} (body : Prog α) (handler : Json → Prog α) : Prog α :=
  Prog.catchFail body fun error =>
    if (error.getObjVal? "$unsupported").toOption.isSome then Prog.fail error else handler error

private def daytona : Json := jsStr "daytona"

/-- `#persistent`: the key is only computed for a persistent config. -/
private def persistent (cfg request : Json) : Prog Bool := do
  if field cfg "persistent" != toJson true then return false
  let key ← Prog.effect "sandboxReservationKey" [request, cfg]
  return truthy key

/-- `CAPACITY_ERROR_CODES`. -/
private def capacityCodes : List String :=
  ["OVERLOADED", "PLACEMENT_UNAVAILABLE", "REGION_UNAVAILABLE", "SERVICE_UNAVAILABLE"]

/-- The SDK 2.x classes that carry a code the executor reads, and their `DaytonaError` ancestors
(`@daytona/sdk/v2` `errors/DaytonaError.js`: OVERLOADED, PLACEMENT_UNAVAILABLE, REGION_UNAVAILABLE,
SERVICE_UNAVAILABLE, V0_SANDBOX_NOT_FOUND, V0_SANDBOX_NOT_IMPORTABLE). -/
private def daytonaErrorClasses : List String :=
  ["DaytonaError", "OverloadedError", "RateLimitError", "LimitExceededError",
   "ServiceUnavailableError", "ConflictError", "SandboxTerminalStateError", "QueueTimeoutError",
   "RequestTimeoutError", "ImageBuildTimeoutError", "NotFoundError"]

/-- `WAKE_OPTIONS` passed to `sandbox.start` and `sandbox.resume`. -/
private def wakeOptions : Json :=
  Json.mkObj [("queueTimeoutSeconds", toJson (30 : Nat)), ("timeoutSeconds", toJson (60 : Nat))]

/-- `POST_CREATE_WAIT_SECONDS` passed to `sandbox.wait` after `client.create`. -/
private def postCreateWaitOptions : Json :=
  Json.mkObj [("timeoutSeconds", toJson (15 : Nat))]

/-- `createCapacityErrorCode`: returns the code string for Daytona create-time capacity refusals
and queue timeouts, or `none` when the error should pass through. -/
private def createCapacityErrorCode (error : Json) : Prog (Option String) := do
  let thrown := field error "$error"
  let cls := str (field thrown "$class")
  let fields := field thrown "fields"
  if cls == "QueueTimeoutError" ||
     ((cls == "SandboxTerminalStateError" || cls == "ImageBuildTimeoutError") &&
       field fields "reason" == jsStr "queue_timed_out") then
    return some "QUEUE_TIMEOUT"
  if cls == "LimitExceededError" && field fields "limit" == jsStr "max_queued_vms" then
    let code := str (field fields "code")
    return some (if code.isEmpty then "LIMIT_EXCEEDED" else code)
  let code := str (field fields "code")
  if !capacityCodes.contains code then return none
  if !daytonaErrorClasses.contains cls then
    return ← Prog.unsupported "whether this error class extends DaytonaError"
  return some code

private def rethrowCapacity {α : Type} (queuedWaitTimeout : Bool) (error : Json) : Prog α := do
  if queuedWaitTimeout then
    let capacity ← Prog.effect "new SandboxCapacityError"
      [jsStr "Daytona cannot place a sandbox in the selected region right now (QUEUE_TIMEOUT). Retry, or pick another region."]
    return ← Prog.fail capacity
  match ← Prog.effect "createCapacityErrorCode" [error] with
  | .str code =>
    let capacity ← Prog.effect "new SandboxCapacityError"
      [jsStr s!"Daytona cannot place a sandbox in the selected region right now ({code}). Retry, or pick another region."]
    Prog.fail capacity
  | _ => Prog.fail error

/-- `V0_GONE_CODES`. -/
private def v0GoneCodes : List String := ["V0_SANDBOX_NOT_FOUND", "V0_SANDBOX_NOT_IMPORTABLE"]

/-- `isV0Gone`: a `DaytonaError` whose code is one of the v0 bridge answers. -/
private def isV0Gone (error : Json) : Prog Bool := do
  let thrown := field error "$error"
  if !v0GoneCodes.contains (str (field (field thrown "fields") "code")) then return false
  if !daytonaErrorClasses.contains (str (field thrown "$class")) then
    return ← Prog.unsupported "whether this error class extends DaytonaError"
  return true

/-- `#create`: a sandbox that the SDK made and gave up on is deleted without waiting. SDK capacity codes
become a capacity error, anything else passes through. -/
private def create (client createArg : Json) : Prog Json := do
  let registryImage := field createArg "registryImage"
  let sandbox ← catching
    (do
      let name ← if truthy registryImage then Prog.effect "pulledImageName" [client, registryImage]
        else pure (field createArg "snapshot")
      match ← Prog.attempt "client .create" [name, field createArg "options"] with
      | .ok sandbox => pure sandbox
      | .threw error _ =>
        let thrown := field error "$error"
        let cls := field thrown "$class"
        if cls == jsStr "SandboxTerminalStateError" || cls == jsStr "QueueTimeoutError" then
          Prog.spawn "client.delete" [field (field thrown "fields") "sandboxId"]
          let _ ← Prog.effect "waitUntil" [Json.mkObj [("$opaque", jsStr "Promise")]]
        return ← Prog.fail error
      | .pending => return ← Prog.unsupported "client.create never settled")
    (rethrowCapacity false)
  if (sandbox.getObjVal? "$opaque").isOk then
    return ← Prog.unsupported "an SDK Sandbox whose state is behind getters"
  if field sandbox "state" != jsStr "started" then
    match ← Prog.attempt "sandbox .wait" [postCreateWaitOptions] with
    | .ok _ => pure ()
    | .threw error _ =>
      let thrown := field error "$error"
      let cls := str (field thrown "$class")
      let queuedTimeout :=
        field sandbox "state" == jsStr "queued" &&
        (cls == "RequestTimeoutError" || cls == "ImageBuildTimeoutError")
      ignoring "sandbox.delete" []
      return ← rethrowCapacity queuedTimeout error
    | .pending => return ← Prog.unsupported "sandbox.wait never settled"
  return sandbox

/-- `DISABLED` from `@daytona/sdk/v2`, which turns a lifecycle timer off. -/
private def disabled : Int := -1

/-- `PERSISTENT_TIMEOUT_SECONDS`. -/
private def persistentTimeoutSeconds : Nat := 86400

/-- Days from 1970-01-01 to a civil date, by Hinnant's `days_from_civil` (years from 1 on). -/
private def daysFromCivil (year month day : Nat) : Int :=
  let y : Int := year - (if month <= 2 then 1 else 0)
  let era := y / 400
  let yoe := y - era * 400
  let shifted : Int := if month > 2 then month - 3 else month + 9
  let doy := (153 * shifted + 2) / 5 + day - 1
  let doe := yoe * 365 + yoe / 4 - yoe / 100 + doy
  era * 146097 + doe - 719468

/-- Exactly `n` ASCII digits at the front of `cs`, and what follows them. -/
private def takeDigits (n : Nat) (cs : List Char) : Option (Nat × List Char) := do
  let head := cs.take n
  guard (head.length == n && head.all Char.isDigit)
  return (head.foldl (fun acc c => acc * 10 + (c.toNat - '0'.toNat)) 0, cs.drop n)

/-- `Date.parse` of an RFC 3339 instant as Bun reads one: `YYYY-MM-DD`, `T` or `t`, `HH:MM`, optional
`:SS` with an optional fraction of any length (cut to milliseconds), then `Z`, `z` or `±HH:MM`. A day
past its month rolls over, as in Bun. Any other text is `none`, which the caller leaves unsupported. -/
def isoMillis (text : String) : Option Int := do
  let (year, cs) ← takeDigits 4 text.toList
  guard (cs.head? == some '-')
  let (month, cs) ← takeDigits 2 (cs.drop 1)
  guard (cs.head? == some '-')
  let (day, cs) ← takeDigits 2 (cs.drop 1)
  guard (cs.head? == some 'T' || cs.head? == some 't')
  let (hour, cs) ← takeDigits 2 (cs.drop 1)
  guard (cs.head? == some ':')
  let (minute, cs) ← takeDigits 2 (cs.drop 1)
  let (second, milli, cs) ← match cs with
    | ':' :: rest => do
      let (second, rest) ← takeDigits 2 rest
      match rest with
      | '.' :: frac =>
        let digits := frac.takeWhile Char.isDigit
        guard !digits.isEmpty
        let (milli, _) ← takeDigits 3 ((digits ++ ['0', '0', '0']).take 3)
        pure (second, milli, frac.drop digits.length)
      | _ => pure (second, 0, rest)
    | _ => pure (0, 0, cs)
  let offset ← match cs with
    | ['Z'] | ['z'] => pure (0 : Int)
    | sign :: rest => do
      guard (sign == '+' || sign == '-')
      let (oh, rest) ← takeDigits 2 rest
      guard (rest.head? == some ':')
      let (om, rest) ← takeDigits 2 (rest.drop 1)
      guard (rest.isEmpty && oh < 24 && om < 60)
      let minutes : Int := oh * 60 + om
      pure (if sign == '+' then minutes else -minutes)
    | [] => none
  guard (1 <= month && month <= 12 && 1 <= day && day <= 31 && hour < 24 && minute < 60 &&
    second < 60)
  return daysFromCivil year month day * 86400000 +
    ((hour * 60 + minute) * 60 + second) * 1000 + milli - offset * 60000

/-- The re-arm after `#reconnect`'s switch: an empty `timeoutAt` parses to NaN and never re-arms. -/
private def rearm (sandbox : Json) : Prog Unit := do
  let policy := field sandbox "lifecyclePolicy"
  let raw := if nullish policy then nothing else field policy "timeoutAt"
  let parsed ← match raw with
    | .str text => if text.isEmpty then pure none else
        match isoMillis text with
        | some at_ => pure (some at_)
        | none => Prog.unsupported "a timeoutAt that is not an RFC 3339 instant"
    | _ => if nullish raw then pure none else Prog.unsupported "a timeoutAt that is not a string"
  let now ← Prog.effect "Date.now"
  let nowMs ← match now.getInt? with
    | .ok ms => pure ms
    | .error _ => Prog.unsupported "Date.now that is not an integer"
  if let some at_ := parsed then
    if at_ - nowMs < (persistentTimeoutSeconds * 1000 / 2 : Nat) then
      let _ ← Prog.effect "sandbox.updateLifecyclePolicy"
        [Json.mkObj [("timeoutSeconds", toJson persistentTimeoutSeconds)]]

/-- `#workspaceRoot`: `workspaceRoot` option, `/mnt/workspaces` by default, no trailing slashes. -/
private def workspaceRoot (cfg : Json) : Prog String := do
  let root ← Prog.effect "configString" [field (field cfg "options") "workspaceRoot"]
  let chosen := if nullish root then "/mnt/workspaces" else str root
  return String.ofList (chosen.toList.reverse.dropWhile (· == '/')).reverse

private def jobsDir (cfg mountRoot key : Json) : Prog String := do
  let root ← if undef mountRoot then workspaceRoot cfg else pure (str mountRoot)
  return root ++ "/.fp-jobs/" ++ str (← Prog.effect "keyNamespace" [key])

/-- `#shell`. -/
private def shell (code : Json) : Prog Json := do
  let response ← Prog.effect "sandbox.process.run" [code]
  return field response "stdout"

/-- A character that can appear in a JavaScript numeric literal: decimal, hex, octal, binary,
exponent, sign, point, or a letter of `Infinity`. -/
private def numericChar (c : Char) : Bool :=
  c.isDigit || "+-.xXoObBaAcCdDeEfFInity".contains c

/-- `Number((await #shell(sandbox, liveJobCountScript(jobsDir))).trim()) > 0`: empty is 0, and text
with no digit, or with a character no numeric literal has, is NaN unless it spells Infinity. -/
private def liveJobs (dir : String) : Prog Bool := do
  let script ← Prog.effect "liveJobCountScript" [jsStr dir]
  let trimmed := (str (← shell script)).trimAscii.toString
  if trimmed.isEmpty then return false
  if trimmed.all Char.isDigit then return trimmed.toNat?.getD 0 > 0
  if ["Infinity", "+Infinity"].contains trimmed then return true
  if trimmed == "-Infinity" || !trimmed.any Char.isDigit || !trimmed.all numericChar then
    return false
  Prog.unsupported "a job count that is not plain digits"

/-- `#idleAfterJobs`: turns Daytona's idle stop back on once no job is alive, unless the sandbox
already has an idle expiry. -/
private def idleAfterJobs (cfg sandbox : Json) (dir : String) : Prog Unit := do
  let policy := field sandbox "lifecyclePolicy"
  if !nullish policy && !undef (field policy "idleExpirySeconds") then return
  -- A failure is only logged: the next call tries again.
  catching
    (do
      if ← liveJobs dir then return
      let idle ← Prog.effect "idleExpirySeconds" [cfg]
      let _ ← Prog.effect "sandbox.updateLifecyclePolicy"
        [Json.mkObj [("idleExpirySeconds", idle), ("onIdleTimeout", jsStr "stop")]]
      -- A launch after the first count may have switched idle off before the restore.
      if ← liveJobs dir then
        let _ ← Prog.effect "sandbox.updateLifecyclePolicy"
          [Json.mkObj [("idleExpirySeconds", toJson disabled)]])
    fun error => do
      let _ ← Prog.effect "toErrorMessage" [error]

/-- `#reconnect`: waits for a sandbox on its way up, resumes a paused or pausing one, refuses a dead
one and starts any other, re-arms its wall-clock stop past halfway, then restores the idle stop if
no job is alive. -/
private def reconnect (cfg externalId : Json) (dir : String) : Prog Json := do
  let sandbox ← match ← Prog.attempt "client .get" [externalId] with
    | .ok sandbox => pure sandbox
    | .threw error _ => do
      if !truthy (← Prog.effect "isV0Gone" [error]) then return ← Prog.fail error
      let message ← Prog.effect "toErrorMessage" [error]
      return ← Prog.fail (← Prog.effect "new SandboxGoneError" [message])
    | .pending => return ← Prog.unsupported "client.get never settled"
  -- A real SDK Sandbox serves state and lifecyclePolicy from getters that wait, start and resume
  -- refresh, so the recorded answer says nothing past the call; a plain double stays as recorded.
  if (sandbox.getObjVal? "$opaque").isOk then
    return ← Prog.unsupported "an SDK Sandbox whose state is behind getters"
  let state := field sandbox "state"
  let name := if state.getStr?.isOk then str state else ""
  if name == "started" then pure ()
  else if ["starting", "creating", "queued"].contains name then
    match ← Prog.attempt "sandbox.wait" with
    | .ok _ => pure ()
    | .threw error _ =>
      let thrown := field error "$error"
      let cls := str (field thrown "$class")
      if cls == "SandboxTerminalStateError" || cls == "QueueTimeoutError" then
        let gone ← Prog.effect "new SandboxGoneError" [field thrown "message"]
        return ← Prog.fail gone
      return ← Prog.fail error
    | .pending => return ← Prog.unsupported "sandbox.wait never settled"
  else if name == "pausing" then
    let _ ← Prog.effect "sandbox.wait" [Json.mkObj [("until", jsStr "paused")]]
    let _ ← Prog.effect "sandbox.resume" [wakeOptions]
  else if name == "paused" then
    let _ ← Prog.effect "sandbox.resume" [wakeOptions]
  else if ["destroying", "destroyed", "error"].contains name then
    let gone ← Prog.effect "new SandboxGoneError" [jsStr s!"daytona sandbox {str externalId} is {name}"]
    return ← Prog.fail gone
  else
    if name == "stopping" then
      let _ ← Prog.effect "sandbox.wait" [Json.mkObj [("until", jsStr "stopped")]]
    let _ ← Prog.effect "sandbox.start" [wakeOptions]
  rearm sandbox
  idleAfterJobs cfg sandbox dir
  return sandbox

/-- `#reserved`: the reservation's sandbox, reconnected, its jobs directory and where its workspace is. -/
private def reserved (cfg request : Json) : Prog (Json × String × Json) := do
  let key ← Prog.effect "sandboxReservationKey" [request, cfg]
  if !truthy key then
    return ← Prog.fail (← Prog.effect "new ClientError"
      [jsStr "a persistent sandbox reservation key is required"])
  let row ← Prog.effect "getSandboxReservationRecord" [daytona, key]
  if !truthy row then
    return ← Prog.fail (← Prog.effect "new ClientError"
      [jsStr "no reserved daytona sandbox for this reservation", jsStr "not_found"])
  let mountRoot := field row "mountRoot"
  let dir ← jobsDir cfg mountRoot key
  let _ ← Prog.effect "daytonaClient" [cfg]
  let sandbox ← reconnect cfg (field row "externalId") dir
  return (sandbox, dir, mountRoot)

/-- `stopJob`'s status, after which a job no longer running hands the sandbox back to the idle stop. -/
private def settledStatus (cfg sandbox request : Json) (dir : String) (stdout : Json) : Prog Json := do
  let status ← Prog.effect "parseJobStatus" [field request "jobId", stdout]
  if field status "state" != jsStr "running" then idleAfterJobs cfg sandbox dir
  return status

private def jobStatus (call : Json) : Prog Json := do
  let cfg := config call
  let request := Twin.callArg call 0
  let (_, dir, _) ← reserved cfg request
  let script ← Prog.effect "statusScript" [jsStr dir, field request "jobId"]
  let stdout ← shell script
  Prog.effect "parseJobStatus" [field request "jobId", stdout]

/-- `jobFinished`: reconnecting restores the idle stop once no job is left alive. -/
private def jobFinished (call : Json) : Prog Json := do
  let _ ← reserved (config call) (Twin.callArg call 0)
  return nothing

private def jobLogs (call : Json) : Prog Json := do
  let cfg := config call
  let request := Twin.callArg call 0
  let bytes := orElse (field request "outputLimitBytes") (toJson (65536 : Nat))
  let (_, dir, _) ← reserved cfg request
  let script ← Prog.effect "logsScript" [jsStr dir, field request "jobId", bytes]
  let stdout ← shell script
  let logs ← Prog.effect "truncateText" [stdout, bytes]
  return Json.mkObj
    [("jobId", field request "jobId"), ("logs", field logs "value"),
     ("truncated", field logs "truncated")]

private def stopJob (call : Json) : Prog Json := do
  let cfg := config call
  let request := Twin.callArg call 0
  let (sandbox, dir, _) ← reserved cfg request
  let stop ← Prog.effect "stopScript" [jsStr dir, field request "jobId"]
  let _ ← shell stop
  let script ← Prog.effect "statusScript" [jsStr dir, field request "jobId"]
  let stdout ← shell script
  settledStatus cfg sandbox request dir stdout

/-- `release`: a sandbox on a removed `apiUrl` is forgotten without asking Daytona; otherwise its
mounts are saved first, which stops the release while that could still work, and only a gone
sandbox is forgotten. -/
private def release (call : Json) : Prog Json := do
  let cfg := config call
  let request := Twin.callArg call 0
  let key ← Prog.effect "sandboxReservationKey" [request, cfg]
  if !truthy key then return nothing
  let target ← Prog.effect "releaseTarget" [daytona, key, request]
  if !truthy target then return nothing
  let externalId := field target "externalId"
  let options := field cfg "options"
  let removedApiUrl := truthy options && (options.getObjVal? "apiUrl").isOk
  -- A v2 id on such a config is a Daytona Cloud sandbox of another config; the sweep tries the next.
  if removedApiUrl && (str externalId).startsWith "sbx_" then
    return ← Prog.fail (← Prog.effect "new ClientError"
      [jsStr "a config with a removed apiUrl cannot release a Daytona Cloud sandbox"])
  if !removedApiUrl then
    catching
      (do
        let client ← Prog.effect "daytonaClient" [cfg]
        let sandbox ← Prog.effect "client.get" [externalId]
        let _ := client
        let _ ← Wavesandbox4a.deletesSaved
          [Wavesandbox4a.withKeyAndRoot request key (field target "mountRoot"), daytona, externalId,
            accountOf cfg] sandbox
          (fun start => do
            let now ← Prog.effect "client.get" [externalId]
            let state := field now "state"
            if state != jsStr "started" && (!start ||
                [jsStr "destroying", jsStr "destroyed", jsStr "error"].contains state) then return now
            if state != jsStr "started" then
              return ← Prog.unsupported "L33 hides how the private reconnect of a stopped sandbox ends"
            let _ ← Prog.effect "daytonaSessions"
              [now, jsStr (Wavesandbox4a.rootInCallback cfg), field target "mountRoot"]
            return now)
          fun _ => do
            let _ ← Prog.effect "client.delete" [externalId])
      fun error => do
        let gone ← Prog.effect "isSandboxGoneError" [error]
        if truthy gone then return
        if !truthy (← Prog.effect "isV0Gone" [error]) then Prog.fail error
    let _ ← Prog.effect "revokeSandboxTokens" [← Wavesandbox4a.namespaceOr request key, externalId]
  ignoring "deleteSandboxInstance" [daytona, key, accountOf cfg, externalId]
  return nothing

/-- `SNAPSHOT_TIMEOUT_SECONDS`. -/
private def snapshotTimeoutSeconds : Nat := 300

/-- `snapshot`'s capture: the image is taken, and deleted when it does not become ready. -/
private def capture (name : Json) : Prog Unit := do
  let image ← Prog.effect "sandbox.captureImage" [Json.mkObj [("name", name)]]
  let read ← Prog.attempt "client.images .get"
    [field image "id",
     Json.mkObj [("wait", jsStr "ready"), ("timeoutSeconds", toJson snapshotTimeoutSeconds)]]
  let failure ← match read with
    | .ok captured =>
      let status := field captured "status"
      if status == jsStr "ready" then pure nothing else
        let shown := match status with
          | .str text => text
          | _ => if undef status then "undefined" else status.compress
        pure (errorOf s!"Daytona image {str name} is {shown}, not ready")
    | .threw error _ => pure error
    | .pending => Prog.unsupported "the readiness read never settled"
  if truthy failure then
    ignoring "client.images.delete" [field image "id"]
    Prog.fail failure

/-- `snapshot`: captures the reserved sandbox as a named image and waits until it is ready. A capture
that ends not ready, or whose readiness read fails, is deleted before the failure is thrown. -/
private def snapshot (call : Json) : Prog Json := do
  let cfg := config call
  let uuid ← Prog.effect "randomUUID"
  let name := jsStr ("broods-" ++ str uuid)
  let (sandbox, _, mountRoot) ← reserved cfg (Twin.callArg call 0)
  let _ ← Prog.effect "daytonaClient" [cfg]
  let _ ← Wavesandbox4a.capturesSandbox (field sandbox "id")
    (← Wavesandbox4a.capturedWorkspace (Twin.callArg call 0) mountRoot)
    (do
      let _ ← Prog.effect "daytonaSessions"
        [sandbox, jsStr (Wavesandbox4a.rootInCallback cfg), mountRoot])
    (capture name)
    (fun imageId => do
      let _ ← Prog.effect "client.images.delete" [imageId]) "capture"
  return Json.mkObj [("snapshotId", name)]

/-- `#jobContext`. -/
private def wdJobContext (call request : Json) : Prog (Json × String) := do
  let key ← Prog.effect "sandboxReservationKey" [request, config call]
  if !truthy key then
    return ← fail "job operations require a persistent sandbox reservation key"
  let _ ← Prog.effect "sandboxReservationKey" [request, config call]
  let row ← Prog.effect "getSandboxReservationRecord" [jsStr "sandbox", key]
  if !truthy row then return ← fail "no reserved workdir sandbox for this workspace"
  let sandbox ← Wavesandbox8a.reconnect call (field row "externalId")
  let cfg := config call
  Prog.spawn "saveSandboxInstance"
    [jsStr "sandbox", key, field row "externalId", accountOf cfg,
     field (field cfg "controlPlane") "releaseAfterIdleSeconds"]
  let root ← Wavesandbox8a.rootOf call (field row "mountRoot")
  return (sandbox, root ++ "/.fp-jobs/" ++ str (← Prog.effect "keyNamespace" [key]))

/-- `#shell` of the workdir executor. -/
private def wdShell (cmd : Json) : Prog Json := do
  let result ← Prog.effect "sandbox.exec" [cmd]
  return orElse (field result "stdout") (jsStr "")

private def wdJobStatus (call : Json) : Prog Json := do
  let request := Twin.callArg call 0
  let (_, dir) ← wdJobContext call request
  let script ← Prog.effect "statusScript" [jsStr dir, field request "jobId"]
  let stdout ← wdShell script
  Prog.effect "parseJobStatus" [field request "jobId", stdout]

private def wdJobLogs (call : Json) : Prog Json := do
  let request := Twin.callArg call 0
  let bytes := orElse (field request "outputLimitBytes") (toJson (65536 : Nat))
  let (_, dir) ← wdJobContext call request
  let script ← Prog.effect "logsScript" [jsStr dir, field request "jobId", bytes]
  let stdout ← wdShell script
  let logs ← Prog.effect "truncateText" [stdout, bytes]
  return Json.mkObj
    [("jobId", field request "jobId"), ("logs", field logs "value"),
     ("truncated", field logs "truncated")]

private def wdStopJob (call : Json) : Prog Json := do
  let request := Twin.callArg call 0
  let (_, dir) ← wdJobContext call request
  let stop ← Prog.effect "stopScript" [jsStr dir, field request "jobId"]
  let _ ← wdShell stop
  let script ← Prog.effect "statusScript" [jsStr dir, field request "jobId"]
  let stdout ← wdShell script
  Prog.effect "parseJobStatus" [field request "jobId", stdout]

private def source (name : String) : String :=
  "apps/core/src/harness/sandbox/daytona-executor.ts#DaytonaSandboxExecutor." ++ name

private def wdSource (name : String) : String :=
  "apps/core/src/harness/sandbox/workdir-executor.ts#WorkdirSandboxExecutor." ++ name

/-- The twins in this file. -/
def twins : List Spec.Twin :=
  [Twin.traced (source "jobStatus") jobStatus,
   Twin.traced (source "jobLogs") jobLogs,
   Twin.traced (source "jobFinished") jobFinished,
   Twin.traced (source "stopJob") stopJob,
   Twin.traced (source "release") release,
   Twin.traced "apps/core/src/harness/sandbox/daytona-executor.ts#isV0Gone"
     (fun call => do return toJson (← isV0Gone (Twin.callArg call 0))),
   Twin.traced "apps/core/src/harness/sandbox/daytona-executor.ts#createCapacityErrorCode"
     (fun call => do
       match ← createCapacityErrorCode (Twin.callArg call 0) with
       | some code => return toJson code
       | none => return Twin.undefinedJson),
   Twin.traced (source "snapshot") snapshot,
   Twin.traced (wdSource "jobStatus") wdJobStatus,
   Twin.traced (wdSource "jobLogs") wdJobLogs,
   Twin.traced (wdSource "stopJob") wdStopJob]

end Spec.Sandbox.Wave11
