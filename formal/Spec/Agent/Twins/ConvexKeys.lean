import Spec.Twin

/-! Twins' model of `apps/core/src/shared/convex/keys.ts`: the keys Convex refuses and their escape. -/

namespace Spec.ConvexKeys
open Lean

/-- A key Convex refuses: a leading `$`, a character outside printable ASCII, or over 1,024. -/
def refusedKey (key : String) : Bool :=
  key.startsWith "$" || key.length > 1024 || key.any (fun c => c.toNat < 0x20 || c.toNat > 0x7e)

/-- A key that makes `escapedKeys` rename its object: a refused key, or one starting with `~`. -/
def escapedKey (key : String) : Bool := refusedKey key || key.startsWith "~"

/-- A key or string holding U+FFFD, which a lone surrogate also parses to, so the model cannot tell
the two apart. -/
def replacementIn : Nat → Json → Bool
  | 0, _ => false
  | _ + 1, .str text => text.any (· == '\uFFFD')
  | fuel + 1, .arr items => items.any (replacementIn fuel)
  | fuel + 1, .obj kvs => kvs.toList.any fun (key, item) => key.any (· == '\uFFFD') || replacementIn fuel item
  | _ + 1, _ => false

/-- An object `escapedKeys` renames that has two or more keys. Their names are listed in the
object's key order, which a plain recording parsed into Lean does not keep. -/
def nameOrderLostIn : Nat → Json → Bool
  | 0, _ => false
  | fuel + 1, .arr items => items.any (nameOrderLostIn fuel)
  | fuel + 1, .obj kvs =>
    (kvs.size > 1 && kvs.toList.any (escapedKey ·.1)) || kvs.toList.any (nameOrderLostIn fuel ·.2)
  | _ + 1, _ => false

/-- `holdsKey` over a plain recording, which is raw JSON. -/
def holdsKeyIn (pattern : String → Bool) : Nat → Json → Bool
  | 0, _ => false
  | fuel + 1, .arr items => items.any (holdsKeyIn pattern fuel)
  | fuel + 1, .obj kvs => kvs.toList.any fun (key, item) => pattern key || holdsKeyIn pattern fuel item
  | _ + 1, _ => false

def holdsRefusedKeyIn (fuel : Nat) (value : Json) : Bool := holdsKeyIn refusedKey fuel value

/-- `escapedKeys`: an object holding an escaped key becomes `{"~": "<JSON of its keys>", "~0": ...}`. -/
def escapedKeysIn : Nat → Json → Json
  | 0, value => value
  | fuel + 1, .arr items => .arr (items.map (escapedKeysIn fuel))
  | fuel + 1, .obj kvs =>
    let entries := kvs.toList.map fun (key, item) => (key, escapedKeysIn fuel item)
    if kvs.toList.any (escapedKey ·.1) then
      Json.mkObj (("~", .str (Json.arr (entries.map (Json.str ·.1)).toArray).compress) ::
        entries.zipIdx.map fun ((_, item), index) => (s!"~{index}", item))
    else Json.mkObj entries
  | _ + 1, value => value

/-- The names `escapedKeys` listed, when `kvs` is exactly its shape. -/
def escapedNames (kvs : List (String × Json)) : Option (List String) := do
  let .str listed ← kvs.lookup "~" | none
  let .ok (.arr names) := Json.parse listed | none
  let names ← names.toList.mapM (·.getStr?.toOption)
  let indexed := (List.range names.length).all fun index => (kvs.lookup s!"~{index}").isSome
  if kvs.length == names.length + 1 && indexed then some names else none

/-- `restoredKeys`: an object not in `escapedKeys`' exact shape keeps its keys. -/
def restoredKeysIn : Nat → Json → Json
  | 0, value => value
  | fuel + 1, .arr items => .arr (items.map (restoredKeysIn fuel))
  | fuel + 1, .obj kvs =>
    let entries := kvs.toList
    match escapedNames entries with
    | some names => Json.mkObj (names.zipIdx.map fun (name, index) =>
        (name, restoredKeysIn fuel ((entries.lookup s!"~{index}").getD .null)))
    | none => Json.mkObj (entries.map fun (key, item) => (key, restoredKeysIn fuel item))
  | _ + 1, value => value

/-- `storableValue`: escaped when it holds an escaped key. -/
def storableValueIn (fuel : Nat) (value : Json) : Json :=
  if holdsKeyIn escapedKey fuel value then escapedKeysIn fuel value else value

end Spec.ConvexKeys
