import Spec.Kit
import Spec.Sandbox.Cutover.Model

/-! Lemmas for `Cutover/Theorems.lean`: the invariant of a legal run, one kind of input at a time. -/

namespace Spec.Sandbox.Cutover.Proofs

open Spec.Sandbox.Cutover

/-- A disk made now without an import, or read while missing, hides nothing. -/
def Safe (s : State) (f : Folder) : Prop :=
  s.ended f = true ∨ due s f = [] ∨ ∃ d, s.disk f = some d

/-- An import from a wrong bucket hides nothing: the right one is empty, or the disk imports from it. -/
def Sound (s : State) (f : Folder) : Prop :=
  s.bucket = [] ∨ s.ended f = true ∨ ∃ d, s.disk f = some d ∧ d.source ≠ .wrong

/-- What holds of a running call by the answer it waits for. -/
def CallOk (s : State) (c : Call) : Prop :=
  match c.wait with
  | .openFolders b | .makeFolders b | .makeBytes b | .mintFolders b => b = .right
  | .makeKeys b | .put (some b) => b = .wrong → Sound s c.folder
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
  source : ∀ f d, s.disk f = some d → d.source = .wrong → s.bucket = [] ∨ s.ended f = true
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
    (safe : Safe s c.folder → Safe t c.folder) (sound : Sound s c.folder → Sound t c.folder) : CallOk t c := by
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

