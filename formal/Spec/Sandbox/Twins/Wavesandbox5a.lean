import Spec.Twin

/-!
Twins for the functions listed in `.lake/worklist/assign5/sandbox5a.tsv`.
-/

namespace Spec.Sandbox.Wavesandbox5a

open Lean Spec

private def field (value : Json) (name : String) : Json :=
  (value.getObjVal? name).toOption.getD Twin.undefinedJson

private def isUndefined (value : Json) : Bool :=
  value.compress == Twin.undefinedJson.compress

/-- JavaScript truthiness of a recorded value. -/
private def truthy (value : Json) : Bool :=
  if isUndefined value then false else
    match value with
    | .null => false
    | .bool item => item
    | .str item => !item.isEmpty
    | .num item => item.mantissa != 0
    | _ => true

/-- `{ ...base, ...entries }`. The recorder drops a key whose value is `undefined`. -/
private def spread (base : Json) (entries : List (String × Json)) : Json :=
  let present := entries.filter fun (_, item) => !isUndefined item
  match base with
  | .obj kvs => .obj (present.foldl (fun acc (key, item) => acc.insert key item) kvs)
  | _ => Json.mkObj present

private def stringOf (value : Json) : String :=
  (value.getStr?).toOption.getD ""

/-- A sandbox `loadSandbox` has read: its stored record and its config with a control plane. -/
private abbrev Loaded := Json × Json

private abbrev SandboxCache := List (String × Loaded)

/-- `loadSandbox`: at most one read per id, cached with what it resolved to. -/
private def loadSandbox (accountId : Json) (cache : SandboxCache) (sandboxId : String) :
    Prog (Loaded × SandboxCache) := do
  if !truthy accountId then
    Prog.throwError "Error" "Cannot resolve sandbox reference without an account"
  match cache.lookup sandboxId with
  | some loaded => return (loaded, cache)
  | none =>
    let record ← Prog.effect "storage.sandboxConfigs .getById" [accountId, toJson sandboxId]
    if !truthy record then
      Prog.throwError "Error" s!"Referenced sandbox not found: {sandboxId}"
    let config := field record "config"
    let options := field config "options"
    let _ ← Prog.effect "assertNoRetiredOptions"
      [field config "provider", if isUndefined options || options == .null then Json.mkObj [] else options]
    let controlPlane ← Prog.effect "sandboxControlPlane" [accountId, record]
    let loaded : Loaded := (record, spread config [("controlPlane", controlPlane)])
    return (loaded, (sandboxId, loaded) :: cache)

/-- One entry of `loadWorkspaces`' loop. -/
private def loadWorkspace (accountId agentId scope : Json) (fallback : Option Json) (ref : Json)
    (cache : SandboxCache) : Prog (Json × SandboxCache) := do
  if !truthy accountId then
    Prog.throwError "Error" "Cannot resolve workspace reference without an account"
  let name := field ref "name"
  let workspaceId := field ref "workspaceId"
  let record ← Prog.effect "storage.workspaceConfigs.getById" [accountId, workspaceId]
  if !truthy record then
    Prog.throwError "Error"
      s!"Referenced workspace not found: {stringOf workspaceId} (as \"{stringOf name}\")"
  let chosen := field ref "sandbox"
  let (effective, cache) ← match chosen with
    | .null => pure (none, cache)
    | .str id =>
      if id.isEmpty then pure (fallback, cache)
      else do
        let (loaded, cache) ← loadSandbox accountId cache id
        pure (some loaded.2, cache)
    | _ => pure (fallback, cache)
  let config := field record "config"
  let storage := field config "storage"
  let _ ← Prog.effect "assertSandboxReachesWorkspace" [name, effective.getD Twin.undefinedJson]
  let mount ← Prog.effect "attachMount" [ref, effective.getD Twin.undefinedJson]
  let subdirectory := field mount "root"
  let mounted := match mount with
    | .obj kvs => !kvs.toArray.isEmpty
    | _ => false
  let wsNamespace ← Prog.effect "workspaceNamespace" [accountId, workspaceId]
  let isolated ← Prog.effect "isolatedWorkspaceNamespace"
    [wsNamespace, field config "isolation", spread scope [("agentId", agentId)]]
  let description := field record "description"
  let entries : List (String × Json) :=
    [("name", name), ("workspaceId", workspaceId), ("namespace", isolated), ("config", config)] ++
    (if truthy description then [("description", description)] else []) ++
    (match effective with
      | some sandbox =>
        [("sandbox", spread sandbox ((if truthy storage then [("storage", storage)] else []) ++
          (if mounted then [("mount", mount)] else [])))]
      | none => []) ++
    (if truthy subdirectory then [("subdirectory", subdirectory)] else [])
  return (Json.mkObj entries, cache)

