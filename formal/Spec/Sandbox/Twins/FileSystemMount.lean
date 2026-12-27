import Spec.Twin
import Spec.Access.Twins.Crypto
import Spec.Sandbox.Twins.Wave11

/-!
Twins of `apps/core/src/harness/sandbox/file-system-mount.ts` and `file-system-session.ts`: where a sandbox dials
the file server, the `file-system session` commands core sends, the disk tokens core signs and checks, and the disk
handle core reads through.
-/

namespace Spec.Sandbox.FileSystemMount

open Lean Spec

private def source (name : String) : String := "apps/core/src/harness/sandbox/file-system-mount.ts#" ++ name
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

/-- `TOKEN_TTL_SECONDS`. -/
def tokenTtlSeconds : Nat := 24 * 60 * 60

/-- `TLS_SCHEME`. -/
def tlsScheme : String := "tls://"

/-- `KEYS_REFRESH_MARGIN_MS` and `KEYS_SWEEP_MS`. -/
def keysRefreshMarginMs : Int := 15 * 60 * 1000
def keysSweepMs : Nat := 60 * 1000

/-- `text.replace(pattern, "")` with a string pattern: the first occurrence only. -/
private def replaceFirst (text pattern : String) : String :=
  match text.splitOn pattern with
  | first :: rest@(_ :: _) => first ++ pattern.intercalate rest
  | _ => text

/-- The host and port `new URL("tcp://" + address)` reads from a plain `host:port` or `[ip6]:port`.
Anything else (a path, credentials, a bad port) is left to the URL parser, which the twin does not
model. -/
def hostAndPort (address : String) : Option (String × Nat) :=
  let hostChar (c : Char) : Bool := c.isAlphanum || c == '.' || c == '-' || c == '_'
  let port (text : String) : Option Nat :=
    if text.isEmpty then some 0
    else if text.all Char.isDigit then text.toNat?.bind fun n => if n ≤ 65535 then some n else none
    else none
  if address.startsWith "[" then
    match address.splitOn "]" with
    | [inner, rest] =>
      let host := String.ofList (inner.toList.drop 1)
      if !host.all (fun c => c.isDigit || "abcdefABCDEF:.".toList.contains c) then none
      else if rest.isEmpty then some (host, 0)
      else if rest.startsWith ":" then (port (String.ofList (rest.toList.drop 1))).map (host, ·)
      else none
    | _ => none
  else
    match address.splitOn ":" with
    | [host] => if !host.isEmpty && host.all hostChar then some (host, 0) else none
    | [host, digits] =>
      if !host.isEmpty && host.all hostChar then (port digits).map (host, ·) else none
    | _ => none

/-- `fileSystemMountHost`: the address with any `tls://` dropped, its host unbracketed. -/
def fileSystemMountHost (_call : Json) : Prog Json := do
  let address ← Prog.effect "optionalEnv" [.str "FILE_SYSTEM_MOUNT_ADDRESS"]
  if !truthy address then
    return ← Prog.throwError "Error" "This deployment cannot mount workspaces: set FILE_SYSTEM_MOUNT_ADDRESS"
  let some (host, port) := hostAndPort (replaceFirst (str address) tlsScheme)
    | Prog.unsupported "an address the URL parser would read differently"
  let family ← Prog.effect "isIP" [.str host]
  return Json.mkObj [("host", .str host), ("port", toJson port), ("ip", .bool (!same family (toJson (0 : Nat))))]

/-- `fileSystemMountCidrs`: an IP host as itself, a name as every address it resolves to, IPv4 only. -/
def fileSystemMountCidrs (_call : Json) : Prog Json := do
  let mount ← Prog.effect "fileSystemMountHost"
  let host := field mount "host"
  let addresses ← if same (field mount "ip") (.bool true) then do
      let family ← Prog.effect "isIP" [host]
      pure [Json.mkObj [("address", host), ("family", family)]]
    else items <$> Prog.effect "lookup" [host, Json.mkObj [("all", .bool true)]]
  let cidrs := (addresses.filter fun entry => same (field entry "family") (toJson (4 : Nat))).map
    fun entry => Json.str s!"{str (field entry "address")}/32"
  if cidrs.isEmpty then
    Prog.throwError "Error" s!"Daytona needs an IPv4 address for the workspace file server, and {str host} has none"
  else return toJson cidrs

/-- `WRITES_LOST_EXIT`: how a session command ends once no retry can save the writes. -/
def writesLostExit : Nat := 3

private def sessionSource (name : String) : String :=
  "apps/core/src/harness/sandbox/file-system-session.ts#" ++ name

/-- `inWorkspace`: the code runs through `file-system session exec`, or as it is without a mount point. -/
def inWorkspace (call : Json) : Prog Json := do
  let path := Twin.callArg call 0
  if !truthy path then return Twin.callArg call 1
  let quoted ← Prog.effect "shellQuote" [Twin.callArg call 1]
  return .str s!"exec file-system session exec {str path} -- bash -c {str quoted}"

/-- `workspacePoint`: the workspace a sandbox was made for, whatever its key looks like. -/
def workspacePoint (call : Json) : Prog Json := do
  let root := Twin.callArg call 0
  let request := Twin.callArg call 1
  if isUndef root then return undef
  let key ← Prog.effect "requestNamespace" [request]
  Prog.effect "shellQuote" [.str s!"{str root}/{str key}"]

