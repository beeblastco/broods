import Spec.Twin
import Spec.Access.Twins.Js
import Spec.Sandbox.Twins.Closures

/-!
Twins of the file server admin API client, `packages/convex/model/fileSystem.ts`: one disk per workspace
namespace, reached over HTTP with the deployment's admin secret. Also core's token-checked
pass-through to it for worker sandboxes, `apps/core/src/file-system-files.ts`.
-/

namespace Spec.Sandbox.FileSystem

open Lean Spec

private def model (name : String) : String := "packages/convex/model/fileSystem.ts#" ++ name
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

/-- `DISK_ROOT_MODE`, `FILE_MODE` and `EXECUTABLE_MODE`. -/
def diskRootMode : Nat := 0o777
def fileMode : Nat := 0o666
def executableMode : Nat := 0o777

/-- `SUFFIX_HEX_LENGTH`: an isolated namespace's disk id keeps this much of its suffix's hash. -/
def suffixHexLength : Nat := 20

/-- `WRITER_GRACE_MS` and `DESTROY_RETRY_MS`: after a revoke the file server keeps a connection 5 s, then
its writer's lease 5 s more. -/
def writerGraceMs : Nat := 15000
def destroyRetryMs : Nat := 500

/-- `JSON_HEADERS`. -/
private def jsonHeaders : List (String × Json) := [("Content-Type", .str "application/json")]

/-- `VERSION_HEADER` and `DIRECTORY_NOT_EMPTY`. -/
def versionHeader : String := "x-file-system-version"
def directoryNotEmpty : String := "directory not empty"

/-- The status of a recorded `Response`, or of a stand-in that carries one. -/
def status (response : Json) : Int :=
  let held := field response "$response"
  match (field (if isUndef held then response else held) "status").getInt? with
  | .ok code => code
  | .error _ => 0

/-- `response.ok`: a recorded `Response` is ok on a 2xx; a stand-in says so itself. -/
def responseOk (response : Json) : Bool :=
  if isUndef (field response "$response") then same (field response "ok") (.bool true)
  else 200 ≤ status response && status response < 300

/-- `response.headers.get(name)`: the recorder keeps the header list lower-cased, in order. -/
def header (response : Json) (name : String) : Option String :=
  (items (field (field response "$response") "headers")).findSome? fun pair =>
    match items pair with
    | [.str key, .str value] => if key.toLower == name.toLower then some value else none
    | _ => none

/-- `Number(text)` for a `content-length`: its digits, or `NaN`, which JSON carries as `null`. -/
private def numberOf (text : Option String) : Json :=
  match text with
  | none => toJson (0 : Nat)
  | some digits => match digits.toNat? with
    | some n => toJson n
    | none => .null

/-- `#send`: one request to the disk's admin route, with the admin bearer after any given header. -/
private def send (self : Json) (method route : String) (headers : List (String × Json))
    (body : Option Json) : Prog Json := do
  let server := Twin.field self "#server"
  let url := s!"{str (field server "url")}/v1/disks/{str (Twin.field self "id")}{route}"
  let options := [("method", Json.str method),
    ("headers", Json.mkObj (headers ++ [("Authorization", .str s!"Bearer {str (field server "bearer")}")]))] ++
    (match body with | some value => [("body", value)] | none => [])
  Prog.effect "reach" [.str url, Json.mkObj options, ← Prog.effect "waitFor" [.str method, .str route]]

/-- Whether the recorded disk says it has no `reattach`; a snapshot may leave the field out. -/
private def noReattach (self : Json) : Bool :=
  match (field self "$fields").getObjVal? "#reattach" with
  | .ok value => isUndef value
  | .error _ => false

/-- `FILE_ROUTE`: the routes that read or change files, which an import must have listed first. -/
private def readsFiles (route : String) : Bool :=
  let word := String.ofList ((route.toList.drop 1).takeWhile fun c => c.isAlphanum || c == '_')
  ["file", "files", "rename", "grep", "snapshots", "diff", "changes", "branches"].contains word

/-- `#call`: a 502 on a disk with a `reattach` sends its keys again and retries, which the
recorder does not see as one effect, so that path is left out. Any other answer goes past
`refuseUnreadImport`, which throws when the old bucket behind a managed disk is what failed. -/
private def callDisk (self : Json) (method route : String)
    (headers : List (String × Json) := []) (body : Option Json := none) : Prog Json := do
  if readsFiles route then
    let _ ← Prog.effect "this.openImport"
  let response ← send self method route headers body
  if status response == 502 && !noReattach self then
    return ← Prog.unsupported "a 502 that hands a plain disk its keys again"
  let _ ← Prog.effect "this.refuseUnreadImport" [response]
  return response

/-- Whether a recorded text has `part` in it. -/
private def has (text : Json) (part : String) : Bool := ((str text).splitOn part).length > 1

/-- `FileSystemDisk.refuseUnreadImport`: a refusal of a managed disk whose bucket was never listed is the
old bucket's, and so is one in which the file server blames the bucket behind it; its words go to the log
alone. -/
def refuseUnreadImport (call : Json) : Prog Json := do
  let self := Twin.self call
  if !truthy (Twin.field self "#namespace") || !noReattach self
      || responseOk (Twin.callArg call 0) then return undef
  let _ ← Prog.effect "response.clone"
  let answer ← Prog.effect "response.clone().text"
  let unlisted := has answer "\"code\":\"listing\"" || has answer "\"code\": \"listing\""
  if unlisted || has answer "\"bucket: " then
    return ← Prog.fail (← Prog.effect "legacyBucketUnread" [answer])
  return undef

/-- `JSON.stringify` of an object in the key order given. -/
private def stringifyIn (pairs : List (String × Json)) : String :=
  "{" ++ ",".intercalate (pairs.map fun (k, v) => (Json.str k).compress ++ ":" ++ Twin.jsonStringify 16 v) ++ "}"

private def encode (path : Json) : Prog String := do
  return str (← Prog.effect "encode" [path])

private def settledEffect (response : Json) (action : String) : Prog Unit := do
  let _ ← Prog.effect "settled" [response, .str action]

/-- `#status`: the disk's status, or null for a disk that was never made. -/
private def diskStatus (self : Json) : Prog Json := do
  let response ← callDisk self "GET" ""
  if status response == 404 then return .null
  settledEffect response "status"
  Prog.effect "response.json"

/-- `encode`: `encodeURIComponent`. -/
def encodeTwin (call : Json) : Prog Json :=
  return .str (Access.Js.encodeURIComponent (str (Twin.callArg call 0)))

/-- `workspaceDiskIds`: the base namespace's disk and every `<base>-<suffix>` disk. -/
def workspaceDiskIds (call : Json) : Prog Json :=
  let base := str (Twin.callArg call 0)
  return toJson ((items (Twin.callArg call 1)).filter fun id =>
    str id == base || (str id).startsWith s!"{base}-")

/-- `fileSystemServer`: the deployment's file server URL, without trailing slashes, and its admin secret. -/
def fileSystemServer (call : Json) : Prog Json := do
  let url := Twin.env call "FILE_SYSTEM_URL"
  let secret := Twin.env call "FILE_SYSTEM_ADMIN_SECRET"
  if !truthy url || !truthy secret then
    let error ← Prog.effect "new ClientError"
      [.str "This deployment has no file server, so workspaces cannot be used: set FILE_SYSTEM_URL and FILE_SYSTEM_ADMIN_SECRET"]
    return ← Prog.fail error
  return Json.mkObj [("url", .str (Access.Js.stripTrailingSlashes (str url))), ("bearer", secret)]

/-- `fileSystemDiskId`: a namespace with no `/` is its own disk id; an isolated one hashes its suffix. -/
def fileSystemDiskId (call : Json) : Prog Json := do
  let ns := str (Twin.callArg call 0)
  match ns.splitOn "/" with
  | [] | [_] => return .str ns
  | head :: rest =>
    let hex ← Prog.effect "sha256Hex" [.str ("/".intercalate rest)]
    return .str s!"{head}-{String.ofList ((str hex).toList.take suffixHexLength)}"

/-- `fileSystemDisk`: the namespace's disk on the deployment's server. -/
def fileSystemDisk (call : Json) : Prog Json := do
  let server ← Prog.effect "fileSystemServer"
  let id ← Prog.effect "fileSystemDiskId" [Twin.callArg call 0]
  let reattach := Twin.callArg call 1
  -- A managed disk carries its namespace, for the cutover import at its first create.
  Prog.effect "new FileSystemDisk"
    [server, id, reattach, if truthy reattach then undef else Twin.callArg call 0, Twin.callArg call 2]

/-- `ANSWER_SECONDS` and `SLOW_SECONDS`. -/
def answerSeconds : Nat := 90
def saveSeconds : Nat := 240
def slowSeconds : Nat := 600

