import Spec.Sandbox.Lifecycle.Closing
import Spec.Sandbox.Lifecycle.Machines
import Spec.Sandbox.Lifecycle.Numbers

/-! What a user may count on when a workspace is deleted, purged, restored or forked. No leakage theorem:
who may ask for a workspace is the Access model's. -/

namespace Spec.Sandbox.Lifecycle

/-- A live workspace shows every upload that was ever confirmed to it, whatever was deleted, restored or
crashed before, and whatever request arrives late or twice. Assumes A11 and A12. -/
theorem confirmed_upload_shown (w : World) (trace : List Input) (d : DiskId) (f : File)
    (told : .confirmed d f ∈ (system {} w).effects trace)
    (live : ((system {} w).final trace).phase = some .live) :
    ∃ slot, ((system {} w).final trace).slots d = some slot ∧ slot.trashed = false ∧ f ∈ slot.files := by
  obtain ⟨r, hr, h⟩ := Proofs.live_row live
  have g := (Proofs.final w trace).good r hr
  obtain ⟨slot, e, m⟩ := g.kept (Or.inl h) d f (Proofs.told_confirmed w trace d f told)
  exact ⟨slot, e, Proofs.live_disk g h e, m⟩

/-- A confirmed upload is gone only when a purge, or the end of the 7 days in the trash, came after it. A
delete, a restore, a fork that failed or a crash never loses one. Assumes A11 and A12. -/
theorem upload_lost_by_later_purge (w : World) (before later : List Input) (i : Input) (d : DiskId) (f : File)
    (told : .confirmed d f ∈ (step {} w ((system {} w).final before) i).2)
    (lost : ∀ slot, ((system {} w).final (before ++ i :: later)).slots d = some slot → f ∉ slot.files) :
    .purge ∈ later ∨ .expire ∈ later :=
  Proofs.lost_only w before later i d f told lost

/-- The end of the 7 days takes nothing from a restore that began: the workspace stays for it to finish. -/
theorem expiry_spares_a_restore (w : World) (s : State) (row : Row) (there : s.row = some row)
    (trying : row.trying = true) : step {} w s .expire = (s, []) := by
  simp [step, there, trying]

/-- Nothing after a purge brings the workspace back: no read, write, mount or restore of it is let
through, so its files from before the file server never show again either. -/
theorem purge_is_final (w : World) (trace later : List Input)
    (purged : ((system {} w).final trace).asked = true) (i : Input) :
    ((system {} w).final (trace ++ later)).phase ≠ some .live ∧
      ∀ e ∈ (step {} w ((system {} w).final (trace ++ later)) i).2, (∃ t, e = .opened t) ∨ ∃ m, e = .stopped m :=
  Proofs.final_purge w trace later purged i

/-- A fork that shows anything shows its whole checkpoint, and nothing is let into one before. -/
theorem fork_is_whole (w : World) (trace : List Input) (files shown : List File) (d : DiskId)
    (fork : w.checkpoint = some files)
    (told : .shown 0 shown ∈ (step {} w ((system {} w).final trace) (.read d)).2) : ∀ f ∈ files, f ∈ shown :=
  Proofs.fork_whole w trace files shown d fork told

/-- What the list of tokens calls revoked opens no disk of a live workspace, by whichever clock it was
stamped and however the workspace came back. Assumes A11. -/
theorem revoked_token_is_dead (w : World) (trace : List Input) (t : Token)
    (listed : t ∈ ((system {} w).final trace).revoked)
    (live : ((system {} w).final trace).phase = some .live) :
    (step {} w ((system {} w).final trace) (.connect t)).2 = [] :=
  Proofs.dead_token w trace t listed live

/-- While a workspace is live no delete that is still on its way does anything when it arrives. -/
theorem late_delete_does_nothing (w : World) (trace : List Input) (d : DiskId) (n : Nat) (purge : Bool)
    (late : .delete d n purge ∈ ((system {} w).final trace).net)
    (live : ((system {} w).final trace).phase = some .live) :
    (arrive {} w ((system {} w).final trace) (.delete d n purge)).1 = (system {} w).final trace := by
  obtain ⟨r, hr, h⟩ := Proofs.live_row live
  obtain ⟨slot, e, low⟩ := ((Proofs.final w trace).good r hr).safe h d n purge late
  simp [arrive, e, low]
  rfl

