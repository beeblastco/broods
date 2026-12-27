import Spec.Statements
import Std

/-! Agent loop decisions from apps/core/src/harness/{policy,harness,session,subagents,usage-metering}.ts. -/
namespace Spec.Agent

inductive Verdict where
  | allow | ask | deny
  deriving DecidableEq, Repr

structure GateInput where
  policy : Verdict
  compatibility : Option Verdict := none
  configuredStandIn : Bool := false
  computer : Bool := false
  deriving Repr

/-- policy.ts:308: translated call is evaluated by policy before compatibility and original-name approval. -/
def gate (waiting : Bool) (i : GateInput) : Verdict × Bool :=
  let status := if i.policy == .deny then .deny else
    i.compatibility.getD (if i.configuredStandIn then .ask else i.policy)
  if !i.computer then (status, waiting)
  else if status == .ask then (.ask, true)
  else if waiting && status != .deny then (.ask, waiting)
  else (status, waiting)

/-- SDK execution contract: absent callback means allow; explicit denial cannot be approved away. -/
def executes (present : Bool) (v : Verdict) (granted : Bool) : Bool :=
  present && (v == .allow || (v == .ask && granted))

structure Principal where
  account : Nat
  agent : Nat
  chain : Option (List Nat)
  deriving DecidableEq, Repr

structure RunContext where
  principal : Principal
  cron : Bool
  delivery : Nat
  credential : Nat
  userConversation : Nat
  deriving DecidableEq, Repr

/-- subagents.ts:1214: principal account, trigger and delivery flags come only from parent. -/
def child (p : RunContext) (agent : Nat) : RunContext :=
  { p with principal := {
      account := p.principal.account
      agent := agent
      chain := p.principal.chain.map (fun chain => chain ++ [p.principal.agent]) } }

/-- Schedule tool availability is determined before policy: cron cannot install these tools. -/
def scheduleTools (scheduler cron : Bool) : Bool := scheduler && !cron

inductive Part where
  | text (value : Nat)
  | reasoning (value : Nat)
  | call (id : Nat) (providerExecuted : Bool)
  | request (id approval : Nat)
  | result (id : Nat)
  deriving DecidableEq, Repr

structure Item where
  part : Part
  storedId : Option Nat := none
  deriving DecidableEq, Repr

/-- session.ts:2158: pending approval and provider-executed calls are intentional exceptions. -/
def resolved (results pending : List Nat) : Part → Bool
  | .call id provider => provider || results.contains id
  | .request id approval => results.contains id || pending.contains approval
  | _ => true

/-- session.ts:2141: cross-model projection drops reasoning and OpenAI stored item ids. -/
def strip (items : List Item) : List Item :=
  items.filterMap fun item => match item.part with
    | .reasoning _ => none
    | _ => some { item with storedId := none }

/-- Projection repairs unresolved assistant content and clears stored items on changed messages. -/
def project (sameModel : Bool) (results pending : List Nat) (items : List Item) : List Item :=
  let kept := items.filter (fun item => resolved results pending item.part)
  if sameModel && kept.length == items.length then kept else strip kept

/-- compaction.ts:62: disabling compaction takes priority even over overflow. -/
def autoCompact (enabled overflow : Bool) (last : Option Nat) (threshold : Nat := 500000) : Bool :=
  enabled && (overflow || (last.map (fun n => decide (threshold ≤ n))).getD false)

/-- compaction.ts shouldIdleCompact checks opt-in and input size. Provider timing is separate. -/
def idleCompact (enabled optedIn : Bool) (last : Nat) (threshold : Nat := 50000) : Bool :=
  enabled && optedIn && decide (threshold ≤ last)

structure Deadline where
  winding : Bool := false
  yielded : Bool := false
  deriving DecidableEq, Repr

/-- deadline-policy.ts: absent/early/pending-question returns without changing either flag. -/
def deadline (s : Deadline) (due canYield : Bool) (questions steps maxTurn : Nat) : Bool × Deadline :=
  if !due || questions > 0 then (false, s)
  else
    let yields := canYield && (maxTurn == 0 || steps < maxTurn)
    (yields, { winding := !yields, yielded := yields })

/-- Finite completed-step fuel; zero maxTurn represents the explicitly unlimited setting. -/
def remaining (maxTurn slots steps : Nat) : Nat := maxTurn * slots - steps

structure Usage where
  input : Nat := 0
  output : Nat := 0
  reasoning : Nat := 0
  cached : Nat := 0
  writes : Nat := 0
  total : Nat := 0
  deriving DecidableEq, Repr

def addUsage (a b : Usage) : Usage :=
  ⟨a.input+b.input, a.output+b.output, a.reasoning+b.reasoning,
   a.cached+b.cached, a.writes+b.writes, a.total+b.total⟩

structure Totals where
  usage : Usage := {}
  steps : Nat := 0
  writes : Nat := 0
  deriving DecidableEq, Repr

inductive MeterEvent where
  | step (number : Nat) (tokens : Usage) (fallback : Nat)
  | compact (tokens : Usage)
  | finish (tokens : Usage) (steps : Nat)
  deriving DecidableEq, Repr

