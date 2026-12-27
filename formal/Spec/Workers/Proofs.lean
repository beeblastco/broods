import Spec.Kit
import Spec.Workers.Model

/-!
What the worker queue guarantees, proved one input kind at a time from one inductive invariant.
-/

namespace Spec.Workers

/-- The invariant of the queue. Each field is a claim about every reachable state. -/
structure Inv (L : Limits) (s : State) : Prop where
  activeEq : s.active = s.running.length
  activeLe : s.active ≤ L.maxWorkers
  accountLe : ∀ a, s.slotsHeld a ≤ L.accountSlots
  conserving : ∀ w ∈ s.pending, s.active < L.maxWorkers → L.accountSlots ≤ s.slotsHeld w.account
  pendingIff : ∀ r, r ∈ s.pending ↔ ∃ n, s.phase r = .waiting n
  runningIff : ∀ r, r ∈ s.running ↔ ∃ n, s.phase r = .running n
  pendingNodup : s.pending.Nodup
  runningNodup : s.running.Nodup
  heldEq : s.held = s.places.length
  placesNodup : s.places.Nodup
  waitLe : s.pending.length + s.held ≤ cap L
  runningSlots : ∀ r n, s.phase r = .running n → 1 ≤ n ∧ n ≤ L.maxSlots
  waitingSlots : ∀ r n, s.phase r = .waiting n → n < L.maxSlots

theorem inv_empty (L : Limits) : Inv L State.empty := by
  constructor <;> simp [State.empty, State.slotsHeld]

theorem accountSlots_pos (L : Limits) : 0 < L.accountSlots := by unfold Limits.accountSlots; omega

/-- Some run is picked exactly when one waits. -/
theorem fairest_none {s : State} {l : List RunId} : fairest s l = none ↔ l = [] := by
  cases l with
  | nil => simp [fairest]
  | cons r rest =>
    simp only [fairest]
    split
    · simp
    · split <;> simp

/-- The picked run waits. -/
theorem fairest_mem {s : State} {l : List RunId} {n : RunId} (h : fairest s l = some n) : n ∈ l := by
  induction l generalizing n with
  | nil => simp [fairest] at h
  | cons r rest ih =>
    simp only [fairest] at h
    split at h
    · simp at h; simp [h]
    · rename_i later found
      split at h
      · simp at h; subst h; exact List.mem_cons_of_mem _ (ih found)
      · simp at h; simp [h]

/-- No waiting run's account holds fewer slots than the picked run's. -/
theorem fairest_least {s : State} {l : List RunId} {n : RunId} (h : fairest s l = some n) :
    ∀ x ∈ l, s.slotsHeld n.account ≤ s.slotsHeld x.account := by
  induction l generalizing n with
  | nil => simp
  | cons r rest ih =>
    intro x hx
    simp only [fairest] at h
    split at h
    · rename_i empty
      rw [fairest_none] at empty
      simp at h
      subst h empty
      simp at hx
      subst hx
      exact Nat.le_refl _
    · rename_i later found
      have least := ih found
      split at h <;> simp at h <;> subst h <;> rcases List.mem_cons.1 hx with rfl | hx
      · omega
      · exact least x hx
      · exact Nat.le_refl _
      · have := least x hx; omega

/-- Among accounts that hold equally few slots, the run waiting longest is picked. -/
theorem fairest_first {s : State} {l : List RunId} {n x : RunId} (h : fairest s l = some n)
    (hx : x ∈ l) (tie : s.slotsHeld x.account ≤ s.slotsHeld n.account) :
    l.idxOf n ≤ l.idxOf x := by
  induction l generalizing n with
  | nil => simp at hx
  | cons r rest ih =>
    simp only [fairest] at h
    split at h
    · simp at h; subst h; simp
    · rename_i later found
      split at h
      · rename_i fewer
        simp at h
        subst h
        have xNe : r ≠ x := by rintro rfl; omega
        have nNe : r ≠ later := by rintro rfl; omega
        have inRest : x ∈ rest := by
          rcases List.mem_cons.1 hx with heq | hm
          · exact absurd heq.symm xNe
          · exact hm
        have := ih found inRest tie
        simp [List.idxOf_cons, xNe, nNe, this]
      · simp at h; subst h; simp

