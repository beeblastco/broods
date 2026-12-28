import Spec.Sandbox.Cutover.Later

/-! Lemmas for `Cutover/Theorems.lean`: cleanups, whose requests are steps between those of the calls,
and the invariant of a whole run. -/

namespace Spec.Sandbox.Cutover.Proofs

open Spec.Sandbox.Cutover

/-- A cleanup's bucket is the right one, or nothing is left to delete there. -/
def Named (s : State) (bucket : Setting) : Prop := bucket = .right ∨ s.bucket = []

/-- What holds of a running cleanup by the answer it waits for. -/
def SweepOk (s : State) (c : Cleanup) : Prop :=
  let clear := ∀ o ∈ s.bucket, inside c.folder o.key = false
  let unseen (seen : List Key) := Named s c.bucket ∧ ∀ o ∈ s.bucket, inside c.folder o.key = true → o.key ∉ seen
  match c.next with
  | .look b => b = .right
  | .keys _ => Named s c.bucket
  | .list b seen => unseen seen ∧ (b = .unset ∨ Named s b)
  | .delete b page seen more => unseen seen ∧ Named s b ∧ (∀ k ∈ page, inside c.folder k = true) ∧
      (more = false → ∀ o ∈ s.bucket, inside c.folder o.key = true → o.key ∈ page)
  | .disks => clear ∧ c.account = true
  | .drop folders => clear ∧ folders ≠ [] ∧ (∀ f ∈ folders, c.covers f = true) ∧
      ∀ f d, c.covers f = true → s.disk f = some d → f ∈ folders ∨ d.items = []
  | .mark => True
  | .made => clear ∧ c.account = false
  | .trash => True

/-- Whose cleanup it is. -/
def Owns (s : State) (c : Cleanup) : Prop :=
  (∀ f, c.covers f = true → s.ended f = true) ∧ (c.account = true → c.folder = [])

/-- The invariant of a whole run. -/
structure Whole (s : State) : Prop where
  inv : Inv s
  made : ∀ f d, s.disk f = some d → f ∈ s.made
  sweeps : ∀ id c, s.cleanups id = some c → Owns s c ∧ SweepOk s c

theorem inside_below {f : Folder} {k : Key} : inside f k = true ↔ ∃ rest, below f k = some rest ∧ rest ≠ [] := by
  unfold inside; split <;> simp_all

theorem inside_all {f : Folder} {k : Key} (h : inside f k = true) : inside [] k = true := by
  obtain ⟨rest, b, some_⟩ := inside_below.1 h
  refine inside_below.2 ⟨k, rfl, ?_⟩
  rintro rfl
  cases f
  · simp only [below, Option.some.injEq] at b; exact some_ b.symm
  · simp [below] at b

theorem takes_inside {f : Folder} {k : Key} (h : takes f k = true) : inside f k = true := by
  unfold takes at h; unfold inside; split at h <;> simp_all

/-- An old file that the disk of a cleanup's folder would take is under the cleanup's prefix. -/
theorem covered_inside {s : State} {c : Cleanup} (own : Owns s c) {f : Folder} (covers : c.covers f = true)
    {k : Key} (h : takes f k = true) : inside c.folder k = true := by
  rcases Bool.or_eq_true _ _ ▸ covers with a | e
  · rw [own.2 a]; exact inside_all (takes_inside h)
  · rw [← eq_of_beq e]; exact takes_inside h

/-- No old file of the folder is left, in the bucket or on its disk. -/
def Gone (s : State) (f : Folder) : Prop :=
  (∀ o ∈ s.bucket, takes f o.key = false) ∧ ∀ d, s.disk f = some d → d.items = []

theorem Gone.later {s t : State} {f : Folder} (h : Gone s f) (l : Later s t) : Gone t f := by
  refine ⟨fun o ho => h.1 o (l.bucket o ho), fun d hd => List.eq_nil_iff_forall_not_mem.2 fun item hi => ?_⟩
  rcases l.items f d hd item hi with ⟨d', hd', some_⟩ | ⟨o, ho, t⟩
  · exact some_ (h.2 d' hd')
  · rw [h.1 o ho] at t; cases t

theorem Named.later {s t : State} {b : Setting} (h : Named s b) (l : Later s t) : Named t b := by
  refine h.imp id fun empty => List.eq_nil_iff_forall_not_mem.2 fun o ho => ?_
  have := l.bucket o ho
  rw [empty] at this; cases this

theorem SweepOk.later {s t : State} {c : Cleanup} (own : Owns s c) (h : SweepOk s c) (l : Later s t) :
    SweepOk t c := by
  unfold SweepOk at h ⊢
  dsimp only at h ⊢
  split at h
  · exact h
  · exact h.later l
  · exact ⟨⟨h.1.1.later l, fun o ho => h.1.2 o (l.bucket o ho)⟩, h.2.imp id (·.later l)⟩
  · exact ⟨⟨h.1.1.later l, fun o ho => h.1.2 o (l.bucket o ho)⟩, h.2.1.later l, h.2.2.1,
      fun m o ho => h.2.2.2 m o (l.bucket o ho)⟩
  · exact ⟨fun o ho => h.1 o (l.bucket o ho), h.2⟩
  · rename_i folders _
    refine ⟨fun o ho => h.1 o (l.bucket o ho), h.2.1, h.2.2.1, fun f d covers hd => ?_⟩
    by_cases there : f ∈ folders
    · exact Or.inl there
    · refine Or.inr (List.eq_nil_iff_forall_not_mem.2 fun item hi => ?_)
      rcases l.items f d hd item hi with ⟨d', hd', some_⟩ | ⟨o, ho, t⟩
      · exact some_ ((h.2.2.2 f d' covers hd').resolve_left there)
      · have := h.1 o ho
        rw [covered_inside own covers t] at this; cases this
  · trivial
  · exact ⟨fun o ho => h.1 o (l.bucket o ho), h.2⟩
  · trivial

theorem Owns.later {s t : State} {c : Cleanup} (own : Owns s c) (l : Later s t) : Owns t c :=
  ⟨fun f h => l.ended f (own.1 f h), own.2⟩

