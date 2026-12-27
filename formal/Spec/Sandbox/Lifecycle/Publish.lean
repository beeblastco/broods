import Spec.Sandbox.Lifecycle.Inputs

/-! The steps of a call that lists, asks and publishes, and what users send. -/

namespace Spec.Sandbox.Lifecycle.Proofs

variable {w : World} {s : State} {r : Row}

/-- Requests that no guard is about: a write, its disk, the end of a session, or how a disk saves. -/
theorem send_good (g : Good w s r) {more : List Msg}
    (plain : ∀ m ∈ more, (r.phase = .live ∧ ((∃ d, m = .create d) ∨ ∃ d f, m = .put d f)) ∨
      (∃ t ∈ s.tokens, m = .endSession t) ∨ ∃ d b, m = .saves d b) :
    Good w { s with net := s.net ++ more } r := by
  have del : ∀ {d n p}, Msg.delete d n p ∈ s.net ++ more → Msg.delete d n p ∈ s.net := by
    intro d n p m; rcases List.mem_append.1 m with m | m
    · exact m
    · rcases plain _ m with ⟨_, ⟨_, e⟩ | ⟨_, _, e⟩⟩ | ⟨_, _, e⟩ | ⟨_, _, e⟩ <;> cases e
  have und : ∀ {d n b}, Msg.undelete d n b ∈ s.net ++ more → Msg.undelete d n b ∈ s.net := by
    intro d n b m; rcases List.mem_append.1 m with m | m
    · exact m
    · rcases plain _ m with ⟨_, ⟨_, e⟩ | ⟨_, _, e⟩⟩ | ⟨_, _, e⟩ | ⟨_, _, e⟩ <;> cases e
  have old : ∀ {m}, m ∈ s.net → m ∈ s.net ++ more := fun m => List.mem_append_left _ m
  constructor
  case known => intro d x e; rcases g.known d x e with m | ⟨m, m'⟩; · exact Or.inl (old m)
                · exact Or.inr ⟨m, old m'⟩
  case deletes => intro d n p m; exact g.deletes _ _ _ (del m)
  case undeletes => intro d n b m; exact g.undeletes _ _ _ (und m)
  case apart₁ => intro d n p d' b m m'; exact g.apart₁ _ _ _ _ _ (del m) (und m')
  case apart₂ => intro d n p id b l m; exact g.apart₂ _ _ _ _ _ _ (del m)
  case apart₃ => intro id n p l d b m m'; exact g.apart₃ _ _ _ _ _ _ m (und m')
  case trying₁ => intro e d p m; exact g.trying₁ e _ _ (del m)
  case settled₁ => intro e d b m; exact g.settled₁ e _ _ (und m)
  case final₁ => intro k d n m; exact g.final₁ k _ _ (del m)
  case aimed₁ => intro k d n p m; exact g.aimed₁ k _ _ _ (del m)
  case reach => intro e id b l m d n p m'; exact g.reach e _ _ _ m _ _ _ (del m')
  case before₂ => intro e d b m; exact g.before₂ e _ _ (und m)
  case trashed => intro k d x e t; obtain ⟨p, m⟩ := g.trashed k d x e t; exact ⟨p, old m⟩
  case safe => intro e d n p m; exact g.safe e _ _ _ (del m)
  case quiet₁ => intro e d n p m; exact g.quiet₁ e _ _ _ (del m)
  case quiet₃ =>
    intro e d m; rcases List.mem_append.1 m with m | m
    · exact g.quiet₃ e _ m
    · rcases plain _ m with ⟨e', _⟩ | ⟨_, _, e'⟩ | ⟨_, _, e'⟩
      · rw [e] at e'; cases e'
      · cases e'
      · cases e'
  case quiet₅ =>
    intro e d f m; rcases List.mem_append.1 m with m | m
    · exact g.quiet₅ e _ _ m
    · rcases plain _ m with ⟨e', _⟩ | ⟨_, _, e'⟩ | ⟨_, _, e'⟩
      · rw [e] at e'; cases e'
      · cases e'
      · cases e'
  case ending =>
    intro t m; rcases List.mem_append.1 m with m | m
    · exact g.ending _ m
    · rcases plain _ m with ⟨_, ⟨_, e⟩ | ⟨_, _, e⟩⟩ | ⟨t', h, e⟩ | ⟨_, _, e⟩ <;> cases e
      exact h
  all_goals carry g

