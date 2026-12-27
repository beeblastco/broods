import Spec.Kit

/-!
The end of one sandbox: `deleteSaved` and `drain` in `sandbox/release-drain.ts`, with the gate of
`closeSandbox` that holds commands back. The model, then its invariant.
-/

namespace Spec.Sandbox.Cutover.Drain

/-- `UNSAVED_GIVE_UP_MS`. -/
def giveUpMs : Nat := 3600000

/-- What `file-system session down` answers: 0, `WRITES_LOST_EXIT`, any other exit, or nothing. -/
inductive End where
  | saved
  | lost
  | failed
  | silent
  deriving DecidableEq, Repr

/-- One release and the world it meets. `running` is whether the sandbox runs, `leaving` whether its
provider is already deleting it, `root` and `sub` whether the mount is known, `canShip` what `mountCanShip` says, none when it fails. `fresh` is a caller
that passes now as `unsavedSince`; `marks` is whether Convex takes `markSandboxUnsaved`. -/
structure Release where
  discard : Bool := false
  running : Bool := true
  leaving : Bool := false
  root : Bool := true
  sub : Bool := false
  canShip : Option Bool := some true
  fresh : Bool := false
  marks : Bool := true
  account : Bool := true
  owner : Bool := true
  deriving DecidableEq, Repr

/-- Why a sandbox may be deleted. -/
inductive Why where
  | discarded
  | stopped
  | saved
  | noMount
  | lost
  | cannotShip
  | gaveUp (since : Nat)
  deriving DecidableEq, Repr

/-- `closing` holds new commands back while those inside end, since `asked`; `deleting` is after the drain. -/
inductive Gate where
  | closing (r : Release) (asked : Nat)
  | deleting (why : Why) (audited : Bool)
  deriving DecidableEq, Repr

/-- `unsaved` is what no drain saved yet, and `since` the reservation's `unsavedSince`. -/
structure State where
  there : Bool := true
  unsaved : Bool := false
  since : Option Nat := none
  now : Nat := 0
  gate : Option Gate := none
  deriving DecidableEq, Repr

inductive Input where
  | tick (ms : Nat)
  /-- A command writes to the workspace. A new one also clears the reservation's mark. -/
  | command (inside : Bool)
  | release (r : Release)
  | ended (e : End)
  | delete (works : Bool)
  deriving DecidableEq, Repr

inductive Effect where
  | ran
  | kept (since : Nat)
  | audited (deleted : Bool)
  | noticed
  | deleted (why : Why) (audited : Bool)
  | deleteFailed
  deriving DecidableEq, Repr

/-- `gated` is `closeSandbox`; without it a command enters while the sandbox goes. `drains` is the drain,
and `starts` whether a stopped sandbox with a mount is started for it. -/
structure Rules where
  gated : Bool := true
  drains : Bool := true
  starts : Bool := true

/-- `drain`: the reason the delete may go on, or since when the sandbox is kept. -/
def verdict (r : Release) (asked : Nat) (s : State) : End → Why ⊕ Nat
  | .saved => .inl .saved
  | e =>
    if e = .silent && !r.root && !r.sub then .inl .noMount
    else if e = .lost then .inl .lost
    else if r.root && r.canShip = some false then .inl .cannotShip
    else
      let since := if r.fresh then asked else if r.marks then s.since.getD s.now else s.now
      if s.now - since < giveUpMs then .inr since else .inl (.gaveUp since)

/-- Whether `open` answers nothing to drain. -/
def idle (R : Rules) (r : Release) : Bool :=
  r.leaving || (!r.running && !(R.starts && (r.root || r.sub)))

/-- Whether a delete for this reason loses writes, so an audit event and a notice say so. -/
def Why.loses : Why → Bool
  | .lost | .cannotShip | .gaveUp _ => true
  | _ => false

def step (R : Rules) (s : State) : Input → State × List Effect
  | .tick ms => ({ s with now := s.now + ms }, [])
  | .command inside =>
    match s.gate with
    | none => if s.there then ({ s with unsaved := true, since := none }, [.ran]) else (s, [])
    | some (.closing _ _) => if inside || !R.gated then ({ s with unsaved := true }, [.ran]) else (s, [])
    | some (.deleting why _) =>
      if R.gated && why != .discarded then (s, []) else ({ s with unsaved := true, since := none }, [.ran])
  | .release r =>
    if !s.there || s.gate.isSome then (s, [])
    else if r.discard then ({ s with gate := some (.deleting .discarded false) }, [])
    else ({ s with gate := some (.closing r s.now) }, [])
  | .ended e =>
    match s.gate with
    | some (.closing r asked) =>
      if idle R r then ({ s with gate := some (.deleting .stopped false) }, [])
      else if !R.drains then ({ s with gate := some (.deleting .saved false) }, [])
      else
        let marked := if !r.fresh && r.marks then some (s.since.getD s.now) else s.since
        match verdict r asked s e with
        | .inr since =>
          ({ s with gate := none, since := marked },
            (if r.account then [.audited false] else []) ++ [.kept since])
        | .inl .saved => ({ s with unsaved := false, gate := some (.deleting .saved false) }, [])
        | .inl why =>
          let audit := why.loses && (r.account || r.owner)
          ({ s with gate := some (.deleting why audit), since := if why.loses then marked else s.since },
            (if audit then [.audited true] else []) ++ (if why.loses then [.noticed] else []))
    | _ => (s, [])
  | .delete works =>
    match s.gate with
    | some (.deleting why audited) =>
      if works then ({ s with there := false, gate := none }, [.deleted why audited])
      else ({ s with gate := none }, [.deleteFailed])
    | _ => (s, [])