/-- `attachMount`: the attach's mount path and the root its subdirectory names; a subdirectory
needs a mounted sandbox, since core would read the whole disk (`SHELL_ONLY_SANDBOX_PROVIDERS`). -/
private def attachMount (call : Json) : Prog Json := do
  let ref := Twin.callArg call 0
  let sandbox := Twin.callArg call 1
  let root ← if truthy (field ref "subdirectory") then do
      let parts ← Prog.effect "subdirectoryParts" [field ref "subdirectory"]
      let names := match parts with
        | .arr items => items.toList.map stringOf
        | _ => []
      pure (some ("/" ++ "/".intercalate names))
    else pure none
  if root.isSome && (!truthy sandbox || field sandbox "provider" == toJson "worker") then
    Prog.throwError "Error"
      s!"Workspace \"{stringOf (field ref "name")}\" sets a subdirectory, which only a mounted sandbox confines; this attach is read by core on the whole disk"
  return Json.mkObj ((if truthy (field ref "path") then [("path", field ref "path")] else []) ++
    (match root with | some r => [("root", toJson r)] | none => []))

private def loadWorkspaces (accountId agentId scope : Json) (fallback : Option Json) :
    List Json → SandboxCache → Prog (List Json)
  | [], _ => pure []
  | ref :: rest, cache => do
    let (workspace, cache) ← loadWorkspace accountId agentId scope fallback ref cache
    let others ← loadWorkspaces accountId agentId scope fallback rest cache
    return workspace :: others

private def jsonList (value : Json) : List Json :=
  match value with
  | .arr items => items.toList
  | _ => []

private def agentSandbox (accountId agentId scope : Json) (sandboxId : String) (loaded : Loaded) :
    Prog Json := do
  let record := loaded.1
  let sandbox ← Prog.effect "reservedAgentSandbox"
    [loaded.2, accountId, agentId, toJson sandboxId, field scope "userConversationKey"]
  let description := field record "description"
  return spread (Json.mkObj [])
    ([("name", field record "name")] ++
     (if truthy description then [("description", description)] else []) ++
     [("sandbox", sandbox)])

/-- `resolveAgentRuntime`. Sandboxes load concurrently, and two distinct ones interleave their
reads with validation that needs the answers, which one overlap group cannot express. -/
def resolveAgentRuntime (call : Json) : Prog Json := do
  let agentConfig := Twin.callArg call 0
  let identity := Twin.callArg call 1
  let accountId := field identity "accountId"
  let agentId := field identity "agentId"
  let rawScope := Twin.callArg call 2
  let scope := if isUndefined rawScope then Json.mkObj [] else rawScope
  let _ ← Prog.effect "getStorage"
  let sandboxIds := (jsonList (field agentConfig "sandboxes")).map stringOf
  if sandboxIds.eraseDups.length > 1 then
    Prog.unsupported "several distinct sandboxes load concurrently"
  let (sandboxes, fallback, cache) ← match sandboxIds with
    | [] => pure ([], none, [])
    | first :: _ => do
      let (loaded, cache) ← loadSandbox accountId [] first
      let sandboxes ← sandboxIds.mapM fun id => agentSandbox accountId agentId scope id loaded
      pure (sandboxes, some loaded.2, cache)
  let workspaces ←
    loadWorkspaces accountId agentId scope fallback (jsonList (field agentConfig "workspaces")) cache
  let _ ← Prog.effect "assertDistinctSandboxNames" [.arr sandboxes.toArray]
  return Json.mkObj
    [("sandboxes", .arr sandboxes.toArray), ("workspaces", .arr workspaces.toArray)]

private def isNullish (value : Json) : Bool :=
  isUndefined value || value == .null

private def orElse (value fallback : Json) : Json :=
  if isNullish value then fallback else value

private def base64Value (c : Char) : Option Nat :=
  if 'A' ≤ c ∧ c ≤ 'Z' then some (c.toNat - 'A'.toNat)
  else if 'a' ≤ c ∧ c ≤ 'z' then some (c.toNat - 'a'.toNat + 26)
  else if '0' ≤ c ∧ c ≤ '9' then some (c.toNat - '0'.toNat + 52)
  else if c == '+' || c == '-' then some 62
  else if c == '/' || c == '_' then some 63
  else none

