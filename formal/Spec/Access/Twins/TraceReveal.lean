import Spec.Twin
import Spec.Access.Twins.Js

/-!
Twins of `apps/core/src/harness/trace-reveal.ts`: `POST /v1/traces/{traceId}/reveal`, the only place
sealed trace content is opened. Only a signed-in person's stage ticket can be allowed; the audit row
is written before anything is answered, and a refusal is written too.
-/

namespace Spec.Access.TraceReveal

open Lean Spec

private def undef : Json := Twin.undefinedJson

private def isUndef (value : Json) : Bool := value.compress == undef.compress

private def field (value : Json) (key : String) : Json :=
  (value.getObjVal? key).toOption.getD undef

private def text (value : Json) : String := value.getStr?.toOption.getD ""

/-- `...(value ? { key: value } : {})`: a falsy value is left out like an undefined one. -/
private def ifTruthy (value : Json) : Json := if Access.Js.truthy value then value else undef

/-- An object literal: an `undefined` value is left out, as the recorder writes it. -/
private def obj (entries : List (String × Json)) : Json :=
  Json.mkObj (entries.filter fun entry => !isUndef entry.2)

/-- An object's own entries in insertion order, which the recorder keeps in `$keys`. -/
private def ordered (value : Json) : List (String × Json) :=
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

private def isHex (c : Char) : Bool := ('0' ≤ c && c ≤ '9') || ('a' ≤ c && c ≤ 'f')

/-- `REVEAL_PATH`'s trace id: `/v1/traces/<32 lowercase hex>/reveal`, whole path only. -/
def revealTraceId (path : String) : Option String :=
  let prefixText := "/v1/traces/"
  let suffixText := "/reveal"
  if path.startsWith prefixText && path.endsWith suffixText then
    let id := ((path.drop prefixText.length).dropRight suffixText.length).toString
    if id.length == 32 && id.all isHex then some id else none
  else none

/-- `routesToTraceReveal`. -/
def routesToTraceReveal (call : Json) : Prog Json :=
  pure (toJson (revealTraceId (text (Twin.callArg call 0))).isSome)

/-- `revealScope`: who asks and where. Only a ticket that names its viewer carries `viewerAuthId`,
the one thing Convex can grant on; the admin key has no account and gets `null`. -/
def revealScope (call : Json) : Prog Json := do
  let auth := Twin.callArg call 0
  let accountId := field (field auth "account") "accountId"
  match text (field auth "kind") with
  | "admin" => return Json.null
  | "deployment" =>
    let ticket := field auth "stageTicket"
    let viewer := field ticket "viewer"
    let named := !isUndef viewer
    return obj
      [("accountId", accountId), ("endpointId", field auth "endpointId"),
       ("project", field auth "projectSlug"), ("stage", field auth "stageSlug"),
       ("projectId", field ticket "projectId"), ("stageId", field ticket "stageId"),
       ("actor", if named then obj [("kind", field viewer "kind"), ("id", field viewer "authId")]
         else obj [("kind", toJson "deployKey"), ("id", field auth "endpointId")]),
       ("viewerAuthId", if named then field viewer "authId" else undef)]
  | "role" =>
    let role := field auth "role"
    return obj
      [("accountId", accountId), ("endpointId", toJson ""), ("project", toJson ""),
       ("stage", toJson ""), ("projectId", field role "projectId"), ("stageId", field role "stageId"),
       ("actor", obj [("kind", toJson "role"), ("id", field role "roleId")])]
  | "account" =>
    return obj
      [("accountId", accountId), ("endpointId", toJson ""), ("project", toJson ""),
       ("stage", toJson ""), ("actor", obj [("kind", toJson "apiAccountSecret")])]
  | "agent" =>
    return obj
      [("accountId", accountId), ("endpointId", toJson ""), ("project", toJson ""),
       ("stage", toJson ""), ("actor", obj [("kind", toJson "agent"), ("id", field auth "agentId")])]
  | _ => Prog.unsupported "an auth context of another kind"