/-- A step that leaves the cleanups alone, or ends some. -/
theorem Whole.later {s t : State} (w : Whole s) (inv : Inv t) (l : Later s t)
    (cleanups : ∀ id c, t.cleanups id = some c → s.cleanups id = some c) : Whole t := by
  refine ⟨inv, l.made w.made, fun id c hc => ?_⟩
  obtain ⟨own, ok⟩ := w.sweeps id c (cleanups id c hc)
  exact ⟨own.later l, ok.later own l⟩

theorem Whole.quiet {s t : State} (w : Whole s) (inv : Inv t) (q : Quiet s t) : Whole t :=
  w.later inv q.toLater fun id c hc => by rw [q.cleanups] at hc; exact hc

theorem sweeps_whole {s : State} (w : Whole s) (id : Nat) (c : Cleanup) (next : Sweep) (own : Owns s c)
    (ok : SweepOk s { c with next := next }) : Whole (s.sweeps id c next).1 := by
  refine ⟨cleanups_inv w.inv _, w.made, fun i c' hc => ?_⟩
  by_cases e : i = id
  · subst e
    simp only [State.sweeps, set_same, Option.some.injEq] at hc
    subst hc
    exact ⟨own, ok⟩
  · simp only [State.sweeps, set_other _ _ e] at hc
    exact w.sweeps i c' hc

theorem close_whole {s : State} (w : Whole s) (id : Nat) (e : Effect) : Whole (s.close id e).1 := by
  refine ⟨cleanups_inv w.inv _, w.made, fun i c' hc => ?_⟩
  by_cases e : i = id
  · subst e; simp [State.close, set_same] at hc
  · simp only [State.close, set_other _ _ e] at hc
    exact w.sweeps i c' hc

theorem objectsGone_whole {s : State} (w : Whole s) (id : Nat) (c : Cleanup) (own : Owns s c)
    (clear : ∀ o ∈ s.bucket, inside c.folder o.key = false) : Whole (objectsGone {} s id c).1 := by
  simp only [objectsGone, Bool.not_true, Bool.false_eq_true, ite_false]
  split
  · have w' : Whole { s with sent := if c.account then s.sent else set s.sent c.folder c.seen } :=
      w.quiet ⟨⟨w.inv.1.named, w.inv.1.noOld, w.inv.1.moved, w.inv.1.full, w.inv.1.source, w.inv.1.opened,
        w.inv.1.items⟩, w.inv.2⟩ (.of_same rfl rfl rfl rfl rfl)
    refine sweeps_whole w' id c _ own ?_
    cases a : c.account
    · refine ⟨clear, by simp, ?_, ?_⟩ <;> simp_all [Cleanup.covers]
    · exact ⟨clear, rfl⟩
  · exact sweeps_whole w id c .made own ⟨clear, by simp_all⟩

theorem sweepAgain_whole {s : State} (w : Whole s) (id : Nat) (c : Cleanup) (own : Owns s c) :
    Whole (sweepAgain s id c).1 := by
  unfold sweepAgain
  split
  · exact close_whole w id _
  · exact sweeps_whole w id _ _ own trivial

theorem sweepKeys_whole {s : State} (w : Whole s) (id : Nat) (c : Cleanup) (own : Owns s c)
    (bucket : Named s c.bucket) : Whole (sweepKeys {} s id c).1 := by
  unfold sweepKeys
  dsimp only
  split
  · exact close_whole w id _
  · exact sweeps_whole w id c _ own bucket

/-- Past its look a cleanup knows that nothing is left, or has the right name. -/
theorem sweepStart_whole {s : State} (w : Whole s) (id : Nat) (c : Cleanup) (own : Owns s c)
    (sure : s.bucket = [] ∨ (s.settings .core).legacy = .right) : Whole (sweepStart {} s id c).1 := by
  unfold sweepStart
  dsimp only
  split
  · rename_i unset
    refine objectsGone_whole w id c own ?_
    rw [sure.resolve_right (by rw [unset]; decide)]; exact fun _ h => by cases h
  · exact sweepKeys_whole w id _ own sure.symm

theorem sweepObjects_whole {s : State} (w : Whole s) (id : Nat) (c : Cleanup) (own : Owns s c) :
    Whole (sweepObjects {} s id c).1 := by
  unfold sweepObjects
  dsimp only
  generalize hl : s.mustLook {} .core = look
  split
  · exact sweepStart_whole w id c own (no_look w.inv .core (by simp_all))
  · split
    · exact close_whole w id _
    · exact sweeps_whole w id c _ own (looks_right w.inv .core (by simp_all))

theorem cleanupStart_whole {s : State} (w : Whole s) (id : Nat) (c : Cleanup) (own : Owns s c) :
    Whole (cleanupStart {} s id c).1 := by
  simp only [cleanupStart, Bool.not_true, Bool.false_eq_true, ite_false]
  split
  · exact sweepObjects_whole w id c own
  · exact sweeps_whole w id c _ own trivial

theorem objectsFailed_whole {s : State} (w : Whole s) (id : Nat) (c : Cleanup) (own : Owns s c)
    (bucket : Named s c.bucket) : Whole (objectsFailed {} s id c).1 := by
  unfold objectsFailed
  split
  · exact close_whole w id _
  · exact sweepKeys_whole w id _ own bucket

theorem sweepDrops_whole {s : State} (w : Whole s) (id : Nat) (c : Cleanup) (own : Owns s c) (left : List Folder)
    (clear : ∀ o ∈ s.bucket, inside c.folder o.key = false) (covers : ∀ f ∈ left, c.covers f = true)
    (rest : ∀ f d, c.covers f = true → s.disk f = some d → f ∈ left ∨ d.items = []) :
    Whole (sweepDrops {} s id c left).1 := by
  unfold sweepDrops
  split
  · exact close_whole w id _
  · rename_i some_
    exact sweeps_whole w id c _ own ⟨clear, some_, covers, rest⟩

