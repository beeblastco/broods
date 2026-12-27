import Spec.Twin
import Spec.Access.Twins.Crypto

/-!
JavaScript semantics the agent twins share: object access, truthiness, UTF-16 string indexing,
`String(number)`, `JSON.stringify` and SHA-256. Recorded objects arrive with sorted keys, because
`Json.parse` keeps no insertion order, so a twin whose text depends on key order must say so.
-/

namespace Spec.Agent.Js

open Lean

/-- `value[key]`, with a missing key read as null. -/
def get (value : Json) (key : String) : Json :=
  match value.getObjVal? key with
  | .ok found => found
  | .error _ => .null

/-- Whether the key was present in the recorded object, which means it was not `undefined`. -/
def has (value : Json) (key : String) : Bool :=
  match value.getObjVal? key with
  | .ok _ => true
  | .error _ => false

/-- The value when it is a string. -/
def str? : Json → Option String
  | .str text => some text
  | _ => none

/-- The value when it is a number. -/
def num? : Json → Option JsonNumber
  | .num number => some number
  | _ => none

/-- The array's items, or nothing when it is not an array. -/
def items : Json → List Json
  | .arr items => items.toList
  | _ => []

/-- `typeof value === "object"` for a non-null, non-array value. -/
def isObj : Json → Bool
  | .obj _ => true
  | _ => false

/-- `Array.isArray(value)`. -/
def isArr : Json → Bool
  | .arr _ => true
  | _ => false

/-- `value && typeof value === "object"`, which arrays also satisfy. -/
def isObjectLike : Json → Bool
  | .obj _ => true
  | .arr _ => true
  | _ => false

/-- The object's entries in key order. -/
def entries : Json → List (String × Json)
  | .obj fields => fields.toList
  | _ => []

/-- `Object.keys(value)` in key order. -/
def keys (value : Json) : List String :=
  (entries value).map Prod.fst

/-- JavaScript truthiness. -/
def truthy : Json → Bool
  | .null => false
  | .bool flag => flag
  | .num number => number.mantissa != 0
  | .str text => !text.isEmpty
  | _ => true

/-- `{ key: value }` when the value is present, else nothing, for building an object. -/
def field (key : String) : Option Json → List (String × Json)
  | some value => [(key, value)]
  | none => []

/-- `...(value[key] !== undefined ? { [key]: value[key] } : {})`. -/
def copied (value : Json) (key : String) : List (String × Json) :=
  match value.getObjVal? key with
  | .ok found => [(key, found)]
  | .error _ => []

/-- `...(value[key] ? { [key]: value[key] } : {})`. -/
def copiedIfTruthy (value : Json) (key : String) : List (String × Json) :=
  let found := get value key
  if truthy found then [(key, found)] else []

/-- `{ ...base, ...fields }`, where a later field replaces an earlier one. -/
def spread (base : Json) (fields : List (String × Json)) : Json :=
  Json.mkObj (entries base ++ fields)

/-- `{ ...value }` without the named keys. -/
def without (value : Json) (names : List String) : Json :=
  Json.mkObj ((entries value).filter fun entry => !names.contains entry.fst)

/-- A whole number, as a `Json` value. -/
def nat (value : Nat) : Json :=
  .num (JsonNumber.mk (Int.ofNat value) 0)

/-- The number when it is a non-negative integer. -/
def natOf? : Json → Option Nat
  | .num ⟨mantissa, 0⟩ => if mantissa ≥ 0 then some mantissa.toNat else none
  | _ => none

/-- The whole number's value as an integer, when it is one. -/
def intOf? : Json → Option Int
  | .num ⟨mantissa, 0⟩ => some mantissa
  | _ => none

/-- `a >= b` on decimals, exactly. -/
def numGe (a b : JsonNumber) : Bool :=
  a.mantissa * (10 : Int) ^ b.exponent ≥ b.mantissa * (10 : Int) ^ a.exponent

/-- `a > 0`. -/
def numPositive (a : JsonNumber) : Bool :=
  a.mantissa > 0

/-- Code units a character takes in a JavaScript string. -/
def units (c : Char) : Nat :=
  if c.toNat > 0xFFFF then 2 else 1

/-- `text.length`. -/
def length (text : String) : Nat :=
  text.toList.foldl (fun total c => total + units c) 0

/-- The characters of the first `count` code units; a pair cut in half is dropped. -/
def takeUnits : List Char → Nat → List Char
  | [], _ => []
  | c :: rest, count =>
    if units c ≤ count then c :: takeUnits rest (count - units c) else []

/-- The characters after the first `count` code units. -/
def dropUnits : List Char → Nat → List Char
  | [], _ => []
  | c :: rest, count =>
    if count = 0 then c :: rest else dropUnits rest (count - min count (units c))

