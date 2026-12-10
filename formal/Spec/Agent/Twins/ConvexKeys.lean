import Spec.Twin
import Spec.Access.Twins.Js

/-! Twins' model of `apps/core/src/shared/convex/keys.ts`: the keys Convex refuses and their escape. -/

namespace Spec.ConvexKeys
open Lean

/-- A key Convex refuses: a leading `$`, or a character outside printable ASCII. -/
def refusedKey (key : String) : Bool :=
  key.startsWith "$" || key.any (fun c => c.toNat < 0x20 || c.toNat > 0x7e)

/-- `holdsRefusedKey` over a plain recording, which is raw JSON. -/
def holdsRefusedKeyIn : Nat → Json → Bool
  | 0, _ => false
  | fuel + 1, .arr items => items.any (holdsRefusedKeyIn fuel)
  | fuel + 1, .obj kvs => kvs.toList.any fun (key, item) => refusedKey key || holdsRefusedKeyIn fuel item
  | _ + 1, _ => false

/-- Escaped, a refused key and every `~` key become `~` + `encodeURIComponent`. Restored, a `~` key
that is no valid escape stays. -/
def renamedKey (escape : Bool) (key : String) : String :=
  if escape && (refusedKey key || key.startsWith "~") then "~" ++ Spec.Access.Js.encodeURIComponent key
  else if !escape && key.startsWith "~" then
    (Spec.Access.Js.decodeURIComponent (key.drop 1).toString).getD key
  else key

/-- `renamedKeys` over a plain recording, which is raw JSON. -/
def renamedKeysIn (escape : Bool) : Nat → Json → Json
  | 0, value => value
  | fuel + 1, .arr items => .arr (items.map (renamedKeysIn escape fuel))
  | fuel + 1, .obj kvs =>
    Json.mkObj (kvs.toList.map fun (key, item) => (renamedKey escape key, renamedKeysIn escape fuel item))
  | _ + 1, value => value

end Spec.ConvexKeys
