import Spec.Sandbox.Cutover.Ends

/-! Lemmas for `Cutover/Theorems.lean`: what an answer says of its state, what leaves the bucket, and
whose key is whose. -/

namespace Spec.Sandbox.Cutover.Proofs

open Spec.Sandbox.Cutover

/-- What an answer with files says of the state it was given in. -/
def Told (s : State) : Effect → Prop
  | .answered _ f shown edited => (s.disk f = none ∧ Safe s f ∧ shown = [] ∧ edited = []) ∨
      ∃ d, s.disk f = some d ∧ d.phase ≠ some .listing ∧ shown = d.shown ∧ edited = d.edited
  | _ => True

theorem enterMake_told (s t : State) (id : Nat) (c : Call) : ∀ e ∈ (enterMake {} s id c).2, Told t e := by
  unfold enterMake
  intro e he
  dsimp only at he
  repeat' split at he
  all_goals simp [State.waitFor] at he

theorem fileAnswer_told {s : State} (id : Nat) (c : Call) (again : Bool) (safe : Safe s c.folder) :
    ∀ e ∈ (fileAnswer {} s id c again).2, Told s e := by
  intro e he
  unfold fileAnswer at he
  split at he
  · rename_i hd _
    rw [List.mem_singleton.1 he]
    exact Or.inl ⟨hd, safe, rfl, rfl⟩
  · split at he
    · rw [List.mem_singleton.1 he]; trivial
    · exact enterMake_told _ _ _ _ e he
  · rw [List.mem_singleton.1 he]; trivial
  · rename_i d hd
    split at he
    · rw [List.mem_singleton.1 he]; trivial
    · rename_i ready
      split at he
      · rw [List.mem_singleton.1 he]; trivial
      · rw [List.mem_singleton.1 he]
        exact Or.inr ⟨d, hd, ready, rfl, rfl⟩

theorem enterFile_told (s t : State) (id : Nat) (c : Call) : ∀ e ∈ (enterFile {} s id c).2, Told t e := by
  unfold enterFile
  intro e he
  split at he <;> cases he

theorem afterMake_told (s t : State) (id : Nat) (c : Call) : ∀ e ∈ (afterMake {} s id c).2, Told t e := by
  unfold afterMake
  intro e he
  split at he
  · rw [List.mem_singleton.1 he]; trivial
  · exact enterFile_told _ _ _ _ e he
  · cases he
  · cases he
  · exact enterFile_told _ _ _ _ e he

theorem openStatus_told (s t : State) (id : Nat) (c : Call) : ∀ e ∈ (openStatus {} s id c).2, Told t e := by
  unfold openStatus
  intro e he
  dsimp only at he
  split at he
  · exact enterMake_told _ _ _ _ e he
  · repeat' split at he
    all_goals first
      | exact enterMake_told _ _ _ _ e he
      | exact enterFile_told _ _ _ _ e he
      | (simp [State.waitFor, State.finish] at he; try (subst he; trivial))

theorem noOldFiles_told (s t : State) (id : Nat) (c : Call) (p : Proc) (b : Setting) (w : Wait) :
    ∀ e ∈ (noOldFiles s id c p b w).2, Told t e := by
  unfold noOldFiles
  intro e he
  split at he <;> simp [State.waitFor, State.finish] at he
  subst he; trivial

theorem makeStatus_told (s t : State) (id : Nat) (c : Call) : ∀ e ∈ (makeStatus {} s id c).2, Told t e := by
  unfold makeStatus mintKeys
  intro e he
  dsimp only at he
  repeat' split at he
  all_goals simp [State.waitFor, State.finish] at he
  all_goals (subst he; trivial)

theorem answer_told {s : State} (h : Inv s) (id : Nat) (c : Call) (hc : s.calls id = some c) (net : Net) :
    ∀ e ∈ (answer {} s id c net).2, Told s e := by
  have refused : ∀ (t : State), ∀ e ∈ (t.finish id (.refused id)).2, Told s e := by
    intro t e he; rw [List.mem_singleton.1 he]; trivial
  have ok := h.2 id c hc
  intro e he
  unfold answer at he
  split at he
  · exact refused _ e he
  · unfold CallOk at ok
    split at he
    · dsimp only at he
      split at he
      · exact afterMake_told _ _ _ _ e he
      · exact refused _ e he
    · rename_i hw
      rw [hw] at ok
      dsimp only at he
      split at he
      · exact refused _ e he
      · exact fileAnswer_told id c c.again ok e he
    · split at he
      · exact refused _ e he
      · split at he
        · exact openStatus_told _ _ _ _ e he
        · exact noOldFiles_told _ _ _ _ _ _ _ e he
        · repeat' split at he
          all_goals first
            | exact refused _ e he
            | cases he
        · exact noOldFiles_told _ _ _ _ _ _ _ e he
        · exact makeStatus_told _ _ _ _ e he
        · unfold mintKeys at he
          dsimp only at he
          repeat' split at he
          all_goals first
            | exact refused _ e he
            | cases he
        · cases he
        · cases he