/-- `withOwed`: a result with what its workspace is still owed from a deleted sandbox. -/
def withOwed (call : Json) : Prog Json := do
  let workspace := Twin.callArg call 0
  let result := Twin.callArg call 1
  let owed := (items (field (Twin.moduleValue call "owed") "$map")).find? fun pair =>
    same (Twin.arg pair 0) workspace
  let lost := (owed.map (Twin.arg · 1)).getD undef
  if !truthy workspace || !truthy lost then return result
  let own := field result "notice"
  let part (name : String) (fallback : Json) : Json := if truthy own then field own name else fallback
  let text := (str lost ++ "\n" ++ str (part "text" (.str ""))).trimAscii.toString
  return result.setObjVal! "notice" (Json.mkObj [("mount", part "mount" (.str "")),
    ("id", part "id" (toJson (0 : Nat))), ("workspace", workspace), ("text", .str text)])

/-- `sessionText`: each mount's error and its loss, one a line. -/
def sessionText (call : Json) : Prog Json :=
  return .str ("\n".intercalate ((items (Twin.callArg call 0)).flatMap fun mount =>
    ([field mount "error", field (field mount "notice") "text"].filter truthy).map fun text =>
      s!"{str (field mount "mount")}: {str text}"))

/-- `SAVE_WAIT_SECONDS`: what a `flush` or `down` may take for each mount. -/
def saveWaitSeconds : Nat := 90

/-- `flushSessions` and `clearSessions` differ in the command they send. -/
def flushSessions (call : Json) : Prog Json :=
  Prog.effect "sessionEnd" [Twin.callArg call 0, .str "flush"]

/-- `endSessions`: a MicroVM ends its mounts itself, as it runs one command at a time. -/
def endSessions (call : Json) : Prog Json := do
  let sessions := Twin.callArg call 0
  if !truthy (field sessions "end") then
    return ← Prog.effect "sessionEnd" [sessions, .str "down --stop-users 10"]
  let ended ← Prog.effect "session" [field sessions "end", .str "", toJson saveWaitSeconds]
  let text ← Prog.effect "sessionText" [field ended "mounts"]
  return Json.mkObj [("exitCode", field ended "exitCode"), ("output", text)]

/-- `clearSessions`: anything but a clean end stops the capture, a loss too. -/
def clearSessions (call : Json) : Prog Json := do
  let ended ← Prog.effect "sessionEnd" [Twin.callArg call 0, .str "down --clear"]
  if same (field ended "exitCode") (toJson (0 : Nat)) then return undef
  Prog.fail (← Prog.effect "new ClientError"
    [.str s!"Nothing was captured: {str (field ended "output")}", .str "conflict"])

/-- `nothingWithoutFileSystem`: an image without file-system has no mounts, unless one left its folder at a depth
core mounts at. -/
def nothingWithoutFileSystem (call : Json) : Prog Json := do
  let folders ← ["", "/*", "/*/*", "/*/*/*"].mapM fun depth => do
    let root ← Prog.effect "shellQuote" [Twin.callArg call 0]
    pure s!"{str root}{depth}/.*.file-system"
  return .str ("if ! command -v file-system >/dev/null; then for d in " ++ " ".intercalate folders ++
    "; do [ -e \"$d\" ] && break; done; [ -e \"$d\" ] || { echo '{\"mounts\":[]}'; exit 0; }; fi; ")

/-- `sessionEnd`: a command over every mount under the root. -/
def sessionEnd (call : Json) : Prog Json := do
  let sessions := Twin.callArg call 0
  let unlessNothing ← Prog.effect "nothingWithoutFileSystem" [field sessions "root"]
  let root ← Prog.effect "shellQuote" [field sessions "root"]
  let ended ← Prog.effect "session" [field sessions "shell",
    .str s!"{str unlessNothing}exec file-system session {str (Twin.callArg call 1)} --timeout {saveWaitSeconds} --json --all {str root}",
    toJson saveWaitSeconds]
  let text ← Prog.effect "sessionText" [field ended "mounts"]
  return Json.mkObj [("exitCode", field ended "exitCode"), ("output", text)]

/-- `fileSystemHostCidr`: the file server host alone, as its family writes it. -/
def fileSystemHostCidr (call : Json) : Prog Json := do
  let host := field (Twin.callArg call 0) "host"
  let family ← Prog.effect "isIP" [host]
  return .str s!"{str host}/{if same family (toJson (6 : Nat)) then 128 else 32}"

/-- `JSON.stringify` of a token's claims by name, the file server's own order, when the twin can spell
it: each optional claim only when set, and `iat` the whole seconds of `iat_ms`. -/
private def claimsJson (claims : Json) : Option String :=
  let optional (key : String) : Option (List String) :=
    match field claims key with
    | .str "" => some []
    | .str _ => some [s!"\"{key}\":{(field claims key).compress}"]
    | value => if isUndef value then some [] else none
  let whole (value : Json) : Option Int :=
    match value with
    | .num n => if n.exponent == 0 then some n.mantissa else none
    | _ => none
  match field claims "aud", field claims "disk", whole (field claims "exp"),
      whole (field claims "iat_ms"), field claims "write", ["sub", "account"].mapM optional with
  | .str _, .str _, some exp, some iat, .bool write, some more =>
    let named := more.flatten ++
      [s!"\"aud\":{(field claims "aud").compress}", s!"\"disk\":{(field claims "disk").compress}",
       s!"\"exp\":{exp}", s!"\"iat\":{iat / 1000}", s!"\"iat_ms\":{iat}", s!"\"write\":{write}"]
    some ("{" ++ ",".intercalate (named.mergeSort (· ≤ ·)) ++ "}")
  | _, _, _, _, _, _ => none

