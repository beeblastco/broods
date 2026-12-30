import Spec.Sandbox.Cutover.Theorems

/-!
Controls of `Cutover/Theorems.lean`, checked by the kernel. The first group breaks one rule of the code,
the second leaves one assumption out, the third shows a run that reaches the good case.
-/

namespace Spec.Sandbox.Cutover.Controls

/-- One shared old file, and one in an agent's private folder. -/
def plan : Key := [.name 5]
def notes : Key := [.name 0, .hash 1, .name 6]
def old : List Object := [⟨plan, 1⟩, ⟨notes, 1⟩]

/-- Both processes name the old bucket as the runbook says. -/
def during : Proc → Settings := fun _ => { legacy := .right, platform := .right }

/-- `LEGACY_WORKSPACE_BUCKET` was forgotten. -/
def forgotten : Proc → Settings := fun _ => { platform := .right }

/-- A call whose requests are all answered. -/
def whole (p : Proc) (op : Op) (requests : Nat) : List Input :=
  .begin 0 p [] op none :: List.replicate requests (.answer 0 .ok)

def after (R : Rules) (settings : Proc → Settings) (trace : List Input) : State :=
  (system R settings old).final trace

def said (R : Rules) (settings : Proc → Settings) (trace : List Input) : List Effect :=
  (system R settings old).effects trace

/-- A sandbox's end and all that was said of it. -/
def drain (R : Drain.Rules) (trace : List Drain.Input) : Drain.State × List Drain.Effect :=
  (Drain.system R).runFrom {} trace

/-- The last request of a run is answered with no file, though the shared folder is owed one. -/
def hides (R : Rules) (settings : Proc → Settings) (trace : List Input) : Bool :=
  let s := after R settings trace
  (step R s (.answer 0 .ok)).2 == [.answered 0 [] [] []] && !(due s []).isEmpty

/-- A purge that finds nothing running and both processes with the setting. -/
theorem quiet {s : State} (none_ : ∀ id, s.calls id = none) (set_ : ∀ p, (s.settings p).legacy = .right) :
    Fits s (.purge []) := by
  refine ⟨fun id c h => ?_, fun p _ => by rw [set_ p]; decide⟩
  rw [none_] at h; cases h

/-- Without the look for old files a first command of a legal run gets an empty workspace. -/
theorem no_look_hides : Legal { looks := false } (system {} forgotten old).init (whole .core .mount 2) ∧
    hides { looks := false } forgotten (whole .core .mount 1) = true := by
  refine ⟨by simp [Legal, Fits, whole, List.replicate], by decide⟩

/-- First use, copy, a second use that sees the import complete, and a purge. -/
def purged : List Input := whole .core .mount 4 ++ [.copy []] ++ whole .core .mount 3 ++ [.purge []]

/-- The shortcut that hid files after a purge: a process that remembers an import as done makes the
purged disk again without it. -/
theorem settled_memory_hides :
    hides { keepsSettled := true } during (purged ++ whole .core .mount 1) = true := by decide

/-- The same for a file call of a process that remembers the disk as opened. -/
theorem opened_memory_hides :
    hides { keepsOpened := true } during (whole .convex .list 5 ++ [.purge []] ++ whole .convex .list 0) =
      true := by decide

/-- Both purges above are legal: nothing runs, and the setting is there. -/
theorem purges_are_legal :
    Fits (after { keepsSettled := true } during (purged.dropLast)) (.purge []) ∧
      Fits (after { keepsOpened := true } during (whole .convex .list 5)) (.purge []) := by
  constructor <;> refine quiet (fun id => ?_) (fun p => by cases p <;> rfl)
  all_goals by_cases h : id = 0
  all_goals first
    | (subst h; rfl)
    | simp [after, system, System.final, System.runFrom, purged, whole, step, start, enterMake, answer, State.mustLook,
        openStatus, makeStatus, mintKeys, putAnswer, afterMake, enterFile, fileAnswer, State.waitFor,
        State.finish, State.putDisk, State.open, State.remember, set, during, listed, old, plan, notes, takes, below, hidden, holds, h,
        List.replicate]

