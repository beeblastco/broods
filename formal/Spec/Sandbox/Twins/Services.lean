import Spec.Twin
import Spec.Sandbox.Twins.Tools.Js
import Spec.Config.Twins.Js

/-!
Twins of `apps/core/src/harness/sandbox/services.ts`: the supervisor and status scripts, and the
status read. The scripts' shell text is the code's, piece for piece.
-/

namespace Spec.Sandbox.Services

open Lean Spec

private def undef : Json := Twin.undefinedJson

private def field (j : Json) (k : String) : Json := (j.getObjVal? k).toOption.getD undef

private def str (j : Json) : String := j.getStr?.toOption.getD ""

private def items (j : Json) : List Json := (j.getArr?.toOption.getD #[]).toList

private def nullish (j : Json) : Bool := j == undef || j == .null

private def source (name : String) : String := "apps/core/src/harness/sandbox/services.ts#" ++ name

/-- `SERVICES_DIR`. -/
private def servicesDir : String := "/tmp/broods-services"

/-- Template-literal text of a string or number. -/
private def jsText (value : Json) : String :=
  match value with
  | .str text => text
  | other => other.compress

/-- `serviceDir`: a machine is shared, so each config gets its own folder. -/
private def serviceDir (call : Json) : Prog Json := do
  let config := Twin.callArg call 0
  if field config "provider" != toJson "machine" then return toJson servicesDir
  let id := field (field config "controlPlane") "sandboxConfigId"
  return toJson (servicesDir ++ "/" ++ (if nullish id then "default" else jsText id))

/-- `declaredServices`: none when the config declares no service. -/
private def declaredServices (call : Json) : Prog Json := do
  let config := Twin.callArg call 0
  if (items (field config "services")).isEmpty then return undef
  let dir ← Prog.effect "serviceDir" [config]
  return Json.mkObj [("dir", dir), ("list", field config "services")]

/-- `serviceHash`: the first 16 hex digits of the sha256 of `[command, cwd ?? ""]`. -/
private def serviceHash (call : Json) : Prog Json := do
  let service := Twin.callArg call 0
  let cwd := field service "cwd"
  let key := Json.arr #[field service "command", if nullish cwd then toJson "" else cwd]
  let _ ← Prog.effect "createHash" [toJson "sha256"]
  let _ ← Prog.effect "createHash(\"sha256\") .update" [toJson (Twin.jsonStringify 8 key)]
  let digest ← Prog.effect
    "createHash(\"sha256\") .update(JSON.stringify([service.command, service.cwd ?? \"\"])) .digest"
    [toJson "hex"]
  return toJson (String.ofList ((str digest).toList.take 16))

/-- `supervisorScript`: restart on exit, backoff doubling to 30 s, a log capped near 1 MiB. -/
private def supervisorScript (call : Json) : Prog Json := do
  let dir := str (Twin.callArg call 0)
  let service := Twin.callArg call 1
  let f := fun (ext : String) => do
    return str (← Prog.effect "shellQuote" [toJson (dir ++ "/" ++ jsText (field service "name") ++ "." ++ ext)])
  let restarts0 ← f "restarts"
  let cd ← if !nullish (field service "cwd") && Tools.truthy (field service "cwd") then do
      let quoted ← Prog.effect "shellQuote" [field service "cwd"]
      pure ["cd " ++ str quoted ++ " || exit 1"]
    else pure []
  let log1 ← f "log"
  let log2 ← f "log"
  let tmp1 ← f "log.tmp"
  let tmp2 ← f "log.tmp"
  let log3 ← f "log"
  let state1 ← f "state"
  let command := jsText (field service "command")
  let log4 ← f "log"
  let restarts1 ← f "restarts"
  let state2 ← f "state"
  return toJson (String.intercalate "\n" (["echo 0 > " ++ (restarts0)] ++ cd ++
    ["r=0; w=1",
    "while :; do",
    "  if [ \"$(wc -c < " ++ (log1) ++ " 2>/dev/null || echo 0)\" -gt 1048576 ]; then tail -c 524288 " ++ (log2) ++ " > " ++ (tmp1) ++ " && mv -f " ++ (tmp2) ++ " " ++ (log3) ++ "; fi",
    "  echo running > " ++ (state1),
    "  s=$(date +%s)",
    "  (\n" ++ (command) ++ "\n) < /dev/null >> " ++ (log4) ++ " 2>&1",
    "  r=$((r + 1)); echo \"$r\" > " ++ (restarts1) ++ "; echo backoff > " ++ (state2),
    "  if [ $(($(date +%s) - s)) -ge 10 ]; then w=1; fi",
    "  sleep \"$w\"; w=$((w * 2)); if [ \"$w\" -gt 30 ]; then w=30; fi",
    "done"]))

/-- `ensureServicesScript`: a supervisor per service with none alive from this boot; stops the rest. -/
private def ensureServicesScript (call : Json) : Prog Json := do
  let dir := Twin.callArg call 0
  let services := items (Twin.callArg call 1)
  let d := str (← Prog.effect "shellQuote" [dir])
  let names := " ".intercalate (services.map fun service => jsText (field service "name"))
  let mut perService : List String := []
  for service in services do
    let hash := str (← Prog.effect "serviceHash" [service])
    let wrapper := str (← Prog.effect "supervisorScript" [dir, service])
    let n := str (← Prog.effect "shellQuote" [field service "name"])
    let b64 := str (← Prog.effect "shellQuote" [toJson (Tools.toBase64 wrapper)])
    perService := perService ++ ["__live " ++ (n) ++ " " ++ (hash) ++ " || { __stop " ++ (n) ++ "; setsid bash -c \"$(printf %s " ++ (b64) ++ " | base64 -d)\" < /dev/null > /dev/null 2>&1 & echo \"$! $__boot " ++ (hash) ++ "\" > \"$__sd/\"" ++ (n) ++ ".sup; }"]
  return toJson (String.intercalate "\n" (["__sd=" ++ (d),
    "mkdir -p -m 700 \"$__sd\" || exit 1",
    "__boot=$(cat /proc/sys/kernel/random/boot_id 2>/dev/null); [ -n \"$__boot\" ] || __boot=none",
    "__live() { [ -f \"$__sd/$1.sup\" ] || return 1; read -r p b h < \"$__sd/$1.sup\"; [ \"$b\" = \"$__boot\" ] && [ \"$h\" = \"$2\" ] && kill -0 \"$p\" 2>/dev/null; }",
    "__stop() { if [ -f \"$__sd/$1.sup\" ]; then read -r p b h < \"$__sd/$1.sup\"; if [ \"$b\" = \"$__boot\" ]; then kill -TERM -\"$p\" 2>/dev/null; (sleep 2; kill -KILL -\"$p\" 2>/dev/null) >/dev/null 2>&1 & fi; rm -f \"$__sd/$1.sup\"; fi; }",
    "for __f in \"$__sd\"/*.sup; do [ -e \"$__f\" ] || continue; __n=$(basename \"$__f\" .sup); case \" " ++ (names) ++ " \" in *\" $__n \"*) ;; *) __stop \"$__n\"; rm -f \"$__sd/$__n\".*;; esac; done"] ++ perService ++ ["true"]))

/-- `serviceStatusScript`: one tab-separated line per declared service. `names.map(shellQuote)` hands
`shellQuote` to `map`, so those calls are not effects of this function: they are computed here. -/
private def serviceStatusScript (call : Json) : Prog Json := do
  let d := str (← Prog.effect "shellQuote" [Twin.callArg call 0])
  let quoted := " ".intercalate ((items (Twin.callArg call 1)).map fun name => Tools.shellQuote (jsText name))
  return toJson (String.intercalate "\n" ["__sd=" ++ (d),
    "__boot=$(cat /proc/sys/kernel/random/boot_id 2>/dev/null); [ -n \"$__boot\" ] || __boot=none",
    "for __n in " ++ (quoted) ++ "; do",
    "  __st=stopped",
    "  if [ -f \"$__sd/$__n.sup\" ]; then read -r p b h < \"$__sd/$__n.sup\"; if [ \"$b\" = \"$__boot\" ] && kill -0 \"$p\" 2>/dev/null; then __st=$(cat \"$__sd/$__n.state\" 2>/dev/null || echo running); fi; fi",
    "  printf '%s\\t%s\\t%s\\n' \"$__n\" \"$__st\" \"$(cat \"$__sd/$__n.restarts\" 2>/dev/null || echo 0)\"",
    "done"])

/-- `Number.parseInt(text, 10) || 0` on the digits a status line carries. -/
private def parseIntOrZero (text : String) : Int :=
  let chars := text.toList.dropWhile fun c => c == ' ' || c == '\t' || c == '\r' || c == '\n'
  let (negative, rest) := match chars with
    | '-' :: rest => (true, rest)
    | '+' :: rest => (false, rest)
    | other => (false, other)
  let digits := rest.takeWhile Char.isDigit
  let value : Int := digits.foldl (fun acc c => acc * 10 + ((c.toNat - '0'.toNat : Nat) : Int)) 0
  if negative then -value else value

/-- `parseServiceStatus`: a state the supervisors do not write reads as stopped. -/
private def parseServiceStatus (call : Json) : Prog Json := do
  let lines := (str (Twin.callArg call 0)).splitOn "\n" |>.filter fun line => line.contains '\t'
  return Json.arr (lines.map fun line =>
    let parts := line.splitOn "\t"
    let state := parts.getD 1 ""
    Json.mkObj
      [("name", toJson (parts.getD 0 "")),
       ("state", toJson (if state == "running" || state == "backoff" then state else "stopped")),
       ("restarts", toJson (parseIntOrZero (parts.getD 2 "0")))]).toArray

/-- `readServices`: the status script run on the reservation, then parsed. -/
private def readServices (call : Json) : Prog Json := do
  let config := Twin.callArg call 1
  let names := (items (field config "services")).map fun service => field service "name"
  if names.isEmpty then return Json.arr #[]
  let dir ← Prog.effect "serviceDir" [config]
  let code ← Prog.effect "serviceStatusScript" [dir, Json.arr names.toArray]
  let result ← Prog.effect "executor.run"
    [Json.mkObj [("code", code), ("reservationKey", Twin.callArg call 2),
      ("timeoutSeconds", toJson (30 : Nat)), ("outputLimitBytes", toJson (65536 : Nat))]]
  let exitCode := field result "exitCode"
  if exitCode != toJson (0 : Nat) then
    let stderr := Spec.Js.trim (str (field result "stderr"))
    return ← Prog.throwError "Error"
      (if stderr.isEmpty then "the service status exited " ++ jsText exitCode else stderr)
  Prog.effect "parseServiceStatus" [field result "stdout"]

/-- The twins in this file. -/
def twins : List Twin :=
  [Twin.traced (source "serviceDir") serviceDir,
   Twin.traced (source "declaredServices") declaredServices,
   Twin.traced (source "serviceHash") serviceHash,
   Twin.traced (source "supervisorScript") supervisorScript,
   Twin.traced (source "ensureServicesScript") ensureServicesScript,
   Twin.traced (source "serviceStatusScript") serviceStatusScript,
   Twin.traced (source "parseServiceStatus") parseServiceStatus,
   Twin.traced (source "readServices") readServices]

end Spec.Sandbox.Services
