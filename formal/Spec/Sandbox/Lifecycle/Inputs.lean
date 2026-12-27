import Spec.Sandbox.Lifecycle.Steps

/-! Each step of Convex, of a call and of a user keeps what is true. -/

namespace Spec.Sandbox.Lifecycle.Proofs

variable {w : World} {s : State} {r : Row}

theorem not_keeps_creating (h : r.phase = .creating) : ¬ Row.keeps r := by simp [Row.keeps, h]

theorem not_keeps_purging (h : r.phase = .purging) : ¬ Row.keeps r := by simp [Row.keeps, h]

theorem trash_good (g : Good w s r) (h : r.phase = .live) (now : Nat) :
    Good w { s with
      row := some { phase := .trash, fence := r.fence + 1, deletedAt := now }
      revoked := s.tokens ++ s.revoked, marked := s.tokens.filter (· ∉ s.revoked) }
      { phase := .trash, fence := r.fence + 1, deletedAt := now } := by
  have k : Row.keeps r := Or.inl h
  constructor
  case deletes => intro d n p m; exact Nat.le_succ_of_le (g.deletes d n p m)
  case undeletes => intro d n b m; exact Nat.le_succ_of_le (g.undeletes d n b m)
  case passes => intro id n p l m; exact Nat.le_succ_of_le (g.passes id n p l m)
  case attempts => intro id n b l m; exact Nat.le_succ_of_le (g.attempts id n b l m)
  case slots => intro d x m; exact Nat.le_succ_of_le (g.slots d x m)
  case acked => intro d n m; exact Nat.le_succ_of_le (g.acked d n m)
  case settled₁ => intro _ d b m; exact absurd (g.undeletes d _ b m) (Nat.not_succ_le_self _)
  case settled₂ => intro _ id b l m; exact absurd (g.attempts id _ b l m) (Nat.not_succ_le_self _)
  case untried => intro _ _ d m; exact absurd (g.acked d _ m) (Nat.not_succ_le_self _)
  case reach => intro _ id b l m; exact absurd (g.attempts id _ b _ m) (Nat.not_succ_le_self _)
  case reachTokens => intro _ id b l m; exact absurd (g.attempts id _ b _ m) (Nat.not_succ_le_self _)
  case before₁ => intro _ id b l m; exact absurd (g.attempts id _ b _ m) (Nat.not_succ_le_self _)
  case before₂ => intro _ d b m; exact absurd (g.undeletes d _ b m) (Nat.not_succ_le_self _)
  case final₁ => exact fun _ => g.final₁ k
  case final₂ => exact fun _ => g.final₂ k
  case aimed₁ => exact fun _ => g.aimed₁ k
  case aimed₂ => exact fun _ => g.aimed₂ k
  case answered => exact fun _ => g.answered k
  case trashed => exact fun _ => g.trashed k
  case kept => exact fun _ => g.kept k
  case forked => intro cp hc x e _; exact g.forked cp hc x e (by simp [h])
  case forkMade => exact fun cp hc _ => g.forkMade cp hc k
  case notAsked => intro a; have := g.notAsked a; simp [h] at this
  case held => exact fun _ => g.held k
  case ended => exact fun _ => g.ended k
  case marks => exact fun _ m => (List.mem_filter.1 m).1
  case shut =>
    intro _ t m
    by_cases old : t ∈ s.revoked
    · rcases g.shut k t old with ⟨e, _⟩ | e
      · simp [h] at e
      · exact Or.inr e
    · refine Or.inl ⟨rfl, List.mem_filter.2 ⟨?_, by simpa using old⟩⟩
      exact (List.mem_append.1 m).resolve_right old
  all_goals first
    | carry g | (intro e; cases e; done) | (intro _ e; cases e; done)

