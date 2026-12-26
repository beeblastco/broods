import Spec.Sandbox.Cutover.Answers
import Spec.Sandbox.Cutover.Drain

/-!
Claims about the move of workspaces to Byeol. Safety: no answer hides an old file, none shows another
folder's, and only named deletes take one. Progress: a first use shows the old files once the bucket
answers. No leakage claim: `LIMITS.md` L407. `Fits` and `Legal` in `Model.lean` and `Drain.lean` state A7 to
A10 of `Spec/Assumptions.lean`; A11, what Byeol does, is in the model's own steps.
-/

namespace Spec.Sandbox.Cutover

/-- An answer that comes with a workspace's files shows every old file of that folder, or the file was
written or removed through Byeol since. It holds for calls of core and Convex in any order, two at
once, restarts, failed listings, changed settings and purges. Otherwise the call is refused.
Assumes A7, A8 and A9. -/
theorem never_empty (settings : Proc → Settings) (old : List Object) (named : ∀ p, (settings p).Named)
    (trace : List Input) (i : Input)
    (legal : Legal {} (system {} settings old).init (trace ++ [i]))
    (id : Nat) (folder : Folder) (shown edited : List Key)
    (told : Effect.answered id folder shown edited ∈
      ((system {} settings old).step ((system {} settings old).final trace) i).2) :
    let s := (system {} settings old).final trace
    s.ended folder = false → ∀ key ∈ due s folder, key ∈ shown ∨ key ∈ edited := by
  intro s alive key hk
  have inv := Proofs.before_inv named legal
  rcases Proofs.step_told inv i _ told with ⟨_, safe, _, _⟩ | ⟨d, hd, ready, e, e'⟩
  · rcases safe with a | a | ⟨d, a⟩
    · exact absurd a (by simpa using alive)
    · rw [a] at hk; cases hk
    · simp_all [s, System.final]
  · subst e e'
    by_cases edited : key ∈ d.edited
    · exact Or.inr edited
    · refine Or.inl (List.mem_filter.2 ⟨?_, by simpa using edited⟩)
      exact (inv.1.full folder d hd ready alive key hk).resolve_right edited

/-- A disk that serves files holds every old file of its folder, or the file was written or removed on
it since: no sandbox can mount one that hides some. Assumes A7, A8 and A9. -/
theorem no_disk_hides (settings : Proc → Settings) (old : List Object) (named : ∀ p, (settings p).Named)
    (trace : List Input) (legal : Legal {} (system {} settings old).init trace) (folder : Folder) (d : Disk) :
    let s := (system {} settings old).final trace
    s.disk folder = some d → d.phase ≠ some .listing → s.ended folder = false →
      ∀ key ∈ due s folder, key ∈ d.items.map (·.key) ∨ key ∈ d.edited := by
  intro s hd ready alive
  exact (Proofs.final_inv named legal).1.full folder d hd ready alive

/-- Each old object is taken by the disk of exactly one folder. -/
theorem one_disk (folder : Folder) (key : Key) (shape : isFolder folder = true) (some_ : key ≠ []) :
    takes folder key = true ↔ folder = owner key :=
  ⟨Proofs.takes_owner folder key shape, fun e => e ▸ Proofs.owner_takes key some_⟩

/-- An old file is shown by the disk of its own folder only: one of a private folder never by the
shared disk, nor by another private one. Assumes A7, A8 and A9. -/
theorem shown_on_own_disk (settings : Proc → Settings) (old : List Object)
    (named : ∀ p, (settings p).Named) (trace : List Input) (i : Input)
    (legal : Legal {} (system {} settings old).init (trace ++ [i]))
    (id : Nat) (folder : Folder) (shown edited : List Key)
    (told : Effect.answered id folder shown edited ∈
      ((system {} settings old).step ((system {} settings old).final trace) i).2)
    (shape : isFolder folder = true) : ∀ key ∈ shown, folder = owner key := by
  intro key hk
  have inv := Proofs.before_inv named legal
  rcases Proofs.step_told inv i _ told with ⟨_, _, e, _⟩ | ⟨d, hd, _, e, _⟩
  · rw [e] at hk; cases hk
  · rw [e] at hk
    obtain ⟨item, hi, rfl⟩ := List.mem_map.1 (List.mem_filter.1 hk).1
    exact Proofs.takes_owner folder _ shape (inv.1.items folder d hd item hi)