/-- Taking one run out of the queue never moves another back, and moves it forward if it was behind. -/
theorem idxOf_erase_le {l : List RunId} {n x : RunId} (hne : x ≠ n) :
    (l.erase n).idxOf x ≤ l.idxOf x ∧
      (n ∈ l → l.idxOf n ≤ l.idxOf x → (l.erase n).idxOf x + 1 ≤ l.idxOf x) := by
  induction l with
  | nil => simp
  | cons r rest ih =>
    by_cases hr : r = n
    · subst hr
      simp [List.idxOf_cons, Ne.symm hne]
    · have kept : (r :: rest).erase n = r :: rest.erase n := by simp [hr]
      rw [kept]
      by_cases hrx : r = x
      · subst hrx
        simp [List.idxOf_cons, hr]
      · have hnr : n ≠ r := Ne.symm hr
        simp only [List.idxOf_cons, beq_eq_false_iff_ne.2 hr, beq_eq_false_iff_ne.2 hrx,
          List.mem_cons, hnr, false_or, Bool.false_eq_true, ite_false]
        refine ⟨by omega, fun hm hle => ?_⟩
        have := ih.2 hm (by omega)
        omega

theorem setPhase_phase (s : State) (r x : RunId) (p : Phase) :
    (s.setPhase r p).phase x = if x = r then p else s.phase x := rfl

/-- Starting a run gives its account, and no other, one more slot. -/
theorem slotsHeld_start (s : State) (r : RunId) (used a : Nat) :
    (start s r used).1.slotsHeld a = s.slotsHeld a + if r.account == a then 1 else 0 := by
  simp [start, State.setPhase, State.slotsHeld, List.countP_cons]

/-- Ending a run takes one slot from its account, and from no other. -/
theorem slotsHeld_free {s : State} {r : RunId} (hr : r ∈ s.running) (a : Nat) :
    (s.free r).slotsHeld a + (if r.account == a then 1 else 0) = s.slotsHeld a := by
  have := (List.perm_cons_erase hr).countP_eq (fun x => x.account == a)
  simp only [List.countP_cons] at this
  simp only [State.free, State.slotsHeld]
  exact this.symm

/-- `start` keeps the invariant for a run that holds no slot and is not queued. -/
theorem inv_start {L : Limits} {s : State} {r : RunId} {used : Nat}
    (activeEq : s.active = s.running.length)
    (roomy : s.active < L.maxWorkers)
    (accountLe : ∀ a, s.slotsHeld a ≤ L.accountSlots)
    (accountRoom : s.slotsHeld r.account < L.accountSlots)
    (conserving : ∀ w ∈ s.pending, s.active + 1 < L.maxWorkers →
      L.accountSlots ≤ s.slotsHeld w.account + if r.account == w.account then 1 else 0)
    (pendingIff : ∀ x, x ∈ s.pending ↔ x ≠ r ∧ ∃ n, s.phase x = .waiting n)
    (runningIff : ∀ x, x ∈ s.running ↔ x ≠ r ∧ ∃ n, s.phase x = .running n)
    (pendingNodup : s.pending.Nodup)
    (runningNodup : s.running.Nodup)
    (heldEq : s.held = s.places.length)
    (placesNodup : s.places.Nodup)
    (waitLe : s.pending.length + s.held ≤ cap L)
    (runningSlots : ∀ x n, x ≠ r → s.phase x = .running n → 1 ≤ n ∧ n ≤ L.maxSlots)
    (waitingSlots : ∀ x n, x ≠ r → s.phase x = .waiting n → n < L.maxSlots)
    (usedLt : used < L.maxSlots) :
    Inv L (start s r used).1 := by
  have rNotRunning : r ∉ s.running := fun h => ((runningIff r).1 h).1 rfl
  constructor
  · simp [start, State.setPhase, activeEq]
  · simp [start, State.setPhase]; omega
  · intro a
    rw [slotsHeld_start]
    split
    · rename_i same
      rw [← beq_iff_eq.1 same]
      omega
    · exact accountLe a
  · intro w hw below
    rw [slotsHeld_start]
    exact conserving w hw below
  · intro x
    simp only [start, State.setPhase]
    by_cases hx : x = r
    · subst hx
      constructor
      · intro h; exact absurd rfl ((pendingIff x).1 h).1
      · rintro ⟨n, hn⟩; simp at hn
    · simp [hx, pendingIff x]
  · intro x
    simp only [start, State.setPhase]
    by_cases hx : x = r
    · subst hx; simp
    · simp [hx, runningIff x]
  · simpa [start, State.setPhase] using pendingNodup
  · simpa [start, State.setPhase, List.nodup_cons] using ⟨rNotRunning, runningNodup⟩
  · simpa [start, State.setPhase] using heldEq
  · simpa [start, State.setPhase] using placesNodup
  · simpa [start, State.setPhase] using waitLe
  · intro x n h
    simp only [start, State.setPhase] at h
    by_cases hx : x = r
    · subst hx; simp at h; omega
    · simp [hx] at h; exact runningSlots x n hx h
  · intro x n h
    simp only [start, State.setPhase] at h
    by_cases hx : x = r
    · subst hx; simp at h
    · simp [hx] at h; exact waitingSlots x n hx h

