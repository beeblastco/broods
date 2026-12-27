import Lean.Data.Json
import Spec.Sandbox.Lifecycle.Controls

/-!
Vectors for `replay/lifecycle.test.ts`: seeded runs of one workspace, or of a fork being made, with what
the model says after every input. The code sends the requests of one call after another and the model all at
once, so random runs keep to one disk.
-/

namespace Spec.Sandbox.Lifecycle.Replay
open Lean

/-- The same seed gives the same vectors everywhere. -/
def next (seed : Nat) : Nat := (seed * 6364136223846793005 + 1442695040888963407) % 18446744073709551616

def pick (seed bound : Nat) : Nat := (seed / 4294967296) % bound

def from_ {α : Type} [Inhabited α] (seed : Nat) (pool : List α) : α := pool[pick seed pool.length]!

/-- One input as the code can do it. -/
inductive Step where
  | input (i : Input)
  /-- Core mints with its clock at this time, and lifts the stamp to the first one the disk takes. -/
  | mintAt (clock : Nat) (sub : Nat)
  /-- The last request of this purge pass is answered. -/
  | drop (id fence : Nat)

deriving instance Inhabited for Token

instance : Inhabited Step := ⟨.input .purge⟩

def msgJson : Msg → Json
  | .delete d fence purge => Json.mkObj [("kind", "delete"), ("disk", toJson d), ("fence", toJson fence), ("purge", toJson purge)]
  | .undelete d fence before => Json.mkObj [("kind", "undelete"), ("disk", toJson d), ("fence", toJson fence), ("before", toJson before)]
  | .create d => Json.mkObj [("kind", "create"), ("disk", toJson d)]
  | .put d f => Json.mkObj [("kind", "put"), ("disk", toJson d), ("file", toJson f)]
  | .branch => Json.mkObj [("kind", "branch"), ("disk", toJson (0 : Nat))]
  | .endSession t => Json.mkObj [("kind", "endSession"), ("disk", toJson t.disk), ("sub", toJson t.sub)]
  | .saves d early => Json.mkObj [("kind", "saves"), ("disk", toJson d), ("early", toJson early)]

def inputJson : Input → List (String × Json)
  | .trash now => [("op", "trash"), ("now", toJson now)]
  | .purge => [("op", "purge")]
  | .pass id => [("op", "pass"), ("id", toJson id)]
  | .restore id => [("op", "restore"), ("id", toJson id)]
  | .list id => [("op", "list"), ("id", toJson id)]
  | .claim id => [("op", "claim"), ("id", toJson id)]
  | .publish id => [("op", "publish"), ("id", toJson id)]
  | .abandon id => [("op", "abandon"), ("id", toJson id)]
  | .drop _ => [("op", "drop")]
  | .expire => [("op", "expire")]
  | .serverExpire d => [("op", "serverExpire"), ("disk", toJson d)]
  | .upload d f => [("op", "upload"), ("disk", toJson d), ("file", toJson f)]
  | .read d => [("op", "read"), ("disk", toJson d)]
  | .mint t => [("op", "mint"), ("now", toJson t.stamp), ("sub", toJson t.sub)]
  | .revoke t => [("op", "revoke"), ("sub", toJson t.sub)]
  | .mark t => [("op", "mark"), ("sub", toJson t.sub)]
  | .connect t => [("op", "connect"), ("sub", toJson t.sub)]
  | .choose fast => [("op", "choose"), ("fast", toJson fast)]
  | .apply d => [("op", "apply"), ("disk", toJson d)]
  | .reserve m => [("op", "reserve"), ("machine", toJson m)]
  | .release => [("op", "release")]
  | .look id => [("op", "look"), ("id", toJson id)]
  | .stop id => [("op", "stop"), ("id", toJson id)]
  | .deliver n => [("op", "deliver"), ("message", toJson n)]

def stepJson : Step → List (String × Json)
  | .input i => inputJson i
  | .mintAt clock sub => [("op", "mint"), ("now", toJson clock), ("sub", toJson sub)]
  | .drop id _ => [("op", "drop"), ("id", toJson id)]