theorem drop_rest {s : State} {c : Cleanup} {f : Folder} {rest : List Folder}
    (h : ∀ g d, c.covers g = true → s.disk g = some d → g ∈ f :: rest ∨ d.items = []) :
    ∀ g d, c.covers g = true → (s.drop f c.account).disk g = some d → g ∈ rest ∨ d.items = [] := by
  intro g d covers hd
  by_cases e : g = f
  · subst e; simp [State.drop, set_same] at hd
  · simp only [State.drop, set_other _ _ e] at hd
    rcases h g d covers hd with m | m
    · exact Or.inl ((List.mem_cons.1 m).resolve_left e)
    · exact Or.inr m

/-- After one delete request of a cleanup. -/
theorem taken_whole {s : State} (w : Whole s) (bucket : List Object) (sub : ∀ o ∈ bucket, o ∈ s.bucket) :
    Whole { s with bucket := bucket } :=
  w.later (shrink_inv w.inv _ sub) ⟨sub, fun _ => id, id, (Later.refl s).items, fun _ => .refl _⟩ fun _ _ => id

theorem drop_whole {s : State} (w : Whole s) (f : Folder) (toTrash : Bool) (ended : s.ended f = true) :
    Whole (s.drop f toTrash) :=
  w.later (drop_inv w.inv f toTrash (Or.inl ended)) (drop_later s f toTrash) fun _ _ => id

theorem sweep_whole {s : State} (w : Whole s) (id : Nat) (c : Cleanup) (hc : s.cleanups id = some c) (net : Net) :
    Whole (sweep {} s id c net).1 := by
  obtain ⟨own, ok⟩ := w.sweeps id c hc
  unfold SweepOk at ok
  unfold sweep
  split
  · rename_i hn
    simp only [hn] at ok
    split
    · exact close_whole w id _
    · refine sweepDrops_whole w id c own _ ok.1 (fun f _ => ?_) fun f d _ hd => Or.inl (w.made f d hd)
      simp [Cleanup.covers, ok.2]
  · rename_i folders hn
    simp only [hn] at ok
    obtain ⟨clear, some_, covers, rest⟩ := ok
    split
    · exact close_whole w id _
    · split
      · split
        · exact close_whole w id _
        · exact sweepAgain_whole w id c own
      match folders, some_ with
      | f :: left, _ =>
        have w' := drop_whole w f c.account (own.1 f (covers f List.mem_cons_self))
        dsimp only [List.headD_cons, List.tail_cons]
        split
        · exact close_whole w' id _
        · exact sweepDrops_whole w' id c (own.later (drop_later s f c.account)) left clear
            (fun g hg => covers g (List.mem_cons_of_mem _ hg)) (drop_rest rest)
  · rename_i b page seen more hn
    simp only [hn] at ok
    obtain ⟨⟨bucket, unseen⟩, named, _, last⟩ := ok
    split
    · exact objectsFailed_whole w id c own bucket
    · dsimp only
      generalize hg : (if net = .away then page.take 1 else page) = gone
      generalize hb : (if b = .right then s.bucket.filter (!gone.contains ·.key) else s.bucket) = left
      have kept : ∀ o ∈ left, o ∈ s.bucket ∧ o.key ∉ gone := by
        intro o ho; subst hb
        split at ho
        · have := List.mem_filter.1 ho; exact ⟨this.1, by simpa using this.2⟩
        · rename_i wrong
          rw [named.resolve_left wrong] at ho; cases ho
      have w' : Whole { s with bucket := left } := taken_whole w left fun o ho => (kept o ho).1
      have bucket' : Named { s with bucket := left } c.bucket := bucket.later ⟨fun o ho => (kept o ho).1,
        fun _ a => a, fun a => a, (Later.refl s).items, fun _ => .refl _⟩
      split
      · exact objectsFailed_whole w' id c own bucket'
      · rename_i answered
        obtain rfl : gone = page := by
          simp only [Bool.or_eq_true, decide_eq_true_eq, not_or, Nat.not_lt] at answered
          subst hg
          split
          · rename_i away
            simp only [away, ite_true] at answered
            exact (List.take_prefix 1 page).eq_of_length_le answered.2
          · rfl
        split
        · refine sweeps_whole w' id c _ own ⟨⟨bucket', fun o ho i => ?_⟩, Or.inr (named.later ⟨fun o ho => (kept o ho).1,
            fun _ a => a, fun a => a, (Later.refl s).items, fun _ => .refl _⟩)⟩
          simp only [List.mem_append, not_or]
          exact ⟨unseen o (kept o ho).1 i, (kept o ho).2⟩
        · rename_i end_
          refine objectsGone_whole w' id c own fun o ho => ?_
          cases i : inside c.folder o.key
          · rfl
          · exact absurd (last (by simpa using end_) o (kept o ho).1 i) (kept o ho).2
  · rename_i hn
    simp only [hn] at ok
    split
    · exact close_whole w id _
    · rename_i none_
      have empty : s.bucket = [] := by simp_all
      have w' : Whole (s.remember .core { s.memory .core with noOld := true }) :=
        w.quiet (remember_inv w.inv .core _ (fun _ => empty) (w.inv.1.opened .core)) (.of_same rfl rfl rfl rfl rfl)
      exact sweepStart_whole w' id c own (Or.inl empty)
  · rename_i hn
    simp only [hn] at ok
    split
    · exact objectsFailed_whole w id c own ok
    · refine sweeps_whole w id c _ own ⟨⟨ok, fun _ _ _ h => by cases h⟩, ?_⟩
      split
      · rename_i same; rw [same]; exact Or.inr ok
      · exact Or.inl rfl
  · rename_i b seen hn
    simp only [hn] at ok
    obtain ⟨⟨bucket, unseen⟩, named⟩ := ok
    split
    · exact objectsFailed_whole w id c own bucket
    · unfold nextPage
      dsimp only
      split
      · exact objectsFailed_whole w id c own bucket
      · rename_i set_
        have named := named.resolve_left set_
        generalize hl : (if b = .right then
          (s.bucket.map (·.key)).filter fun key => inside c.folder key && !seen.contains key else []) = left
        have all : ∀ o ∈ s.bucket, inside c.folder o.key = true → o.key ∈ left := by
          intro o ho i; subst hl
          split
          · exact List.mem_filter.2 ⟨List.mem_map_of_mem ho, by simp [i, unseen o ho i]⟩
          · rename_i wrong
            rw [named.resolve_left wrong] at ho; cases ho
        split
        · rename_i none_
          refine objectsGone_whole w id c own fun o ho => ?_
          cases i : inside c.folder o.key
          · rfl
          · have := all o ho i
            rw [List.isEmpty_iff.1 none_] at this; cases this
        · refine sweeps_whole w id c _ own ⟨⟨bucket, unseen⟩, named, ?_, ?_⟩
          · intro k hk
            have hk := List.mem_of_mem_take hk
            subst hl
            split at hk
            · exact (Bool.and_eq_true _ _ ▸ (List.mem_filter.1 hk).2).1
            · cases hk
          · intro short o ho i
            rw [List.take_of_length_le (by simpa using short)]
            exact all o ho i
  · split
    · exact close_whole w id _
    · split
      · exact close_whole w id _
      · dsimp only
        split
        · exact sweeps_whole w id _ _ own trivial
        · exact sweepObjects_whole w id _ own
  · split
    · exact close_whole w id _
    · split
      · exact sweepAgain_whole w id c own
      · exact close_whole w id _
  · split
    · exact close_whole w id _
    · split
      · exact close_whole w id _
      · exact sweepObjects_whole w id c own

