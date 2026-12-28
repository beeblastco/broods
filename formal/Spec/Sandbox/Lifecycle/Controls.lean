import Spec.Sandbox.Lifecycle.Theorems

/-! Each guard turned off once, with the shortest run that then breaks a theorem. The same run is harmless
with the guard on, and the good cases show that restores and forks do come through. -/

namespace Spec.Sandbox.Lifecycle.Controls

/-- After the run: is the workspace live, and what does a read of disk `d` show? -/
def seen (R : Rules) (w : World) (trace : List Input) (d : DiskId) : Option Phase × Option (List File) :=
  let s := (system R w).final trace
  (s.phase, ((step R w s (.read d)).2.head?.bind fun | .shown _ files => some files | _ => none))

/-- Whether a token the list calls revoked still opens its disk while the workspace is live. -/
def opens (R : Rules) (trace : List Input) (t : Token) : Bool :=
  let s := (system R {}).final trace
  s.phase = some .live ∧ s.revoked.contains t ∧ (step R {} s (.connect t)).2 = [.opened t]

/-- A workspace with file 1 on disk 0; messages 0 and 1 are spent. -/
def used : List Input := [.upload 0 1, .deliver 0, .deliver 1]

/-- A delete whose request, message 2, is sent and does not arrive yet. -/
def deleting : List Input := used ++ [.trash 5, .pass 0, .list 0, .claim 0]

/-- A restore by call 1, whose request is message 3. -/
def restored : List Input := [.restore 1, .list 1, .deliver 3, .publish 1]

/-- The upload of file 2 to disk `d`, whose requests are messages `n` and the next. -/
def upload (d : DiskId) (n : Nat) : List Input := [.upload d 2, .deliver n, .deliver (n + 1)]

/-- The delete that arrives after the restore and an upload. -/
def late : List Input := deleting ++ restored ++ upload 0 4 ++ [.deliver 2]

/-- With the fence a late delete is refused, and the restored workspace has both files. -/
theorem late_delete_is_refused : seen {} {} late 0 = (some .live, some [2, 1]) := by decide

/-- Without it, it takes the disk of a live workspace, and the upload that was confirmed. -/
theorem no_fence_loses_upload : seen { fences := false } {} late 0 = (some .live, none) := by decide

/-- A pass that lists after the restore finds disk 1, which the restore never reached. -/
def slowPass : List Input :=
  used ++ [.trash 5, .pass 0, .restore 1, .list 1, .deliver 2, .publish 1] ++ upload 1 3 ++ [.list 0, .claim 0, .deliver 5, .deliver 6]

theorem slow_pass_stops : seen {} {} slowPass 1 = (some .live, some [2]) := by decide

/-- The fence alone is not enough: a disk made since never saw it. -/
theorem no_second_look_loses_upload : seen { looksAgain := false } {} slowPass 1 = (some .live, none) := by decide

/-- A restore that asks only for the disks in the trash leaves out the one a late delete still reaches. -/
theorem skipping_live_disks_loses_upload :
    seen { reachesLive := false } {} (deleting ++ [.restore 1, .list 1, .publish 1] ++ upload 0 3 ++ [.deliver 2]) 0 =
      (some .live, none) := by decide

/-- Live before the disks answered: the delete is first there. -/
def early : List Input := deleting ++ [.restore 1, .list 1, .publish 1, .deliver 2]

theorem early_publish_waits : seen {} {} early 0 = (some .trash, none) := by decide

theorem early_publish_hides_files : seen { waits := false } {} early 0 = (some .live, none) := by decide

/-- A fork others can write to before it is there. Its branch, message 0, finds the disk taken. -/
def fork : World := { checkpoint := some [7] }

def writtenEarly : List Input :=
  [.upload 0 2, .deliver 1, .deliver 2, .deliver 0, .abandon 0, .pass 1, .list 1, .claim 1, .deliver 3]

/-- The upload was confirmed, nobody asked for a purge, and it is gone. -/
theorem visible_fork_loses_upload :
    let s := (system { hidesForks := false } fork).final writtenEarly
    s.confirmed = [(0, 2)] ∧ s.asked = false ∧ s.slots 0 = none := by decide

theorem hidden_fork_takes_none : ((system {} fork).final writtenEarly).confirmed = [] := by decide

/-- A purge that took the disk and was taken back: the next write brings in the old objects. -/
def takenBack : List Input :=
  used ++ [.purge, .pass 0, .list 0, .claim 0, .deliver 2, .restore 1, .list 1, .publish 1] ++ upload 0 3

def before : World := { old := fun _ => [9] }

theorem purge_taken_back_shows_old_files :
    seen { purgeEnds := false } before takenBack 0 = (some .live, some [2, 9]) := by decide

theorem purge_is_not_taken_back : seen {} before takenBack 0 = (some .purging, none) := by decide

/-- A token stamped `at_`, a delete at 5 that never reaches the file server, and a restore. -/
def tokenThrough (at_ : Nat) : List Input :=
  used ++ [.mint ⟨0, 8, at_⟩, .trash 5, .restore 1, .list 1, .deliver 2, .publish 1]

theorem same_time_token_is_dead : opens {} (tokenThrough 5) ⟨0, 8, 5⟩ = false := by decide

/-- "Before" the delete leaves out a token of the very same time. -/
theorem equal_time_opens : opens { strict := false } (tokenThrough 5) ⟨0, 8, 5⟩ = true := by decide

/-- A token from a machine whose clock is ahead has a later stamp than the delete that ended it. -/
theorem fast_clock_opens : opens { stamps := false } (tokenThrough 9) ⟨0, 8, 9⟩ = true := by decide

