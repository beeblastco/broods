import Spec.Kit
import Spec.Sandbox.Cutover.Model

/-! Lemmas for `Cutover/Theorems.lean`: the invariant of a legal run, one kind of input at a time. -/

namespace Spec.Sandbox.Cutover.Proofs

open Spec.Sandbox.Cutover

/-- A disk made now without an import, or read while missing, hides nothing. -/
def Safe (s : State) (f : Folder) : Prop :=
  s.ended f = true ∨ due s f = [] ∨ ∃ d, s.disk f = some d

/-- What holds of a running call by the answer it waits for. -/
def CallOk (s : State) (c : Call) : Prop :=
  match c.wait with
  | .openFolders b | .makeFolders b | .makeBytes b => b = .right
  | .makeKeys b | .put (some b) => b ≠ .wrong
  | .put none | .file => Safe s c.folder
  | _ => True

/-- Each old file a disk owes is on it, or was edited there. -/
def Full (s : State) (f : Folder) (d : Disk) : Prop :=
  ∀ k ∈ due s f, k ∈ d.items.map (·.key) ∨ k ∈ d.edited

structure World (s : State) : Prop where
  named : ∀ p, (s.settings p).Named
  noOld : ∀ p, (s.memory p).noOld = true → s.bucket = []
  moved : ∀ f, s.moved f ≠ [] → ∃ d, s.disk f = some d ∧ d.phase ≠ some .listing
  full : ∀ f d, s.disk f = some d → d.phase ≠ some .listing → s.ended f = false → Full s f d
  source : ∀ f d, s.disk f = some d → d.source ≠ .wrong
  opened : ∀ p, (s.settings p).legacy = .unset → ∀ f ∈ (s.memory p).opened,
    s.ended f = true ∨ ∃ d, s.disk f = some d
  items : ∀ f d, s.disk f = some d → ∀ item ∈ d.items, takes f item.key = true

def Calls (s : State) : Prop := ∀ id c, s.calls id = some c → CallOk s c

def Inv (s : State) : Prop := World s ∧ Calls s

theorem mem_due {s : State} {f : Folder} {k : Key} :
    k ∈ due s f ↔ (∃ o ∈ s.bucket, takes f o.key = true ∧ o.key = k) ∨ k ∈ s.moved f := by
  simp [due, and_assoc]

theorem set_same {α β : Type} [DecidableEq α] (f : α → β) (a : α) (b : β) : set f a b a = b := by
  simp [set]

theorem set_other {α β : Type} [DecidableEq α] (f : α → β) {a x : α} (b : β) (h : x ≠ a) :
    set f a b x = f x := by simp [set, h]

/-- A call stays right in a state that is at least as safe for its folder. -/
theorem CallOk.mono {s t : State} {c : Call} (h : CallOk s c)
    (safe : Safe s c.folder → Safe t c.folder) : CallOk t c := by
  unfold CallOk at h ⊢
  split at h <;> simp_all

theorem waitFor_inv {s : State} (h : Inv s) (id : Nat) (c : Call) (w : Wait)
    (ok : CallOk s { c with wait := w }) : Inv (s.waitFor id c w).1 := by
  refine ⟨⟨h.1.named, h.1.noOld, h.1.moved, h.1.full, h.1.source, h.1.opened, h.1.items⟩, ?_⟩
  intro i c' hc
  by_cases hi : i = id
  · subst hi
    simp only [State.waitFor, set_same, Option.some.injEq] at hc
    subst hc
    exact ok
  · simp only [State.waitFor, set_other _ _ hi] at hc
    exact h.2 i c' hc

theorem finish_inv {s : State} (h : Inv s) (id : Nat) (e : Effect) : Inv (s.finish id e).1 := by
  refine ⟨⟨h.1.named, h.1.noOld, h.1.moved, h.1.full, h.1.source, h.1.opened, h.1.items⟩, ?_⟩
  intro i c' hc
  by_cases hi : i = id
  · subst hi
    simp [State.finish, set_same] at hc
  · simp only [State.finish, set_other _ _ hi] at hc
    exact h.2 i c' hc

theorem remember_inv {s : State} (h : Inv s) (p : Proc) (m : Memory)
    (noOld : m.noOld = true → s.bucket = [])
    (opened : (s.settings p).legacy = .unset → ∀ f ∈ m.opened,
      s.ended f = true ∨ ∃ d, s.disk f = some d) :
    Inv (s.remember p m) := by
  refine ⟨⟨h.1.named, ?_, h.1.moved, h.1.full, h.1.source, ?_, h.1.items⟩, h.2⟩
  · intro q hq
    by_cases e : q = p
    · subst e; simp only [State.remember, set_same] at hq; exact noOld hq
    · simp only [State.remember, set_other _ _ e] at hq; exact h.1.noOld q hq
  · intro q hq f hf
    by_cases e : q = p
    · subst e; simp only [State.remember, set_same] at hf; exact opened hq f hf
    · simp only [State.remember, set_other _ _ e] at hf; exact h.1.opened q hq f hf

