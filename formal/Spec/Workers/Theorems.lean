import Spec.Workers.Proofs

/-!
The worker queue's guarantees, as statements about every reachable state and every trace. `Spec.Top`
quotes these, and `Controls.lean` shows a broken queue fails them.
-/

namespace Spec.Workers

variable {L : Limits}

/-- The pod never has more slot holders than `MAX_INPROCESS_WORKERS`, for any interleaving. An
overrun run is abandoned, not stopped: its slot is freed while it may still execute (L-row). -/
theorem slots_bounded (hSlots : 0 < L.maxSlots) :
    Spec.Always (system L) (fun s => s.active ≤ L.maxWorkers) :=
  fun s reach => ((inductive_inv hSlots).always s reach).activeLe

/-- The code's counter always equals the number of runs holding a slot, so a double release or a
missed release cannot happen. It counts slot holders, not executing runs (an overrun run is out). -/
theorem counter_exact (hSlots : 0 < L.maxSlots) :
    Spec.Always (system L) (fun s => s.active = s.running.length ∧ s.running.Nodup) :=
  fun s reach =>
    let h := (inductive_inv hSlots).always s reach
    ⟨h.activeEq, h.runningNodup⟩

/-- A slot sits idle while a run waits only if that run's account already holds all it may. -/
theorem work_conserving (hSlots : 0 < L.maxSlots) :
    Spec.Always (system L)
      (fun s => ∀ w ∈ s.pending, s.active < L.maxWorkers → L.accountSlots ≤ s.slotsHeld w.account) :=
  fun s reach => ((inductive_inv hSlots).always s reach).conserving

/-- On a pod with two slots or more, no account ever holds them all. -/
theorem no_account_fills_the_pod (hSlots : 0 < L.maxSlots) (two : 2 ≤ L.maxWorkers) :
    Spec.Always (system L) (fun s => ∀ a, s.slotsHeld a < L.maxWorkers) :=
  fun s reach a => by
    have := ((inductive_inv hSlots).always s reach).accountLe a
    unfold Limits.accountSlots at this
    omega

/-- Active runs, waiting runs and held places together stay below the queue's capacity plus one
pod of slots. The slack exists because a free slot starts a run without a fullness check. -/
theorem capacity_bounded (hSlots : 0 < L.maxSlots) :
    Spec.Always (system L)
      (fun s => s.active + s.pending.length + s.held ≤ cap L + L.maxWorkers) :=
  fun s reach => by
    have h := (inductive_inv hSlots).always s reach
    have := h.activeLe
    have := h.waitLe
    show s.active + s.pending.length + s.held ≤ cap L + L.maxWorkers
    omega

/-- `started` keeps the slot number its `start` call computed. By definition of `start` (L22); a
lemma `slot_numbers_bounded` uses. -/
theorem start_effects {s : State} {r : RunId} {used : Nat} {e : Effect}
    (he : e ∈ (start s r used).2) : e = .started r (used + 1) := by
  simpa [start] using he

/-- Any effect `release` emits starts a waiting run, one past the slots it has used. -/
theorem release_effects {L : Limits} {s : State} {r x : RunId} {slot : Nat}
    (h : Inv L s) (he : Effect.started x slot ∈ (release L s r).2) : 1 ≤ slot ∧ slot ≤ L.maxSlots := by
  unfold release at he
  cases hp : fairest (s.free r) s.pending with
  | none => simp [hp] at he
  | some next =>
    simp only [hp] at he
    split at he
    · cases hu : s.phase next with
      | waiting used =>
        simp only [hu] at he
        have heq := start_effects he
        injection heq with _ hslot
        have := h.waitingSlots next used hu
        omega
      | _ => simp [hu] at he
    · simp at he

