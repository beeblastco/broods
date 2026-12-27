import Spec.Twin

namespace Spec.Sandbox.Wavesandbox6a

open Lean Spec

/-- `runSweep`: a sweep already running makes this tick do nothing. -/
private def runSweep (call : Json) : Prog Json := do
  if Twin.moduleValue call "sweeping" == toJson true then
    return Twin.undefinedJson
  Prog.setState "module.sweeping" (toJson true)
  Prog.spawn "sweepExpiredSandboxes"
  return Twin.undefinedJson

/-- The twins in this file. -/
def twins : List Spec.Twin :=
  [Twin.traced "apps/core/src/shared/sandbox-sweeper.ts#runSweep" runSweep]

end Spec.Sandbox.Wavesandbox6a
