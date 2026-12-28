import Spec.Sandbox.Lifecycle.Model

/-! What stays true between the row, the requests on their way and the disks, one input at a time. -/

namespace Spec.Sandbox.Lifecycle.Proofs

/-- The row still has files a user may see: it is live, or a restore can make it live. -/
def Row.keeps (r : Row) : Prop := r.phase = .live ∨ r.phase = .trash

structure Good (w : World) (s : State) (r : Row) : Prop where
  known : ∀ d slot, s.slots d = some slot → .create d ∈ s.net ∨ (d = 0 ∧ .branch ∈ s.net)
  deletes : ∀ d n p, Msg.delete d n p ∈ s.net → n ≤ r.fence
  undeletes : ∀ d n b, Msg.undelete d n b ∈ s.net → n ≤ r.fence
  passes : ∀ id n p l, s.calls id = some (.pass n p l) → n ≤ r.fence
  attempts : ∀ id n b l, s.calls id = some (.attempt n b l) → n ≤ r.fence
  slots : ∀ d slot, s.slots d = some slot → slot.fence ≤ r.fence
  acked : ∀ d n, (d, n) ∈ s.acks → n ≤ r.fence
  /-- No fence is both a delete's and a restore's. -/
  apart₁ : ∀ d n p d' b, Msg.delete d n p ∈ s.net → Msg.undelete d' n b ∉ s.net
  apart₂ : ∀ d n p id b l, Msg.delete d n p ∈ s.net → s.calls id ≠ some (.attempt n b l)
  apart₃ : ∀ id n p l d b, s.calls id = some (.pass n p l) → Msg.undelete d n b ∉ s.net
  apart₄ : ∀ id n p l id' b l', s.calls id = some (.pass n p l) → s.calls id' ≠ some (.attempt n b l')
  trying₁ : r.trying = true → ∀ d p, Msg.delete d r.fence p ∉ s.net
  trying₂ : r.trying = true → ∀ id p l, s.calls id ≠ some (.pass r.fence p l)
  settled₁ : r.trying = false → ∀ d b, Msg.undelete d r.fence b ∉ s.net
  settled₂ : r.trying = false → ∀ id b l, s.calls id ≠ some (.attempt r.fence b l)
  final₁ : Row.keeps r → ∀ d n, Msg.delete d n true ∉ s.net
  final₂ : Row.keeps r → ∀ id n l, s.calls id ≠ some (.pass n true l)
  aimed₁ : Row.keeps r → ∀ d n p, Msg.delete d n p ∈ s.net → s.slots d ≠ none
  aimed₂ : Row.keeps r → ∀ id n p l, s.calls id = some (.pass n p (some l)) → ∀ d ∈ l, s.slots d ≠ none
  /-- Every disk an older delete may still reach is in the restore's list. -/
  reach : r.phase = .trash → ∀ id b l, s.calls id = some (.attempt r.fence b (some l)) →
    ∀ d n p, Msg.delete d n p ∈ s.net → d ∈ l
  reachTokens : r.phase = .trash → ∀ id b l, s.calls id = some (.attempt r.fence b (some l)) →
    ∀ t ∈ s.marked, t.disk ∈ l
  before₁ : r.phase = .trash → ∀ id b l, s.calls id = some (.attempt r.fence b l) → b = endsAll {} r.deletedAt s.marked
  before₂ : r.phase = .trash → ∀ d b, Msg.undelete d r.fence b ∈ s.net → b = endsAll {} r.deletedAt s.marked
  answered : Row.keeps r → ∀ d n, (d, n) ∈ s.acks → ∃ slot, s.slots d = some slot ∧ n ≤ slot.fence
  answeredTokens : r.phase = .trash → r.trying = true → ∀ d, (d, r.fence) ∈ s.acks →
    ∃ slot, s.slots d = some slot ∧ endsAll {} r.deletedAt s.marked ≤ slot.from_
  untried : r.phase = .trash → r.trying = false → ∀ d, (d, r.fence) ∉ s.acks
  /-- A disk is in the trash by a delete that was sent. -/
  trashed : Row.keeps r → ∀ d slot, s.slots d = some slot → slot.trashed = true →
    ∃ p, Msg.delete d slot.fence p ∈ s.net
  /-- A live workspace's disks saw a higher fence than any delete under way. -/
  safe : r.phase = .live → ∀ d n p, Msg.delete d n p ∈ s.net → ∃ slot, s.slots d = some slot ∧ n < slot.fence
  kept : Row.keeps r → ∀ d f, (d, f) ∈ s.confirmed → ∃ slot, s.slots d = some slot ∧ f ∈ slot.files
  quiet₁ : r.phase = .creating → ∀ d n p, Msg.delete d n p ∉ s.net
  quiet₂ : r.phase = .creating → ∀ id n p l, s.calls id ≠ some (.pass n p l)
  quiet₃ : r.phase = .creating → ∀ d, Msg.create d ∉ s.net
  quiet₄ : r.phase = .creating → s.confirmed = [] ∧ s.revoked = [] ∧ s.tokens = [] ∧ s.endedAcks = []
  quiet₅ : r.phase = .creating → ∀ d f, Msg.put d f ∉ s.net
  quiet₆ : r.phase = .creating → ∀ d slot, s.slots d = some slot → slot.trashed = false
  forked : ∀ cp, w.checkpoint = some cp → ∀ slot, s.slots 0 = some slot →
    r.phase ≠ .purging → ∀ f ∈ cp, f ∈ slot.files
  forkMade : ∀ cp, w.checkpoint = some cp → Row.keeps r → s.slots 0 ≠ none
  forkWaits : r.phase = .creating → r.fence = 0 ∧ r.trying = true ∧
    (∀ id b l, s.calls id = some (.attempt 0 b l) → ∃ ids, l = some ids ∧ 0 ∈ ids) ∧ (∀ d, (d, 0) ∈ s.acks → s.slots d ≠ none)
  /-- No pass is about a row that is live. -/
  still : r.phase = .live → ∀ id p l, s.calls id ≠ some (.pass r.fence p l)
  notAsked : s.asked = true → r.phase = .purging
  held : Row.keeps r → ∀ t ∈ s.tokens, s.slots t.disk ≠ none
  marks : ∀ t ∈ s.marked, t ∈ s.tokens
  ended : Row.keeps r → ∀ t ∈ s.endedAcks, ∃ slot, s.slots t.disk = some slot ∧ t.sub ∈ slot.ended
  ending : ∀ t, Msg.endSession t ∈ s.net → t ∈ s.tokens
  shut : Row.keeps r → ∀ t ∈ s.revoked, (r.phase = .trash ∧ t ∈ s.marked) ∨
    ∃ slot, s.slots t.disk = some slot ∧ (t.stamp < slot.from_ ∨ t.sub ∈ slot.ended)