private def hmacDigest (secret body : String) (encoding : List Json) : Prog Json := do
  let _ ← Prog.effect "createHmac" [.str "sha256", .str secret]
  let _ ← Prog.effect "createHmac(\"sha256\", secret).update" [.str body]
  Prog.effect "createHmac(\"sha256\", secret).update(body).digest" encoding

/-- `mintFileSystemToken`: `v2.<kid>.<claims>.<HMAC-SHA256 of "v2.<kid>.<claims>">`, base64url. -/
def mintFileSystemToken (call : Json) : Prog Json := do
  let secret := str (Twin.callArg call 0)
  let prefix_ ← Prog.effect "tokenPrefix" [.str secret]
  let some json := claimsJson (Twin.callArg call 1)
    | Prog.unsupported "claims JSON.stringify would spell differently"
  let body := str prefix_ ++ Access.Crypto.base64UrlEncode (Access.Crypto.utf8 json)
  let digest ← hmacDigest secret body [.str "base64url"]
  return .str s!"{body}.{str digest}"

/-- The recorder's `$bytes`: standard base64 with padding. -/
private def bytesJson (bytes : List UInt8) : Json :=
  let url := Access.Crypto.base64UrlEncode bytes
  let std := String.map (fun c => if c == '-' then '+' else if c == '_' then '/' else c) url
  Json.mkObj [("$bytes", .str (std ++ String.ofList (List.replicate ((4 - std.length % 4) % 4) '=')))]

private def lastDot (text : String) : Option Nat :=
  let chars := text.toList
  (List.range chars.length).reverse.find? fun i => chars[i]! == '.'

/-- `verifyFileSystemToken`: the claims of a token this secret signed and that has not expired. -/
def verifyFileSystemToken (call : Json) : Prog Json := do
  let secret := str (Twin.callArg call 0)
  let token := str (Twin.callArg call 1)
  let prefix_ := str (← Prog.effect "tokenPrefix" [.str secret])
  let chars := token.toList
  let dot := lastDot token
  let body := String.ofList (match dot with
    | some at_ => chars.take at_
    | none => chars.take (chars.length - 1))
  let signature := Access.Crypto.base64Decode (String.ofList (match dot with
    | some at_ => chars.drop (at_ + 1)
    | none => chars))
  let expected ← hmacDigest secret body []
  let expectedBytes := Access.Crypto.base64Decode (str (field expected "$bytes"))
  if dot.isNone || !body.startsWith prefix_ || signature.length != expectedBytes.length then
    return .null
  if !truthy (← Prog.effect "timingSafeEqual" [bytesJson signature, expected]) then return .null
  let claims ← Prog.effect "parseClaims" [.str (String.ofList (body.toList.drop prefix_.length))]
  if claims == .null then return .null
  let now ← Prog.effect "Date.now"
  match field claims "exp", now with
  | .num exp, .num ms =>
    if exp.exponent != 0 || ms.exponent != 0 then return ← Prog.unsupported "a fractional expiry"
    return if exp.mantissa * 1000 > ms.mantissa then claims else .null
  | _, _ => Prog.unsupported "an expiry that is not a number"

/-- `tokenPrefix`: `v2.<kid>.`, the kid the first 16 hex of SHA-256 over `file-system-kid:` and the secret. -/
def tokenPrefix (call : Json) : Prog Json := do
  let _ ← Prog.effect "createHash" [.str "sha256"]
  let _ ← Prog.effect "createHash(\"sha256\") .update" [.str "file-system-kid:"]
  let _ ← Prog.effect "createHash(\"sha256\") .update(\"file-system-kid:\") .update" [Twin.callArg call 0]
  let digest ← Prog.effect "createHash(\"sha256\") .update(\"file-system-kid:\") .update(secret) .digest"
    [.str "hex"]
  return .str s!"v2.{String.ofList ((str digest).toList.take 16)}."

/-- `parseClaims`: a JSON object with a numeric `exp` and `iat_ms`, or null for anything else. -/
def parseClaims (call : Json) : Prog Json := do
  let decoded := Access.Crypto.base64Decode (str (Twin.callArg call 0))
  let some text := String.fromUTF8? (ByteArray.mk decoded.toArray)
    | Prog.unsupported "claims that are not UTF-8"
  return match Json.parse text with
    | .ok claims@(.obj _) => match field claims "exp", field claims "iat_ms" with
      | .num _, .num _ => claims
      | _, _ => .null
    | _ => .null

/-- `tokenIssueTime`: readies the disk (a managed one is made, idempotently, every time) and answers now,
or the first time the disk takes when that is later. -/
def tokenIssueTime (call : Json) : Prog Json := do
  let own := truthy (field (Twin.callArg call 0) "bucket")
  let from_ ← Prog.effect (if own then "disk.tokensFrom" else "disk.create")
  match (← Prog.effect "Date.now").getInt?, from_.getInt? with
  | .ok now, .ok first => return toJson (max now first)
  | _, _ => Prog.unsupported "a time that is not an integer"