/-- While Convex has the setting, `status` accounts for each old object at most two folders deep: it is
the shared disk's, or its folder has a disk, or is listed as waiting or as unowned. Deeper ones are not
listed anywhere (`Controls.third_level_is_unreported`). -/
theorem every_object_accounted (s : State) (owners : Owners) (o : Object) (ho : o ∈ s.bucket)
    (named : (s.settings .convex).legacy = .right) (depth : (owner o.key).length ≤ 4) :
    owner o.key = [] ∨ (s.disk (owner o.key)).isSome = true ∨
      owner o.key ∈ (waiting s owners).1 ∨ owner o.key ∈ (waiting s owners).2 :=
  Proofs.accounted s owners o ho named depth

/-- An old object leaves the bucket only by `deleteSource`, the end of its folder's conversation, the
delete of the account, or the old version's own writes. -/
theorem only_named_deletes (s : State) (i : Input) (o : Object) (ho : o ∈ s.bucket)
    (gone : o ∉ (step {} s i).1.bucket) :
    (∃ failsAt, i = .deleteSource failsAt) ∨ (∃ f, i = .endConversation f ∧ (below f o.key).isSome = true) ∨
      i = .deleteAccount ∨ (∃ p, i = .oldPut p) ∨ ∃ key, i = .oldDelete key :=
  Proofs.named_deletes s i o ho gone

/-- `deleteSource` takes an object only when every disk of the workspace with an import verified against
the bucket, and one of them holds a copy of it. -/
theorem delete_source_verified (s : State) (failsAt : Option Nat) (o : Object) (ho : o ∈ s.bucket)
    (gone : o ∉ (step {} s (.deleteSource failsAt)).1.bucket) :
    (∀ f ∈ s.made, ∀ d, s.disk f = some d → d.imports = true → d.verified s.bucket = true) ∧
      ∃ f d, s.disk f = some d ∧ ∃ item ∈ d.items, item.copied = true ∧ item.key = o.key :=
  Proofs.deleteSource_removed failsAt o ho gone

/-- An object no disk copied, so also one an import left out, stays through `deleteSource`. -/
theorem left_out_stays (s : State) (failsAt : Option Nat) (o : Object) (ho : o ∈ s.bucket)
    (uncopied : ∀ f d, s.disk f = some d → ∀ item ∈ d.items, item.key = o.key → item.copied = false) :
    o ∈ (step {} s (.deleteSource failsAt)).1.bucket := by
  refine Classical.byContradiction fun gone => ?_
  obtain ⟨_, f, d, hd, item, hi, c, k⟩ := Proofs.deleteSource_removed failsAt o ho gone
  rw [uncopied f d hd item hi k] at c; cases c

/-- The first command of a sandbox in a process with the setting and its keys shows every old file of the folder,
when each of its four requests is answered. -/
theorem first_use_shows (settings : Proc → Settings) (old : List Object) (p : Proc) (folder : Folder)
    (legacy : (settings p).legacy = .right) (keys : (settings p).keys = true) :
    ((system {} settings old).effects ([.begin 0 p folder .mount none] ++ List.replicate 4 (.answer 0 .ok))) =
      [.answered 0 folder ((old.filter (takes folder ·.key)).map (·.key)) []] :=
  Proofs.first_use settings old p folder legacy keys

/-- A sandbox that holds unsaved work is deleted only with an audit event sent, and only when the writes
were lost already, when its disk or its access to it is gone, or an hour after its first failed release.
Assumes A10. -/
theorem unsaved_work_waits (trace : List Drain.Input) (fits : ∀ i ∈ trace, Drain.Fits i) (i : Drain.Input)
    (why : Drain.Why) (audited : Bool)
    (gone : Drain.Effect.deleted why audited ∈ (Drain.step {} ((Drain.system {}).final trace) i).2)
    (unsaved : ((Drain.system {}).final trace).unsaved = true) :
    Drain.Effect.audited true ∈ (Drain.system {}).effects trace ∧
      (why = .lost ∨ why = .cannotShip ∨
        ∃ since, why = .gaveUp since ∧ since + Drain.giveUpMs ≤ ((Drain.system {}).final trace).now) :=
  Drain.unsaved_waits trace fits i why audited gone unsaved

end Spec.Sandbox.Cutover
