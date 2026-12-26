import Spec.Twin
import Spec.Sandbox.Twins.Tools.Js
import Spec.Sandbox.Twins.Wavesandbox4a

/-!
Twins of the MicroVM executor's lifecycle verbs that no repository test reaches, driven by the
focused tests in `replay/extra/core/sandbox13-*.test.ts`.
-/

namespace Spec.Sandbox.Wave12

open Lean Spec

private def field (value : Json) (name : String) : Json :=
  (value.getObjVal? name).toOption.getD Twin.undefinedJson

private def truthy (value : Json) : Bool := value != Twin.undefinedJson && Tools.truthy value

private def microvm : String := "apps/core/src/harness/sandbox/microvm-executor.ts#MicrovmSandboxExecutor."

/-- `#reservedId`: the stored VM id for the request's reservation key, or null without a key. -/
private def reservedId (call : Json) : Prog Json := do
  let key ← Prog.effect "sandboxReservationKey"
    [Twin.callArg call 0, Twin.field (Twin.self call) "#config"]
  if !truthy key then return Json.null
  Prog.effect "getSandboxExternalId" [toJson "lambda", key]

private def send (command : String) (microvmId : Json) : Prog Unit := do
  let built ← Prog.effect command [Json.mkObj [("microvmIdentifier", microvmId)]]
  let _ ← Prog.effect "this.#client.send" [built]

/-- `suspend` sends its command once no other one runs in the VM. -/
private def suspend (call : Json) : Prog Json := do
  let microvmId ← reservedId call
  if truthy microvmId then
    let _ ← Wavesandbox4a.runsLast "closeSandbox" [microvmId] (send "new SuspendMicrovmCommand" microvmId)
  return Twin.undefinedJson

private def resume (call : Json) : Prog Json := do
  let microvmId ← reservedId call
  if truthy microvmId then send "new ResumeMicrovmCommand" microvmId
  return Twin.undefinedJson

/-- This file's twins. -/
def twins : List Spec.Twin :=
  [Twin.traced (microvm ++ "suspend") suspend,
   Twin.traced (microvm ++ "resume") resume]

end Spec.Sandbox.Wave12