/-- A row on its way out for good: nothing about its files is claimed any more. -/
theorem purge_good (g : Good w s r) (revoked : List Token) (asked : Bool) (calls : Nat → Option Call)
    (some_ : ∀ id c, calls id = some c → s.calls id = some c) :
    Good w { s with
      row := some { r with phase := .purging, fence := r.fence + 1, trying := false }
      calls := calls, revoked := revoked, asked := asked } { r with phase := .purging, fence := r.fence + 1, trying := false } := by
  have dead : ¬ Row.keeps { r with phase := .purging, fence := r.fence + 1, trying := false } := not_keeps_purging rfl
  constructor
  case deletes => intro d n p m; exact Nat.le_succ_of_le (g.deletes d n p m)
  case undeletes => intro d n b m; exact Nat.le_succ_of_le (g.undeletes d n b m)
  case passes => intro id n p l m; exact Nat.le_succ_of_le (g.passes id n p l (some_ _ _ m))
  case attempts => intro id n b l m; exact Nat.le_succ_of_le (g.attempts id n b l (some_ _ _ m))
  case slots => intro d x m; exact Nat.le_succ_of_le (g.slots d x m)
  case acked => intro d n m; exact Nat.le_succ_of_le (g.acked d n m)
  case apart₂ => intro d n p id b l m m'; exact g.apart₂ d n p id b l m (some_ _ _ m')
  case apart₃ => intro id n p l d b m; exact g.apart₃ id n p l d b (some_ _ _ m)
  case apart₄ => intro id n p l id' b l' m m'; exact g.apart₄ id n p l id' b l' (some_ _ _ m) (some_ _ _ m')
  case settled₁ => intro _ d b m; exact absurd (g.undeletes d _ b m) (Nat.not_succ_le_self _)
  case settled₂ => intro _ id b l m; exact absurd (g.attempts id _ b l (some_ _ _ m)) (Nat.not_succ_le_self _)
  case notAsked => exact fun _ => rfl
  case forked => intro cp hc x e n; exact absurd rfl n
  all_goals first
    | carry g | exact fun k => absurd k dead | (intro e; cases e; done) | (intro _ e; cases e; done) | exact fun _ _ k => absurd k dead

