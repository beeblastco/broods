import Spec.Sandbox.Cutover.Closing
import Spec.Sandbox.Cutover.Drain

/-!
Claims about the move of workspaces to the file server. Safety: no answer hides an old file, none shows another
folder's, and only named deletes take one. Progress: a first use shows the old files once the bucket
answers, and once a conversation or an account ended its old files never come back. No leakage claim: `LIMITS.md` L407. `Fits` and `Legal` in `Model.lean` and `Drain.lean` state A7 to
A10 of `Spec/Assumptions.lean`; A11, what the file server does, is in the model's own steps.
-/

namespace Spec.Sandbox.Cutover

/-- An answer that comes with a workspace's files shows every old file of that folder, or the file was
written or removed through the file system since. It holds for calls of two cores and Convex in any order, two at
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
  have inv := (Proofs.before_whole named legal).inv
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
  exact (Proofs.final_whole named legal).inv.1.full folder d hd ready alive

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
  have inv := (Proofs.before_whole named legal).inv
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

/-- An old object leaves the bucket only by a request of `deleteSource`, by a cleanup of the ended
conversation or deleted account it lies under, or by the old version's own writes. Assumes A7, A8 and A9. -/
theorem only_named_deletes (settings : Proc → Settings) (old : List Object)
    (named : ∀ p, (settings p).Named) (trace : List Input) (legal : Legal {} (system {} settings old).init trace)
    (i : Input) (o : Object) :
    let s := (system {} settings old).final trace
    o ∈ s.bucket → o ∉ (step {} s i).1.bucket →
    (∃ failsAt, i = .deleteSource failsAt) ∨ (∃ f, i = .deleteLate f) ∨
      (∃ id net c, i = .sweep id net ∧ s.cleanups id = some c ∧ inside c.folder o.key = true) ∨
      (∃ p, i = .oldPut p) ∨ ∃ key, i = .oldDelete key :=
  fun ho gone => Proofs.named_deletes (Proofs.final_whole named legal) i o ho gone

