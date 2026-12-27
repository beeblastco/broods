import Broods.Sync

/-!
# External resources

Model of the rows behind a manifest's skills, hooks and MCP servers
(`syncExternalResources` and `pruneExternalResources` in
`packages/convex/cli/httpRoutes.ts`). Skills (S3) are account-wide and keyed by name;
hooks (`accountHooks`) and MCP servers are rows scoped to one stage. Which stage
manages a resource, and which row, is recorded in `cliExternalResources`; a prune
reads those records after the manifest synced and removes rows by the recorded id.
-/

namespace Broods.SyncExternal

open Broods.Sync (Kind)

/-- A `cliExternalResources` row: `stage` records `kind:name` as CLI-managed, as the
row `id` (`externalId`). -/
structure Record where
  stage : Nat
  kind : Kind
  name : Nat
  id : Nat
  deriving DecidableEq, Repr

/-- The name of an external resource. -/
abbrev Key := Kind × Nat

/-- An S3 skill, which belongs to the account. -/
structure Row where
  key : Key
  id : Nat
  deriving DecidableEq, Repr

/-- An active `accountHooks` or `mcp` row of one stage. An account-wide hook, from before
hooks had a stage, is on none, so no sync reads it. -/
structure StageRow where
  stage : Nat
  key : Key
  id : Nat
  deriving DecidableEq, Repr

/-- `externalOwnership(...).owned.skill`: `stage` recorded this very row, and no other stage
records its name. -/
def owned (recs : List Record) (stage : Nat) (row : Row) : Bool :=
  recs.any (fun r => r.stage == stage && (r.kind, r.name) == row.key && r.id == row.id) &&
    !recs.any (fun r => r.stage != stage && (r.kind, r.name) == row.key)

/-- `externalOwnership(...).owned` for a hook or an MCP server: `stage` recorded this very
row. These rows belong to one stage, so another stage's record of the same name is its own
row. -/
def ownedInStage (recs : List Record) (stage : Nat) (row : StageRow) : Bool :=
  recs.any (fun r => r.stage == stage && (r.kind, r.name) == row.key && r.id == row.id)

/-- `syncSkillResources` upserts the declared names (a new row
gets id `fresh`); with prune, `pruneExternalResources` then removes the undeclared skills
this stage alone owns. Runs with prune even when the manifest declares none. -/
def syncSkills (recs : List Record) (stage : Nat) (desired : List Key) (prune : Bool)
    (fresh : Nat) (rows : List Row) : List Row :=
  let upserted := rows ++
    (desired.filter (fun k => !rows.any (·.key == k))).map (fun k => ⟨k, fresh⟩)
  if prune then upserted.filter (fun row => desired.contains row.key || !owned recs stage row)
  else upserted

/-- `syncHookResources` and `syncStageRowsResources` upsert by name within the stage
(`listForStage`); with prune, `pruneExternalResources` then removes the stage's undeclared
rows this stage recorded. Other stages' rows are never read, and a row the dashboard or
config API made is never recorded. -/
def syncStageRows (recs : List Record) (stage : Nat) (desired : List Key) (prune : Bool)
    (fresh : Nat) (rows : List StageRow) : List StageRow :=
  let upserted := rows ++
    (desired.filter fun k => !rows.any (fun r => r.stage == stage && r.key == k)).map
      (⟨stage, ·, fresh⟩)
  if prune then
    upserted.filter (fun row =>
      row.stage != stage || desired.contains row.key || !ownedInStage recs stage row)
  else upserted

/-- `handleManifestSync`: `prepareExternalResources` and `validateManifest` run the
manifest's rules on every declared resource first (`valid`), then every external upsert,
the main manifest sync, and `pruneExternalResources` with the records read at that
point. A manifest the rules refuse throws before the first write. For a project key or an
apply ticket `valid` also needs `assertSkillNamesAllowed` to pass every declared skill:
each is new to the account or one this stage alone records. Checks against live rows stay in the main sync, and an upsert that fails part way, whose written rows are
still recorded, is not modelled here. -/
def syncExternal (recs : List Record) (stage : Nat) (skills : List Key)
    (desired : List Key) (prune valid : Bool) (fresh : Nat) (skillRows : List Row)
    (rows : List StageRow) : List Row × List StageRow :=
  if valid then
    (syncSkills recs stage skills prune fresh skillRows,
      syncStageRows recs stage desired prune fresh rows)
  else (skillRows, rows)