/-- Any `started` effect `enqueue` emits is one past the slots the run has used. Close to the
definition of `enqueue` (L22); a lemma `slot_numbers_bounded` uses. -/
theorem enqueue_effects {L : Limits} {s : State} {r x : RunId} {used slot : Nat} {shed : Bool}
    (usedLt : used < L.maxSlots)
    (he : Effect.started x slot ∈ (enqueue L s r used shed).2) : 1 ≤ slot ∧ slot ≤ L.maxSlots := by
  unfold enqueue at he
  split at he
  · have heq := start_effects he
    injection heq with _ hslot
    omega
  · split at he <;> simp at he

/-- Every slot a run takes is numbered at most `MAX_RUN_SLOTS`, however often it yields. -/
theorem slot_numbers_bounded (hSlots : 0 < L.maxSlots) :
    ∀ trace, ∀ e ∈ (system L).effects trace,
      ∀ x slot, e = .started x slot → 1 ≤ slot ∧ slot ≤ L.maxSlots := by
  refine (inductive_inv hSlots).effects ?_
  intro s i h e he x slot heq
  subst heq
  change Effect.started x slot ∈ (step L s i).2 at he
  cases i with
  | openPlace p =>
    simp only [step] at he
    split at he
    · simp at he
    · split at he <;> simp at he
  | closePlace p =>
    simp only [step] at he
    split at he <;> simp at he
  | dispatch r place =>
    simp only [step] at he
    split at he
    · split at he
      · split at he
        · exact enqueue_effects hSlots he
        · exact enqueue_effects hSlots he
      · exact enqueue_effects hSlots he
    · simp at he
  | settle r =>
    simp only [step] at he
    split at he
    · exact release_effects h he
    · simp at he
  | overrun r =>
    simp only [step] at he
    split at he
    · simp only [List.mem_cons, reduceCtorEq, false_or] at he
      exact release_effects h he
    · simp at he
  | yieldSlot r =>
    simp only [step] at he
    split at he
    · rename_i used hr
      split at he
      · rename_i usedLt
        simp only [List.mem_append] at he
        rcases he with he | he
        · exact release_effects h he
        · exact enqueue_effects usedLt he
      · simp at he
    · simp at he

/-- Only a sheddable `enqueue` refuses, and only the run it enqueues. -/
theorem enqueue_refuses {L : Limits} {t : State} {q x : RunId} {used : Nat} {shed : Bool}
    (h : Effect.refused x ∈ (enqueue L t q used shed).2) : x = q ∧ shed = true := by
  unfold enqueue at h
  split at h
  · simp [start] at h
  · split at h
    · rename_i hs
      simp at h
      exact ⟨h, by simp at hs; exact hs.1⟩
    · simp at h

/-- `release` never refuses. -/
theorem release_never_refuses (t : State) (r x : RunId) : Effect.refused x ∉ (release L t r).2 := by
  unfold release
  cases fairest (t.free r) t.pending with
  | none => simp
  | some next =>
    simp only
    split
    · cases t.phase next <;> simp [start]
    · simp

/-- Every `refused` effect, from any input, is the first dispatch of that run, holding no place. A
yield, a placed dispatch, a place, a settle or an overrun never sheds a run. A first dispatch can
still carry durable queued work, such as a recovery dispatch (`Workers` has no leases). -/
theorem shed_only_unplaced_first_dispatch (s : State) (i : Input) (x : RunId)
    (h : Effect.refused x ∈ (step L s i).2) :
    s.phase x = .absent ∧ ∃ place, i = .dispatch x place ∧ ∀ p, place = some p → p ∉ s.places := by
  cases i with
  | openPlace p =>
    simp only [step] at h
    split at h
    · simp at h
    · split at h <;> simp at h
  | closePlace p =>
    simp only [step] at h
    split at h <;> simp at h
  | dispatch r place =>
    simp only [step] at h
    split at h
    · rename_i absent
      cases place with
      | some p =>
        simp only at h
        split at h
        · exact absurd (enqueue_refuses h).2 (by simp)
        · rename_i out
          obtain ⟨rfl, _⟩ := enqueue_refuses h
          exact ⟨absent, some p, rfl, fun q hq => by cases hq; exact out⟩
      | none =>
        obtain ⟨rfl, _⟩ := enqueue_refuses h
        exact ⟨absent, none, rfl, fun _ hq => by cases hq⟩
    · simp at h
  | settle r =>
    simp only [step] at h
    split at h
    · exact absurd h (release_never_refuses _ _ _)
    · simp at h
  | overrun r =>
    simp only [step] at h
    split at h
    · simp only [List.mem_cons, reduceCtorEq, false_or] at h
      exact absurd h (release_never_refuses _ _ _)
    · simp at h
  | yieldSlot r =>
    simp only [step] at h
    split at h
    · split at h
      · simp only [List.mem_append] at h
        rcases h with h | h
        · exact absurd h (release_never_refuses _ _ _)
        · exact absurd (enqueue_refuses h).2 (by simp)
      · simp at h
    · simp at h