/-- How a cleanup ends that did not go through. -/
def Undone (id : Nat) (e : Effect) : Prop := e = .cleanupFailed id ∨ e = .cleanupLeft id

/-- A cleanup that goes on to its next request touches nothing, and ends only without going through. -/
def Holds (s : State) (id : Nat) (r : State × List Effect) : Prop :=
  r.1.disk = s.disk ∧ r.1.bucket = s.bucket ∧ (∀ e ∈ r.2, Undone id e) ∧ Later s r.1

/-- A step that touches neither the bucket nor a disk or an end. -/
theorem Later.of_same {s t : State} (disk : t.disk = s.disk) (made : t.made = s.made) (bucket : t.bucket = s.bucket)
    (ended : t.ended = s.ended) (marks : ∀ f, UpTo (s.marks f) (t.marks f) := by exact fun _ => .refl _) :
    Later s t := by
  refine ⟨by rw [bucket]; exact fun _ => id, by rw [ended]; exact fun _ => id, by rw [disk, made]; exact id, ?_, ?_⟩
  · rw [disk]; exact (Later.refl s).items
  · exact marks

theorem sweeps_holds (s : State) (id : Nat) (c : Cleanup) (next : Sweep) : Holds s id (s.sweeps id c next) :=
  ⟨rfl, rfl, fun _ h => (List.not_mem_nil h).elim, .of_same rfl rfl rfl rfl⟩

theorem failed_holds (s : State) (id : Nat) : Holds s id (s.close id (.cleanupFailed id)) :=
  ⟨rfl, rfl, fun _ h => Or.inl (List.mem_singleton.1 h), .of_same rfl rfl rfl rfl⟩

theorem left_holds (s : State) (id : Nat) : Holds s id (s.close id (.cleanupLeft id)) :=
  ⟨rfl, rfl, fun _ h => Or.inr (List.mem_singleton.1 h), .of_same rfl rfl rfl rfl⟩

theorem objectsGone_holds (s : State) (id : Nat) (c : Cleanup) : Holds s id (objectsGone {} s id c) := by
  simp only [objectsGone, Bool.not_true, Bool.false_eq_true, ite_false]
  split
  · exact ⟨rfl, rfl, fun _ h => (List.not_mem_nil h).elim, .of_same rfl rfl rfl rfl⟩
  · exact sweeps_holds s id c _

theorem sweepAgain_holds (s : State) (id : Nat) (c : Cleanup) : Holds s id (sweepAgain s id c) := by
  unfold sweepAgain
  split
  · exact left_holds s id
  · exact sweeps_holds s id _ _

theorem sweepKeys_holds (s : State) (id : Nat) (c : Cleanup) : Holds s id (sweepKeys {} s id c) := by
  unfold sweepKeys
  dsimp only
  split
  · exact failed_holds s id
  · exact sweeps_holds s id _ _

theorem sweepStart_holds (s : State) (id : Nat) (c : Cleanup) : Holds s id (sweepStart {} s id c) := by
  unfold sweepStart
  dsimp only
  split
  · exact objectsGone_holds s id c
  · exact sweepKeys_holds s id _

theorem remembered_holds (s : State) (m : Memory) (id : Nat) (c : Cleanup) :
    Holds s id (sweepStart {} (s.remember .core m) id c) :=
  have h := sweepStart_holds (s.remember .core m) id c
  ⟨h.1, h.2.1, h.2.2.1, Later.trans (t := s.remember .core m) (.of_same rfl rfl rfl rfl) h.2.2.2⟩

theorem sweepObjects_holds (s : State) (id : Nat) (c : Cleanup) : Holds s id (sweepObjects {} s id c) := by
  unfold sweepObjects
  dsimp only
  repeat' split
  · exact sweepStart_holds s id c
  · exact failed_holds s id
  · exact sweeps_holds s id _ _

theorem cleanupStart_holds (s : State) (id : Nat) (c : Cleanup) : Holds s id (cleanupStart {} s id c) := by
  simp only [cleanupStart, Bool.not_true, Bool.false_eq_true, ite_false]
  split
  · exact sweepObjects_holds s id c
  · exact sweeps_holds s id c _

theorem objectsFailed_holds (s : State) (id : Nat) (c : Cleanup) : Holds s id (objectsFailed {} s id c) := by
  unfold objectsFailed
  split
  · exact failed_holds s id
  · exact sweepKeys_holds s id _

