import Spec.Sandbox.Cutover.Answers

/-! Lemmas for `Cutover/Theorems.lean`: a cleanup of a conversation takes only the state of the folder that it
looked at, before any message that came since. -/

namespace Spec.Sandbox.Cutover.Proofs

open Spec.Sandbox.Cutover

/-- What a cleanup of a conversation knows of its disk: never more than there is, and nothing of after the
first message since. -/
structure Looked (s : State) (c : Cleanup) : Prop where
  seen : ∀ m, c.seen = some m → UpTo m (s.marks c.folder)
  reopened : ∀ m, c.reopened = some m → UpTo m (s.marks c.folder)
  before : ∀ m m', c.seen = some m → c.reopened = some m' → UpTo m m'
  aimed : ∀ folders, c.next = .drop folders → c.seen ≠ none ∧ folders = [c.folder]

/-- The cleanups of `t` are those of `s`, but `id`, which is as `c` but for the parts that `Looked` allows. -/
def Goes (s : State) (id : Nat) (c : Cleanup) (t : State) : Prop :=
  ∀ i c', t.cleanups i = some c' → (i ≠ id ∧ s.cleanups i = some c') ∨
    (i = id ∧ c'.folder = c.folder ∧ c'.account = c.account ∧ c'.reopened = c.reopened ∧ c'.seen = c.seen ∧
      ∀ folders, c'.next = .drop folders → c.account = false → c.seen ≠ none ∧ folders = [c.folder])

theorem close_goes (s : State) (id : Nat) (c : Cleanup) (e : Effect) : Goes s id c (s.close id e).1 := by
  intro i c' hc
  by_cases same : i = id
  · subst same; simp [State.close, set_same] at hc
  · simp only [State.close, set_other _ _ same] at hc; exact Or.inl ⟨same, hc⟩

theorem sweeps_goes (s : State) (id : Nat) (c c' : Cleanup) (next : Sweep)
    (as : c'.folder = c.folder ∧ c'.account = c.account ∧ c'.reopened = c.reopened ∧ c'.seen = c.seen)
    (aimed : ∀ folders, next = .drop folders → c.account = false → c.seen ≠ none ∧ folders = [c.folder]) :
    Goes s id c (s.sweeps id c' next).1 := by
  intro i d hd
  by_cases same : i = id
  · subst same
    simp only [State.sweeps, set_same, Option.some.injEq] at hd
    subst hd
    exact Or.inr ⟨rfl, as.1, as.2.1, as.2.2.1, as.2.2.2, aimed⟩
  · simp only [State.sweeps, set_other _ _ same] at hd; exact Or.inl ⟨same, hd⟩

theorem objectsGone_goes (s : State) (id : Nat) (c c' : Cleanup)
    (as : c'.folder = c.folder ∧ c'.account = c.account ∧ c'.reopened = c.reopened ∧ c'.seen = c.seen) :
    Goes s id c (objectsGone {} s id c').1 := by
  simp only [objectsGone, Bool.not_true, Bool.false_eq_true, ite_false]
  split
  · rename_i h
    refine sweeps_goes { s with sent := _ } id c c' _ as fun folders e acc => ?_
    rw [← as.2.1] at acc
    simp only [acc, Bool.false_or, Bool.false_eq_true, ite_false, Sweep.drop.injEq] at h e
    exact ⟨by rw [← as.2.2.2]; exact Option.isSome_iff_ne_none.1 h, by rw [← e, as.1]⟩
  · exact sweeps_goes s id c c' _ as fun _ e => by cases e

theorem sweepKeys_goes (s : State) (id : Nat) (c c' : Cleanup)
    (as : c'.folder = c.folder ∧ c'.account = c.account ∧ c'.reopened = c.reopened ∧ c'.seen = c.seen) :
    Goes s id c (sweepKeys {} s id c').1 := by
  unfold sweepKeys objectsStay
  dsimp only
  split
  · exact close_goes s id c _
  · exact sweeps_goes s id c c' _ as fun _ e => by cases e

theorem sweepStart_goes (s : State) (id : Nat) (c c' : Cleanup)
    (as : c'.folder = c.folder ∧ c'.account = c.account ∧ c'.reopened = c.reopened ∧ c'.seen = c.seen) :
    Goes s id c (sweepStart {} s id c').1 := by
  unfold sweepStart
  dsimp only
  split
  · exact objectsGone_goes s id c c' as
  · exact sweepKeys_goes s id c _ as

theorem sweepObjects_goes (s : State) (id : Nat) (c c' : Cleanup)
    (as : c'.folder = c.folder ∧ c'.account = c.account ∧ c'.reopened = c.reopened ∧ c'.seen = c.seen) :
    Goes s id c (sweepObjects {} s id c').1 := by
  unfold sweepObjects
  dsimp only
  split
  · exact sweepStart_goes s id c c' as
  · split
    · exact close_goes s id c _
    · exact sweeps_goes s id c c' _ as fun _ e => by cases e

theorem objectsFailed_goes (s : State) (id : Nat) (c : Cleanup) : Goes s id c (objectsFailed {} s id c).1 := by
  unfold objectsFailed objectsStay
  split
  · exact close_goes s id c _
  · exact sweepKeys_goes s id c _ ⟨rfl, rfl, rfl, rfl⟩

theorem sweepAgain_goes (s : State) (id : Nat) (c : Cleanup) : Goes s id c (sweepAgain s id c).1 := by
  unfold sweepAgain
  split
  · exact close_goes s id c _
  · exact sweeps_goes s id c _ _ ⟨rfl, rfl, rfl, rfl⟩ fun _ e => by cases e

/-- Every request but the look itself leaves what the cleanup knows as it is. -/
theorem sweep_goes (s : State) (id : Nat) (c : Cleanup) (net : Net) (disks : c.next = .disks → c.account = true)
    (aimed : c.account = false → ∀ folders, c.next = .drop folders → folders = [c.folder]) (mark : c.next ≠ .mark) :
    Goes s id c (sweep {} s id c net).1 := by
  have id_ : c.folder = c.folder ∧ c.account = c.account ∧ c.reopened = c.reopened ∧ c.seen = c.seen :=
    ⟨rfl, rfl, rfl, rfl⟩
  unfold sweep
  split
  · rename_i hn
    split
    · exact close_goes s id c _
    · unfold sweepDrops
      split
      · exact close_goes s id c _
      · exact sweeps_goes s id c c _ id_ fun _ _ acc => by rw [disks hn] at acc; cases acc
  · rename_i folders hn
    split
    · exact close_goes s id c _
    · split
      · split
        · exact close_goes s id c _
        · exact sweepAgain_goes s id c
      · dsimp only
        split
        · exact close_goes (s.drop (folders.headD []) c.account) id c _
        · unfold sweepDrops
          split
          · exact close_goes (s.drop (folders.headD []) c.account) id c _
          · rename_i more
            refine sweeps_goes (s.drop (folders.headD []) c.account) id c c _ id_ fun left _ acc => ?_
            exact absurd (by rw [aimed acc _ hn]; rfl) more
  · split
    · exact objectsFailed_goes s id c
    · dsimp only
      generalize (ite (net = .away) _ _ : List Key) = gone
      generalize (ite (_ = Setting.right) _ _ : List Object) = left
      split
      · exact objectsFailed_goes { s with bucket := left } id c
      · split
        · exact sweeps_goes { s with bucket := left } id c c _ id_ fun _ e => by cases e
        · exact objectsGone_goes { s with bucket := left } id c c id_
  · split
    · exact close_goes s id c _
    · exact sweepStart_goes (s.remember .core _) id c c id_
  · split
    · exact objectsFailed_goes s id c
    · exact sweeps_goes s id c c _ id_ fun _ e => by cases e
  · split
    · exact objectsFailed_goes s id c
    · unfold nextPage
      dsimp only
      generalize (ite (_ = Setting.right) _ _ : List Key) = left
      split
      · exact objectsFailed_goes s id c
      · split
        · exact objectsGone_goes s id c c id_
        · exact sweeps_goes s id c c _ id_ fun _ e => by cases e
  · rename_i hn; exact absurd hn mark
  · split
    · exact close_goes s id c _
    · split
      · exact sweepAgain_goes s id c
      · exact close_goes s id c _
  · split
    · exact close_goes s id c _
    · split
      · exact close_goes s id c _
      · exact sweepObjects_goes s id c c id_

/-- The look: it goes on only while no message came since the end. -/
theorem look_goes (s : State) (id : Nat) (c : Cleanup) (net : Net) (mark : c.next = .mark) :
    Goes s id { c with seen := (s.disk c.folder).map fun _ => s.marks c.folder } (sweep {} s id c net).1 ∧
      (c.reopened ≠ none → (sweep {} s id c net).1.cleanups id = none) := by
  simp only [sweep, mark]
  split
  · exact ⟨close_goes s id _ _, fun _ => by simp [State.close, set_same]⟩
  · split
    · exact ⟨close_goes s id _ _, fun _ => by simp [State.close, set_same]⟩
    · rename_i quiet
      refine ⟨?_, fun some_ => absurd ?_ quiet⟩
      · split
        · exact sweeps_goes s id _ _ _ ⟨rfl, rfl, rfl, rfl⟩ fun _ e => by cases e
        · exact sweepObjects_goes s id _ _ ⟨rfl, rfl, rfl, rfl⟩
      cases e : c.reopened
      · exact absurd e some_
      · rfl

/-- What every cleanup of a conversation knows, in a run. -/
def AllLooked (s : State) : Prop := ∀ id c, s.cleanups id = some c → c.account = false → Looked s c

theorem Looked.later {s t : State} {c : Cleanup} (h : Looked s c) (l : Later s t) : Looked t c :=
  ⟨fun m e => (h.seen m e).trans (l.marks _), fun m e => (h.reopened m e).trans (l.marks _), h.before, h.aimed⟩

/-- A look comes only while there is no message since the end, so what it sees is of before one. -/
theorem sweep_looked {s : State} (w : Whole s) (a : AllLooked s) (id : Nat) (c : Cleanup)
    (hc : s.cleanups id = some c) (net : Net) : AllLooked (sweep {} s id c net).1 := by
  have l := sweep_later s id c net
  have disks : c.next = .disks → c.account = true := by
    intro e; have := (w.sweeps id c hc).2; simp only [SweepOk, e] at this; exact this.2
  -- What is new after this request: as it was, or a look that no message came before.
  have one : ∀ {seen}, Goes s id { c with seen := seen } (sweep {} s id c net).1 → (c.account = false →
      seen = c.seen ∨ (∀ m, seen = some m → m = s.marks c.folder) ∧
        (c.reopened ≠ none → (sweep {} s id c net).1.cleanups id = none)) → AllLooked (sweep {} s id c net).1 := by
    intro seen goes from_ i c' hc' acc
    rcases goes i c' hc' with ⟨_, old⟩ | ⟨same, folder, account, reopened, seen_, aimed⟩
    · exact (a i c' old acc).later l
    subst same
    have acc : c.account = false := account ▸ acc
    have h := a i c hc acc
    simp only at folder account reopened seen_ aimed
    refine ⟨fun m e => ?_, fun m e => ?_, fun m m' e e' => ?_, fun folders e => ?_⟩
    · rw [folder]; rw [seen_] at e
      refine .trans ?_ (l.marks _)
      rcases from_ acc with same | ⟨now, _⟩
      · exact h.seen m (same ▸ e)
      · rw [now m e]; exact .refl _
    · rw [folder]; rw [reopened] at e
      exact (h.reopened m e).trans (l.marks _)
    · rw [reopened] at e'; rw [seen_] at e
      rcases from_ acc with same | ⟨_, none_⟩
      · exact h.before m m' (same ▸ e) e'
      · rw [none_ (by rw [e']; simp)] at hc'; cases hc'
    · rw [folder, seen_]; exact aimed folders e acc
  by_cases mark : c.next = .mark
  · obtain ⟨goes, none_⟩ := look_goes s id c net mark
    refine one goes fun _ => Or.inr ⟨fun m e => ?_, none_⟩
    obtain ⟨_, _, e⟩ := Option.map_eq_some_iff.1 e
    exact e.symm
  · exact one (sweep_goes s id c net disks (fun acc _ e => ((a id c hc acc).aimed _ e).2) mark) fun _ => Or.inl rfl

/-- A cleanup that begins knows nothing. -/
theorem start_looked {s : State} (a : AllLooked s) (id : Nat) (c : Cleanup) (seen : c.seen = none)
    (reopened : c.reopened = none) : AllLooked (cleanupStart {} s id c).1 := by
  have still : (cleanupStart {} s id c).1.marks = s.marks ∧ Goes s id c (cleanupStart {} s id c).1 := by
    simp only [cleanupStart, Bool.not_true, Bool.false_eq_true, ite_false]
    split
    · refine ⟨?_, sweepObjects_goes s id c c ⟨rfl, rfl, rfl, rfl⟩⟩
      simp only [sweepObjects, sweepStart, sweepKeys, objectsStay, objectsGone, sweepDisks]
      repeat' split
      all_goals rfl
    · exact ⟨rfl, sweeps_goes s id c c _ ⟨rfl, rfl, rfl, rfl⟩ fun _ e => by cases e⟩
  intro i c' hc acc
  rcases still.2 i c' hc with ⟨_, old⟩ | ⟨_, folder, account, reopened_, seen_, aimed⟩
  · have h := a i c' old acc
    exact ⟨by rw [still.1]; exact h.seen, by rw [still.1]; exact h.reopened, h.before, h.aimed⟩
  · rw [seen] at seen_ aimed; rw [reopened] at reopened_
    refine ⟨fun m e => ?_, fun m e => ?_, fun m m' e _ => ?_, fun folders e => ?_⟩
    · rw [seen_] at e; cases e
    · rw [reopened_] at e; cases e
    · rw [seen_] at e; cases e
    · exact absurd rfl (aimed folders e (account ▸ acc)).1

theorem step_looked {s : State} (w : Whole s) (a : AllLooked s) (i : Input) (fits : Fits s i) :
    AllLooked (step {} s i).1 := by
  have l := (step_both w i fits).2
  have kept : (∀ id c, (step {} s i).1.cleanups id = some c → s.cleanups id = some c) → AllLooked (step {} s i).1 :=
    fun same id c hc acc => (a id c (same id c hc) acc).later l
  cases i with
  | sweep id net =>
    simp only [step]
    split
    · rename_i c hc; exact sweep_looked w a id c hc net
    · exact a
  | cleanup id folder =>
    simp only [step]
    split
    · exact a
    · refine start_looked (fun i c hc acc => ?_) id _ ?_ ?_
      · have h := a i c hc acc; exact ⟨h.seen, h.reopened, h.before, h.aimed⟩
      · rfl
      · rfl
  | message folder =>
    intro id c hc acc
    obtain ⟨old, ho, e⟩ := Option.map_eq_some_iff.1 hc
    split at e
    · rename_i mine
      subst e
      have h := a id old ho acc
      simp only [Bool.and_eq_true, beq_iff_eq, Option.isNone_iff_eq_none] at mine
      refine ⟨h.seen, fun m e => ?_, fun m m' e e' => ?_, h.aimed⟩
      · cases e; rw [mine.1.2]; exact .refl _
      · cases e'; have := h.seen m e; rwa [mine.1.2] at this
    · subst e; exact (a id old ho acc).later l
  | «begin» id p folder op via =>
    simp only [step] at kept ⊢
    split
    · exact a
    · exact fun i c hc acc => (a i c (by rw [(start_quiet s id _).cleanups] at hc; exact hc) acc).later (start_quiet s id _).toLater
  | answer id net =>
    simp only [step]
    split
    · rename_i call _
      have q := answer_quiet s id call net
      exact fun i c hc acc => (a i c (by rw [q.cleanups] at hc; exact hc) acc).later q.toLater
    · exact a
  | restart p =>
    refine kept fun id c hc => ?_
    simp only [step] at hc
    split at hc
    · cases hc
    · exact hc
  | verify =>
    refine kept fun id c hc => ?_
    simp only [step] at hc
    split at hc <;> (rw [State.forVerify, (refreshed_quiet s _).cleanups] at hc; exact hc)
  | refreshKeys => exact kept fun id c hc => by simp only [step] at hc; rw [(refreshed_quiet s _).cleanups] at hc; exact hc
  | deleteSource failsAt =>
    refine kept fun id c hc => ?_
    have same := (refreshed_quiet s fun f _ => (reached s.imports).contains f).cleanups
    simp only [step, ite_true] at hc
    split at hc
    · split at hc
      · rw [(dropSources_later _ s.forVerify 0 failsAt imports_entry).2] at hc
        rw [← same]; exact hc
      · rw [← same]; exact hc
    · rw [← same]; exact hc
  | _ =>
    refine kept fun id c hc => ?_
    simp only [step] at hc
    repeat' split at hc
    all_goals exact hc

theorem run_looked {settings : Proc → Settings} {old : List Object} (trace : List Input) : ∀ s, Whole s →
    AllLooked s → Legal {} s trace → AllLooked ((system {} settings old).runFrom s trace).1 := by
  induction trace with
  | nil => exact fun s _ a _ => a
  | cons i rest ih => exact fun s w a legal => ih _ (step_whole w i legal.1) (step_looked w a i legal.1) legal.2

/-- A cleanup of a conversation that takes the disk takes it as it was at the first message since, if any. -/
theorem takes_as_reopened {s : State} (w : Whole s) (a : AllLooked s) (id : Nat) (c : Cleanup)
    (hc : s.cleanups id = some c) (acc : c.account = false) (net : Net) (there : (s.disk c.folder).isSome = true)
    (gone : (sweep {} s id c net).1.disk c.folder = none) (m : Mark) (message : c.reopened = some m) :
    m = s.marks c.folder := by
  have h := a id c hc acc
  have stays : s.disk c.folder ≠ none := Option.isSome_iff_ne_none.1 there
  by_cases b : ∃ folders, c.next = .drop folders
  · obtain ⟨folders, b⟩ := b
    obtain ⟨some_, rfl⟩ := h.aimed _ b
    obtain ⟨seen, e⟩ := Option.ne_none_iff_exists'.1 some_
    by_cases fits : c.fits {} (s.marks c.folder) = true
    · have : seen = s.marks c.folder := by
        cases seen
        simp only [Cleanup.fits, acc, e, Bool.false_or, Bool.not_true, Bool.and_eq_true, beq_iff_eq] at fits
        cases hm : s.marks c.folder
        rw [hm] at fits; simp only [Mark.mk.injEq]; exact ⟨fits.2.symm ▸ rfl, fits.1.symm ▸ rfl⟩
      exact ((h.before _ m e message).eq (this ▸ h.reopened m message) ▸ this.symm ▸ rfl)
    · exfalso
      have refused : ((s.disk c.folder).isSome && !Cleanup.fits {} c (s.marks c.folder)) = true := by simp [there, fits]
      simp only [sweep, b] at gone
      split at gone
      · exact stays gone
      · split at gone
        · split at gone
          · exact stays gone
          · exact stays ((sweepAgain_holds s id c).1 ▸ gone)
        · rename_i no; exact no refused
  · exfalso
    by_cases d : c.next = .disks
    · have := (w.sweeps id c hc).2; simp only [SweepOk, d] at this
      rw [this.2] at acc; cases acc
    · by_cases made : c.next = .made
      · simp only [sweep, made] at gone
        split at gone
        · exact stays gone
        · exact stays ((sweepAgain_holds s id c).1 ▸ gone)
      · exact stays ((sweep_holds s id c net d (fun folders e => b ⟨folders, e⟩) made).1 ▸ gone)

theorem final_looked {settings : Proc → Settings} {old : List Object} (named : ∀ p, (settings p).Named)
    {trace : List Input} (legal : Legal {} (system {} settings old).init trace) :
    AllLooked ((system {} settings old).final trace) :=
  run_looked (settings := settings) (old := old) trace _ (init_whole settings old named)
    (fun _ _ hc => by cases hc) legal

/-- A purge that arrives again takes the disk only as it was when the cleanup looked. -/
theorem again_as_seen {s : State} {f : Folder} (there : (s.disk f).isSome = true)
    (gone : (step {} s (.again f)).1.disk f = none) : s.sent f = some (s.marks f) := by
  have stays : s.disk f ≠ none := Option.isSome_iff_ne_none.1 there
  simp only [step] at gone
  split at gone
  · rename_i seen hs
    split at gone
    · rename_i taken
      simp only [Cleanup.fits, Bool.false_or, Bool.not_true, Bool.and_eq_true, beq_iff_eq] at taken
      cases seen
      cases hm : s.marks f
      rw [hm] at taken; simp only at taken
      rw [hs, taken.2.1, taken.2.2]
    · exact absurd gone stays
  · exact absurd gone stays

theorem changed_marks (s : State) (f : Folder) : (s.changed f).marks f ≠ s.marks f := by
  simp only [State.changed, set_same]
  intro e
  exact absurd (congrArg Mark.seq e) (Nat.succ_ne_self _)

theorem edit_marked {s : State} {f : Folder} {d : Disk} (there : s.disk f = some d) (open_ : d.phase ≠ some .listing)
    (key : Key) (remove : Bool) : (step {} s (.edit f key remove)).1.marks f ≠ s.marks f := by
  simp only [step, there, open_, ite_false]
  exact changed_marks (s.putDisk f _) f

/-- An answer that says of no file that it was written. -/
def Mute (id : Nat) (r : State × List Effect) : Prop := .wrote id ∉ r.2

theorem enterMake_mute (s : State) (id : Nat) (c : Call) : Mute id (enterMake {} s id c) := by
  unfold enterMake; dsimp only; repeat' split
  all_goals simp [Mute, State.waitFor]

theorem enterFile_mute (s : State) (id : Nat) (c : Call) : Mute id (enterFile {} s id c) := by
  unfold enterFile; split <;> simp [Mute, State.waitFor]

theorem afterMake_mute (s : State) (id : Nat) (c : Call) : Mute id (afterMake {} s id c) := by
  unfold afterMake; split
  all_goals first
    | exact enterFile_mute _ _ _
    | simp [Mute, State.waitFor, State.finish]

theorem openStatus_mute (s : State) (id : Nat) (c : Call) : Mute id (openStatus {} s id c) := by
  unfold openStatus; dsimp only; repeat' split
  all_goals first
    | exact enterMake_mute _ _ _
    | exact enterFile_mute _ _ _
    | simp [Mute, State.waitFor, State.finish]

theorem fileAnswer_marked {s : State} {id : Nat} {c : Call} {again : Bool}
    (told : .wrote id ∈ (fileAnswer {} s id c again).2) :
    (fileAnswer {} s id c again).1.marks c.folder ≠ s.marks c.folder := by
  generalize hr : fileAnswer {} s id c again = r at told ⊢
  unfold fileAnswer at hr
  split at hr
  · subst hr; simp [State.finish] at told
  · split at hr <;> subst hr
    · simp [State.finish] at told
    · exact absurd told (enterMake_mute _ _ _)
  · subst hr; simp [State.finish] at told
  · split at hr
    · subst hr; simp [State.finish] at told
    · split at hr <;> subst hr
      · exact changed_marks (s.putDisk c.folder _) c.folder
      · simp [State.finish] at told

theorem write_marked {s : State} {id : Nat} {net : Net} (told : .wrote id ∈ (step {} s (.answer id net)).2) :
    ∃ c, s.calls id = some c ∧ (step {} s (.answer id net)).1.marks c.folder ≠ s.marks c.folder := by
  cases hc : s.calls id with
  | none => simp [step, hc] at told
  | some c =>
    refine ⟨c, rfl, ?_⟩
    have refused : ∀ (t : State), Mute id (t.finish id (.refused id)) := fun t => by simp [Mute, State.finish]
    simp only [step, hc] at told ⊢
    unfold answer at told ⊢
    generalize hr : (ite (net = .lost) _ _ : State × List Effect) = r at told ⊢
    split at hr
    · subst hr; exact absurd told (refused s)
    · split at hr
      · dsimp only at hr
        split at hr <;> subst hr
        · exact absurd told (afterMake_mute _ _ _)
        · exact absurd told (refused _)
      · dsimp only at hr
        split at hr <;> subst hr
        · exact absurd told (refused _)
        · exact fileAnswer_marked told
      · split at hr
        · subst hr; exact absurd told (refused s)
        · split at hr
          · subst hr; exact absurd told (openStatus_mute _ _ _)
          all_goals
            try simp only [noOldFiles, makeStatus, mintKeys] at hr
            repeat' split at hr
            all_goals subst hr; simp [State.finish, State.waitFor] at told

end Spec.Sandbox.Cutover.Proofs