theorem start_told (s t : State) (id : Nat) (c : Call) : ∀ e ∈ (start {} s id c).2, Told t e := by
  unfold start
  intro e he
  split at he
  · exact enterMake_told _ _ _ _ e he
  · exact enterMake_told _ _ _ _ e he
  · exact enterFile_told _ _ _ _ e he

theorem dropSources_told (t : State) (list : List (Folder × Disk)) : ∀ (s : State) (count : Nat)
    (failsAt : Option Nat), ∀ e ∈ (dropSources {} s count list failsAt).2, Told t e := by
  induction list with
  | nil => intro s _ _ e he; rw [List.mem_singleton.1 he]; trivial
  | cons a rest ih =>
    intro s count failsAt e he
    unfold dropSources at he
    split at he
    · rw [List.mem_singleton.1 he]; trivial
    · exact ih _ _ _ e he

theorem sweepDrops_told (s t : State) (id : Nat) (c : Cleanup) (left : List Folder) :
    ∀ e ∈ (sweepDrops {} s id c left).2, Told t e := by
  intro e he
  unfold sweepDrops at he
  split at he
  · rw [List.mem_singleton.1 he]; trivial
  · cases he

theorem sweep_told (s t : State) (id : Nat) (c : Cleanup) (net : Net) :
    ∀ e ∈ (sweep {} s id c net).2, Told t e := by
  intro e he
  have failed : ∀ {s : State}, e ∈ (s.close id (.cleanupFailed id)).2 → Told t e := by
    intro s he; rw [List.mem_singleton.1 he]; trivial
  have undone : ∀ {e : Effect}, Undone id e → Told t e := by
    rintro _ (rfl | rfl) <;> trivial
  by_cases a : c.next = .disks
  · simp only [sweep, a] at he
    split at he
    · exact failed he
    · exact sweepDrops_told _ t _ _ _ e he
  · by_cases b : ∃ folders, c.next = .drop folders
    · obtain ⟨folders, b⟩ := b
      simp only [sweep, b] at he
      repeat' split at he
      · exact failed he
      · exact failed he
      · exact undone ((sweepAgain_holds s id c).2.2.1 e he)
      · exact failed he
      · exact sweepDrops_told _ t _ _ _ e he
    · by_cases m : c.next = .made
      · simp only [sweep, m] at he
        repeat' split at he
        · exact failed he
        · exact undone ((sweepAgain_holds s id c).2.2.1 e he)
        · rw [List.mem_singleton.1 he]; trivial
      · exact undone ((sweep_holds s id c net a (fun folders e => b ⟨folders, e⟩) m).2.1 e he)

theorem step_told {s : State} (h : Inv s) (i : Input) : ∀ e ∈ (step {} s i).2, Told s e := by
  intro e he
  cases i with
  | «begin» id p folder op via =>
    simp only [step] at he
    split at he
    · cases he
    · exact start_told _ _ _ _ e he
  | answer id net =>
    simp only [step] at he
    split at he
    · rename_i c hc; exact answer_told h id c hc net e he
    · cases he
  | verify =>
    simp only [step] at he
    split at he <;> (rw [List.mem_singleton.1 he]; trivial)
  | deleteSource failsAt =>
    simp only [step, ite_true] at he
    split at he
    · split at he
      · exact dropSources_told _ _ _ _ _ e he
      · rw [List.mem_singleton.1 he]; trivial
    · rw [List.mem_singleton.1 he]; trivial
  | cleanup id folder =>
    simp only [step] at he
    split at he
    · cases he
    · rcases (cleanupStart_holds _ id _).2.2.1 e he with rfl | rfl <;> trivial
  | sweep id net =>
    simp only [step] at he
    split at he
    · exact sweep_told s s id _ net e he
    · cases he
  | edit | copy | expire | deleteLate | again =>
    simp only [step] at he
    repeat' split at he
    all_goals cases he
  | _ => cases he