/-- `text.slice(0, count)`. -/
def take (text : String) (count : Nat) : String :=
  String.ofList (takeUnits text.toList count)

/-- `text.slice(count)`. -/
def drop (text : String) (count : Nat) : String :=
  String.ofList (dropUnits text.toList count)

/-- ECMAScript TrimString WhiteSpace and LineTerminator code points. -/
def isSpace (c : Char) : Bool :=
  [9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197,
    8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279].contains c.toNat

/-- `text.trimStart()`. -/
def trimStart (text : String) : String :=
  String.ofList (text.toList.dropWhile isSpace)

/-- `text.trimEnd()`. -/
def trimEnd (text : String) : String :=
  String.ofList (text.toList.reverse.dropWhile isSpace).reverse

/-- `text.trim()`. -/
def trim (text : String) : String :=
  trimEnd (trimStart text)

/-- `text.startsWith(prefix)`. -/
def startsWith (text pre : String) : Bool :=
  pre.isPrefixOf text

/-- `text.endsWith(suffix)`. -/
def endsWith (text suffix : String) : Bool :=
  suffix.toList.reverse.isPrefixOf text.toList.reverse

/-- `text.includes(part)`. -/
def includes (text part : String) : Bool :=
  (text.splitOn part).length > 1 || part.isEmpty

/-- `value` as lowercase hex, padded to `width` digits. -/
def hexPad (width value : Nat) : String :=
  let digits := (Nat.toDigits 16 value)
  String.ofList (List.replicate (width - digits.length) '0' ++ digits)

private def escapeChar (c : Char) : String :=
  match c with
  | '"' => "\\\""
  | '\\' => "\\\\"
  | '\n' => "\\n"
  | '\r' => "\\r"
  | '\t' => "\\t"
  | '\x08' => "\\b"
  | '\x0c' => "\\f"
  | _ => if c.toNat < 0x20 then "\\u" ++ hexPad 4 c.toNat else c.toString

/-- `JSON.stringify(text)`. -/
def quote (text : String) : String :=
  "\"" ++ String.join (text.toList.map escapeChar) ++ "\""

/-- `String(number)` for a number the recorder printed as JSON. -/
def numText (number : JsonNumber) : String :=
  let negative := number.mantissa < 0
  let raw := (Nat.toDigits 10 number.mantissa.natAbs)
  let digits := (raw.reverse.dropWhile (· == '0')).reverse
  -- value = 0.digits × 10^point
  let point : Int := (raw.length : Int) - (number.exponent : Int)
  let count := digits.length
  let body :=
    if number.mantissa == 0 then "0"
    else if point > 21 then
      let exponentText := (point - 1).toNat.repr
      let rest := digits.drop 1
      String.ofList (digits.take 1) ++
        (if rest.isEmpty then "" else "." ++ String.ofList rest) ++ "e+" ++ exponentText
    else if point > 0 && point.toNat ≥ count then
      String.ofList (digits ++ List.replicate (point.toNat - count) '0')
    else if point > 0 then
      String.ofList (digits.take point.toNat) ++ "." ++ String.ofList (digits.drop point.toNat)
    else if point > -6 then
      "0." ++ String.ofList (List.replicate (-point).toNat '0' ++ digits)
    else
      let rest := digits.drop 1
      String.ofList (digits.take 1) ++
        (if rest.isEmpty then "" else "." ++ String.ofList rest) ++ "e-" ++ (1 - point).toNat.repr
  if negative then "-" ++ body else body

/-- `String(value)` for a primitive, where a recorded null reads as `null`. -/
def primitiveText : Json → String
  | .null => "null"
  | .bool flag => if flag then "true" else "false"
  | .num number => numText number
  | .str text => text
  | .arr _ => "[object Array]"
  | .obj _ => "[object Object]"

/-- `${value}` where a missing value reads `undefined`. -/
def template (value : Json) : String :=
  match value with
  | .null => "undefined"
  | other => primitiveText other

/-- `createHash("sha256").update(text).digest("hex")`. -/
def sha256Hex (text : String) : String :=
  Spec.Access.Crypto.hex (Spec.Access.Crypto.sha256 (Spec.Access.Crypto.utf8 text))

/-- `conform.ts` crashes on a twin whose output is JSON null, so a null result stays uncompared. -/
def nullComparable : Bool := true

/-- The twin with a null result reported as uncompared, unless `nullComparable` is set. -/
def comparable (twin : Spec.Twin) : Spec.Twin :=
  { twin with
    run := fun args =>
      match twin.run args with
      | .null => if nullComparable then .null else Twin.unsupported "conform.ts cannot compare null"
      | output => output }

end Spec.Agent.Js