def phaseText : Option Phase → String
  | none => "none"
  | some .live => "live"
  | some .trash => "trash"
  | some .creating => "creating"
  | some .purging => "purging"

def slotJson (s : State) (d : DiskId) : Json :=
  match s.slots d with
  | none => Json.null
  | some slot => Json.mkObj [("trashed", toJson slot.trashed), ("fence", toJson slot.fence),
      ("files", toJson slot.files.eraseDups), ("from", toJson slot.from_), ("ended", toJson slot.ended.eraseDups),
      ("early", toJson slot.early)]

def ids : List Nat := [0, 1, 2, 3]

def worldJson (s : State) : List (String × Json) :=
  [("phase", toJson (phaseText s.phase)), ("fence", toJson (s.row.map (·.fence))),
    ("calls", toJson (ids.filter fun id => (s.calls id).isSome)),
    ("fast", toJson (s.row.map fun _ => s.fast)), ("machine", toJson (s.machine.map (·.id))),
    ("disks", toJson ([0, 1].map (slotJson s))),
    ("tokens", toJson (s.tokens.map fun t =>
      Json.mkObj [("sub", toJson t.sub), ("stamp", toJson t.stamp), ("revoked", toJson (s.revoked.contains t))])),
    ("net", toJson (s.net.map msgJson))]

def effectJson : Effect → Json
  | .confirmed d f => Json.mkObj [("kind", "confirmed"), ("disk", toJson d), ("file", toJson f)]
  | .shown d files => Json.mkObj [("kind", "shown"), ("disk", toJson d), ("files", toJson files.eraseDups)]
  | .opened t => Json.mkObj [("kind", "opened"), ("sub", toJson t.sub)]
  | .stopped m => Json.mkObj [("kind", "stopped"), ("machine", toJson m.id)]