/-- Once a cleanup of a conversation or an account went through, no later answer ever shows an old file of
its folders, whatever runs, crashes, fails or is tried again before, between and after its requests. The same
holds from the moment the cleanup took the folder's disk, also when it never heard so. Assumes A7, A8 and A9. -/
theorem ended_files_stay_gone (settings : Proc → Settings) (old : List Object)
    (named : ∀ p, (settings p).Named) (trace later : List Input) (id : Nat) (net : Net) (c : Cleanup)
    (folder : Folder) (i : Input)
    (legal : Legal {} (system {} settings old).init (trace ++ .sweep id net :: (later ++ [i])))
    (running : ((system {} settings old).final trace).cleanups id = some c) (covers : c.covers folder = true)
    (done : let s := (system {} settings old).final trace
      Effect.cleaned id ∈ (step {} s (.sweep id net)).2 ∨
        ((s.disk folder).isSome = true ∧ (step {} s (.sweep id net)).1.disk folder = none))
    (call : Nat) (shown edited : List Key)
    (told : Effect.answered call folder shown edited ∈
      (step {} ((system {} settings old).final (trace ++ .sweep id net :: later)) i).2) : shown = [] := by
  have legal' : Legal {} (system {} settings old).init ((trace ++ .sweep id net :: later) ++ [i]) := by
    simpa using legal
  have before := (Proofs.legal_snoc (settings := settings) (old := old) _ i _ legal').1
  have gone := Proofs.after_sweep named before running covers done
  rcases Proofs.step_told (Proofs.final_whole named before).inv i _ told with ⟨_, _, e, _⟩ | ⟨d, hd, _, e, _⟩
  · exact e
  · rw [e, Disk.shown, gone.2 d hd]; rfl

/-- A cleanup takes a disk only when none of the old objects it is to delete is left. So a cleanup that
failed or was cut off in its first part leaves the disk as it was. Assumes A7, A8 and A9. -/
theorem cleanup_takes_disk_last (settings : Proc → Settings) (old : List Object)
    (named : ∀ p, (settings p).Named) (trace : List Input) (legal : Legal {} (system {} settings old).init trace)
    (id : Nat) (net : Net) (c : Cleanup) (folder : Folder) :
    let s := (system {} settings old).final trace
    s.cleanups id = some c → (s.disk folder).isSome = true → (step {} s (.sweep id net)).1.disk folder = none →
      c.covers folder = true ∧ ∀ o ∈ s.bucket, inside c.folder o.key = false := by
  intro s running there gone
  have w := Proofs.final_whole named legal
  have moves : step {} s (.sweep id net) = sweep {} s id c net := by simp only [step, running]
  rw [moves] at gone
  have covers : c.covers folder = true := by
    cases no : c.covers folder
    · rw [(Proofs.sweep_bounds w id c running net).2 folder no] at gone
      rw [gone] at there; cases there
    · rfl
  exact ⟨covers, (Proofs.sweep_gone w id c running net folder covers (Or.inr ⟨there, gone⟩)).2⟩

/-- A conversation that got a message since it ended loses nothing written after that message: a cleanup takes
its disk only as it was then, however late it is, how often it is sent again, and also when the disk was deleted and
made again meanwhile. Assumes A7, A8 and A9. -/
theorem reopened_folder_stays (settings : Proc → Settings) (old : List Object)
    (named : ∀ p, (settings p).Named) (trace : List Input) (legal : Legal {} (system {} settings old).init trace)
    (id : Nat) (net : Net) (c : Cleanup) (atMessage : Mark) :
    let s := (system {} settings old).final trace
    s.cleanups id = some c → c.account = false → c.reopened = some atMessage → (s.disk c.folder).isSome = true →
      (step {} s (.sweep id net)).1.disk c.folder = none → s.marks c.folder = atMessage := by
  intro s running own message there gone
  have w := Proofs.final_whole named legal
  have moves : step {} s (.sweep id net) = sweep {} s id c net := by simp only [step, running]
  rw [moves] at gone
  exact (Proofs.takes_as_reopened w (Proofs.final_looked named legal) id c running own net there gone _ message).symm

/-- A purge that arrives late or once more takes the disk only in the state its cleanup looked at, so never one
that was written to or made again since. -/
theorem repeated_purge_takes_nothing_new (s : State) (folder : Folder) (there : (s.disk folder).isSome = true)
    (gone : (step {} s (.again folder)).1.disk folder = none) : s.sent folder = some (s.marks folder) :=
  Proofs.again_as_seen there gone

/-- Every write and every removal gives the disk another state, by a mounted sandbox and by a call. -/
theorem edits_change_the_mark (s : State) :
    (∀ f d key remove, s.disk f = some d → d.phase ≠ some .listing →
      (step {} s (.edit f key remove)).1.marks f ≠ s.marks f) ∧
    ∀ id net, .wrote id ∈ (step {} s (.answer id net)).2 →
      ∃ c, s.calls id = some c ∧ (step {} s (.answer id net)).1.marks c.folder ≠ s.marks c.folder :=
  ⟨fun _ _ key remove there open_ => Proofs.edit_marked there open_ key remove, fun _ _ => Proofs.write_marked⟩

/-- Whatever becomes of a cleanup, no disk but those of its own folders changes, and a crash of core or
Convex changes no file. Assumes A7, A8 and A9. -/
theorem cleanup_leaves_others (settings : Proc → Settings) (old : List Object)
    (named : ∀ p, (settings p).Named) (trace : List Input) (legal : Legal {} (system {} settings old).init trace)
    (id : Nat) (net : Net) (c : Cleanup) (p : Proc) :
    let s := (system {} settings old).final trace
    let crashed := (step {} s (.restart p)).1
    (s.cleanups id = some c → ∀ f, c.covers f = false → (step {} s (.sweep id net)).1.disk f = s.disk f) ∧
      crashed.disk = s.disk ∧ crashed.bucket = s.bucket := by
  refine ⟨fun running f no => ?_, rfl, rfl⟩
  have := (Proofs.sweep_bounds (Proofs.final_whole named legal) id c running net).2 f no
  simpa only [step, running] using this

/-- `deleteSource` takes an object only when every disk of the workspace with an import verified against
the bucket, and one of them holds a copy of it. -/
theorem delete_source_verified (s : State) (failsAt : Option Nat) (o : Object) (ho : o ∈ s.bucket)
    (gone : o ∉ (step {} s (.deleteSource failsAt)).1.bucket) :
    (∀ f ∈ s.made, ∀ d, s.disk f = some d → d.imports = true → d.verified s.bucket = true) ∧
      ∃ f d, s.disk f = some d ∧ ∃ item ∈ d.items, item.copied = true ∧ item.key = o.key :=
  Proofs.deleteSource_removed failsAt o ho gone

/-- A delete request of `deleteSource` that comes after anything else still takes only what its own disk
copied, and only when that disk verifies then. -/
theorem late_delete_verified (s : State) (folder : Folder) (o : Object) (ho : o ∈ s.bucket)
    (gone : o ∉ (step {} s (.deleteLate folder)).1.bucket) :
    ∃ d, s.disk folder = some d ∧ d.verified s.bucket = true ∧
      ∃ item ∈ d.items, item.copied = true ∧ item.key = o.key :=
  Proofs.deleteLate_removed folder o ho gone

/-- An object no disk copied, so also one an import left out, stays through `deleteSource`. -/
theorem left_out_stays (s : State) (failsAt : Option Nat) (o : Object) (ho : o ∈ s.bucket)
    (uncopied : ∀ f d, s.disk f = some d → ∀ item ∈ d.items, item.key = o.key → item.copied = false) :
    o ∈ (step {} s (.deleteSource failsAt)).1.bucket := by
  refine Classical.byContradiction fun gone => ?_
  obtain ⟨_, f, d, hd, item, hi, c, k⟩ := Proofs.deleteSource_removed failsAt o ho gone
  rw [uncopied f d hd item hi k] at c; cases c

/-- The first command of a sandbox in a process with the right settings and its keys shows every old file of the folder,
when each of its four requests is answered. -/
theorem first_use_shows (settings : Proc → Settings) (old : List Object) (p : Proc) (folder : Folder)
    (legacy : (settings p).legacy = .right) (platform : (settings p).platform ≠ .wrong)
    (keys : (settings p).keys = true) :
    ((system {} settings old).effects ([.begin 0 p folder .mount none] ++ List.replicate 4 (.answer 0 .ok))) =
      [.answered 0 folder ((old.filter (takes folder ·.key)).map (·.key)) []] :=
  Proofs.first_use settings old p folder legacy platform keys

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
