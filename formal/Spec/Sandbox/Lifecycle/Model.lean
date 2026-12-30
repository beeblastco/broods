import Spec.Statements

/-!
One workspace that is deleted, purged, restored and forked while requests are under way. The row is
Convex's, the disks are the file server's, and every request between them is a message that arrives late,
twice or never; one that was sent stays on its way for good. A crash is a call that takes no further step.
The workspace has one sandbox at a time, under one key. Mirrors `workspace/configs.ts`,
`config/routes/workspaces.ts`, `forkWorkspace`, `purgeDeleted`, `restore` and `applySaves` in
`aws/workspaceFiles.ts`, and core's mount tokens.
-/

namespace Spec.Sandbox.Lifecycle

abbrev DiskId := Nat
abbrev File := Nat

/-- What a workspace's row says. Only `live` is admitted anywhere; `creating` is a fork being made. -/
inductive Phase where
  | live
  | trash
  | creating
  | purging
  deriving DecidableEq, Repr

structure Row where
  phase : Phase
  /-- How often it was raised. In the code it is a time, of which only the order counts: `Lifecycle.Numbers`. -/
  fence : Nat
  /-- `deletedAt`, by Convex's clock. -/
  deletedAt : Nat := 0
  /-- The fence is an attempt's, so no pass was ever scheduled with it. -/
  trying : Bool := false
  deriving DecidableEq, Repr

/-- A mount token: its disk, its session and the time stamped on it. -/
structure Token where
  disk : DiskId
  sub : Nat
  stamp : Nat
  deriving DecidableEq, Repr

/-- A disk at the file server. It takes a token stamped at `from_` or later whose session is not ended. -/
structure Slot where
  trashed : Bool := false
  fence : Nat := 0
  files : List File := []
  from_ : Nat := 0
  ended : List Nat := []
  /-- It answers a save before the bucket has it. -/
  early : Bool := false
  deriving DecidableEq, Repr

/-- A request on its way to the file server. -/
inductive Msg where
  | delete (d : DiskId) (fence : Nat) (purge : Bool)
  | undelete (d : DiskId) (fence : Nat) (before : Nat)
  | create (d : DiskId)
  | put (d : DiskId) (f : File)
  | branch
  | endSession (t : Token)
  | saves (d : DiskId) (early : Bool)
  deriving DecidableEq, Repr

/-- A running call: a pass that deletes the disks, or an attempt (a restore or a fork) to go live.
`listed` is what the file server named when it was asked. -/
inductive Call where
  | pass (fence : Nat) (purge : Bool) (listed : Option (List DiskId))
  | attempt (fence : Nat) (before : Nat) (listed : Option (List DiskId))
  deriving DecidableEq, Repr

/-- A sandbox of the workspace, and the fence the row had when it was reserved. -/
structure Machine where
  id : Nat
  since : Nat
  deriving DecidableEq, Repr

/-- The guards. Each is on in the code, and a control turns one off. -/
structure Rules where
  /-- The file server refuses a delete or a restore with a lower fence than it saw. -/
  fences : Bool := true
  /-- A pass asks Convex for its row after it listed the disks, not before. -/
  looksAgain : Bool := true
  /-- A restore reaches the disks that are not in the trash too. -/
  reachesLive : Bool := true
  /-- A row goes live only when every disk answered. -/
  waits : Bool := true
  /-- A fork is not admitted anywhere before it is live. -/
  hidesForks : Bool := true
  /-- A purge that began can never be taken back. -/
  purgeEnds : Bool := true
  /-- A restore ends the tokens stamped at its time too, not only those before. -/
  strict : Bool := true
  /-- A restore looks at the stamps of the tokens it ends, as another machine's clock may be ahead. -/
  stamps : Bool := true
  /-- The end of the 7 days leaves a row alone while a restore of it is under way. -/
  sparesRestores : Bool := true
  /-- The list calls a token revoked only when the file server ended its session. -/
  serverFirst : Bool := true
  /-- A pass asks Convex for its row before it ends the sandbox it found. -/
  asksFirst : Bool := true
  /-- It names the sandbox it found, so one that took its key since is left alone. -/
  namesMachine : Bool := true
  /-- A run makes a disk that is safe, whatever setting it still holds. -/
  makesSafe : Bool := true
  /-- Core hands out a mount of a safe workspace only once its disk is safe. -/
  waitsForSafe : Bool := true

structure World where
  /-- Objects from before the file server, which a new disk takes in. -/
  old : DiskId → List File := fun _ => []
  /-- The checkpoint a fork is made from; none for a workspace that is no fork. -/
  checkpoint : Option (List File) := none