/-- `fileSystemDiskToken`: signs a writable token for the ready disk alone. -/
def fileSystemDiskToken (call : Json) : Prog Json := do
  let storage := Twin.callArg call 0
  let ns := Twin.callArg call 1
  let secret ← Prog.effect "optionalEnv" [.str "FILE_SYSTEM_TOKEN_SECRET"]
  if !truthy secret then
    return ← Prog.throwError "Error" "This deployment cannot hand out workspaces: set FILE_SYSTEM_TOKEN_SECRET"
  let disk ← Prog.effect "workspaceDisk" [storage, ns, Twin.callArg call 4]
  let id := Twin.field disk "id"
  let issuedAt ← Prog.effect "tokenIssueTime" [storage, disk]
  let some ms := issuedAt.getInt?.toOption | Prog.unsupported "a clock that is not an integer"
  let some ttl := (Twin.callArg call 2).getInt?.toOption | Prog.unsupported "a fractional token life"
  let grant := match Twin.callArg call 3 with
    | .obj fields => fields.toArray.toList.map fun ⟨key, value⟩ => (key, value)
    | _ => []
  let token ← Prog.effect "mintFileSystemToken"
    [secret, Json.mkObj ([("disk", id), ("iat_ms", issuedAt), ("exp", toJson (ms / 1000 + ttl)),
      ("write", .bool true)] ++ grant)]
  return Json.mkObj [("disk", id), ("token", token)]

/-- `fileSystemMountTarget`: where a sandbox mounts the namespace's disk, and a token for it. -/
def fileSystemMountTarget (call : Json) : Prog Json := do
  let given := field (Twin.callArg call 4) "address"
  let address ← if isUndef given then Prog.effect "optionalEnv" [.str "FILE_SYSTEM_MOUNT_ADDRESS"] else pure given
  if !truthy address then
    return ← Prog.throwError "Error"
      "This deployment cannot mount workspaces: set FILE_SYSTEM_MOUNT_ADDRESS and FILE_SYSTEM_TOKEN_SECRET"
  let minted ← Prog.effect "fileSystemDiskToken"
    [Twin.callArg call 0, Twin.callArg call 1, toJson tokenTtlSeconds,
     Json.mkObj ([("aud", .str "mount")] ++
       (if truthy (Twin.callArg call 3) then [("sub", Twin.callArg call 3)] else [])),
     Twin.callArg call 2]
  let tls := (str address).startsWith tlsScheme
  let server := if tls then String.ofList ((str address).toList.drop tlsScheme.length) else str address
  return Json.mkObj [("server", .str server), ("tls", .bool tls), ("disk", field minted "disk"),
    ("token", field minted "token")]

/-- A recorded promise's settled value as `(await p.catch(() => null)) ?? 0` reads it, in
milliseconds: a rejection or a disk found gone reads as 0. -/
private def keysExpireAt (entry : Json) : Option Int :=
  match Twin.resolved (field entry "keysExpireAt") with
  | .num n => if n.exponent == 0 then some n.mantissa else none
  | .null => some 0
  | value =>
    if same value (Json.mkObj [("$number", .str "Infinity")]) then some (10 ^ 18)
    else if !isUndef (field value "$rejected") then some 0
    else none

private def mapEntries (map : Json) : List (Json × Json) :=
  (items (field map "$map")).filterMap fun pair =>
    match items pair with
    | [key, value] => some (key, value)
    | _ => none

