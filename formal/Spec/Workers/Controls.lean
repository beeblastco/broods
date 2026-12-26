import Spec.Workers.Theorems

/-!
Controls, checked by the kernel: each breaks the queue in one way and proves the matching theorem
false for the broken queue. So the theorems are not true of everything, and they detect that fault.
-/

namespace Spec.Workers.Controls

/-- Limits small enough to break by hand. -/
def tiny : Limits :=
  { maxWorkers := 1, maxPending := 1, maxSlots := 1 }

/-- A queue whose dispatch ignores the slot limit. -/
def noLimitStep (L : Limits) (s : State) : Input → State × List Effect
  | .dispatch r _ => start s r 0
  | i => step L s i

/-- `slots_bounded` fails without the limit check. -/
theorem no_limit_breaks_slots_bounded :
    ¬ Spec.Always { system tiny with step := noLimitStep tiny } (fun s => s.active ≤ tiny.maxWorkers) := by
  intro holds
  have broken := holds _ ⟨[.dispatch 0 none, .dispatch 1 none], rfl⟩
  exact absurd broken (by decide)

/-- A queue whose dispatch checks the pod's slots and not the account's. -/
def noAccountLimitStep (L : Limits) (s : State) : Input → State × List Effect
  | .dispatch r _ => if s.active < L.maxWorkers then start s r 0 else (s, [])
  | i => step L s i

/-- `no_account_fills_the_pod` fails without the account's limit: one account takes both slots. -/
theorem no_account_limit_breaks_no_account_fills_the_pod :
    ¬ Spec.Always { system { tiny with maxWorkers := 2 } with
        step := noAccountLimitStep { tiny with maxWorkers := 2 } }
      (fun s => ∀ a, s.slotsHeld a < 2) := by
  intro holds
  have broken := holds _ ⟨[.dispatch 0 none, .dispatch 1 none], rfl⟩
  exact absurd (broken 0) (by decide)

/-- A queue whose release forgets to hand the slot to the next run. -/
def noHandoffStep (L : Limits) (s : State) : Input → State × List Effect
  | .settle r =>
    match s.phase r with
    | .running _ => (s.free r, [])
    | _ => (s, [])
  | i => step L s i

/-- `work_conserving` fails without the hand-off: the run in the queue stalls with a free slot. -/
theorem no_handoff_breaks_work_conserving :
    ¬ Spec.Always { system tiny with step := noHandoffStep tiny }
      (fun s => ∀ w ∈ s.pending, s.active < tiny.maxWorkers →
        tiny.accountSlots ≤ s.slotsHeld w.account) := by
  intro holds
  have broken := holds _ ⟨[.dispatch 0 none, .dispatch 1 none, .settle 0], rfl⟩
  exact absurd (broken 1 (by decide) (by decide)) (by decide)

/-- `release` in arrival order, whoever holds the slots. -/
def fifoRelease (s : State) (r : RunId) : State × List Effect :=
  match s.pending with
  | [] => (s.free r, [])
  | next :: rest =>
    match s.phase next with
    | .waiting used => start ((s.free r).withPending rest) next used
    | _ => ((s.free r).withPending rest, [])

/-- `freed_slot_goes_to_fewest` fails in arrival order: account 0 still holds one slot and gets the
freed one too, while run 4 of account 2, which holds none, waits. -/
theorem fifo_breaks_freed_slot_goes_to_fewest :
    ¬ ∀ (s : State) (x n : RunId) (slot : Nat), Effect.started n slot ∈ (fifoRelease s x).2 →
      ∀ w ∈ s.pending, (s.free x).slotsHeld n.account ≤ (s.free x).slotsHeld w.account := by
  intro holds
  let L : Limits := { maxWorkers := 3, maxPending := 2, maxSlots := 1 }
  have broken := holds ((system L).final
    [.dispatch 0 none, .dispatch 1 none, .dispatch 2 none, .dispatch { id := 3, account := 1 } none,
      .dispatch { id := 4, account := 2 } none]) 0 2 1
    (by decide) { id := 4, account := 2 } (by decide)
  exact absurd broken (by decide)

/-- A queue that treats a yielding run as sheddable. -/
def shedOnYieldStep (L : Limits) (s : State) : Input → State × List Effect
  | .yieldSlot r =>
    match s.phase r with
    | .running used =>
      let freed := release L s r
      let queued := enqueue L freed.1 r used true
      (queued.1, freed.2 ++ queued.2)
    | _ => (s, [])
  | i => step L s i

/-- `shed_only_unplaced_first_dispatch` fails if a yield can be shed: a run that held its lease and already
did work would be dropped mid-turn. The trace reaches it through the capacity slack that
`capacity_bounded` documents. -/
theorem shed_on_yield_drops_a_live_run :
    ¬ ∀ trace, Effect.refused 0 ∉
      ({ system tiny with step := shedOnYieldStep tiny } : Spec.System).effects trace := by
  intro holds
  apply holds [.openPlace 1, .openPlace 2, .dispatch 0 none, .dispatch 1 (some 1), .yieldSlot 0]
  show Effect.refused 0 ∈ ([.started 0 1, .started 1 1, .refused 0] : List Effect)
  decide

end Spec.Workers.Controls
