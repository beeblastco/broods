import Spec.Statements

/-!
The folders of one workspace whose conversations close while the workspace is deleted and restored. A close
purges its folder for good, by a request that names the workspace's fence and may arrive at any time later. A
delete counts the disks it put in the trash, and a restore refuses when it finds fewer that can come back.
Mirrors `deleteClosedFolder` in core, `destroyFileSystemWorkspace`, `claimDelete` and
`undeleteFileSystemWorkspace`. Deletes from before a restore are in `Lifecycle.Model`.
-/

namespace Spec.Sandbox.Lifecycle.Closing

inductive Place where
  | live
  | trashed
  /-- Its purge began: it is in the trash still and never comes back. -/
  | purging
  deriving DecidableEq, Repr

structure Disk where
  place : Place := .live
  /-- The highest fence it took. -/
  fence : Nat := 0
  deriving DecidableEq, Repr

def Disk.comesBack (d : Option Disk) : Bool := d.any (·.place ≠ .purging)

/-- The guards. Each is on in the code, and a control turns one off. -/
structure Rules where
  /-- A close names the fence its workspace had, and the file server refuses a lower one than it took. -/
  fenced : Bool := true
  /-- A delete counts a disk once the file server put it in the trash, not when it lists it. -/
  confirms : Bool := true

structure State where
  disks : Nat → Option Disk := fun _ => none
  /-- The purges of closes, on their way for good: the folder and the fence. -/
  closes : List (Nat × Nat) := []
  isLive : Bool := true
  fence : Nat := 0
  /-- The fence it had when it was live last. -/
  last : Nat := 0
  /-- The disks that a pass of this delete put in the trash. -/
  counted : Nat → Bool := fun _ => false
  /-- `trashedDisks` of the row. -/
  count : Nat := 0

inductive Input where
  | write (d : Nat)
  | close (d : Nat)
  /-- The nth purge of a close arrives, for the first time or again. -/
  | arrive (n : Nat)
  /-- The file server ends a purge. -/
  | purged (d : Nat)
  | trash
  /-- A pass of this delete deletes the disk, by the fence it was scheduled with. -/
  | delete (d fence : Nat)
  /-- The pass that deleted `mine` tells the row how many they are. -/
  | claim (mine : List Nat)
  /-- A restore begins, or one that died is given up: the fence rises. -/
  | attempt
  | undelete (d fence : Nat)
  | publish
  deriving DecidableEq, Repr