/-- `waitFor`: how long a call may take. One that waits for the bucket is a save, a listing or an import
is slow; a disk's own delete is neither. -/
def waitFor (call : Json) : Prog Json := do
  let method := str (Twin.callArg call 0)
  let route := str (Twin.callArg call 1)
  let under (names : List String) : Bool := names.any fun (name : String) =>
    route.startsWith name && !((route.drop name.length).toString.toList.head?.any fun c =>
      c.isAlphanum || c == '_')
  let isDelete := method == "DELETE" && !route.startsWith "/"
  if method != "GET" && method != "HEAD" && !isDelete &&
      (route.isEmpty || route.startsWith "?mode=" ||
        under ["/file", "/files", "/rename", "/snapshots", "/branches"]) then
    return .str "save"
  return .str (if ["/files", "/import/", "/relist"].any fun (slow : String) => route.startsWith slow
    then "slow" else "answer")

/-- `whatNext`: what a caller does after a call without an answer. -/
def whatNext (call : Json) : Prog Json :=
  return .str (if same (Twin.callArg call 0) (.str "save")
    then "The change may still arrive: look before you send it again" else "Retry in a few minutes")

/-- `reach`: a fetch whose answer has a deadline, later for a save and for a slow route. A fetch
that fails is told as a server that is down. The recording holds no call that ran past it. -/
def reach (call : Json) : Prog Json := do
  let init := Twin.callArg call 1
  let wait := if isUndef (Twin.callArg call 2) then "answer" else str (Twin.callArg call 2)
  let seconds := if wait == "save" then saveSeconds else if wait == "slow" then slowSeconds
    else answerSeconds
  match ← (.input .done : Prog (Option (String × Json))) with
  | some ("arg0", _) => pure ()
  | _ => return ← Prog.unsupported "the promise executor did not run first"
  let timer ← Prog.effect "setTimeout" [Json.mkObj [("$fn", .str "")], toJson (seconds * 1000)]
  let more := if same (field init "method") (.str "GET") then slowSeconds else 1
  let signal ← Prog.effect "AbortSignal.timeout" [toJson ((seconds + more) * 1000)]
  let given := match init with | .obj kvs => kvs.toList | _ => []
  let answer ← Prog.attempt "fetch" [Twin.callArg call 0, Json.mkObj (given ++ [("signal", signal)])]
  match answer with
  | .ok response =>
    let _ ← Prog.effect "clearTimeout" [timer]
    return response
  | .threw _ _ =>
    let next := str (← Prog.effect "whatNext" [.str wait])
    let down ← Prog.effect "new ClientError"
      [.str s!"The workspace could not be reached: the file server is down or cannot be reached. {next}",
       .str "service_unavailable"]
    let _ ← Prog.effect "clearTimeout" [timer]
    Prog.fail down
  | .pending => Prog.unsupported "an answer that never came"

/-- `settled`: a 2xx passes; a disk whose bucket is not listed yet, a conflict or a bad request with a
message, a busy disk, a bucket out of reach and a file over the API's cap are client errors; anything
else names the action and status. A hint only an operator can follow is worded anew. The message is
the `error` text, or its `message` when core's own route refused. -/
def settled (call : Json) : Prog Json := do
  let response := Twin.callArg call 0
  let action := str (Twin.callArg call 1)
  let code := status response
  if responseOk response then return undef
  let body ← match ← Prog.attempt "response.json" with
    | .ok value => pure value
    | .threw _ _ => pure (Json.mkObj [])
    | .pending => Prog.unsupported "a body that never arrived"
  let error := field body "error"
  let message := match error with | .str _ => error | _ => field error "message"
  if same (field body "code") (.str "listing") then
    return ← Prog.fail (← Prog.effect "bucketUnlisted")
  if same (field body "code") (.str "purging") then
    return ← Prog.fail (← Prog.effect "new ClientError"
      [.str "This folder is being cleared, so it cannot be used yet: try again in a minute",
       .str "service_unavailable"])
  if same (field body "code") (.str "trashed") then
    return ← Prog.fail (← Prog.effect "new ClientError"
      [.str "The workspace's files are in the trash: restore the workspace first", .str "conflict"])
  if same (field body "code") (.str "exists") then
    let path := str (field body "path")
    let name := if path.startsWith "/" then (path.drop 1).toString else path
    let shown := if isUndef (field body "path") || name.isEmpty then "The new name" else name
    return ← Prog.fail (← Prog.effect "new ClientError"
      [.str s!"{shown} already exists, so this move changed nothing", .str "conflict"])
  if code == 412 then return ← Prog.fail (← Prog.effect "new FileSystemChangedError" [])
  if code == 507 && ((str message).splitOn "--max-snapshots").length > 1 then
    return ← Prog.fail (← Prog.effect "new ClientError" [message, .str "conflict"])
  if code == 507 then
    return ← Prog.fail (← Prog.effect "new ClientError"
      [.str "The workspace is full: delete files, or raise its storage limit, to write more", .str "conflict"])
  if code == 403 then
    let text := if same message (.str "that path belongs to another disk") then
        "Permission denied: that folder is an isolated agent's or user's own, which the shared workspace cannot read or write"
      else if isUndef message || message == .null then
        s!"Permission denied: {str (field (field response "$response") "statusText")}"
      else s!"Permission denied: {str message}"
    return ← Prog.fail (← Prog.effect "new ClientError" [.str text, .str "forbidden"])
  if code == 409 && truthy message then
    return ← Prog.fail (← Prog.effect "new ClientError" [message, .str "conflict"])
  if code == 400 then
    let text := if isUndef message || message == .null then .str "The path is not a file" else message
    return ← Prog.fail (← Prog.effect "new ClientError" [text])
  if (code == 408 || code == 502 || code == 504) && truthy message then
    return ← Prog.fail (← Prog.effect "new ClientError" [message, .str "service_unavailable"])
  if code == 503 then
    return ← Prog.fail (← Prog.effect "new ClientError"
      [.str "The workspace is busy: a sandbox mount is still sharing its writes, or its bucket cannot be reached. Retry in a few seconds",
       .str "service_unavailable"])
  if code == 413 then
    let text := if (str message).startsWith "bucket: " then message
      else Json.str "The file server takes files up to 64 MiB through its API"
    return ← Prog.fail (← Prog.effect "new ClientError" [text])
  if (str message).startsWith "the store has taken nothing" then
    return ← Prog.fail (← Prog.effect "new ClientError"
      [.str "The bucket takes nothing right now, so this change is on the file server's disk alone. It goes to the bucket by itself: look before you send it again",
       .str "service_unavailable"])
  let reason := if isUndef message then str (field (field response "$response") "statusText") else str message
  Prog.throwError "Error" s!"File server {action} failed ({code}): {reason}"

/-- `codeOf`: the code in a refusal's body, if it has one. -/
def codeOf (call : Json) : Prog Json := do
  if responseOk (Twin.callArg call 0) then return undef
  let _ ← Prog.effect "response .clone"
  match ← Prog.attempt "response .clone() .json" with
  | .ok body => return field body "code"
  | .threw _ _ => return undef
  | .pending => Prog.unsupported "a refusal whose body never came"

/-- `isOvertaken`: whether a refusal says that a later delete, restore or write overtook the call, or that
the disk went to the trash with its workspace. -/
def isOvertaken (call : Json) : Prog Json := do
  let code ← Prog.effect "codeOf" [Twin.callArg call 0]
  return .bool (["changed", "fenced", "trashed"].any fun name => same code (.str name))

/-- `FileSystemDisk.destroy`: its tokens are revoked first, best effort. `missing` when there was no
disk; `overtaken`, with nothing done, when a restore gave it a higher fence, it was not made before `madeBefore`,
or it is in the trash or no longer at the mark `since`. -/
def destroy (call : Json) : Prog Json := do
  let options := Twin.callArg call 0
  let clock : Prog Int := do
    let some now := (← Prog.effect "Date.now").getInt?.toOption
      | Prog.unsupported "a clock that is not an integer"
    return now
  let given := field options "before"
  let since := field options "since"
  let before ← if isUndef given || given == .null then (fun now => toJson (now + 1)) <$> clock
    else pure given
  let _ ← Prog.attempt "this.revoke" [before]
  let query := "&".intercalate ((if truthy (field options "purge") then ["purge=1"] else []) ++
    (if isUndef (field options "fence") then [] else [s!"fence={(field options "fence").compress}"]) ++
    (if isUndef (field options "madeBefore") then [] else [s!"made_before={(field options "madeBefore").compress}"]) ++
    (if truthy since then [s!"if_seq={(field since "seq").compress}", s!"if_identity={str (field since "identity")}"]
      else []) ++
    (if truthy (field options "files") then ["files=1"] else []))
  let started ← clock
  -- At least one try every `DESTROY_RETRY_MS` inside `WRITER_GRACE_MS`, so this bound is loose.
  for _ in List.range (writerGraceMs / destroyRetryMs + 2) do
    let response ← callDisk (Twin.self call) "DELETE" (if query.isEmpty then "" else "?" ++ query)
    if status response == 404 then return .str "missing"
    if status response == 409 then
      if truthy (← Prog.effect "isOvertaken" [response]) then return .str "overtaken"
    let expired ← if status response != 409 && status response != 503 then pure true else do
      pure (decide ((← clock) ≥ started + writerGraceMs))
    if expired then
      settledEffect response "delete disk"
      return .str "deleted"
    let _ ← Prog.effect "response.body?.cancel"
    let _ ← Prog.effect "new Promise" [Json.mkObj [("$fn", .str "")]]
  Prog.unsupported "a disk still held past the retries this bound allows"

