import Spec.Twin
import Spec.Access.Twins.Crypto
import Spec.Sandbox.Twins.Wave11

/-!
Twins of `apps/core/src/harness/sandbox/byeol-mount.ts`: where a sandbox dials Byeol, the shell
that mounts a disk, the disk tokens core signs and checks, and the disk handle core reads through.
-/

namespace Spec.Sandbox.ByeolMount

open Lean Spec

private def source (name : String) : String := "apps/core/src/harness/sandbox/byeol-mount.ts#" ++ name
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

/-- `TOKEN_TTL_SECONDS` and `MOUNT_WAIT_TENTHS`. -/
def tokenTtlSeconds : Nat := 24 * 60 * 60
def mountWaitTenths : Nat := 150
/-- `DRAIN_STEP_SECONDS` and `SWAP_STEP_SECONDS`. -/
def drainStepSeconds : Nat := 30
def swapStepSeconds : Nat := 5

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

/-- `byeolMountHost`: the address with any `tls://` dropped, its host unbracketed. -/
def byeolMountHost (_call : Json) : Prog Json := do
  let address ← Prog.effect "optionalEnv" [.str "BYEOL_MOUNT_ADDRESS"]
  if !truthy address then
    return ← Prog.throwError "Error" "This deployment cannot mount workspaces: set BYEOL_MOUNT_ADDRESS"
  let some (host, port) := hostAndPort (replaceFirst (str address) tlsScheme)
    | Prog.unsupported "an address the URL parser would read differently"
  let family ← Prog.effect "isIP" [.str host]
  return Json.mkObj [("host", .str host), ("port", toJson port), ("ip", .bool (!same family (toJson (0 : Nat))))]

/-- `byeolMountCidrs`: an IP host as itself, a name as every address it resolves to. -/
def byeolMountCidrs (_call : Json) : Prog Json := do
  let mount ← Prog.effect "byeolMountHost"
  let host := field mount "host"
  let addresses ← if same (field mount "ip") (.bool true) then do
      let family ← Prog.effect "isIP" [host]
      pure [Json.mkObj [("address", host), ("family", family)]]
    else items <$> Prog.effect "lookup" [host, Json.mkObj [("all", .bool true)]]
  return toJson (addresses.map fun entry =>
    Json.str s!"{str (field entry "address")}/{if same (field entry "family") (toJson (6 : Nat)) then 128 else 32}")

/-- `WRITES_LOST_EXIT`: how a drain ends once no retry can save the writes. -/
def writesLostExit : Nat := 3

/-- `REMOUNTED`, how stderr starts when a workspace's mount was replaced. -/
def remounted : String := "The workspace was mounted again before this command"

/-- `flushFunctions`: shell functions over `$m`. `flush` ships what the mount holds; it answers 1 when
a retry may still save it and `writesLostExit` when the mount was cut off with unsent writes or its
process was killed. -/
def flushFunctionsText (stepSeconds : Nat) : String :=
  let within := s!"timeout -k 1 {stepSeconds}"
  "\n".intercalate
    [r#"live() { [ -n "$1" ] && grep -qa byeol "/proc/$1/cmdline" 2>/dev/null; }"#,
     r#"lost() { timeout -k 1 5 byeol status "$m" 2>/dev/null | grep -q '"lost": true'; }"#,
     r#"dead() { [ -e "$m.killed" ] || LC_ALL=C timeout -k 1 5 stat -f "$m" 2>&1 | grep -q 'not connected'; }"#,
     "gone() {",
     r#"if lost; then why="was cut off from its disk, and what was not saved by then is lost"; return "# ++ toString writesLostExit ++ "; fi",
     r#"if dead; then why="had its mount killed, so its last writes may be lost"; return "# ++ toString writesLostExit ++ "; fi",
     "}",
     "flush() {",
     "gone || return $?",
     r#"mountpoint -q "$m" || return 0"#,
     within ++ r#" sync -f "$m" && "# ++ within ++ r#" sync "$m" && return 0"#,
     "gone || return $?",
     r#"why="could not be saved to its disk"; return 1"#,
     "}"]