/-- A request that is not about whether a disk goes leaves them all, does not end the cleanup well, and takes
at most the objects of its page. -/
theorem sweep_holds (s : State) (id : Nat) (c : Cleanup) (net : Net) (disks : c.next ≠ .disks)
    (drop : ∀ folders, c.next ≠ .drop folders) (made : c.next ≠ .made) :
    (sweep {} s id c net).1.disk = s.disk ∧ (∀ e ∈ (sweep {} s id c net).2, Undone id e) ∧
      ∀ o ∈ s.bucket, o ∈ (sweep {} s id c net).1.bucket ∨
        ∃ b page seen more, c.next = .delete b page seen more ∧ o.key ∈ page := by
  have still : ∀ {r}, Holds s id r → r.1.disk = s.disk ∧ (∀ e ∈ r.2, Undone id e) ∧
      ∀ o ∈ s.bucket, o ∈ r.1.bucket ∨ ∃ b page seen more, c.next = .delete b page seen more ∧ o.key ∈ page :=
    fun h => ⟨h.1, h.2.2.1, fun o ho => Or.inl (by rw [h.2.1]; exact ho)⟩
  unfold sweep
  split
  · rename_i h; exact absurd h disks
  · rename_i h; exact absurd h (drop _)
  · rename_i b page seen more hn
    dsimp only
    split
    · exact still (objectsFailed_holds s id c)
    · generalize hg : (if net = .away then page.take 1 else page) = gone
      have part : ∀ k ∈ gone, k ∈ page := by
        intro k hk; subst hg
        split at hk
        · exact List.mem_of_mem_take hk
        · exact hk
      generalize hb : (if b = .right then s.bucket.filter (!gone.contains ·.key) else s.bucket) = bucket
      have kept : ∀ o ∈ s.bucket, o ∈ bucket ∨ o.key ∈ page := by
        intro o ho; subst hb
        split
        · by_cases k : o.key ∈ gone
          · exact Or.inr (part _ k)
          · exact Or.inl (List.mem_filter.2 ⟨ho, by simpa using k⟩)
        · exact Or.inl ho
      have over : ∀ {r}, Holds { s with bucket := bucket } id r → r.1.disk = s.disk ∧
          (∀ e ∈ r.2, Undone id e) ∧ ∀ o ∈ s.bucket, o ∈ r.1.bucket ∨
            ∃ b page seen more, c.next = .delete b page seen more ∧ o.key ∈ page := fun h =>
        ⟨h.1, h.2.2.1, fun o ho => (kept o ho).imp (by rw [h.2.1]; exact fun a => a) fun k => ⟨_, _, _, _, hn, k⟩⟩
      split
      · exact over (objectsFailed_holds _ id c)
      · split
        · exact over (sweeps_holds _ id c _)
        · exact over (objectsGone_holds _ id c)
  · split
    · exact still (failed_holds s id)
    · exact still (remembered_holds s _ id c)
  · split
    · exact still (objectsFailed_holds s id c)
    · exact still (sweeps_holds s id c _)
  · unfold nextPage
    dsimp only
    repeat' split
    all_goals first
      | exact still (objectsFailed_holds s id c)
      | exact still (objectsGone_holds s id c)
      | exact still (sweeps_holds s id c _)
  · split
    · exact still (failed_holds s id)
    · split
      · exact still (left_holds s id)
      · dsimp only
        split
        · exact still (sweeps_holds s id _ _)
        · exact still (sweepObjects_holds s id _)
  · rename_i h; exact absurd h made
  · split
    · exact still (failed_holds s id)
    · split
      · exact still (left_holds s id)
      · exact still (sweepObjects_holds s id c)

theorem sweepDrops_later (s : State) (id : Nat) (c : Cleanup) (left : List Folder) :
    Later s (sweepDrops {} s id c left).1 := by
  unfold sweepDrops
  split
  · exact .of_same rfl rfl rfl rfl
  · exact .of_same rfl rfl rfl rfl

theorem sweep_later (s : State) (id : Nat) (c : Cleanup) (net : Net) : Later s (sweep {} s id c net).1 := by
  have taken : ∀ bucket : List Object, (∀ o ∈ bucket, o ∈ s.bucket) → Later s { s with bucket := bucket } :=
    fun _ sub => ⟨sub, fun _ a => a, fun a => a, (Later.refl s).items, fun _ => .refl _⟩
  unfold sweep
  split
  · split
    · exact (failed_holds s id).2.2.2
    · exact sweepDrops_later s id c _
  · split
    · exact (failed_holds s id).2.2.2
    · split
      · split
        · exact (failed_holds s id).2.2.2
        · exact (sweepAgain_holds s id c).2.2.2
      dsimp only
      split
      · exact (drop_later s _ _).trans (failed_holds _ id).2.2.2
      · exact (drop_later s _ _).trans (sweepDrops_later _ id c _)
  · dsimp only
    split
    · exact (objectsFailed_holds s id c).2.2.2
    · rename_i b page _ _ _ _
      generalize (if net = .away then page.take 1 else page) = gone
      generalize hb : (if b = .right then s.bucket.filter (!gone.contains ·.key) else s.bucket) = bucket
      have sub : ∀ o ∈ bucket, o ∈ s.bucket := by
        intro o ho; subst hb
        split at ho
        · exact (List.mem_filter.1 ho).1
        · exact ho
      refine (taken bucket sub).trans ?_
      split
      · exact (objectsFailed_holds _ id c).2.2.2
      · split
        · exact (sweeps_holds _ id c _).2.2.2
        · exact (objectsGone_holds _ id c).2.2.2
  · split
    · exact (failed_holds s id).2.2.2
    · exact (remembered_holds s _ id c).2.2.2
  · split
    · exact (objectsFailed_holds s id c).2.2.2
    · exact (sweeps_holds s id c _).2.2.2
  · unfold nextPage
    dsimp only
    repeat' split
    all_goals first
      | exact (objectsFailed_holds s id c).2.2.2
      | exact (objectsGone_holds s id c).2.2.2
      | exact (sweeps_holds s id c _).2.2.2
  · split
    · exact (failed_holds s id).2.2.2
    · split
      · exact (left_holds s id).2.2.2
      · dsimp only
        split
        · exact (sweeps_holds s id _ _).2.2.2
        · exact (sweepObjects_holds s id _).2.2.2
  · split
    · exact (failed_holds s id).2.2.2
    · split
      · exact (sweepAgain_holds s id c).2.2.2
      · exact .of_same rfl rfl rfl rfl
  · split
    · exact (failed_holds s id).2.2.2
    · split
      · exact (left_holds s id).2.2.2
      · exact (sweepObjects_holds s id c).2.2.2