/-! ## Properties -/

/-- A declared name is present after the sync. -/
theorem desired_present {recs : List Record} {stage : Nat} {desired : List Key}
    {prune : Bool} {fresh : Nat} {rows : List Row} {k : Key} (hk : k ∈ desired) :
    ∃ row ∈ syncSkills recs stage desired prune fresh rows, row.key = k := by
  have hup : ∃ row ∈ rows ++
      (desired.filter (fun k => !rows.any (·.key == k))).map (fun k => (⟨k, fresh⟩ : Row)),
      row.key = k := by
    by_cases hr : rows.any (·.key == k) = true
    · obtain ⟨row, hrow, hkey⟩ := List.any_eq_true.mp hr
      exact ⟨row, List.mem_append_left _ hrow, by simpa using hkey⟩
    · exact ⟨⟨k, fresh⟩, List.mem_append_right _
        (List.mem_map.mpr ⟨k, List.mem_filter.mpr ⟨hk, by simpa using hr⟩, rfl⟩), rfl⟩
  obtain ⟨row, hrow, hkey⟩ := hup
  refine ⟨row, ?_, hkey⟩
  cases prune
  · simpa [syncSkills] using hrow
  · simp only [syncSkills, ite_true, List.mem_filter]
    exact ⟨hrow, by simp [hkey, hk]⟩

/-- A prune keeps every row this stage does not solely own. -/
theorem kept_unless_owned {recs : List Record} {stage : Nat} {desired : List Key}
    {prune : Bool} {fresh : Nat} {rows : List Row} {row : Row} (hr : row ∈ rows)
    (ho : owned recs stage row = false) :
    row ∈ syncSkills recs stage desired prune fresh rows := by
  cases prune
  · simp [syncSkills, hr]
  · simp [syncSkills, hr, ho]

/-- Pruning stage A never removes a skill another stage records. -/
theorem prune_keeps_other_stage {recs : List Record} {stage : Nat} {desired : List Key}
    {prune : Bool} {fresh : Nat} {rows : List Row} {row : Row} (hr : row ∈ rows)
    (hother : ∃ r ∈ recs, r.stage ≠ stage ∧ (r.kind, r.name) = row.key) :
    row ∈ syncSkills recs stage desired prune fresh rows := by
  refine kept_unless_owned hr ?_
  obtain ⟨r, hmem, hs, hk⟩ := hother
  have : recs.any (fun r => r.stage != stage && (r.kind, r.name) == row.key) = true :=
    List.any_eq_true.mpr ⟨r, hmem, by simp [hs, hk]⟩
  simp [owned, this]

/-- Nor a row this stage never recorded: one made on the dashboard, also one made
there under a name this stage records. -/
theorem prune_keeps_unrecorded {recs : List Record} {stage : Nat} {desired : List Key}
    {prune : Bool} {fresh : Nat} {rows : List Row} {row : Row} (hr : row ∈ rows)
    (hnone : ∀ r ∈ recs, r.stage = stage → (r.kind, r.name) = row.key → r.id ≠ row.id) :
    row ∈ syncSkills recs stage desired prune fresh rows := by
  refine kept_unless_owned hr ?_
  have : recs.any (fun r => r.stage == stage && (r.kind, r.name) == row.key &&
      r.id == row.id) = false :=
    List.any_eq_false.mpr (fun r hmem h => by
      simp only [Bool.and_eq_true, beq_iff_eq] at h
      exact hnone r hmem h.1.1 h.1.2 h.2)
  simp [owned, this]

/-- After a prune, a row this stage owns is present exactly when its name is declared,
also when the manifest declares none: no skill outlives its record. -/
theorem prune_owned_agrees {recs : List Record} {stage : Nat} {desired : List Key}
    {fresh : Nat} {rows : List Row} {row : Row} (hr : row ∈ rows)
    (ho : owned recs stage row = true) :
    row ∈ syncSkills recs stage desired true fresh rows ↔ row.key ∈ desired := by
  constructor
  · intro h
    simp only [syncSkills, ite_true, List.mem_filter, ho, Bool.not_true, Bool.or_false,
      List.contains_iff_mem] at h
    exact h.2
  · intro hk
    simp only [syncSkills, ite_true, List.mem_filter]
    exact ⟨List.mem_append_left _ hr, by simp [hk]⟩