structure State where
  row : Option Row
  slots : DiskId → Option Slot := fun _ => none
  net : List Msg := []
  calls : Nat → Option Call := fun _ => none
  /-- The disks that answered a restore or a branch, with its fence. -/
  acks : List (DiskId × Nat) := []
  /-- The sessions the file server said it ended. -/
  endedAcks : List Token := []
  tokens : List Token := []
  revoked : List Token := []
  /-- The tokens the last delete marked revoked in the list, which were not so before. -/
  marked : List Token := []
  /-- Uploads whose caller was told that they are stored, while the workspace was live. -/
  confirmed : List (DiskId × File) := []
  /-- The user purged the workspace, or its 7 days in the trash ran out. -/
  asked : Bool := false
  /-- The workspace asks for fast saves. -/
  fast : Bool := false
  machine : Option Machine := none
  /-- What a pass that looked for the sandbox has still to end. -/
  ending : Nat → Option (Option Machine) := fun _ => none

inductive Input where
  /-- A plain delete, at this time of Convex's clock. -/
  | trash (now : Nat)
  | purge
  /-- A pass begins, with the fence of the row as it is; `list` and `claim` are its next steps. -/
  | pass (id : Nat)
  | restore (id : Nat)
  | list (id : Nat)
  | claim (id : Nat)
  /-- The attempt's row goes live. -/
  | publish (id : Nat)
  /-- The attempt was given up, by itself or by the job that finds a crashed one. -/
  | abandon (id : Nat)
  /-- The purge that gave this fence is through: its row goes, unless another purge came since. -/
  | drop (fence : Nat)
  /-- 7 days in the trash. -/
  | expire
  /-- The file server empties its trash. -/
  | serverExpire (d : DiskId)
  | upload (d : DiskId) (f : File)
  | read (d : DiskId)
  | mint (t : Token)
  | revoke (t : Token)
  | mark (t : Token)
  /-- Someone opens a connection with the token. -/
  | connect (t : Token)
  | choose (fast : Bool)
  /-- The config plane tells a disk what the workspace asks for now. -/
  | apply (d : DiskId)
  | reserve (m : Nat)
  /-- The sandbox ends by itself, or its user ends it. -/
  | release
  /-- A pass looks for the sandbox of the workspace, and `stop` has core end what it found. -/
  | look (id : Nat)
  | stop (id : Nat)
  /-- The nth message ever sent arrives, for the first time or again. -/
  | deliver (n : Nat)
  deriving DecidableEq, Repr

inductive Effect where
  | confirmed (d : DiskId) (f : File)
  | shown (d : DiskId) (files : List File)
  | opened (t : Token)
  | stopped (m : Machine)
  deriving DecidableEq, Repr

def State.phase (s : State) : Option Phase := s.row.map (·.phase)