def State.put (s : State) (d : Nat) (disk : Option Disk) : State :=
  { s with disks := fun d' => if d' = d then disk else s.disks d' }

def State.countIn (s : State) (d : Nat) : State :=
  { s with counted := fun d' => d' = d || s.counted d' }

/-- How many of the workspace's `n` folders can come back. -/
def State.found (s : State) (n : Nat) : Nat := (List.range n).countP fun d => Disk.comesBack (s.disks d)

/-- A pass or a restore of the delete under way. -/
def State.takes (s : State) (fence : Nat) : Prop := s.isLive = false ∧ s.last < fence ∧ fence ≤ s.fence

instance (s : State) (fence : Nat) : Decidable (s.takes fence) := inferInstanceAs (Decidable (_ ∧ _ ∧ _))

def step (R : Rules) (n : Nat) (s : State) : Input → State
  | .write d => if s.isLive ∧ s.disks d = none then s.put d (some {}) else s
  | .close d => if s.isLive then { s with closes := s.closes ++ [(d, s.fence)] } else s
  | .arrive i =>
    match s.closes[i]? with
    | none => s
    | some (d, fence) =>
      match s.disks d with
      | none => s
      | some disk => if R.fenced ∧ fence < disk.fence then s else s.put d (some { disk with place := .purging })
  | .purged d => if (s.disks d).any (·.place = .purging) then s.put d none else s
  | .trash => if s.isLive then { s with isLive := false, fence := s.fence + 1 } else s
  | .delete d fence =>
    if s.takes fence then
      match s.disks d with
      | none => if R.confirms then s else s.countIn d
      | some disk =>
        if disk.place = .purging ∨ fence < disk.fence then (if R.confirms then s else s.countIn d)
        else (s.put d (some { place := .trashed, fence := fence })).countIn d
    else s
  | .claim mine =>
    if !s.isLive ∧ mine.all s.counted then
      { s with count := max s.count ((List.range n).countP mine.contains) }
    else s
  | .attempt => if s.isLive then s else { s with fence := s.fence + 1 }
  | .undelete d fence =>
    match s.disks d with
    | some disk =>
      if s.takes fence ∧ disk.place ≠ .purging ∧ disk.fence ≤ fence then s.put d (some { place := .live, fence := fence })
      else s
    | none => s
  | .publish =>
    if s.isLive then s else { s with isLive := true, last := s.fence, counted := fun _ => false, count := 0 }

def after (R : Rules) (n : Nat) (trace : List Input) : State := trace.foldl (step R n) {}

/-- What holds after every step: closes are older than the delete, and what it counted took its fence. -/
structure Good (n : Nat) (s : State) : Prop where
  last : s.last ≤ s.fence
  live : s.isLive = true → s.last = s.fence ∧ s.count = 0 ∧ ∀ d, s.counted d = false
  old : ∀ c ∈ s.closes, c.2 ≤ s.last
  safe : ∀ d, s.counted d = true → ∃ disk, s.disks d = some disk ∧ disk.place ≠ .purging ∧ s.last < disk.fence
  count : s.count ≤ (List.range n).countP s.counted

theorem good_step {n : Nat} {s : State} (g : Good n s) (i : Input) : Good n (step {} n s i) := by
  obtain ⟨hl, hv, ho, hs, hc⟩ := g
  have more (d : Nat) : (List.range n).countP s.counted ≤ (List.range n).countP (s.countIn d).counted :=
    List.countP_mono_left fun _ _ h => by simp [State.countIn, h]
  cases i with
  | claim mine =>
    simp only [step]
    split
    · rename_i h
      refine ⟨hl, by grind, ho, hs, Nat.max_le.2 ⟨hc, List.countP_mono_left fun d _ m => ?_⟩⟩
      simp only [List.all_eq_true] at h
      exact h.2 d (by simpa using m)
    · exact ⟨hl, hv, ho, hs, hc⟩
  | delete d fence =>
    simp only [step]
    split
    · rename_i h
      obtain ⟨h₁, h₂, h₃⟩ := h
      split
      · exact ⟨hl, hv, ho, hs, hc⟩
      · split
        · exact ⟨hl, hv, ho, hs, hc⟩
        · refine ⟨hl, by simp [State.countIn, State.put, h₁], ho, ?_, Nat.le_trans hc (more d)⟩
          intro d' h
          simp only [State.countIn, State.put] at h ⊢
          by_cases e : d' = d
          · exact ⟨_, ite_eq_left e, by simp, h₂⟩
          · simp only [e, ite_false]
            exact hs d' (by simpa [e] using h)
    · exact ⟨hl, hv, ho, hs, hc⟩
  | arrive i =>
    simp only [step]
    split
    · exact ⟨hl, hv, ho, hs, hc⟩
    · rename_i d fence h
      have := ho _ (List.mem_of_getElem? h)
      split
      · exact ⟨hl, hv, ho, hs, hc⟩
      · split
        · exact ⟨hl, hv, ho, hs, hc⟩
        · refine ⟨hl, hv, ho, ?_, hc⟩
          intro d' c
          obtain ⟨disk, e, p, q⟩ := hs d' c
          exact ⟨disk, by simp only [State.put]; grind, p, q⟩
  | _ =>
    simp only [step]
    repeat' split
    all_goals first
      | exact ⟨hl, hv, ho, hs, hc⟩
      | constructor <;> simp only [State.put] at * <;> grind

theorem good (n : Nat) (trace : List Input) : Good n (after {} n trace) := by
  have go (s : State) (g : Good n s) : Good n (trace.foldl (step {} n) s) := by
    induction trace generalizing s with
    | nil => exact g
    | cons i rest ih => exact ih _ (good_step g i)
  exact go {} ⟨Nat.le_refl _, by simp, by simp, by simp, by simp⟩

/-! Each guard turned off once. -/

/-- The folder's conversation closes, and the workspace is deleted: the pass is through, the purge under way. -/
def closing : List Input := [.write 0, .write 1, .close 1, .trash, .delete 0 1, .delete 1 1, .claim [0, 1]]

/-- A restore brought folder 1 back and died, and then the purge arrives. -/
def died : List Input := closing ++ [.attempt, .undelete 1 2, .attempt, .arrive 0]

theorem old_close_is_refused : ((after {} 2 died).count, (after {} 2 died).found 2) = (2, 2) := by decide

theorem unfenced_close_blocks_the_restore :
    ((after { fenced := false } 2 died).count, (after { fenced := false } 2 died).found 2) = (2, 1) := by decide

/-- The purge arrives between the pass's look and its delete. -/
def between : List Input := [.write 0, .write 1, .close 1, .trash, .arrive 0, .delete 0 1, .delete 1 1, .claim [0, 1], .claim [0]]

theorem purged_disk_is_not_counted : ((after {} 2 between).count, (after {} 2 between).found 2) = (1, 1) := by decide

theorem counted_when_listed_blocks_the_restore :
    ((after { confirms := false } 2 between).count, (after { confirms := false } 2 between).found 2) = (2, 1) := by decide

end Spec.Sandbox.Lifecycle.Closing