/-- What a cleanup did for a folder once it says so, or once the folder's disk went. -/
theorem sweep_gone {s : State} (w : Whole s) (id : Nat) (c : Cleanup) (hc : s.cleanups id = some c) (net : Net)
    (f : Folder) (covers : c.covers f = true)
    (done : Effect.cleaned id ∈ (sweep {} s id c net).2 ∨
      ((s.disk f).isSome = true ∧ (sweep {} s id c net).1.disk f = none)) :
    Gone (sweep {} s id c net).1 f ∧ ∀ o ∈ s.bucket, inside c.folder o.key = false := by
  obtain ⟨own, ok⟩ := w.sweeps id c hc
  have none_taken : (∀ o ∈ s.bucket, inside c.folder o.key = false) → ∀ o ∈ s.bucket, takes f o.key = false := by
    intro clear o ho
    cases t : takes f o.key
    · rfl
    · have := clear o ho
      rw [covered_inside own covers t] at this; cases this
  have still : ∀ {r}, Holds s id r → Effect.cleaned id ∈ r.2 ∨ ((s.disk f).isSome = true ∧ r.1.disk f = none) →
      Gone r.1 f := by
    intro r h done
    rcases done with e | ⟨there, none_⟩
    · rcases h.2.2.1 _ e with e | e <;> cases e
    · rw [h.1] at none_; rw [none_] at there; cases there
  unfold SweepOk at ok
  by_cases a : c.next = .disks
  · simp only [a] at ok
    simp only [sweep, a] at done ⊢
    refine ⟨?_, ok.1⟩
    split at done
    · simp [State.close] at done
      rw [done.2] at done; simp at done
    · rename_i answered
      simp only [answered, Bool.false_eq_true, ite_false]
      unfold sweepDrops at done ⊢
      split at done
      · rename_i nothing
        refine ⟨none_taken ok.1, fun d hd => ?_⟩
        have := w.made f d hd
        rw [nothing] at this; cases this
      · simp [State.sweeps] at done
        rw [done.2] at done; simp at done
  · by_cases b : ∃ folders, c.next = .drop folders
    · obtain ⟨folders, b⟩ := b
      simp only [b] at ok
      obtain ⟨clear, some_, _, rest⟩ := ok
      refine ⟨?_, clear⟩
      match folders, some_ with
      | g :: left, _ =>
        simp only [sweep, b] at done ⊢
        have after := drop_rest rest
        have goes : (s.drop g c.account).disk f = none ∨ left = [] → Gone (s.drop g c.account) f := by
          intro why
          refine ⟨none_taken clear, fun d hd => ?_⟩
          rcases why with n | n
          · rw [n] at hd; cases hd
          · exact (after f d covers hd).resolve_left (by rw [n]; exact List.not_mem_nil)
        generalize hr : (ite (net = .lost) _ _ : State × List Effect) = r at done ⊢
        split at hr
        · subst hr; exact still (failed_holds s id) done
        · split at hr
          -- The purge was refused, or its answer lost: nothing goes, and the cleanup is not through.
          · split at hr <;> subst hr
            · exact still (failed_holds s id) done
            · exact still (sweepAgain_holds s id c) done
          · split at hr
            · subst hr
              simp only [State.close, List.mem_singleton, reduceCtorEq, false_or] at done
              exact goes (Or.inl done.2)
            · unfold sweepDrops at hr
              split at hr <;> subst hr
              · exact goes (Or.inr ‹_›)
              · simp only [State.sweeps, List.not_mem_nil, false_or] at done
                exact goes (Or.inl done.2)
    · by_cases m : c.next = .made
      · simp only [m] at ok
        obtain ⟨ok, own_⟩ := ok
        refine ⟨?_, ok⟩
        have mine : f = c.folder := by simpa [Cleanup.covers, own_] using covers
        subst mine
        revert done
        simp only [sweep, m]
        split
        · exact still (failed_holds s id)
        · split
          · exact still (sweepAgain_holds s id c)
          · rename_i absent
            exact fun _ => ⟨none_taken ok, fun d (hd : s.disk c.folder = some d) => by simp [hd] at absent⟩
      · have holds := sweep_holds s id c net a (fun folders e => b ⟨folders, e⟩) m
        rcases done with e | ⟨there, none_⟩
        · rcases holds.2.1 _ e with e | e <;> cases e
        · rw [holds.1] at none_; rw [none_] at there; cases there