/-- An object `deleteSource` takes was copied by a disk in its list. -/
theorem dropSources_removed (list : List (Folder × Disk)) : ∀ (s : State) (count : Nat)
    (failsAt : Option Nat), ∀ o ∈ s.bucket, o ∉ (dropSources {} s count list failsAt).1.bucket →
      ∃ e ∈ list, ∃ item ∈ e.2.items, item.copied = true ∧ item.key = o.key := by
  induction list with
  | nil => intro s _ _ o ho gone; exact absurd ho gone
  | cons a rest ih =>
    intro s count failsAt o ho gone
    unfold dropSources at gone
    split at gone
    · exact absurd ho gone
    · by_cases still : o ∈ (dropSource s a.1 a.2).bucket
      · obtain ⟨e, he, t⟩ := ih _ _ _ o still gone
        exact ⟨e, List.mem_cons_of_mem _ he, t⟩
      · refine ⟨a, List.mem_cons_self, ?_⟩
        simpa [dropSource, Cutover.without, ho] using still

/-- Reports that all say verified come from imports that all verify. -/
theorem reports_verified {s : State} {all : List Bool} (h : reports s = some all)
    (good : all.all id = true) : ∀ e ∈ s.imports, e.2.verified s.bucket = true := by
  unfold reports at h
  by_cases complete : (s.imports.all fun (_, d) => d.phase == some .complete && d.fresh) = true
  · rw [ite_eq_left_of_eq_true _ _ (eq_true complete)] at h
    cases h
    intro e he
    exact List.all_eq_true.1 good _ (List.mem_map_of_mem he)
  · rw [ite_eq_right_of_eq_false _ _ (eq_false complete)] at h
    cases h