/-- Without the exclude rule the shared disk shows an agent's private file. -/
theorem no_exclude_shows_private :
    let s := after { hides := false } during (whole .core .mount 3)
    (step { hides := false } s (.answer 0 .ok)).2 = [.answered 0 [] [plan, notes] []] ∧
      owner notes ≠ [] := by decide

/-- Without the verify `deleteSource` takes the shared folder's object while an agent's disk still
copies. -/
theorem no_verify_deletes_early :
    let trace := whole .core .mount 4 ++ [.copy []] ++
      (.begin 0 .core (owner notes) .mount none :: List.replicate 4 (.answer 0 .ok))
    let s := after { verifies := false } during trace
    (step { verifies := false } s (.deleteSource none)).1.bucket = [⟨notes, 1⟩] ∧
      (step {} s (.deleteSource none)).1.bucket = old := by decide

/-- The end of the shared folder's conversation: nobody writes there again, and so many requests more are
answered. -/
def ends (requests : Nat) : List Input := .cleanup 0 (some []) :: List.replicate (requests + 1) (.sweep 0 .ok)

/-- After a run a new command on the shared folder shows an old file of it. -/
def shows (R : Rules) (settings : Proc → Settings) (trace : List Input) (requests : Nat) : Bool :=
  let s := after R settings (trace ++ whole .core .mount requests)
  (step R s (.answer 0 .ok)).2 == [.answered 0 [] [plan] []]

/-- The old order, disk first: its second part fails three times, or a run comes between the two parts, and
the ended conversation has its old file back. In the good order the same failures do nothing. -/
theorem disk_first_brings_back :
    let lost := List.replicate 3 [Input.sweep 0 .ok, .sweep 0 .lost]
    let R : Rules := { objectsFirst := false }
    let used := whole .core .mount 4 ++ [.copy []]
    shows R during (used ++ ends 1 ++ lost.flatten) 3 = true ∧
      shows R during (used ++ ends 1 ++ whole .core .mount 4 ++ List.replicate 3 (.sweep 0 .ok)) 2 = true ∧
      (after {} during (used ++ ends 0 ++ lost.flatten)).disk [] = (after {} during used).disk [] := by decide

/-- An account delete in the old order: a call that is still running makes a disk between the two parts, and
it takes the old file in and stays. -/
theorem account_disk_first_keeps :
    let R : Rules := { objectsFirst := false }
    let s := after R during ([.cleanup 0 none, .sweep 0 .ok] ++ whole .core .mount 4 ++ List.replicate 6 (.sweep 0 .ok))
    s.cleanups 0 = none ∧ s.bucket = [] ∧ (s.disk []).map (·.shown) = some [plan] := by decide

/-- A cleanup that takes the disk though it could not delete the old objects brings the old file back in
the version from before the disk, here one that was removed since. -/
theorem purge_anyway_brings_back :
    let lost := List.replicate 3 [Input.sweep 0 .ok, .sweep 0 .lost]
    shows { keepsDisk := false } during (whole .core .mount 4 ++ [.copy [], .edit [] plan true] ++ ends 0 ++
      lost.flatten ++ [.sweep 0 .ok]) 3 = true := by decide

/-- A cleanup that passes over old files because the setting is missing says it went through, and the
file is back when the setting comes. -/
theorem no_look_at_end_brings_back :
    let R : Rules := { looksAtEnd := false }
    said R forgotten (ends 2) = [.cleaned 0] ∧
      shows R forgotten (ends 2 ++ [.configure .core { legacy := .right }]) 3 = true ∧
      said {} forgotten (ends 2) = [.cleanupFailed 0] := by decide