/-- `enqueue` from a state with the invariant, for a run that holds no slot and is not queued. `room`
says a run that is never shed either starts or fits in the queue. -/
theorem inv_enqueue {L : Limits} {s : State} {r : RunId} {used : Nat} {shed : Bool}
    (h : Inv L s) (notRunning : ∀ n, s.phase r ≠ .running n)
    (notWaiting : ∀ n, s.phase r ≠ .waiting n)
    (room : shed = false → (s.active < L.maxWorkers ∧ s.slotsHeld r.account < L.accountSlots) ∨
      s.pending.length + s.held + 1 ≤ cap L)
    (usedLt : used < L.maxSlots) :
    Inv L (enqueue L s r used shed).1 := by
  have rNotPending : r ∉ s.pending := fun hm => by
    obtain ⟨n, hn⟩ := (h.pendingIff r).1 hm
    exact notWaiting n hn
  have rNotRunning : r ∉ s.running := fun hm => by
    obtain ⟨n, hn⟩ := (h.runningIff r).1 hm
    exact notRunning n hn
  have others : ∀ (P : Phase → Prop) x, ¬ P (s.phase r) → (P (s.phase x) ↔ x ≠ r ∧ P (s.phase x)) := by
    intro P x hP
    refine ⟨fun hx => ⟨?_, hx⟩, fun hx => hx.2⟩
    rintro rfl
    exact hP hx
  have pendingIff : ∀ x, x ∈ s.pending ↔ x ≠ r ∧ ∃ n, s.phase x = .waiting n := fun x =>
    (h.pendingIff x).trans (others (fun p => ∃ n, p = .waiting n) x (fun ⟨n, hn⟩ => notWaiting n hn))
  have runningIff : ∀ x, x ∈ s.running ↔ x ≠ r ∧ ∃ n, s.phase x = .running n := fun x =>
    (h.runningIff x).trans (others (fun p => ∃ n, p = .running n) x (fun ⟨n, hn⟩ => notRunning n hn))
  unfold enqueue
  split
  · rename_i free
    refine inv_start h.activeEq free.1 h.accountLe free.2 ?_ pendingIff runningIff h.pendingNodup
      h.runningNodup h.heldEq h.placesNodup h.waitLe (fun x n _ hn => h.runningSlots x n hn)
      (fun x n _ hn => h.waitingSlots x n hn) usedLt
    intro w hw below
    have := h.conserving w hw (by omega)
    omega
  · rename_i busy
    split
    · constructor
      · simpa [State.setPhase] using h.activeEq
      · simpa [State.setPhase] using h.activeLe
      · exact h.accountLe
      · exact h.conserving
      · intro x
        simp only [State.setPhase]
        by_cases hx : x = r
        · subst hx; simp [rNotPending]
        · simp [hx, pendingIff x]
      · intro x
        simp only [State.setPhase]
        by_cases hx : x = r
        · subst hx; simp [rNotRunning]
        · simp [hx, runningIff x]
      · simpa [State.setPhase] using h.pendingNodup
      · simpa [State.setPhase] using h.runningNodup
      · simpa [State.setPhase] using h.heldEq
      · simpa [State.setPhase] using h.placesNodup
      · simpa [State.setPhase] using h.waitLe
      · intro x n hn
        simp only [State.setPhase] at hn
        by_cases hx : x = r
        · subst hx; simp at hn
        · simp [hx] at hn; exact h.runningSlots x n hn
      · intro x n hn
        simp only [State.setPhase] at hn
        by_cases hx : x = r
        · subst hx; simp at hn
        · simp [hx] at hn; exact h.waitingSlots x n hn
    · rename_i keep
      have bound : s.pending.length + s.held + 1 ≤ cap L := by
        cases shed with
        | false => exact (room rfl).resolve_left busy
        | true =>
          simp [full] at keep
          omega
      constructor
      · simpa [State.setPhase] using h.activeEq
      · simpa [State.setPhase] using h.activeLe
      · exact h.accountLe
      · intro w hw below
        rcases List.mem_append.1 hw with hw | hw
        · exact h.conserving w hw below
        · rw [List.mem_singleton.1 hw]
          exact Nat.le_of_not_lt fun fits => busy ⟨below, fits⟩
      · intro x
        simp only [State.setPhase]
        by_cases hx : x = r
        · subst hx; simp
        · simp [hx, pendingIff x]
      · intro x
        simp only [State.setPhase]
        by_cases hx : x = r
        · subst hx; simp [rNotRunning]
        · simp [hx, runningIff x]
      · simp only [List.nodup_append]
        refine ⟨h.pendingNodup, by simp, ?_⟩
        intro a ha b hb
        simp at hb
        subst hb
        intro heq
        subst heq
        exact rNotPending ha
      · simpa [State.setPhase] using h.runningNodup
      · simpa [State.setPhase] using h.heldEq
      · simpa [State.setPhase] using h.placesNodup
      · simp only [State.setPhase, List.length_append, List.length_singleton]; omega
      · intro x n hn
        simp only [State.setPhase] at hn
        by_cases hx : x = r
        · subst hx; simp at hn
        · simp [hx] at hn; exact h.runningSlots x n hn
      · intro x n hn
        simp only [State.setPhase] at hn
        by_cases hx : x = r
        · subst hx; simp at hn; omega
        · simp [hx] at hn; exact h.waitingSlots x n hn

