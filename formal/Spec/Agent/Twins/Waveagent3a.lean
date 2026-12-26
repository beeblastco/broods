import Spec.Twin

/-!
Twins for the functions listed in `.lake/worklist/assign3/agent3a.tsv`.
-/

namespace Spec.Agent.Waveagent3a

open Lean Spec

private def field (v : Json) (k : String) : Json :=
  (v.getObjVal? k).toOption.getD Twin.undefinedJson

private def str (v : Json) : String := v.getStr?.toOption.getD ""
private def arr (v : Json) : List Json := v.getArr?.toOption.getD #[] |>.toList
private def undef (v : Json) : Bool := v == Twin.undefinedJson
private def truth (v : Json) : Bool :=
  !(undef v || v == Json.null || v == toJson false || v == toJson (0 : Nat) || v == toJson "")
private def obj (xs : List (String × Json)) : Json :=
  Json.mkObj (xs.filter fun p => !undef p.2)
private def num (v : Json) : Float :=
  match v.getNum? with
  | .ok n => n.toFloat
  | _ => 0

/-- `Map.get` on a recorded `{"$map": [[key, value], ...]}`. -/
private def mapGet (m : Json) (key : Json) : Option Json :=
  ((arr (field m "$map")).find? fun pair => Twin.arg pair 0 == key).map fun pair => Twin.arg pair 1

private def mapSet (m key value : Json) : Json :=
  let pairs := arr (field m "$map")
  let pair := Json.arr #[key, value]
  let next := if pairs.any (fun p => Twin.arg p 0 == key) then
    pairs.map (fun p => if Twin.arg p 0 == key then pair else p)
    else pairs ++ [pair]
  Json.mkObj [("$map", Json.arr next.toArray)]

private def dedupe (xs : List Json) : List Json :=
  (xs.foldl (fun seen x => if seen.contains x then seen else x :: seen) []).reverse

private def windowMs : Float := 60000

/-- `currentWindow`: reuses an account's window while it is younger than a minute. -/
private def currentWindow (call : Json) : Prog Json := do
  let now := Twin.callArg call 1
  match mapGet (Twin.moduleValue call "windows") (Twin.callArg call 0) with
  | some existing =>
    if num now - num (field existing "startedAt") < windowMs then
      return existing
  | none => pure ()
  let fresh := obj [("startedAt", now), ("runs", toJson (0 : Nat))]
  if truth (Twin.callArg call 2) then
    Prog.setState "module.windows"
      (mapSet (Twin.moduleValue call "windows") (Twin.callArg call 0) fresh)
  return fresh

private def budgetTtlMs : Float := 30000

/-- `budgetFor`: a live cache entry wins, and any failure admits by answering null. -/
private def budgetFor (call : Json) : Prog Json := do
  let accountId := Twin.callArg call 0
  if let some cached := mapGet (Twin.moduleValue call "budgets") accountId then
    let now ← Prog.effect "Date.now"
    if num (field cached "expiresAt") > num now then
      return field cached "status"
  Prog.catchFail
    (do
      let storage ← Prog.effect "getStorage"
      if undef (field (field storage "budgets") "get") then
        return ← Prog.throwError "TypeError" "storage has no budgets.get"
      let status ← Prog.effect "getStorage().budgets.get" [accountId]
      let now ← Prog.effect "Date.now"
      let expiresAt := toJson (num now + budgetTtlMs)
      Prog.setState "module.budgets" (mapSet (Twin.moduleValue call "budgets") accountId
        (obj [("status", status), ("expiresAt", expiresAt)]))
      return status)
    (fun _ => pure Json.null)

private def maxConfiguredSkills : Nat := 32

private def ownedSkillPaths (call : Json) : Prog Json := do
  let used := (dedupe (arr (Twin.callArg call 1))).take maxConfiguredSkills
  for skillPath in used do
    let _ ← Prog.effect "parseOwnedSkillPath" [Twin.callArg call 0, skillPath]
  return .arr used.toArray