/-- Whether an input frees a slot in state `s`: it ends or yields a run that holds one. -/
def Frees (L : Limits) (s : State) : Input → Bool
  | .settle x | .overrun x => match s.phase x with | .running _ => true | _ => false
  | .yieldSlot x => match s.phase x with | .running used => decide (used < L.maxSlots) | _ => false
  | _ => false

/-- Whether an input frees a slot and leaves run `r`'s account holding none: `r`'s turn is near. -/
def Serves (L : Limits) (r : RunId) (s : State) (i : Input) : Bool :=
  Frees L s i && match i with
    | .settle x | .overrun x | .yieldSlot x => (s.free x).slotsHeld r.account == 0
    | _ => false

/-- How many inputs of a schedule serve run `r`, each judged in the state it meets. -/
def turnsServed (L : Limits) (r : RunId) : State → List Input → Nat
  | _, [] => 0
  | s, i :: rest => (if Serves L r s i then 1 else 0) + turnsServed L r (step L s i).1 rest

/-- The run a freed slot goes to: none waits of an account that holds fewer slots. -/
theorem freed_slot_goes_to_fewest {s : State} {x n : RunId} {slot : Nat}
    (he : Effect.started n slot ∈ (release L s x).2) :
    ∀ w ∈ s.pending,
      (s.free x).slotsHeld n.account ≤ (s.free x).slotsHeld w.account := by
  unfold release at he
  cases hp : fairest (s.free x) s.pending with
  | none => simp [hp] at he
  | some next =>
    simp only [hp] at he
    split at he
    · cases hu : s.phase next with
      | waiting used =>
        simp only [hu] at he
        have heq := start_effects he
        injection heq with hn _
        subst hn
        exact fairest_least hp
      | _ => simp [hu] at he
    · simp at he

/-- While one account alone waits, its runs start in the order they came. -/
theorem alone_is_first_come {s : State} {next : RunId} {rest : List RunId}
    (alone : ∀ w ∈ next :: rest, w.account = next.account) :
    fairest s (next :: rest) = some next := by
  cases hf : fairest s (next :: rest) with
  | none => simp [fairest_none] at hf
  | some n =>
    have same := alone n (fairest_mem hf)
    have first := fairest_first (x := next) hf (by simp) (by rw [same]; exact Nat.le_refl _)
    simp only [List.idxOf_cons_self, Nat.le_zero] at first
    by_cases hn : next = n
    · simp [hn]
    · simp [List.idxOf_cons, hn] at first

/-- A run that was waiting with `u` slots used has taken a slot since: it holds or has held more
than `u`, or it is finished. -/
def started (u : Nat) : Phase → Bool
  | .waiting n | .running n => decide (u < n)
  | .finished | .refused => true
  | .absent => false

