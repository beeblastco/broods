import Lean.Data.Json
import Spec.Sandbox.Cutover.Model
import Spec.Sandbox.Cutover.Drain

/-!
Vectors for `replay/cutover.test.ts`: seeded runs of the switch and of a sandbox's end, legal or not.
Each line has the inputs with what the model says after every one of them.
-/

namespace Spec.Sandbox.Cutover.Replay
open Lean

deriving instance Inhabited for Proc, Setting, Op, Net, Drain.End

/-- The same seed gives the same vectors everywhere. -/
def next (seed : Nat) : Nat := (seed * 6364136223846793005 + 1442695040888963407) % 18446744073709551616

def pick (seed bound : Nat) : Nat := (seed / 4294967296) % bound

def from_ {α : Type} [Inhabited α] (seed : Nat) (pool : List α) : α := pool[pick seed pool.length]!

/-- One agent and one partitioned channel, `visitors`, own folders; agent 4 is gone. -/
def owners : Owners := { agents := [1], aliases := [2] }

def agent : Folder := [.name 0, .hash 1]
def person : Folder := [.name 0, .hash 1, .name 1, .hash 2]

def folders : List Folder :=
  [[], [], [], agent, agent, person, [.name 1, .hash 3], [.name 2, .hash 3], [.name 0, .hash 4]]

/-- Files of each folder, one in a folder of its own, and one three private folders deep. -/
def files (folder : Folder) : List Key := [folder ++ [.name 5], folder ++ [.name 3, .name 6]]

def deep : Key := person ++ [.name 3, .hash 5, .name 5]

def pool : List Key := deep :: folders.eraseDups.flatMap files

def procs : List Proc := [.core, .convex]

def ids : List Nat := [0, 1, 2]

def cleanupIds : List Nat := [0, 1]

/-- The folder of the one conversation that can end here, a channel's; an account has them all. -/
def ending : Folder := [.name 2, .hash 3]

/-- What a run is made of: the model's inputs, and the operator's two commands made of them. -/
inductive Step where
  | input (i : Input)
  | start
  | status
  deriving Inhabited

def partText : Part → String
  | .hash n => s!"#{n}"
  | .name 0 => "agent"
  | .name 1 => "users"
  | .name 2 => "visitors"
  | .name n => s!"n{n}"

def keyText (key : Key) : String := "/".intercalate (key.map partText)

def procText : Proc → String
  | .core => "core"
  | .rollout => "rollout"
  | .convex => "convex"

def settingText : Setting → String
  | .unset => "unset"
  | .right => "right"
  | .wrong => "wrong"

def netText : Net → String
  | .ok => "ok"
  | .lost => "lost"
  | .late => "late"
  | .away => "away"

def settingsJson (s : Settings) : Json :=
  Json.mkObj [("legacy", toJson (settingText s.legacy)), ("platform", toJson (settingText s.platform)),
    ("keys", toJson s.keys), ("folders", toJson s.folders)]

def stepJson : Step → List (String × Json)
  | .start => [("op", "start")]
  | .status => [("op", "status")]
  | .input i => match i with
    | .configure p s => [("op", "configure"), ("proc", toJson (procText p)), ("settings", settingsJson s)]
    | .restart p => [("op", "restart"), ("proc", toJson (procText p))]
    | .begin id p f op via =>
      let (name, key) := match op with
        | .make => ("make", none)
        | .mount => ("mount", none)
        | .list => ("list", none)
        | .write key => ("write", some (keyText key))
      [("op", "begin"), ("id", toJson id), ("proc", toJson (procText p)), ("folder", toJson (keyText f)),
        ("call", toJson name), ("key", toJson key), ("via", toJson (via.map procText))]
    | .answer id net => [("op", "answer"), ("id", toJson id), ("net", toJson (netText net))]
    | .edit f key remove => [("op", "edit"), ("folder", toJson (keyText f)), ("key", toJson (keyText key)),
        ("remove", toJson remove)]
    | .copy f => [("op", "copy"), ("folder", toJson (keyText f))]
    | .expire f => [("op", "expire"), ("folder", toJson (keyText f))]
    | .refreshKeys => [("op", "refreshKeys")]
    | .purge f => [("op", "purge"), ("folder", toJson (keyText f))]
    | .oldPut o => [("op", "oldPut"), ("key", toJson (keyText o.key)), ("version", toJson o.version)]
    | .oldDelete key => [("op", "oldDelete"), ("key", toJson (keyText key))]
    | .verify => [("op", "verify")]
    | .deleteSource at_ => [("op", "deleteSource"), ("failsAt", toJson at_)]
    | .deleteLate f => [("op", "deleteLate"), ("folder", toJson (keyText f))]
    | .cleanup id f => [("op", "cleanup"), ("id", toJson id), ("folder", toJson (f.map keyText))]
    | .message f => [("op", "message"), ("folder", toJson (keyText f))]
    | .again f => [("op", "again"), ("folder", toJson (keyText f))]
    | .sweep id net => [("op", "sweep"), ("id", toJson id), ("net", toJson (netText net))]