private def listConfiguredSkillMetadata (call : Json) : Prog Json := do
  let skills := field (Twin.callArg call 1) "skills"
  if field skills "enabled" != toJson true || !truth (Twin.callArg call 0) then
    return .arr #[]
  let allowed := field skills "allowed"
  Prog.effect "listSkillMetadataForConfig"
    [Twin.callArg call 0, if undef allowed || allowed == Json.null then .arr #[] else allowed]

/-- A float as JSON. Only integral values have a text that surely equals the JavaScript one. -/
private def integral (x : Float) : Option Json :=
  if x.floor == x && x.abs < 9007199254740992 then
    some (toJson x.toInt64.toInt)
  else
    none

/-- `estimateModelTokenCost`, over results that stay integral. -/
private def estimateModelTokenCost (call : Json) : Prog Json := do
  let rates := Twin.callArg call 0
  let usage := Twin.callArg call 1
  if !truth rates then
    return Json.null
  let cached := num (field usage "cachedInputTokens")
  let written := num (field usage "cacheWriteTokens")
  let charge (tokens : Float) (rate : String) : Float :=
    tokens * num (field rates rate) / 1000000
  let uncached := max 0 (num (field usage "inputTokens") - cached - written)
  let input := charge uncached "input"
  let output := charge (num (field usage "outputTokens")) "output"
  let cacheRead := charge cached "cacheRead"
  let cacheWrite := charge written "cacheWrite"
  match integral input, integral output, integral cacheRead, integral cacheWrite,
      integral (input + output + cacheRead + cacheWrite) with
  | some a, some b, some c, some d, some e =>
    return obj [("input", a), ("output", b), ("cacheRead", c), ("cacheWrite", d), ("total", e)]
  | _, _, _, _, _ => Prog.unsupported "non-integral cost"

private def normalizeModelId (call : Json) : Prog Json :=
  pure (toJson (str (Twin.callArg call 0)).toLower)

/-- Drops a trailing `-YYYYMMDD` or `-YYYY-MM-DD`. -/
private def undatedModelId (id : String) : String :=
  let chars := id.toList.reverse
  let digits (xs : List Char) : Bool := xs.all Char.isDigit
  let short := chars.take 8
  let long := chars.take 10
  if chars.length ≥ 9 && short.length == 8 && digits short && chars.getD 8 ' ' == '-' then
    String.ofList (chars.drop 9).reverse
  else if chars.length ≥ 11 && digits (long.take 2) && long.getD 2 ' ' == '-' &&
      digits ((long.drop 3).take 2) && long.getD 5 ' ' == '-' && digits (long.drop 6) &&
      chars.getD 10 ' ' == '-' then
    String.ofList (chars.drop 11).reverse
  else id

private def priceLookupIds (call : Json) : Prog Json := do
  let exact ← Prog.effect "normalizeModelId" [Twin.callArg call 0]
  let undated := undatedModelId (str exact)
  return if undated == str exact then .arr #[exact] else .arr #[exact, toJson undated]

/-- The keys of `MODEL_PROVIDERS` in `packages/convex/model/modelProviders.ts`. -/
private def modelProviders : List String :=
  ["alibaba", "anthropic", "azure", "baseten", "bedrock", "cerebras", "chatgpt", "cloudflare",
   "cohere", "custom", "deepinfra", "deepseek", "fireworks", "google", "groq", "huggingface",
   "llmgateway", "minimax", "mistral", "moonshotai", "ollama", "openai", "openrouter", "perplexity",
   "togetherai", "vercel", "vertex", "xai", "zai"]

private def isAccountModelProviderName (call : Json) : Prog Json :=
  pure (toJson (modelProviders.contains (str (Twin.callArg call 0))))

private def isAgentProviderName (call : Json) : Prog Json :=
  let name := str (Twin.callArg call 0)
  pure (toJson (name == "v0" || name == "fishaudio" || modelProviders.contains name))

private def providerApiKeyEnvName (call : Json) : Prog Json :=
  let provider := str (Twin.callArg call 0)
  pure (if provider == "chatgpt" then Json.null else toJson s!"{provider.toUpper}_API_KEY")

private def core (path : String) : String := s!"apps/core/src/{path}"

/-- This author's twins. -/
def twins : List Spec.Twin :=
  [ Twin.traced (core "harness/plan-limits.ts#currentWindow") currentWindow,
    Twin.traced (core "harness/plan-limits.ts#budgetFor") budgetFor,
    Twin.traced (core "harness/skills.ts#ownedSkillPaths") ownedSkillPaths,
    Twin.traced (core "harness/skills.ts#listConfiguredSkillMetadata") listConfiguredSkillMetadata,
    Twin.traced "packages/convex/model/modelPricing.ts#estimateModelTokenCost" estimateModelTokenCost,
    Twin.traced "packages/convex/model/modelPricing.ts#normalizeModelId" normalizeModelId,
    Twin.traced "packages/convex/model/modelPricing.ts#priceLookupIds" priceLookupIds,
    Twin.traced "packages/convex/model/modelProviders.ts#isAccountModelProviderName"
      isAccountModelProviderName,
    Twin.traced "packages/convex/model/modelProviders.ts#isAgentProviderName"
      isAgentProviderName,
    Twin.traced "packages/convex/model/modelProviders.ts#providerApiKeyEnvName"
      providerApiKeyEnvName ]

end Spec.Agent.Waveagent3a