theorem pass_good (g : Good w s r) {id : Nat} (free : s.calls id = none)
    (h : (r.phase = .trash ∨ r.phase = .purging) ∧ r.trying = false) :
    Good w (s.call id (some (.pass r.fence (r.phase = .purging) none))) r := by
  have get : ∀ {id' c}, (s.call id (some (.pass r.fence (r.phase = .purging) none))).calls id' = some c →
      (id' = id ∧ c = .pass r.fence (r.phase = .purging) none) ∨ s.calls id' = some c := by
    intro id' c m; simp only [State.call] at m; split at m <;> simp_all
  have nc : r.phase ≠ .creating := by rcases h.1 with e | e <;> simp [e]
  constructor
  case passes => intro id' n p l m; rcases get m with ⟨_, e⟩ | m; · cases e; exact Nat.le_refl _
                 · exact g.passes _ _ _ _ m
  case attempts => intro id' n b l m; rcases get m with ⟨_, e⟩ | m; · cases e
                   · exact g.attempts _ _ _ _ m
  case apart₂ => intro d n p id' b l m m'; rcases get m' with ⟨_, e⟩ | m'; · cases e
                 · exact g.apart₂ _ _ _ _ _ _ m m'
  case apart₃ => intro id' n p l d b m; rcases get m with ⟨_, e⟩ | m; · cases e; exact g.settled₁ h.2 d b
                 · exact g.apart₃ _ _ _ _ _ _ m
  case apart₄ =>
    intro id' n p l id'' b l' m m'
    rcases get m' with ⟨_, e⟩ | m'; · cases e
    rcases get m with ⟨_, e⟩ | m; · cases e; exact g.settled₂ h.2 _ _ _ m'
    exact g.apart₄ _ _ _ _ _ _ _ m m'
  case trying₂ => intro e; simp [h.2] at e
  case settled₂ => intro e id' b l m; rcases get m with ⟨_, e'⟩ | m; · cases e'
                   · exact g.settled₂ e _ _ _ m
  case final₂ =>
    intro k id' n l m; rcases get m with ⟨_, e⟩ | m
    · injection e with _ e; rcases k with k | k <;> simp [k] at e
    · exact g.final₂ k _ _ _ m
  case aimed₂ => intro k id' n p l m; rcases get m with ⟨_, e⟩ | m; · cases e
                 · exact g.aimed₂ k _ _ _ _ m
  case reach => intro e id' b l m; rcases get m with ⟨_, e'⟩ | m; · cases e'
                · exact g.reach e _ _ _ m
  case reachTokens => intro e id' b l m; rcases get m with ⟨_, e'⟩ | m; · cases e'
                      · exact g.reachTokens e _ _ _ m
  case before₁ => intro e id' b l m; rcases get m with ⟨_, e'⟩ | m; · cases e'
                  · exact g.before₁ e _ _ _ m
  case still => intro e; rcases h.1 with k | k <;> simp [k] at e
  case quiet₂ => exact fun e => absurd e nc
  case forkWaits => exact fun e => absurd e nc
  all_goals carry g

theorem restore_good (g : Good w s r) {id : Nat} (h : r.phase = .trash) :
    Good w { s.call id (some (.attempt (r.fence + 1) (endsAll {} r.deletedAt s.marked) none)) with
      row := some { r with phase := .trash, fence := r.fence + 1, trying := true } }
      { r with phase := .trash, fence := r.fence + 1, trying := true } := by
  have k : Row.keeps r := Or.inr h
  have get : ∀ {id' c}, (s.call id (some (.attempt (r.fence + 1) (endsAll {} r.deletedAt s.marked) none))).calls id' = some c →
      (id' = id ∧ c = .attempt (r.fence + 1) (endsAll {} r.deletedAt s.marked) none) ∨ s.calls id' = some c := by
    intro id' c m; simp only [State.call] at m; split at m <;> simp_all
  constructor
  case deletes => intro d n p m; exact Nat.le_succ_of_le (g.deletes d n p m)
  case undeletes => intro d n b m; exact Nat.le_succ_of_le (g.undeletes d n b m)
  case passes => intro id' n p l m; rcases get m with ⟨_, e⟩ | m; · cases e
                 · exact Nat.le_succ_of_le (g.passes _ _ _ _ m)
  case attempts => intro id' n b l m; rcases get m with ⟨_, e⟩ | m; · cases e; exact Nat.le_refl _
                   · exact Nat.le_succ_of_le (g.attempts _ _ _ _ m)
  case slots => intro d x m; exact Nat.le_succ_of_le (g.slots d x m)
  case acked => intro d n m; exact Nat.le_succ_of_le (g.acked d n m)
  case apart₂ => intro d n p id' b l m m'; rcases get m' with ⟨_, e⟩ | m'
                 · cases e; exact absurd (g.deletes _ _ _ m) (Nat.not_succ_le_self _)
                 · exact g.apart₂ _ _ _ _ _ _ m m'
  case apart₃ => intro id' n p l d b m; rcases get m with ⟨_, e⟩ | m; · cases e
                 · exact g.apart₃ _ _ _ _ _ _ m
  case apart₄ =>
    intro id' n p l id'' b l' m m'
    rcases get m with ⟨_, e⟩ | m; · cases e
    rcases get m' with ⟨_, e⟩ | m'; · cases e; exact absurd (g.passes _ _ _ _ m) (Nat.not_succ_le_self _)
    exact g.apart₄ _ _ _ _ _ _ _ m m'
  case trying₁ => intro _ d p m; exact absurd (g.deletes _ _ _ m) (Nat.not_succ_le_self _)
  case trying₂ => intro _ id' p l m; rcases get m with ⟨_, e⟩ | m; · cases e
                  · exact absurd (g.passes _ _ _ _ m) (Nat.not_succ_le_self _)
  case final₁ => exact fun _ => g.final₁ k
  case final₂ => intro _ id' n l m; rcases get m with ⟨_, e⟩ | m; · cases e
                 · exact g.final₂ k _ _ _ m
  case aimed₁ => exact fun _ => g.aimed₁ k
  case aimed₂ => intro _ id' n p l m; rcases get m with ⟨_, e⟩ | m; · cases e
                 · exact g.aimed₂ k _ _ _ _ m
  case reach => intro _ id' b l m; rcases get m with ⟨_, e⟩ | m; · cases e
                · exact absurd (g.attempts _ _ _ _ m) (Nat.not_succ_le_self _)
  case reachTokens => intro _ id' b l m; rcases get m with ⟨_, e⟩ | m; · cases e
                      · exact absurd (g.attempts _ _ _ _ m) (Nat.not_succ_le_self _)
  case before₁ => intro _ id' b l m; rcases get m with ⟨_, e⟩ | m; · cases e; rfl
                  · exact absurd (g.attempts _ _ _ _ m) (Nat.not_succ_le_self _)
  case before₂ => intro _ d b m; exact absurd (g.undeletes _ _ _ m) (Nat.not_succ_le_self _)
  case answered => exact fun _ => g.answered k
  case answeredTokens => intro _ _ d m; exact absurd (g.acked _ _ m) (Nat.not_succ_le_self _)
  case trashed => exact fun _ => g.trashed k
  case kept => exact fun _ => g.kept k
  case forked => intro cp hc x e _; exact g.forked cp hc x e (by simp [h])
  case forkMade => exact fun cp hc _ => g.forkMade cp hc k
  case notAsked => intro a; have := g.notAsked a; simp [h] at this
  case held => exact fun _ => g.held k
  case ended => exact fun _ => g.ended k
  case shut => intro _ t m; rcases g.shut k t m with ⟨_, e⟩ | e; · exact Or.inl ⟨rfl, e⟩
               · exact Or.inr e
  all_goals first
    | carry g | (intro e; cases e; done) | (intro _ e; cases e; done)

/-- An attempt that was given up: the disks go back to the trash with a fence of their own. -/
theorem abandon_good (g : Good w s r) {id : Nat} (h : r.phase = .trash) :
    Good w { s.call id none with row := some { r with fence := r.fence + 1, trying := false } }
      { r with fence := r.fence + 1, trying := false } := by
  have k : Row.keeps r := Or.inr h
  have get : ∀ {id' c}, (s.call id none).calls id' = some c → s.calls id' = some c := by
    intro id' c m; simp only [State.call] at m; split at m <;> simp_all
  constructor
  case deletes => intro d n p m; exact Nat.le_succ_of_le (g.deletes d n p m)
  case undeletes => intro d n b m; exact Nat.le_succ_of_le (g.undeletes d n b m)
  case passes => intro id' n p l m; exact Nat.le_succ_of_le (g.passes _ _ _ _ (get m))
  case attempts => intro id' n b l m; exact Nat.le_succ_of_le (g.attempts _ _ _ _ (get m))
  case slots => intro d x m; exact Nat.le_succ_of_le (g.slots d x m)
  case acked => intro d n m; exact Nat.le_succ_of_le (g.acked d n m)
  case apart₂ => intro d n p id' b l m m'; exact g.apart₂ _ _ _ _ _ _ m (get m')
  case apart₃ => intro id' n p l d b m; exact g.apart₃ _ _ _ _ _ _ (get m)
  case apart₄ => intro id' n p l id'' b l' m m'; exact g.apart₄ _ _ _ _ _ _ _ (get m) (get m')
  case settled₁ => intro _ d b m; exact absurd (g.undeletes d _ b m) (Nat.not_succ_le_self _)
  case settled₂ => intro _ id b l m; exact absurd (g.attempts id _ b l (get m)) (Nat.not_succ_le_self _)
  case final₁ => exact fun _ => g.final₁ k
  case final₂ => intro _ id' n l m; exact g.final₂ k _ _ _ (get m)
  case aimed₁ => exact fun _ => g.aimed₁ k
  case aimed₂ => intro _ id' n p l m; exact g.aimed₂ k _ _ _ _ (get m)
  case reach => intro _ id' b l m; exact absurd (g.attempts _ _ _ _ (get m)) (Nat.not_succ_le_self _)
  case reachTokens => intro _ id' b l m; exact absurd (g.attempts _ _ _ _ (get m)) (Nat.not_succ_le_self _)
  case before₁ => intro _ id' b l m; exact absurd (g.attempts _ _ _ _ (get m)) (Nat.not_succ_le_self _)
  case before₂ => intro _ d b m; exact absurd (g.undeletes _ _ _ m) (Nat.not_succ_le_self _)
  case answered => exact fun _ => g.answered k
  case untried => intro _ _ d m; exact absurd (g.acked _ _ m) (Nat.not_succ_le_self _)
  case trashed => exact fun _ => g.trashed k
  case kept => exact fun _ => g.kept k
  case forked => intro cp hc x e _; exact g.forked cp hc x e (by simp [h])
  case forkMade => exact fun cp hc _ => g.forkMade cp hc k
  case notAsked => intro a; exact g.notAsked a
  case held => exact fun _ => g.held k
  case ended => exact fun _ => g.ended k
  case shut => exact fun _ => g.shut k
  all_goals first
    | carry g | (intro e; cases e; done) | (intro _ e; cases e; done) | (intro e; simp [h] at e)

end Spec.Sandbox.Lifecycle.Proofs