/-- usage-metering.ts:createTaskTotals: finish replaces nonzero totals; cache-write fallback is separate. -/
def meter (s : Totals) : MeterEvent → Totals
  | .step n u fallback =>
    { usage := addUsage s.usage u
      steps := n+1
      writes := s.writes + (if u.writes == 0 then fallback else u.writes) }
  | .compact u => { s with usage := addUsage s.usage u, writes := s.writes + u.writes }
  | .finish u n =>
    { s with
      steps := n
      usage := if u.input+u.output+u.reasoning+u.cached+u.writes+u.total > 0 then u else s.usage }

abbrev RunEvent := Nat × MeterEvent

def ownEvents (run : Nat) (events : List RunEvent) : List MeterEvent :=
  (events.filter (fun e => e.1 == run)).map Prod.snd

def runUsage (run : Nat) (events : List RunEvent) : Totals :=
  (ownEvents run events).foldl meter {}

/-- hook-runner.ts: mutable field whitelist, prior to shallow last-writer merge in dispatcher. -/
def hookFields (event : String) : List String :=
  if event == "agent.started" then ["system", "messages"]
  else if event == "agent.finished" then ["output"]
  else if event == "agent.approval.required" then ["approve"]
  else if event == "tool.call.started" then ["decision", "args", "denyReason"]
  else if event == "tool.result" then ["output"]
  else if event == "subagent.task.finished" then ["visibleResult"]
  else if event == "channel.message.received" then ["drop", "text", "metadata"]
  else if event == "channel.message.sending" then ["drop", "text"] else []

def hookResult (event : String) (fields : List (String × Nat)) : List (String × Nat) :=
  fields.filter (fun field => (hookFields event).contains field.1)

/-- modelPricing.ts: rates in millionths, using natural quantities to avoid floating approximation. -/
def tokenCostNumerator (input output cached writes ri ro rc rw : Nat) : Nat :=
  (input - cached - writes)*ri + output*ro + cached*rc + writes*rw

/-- Completed work transitions; blocked external operations are absent ticks, not hidden termination. -/
abbrev fuelSystem (budget : Nat) : Spec.System where
  State := Nat
  Input := Unit
  Effect := Unit
  init := budget
  step := fun n _ => (n-1, if n == 0 then [] else [()])

/-- A recording boundary emits run-tagged events; aggregation is strictly local. -/
abbrev recordingSystem : Spec.System where
  State := Unit
  Input := RunEvent
  Effect := RunEvent
  init := ()
  step := fun _ e => ((), [e])

def terminalStatus (status : String) : Bool :=
  status == "completed" || status == "failed" || status == "awaiting_input"

def parseHandback (key : String) : Option (Bool × String × String) :=
  let parts := key.splitOn ":"
  match parts with
  | tag :: rest =>
    let status := rest.getLastD ""
    let id := String.intercalate ":" (rest.take (rest.length-1))
    if (tag == "subagent" || tag == "async-tool") && !id.isEmpty && terminalStatus status
    then some (tag == "async-tool", id, status) else none
  | [] => none

/-- modelPricing.ts ordered provider aliases: Bedrock takes priority over Anthropic. -/
def canonicalProvider (provider : String) : String :=
  let p := provider.toLower
  if (p.splitOn "bedrock").length > 1 then "bedrock"
  else if (p.splitOn "anthropic").length > 1 then "anthropic"
  else if ["google", "vertex", "gemini"].any (fun key => (p.splitOn key).length > 1) then "google"
  else if ["openai", "azure"].any (fun key => (p.splitOn key).length > 1) then "openai"
  else p

/-- planLimits.ts budgetLevel uses inclusive thresholds. -/
def budgetLevel (percent : Nat) : Nat := if percent ≥ 100 then 2 else if percent ≥ 80 then 1 else 0

/-- takeHarnessEntryBatch checks limits after inserting, including on the last available row. -/
def takeEntryBatch (sizes : List Nat) (rows : Nat := 100) (bytes : Nat := 4194304) : List Nat × Bool :=
  let rec go (rest kept : List Nat) (used : Nat) : List Nat × Bool :=
    match rest with
    | [] => (kept, false)
    | size :: tail =>
      let next := kept ++ [size]
      if next.length ≥ rows || used + size ≥ bytes then (next, true)
      else go tail next (used+size)
  go sizes [] 0

/-- withdrawYield clears only the yielded flag; windingDown is left untouched. -/
def withdrawYield (s : Deadline) : Deadline := { s with yielded := false }

structure ExecutionInput where
  waiting : Bool
  call : GateInput
  present : Bool
  granted : Bool

/-- One original-call execution boundary; successful effects have the gate decision as their witness. -/
abbrev executionSystem : Spec.System where
  State := Unit
  Input := ExecutionInput
  Effect := Unit
  init := ()
  step := fun _ i => ((), if executes i.present (gate i.waiting i.call).1 i.granted then [()] else [])

def executionJustified (i : ExecutionInput) (_ : Unit) : Prop :=
  executes i.present (gate i.waiting i.call).1 i.granted = true

end Spec.Agent