def visible (d : Disk) : List Key := (d.shown ++ d.written).eraseDups

/-- `files` of an answer are those a reader sees: the old ones and the new ones. -/
def effectJson (s : State) : Effect → Json
  | .refused id => Json.mkObj [("kind", "refused"), ("id", toJson id)]
  | .made id => Json.mkObj [("kind", "made"), ("id", toJson id)]
  | .wrote id => Json.mkObj [("kind", "wrote"), ("id", toJson id)]
  | .answered id f _ _ => Json.mkObj [("kind", "answered"), ("id", toJson id),
      ("files", toJson (((s.disk f).map visible).getD [] |>.map keyText))]
  | .reports all => Json.mkObj [("kind", "reports"), ("verified", toJson all)]
  | .sourceDeleted n => Json.mkObj [("kind", "sourceDeleted"), ("objects", toJson n)]
  | .operatorRefused => Json.mkObj [("kind", "operatorRefused")]
  | .cleaned id => Json.mkObj [("kind", "cleaned"), ("id", toJson id)]
  | .cleanupFailed id => Json.mkObj [("kind", "cleanupFailed"), ("id", toJson id)]
  | .cleanupLeft id => Json.mkObj [("kind", "cleanupLeft"), ("id", toJson id)]

/-- The request a call waits on, with the bucket it names. -/
def waitJson : Wait → Json
  | .openStatus | .makeBytes _ | .makeStatus => toJson ["status"]
  | .openFolders b | .makeFolders b | .mintFolders b => toJson ["folders", settingText b]
  | .makeKeys b => toJson ["keys", settingText b]
  | .put none => toJson ["put"]
  | .put (some b) => toJson ["put", settingText b]
  | .file => toJson ["file"]

def sweepJson : Sweep → Json
  | .mark | .made => toJson ["status"]
  | .look b => toJson ["folders", settingText b]
  | .keys b => toJson ["keys", settingText b]
  | .list _ _ => toJson ["list"]
  | .delete _ page _ _ => toJson ("delete" :: page.map keyText)
  | .disks | .trash => toJson ["disks"]
  | .drop _ => toJson ["drop"]

def phaseText : Option Phase → String
  | none => "none"
  | some .listing => "listing"
  | some .copying => "copying"
  | some .complete => "complete"

def diskJson (f : Folder) (d : Disk) : Json :=
  Json.mkObj [("folder", toJson (keyText f)), ("phase", toJson (phaseText d.phase)),
    ("source", toJson (settingText d.source)), ("fresh", toJson (d.fresh || d.phase = none)),
    ("files", toJson ((visible d).map keyText)),
    ("copied", toJson ((d.items.filter (·.copied)).map (keyText ·.key)))]

def worldJson (s : State) : List (String × Json) :=
  [("calls", toJson (ids.map fun id => match s.calls id with
      | some c => waitJson c.wait
      | none => Json.null)),
    ("bucket", toJson (s.bucket.map fun o => s!"{keyText o.key}@{o.version}")),
    ("cleanups", toJson (cleanupIds.map fun id => (s.cleanups id).map fun c => sweepJson c.next)),
    ("trash", toJson ((folders.eraseDups.filter (s.trash ·)).map keyText)),
    ("disks", toJson (s.made.filterMap fun f => (s.disk f).map (diskJson f)))]