/-- What a crash of core between the two parts of an end leaves: no old object, and the disk with the files
it had copied, which a later run shows. The cleanup is over and said nothing. -/
theorem crash_between_keeps_the_disk :
    let trace := whole .core .mount 4 ++ [.copy []] ++ ends 3 ++ [.restart .core]
    let s := after {} during trace
    said {} during trace = [.answered 0 [] [plan] []] ∧ s.cleanups 0 = none ∧ s.bucket = [] ∧
      shows {} during trace 2 = true := by decide

/-- What a run of the conversation still writes while it ends goes with the disk, which is looked at once more. -/
theorem written_before_the_end_goes :
    let trace := whole .core .mount 4 ++ ends 3 ++ [.edit [] [.name 7] false] ++ whole .core .list 2
    said {} during trace = [.answered 0 [] [plan] [], .answered 0 [] [plan] [[.name 7]]] ∧
      said {} during (trace ++ List.replicate 5 (.sweep 0 .ok) ++ whole .core .mount 4) =
        [.answered 0 [] [plan] [], .answered 0 [] [plan] [[.name 7]], .cleaned 0, .answered 0 [] [] []] := by decide

/-- The new files of the shared folder's disk after a run; none without a disk. -/
def newFiles (R : Rules) (trace : List Input) : Option (List Key) :=
  ((after R during trace).disk []).map (·.written)

def used : List Input := whole .core .mount 4 ++ [.copy [], .edit [] [.name 7] false]

/-- A message that reopens the conversation, and what its run saves. -/
def reopen : List Input := [.message [], .edit [] [.name 8] false]

/-- The message comes when the purge is on its way. Without the state it was meant for, it takes the new file. -/
theorem unnamed_state_loses_a_reopened_file :
    let trace := used ++ ends 3 ++ reopen ++ [.sweep 0 .ok]
    newFiles {} trace = some [[.name 8], [.name 7]] ∧ newFiles { namesSeq := false } trace = none := by decide

/-- The message comes before the cleanup looked: only asking after the look finds out. -/
theorem asked_once_loses_a_reopened_file :
    let trace := used ++ [.cleanup 0 (some [])] ++ reopen ++ List.replicate 5 (.sweep 0 .ok)
    newFiles {} trace = some [[.name 8], [.name 7]] ∧ said {} during trace = [.answered 0 [] [plan] [], .cleanupLeft 0] ∧
      newFiles { asksAgain := false } trace = none := by decide

/-- The conversation had no disk yet, and a message makes one over its old file after the cleanup's look.
Only asking again before the old objects go keeps the file that disk still reads from them. -/
theorem asked_once_loses_an_old_file :
    let trace := [.cleanup 0 (some []), .sweep 0 .ok, .message []] ++ whole .core .mount 4 ++
      List.replicate 4 (.sweep 0 .ok)
    (after {} during trace).bucket.map (·.key) = [plan, notes] ∧
      plan ∉ (after { asksAgain := false } during trace).bucket.map (·.key) := by decide

/-- Another cleanup deletes the disk, and the conversation makes it again with as many writes. -/
def madeAgain : List Input :=
  List.replicate 4 (.sweep 1 .ok) ++ [.message []] ++ whole .core .mount 4 ++ [.edit [] [.name 8] false]

theorem unnamed_disk_loses_one_made_again :
    let trace := used ++ ends 3 ++ [.cleanup 1 (some [])] ++ madeAgain ++ [.sweep 0 .ok]
    newFiles {} trace = some [[.name 8]] ∧ newFiles { namesDisk := false } trace = none := by decide

/-- A purge that went through arrives once more, after the disk was made again. -/
theorem unnamed_disk_loses_one_to_a_repeat :
    let trace := used ++ ends 4 ++ [.message []] ++ whole .core .mount 4 ++ [.edit [] [.name 8] false, .again []]
    newFiles {} trace = some [[.name 8]] ∧ newFiles { namesDisk := false } trace = none := by decide

