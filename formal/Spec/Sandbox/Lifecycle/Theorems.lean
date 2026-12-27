import Spec.Sandbox.Lifecycle.Always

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
      ∀ e ∈ (step {} w ((system {} w).final (trace ++ later)) i).2, ∃ t, e = .opened t :=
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

end Spec.Sandbox.Lifecycle
