import Spec.Twin

/-!
Twins of `apps/core/src/harness/trace-content.ts`: how a sensitive run seals what it hashed.
-/

namespace Spec.Agent.TraceContent

open Lean Spec

private def undef : Json := Twin.undefinedJson

private def field (value : Json) (key : String) : Json :=
  (value.getObjVal? key).toOption.getD undef

/-- `SEALED_SUFFIX` in `packages/broods/src/observability-contracts.ts`. -/
def sealedSuffix : String := ".sealed"

/-- `SEALED_ERROR` in `packages/broods/src/observability-contracts.ts`. -/
def sealedError : String := "error"

/-- An object's own entries in insertion order, which the recorder keeps in `$keys` (Lean's
objects are sorted); without `$keys` they come sorted. -/
private def entries (value : Json) : List (String × Json) :=
  match value with
  | .obj kvs =>
    let present := kvs.toList.filter fun entry => entry.1 != "$keys"
    match value.getObjVal? "$keys" with
    | .ok (.arr order) =>
      order.toList.filterMap fun key => match key with
        | .str name => present.find? (·.1 == name)
        | _ => none
    | _ => present
  | _ => []

/-- The `[key, value]` entries of a recorded `Map`. -/
private def mapPairs (value : Json) : List (Json × Json) :=
  ((field value "$map").getArr?.toOption.getD #[]).toList.map fun pair =>
    (Twin.arg pair 0, Twin.arg pair 1)

/-- `{...base, ...over}`: a known key keeps its place and takes the new value. -/
private def spread (base over : List (String × Json)) : List (String × Json) :=
  over.foldl (fun held entry =>
    if held.any (·.1 == entry.1) then held.map fun pair => if pair.1 == entry.1 then entry else pair
    else held ++ [entry]) base

/-- The text the run kept under a hash, if it kept any: only a string value can be one. -/
def keptText (pending : List (Json × Json)) (value : Json) : Option Json :=
  match value with
  | .str _ => (pending.find? (·.1 == value)).map (·.2)
  | _ => none

/-- The string values of an attribute set: what the run forgets once they are sealed. -/
def givenStrings (attributes : List (String × Json)) : List Json :=
  attributes.filterMap fun entry => match entry.2 with
    | .str _ => some entry.2
    | _ => none

/-- `sealHashedAttributes`: a value whose hash the run kept text for gets `<key>.sealed`, and the
recorded `error` gets `error.sealed`; nothing is sealed without kept text. Every string value of
the attributes is then forgotten, while the error's text is kept for the spans that share it. -/
def sealHashedAttributes (call : Json) : Prog Json := do
  let scope := Twin.callArg call 0
  let attributes := entries (Twin.callArg call 1)
  let pendingArg := Twin.callArg call 2
  let error := Twin.callArg call 3
  let pending := mapPairs pendingArg
  let candidates := attributes ++ (if error == undef then [] else [(sealedError, error)])
  let mut sealed : List (String × Json) := []
  for (key, value) in candidates do
    match keptText pending value with
    | some text =>
      let ciphertext ← Prog.effect "sealTraceContent" [scope, toJson key, text]
      sealed := sealed ++ [(key ++ sealedSuffix, ciphertext)]
    | none => pure ()
  let given := givenStrings attributes
  let kept := pending.filter fun pair => !given.contains pair.1
  if kept.length != pending.length then
    Prog.setState "args.2.$map" (Json.arr (kept.map fun pair => Json.arr #[pair.1, pair.2]).toArray)
  return Json.mkObj (spread attributes sealed)

/-- This file's twins. -/
def twins : List Spec.Twin :=
  [Twin.traced "apps/core/src/harness/trace-content.ts#sealHashedAttributes" sealHashedAttributes]

end Spec.Agent.TraceContent