/-- `release` keeps the invariant and finishes the released run, which then either could start again
or leaves room for one more in the queue. -/
theorem inv_release {L : Limits} {s : State} {r : RunId} {n : Nat}
    (h : Inv L s) (hr : s.phase r = .running n) :
    let after := (release L s r).1
    Inv L after ∧ after.phase r = .finished ∧
      ((after.active < L.maxWorkers ∧ after.slotsHeld r.account < L.accountSlots) ∨
        after.pending.length + after.held + 1 ≤ cap L) := by
  have rRunning : r ∈ s.running := (h.runningIff r).2 ⟨n, hr⟩
  have runningPos : 0 < s.running.length := List.length_pos_of_mem rRunning
  have activeEq := h.activeEq
  have activeLe := h.activeLe
  have waitLe := h.waitLe
  have freed := fun a => slotsHeld_free rRunning a
  have freedLe : ∀ a, (s.free r).slotsHeld a ≤ L.accountSlots := fun a => by
    have := freed a; have := h.accountLe a; omega
  have freedRoom : (s.free r).slotsHeld r.account < L.accountSlots := by
    have := freed r.account
    have := h.accountLe r.account
    simp only [beq_self_eq_true, ite_true] at *
    omega
  have eraseLen : (s.running.erase r).length = s.active - 1 := by
    rw [List.length_erase_of_mem rRunning]; omega
  have eraseMem : ∀ x, x ∈ s.running.erase r ↔ x ≠ r ∧ x ∈ s.running := by
    intro x
    constructor
    · intro hx
      have hne : x ≠ r := by
        rintro rfl
        exact (List.Nodup.not_mem_erase h.runningNodup) hx
      exact ⟨hne, List.mem_of_mem_erase hx⟩
    · rintro ⟨hne, hx⟩
      exact (List.mem_erase_of_ne hne).2 hx
  have eraseNodup : (s.running.erase r).Nodup := h.runningNodup.erase r
  have rNotPending : r ∉ s.pending := by
    intro hm
    obtain ⟨k, hk⟩ := (h.pendingIff r).1 hm
    rw [hr] at hk
    cases hk
  have runIff : ∀ x, x ∈ s.running.erase r ↔
      ∃ m, (if x = r then Phase.finished else s.phase x) = .running m := by
    intro x
    rw [eraseMem x, h.runningIff x]
    by_cases hx : x = r
    · subst hx; simp
    · simp [hx]
  have runningSlots : ∀ x k, (s.free r).phase x = .running k → 1 ≤ k ∧ k ≤ L.maxSlots := by
    intro x k hk
    simp only [State.free] at hk
    by_cases hx : x = r
    · subst hx; simp at hk
    · simp [hx] at hk; exact h.runningSlots x k hk
  have waitingSlots : ∀ x k, (s.free r).phase x = .waiting k → k < L.maxSlots := by
    intro x k hk
    simp only [State.free] at hk
    by_cases hx : x = r
    · subst hx; simp at hk
    · simp [hx] at hk; exact h.waitingSlots x k hk
  -- Nobody takes the slot: every waiting account holds all it may.
  have idle : (∀ w ∈ s.pending, L.accountSlots ≤ (s.free r).slotsHeld w.account) →
      Inv L (s.free r) ∧ (s.free r).phase r = .finished ∧
        (((s.free r).active < L.maxWorkers ∧ (s.free r).slotsHeld r.account < L.accountSlots) ∨
          (s.free r).pending.length + (s.free r).held + 1 ≤ cap L) := by
    intro capped
    refine ⟨?_, by simp [State.free], .inl ⟨?_, freedRoom⟩⟩
    · exact
        { activeEq := eraseLen.symm
          activeLe := by simp only [State.free]; omega
          accountLe := freedLe
          conserving := fun w hw _ => capped w hw
          pendingIff := fun x => by
            simp only [State.free]
            by_cases hx : x = r
            · subst hx; simp [rNotPending]
            · simpa [hx] using h.pendingIff x
          runningIff := runIff
          pendingNodup := h.pendingNodup
          runningNodup := eraseNodup
          heldEq := h.heldEq
          placesNodup := h.placesNodup
          waitLe := h.waitLe
          runningSlots := runningSlots
          waitingSlots := waitingSlots }
    · simp only [State.free]; omega
  unfold release
  cases hf : fairest (s.free r) s.pending with
  | none => exact idle (by simp [fairest_none.1 hf])
  | some next =>
    have least := fairest_least hf
    simp only
    split
    · rename_i nextRoom
      have nextIn : next ∈ s.pending := fairest_mem hf
      generalize hRest : s.pending.erase next = rest
      obtain ⟨used, hUsed⟩ := (h.pendingIff next).1 nextIn
      have nextNeR : next ≠ r := by
        rintro rfl
        exact rNotPending nextIn
      have restMem : ∀ x, x ≠ next → (x ∈ rest ↔ x ∈ s.pending) := by
        intro x hx
        rw [← hRest]
        exact List.mem_erase_of_ne hx
      have nextNotRest : next ∉ rest := by rw [← hRest]; exact h.pendingNodup.not_mem_erase
      have restNodup : rest.Nodup := by rw [← hRest]; exact h.pendingNodup.erase next
      have pendingPos : 0 < s.pending.length := List.length_pos_of_mem nextIn
      have restLen : rest.length + 1 = s.pending.length := by
        rw [← hRest, List.length_erase_of_mem nextIn]; omega
      simp only [hUsed]
      have pendingFacts : ∀ x, x ∈ rest ↔
          x ≠ next ∧ ∃ m, (if x = r then Phase.finished else s.phase x) = .waiting m := by
        intro x
        by_cases hx : x = next
        · subst hx; simp [nextNotRest]
        · rw [restMem x hx]
          by_cases hxr : x = r
          · subst hxr
            simp [rNotPending]
          · simp only [hxr, ite_false]
            rw [h.pendingIff x]
            simp [hx]
      have runningFacts : ∀ x, x ∈ s.running.erase r ↔
          x ≠ next ∧ ∃ m, (if x = r then Phase.finished else s.phase x) = .running m := by
        intro x
        rw [runIff x]
        by_cases hx : x = next
        · subst hx
          simp [nextNeR, hUsed]
        · simp [hx]
      refine ⟨?_, ?_, .inr ?_⟩
      · refine inv_start (s := (s.free r).withPending rest) eraseLen.symm ?_ freedLe nextRoom ?_
          pendingFacts runningFacts restNodup eraseNodup h.heldEq h.placesNodup ?_
          (fun x k _ hk => runningSlots x k hk) (fun x k _ hk => waitingSlots x k hk)
          (h.waitingSlots next used hUsed)
        · show s.active - 1 < L.maxWorkers
          omega
        · intro w hw below
          change s.active - 1 + 1 < L.maxWorkers at below
          show L.accountSlots ≤ (s.free r).slotsHeld w.account + _
          have hwIn : w ∈ s.pending := by rw [← hRest] at hw; exact List.mem_of_mem_erase hw
          have wFull := h.conserving w hwIn (by omega)
          have nextFull := h.conserving next nextIn (by omega)
          have wFreed := freed w.account
          have nextFreed := freed next.account
          by_cases same : r.account = next.account
          · rw [same] at wFreed; omega
          · simp only [beq_eq_false_iff_ne.2 same, Bool.false_eq_true, ite_false] at nextFreed
            omega
        · show rest.length + s.held ≤ cap L
          omega
      · simp [start, State.setPhase, State.withPending, State.free, nextNeR.symm]
      · simp only [start, State.setPhase, State.withPending, State.free]
        omega
    · rename_i full
      exact idle fun w hw => Nat.le_trans (Nat.le_of_not_lt full) (least w hw)