/-- `flushFunctions`. -/
def flushFunctions (call : Json) : Prog Json :=
  match (Twin.callArg call 0).getNat?.toOption with
  | some seconds => return .str (flushFunctionsText seconds)
  | none => Prog.unsupported "a step that is not whole seconds"

/-- `byeolMountScript`: the shell that writes the mount's token file before it touches the mount, runs
`drain` on a mount of another `sub` than `owner` (quoted), one that was cut off and one whose process
is gone, says what those lost, mounts the disk at `mountPath` unless a live mount is there, and leaves
the shell standing in it with the token unset. -/
def mountScript (mountPath server : String) (tls : Bool) (owner functions drain : String) : String :=
  "\n".intercalate
    ["m=" ++ mountPath,
     r#"mkdir -p "$(dirname "$m")" || exit 1"#,
     "(",
     r#"exec 9>"$m.lock" && flock 9"#,
     r#"put() { rm -f "$m.token.new" && (umask 077 && printf '%s\n' "$BYEOL_TOKEN" >"$m.token.new") && mv -f "$m.token.new" "$m.token" && printf '%s\n' "# ++
       owner ++ r#" >"$m.token-sub"; }"#,
     r#"same=0; [ "$(cat "$m.token-sub" 2>/dev/null)" = "# ++ owner ++ " ] && same=1",
     "[ $same = 0 ] || put || exit 1",
     functions,
     r#"up=0; pid=$(cat "$m.pid" 2>/dev/null)"#,
     r#"mountpoint -q "$m" && live "$pid" && up=1"#,
     r#"if if [ $up = 1 ]; then [ $same = 0 ] || lost; else ! live "$pid"; fi; then"#,
     "said=$( ( " ++ drain ++ " ) 2>&1 ); saved=$?",
     r#"if [ $up = 1 ] && [ $saved = 1 ]; then kill -9 "$pid" 2>/dev/null; fusermount3 -uz "$m" 2>/dev/null; rm -f "$m.pid"; echo "$said" >&2; exit 1; fi"#,
     "[ $saved != " ++ toString writesLostExit ++ " ] || echo \"" ++ remounted ++
       r#" ($(echo "$said" | tail -n 1)): what an earlier command wrote just before that may be lost." >&2"#,
     "up=0",
     "fi",
     "[ $same = 1 ] || put || exit 1",
     "if [ $up = 0 ]; then",
     r#"command -v byeol >/dev/null 2>&1 || { echo "this sandbox has no byeol binary on its PATH, so it cannot mount the workspace: install byeol and fusermount3" >&2; exit 127; }"#,
     r#"fusermount3 -uz "$m" 2>/dev/null"#,
     r#"live "$pid" || rm -rf "$m.cache""#,
     r#"mkdir -p "$m" && rm -f "$m.pid""#,
     r#"setsid sh -c 'echo $$ > "$1.pid"; unset BYEOL_TOKEN; exec byeol mount --server "$2" $3 --no-writeback-cache --token-file "$1.token" --cache-dir "$1.cache" "$1"' sh "$m" "# ++
       server ++ " " ++ (if tls then "--tls" else "''") ++ r#" </dev/null >"$m.log" 2>&1 9>&- &"#,
     "n=0",
     r#"until mountpoint -q "$m"; do"#,
     r#"pid=$(cat "$m.pid" 2>/dev/null)"#,
     r#"if { [ -n "$pid" ] && ! live "$pid"; } || [ $n -ge "# ++ toString mountWaitTenths ++
       r#" ]; then live "$pid" || rm -f "$m.pid"; echo "byeol mount failed: $(tail -n 3 "$m.log")" >&2; exit 1; fi"#,
     "sleep 0.1; n=$((n + 1))",
     "done",
     "fi",
     ") || exit $?",
     "unset BYEOL_TOKEN",
     r#"cd "$m" || exit 1"#]

/-- `byeolDrainScript`: flush the mount at `mountPath`, then stop its process and wait for it. It fails
when a flush fails or the process outlives `stepSeconds`, and ends with `writesLostExit` when the writes
are gone. -/
def drainScript (mountPath : String) (stepSeconds : Nat) (functions : String) : String :=
  let lost := toString writesLostExit
  "\n".intercalate
    ["m=" ++ mountPath,
     functions,
     r#"pid=$(cat "$m.pid" 2>/dev/null)"#,
     "flush; saved=$?",
     r#"[ $saved != 1 ] || { echo "the workspace at $m $why" >&2; exit 1; }"#,
     r#"if live "$pid"; then"#,
     r#"[ $saved = 0 ] && kill -TERM "$pid" || kill -KILL "$pid""#,
     "n=0",
     r#"while live "$pid"; do"#,
     "if [ $n -ge " ++ toString (stepSeconds * 10) ++ r#" ]; then echo "the workspace mount at $m did not stop in time" >&2; exit 1; fi"#,
     "sleep 0.1; n=$((n + 1))",
     "done",
     r#"elif [ -n "$pid" ] && [ $saved = 0 ] && ! grep -q 'byeol: unmounted' "$m.log" 2>/dev/null && grep -q 'lost, retrying' "$m.log" 2>/dev/null; then"#,
     "saved=" ++ lost ++ r#"; why="lost its connection before the sandbox restarted, so its last writes may be lost""#,
     "fi",
     r#"[ $saved = 0 ] || fusermount3 -uz "$m" 2>/dev/null"#,
     r#"rm -f "$m.pid" "$m.killed""#,
     r#"if [ -n "$pid" ] && [ $saved = 0 ] && line=$(grep -E 'NOT SHIPPED|lease was lost' "$m.log" 2>/dev/null); then"#,
     "saved=" ++ lost ++ r#"; why="stopped with changes that were not saved: $(echo "$line" | tail -n 1)""#,
     "fi",
     r#"[ $saved = 0 ] || { echo "the workspace at $m $why" >&2; exit $saved; }"#]

/-- `byeolDrainScript`. -/
def byeolDrainScript (call : Json) : Prog Json := do
  let seconds := (Twin.callArg call 1).getNat?.toOption.getD drainStepSeconds
  let functions ← Prog.effect "flushFunctions" [toJson seconds]
  return .str (drainScript (str (Twin.callArg call 0)) seconds (str functions))

/-- `eachMountScript`: `script` in a subshell for every `fuse.byeol` mount, `$p` its path, and with a
`root` for every mount whose state files are under it. It ends with `writesLostExit` only when no mount
ended any other way but 0. -/
def eachMountScript (call : Json) : Prog Json := do
  let root := Twin.callArg call 1
  let known ← if truthy root then do
      pure s!"; timeout 5 find {str (← Prog.effect "shellQuote" [root])} -xdev -maxdepth 6 -name '*.token-sub' 2>/dev/null | sed 's/\\.token-sub$//'"
    else pure ""
  let lost := toString writesLostExit
  return .str ("\n".intercalate
    ["rc=0",
     r#"for p in $({ awk '$3 == "fuse.byeol" { print $2 }' /proc/mounts 2>/dev/null"# ++ known ++ "; } | sort -u); do",
     s!"( {str (Twin.callArg call 0)} ); c=$?",
     s!"case $c$rc in 0*) ;; {lost}0 | {lost}{lost}) rc={lost} ;; *) rc=1 ;; esac",
     "done",
     "exit $rc"])

/-- `byeolFlushAllScript`: ship what every mount holds and leave it mounted. -/
def byeolFlushAllScript (_call : Json) : Prog Json := do
  let functions ← Prog.effect "flushFunctions" [toJson drainStepSeconds]
  Prog.effect "eachMountScript" [.str ("\n".intercalate ["m=$p", str functions, "flush; saved=$?",
    r#"[ $saved = 0 ] || { echo "the workspace at $m $why" >&2; exit $saved; }"#])]

/-- `byeolDrainAllScript`: `byeolDrainScript` for every mount, those known under `root` too. -/
def byeolDrainAllScript (call : Json) : Prog Json := do
  let drain ← Prog.effect "byeolDrainScript" [.str "\"$p\""]
  Prog.effect "eachMountScript" [drain, Twin.callArg call 0]

/-- `byeolUnmountAllScript`: drains every mount and deletes its token, cache and log, so a copy of the
disk holds none. Fails while a process uses a mount. -/
def byeolUnmountAllScript (call : Json) : Prog Json := do
  let drain ← Prog.effect "byeolDrainScript" [.str "\"$p\""]
  Prog.effect "eachMountScript" [.str ("\n".intercalate
    [s!"exec 9>\"$p.lock\" && flock -w {drainStepSeconds} 9 || exit 1",
     r#"if find /proc/[0-9]*/cwd /proc/[0-9]*/fd -maxdepth 1 \( -lname "$p" -o -lname "$p/*" \) 2>/dev/null | grep -q .; then echo "a running command, job or terminal still uses the workspace at $p: stop it first" >&2; exit 1; fi"#,
     s!"( {str drain} ) || exit $?",
     r#"rm -rf "$p.token" "$p.token.new" "$p.token-sub" "$p.cache" "$p.log" && { [ ! -e "$p" ] || rmdir "$p"; } || { echo "the workspace at $p could not be cleared from the disk: it is still mounted, or files were written there while it was not" >&2; exit 1; }"#]),
    Twin.callArg call 0]

/-- `withoutMounts`: runs the capture and lets waiting commands go on however it ends. -/
def withoutMounts (_call : Json) : Prog Json := do
  let outcome ← Prog.attempt "capture"
  Prog.spawn "resolve"
  match outcome with
  | .ok value => return value
  | .threw error _ => Prog.fail error
  | .pending => Prog.unsupported "a capture that never settled"

/-- `byeolMountPointScript`: unmounts a dead mount, noting it in `$m.killed`, and makes the mount point
the sandbox user's own. A live mount is left alone. -/
def byeolMountPointScript (call : Json) : Prog Json := do
  let path := Twin.callArg call 0
  let m := str (← Prog.effect "shellQuote" [path])
  let parent := str (← Prog.effect "shellQuote" [← Prog.effect "posix.dirname" [path]])
  return .str (s!"mountpoint -q {m} || \{ fusermount3 -uz {m} 2>/dev/null && touch {m}.killed; " ++
    s!"sudo mkdir -p {parent} {m} && sudo chown \"$(id -u)\":\"$(id -g)\" {parent} {m}; }")

/-- `byeolHostCidr`: the Byeol host alone, as its family writes it. -/
def byeolHostCidr (call : Json) : Prog Json := do
  let host := field (Twin.callArg call 0) "host"
  let family ← Prog.effect "isIP" [host]
  return .str s!"{str host}/{if same family (toJson (6 : Nat)) then 128 else 32}"

/-- `afterRemount`: the command, after an `echo` of what its mount script said was lost. -/
def afterRemount (call : Json) : Prog Json := do
  let code := Twin.callArg call 1
  let notice ← Prog.effect "remountNotice" [Twin.callArg call 0]
  if !truthy notice then return code
  let quoted ← Prog.effect "shellQuote" [.str (str notice).trimAsciiEnd.toString]
  return .str s!"echo {str quoted} >&2\n{str code}"

/-- `remountNotice`: the lines of a stderr that say the mount was replaced. -/
def remountNotice (call : Json) : Prog Json :=
  return .str ("".intercalate (((str (Twin.callArg call 0)).splitOn "\n").filterMap fun line =>
    if line.startsWith remounted then some (line ++ "\n") else none))

/-- `byeolMountScript`. -/
def byeolMountScript (call : Json) : Prog Json := do
  let address := str (Twin.callArg call 1)
  let tls := address.startsWith tlsScheme
  let server ← Prog.effect "shellQuote"
    [.str (if tls then String.ofList (address.toList.drop tlsScheme.length) else address)]
  let owner ← Prog.effect "shellQuote" [.str (str (Twin.callArg call 2))]
  let functions ← Prog.effect "flushFunctions" [toJson swapStepSeconds]
  let drain ← Prog.effect "byeolDrainScript" [.str "\"$m\"", toJson swapStepSeconds]
  return .str (mountScript (str (Twin.callArg call 0)) (str server) tls (str owner) (str functions) (str drain))

/-- `JSON.stringify({ aud, disk, exp, iat, write, sub?, account? })` of a token's claims, Byeol's
own order, when the twin can spell it: each optional claim only when set. -/
private def claimsJson (claims : Json) : Option String :=
  let optional (key : String) : Option String :=
    match field claims key with
    | .str "" => some ""
    | .str _ => some s!",\"{key}\":{(field claims key).compress}"
    | value => if isUndef value then some "" else none
  let whole (value : Json) : Option Int :=
    match value with
    | .num n => if n.exponent == 0 then some n.mantissa else none
    | _ => none
  match field claims "aud", field claims "disk", whole (field claims "exp"),
      whole (field claims "iat"), field claims "write", optional "sub", optional "account" with
  | .str _, .str _, some exp, some iat, .bool write, some sub, some account =>
    some s!"\{\"aud\":{(field claims "aud").compress},\"disk\":{(field claims "disk").compress},\"exp\":{exp},\"iat\":{iat},\"write\":{write}{sub}{account}}"
  | _, _, _, _, _, _, _ => none

private def hmacDigest (secret body : String) (encoding : List Json) : Prog Json := do
  let _ ← Prog.effect "createHmac" [.str "sha256", .str secret]
  let _ ← Prog.effect "createHmac(\"sha256\", secret).update" [.str body]
  Prog.effect "createHmac(\"sha256\", secret).update(body).digest" encoding

/-- `mintByeolToken`: `v2.<kid>.<claims>.<HMAC-SHA256 of "v2.<kid>.<claims>">`, base64url. -/
def mintByeolToken (call : Json) : Prog Json := do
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

/-- `verifyByeolToken`: the claims of a token this secret signed and that has not expired. -/
def verifyByeolToken (call : Json) : Prog Json := do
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

/-- `tokenPrefix`: `v2.<kid>.`, the kid the first 16 hex of SHA-256 over `byeol-kid:` and the secret. -/
def tokenPrefix (call : Json) : Prog Json := do
  let _ ← Prog.effect "createHash" [.str "sha256"]
  let _ ← Prog.effect "createHash(\"sha256\") .update" [.str "byeol-kid:"]
  let _ ← Prog.effect "createHash(\"sha256\") .update(\"byeol-kid:\") .update" [Twin.callArg call 0]
  let digest ← Prog.effect "createHash(\"sha256\") .update(\"byeol-kid:\") .update(secret) .digest"
    [.str "hex"]
  return .str s!"v2.{String.ofList ((str digest).toList.take 16)}."

/-- `parseClaims`: a JSON object with a numeric `exp`, or null for anything else. -/
def parseClaims (call : Json) : Prog Json := do
  let decoded := Access.Crypto.base64Decode (str (Twin.callArg call 0))
  let some text := String.fromUTF8? (ByteArray.mk decoded.toArray)
    | Prog.unsupported "claims that are not UTF-8"
  return match Json.parse text with
    | .ok claims@(.obj _) => match field claims "exp" with
      | .num _ => claims
      | _ => .null
    | _ => .null

/-- `byeolDiskToken`: readies the disk (a managed one is made, idempotently, every time) and signs a
writable token for it alone. -/
def byeolDiskToken (call : Json) : Prog Json := do
  let storage := Twin.callArg call 0
  let ns := Twin.callArg call 1
  let secret ← Prog.effect "optionalEnv" [.str "BYEOL_TOKEN_SECRET"]
  if !truthy secret then
    return ← Prog.throwError "Error" "This deployment cannot hand out workspaces: set BYEOL_TOKEN_SECRET"
  let disk ← Prog.effect "workspaceDisk" [storage, ns, Twin.callArg call 4]
  let id := Twin.field disk "id"
  if !truthy (field storage "bucket") then
    let _ ← Prog.effect "disk.create"
  let now ← Prog.effect "Date.now"
  let some ms := now.getInt?.toOption | Prog.unsupported "a clock that is not an integer"
  let some ttl := (Twin.callArg call 2).getInt?.toOption | Prog.unsupported "a fractional token life"
  let grant := match Twin.callArg call 3 with
    | .obj fields => fields.toArray.toList.map fun ⟨key, value⟩ => (key, value)
    | _ => []
  let token ← Prog.effect "mintByeolToken"
    [secret, Json.mkObj ([("disk", id), ("iat", toJson (ms / 1000)), ("exp", toJson (ms / 1000 + ttl)),
      ("write", .bool true)] ++ grant)]
  return Json.mkObj [("disk", id), ("token", token)]

/-- `byeolMount`: a token for the namespace's disk, and the script that mounts it at `mountPath`. -/
def byeolMount (call : Json) : Prog Json := do
  let address ← Prog.effect "optionalEnv" [.str "BYEOL_MOUNT_ADDRESS"]
  let secret ← Prog.effect "optionalEnv" [.str "BYEOL_TOKEN_SECRET"]
  if !truthy address || !truthy secret then
    return ← Prog.throwError "Error"
      "This deployment cannot mount workspaces: set BYEOL_MOUNT_ADDRESS and BYEOL_TOKEN_SECRET"
  let minted ← Prog.effect "byeolDiskToken"
    [Twin.callArg call 0, Twin.callArg call 1, toJson tokenTtlSeconds,
     Json.mkObj ([("aud", .str "mount")] ++
       (if truthy (Twin.callArg call 4) then [("sub", Twin.callArg call 4)] else [])),
     Twin.callArg call 3]
  let path ← Prog.effect "mountPath" [field minted "disk"]
  let script ← Prog.effect "byeolMountScript" [path, address, Twin.callArg call 4]
  let drain ← Prog.effect "byeolDrainScript" [path]
  return Json.mkObj [("env", Json.mkObj [("BYEOL_TOKEN", field minted "token")]), ("script", script),
    ("path", path), ("drain", drain)]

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

/-- `workspaceDisk`: a managed disk as it is; a plain disk with keys to its bucket, kept fresh
for every mount by a sweep the first plain disk starts. -/
def workspaceDisk (call : Json) : Prog Json := do
  let storage := Twin.callArg call 0
  let ns := Twin.callArg call 1
  let attribution := Twin.callArg call 2
  if !truthy (field storage "bucket") then
    return ← Prog.effect "byeolDisk" [ns, undef, Json.mkObj [("$fn", .str "")]]
  let disk ← Prog.effect "byeolDisk" [ns, Json.mkObj [("$fn", .str "")]]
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
tries again what Byeol did not answer, a failure of that is logged, and a key that names no workspace
has nothing to revoke. -/
def revokeSandboxTokens (call : Json) : Prog Json := do
  let ns := Twin.callArg call 0
  if !truthy ns then return undef
  Prog.catchFail
    (do
      let disk ← Prog.effect "byeolDisk" [ns]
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

/-- `mountCanShip`: a mount can still save while its disk is there and does not refuse its session. A
key that names no workspace says nothing about the disk. -/
def mountCanShip (call : Json) : Prog Json := do
  let disk ← Prog.effect "byeolDisk" [Twin.callArg call 0]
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

/-- `drainBeforeRelease`: what a sandbox's mounts hold ships before its delete. A failed drain stops
the delete while the disk and the session live, for an hour; after that, or once nothing can ship or the
writes are already lost, it
goes on and an audit event says the writes are lost. -/
def drainBeforeRelease (call : Json) : Prog Json := do
  let request := Twin.callArg call 0
  let provider := Twin.callArg call 1
  let externalId := Twin.callArg call 2
  let key ← Prog.effect "sandboxReservationKey" [request]
  if truthy (field request "discard") || !truthy key then return undef
  let (reason, lost) ← match ← Prog.attempt "drain" with
    | .ok value =>
      if same (field value "exitCode") (toJson (0 : Nat)) then return undef
      pure (field value "output", same (field value "exitCode") (toJson writesLostExit))
    | .threw error _ => do
      if truthy (← Prog.effect "isSandboxGoneError" [error]) then Prog.fail error
      pure (← Prog.effect "toErrorMessage" [error], false)
    | .pending => Prog.unsupported "a drain that never settled"
  let orElse (value fallback : Json) : Json :=
    if isUndef value || value == .null then fallback else value
  let since := field request "unsavedSince"
  let asked := [("mountCanShip", [orElse (field request "namespace") key,
      orElse (field request "mountSub") externalId])] ++
    (if isUndef since then [("markSandboxUnsaved", [provider, key, externalId])] else [])
  let (canShip, since) ← match ← Prog.all asked with
    | [ship] => pure (ship, since)
    | [ship, .ok marked] => pure (ship, marked)
    | _ => Prog.unsupported "a first failure that was not read"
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
  let accountId := orElse (field request "accountId") (if within then undef else Twin.callArg call 3)
  if truthy accountId then
    let why := if lost then "they were gone before the release"
      else if canShip then "saving them failed for an hour"
      else "the workspace's disk or the sandbox's access to it is gone"
    let message := if within then field (field kept "$error") "message"
      else .str s!"Deleted with workspace writes that were not saved, which are lost ({why}): {str reason}"
    let _ ← Prog.effect "recordSandboxAuditEvent" [Json.mkObj
      [("accountId", accountId), ("reservationKey", key), ("provider", provider),
       ("action", .str "terminate"), ("result", .str "error"),
       ("actor", Json.mkObj [("source", .str "service")]), ("errorMessage", message)]]
  if within then Prog.fail kept
  return undef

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

/-- `deleteLegacyFiles`: the old objects under one purged namespace, and under nothing else. -/
def deleteLegacyFiles (call : Json) : Prog Json := do
  if !truthy (← Prog.effect "optionalEnv" [.str "LEGACY_WORKSPACE_BUCKET"]) then
    return toJson (0 : Nat)
  let ns := Twin.callArg call 0
  if !legacyNamespace (str ns) then
    return ← Prog.throwError "Error" s!"not a workspace namespace: {ns.compress}"
  let store ← Prog.effect "legacyStore" [ns]
  let keys ← Prog.effect "platformBucketKeys" [field store "prefix"]
  let kept (name : String) : List (String × Json) :=
    if truthy (field store name) then [(name, field store name)] else []
  Prog.effect "deleteS3Prefix" [field store "bucket", field store "prefix",
    Json.mkObj ([("credentials", keys)] ++ kept "region" ++ kept "endpoint")]

/-- This file's twins. -/
def twins : List Spec.Twin :=
  [Twin.traced (source "byeolMountHost") byeolMountHost,
   Twin.traced (source "byeolMountCidrs") byeolMountCidrs,
   Twin.traced (source "byeolMountScript") byeolMountScript,
   Twin.traced (source "byeolDrainScript") byeolDrainScript,
   Twin.traced (source "byeolDrainAllScript") byeolDrainAllScript,
   Twin.traced (source "byeolFlushAllScript") byeolFlushAllScript,
   Twin.traced (source "eachMountScript") eachMountScript,
   Twin.traced (source "flushFunctions") flushFunctions,
   Twin.traced (source "byeolUnmountAllScript") byeolUnmountAllScript,
   Twin.traced (source "withoutMounts") withoutMounts,
   Twin.traced (source "byeolMountPointScript") byeolMountPointScript,
   Twin.traced (source "byeolHostCidr") byeolHostCidr,
   Twin.traced (source "afterRemount") afterRemount,
   Twin.traced "apps/core/src/harness/sandbox/utils.ts#remountNotice" remountNotice,
   Twin.traced (source "mintByeolToken") mintByeolToken,
   Twin.traced (source "verifyByeolToken") verifyByeolToken,
   Twin.traced (source "parseClaims") parseClaims,
   Twin.traced (source "tokenPrefix") tokenPrefix,
   Twin.traced (source "byeolDiskToken") byeolDiskToken,
   Twin.traced (source "byeolMount") byeolMount,
   Twin.traced (source "workspaceDisk") workspaceDisk,
   Twin.traced (source "plainDiskKey") plainDiskKey,
   Twin.traced (source "attachKeys") attachKeys,
   Twin.traced (source "revokeSandboxTokens") revokeSandboxTokens,
   Twin.traced (source "mountCanShip") mountCanShip,
   Twin.traced (drainSource "markSandboxUnsaved") markSandboxUnsaved,
   Twin.traced (drainSource "drainBeforeRelease") drainBeforeRelease,
   Twin.traced "apps/core/src/shared/legacy-import.ts#deleteLegacyFiles" deleteLegacyFiles]

end Spec.Sandbox.ByeolMount