def code : Part → Nat × Nat
  | .name n => (0, n)
  | .hash n => (1, n)

/-- `start` runs the folders in the order of their names. -/
def before : Folder → Folder → Bool
  | [], _ => true
  | _ :: _, [] => false
  | a :: f, b :: g => if a = b then before f g else (code a).1 < (code b).1 || (code a).2 < (code b).2

/-- One `create()` with no request lost. -/
def makeOne (s : State) (f : Folder) : State × Bool :=
  let id := 99
  let inputs := .begin id .convex f .make none :: List.replicate 6 (.answer id .ok)
  let (s, effects) := inputs.foldl (fun (s, effects) i =>
    let (s, more) := step {} s i
    (s, effects ++ more)) (s, ([] : List Effect))
  (s, effects.any (· == Effect.made id))

def startAll (s : State) : State × List Json :=
  let here := s.settings .convex
  let look := s.mustLook {} .convex
  if here.legacy = .unset || (look && (!here.folders || (here.platform = .right && !s.bucket.isEmpty))) then
    (s, [effectJson s .operatorRefused])
  else
    let s := if look then s.remember .convex { s.memory .convex with noOld := true } else s
    let folders := [] :: ((oldFolders s).filter (owned owners)).mergeSort before
    let (s, done) := folders.foldl (fun (s, n) f =>
      let (s, made) := makeOne s f
      (s, if made then n + 1 else n)) (s, 0)
    (s, [Json.mkObj [("kind", "started"), ("done", toJson done), ("failed", toJson (folders.length - done))]])

def run1 (s : State) : Step → State × List Json
  | .start => startAll s
  | .status =>
    let (waits, unowned) := waiting s owners
    (s, [Json.mkObj [("kind", "status"), ("waiting", toJson (waits.map keyText)),
      ("unowned", toJson (unowned.map keyText))]])
  | .input i =>
    let (s, effects) := step {} s i
    (s, effects.map (effectJson s))

def randomSettings (seed : Nat) (old : Settings) : Settings :=
  { old with
    legacy := from_ seed [.unset, .unset, .right, .right, .right, .right, .wrong]
    platform := from_ (next seed) [.right, .right, .right, .right, .unset, .wrong] }

def randomOp (seed : Nat) (f : Folder) : Op :=
  from_ seed [.make, .mount, .mount, .list, .list, .list, .write (from_ (next seed) (files f))]

/-- One input that fits the state: an answer goes to a running call, a copy to a disk there is. -/
def randomStep (seed : Nat) (s : State) : Step :=
  let choice := pick seed 100
  let a := next seed
  let b := next a
  let c := next b
  let d := next c
  let running := ids.filter fun id => (s.calls id).isSome
  let free := ids.filter fun id => (s.calls id).isNone
  let f := from_ a folders
  let there := if s.made.isEmpty then f else from_ a s.made
  let p := from_ b procs
  let begin_ := fun _ : Unit =>
    let op := randomOp c f
    let asks : Bool := match op with
      | .list | .write _ => pick d 4 == 0
      | _ => false
    Step.input (.begin (free.headD 0) p f op (if asks then some (from_ (next d) procs) else none))
  let operator := (s.settings .convex).keys
  let sweeping := cleanupIds.filter fun id => (s.cleanups id).isSome
  if !sweeping.isEmpty && pick (next d) 5 < 2 then
    .input (.sweep (from_ a sweeping)
      (from_ b [.ok, .ok, .ok, .ok, .ok, .ok, .ok, .ok, .ok, .ok, .lost, .late, .away, .away]))
  -- A conversation that ends is often still written to, or opened again.
  else if !sweeping.isEmpty && pick (next (next d)) 4 = 0 then match pick a 4 with
    | 0 => .input (.message ending)
    | 1 => .input (.again ending)
    | _ => .input (.edit ending (from_ b (files ending)) (pick c 3 = 0))
  else if choice < 50 then
    if running.isEmpty then begin_ ()
    else .input (.answer (from_ a running)
      (from_ b [.ok, .ok, .ok, .ok, .ok, .ok, .ok, .ok, .ok, .ok, .ok, .ok, .ok, .lost, .late, .away]))
  else if choice < 65 then (if free.isEmpty then .input (.answer 0 .ok) else begin_ ())
  else if choice < 74 then .input (.copy there)
  else if choice < 77 then .input (.edit there (from_ b (files there)) (pick c 3 = 0))
  else if choice < 80 then .input (.configure p (randomSettings c (s.settings p)))
  else if choice < 82 then .input (.restart p)
  else if choice < 84 then .input (.expire there)
  else if choice < 87 then .input (.purge there)
  else if choice < 90 then .input (.oldPut ⟨from_ b pool, 2 + pick c 3⟩)
  else if choice < 91 then .input (.oldDelete (from_ b pool))
  else if choice < 93 then .input (.cleanup (from_ a cleanupIds) (if pick b 5 = 0 then none else some ending))
  else if !operator then begin_ ()
  else if choice < 94 then .input .refreshKeys
  else if choice < 95 then .start
  else if choice < 96 then .status
  else if choice < 98 then .input .verify
  else if choice < 99 then .input (.deleteSource (if pick a 3 = 0 then some (pick b 3) else none))
  else .input (.deleteLate there)