/-- What one answer to a cleanup does at most: it takes objects under its own prefix and touches no
disk, or takes one disk it covers and no object. -/
theorem sweep_bounds {s : State} (w : Whole s) (id : Nat) (c : Cleanup) (hc : s.cleanups id = some c) (net : Net) :
    (∀ o ∈ s.bucket, o ∉ (sweep {} s id c net).1.bucket → inside c.folder o.key = true) ∧
      ∀ f, c.covers f = false → (sweep {} s id c net).1.disk f = s.disk f := by
  obtain ⟨_, ok⟩ := w.sweeps id c hc
  unfold SweepOk at ok
  have same : ∀ {r : State}, r.bucket = s.bucket → ∀ o ∈ s.bucket, o ∉ r.bucket → inside c.folder o.key = true :=
    fun e o ho gone => absurd (e ▸ ho) gone
  by_cases a : c.next = .disks
  · have : (sweep {} s id c net).1.bucket = s.bucket ∧ (sweep {} s id c net).1.disk = s.disk := by
      simp only [sweep, a, sweepDrops]
      repeat' split
      all_goals first
        | exact ⟨rfl, rfl⟩
        | exact ⟨(sweepObjects_holds s id c).2.1, (sweepObjects_holds s id c).1⟩
    exact ⟨same this.1, fun f _ => by rw [this.2]⟩
  · by_cases b : ∃ folders, c.next = .drop folders
    · obtain ⟨folders, b⟩ := b
      simp only [b] at ok
      have head : ∀ f, c.covers f = false → f ≠ folders.headD [] := by
        rintro f no rfl
        obtain ⟨_, some_, covers, _⟩ := ok
        match folders, some_ with
        | g :: _, _ => rw [List.headD_cons, covers g List.mem_cons_self] at no; cases no
      have : (sweep {} s id c net).1.bucket = s.bucket ∧
          ((sweep {} s id c net).1.disk = s.disk ∨
            (sweep {} s id c net).1.disk = (s.drop (folders.headD []) c.account).disk) := by
        simp only [sweep, b, sweepDrops]
        repeat' split
        all_goals first
          | exact ⟨rfl, Or.inl rfl⟩
          | exact ⟨rfl, Or.inr rfl⟩
          | exact ⟨(sweepObjects_holds _ id c).2.1, Or.inr (sweepObjects_holds _ id c).1⟩
          | exact ⟨(sweepAgain_holds s id c).2.1, Or.inl (sweepAgain_holds s id c).1⟩
      refine ⟨same this.1, fun f no => ?_⟩
      rcases this.2 with e | e
      · rw [e]
      · rw [e]; exact set_other _ _ (head f no)
    · by_cases m : c.next = .made
      · have : (sweep {} s id c net).1.bucket = s.bucket ∧ (sweep {} s id c net).1.disk = s.disk := by
          simp only [sweep, m]
          repeat' split
          all_goals first
            | exact ⟨rfl, rfl⟩
            | exact ⟨(sweepAgain_holds s id c).2.1, (sweepAgain_holds s id c).1⟩
        exact ⟨same this.1, fun f _ => by rw [this.2]⟩
      have holds := sweep_holds s id c net a (fun folders e => b ⟨folders, e⟩) m
      refine ⟨fun o ho gone => ?_, fun f _ => by rw [holds.1]⟩
      obtain ⟨_, page, _, _, hn, k⟩ := (holds.2.2 o ho).resolve_left gone
      simp only [hn] at ok
      exact ok.2.2.1 _ k

/-- A step that leaves the cleanups alone, or ends some. -/
theorem Whole.next {s t : State} (w : Whole s) (inv : Inv t) (l : Later s t)
    (cleanups : ∀ id c, t.cleanups id = some c → s.cleanups id = some c) : Whole t ∧ Later s t :=
  ⟨w.later inv l cleanups, l⟩

theorem Whole.calm {s t : State} (w : Whole s) (inv : Inv t) (q : Quiet s t) : Whole t ∧ Later s t :=
  ⟨w.quiet inv q, q.toLater⟩

theorem Whole.stays {s : State} (w : Whole s) : Whole s ∧ Later s s := ⟨w, .refl s⟩

theorem step_both {s : State} (w : Whole s) (i : Input) (fits : Fits s i) :
    Whole (step {} s i).1 ∧ Later s (step {} s i).1 := by
  have h := w.inv
  cases i with
  | configure p settings =>
    refine w.calm ⟨⟨?_, h.1.noOld, h.1.moved, h.1.full, h.1.source, ?_, h.1.items⟩, h.2⟩
      (.of_same rfl rfl rfl rfl rfl)
    · intro q
      by_cases e : q = p
      · subst e; simp only [step, set_same]; exact fits.1
      · simp only [step, set_other _ _ e]; exact h.1.named q
    · intro q hu f hf
      by_cases e : q = p
      · subst e
        simp only [step, set_same] at hu
        rcases fits.2 hu f hf with a | a
        · exact Or.inr (Option.isSome_iff_exists.1 a)
        · exact Or.inl a
      · simp only [step, set_other _ _ e] at hu; exact h.1.opened q hu f hf
  | restart p =>
    refine w.next ⟨⟨h.1.named, ?_, h.1.moved, h.1.full, h.1.source, ?_, h.1.items⟩, ?_⟩
      ⟨fun _ => id, fun _ => id, id, (Later.refl s).items, fun _ => .refl _⟩ ?_
    · intro q hq
      by_cases e : q = p
      · subst e; simp [step, set_same] at hq
      · simp only [step, set_other _ _ e] at hq; exact h.1.noOld q hq
    · intro q hu f hf
      by_cases e : q = p
      · subst e; simp [step, set_same] at hf
      · simp only [step, set_other _ _ e] at hf; exact h.1.opened q hu f hf
    · intro id c hc
      exact h.2 id c (Option.filter_eq_some_iff.1 hc).1
    · intro id c hc
      simp only [step] at hc
      split at hc
      · cases hc
      · exact hc
  | «begin» id p folder op via =>
    simp only [step]
    split
    · exact w.stays
    · exact w.calm (start_inv h id _) (start_quiet s id _)
  | answer id net =>
    simp only [step]
    split
    · rename_i c hc; exact w.calm (answer_inv h id c hc net) (answer_quiet s id c net)
    · exact w.stays
  | edit folder key remove =>
    simp only [step]
    split
    · rename_i d hd
      split
      · exact w.stays
      · split
        · refine w.calm (changed_inv (putDisk_inv h _ _ ?_) _) (Quiet.trans ?_ (changed_quiet _ _))
          · exact .of_old h hd Iff.rfl rfl rfl (remove_edited _)
          · exact .change hd _ rfl
        · refine w.calm (changed_inv (putDisk_inv h _ _ ?_) _) (Quiet.trans ?_ (changed_quiet _ _))
          · exact .of_old h hd Iff.rfl rfl rfl (write_edited _)
          · exact .change hd _ rfl
    · exact w.stays
  | copy folder =>
    simp only [step]
    split
    · rename_i d hd
      split
      · rename_i on
        have copying : d.phase = some .copying := of_decide_eq_true (Bool.and_eq_true _ _ ▸ on).1
        refine w.calm (putDisk_inv h _ _ (.of_old h hd ?_ rfl (by simp [Function.comp_def]) fun _ => id))
          (.change hd _ (List.length_map _))
        rw [copying]
        constructor
        · intro e; split at e <;> cases e
        · intro e; cases e
      · exact w.stays
    · exact w.stays
  | expire folder =>
    simp only [step]
    split
    · rename_i d hd
      exact w.calm (putDisk_inv h _ _ (.of_old h hd Iff.rfl rfl rfl fun _ => id)) (.change hd _ rfl)
    · exact w.stays
  | refreshKeys => exact w.calm (refreshed_inv h _) (refreshed_quiet s _)
  | purge folder => exact w.next (drop_inv h folder false (Or.inr fits)) (drop_later s folder false) fun _ _ => id
  | oldPut o => exact fits.elim
  | oldDelete key => exact fits.elim
  | verify =>
    simp only [step]
    split <;> exact w.calm (refreshed_inv h _) (refreshed_quiet s _)
  | deleteSource failsAt =>
    obtain ⟨w', l⟩ : Whole s.forVerify ∧ Later s s.forVerify := w.calm (refreshed_inv h _) (refreshed_quiet s _)
    simp only [step, ite_true]
    split
    · split
      · have more := dropSources_later s.forVerify.imports s.forVerify 0 failsAt imports_entry
        refine ⟨w'.later (dropSources_inv _ _ _ _ w'.inv imports_entry) more.1 fun _ _ hc => ?_, l.trans more.1⟩
        rw [more.2] at hc; exact hc
      · exact ⟨w', l⟩
    · exact ⟨w', l⟩
  | deleteLate folder =>
    simp only [step]
    split
    · rename_i d hd
      split
      · rename_i ok
        have ready : d.phase ≠ some .listing := by
          rw [verified_complete (Bool.and_eq_true _ _ ▸ ok).2]; simp
        exact w.next (dropSource_inv h folder d (Or.inl hd) ready) (dropSource_later (Or.inl hd)) fun _ _ => id
      · exact w.stays
    · exact w.stays
  | cleanup id folder =>
    clear fits
    simp only [step]
    split
    · exact w.stays
    · have more : ∀ f, s.ended f = true → (match folder with
          | some f => set s.ended f true
          | none => fun _ => true : Folder → Bool) f = true := by
        intro f hf
        cases folder with
        | none => rfl
        | some g =>
          by_cases e : f = g
          · subst e; exact set_same _ _ _
          · simp only [set_other _ _ e]; exact hf
      obtain ⟨w', l⟩ := w.next (ended_inv h _ more) ⟨fun _ a => a, more, fun a => a, (Later.refl s).items, fun _ => .refl _⟩
        fun _ _ a => a
      refine ⟨cleanupStart_whole w' id _ ⟨fun f covers => ?_, fun a => ?_⟩, l.trans (cleanupStart_holds _ id _).2.2.2⟩
      · cases folder with
        | none => rfl
        | some g => simp [Cleanup.covers] at covers; subst covers; exact set_same _ _ _
      · cases folder with
        | none => rfl
        | some g => simp at a
  | message folder =>
    refine ⟨⟨cleanups_inv h _, w.made, fun id c hc => ?_⟩, .of_same rfl rfl rfl rfl⟩
    obtain ⟨old, ho, e⟩ := Option.map_eq_some_iff.1 hc
    have := w.sweeps id old ho
    split at e <;> subst e <;> exact this
  | again folder =>
    simp only [step]
    split
    · split
      · rename_i taken
        simp only [Bool.and_eq_true] at taken
        exact w.next (drop_inv h folder false (Or.inl taken.1.1)) (drop_later s folder false) fun _ _ => id
      · exact w.stays
    · exact w.stays
  | sweep id net =>
    simp only [step]
    split
    · rename_i c hc; exact ⟨sweep_whole w id c hc net, sweep_later s id c net⟩
    · exact w.stays