/-- Ending a run starts a waiting run or keeps its place, and moves it forward whenever its account
then holds no slot. -/
theorem release_moves_forward {L : Limits} {s : State} {x r : RunId} {n u k : Nat}
    (h : Inv L s) (hx : s.phase x = .running n) (hr : s.phase r = .waiting u)
    (member : r ∈ s.pending) (position : s.pending.idxOf r ≤ k) :
    let after := (release L s x).1
    let served := (s.free x).slotsHeld r.account = 0
    after.phase r = .running (u + 1) ∨
      (r ∈ after.pending ∧ after.phase r = .waiting u ∧ after.pending.idxOf r ≤ k ∧
        (served → after.pending.idxOf r + 1 ≤ k)) := by
  have rNeX : r ≠ x := by
    rintro rfl
    rw [hx] at hr
    cases hr
  unfold release
  cases hf : fairest (s.free x) s.pending with
  | none =>
    rw [fairest_none] at hf
    simp [hf] at member
  | some next =>
    obtain ⟨used, hUsed⟩ := (h.pendingIff next).1 (fairest_mem hf)
    simp only [hUsed]
    split
    case isFalse full =>
      refine .inr ⟨member, by simp [State.free, rNeX, hr], position, fun served => ?_⟩
      have least := fairest_least hf r member
      have := accountSlots_pos L
      omega
    by_cases hn : r = next
    · subst hn
      rw [hr] at hUsed
      cases hUsed
      left
      simp [start, State.setPhase, State.withPending, State.free]
    · right
      have moved := idxOf_erase_le (l := s.pending) hn
      refine ⟨?_, ?_, ?_, ?_⟩
      · simpa [start, State.setPhase, State.withPending] using (List.mem_erase_of_ne hn).2 member
      · simp [start, State.setPhase, State.withPending, State.free, rNeX, hn, hr]
      · simp only [start, State.setPhase, State.withPending]
        exact Nat.le_trans moved.1 position
      · intro served
        have ahead := fairest_first hf member (by
          show (s.free x).slotsHeld r.account ≤ _
          rw [served]; exact Nat.zero_le _)
        simp only [start, State.setPhase, State.withPending]
        exact Nat.le_trans (moved.2 (fairest_mem hf) ahead) position

/-- `enqueue` of another run keeps a waiting run's place and phase. -/
theorem enqueue_keeps_waiting {L : Limits} {t : State} {q r : RunId} {used u k : Nat} {shed : Bool}
    (hq : q ≠ r) (member : r ∈ t.pending) (position : t.pending.idxOf r ≤ k)
    (hr : t.phase r = .waiting u) :
    let after := (enqueue L t q used shed).1
    r ∈ after.pending ∧ after.pending.idxOf r ≤ k ∧ after.phase r = .waiting u := by
  have hrq : r ≠ q := Ne.symm hq
  unfold enqueue
  split
  · simp [start, State.setPhase, hrq, member, position, hr]
  · split
    · simp [State.setPhase, hrq, member, position, hr]
    · simp [State.setPhase, hrq, member, position, hr, List.idxOf_append]