/-- A call that finds no disk has nothing to wait for: the code goes on at once. -/
def run1 (w : World) (s : State) (i : Step) : State × List Effect :=
  let one := step {} w
  match i with
  | .mintAt clock sub =>
    let first := (s.slots 0).map (·.from_) |>.getD 0
    one s (.mint ⟨0, sub, max clock first⟩)
  | .drop _ fence => one s (.drop fence)
  | .input (.list id) =>
    let (s', _) := one s (.list id)
    match s'.calls id with
    | some (.attempt _ _ (some [])) => one s' (.publish id)
    | _ => (s', [])
  | .input (.claim id) =>
    let (s', _) := one s (.claim id)
    match s.calls id with
    | some (.pass fence true (some [])) => one s' (.drop fence)
    | _ => (s', [])
  | .input i =>
    -- A caller hears once that its upload is stored, however often the request arrives.
    let (s', effects) := one s i
    (s', effects.filter fun
      | .confirmed d f => !s.confirmed.contains (d, f)
      | _ => true)

/-- A run as it goes: the purge passes whose last request has no answer yet, with their fences, and the
next free numbers. -/
structure Run where
  s : State
  purging : List (Nat × Nat) := []
  sub : Nat := 1
  file : Nat := 1
  machine : Nat := 1
  now : Nat := 10

def Run.after (r : Run) (w : World) (i : Step) : Run :=
  let sends : Option (Nat × Nat) := match i with
    | .input (.claim id) => match r.s.calls id with
      | some (.pass fence true (some (_ :: _))) => if r.s.row.all (·.fence = fence) then some (id, fence) else none
      | _ => none
    | _ => none
  { s := (run1 w r.s i).1
    purging := (match i with | .drop id _ => r.purging.filter (·.1 ≠ id) | _ => r.purging) ++ sends.toList
    sub := match i with | .mintAt _ _ => r.sub + 1 | _ => r.sub
    file := match i with | .input (.upload _ _) => r.file + 1 | _ => r.file
    machine := match i with | .input (.reserve _) => r.machine + 1 | _ => r.machine
    now := r.now + 10 }

/-- An input that fits the state, with late and second arrivals of any message ever sent. -/
def randomStep (seed : Nat) (r : Run) : Step :=
  let s := r.s
  let choice := pick seed 100
  let a := next seed
  let b := next a
  let free := ids.filter fun id => (s.calls id).isNone && r.purging.all (·.1 ≠ id)
  let id := free.headD 0
  let live : Bool := s.phase = some .live
  let trashed : Bool := s.phase = some .trash
  let there : Bool := match s.slots 0 with | some slot => !slot.trashed | none => false
  let deliver := fun _ : Unit =>
    if s.net.isEmpty then Step.input (.upload 0 r.file)
    -- The newest messages twice as often, so calls get on.
    else .input (.deliver (if pick a 2 = 0 then s.net.length - 1 - pick b (min 3 s.net.length) else pick b s.net.length))
  let goOn := fun _ : Unit =>
    let busy := ids.filter fun id => (s.calls id).isSome
    if busy.isEmpty then deliver ()
    else
      let id := from_ a busy
      match s.calls id with
      | some (.pass _ _ none) => match s.ending id with
        | none => if s.machine.isSome || pick b 4 = 0 then .input (.look id) else .input (.list id)
        | some none => .input (.list id)
        | some (some _) => .input (.stop id)
      | some (.pass _ _ (some _)) => .input (.claim id)
      | some (.attempt _ _ none) => if pick b 8 = 0 then .input (.abandon id) else .input (.list id)
      | _ => if pick b 5 = 0 then .input (.abandon id) else .input (.publish id)
  let start := fun _ : Unit =>
    if free.isEmpty then goOn ()
    else if trashed && pick a 2 = 0 then Step.input (.restore id) else .input (.pass id)
  -- Its sandbox and its setting, beside what the files go through.
  let beside := fun _ : Unit => match pick b 8 with
    | 0 | 1 | 2 => Step.input (.reserve r.machine)
    | 3 => .input .release
    | 4 => .input (.choose true)
    | 5 => .input (.choose false)
    | _ => .input (.apply 0)
  if pick (next b) 6 = 0 then beside ()
  else if choice < 8 then .input (.upload 0 r.file)
  else if choice < 18 then (if live then .input (.trash r.now) else start ())
  else if choice < 20 then .input .purge
  else if choice < 32 then (if live then deliver () else start ())
  else if choice < 60 then goOn ()
  else if choice < 82 then deliver ()
  else if choice < 86 then (if there then .input (.read 0) else goOn ())
  else if choice < 91 then (if live && there then .mintAt (r.now + pick a 25) r.sub else goOn ())
  else if choice < 97 then
    if s.tokens.isEmpty then goOn ()
    else
      let t := s.tokens[pick a s.tokens.length]!
      if live && pick b 2 = 0 then .input (.revoke t) else .input (.mark t)
  else if choice < 98 then (if trashed then .input .expire else goOn ())
  else match r.purging with
    | [] => .input (.serverExpire 0)
    | (id, fence) :: _ => .drop id fence

def randomRun (w : World) (r : Run) : Nat → Nat → List Step
  | 0, _ => []
  | n + 1, seed =>
    let i := randomStep seed r
    i :: randomRun w (r.after w i) n (next (next seed))

/-- The state after each step goes with the step. -/
def trace (w : World) (s : State) : List Step → List Json
  | [] => []
  | i :: rest =>
    let (s', effects) := run1 w s i
    Json.mkObj (stepJson i ++ [("effects", toJson (effects.map effectJson))] ++ worldJson s') :: trace w s' rest

def vector (name : String) (w : World) (steps : List Step) : Json :=
  Json.mkObj [("name", toJson name), ("checkpoint", toJson w.checkpoint), ("world", Json.mkObj (worldJson w.init)),
    ("steps", toJson (trace w w.init steps))]

/-- The runs that break a theorem once a guard is off, and the good cases. -/
def directed : List (String × World × List Input) :=
  let t : Token := ⟨0, 8, 5⟩
  [("a delete arrives after the restore", {}, Controls.late ++ [.read 0]),
    ("a pass that listed after the restore", {}, Controls.slowPass ++ [.read 1]),
    ("a restore of a disk its delete has not reached", {},
      Controls.deleting ++ [.restore 1, .list 1, .publish 1] ++ [.deliver 3, .publish 1] ++
        Controls.upload 0 4 ++ [.deliver 2, .read 0]),
    ("live only once the disk answered", {}, Controls.early),
    ("nothing is let into a fork before it is there", Controls.fork, Controls.writtenEarly),
    ("a fork with its checkpoint", Controls.fork,
      [.read 0, .deliver 0, .read 0, .publish 0] ++ Controls.upload 0 1 ++ [.read 0]),
    ("a purge is not taken back", {}, Controls.takenBack),
    ("a token of the delete's own time", {}, Controls.tokenThrough 5),
    ("a token of a clock that is ahead", {}, Controls.tokenThrough 9),
    ("a revoke that has not arrived", {}, Controls.used ++ [.mint t, .revoke t, .mark t, .deliver 2, .mark t]),
    ("a revoke that arrives after the restore", {},
      Controls.used ++ [.mint t, .revoke t, .trash 7, .restore 1, .list 1, .deliver 3, .publish 1, .deliver 2]),
    ("a restore after one that crashed", {},
      Controls.deleting ++ [.restore 1, .list 1, .deliver 3, .abandon 1, .pass 2, .list 2, .claim 2, .deliver 4, .deliver 2,
        .restore 3, .list 3, .deliver 5, .publish 3, .deliver 3, .deliver 4, .read 0]),
    ("an upload under way when the workspace is deleted", {},
      Controls.used ++ [.upload 0 2, .trash 5, .pass 0, .list 0, .claim 0, .deliver 4, .deliver 3]),
    ("the 7 days run out during a restore", {}, Controls.lastMinute ++ [.read 0]),
    ("the 7 days run out after a restore that crashed", {},
      Controls.deleting ++ [.restore 1, .list 1, .deliver 3, .abandon 1, .expire, .restore 2]),
    ("the sandbox of a delete ends before its disks", {},
      Controls.used ++ [.reserve 1, .trash 5, .pass 0, .list 0, .look 0, .list 0, .stop 0, .list 0, .claim 0, .deliver 2]),
    ("a pass that comes after a restore and a new sandbox", {}, Controls.replaced [] ++ [.look 0, .stop 0, .list 0, .claim 0]),
    ("a sandbox a pass found is replaced after a restore", {}, Controls.replaced [.look 0] ++ [.stop 0, .list 0, .claim 0]),
    ("a run holds a setting its workspace no longer has", {},
      [.choose true, .choose false, .upload 0 1, .deliver 0, .deliver 1, .apply 0, .deliver 2]),
    ("a workspace asks for fast saves and then for safe ones", {},
      Controls.used ++ [.choose true, .apply 0, .deliver 2, .upload 0 2, .deliver 3, .choose false, .apply 0, .deliver 5]),
    ("a mount before a change to safe saves reached the disk", {},
      Controls.used ++ [.choose true, .apply 0, .deliver 2, .mint t, .choose false, .apply 0, .mint ⟨0, 9, 6⟩, .deliver 3])]

/-- `spec-replay sandbox lifecycle <count> <length> <seed>`. -/
def run (count length seed : Nat) : IO Unit := do
  for (name, w, steps) in directed do
    IO.println (vector name w (steps.map .input)).compress
  IO.println (vector "a purge that is repeated outlives the passes of the first" {}
    ((Controls.used ++ ([.purge, .pass 0, .list 0, .claim 0, .pass 1, .list 1, .purge, .claim 1] : List Input)).map .input ++
      [.drop 0 1, .input (.pass 2), .input (.list 2), .input (.claim 2), .input (.deliver 3), .drop 2 2])).compress
  IO.println (vector "a token made by a clock that is behind the disk" {}
    ((Controls.tokenThrough 9).map .input ++ [.mintAt 7 9])).compress
  for i in List.range count do
    let start := next (seed * 1000003 + i)
    let w : World := if pick start 4 = 0 then Controls.fork else {}
    IO.println (vector s!"seed {seed}, run {i}" w (randomRun w { s := w.init } length (next start))).compress

end Spec.Sandbox.Lifecycle.Replay