/-- Decodes base64 four characters at a time; `=` padding shortens the last group. -/
private def base64Decode (text : String) : Option (List UInt8) :=
  let rec go : Nat → List Char → List UInt8 → Option (List UInt8)
    | 0, _, _ => none
    | _ + 1, [], out => some out.reverse
    | fuel + 1, chars, out =>
      let group := chars.take 4
      let values := group.filterMap base64Value
      if values.length < 2 then none else
        let bits := values.foldl (fun acc item => acc * 64 + item) 0 * 64 ^ (4 - values.length)
        let bytes := [(bits / 65536) % 256, (bits / 256) % 256, bits % 256].take (values.length - 1)
        go fuel (chars.drop 4) (bytes.reverse.map (·.toUInt8) ++ out)
  go (text.length + 1) text.toList []

private def recordedBytes (value : Json) : Option (List UInt8) :=
  match field value "$bytes" with
  | .str text => base64Decode text
  | _ => none

/-- What `readCapped`'s read loop has kept so far. -/
private structure Capped where
  kept : List UInt8 := []
  truncated : Bool := false

private def readLoop (limit : Nat) : Nat → Capped → Prog Capped
  | 0, _ => Prog.unsupported "more chunks than the model reads"
  | fuel + 1, state => do
    match ← Prog.attempt "reader.read" with
    | .threw _ _ => return state
    | .pending => Prog.unsupported "reader.read never finished"
    | .ok chunk =>
      if truthy (field chunk "done") then return state
      match recordedBytes (field chunk "value") with
      | none => Prog.unsupported "a chunk that is not recorded bytes"
      | some bytes =>
        let room := limit - state.kept.length
        let state := if bytes.length > room then { state with truncated := true } else state
        let state :=
          if room > 0 then { state with kept := state.kept ++ bytes.take room } else state
        readLoop limit fuel state

private def jsonNat (value : Json) : Nat :=
  ((value.getInt?).toOption.getD 0).toNat

private def cancelListener : Json := Json.mkObj [("$fn", toJson "cancel")]

/-- `readCapped` in `apps/cloudflare-sandbox/src/index.ts`. -/
def readCapped (call : Json) : Prog Json := do
  let stream := Twin.callArg call 0
  let limit := jsonNat (Twin.callArg call 1)
  let hasReader := !isNullish stream
  if hasReader then
    let _ ← Prog.effect "stream?.getReader"
  let _ ← Prog.effect "signal.addEventListener"
    [toJson "abort", cancelListener, Json.mkObj [("once", toJson true)]]
  let state ← if hasReader then readLoop limit 4096 {} else pure {}
  let _ ← Prog.effect "signal.removeEventListener" [toJson "abort", cancelListener]
  match String.fromUTF8? (ByteArray.mk state.kept.toArray) with
  | some text => return Json.mkObj [("text", toJson text), ("truncated", toJson state.truncated)]
  | none => Prog.unsupported "kept bytes are not valid UTF-8"

private def containerOf (self : Json) : Json :=
  field (Twin.field self "ctx") "container"

/-- `#container`. -/
private def requireContainer (self : Json) : Prog Json := do
  let container := containerOf self
  if !truthy container then
    Prog.throwError "Error" "The container binding is not configured"
  return container

/-- `Sandbox.status`. -/
def sandboxStatus (call : Json) : Prog Json := do
  let container ← requireContainer (Twin.self call)
  return Json.mkObj [("running", field container "running")]

/-- `Sandbox.destroy`. -/
def sandboxDestroy (call : Json) : Prog Json := do
  let self := Twin.self call
  let container ← requireContainer self
  if truthy (field container "running") || truthy (Twin.field self "#booting") then
    let _ ← Prog.effect "container.destroy"
  return Twin.undefinedJson

/-- `requiredImage`. -/
def requiredImage (call : Json) : Prog Json := do
  let image := field (field (Twin.callArg call 0) "images") "sandbox"
  if !truthy image then
    Prog.throwError "Error" "wrangler.jsonc must define the sandbox image"
  return image

private def requestHeader (request : Json) (name : String) : Option String :=
  match field (field request "$request") "headers" with
  | .arr headers =>
    headers.toList.findSome? fun pair =>
      match Twin.arg pair 0, Twin.arg pair 1 with
      | .str key, .str value => if key.toLower == name.toLower then some value else none
      | _, _ => none
  | _ => none

