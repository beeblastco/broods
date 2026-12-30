import Spec.Sandbox.Lifecycle.Always

/-! Which sandbox a pass may end, and who says how fast a disk saves. -/

namespace Spec.Sandbox.Lifecycle.Proofs

variable {w : World} {s : State}

/-- The sandbox is from before the row's last delete or restore, or from the live row as it is. What a pass
found is older than the delete the pass is for. -/
structure Aged (s : State) : Prop where
  machine : ∀ r m, s.row = some r → s.machine = some m → m.since < r.fence ∨ (m.since = r.fence ∧ r.phase = .live)
  found : s.row ≠ none → ∀ id n p l m, s.calls id = some (.pass n p l) → s.ending id = some (some m) → m.since < n

theorem arrive_aged (m : Msg) (s : State) : (arrive {} w s m).1.machine = s.machine ∧
    (arrive {} w s m).1.ending = s.ending ∧ (arrive {} w s m).1.calls = s.calls := by
  cases m <;> simp only [arrive] <;> repeat' split
  all_goals exact ⟨rfl, rfl, rfl⟩

theorem step_aged (inv : Inv w s) (a : Aged s) (i : Input) : Aged (step {} w s i).1 := by
  cases i with
  | deliver n =>
    simp only [step]; split
    · rename_i m _
      obtain ⟨e₁, e₂, e₃⟩ := arrive_aged (w := w) m s
      have e₀ := (arrive_row {} w s m).1
      exact ⟨by rw [e₀, e₁]; exact a.machine, by rw [e₀, e₂, e₃]; exact a.found⟩
    · exact a
  | look id =>
    simp only [step]; split
    · rename_i n p c free
      refine ⟨a.machine, fun there id' n' p' l' m c' e => ?_⟩
      simp only at c' e there
      split at e
      · rename_i same; subst same
        rw [c] at c'; cases c'
        obtain ⟨r, hr⟩ := Option.ne_none_iff_exists'.1 there
        split at e
        · cases e
        · rename_i mine
          have mine : r.fence = n := by simpa [hr] using mine
          rcases a.machine r m hr (by simpa using e) with h | ⟨_, h⟩
          · omega
          · exact absurd (mine ▸ c) ((inv.good r hr).still h _ _ _)
      · exact a.found there id' n' p' l' m c' e
    · exact a
  | _ =>
    have m := a.machine
    have f := a.found
    simp only [step] <;> repeat' split
    all_goals first
      | exact a
      | exact ⟨a.machine, a.found⟩
      | (constructor <;> simp only [State.call] <;> grind)

theorem init_aged (w : World) : Aged w.init := by
  constructor <;> unfold World.init <;> split <;> simp

theorem aged (w : World) (trace : List Input) : Aged ((system {} w).final trace) := by
  have both : Always (system {} w) (fun s => Inv w s ∧ Aged s) :=
    Inductive.always ⟨⟨init_inv w, init_aged w⟩, fun _ i h => ⟨step_inv h.1 i, step_aged h.1 h.2 i⟩⟩
  exact (both _ ⟨trace, rfl⟩).2

theorem spared (w : World) (trace : List Input) (id n : Nat) (purge : Bool) (m : Machine)
    (pass : ((system {} w).final trace).calls id = some (.pass n purge none))
    (gone : ((system {} w).final trace).row ≠ none)
    (told : .stopped m ∈ (step {} w ((system {} w).final trace) (.stop id)).2) : m.since < n := by
  have f := (aged w trace).found gone id n purge none m pass
  generalize (system {} w).final trace = s at *
  simp only [step] at told
  repeat' split at told
  all_goals simp_all

theorem made_fast (w : World) (s : State) (i : Input) (d : DiskId) (slot : Slot)
    (now : (step {} w s i).1.slots d = some slot) (fast : slot.early = true) :
    (∃ old, s.slots d = some old ∧ old.early = true) ∨ ∃ n, i = .deliver n ∧ s.net[n]? = some (.saves d true) := by
  cases i with
  | deliver n =>
    simp only [step] at now
    split at now
    · rename_i m h
      cases m <;> simp only [arrive, State.set] at now <;> repeat' split at now
      all_goals grind
    · exact Or.inl ⟨slot, now, fast⟩
  | _ =>
    simp only [step] at now
    repeat' split at now
    all_goals first
      | exact Or.inl ⟨slot, now, fast⟩
      | (simp only [State.set] at now; grind)

theorem minted_safe (w : World) (s : State) (t : Token) (safe : s.fast = false) (new : t ∉ s.tokens)
    (made : t ∈ (step {} w s (.mint t)).1.tokens) :
    ∃ slot, (step {} w s (.mint t)).1.slots t.disk = some slot ∧ slot.early = false := by
  simp only [step] at made ⊢
  split at made
  · split at made
    · rename_i slot h e ok
      simp only [h, e, ok, and_self, ite_true]
      exact ⟨_, set_same, by simp [safe]⟩
    · exact absurd made new
  · exact absurd made new

theorem told_as_asked (w : World) (s : State) (i : Input) (d : DiskId) (fast : Bool)
    (sent : .saves d fast ∈ (step {} w s i).1.net) :
    .saves d fast ∈ s.net ∨ (i = .apply d ∧ fast = s.fast ∧ s.phase = some .live) := by
  cases i with
  | deliver n =>
    simp only [step] at sent
    split at sent
    · rename_i m _
      cases m <;> simp only [arrive, State.set] at sent <;> repeat' split at sent
      all_goals exact Or.inl sent
    · exact Or.inl sent
  | _ =>
    simp only [step] at sent
    repeat' split at sent
    all_goals first
      | exact Or.inl sent
      | (simp only [List.mem_append, List.mem_map, List.mem_cons, List.not_mem_nil] at sent; grind)

end Spec.Sandbox.Lifecycle.Proofs