def system (R : Rules) : System where
  State := State
  Input := Input
  Effect := Effect
  init := {}
  step := step R

/-- A10: the caller does not throw the work away, the provider is not already deleting the sandbox, one
with a workspace has its mount on record, and the release knows whose sandbox it is. -/
def Fits : Input → Prop
  | .release r => r.discard = false ∧ r.leaving = false ∧ (r.root = true ∨ r.sub = true) ∧
      (r.account = true ∨ r.owner = true)
  | _ => True

/-- What holds of a release on its way. -/
def Inv (s : State) : Prop :=
  match s.gate with
  | none => True
  | some (.closing r _) => Fits (.release r)
  | some (.deleting why audited) => (why = .saved ∧ s.unsaved = false) ∨
      (audited = true ∧ (why = .lost ∨ why = .cannotShip ∨
        ∃ since, why = .gaveUp since ∧ since + giveUpMs ≤ s.now))

theorem step_inv {s : State} (h : Inv s) (i : Input) (fits : Fits i) : Inv (step {} s i).1 := by
  cases i with
  | tick ms =>
    unfold Inv at h ⊢
    simp only [step]
    split at h
    · simp_all
    · simp_all
    · rcases h with h | ⟨a, h | h | ⟨t, e, l⟩⟩
      · exact Or.inl h
      · exact Or.inr ⟨a, Or.inl h⟩
      · exact Or.inr ⟨a, Or.inr (Or.inl h)⟩
      · exact Or.inr ⟨a, Or.inr (Or.inr ⟨t, e, by omega⟩)⟩
  | command inside =>
    rcases g : s.gate with _ | (⟨r, asked⟩ | ⟨why, a⟩)
    · simp only [step, g]; split <;> simp [Inv, g]
    · simp only [step, g]
      split <;> simpa [Inv, g] using h
    · have held : why ≠ .discarded := by
        rintro rfl; simp [Inv, g] at h
      simpa [step, g, held] using h
  | release r =>
    simp only [step, fits.1, Bool.false_eq_true, ite_false]
    split
    · exact h
    · exact fits
  | ended e =>
    rcases g : s.gate with _ | (⟨r, asked⟩ | ⟨why, a⟩)
    · simpa only [step, g] using h
    · have ok : Fits (.release r) := by simpa [Inv, g] using h
      have known : (r.account || r.owner) = true := by simpa using ok.2.2.2
      have mount : ¬ (r.root = false ∧ r.sub = false) := by
        rcases ok.2.2.1 with m | m <;> simp [m]
      have opens : idle {} r = false := by
        rcases ok.2.2.1 with m | m <;> simp [idle, ok.2.1, m]
      simp only [step, g, opens, Bool.not_true, Bool.false_eq_true, ite_false]
      have lose : ∀ why, verdict r asked s e = .inl why → why = .saved ∨ why = .lost ∨ why = .cannotShip ∨
          ∃ since, why = .gaveUp since ∧ since + giveUpMs ≤ s.now := by
        intro why hv
        unfold verdict at hv
        split at hv
        · cases hv; exact Or.inl rfl
        · split at hv
          · rename_i bare
            simp only [Bool.and_eq_true, Bool.not_eq_true'] at bare
            exact absurd ⟨bare.1.2, bare.2⟩ mount
          · dsimp only at hv
            generalize (if r.fresh = true then asked else if r.marks = true then s.since.getD s.now else s.now) = since at hv
            repeat' split at hv
            all_goals cases hv
            · exact Or.inr (Or.inl rfl)
            · exact Or.inr (Or.inr (Or.inl rfl))
            · refine Or.inr (Or.inr (Or.inr ⟨_, rfl, ?_⟩))
              have : giveUpMs = 3600000 := rfl
              omega
      split
      · trivial
      · exact Or.inl ⟨rfl, rfl⟩
      · rename_i why no hv
        have w := (lose why hv).resolve_left (by rintro rfl; exact no rfl)
        have loses : why.loses = true := by rcases w with rfl | rfl | ⟨_, rfl, _⟩ <;> rfl
        exact Or.inr ⟨by simp only [loses, known, Bool.and_self], w⟩
    · simpa only [step, g] using h
  | delete works =>
    rcases g : s.gate with _ | (⟨r, asked⟩ | ⟨why, a⟩)
    · simpa only [step, g] using h
    · simpa only [step, g] using h
    · simp only [step, g]
      split <;> trivial

theorem run_inv (trace : List Input) : ∀ s, Inv s → (∀ i ∈ trace, Fits i) →
    Inv ((system {}).runFrom s trace).1 := by
  induction trace with
  | nil => intro s h _; exact h
  | cons i rest ih =>
    intro s h fits
    exact ih _ (step_inv h i (fits i List.mem_cons_self)) fun j hj => fits j (List.mem_cons_of_mem _ hj)

/-- A delete marked as audited had its audit event sent. -/
theorem audited_sent (rev : List (system {}).Input) : ∀ why, ((system {}).final rev.reverse).gate = some (.deleting why true) →
    Effect.audited true ∈ (system {}).effects rev.reverse := by
  induction rev with
  | nil => intro why h; cases h
  | cons i rest ih =>
    intro why h
    rw [List.reverse_cons, System.final_snoc] at h
    rw [List.reverse_cons, System.effects_snoc]
    refine List.mem_append.2 ?_
    generalize (system {}).final rest.reverse = s at ih h ⊢
    revert h
    show (step {} s i).1.gate = _ → _ ∨ _ ∈ (step {} s i).2
    cases i with
    | tick ms => intro h; exact Or.inl (ih why h)
    | command inside =>
      rcases g : s.gate with _ | (⟨r, asked⟩ | ⟨why', a⟩)
      · simp only [step, g]; split <;> (intro h; simp [g] at h)
      · simp only [step, g]; split <;> (intro h; simp [g] at h)
      · simp only [step, g]
        split
        · intro h; exact Or.inl (ih why h)
        · intro h; cases h; exact Or.inl (ih _ g)
    | release r =>
      simp only [step]
      split
      · intro h; exact Or.inl (ih why h)
      · split <;> (intro h; simp at h)
    | ended e =>
      rcases g : s.gate with _ | (⟨r, asked⟩ | ⟨why', a⟩)
      · simp only [step, g]; intro h; cases h
      · simp only [step, g]
        split
        · intro h; simp at h
        · simp only [Bool.not_true, Bool.false_eq_true, ite_false]
          split
          · intro h; simp at h
          · intro h; simp at h
          · intro h
            simp only [Option.some.injEq, Gate.deleting.injEq] at h
            exact Or.inr (by simp [h.2])
      · simp only [step, g]; intro h; cases h; exact Or.inl (ih _ g)
    | delete works =>
      rcases g : s.gate with _ | (⟨r, asked⟩ | ⟨why', a⟩)
      · simp only [step, g]; intro h; cases h
      · simp only [step, g]; intro h; cases h
      · simp only [step, g]; split <;> (intro h; cases h)

theorem unsaved_waits (trace : List (system {}).Input) (fits : ∀ i ∈ trace, Fits i) (i : Input) (why : Why)
    (audited : Bool) (gone : Effect.deleted why audited ∈ (step {} ((system {}).final trace) i).2)
    (unsaved : ((system {}).final trace).unsaved = true) :
    Effect.audited true ∈ (system {}).effects trace ∧ (why = .lost ∨ why = .cannotShip ∨
      ∃ since, why = .gaveUp since ∧ since + giveUpMs ≤ ((system {}).final trace).now) := by
  have inv : Inv ((system {}).final trace) := run_inv trace {} trivial fits
  have sent := audited_sent trace.reverse
  rw [List.reverse_reverse] at sent
  generalize (system {}).final trace = s at inv sent gone unsaved ⊢
  have gate : s.gate = some (.deleting why audited) := by
    cases i with
    | delete works =>
      rcases g : s.gate with _ | (⟨r, asked⟩ | ⟨why', a⟩) <;> simp only [step, g] at gone
      · cases gone
      · cases gone
      · split at gone <;> simp at gone
        rw [gone.1, gone.2]
    | ended e =>
      rcases g : s.gate with _ | (⟨r, asked⟩ | ⟨why', a⟩) <;> simp only [step, g] at gone
      · cases gone
      · repeat' split at gone
        all_goals simp at gone
      · cases gone
    | _ =>
      simp only [step] at gone
      repeat' split at gone
      all_goals simp at gone
  simp only [Inv, gate] at inv
  rcases inv with ⟨_, saved⟩ | ⟨a, w⟩
  · rw [unsaved] at saved; cases saved
  · exact ⟨sent why (by rw [gate, a]), w⟩

end Spec.Sandbox.Cutover.Drain
