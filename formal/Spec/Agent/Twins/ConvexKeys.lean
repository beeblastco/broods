import Spec.Twin
import Spec.Config.Twins.Js

/-! Twins' model of `apps/core/src/shared/convex/keys.ts`: the keys Convex refuses and their escape. -/

namespace Spec.ConvexKeys
open Lean

/-- A key Convex refuses: a leading `$`, a character outside printable ASCII, or over 1,024. -/
def refusedKey (key : String) : Bool :=
  key.startsWith "$" || key.length > 1024 || key.any (fun c => c.toNat < 0x20 || c.toNat > 0x7e)

/-- The names `escapedKeys` listed, when `kvs` is exactly its shape. -/
def escapedNames (kvs : List (String × Json)) : Option (List String) := do
  let .str listed ← kvs.lookup "~" | none
  let .ok (.arr names) := Json.parse listed | none
  let names ← names.toList.mapM (·.getStr?.toOption)
  let indexed := (List.range names.length).all fun index => (kvs.lookup s!"~{index}").isSome
  let distinct := names.all fun name => names.count name == 1
  if kvs.length == names.length + 1 && distinct && indexed then some names else none

/-- `restoredRoot`: the top-level fields as `restoredKeys` reads them, their values as stored. -/
def restoredRootIn : Nat → Json → Json
  | 0, value => value
  | fuel + 1, .obj kvs =>
    match escapedNames kvs.toList with
    | some names => restoredRootIn fuel (Json.mkObj (names.zipIdx.map fun (name, index) =>
        (name, (kvs.toList.lookup s!"~{index}").getD .null)))
    | none => .obj kvs
  | _ + 1, value => value

/-- An object `escapedKeys` renames: one holding a refused key, or one already in its shape. -/
def renamedObj (kvs : List (String × Json)) : Bool :=
  kvs.any (refusedKey ·.1) || (escapedNames kvs).isSome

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
    (kvs.size > 1 && renamedObj kvs.toList) || kvs.toList.any (nameOrderLostIn fuel ·.2)
  | _ + 1, _ => false

/-- `holdsEscape` over a plain recording, which is raw JSON. `named` also counts escaped shapes. -/
def holdsEscapeIn (named : Bool) : Nat → Json → Bool
  | 0, _ => false
  | fuel + 1, .arr items => items.any (holdsEscapeIn named fuel)
  | fuel + 1, .obj kvs =>
    (named && (escapedNames kvs.toList).isSome) ||
      kvs.toList.any fun (key, item) => refusedKey key || holdsEscapeIn named fuel item
  | _ + 1, _ => false

def holdsRefusedKeyIn (fuel : Nat) (value : Json) : Bool := holdsEscapeIn false fuel value

/-- `escapedKeys`: an object it renames becomes `{"~": "<JSON of its keys>", "~0": ...}`. -/
def escapedKeysIn : Nat → Json → Json
  | 0, value => value
  | fuel + 1, .arr items => .arr (items.map (escapedKeysIn fuel))
  | fuel + 1, .obj kvs =>
    let entries := kvs.toList.map fun (key, item) => (key, escapedKeysIn fuel item)
    if renamedObj kvs.toList then
      Json.mkObj (("~", .str ("[" ++ ",".intercalate (entries.map (Spec.Js.quote ·.1)) ++ "]")) ::
        entries.zipIdx.map fun ((_, item), index) => (s!"~{index}", item))
    else Json.mkObj entries
  | _ + 1, value => value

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

/-- `storableValue`: escaped when it holds a refused key or an escaped shape. -/
def storableValueIn (fuel : Nat) (value : Json) : Json :=
  if holdsEscapeIn true fuel value then escapedKeysIn fuel value else value

end Spec.ConvexKeys
