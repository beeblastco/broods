import Spec.Sandbox.Lifecycle.Proofs

/-! Each request that arrives, the first time or again, keeps what is true. -/

namespace Spec.Sandbox.Lifecycle.Proofs

attribute [grind] Row.keeps

/-- Every fact that a step does not touch. -/
macro "carry" g:ident : tactic => `(tactic| first
  | exact ($g).known | exact ($g).deletes | exact ($g).undeletes | exact ($g).passes | exact ($g).attempts
  | exact ($g).slots | exact ($g).acked | exact ($g).apart₁ | exact ($g).apart₂ | exact ($g).apart₃
  | exact ($g).apart₄ | exact ($g).trying₁ | exact ($g).trying₂ | exact ($g).settled₁ | exact ($g).settled₂
  | exact ($g).final₁ | exact ($g).final₂ | exact ($g).aimed₁ | exact ($g).aimed₂ | exact ($g).reach
  | exact ($g).reachTokens | exact ($g).before₁ | exact ($g).before₂ | exact ($g).answered
  | exact ($g).answeredTokens | exact ($g).untried | exact ($g).trashed | exact ($g).safe | exact ($g).kept
  | exact ($g).quiet₁ | exact ($g).quiet₂ | exact ($g).quiet₃ | exact ($g).quiet₄ | exact ($g).quiet₅ | exact ($g).quiet₆ | exact ($g).still
  | exact ($g).forked | exact ($g).forkMade | exact ($g).forkWaits | exact ($g).notAsked | exact ($g).held
  | exact ($g).marks | exact ($g).ended | exact ($g).ending | exact ($g).shut)

variable {w : World} {s : State} {r : Row}

theorem set_same {d : DiskId} {x : Option Slot} : (s.set d x).slots d = x := if_pos rfl

/-- A disk that only gains: files, a higher fence, a later first token, ended sessions. -/
theorem touch (g : Good w s r) {d : DiskId} {slot slot' : Slot} (e : s.slots d = some slot)
    (up : slot.fence ≤ slot'.fence) (cap : slot'.fence ≤ r.fence) (files : ∀ f ∈ slot.files, f ∈ slot'.files)
    (from_ : slot.from_ ≤ slot'.from_) (ended : ∀ t ∈ slot.ended, t ∈ slot'.ended)
    (why : Row.keeps r → slot'.trashed = true → ∃ p, Msg.delete d slot'.fence p ∈ s.net)
    (calm : r.phase = .creating → slot'.trashed = false) :
    Good w (s.set d (some slot')) r := by
  constructor
  case known => intro d' x; have := g.known d' x; have := g.known d slot e; simp only [State.set]; split <;> grind
  case slots => intro d' x; have := g.slots d' x; simp only [State.set]; split <;> grind
  case aimed₁ => intro k d' n p h; have := g.aimed₁ k d' n p h; simp only [State.set]; split <;> grind
  case aimed₂ => intro k id n p l h d' m; have := g.aimed₂ k id n p l h d' m; simp only [State.set]; split <;> grind
  case answered => intro k d' n h; have := g.answered k d' n h; simp only [State.set]; split <;> grind
  case answeredTokens =>
    intro k t d' h; have := g.answeredTokens k t d' h; simp only [State.set]; split <;> grind
  case trashed => intro k d' x; have := g.trashed k d' x; simp only [State.set]; split <;> grind
  case safe => intro k d' n p h; have := g.safe k d' n p h; simp only [State.set]; split <;> grind
  case kept => intro k d' f h; have := g.kept k d' f h; simp only [State.set]; split <;> grind
  case forked => intro cp hc x; have := g.forked cp hc; simp only [State.set]; split <;> grind
  case forkMade => intro cp hc k; have := g.forkMade cp hc k; simp only [State.set]; split <;> grind
  case forkWaits =>
    intro k; refine ⟨(g.forkWaits k).1, (g.forkWaits k).2.1, (g.forkWaits k).2.2.1, ?_⟩
    intro d' h; have := (g.forkWaits k).2.2.2 d' h; simp only [State.set]; split <;> grind
  case held => intro k t h; have := g.held k t h; simp only [State.set]; split <;> grind
  case quiet₆ => intro k d' x; have := g.quiet₆ k d' x; simp only [State.set]; split <;> grind
  case ended => intro k t h; have := g.ended k t h; simp only [State.set]; split <;> grind
  case shut => intro k t h; have := g.shut k t h; simp only [State.set]; split <;> grind
  all_goals carry g

theorem delete_good (g : Good w s r) {d n p} (hm : Msg.delete d n p ∈ s.net) :
    Good w (arrive {} w s (.delete d n p)).1 r := by
  simp only [arrive]
  split
  · exact g
  · rename_i slot e
    split
    · exact g
    · rename_i low
      have low : slot.fence ≤ n := by simpa using low
      split
      · rename_i hp; subst hp
        have dead : ¬ Row.keeps r := fun k => g.final₁ k d n hm
        have nc : r.phase ≠ .creating := fun k => g.quiet₁ k _ _ _ hm
        constructor
        case known => intro d' slot'; have := g.known d' slot'; simp only [State.set]; split <;> grind
        case slots => intro d' slot'; have := g.slots d' slot'; simp only [State.set]; split <;> grind
        case forked => intro cp hc slot'; have := g.forked cp hc slot'; simp only [State.set]; split <;> grind
        all_goals first
          | exact g.deletes | exact g.undeletes | exact g.passes | exact g.attempts | exact g.acked
          | exact g.apart₁ | exact g.apart₂ | exact g.apart₃ | exact g.apart₄ | exact g.trying₁ | exact g.trying₂
          | exact g.settled₁ | exact g.settled₂ | exact g.still | exact g.notAsked | exact g.marks | exact g.ending
          | exact fun k => absurd k dead | exact fun k => absurd (Or.inr k) dead | exact fun k => absurd (Or.inl k) dead
          | exact fun k => absurd k nc | exact fun _ _ k => absurd k dead
      · have cap := g.deletes _ _ _ hm
        have e' : max n slot.fence = n := Nat.max_eq_left low
        refine touch g e (by simp only [e']; exact low) (by simp only [e']; exact cap) (fun _ h => h)
          (Nat.le_refl _) (fun _ h => h) (fun _ _ => ⟨p, by simpa only [e'] using hm⟩)
          (fun k => absurd hm (g.quiet₁ k _ _ _))

theorem undelete_good (g : Good w s r) {d n b} (hm : Msg.undelete d n b ∈ s.net) :
    Good w (arrive {} w s (.undelete d n b)).1 r := by
  simp only [arrive]
  split
  · exact g
  · rename_i slot e
    split
    · exact g
    · rename_i low
      have low : slot.fence ≤ n := by simpa using low
      have cap := g.undeletes _ _ _ hm
      have e' : max n slot.fence = n := Nat.max_eq_left low
      have t := touch g e (slot' := { slot with trashed := false, fence := max n slot.fence, from_ := max b slot.from_ })
        (by simp only [e']; exact low) (by simp only [e']; exact cap) (fun _ h => h)
        (Nat.le_max_right _ _) (fun _ h => h) (fun _ h => by cases h) (fun _ => rfl)
      constructor
      case acked =>
        intro d' m h
        rcases List.mem_cons.1 h with h | h
        · cases h; exact cap
        · exact t.acked d' m h
      case answered =>
        intro k d' m h
        rcases List.mem_cons.1 h with h | h
        · cases h; exact ⟨_, set_same, Nat.le_max_left _ _⟩
        · exact t.answered k d' m h
      case answeredTokens =>
        intro k y d' h
        rcases List.mem_cons.1 h with h | h
        · cases h; have := g.before₂ k d b hm
          exact ⟨_, set_same, by simp only [this]; exact Nat.le_max_left _ _⟩
        · exact t.answeredTokens k y d' h
      case untried =>
        intro k y d' h
        rcases List.mem_cons.1 h with h | h
        · cases h; exact g.settled₁ y d b hm
        · exact t.untried k y d' h
      case forkWaits =>
        intro k; have f := t.forkWaits k
        refine ⟨f.1, f.2.1, f.2.2.1, ?_⟩
        intro d' h
        rcases List.mem_cons.1 h with h | h
        · cases h; simp [State.set]
        · exact f.2.2.2 d' h
      all_goals carry t

/-- A disk that is made: by the first write of a live workspace, or by a fork's branch. -/
theorem make (g : Good w s r) {d : DiskId} {files : List File} (e : s.slots d = none)
    (sent : Msg.create d ∈ s.net ∨ (d = 0 ∧ Msg.branch ∈ s.net))
    (fork : ∀ cp, w.checkpoint = some cp → d = 0 → r.phase ≠ .purging → ∀ f ∈ cp, f ∈ files) :
    Good w (s.set d (some { files := files })) r := by
  constructor
  case known => intro d' x; have := g.known d' x; simp only [State.set]; split <;> grind
  case slots => intro d' x; have := g.slots d' x; simp only [State.set]; split <;> grind
  case aimed₁ => intro k d' n p h; have := g.aimed₁ k d' n p h; simp only [State.set]; split <;> grind
  case aimed₂ => intro k id n p l h d' m; have := g.aimed₂ k id n p l h d' m; simp only [State.set]; split <;> grind
  case answered => intro k d' n h; have := g.answered k d' n h; simp only [State.set]; split <;> grind
  case answeredTokens =>
    intro k t d' h; have := g.answeredTokens k t d' h; simp only [State.set]; split <;> grind
  case trashed => intro k d' x; have := g.trashed k d' x; simp only [State.set]; split <;> grind
  case safe => intro k d' n p h; have := g.safe k d' n p h; simp only [State.set]; split <;> grind
  case kept => intro k d' f h; have := g.kept k d' f h; simp only [State.set]; split <;> grind
  case forked => intro cp hc x; have := g.forked cp hc; simp only [State.set]; split <;> grind
  case forkMade => intro cp hc k; have := g.forkMade cp hc k; simp only [State.set]; split <;> grind
  case forkWaits =>
    intro k; refine ⟨(g.forkWaits k).1, (g.forkWaits k).2.1, (g.forkWaits k).2.2.1, ?_⟩
    intro d' h; have := (g.forkWaits k).2.2.2 d' h; simp only [State.set]; split <;> grind
  case held => intro k t h; have := g.held k t h; simp only [State.set]; split <;> grind
  case quiet₆ => intro k d' x; have := g.quiet₆ k d' x; simp only [State.set]; split <;> grind
  case ended => intro k t h; have := g.ended k t h; simp only [State.set]; split <;> grind
  case shut => intro k t h; have := g.shut k t h; simp only [State.set]; split <;> grind
  all_goals carry g

theorem create_good (g : Good w s r) {d} (hm : Msg.create d ∈ s.net) :
    Good w (arrive {} w s (.create d)).1 r := by
  simp only [arrive]
  split
  · rename_i e
    refine make g e (Or.inl hm) ?_
    intro cp hc hd hp
    subst hd
    cases ph : r.phase with
    | live => exact absurd e (g.forkMade cp hc (Or.inl ph))
    | trash => exact absurd e (g.forkMade cp hc (Or.inr ph))
    | creating => exact absurd hm (g.quiet₃ ph 0)
    | purging => exact absurd ph hp
  · exact g

theorem branch_good (g : Good w s r) (hm : Msg.branch ∈ s.net) : Good w (arrive {} w s .branch).1 r := by
  simp only [arrive]
  split
  · rename_i files e hc
    have t := make g (files := files) e (Or.inr ⟨rfl, hm⟩) (by intro cp hc' _ _; rw [hc] at hc'; cases hc'; exact fun _ h => h)
    have dead : ¬ Row.keeps r := fun k => g.forkMade files hc k e
    constructor
    case acked =>
      intro d' m h
      rcases List.mem_cons.1 h with h | h
      · cases h; exact Nat.zero_le _
      · exact t.acked d' m h
    case forkWaits =>
      intro k; have f := t.forkWaits k
      refine ⟨f.1, f.2.1, f.2.2.1, ?_⟩
      intro d' h
      rcases List.mem_cons.1 h with h | h
      · cases h; simp [State.set]
      · exact f.2.2.2 d' h
    all_goals first
      | carry t | exact fun k => absurd k dead | exact fun k => absurd (Or.inr k) dead
  · exact g

theorem put_good (g : Good w s r) (hr : s.row = some r) {d f} (hm : Msg.put d f ∈ s.net) :
    Good w (arrive {} w s (.put d f)).1 r := by
  simp only [arrive]
  split
  · rename_i slot e
    split
    · exact g
    · rename_i up
      have t := touch g e (slot' := { slot with files := f :: slot.files }) (Nat.le_refl _) (g.slots _ slot e)
        (fun _ h => List.mem_cons_of_mem _ h) (Nat.le_refl _) (fun _ h => h) (fun k h => absurd h up) (fun k => g.quiet₆ k _ slot e)
      split
      · constructor
        case kept =>
          intro k d' f' h
          rcases List.mem_cons.1 h with h | h
          · cases h; exact ⟨_, set_same, List.mem_cons_self ..⟩
          · exact t.kept k d' f' h
        case quiet₄ => intro k; exact absurd hm (g.quiet₅ k d f)
        all_goals carry t
      · exact t
  · exact g

theorem endSession_good (g : Good w s r) {t : Token} (hm : Msg.endSession t ∈ s.net) :
    Good w (arrive {} w s (.endSession t)).1 r := by
  simp only [arrive]
  split
  · rename_i slot e
    split
    · exact g
    · have u := touch g e (slot' := { slot with ended := t.sub :: slot.ended }) (Nat.le_refl _) (g.slots _ slot e)
        (fun _ h => h) (Nat.le_refl _) (fun _ h => List.mem_cons_of_mem _ h) (fun k h => g.trashed k _ slot e h)
        (fun k => g.quiet₆ k _ slot e)
      constructor
      case ended =>
        intro k t' h
        rcases List.mem_cons.1 h with h | h
        · cases h; exact ⟨_, set_same, List.mem_cons_self ..⟩
        · exact u.ended k t' h
      case quiet₄ => intro k; have m := g.ending _ hm; rw [(g.quiet₄ k).2.2.1] at m; cases m
      all_goals carry u
  · exact g

theorem saves_good (g : Good w s r) (d : DiskId) (early : Bool) : Good w (arrive {} w s (.saves d early)).1 r := by
  simp only [arrive]
  split
  · rename_i slot e
    split
    · exact g
    · rename_i live
      exact touch g e (Nat.le_refl _) (g.slots d slot e) (fun _ h => h) (Nat.le_refl _) (fun _ h => h)
        (fun _ h => absurd h live) (fun _ => by simpa using live)
  · exact g

end Spec.Sandbox.Lifecycle.Proofs