/-- A run that writes at every pass keeps the folder, and the next cleanup takes it. -/
theorem endless_run_is_left_to_the_next :
    let pass := [Input.edit [] [.name 8] false, .sweep 0 .ok] ++ List.replicate 3 (.sweep 0 .ok)
    let trace := used ++ ends 3 ++ (List.replicate 3 pass).flatten
    said {} during trace = [.answered 0 [] [plan] [], .cleanupLeft 0] ∧ (newFiles {} trace).isSome = true ∧
      newFiles {} (trace ++ ends 3) = none := by decide

/-- A disk that the last run makes while the old files go is deleted too. -/
theorem disk_made_during_the_end_goes :
    let trace := ends 4 ++ whole .core .mount 4 ++ [.edit [] [.name 7] false]
    (newFiles {} trace).isSome = true ∧ newFiles {} (trace ++ List.replicate 5 (.sweep 0 .ok)) = none ∧
      said {} during (trace ++ List.replicate 5 (.sweep 0 .ok)) = [.answered 0 [] [] [], .cleaned 0] := by decide

/-- A8 is needed for a cleanup too: the old version writes a file again after it. -/
theorem late_old_write_brings_back : shows {} during (ends 4 ++ [.oldPut ⟨plan, 2⟩]) 3 = true := by decide

/-- A sandbox deleted without the drain takes unsaved work with it, and nothing says so. -/
theorem no_drain_loses_work :
    drain { drains := false } [.command true, .release {}, .ended .failed, .delete true] =
      ({ there := false, unsaved := true }, [.ran, .deleted .saved false]) := by decide

/-- A stopped sandbox that is not started is deleted with what it holds, and nothing says so. -/
theorem unstarted_sandbox_loses_work :
    drain { starts := false } [.command true, .release { running := false }, .ended .failed, .delete true] =
      ({ there := false, unsaved := true }, [.ran, .deleted .stopped false]) := by decide

/-- Without the gate a command writes between the drain and the delete, and its work is lost. -/
theorem no_gate_loses_work :
    drain { gated := false } [.release {}, .ended .saved, .command false, .delete true] =
      ({ there := false, unsaved := true }, [.ran, .deleted .saved false]) := by decide

/-- A7 is needed: where neither setting names the bucket, a first command gets an empty workspace. -/
theorem unnamed_bucket_hides : hides {} (fun _ => {}) (whole .core .mount 1) = true := by decide

/-- A7 is needed: with no `FILESYSTEM_BUCKET_NAME` to compare it with, a wrong
`LEGACY_WORKSPACE_BUCKET` imports nothing, and that stays. -/
theorem wrong_legacy_name_hides :
    hides {} (fun _ => { legacy := .wrong }) (whole .core .mount 3) = true := by decide

/-- A look that takes any `LEGACY_WORKSPACE_BUCKET` for the right one, as the code once did, hides the old
files behind a wrong one in a legal run. The code refuses until the name is right. -/
theorem unchecked_name_hides :
    let misnamed : Proc → Settings := fun _ => { legacy := .wrong, platform := .right }
    (∀ p, (misnamed p).Named) ∧ hides { checksName := false } misnamed (whole .core .mount 3) = true ∧
      said {} misnamed (whole .core .mount 2 ++ [.configure .core { legacy := .right, platform := .right }] ++
        whole .core .mount 4) = [.refused 0, .answered 0 [] [plan] []] := by
  refine ⟨fun _ => by simp [Settings.Named], by decide⟩

/-- A7 is needed: `noOldFiles`, found with a wrong `FILESYSTEM_BUCKET_NAME`, outlives its correction
in a running process, and a restart ends it. -/
theorem corrected_name_needs_restart :
    let wrong : Proc → Settings := fun _ => { platform := .wrong }
    let fix := whole .core .make 3 ++ [.purge [], .configure .core { platform := .right }]
    hides {} wrong (fix ++ whole .core .mount 1) = true ∧
      (step {} (after {} wrong (fix ++ [.restart .core] ++ whole .core .mount 1)) (.answer 0 .ok)).2 =
        [.refused 0] := by decide