/-- `FileSystemDisk.mark`: how often the disk changed and which disk it is; null when there is none. -/
def mark (call : Json) : Prog Json := do
  let status ← diskStatus (Twin.self call)
  if !truthy status then return .null
  return Json.mkObj [("seq", field status "head_seq"), ("identity", field status "identity")]

/-- `FileSystemDisk.inTrash`: the disk's own entry among the trashed ones whose id starts with its id. -/
def inTrash (call : Json) : Prog Json := do
  let self := Twin.self call
  let id := Twin.field self "id"
  let held := field (field (← Prog.effect "listFileSystemDisks" [Twin.field self "#server", id]) "trash") (str id)
  return if !truthy held then .null
    else .str (if truthy (field held "purging") then "purging" else "trashed")

/-- `#make`: the create call. A purge that is not through with the old disk is ended first, once, on terms
that fit no real disk, so one that somebody made meanwhile stays. -/
private def make (self : Json) (body : String) : Prog Json := do
  let put := send self "PUT" s!"?mode={diskRootMode}" jsonHeaders (some (.str body))
  let made ← put
  if (← Prog.effect "codeOf" [made]) != .str "purging" then return made
  let purged ← send self "DELETE" "?purge=1&if_seq=0&if_identity=none" [] none
  -- A 204 has no body to give up.
  if status purged != 204 then
    let _ ← Prog.effect "purged.body?.cancel"
  put

/-- `new Date(mtime_ns / 1e6).toISOString()`: the time value truncates to whole milliseconds. -/
private def isoOfNanos (nanos : Json) : Option String :=
  match nanos.getNat? with
  | .ok ns => some (Closures.isoFromMillis (Int.ofNat (ns / 1000000)))
  | .error _ => none

/-- `FileSystemDisk.entries`: what is right inside `path`; a missing path or a file lists nothing. -/
def entries (call : Json) : Prog Json := do
  let path := str (Twin.callArg call 0)
  let encoded ← encode (.str path)
  let response ← callDisk (Twin.self call) "GET" s!"/files?path={encoded}"
  if status response == 404 || status response == 400 then return toJson ([] : List Json)
  settledEffect response "list"
  let listing ← Prog.effect "response.json"
  let mut found : Array Json := #[]
  for entry in items (field listing "files") do
    let name := str (field entry "name")
    found := found.push (← Prog.effect "listedFile"
      [entry, .str (if path.isEmpty then name else s!"{path}/{name}")])
  return .arr found

/-- `listedFile`: one listed entry at `path`. -/
def listedFile (call : Json) : Prog Json := do
  let entry := Twin.callArg call 0
  let some updatedAt := isoOfNanos (field entry "mtime_ns")
    | Prog.unsupported "an mtime that is not a whole number of nanoseconds"
  let mode := (field entry "mode").getNat?.toOption.getD 0
  return Json.mkObj
    [("path", Twin.callArg call 1),
     ("isFolder", .bool (same (field entry "kind") (.str "dir"))),
     ("executable", .bool (mode &&& 0o111 != 0)),
     ("size", field entry "size"),
     ("updatedAt", .str updatedAt)]

/-- `LIST_PAGE`: the most entries one page of a recursive listing takes. -/
def listPage : Nat := 10000

/-- `FileSystemDisk.list`: every file and folder under `path`, page after page of one recursive listing. -/
def list (call : Json) : Prog Json := do
  let path := if isUndef (Twin.callArg call 0) then Json.str "" else Twin.callArg call 0
  let mut found : Array Json := #[]
  let mut cursor : Json := undef
  -- The recordings hold no disk of a million entries, so this bound is loose.
  for _ in List.range 100 do
    let encoded ← encode path
    let after ← if truthy cursor then do pure s!"&cursor={← encode cursor}" else pure ""
    let response ← callDisk (Twin.self call) "GET"
      s!"/files?path={encoded}&recursive=1&limit={listPage}{after}"
    if status response == 404 || status response == 400 then
      let _ ← Prog.effect "response.body?.cancel"
      return .arr found
    settledEffect response "list"
    let page ← Prog.effect "response.json"
    for entry in items (field page "files") do
      let at_ := (str (field entry "path")).toList
      found := found.push (← Prog.effect "listedFile"
        [entry, .str (String.ofList (if at_.head? == some '/' then at_.drop 1 else at_))])
    cursor := field page "next_cursor"
    if !truthy cursor then return .arr found
  Prog.unsupported "a listing of more pages than this bound allows"

/-- `FileSystemDisk.open`: the file's response, a range of its first bytes, or null when it is not there. -/
def openFile (call : Json) : Prog Json := do
  let path := Twin.callArg call 0
  let firstBytes := Twin.callArg call 1
  let encoded ← encode path
  let range : List (String × Json) := match firstBytes.getNat? with
    | .ok n => if n > 0 then [("Range", .str s!"bytes=0-{n - 1}")] else []
    | .error _ => []
  let response ← callDisk (Twin.self call) "GET" s!"/file?path={encoded}" range
  if status response == 404 then return .null
  if status response == 416 then return ← Prog.unsupported "an empty file's ranged read"
  settledEffect response "read"
  return response

/-- `FileSystemDisk.readVersioned`: the whole file with the version the file server answered, refused unread past
`maxBytes`. -/
def readVersioned (call : Json) : Prog Json := do
  let path := Twin.callArg call 0
  let maxBytes := Twin.callArg call 1
  let response ← Prog.effect "this.open" [path]
  if response == .null then return .null
  let size := numberOf (header response "content-length")
  match maxBytes.getNat?, size.getNat? with
  | .ok cap, .ok bytes =>
    if bytes > cap then
      let _ ← Prog.effect "response.body?.cancel"
      return ← Prog.fail (← Prog.effect "new FileSystemFileTooLargeError" [path, size, maxBytes])
  | _, _ => pure ()
  let bytes ← Prog.effect "response.arrayBuffer"
  -- A body with no length header is checked by what came.
  let some encoded := (field bytes "$bytes").getStr?.toOption
    | Prog.unsupported "a body the recorder did not carry as bytes"
  let padding := (encoded.toList.reverse.takeWhile (· == '=')).length
  let came := encoded.length / 4 * 3 - padding
  if let .ok cap := maxBytes.getNat? then
    if came > cap then
      return ← Prog.fail (← Prog.effect "new FileSystemFileTooLargeError" [path, toJson came, maxBytes])
  return Json.mkObj [("bytes", bytes), ("version", .str ((header response versionHeader).getD ""))]

/-- `FileSystemDisk.read`: `readVersioned`'s bytes. -/
def read (call : Json) : Prog Json := do
  let read ← Prog.effect "this.readVersioned" [Twin.callArg call 0, Twin.callArg call 1]
  if read == .null || isUndef read then return .null
  let bytes := field read "bytes"
  return if isUndef bytes || bytes == .null then .null else bytes

/-- `FileSystemDisk.unlink`: one file or empty folder in one call; false when it was not there, and a
folder with entries refused in Broods' words. A named version is the only one it deletes. -/
def unlink (call : Json) : Prog Json := do
  let encoded ← encode (Twin.callArg call 0)
  let ifVersion := Twin.callArg call 1
  let versionPart ← if isUndef ifVersion then pure "" else do
    pure s!"&if_version={← encode ifVersion}"
  let response ← callDisk (Twin.self call) "DELETE" s!"/file?path={encoded}{versionPart}"
  if status response == 404 then return .bool false
  if status response == 409 then
    let _ ← Prog.effect "response.body?.cancel"
    return ← Prog.fail (← Prog.effect "new ClientError" [.str directoryNotEmpty, .str "conflict"])
  settledEffect response "delete"
  return .bool true

/-- `FileSystemDisk.remove`: the path with everything in it, in one call. Answers the file server's own count of
the files and folders that went, 0 when the path was not there. -/
def remove (call : Json) : Prog Json := do
  let encoded ← encode (Twin.callArg call 0)
  let response ← callDisk (Twin.self call) "DELETE" s!"/file?path={encoded}&recursive=1"
  if status response == 404 then
    let _ ← Prog.effect "response.body?.cancel"
    return toJson (0 : Nat)
  settledEffect response "delete"
  return field (← Prog.effect "response.json") "deleted"

/-- `FileSystemDisk.append`: the bytes go to the file's end in one file server commit; answers the new size. -/
def append (call : Json) : Prog Json := do
  let content := Twin.callArg call 1
  let create := if same (Twin.callArg call 2) (.bool true) then "&create=1" else ""
  let body := match content with
    | .str _ => content
    | _ => Json.mkObj [("$opaque", .str "Blob"), ("$fields", Json.mkObj [])]
  let encoded ← encode (Twin.callArg call 0)
  let response ← callDisk (Twin.self call) "POST" s!"/file?path={encoded}&append=1{create}" [] (some body)
  settledEffect response "append"
  return field (← Prog.effect "response.json") "size"