def State.set (s : State) (d : DiskId) (slot : Option Slot) : State :=
  { s with slots := fun d' => if d' = d then slot else s.slots d' }

def State.call (s : State) (id : Nat) (c : Option Call) : State :=
  { s with calls := fun id' => if id' = id then c else s.calls id' }

/-- Whether a request of a user is let through: the row is live. -/
def State.admits (R : Rules) (s : State) : Bool :=
  match s.phase with
  | some .live => true
  | some .creating => !R.hidesForks
  | _ => false

/-- The first `tokens_from` that ends every token the trash marked, by whichever clock is ahead. -/
def endsAll (R : Rules) (deletedAt : Nat) (marked : List Token) : Nat :=
  (if R.stamps then (marked.map (·.stamp)).foldl max deletedAt else deletedAt) + (if R.strict then 1 else 0)

/-- A workspace that is there with no disk yet, or a fork whose branch request was just sent. -/
def World.init (w : World) : State :=
  match w.checkpoint with
  | none => { row := some { phase := .live, fence := 0 } }
  | some _ =>
    { row := some { phase := .creating, fence := 0, trying := true }, net := [.branch]
      calls := fun id => if id = 0 then some (.attempt 0 0 (some [0])) else none }

/-- The file server takes one message. A create or a branch never touches a disk that is there. -/
def arrive (R : Rules) (w : World) (s : State) : Msg → State × List Effect
  | .delete d fence purge =>
    match s.slots d with
    | none => (s, [])
    | some slot =>
      if R.fences && fence < slot.fence then (s, [])
      else if purge then (s.set d none, [])
      else (s.set d (some { slot with trashed := true, fence := max fence slot.fence }), [])
  | .undelete d fence before =>
    match s.slots d with
    | none => (s, [])
    | some slot =>
      if R.fences && fence < slot.fence then (s, [])
      else
        let slot := { slot with trashed := false, fence := max fence slot.fence, from_ := max before slot.from_ }
        ({ s.set d (some slot) with acks := (d, fence) :: s.acks }, [])
  | .create d =>
    match s.slots d with
    -- Without the guard it is made by the fast setting of a run that is behind.
    | none => (s.set d (some { files := w.old d, early := !R.makesSafe }), [])
    | some _ => (s, [])
  | .put d f =>
    match s.slots d with
    | some slot =>
      if slot.trashed then (s, [])
      else
        let next := s.set d (some { slot with files := f :: slot.files })
        if s.admits R then ({ next with confirmed := (d, f) :: s.confirmed }, [.confirmed d f]) else (next, [])
    | none => (s, [])
  | .branch =>
    match s.slots 0, w.checkpoint with
    | none, some files => ({ s.set 0 (some { files := files }) with acks := (0, 0) :: s.acks }, [])
    | _, _ => (s, [])
  | .endSession t =>
    match s.slots t.disk with
    | some slot =>
      if slot.trashed then (s, [])
      else ({ s.set t.disk (some { slot with ended := t.sub :: slot.ended }) with endedAcks := t :: s.endedAcks }, [])
    | none => (s, [])
  | .saves d early =>
    match s.slots d with
    | some slot => if slot.trashed then (s, []) else (s.set d (some { slot with early := early }), [])
    | none => (s, [])

/-- The disks a call works on: a pass that only trashes leaves out those in the trash already. The ids
come with the input's step from `known`, the ids any message or token ever named. -/
def known (s : State) : List DiskId :=
  (s.net.filterMap fun
    | .create d => some d
    | .branch => some 0
    | _ => none).eraseDups

def there (s : State) (withTrash withLive : Bool) : List DiskId :=
  (known s).filter fun d =>
    match s.slots d with
    | some slot => if slot.trashed then withTrash else withLive
    | none => false

def step (R : Rules) (w : World) (s : State) : Input → State × List Effect
  | .trash now =>
    match s.row with
    | some row =>
      if row.phase = .live then
        ({ s with
            row := some { phase := .trash, fence := row.fence + 1, deletedAt := now }
            revoked := s.tokens ++ s.revoked, marked := s.tokens.filter (· ∉ s.revoked) }, [])
      else (s, [])
    | none => (s, [])
  | .purge =>
    match s.row with
    | some row =>
      if row.phase ≠ .creating then
        ({ s with
            row := some { row with phase := .purging, fence := row.fence + 1, trying := false }
            revoked := s.tokens ++ s.revoked, asked := true }, [])
      else (s, [])
    | none => (s, [])
  | .pass id =>
    match s.calls id, s.row with
    | none, some row =>
      if (row.phase = .trash ∨ row.phase = .purging) ∧ row.trying = false then
        ({ s.call id (some (.pass row.fence (row.phase = .purging) none)) with
            ending := fun id' => if id' = id then none else s.ending id' }, [])
      else (s, [])
    | _, _ => (s, [])
  | .restore id =>
    match s.calls id, s.row with
    | none, some row =>
      if row.phase = .trash ∨ (row.phase = .purging ∧ R.purgeEnds = false) then
        ({ s.call id (some (.attempt (row.fence + 1) (endsAll R row.deletedAt s.marked) none)) with
            row := some { row with phase := .trash, fence := row.fence + 1, trying := true } }, [])
      else (s, [])
    | _, _ => (s, [])
  | .list id =>
    match s.calls id with
    | some (.pass fence purge none) =>
      let ids := there s purge true
      -- The sandbox ends and saves before the disks go.
      if s.ending id ≠ some none ∧ (s.machine ≠ none ∨ s.ending id ≠ none) then (s, [])
      else if R.looksAgain then (s.call id (some (.pass fence purge (some ids))), [])
      else ({ s.call id none with net := s.net ++ ids.map (.delete · fence purge) }, [])
    | some (.attempt fence before none) =>
      let ids := there s true R.reachesLive
      ({ s.call id (some (.attempt fence before (some ids))) with
          net := s.net ++ ids.map (.undelete · fence before) }, [])
    | _ => (s, [])
  | .claim id =>
    match s.calls id with
    | some (.pass fence purge (some ids)) =>
      if s.row.all (·.fence = fence) then ({ s.call id none with net := s.net ++ ids.map (.delete · fence purge) }, [])
      else (s.call id none, [])
    | _ => (s, [])
  | .publish id =>
    match s.calls id, s.row with
    | some (.attempt fence _ (some ids)), some row =>
      let answered := ids.all fun d => s.acks.contains (d, fence)
      if row.fence = fence ∧ (row.phase = .trash ∨ row.phase = .creating) ∧ (answered ∨ R.waits = false) then
        ({ s.call id none with row := some { row with phase := .live } }, [])
      else (s, [])
    | _, _ => (s, [])
  | .abandon id =>
    match s.calls id, s.row with
    | some (.attempt fence _ _), some row =>
      if row.fence = fence ∧ row.phase = .trash then
        ({ s.call id none with row := some { row with fence := fence + 1, trying := false } }, [])
      else if row.fence = fence ∧ row.phase = .creating then
        ({ s.call id none with row := some { row with phase := .purging, fence := fence + 1, trying := false } }, [])
      else (s.call id none, [])
    | _, _ => (s, [])
  | .drop fence =>
    if s.phase = some .purging ∧ s.row.all (·.fence = fence) then ({ s with row := none }, []) else (s, [])
  | .expire =>
    match s.row with
    | some row =>
      if row.phase = .trash ∧ (row.trying = false ∨ R.sparesRestores = false) then
        ({ s with row := none, asked := true }, [])
      else (s, [])
    | none => (s, [])
  -- A12: the row's 7 days are over before the disk's.
  | .serverExpire d =>
    match s.phase, s.slots d with
    | none, some slot | some .purging, some slot => if slot.trashed then (s.set d none, []) else (s, [])
    | _, _ => (s, [])
  | .upload d f =>
    if s.admits R then ({ s with net := s.net ++ [.create d, .put d f] }, []) else (s, [])
  | .read d =>
    match s.admits R, s.slots d with
    | true, some slot => if slot.trashed then (s, []) else (s, [.shown d slot.files])
    | _, _ => (s, [])
  | .mint t =>
    match s.phase, s.slots t.disk with
    | some .live, some slot =>
      if slot.from_ ≤ t.stamp ∧ slot.trashed = false then
        let early := slot.early && (s.fast || !R.waitsForSafe)
        ({ s.set t.disk (some { slot with early := early }) with tokens := t :: s.tokens }, [])
      else (s, [])
    | _, _ => (s, [])
  | .revoke t => if s.tokens.contains t then ({ s with net := s.net ++ [.endSession t] }, []) else (s, [])
  | .mark t =>
    if s.endedAcks.contains t ∨ (R.serverFirst = false ∧ s.tokens.contains t) then
      ({ s with revoked := t :: s.revoked }, [])
    else (s, [])
  | .connect t =>
    match s.slots t.disk with
    | some slot =>
      if slot.trashed = false ∧ slot.from_ ≤ t.stamp ∧ t.sub ∉ slot.ended then (s, [.opened t]) else (s, [])
    | none => (s, [])
  | .choose fast => if s.phase = some .live then ({ s with fast := fast }, []) else (s, [])
  | .apply d => if s.phase = some .live then ({ s with net := s.net ++ [.saves d s.fast] }, []) else (s, [])
  | .reserve m =>
    match s.row, s.machine with
    | some row, none => if row.phase = .live then ({ s with machine := some ⟨m, row.fence⟩ }, []) else (s, [])
    | _, _ => (s, [])
  | .release => ({ s with machine := none }, [])
  | .look id =>
    match s.calls id, s.ending id with
    | some (.pass fence _ none), none =>
      let found := if R.asksFirst ∧ ¬ s.row.all (·.fence = fence) then none else s.machine
      ({ s with ending := fun id' => if id' = id then some found else s.ending id' }, [])
    | _, _ => (s, [])
  | .stop id =>
    match s.calls id, s.ending id with
    | some (.pass _ _ none), some (some found) =>
      let s' := { s with ending := fun id' => if id' = id then some none else s.ending id' }
      match s.machine with
      | some m => if m = found ∨ R.namesMachine = false then ({ s' with machine := none }, [.stopped m]) else (s', [])
      | none => (s', [])
    | _, _ => (s, [])
  | .deliver n =>
    match s.net[n]? with
    | some m => arrive R w s m
    | none => (s, [])

def system (R : Rules) (w : World) : System where
  State := State
  Input := Input
  Effect := Effect
  init := w.init
  step := step R w

end Spec.Sandbox.Lifecycle
