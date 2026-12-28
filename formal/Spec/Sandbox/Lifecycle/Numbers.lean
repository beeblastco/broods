import Spec.Statements

/-!
The number that a workspace's row gives each delete, purge and restore, when the row may lose it: going back to
the version before the file system takes it off, and a database backup holds an older one. The file server
keeps the highest it took and refuses a lower one. Mirrors `raisedFence` in `workspace/configs.ts`.
-/

namespace Spec.Sandbox.Lifecycle.Numbers

/-- One raise, at this time of Convex's clock. `left` is what a loss right before it left of the number. -/
structure Raise where
  now : Nat
  left : Option Nat := none
  deriving DecidableEq, Repr

structure State where
  row : Nat := 0
  /-- The highest that the disks took. -/
  disks : Nat := 0
  deriving DecidableEq, Repr

/-- `raisedFence`. -/
def raised (row now : Nat) : Nat := max (row + 1) now

/-- The number the row has as the raise begins. -/
def State.held (s : State) (r : Raise) : Nat := r.left.getD s.row

def after (raise : Nat → Nat → Nat) (s : State) (r : Raise) : State :=
  let number := raise (s.held r) r.now
  { row := number, disks := max number s.disks }

/-- How many of the raises the disks refuse. -/
def refusals (raise : Nat → Nat → Nat) : State → List Raise → Nat
  | _, [] => 0
  | s, r :: rest =>
    (if raise (s.held r) r.now < s.disks then 1 else 0) + refusals raise (after raise s r) rest

/-- After a loss the clock is past every number given out. Without one nothing is asked of the clock. -/
def InOrder : State → List Raise → Prop
  | _, [] => True
  | s, r :: rest => (r.left ≠ none → s.disks < r.now) ∧ InOrder (after raised s r) rest

theorem none_refused (raises : List Raise) (s : State) (g : s.disks ≤ s.row) (h : InOrder s raises) :
    refusals raised s raises = 0 := by
  induction raises generalizing s with
  | nil => rfl
  | cons r rest ih =>
    obtain ⟨clock, h⟩ := h
    have above : s.disks < raised (s.held r) r.now := by
      cases e : r.left with
      | none => simp only [raised, State.held, e, Option.getD_none]; omega
      | some n => have := clock (by simp [e]); simp only [raised]; omega
    have next := ih (after raised s r) (by simp only [after]; omega) h
    simp only [refusals, next, Nat.not_lt.mpr (Nat.le_of_lt above)]
    rfl

/-! The clock taken out. -/

/-- Two deletes and restores, the loss, then a delete, a restore and a purge. -/
def goneBack : List Raise := [⟨100, none⟩, ⟨101, none⟩, ⟨102, none⟩, ⟨103, none⟩, ⟨200, some 0⟩, ⟨201, none⟩, ⟨202, none⟩]

theorem lost_number_is_passed : refusals raised {} goneBack = 0 := by decide

theorem counting_on_is_refused : refusals (fun row _ => row + 1) {} goneBack = 3 := by decide

end Spec.Sandbox.Lifecycle.Numbers