theorem fast_clock_is_dead : opens {} (tokenThrough 9) ⟨0, 8, 9⟩ = false := by decide

/-- A revoke that is listed before the file server was told, and never reaches it. -/
theorem listed_first_opens :
    opens { serverFirst := false } (used ++ [.mint ⟨0, 8, 5⟩, .revoke ⟨0, 8, 5⟩, .mark ⟨0, 8, 5⟩]) ⟨0, 8, 5⟩ = true := by
  decide

theorem listed_after_is_dead :
    opens {} (used ++ [.mint ⟨0, 8, 5⟩, .revoke ⟨0, 8, 5⟩, .deliver 2, .mark ⟨0, 8, 5⟩]) ⟨0, 8, 5⟩ = false := by decide

/-- A restore that crashed is given up, the disks go back to the trash, and the next one comes through. -/
theorem restored_after_a_crash :
    seen {} {} (deleting ++ [.restore 1, .list 1, .deliver 3, .abandon 1, .pass 2, .list 2, .claim 2, .deliver 4, .deliver 2,
      .restore 3, .list 3, .deliver 5, .publish 3, .deliver 3, .deliver 4]) 0 = (some .live, some [1]) := by decide

/-- The 7 days end while the disk answers a restore. -/
def lastMinute : List Input := deleting ++ [.restore 1, .list 1, .expire, .deliver 3, .publish 1]

theorem restore_begun_in_time_comes_through : seen {} {} lastMinute 0 = (some .live, some [1]) := by decide

/-- Without its row the workspace is gone, though its disk came back. -/
theorem expiry_takes_a_restore : seen { sparesRestores := false } {} lastMinute 0 = (none, none) := by decide

/-- A fork comes through with its checkpoint. -/
theorem forked : seen {} fork ([.deliver 0, .publish 0] ++ upload 0 1) 0 = (some .live, some [2, 7]) := by decide

/-- Uploads under way when the workspace is deleted are kept or refused, and never answered as kept and lost. -/
theorem upload_during_a_delete_is_refused :
    let s := (system {} {}).final (used ++ [.upload 0 2, .trash 5, .pass 0, .list 0, .claim 0, .deliver 4, .deliver 3])
    s.confirmed = [(0, 1)] ∧ (s.slots 0).map (·.files) = some [1] := by decide

/-- The sandboxes that passes ended. -/
def stopped (R : Rules) (trace : List Input) : List Nat :=
  ((system R {}).effects trace).filterMap fun | .stopped m => some m.id | _ => none

/-- Sandbox 1 of a workspace that is deleted, restored and gets sandbox 2, with these steps of the pass in between. -/
def replaced (during : List Input) : List Input :=
  used ++ [.reserve 1, .trash 5, .pass 0] ++ during ++
    [.restore 1, .list 1, .deliver 2, .publish 1, .release, .reserve 2]

theorem sandbox_of_a_delete_ends : stopped {} (used ++ [.reserve 1, .trash 5, .pass 0, .look 0, .stop 0]) = [1] := by decide

theorem pass_after_a_restore_ends_none : stopped {} (replaced [] ++ [.look 0, .stop 0]) = [] := by decide

/-- A pass that comes after the restore and does not ask ends the new sandbox. -/
theorem unasked_pass_ends_new_sandbox : stopped { asksFirst := false } (replaced [] ++ [.look 0, .stop 0]) = [2] := by decide

theorem found_sandbox_was_replaced : stopped {} (replaced [.look 0] ++ [.stop 0]) = [] := by decide

/-- One that asked before the restore ends what has the key now, unless it names what it found. -/
theorem unnamed_end_takes_new_sandbox : stopped { namesMachine := false } (replaced [.look 0] ++ [.stop 0]) = [2] := by decide

/-- A pass waits for the sandbox to end before it lists the disks. -/
theorem disks_wait_for_the_sandbox :
    ((system {} {}).final (used ++ [.reserve 1, .trash 5, .pass 0, .look 0, .list 0, .claim 0])).net.length = 2 := by decide

/-- How disk 0 saves after a workspace asked for fast saves, then for safe ones, and a run that still holds the
first setting made the disk. -/
def behind (R : Rules) : Option Bool :=
  (((system R {}).final [.choose true, .choose false, .upload 0 1, .deliver 0]).slots 0).map (·.early)

theorem run_behind_makes_a_safe_disk : behind {} = some false := by decide

theorem run_behind_makes_a_fast_disk : behind { makesSafe := false } = some true := by decide

/-- How disk 0 saves for a mount made after the workspace asked for safe saves again, with that change still on
its way to the disk. -/
def mounted (R : Rules) : Option Bool :=
  (((system R {}).final (used ++ [.choose true, .apply 0, .deliver 2, .choose false, .apply 0, .mint ⟨0, 8, 5⟩])).slots
    0).map (·.early)

theorem mount_waits_for_a_safe_disk : mounted {} = some false := by decide

theorem hasty_mount_saves_early : mounted { waitsForSafe := false } = some true := by decide

/-- The setting of the workspace reaches its disks, both ways. -/
theorem saves_reach_the_disk :
    ((((system {} {}).final (used ++ [.choose true, .apply 0, .deliver 2])).slots 0).map (·.early) = some true) ∧
      (((system {} {}).final (used ++ [.choose true, .apply 0, .deliver 2, .choose false, .apply 0, .deliver 3])).slots 0).map
        (·.early) = some false := by decide

end Spec.Sandbox.Lifecycle.Controls