/-- What holds after any run: the facts above while there is a row, and that a purge is for good. -/
structure Inv (w : World) (s : State) : Prop where
  good : ∀ r, s.row = some r → Good w s r
  gone : s.asked = true → s.phase = none ∨ s.phase = some .purging

theorem stamp_lt {deletedAt : Nat} {marked : List Token} {t : Token} (h : t ∈ marked) :
    t.stamp < endsAll {} deletedAt marked := by
  have grows : ∀ (l : List Nat) (a : Nat), a ≤ l.foldl max a := by
    intro l; induction l with
    | nil => intro a; exact Nat.le_refl a
    | cons x l ih => intro a; exact Nat.le_trans (Nat.le_max_left a x) (ih _)
  have covers : ∀ (l : List Nat) (a x : Nat), x ∈ l → x ≤ l.foldl max a := by
    intro l; induction l with
    | nil => intro a x hx; cases hx
    | cons y l ih =>
      intro a x hx
      rcases List.mem_cons.1 hx with e | hx
      · subst e; exact Nat.le_trans (Nat.le_max_right a x) (grows l _)
      · exact ih _ _ hx
  have := covers (marked.map (·.stamp)) deletedAt t.stamp (List.mem_map.2 ⟨t, h, rfl⟩)
  simp only [endsAll, ite_true]; omega

theorem mem_there {s : State} {a b : Bool} {d : DiskId} :
    d ∈ there s a b ↔ d ∈ known s ∧ ∃ slot, s.slots d = some slot ∧
      (if slot.trashed then a else b) = true := by
  simp only [there, List.mem_filter]
  constructor
  · intro ⟨k, h⟩
    refine ⟨k, ?_⟩
    split at h
    · rename_i slot e; exact ⟨slot, e, h⟩
    · cases h
  · rintro ⟨k, slot, e, h⟩
    exact ⟨k, by simp only [e]; exact h⟩

theorem mem_known {s : State} {d : DiskId} :
    d ∈ known s ↔ .create d ∈ s.net ∨ (d = 0 ∧ .branch ∈ s.net) := by
  simp only [known, List.mem_eraseDups, List.mem_filterMap]
  constructor
  · rintro ⟨m, hm, e⟩
    cases m <;> simp_all
  · rintro (h | ⟨rfl, h⟩)
    · exact ⟨_, h, rfl⟩
    · exact ⟨_, h, rfl⟩

theorem init_inv (w : World) : Inv w w.init := by
  constructor
  · intro r hr
    unfold World.init at *
    split at hr <;> simp only [Option.some.injEq] at hr <;> subst hr <;>
      constructor <;> simp_all [Row.keeps] <;> grind
  · unfold World.init; split <;> simp