/-- `FileSystemDisk.chmod`: only the mode, one of the two `write` sends. -/
def chmod (call : Json) : Prog Json := do
  let mode := if same (Twin.callArg call 1) (.bool true) then executableMode else fileMode
  let encoded ← encode (Twin.callArg call 0)
  settledEffect (← callDisk (Twin.self call) "PATCH" s!"/file?path={encoded}&mode={mode}") "chmod"
  return undef

/-- `WORKSPACE_DISK_ID`: `fs-` and 40 hex digits, then optionally `-` and 20 hex digits. -/
def workspaceDiskBaseOf (id : String) : Option String :=
  let hex (text : List Char) : Bool := text.all fun c => c.isDigit || ('a' ≤ c && c ≤ 'f')
  let chars := id.toList
  let base := chars.take 43
  let rest := chars.drop 43
  if base.take 3 != "fs-".toList || base.length != 43 || !hex (base.drop 3) then none
  else if rest.isEmpty || (rest.length == 21 && rest.head? == some '-' && hex (rest.drop 1)) then
    some (String.ofList base)
  else none

/-- `workspaceDiskBase`. -/
def workspaceDiskBase (call : Json) : Prog Json :=
  return match workspaceDiskBaseOf (str (Twin.callArg call 0)) with
    | some base => .str base
    | none => .null

/-- `orphanWorkspaceDisks`: workspace disks whose namespace is not in the live set. -/
def orphanWorkspaceDisks (call : Json) : Prog Json := do
  let live := items (field (Twin.callArg call 1) "$set")
  let mut orphans : Array Json := #[]
  for id in items (Twin.callArg call 0) do
    let base ← Prog.effect "workspaceDiskBase" [id]
    if base != .null && !live.any (same · base) then orphans := orphans.push id
  return .arr orphans

/-- `FileSystemDisk.size`: a file's byte count; null for a folder or a missing path. -/
def size (call : Json) : Prog Json := do
  let encoded ← encode (Twin.callArg call 0)
  let response ← callDisk (Twin.self call) "HEAD" s!"/file?path={encoded}"
  if status response == 404 || status response == 400 then return .null
  settledEffect response "stat"
  return numberOf (header response "content-length")

/-- `FileSystemDisk.write`: a whole file, with the plain or executable mode or none (`keep`), and only
while the file is at `ifVersion` when one is named. The first 404 makes the disk, or is a changed file when a
version was named. Bytes go as a `Blob`, which the recorder carries without its content. -/
def write (call : Json) : Prog Json := do
  let path := Twin.callArg call 0
  let content := Twin.callArg call 1
  let options := Twin.callArg call 2
  let mode := match field options "mode" with
    | .str name => name
    | _ => "file"
  let ifVersion := field options "ifVersion"
  if same ifVersion (.str "") then
    return ← Prog.throwError "Error"
      "this file server reports no file versions, so a write cannot check the file first: update the file server"
  let body := match content with
    | .str _ => content
    | _ => Json.mkObj [("$opaque", .str "Blob"), ("$fields", Json.mkObj [])]
  let encodedPath ← encode path
  let modePart := if mode == "keep" then [] else
    [s!"mode={if mode == "executable" then executableMode else fileMode}"]
  let versionPart ← if isUndef ifVersion then pure [] else do
    pure [s!"if_version={← encode ifVersion}"]
  let query := "&".intercalate ([s!"path={encodedPath}"] ++ modePart ++ versionPart)
  let put : Prog Json := callDisk (Twin.self call) "PUT" s!"/file?{query}" [] (some body)
  let first ← put
  let response ← if status first == 404 then do
      let _ ← Prog.effect "response.body?.cancel"
      if !isUndef ifVersion then
        return ← Prog.fail (← Prog.effect "new FileSystemChangedError" [])
      let _ ← Prog.effect "this.make"
      put
    else pure first
  settledEffect response "write"
  return undef

/-- `PRIVATE_FOLDERS`: every isolated folder, as key prefixes of the disk around it. -/
def privateFolders : String := "*/fs-[0-9a-f]{40}/"

/-- `hidesPrivate`: whether a disk's source leaves the private folders out by name. -/
def hidesPrivate (call : Json) : Prog Json :=
  return .bool ((items (field (Twin.callArg call 0) "exclude_patterns")).any (same · (.str privateFolders)))

/-- `#hidden`: a create's answer. A file server that ignored the pattern it was asked for loses the disk it
just made, and the call fails. -/
private def hidden (self made : Json) (asked : Option String) : Prog Json := do
  let answer ← Prog.effect "made.json"
  let some source := asked | return answer
  if truthy (← Prog.effect "hidesPrivate" [field answer source]) then return answer
  if status made == 201 then
    settledEffect (← send self "DELETE" "?purge=1" [] none) "delete disk"
  Prog.fail (← Prog.effect "fileSystemTooOldToHide")

