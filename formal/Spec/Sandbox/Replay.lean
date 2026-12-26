import Lean.Data.Json
import Spec.Sandbox.Model
import Spec.Sandbox.Cutover.Replay
import Spec.Sandbox.Lifecycle.Replay

namespace Spec.Sandbox.Replay
open Lean

/-- Exhaustive capability flags and directed lexical vectors, independent of TypeScript. -/
def rules : IO Unit := do
  for p in providers do
    IO.println (Json.mkObj [("kind", "provider"), ("provider", toJson (providerName p)),
      ("holds", toJson (mountsWorkspace p)), ("capabilities", toJson (capabilities p))]).compress
  for path in ["", ".", "/", "a", " a/b ", "/a//./b/", "../a", "a/../b", "a/..",
      "..", "...", "a..b", "a\\..\\b", "/a/%2e%2e/b", "//./", "link/target", " /a/./b﻿", " ../a ", "​a​"] do
    IO.println (Json.mkObj [("kind", "path"), ("path", toJson path),
      ("expected", toJson (lexicalPath path))]).compress
  for occupied in [false, true] do
    for previous in [none, some "", some "one", some "two"] do
      for incoming in [none, some "", some "one", some "two"] do
        for force in [false, true] do
          IO.println (Json.mkObj [("kind", "hello"), ("occupied", toJson occupied),
            ("previous", toJson previous), ("incoming", toJson incoming), ("force", toJson force),
            ("expected", toJson (acceptsHello occupied previous incoming force))]).compress
  for attached in [[], [1], [1, 2], [2, 1]] do
    for requested in [none, some 1, some 2, some 3] do
      IO.println (Json.mkObj [("kind", "computer"), ("attached", toJson attached),
        ("requested", toJson requested), ("expected", toJson (selectComputer attached requested))]).compress
      for mounted in [false, true] do
        IO.println (Json.mkObj [("kind", "bash"), ("attached", toJson attached), ("mounted", toJson mounted),
          ("requested", toJson requested), ("expected", toJson (selectBash attached mounted requested))]).compress
  -- Two sweeps with no usable credentials; between them another run may take the key, which it
  -- can only while the hand-back did not land.
  for retained in [false, true] do
    for kept in [false, true] do
      for take in (if retained then [false] else [false, true]) do
        let (s1, first) := cleanupStep {} (.sweep true true true false false retained kept)
        let s2 := if take then (cleanupStep s1 .takeKey).1 else s1
        let (s3, second) := cleanupStep s2 (.sweep true true true false false true true)
        IO.println (Json.mkObj [("kind", "cleanup"), ("retained", toJson retained),
          ("kept", toJson kept), ("take", toJson take), ("first", toJson first),
          ("second", toJson second), ("row", toJson s3.row), ("mirror", toJson s3.mirror),
          ("physical", toJson s3.physical)]).compress

/-- `cutover <count> <length> <seed>` prints the switch to the file server, `lifecycle` with the same a workspace's
deletes, restores and forks, nothing the rules above. -/
def run (args : List String) : IO Unit := do
  match args with
  | ["cutover", count, length, seed] => Cutover.Replay.run count.toNat! length.toNat! seed.toNat!
  | ["lifecycle", count, length, seed] => Lifecycle.Replay.run count.toNat! length.toNat! seed.toNat!
  | _ => rules

end Spec.Sandbox.Replay