/-- A pass ends only a sandbox from before the delete it is for: never one that the workspace got since
a restore, however late the pass comes, whatever took the same key, and also when it found the old one.
`gone` is a workspace without its row, which nobody can use. -/
theorem late_pass_spares_sandbox (w : World) (trace : List Input) (id n : Nat) (purge : Bool) (m : Machine)
    (pass : ((system {} w).final trace).calls id = some (.pass n purge none))
    (gone : ((system {} w).final trace).row ≠ none)
    (told : .stopped m ∈ (step {} w ((system {} w).final trace) (.stop id)).2) : m.since < n :=
  Proofs.spared w trace id n purge m pass gone told

/-- The sandbox ends, and so saves, before a pass sends the first delete of a disk. -/
theorem sandbox_ends_before_disks (w : World) (s : State) (id n : Nat) (purge : Bool)
    (pass : s.calls id = some (.pass n purge none)) (there : s.machine ≠ none) (waits : s.ending id ≠ some none) :
    step {} w s (.list id) = (s, []) := by
  simp [step, pass, there, waits]

/-- A disk begins to answer saves early only by a request of the config plane that says so. A run makes it
safe and leaves one that is there as it is, whatever setting the run still holds. -/
theorem only_config_makes_fast (w : World) (s : State) (i : Input) (d : DiskId) (slot : Slot)
    (now : (step {} w s i).1.slots d = some slot) (fast : slot.early = true) :
    (∃ old, s.slots d = some old ∧ old.early = true) ∨ ∃ n, i = .deliver n ∧ s.net[n]? = some (.saves d true) :=
  Proofs.made_fast w s i d slot now fast

/-- Where the workspace asks for safe saves, a mount token comes only with a disk that answers none early. -/
theorem token_of_safe_workspace_is_safe (w : World) (s : State) (t : Token) (safe : s.fast = false)
    (new : t ∉ s.tokens) (made : t ∈ (step {} w s (.mint t)).1.tokens) :
    ∃ slot, (step {} w s (.mint t)).1.slots t.disk = some slot ∧ slot.early = false :=
  Proofs.minted_safe w s t safe new made

/-- What the config plane tells a disk is what the workspace asks for as it is sent. -/
theorem config_tells_what_is_asked (w : World) (s : State) (i : Input) (d : DiskId) (fast : Bool)
    (sent : .saves d fast ∈ (step {} w s i).1.net) :
    .saves d fast ∈ s.net ∨ (i = .apply d ∧ fast = s.fast ∧ s.phase = some .live) :=
  Proofs.told_as_asked w s i d fast sent

/-- A workspace in the trash can be restored: of its `n` folders at least as many come back as its delete
counted, whichever conversations closed before it and whenever their purges arrive, also after a restore that
died. Assumes that the file server keeps its trash. -/
theorem restore_finds_what_was_counted (n : Nat) (trace : List Closing.Input) :
    (Closing.after {} n trace).count ≤ (Closing.after {} n trace).found n := by
  have g := Closing.good n trace
  refine Nat.le_trans g.count (List.countP_mono_left fun d _ h => ?_)
  obtain ⟨disk, e, p, _⟩ := g.safe d h
  simp [Closing.Disk.comesBack, e, p]

/-- No delete, purge or restore of a workspace is ever refused for its number, not even after the row lost it:
each is higher than any its disks saw. Assumes that a loss takes longer than the clock's step (A6). -/
theorem raised_fence_is_new (raises : List Numbers.Raise) (inOrder : Numbers.InOrder {} raises) :
    Numbers.refusals Numbers.raised {} raises = 0 :=
  Numbers.none_refused raises {} (Nat.le_refl _) inOrder

end Spec.Sandbox.Lifecycle