/-- The state after each step goes with the step. -/
def trace (s : State) : List Step → List Json
  | [] => []
  | i :: rest =>
    let (s', effects) := run1 s i
    Json.mkObj (stepJson i ++ [("effects", toJson effects)] ++ worldJson s') :: trace s' rest

def randomRun (s : State) : Nat → Nat → List Step
  | 0, _ => []
  | n + 1, seed =>
    let i := randomStep seed s
    i :: randomRun (run1 s i).1 n (next (next (next seed)))

/-- Old files and settings as a seed has them. In one run of eight no operator module is loaded on Convex,
so nothing there can read the old bucket. -/
def randomStart (seed : Nat) : (Proc → Settings) × List Object :=
  let bare := pick (next seed) 8 = 0
  let both : Settings := { legacy := .right, platform := .right }
  let base := match pick seed 4 with
    | 0 => fun _ => both
    | 1 => fun _ => { both with legacy := .unset }
    | 2 => fun p => if p = Proc.core then both else { both with legacy := .unset }
    | _ => fun p => randomSettings (next (next seed) + if p = Proc.core then 0 else 4294967296) {}
  let settings := fun p =>
    if bare && p = .convex then { base p with keys := false, folders := false } else base p
  let chosen := pool.zipIdx.filter fun (_, i) => pick (next (seed + i)) 2 = 0
  (settings, chosen.map fun (key, _) => ⟨key, 1⟩)

def vector (name : String) (settings : Proc → Settings) (old : List Object) (steps : List Step) : Json :=
  let init := (system {} settings old).init
  Json.mkObj [("kind", "cutover"), ("name", toJson name), ("core", settingsJson (settings .core)),
    ("convex", settingsJson (settings .convex)), ("world", Json.mkObj (worldJson init)),
    ("steps", toJson (trace init steps))]

/-- `n` answers without a fault. -/
def answers (id n : Nat) : List Step := List.replicate n (.input (.answer id .ok))

/-- The next requests of a cleanup, without a fault. -/
def sweeps (n : Nat) : List Step := List.replicate n (.input (.sweep 0 .ok))

def cleanup (f : Option Folder) (n : Nat) : List Step :=
  .input (.cleanup 0 f) :: sweeps (if f.isSome then n + 1 else n)

/-- Three tries whose delete does not go through. -/
def failing : List Step := (List.replicate 3 (sweeps 2 ++ [.input (.sweep 0 .lost)])).flatten

def call (id : Nat) (p : Proc) (f : Folder) (op : Op) (via : Option Proc := none) : List Step :=
  .input (.begin id p f op via) :: answers id 6

/-- Runs a random one rarely reaches, each for a rule of the code. -/
def directed : List (String × (Proc → Settings) × List Object × List Step) :=
  let both : Proc → Settings := fun _ => { legacy := .right, platform := .right }
  let forgotten : Proc → Settings := fun _ => { platform := .right }
  let bare : Proc → Settings := fun p => { both p with keys := p = .core, folders := p = .core }
  let all : List Object := pool.map (⟨·, 1⟩)
  let write : Step := .input (.edit ending (ending ++ [.name 5]) false)
  let reopen : List Step := [.input (.message ending), write]
  let done : List Step := folders.eraseDups.map fun f => .input (.copy f)
  [("the whole switch", both, all,
      [.status, .start, .status] ++ done ++ call 0 .convex [.name 1, .hash 3] .mount ++
        call 1 .core [.name 0, .hash 4] .mount ++ done ++
        [.input .verify, .status, .input (.deleteSource none), .status] ++ call 0 .core [] .list),
    ("a purge after every process saw the import end", both, all,
      procs.flatMap (call 0 · [] .list) ++ [.input (.copy [])] ++ procs.flatMap (call 0 · [] .mount) ++
        [.input (.purge [])] ++ call 0 .core [] .mount ++ [.input (.purge [])] ++ call 0 .convex [] .list ++
        [.input (.purge [])] ++ call 1 .core [] .list),
    ("the setting comes after a refusal", forgotten, all,
      procs.flatMap (call 0 · agent .mount) ++ procs.flatMap (call 0 · agent .list) ++
        procs.map (fun p => .input (.configure p { legacy := .right, platform := .right })) ++
        procs.flatMap (call 0 · agent .list)),
    ("no old file, then one", forgotten, [],
      call 0 .core [] .list ++ call 0 .core [] .mount ++ [.input (.oldPut ⟨[.name 5], 1⟩), .input (.purge [])] ++
        call 0 .core [] .mount ++ [.input (.restart .core), .input (.purge [])] ++ call 0 .core [] .mount),
    ("The file server without the bucket, then with it", both, all,
      [.input (.begin 0 .core [] .mount none)] ++ answers 0 2 ++ [.input (.answer 0 .away)] ++
        call 0 .convex [] .list ++ [.input (.purge [])] ++ [.input (.begin 0 .core [] .list none)] ++
        answers 0 3 ++ [.input (.answer 0 .away)] ++ call 0 .core [] .list (some .convex)),
    ("a disk never listed, in a process without the setting", both, all,
      [.input (.begin 0 .convex [] .mount none)] ++ answers 0 2 ++
        [.input (.answer 0 .away), .input (.configure .core { platform := .right })] ++
        call 0 .core [] .list ++ call 0 .core [] .mount),
    ("a first use where no key to the old bucket can be had", bare, all,
      call 0 .convex [] .mount ++ call 0 .convex agent .list ++ call 0 .convex agent .list (some .core)),
    ("old keys, new keys", both, all,
      [.start, .input (.expire []), .input (.copy []), .input .verify] ++ call 0 .core [] .mount ++
        [.input (.expire agent), .input .refreshKeys] ++ done ++ [.input (.expire []), .input .verify]),
    ("an old file changes before and after its copy", both, all,
      [.start, .input (.oldPut ⟨[.name 5], 2⟩)] ++ done ++ [.input .verify, .input (.edit [] [.name 5] false)] ++
        done ++ [.input (.oldPut ⟨[.name 3, .name 6], 2⟩), .input .verify, .input (.deleteSource none)]),
    ("a wrong old bucket's name, then the right one", fun _ => { legacy := .wrong, platform := .right }, all,
      .start :: procs.flatMap (call 0 · agent .mount) ++ cleanup (some ending) 1 ++
        [.input (.configure .core { legacy := .right, platform := .right })] ++ call 0 .core agent .mount ++
        call 0 .convex agent .list),
    ("a wrong old bucket's name with nothing left in the right one", fun _ => { legacy := .wrong, platform := .right },
      [], procs.flatMap (call 0 · agent .mount) ++ cleanup (some ending) 5 ++ [.start]),
    ("a delete that stops half way", both, all,
      [.start] ++ done ++ [.input (.deleteSource (some 2)), .input .verify, .input (.deleteSource none)]),
    ("one disk that does not verify keeps the old files of all", both, all,
      [.start] ++ done ++ [.input (.oldPut ⟨agent ++ [.name 5], 2⟩), .input .verify, .input (.deleteSource none)]),
    ("two first uses at once", both, all,
      [.input (.begin 0 .core agent .mount none), .input (.begin 1 .convex agent .list none)] ++
        (List.replicate 6 [Step.input (.answer 0 .ok), .input (.answer 1 .ok)]).flatten),
    ("a conversation ends and opens again", both, all,
      call 0 .core ending .mount ++ [.input (.copy ending)] ++ cleanup (some ending) 4 ++
        call 0 .core ending .mount),
    ("an end whose old files cannot be deleted leaves the disk", both, all,
      call 0 .core ending .mount ++ [.input (.edit ending (ending ++ [.name 5]) true)] ++
        cleanup (some ending) 0 ++ failing ++ call 0 .core ending .mount ++ cleanup (some ending) 4 ++
        call 0 .core ending .mount),
    ("an end whose disk cannot be deleted, then a run", both, all,
      call 0 .core ending .mount ++ cleanup (some ending) 3 ++ [.input (.sweep 0 .lost)] ++
        call 0 .core ending .mount ++ cleanup (some ending) 1 ++ [.input (.sweep 0 .ok), .input (.sweep 0 .late)]),
    ("a conversation opens again while its end runs", both, all,
      call 0 .core ending .mount ++ cleanup (some ending) 2 ++ call 0 .core ending .mount ++ sweeps 1 ++
        [.input (.purge ending)] ++ call 0 .convex ending .list ++ sweeps 1 ++ call 0 .core ending .mount),
    ("an end that never hears who writes to its folder", both, all,
      call 0 .core ending .mount ++ [.input (.cleanup 0 (some ending)), .input (.sweep 0 .lost)] ++
        [.input (.cleanup 0 (some ending)), .input (.sweep 0 .late)] ++ call 0 .core ending .mount),
    ("a message reopens a conversation as its folder goes", both, all,
      call 0 .core ending .mount ++ cleanup (some ending) 3 ++ reopen ++ sweeps 2 ++ call 0 .core ending .list ++
        cleanup (some ending) 4 ++ call 0 .core ending .mount),
    ("a message reopens a conversation before the first look at its folder", both, all,
      call 0 .core ending .mount ++ [.input (.cleanup 0 (some ending))] ++ reopen ++ sweeps 1 ++
        call 0 .core ending .list),
    ("a message reopens a conversation with no disk before its old files go", both, all,
      [.input (.cleanup 0 (some ending)), .input (.sweep 0 .ok), .input (.message ending)] ++
        call 0 .core ending .mount ++ sweeps 4 ++ call 0 .core ending .list),
    ("the last run of a conversation still writes as its folder goes", both, all,
      call 0 .core ending .mount ++ cleanup (some ending) 3 ++ [write] ++ sweeps 5 ++ call 0 .core ending .list),
    ("the last run of a conversation writes at every look", both, all,
      call 0 .core ending .mount ++ cleanup (some ending) 3 ++ (List.replicate 3 (write :: sweeps 4)).flatten ++
        cleanup (some ending) 4),
    ("the last run of a conversation makes its disk while the old files go", both, all,
      cleanup (some ending) 4 ++ call 0 .core ending .mount ++ [write] ++ sweeps 5),
    ("a folder is deleted by another end, and made again with as many writes", both, all,
      call 0 .core ending .mount ++ [write] ++ cleanup (some ending) 3 ++ [.input (.cleanup 1 (some ending))] ++
        List.replicate 4 (.input (.sweep 1 .ok)) ++ [.input (.message ending)] ++ call 0 .core ending .mount ++ [write] ++
        sweeps 2 ++ [.input (.again ending)] ++ call 0 .core ending .list),
    ("a purge that went through arrives again after the folder was made again", both, all,
      call 0 .core ending .mount ++ [write] ++ cleanup (some ending) 4 ++ [.input (.message ending)] ++
        call 0 .core ending .mount ++ [write, .input (.again ending)] ++ call 0 .core ending .list),
    ("core stops in the middle of an end", both, all,
      call 0 .core ending .mount ++ cleanup (some ending) 3 ++ [.input (.restart .core)] ++
        call 0 .core ending .mount ++ cleanup (some ending) 4),
    ("an end while the setting is missing", forgotten, all,
      cleanup (some ending) 2 ++ [.input (.configure .core { legacy := .right, platform := .right })] ++
        cleanup (some ending) 5 ++ call 0 .core ending .mount),
    ("an account goes while a call still runs", both, all,
      call 0 .core [] .mount ++ call 0 .convex agent .list ++ cleanup none 3 ++ call 1 .core person .mount ++
        sweeps 20 ++ call 0 .core [] .mount ++ call 0 .core person .list),
    ("a name that is a hash is a file", both, [⟨agent, 1⟩, ⟨[.name 5], 1⟩], [.start, .status] ++ call 0 .core [] .list)]

def endText : Drain.End → String
  | .saved => "saved"
  | .lost => "lost"
  | .failed => "failed"
  | .silent => "silent"

def drainStep : Drain.Input → List (String × Json)
  | .tick ms => [("op", "tick"), ("ms", toJson ms)]
  | .command inside => [("op", "command"), ("inside", toJson inside)]
  | .ended e => [("op", "ended"), ("end", toJson (endText e))]
  | .delete works => [("op", "delete"), ("works", toJson works)]
  | .release r => [("op", "release"), ("discard", toJson r.discard), ("running", toJson r.running),
      ("leaving", toJson r.leaving),
      ("root", toJson r.root), ("sub", toJson r.sub), ("canShip", toJson r.canShip), ("fresh", toJson r.fresh),
      ("marks", toJson r.marks), ("account", toJson r.account), ("owner", toJson r.owner)]

def drainEffect : Drain.Effect → Json
  | .ran => toJson ["ran"]
  | .kept since => toJson ["kept", toString since]
  | .audited deleted => toJson ["audited", if deleted then "deleted" else "kept"]
  | .noticed => toJson ["noticed"]
  | .deleted _ _ => toJson ["deleted"]
  | .deleteFailed => toJson ["deleteFailed"]

/-- An input that fits the gate three times in four, so runs reach their end. -/
def randomDrain (seed : Nat) (s : Drain.State) : Drain.Input :=
  let a := next seed
  let b := next a
  let bit := fun (n odds : Nat) => pick (Nat.repeat next n b) odds != 0
  let release := Drain.Input.release {
    discard := !bit 0 12, running := bit 1 4, leaving := !bit 9 12, root := bit 2 4, sub := bit 3 2,
    canShip := from_ (Nat.repeat next 4 b) [some true, some true, some true, some false, none],
    fresh := !bit 5 6, marks := bit 6 8, account := bit 7 2, owner := bit 8 4 }
  let ended := Drain.Input.ended (from_ a [.saved, .lost, .failed, .failed, .failed, .silent, .silent])
  match pick seed 8, s.gate with
  | 0, _ => .command (pick a 2 = 0)
  | 1, _ => .tick (from_ a [1, 1200000, 3599999, 3600000])
  | _, none => release
  | _, some (.closing _ _) => ended
  | _, some (.deleting _ _) => .delete (pick a 4 != 0)

def drainTrace (s : Drain.State) : Nat → Nat → List Json
  | 0, _ => []
  | n + 1, seed =>
    let i := randomDrain seed s
    let (s', effects) := Drain.step {} s i
    Json.mkObj (drainStep i ++ [("effects", toJson (effects.map drainEffect)),
      ("since", toJson s'.since)]) :: if s'.there then drainTrace s' n (next (next (next seed))) else []

/-- `sandbox cutover <count> <length> <seed>`. -/
def run (count length seed : Nat) : IO Unit := do
  for (name, settings, old, steps) in directed do
    IO.println (vector name settings old steps).compress
  for k in List.range count do
    let own := next (seed + k)
    let (settings, old) := randomStart own
    IO.println (vector s!"seed {seed + k}" settings old
      (randomRun (system {} settings old).init length (next own))).compress
  for k in List.range (2 * count) do
    IO.println (Json.mkObj [("kind", "drain"), ("name", toJson s!"drain {seed + k}"),
      ("steps", toJson (drainTrace {} 40 (next (next (seed + k)))))]).compress

end Spec.Sandbox.Cutover.Replay
