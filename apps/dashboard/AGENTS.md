<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

# Design lint

`bun run check` runs types, then `bun run lint`: oxlint with the root `.oxlintrc.json`, which loads [`@shadcn/lint`](https://github.com/shadcn-ui/lint) for this app. CI runs it in `ci.yaml` (app-surfaces) and `build-dashboard.yaml`. Every `shadcn/*` rule is an error, and each finding names the variant, size, or token to use instead.

- Colors come from tokens in `app/globals.css`, never the Tailwind palette. `success`, `warning`, `info`, `destructive`, `folder`, `run-*` and `canvas-edge`, `canvas-grid`, `canvas-bg` switch between light and dark; `stage-*`, the other `canvas-*`, `usage-*`, `code-*`, `terminal-*` and `brand-*` read the same in both. A new color is a new `--color-*` token.
- Text below `text-xs` is `text-2xs` (11px) or `text-3xs` (10px). No arbitrary values: add a theme token instead.
- `style` carries only CSS custom properties that a class reads: `style={{ "--bar-width": `${pct}%` }}` with `w-(--bar-width)`. `global.d.ts` types them.
- Components own color, spacing and shape; use their props. Button `tone` (`muted`, `muted-destructive`, `destructive`); Button `variant="nav"` with `data-active` for header switchers; SidebarMenuButton and SidebarMenuSubButton `isActive` (sub button `variant="destructive"` for a Danger zone tab) for sidebar sections and tabs; `variant="muted"` on Label, DropdownMenuLabel and ContextMenuLabel; Textarea `variant="code"`; DropdownMenuItem `data-active` for the current item.
- What a page may still set on a component (the `no-restyle` contracts): layout everywhere; typography on text components (Button, Input, Label, Badge, dialog and menu labels, select parts); `gap` on dialog and sheet titles; `pl` on Input for a leading icon; spacing on DialogContent, DialogHeader and TabsList; color and shape on Skeleton; anything on unstyled primitives (Collapsible parts, triggers, close buttons, ResizablePanel, TabsContent).
- `app/components/ui/**` styles its own internals, so `no-restyle`, `no-arbitrary-values` and `require-static-classes` are off there. `tests/**` may use inline styles. `nodrag` and `nopan` are allowed class names because React Flow reads them from the DOM.

## Type scale

Every text picks a role. The `ui` primitives already carry theirs (Input, Textarea, Label, Button, Badge, table, dialog, `SectionHeader`): don't set a size on them. No `uppercase`, no `tracking-*`.

| Role           | Classes                               | Where                                                                                            |
| -------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Heading        | `text-sm font-semibold`               | page, panel, dialog and auth titles                                                              |
| Nav            | `text-sm`                             | sidebar, header switchers (Button `variant="nav"`), menus                                        |
| Content        | `text-xs`                             | body, inputs, table cells, key hints                                                             |
| Content strong | `text-xs font-medium`                 | labels, buttons, segmented tabs, row titles; table headers and group labels muted, sentence case |
| Helper         | `text-xs text-muted-foreground`       | descriptions, field errors, success notes                                                        |
| Meta           | `text-2xs`                            | canvas node status, timestamps, counts, sizes, file paths                                        |
| Micro          | `text-3xs`                            | badges                                                                                           |
| Display        | `text-2xl font-semibold tabular-nums` | stat numbers                                                                                     |
| Code           | `font-mono text-xs`                   | ids, commands, schemas                                                                           |

Exceptions: Reading `text-sm` for the Test tab and Copilot dock chat and the file preview's rendered Markdown; inputs are `text-base` below `md` so mobile browsers do not zoom (never force `text-xs` on an Input or Textarea); the CLI device code (`text-2xl tracking-widest`).

# Taste

People keep this open all day and feel every dropped frame and every wait. A rule here that fights the task in front of you: say so and get the user's yes before breaking it.

Motion

- Only `opacity`, `translate` and `scale` move; colors and shadows may fade. Never width, height, an inset, margin, padding or `transition-all`: a layout transition relays out the canvas on every frame, about 3x the layout time. Use `transition` (Tailwind's default list has no layout property), `transition-colors`, or a named set. `tests/motion.test.ts` fails on a new one.
- Tokens and utilities live in `app/globals.css`: `duration-fast` (120 ms, hover, tooltips), `duration-base` (160 ms, menus, panels), `duration-slow` (200 ms, dialogs, sheets), `ease-snappy`; `motion-fade` (backdrops), `motion-pop` (Base UI popups), `motion-slide` (sheets), `motion-panel` (docked panels). The `ui` primitives already carry them. `fade-block` is separate: a scroller fades its content at an edge with more beyond it, and a sticky header inside takes `ref={fadeBelow}` (`app/lib/fadeBelow.ts`). A timer that waits one out reads `MOTION_MS` (`app/lib/motion.ts`).
- Widths snap, content moves. The canvas side panel takes its column in one step and only its content fades in from the edge; on close it fades out over the canvas, inert, then hides; switching nodes replays nothing (`components/canvas/SidePanelSlot.tsx`, `hooks/usePresence.ts`).
- Nothing waits for motion: content renders in the same commit, input works during an enter, an exiting element is `inert`.
- Reduced motion: the guard at the end of `globals.css` zeroes every transition and animation, except `fade-block`, which moves only as the user scrolls. JS motion checks `prefersReducedMotion()`, as the canvas re-centre does.
- No continuously repainting animation (spinners on live streams, pulses, shimmer, animated edges), and no blur or `backdrop-filter` over content that moves.

Interaction

- Preload on intent: hover, focus and pointer down warm the next route and its tab's chunk (`useRouteIntent`, `app/hooks/useRouteIntent.ts`; `warmTestTab` in `NodeSidePanel.tsx` for a panel tab).
- Nav links navigate on press, not on release (`useRouteIntent`).
- A project's pages are one route (`app/(main)/[projectId]/[[...section]]/page.tsx`) and the project layout renders the page the URL names (`ProjectSections.tsx`, pages listed in `sections.ts`): a link between them or between tabs changes the URL in the browser and asks the server for nothing, and a page keeps its state however the URL changed. Navigate with `navigate` or `handlers` from `useRouteIntent`; a bare `router.push` or `<Link>` to a project page still works but waits on the server. A new project page goes in `sections.ts`, not in its own `page.tsx`.
- A tab open across a deploy: `navigate` asks `/healthz` for the served build at most once a minute, and once it differs the next link loads the page instead (`app/lib/buildCheck.ts`). A page whose chunk fails shows the `chunkFailed` notice and keeps the shell.
- Optimistic first: a mutation the user watches land carries `.withOptimisticUpdate` (`app/lib/agentConfigOptimistic.ts`, `app/lib/webhooksOptimistic.ts`).
- One field is edited inline, not in a modal: Enter or blur commits, Escape cancels (`InlineEdit`, `components/ui/inline-edit.tsx`). A dialog is for a choice with consequences, like a delete.
- Keyboard parity: what a pointer does, a key does too (`app/lib/shortcuts.ts`, claimed with `useShortcut`).

Effects

- Effects sync with something outside React: a socket, a timer, the DOM, a media query. Derive in render, act in handlers; when a prop change must reset state, adjust it during render (`useEverTrue`, `usePresence`, the name sync in `NodeSidePanel.tsx`).

Composition

- Extend a `ui` component with a variant, size or slot instead of copying its classes (Button `tone` and `variant="nav"`, TabsList `variant="line"`). A look one feature owns stays in that feature's component.

Performance

- A cold page waits only on its own tab: other tabs load through their `panels.ts` loaders, a project's other pages and tabs download after the load event, one chunk at a time behind the page's own work (`warmProject`), interaction-only components mount on first want (`useEverTrue`), the palette subscribes once it is wanted.
- A tab first rendered once its data lands loads through `lazyComponent` (`components/LazyComponent.tsx`) on a `chunk` loader, not `next/dynamic`: React.lazy shows its fallback, then holds the content back up to 300 ms. `warmOpenRoute` starts the open page's and tab's chunks with the shell script, ahead of hydration; the first-load JS budget counts the scripts the document mentions, so a warmed chunk stays out of it. Top-level pages keep `next/dynamic`, which lets the server render their frame.
- Stream updates batch: at most one React commit per 50 ms (`STREAM_COMMIT_INTERVAL_MS` in `useAgentChat.ts`, held by `chatStream.spec.ts`).
- A list past about 200 rows pages (`LoadMore` loads the next page as the list end scrolls into view), virtualizes, or sets `content-visibility: auto` on its rows.

# Tests

- `bun run test` is the unit suite (bun test) for pure helpers.
- `bun run test:ui` drives Playwright against the `/ui-gallery` fixture on a local `next dev`. The fixture renders the pieces that broke in the wild (select popup, onboarding card, canvas controls, save pill, press-and-drag row) with no Convex or WorkOS behind them, so a spec can assert real layout. For a layout bug: add the state to the fixture, write the spec under `e2e/ui` that fails on it, then fix. Dev only: the auth proxy lets the route through unauthenticated in development, and the page is a 404 everywhere else.
- `bun run test:app` and `bun run perf` are the signed-in suites, against a real Convex and WorkOS. Both need `E2E_EMAIL` + `E2E_PASSWORD`, a WorkOS user with email + password auth; `e2e/auth.setup.ts` signs it in once, provisions its org and default project on a fresh account, and saves the session under `e2e/.auth/`. `E2E_BASE_URL` picks the server: a deployment, or leave it unset for `http://localhost:3000`, where the config starts `next dev` on your `.env.local` (self-hosted Convex) unless one is already running. To run them against a self-hosted stack on your machine, with no WorkOS or internet, start it with `bun run local:up -- --dashboard` from the repo root, set `E2E_BASE_URL` to the dashboard URL it prints and `E2E_ADMIN_KEY=$(bun ../../scripts/local-stack.ts status --key)`; the admin key wins over the WorkOS login. Optional `E2E_PROJECT_ID` pins the project.
  - `app` (`e2e/app`) asserts behaviour: the home route opens the project, a cold project load is one document with no server action, no route refetch for the stage param, no logo fetch, and a page off the canvas subscribes to no palette data until the palette is wanted.
  - `perf` (`e2e/perf`) asserts time: every page has its content on screen within `PAGE_RENDER_BUDGET_MS` (`app/lib/perfReport.ts`) on the local server, cold and by client-side navigation. A deployment is held to `DEPLOYED_RENDER_BUDGET_MS` in the spec instead, since the runner's round trip to it is in the number. `loadBar.spec.ts` holds every page and tab, cold on the stack, to 500 ms for its content (no skeleton or "Loading" line left), its first Convex result and its live socket opening. It also asserts size: a cold canvas, projects and dashboard (Monitoring tab) load may fetch no more of the JS chunks its document names, and no more of their bytes (decoded, so the CDN's headers are not counted), than the perf baseline allows; a chunk the app asks for itself, like the open page's warmed one, is not counted there but in the report-only `readyJs` numbers (every script a cold load asked for by the time it was ready), and every chunk must be `immutable` (`next dev` skips the budget). And it counts renders: `chatStream.spec.ts` replays a 26 KB answer over the Test tab's chat socket at 4x CPU slowdown, one delta every 8 ms, and fails when React commits more than once per 50 ms of stream, with 1.5x headroom, which a chat that renders every chunk does; it also tracks the stream's long tasks and total blocking time. Self-hosted, it seeds an agent when the canvas has none; against WorkOS a canvas with no agent skips it.
  - `wireBudget.spec.ts` holds a cold canvas, Monitoring, Settings and projects load to the Convex query subscriptions and result bytes in the perf baseline, and names the heaviest queries when it fails. The numbers are the fixture's, so it gates only on a self-hosted stack (`E2E_ADMIN_KEY`), against a build.
  - **Perf baseline** (`e2e/perf/baseline.json`, graded by `e2e/lib/perfBaseline.ts`) holds every number the perf specs track: first-load JS, Convex wire, chat-stream commits and blocking time, cold and navigation render times. Each spec states each number's policy beside it. Deterministic numbers (requests, bytes, subscriptions, commits) are blocking: over the allowance fails the run. Timing is informational: over the allowance it flags a warning annotation and a ⚠ row, and it is graded only on the self-hosted stack the baseline was recorded on. A number can also carry a `ceiling`, a product budget (`PAGE_RENDER_BUDGET_MS`, the long-task budget, the chat commit budget) that fails the run on any machine. CI `local-stack` serves a production build on the stack (`local:up -- --perf --dashboard`), runs the perf project, writes the table to the job summary and uploads the run's numbers as `dashboard-perf-<run id>`. The rules:
    - The baseline is committed and reviewed. CI never writes it.
    - Timing comes from the CI runner: re-baseline by committing the uploaded `perf-baseline.json` of a green run, not a laptop number. `E2E_RECORD_PERF=1` against a stack build writes the file locally, for a new number or a fixture change.
    - A re-record merges: it never drops another number. Remove a number only with the spec that measured it.
    - `improved` asks for a re-record, so the next regression is measured from the gain. A regression is fixed or explained in its PR; the allowance is changed in the spec, in a commit that says why, never widened to pass.
  - CI runs them twice. On a pull request, at the end of `app-surfaces` in `ci.yaml`: the standalone build that job just made, served on the runner against the dev backend (`E2E_SERVER_COMMAND` hands Playwright's `webServer` the `server.js`). That run is the `app` project only, and skips tests tagged `@rollout` (they need Convex functions only the merge deploys) and `@post-rollout` (they time the shared dev backend or a CSS transition, and flaked there). The `local-stack` job runs the `perf` project and the `@rollout` tests on the stack, which deploys the PR's own Convex. So the cold render budget (`PAGE_RENDER_BUDGET_MS`) and the collapsed-sidebar hover are checked only after a rollout. After each rollout, `e2e-dashboard.yaml` runs every spec against the deployment. The pull request path needs, in the GitHub `development` environment: secrets `DASHBOARD_E2E_EMAIL`, `DASHBOARD_E2E_PASSWORD`, `WORKOS_API_KEY`, `WORKOS_CLIENT_ID`, `WORKOS_COOKIE_PASSWORD`; the existing var `NEXT_PUBLIC_CONVEX_URL`; and `http://localhost:3000/auth/callback` allowed as a redirect URI on the WorkOS app. `production` needs the two login secrets and `DASHBOARD_E2E_PROJECT_ID`, for the same user made in the production WorkOS environment, and that email on the Radar allow list (Radar > Restrictions): production AuthKit shows CI runners a bot check the probe cannot pass. `scripts/setup-dashboard-e2e.sh` at the repo root walks through creating the probe user and writing all of it.
  - The probe user is `cloud-agent@beeblast.co`, in both WorkOS environments (Staging for dev, Production for prod); it replaced `e2e-probe@beeblast.co`. Its staging login is saved as `E2E_EMAIL` / `E2E_PASSWORD` in the main checkout's `apps/dashboard/.env.local`. Production has its own password, only in the `production` secret: cloud sessions get the staging one and must not sign in to prod. A worktree has no `.env.local`: copy it from the main checkout, then `bun --env-file=.env.local x playwright test --project=setup` signs in and every signed-in suite can run. Nobody needs to know the staging password: `bun run probe:rotate` sets a new one on the Staging user, in `.env.local` and in the `development` secrets, then rerun `scripts/cloud-setup.sh` for cloud sessions. Never reset a probe password by hand without also running `gh secret set DASHBOARD_E2E_PASSWORD` for that environment (`--env development` or `--env production`): CI signs in as the same user, and every PR's `app-surfaces` fails until the secret matches. CI pins its project with the `DASHBOARD_E2E_PROJECT_ID` variable (a Convex document id, not a name), and a spec must not assume the home route opens that one: home opens the most recently updated project.

<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->