theorem open_inv {s : State} (h : Inv s) (p : Proc) (f : Folder) (d : Disk)
    (hd : s.disk f = some d) : Inv (s.open p f) := by
  refine remember_inv h p _ (h.1.noOld p) ?_
  intro hu g hg
  rcases List.mem_cons.1 hg with e | hg
  · subst e; exact Or.inr ⟨d, hd⟩
  · exact h.1.opened p hu g hg

theorem putDisk_disk (s : State) (f : Folder) (d : Disk) : (s.putDisk f d).disk f = some d := by
  simp [State.putDisk, set_same]

theorem putDisk_other (s : State) {f g : Folder} (d : Disk) (e : g ≠ f) :
    (s.putDisk f d).disk g = s.disk g := by simp [State.putDisk, set_other _ _ e]

theorem safe_putDisk {s : State} (f g : Folder) (d : Disk) (h : Safe s g) :
    Safe (s.putDisk f d) g := by
  by_cases e : g = f
  · subst e; exact Or.inr (Or.inr ⟨d, putDisk_disk s g d⟩)
  · rcases h with h | h | ⟨d', h⟩
    · exact Or.inl h
    · exact Or.inr (Or.inl h)
    · exact Or.inr (Or.inr ⟨d', by rw [putDisk_other s d e]; exact h⟩)

/-- What a disk must be to be put in place. -/
structure Fine (s : State) (f : Folder) (d : Disk) : Prop where
  moved : s.moved f ≠ [] → d.phase ≠ some .listing
  full : d.phase ≠ some .listing → s.ended f = false → Full s f d
  source : d.source ≠ .wrong
  items : ∀ item ∈ d.items, takes f item.key = true

/-- A disk is made or changed. -/
theorem putDisk_inv {s : State} (h : Inv s) (f : Folder) (d : Disk) (fine : Fine s f d) :
    Inv (s.putDisk f d) := by
  have split : ∀ {g d'}, (s.putDisk f d).disk g = some d' → (g = f ∧ d' = d) ∨ s.disk g = some d' := by
    intro g d' hd
    by_cases e : g = f
    · subst e; rw [putDisk_disk] at hd; exact Or.inl ⟨rfl, (Option.some.inj hd).symm⟩
    · rw [putDisk_other s d e] at hd; exact Or.inr hd
  refine ⟨⟨h.1.named, h.1.noOld, ?_, ?_, ?_, ?_, ?_⟩, ?_⟩
  · intro g hg
    by_cases e : g = f
    · subst e; exact ⟨d, putDisk_disk s g d, fine.moved hg⟩
    · rw [putDisk_other s d e]; exact h.1.moved g hg
  · intro g d' hd
    rcases split hd with ⟨rfl, rfl⟩ | hd
    · exact fine.full
    · exact h.1.full g d' hd
  · intro g d' hd
    rcases split hd with ⟨rfl, rfl⟩ | hd
    · exact fine.source
    · exact h.1.source g d' hd
  · intro p hu g hg
    by_cases e : g = f
    · subst e; exact Or.inr ⟨d, putDisk_disk s g d⟩
    · simpa [State.putDisk, set_other _ _ e] using h.1.opened p hu g hg
  · intro g d' hd
    rcases split hd with ⟨rfl, rfl⟩ | hd
    · exact fine.items
    · exact h.1.items g d' hd
  · intro id c hc
    exact (h.2 id c hc).mono (safe_putDisk f _ d)

/-- A disk that is there stays fine when only its edits grow or its state moves on. -/
theorem Fine.of_old {s : State} (h : Inv s) {f : Folder} {d e : Disk} (hd : s.disk f = some d)
    (ready : e.phase = some .listing ↔ d.phase = some .listing) (source : e.source = d.source)
    (items : e.items.map (·.key) = d.items.map (·.key)) (edited : ∀ k ∈ d.edited, k ∈ e.edited) :
    Fine s f e := by
  refine ⟨?_, ?_, ?_, ?_⟩
  · intro hm hl
    obtain ⟨d', hd', r⟩ := h.1.moved f hm
    rw [hd] at hd'; cases hd'
    exact r (ready.1 hl)
  · intro hr he k hk
    have old : d.phase ≠ some .listing := fun l => hr (ready.2 l)
    rcases h.1.full f d hd old he k hk with a | a
    · exact Or.inl (items ▸ a)
    · exact Or.inr (edited k a)
  · rw [source]; exact h.1.source f d hd
  · intro item hi
    have : item.key ∈ d.items.map (·.key) := items ▸ List.mem_map_of_mem hi
    obtain ⟨j, hj, e⟩ := List.mem_map.1 this
    rw [← e]; exact h.1.items f d hd j hj

/-- With no old object in the bucket, a first disk hides nothing. -/
theorem safe_of_empty {s : State} (h : Inv s) (empty : s.bucket = []) (f : Folder) : Safe s f := by
  by_cases hm : s.moved f = []
  · exact Or.inr (Or.inl (by simp [due, empty, hm]))
  · obtain ⟨d, hd, _⟩ := h.1.moved f hm
    exact Or.inr (Or.inr ⟨d, hd⟩)

/-- Where the setting is missing, `FILESYSTEM_BUCKET_NAME` is right. -/
theorem platform_right {s : State} (h : Inv s) (p : Proc) (unset : (s.settings p).legacy = .unset) :
    (s.settings p).platform = .right := by
  rcases (h.1.named p).2.2 with l | r
  · rw [unset] at l; cases l
  · exact r

theorem enterMake_inv {s : State} (h : Inv s) (id : Nat) (c : Call) :
    Inv (enterMake {} s id c).1 := by
  unfold enterMake
  simp only [Bool.false_and, Bool.false_eq_true, ite_false, Bool.not_true, Bool.or_false]
  split
  · rename_i unset
    have right := platform_right h c.maker unset
    simp only [right]
    split
    · rename_i known
      simp only [reduceCtorEq, decide_false, Bool.or_false] at known
      exact waitFor_inv h id c _ (safe_of_empty h (h.1.noOld _ known) c.folder)
    · exact waitFor_inv h id c _ rfl
  · exact waitFor_inv h id c _ trivial

theorem enterFile_inv {s : State} (h : Inv s) (id : Nat) (c : Call) : Inv (enterFile {} s id c).1 := by
  unfold enterFile
  split
  · rename_i known
    simp only [Bool.false_or, Bool.and_eq_true, List.contains_iff_mem, decide_eq_true_eq] at known
    refine waitFor_inv h id c _ ?_
    rcases h.1.opened c.proc known.2 c.folder known.1 with e | e
    · exact Or.inl e
    · exact Or.inr (Or.inr e)
  · exact waitFor_inv h id c _ trivial

theorem afterMake_inv {s : State} (h : Inv s) (id : Nat) (c : Call) (d : Disk)
    (hd : s.disk c.folder = some d) : Inv (afterMake {} s id c).1 := by
  unfold afterMake
  split
  · exact finish_inv h id _
  · exact enterFile_inv h id _
  · exact waitFor_inv h id c _ (Or.inr (Or.inr ⟨d, hd⟩))
  · exact waitFor_inv (open_inv h c.proc c.folder d hd) id c _ (Or.inr (Or.inr ⟨d, hd⟩))
  · exact enterFile_inv h id _

theorem noOldFiles_inv {s : State} (h : Inv s) (id : Nat) (c : Call) (p : Proc) (next : Wait)
    (safe : (∀ f, Safe s f) → CallOk s { c with wait := next }) :
    Inv (noOldFiles s id c p .right next).1 := by
  unfold noOldFiles
  split
  · exact finish_inv h id _
  · rename_i none
    have empty : s.bucket = [] := by simpa using none
    refine waitFor_inv (remember_inv h p { s.memory p with noOld := true } (fun _ => empty) (h.1.opened p)) id c _ ?_
    exact safe fun f => safe_of_empty h empty f

theorem openStatus_inv {s : State} (h : Inv s) (id : Nat) (c : Call) :
    Inv (openStatus {} s id c).1 := by
  unfold openStatus
  simp only [Bool.not_true, Bool.or_false]
  split
  · exact enterMake_inv h id _
  · rcases hd : s.disk c.folder with _ | d
    · simp only [Option.map_none, decide_true, Bool.true_and, Bool.true_or, ite_true]
      split
      · rename_i unset
        have right := platform_right h c.proc (by simpa using unset)
        simp only [right]
        split
        · rename_i known
          simp only [reduceCtorEq, decide_false, Bool.or_false] at known
          exact waitFor_inv h id c _ (safe_of_empty h (h.1.noOld _ known) c.folder)
        · split
          · exact finish_inv h id _
          · exact waitFor_inv h id c _ rfl
      · exact enterMake_inv h id _
    · simp only [Option.map_some, reduceCtorEq, decide_false, Bool.false_and, ite_false,
        Bool.false_or, Bool.false_eq_true]
      split
      · exact enterMake_inv h id _
      · split
        · exact finish_inv h id _
        · split
          · exact enterFile_inv (open_inv h c.proc c.folder d hd) id _
          · exact waitFor_inv (open_inv h c.proc c.folder d hd) id c _ (Or.inr (Or.inr ⟨d, hd⟩))

theorem mintKeys_inv {s : State} (h : Inv s) (id : Nat) (c : Call) : Inv (mintKeys s id c).1 := by
  unfold mintKeys
  dsimp only
  split
  · exact finish_inv h id _
  · exact waitFor_inv h id c _ (h.1.named c.maker).1

theorem makeStatus_inv {s : State} (h : Inv s) (id : Nat) (c : Call) :
    Inv (makeStatus {} s id c).1 := by
  unfold makeStatus
  dsimp only
  split
  · split
    · exact mintKeys_inv h id c
    · exact finish_inv h id _
  · rename_i d hd
    have there : Safe s c.folder := Or.inr (Or.inr ⟨d, hd⟩)
    split
    · exact waitFor_inv h id c (.put none) there
    · split
      · exact waitFor_inv (remember_inv h c.maker (s.memory c.maker) (h.1.noOld _) (h.1.opened _)) id c
          (.put none) there
      · split
        · exact waitFor_inv h id c (.put none) there
        · exact mintKeys_inv h id c

/-- What Byeol lists for a folder is all it owes. -/
theorem listed_fine {s : State} (h : Inv s) (f : Folder)
    (first : ∀ d, s.disk f = some d → d.phase = some .listing) : Fine s f (listed {} s .right f) := by
  have none_moved : s.moved f = [] := by
    refine Classical.byContradiction fun hm => ?_
    obtain ⟨d, hd, r⟩ := h.1.moved f hm
    exact r (first d hd)
  have hf : ∀ o : Object, (takes f o.key || (!({} : Rules).hides && f == [] && o.key != [])) =
      takes f o.key := by intro o; simp
  refine ⟨fun hm => absurd none_moved hm, ?_, by simp [listed], ?_⟩
  · intro _ _ k hk
    rcases mem_due.1 hk with ⟨o, ho, t, e⟩ | hm
    · left
      simp only [listed, ite_true, hf, List.map_map]
      exact List.mem_map.2 ⟨o, List.mem_filter.2 ⟨ho, t⟩, e⟩
    · rw [none_moved] at hm; cases hm
  · intro item hi
    simp only [listed, ite_true, hf] at hi
    obtain ⟨o, ho, e⟩ := List.mem_map.1 hi
    rw [← e]; exact (List.mem_filter.1 ho).2

theorem putAnswer_inv {s : State} (h : Inv s) (f : Folder) (source : Option Setting) (away : Bool)
    (named : source ≠ some .wrong) (safe : source = none → Safe s f) :
    Inv (putAnswer {} s f source away).1 ∧
      ((putAnswer {} s f source away).2 = true → ∃ d, (putAnswer {} s f source away).1.disk f = some d) := by
  rcases source with _ | b
  · rcases hd : s.disk f with _ | d
    · simp only [putAnswer, hd]
      refine ⟨putDisk_inv h f _ ⟨by simp, ?_, by simp, by simp⟩, fun _ => ⟨_, putDisk_disk s f _⟩⟩
      intro _ alive k hk
      rcases safe rfl with e | e | ⟨d, e⟩
      · rw [alive] at e; cases e
      · rw [e] at hk; cases hk
      · rw [hd] at e; cases e
    · simp only [putAnswer, hd]
      exact ⟨h, fun _ => ⟨d, rfl⟩⟩
  · cases b with
    | wrong => exact absurd rfl named
    | unset => simp [putAnswer, h]
    | right =>
      rcases hd : s.disk f with _ | d
      · simp only [putAnswer, hd]
        split
        · have hm : s.moved f = [] := by
            refine Classical.byContradiction fun hm => ?_
            obtain ⟨d, e, _⟩ := h.1.moved f hm
            rw [hd] at e; cases e
          exact ⟨putDisk_inv h f _ ⟨fun a => absurd hm a, by simp, by simp, by simp⟩, by simp⟩
        · exact ⟨putDisk_inv h f _ (listed_fine h f (by simp [hd])), fun _ => ⟨_, putDisk_disk s f _⟩⟩
      · simp only [putAnswer, hd]
        split
        · exact ⟨h, by simp⟩
        · split
          · refine ⟨putDisk_inv h f _ ?_, fun _ => ⟨_, putDisk_disk s f _⟩⟩
            exact .of_old h hd Iff.rfl rfl rfl fun _ => id
          · rename_i l
            split
            · exact ⟨h, by simp⟩
            · refine ⟨putDisk_inv h f _ (listed_fine h f ?_), fun _ => ⟨_, putDisk_disk s f _⟩⟩
              intro d' e; rw [hd] at e; cases e; simpa using l

theorem write_edited {d : Disk} (key : Key) : ∀ k ∈ d.edited,
    k ∈ ({ d with written := key :: d.written, removed := d.removed.filter (· != key) } : Disk).edited := by
  intro k hk
  by_cases e : k = key <;> simp_all [Disk.edited]

theorem remove_edited {d : Disk} (key : Key) : ∀ k ∈ d.edited,
    k ∈ ({ d with removed := key :: d.removed, written := d.written.filter (· != key) } : Disk).edited := by
  intro k hk
  by_cases e : k = key <;> simp_all [Disk.edited]

theorem fileAnswer_inv {s : State} (h : Inv s) (id : Nat) (c : Call) (again : Bool) :
    Inv (fileAnswer {} s id c again).1 := by
  unfold fileAnswer
  split
  · exact finish_inv h id _
  · split
    · exact finish_inv h id _
    · exact enterMake_inv h id _
  · exact finish_inv h id _
  · rename_i d op hd
    split
    · exact finish_inv h id _
    · split
      · refine finish_inv (putDisk_inv h _ _ ?_) id _
        exact .of_old h hd Iff.rfl rfl rfl (write_edited _)
      · exact finish_inv h id _

theorem answer_inv {s : State} (h : Inv s) (id : Nat) (c : Call) (hc : s.calls id = some c) (net : Net) :
    Inv (answer {} s id c net).1 := by
  have ok := h.2 id c hc
  unfold answer
  split
  · exact finish_inv h id _
  · unfold CallOk at ok
    split
    · rename_i source hw
      have p := putAnswer_inv h c.folder source (net = .away)
        (by rintro rfl; rw [hw] at ok; exact ok rfl) (by rintro rfl; rw [hw] at ok; exact ok)
      dsimp only
      split
      · rename_i usable
        obtain ⟨d, hd⟩ := p.2 (Bool.and_eq_true _ _ ▸ usable).1
        exact afterMake_inv p.1 id c d hd
      · exact finish_inv p.1 id _
    · dsimp only
      split
      · exact finish_inv (fileAnswer_inv h id c _) id _
      · exact fileAnswer_inv h id c _
    · split
      · exact finish_inv h id _
      · split
        · exact openStatus_inv h id c
        · rename_i hw; rw [hw] at ok
          cases ok; exact noOldFiles_inv h id c _ _ fun a => a c.folder
        · rename_i hw; rw [hw] at ok
          cases ok
          split
          · rename_i there
            exact waitFor_inv h id c _ (Or.inr (Or.inr (Option.isSome_iff_exists.1 there)))
          · split
            · exact waitFor_inv h id c _ rfl
            · exact finish_inv h id _
        · rename_i hw; rw [hw] at ok
          cases ok; exact noOldFiles_inv h id c _ _ fun a => a c.folder
        · exact makeStatus_inv h id c
        · rename_i hw; rw [hw] at ok
          exact waitFor_inv h id c _ ok
        · exact h

theorem start_inv {s : State} (h : Inv s) (id : Nat) (c : Call) : Inv (start {} s id c).1 := by
  unfold start
  split
  · exact enterMake_inv h id _
  · exact enterMake_inv h id _
  · exact enterFile_inv h id _

/-- Nothing is owed that was not owed before. -/
theorem due_sub {s t : State} {f : Folder} (bucket : ∀ o ∈ t.bucket, o ∈ s.bucket)
    (moved : t.moved f = s.moved f) {k : Key} (h : k ∈ due t f) : k ∈ due s f := by
  rcases mem_due.1 h with ⟨o, ho, e⟩ | h
  · exact mem_due.2 (Or.inl ⟨o, bucket o ho, e⟩)
  · exact mem_due.2 (Or.inr (moved ▸ h))

theorem due_none {s t : State} {f : Folder} (sub : ∀ k ∈ due t f, k ∈ due s f) (h : due s f = []) :
    due t f = [] := by
  refine List.eq_nil_iff_forall_not_mem.2 fun k hk => ?_
  have := sub k hk
  rw [h] at this; cases this

/-- `s` after one folder's disk went. -/
def without (s : State) (f : Folder) (bucket : List Object) (ended : Folder → Bool) : State :=
  { s with disk := set s.disk f none, made := s.made.erase f, moved := set s.moved f [],
           ended := ended, bucket := bucket }

/-- One folder's disk goes, and some objects of the bucket with it. -/
theorem removed_inv {s : State} (h : Inv s) (f : Folder) (bucket : List Object) (ended : Folder → Bool)
    (sub : ∀ o ∈ bucket, o ∈ s.bucket) (others : ∀ g, g ≠ f → ended g = s.ended g)
    (gone : ended f = true ∨ ((∀ id c, s.calls id = some c → c.folder ≠ f) ∧
      ∀ p, f ∈ (s.memory p).opened → (s.settings p).legacy ≠ .unset)) :
    Inv (without s f bucket ended) := by
  have there : ∀ {g d}, set s.disk f none g = some d → g ≠ f ∧ s.disk g = some d := by
    intro g d hd
    by_cases e : g = f
    · subst e; simp [set_same] at hd
    · rw [set_other _ _ e] at hd; exact ⟨e, hd⟩
  have owes : ∀ {g}, g ≠ f → ∀ k ∈ due (without s f bucket ended) g, k ∈ due s g :=
    fun e _ => due_sub sub (set_other _ _ e)
  refine ⟨⟨h.1.named, ?_, ?_, ?_, ?_, ?_, ?_⟩, ?_⟩
  · intro p hp
    have empty := h.1.noOld p hp
    refine List.eq_nil_iff_forall_not_mem.2 fun o ho => ?_
    have := sub o ho
    rw [empty] at this; cases this
  · intro g hg
    by_cases e : g = f
    · subst e; exact absurd (set_same _ _ _) hg
    · simp only [without, set_other _ _ e] at hg ⊢; exact h.1.moved g hg
  · intro g d hd r alive k hk
    obtain ⟨e, hd⟩ := there hd
    exact h.1.full g d hd r (by rw [← others g e]; exact alive) k (owes e k hk)
  · intro g d hd; exact h.1.source g d (there hd).2
  · intro p hu g hg
    by_cases e : g = f
    · subst e
      rcases gone with a | a
      · exact Or.inl a
      · exact absurd hu (a.2 p hg)
    · simp only [without, set_other _ _ e, others g e]; exact h.1.opened p hu g hg
  · intro g d hd; exact h.1.items g d (there hd).2
  · intro id c hc
    by_cases e : c.folder = f
    · rcases gone with a | a
      · exact (h.2 id c hc).mono fun _ => Or.inl (by rw [e]; exact a)
      · exact absurd e (a.1 id c hc)
    · refine (h.2 id c hc).mono ?_
      rintro (a | a | ⟨d, a⟩)
      · exact Or.inl (by simpa only [without, others _ e] using a)
      · exact Or.inr (Or.inl (due_none (owes e) a))
      · exact Or.inr (Or.inr ⟨d, by simpa only [without, set_other _ _ e] using a⟩)

/-- New keys change no file and no phase. -/
theorem refreshed_disk (s : State) (which : Folder → Disk → Bool) (f : Folder) {d : Disk}
    (hd : (s.refreshed which).disk f = some d) :
    ∃ old, s.disk f = some old ∧ d.phase = old.phase ∧ d.source = old.source ∧ d.items = old.items ∧
      d.edited = old.edited ∧ d.deleting = old.deleting := by
  unfold State.refreshed at hd
  split at hd
  · obtain ⟨old, ho, e⟩ := Option.map_eq_some_iff.1 hd
    refine ⟨old, ho, ?_⟩
    split at e <;> subst e <;> simp [Disk.edited]
  · exact ⟨d, hd, rfl, rfl, rfl, rfl, rfl⟩

theorem refreshed_there (s : State) (which : Folder → Disk → Bool) (f : Folder) :
    ((s.refreshed which).disk f).isSome = (s.disk f).isSome := by
  unfold State.refreshed
  split <;> simp

theorem refreshed_rest (s : State) (which : Folder → Disk → Bool) : (s.refreshed which).settings = s.settings ∧
    (s.refreshed which).memory = s.memory ∧ (s.refreshed which).bucket = s.bucket ∧
    (s.refreshed which).calls = s.calls ∧ (s.refreshed which).moved = s.moved ∧
    (s.refreshed which).ended = s.ended ∧ (s.refreshed which).made = s.made := by
  unfold State.refreshed
  split <;> simp

theorem refreshed_inv {s : State} (h : Inv s) (which : Folder → Disk → Bool) : Inv (s.refreshed which) := by
  obtain ⟨se, me, bu, ca, mo, en, _⟩ := refreshed_rest s which
  have some_ : ∀ {f d}, s.disk f = some d → ∃ d', (s.refreshed which).disk f = some d' := by
    intro f d hd
    exact Option.isSome_iff_exists.1 (by rw [refreshed_there, hd]; rfl)
  have owes : ∀ f, due (s.refreshed which) f = due s f := by intro f; simp [due, bu, mo]
  refine ⟨⟨by rw [se]; exact h.1.named, by rw [me, bu]; exact h.1.noOld, ?_, ?_, ?_, ?_, ?_⟩, ?_⟩
  · intro f hf
    rw [mo] at hf
    obtain ⟨d, hd, r⟩ := h.1.moved f hf
    obtain ⟨d', hd'⟩ := some_ hd
    obtain ⟨old, ho, p, _⟩ := refreshed_disk s which f hd'
    rw [hd] at ho; cases ho
    exact ⟨d', hd', by rw [p]; exact r⟩
  · intro f d hd r alive k hk
    obtain ⟨old, ho, p, _, i, e, _⟩ := refreshed_disk s which f hd
    rw [i, e]
    exact h.1.full f old ho (by rw [← p]; exact r) (by rw [← en]; exact alive) k (by rw [← owes]; exact hk)
  · intro f d hd
    obtain ⟨old, ho, _, e, _⟩ := refreshed_disk s which f hd
    rw [e]; exact h.1.source f old ho
  · intro p hu f hf
    rw [se] at hu; rw [me] at hf; rw [en]
    rcases h.1.opened p hu f hf with a | ⟨d, a⟩
    · exact Or.inl a
    · exact Or.inr (some_ a)
  · intro f d hd
    obtain ⟨old, ho, _, _, i, _⟩ := refreshed_disk s which f hd
    rw [i]; exact h.1.items f old ho
  · intro id c hc
    rw [ca] at hc
    refine (h.2 id c hc).mono ?_
    unfold Safe
    rw [en, owes]
    rintro (a | a | ⟨d, a⟩)
    · exact Or.inl a
    · exact Or.inr (Or.inl a)
    · exact Or.inr (Or.inr (some_ a))

/-- An entry of `deleteSource`'s list is still that disk, up to the mark of a delete. -/
def Entry (s : State) (e : Folder × Disk) : Prop :=
  s.disk e.1 = some e.2 ∨ s.disk e.1 = some { e.2 with deleting := true }

theorem entry_drop {s : State} {a e : Folder × Disk} (ha : Entry s a) (he : Entry s e) :
    Entry (dropSource s a.1 a.2) e := by
  obtain ⟨f, d⟩ := a
  obtain ⟨g, d'⟩ := e
  unfold Entry dropSource at *
  dsimp only at *
  by_cases h : g = f
  · subst h
    rw [set_same]
    rcases ha with ha | ha <;> rcases he with he | he <;> rw [ha] at he <;>
      simp only [Option.some.injEq] at he ⊢
    · exact Or.inr (by rw [he])
    · subst he; exact Or.inr rfl
    · subst he; exact Or.inl rfl
    · exact Or.inr he
  · rw [set_other _ _ h]; exact he

theorem dropSource_inv {s : State} (h : Inv s) (f : Folder) (d : Disk) (he : Entry s (f, d))
    (ready : d.phase ≠ some .listing) : Inv (dropSource s f d) := by
  obtain ⟨old, hd, p, so, i, ed⟩ : ∃ old, s.disk f = some old ∧ old.phase = d.phase ∧
      old.source = d.source ∧ old.items = d.items ∧ old.edited = d.edited := by
    rcases he with e | e
    · exact ⟨_, e, rfl, rfl, rfl, rfl⟩
    · exact ⟨_, e, rfl, rfl, rfl, rfl⟩
  have less : ∀ o ∈ (dropSource s f d).bucket, o ∈ s.bucket := fun o ho => (List.mem_filter.1 ho).1
  have owes : ∀ {g}, g ≠ f → ∀ k ∈ due (dropSource s f d) g, k ∈ due s g :=
    fun e _ => due_sub less (set_other _ _ e)
  have here : (dropSource s f d).disk f = some { d with deleting := true } := set_same _ _ _
  have other : ∀ {g}, g ≠ f → (dropSource s f d).disk g = s.disk g := fun e => set_other _ _ e
  have split : ∀ {g d'}, (dropSource s f d).disk g = some d' →
      (g = f ∧ d' = { d with deleting := true }) ∨ (g ≠ f ∧ s.disk g = some d') := by
    intro g d' hd'
    by_cases e : g = f
    · subst e; rw [here] at hd'; exact Or.inl ⟨rfl, (Option.some.inj hd').symm⟩
    · rw [other e] at hd'; exact Or.inr ⟨e, hd'⟩
  refine ⟨⟨h.1.named, ?_, ?_, ?_, ?_, ?_, ?_⟩, ?_⟩
  · intro q hq
    simp [dropSource, Cutover.without, h.1.noOld q hq]
  · intro g hg
    by_cases e : g = f
    · subst e; exact ⟨_, here, ready⟩
    · rw [other e]
      exact h.1.moved g (by simpa only [dropSource, set_other _ _ e] using hg)
  · intro g d' hd' r alive k hk
    rcases split hd' with ⟨rfl, rfl⟩ | ⟨e, hd'⟩
    · have whole := h.1.full g old hd (by rw [p]; exact ready) alive
      rw [Full, i, ed] at whole
      rcases mem_due.1 hk with ⟨o, ho, t⟩ | hk
      · exact whole k (mem_due.2 (Or.inl ⟨o, less o ho, t⟩))
      · simp only [dropSource, set_same, List.mem_append] at hk
        rcases hk with hk | hk
        · exact whole k (mem_due.2 (Or.inr hk))
        · obtain ⟨item, hi, e⟩ := List.mem_map.1 hk
          exact Or.inl (List.mem_map.2 ⟨item, (List.mem_filter.1 hi).1, e⟩)
    · exact h.1.full g d' hd' r alive k (owes e k hk)
  · intro g d' hd'
    rcases split hd' with ⟨rfl, rfl⟩ | ⟨_, hd'⟩
    · show d.source ≠ .wrong; rw [← so]; exact h.1.source g old hd
    · exact h.1.source g d' hd'
  · intro q hu g hg
    by_cases e : g = f
    · subst e; exact Or.inr ⟨_, here⟩
    · rw [other e]; exact h.1.opened q hu g hg
  · intro g d' hd'
    rcases split hd' with ⟨rfl, rfl⟩ | ⟨_, hd'⟩
    · show ∀ item ∈ d.items, _; rw [← i]; exact h.1.items g old hd
    · exact h.1.items g d' hd'
  · intro id c hc
    refine (h.2 id c hc).mono ?_
    by_cases e : c.folder = f
    · exact fun _ => Or.inr (Or.inr ⟨_, by rw [e]; exact here⟩)
    · rintro (a | a | ⟨d', a⟩)
      · exact Or.inl a
      · exact Or.inr (Or.inl (due_none (owes e) a))
      · exact Or.inr (Or.inr ⟨d', by rw [other e]; exact a⟩)

theorem verified_complete {bucket : List Object} {d : Disk} (h : d.verified bucket = true) :
    d.phase = some .complete := eq_of_beq (Bool.and_eq_true _ _ ▸ h).1

theorem dropSources_inv (list : List (Folder × Disk)) : ∀ (s : State) (count : Nat) (failsAt : Option Nat),
    Inv s → (∀ e ∈ list, Entry s e) → Inv (dropSources {} s count list failsAt).1 := by
  induction list with
  | nil => intro s _ _ h _; exact h
  | cons e rest ih =>
    obtain ⟨f, d⟩ := e
    intro s count failsAt h entries
    unfold dropSources
    split
    · exact h
    · rename_i ok
      have ready : d.phase ≠ some .listing := by
        have v : d.verified s.bucket = true := by simp_all
        rw [verified_complete v]; simp
      have here := entries _ List.mem_cons_self
      exact ih _ _ _ (dropSource_inv h f d here ready) fun e he =>
        entry_drop here (entries e (List.mem_cons_of_mem _ he))

theorem imports_entry {s : State} : ∀ e ∈ s.imports, Entry s e := by
  intro e he
  obtain ⟨f, _, hf⟩ := List.mem_filterMap.1 he
  obtain ⟨d, hd, e'⟩ := Option.bind_eq_some_iff.1 hf
  split at e'
  · cases e'; exact Or.inl hd
  · cases e'

theorem step_inv {s : State} (h : Inv s) (i : Input) (fits : Fits s i) : Inv (step {} s i).1 := by
  cases i with
  | configure p settings =>
    refine ⟨⟨?_, h.1.noOld, h.1.moved, h.1.full, h.1.source, ?_, h.1.items⟩, h.2⟩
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
    refine ⟨⟨h.1.named, ?_, h.1.moved, h.1.full, h.1.source, ?_, h.1.items⟩, ?_⟩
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
  | «begin» id p folder op via =>
    simp only [step]
    split
    · exact h
    · exact start_inv h id _
  | answer id net =>
    simp only [step]
    split
    · rename_i c hc; exact answer_inv h id c hc net
    · exact h
  | edit folder key remove =>
    simp only [step]
    split
    · rename_i d hd
      split
      · exact h
      · refine putDisk_inv h _ _ ?_
        split
        · exact .of_old h hd Iff.rfl rfl rfl (remove_edited _)
        · exact .of_old h hd Iff.rfl rfl rfl (write_edited _)
    · exact h
  | copy folder =>
    simp only [step]
    split
    · rename_i d hd
      split
      · rename_i on
        have copying : d.phase = some .copying := of_decide_eq_true (Bool.and_eq_true _ _ ▸ on).1
        refine putDisk_inv h _ _ (.of_old h hd ?_ rfl (by simp [Function.comp_def]) fun _ => id)
        rw [copying]
        constructor
        · intro e; split at e <;> cases e
        · intro e; cases e
      · exact h
    · exact h
  | expire folder =>
    simp only [step]
    split
    · rename_i d hd
      exact putDisk_inv h _ _ (.of_old h hd Iff.rfl rfl rfl fun _ => id)
    · exact h
  | refreshKeys => exact refreshed_inv h _
  | purge folder =>
    exact removed_inv h folder s.bucket s.ended (fun _ => id) (fun _ _ => rfl) (Or.inr fits)
  | oldPut o => exact fits.elim
  | oldDelete key => exact fits.elim
  | verify =>
    simp only [step]
    split <;> exact refreshed_inv h _
  | deleteSource failsAt =>
    simp only [step, ite_true]
    split
    · split
      · exact dropSources_inv _ _ _ _ (refreshed_inv h _) imports_entry
      · exact refreshed_inv h _
    · exact refreshed_inv h _
  | endConversation folder =>
    simp only [step]
    split
    · exact removed_inv h folder _ (set s.ended folder true) (fun o ho => (List.mem_filter.1 ho).1)
        (fun g e => set_other _ _ e) (Or.inl (set_same _ _ _))
    · exact removed_inv h folder s.bucket (set s.ended folder true) (fun _ => id)
        (fun g e => set_other _ _ e) (Or.inl (set_same _ _ _))
  | deleteAccount =>
    refine ⟨⟨h.1.named, ?_, ?_, ?_, ?_, ?_, ?_⟩, ?_⟩
    · intro p hp
      simp only [step, h.1.noOld p hp, ite_self]
    · intro f hf; exact absurd rfl hf
    · intro f d hd; simp [step] at hd
    · intro f d hd; simp [step] at hd
    · intro p _ f _; exact Or.inl rfl
    · intro f d hd; simp [step] at hd
    · intro id c hc
      exact (h.2 id c hc).mono fun _ => Or.inl rfl

theorem init_inv (settings : Proc → Settings) (old : List Object) (named : ∀ p, (settings p).Named) :
    Inv (system {} settings old).init := by
  refine ⟨⟨named, ?_, ?_, ?_, ?_, ?_, ?_⟩, fun _ _ hc => by cases hc⟩ <;> intros <;> simp_all [system]

theorem run_inv {settings : Proc → Settings} {old : List Object} (trace : List Input) : ∀ s, Inv s →
    Legal {} s trace → Inv ((system {} settings old).runFrom s trace).1 := by
  induction trace with
  | nil => intro s h _; exact h
  | cons i rest ih => intro s h legal; exact ih _ (step_inv h i legal.1) legal.2

/-- The run before one more input is in the invariant, and that input fits. -/
theorem legal_snoc {settings : Proc → Settings} {old : List Object} (trace : List Input) (i : Input) :
    ∀ s, Legal {} s (trace ++ [i]) →
      Legal {} s trace ∧ Fits ((system {} settings old).runFrom s trace).1 i := by
  induction trace with
  | nil => intro s h; exact ⟨trivial, h.1⟩
  | cons j rest ih => intro s h; exact ⟨⟨h.1, (ih _ h.2).1⟩, (ih _ h.2).2⟩

end Spec.Sandbox.Cutover.Proofs