/-- `Map.set`: a known key keeps its place. -/
private def mapSet (map : Json) (key value : Json) : Json :=
  let entries := mapEntries map
  let next := if entries.any (same ·.1 key) then
      entries.map fun (k, v) => if same k key then (k, value) else (k, v)
    else entries ++ [(key, value)]
  Json.mkObj [("$map", .arr (next.map fun (k, v) => Json.arr #[k, v]).toArray)]

private def promiseOf (value : Json) : Json :=
  Json.mkObj [("$opaque", .str "Promise"), ("$fields", Json.mkObj [("$resolved", value)])]

/-- `workspaceDisk`: refuses a retired `disk` row; a managed disk as it is; a plain disk with keys to its bucket, kept fresh
for every mount by a sweep the first plain disk starts. -/
def workspaceDisk (call : Json) : Prog Json := do
  let storage := Twin.callArg call 0
  let ns := Twin.callArg call 1
  let attribution := Twin.callArg call 2
  if same (field storage "provider") (.str "disk") then
    return ← Prog.fail (← Prog.effect "new ClientError"
      [.str s!"config.storage.provider {Wavesandbox4a.retiredDiskStorage}"])
  if !truthy (field storage "bucket") then
    let owner := field storage "owner"
    let saves ← if truthy owner then do
        let apply ← Prog.effect "applySaves" [owner]
        let asked := field storage "saves"
        pure [("saves", Json.mkObj ((if isUndef asked then [] else [("asked", asked)]) ++ [("apply", apply)]))]
      else pure []
    return ← Prog.effect "fileSystemDisk" [ns, undef, Json.mkObj ([("limits", Json.mkObj [("$fn", .str "limits")])] ++
      saves)]
  let disk ← Prog.effect "fileSystemDisk" [ns, Json.mkObj [("$fn", .str "")]]
  let id := Twin.field disk "id"
  let key ← Prog.effect "plainDiskKey" [id, storage]
  let plainDisks := Twin.moduleValue call "plainDisks"
  let known := (mapEntries plainDisks).find? (same ·.1 key) |>.map (·.2)
  let fresh ← match known with
    | none => pure false
    | some entry => do
      let some expiresAt := keysExpireAt entry | Prog.unsupported "keys that never settled"
      let now ← Prog.effect "Date.now"
      let some ms := now.getInt?.toOption | Prog.unsupported "a clock that is not an integer"
      pure (expiresAt - ms > keysRefreshMarginMs)
  let sweeping := truthy (Twin.moduleValue call "keysSweep")
  let attach : String × List Json := ("attachKeys", [disk, storage, ns, attribution, .bool true])
  let sweep : List (String × List Json) :=
    if sweeping then [] else [("setInterval", [Json.mkObj [("$fn", .str "refreshPlainDisks")], toJson keysSweepMs])]
  let (keys, usedAt) ← match fresh, known with
    | true, some entry => do
      let now ← Prog.effect "Date.now"
      for (fn, args) in sweep do
        let _ ← Prog.effect fn args
      pure (Outcome.ok (Twin.resolved (field entry "keysExpireAt")), now)
    | _, _ => do
      match ← Prog.all (attach :: ("Date.now", []) :: sweep) with
      | keys :: .ok now :: _ => pure (keys, now)
      | _ => Prog.unsupported "a clock that never settled"
  if !sweeping then Prog.spawn "keysSweep.unref"
  let settledKeys ← match keys with
    | .ok value => pure value
    | .threw error _ => pure (Json.mkObj [("$rejected", error)])
    | .pending => Prog.unsupported "keys that never settled"
  let entry := match fresh, known with
    | true, some old => Json.mkObj ((match old with | .obj kvs => kvs.toList | _ => []).map fun (k, v) =>
        if k == "usedAt" then (k, usedAt) else if k == "storage" then (k, storage) else (k, v))
    | _, _ => Json.mkObj ([("disk", disk), ("storage", storage), ("namespace", ns)] ++
        (if truthy attribution then [("attribution", attribution)] else []) ++
        [("keysExpireAt", promiseOf settledKeys), ("usedAt", usedAt)])
  Prog.setState "module.plainDisks" (mapSet plainDisks key entry)
  if !sweeping then
    Prog.setState "module.keysSweep" (Json.mkObj [("$opaque", .str "Timeout"), ("$fields", Json.mkObj [])])
  match keys with
  | .threw error _ => Prog.fail error
  | _ => return disk

/-- `applySaves`: what asks the config plane to look at when a disk's saves count. -/
def applySaves (_call : Json) : Prog Json :=
  return Json.mkObj [("$fn", .str "")]

/-- What `applySaves` hands out: waited for when the caller says so, else a failure is only logged. -/
def applySavesOf (call : Json) : Prog Json := do
  let owner := Twin.moduleValue call "owner"
  let ask : List Json := [Json.mkObj [("$convexFunction", .str "aws/workspaceFiles:applySaves")],
     Json.mkObj [("accountId", field owner "accountId"), ("workspaceId", field owner "workspaceId"),
       ("disk", Twin.callArg call 0)]]
  if truthy (Twin.callArg call 1) then
    let _ ← Prog.effect "adminAction" ask
  else Prog.spawn "adminAction" ask
  return undef

/-- `plainDiskKey`: a plain disk's id and the store its keys are for. -/
def plainDiskKey (call : Json) : Prog Json := do
  let identity ← Prog.effect "workspaceStoreIdentity" [Twin.callArg call 1]
  return .str s!"{str (Twin.callArg call 0)} {str identity}"

/-- `STATIC_KEYS_REREAD_MS`: static keys are read again this often. -/
def staticKeysRereadMs : Nat := 60 * 60 * 1000

/-- `attachKeys`: an AWS role's keys are assumed, any other own bucket's are minted or read by Convex,
a public bucket has none; the plain disk takes them. Answers when they expire, for static ones when
they are due to be read again, for none never, and null when `create` is off and the disk is gone. -/
def attachKeys (call : Json) : Prog Json := do
  let storage := Twin.callArg call 1
  let attribution := Twin.callArg call 3
  let read ← Prog.effect "workspaceReadContext" [storage, Twin.callArg call 2]
  let entries := match read with | .obj kvs => kvs.toList | _ => []
  let context := Json.mkObj (entries.filter (·.1 != "attribution") ++
    (if truthy attribution then [("attribution", attribution)] else
      (entries.filter (·.1 == "attribution"))))
  let identity ← Prog.effect "resolveS3MountIdentity" [context]
  let prefix_ := field identity "prefix"
  let auth ← Prog.effect "workspaceStorageOwnAuth" [storage]
  let owner := field storage "owner"
  let authType := field auth "type"
  let keys ← if authType == .str "assumeRole" then do
      let minted := field (← Prog.effect "resolveS3Mount" [context]) "credentials"
      if !truthy minted then
        return ← Prog.throwError "Error" "an own-bucket workspace resolved no keys"
      let expiration := field minted "AWS_CREDENTIAL_EXPIRATION"
      pure (Json.mkObj ([("accessKeyId", field minted "AWS_ACCESS_KEY_ID"),
        ("secretAccessKey", field minted "AWS_SECRET_ACCESS_KEY"),
        ("sessionToken", field minted "AWS_SESSION_TOKEN")].filter (!isUndef ·.2) ++
        (if truthy expiration then [("expiration", expiration)] else [])))
    else if truthy auth && authType != .str "anonymous" then do
      if !truthy owner then
        return ← Prog.throwError "Error" "own-bucket workspace storage has no owner"
      let _ ← Prog.effect "getStorage"
      Prog.effect "getStorage().workspaceConfigs.mintBucketCredentials"
        [field owner "accountId", field owner "workspaceId", prefix_]
    else pure undef
  let store ← Prog.effect "ownBucketStore" [storage, prefix_, keys]
  let label ← Prog.effect "isolatedFolder" [Twin.callArg call 2]
  let attached ← Prog.effect "disk.attachPlain" [store, Twin.callArg call 4, label]
  if !truthy attached then return .null
  if !truthy keys then return Json.mkObj [("$number", .str "Infinity")]
  let expiration := field keys "expiration"
  if !truthy expiration then
    let some now := (← Prog.effect "Date.now").getInt?.toOption
      | Prog.unsupported "a clock that is not an integer"
    return toJson (now + staticKeysRereadMs + keysRefreshMarginMs)
  match Wave11.isoMillis (str expiration) with
  | some ms => return toJson ms
  | none => Prog.unsupported "an expiry Date.parse would read differently"

/-- `revokeSandboxTokens`: ends the tokens a sandbox was given on its workspace's disk. Convex
tries again what the file server did not answer, a failure of that is logged, and a key that names no workspace
has nothing to revoke. -/
def revokeSandboxTokens (call : Json) : Prog Json := do
  let ns := Twin.callArg call 0
  if !truthy ns then return undef
  Prog.catchFail
    (do
      let disk ← Prog.effect "fileSystemDisk" [ns]
      let base ← Prog.effect "workspaceDiskBase" [Twin.field disk "id"]
      if !truthy base then return undef
      Prog.catchFail (do
          let _ ← Prog.effect "disk.revokeSub" [Twin.callArg call 1]
          return undef)
        fun _ => do
          let _ ← Prog.effect "adminMutation"
            [Json.mkObj [("$convexFunction", .str "sandbox/machineMounts:revokeLater")],
             Json.mkObj [("sub", Twin.callArg call 1), ("namespace", ns)]]
          return undef)
    fun error => do
      let _ ← Prog.effect "toErrorMessage" [error]
      return undef

/-- `POD_CLOCK_SLACK_MS`. -/
def podClockSlackMs : Int := 250

/-- `endSandboxTokens`: the tokens a sandbox has now are refused, and it is answered once a new one is
past that cut. A failure is the caller's, and a key that names no workspace has nothing to end. -/
def endSandboxTokens (call : Json) : Prog Json := do
  let disk ← Prog.effect "fileSystemDisk" [Twin.callArg call 0]
  if !truthy (← Prog.effect "workspaceDiskBase" [Twin.field disk "id"]) then return undef
  let some now := (← Prog.effect "Date.now").getInt?.toOption
    | Prog.unsupported "a clock that is not an integer"
  let some issued := (← Prog.effect "disk.tokensFrom").getInt?.toOption
    | Prog.unsupported "a token time that is not an integer"
  let cut := max now issued + podClockSlackMs
  let _ ← Prog.effect "disk.endSubBefore" [Twin.callArg call 1, toJson cut]
  let _ ← Prog.effect "delay" [toJson (cut - now)]
  return undef

/-- `usedDisk`: the plain disk of that id this pod used last, which can send its keys again, or one that
only has the id. -/
def usedDisk (call : Json) : Prog Json := do
  let id := Twin.callArg call 0
  let used := ((mapEntries (Twin.moduleValue call "plainDisks")).map (·.2)).filter fun entry =>
    same (Twin.field (field entry "disk") "id") id
  let at_ (entry : Json) : Int := (field entry "usedAt").getInt?.toOption.getD 0
  let last := used.foldl (init := none) fun best entry => match best with
    | some known => if at_ known < at_ entry then some entry else best
    | none => some entry
  match last with
  | some entry => return field entry "disk"
  | none => Prog.effect "new FileSystemDisk" [← Prog.effect "fileSystemServer", id]

/-- `mountCanShip`: a mount can still save while its disk is there and does not refuse its session. A
key that names no workspace says nothing about the disk. -/
def mountCanShip (call : Json) : Prog Json := do
  let disk ← Prog.effect "fileSystemDisk" [Twin.callArg call 0]
  let base ← Prog.effect "workspaceDiskBase" [Twin.field disk "id"]
  if !truthy base then return .bool true
  let revocation ← Prog.effect "disk.revocation"
  if revocation == .null then return .bool false
  return .bool (!(items (field revocation "subs")).any (same · (Twin.callArg call 1)))

private def drainSource (name : String) : String :=
  "apps/core/src/harness/sandbox/release-drain.ts#" ++ name

/-- `UNSAVED_GIVE_UP_MS`: a sandbox that cannot save its writes for this long is deleted. -/
def unsavedGiveUpMs : Int := 60 * 60 * 1000

/-- `markSandboxUnsaved`: when a release first kept this machine, now when Convex cannot say. -/
def markSandboxUnsaved (call : Json) : Prog Json :=
  Prog.catchFail
    (Prog.effect "runtime.mutate" [.str "markSandboxUnsaved",
      Json.mkObj [("provider", Twin.callArg call 0), ("reservationKey", Twin.callArg call 1),
        ("externalId", Twin.callArg call 2)]])
    fun _ => Prog.effect "Date.now"

/-- `endOpened`: a sandbox with nothing to end counts as saved, and one that failed says so itself. -/
def endOpened (call : Json) : Prog Json := do
  let opened := Twin.callArg call 0
  if !truthy opened then return Json.mkObj [("exitCode", toJson (0 : Nat)), ("output", .str "")]
  if isUndef (field opened "shell") then return opened
  Prog.effect "endSessions" [opened]

/-- `hadWorkspace`: whether a release knows of a mount. -/
def hadWorkspace (call : Json) : Prog Json :=
  let mounts := Twin.callArg call 0
  return .bool (!isUndef (field mounts "mountRoot") || !isUndef (field mounts "mountSub"))

/-- `drain`: what a sandbox's mounts hold ships before its delete. A failed drain stops
the delete while the disk and the session live, for an hour; after that, or once nothing can ship or the
writes are already lost, it
goes on and an audit event says the writes are lost. A sandbox without a workspace that does not answer has
nothing to wait for. -/
def drainBeforeDelete (call : Json) : Prog Json := do
  let request := Twin.callArg call 0
  let key := Twin.callArg call 1
  let provider := Twin.callArg call 2
  let externalId := Twin.callArg call 3
  let (reason, lost) ← match ← Prog.attempt "end" with
    | .ok value =>
      if same (field value "exitCode") (toJson (0 : Nat)) then return undef
      pure (field value "output", same (field value "exitCode") (toJson writesLostExit))
    | .threw error _ => do
      let reason ← Prog.effect "toErrorMessage" [error]
      if !truthy (← Prog.effect "hadWorkspace" [request]) then return undef
      pure (reason, false)
    | .pending => Prog.unsupported "a drain that never settled"
  let orElse (value fallback : Json) : Json :=
    if isUndef value || value == .null then fallback else value
  let since := field request "unsavedSince"
  -- Without a known mount the key says nothing about a disk.
  let knowsMount := !isUndef (field request "mountRoot")
  let disk ← if knowsMount then pure (orElse (← Prog.effect "requestNamespace" [request]) key) else pure undef
  let asked := (if knowsMount then [("mountCanShip", [disk,
      orElse (field request "mountSub") externalId])] else []) ++
    (if isUndef since then [("markSandboxUnsaved", [provider, key, externalId])] else [])
  let (canShip, since) ← match knowsMount, ← Prog.all asked with
    | true, [ship] => pure (ship, since)
    | true, [ship, .ok marked] => pure (ship, marked)
    | false, [] => pure (.ok (.bool true), since)
    | false, [.ok marked] => pure (.ok (.bool true), marked)
    | _, _ => Prog.unsupported "a first failure that was not read"
  let canShip ← match canShip with
    | .ok value => pure (truthy value)
    | .threw _ _ => pure true
    | .pending => Prog.unsupported "a disk that never answered"
  let within ← if !lost && canShip then do
      let some now := (← Prog.effect "Date.now").getInt?.toOption
        | Prog.unsupported "a clock that is not an integer"
      pure (decide (now - (since.getInt?.toOption.getD 0) < unsavedGiveUpMs))
    else pure false
  let kept ← if within then Prog.effect "new WorkspaceUnsavedError" [reason, since] else pure undef
  let accountId := orElse (field request "accountId") (if within then undef else Twin.callArg call 4)
  if truthy accountId then
    let why := if lost then "they were gone before the release, or lay outside the workspace and are deleted with the sandbox"
      else if canShip then "they were not saved within an hour"
      else "the workspace's disk or the sandbox's access to it is gone"
    let message := if within then field (field kept "$error") "message"
      else .str s!"Deleted with workspace writes that were not saved, which are lost ({why}): {str reason}"
    let _ ← Prog.effect "recordSandboxAuditEvent" [Json.mkObj
      [("accountId", accountId), ("reservationKey", key), ("provider", provider),
       ("action", .str "terminate"), ("result", .str "error"),
       ("actor", Json.mkObj [("source", .str "service")]), ("errorMessage", message)]]
  if within then Prog.fail kept
  let _ ← Prog.effect "oweNotice" [orElse (← Prog.effect "requestNamespace" [request]) key,
    .str s!"its sandbox was deleted before everything was saved, and files moved aside are deleted with it: {str reason}"]
  return undef

/-- `releaseTarget`: the machine a release names or the reservation's, and what is known of its mounts:
the row only speaks for the machine it names. -/
def releaseTarget (call : Json) : Prog Json := do
  let request := Twin.callArg call 2
  let row ← Prog.effect "getSandboxReservationRecord" [Twin.callArg call 0, Twin.callArg call 1]
  let orElse (value fallback : Json) : Json :=
    if isUndef value || value == .null then fallback else value
  let externalId := orElse (field request "expectedExternalId") (field row "externalId")
  if !truthy externalId then return .null
  let known (name : String) : Json := orElse (field request name)
    (if same (field row "externalId") externalId then field row name else undef)
  return Json.mkObj ([("externalId", externalId), ("mountRoot", known "mountRoot"),
    ("mountSub", known "mountSub")].filter (!isUndef ·.2))

/-- `LEGACY_NAMESPACE`: a workspace's own namespace, or an isolated one's. -/
def legacyNamespace (name : String) : Bool :=
  let hashed (part : String) : Bool := part.startsWith "fs-" && part.length == 43 &&
    (part.drop 3).toString.toList.all fun c => c.isDigit || ('a' ≤ c && c ≤ 'f')
  let folder (alias hash : String) : Bool :=
    alias != "" && alias != "." && alias != ".." && hashed hash
  match name.splitOn "/" with
  | [base] => hashed base
  | [base, one, hash] => hashed base && folder one hash
  | [base, one, hash, two, last] => hashed base && folder one hash && folder two last
  | _ => false

private def deleteOldObjects (store : Json) : Prog Json := do
  let keys ← Prog.effect "platformBucketKeys" [field store "prefix"]
  let kept (name : String) : List (String × Json) :=
    if truthy (field store name) then [(name, field store name)] else []
  Prog.effect "deleteS3Prefix" [field store "bucket", field store "prefix",
    Json.mkObj ([("credentials", keys)] ++ kept "region" ++ kept "endpoint")]

/-- One try, then one more after each of these pauses. The last failure is thrown. -/
private def deleteWithTries (store : Json) : List Nat → Prog Json
  | [] => deleteOldObjects store
  | delay :: rest => do
    try deleteOldObjects store
    catch _ =>
      let _ ← Prog.effect "Bun.sleep" [toJson delay]
      deleteWithTries store rest

/-- `deleteLegacyFiles`: the old objects under one namespace, and under nothing else. Without the old
bucket's setting it refuses while there may be any. -/
def deleteLegacyFiles (call : Json) : Prog Json := do
  let _ ← Prog.effect "assertNoOldFiles"
  if !truthy (← Prog.effect "optionalEnv" [.str "LEGACY_WORKSPACE_BUCKET"]) then
    return toJson (0 : Nat)
  let ns := Twin.callArg call 0
  if !legacyNamespace (str ns) then
    return ← Prog.throwError "Error" s!"not a workspace namespace: {ns.compress}"
  let store ← Prog.effect "legacyStore" [ns]
  deleteWithTries store [1000, 5000]

/-- This file's twins. -/
def twins : List Spec.Twin :=
  [Twin.traced (source "fileSystemMountHost") fileSystemMountHost,
   Twin.traced (source "fileSystemMountCidrs") fileSystemMountCidrs,
   Twin.traced (sessionSource "inWorkspace") inWorkspace,
   Twin.traced (sessionSource "workspacePoint") workspacePoint,
   Twin.traced (sessionSource "sessionText") sessionText,
   Twin.traced (sessionSource "flushSessions") flushSessions,
   Twin.traced (sessionSource "endSessions") endSessions,
   Twin.traced (sessionSource "clearSessions") clearSessions,
   Twin.traced (sessionSource "captureSandbox") Wavesandbox4a.captureSandbox,
   Twin.traced (sessionSource "nothingWithoutFileSystem") nothingWithoutFileSystem,
   Twin.traced (sessionSource "sessionEnd") sessionEnd,
   Twin.traced (source "fileSystemHostCidr") fileSystemHostCidr,
   Twin.traced (source "mintFileSystemToken") mintFileSystemToken,
   Twin.traced (source "verifyFileSystemToken") verifyFileSystemToken,
   Twin.traced (source "parseClaims") parseClaims,
   Twin.traced (source "tokenPrefix") tokenPrefix,
   Twin.traced (source "fileSystemDiskToken") fileSystemDiskToken,
   Twin.traced (source "tokenIssueTime") tokenIssueTime,
   Twin.traced (source "fileSystemMountTarget") fileSystemMountTarget,
   Twin.traced (source "workspaceDisk") workspaceDisk,
   Twin.traced (source "applySaves") applySaves,
   Twin.traced (source "applySaves/return") applySavesOf,
   Twin.traced (source "plainDiskKey") plainDiskKey,
   Twin.traced (source "attachKeys") attachKeys,
   Twin.traced (source "revokeSandboxTokens") revokeSandboxTokens,
   Twin.traced (source "endSandboxTokens") endSandboxTokens,
   Twin.traced (source "usedDisk") usedDisk,
   Twin.traced (source "mountCanShip") mountCanShip,
   Twin.traced (sessionSource "withOwed") withOwed,
   Twin.traced (drainSource "releaseTarget") releaseTarget,
   Twin.traced (drainSource "endOpened") endOpened,
   Twin.traced (drainSource "hadWorkspace") hadWorkspace,
   Twin.traced (drainSource "markSandboxUnsaved") markSandboxUnsaved,
   Twin.traced (drainSource "drain") drainBeforeDelete,
   Twin.traced "apps/core/src/shared/legacy-import.ts#deleteLegacyFiles" deleteLegacyFiles]

end Spec.Sandbox.FileSystemMount