private def hexValue (c : Char) : Option Nat :=
  if '0' ≤ c ∧ c ≤ '9' then some (c.toNat - '0'.toNat)
  else if 'a' ≤ c ∧ c ≤ 'f' then some (c.toNat - 'a'.toNat + 10)
  else if 'A' ≤ c ∧ c ≤ 'F' then some (c.toNat - 'A'.toNat + 10)
  else none

/-- `+` and `%XX` decoding of a query value. None for a non-ASCII or malformed escape. -/
private def decodeQuery : Nat → List Char → Option (List Char)
  | 0, _ => none
  | _ + 1, [] => some []
  | fuel + 1, '+' :: rest => (decodeQuery fuel rest).map (' ' :: ·)
  | fuel + 1, '%' :: high :: low :: rest =>
    match hexValue high, hexValue low with
    | some h, some l =>
      if h * 16 + l < 128 then
        (decodeQuery fuel rest).map (Char.ofNat (h * 16 + l) :: ·)
      else none
    | _, _ => none
  | _ + 1, '%' :: _ => none
  | fuel + 1, c :: rest => (decodeQuery fuel rest).map (c :: ·)

/-- The `name` query parameter, or none when it needs decoding the model does not do. -/
private def nameParam (url : String) : Option String :=
  let query := ((url.splitOn "?").getD 1 "")
  let found := (query.splitOn "&").findSome? fun pair =>
    match pair.splitOn "=" with
    | key :: rest => if key == "name" then some ("=".intercalate rest) else none
    | [] => none
  let raw := found.getD ""
  (decodeQuery (raw.length + 1) raw.toList).map String.ofList

private def promptSafe (c : Char) : Bool :=
  c.isAlphanum && c.toNat < 128 || c == '_' || c == '.' || c == '-'

/-- `.replace(PROMPT_UNSAFE, "-")`: each run of unsafe characters becomes one dash. -/
private def promptName (text : String) : String :=
  let step := fun (acc : List Char × Bool) (c : Char) =>
    if promptSafe c then (c :: acc.1, false)
    else if acc.2 then acc
    else ('-' :: acc.1, true)
  String.ofList ((text.foldl step ([], false)).1.reverse.take 63)

private def responseJson (status : Nat) (body : String) : Json :=
  Json.mkObj [("$response", Json.mkObj
    [("status", toJson status), ("headers", .arr #[]), ("body", toJson body)])]

/-- `Sandbox.fetch` up to the shell starting. The WebSocket bridge after it is unsupported. -/
def sandboxFetch (call : Json) : Prog Json := do
  let self := Twin.self call
  let container ← requireContainer self
  let request := Twin.callArg call 0
  if requestHeader request "Upgrade" != some "websocket" then
    return responseJson 426 "Expected a WebSocket upgrade"
  if !truthy (field container "running") then
    return responseJson 409 "Sandbox is not running"
  let url := stringOf (field (field request "$request") "url")
  let name ← match nameParam url with
    | some raw => pure (promptName raw)
    | none => Prog.unsupported "a percent-encoded sandbox name"
  let shell ← Prog.effect "container.exec"
    [.arr #[toJson "bash", toJson "-l"],
     Json.mkObj
      [("cwd", toJson "/workspace"),
       ("pty", Json.mkObj [("cols", toJson (120 : Nat)), ("rows", toJson (32 : Nat))]),
       ("env", Json.mkObj
         ([("TERM", toJson "xterm-256color")] ++
          (if name.isEmpty then [] else [("BROODS_SANDBOX_NAME", toJson name)]))),
       ("signal", Json.mkObj [("$signal", toJson false)]),
       ("stdin", toJson "pipe")]]
  if !truthy (field shell "stdin") then
    let _ ← Prog.effect "abort.abort"
    Prog.throwError "Error" "The terminal shell has no stdin"
  Prog.unsupported "the terminal WebSocket bridge"

private def bridgeSource (name : String) : String :=
  "apps/cloudflare-sandbox/src/index.ts#" ++ name

/-- This author's twins. -/
def twins : List Spec.Twin :=
  [Twin.traced "apps/core/src/shared/workspaces.ts#resolveAgentRuntime" resolveAgentRuntime,
   Twin.traced "apps/core/src/shared/workspaces.ts#attachMount" attachMount,
   Twin.traced (bridgeSource "readCapped") readCapped,
   Twin.traced (bridgeSource "Sandbox.status") sandboxStatus,
   Twin.traced (bridgeSource "Sandbox.destroy") sandboxDestroy,
   Twin.traced (bridgeSource "requiredImage") requiredImage,
   Twin.traced (bridgeSource "Sandbox.fetch") sandboxFetch]

end Spec.Sandbox.Wavesandbox5a
