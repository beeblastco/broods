import Spec.Twin
import Spec.Access.Twins.Crypto

/-!
Twins for a registered computer's key in `machine-executor.ts`: the signed proof a socket opens
with, the allow list, and the recheck the config plane asks for.
-/

namespace Spec.Sandbox.MachineKey

open Lean Spec

private def machine : String := "apps/core/src/harness/sandbox/machine-executor.ts#"
private def undef : Json := Twin.undefinedJson

private def field (value : Json) (name : String) : Json :=
  (value.getObjVal? name).toOption.getD undef

private def same (a b : Json) : Bool := a.compress == b.compress
private def isUndef (value : Json) : Bool := same value undef
private def str (value : Json) : String := value.getStr?.toOption.getD ""
private def items (value : Json) : List Json := value.getArr?.toOption.getD #[] |>.toList

private def truthy (value : Json) : Bool :=
  match value with
  | .null | .bool false => false
  | .str "" => false
  | .num n => n.mantissa != 0
  | other => !isUndef other

/-- `MACHINE_PROOF_WINDOW_MS`, `machine-executor.ts:42`. -/
def proofWindowMs : Int := 60000

/-- `MACHINE_KEY_PREFIX`, `packages/convex/model/accountSecrets.ts:4`. -/
def keyPrefix : String := "bmac_"

/-- The parts of `bmac_<key hash>.<issued at>.<nonce>.<signature>`. -/
structure Proof where
  signed : String
  keyHash : String
  issuedAt : String
  nonce : String
  signature : String

/-- Splits a token as the code does: everything before the last `.` is what was signed. A token with
no `.` loses its last character, as `slice(0, -1)` does. -/
def parseProof (token : String) : Proof :=
  let chars := token.toList
  let tail := (chars.reverse.takeWhile (· != '.')).length
  let signedLength := if chars.contains '.' then chars.length - tail - 1 else chars.length - 1
  let signed := String.ofList (chars.take signedLength)
  let parts := (String.ofList (signed.toList.drop keyPrefix.length)).splitOn "."
  { signed := signed
    keyHash := parts.getD 0 ""
    issuedAt := parts.getD 1 ""
    nonce := parts.getD 2 ""
    signature := String.ofList (chars.drop (signedLength + 1)) }

/-- `Number(text)` for the texts a proof carries: digits, or nothing. -/
private def issuedAtMs (text : String) : Option Int :=
  if text.toList.all Char.isDigit then some (text.toNat?.getD 0) else none

/-- A proof is fresh when its time is within the window of now, either side, and it has a nonce. -/
def fresh (now issuedAt : Int) (nonce : String) : Bool :=
  (now - issuedAt).natAbs ≤ proofWindowMs.toNat && nonce != ""

/-- The key under which a spent proof is remembered. -/
def spentKey (proof : Proof) : String := s!"{proof.keyHash}.{proof.nonce}"

private def mapPairs (map : Json) : List (Json × Json) :=
  (items (field map "$map")).filterMap fun pair =>
    match items pair with
    | [key, value] => some (key, value)
    | _ => none