/-- A run that has taken a slot never goes back to waiting with its old count, whatever the input. -/
theorem started_step {L : Limits} (s : State) (i : Input) (r : RunId) (u : Nat)
    (h : started u (s.phase r) = true) : started u ((step L s i).1.phase r) = true := by
  have viaRelease : ∀ (t : State) (x : RunId), started u (t.phase r) = true →
      started u ((release L t x).1.phase r) = true := by
    intro t x ht
    unfold release
    cases fairest (t.free x) t.pending with
    | none =>
      by_cases hx : r = x
      · simp [State.free, hx, started]
      · simpa [State.free, hx] using ht
    | some next =>
      simp only
      split
      case isFalse =>
        by_cases hx : r = x
        · simp [State.free, hx, started]
        · simpa [State.free, hx] using ht
      cases hn : t.phase next with
      | waiting used =>
        by_cases hx : r = x
        · subst hx
          by_cases hrn : r = next
          · subst hrn
            rw [hn] at ht
            simp [started] at ht
            simp [start, State.setPhase, State.withPending, State.free, started]
            omega
          · simp [start, State.setPhase, State.withPending, State.free, hrn, started]
        · by_cases hrn : r = next
          · subst hrn
            rw [hn] at ht
            simp [started] at ht
            simp [start, State.setPhase, State.withPending, State.free, started]
            omega
          · simp [start, State.setPhase, State.withPending, State.free, hrn, hx, ht]
      | _ =>
        by_cases hx : r = x
        · simp [State.withPending, State.free, hx, started]
        · simpa [State.withPending, State.free, hx] using ht
  have viaEnqueue : ∀ (t : State) (q : RunId) (used : Nat) (shed : Bool),
      (q = r → u < used) → (q ≠ r → started u (t.phase r) = true) →
      started u ((enqueue L t q used shed).1.phase r) = true := by
    intro t q used shed hu ht
    by_cases hq : q = r
    · subst hq
      have := hu rfl
      unfold enqueue
      split
      · simp [start, State.setPhase, started]; omega
      · split
        · simp [State.setPhase, started]
        · simp [State.setPhase, started]; exact this
    · have hrq : r ≠ q := Ne.symm hq
      have ht' := ht hq
      unfold enqueue
      split
      · simp [start, State.setPhase, hrq, ht']
      · split <;> simp [State.setPhase, hrq, ht']
  cases i with
  | openPlace p =>
    simp only [step]
    split
    · exact h
    · split <;> exact h
  | closePlace p =>
    simp only [step]
    split <;> exact h
  | dispatch x place =>
    simp only [step]
    split
    · rename_i absent
      have hxr : x ≠ r := by rintro rfl; rw [absent] at h; simp [started] at h
      cases place with
      | some p =>
        simp only
        split
        · exact viaEnqueue _ _ _ _ (fun e => absurd e hxr) (fun _ => h)
        · exact viaEnqueue _ _ _ _ (fun e => absurd e hxr) (fun _ => h)
      | none => exact viaEnqueue _ _ _ _ (fun e => absurd e hxr) (fun _ => h)
    · exact h
  | settle x =>
    simp only [step]
    split
    · exact viaRelease _ _ h
    · exact h
  | overrun x =>
    simp only [step]
    split
    · exact viaRelease _ _ h
    · exact h
  | yieldSlot x =>
    simp only [step]
    split
    · rename_i used hx
      split
      · refine viaEnqueue _ _ _ _ ?_ (fun _ => viaRelease _ _ h)
        rintro rfl
        rw [hx] at h
        simpa [started] using h
      · exact h
    · exact h

/-- Once a run has taken a slot, no schedule makes it wait again with its old count. -/
theorem started_stays {L : Limits} (r : RunId) (u : Nat) :
    ∀ (schedule : List Input) (s : State), started u (s.phase r) = true →
      started u (((system L).runFrom s schedule).1.phase r) = true := by
  intro schedule
  induction schedule with
  | nil => intro s h; exact h
  | cons i rest ih => intro s h; exact ih (step L s i).1 (started_step s i r u h)

/-- One input, any kind: a waiting run starts or keeps its place, whatever arrives, yields or holds
a place behind it, and an input that serves it moves it forward or starts it. -/
theorem waiting_step {L : Limits} {s : State} {r : RunId} {u k : Nat} (h : Inv L s) (i : Input)
    (member : r ∈ s.pending) (position : s.pending.idxOf r ≤ k) (hr : s.phase r = .waiting u) :
    let after := (step L s i).1
    started u (after.phase r) = true ∨
      (r ∈ after.pending ∧ after.phase r = .waiting u ∧ after.pending.idxOf r ≤ k ∧
        (Serves L r s i = true → after.pending.idxOf r + 1 ≤ k)) := by
  have stays : ∀ i, Serves L r s i = false → (step L s i).1 = s →
      started u ((step L s i).1.phase r) = true ∨
        (r ∈ (step L s i).1.pending ∧ (step L s i).1.phase r = .waiting u ∧
          (step L s i).1.pending.idxOf r ≤ k ∧
          (Serves L r s i = true → (step L s i).1.pending.idxOf r + 1 ≤ k)) := by
    intro i idle same
    rw [same]
    exact Or.inr ⟨member, hr, position, by simp [idle]⟩
  have ends : ∀ x n, s.phase x = .running n →
      started u ((release L s x).1.phase r) = true ∨
        (r ∈ (release L s x).1.pending ∧ (release L s x).1.phase r = .waiting u ∧
          (release L s x).1.pending.idxOf r ≤ k ∧
          ((s.free x).slotsHeld r.account = 0 →
            (release L s x).1.pending.idxOf r + 1 ≤ k)) := by
    intro x n hx
    rcases release_moves_forward h hx hr member position with run | wait
    · left; simp [run, started]
    · exact Or.inr wait
  cases i with
  | openPlace p =>
    simp only [step]
    split
    · exact Or.inr ⟨member, hr, position, by simp [Serves, Frees]⟩
    · split <;> exact Or.inr ⟨member, hr, position, by simp [Serves, Frees]⟩
  | closePlace p =>
    simp only [step]
    split <;> exact Or.inr ⟨member, hr, position, by simp [Serves, Frees]⟩
  | dispatch x place =>
    simp only [step]
    split
    · rename_i absent
      have hxr : x ≠ r := by rintro rfl; rw [absent] at hr; cases hr
      have kept : ∀ (t : State) (shed : Bool), t.pending = s.pending → t.phase = s.phase →
          r ∈ (enqueue L t x 0 shed).1.pending ∧
            (enqueue L t x 0 shed).1.phase r = .waiting u ∧
            (enqueue L t x 0 shed).1.pending.idxOf r ≤ k ∧
            (Serves L r s (.dispatch x place) = true →
              (enqueue L t x 0 shed).1.pending.idxOf r + 1 ≤ k) := by
        intro t shed hp hph
        have := enqueue_keeps_waiting (L := L) (t := t) (shed := shed) (used := 0) (u := u) hxr
          (by rw [hp]; exact member) (by rw [hp]; exact position) (by rw [hph]; exact hr)
        exact ⟨this.1, this.2.2, this.2.1, by simp [Serves, Frees]⟩
      right
      cases place with
      | some p =>
        simp only
        split
        · exact kept _ _ rfl rfl
        · exact kept _ _ rfl rfl
      | none => exact kept _ _ rfl rfl
    · exact Or.inr ⟨member, hr, position, by simp [Serves, Frees]⟩
  | settle x =>
    cases hx : s.phase x with
    | running n => simpa [step, Serves, Frees, hx] using ends x n hx
    | _ => exact stays _ (by simp [Serves, Frees, hx]) (by simp [step, hx])
  | overrun x =>
    cases hx : s.phase x with
    | running n => simpa [step, Serves, Frees, hx] using ends x n hx
    | _ => exact stays _ (by simp [Serves, Frees, hx]) (by simp [step, hx])
  | yieldSlot x =>
    cases hx : s.phase x with
    | running used =>
      have hxr : x ≠ r := by rintro rfl; rw [hx] at hr; cases hr
      have hrx : r ≠ x := Ne.symm hxr
      by_cases usedLt : used < L.maxSlots
      · simp only [step, Serves, Frees, hx, usedLt, decide_true, Bool.true_and, beq_iff_eq,
          ite_true]
        rcases ends x used hx with run | ⟨inQueue, waits, place, served⟩
        · left
          unfold enqueue
          split
          · simpa [start, State.setPhase, hrx] using run
          · split <;> simpa [State.setPhase, hrx] using run
        · right
          have keeps := enqueue_keeps_waiting (L := L) (used := used) (shed := false) hxr inQueue
            (Nat.le_refl _) waits
          exact ⟨keeps.1, keeps.2.2, Nat.le_trans keeps.2.1 place,
            fun hs => Nat.le_trans (Nat.succ_le_succ keeps.2.1) (served hs)⟩
      · exact stays _ (by simp [Serves, Frees, hx, usedLt]) (by simp [step, hx, usedLt])
    | _ => exact stays _ (by simp [Serves, Frees, hx]) (by simp [step, hx])

/-- A run at position `k` of the queue, waiting with `u` slots used, has taken a slot by the time
`k + 1` slots were freed while its account held none, in any schedule and whatever other accounts
send. The schedule must contain those endings. In the code the slot timer (budget plus 5 s grace)
ends every slot the account holds, so its count keeps reaching zero until the run starts; the model
takes that as given. -/
theorem no_starvation (hSlots : 0 < L.maxSlots) (r : RunId) (u : Nat) :
    ∀ (k : Nat) (schedule : List Input) (s : State), Inv L s → r ∈ s.pending →
      s.pending.idxOf r ≤ k → s.phase r = .waiting u → k + 1 ≤ turnsServed L r s schedule →
      started u (((system L).runFrom s schedule).1.phase r) = true := by
  intro k schedule
  induction schedule generalizing k with
  | nil => intro s _ _ _ _ enough; simp [turnsServed] at enough
  | cons i rest ih =>
    intro s h member position hr enough
    have next := inv_step hSlots s i h
    simp only [turnsServed] at enough
    change started u (((system L).runFrom (step L s i).1 rest).1.phase r) = true
    rcases waiting_step (L := L) h i member position hr with run | ⟨inQueue, waits, place, served⟩
    · exact started_stays r u rest _ run
    · by_cases serves : Serves L r s i = true
      · have := served serves
        simp only [serves, ite_true] at enough
        exact ih (k - 1) _ next inQueue (by omega) waits (by omega)
      · simp only [serves, Bool.false_eq_true, ite_false] at enough
        exact ih k _ next inQueue place waits (by omega)

/-- `no_starvation` in the general shape of `Spec.Progress`. -/
theorem progress (hSlots : 0 < L.maxSlots) (r : RunId) (u k : Nat) :
    Spec.Progress (system L) (fun _ => True)
      (fun s schedule => k + 1 ≤ turnsServed L r s schedule)
      (fun s => r ∈ s.pending ∧ s.pending.idxOf r = k ∧ s.phase r = .waiting u)
      (fun s => started u (s.phase r) = true) := by
  intro trace _ pending schedule fair
  have h := (inductive_inv hSlots).always _ ⟨trace, rfl⟩
  exact no_starvation hSlots r u k schedule _ h pending.1 (Nat.le_of_eq pending.2.1) pending.2.2 fair

/-- Limits where a run can yield once. -/
def yieldOnce : Limits := { maxWorkers := 1, maxPending := 2, maxSlots := 2 }

/-- "Out of the queue" is not the property: with yields allowed, run 1 starts after one ending and
then waits again after its own yield. `no_starvation` therefore says the run has taken a slot. -/
theorem started_run_can_wait_again :
    ((system yieldOnce).runFrom ((system yieldOnce).final [.dispatch 0 none, .dispatch 1 none,
      .dispatch 2 none]) [.settle 0, .yieldSlot 1]).1.phase 1 = .waiting 1 := by decide

/-- The queue does start runs: soundness and bounds above are not true only because nothing runs. -/
theorem non_vacuous (hWorkers : 0 < L.maxWorkers) :
    Spec.NonVacuous (system L) (fun _ => True) (fun e => ∃ r slot, e = .started r slot) := by
  refine ⟨[.dispatch 0 none], trivial, .started 0 1, ?_, 0, 1, rfl⟩
  simp [System.effects, System.runFrom, system, step, State.empty, enqueue, start, hWorkers,
    State.slotsHeld, accountSlots_pos]
  exact List.mem_append_left _ (List.mem_singleton.2 rfl)

end Spec.Workers