/-- `#legacyImport`: during the cutover, the old prefix a disk starts from, less the isolated
folders inside it, left out by name. A disk that copies is asked again only when the file server lacks
keys, and one that is done never. A process without the old bucket's keys refuses to make a first disk, and so does
any while that bucket is not named and there may be old files. -/
private def legacyImport (call : Json) : Prog Json := do
  let self := Twin.self call
  let ns := Twin.field self "#namespace"
  let keyed := truthy (Twin.moduleValue call "legacyKeys")
  if !truthy ns then return undef
  if !truthy (Twin.env call "LEGACY_WORKSPACE_BUCKET") then
    let _ ← Prog.effect "assertNoOldFiles" [self]
    return undef
  let status ← diskStatus self
  if !truthy status then
    let _ ← Prog.effect "assertNoOldFiles"
  if !keyed then
    if !truthy status then
      return ← Prog.fail (← Prog.effect "legacyBucketUnread" [.str "this process has no keys to it"])
    return undef
  let copy := field status "import"
  let state := str (field copy "state")
  if truthy status && (!truthy copy || state == "complete") then return undef
  if state == "copying" && str (field copy "credentials") == "valid" then return undef
  let store ← Prog.effect "legacyStore" [ns]
  let location ← Prog.effect "plainLocation" [store]
  let keys ← Prog.effect "legacyKeys" [field store "prefix"]
  let credentials ← Prog.effect "plainCredentials" [keys]
  let parts := (["store", "region", "endpoint"].map fun name => (name, field location name)) ++
    [("credentials", credentials), ("exclude_patterns", .arr #[.str privateFolders])]
  let present := parts.filter fun (_, value) => !isUndef value
  return Json.mkObj (present ++ [("$keys", .arr (present.map (Json.str ·.1)).toArray)])

/-- `ackOf`: the file server's word for when a disk answers a save. -/
def ackOf (call : Json) : Prog Json :=
  return .str (if Twin.callArg call 0 == .str "fast" then "local" else "store")

/-- `FileSystemDisk.create`: makes the disk with its root open to every sandbox user, the folder of its
namespace as label, its limits and its files from before the file system. A new one is safe. A
disk that answers saves otherwise than the caller's copy of the workspace says is left to
`saves.apply`, which must come through where the disk answers them early. An answer whose import is not fit to open fails the
call. Answers the first token time the disk takes. -/
def create (call : Json) : Prog Json := do
  let ns := Twin.field (Twin.self call) "#namespace"
  let label ← if truthy ns then Prog.effect "isolatedFolder" [ns] else pure undef
  let settings := Twin.field (Twin.self call) "#settings"
  let limits ← if truthy (field settings "limits") then Prog.effect "askLimits" else pure undef
  let legacy ← legacyImport call
  let body := (if truthy label then [("label", label)] else []) ++
    (if truthy limits then [("limits", limits)] else []) ++
    [("ack", .str "store")] ++
    (if truthy legacy then [("import", legacy)] else [])
  let response ← make (Twin.self call) (stringifyIn body)
  let _ ← Prog.effect "this.refuseUnreadImport" [response]
  settledEffect response "create disk"
  let answer ← hidden (Twin.self call) response
    (if truthy legacy then some "import" else none)
  if truthy (field answer "import") then
    let _ ← Prog.effect "assertOpen" [field answer "import"]
  let saves := field settings "saves"
  let ack := field answer "ack"
  if truthy saves && truthy ack then
    if ack != (← Prog.effect "ackOf" [field saves "asked"]) then
      let early := ack == .str "local"
      let applied ← Prog.attempt "saves.apply" [Twin.field (Twin.self call) "id", .bool early]
      if let .threw _ _ := applied then
        if early then
          return ← Prog.fail (← Prog.effect "new ClientError"
            [.str "The workspace's disk could not be made safe, so a save would count before it is in the bucket. Retry in a few seconds",
             .str "service_unavailable"])
  let first := field answer "tokens_from"
  return if isUndef first || first == .null then toJson (0 : Nat) else first

/-- `FileSystemDisk.make`: a managed disk is created. A plain one is handed its keys again instead, which the
recorder does not see as one effect. -/
def makeDisk (call : Json) : Prog Json := do
  if !noReattach (Twin.self call) then
    return ← Prog.unsupported "a plain disk the file server lost, handed its keys again"
  let _ ← Prog.effect "this.create"
  return undef

/-- `FileSystemDisk.tokensFrom`: the first token time the disk takes; 0 for one that was never made. -/
def tokensFrom (call : Json) : Prog Json := do
  let first := field (← diskStatus (Twin.self call)) "tokens_from"
  return if isUndef first || first == .null then toJson (0 : Nat) else first

/-- `FileSystemDisk.revocation`: what the disk refuses, its first token time counted in `before`; null for
a disk that was never made. -/
def revocation (call : Json) : Prog Json := do
  let status ← diskStatus (Twin.self call)
  if !truthy status then return .null
  let revoked := field status "revoked"
  let time (value : Json) : Int := value.getInt?.toOption.getD 0
  let before := max (time (field status "tokens_from")) (time (field revoked "before"))
  return (if isUndef revoked then Json.mkObj [] else revoked).mergeObj (Json.mkObj [("before", toJson before)])

/-- `assertNoOldFiles`: unless the old bucket's setting names the platform bucket, a first disk is
refused while that one holds a folder of a managed workspace, or cannot be listed. None is
remembered. -/
def assertNoOldFiles (call : Json) : Prog Json := do
  let bucket := Twin.env call "FILESYSTEM_BUCKET_NAME"
  let named := Twin.env call "LEGACY_WORKSPACE_BUCKET"
  if truthy (Twin.moduleValue call "noOldFiles") || !truthy bucket || named == bucket then
    return undef
  if truthy (Twin.callArg call 0) then
    if (← Prog.effect "disk.bytes") != .null then return undef
  let refuse (cause : Json) : Prog Json := do Prog.fail (← Prog.effect "legacyBucketUnread" [cause])
  if !truthy (Twin.moduleValue call "platformFolders") then
    return ← refuse (.str "this process cannot list FILESYSTEM_BUCKET_NAME")
  let folders ← match ← Prog.attempt "platformFolders" [bucket, .str "fs-"] with
    | .ok folders => pure folders
    | .threw error _ => return ← refuse error
    | .pending => return ← Prog.unsupported "a listing that never answers"
  let ours (folder : String) : Bool :=
    folder.startsWith "fs-" && folder.endsWith "/" && folder.length == 44 &&
      ((folder.toList.drop 3).take 40).all fun c => c.isDigit || ('a' ≤ c && c ≤ 'f')
  if (items folders).any (ours <| str ·) then
    let why := if truthy named then "names another bucket" else "is not set to it"
    return ← refuse (.str s!"FILESYSTEM_BUCKET_NAME holds workspace files from before the file system, and LEGACY_WORKSPACE_BUCKET {why}")
  Prog.setState "module.noOldFiles" (.bool true)
  return undef

/-- `FileSystemDisk.openImport`: before a managed disk's first use in a process, and during the cutover before
every use, one that is missing or never listed is made over its old files, by the caller's `make` when
it has one, and one not fit to open is refused. -/
def openImport (call : Json) : Prog Json := do
  let self := Twin.self call
  let id := Twin.field self "id"
  let opened := items (field (Twin.moduleValue call "openedDisks") "$set")
  let named := truthy (Twin.env call "LEGACY_WORKSPACE_BUCKET")
  let known := opened.any (same · id)
  if !truthy (Twin.field self "#namespace") || (known && !named) then return undef
  let status ← diskStatus self
  let source := field status "import"
  let unlisted := str (field source "state") == "listing"
  if truthy (Twin.callArg call 0) && (!truthy status || unlisted) then
    let _ ← Prog.effect "make"
    return undef
  if !truthy status && !named then
    return ← Prog.effect "assertNoOldFiles"
  if !truthy status || (unlisted && named && truthy (Twin.moduleValue call "legacyKeys")) then
    let _ ← Prog.effect "this.create"
  else if truthy source then
    let _ ← Prog.effect "assertOpen" [source]
  if !known then
    Prog.setState "module.openedDisks" (Json.mkObj [("$set", .arr (opened ++ [id]).toArray)])
  return undef

/-- `listFileSystemDisks`: the disks on the server whose id starts with `prefix`, or all. -/
def listFileSystemDisks (call : Json) : Prog Json := do
  let server := Twin.callArg call 0
  let prefix_ := Twin.callArg call 1
  let byPrefix ← if truthy prefix_ then do pure [s!"prefix={← encode prefix_}"] else pure []
  let query := "&".intercalate
    (byPrefix ++ if truthy (Twin.callArg call 2) then ["usage=1"] else [])
  let response ← Prog.effect "reach"
    [.str s!"{str (field server "url")}/v1/disks{if query.isEmpty then "" else "?" ++ query}",
     Json.mkObj [("headers", Json.mkObj [("Authorization", .str s!"Bearer {str (field server "bearer")}")])]]
  settledEffect response "list disks"
  let listing ← Prog.effect "response.json"
  let disks := field listing "disks"
  let labels := field listing "labels"
  let trash := field listing "trash"
  let usage := field listing "usage"
  let now := field listing "now"
  return Json.mkObj <| (if isUndef now then [] else [("now", now)]) ++
   [("disks", if isUndef disks || disks == .null then Json.arr #[] else disks),
    ("labels", if isUndef labels || labels == .null then Json.mkObj [] else labels),
    ("trash", if isUndef trash || trash == .null then Json.mkObj [] else trash),
    ("usage", if isUndef usage || usage == .null then Json.mkObj [] else usage)]

/-- `Object.keys` of a recorded object, in the order `$keys` keeps when sorting would lose it. -/
private def objectKeys (value : Json) : List Json :=
  match value.getObjVal? "$keys", value with
  | .ok (.arr names), _ => names.toList
  | _, .obj kvs => kvs.toArray.toList.map fun (key, _) => Json.str key
  | _, _ => []

/-- `isolatedFolder`: the namespace's suffix with a trailing `/`, undefined for a base one. -/
def isolatedFolder (call : Json) : Prog Json :=
  let ns := str (Twin.callArg call 0)
  return match ns.splitOn "/" with
    | [] | [_] => undef
    | _ :: rest => .str ("/".intercalate rest ++ "/")

/-- `isolatedFolders`: the labels of the workspace's isolated disks that have one. -/
def isolatedFolders (call : Json) : Prog Json := do
  let base := Twin.callArg call 1
  let listing ← Prog.effect "listFileSystemDisks" [Twin.callArg call 0, base]
  let labels := field listing "labels"
  let owned ← Prog.effect "workspaceDiskIds" [base, field listing "disks"]
  return toJson ((items owned).filterMap fun id =>
    if id == base then none
    else match labels.getObjVal? (str id) with
      | .ok (.str label) => if label.isEmpty then none else some (Json.str label)
      | _ => none)

/-- Whether a restore can bring back a disk of the trash: its purge did not begin. -/
private def comesBack (trash id : Json) : Bool := !truthy (field (field trash (str id)) "purging")

/-- `destroyFileSystemWorkspace`: deletes the workspace's disk and each of its isolated disks, and with
`purge` those already in the trash too, unless `onlyIf` says no. The time up to which tokens end is of before
the list by this side's clock; the one before which a disk must have been made comes with the list. Answers how
many are deleted now: without `purge` those in the trash before count, but not one whose purge began, nor one
that was gone or overtaken when its delete came. Where a disk was overtaken it fails at its end, unless it has the
fence of a delete that is no purge. -/
def destroyFileSystemWorkspace (call : Json) : Prog Json := do
  let server ← Prog.effect "fileSystemServer"
  let some now := (← Prog.effect "Date.now").getInt?.toOption
    | Prog.unsupported "a clock that is not an integer"
  let ids ← Prog.effect "listFileSystemDisks" [server, Twin.callArg call 0]
  let some listedAt := (field ids "now").getInt?.toOption
    | Prog.throwError "Error"
        "The file server does not tell its time, without which a delete could take a newer disk: update it"
  let options := if isUndef (Twin.callArg call 1) then Json.mkObj [] else Twin.callArg call 1
  let live ← Prog.effect "workspaceDiskIds" [Twin.callArg call 0, field ids "disks"]
  let trashed ← Prog.effect "workspaceDiskIds"
    [Twin.callArg call 0, .arr (objectKeys (field ids "trash")).toArray]
  if truthy (field options "onlyIf") then
    if !truthy (← Prog.effect "options.onlyIf") then return toJson (0 : Nat)
  let isPurge := truthy (field options "purge")
  let mut deleted := if isPurge then 0 else ((items trashed).filter (comesBack (field ids "trash"))).length
  let mut left : List String := []
  for id in items live ++ (if isPurge then items trashed else []) do
    let _ ← Prog.effect "new FileSystemDisk" [server, id]
    let destroyed ← Prog.effect "new FileSystemDisk(server, id).destroy"
      [Json.mkObj (((["purge", "fence"].map fun name => (name, field options name)).filter
        fun (_, value) => !isUndef value) ++ [("before", toJson (now + 1)), ("madeBefore", toJson (listedAt + 1))])]
    if destroyed == .str "overtaken" then left := left ++ [str id]
    if destroyed == .str "deleted" then deleted := deleted + 1
  if !left.isEmpty && (isPurge || isUndef (field options "fence")) then
    return ← Prog.throwError "Error"
      s!"disk {", ".intercalate left} is still there: it is newer than this delete, or a later one came first"
  return toJson deleted

/-- `undeleteFileSystemWorkspace`: gives each of the workspace's disks, in the trash or not, the restore's
fence, and ends its tokens up to `before`. Refuses before the first call when there are fewer than
`expected`, not counting one whose purge began, and at the first disk that is gone or that a later delete or restore overtook. -/
def undeleteFileSystemWorkspace (call : Json) : Prog Json := do
  let ns := Twin.callArg call 0
  let options := Twin.callArg call 1
  let expected := (field options "expected").getNat?.toOption.getD 0
  let refuse (text : String) : Prog Unit := do
    Prog.fail (← Prog.effect "new ClientError" [.str text, .str "conflict"])
  let server ← Prog.effect "fileSystemServer"
  let ids ← Prog.effect "listFileSystemDisks" [server, ns]
  let owned := items (← Prog.effect "workspaceDiskIds"
    [ns, .arr (items (field ids "disks") ++ (objectKeys (field ids "trash")).filter (comesBack (field ids "trash"))).toArray])
  if owned.length < expected then
    refuse s!"{expected - owned.length} of the workspace's {expected} disks are gone from the trash, so it cannot be restored: create a new workspace"
  for id in owned do
    let response ← Prog.effect "reach"
      [.str s!"{str (field server "url")}/v1/disks/{str id}/undelete?fence={(field options "fence").compress}&before={(field options "before").compress}",
       Json.mkObj [("method", .str "POST"),
         ("headers", Json.mkObj [("Authorization", .str s!"Bearer {str (field server "bearer")}")])]]
    if status response == 404 then
      refuse "Files of the workspace are gone from the trash, so it cannot be restored: create a new workspace"
    if status response == 409 then
      if truthy (← Prog.effect "isOvertaken" [response]) then
        refuse "The workspace was deleted or restored again meanwhile"
    settledEffect response "undelete disk"
  return undef

/-- `FileSystemDisk.plainKeys`: whether the file server holds live keys for a plain disk. -/
def plainKeys (call : Json) : Prog Json := do
  let state ← diskStatus (Twin.self call)
  let keys := field (field state "plain") "credentials"
  return if isUndef keys || keys == .null then .null else keys

/-- `plainCredentials`: one bucket's keys as the file server's admin API spells them, whichever kind. -/
def plainCredentials (call : Json) : Prog Json := do
  let credentials := Twin.callArg call 0
  let spelled (pairs : List (String × Json)) : Json :=
    Json.mkObj (pairs ++ [("$keys", toJson (pairs.map (·.1)))])
  if !isUndef (field credentials "serviceAccountKey") then
    return spelled [("service_account_key", field credentials "serviceAccountKey")]
  if !isUndef (field credentials "accountKey") then
    return spelled [("account_key", field credentials "accountKey")]
  if !isUndef (field credentials "tenantId") then
    return spelled [("tenant_id", field credentials "tenantId"),
      ("client_id", field credentials "clientId"), ("client_secret", field credentials "clientSecret")]
  let session := field credentials "sessionToken"
  let expiresAt := field credentials "expiresAt"
  let expires ← if !truthy expiresAt then pure [] else
    match (field expiresAt "$date").getInt? with
    | .ok ms => pure [("expires_at", toJson (ms / 1000))]
    | .error _ => Prog.unsupported "an expiry that is not a whole millisecond"
  return spelled ([("access_key_id", field credentials "accessKeyId"),
    ("secret_access_key", field credentials "secretAccessKey")] ++
    (if truthy session then [("session_token", session)] else []) ++ expires)

/-- `plainLocation`: the store a plain disk's keys are for, as the file server's admin API spells it. -/
def plainLocation (call : Json) : Prog Json := do
  let store := Twin.callArg call 0
  let scheme := if isUndef (field store "scheme") then "s3" else str (field store "scheme")
  let location := Access.Js.stripTrailingSlashes s!"{scheme}://{str (field store "bucket")}/{str (field store "prefix")}"
  let pairs := [("store", Json.str location)] ++
    (if truthy (field store "region") then [("region", field store "region")] else []) ++
    (if truthy (field store "endpoint") then [("endpoint", field store "endpoint")] else [])
  return Json.mkObj (pairs ++ [("$keys", toJson (pairs.map (·.1)))])

/-- An object's pairs in its recorded `$keys` order; the recorder leaves `$keys` out when the keys
were already sorted. -/
private def orderedPairs (value : Json) : List (String × Json) :=
  let recorded := (items (field value "$keys")).map str
  let keys := if recorded.isEmpty then
      match value with
      | .obj kvs => (kvs.toArray.toList.map (·.1)).filter (!·.startsWith "$")
      | _ => []
    else recorded
  keys.filterMap fun key => match value.getObjVal? key with
    | .ok v => some (key, v)
    | .error _ => none

/-- `#hidePrivate`: a plain disk from before the pattern gets it before anyone reads it. One whose
bucket is not listed, unless the caller `relists` it, that cannot take the pattern or is on an older
server is refused. False when no disk is there. -/
private def hidePrivate (self : Json) (relists : Bool) : Prog Bool := do
  let status ← send self "GET" "" [] none
  if FileSystem.status status == 404 then return false
  settledEffect status "status"
  let answer ← Prog.effect "status.json"
  if same (field answer "listed") (.bool false) && !relists then
    let _ ← Prog.fail (α := Json) (← Prog.effect "bucketUnlisted")
  if truthy (← Prog.effect "hidesPrivate" [field answer "plain"]) then return true
  let changed ← send self "POST" "/exclude" jsonHeaders
    (some (.str (stringifyIn [("add_patterns", .arr #[.str privateFolders])])))
  if FileSystem.status changed == 404 || FileSystem.status changed == 405 then
    let _ ← Prog.fail (α := Json) (← Prog.effect "fileSystemTooOldToHide")
  if FileSystem.status changed == 409 then
    let _ ← Prog.effect "changed.text"
    let _ ← Prog.fail (α := Json) (← Prog.effect "new ClientError"
      [.str "A private folder of this workspace holds a file its bucket cannot take, so it cannot be kept apart: the operator's log names the file to rename or remove",
       .str "conflict"])
  settledEffect changed "hide private folders"
  if !truthy (← Prog.effect "hidesPrivate" [← Prog.effect "changed.json"]) then
    let _ ← Prog.fail (α := Json) (← Prog.effect "fileSystemTooOldToHide")
  return true

/-- `FileSystemDisk.attachPlain`: fresh keys for a plain disk, named with the store they are for; a
missing disk is made with its store only when `create` is not false, and answers false otherwise, as
one in the trash does, which takes the keys all the same.
Before it answers true, the disk leaves every private folder out by name. -/
def attachPlain (call : Json) : Prog Json := do
  let self := Twin.self call
  let store := Twin.callArg call 0
  let create := !same (Twin.callArg call 1) (.bool false)
  let label := Twin.callArg call 2
  let location ← Prog.effect "plainLocation" [store]
  let credentials := field store "credentials"
  -- A public bucket has no keys: its status is read instead, so its exclude list stays.
  let refreshed ← if truthy credentials then do
      let keys ← Prog.effect "plainCredentials" [credentials]
      send self "PUT" "/credentials" jsonHeaders
        (some (.str (stringifyIn (orderedPairs location ++ orderedPairs keys))))
    else send self "GET" "" [] none
  let known := status refreshed != 404
  if known then settledEffect refreshed "refresh keys"
  let _ ← Prog.effect "refreshed.body?.cancel"
  if known then
    if ← hidePrivate self (truthy (Twin.callArg call 3)) then return .bool true
  if !create then return .bool false
  let access ← if truthy credentials then do
      let again ← Prog.effect "plainCredentials" [credentials]
      pure [("credentials", again)]
    else pure [("anonymous", Json.bool true)]
  let body := "{\"plain\":" ++
    stringifyIn (orderedPairs location ++ [("exclude_patterns", .arr #[.str privateFolders])] ++ access) ++
    (if truthy label then s!",\"label\":{label.compress}" else "") ++ "}"
  let made ← make self body
  settledEffect made "create plain disk"
  let _ ← hidden self made (some "plain")
  return .bool true

/-- `FileSystemDisk.revoke`: the file server refuses the disk's tokens issued before `before`; a missing disk has
none. -/
def revoke (call : Json) : Prog Json := do
  let before := Twin.callArg call 0
  let response ← callDisk (Twin.self call) "POST" "/revoke" jsonHeaders
    (some (.str (stringifyIn [("before", before)])))
  if status response == 404 then
    let _ ← Prog.effect "response.body?.cancel"
    return undef
  settledEffect response "revoke tokens"
  return undef

/-- `FileSystemDisk.revokeSub`: the file server refuses the disk's tokens issued to one sandbox; a missing disk has
none. -/
def revokeSub (call : Json) : Prog Json := do
  let response ← callDisk (Twin.self call) "POST" "/revoke" jsonHeaders
    (some (.str (stringifyIn [("sub", Twin.callArg call 0)])))
  if status response == 404 then
    let _ ← Prog.effect "response.body?.cancel"
    return undef
  settledEffect response "revoke a sandbox's tokens"
  return undef

/-- `FileSystemDisk.endSubBefore`: the file server refuses one sandbox's tokens issued before a moment; a
missing disk has none. -/
def endSubBefore (call : Json) : Prog Json := do
  let response ← callDisk (Twin.self call) "POST" "/revoke" jsonHeaders
    (some (.str (stringifyIn [("sub", Twin.callArg call 0), ("before", Twin.callArg call 1)])))
  if status response != 404 then settledEffect response "end a sandbox's old tokens"
  let _ ← Prog.effect "response.body?.cancel"
  return undef

/-- `FileSystemDisk.forward`: one call with the admin bearer after any given header, its body streamed and its
refusal left to the caller. The 502 that sends a plain disk's keys again is left out, as in `callDisk`. -/
def forward (call : Json) : Prog Json := do
  let self := Twin.self call
  let init := Twin.callArg call 2
  let server := Twin.field self "#server"
  let given := match field init "headers" with
    | .obj kvs => if isUndef (field init "headers") then [] else kvs.toList.filter (!·.1.startsWith "$")
    | _ => []
  let body := field init "body"
  let route ← Prog.effect "knownFields" [Twin.callArg call 0, Twin.callArg call 1]
  let url := .str s!"{str (field server "url")}/v1/disks/{str (Twin.field self "id")}{str route}"
  let sent := [("method", Twin.callArg call 0),
    ("headers", Json.mkObj (given ++ [("Authorization", .str s!"Bearer {str (field server "bearer")}")]))]
  let response ← if truthy body then
      Prog.effect "reachStreaming" [url, Json.mkObj (sent ++ [("body", body)])]
    else do
      let wait ← Prog.effect "waitFor" [Twin.callArg call 0, Twin.callArg call 1]
      if same wait (.str "save") then Prog.effect "reach" [url, Json.mkObj sent, wait]
      else Prog.effect "fetch" [url, Json.mkObj sent]
  if status response == 502 && !noReattach self then
    return ← Prog.unsupported "a 502 that hands a plain disk its keys again"
  return response

/-- `FileSystemDisk.setSaves`: changes when the disk answers a save; a missing disk has nothing to change. -/
def setSaves (call : Json) : Prog Json := do
  let ack ← Prog.effect "ackOf" [Twin.callArg call 0]
  let response ← callDisk (Twin.self call) "PATCH" "" jsonHeaders
    (some (.str (stringifyIn [("ack", ack)])))
  if status response == 404 then
    let _ ← Prog.effect "response.body?.cancel"
    return undef
  settledEffect response "change when saves count"
  return undef

/-- `ROUTE`'s disk id: 1 to 64 of `a-z`, `0-9` and `-`. -/
private def diskId (text : String) : Bool :=
  0 < text.length && text.length ≤ 64 &&
    text.all fun c => ('a' ≤ c && c ≤ 'z') || c.isDigit || c == '-'

/-- `MAX_BODY_BYTES`: the file server's own cap on one call's body. -/
def maxBodyBytes : Nat := 64 * 1024 * 1024

/-- `METHODS`: what each pass-through route takes. -/
def passMethods : String → Option (List String)
  | "file" => some ["GET", "HEAD", "PUT", "POST", "PATCH", "DELETE"]
  | "files" => some ["GET"]
  | "rename" => some ["POST"]
  | _ => none

/-- `FILE_MODES`: the two modes `FileSystemDisk.write` and `chmod` send. -/
def fileModes : List String := ["438", "511"]

/-- `PASSED_HEADERS`, in the order they are copied. -/
def passedHeaders : List String :=
  ["accept-ranges", "content-length", "content-range", "content-type", "retry-after", "x-file-system-version"]

/-- A URL split into its path and its query, without the leading `?`. -/
private def splitUrl (url : String) : String × String :=
  let afterScheme := match url.splitOn "://" with
    | [_, rest] => rest
    | _ => url
  let pathAndQuery := String.ofList (afterScheme.toList.dropWhile (· != '/'))
  match pathAndQuery.splitOn "?" with
  | path :: rest => (path, "?".intercalate rest)
  | [] => ("/", "")

/-- `searchParams.get(name)`: the first such pair, `+` read as a space. -/
private def queryParam (query name : String) : Option (Option String) :=
  match (query.splitOn "&").find? (fun pair => (pair.splitOn "=").headD "" == name) with
  | none => some none
  | some pair =>
    let raw := "=".intercalate ((pair.splitOn "=").drop 1)
    (Access.Js.decodeURIComponent (raw.map fun c => if c == '+' then ' ' else c)).map some

/-- `URLSearchParams.toString()`: form encoding, a space as `+`. -/
private def formEncode (text : String) : String :=
  String.join <| (String.toUTF8 text).toList.map fun byte =>
    let c := Char.ofNat byte.toNat
    if byte.toNat < 128 && (c.isAlphanum || "*-._".toList.contains c) then c.toString
    else if c == ' ' then "+"
    else "%" ++ Access.Js.upperHexByte byte.toNat

/-- `FORWARDED_FIELDS`: the query fields that a passed on call takes. -/
def forwardedFields : String → List String
  | "GET /file" | "HEAD /file" => ["path"]
  | "PUT /file" => ["path", "mode", "uid", "gid", "if_version"]
  | "POST /file" => ["path", "append", "create", "mode", "uid", "gid", "if_version"]
  | "PATCH /file" => ["path", "mode", "if_version"]
  | "DELETE /file" => ["path", "recursive", "if_version"]
  | "GET /files" => ["path", "recursive", "limit", "cursor"]
  | "POST /rename" => ["if_version"]
  | _ => []

/-- `knownFields`: the route with only the query fields that the call takes. -/
def knownFields (call : Json) : Prog Json := do
  let parts := (str (Twin.callArg call 1)).splitOn "?"
  let path := parts.headD ""
  let known := forwardedFields s!"{str (Twin.callArg call 0)} {path}"
  let mut kept : List String := []
  for pair in ((parts.drop 1).headD "").splitOn "&" do
    let name := (pair.splitOn "=").headD ""
    if known.contains name then
      let some value := queryParam pair name | Prog.unsupported "a field URLSearchParams decodes leniently"
      kept := kept ++ [s!"{name}={formEncode (value.getD "")}"]
  return .str (if kept.isEmpty then path else s!"{path}?{"&".intercalate kept}")

/-- `mintedClaims`: a files token signed with the secret now, or the previous one while it rotates. -/
def mintedClaims (call : Json) : Prog Json := do
  for name in ["FILE_SYSTEM_TOKEN_SECRET", "FILE_SYSTEM_TOKEN_SECRET_PREVIOUS"] do
    let secret ← Prog.effect "optionalEnv" [.str name]
    if truthy secret then
      let claims ← Prog.effect "verifyFileSystemToken" [secret, Twin.callArg call 0]
      if truthy claims then return claims
  return .null

/-- `BODY_TOO_LARGE`, what a body cut off by `byteCap` rejects its fetch with. -/
def bodyTooLarge : String := "A file write takes up to 64 MiB per call"

/-- `isRevoked`: whether a disk refuses these claims: they are older than all it takes, or than all it takes
of their session, or that session ended. -/
def isRevoked (call : Json) : Prog Json := do
  let claims := Twin.callArg call 0
  let revoked := Twin.callArg call 1
  let time (value : Json) : Int := value.getInt?.toOption.getD 0
  let some issued := (field claims "iat_ms").getInt?.toOption
    | Prog.unsupported "a token time that is not an integer"
  let session := if isUndef (field claims "sub") then "" else str (field claims "sub")
  return .bool (issued < time (field revoked "before") ||
    issued < time (field (field revoked "sub_before") session) ||
    (items (field revoked "subs")).any (same · (.str session)))

/-- `handleFileSystemFilesRequest`: a worker's file call reaches the file server only with a live files token for
that disk whose account is active, and a write only with a write token. -/
def handleFileSystemFilesRequest (call : Json) : Prog Json := do
  let request := field (Twin.callArg call 0) "$request"
  let method := str (field request "method")
  let (pathname, query) := splitUrl (str (field request "url"))
  let route := match pathname.splitOn "/" with
    | ["", "v1", "file-system", "v1", "disks", disk, leaf] =>
      if diskId disk then (passMethods leaf).map (disk, leaf, ·) else none
    | _ => none
  let some (disk, leaf, methods) := route
    | Prog.effect "errorResponse" [toJson (404 : Nat), .str "Not found"]
  if !methods.contains method then
    return ← Prog.effect "methodNotAllowed" [toJson methods]
  let headers := items (field request "headers")
  let headerValue (name : String) : Option String := headers.findSome? fun pair =>
    match items pair with
    | [.str key, .str value] => if key.toLower == name then some value else none
    | _ => none
  let bearer := (headerValue "authorization").map fun value =>
    if value.startsWith "Bearer " then String.ofList (value.toList.drop 7) else value
  let token := bearer.getD ""
  let claims ← if !token.isEmpty then Prog.effect "mintedClaims" [.str token]
    else pure .null
  let reads := method == "GET" || method == "HEAD"
  if !same (field claims "disk") (.str disk) || !same (field claims "aud") (.str "files") ||
      (!reads && !same (field claims "write") (.bool true)) then
    return ← Prog.effect "errorResponse" [toJson (401 : Nat), .str "missing or wrong disk token"]
  let account := field claims "account"
  let active ← if truthy account then Prog.effect "accountActive" [account] else pure (.bool false)
  if !truthy active then
    return ← Prog.effect "errorResponse" [toJson (401 : Nat), .str "the token's account is not active"]
  let revoked ← Prog.effect "diskRevocation" [.str disk]
  let refused ← if revoked == .null then pure (.bool true)
    else Prog.effect "isRevoked" [claims, revoked]
  if truthy refused then
    return ← Prog.effect "errorResponse" [toJson (401 : Nat), .str "the disk token was revoked"]
  if ((headerValue "content-length").bind String.toNat?).any (· > maxBodyBytes) then
    return ← Prog.effect "errorResponse"
      [toJson (413 : Nat), .str bodyTooLarge]
  let some path := queryParam query "path" | Prog.unsupported "a path URLSearchParams decodes leniently"
  let some mode := queryParam query "mode" | Prog.unsupported "a mode URLSearchParams decodes leniently"
  let some append := queryParam query "append" | Prog.unsupported "a flag URLSearchParams decodes leniently"
  let some create := queryParam query "create" | Prog.unsupported "a flag URLSearchParams decodes leniently"
  let some recursive := queryParam query "recursive"
    | Prog.unsupported "a flag URLSearchParams decodes leniently"
  let some limit := queryParam query "limit" | Prog.unsupported "a limit URLSearchParams decodes leniently"
  let some cursor := queryParam query "cursor"
    | Prog.unsupported "a cursor URLSearchParams decodes leniently"
  let some ifVersion := queryParam query "if_version"
    | Prog.unsupported "a version URLSearchParams decodes leniently"
  let flag (name : String) (value : Option String) : List String :=
    if value == some "1" then [s!"{name}=1"] else []
  let pairs := (match path with | some p => [s!"path={formEncode p}"] | none => []) ++
    (match mode with | some m => if fileModes.contains m then [s!"mode={formEncode m}"] else [] | none => []) ++
    (match ifVersion with | some v => [s!"if_version={formEncode v}"] | none => []) ++
    flag "append" append ++ flag "create" create ++ flag "recursive" recursive ++
    (match limit with | some v => [s!"limit={formEncode v}"] | none => []) ++
    (match cursor with | some v => [s!"cursor={formEncode v}"] | none => [])
  if method == "HEAD" then return ← Prog.unsupported "a HEAD answer's body"
  let _ ← Prog.effect "usedDisk" [.str disk]
  let passed := ((headerValue "range").map (fun v => [("Range", Json.str v)])).getD [] ++
    ((headerValue "content-type").map (fun v => [("Content-Type", Json.str v)])).getD []
  let capped ← if method == "PUT" || method == "POST" then do
      let cap ← Prog.effect "byteCap" [toJson maxBodyBytes]
      some <$> Prog.effect "request.body.pipeThrough" [cap]
    else pure none
  let body := match capped with
    | some stream => [("body", stream)]
    | none => []
  let upstream ← match ← Prog.attempt "usedDisk(disk) .forward"
      [.str method, .str s!"/{leaf}?{"&".intercalate pairs}",
       Json.mkObj ([("headers", Json.mkObj passed)] ++ body)] with
    | .ok response => pure response
    | .threw error _ =>
      if str (field (field error "$error") "message") == bodyTooLarge then
        Prog.effect "errorResponse" [toJson (413 : Nat), .str bodyTooLarge]
      else if str (field (field error "$error") "$class") == "ClientError" then
        return ← Prog.effect "errorResponse"
          [toJson (503 : Nat), field (field (field (field error "$error") "fields") "data") "message",
           Json.mkObj [], Json.mkObj [("Retry-After", .str "5")]]
      else Prog.fail error
    | .pending => Prog.unsupported "a fetch the recording never saw settle"
  let copied := passedHeaders.filterMap fun name =>
    (header upstream name).map fun value => Json.arr #[.str name, .str value]
  return Json.mkObj [("$response", Json.mkObj
    [("status", toJson (status upstream)), ("headers", .arr copied.toArray),
     ("body", Json.mkObj [("$opaque", .str "ReadableStream"), ("$fields", Json.mkObj [])])])]

/-- This file's twins. -/
def twins : List Spec.Twin :=
  [Twin.traced (model "encode") encodeTwin,
   Twin.traced (model "workspaceDiskIds") workspaceDiskIds,
   Twin.traced (model "fileSystemServer") fileSystemServer,
   Twin.traced (model "fileSystemDiskId") fileSystemDiskId,
   Twin.traced (model "fileSystemDisk") fileSystemDisk,
   Twin.traced (model "reach") reach,
   Twin.traced (model "settled") settled,
   Twin.traced (model "FileSystemDisk.destroy") destroy,
   Twin.traced (model "codeOf") codeOf,
   Twin.traced (model "isOvertaken") isOvertaken,
   Twin.traced (model "FileSystemDisk.tokensFrom") tokensFrom,
   Twin.traced (model "FileSystemDisk.revocation") revocation,
   Twin.traced (model "FileSystemDisk.entries") entries,
   Twin.traced (model "FileSystemDisk.mark") mark,
   Twin.traced (model "FileSystemDisk.inTrash") inTrash,
   Twin.traced (model "FileSystemDisk.list") list,
   Twin.traced (model "listedFile") listedFile,
   Twin.traced (model "FileSystemDisk.open") openFile,
   Twin.traced (model "FileSystemDisk.read") read,
   Twin.traced (model "FileSystemDisk.readVersioned") readVersioned,
   Twin.traced (model "FileSystemDisk.unlink") unlink,
   Twin.traced (model "FileSystemDisk.remove") remove,
   Twin.traced (model "FileSystemDisk.append") append,
   Twin.traced (model "FileSystemDisk.chmod") chmod,
   Twin.traced (model "workspaceDiskBase") workspaceDiskBase,
   Twin.traced (model "orphanWorkspaceDisks") orphanWorkspaceDisks,
   Twin.traced (model "FileSystemDisk.size") size,
   Twin.traced (model "FileSystemDisk.write") write,
   Twin.traced (model "FileSystemDisk.create") create,
   Twin.traced (model "FileSystemDisk.make") makeDisk,
   Twin.traced (model "FileSystemDisk.refuseUnreadImport") refuseUnreadImport,
   Twin.traced (model "listFileSystemDisks") listFileSystemDisks,
   Twin.traced (model "destroyFileSystemWorkspace") destroyFileSystemWorkspace,
   Twin.traced (model "undeleteFileSystemWorkspace") undeleteFileSystemWorkspace,
   Twin.traced (model "FileSystemDisk.plainKeys") plainKeys,
   Twin.traced (model "plainCredentials") plainCredentials,
   Twin.traced (model "plainLocation") plainLocation,
   Twin.traced (model "FileSystemDisk.attachPlain") attachPlain,
   Twin.traced (model "FileSystemDisk.revoke") revoke,
   Twin.traced (model "FileSystemDisk.endSubBefore") endSubBefore,
   Twin.traced (model "FileSystemDisk.forward") forward,
   Twin.traced (model "knownFields") knownFields,
   Twin.traced (model "FileSystemDisk.revokeSub") revokeSub,
   Twin.traced (model "FileSystemDisk.setSaves") setSaves,
   Twin.traced (model "ackOf") ackOf,
   Twin.traced (model "waitFor") waitFor,
   Twin.traced (model "whatNext") whatNext,
   Twin.traced (model "assertNoOldFiles") assertNoOldFiles,
   Twin.traced (model "FileSystemDisk.openImport") openImport,
   Twin.traced (model "hidesPrivate") hidesPrivate,
   Twin.traced (model "isolatedFolder") isolatedFolder,
   Twin.traced (model "isolatedFolders") isolatedFolders,
   Twin.traced "apps/core/src/file-system-files.ts#mintedClaims" mintedClaims,
   Twin.traced "apps/core/src/file-system-files.ts#isRevoked" isRevoked,
   Twin.traced "apps/core/src/file-system-files.ts#handleFileSystemFilesRequest" handleFileSystemFilesRequest]

end Spec.Sandbox.FileSystem