/-- Syncing the hooks and MCP servers of stage A leaves every other stage's alone. -/
theorem stage_rows_other_stage {recs : List Record} {stage : Nat} {desired : List Key}
    {prune : Bool} {fresh : Nat} {rows : List StageRow} {row : StageRow} (hr : row ∈ rows)
    (hs : row.stage ≠ stage) : row ∈ syncStageRows recs stage desired prune fresh rows := by
  cases prune
  · simp [syncStageRows, hr]
  · simp [syncStageRows, hr, hs]

/-- A prune never removes a hook or MCP server the stage did not record, such as one made on
the dashboard or through the config API, also under a recorded name. -/
theorem stage_rows_prune_keeps_unrecorded {recs : List Record} {stage : Nat} {desired : List Key}
    {prune : Bool} {fresh : Nat} {rows : List StageRow} {row : StageRow} (hr : row ∈ rows)
    (ho : ownedInStage recs stage row = false) :
    row ∈ syncStageRows recs stage desired prune fresh rows := by
  cases prune
  · simp [syncStageRows, hr]
  · simp [syncStageRows, hr, ho]

/-- A prune removes every hook and server the stage recorded and no longer declares, the last
one too. -/
theorem stage_rows_prune_empty {recs : List Record} {stage fresh : Nat} {rows : List StageRow} :
    ∀ row ∈ syncStageRows recs stage [] true fresh rows,
      row.stage ≠ stage ∨ ownedInStage recs stage row = false := by
  intro row h
  simp only [syncStageRows, ite_true, List.mem_filter, List.contains_nil, Bool.or_false,
    Bool.or_eq_true, bne_iff_ne, Bool.not_eq_true'] at h
  exact h.2

/-- A sync that fails validation writes nothing: no upsert, no prune. -/
theorem aborted_keeps {recs : List Record} {stage : Nat} {skills : List Key}
    {desired : List Key} {prune : Bool} {fresh : Nat} {skillRows : List Row}
    {rows : List StageRow} :
    syncExternal recs stage skills desired prune false fresh skillRows rows =
      (skillRows, rows) :=
  rfl

/-! ## Findings, fixed, as executable witnesses -/

/-- `deploy --prune` on stage 1 keeps skill 9, which stage 2 records. -/
example : syncSkills [⟨1, .skill, 5, 50⟩, ⟨2, .skill, 9, 90⟩] 1 [(.skill, 5)] true 0
    [⟨(.skill, 5), 50⟩, ⟨(.skill, 9), 90⟩] = [⟨(.skill, 5), 50⟩, ⟨(.skill, 9), 90⟩] := by
  decide

/-- Stage 1 deploys hook 5, which stage 2 has too, and gets a row of its own. -/
example : syncStageRows [⟨2, .hook, 5, 50⟩] 1 [(.hook, 5)] true 60 [⟨2, (.hook, 5), 50⟩] =
    [⟨2, (.hook, 5), 50⟩, ⟨1, (.hook, 5), 60⟩] := by decide

/-- Removing the last hook prunes its row along with its record, and only on its stage. -/
example : syncStageRows [⟨1, .hook, 5, 50⟩, ⟨2, .hook, 5, 60⟩] 1 [] true 0
    [⟨1, (.hook, 5), 50⟩, ⟨2, (.hook, 5), 60⟩] = [⟨2, (.hook, 5), 60⟩] := by decide

/-- A hook the dashboard recreated under a name stage 1 records is a different row,
so the prune keeps it. -/
example : syncStageRows [⟨1, .hook, 5, 50⟩] 1 [] true 0 [⟨1, (.hook, 5), 51⟩] =
    [⟨1, (.hook, 5), 51⟩] := by decide

/-- `deploy --prune` of an empty manifest removes the MCP server stage 1 recorded and
keeps the one made on the dashboard. -/
example : syncStageRows [⟨1, .mcp, 3, 30⟩] 1 [] true 0
    [⟨1, (.mcp, 3), 30⟩, ⟨1, (.mcp, 4), 40⟩] = [⟨1, (.mcp, 4), 40⟩] := by decide

end Broods.SyncExternal
