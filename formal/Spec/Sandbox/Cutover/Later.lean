import Spec.Sandbox.Cutover.Proofs

/-! Lemmas for `Cutover/Theorems.lean`: no step of a legal run brings an old file. -/

namespace Spec.Sandbox.Cutover.Proofs

open Spec.Sandbox.Cutover

/-- One state of a folder's disk is the other or came before it. -/
def UpTo (a b : Mark) : Prop := a.born < b.born ∨ (a.born = b.born ∧ a.seq ≤ b.seq)

theorem UpTo.refl (a : Mark) : UpTo a a := Or.inr ⟨rfl, Nat.le_refl _⟩

theorem UpTo.trans {a b c : Mark} (h : UpTo a b) (h' : UpTo b c) : UpTo a c := by
  unfold UpTo at *; omega

theorem UpTo.eq {a b : Mark} (h : UpTo a b) (h' : UpTo b a) : a = b := by
  cases a; cases b; simp only [UpTo, Mark.mk.injEq] at *; omega

/-- `t` comes after `s` with no old file that `s` had not: neither an object, nor one listed on a disk. -/
structure Later (s t : State) : Prop where
  bucket : ∀ o ∈ t.bucket, o ∈ s.bucket
  ended : ∀ f, s.ended f = true → t.ended f = true
  made : (∀ f d, s.disk f = some d → f ∈ s.made) → ∀ f d, t.disk f = some d → f ∈ t.made
  items : ∀ f d, t.disk f = some d → ∀ item ∈ d.items,
    (∃ d', s.disk f = some d' ∧ d'.items ≠ []) ∨ ∃ o ∈ s.bucket, takes f o.key = true
  marks : ∀ f, UpTo (s.marks f) (t.marks f)

/-- `Later`, and neither the bucket nor a cleanup changed: what a call does. -/
structure Quiet (s t : State) : Prop extends Later s t where
  same : t.bucket = s.bucket
  cleanups : t.cleanups = s.cleanups

theorem Later.refl (s : State) : Later s s :=
  ⟨fun _ => id, fun _ => id, id, fun _ d hd _ hi => Or.inl ⟨d, hd, List.ne_nil_of_mem hi⟩, fun _ => .refl _⟩

theorem Later.trans {s t u : State} (a : Later s t) (b : Later t u) : Later s u := by
  refine ⟨fun o h => a.bucket o (b.bucket o h), fun f h => b.ended f (a.ended f h), fun h => b.made (a.made h), ?_,
    fun f => (a.marks f).trans (b.marks f)⟩
  intro f d hd item hi
  rcases b.items f d hd item hi with ⟨d', hd', some_⟩ | ⟨o, ho, t⟩
  · obtain ⟨j, hj⟩ := List.exists_mem_of_ne_nil _ some_
    exact a.items f d' hd' j hj
  · exact Or.inr ⟨o, a.bucket o ho, t⟩

theorem Quiet.trans {s t u : State} (a : Quiet s t) (b : Quiet t u) : Quiet s u :=
  ⟨a.toLater.trans b.toLater, b.same.trans a.same, b.cleanups.trans a.cleanups⟩

/-- A step that touches neither the bucket nor a disk, a cleanup or an end. -/
theorem Quiet.of_same {s t : State} (disk : t.disk = s.disk) (made : t.made = s.made) (bucket : t.bucket = s.bucket)
    (ended : t.ended = s.ended) (cleanups : t.cleanups = s.cleanups)
    (marks : ∀ f, UpTo (s.marks f) (t.marks f) := by exact fun f => UpTo.refl _) : Quiet s t := by
  refine ⟨⟨?_, ?_, ?_, ?_, marks⟩, bucket, cleanups⟩
  · rw [bucket]; exact fun _ => id
  · rw [ended]; exact fun _ => id
  · rw [disk, made]; exact id
  · rw [disk]; exact (Later.refl s).items

theorem Quiet.putDisk (s : State) (f : Folder) (d : Disk) (items : ∀ item ∈ d.items,
    (∃ d', s.disk f = some d' ∧ d'.items ≠ []) ∨ ∃ o ∈ s.bucket, takes f o.key = true) :
    Quiet s (s.putDisk f d) := by
  refine ⟨⟨fun _ => id, fun _ => id, ?_, ?_, fun _ => .refl _⟩, rfl, rfl⟩
  · intro h g d' hd
    have known : g ∈ s.made ∨ g = f := by
      by_cases e : g = f
      · exact Or.inr e
      · rw [putDisk_other s d e] at hd; exact Or.inl (h g d' hd)
    simp only [State.putDisk]
    split
    · rename_i there
      rcases known with k | rfl
      · exact k
      · simpa using there
    · simpa using known
  · intro g d' hd item hi
    by_cases e : g = f
    · subst e; rw [putDisk_disk] at hd; cases hd; exact items item hi
    · rw [putDisk_other s d e] at hd; exact Or.inl ⟨d', hd, List.ne_nil_of_mem hi⟩

/-- A disk that is there changes, and keeps the files it lists. -/
theorem Quiet.change {s : State} {f : Folder} {d : Disk} (hd : s.disk f = some d) (e : Disk)
    (items : e.items.length = d.items.length) : Quiet s (s.putDisk f e) := by
  refine .putDisk s f e fun item hi => Or.inl ⟨d, hd, fun none_ => ?_⟩
  rw [none_] at items
  rw [List.eq_nil_of_length_eq_zero items] at hi; cases hi

theorem changed_quiet (s : State) (f : Folder) : Quiet s (s.changed f) := by
  refine .of_same rfl rfl rfl rfl rfl fun g => ?_
  by_cases e : g = f
  · subst e; simp only [State.changed, set_same]; exact Or.inr ⟨rfl, Nat.le_succ _⟩
  · simp only [State.changed, set_other _ _ e]; exact .refl _

theorem enterMake_quiet (s : State) (id : Nat) (c : Call) : Quiet s (enterMake {} s id c).1 := by
  unfold enterMake
  dsimp only
  repeat' split
  all_goals exact .of_same rfl rfl rfl rfl rfl

theorem enterFile_quiet (s : State) (id : Nat) (c : Call) : Quiet s (enterFile {} s id c).1 := by
  unfold enterFile
  split <;> exact .of_same rfl rfl rfl rfl rfl

theorem afterMake_quiet (s : State) (id : Nat) (c : Call) : Quiet s (afterMake {} s id c).1 := by
  unfold afterMake
  split
  all_goals first
    | exact .of_same rfl rfl rfl rfl rfl
    | exact enterFile_quiet _ _ _

theorem openStatus_quiet (s : State) (id : Nat) (c : Call) : Quiet s (openStatus {} s id c).1 := by
  unfold openStatus
  dsimp only
  repeat' split
  all_goals first
    | exact .of_same rfl rfl rfl rfl rfl
    | exact enterMake_quiet _ _ _
    | exact (Quiet.of_same rfl rfl rfl rfl rfl : Quiet s (s.open c.proc c.folder)).trans (enterFile_quiet _ _ _)

theorem listed_items (s : State) (b : Setting) (f : Folder) : ∀ item ∈ (listed {} s b f).items,
    ∃ o ∈ s.bucket, takes f o.key = true := by
  intro item hi
  unfold listed at hi
  dsimp only at hi
  split at hi
  · obtain ⟨o, ho, _⟩ := List.mem_map.1 hi
    have := List.mem_filter.1 ho
    exact ⟨o, this.1, by simpa using this.2⟩
  · cases hi

theorem putAnswer_quiet (s : State) (f : Folder) (source : Option Setting) (away : Bool) :
    Quiet s (putAnswer {} s f source away).1 := by
  have stay : Quiet s s := .of_same rfl rfl rfl rfl rfl
  have lists : ∀ b, Quiet s (s.putDisk f (listed {} s b f)) := fun b =>
    .putDisk s f _ fun item hi => Or.inr (listed_items s b f item hi)
  unfold putAnswer
  split
  · exact stay
  · split
    · exact .putDisk s f _ fun _ hi => by cases hi
    · exact stay
    · exact stay
    · split
      · exact .putDisk s f _ fun _ hi => by cases hi
      · exact lists _
    · rename_i d hd
      repeat' split
      · exact stay
      · exact .change hd _ rfl
      · exact stay
      · exact lists _

theorem fileAnswer_quiet (s : State) (id : Nat) (c : Call) (again : Bool) :
    Quiet s (fileAnswer {} s id c again).1 := by
  unfold fileAnswer
  split
  · exact .of_same rfl rfl rfl rfl rfl
  · split
    · exact .of_same rfl rfl rfl rfl rfl
    · exact enterMake_quiet _ _ _
  · exact .of_same rfl rfl rfl rfl rfl
  · rename_i d _ hd
    repeat' split
    · exact .of_same rfl rfl rfl rfl rfl
    · refine Quiet.trans (t := (s.putDisk c.folder _).changed c.folder) ?_ (.of_same rfl rfl rfl rfl rfl)
      refine Quiet.trans ?_ (changed_quiet _ _)
      exact .change hd _ rfl
    · exact .of_same rfl rfl rfl rfl rfl

theorem answer_quiet (s : State) (id : Nat) (c : Call) (net : Net) : Quiet s (answer {} s id c net).1 := by
  unfold answer
  split
  · exact .of_same rfl rfl rfl rfl rfl
  · split
    · have put := putAnswer_quiet s c.folder
      dsimp only
      split
      · exact (put _ _).trans (afterMake_quiet _ _ _)
      · exact (put _ _).trans (.of_same rfl rfl rfl rfl rfl)
    · dsimp only
      split
      · exact (fileAnswer_quiet _ _ _ _).trans (.of_same rfl rfl rfl rfl rfl)
      · exact fileAnswer_quiet _ _ _ _
    · split
      · exact .of_same rfl rfl rfl rfl rfl
      · split
        · exact openStatus_quiet _ _ _
        · unfold noOldFiles; split <;> exact .of_same rfl rfl rfl rfl rfl
        · repeat' split
          all_goals exact .of_same rfl rfl rfl rfl rfl
        · unfold noOldFiles; split <;> exact .of_same rfl rfl rfl rfl rfl
        · unfold makeStatus mintKeys
          dsimp only
          repeat' split
          all_goals exact .of_same rfl rfl rfl rfl rfl
        · unfold mintKeys
          dsimp only
          repeat' split
          all_goals exact .of_same rfl rfl rfl rfl rfl
        · exact .of_same rfl rfl rfl rfl rfl
        · exact .of_same rfl rfl rfl rfl rfl

theorem start_quiet (s : State) (id : Nat) (c : Call) : Quiet s (start {} s id c).1 := by
  unfold start
  repeat' split
  all_goals first
    | exact enterMake_quiet _ _ _
    | exact enterFile_quiet _ _ _

theorem refreshed_quiet (s : State) (which : Folder → Disk → Bool) : Quiet s (s.refreshed which) := by
  unfold State.refreshed
  split
  · refine ⟨⟨fun _ => id, fun _ => id, ?_, ?_, fun _ => .refl _⟩, rfl, rfl⟩
    · intro h f d hd
      obtain ⟨old, ho, _⟩ := Option.map_eq_some_iff.1 hd
      exact h f old ho
    · intro f d hd item hi
      obtain ⟨old, ho, e⟩ := Option.map_eq_some_iff.1 hd
      refine Or.inl ⟨old, ho, List.ne_nil_of_mem (a := item) ?_⟩
      split at e <;> subst e <;> exact hi
  · exact .of_same rfl rfl rfl rfl rfl

theorem dropSource_later {s : State} {f : Folder} {d : Disk} (he : Entry s (f, d)) :
    Later s (dropSource s f d) := by
  obtain ⟨old, hd, i⟩ : ∃ old, s.disk f = some old ∧ old.items = d.items := by
    rcases he with e | e <;> exact ⟨_, e, rfl⟩
  have split : ∀ {g d'}, (dropSource s f d).disk g = some d' → ∃ old, s.disk g = some old ∧ old.items = d'.items := by
    intro g d' hd'
    by_cases e : g = f
    · subst e; simp only [dropSource, set_same, Option.some.injEq] at hd'; subst hd'; exact ⟨old, hd, i⟩
    · simp only [dropSource, set_other _ _ e] at hd'; exact ⟨d', hd', rfl⟩
  refine ⟨fun o ho => (List.mem_filter.1 ho).1, fun _ => id, ?_, ?_, fun _ => .refl _⟩
  · intro h g d' hd'
    obtain ⟨old, ho, _⟩ := split hd'; exact h g old ho
  · intro g d' hd' item hi
    obtain ⟨old, ho, e⟩ := split hd'
    exact Or.inl ⟨old, ho, List.ne_nil_of_mem (a := item) (e ▸ hi)⟩

theorem dropSources_later (list : List (Folder × Disk)) : ∀ (s : State) (count : Nat) (failsAt : Option Nat),
    (∀ e ∈ list, Entry s e) → Later s (dropSources {} s count list failsAt).1 ∧
      (dropSources {} s count list failsAt).1.cleanups = s.cleanups := by
  induction list with
  | nil => intro s _ _ _; exact ⟨.refl s, rfl⟩
  | cons e rest ih =>
    obtain ⟨f, d⟩ := e
    intro s count failsAt entries
    unfold dropSources
    split
    · exact ⟨.refl s, rfl⟩
    · have here := entries _ List.mem_cons_self
      have more := ih (dropSource s f d) (count + (d.items.filter (·.copied)).length) (failsAt.map (· - 1))
        fun e he => entry_drop here (entries e (List.mem_cons_of_mem _ he))
      exact ⟨(dropSource_later here).trans more.1, more.2⟩

theorem drop_later (s : State) (f : Folder) (toTrash : Bool) : Later s (s.drop f toTrash) := by
  have there : ∀ {g d}, (s.drop f toTrash).disk g = some d → g ≠ f ∧ s.disk g = some d := by
    intro g d hd
    by_cases e : g = f
    · subst e; simp [State.drop, set_same] at hd
    · simp only [State.drop, set_other _ _ e] at hd; exact ⟨e, hd⟩
  refine ⟨fun _ => id, fun _ => id, ?_, ?_, fun g => ?_⟩
  · intro h g d hd
    exact (List.mem_erase_of_ne (there hd).1).2 (h g d (there hd).2)
  · exact fun g d hd _ hi => Or.inl ⟨d, (there hd).2, List.ne_nil_of_mem hi⟩
  · by_cases e : g = f
    · subst e; simp only [State.drop, set_same]; exact Or.inl (Nat.lt_succ_self _)
    · simp only [State.drop, set_other _ _ e]; exact .refl _

end Spec.Sandbox.Cutover.Proofs