theorem step_whole {s : State} (w : Whole s) (i : Input) (fits : Fits s i) : Whole (step {} s i).1 :=
  (step_both w i fits).1

theorem init_whole (settings : Proc → Settings) (old : List Object) (named : ∀ p, (settings p).Named) :
    Whole (system {} settings old).init := by
  refine ⟨⟨⟨named, ?_, ?_, ?_, ?_, ?_, ?_⟩, fun _ _ hc => by cases hc⟩, ?_, ?_⟩ <;> intros <;> simp_all [system]

theorem run_whole {settings : Proc → Settings} {old : List Object} (trace : List Input) : ∀ s, Whole s →
    Legal {} s trace → Whole ((system {} settings old).runFrom s trace).1 := by
  induction trace with
  | nil => intro s h _; exact h
  | cons i rest ih => intro s h legal; exact ih _ (step_whole h i legal.1) legal.2

/-- The run before one more input is in the invariant, and that input fits. -/
theorem legal_snoc {settings : Proc → Settings} {old : List Object} (trace : List Input) (i : Input) :
    ∀ s, Legal {} s (trace ++ [i]) →
      Legal {} s trace ∧ Fits ((system {} settings old).runFrom s trace).1 i := by
  induction trace with
  | nil => intro s h; exact ⟨trivial, h.1⟩
  | cons j rest ih => intro s h; exact ⟨⟨h.1, (ih _ h.2).1⟩, (ih _ h.2).2⟩

/-- The invariant at the end of a legal run. -/
theorem final_whole {settings : Proc → Settings} {old : List Object} (named : ∀ p, (settings p).Named)
    {trace : List Input} (legal : Legal {} (system {} settings old).init trace) :
    Whole ((system {} settings old).final trace) :=
  run_whole (settings := settings) (old := old) trace _ (init_whole settings old named) legal

/-- The invariant before the last input of a legal run. -/
theorem before_whole {settings : Proc → Settings} {old : List Object} (named : ∀ p, (settings p).Named)
    {trace : List Input} {i : Input} (legal : Legal {} (system {} settings old).init (trace ++ [i])) :
    Whole ((system {} settings old).final trace) :=
  final_whole named (legal_snoc (settings := settings) (old := old) trace i _ legal).1

/-- A folder whose old files are gone stays without them. -/
theorem run_gone {settings : Proc → Settings} {old : List Object} {f : Folder} (trace : List Input) :
    ∀ s, Whole s → Legal {} s trace → Gone s f → Gone ((system {} settings old).runFrom s trace).1 f := by
  induction trace with
  | nil => intro s _ _ h; exact h
  | cons i rest ih =>
    intro s w legal h
    have both := step_both w i legal.1
    exact ih _ both.1 legal.2 (h.later both.2)

end Spec.Sandbox.Cutover.Proofs
