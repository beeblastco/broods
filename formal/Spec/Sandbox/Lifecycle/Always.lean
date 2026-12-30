import Spec.Kit
import Spec.Sandbox.Lifecycle.Publish

/-! The facts of `Good` hold after every run, and a row that is gone stays gone. -/

namespace Spec.Sandbox.Lifecycle.Proofs

variable {w : World} {s : State}

theorem arrive_row (R : Rules) (w : World) (s : State) (m : Msg) :
    (arrive R w s m).1.row = s.row ∧ (arrive R w s m).1.asked = s.asked := by
  cases m <;> simp only [arrive] <;> repeat' split
  all_goals first | exact ⟨rfl, rfl⟩ | simp [State.set]

theorem of_row {s' : State} {r : Row} (hr : s'.row = some r) (g : Good w s' r)
    (gone : s'.asked = true → s'.phase = none ∨ s'.phase = some .purging) : Inv w s' :=
  ⟨fun r' e => by { rw [hr] at e; cases e; exact g }, gone⟩

theorem of_none {s' : State} (hr : s'.row = none) : Inv w s' :=
  ⟨fun r' e => by { rw [hr] at e; cases e }, fun _ => Or.inl (by simp [State.phase, hr])⟩

/-- A step that leaves the row as it is leaves a row that is gone, gone. -/
theorem same_row {s' : State} (inv : Inv w s) (hr : s'.row = s.row) (ha : s'.asked = s.asked)
    (step : ∀ r, s.row = some r → Good w s r → Good w s' r) : Inv w s' := by
  refine ⟨fun r e => step r (hr ▸ e) (inv.good r (hr ▸ e)), fun a => ?_⟩
  simp only [State.phase, hr]; exact inv.gone (ha ▸ a)

theorem notAsked_of {r : Row} (g : Good w s r) (h : r.phase ≠ .purging) : s.asked = false := by
  cases a : s.asked with
  | false => rfl
  | true => exact absurd (g.notAsked a) h

theorem step_inv (inv : Inv w s) (i : Input) : Inv w (step {} w s i).1 := by
  cases i with
  | trash now =>
    simp only [step]; split
    · rename_i r hr
      split
      · rename_i h
        refine of_row rfl (trash_good (inv.good r hr) h now) (fun a => ?_)
        exact absurd a (by simp [notAsked_of (inv.good r hr) (by simp [h])])
      · exact inv
    · exact inv
  | purge =>
    simp only [step]; split
    · rename_i r hr
      split
      · exact of_row rfl (purge_good (inv.good r hr) _ true s.calls (fun _ _ h => h)) (fun _ => Or.inr rfl)
      · exact inv
    · exact inv
  | pass id =>
    simp only [step]; split
    · rename_i r free hr
      split
      · rename_i h
        exact same_row inv rfl rfl (fun r' e g => by rw [hr] at e; cases e; exact frame_good (pass_good g free h) _ _ _)
      · exact inv
    · exact inv
  | restore id =>
    simp only [step]; split
    · rename_i r free hr
      split
      · rename_i h
        have h : r.phase = .trash := by simpa using h
        refine of_row rfl (restore_good (inv.good r hr) h) (fun a => ?_)
        exact absurd a (by simp [State.call, notAsked_of (inv.good r hr) (by simp [h])])
      · exact inv
    · exact inv
  | list id =>
    simp only [step]; split
    · rename_i n p c
      split
      · exact inv
      exact same_row inv rfl rfl (fun r _ g => listed_pass_good g c (fun d m e => by
        obtain ⟨_, x, e', _⟩ := mem_there.1 m; rw [e] at e'; cases e'))
    · rename_i n b c
      exact same_row inv rfl rfl (fun r _ g => listed_attempt_good g c)
    · exact inv
  | claim id =>
    simp only [step]; split
    · rename_i n p l c
      split
      · rename_i mine
        refine same_row inv rfl rfl (fun r hr g => ?_)
        exact forget_good (claim_good g c (by simpa [hr] using mine)) id
      · exact same_row inv rfl rfl (fun r _ g => forget_good g id)
    · exact inv
  | publish id =>
    simp only [step]; split
    · rename_i n b l r c hr
      split
      · rename_i h
        refine of_row rfl (publish_good (inv.good r hr) c h.1 h.2.1 (fun d m => ?_)) (fun a => ?_)
        · simpa using h.2.2 |>.resolve_right (by simp) |> fun h => by simpa using (List.all_eq_true.1 h d m)
        · exact absurd a (by
            simp only [State.call]
            simp [notAsked_of (inv.good r hr) (by rcases h.2.1 with e | e <;> simp [e])])
      · exact inv
    · exact inv
  | abandon id =>
    simp only [step]; split
    · rename_i n b l r c hr
      split
      · rename_i h
        obtain ⟨e, h⟩ := h; subst e
        refine of_row rfl (abandon_good (inv.good r hr) h) (fun a => ?_)
        exact absurd a (by simp [State.call, notAsked_of (inv.good r hr) (by simp [h])])
      · split
        · rename_i _ h
          obtain ⟨e, h⟩ := h; subst e
          refine of_row rfl ?_ (fun _ => Or.inr rfl)
          exact purge_good (inv.good r hr) s.revoked s.asked (s.call id none).calls
            (by intro id' c' m; simp only [State.call] at m; split at m <;> simp_all)
        · exact same_row inv rfl rfl (fun r _ g => forget_good g id)
    · exact inv
  | drop fence => simp only [step]; split
                  · exact of_none rfl
                  · exact inv
  | expire =>
    simp only [step]; split
    · split
      · exact of_none rfl
      · exact inv
    · exact inv
  | serverExpire d =>
    simp only [step]; split
    · rename_i x h _
      split
      · exact of_none (by cases hr : s.row with
          | none => simp [State.set, hr]
          | some r => simp [State.phase, hr] at h)
      · exact inv
    · rename_i x h _
      split
      · exact same_row inv rfl rfl (fun r hr g => serverExpire_good g (by simpa [State.phase, hr] using h) d)
      · exact inv
    · exact inv
  | upload d f =>
    simp only [step]; split
    · rename_i h
      refine same_row inv rfl rfl (fun r hr g => send_good g ?_)
      have live : r.phase = .live := by
        simp only [State.admits, State.phase, hr, Option.map_some] at h
        cases e : r.phase <;> simp_all
      intro m hm
      rcases List.mem_cons.1 hm with e | hm
      · exact Or.inl ⟨live, Or.inl ⟨d, e⟩⟩
      · exact Or.inl ⟨live, Or.inr ⟨d, f, List.mem_singleton.1 hm⟩⟩
    · exact inv
  | read d => simp only [step]; repeat' split
              all_goals exact inv
  | mint t =>
    simp only [step]; split
    · rename_i slot h e
      split
      · rename_i ok
        refine same_row inv rfl rfl (fun r hr g => ?_)
        have made := saves_good g t.disk (slot.early && (s.fast || !true))
        have put : (arrive {} w s (.saves t.disk (slot.early && (s.fast || !true)))).1 =
            s.set t.disk (some { slot with early := slot.early && (s.fast || !true) }) := by simp [arrive, e, ok.2]
        rw [put] at made
        exact mint_good made (by simpa [State.phase, hr] using h) (by rw [set_same]; simp)
      · exact inv
    · exact inv
  | revoke t =>
    simp only [step]; split
    · rename_i h
      exact same_row inv rfl rfl (fun r _ g => send_good g (fun m hm =>
        Or.inr (Or.inl ⟨t, by simpa using h, List.mem_singleton.1 hm⟩)))
    · exact inv
  | mark t =>
    simp only [step]; split
    · rename_i h
      exact same_row inv rfl rfl (fun r _ g => mark_good g (by simpa using h))
    · exact inv
  | connect t => simp only [step]; repeat' split
                 all_goals exact inv
  | choose fast =>
    simp only [step]; split
    · exact same_row inv rfl rfl (fun r _ g => frame_good g _ _ _)
    · exact inv
  | apply d =>
    simp only [step]; split
    · exact same_row inv rfl rfl (fun r _ g => send_good g (fun m hm => Or.inr (Or.inr ⟨d, _, List.mem_singleton.1 hm⟩)))
    · exact inv
  | release => exact same_row inv rfl rfl (fun r _ g => frame_good g _ _ _)
  | reserve | look | stop =>
    simp only [step]; repeat' split
    all_goals first | exact inv | exact same_row inv rfl rfl (fun r _ g => frame_good g _ _ _)
  | deliver n =>
    simp only [step]; split
    · rename_i m h
      have hm := List.mem_of_getElem? h
      refine same_row inv (arrive_row {} w s m).1 (arrive_row {} w s m).2 (fun r hr g => ?_)
      cases m with
      | delete d n p => exact delete_good g hm
      | undelete d n b => exact undelete_good g hm
      | create d => exact create_good g hm
      | put d f => exact put_good g hr hm
      | branch => exact branch_good g hm
      | endSession t => exact endSession_good g hm
      | saves d b => exact saves_good g d b
    · exact inv

theorem always (w : World) : Always (system {} w) (Inv w) :=
  Inductive.always ⟨init_inv w, fun _ i h => step_inv h i⟩

theorem final (w : World) (trace : List Input) : Inv w ((system {} w).final trace) :=
  always w _ ⟨trace, rfl⟩

theorem live_row {s : State} (h : s.phase = some .live) : ∃ r, s.row = some r ∧ r.phase = .live := by
  cases e : s.row with
  | none => simp [State.phase, e] at h
  | some r => exact ⟨r, rfl, by simpa [State.phase, e] using h⟩

theorem live_disk {r : Row} (g : Good w s r) (h : r.phase = .live) {d : DiskId} {slot : Slot}
    (e : s.slots d = some slot) : slot.trashed = false := by
  cases t : slot.trashed with
  | false => rfl
  | true =>
    obtain ⟨p, m⟩ := g.trashed (Or.inl h) d slot e t
    obtain ⟨x, e', low⟩ := g.safe h _ _ _ m
    rw [e] at e'; cases e'; omega

/-- An upload is confirmed by one step only: its request reaches a live workspace. -/
theorem step_confirmed (w : World) (s : State) (i : Input) :
    (∀ x ∈ s.confirmed, x ∈ (step {} w s i).1.confirmed) ∧
      ∀ d f, .confirmed d f ∈ (step {} w s i).2 → s.phase = some .live ∧ (d, f) ∈ (step {} w s i).1.confirmed := by
  cases i with
  | deliver n =>
    simp only [step]; split
    · rename_i m _
      cases m <;> simp only [arrive] <;> repeat' split
      all_goals first
        | exact ⟨fun _ h => h, fun _ _ h => by simp at h⟩
        | (rename_i h; refine ⟨fun _ h => List.mem_cons_of_mem _ h, fun d f m => ?_⟩
           simp only [List.mem_singleton, Effect.confirmed.injEq] at m
           obtain ⟨rfl, rfl⟩ := m
           refine ⟨?_, List.mem_cons_self ..⟩
           simp only [State.admits] at h
           split at h <;> simp_all)
    · exact ⟨fun _ h => h, fun _ _ h => by simp at h⟩
  | _ =>
    simp only [step] <;> repeat' split
    all_goals exact ⟨fun _ h => h, fun _ _ h => by simp at h⟩

theorem runFrom_confirmed (w : World) (trace : List Input) (s : State) (x : DiskId × File) (h : x ∈ s.confirmed) :
    x ∈ ((system {} w).runFrom s trace).1.confirmed := by
  induction trace generalizing s with
  | nil => exact h
  | cons i rest ih => exact ih _ ((step_confirmed w s i).1 x h)

theorem told_confirmed (w : World) (trace : List Input) (d : DiskId) (f : File)
    (told : .confirmed d f ∈ (system {} w).effects trace) : (d, f) ∈ ((system {} w).final trace).confirmed := by
  have go : ∀ (trace : List Input) (s : State), .confirmed d f ∈ ((system {} w).runFrom s trace).2 →
      (d, f) ∈ ((system {} w).runFrom s trace).1.confirmed := by
    intro trace; induction trace with
    | nil => intro s h; cases h
    | cons i rest ih =>
      intro s h
      rcases List.mem_append.1 h with h | h
      · exact runFrom_confirmed w rest _ _ ((step_confirmed w s i).2 d f h).2
      · exact ih _ h
  exact go trace _ told

theorem step_asked (w : World) (s : State) (i : Input) :
    (s.asked = true → (step {} w s i).1.asked = true) ∧
      ((step {} w s i).1.asked = true → s.asked = true ∨ i = .purge ∨ i = .expire) := by
  cases i with
  | deliver n =>
    simp only [step]; split
    · rename_i m _; rw [(arrive_row {} w s m).2]; exact ⟨id, Or.inl⟩
    · exact ⟨id, Or.inl⟩
  | _ => simp only [step] <;> repeat' split
         all_goals first | exact ⟨id, Or.inl⟩ | exact ⟨fun _ => rfl, fun _ => Or.inr (by simp)⟩

theorem runFrom_asked (w : World) (trace : List Input) (s : State) :
    (s.asked = true → ((system {} w).runFrom s trace).1.asked = true) ∧
      (((system {} w).runFrom s trace).1.asked = true → s.asked = true ∨ .purge ∈ trace ∨ .expire ∈ trace) := by
  induction trace generalizing s with
  | nil => exact ⟨id, Or.inl⟩
  | cons i rest ih =>
    refine ⟨fun h => (ih _).1 ((step_asked w s i).1 h), fun h => ?_⟩
    rcases (ih _).2 h with h | h | h
    · rcases (step_asked w s i).2 h with h | h | h
      · exact Or.inl h
      · exact Or.inr (Or.inl (h ▸ List.mem_cons_self ..))
      · exact Or.inr (Or.inr (h ▸ List.mem_cons_self ..))
    · exact Or.inr (Or.inl (List.mem_cons_of_mem _ h))
    · exact Or.inr (Or.inr (List.mem_cons_of_mem _ h))

/-- A row that keeps its files keeps them until the user purges it or its time in the trash is over. -/
theorem step_keeps (inv : Inv w s) (i : Input)
    (h : s.asked = true ∨ ∃ r, s.row = some r ∧ Row.keeps r) :
    (step {} w s i).1.asked = true ∨ ∃ r, (step {} w s i).1.row = some r ∧ Row.keeps r := by
  rcases h with h | ⟨r, hr, k⟩
  · exact Or.inl ((step_asked w s i).1 h)
  · have g := inv.good r hr
    cases i with
    | deliver n =>
      simp only [step]; split
      · rename_i m _; exact Or.inr ⟨r, by rw [(arrive_row {} w s m).1, hr], k⟩
      · exact Or.inr ⟨r, hr, k⟩
    | abandon id =>
      simp only [step, hr]
      split
      · rename_i r' _ e; cases e
        split
        · rename_i h; exact Or.inr ⟨_, rfl, Or.inr h.2⟩
        · split
          · rename_i h; exact absurd k (not_keeps_creating h.2)
          · exact Or.inr ⟨r, hr, k⟩
      · exact Or.inr ⟨r, hr, k⟩
    | drop fence =>
      simp only [step]; split
      · rename_i h; exact absurd k (not_keeps_purging (by simpa [State.phase, hr] using h.1))
      · exact Or.inr ⟨r, hr, k⟩
    | _ =>
      simp only [step] <;> repeat' split
      all_goals first
        | exact Or.inr ⟨r, hr, k⟩ | exact Or.inl rfl
        | exact Or.inr ⟨_, rfl, Or.inr rfl⟩ | exact Or.inr ⟨_, rfl, Or.inl rfl⟩

theorem runFrom_keeps (trace : List Input) : ∀ s : State, Inv w s →
    (s.asked = true ∨ ∃ r, s.row = some r ∧ Row.keeps r) →
    Inv w ((system {} w).runFrom s trace).1 ∧ (((system {} w).runFrom s trace).1.asked = true ∨
      ∃ r, ((system {} w).runFrom s trace).1.row = some r ∧ Row.keeps r) := by
  induction trace with
  | nil => exact fun s inv h => ⟨inv, h⟩
  | cons i rest ih => exact fun s inv h => ih _ (step_inv inv i) (step_keeps inv i h)

theorem lost_only (w : World) (before later : List Input) (i : Input) (d : DiskId) (f : File)
    (told : .confirmed d f ∈ (step {} w ((system {} w).final before) i).2)
    (lost : ∀ slot, ((system {} w).final (before ++ i :: later)).slots d = some slot → f ∉ slot.files) :
    .purge ∈ later ∨ .expire ∈ later := by
  have inv := final w before
  have e : (system {} w).final (before ++ i :: later) =
      ((system {} w).runFrom (step {} w ((system {} w).final before) i).1 later).1 := by
    have h := congrArg Prod.fst (System.runFrom_append (system {} w) (system {} w).init before (i :: later))
    exact h
  rw [e] at lost
  generalize (system {} w).final before = s at *
  obtain ⟨live, conf⟩ := (step_confirmed w s i).2 d f told
  obtain ⟨r, hr, h⟩ := live_row live
  have fresh : (step {} w s i).1.asked = false := by
    cases a : (step {} w s i).1.asked with
    | false => rfl
    | true =>
      rcases (step_asked w s i).2 a with a | rfl | rfl
      · exact absurd a (by simp [notAsked_of (inv.good r hr) (by simp [h])])
      · simp only [step] at told; repeat' split at told
        all_goals cases told
      · simp only [step] at told; repeat' split at told
        all_goals cases told
  obtain ⟨inv', keeps⟩ := runFrom_keeps later _ (step_inv inv i) (step_keeps inv i (Or.inr ⟨r, hr, Or.inl h⟩))
  rcases keeps with a | ⟨r', hr', k⟩
  · rcases (runFrom_asked w later _).2 a with a | a
    · exact absurd a (by simp [fresh])
    · exact a
  · obtain ⟨slot, e, m⟩ := (inv'.good r' hr').kept k d f (runFrom_confirmed w later _ _ conf)
    exact absurd m (lost slot e)

theorem final_append (w : World) (a b : List Input) :
    (system {} w).final (a ++ b) = ((system {} w).runFrom ((system {} w).final a) b).1 := by
  have h := congrArg Prod.fst (System.runFrom_append (system {} w) (system {} w).init a b)
  exact h

theorem final_purge (w : World) (trace later : List Input)
    (purged : ((system {} w).final trace).asked = true) (i : Input) :
    ((system {} w).final (trace ++ later)).phase ≠ some .live ∧
      ∀ e ∈ (step {} w ((system {} w).final (trace ++ later)) i).2, (∃ t, e = .opened t) ∨ ∃ m, e = .stopped m := by
  have asked : ((system {} w).final (trace ++ later)).asked = true := by
    rw [final_append]; exact (runFrom_asked w later _).1 purged
  have gone := (final w (trace ++ later)).gone asked
  generalize (system {} w).final (trace ++ later) = s at *
  have shut : s.admits {} = false := by rcases gone with h | h <;> simp [State.admits, h]
  refine ⟨by rcases gone with h | h <;> simp [h], ?_⟩
  cases i with
  | deliver n =>
    simp only [step]; split
    · rename_i m _
      cases m <;> simp only [arrive] <;> repeat' split
      all_goals simp_all
    · simp
  | _ => simp only [step] <;> repeat' split
         all_goals simp_all

theorem fork_whole (w : World) (trace : List Input) (files shown : List File) (d : DiskId)
    (fork : w.checkpoint = some files)
    (told : .shown 0 shown ∈ (step {} w ((system {} w).final trace) (.read d)).2) : ∀ f ∈ files, f ∈ shown := by
  have inv := final w trace
  generalize (system {} w).final trace = s at *
  simp only [step] at told
  split at told
  · rename_i slot open_ e
    split at told
    · cases told
    · simp only [List.mem_singleton, Effect.shown.injEq] at told
      obtain ⟨rfl, rfl⟩ := told
      have live : s.phase = some .live := by
        simp only [State.admits] at open_
        split at open_ <;> simp_all
      obtain ⟨r, hr, h⟩ := live_row live
      exact (inv.good r hr).forked files fork slot e (by simp [h])
  · cases told

theorem dead_token (w : World) (trace : List Input) (t : Token)
    (listed : t ∈ ((system {} w).final trace).revoked)
    (live : ((system {} w).final trace).phase = some .live) :
    (step {} w ((system {} w).final trace) (.connect t)).2 = [] := by
  obtain ⟨r, hr, h⟩ := live_row live
  have g := (final w trace).good r hr
  generalize (system {} w).final trace = s at *
  rcases g.shut (Or.inl h) t listed with ⟨e, _⟩ | ⟨slot, e, dead⟩
  · simp [h] at e
  · simp only [step, e]
    split
    · rename_i o
      rcases dead with low | m
      · exact absurd o.2.1 (by omega)
      · exact absurd m o.2.2
    · rfl

end Spec.Sandbox.Lifecycle.Proofs