/-- A8 is needed: what the old version writes after the import never shows. -/
theorem late_old_write_hides :
    let late : Key := [.name 7]
    let s := after {} during (whole .core .mount 4 ++ [.oldPut ⟨late, 1⟩] ++ whole .core .mount 2)
    (step {} s (.answer 0 .ok)).2 = [.answered 0 [] [plan] []] ∧ late ∈ due s [] := by decide

/-- A9 is needed: a purge between a create's look and its PUT leaves an empty disk for good. -/
theorem purge_in_flight_hides :
    hides {} during (whole .core .mount 4 ++ [.copy []] ++ whole .core .mount 1 ++ [.purge [], .answer 0 .ok]) =
      true := by decide

/-- A9 is needed: once the setting is gone, a process that opened a purged disk reads no files. -/
theorem setting_gone_after_purge_hides :
    hides {} during (whole .core .list 5 ++ [.purge [], .configure .core { platform := .right }] ++
      whole .core .list 0) = true := by decide

/-- A10 is needed: a sandbox its provider is already deleting goes with what it holds, and nothing says so. -/
theorem leaving_sandbox_loses_work :
    drain {} [.command true, .release { leaving := true }, .ended .failed, .delete true] =
      ({ there := false, unsaved := true }, [.ran, .deleted .stopped false]) := by decide

/-- A10 is needed: with no account to tell, unsaved work goes without an audit event. -/
theorem nameless_release_is_silent :
    (drain {} [.command true, .release { account := false, owner := false }, .ended .lost, .delete true]).2 =
      [.ran, .noticed, .deleted .lost false] := by decide

/-- G406: an old file three private folders deep has a disk that nobody opens, and `status` names its
folder neither as waiting nor as unowned. -/
theorem third_level_is_unreported :
    let deep : Key := [.name 0, .hash 1, .name 1, .hash 2, .name 8, .hash 3, .name 9]
    let s : State := { settings := during, bucket := [⟨deep, 1⟩] }
    let (waits, unowned) := waiting s { agents := [1], aliases := [] }
    owner deep = deep.dropLast ∧ owner deep ∉ waits ++ unowned ∧
      takes [.name 0, .hash 1, .name 1, .hash 2] deep = false := by decide

/-- The good case: the first command shows the shared file, the agent's shows its own, and once both are
copied `deleteSource` empties the bucket while both still show. -/
theorem whole_cutover :
    let agent := .begin 0 .core (owner notes) .mount none :: List.replicate 4 (.answer 0 .ok)
    let trace := whole .core .mount 4 ++ agent ++ [.copy [], .copy (owner notes)]
    let s := after {} during trace
    let gone := (step {} s (.deleteSource none)).1
    said {} during trace = [.answered 0 [] [plan] [], .answered 0 (owner notes) [notes] []] ∧
      gone.bucket = [] ∧ (gone.disk []).map (·.shown) = some [plan] ∧ due gone [] = [plan] := by decide

/-- The good case of an end: after three failed tries the disk is as it was, the next cleanup goes through,
and the conversation opens again without old files. -/
theorem cleaned_after_failures :
    let lost := List.replicate 3 [Input.sweep 0 .ok, .sweep 0 .lost]
    let used := whole .core .mount 4 ++ [.copy []]
    said {} during (used ++ ends 0 ++ lost.flatten ++ ends 4 ++ whole .core .mount 4) =
      [.answered 0 [] [plan] [], .cleanupFailed 0, .cleaned 0, .answered 0 [] [] []] := by decide

/-- The good case of a release: saved work goes on, and work that cannot be saved is kept for an hour. -/
theorem drained :
    (drain {} [.command true, .release {}, .ended .saved, .delete true]).2 = [.ran, .deleted .saved false] ∧
      (drain {} [.command true, .release {}, .ended .failed, .tick Drain.giveUpMs, .release {},
        .ended .failed, .delete true]).2 =
        [.ran, .audited false, .kept 0, .audited true, .noticed, .deleted (.gaveUp 0) true] := by decide

end Spec.Sandbox.Cutover.Controls
