import Spec.Twin

/-!
The recorder's view of JavaScript values that the sandbox wave twins share, `undefined` included.
-/

namespace Spec.Sandbox.Prelude

open Lean Spec

def undef : Json := Twin.undefinedJson

def isUndef (value : Json) : Bool := value == Twin.undefinedJson

def isNullish (value : Json) : Bool := isUndef value || value == .null

def same (a b : Json) : Bool := a.compress == b.compress

def isTrue (value : Json) : Bool := same value (toJson true)

def field (value : Json) (name : String) : Json :=
  (value.getObjVal? name).toOption.getD Twin.undefinedJson

def str (value : Json) : String := value.getStr?.toOption.getD ""

def items (value : Json) : List Json := (value.getArr?.toOption.getD #[]).toList

/-- JavaScript truthiness of a recorded value. -/
def truthy (value : Json) : Bool :=
  match value with
  | .null | .bool false | .str "" => false
  | .num n => n.mantissa != 0
  | other => !isUndef other

def orElse (value fallback : Json) : Json := if isNullish value then fallback else value

end Spec.Sandbox.Prelude