/-- No fact about the files names the sandbox, what a pass has still to end, or how fast saves are. -/
theorem frame_good (g : Good w s r) (fast : Bool) (machine : Option Machine) (ending : Nat → Option (Option Machine)) :
    Good w { s with fast := fast, machine := machine, ending := ending } r := by
  constructor
  all_goals carry g

/-- A call that ends, or that a crash ends: it does nothing more. -/
theorem forget_good (g : Good w s r) (id : Nat) : Good w (s.call id none) r := by
  have get : ∀ {id' c}, (s.call id none).calls id' = some c → s.calls id' = some c := by
    intro id' c m; simp only [State.call] at m; split at m <;> simp_all
  constructor
  case passes => intro id' n p l m; exact g.passes _ _ _ _ (get m)
  case attempts => intro id' n b l m; exact g.attempts _ _ _ _ (get m)
  case apart₂ => intro d n p id' b l m m'; exact g.apart₂ _ _ _ _ _ _ m (get m')
  case apart₃ => intro id' n p l d b m; exact g.apart₃ _ _ _ _ _ _ (get m)
  case apart₄ => intro id' n p l id'' b l' m m'; exact g.apart₄ _ _ _ _ _ _ _ (get m) (get m')
  case trying₂ => intro e id' p l m; exact g.trying₂ e _ _ _ (get m)
  case settled₂ => intro e id' b l m; exact g.settled₂ e _ _ _ (get m)
  case final₂ => intro k id' n l m; exact g.final₂ k _ _ _ (get m)
  case aimed₂ => intro k id' n p l m; exact g.aimed₂ k _ _ _ _ (get m)
  case reach => intro e id' b l m; exact g.reach e _ _ _ (get m)
  case reachTokens => intro e id' b l m; exact g.reachTokens e _ _ _ (get m)
  case before₁ => intro e id' b l m; exact g.before₁ e _ _ _ (get m)
  case quiet₂ => intro e id' n p l m; exact g.quiet₂ e _ _ _ _ (get m)
  case still => intro e id' p l m; exact g.still e _ _ _ (get m)
  case forkWaits => intro e; have f := g.forkWaits e
                    exact ⟨f.1, f.2.1, fun id' b l m => f.2.2.1 _ _ _ (get m), f.2.2.2⟩
  all_goals carry g

theorem listed_pass_good (g : Good w s r) {id n : Nat} {p : Bool} (c : s.calls id = some (.pass n p none))
    {l : List DiskId} (real : ∀ d ∈ l, s.slots d ≠ none) : Good w (s.call id (some (.pass n p (some l)))) r := by
  have get : ∀ {id' c'}, (s.call id (some (.pass n p (some l)))).calls id' = some c' →
      (c' = .pass n p (some l)) ∨ s.calls id' = some c' := by
    intro id' c' m; simp only [State.call] at m; split at m <;> simp_all
  constructor
  case passes => intro id' n p l m; rcases get m with e | m; · cases e; exact g.passes _ _ _ _ c
                 · exact g.passes _ _ _ _ m
  case attempts => intro id' n b l m; rcases get m with e | m; · cases e
                   · exact g.attempts _ _ _ _ m
  case apart₂ => intro d n p id' b l m m'; rcases get m' with e | m'; · cases e
                 · exact g.apart₂ _ _ _ _ _ _ m m'
  case apart₃ => intro id' n p l d b m; rcases get m with e | m; · cases e; exact g.apart₃ _ _ _ _ _ _ c
                 · exact g.apart₃ _ _ _ _ _ _ m
  case apart₄ =>
    intro id' n p l id'' b l' m m'
    rcases get m' with e | m'; · cases e
    rcases get m with e | m; · cases e; exact g.apart₄ _ _ _ _ _ _ _ c m'
    exact g.apart₄ _ _ _ _ _ _ _ m m'
  case trying₂ => intro e id' p l m; rcases get m with e' | m; · cases e'; exact g.trying₂ e _ _ _ c
                  · exact g.trying₂ e _ _ _ m
  case settled₂ => intro e id' b l m; rcases get m with e' | m; · cases e'
                   · exact g.settled₂ e _ _ _ m
  case final₂ => intro k id' n l m; rcases get m with e | m; · cases e; exact g.final₂ k _ _ _ c
                 · exact g.final₂ k _ _ _ m
  case aimed₂ => intro k id' n p l m; rcases get m with e | m; · cases e; exact real
                 · exact g.aimed₂ k _ _ _ _ m
  case reach => intro e id' b l m; rcases get m with e' | m; · cases e'
                · exact g.reach e _ _ _ m
  case reachTokens => intro e id' b l m; rcases get m with e' | m; · cases e'
                      · exact g.reachTokens e _ _ _ m
  case before₁ => intro e id' b l m; rcases get m with e' | m; · cases e'
                  · exact g.before₁ e _ _ _ m
  case still => intro e id' p l m; rcases get m with e' | m; · cases e'; exact g.still e _ _ _ c
                · exact g.still e _ _ _ m
  case quiet₂ => intro e id' n p l m; rcases get m with e' | m; · cases e'; exact g.quiet₂ e _ _ _ _ c
                 · exact g.quiet₂ e _ _ _ _ m
  case forkWaits => intro e; exact absurd c (g.quiet₂ e _ _ _ _)
  all_goals carry g

/-- The deletes of a pass whose row still is as it was when it was scheduled. -/
theorem claim_good (g : Good w s r) {id n : Nat} {p : Bool} {l : List DiskId}
    (c : s.calls id = some (.pass n p (some l))) (mine : r.fence = n) :
    Good w { s with net := s.net ++ l.map (.delete · n p) } r := by
  have cases_ : ∀ {m}, m ∈ s.net ++ l.map (.delete · n p) → m ∈ s.net ∨ ∃ d ∈ l, m = .delete d n p := by
    intro m h; rcases List.mem_append.1 h with h | h
    · exact Or.inl h
    · obtain ⟨d, hd, e⟩ := List.mem_map.1 h; exact Or.inr ⟨d, hd, e.symm⟩
  have old : ∀ {m}, m ∈ s.net → m ∈ s.net ++ l.map (.delete · n p) := fun m => List.mem_append_left _ m
  have settled : r.trying = false := by
    cases t : r.trying with
    | false => rfl
    | true => exact absurd c (mine ▸ g.trying₂ t id p _)
  have und : ∀ {d m b}, Msg.undelete d m b ∈ s.net ++ l.map (.delete · n p) → Msg.undelete d m b ∈ s.net := by
    intro d m b h; rcases cases_ h with h | ⟨_, _, e⟩
    · exact h
    · cases e
  have notLive : r.phase ≠ .live := fun e => g.still e id p _ (mine ▸ c)
  constructor
  case known => intro d x e; rcases g.known d x e with m | ⟨m, m'⟩; · exact Or.inl (old m)
                · exact Or.inr ⟨m, old m'⟩
  case deletes => intro d m p' h; rcases cases_ h with h | ⟨_, _, e⟩; · exact g.deletes _ _ _ h
                  · cases e; exact Nat.le_of_eq mine.symm
  case undeletes => intro d m b h; exact g.undeletes _ _ _ (und h)
  case apart₁ => intro d m p' d' b h h'; rcases cases_ h with h | ⟨_, _, e⟩; · exact g.apart₁ _ _ _ _ _ h (und h')
                 · cases e; exact g.apart₃ _ _ _ _ _ _ c (und h')
  case apart₂ => intro d m p' id' b l' h; rcases cases_ h with h | ⟨_, _, e⟩; · exact g.apart₂ _ _ _ _ _ _ h
                 · cases e; exact g.apart₄ _ _ _ _ _ _ _ c
  case apart₃ => intro id' m p' l' d b h h'; exact g.apart₃ _ _ _ _ _ _ h (und h')
  case trying₁ => intro e; rw [settled] at e; cases e
  case settled₁ => intro e d b h; exact g.settled₁ e _ _ (und h)
  case final₁ => intro k d m h; rcases cases_ h with h | ⟨_, _, e⟩; · exact g.final₁ k _ _ h
                 · cases e; exact g.final₂ k _ _ _ c
  case aimed₁ => intro k d m p' h; rcases cases_ h with h | ⟨_, hd, e⟩; · exact g.aimed₁ k _ _ _ h
                 · cases e; exact g.aimed₂ k _ _ _ _ c _ hd
  case reach => intro e id' b l' h; exact absurd h (g.settled₂ settled _ _ _)
  case before₂ => intro e d b h; exact g.before₂ e _ _ (und h)
  case trashed => intro k d x e t; obtain ⟨p', m⟩ := g.trashed k d x e t; exact ⟨p', old m⟩
  case safe => exact fun e => absurd e notLive
  case quiet₁ => intro e; exact absurd c (g.quiet₂ e _ _ _ _)
  case quiet₃ => intro e; exact absurd c (g.quiet₂ e _ _ _ _)
  case quiet₅ => intro e; exact absurd c (g.quiet₂ e _ _ _ _)
  case ending => intro t h; rcases cases_ h with h | ⟨_, _, e⟩; · exact g.ending _ h
                 · cases e
  all_goals carry g

theorem listed_attempt_good (g : Good w s r) {id n b : Nat} (c : s.calls id = some (.attempt n b none)) :
    Good w { s.call id (some (.attempt n b (some (there s true true)))) with
      net := s.net ++ (there s true true).map (.undelete · n b) } r := by
  have full : ∀ {d}, s.slots d ≠ none → d ∈ there s true true := by
    intro d h; cases e : s.slots d with
    | none => exact absurd e h
    | some x => exact mem_there.2 ⟨mem_known.2 (g.known d x e), x, e, by simp⟩
  have get : ∀ {id' c'}, (s.call id (some (.attempt n b (some (there s true true))))).calls id' = some c' →
      (c' = .attempt n b (some (there s true true))) ∨ s.calls id' = some c' := by
    intro id' c' m; simp only [State.call] at m; split at m <;> simp_all
  have cases_ : ∀ {m}, m ∈ s.net ++ (there s true true).map (.undelete · n b) →
      m ∈ s.net ∨ ∃ d, m = .undelete d n b := by
    intro m h; rcases List.mem_append.1 h with h | h
    · exact Or.inl h
    · obtain ⟨d, _, e⟩ := List.mem_map.1 h; exact Or.inr ⟨d, e.symm⟩
  have old : ∀ {m}, m ∈ s.net → m ∈ s.net ++ (there s true true).map (.undelete · n b) :=
    fun m => List.mem_append_left _ m
  have del : ∀ {d m p}, Msg.delete d m p ∈ s.net ++ (there s true true).map (.undelete · n b) →
      Msg.delete d m p ∈ s.net := by
    intro d m p h; rcases cases_ h with h | ⟨_, e⟩
    · exact h
    · cases e
  constructor
  case known => intro d x e; rcases g.known d x e with m | ⟨m, m'⟩; · exact Or.inl (old m)
                · exact Or.inr ⟨m, old m'⟩
  case deletes => intro d m p h; exact g.deletes _ _ _ (del h)
  case undeletes => intro d m b' h; rcases cases_ h with h | ⟨_, e⟩; · exact g.undeletes _ _ _ h
                    · cases e; exact g.attempts _ _ _ _ c
  case passes => intro id' m p l h; rcases get h with e | h; · cases e
                 · exact g.passes _ _ _ _ h
  case attempts => intro id' m b' l h; rcases get h with e | h; · cases e; exact g.attempts _ _ _ _ c
                   · exact g.attempts _ _ _ _ h
  case apart₁ => intro d m p d' b' h h'; rcases cases_ h' with h' | ⟨_, e⟩; · exact g.apart₁ _ _ _ _ _ (del h) h'
                 · cases e; exact g.apart₂ _ _ _ _ _ _ (del h) c
  case apart₂ => intro d m p id' b' l h h'; rcases get h' with e | h'; · cases e; exact g.apart₂ _ _ _ _ _ _ (del h) c
                 · exact g.apart₂ _ _ _ _ _ _ (del h) h'
  case apart₃ =>
    intro id' m p l d b' h h'
    rcases get h with e | h; · cases e
    rcases cases_ h' with h' | ⟨_, e⟩; · exact g.apart₃ _ _ _ _ _ _ h h'
    cases e; exact g.apart₄ _ _ _ _ _ _ _ h c
  case apart₄ =>
    intro id' m p l id'' b' l' h h'
    rcases get h with e | h; · cases e
    rcases get h' with e | h'; · cases e; exact g.apart₄ _ _ _ _ _ _ _ h c
    exact g.apart₄ _ _ _ _ _ _ _ h h'
  case trying₁ => intro e d p h; exact g.trying₁ e _ _ (del h)
  case trying₂ => intro e id' p l h; rcases get h with e' | h; · cases e'
                  · exact g.trying₂ e _ _ _ h
  case settled₁ => intro e d b' h; rcases cases_ h with h | ⟨_, e'⟩; · exact g.settled₁ e _ _ h
                   · cases e'; exact g.settled₂ e _ _ _ c
  case settled₂ => intro e id' b' l h; rcases get h with e' | h; · cases e'; exact g.settled₂ e _ _ _ c
                   · exact g.settled₂ e _ _ _ h
  case final₁ => intro k d m h; exact g.final₁ k _ _ (del h)
  case final₂ => intro k id' m l h; rcases get h with e | h; · cases e
                 · exact g.final₂ k _ _ _ h
  case aimed₁ => intro k d m p h; exact g.aimed₁ k _ _ _ (del h)
  case aimed₂ => intro k id' m p l h; rcases get h with e | h; · cases e
                 · exact g.aimed₂ k _ _ _ _ h
  case reach =>
    intro e id' b' l h d m p h'
    rcases get h with e' | h
    · cases e'; exact full (g.aimed₁ (Or.inr e) _ _ _ (del h'))
    · exact g.reach e _ _ _ h _ _ _ (del h')
  case reachTokens =>
    intro e id' b' l h t ht
    rcases get h with e' | h
    · cases e'; exact full (g.held (Or.inr e) _ (g.marks _ ht))
    · exact g.reachTokens e _ _ _ h _ ht
  case before₁ => intro e id' b' l h; rcases get h with e' | h; · cases e'; exact g.before₁ e _ _ _ c
                  · exact g.before₁ e _ _ _ h
  case before₂ => intro e d b' h; rcases cases_ h with h | ⟨_, e'⟩; · exact g.before₂ e _ _ h
                  · cases e'; exact g.before₁ e _ _ _ c
  case trashed => intro k d x e t; obtain ⟨p, m⟩ := g.trashed k d x e t; exact ⟨p, old m⟩
  case safe => intro e d m p h; exact g.safe e _ _ _ (del h)
  case quiet₁ => intro e d m p h; exact g.quiet₁ e _ _ _ (del h)
  case still => intro e id' p l h; rcases get h with e' | h; · cases e'
                · exact g.still e _ _ _ h
  case quiet₂ => intro e id' m p l h; rcases get h with e' | h; · cases e'
                 · exact g.quiet₂ e _ _ _ _ h
  case quiet₃ => intro e d h; rcases cases_ h with h | ⟨_, e'⟩; · exact g.quiet₃ e _ h
                 · cases e'
  case quiet₅ => intro e d f h; rcases cases_ h with h | ⟨_, e'⟩; · exact g.quiet₅ e _ _ h
                 · cases e'
  case ending => intro t h; rcases cases_ h with h | ⟨_, e⟩; · exact g.ending _ h
                 · cases e
  case forkWaits =>
    intro e; have f := g.forkWaits e
    have : n = 0 := Nat.le_zero.1 (f.1 ▸ g.attempts _ _ _ _ c)
    subst this
    obtain ⟨_, e', _⟩ := f.2.2.1 _ _ _ c
    cases e'
  all_goals carry g

/-- An attempt whose disks all answered goes live. -/
theorem publish_good (g : Good w s r) {id n b : Nat} {l : List DiskId} (c : s.calls id = some (.attempt n b (some l)))
    (mine : r.fence = n) (h : r.phase = .trash ∨ r.phase = .creating) (all : ∀ d ∈ l, (d, n) ∈ s.acks) :
    Good w { s.call id none with row := some { r with phase := .live } } { r with phase := .live } := by
  subst mine
  have trying : r.trying = true := by
    cases t : r.trying with
    | true => rfl
    | false => exact absurd c (g.settled₂ t _ _ _)
  have f := forget_good g id
  have live : Row.keeps { r with phase := .live } := Or.inl rfl
  -- What a trashed row knows, a fork that is made knows too.
  have both : ∀ {P : Prop}, (Row.keeps r → P) → (r.phase = .creating → P) → P := by
    intro P a b'; rcases h with h | h
    · exact a (Or.inr h)
    · exact b' h
  constructor
  case final₁ => intro _ d m x; exact both (fun k => g.final₁ k d m x) (fun e => g.quiet₁ e _ _ _ x)
  case final₂ => intro _ id' m l' x; exact both (fun k => f.final₂ k _ _ _ x) (fun e => f.quiet₂ e _ _ _ _ x)
  case aimed₁ => intro _ d m p x; exact both (fun k => g.aimed₁ k d m p x) (fun e => absurd x (g.quiet₁ e _ _ _))
  case aimed₂ => intro _ id' m p l' x; exact both (fun k => f.aimed₂ k _ _ _ _ x) (fun e => absurd x (f.quiet₂ e _ _ _ _))
  case answered =>
    intro _ d m x
    refine both (fun k => g.answered k d m x) (fun e => ?_)
    have w' := g.forkWaits e
    have : m = 0 := Nat.le_zero.1 (w'.1 ▸ g.acked _ _ x)
    subst this
    cases e' : s.slots d with
    | none => exact absurd e' (w'.2.2.2 d x)
    | some y => exact ⟨y, e', Nat.zero_le _⟩
  case trashed => 
    intro _ d x e t
    exact both (fun k => g.trashed k d x e t) (fun k => by rw [g.quiet₆ k d x e] at t; cases t)
  case safe =>
    intro _ d m p x
    rcases h with h | h
    · obtain ⟨y, e, up⟩ := g.answered (Or.inr h) d _ (all d (g.reach h _ _ _ c _ _ _ x))
      have low := g.deletes _ _ _ x
      have ne : m ≠ r.fence := fun e' => g.trying₁ trying d p (e' ▸ x)
      exact ⟨y, e, by omega⟩
    · exact absurd x (g.quiet₁ h _ _ _)
  case kept => intro _ d f' x; exact both (fun k => g.kept k d f' x) (fun e => absurd x (by simp [State.call, (g.quiet₄ e).1]))
  case forked => intro cp hc x e _; exact g.forked cp hc x e (by rcases h with h | h <;> simp [h])
  case forkMade =>
    intro cp hc _
    refine both (fun k => g.forkMade cp hc k) (fun e => ?_)
    have w' := g.forkWaits e
    rw [w'.1] at c all
    obtain ⟨_, e', m⟩ := w'.2.2.1 _ _ _ c
    cases e'
    exact w'.2.2.2 0 (all 0 m)
  case still => intro _ id' p l' x; exact f.trying₂ trying _ _ _ x
  case notAsked => intro a; have := g.notAsked a; rcases h with h | h <;> simp [h] at this
  case held => intro _ t x; exact both (fun k => g.held k t x) (fun e => absurd x (by simp [State.call, (g.quiet₄ e).2.2.1]))
  case ended => 
    intro _ t x; exact both (fun k => g.ended k t x) (fun e => absurd x (by simp [State.call, (g.quiet₄ e).2.2.2]))
  case shut =>
    intro _ t x
    rcases h with h | h
    · rcases g.shut (Or.inr h) t x with ⟨_, m⟩ | e
      · obtain ⟨y, e, up⟩ := g.answeredTokens h trying _ (all _ (g.reachTokens h _ _ _ c t m))
        exact Or.inr ⟨y, e, Or.inl (Nat.lt_of_lt_of_le (stamp_lt m) up)⟩
      · exact Or.inr e
    · exact absurd x (by simp [State.call, (g.quiet₄ h).2.1])
  all_goals first
    | carry f | (intro e; cases e; done)

/-- The file server empties its trash, once no row can bring the disk back. -/
theorem serverExpire_good (g : Good w s r) (h : r.phase = .purging) (d : DiskId) : Good w (s.set d none) r := by
  have dead := not_keeps_purging h
  constructor
  case known => intro d' x; have := g.known d' x; simp only [State.set]; split <;> grind
  case slots => intro d' x; have := g.slots d' x; simp only [State.set]; split <;> grind
  case quiet₆ => intro e; simp [h] at e
  case forkWaits => intro e; simp [h] at e
  case forked => intro cp hc x _ n; exact absurd h n
  all_goals first
    | exact g.deletes | exact g.undeletes | exact g.passes | exact g.attempts | exact g.acked
    | exact g.apart₁ | exact g.apart₂ | exact g.apart₃ | exact g.apart₄ | exact g.trying₁ | exact g.trying₂
    | exact g.settled₁ | exact g.settled₂ | exact g.notAsked | exact g.marks | exact g.ending | exact g.still
    | exact g.untried
    | exact fun k => absurd k dead | exact fun k => absurd (Or.inr k) dead | exact fun k => absurd (Or.inl k) dead
    | exact fun _ _ k => absurd k dead | (intro e; simp [h] at e; done)

theorem mint_good (g : Good w s r) (h : r.phase = .live) {t : Token} (there_ : s.slots t.disk ≠ none) :
    Good w { s with tokens := t :: s.tokens } r := by
  constructor
  case quiet₄ => intro e; simp [h] at e
  case held => intro k t' m; rcases List.mem_cons.1 m with e | m; · exact e ▸ there_
               · exact g.held k _ m
  case marks => intro t' m; exact List.mem_cons_of_mem _ (g.marks _ m)
  case ending => intro t' m; exact List.mem_cons_of_mem _ (g.ending _ m)
  all_goals carry g

theorem mark_good (g : Good w s r) {t : Token} (h : t ∈ s.endedAcks) :
    Good w { s with revoked := t :: s.revoked } r := by
  constructor
  case quiet₄ => intro e; rw [(g.quiet₄ e).2.2.2] at h; cases h
  case shut => intro k t' m; rcases List.mem_cons.1 m with e | m
               · subst e; obtain ⟨x, e, m⟩ := g.ended k _ h; exact Or.inr ⟨x, e, Or.inr m⟩
               · exact g.shut k _ m
  all_goals carry g

end Spec.Sandbox.Lifecycle.Proofs