private def mapJson (pairs : List (Json × Json)) : Json :=
  Json.mkObj [("$map", .arr (pairs.map fun (key, value) => .arr #[key, value]).toArray)]

/-- What the socket is pinned to: the row without its public key, the allow list as a `Set`. -/
private def pinned (resolved : Json) : Json :=
  Json.mkObj
    [("accountId", field resolved "accountId"),
     ("sandboxConfigId", field resolved "sandboxConfigId"),
     ("allowedAgents", Json.mkObj [("$set", field resolved "allowedAgents")]),
     ("$keys", toJson ["accountId", "sandboxConfigId", "allowedAgents"])]

/-- `resolveMachineKey`. A proof is spent only after its signature held, and never twice. -/
def resolveMachineKey (call : Json) : Prog Json := do
  let token ← Prog.effect "extractBearerToken" [Twin.callArg call 0]
  if !(str token).startsWith keyPrefix then return undef
  let proof := parseProof (str token)
  let _ ← Prog.effect "getStorage" []
  let resolved ← Prog.effect "getStorage().machineKeys.resolveByKeyHash" [toJson proof.keyHash]
  if !truthy resolved then return undef
  if truthy (Twin.callArg call 1) then
    let now ← Prog.effect "Date.now"
    let issuedAt ← match issuedAtMs proof.issuedAt, now.getInt?.toOption with
      | some issued, some current => pure (issued, current)
      | _, _ => Prog.unsupported "an issue time or clock that is not a plain integer"
    if !fresh issuedAt.2 issuedAt.1 proof.nonce then return undef
    let valid ← Prog.effect "signedBy"
      [field resolved "publicKey", toJson proof.signed, toJson proof.signature]
    if !truthy valid then return undef
    let used := toJson (spentKey proof)
    let spent := mapPairs (Twin.moduleValue call "usedProofs")
    if spent.any (fun entry => same entry.1 used) then return undef
    let mut kept : List (Json × Json) := []
    for entry in spent do
      let current ← Prog.effect "Date.now"
      match entry.2.getInt?.toOption, current.getInt?.toOption with
      | some expiresAt, some at_ => if !(expiresAt < at_) then kept := kept ++ [entry]
      | _, _ => Prog.unsupported "a clock that is not an integer"
    let stamp ← Prog.effect "Date.now"
    match stamp.getInt?.toOption with
    | some at_ =>
      Prog.setState "module.usedProofs" (mapJson (kept ++ [(used, toJson (at_ + 2 * proofWindowMs))]))
    | none => Prog.unsupported "a clock that is not an integer"
  return pinned resolved

/-- Standard base64 with padding, as the recorder writes bytes. -/
private def bytesJson (bytes : List UInt8) : Json :=
  let text := (Access.Crypto.base64UrlEncode bytes).toList.map fun char =>
    if char == '-' then '+' else if char == '_' then '/' else char
  let padding := List.replicate ((4 - text.length % 4) % 4) '='
  Json.mkObj [("$bytes", toJson (String.ofList (text ++ padding)))]

/-- `signedBy`: the platform checks the signature; a key or signature it rejects is a `false`. -/
def signedBy (call : Json) : Prog Json := do
  let imported ← Prog.attempt "crypto.subtle.importKey"
    [toJson "spki", bytesJson (Access.Crypto.base64Decode (str (Twin.callArg call 0))),
     Json.mkObj [("name", toJson "ECDSA"), ("namedCurve", toJson "P-256")],
     toJson false, toJson ["verify"]]
  match imported with
  | .ok key =>
    let verified ← Prog.attempt "crypto.subtle.verify"
      [Json.mkObj [("name", toJson "ECDSA"), ("hash", toJson "SHA-256"),
        ("$keys", toJson ["name", "hash"])],
       key, bytesJson (Access.Crypto.base64Decode (str (Twin.callArg call 2))),
       bytesJson (Access.Crypto.utf8 (str (Twin.callArg call 1)))]
    match verified with
    | .ok answer => return answer
    | .threw _ _ => return toJson false
    | .pending => Prog.unsupported "the check never finished"
  | .threw _ _ => return toJson false
  | .pending => Prog.unsupported "the import never finished"

/-- Whether a computer's allow list lets this agent in. No list means the socket was opened by a
login, which serves every agent. -/
def agentAllowed (allowed agentId : Json) : Bool :=
  isUndef allowed || (!isUndef agentId && (items (field allowed "$set")).any (same · agentId))

/-- `assertAgentAllowed`. -/
def assertAgentAllowed (call : Json) : Prog Json := do
  let connection := Twin.callArg call 0
  let agentId := Twin.callArg call 1
  let data := Twin.field (field connection "socket") "data"
  if agentAllowed (field (field data "machine") "allowedAgents") agentId then return undef
  let named := if isUndef agentId then "(none)" else str agentId
  let error ← Prog.effect "new ClientError"
    [toJson s!"machine sandbox \"{str (field connection "name")}\" does not allow this agent. Add agent {named} to its allow list.",
     toJson "forbidden"]
  Prog.fail error

/-- `recheckMachine`: judges the socket on this record now, if there is one. -/
def recheckMachine (call : Json) : Prog Json := do
  let key ← Prog.effect "registryKey" [Twin.callArg call 0, Twin.callArg call 1]
  let found := (mapPairs (Twin.moduleValue call "connections")).find? fun entry => same entry.1 key
  match found with
  | some (_, connection) =>
    let _ ← Prog.effect "revalidate" [field connection "socket"]
    return undef
  | none => return undef

/-- This file's twins. -/
def twins : List Spec.Twin :=
  [Twin.traced (machine ++ "resolveMachineKey") resolveMachineKey,
   Twin.traced (machine ++ "signedBy") signedBy,
   Twin.traced (machine ++ "assertAgentAllowed") assertAgentAllowed,
   Twin.traced (machine ++ "recheckMachine") recheckMachine]

end Spec.Sandbox.MachineKey