/-- What `deleteSource` needs to take one object: every import verified, and one of them copied it. -/
theorem deleteSource_removed {s : State} (failsAt : Option Nat) (o : Object) (ho : o ∈ s.bucket)
    (gone : o ∉ (step {} s (.deleteSource failsAt)).1.bucket) :
    (∀ f ∈ s.made, ∀ d, s.disk f = some d → d.imports = true → d.verified s.bucket = true) ∧
      ∃ f d, s.disk f = some d ∧ ∃ item ∈ d.items, item.copied = true ∧ item.key = o.key := by
  have bucket : s.forVerify.bucket = s.bucket := (refreshed_rest s _).2.2.1
  have made : s.forVerify.made = s.made := (refreshed_rest s _).2.2.2.2.2.2
  have there : ∀ f, (s.forVerify.disk f).isSome = (s.disk f).isSome := refreshed_there s _
  have kept : o ∈ s.forVerify.bucket := by rw [bucket]; exact ho
  simp only [step, ite_true] at gone
  split at gone
  · rename_i all hall
    split at gone
    · rename_i good
      have verified := reports_verified hall (Bool.and_eq_true _ _ ▸ good).2
      constructor
      · intro f hf d hd imports
        obtain ⟨d', hd'⟩ := Option.isSome_iff_exists.1 (by rw [there f, hd]; rfl)
        obtain ⟨old, ho', p, _, i, _, del⟩ := refreshed_disk s _ f hd'
        rw [hd] at ho'; cases ho'
        have entry : (f, d') ∈ s.forVerify.imports := by
          refine List.mem_filterMap.2 ⟨f, by rw [made]; exact hf, ?_⟩
          have : d'.imports = true := by simpa only [Disk.imports, p, i] using imports
          simp [hd', this]
        simpa only [Disk.verified, p, i, del, bucket] using verified _ entry
      · obtain ⟨e, he, item, hi, c, k⟩ := dropSources_removed _ _ _ _ o kept gone
        obtain ⟨f, d'⟩ := e
        have hd' : s.forVerify.disk f = some d' := by
          obtain ⟨g, _, hg⟩ := List.mem_filterMap.1 he
          obtain ⟨d, hd, e⟩ := Option.bind_eq_some_iff.1 hg
          split at e
          · cases e; exact hd
          · cases e
        obtain ⟨old, ho', _, _, i, _⟩ := refreshed_disk s _ f hd'
        exact ⟨f, old, ho', item, i ▸ hi, c, k⟩
    · exact absurd kept gone
  · exact absurd kept gone

theorem below_append (f : Folder) (k rest : Key) : below f k = some rest ↔ k = f ++ rest := by
  induction f generalizing k with
  | nil => simp [below]
  | cons a f ih =>
    cases k with
    | nil => simp [below]
    | cons b k =>
      by_cases e : a = b
      · subst e; simp [below, ih]
      · simp [below, e]; intro e'; exact absurd e'.symm e

theorem owner_folder (key : Key) : isFolder (owner key) = true := by
  fun_induction owner key <;> simp_all [isFolder]

theorem owner_takes (key : Key) (some_ : key ≠ []) : takes (owner key) key = true := by
  fun_induction owner key with
  | case1 a h b rest ih =>
    have := ih (by simp)
    simpa [takes, below] using this
  | case2 key other =>
    simp only [takes, below, Bool.and_eq_true, bne_iff_ne, ne_eq, some_, not_false_eq_true,
      Bool.not_eq_eq_eq_not, Bool.not_true, true_and]
    unfold hidden
    split
    · rename_i a h b rest; exact absurd rfl (other a h b rest)
    · rfl

theorem takes_owner (f : Folder) (key : Key) (shape : isFolder f = true) (t : takes f key = true) :
    f = owner key := by
  fun_induction isFolder f generalizing key with
  | case1 =>
    simp only [takes, below, Bool.and_eq_true, Bool.not_eq_eq_eq_not, Bool.not_true] at t
    unfold owner
    split
    · simp [hidden] at t
    · rfl
  | case2 a h rest ih =>
    match key with
    | [] => simp [takes, below] at t
    | [b] => simp [takes, below] at t
    | b :: c :: more =>
      simp only [takes, below] at t
      by_cases e : a = b
      · by_cases e' : Part.hash h = c
        · subst e e'
          simp only [ite_true] at t
          have := ih more shape (by simpa [takes] using t)
          cases more with
          | nil =>
            exfalso
            have : below rest [] = none ∨ rest = [] := by cases rest <;> simp [below]
            rcases this with g | g <;> simp [g, below] at t
          | cons x more => rw [owner, ← this]
        · simp [e, e'] at t
      · simp [e] at t
  | case3 => cases shape

theorem folder_found (key : Key) (depth : (owner key).length ≤ 4) :
    owner key = [] ∨ owner key ∈ foldersOf key := by
  unfold foldersOf
  split
  · rename_i a h b k c rest
    have inner : owner (b :: Part.hash k :: c :: rest) = b :: .hash k :: owner (c :: rest) := rfl
    have outer : owner (a :: Part.hash h :: b :: Part.hash k :: c :: rest) =
        a :: .hash h :: b :: .hash k :: owner (c :: rest) := rfl
    rw [outer] at depth ⊢
    have : owner (c :: rest) = [] := by simpa using depth
    simp [this]
  · rename_i a h b rest other
    have outer : owner (a :: Part.hash h :: b :: rest) = a :: .hash h :: owner (b :: rest) := rfl
    have : owner (b :: rest) = [] := by
      match rest with
      | [] => rfl
      | [_] => simp [owner]
      | .hash k :: c :: more => exact (other _ _ _ rfl).elim
      | .name k :: c :: more => rfl
    simp [outer, this]
  · rename_i other
    left
    unfold owner
    split
    · exact absurd rfl (other _ _ _ _)
    · rfl

theorem accounted (s : State) (owners : Owners) (o : Object) (ho : o ∈ s.bucket)
    (named : (s.settings .convex).legacy = .right) (depth : (owner o.key).length ≤ 4) :
    owner o.key = [] ∨ (s.disk (owner o.key)).isSome = true ∨
      owner o.key ∈ (waiting s owners).1 ∨ owner o.key ∈ (waiting s owners).2 := by
  rcases folder_found o.key depth with e | found
  · exact Or.inl e
  · by_cases made : (s.disk (owner o.key)).isSome = true
    · exact Or.inr (Or.inl made)
    · have old : owner o.key ∈ oldFolders s := by
        simp only [oldFolders, named, ite_true, List.mem_eraseDups]
        exact List.mem_flatMap.2 ⟨o, ho, found⟩
      have : owner o.key ∈ (oldFolders s).filter fun f => (s.disk f).isNone :=
        List.mem_filter.2 ⟨old, by simpa using made⟩
      right; right
      simp only [waiting, List.partition_eq_filter_filter, List.mem_filter, Function.comp]
      by_cases who : owned owners (owner o.key) = true
      · exact Or.inl ⟨List.mem_filter.1 this, who⟩
      · exact Or.inr ⟨List.mem_filter.1 this, by simpa using who⟩

theorem named_deletes {s : State} (w : Whole s) (i : Input) (o : Object) (ho : o ∈ s.bucket)
    (gone : o ∉ (step {} s i).1.bucket) :
    (∃ failsAt, i = .deleteSource failsAt) ∨ (∃ f, i = .deleteLate f) ∨
      (∃ id net c, i = .sweep id net ∧ s.cleanups id = some c ∧ inside c.folder o.key = true) ∨
      (∃ p, i = .oldPut p) ∨ ∃ key, i = .oldDelete key := by
  cases i with
  | deleteSource failsAt => exact Or.inl ⟨_, rfl⟩
  | deleteLate f => exact Or.inr (Or.inl ⟨f, rfl⟩)
  | oldPut p => exact Or.inr (Or.inr (Or.inr (Or.inl ⟨p, rfl⟩)))
  | oldDelete key => exact Or.inr (Or.inr (Or.inr (Or.inr ⟨key, rfl⟩)))
  | sweep id net =>
    refine Or.inr (Or.inr (Or.inl ?_))
    simp only [step] at gone
    split at gone
    · rename_i c hc
      exact ⟨id, net, c, rfl, hc, (sweep_bounds w id c hc net).1 o ho gone⟩
    · exact absurd ho gone
  | _ =>
    exfalso
    apply gone
    simp only [step]
    repeat' split
    all_goals first
      | exact ho
      | (rw [(start_quiet _ _ _).same]; exact ho)
      | (rw [(answer_quiet _ _ _ _).same]; exact ho)
      | (rw [(refreshed_quiet s _).same]; exact ho)
      | (rw [show s.forVerify.bucket = s.bucket from (refreshed_quiet s _).same]; exact ho)
      | (rw [(cleanupStart_holds _ _ _).2.1]; exact ho)

theorem deleteLate_removed {s : State} (f : Folder) (o : Object) (ho : o ∈ s.bucket)
    (gone : o ∉ (step {} s (.deleteLate f)).1.bucket) :
    ∃ d, s.disk f = some d ∧ d.verified s.bucket = true ∧ ∃ item ∈ d.items, item.copied = true ∧ item.key = o.key := by
  simp only [step] at gone
  split at gone
  · rename_i d hd
    split at gone
    · rename_i ok
      exact ⟨d, hd, (Bool.and_eq_true _ _ ▸ ok).2, by simpa [dropSource, Cutover.without, ho] using gone⟩
    · exact absurd ho gone
  · exact absurd ho gone

theorem set_set {α β : Type} [DecidableEq α] (f : α → β) (a : α) (x y : β) :
    set (set f a x) a y = set f a y := by
  funext z; by_cases h : z = a <;> simp [set, h]

theorem first_use (settings : Proc → Settings) (old : List Object) (p : Proc) (folder : Folder)
    (legacy : (settings p).legacy = .right) (platform : (settings p).platform ≠ .wrong)
    (keys : (settings p).keys = true) :
    ((system {} settings old).effects ([.begin 0 p folder .mount none] ++ List.replicate 4 (.answer 0 .ok))) =
      [.answered 0 folder ((old.filter (takes folder ·.key)).map (·.key)) []] := by
  let s0 : State := { settings := settings, bucket := old }
  let c : Call := { proc := p, folder := folder, op := .mount, after := .file }
  let disk := listed {} s0 .right folder
  have ready : disk.phase ≠ some .listing := by
    simp only [disk, listed]
    generalize List.isEmpty _ = none
    cases none <;> simp
  have e1 : step {} s0 (.begin 0 p folder .mount none) = s0.waitFor 0 c .makeStatus := by
    simp [step, start, enterMake, s0, c, legacy]
  have at_ : ∀ (s : State) (w : Wait) (net : Net), step {} (s.waitFor 0 c w).1 (.answer 0 net) =
      answer {} (s.waitFor 0 c w).1 0 { c with wait := w } net := by
    intro s w net; simp [step, State.waitFor, set]
  have sure : ∀ w, (s0.waitFor 0 c w).1.mustLook {} p = false := by
    intro w
    rcases hp : (settings p).platform <;> simp_all [State.mustLook, State.waitFor, s0]
  have e2 : answer {} (s0.waitFor 0 c .makeStatus).1 0 { c with wait := .makeStatus } .ok =
      s0.waitFor 0 c (.makeKeys .right) := by
    have here := sure .makeStatus
    simp only [answer, makeStatus, reduceCtorEq, ite_false]
    simp only [State.waitFor, s0, c] at here ⊢
    simp [here, mintKeys, State.waitFor, set_set, legacy, keys]
  have e3 : answer {} (s0.waitFor 0 c (.makeKeys .right)).1 0 { c with wait := .makeKeys .right } .ok =
      s0.waitFor 0 c (.put (some .right)) := by
    simp [answer, State.waitFor, set_set, c]
  have e4 : answer {} (s0.waitFor 0 c (.put (some .right))).1 0 { c with wait := .put (some .right) } .ok =
      (s0.putDisk folder disk).waitFor 0 c .file := by
    simp [answer, putAnswer, afterMake, State.waitFor, State.putDisk, set_set, s0, c, disk, listed]
  have e5 : (answer {} ((s0.putDisk folder disk).waitFor 0 c .file).1 0
      { c with wait := .file } .ok).2 = [.answered 0 folder disk.shown disk.edited] := by
    simp [answer, fileAnswer, State.waitFor, State.putDisk, State.finish, set, c, ready]
  have shows : disk.shown = (old.filter (takes folder ·.key)).map (·.key) ∧ disk.edited = [] := by
    simp [disk, listed, Disk.shown, Disk.edited, s0, Function.comp_def]
  let out (s : State) (rest : List Input) : List Effect := ((system {} settings old).runFrom s rest).2
  have run : ∀ s i rest, out s (i :: rest) = (step {} s i).2 ++ out (step {} s i).1 rest := fun _ _ _ => rfl
  show out s0 [.begin 0 p folder .mount none, .answer 0 .ok, .answer 0 .ok, .answer 0 .ok, .answer 0 .ok] = _
  rw [run, e1, run, at_, e2, run, at_, e3, run, at_, e4, run, at_, e5, shows.1, shows.2]
  rfl

/-- One answer to a cleanup in a legal run, and all that comes after it. -/
theorem after_sweep {settings : Proc → Settings} {old : List Object} (named : ∀ p, (settings p).Named)
    {trace later : List Input} {id : Nat} {net : Net} {c : Cleanup} {folder : Folder}
    (legal : Legal {} (system {} settings old).init (trace ++ .sweep id net :: later))
    (running : ((system {} settings old).final trace).cleanups id = some c) (covers : c.covers folder = true)
    (done : let s := (system {} settings old).final trace
      Effect.cleaned id ∈ (step {} s (.sweep id net)).2 ∨
        ((s.disk folder).isSome = true ∧ (step {} s (.sweep id net)).1.disk folder = none)) :
    Gone ((system {} settings old).final (trace ++ .sweep id net :: later)) folder := by
  have split : ∀ s, Legal {} s (trace ++ .sweep id net :: later) → Legal {} s trace ∧
      Legal {} ((system {} settings old).runFrom s trace).1 (.sweep id net :: later) := by
    clear running done legal
    induction trace with
    | nil => intro s h; exact ⟨trivial, h⟩
    | cons j rest ih => intro s h; exact ⟨⟨h.1, (ih _ h.2).1⟩, (ih _ h.2).2⟩
  obtain ⟨before, rest⟩ := split _ legal
  have w := final_whole named before
  have moves : step {} ((system {} settings old).final trace) (.sweep id net) =
      sweep {} ((system {} settings old).final trace) id c net := by simp only [step, running]
  dsimp only at done
  rw [moves] at done
  have now := (sweep_gone w id c running net folder covers done).1
  refine (congrArg (fun r => Gone r.1 folder) (System.runFrom_append (system {} settings old) _ trace _)).mpr ?_
  refine run_gone (settings := settings) (old := old) later _ (step_whole w _ rest.1) rest.2 ?_
  show Gone (step {} ((system {} settings old).final trace) (.sweep id net)).1 folder
  rw [moves]; exact now

end Spec.Sandbox.Cutover.Proofs