/-- Closing a held place keeps the invariant and makes room for one more in the queue. -/
theorem inv_closePlace {L : Limits} {s : State} {p : PlaceId} (h : Inv L s) (hp : p ∈ s.places) :
    let next : State := { s with held := s.held - 1, places := s.places.erase p }
    Inv L next ∧ next.pending.length + next.held + 1 ≤ cap L := by
  intro next
  have pos : 0 < s.places.length := List.length_pos_of_mem hp
  have heldEq := h.heldEq
  have waitLe := h.waitLe
  refine ⟨?_, ?_⟩
  · exact
      { h with
        heldEq := by simp only [next, List.length_erase_of_mem hp]; omega
        placesNodup := h.placesNodup.erase p
        waitLe := by simp only [next]; omega }
  · simp only [next]; omega

/-- Every input keeps the invariant. -/
theorem inv_step {L : Limits} (hSlots : 0 < L.maxSlots) (s : State) (i : Input) (h : Inv L s) :
    Inv L (step L s i).1 := by
  cases i with
  | openPlace p =>
    simp only [step]
    split
    · exact h
    · rename_i notIn
      split
      · exact h
      · rename_i notFull
        simp [full] at notFull
        exact
          { h with
            heldEq := by simp [h.heldEq]
            placesNodup := by simpa [List.nodup_cons] using ⟨notIn, h.placesNodup⟩
            waitLe := by simp only; omega }
  | closePlace p =>
    simp only [step]
    split
    · rename_i hp; exact (inv_closePlace h hp).1
    · exact h
  | dispatch r place =>
    simp only [step]
    split
    · rename_i absent
      have notRunning : ∀ n, s.phase r ≠ .running n := by rw [absent]; simp
      have notWaiting : ∀ n, s.phase r ≠ .waiting n := by rw [absent]; simp
      split
      · split
        · rename_i hp
          obtain ⟨closed, room⟩ := inv_closePlace h hp
          exact inv_enqueue closed notRunning notWaiting (fun _ => .inr room) hSlots
        · exact inv_enqueue h notRunning notWaiting (by simp) hSlots
      · exact inv_enqueue h notRunning notWaiting (by simp) hSlots
    · exact h
  | settle r =>
    simp only [step]
    split
    · rename_i n hr; exact (inv_release h hr).1
    · exact h
  | overrun r =>
    simp only [step]
    split
    · rename_i n hr; exact (inv_release h hr).1
    · exact h
  | yieldSlot r =>
    simp only [step]
    split
    · rename_i used hr
      split
      · rename_i usedLt
        obtain ⟨freed, finished, room⟩ := inv_release (L := L) h hr
        refine inv_enqueue freed ?_ ?_ (fun _ => room) usedLt
        · intro n; rw [finished]; simp
        · intro n; rw [finished]; simp
      · exact h
    · exact h

/-- The invariant is inductive. -/
theorem inductive_inv {L : Limits} (hSlots : 0 < L.maxSlots) :
    Spec.Inductive (system L) (Inv L) :=
  ⟨inv_empty L, fun s i h => inv_step hSlots s i h⟩

end Spec.Workers