/-- `String(error)` for the error the recorder wrote: `name: message`. -/
private def errorString (error : Json) : String :=
  let inner := field error "$error"
  s!"{text (field inner "name")}: {text (field inner "message")}"

private def refusal (scope : Json) : String :=
  let orUnknown (value : Json) : String := if text value == "" then "?" else text value
  s!"You can't see sensitive trace content in project {orUnknown (field scope "project")} " ++
    s!"(stage {orUnknown (field scope "stage")}). Ask an owner or admin for " ++
    "\"See sensitive trace content\"."

/-- `handleTraceRevealRequest`: opens each field under the scope the credential carries, writes
the audit row with the fields that opened, and answers the text only if Convex allowed it. -/
def handleTraceRevealRequest (call : Json) : Prog Json := do
  let request := Twin.callArg call 0
  if text (field request "method") != "POST" then
    return ← Prog.effect "methodNotAllowed" [toJson ["POST"]]
  let traceId := toJson ((revealTraceId (text (field request "path"))).getD "")
  let auth ← Prog.effect "resolveBearerAuth" [field request "headers"]
  if !Access.Js.truthy auth then
    return ← Prog.effect "errorResponse" [toJson 401, toJson "Unauthorized"]
  let body ← match ← Prog.attempt "parseJsonBody" [request] with
    | .ok value => pure value
    | .threw error _ =>
      return ← Prog.effect "errorResponse" [toJson 400, toJson (errorString error)]
    | .pending => Prog.unsupported "a body parse that never finished"
  let parsed ← Prog.effect "REVEAL_BODY.safeParse" [body]
  if field parsed "success" != toJson true then
    return ← Prog.unsupported "zod's issue message is not recorded"
  let scope ← Prog.effect "revealScope" [auth]
  if scope == Json.null then
    return ← Prog.effect "errorResponse" [toJson 403, toJson "This credential has no account"]
  let data := field parsed "data"
  let spanId := field data "spanId"
  let sealScope := obj
    [("accountId", field scope "accountId"), ("endpointId", field scope "endpointId"),
     ("traceId", traceId), ("spanId", spanId)]
  let mut revealed : List (String × Json) := []
  for (key, value) in ordered (field data "sealed") do
    revealed := revealed ++ [(key, ← Prog.effect "openTraceContent" [sealScope, toJson key, value])]
  let _ ← Prog.effect "getStorage"
  let input := obj
    [("accountId", field scope "accountId"), ("projectId", ifTruthy (field scope "projectId")),
     ("stageId", ifTruthy (field scope "stageId")), ("traceId", traceId), ("spanId", spanId),
     ("fields", toJson (revealed.map (·.1))),
     ("opened", toJson ((revealed.filter (·.2 != Json.null)).map (·.1))),
     ("actor", field scope "actor"), ("viewerAuthId", ifTruthy (field scope "viewerAuthId"))]
  let allowed ← match ← Prog.attempt "getStorage().auditLedger.recordTraceReveal" [input] with
    | .ok value => pure value
    | .threw _ _ =>
      return ← Prog.effect "errorResponse"
        [toJson 503, toJson "The audit log could not record this reveal, so nothing was revealed"]
    | .pending => Prog.unsupported "an audit write that never finished"
  if allowed != toJson true then
    return ← Prog.effect "errorResponse"
      [toJson 403, toJson (refusal scope), obj [("code", toJson "trace_reveal_forbidden")]]
  Prog.effect "jsonResponse"
    [toJson 200, obj [("traceId", traceId), ("spanId", spanId), ("revealed", Json.mkObj revealed)]]

/-- This file's twins. -/
def twins : List Spec.Twin :=
  [Twin.traced "apps/core/src/harness/trace-reveal.ts#routesToTraceReveal" routesToTraceReveal,
   Twin.traced "apps/core/src/harness/trace-reveal.ts#revealScope" revealScope,
   Twin.traced "apps/core/src/harness/trace-reveal.ts#handleTraceRevealRequest"
     handleTraceRevealRequest]

end Spec.Access.TraceReveal