theorem Sound.keep {s t : State} {f : Folder} (bucket : s.bucket = [] → t.bucket = []) (ended : t.ended = s.ended)
    (disk : ∀ d, s.disk f = some d → ∃ d', t.disk f = some d' ∧ d'.source = d.source) (h : Sound s f) :
    Sound t f := by
  rcases h with a | a | ⟨d, a, b⟩
  · exact Or.inl (bucket a)
  · exact Or.inr (Or.inl (by rw [ended]; exact a))
  · obtain ⟨d', c, e⟩ := disk d a
    exact Or.inr (Or.inr ⟨d', c, by rw [e]; exact b⟩)

theorem sound_of_there {s : State} (h : Inv s) {f : Folder} {d : Disk} (hd : s.disk f = some d) : Sound s f := by
  by_cases wrong : d.source = .wrong
  · exact (h.1.source f d hd wrong).imp id Or.inl
  · exact Or.inr (Or.inr ⟨d, hd, wrong⟩)

/-- What a disk must be to be put in place. -/
structure Fine (s : State) (f : Folder) (d : Disk) : Prop where
  moved : s.moved f ≠ [] → d.phase ≠ some .listing
  full : d.phase ≠ some .listing → s.ended f = false → Full s f d
  source : d.source = .wrong → s.bucket = [] ∨ s.ended f = true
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
    refine (h.2 id c hc).mono (safe_putDisk f _ d) ?_
    by_cases e : c.folder = f
    · intro _
      by_cases wrong : d.source = .wrong
      · rcases fine.source wrong with a | a
        · exact Or.inl a
        · exact Or.inr (Or.inl (e ▸ a))
      · exact Or.inr (Or.inr ⟨d, by rw [e]; exact putDisk_disk s f d, wrong⟩)
    · rintro (a | a | ⟨d', a, b⟩)
      · exact Or.inl a
      · exact Or.inr (Or.inl a)
      · exact Or.inr (Or.inr ⟨d', by rw [putDisk_other s d e]; exact a, b⟩)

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

/-- A process that need not look knows that there is no old file, or its setting names the bucket. -/
theorem no_look {s : State} (h : Inv s) (p : Proc) (sure : s.mustLook {} p = false) :
    s.bucket = [] ∨ (s.settings p).legacy = .right := by
  obtain ⟨named, one⟩ := h.1.named p
  cases known : (s.memory p).noOld
  · right
    simp only [State.mustLook, known] at sure
    rcases hl : (s.settings p).legacy <;> rcases hp : (s.settings p).platform <;> simp_all
  · exact Or.inl (h.1.noOld p known)

/-- A process that looks, looks in the right bucket. -/
theorem looks_right {s : State} (h : Inv s) (p : Proc) (look : s.mustLook {} p = true) :
    (s.settings p).platform = .right := by
  obtain ⟨named, _⟩ := h.1.named p
  simp only [State.mustLook] at look
  rcases hp : (s.settings p).platform <;> simp_all

theorem enterMake_inv {s : State} (h : Inv s) (id : Nat) (c : Call) :
    Inv (enterMake {} s id c).1 := by
  unfold enterMake
  simp only [Bool.false_and, Bool.false_eq_true, ite_false, Bool.true_and]
  split
  · rename_i unset
    split
    · rename_i look; exact waitFor_inv h id c _ (looks_right h _ look)
    · rename_i sure
      have empty := (no_look h c.maker (by simpa using sure)).resolve_right (by rw [unset]; decide)
      exact waitFor_inv h id c _ (safe_of_empty h empty c.folder)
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
  dsimp only
  generalize hl : s.mustLook {} c.proc = look
  split
  · exact enterMake_inv h id _
  · rcases hd : s.disk c.folder with _ | d
    · simp only [Option.map_none, decide_true, Bool.true_and, Bool.true_or, ite_true]
      split
      · rename_i unset
        split
        · rename_i sure
          have empty := (no_look h c.proc (by simp_all)).resolve_right (by simp_all)
          exact waitFor_inv h id c _ (safe_of_empty h empty c.folder)
        · rename_i unsure
          split
          · exact finish_inv h id _
          · exact waitFor_inv h id c _ (looks_right h _ (by simp_all))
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

theorem mintKeys_inv {s : State} (h : Inv s) (id : Nat) (c : Call)
    (sound : (s.settings c.maker).legacy = .wrong → Sound s c.folder) : Inv (mintKeys s id c).1 := by
  unfold mintKeys
  dsimp only
  repeat' split
  · exact finish_inv h id _
  · exact finish_inv h id _
  · exact waitFor_inv h id c _ sound

theorem makeStatus_inv {s : State} (h : Inv s) (id : Nat) (c : Call) :
    Inv (makeStatus {} s id c).1 := by
  unfold makeStatus
  dsimp only
  split
  · split
    · rename_i sure
      refine mintKeys_inv h id c fun wrong => Or.inl ?_
      exact (no_look h c.maker (by simpa using sure)).resolve_right (by rw [wrong]; decide)
    · rename_i look
      split
      · exact finish_inv h id _
      · exact waitFor_inv h id c _ (looks_right h _ (by simpa using look))
  · rename_i d hd
    have there : Safe s c.folder := Or.inr (Or.inr ⟨d, hd⟩)
    split
    · exact waitFor_inv h id c (.put none) there
    · split
      · exact waitFor_inv (remember_inv h c.maker (s.memory c.maker) (h.1.noOld _) (h.1.opened _)) id c
          (.put none) there
      · split
        · exact waitFor_inv h id c (.put none) there
        · exact mintKeys_inv h id c fun _ => sound_of_there h hd

/-- A disk listed in a bucket without old files, where the right one has none either. -/
theorem listed_wrong {s : State} (h : Inv s) (f : Folder) (none_ : s.bucket = [] ∨ s.ended f = true)
    (first : ∀ d, s.disk f = some d → d.phase = some .listing) : Fine s f (listed {} s .wrong f) := by
  have none_moved : s.moved f = [] := by
    refine Classical.byContradiction fun hm => ?_
    obtain ⟨d, hd, r⟩ := h.1.moved f hm
    exact r (first d hd)
  refine ⟨fun hm => absurd none_moved hm, ?_, fun _ => none_, by simp [listed]⟩
  intro _ alive k hk
  rcases none_ with e | e
  · simp [due, e, none_moved] at hk
  · rw [alive] at e; cases e

/-- What the file server lists for a folder is all it owes. -/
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
    (sound : source = some .wrong → Sound s f) (safe : source = none → Safe s f) :
    Inv (putAnswer {} s f source away).1 ∧
      ((putAnswer {} s f source away).2 = true → ∃ d, (putAnswer {} s f source away).1.disk f = some d) := by
  by_cases trashed : s.trash f = true
  · simp [putAnswer, trashed, h]
  have here : s.trash f = false := by simpa using trashed
  rcases source with _ | b
  · rcases hd : s.disk f with _ | d
    · simp only [putAnswer, here, Bool.false_eq_true, ite_false, hd]
      refine ⟨putDisk_inv h f _ ⟨by simp, ?_, by simp, by simp⟩, fun _ => ⟨_, putDisk_disk s f _⟩⟩
      intro _ alive k hk
      rcases safe rfl with e | e | ⟨d, e⟩
      · rw [alive] at e; cases e
      · rw [e] at hk; cases hk
      · rw [hd] at e; cases e
    · simp only [putAnswer, here, Bool.false_eq_true, ite_false, hd]
      exact ⟨h, fun _ => ⟨d, rfl⟩⟩
  · have fine : ∀ first : (∀ d, s.disk f = some d → d.phase = some .listing), b ≠ .unset →
        (∀ d, s.disk f = some d → d.source = b) → Fine s f (listed {} s b f) := by
      intro first set_ same
      cases b with
      | unset => exact absurd rfl set_
      | right => exact listed_fine h f first
      | wrong =>
        refine listed_wrong h f ?_ first
        rcases sound rfl with a | a | ⟨d, hd, no⟩
        · exact Or.inl a
        · exact Or.inr a
        · exact absurd (same d hd) no
    by_cases set_ : b = .unset
    · subst set_; simp [putAnswer, here, h]
    · rcases hd : s.disk f with _ | d
      · simp only [putAnswer, here, Bool.false_eq_true, ite_false, hd]
        split
        · have hm : s.moved f = [] := by
            refine Classical.byContradiction fun hm => ?_
            obtain ⟨d, e, _⟩ := h.1.moved f hm
            rw [hd] at e; cases e
          refine ⟨putDisk_inv h f _ ⟨fun a => absurd hm a, by simp, fun wrong => ?_, by simp⟩, by simp⟩
          rcases sound (congrArg some wrong) with a | a | ⟨d, e, _⟩
          · exact Or.inl a
          · exact Or.inr a
          · rw [hd] at e; cases e
        · exact ⟨putDisk_inv h f _ (fine (by simp [hd]) set_ (by simp [hd])), fun _ => ⟨_, putDisk_disk s f _⟩⟩
      · simp only [putAnswer, here, Bool.false_eq_true, ite_false, hd]
        split
        · exact ⟨h, by simp⟩
        · rename_i same
          split
          · refine ⟨putDisk_inv h f _ ?_, fun _ => ⟨_, putDisk_disk s f _⟩⟩
            exact .of_old h hd Iff.rfl rfl rfl fun _ => id
          · rename_i l
            split
            · exact ⟨h, by simp⟩
            · refine ⟨putDisk_inv h f _ (fine ?_ set_ ?_), fun _ => ⟨_, putDisk_disk s f _⟩⟩
              · intro d' e; rw [hd] at e; cases e; simpa using l
              · intro d' e; rw [hd] at e; cases e; simp at same; exact same.2

theorem write_edited {d : Disk} (key : Key) : ∀ k ∈ d.edited,
    k ∈ ({ d with written := key :: d.written, removed := d.removed.filter (· != key) } : Disk).edited := by
  intro k hk
  by_cases e : k = key <;> simp_all [Disk.edited]

theorem remove_edited {d : Disk} (key : Key) : ∀ k ∈ d.edited,
    k ∈ ({ d with removed := key :: d.removed, written := d.written.filter (· != key) } : Disk).edited := by
  intro k hk
  by_cases e : k = key <;> simp_all [Disk.edited]

theorem changed_inv {s : State} (h : Inv s) (f : Folder) : Inv (s.changed f) :=
  ⟨⟨h.1.named, h.1.noOld, h.1.moved, h.1.full, h.1.source, h.1.opened, h.1.items⟩, h.2⟩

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
      · refine finish_inv (changed_inv (putDisk_inv h _ _ ?_) _) id _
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
          cases ok
          split
          · exact finish_inv h id _
          · rename_i none_
            have empty : s.bucket = [] := by simpa using none_
            exact mintKeys_inv (remember_inv h c.maker { s.memory c.maker with noOld := true } (fun _ => empty)
              (h.1.opened c.maker)) id c fun _ => Or.inl empty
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

/-- Objects leave the bucket. -/
theorem shrink_inv {s : State} (h : Inv s) (bucket : List Object) (sub : ∀ o ∈ bucket, o ∈ s.bucket) :
    Inv { s with bucket := bucket } := by
  have owes : ∀ g, ∀ k ∈ due { s with bucket := bucket } g, k ∈ due s g := by
    intro g k hk
    exact due_sub (s := s) (t := { s with bucket := bucket }) sub rfl hk
  have less : s.bucket = [] → bucket = [] := by
    refine fun empty => List.eq_nil_iff_forall_not_mem.2 fun o ho => ?_
    have := sub o ho
    rw [empty] at this; cases this
  refine ⟨⟨h.1.named, fun p hp => less (h.1.noOld p hp), h.1.moved, ?_,
    fun f d hd wrong => (h.1.source f d hd wrong).imp less id, h.1.opened, h.1.items⟩, ?_⟩
  · exact fun g d hd r alive k hk => h.1.full g d hd r alive k (owes g k hk)
  · intro i c hc
    exact (h.2 i c hc).mono (fun a => a.imp id fun b => b.imp (due_none (owes _)) id) fun a => a.imp less id

/-- A disk goes, whose files nobody is owed or no call and no process still counts on. -/
theorem drop_inv {s : State} (h : Inv s) (f : Folder) (toTrash : Bool)
    (gone : s.ended f = true ∨ ((∀ id c, s.calls id = some c → c.folder ≠ f) ∧
      ∀ p, f ∈ (s.memory p).opened → (s.settings p).legacy ≠ .unset)) :
    Inv (s.drop f toTrash) := by
  have there : ∀ {g d}, set s.disk f none g = some d → g ≠ f ∧ s.disk g = some d := by
    intro g d hd
    by_cases e : g = f
    · subst e; simp [set_same] at hd
    · rw [set_other _ _ e] at hd; exact ⟨e, hd⟩
  have owes : ∀ {g}, g ≠ f → ∀ k ∈ due (s.drop f toTrash) g, k ∈ due s g := by
    intro g e k hk
    exact due_sub (s := s) (t := s.drop f toTrash) (fun _ => id) (set_other _ _ e) hk
  refine ⟨⟨h.1.named, h.1.noOld, ?_, ?_, ?_, ?_, ?_⟩, ?_⟩
  · intro g hg
    by_cases e : g = f
    · subst e; exact absurd (set_same _ _ _) hg
    · simp only [State.drop, set_other _ _ e] at hg ⊢; exact h.1.moved g hg
  · intro g d hd r alive k hk
    obtain ⟨e, hd⟩ := there hd
    exact h.1.full g d hd r alive k (owes e k hk)
  · intro g d hd; exact h.1.source g d (there hd).2
  · intro p hu g hg
    by_cases e : g = f
    · subst e
      rcases gone with a | a
      · exact Or.inl a
      · exact absurd hu (a.2 p hg)
    · simp only [State.drop, set_other _ _ e]; exact h.1.opened p hu g hg
  · intro g d hd; exact h.1.items g d (there hd).2
  · intro id c hc
    by_cases e : c.folder = f
    · rcases gone with a | a
      · exact (h.2 id c hc).mono (fun _ => Or.inl (by rw [e]; exact a)) fun _ => Or.inr (Or.inl (by rw [e]; exact a))
      · exact absurd e (a.1 id c hc)
    · refine (h.2 id c hc).mono ?_ ?_
      · rintro (a | a | ⟨d, a⟩)
        · exact Or.inl a
        · exact Or.inr (Or.inl (due_none (owes e) a))
        · exact Or.inr (Or.inr ⟨d, by simpa only [State.drop, set_other _ _ e] using a⟩)
      · rintro (a | a | ⟨d, a, b⟩)
        · exact Or.inl a
        · exact Or.inr (Or.inl a)
        · exact Or.inr (Or.inr ⟨d, by simpa only [State.drop, set_other _ _ e] using a, b⟩)

/-- More conversations end. -/
theorem ended_inv {s : State} (h : Inv s) (ended : Folder → Bool)
    (more : ∀ f, s.ended f = true → ended f = true) : Inv { s with ended := ended } := by
  refine ⟨⟨h.1.named, h.1.noOld, h.1.moved, ?_, fun f d hd wrong => (h.1.source f d hd wrong).imp id (more f), ?_,
    h.1.items⟩, ?_⟩
  · intro f d hd r alive
    refine h.1.full f d hd r ?_
    cases old : s.ended f
    · rfl
    · exact absurd (more f old) (by simpa using alive)
  · exact fun p hu f hf => (h.1.opened p hu f hf).imp (more f) id
  · exact fun i c hc => (h.2 i c hc).mono (fun a => a.imp (more _) id) fun a => a.imp id fun b => b.imp (more _) id

theorem cleanups_inv {s : State} (h : Inv s) (cleanups : Nat → Option Cleanup) :
    Inv { s with cleanups := cleanups } :=
  ⟨⟨h.1.named, h.1.noOld, h.1.moved, h.1.full, h.1.source, h.1.opened, h.1.items⟩, h.2⟩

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
    rw [e, bu, en]; exact h.1.source f old ho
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
    refine (h.2 id c hc).mono ?_ (Sound.keep (by rw [bu]; exact fun a => a) en fun d hd => ?_)
    rotate_left
    · obtain ⟨d', hd'⟩ := some_ hd
      obtain ⟨old, ho, _, e, _⟩ := refreshed_disk s which _ hd'
      rw [hd] at ho; cases ho
      exact ⟨d', hd', e⟩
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
  have emptied : s.bucket = [] → (dropSource s f d).bucket = [] := fun e =>
    List.eq_nil_iff_forall_not_mem.2 fun o ho => by have := less o ho; rw [e] at this; cases this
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
    · exact fun wrong => (h.1.source g old hd (so.trans wrong)).imp emptied id
    · exact fun wrong => (h.1.source g d' hd' wrong).imp emptied id
  · intro q hu g hg
    by_cases e : g = f
    · subst e; exact Or.inr ⟨_, here⟩
    · rw [other e]; exact h.1.opened q hu g hg
  · intro g d' hd'
    rcases split hd' with ⟨rfl, rfl⟩ | ⟨_, hd'⟩
    · show ∀ item ∈ d.items, _; rw [← i]; exact h.1.items g old hd
    · exact h.1.items g d' hd'
  · intro id c hc
    refine (h.2 id c hc).mono ?_ (Sound.keep emptied rfl fun d' hd' => ?_)
    rotate_left
    · by_cases e : c.folder = f
      · rw [e] at hd' ⊢; rw [hd] at hd'; cases hd'; exact ⟨_, here, so.symm⟩
      · exact ⟨d', by rw [other e]; exact hd', rfl⟩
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

end Spec.Sandbox.Cutover.Proofs
