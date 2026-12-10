import Spec.Twin

/-! Twins' model of `apps/core/src/shared/convex/keys.ts`: the keys Convex refuses and their escape. -/

namespace Spec.ConvexKeys
open Lean

/-- A key Convex refuses: a leading `$`, a character outside printable ASCII, or over 1,024. -/
def refusedKey (key : String) : Bool :=
  key.startsWith "$" || key.length > 1024 || key.any (fun c => c.toNat < 0x20 || c.toNat > 0x7e)

/-- A key `escapedKeys` moves into pairs: a refused key, or one starting with `~`. -/
def pairedKey (key : String) : Bool := refusedKey key || key.startsWith "~"

/-- A key or string holding U+FFFD, which a lone surrogate also parses to, so the model cannot tell
the two apart. -/
def replacementIn : Nat → Json → Bool
  | 0, _ => false
  | _ + 1, .str text => text.any (· == '\uFFFD')
  | fuel + 1, .arr items => items.any (replacementIn fuel)
  | fuel + 1, .obj kvs => kvs.toList.any fun (key, item) => key.any (· == '\uFFFD') || replacementIn fuel item
  | _ + 1, _ => false

/-- An object `escapedKeys` turns into two or more pairs. Their order is the object's key order,
which a plain recording parsed into Lean does not keep. -/
def pairOrderLostIn : Nat → Json → Bool
  | 0, _ => false
  | fuel + 1, .arr items => items.any (pairOrderLostIn fuel)
  | fuel + 1, .obj kvs =>
    (kvs.size > 1 && kvs.toList.any (pairedKey ·.1)) || kvs.toList.any (pairOrderLostIn fuel ·.2)
  | _ + 1, _ => false

/-- `holdsKey` over a plain recording, which is raw JSON. -/
def holdsKeyIn (pattern : String → Bool) : Nat → Json → Bool
  | 0, _ => false
  | fuel + 1, .arr items => items.any (holdsKeyIn pattern fuel)
  | fuel + 1, .obj kvs => kvs.toList.any fun (key, item) => pattern key || holdsKeyIn pattern fuel item
  | _ + 1, _ => false

def holdsRefusedKeyIn (fuel : Nat) (value : Json) : Bool := holdsKeyIn refusedKey fuel value

/-- `escapedKeys`: an object holding a paired key becomes `{"~": [[key, value], ...]}`. -/
def escapedKeysIn : Nat → Json → Json
  | 0, value => value
  | fuel + 1, .arr items => .arr (items.map (escapedKeysIn fuel))
  | fuel + 1, .obj kvs =>
    let entries := kvs.toList.map fun (key, item) => (key, escapedKeysIn fuel item)
    if kvs.toList.any (pairedKey ·.1) then
      Json.mkObj [("~", .arr (entries.map fun (key, item) => Json.arr #[.str key, item]).toArray)]
    else Json.mkObj entries
  | _ + 1, value => value

/-- `restoredKeys`: only an object whose one key is `~` holding pairs changes. -/
def restoredKeysIn : Nat → Json → Json
  | 0, value => value
  | fuel + 1, .arr items => .arr (items.map (restoredKeysIn fuel))
  | fuel + 1, .obj kvs =>
    match kvs.toList with
    | [("~", .arr pairs)] =>
      Json.mkObj (pairs.toList.map fun pair =>
        ((pair.getArrVal? 0).toOption.bind (·.getStr?.toOption) |>.getD "",
          restoredKeysIn fuel ((pair.getArrVal? 1).toOption.getD .null)))
    | entries => Json.mkObj (entries.map fun (key, item) => (key, restoredKeysIn fuel item))
  | _ + 1, value => value

/-- `storableValue`: escaped when it holds a paired key. -/
def storableValueIn (fuel : Nat) (value : Json) : Json :=
  if holdsKeyIn pairedKey fuel value then escapedKeysIn fuel value else value

end Spec.ConvexKeys
