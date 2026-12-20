---
paths:
  - "verification/**"
  - "formal/**"
---

# verification and formal

`verification/` holds Lean 4 models of Broods contracts with machine-checked proofs (core Lean only, no Mathlib); each model's header names the TypeScript it mirrors. `formal/` is a second spec of the runtime, written from code without reading `verification/`; `formal/AUTHORING.md` says how to extend it. Run commands: the `verify` skill.

- Change mirrored code, update its model in the same PR. `mirrors.json` pins a hash of each mirrored TypeScript symbol; `bun verification/drift.ts` fails on a change. Read the model against the new code, `lake build`, then `bun verification/drift.ts --write`.
- Humans read `statements.txt`, not proofs. `lake env lean Statements.lean` fails when a theorem's statement changes, so a weakened theorem shows in the diff. An intended change: `STATEMENTS=write lake env lean Statements.lean`, and say why in the PR.
- An oracle disagreement (Lean model run against the TypeScript on generated inputs) is a finding. Never edit either side to make them agree.
- Every property must be able to fail: keep an `example` that a broken variant violates, and one whose hypotheses can hold. `example ... := by decide` blocks are findings; fixing the code flips the example.
- No `sorry`, no `native_decide`, no new `axiom`; the audit at the end of `Broods.lean` fails otherwise.
- Concurrency and timing go in Lean as a `Step` relation with one constructor per atomic step and an inductive invariant. No TLA+.
