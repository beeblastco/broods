---
paths:
  - "apps/dashboard/**"
---

# apps/dashboard

This Next.js version breaks APIs you may remember, so read the guide in `apps/dashboard/node_modules/next/dist/docs/` before writing Next code, and heed deprecation notices. Test suites, probe user and perf baseline rules: the `verify` skill, `references/dashboard.md`.

People keep this open all day and feel every dropped frame and every wait. If a rule here fights the task, say so and get the user's yes before breaking it.

## Design system

`bun run check` runs types, then oxlint with `@shadcn/lint`; every `shadcn/*` finding is an error that names the variant, size or token to use.

- Colors come from tokens in `app/globals.css`, never the Tailwind palette. A new color is a new `--color-*` token. No arbitrary values: add a theme token.
- `style` carries only CSS custom properties a class reads (`style={{ "--bar-width": ... }}` with `w-(--bar-width)`), typed in `global.d.ts`.
- Components own color, spacing and shape; use their props (Button `tone` and `variant="nav"`, `isActive` on sidebar buttons, `variant="muted"` on labels, Textarea `variant="code"`). Extend a `ui` component with a variant, size or slot instead of copying its classes.
- A look only one feature uses stays in that feature's component, not in `ui`.
- `app/components/ui/**` styles its own internals; `nodrag` and `nopan` are allowed because React Flow reads them.

## Type scale

Give every text a role from the table below. `ui` primitives already carry theirs; set no size on them. No `uppercase`, no `tracking-*`. Body is 14px and nothing is below 12px, except canvas cards, whose saved layout fixes `text-2xs` and `text-3xs`.

Exceptions: Input and Textarea are `text-base` below `md` so mobile browsers do not zoom, and the `broods login` and MCP sign-in pages, always dark beside their painting, set their one title in `text-title`, the device code in `text-4xl sm:text-5xl tracking-widest`, the line under the title in `text-lg` and the warning above the buttons in `text-lg font-semibold`.

| Role           | Classes                               | Where                                             |
| -------------- | ------------------------------------- | ------------------------------------------------- |
| Heading        | `text-base font-semibold`             | page, panel, dialog and auth titles               |
| Content        | `text-sm`                             | body, inputs, table cells, sidebar, menus         |
| Content strong | `text-sm font-medium`                 | labels, buttons, tabs, row titles, table headers  |
| Helper         | `text-sm text-muted-foreground`       | descriptions, field errors, success notes         |
| Meta           | `text-xs`                             | node status, timestamps, counts, paths, badges    |
| Display        | `text-2xl font-semibold tabular-nums` | stat numbers                                      |
| Code           | `font-mono`                           | ids, commands, schemas, terminals (sets 13px too) |

## Motion

- Only `opacity`, `translate` and `scale` move; colors and shadows may fade. Never transition width, height, insets, margin, padding or `all`: a layout transition relays out the canvas every frame. `tests/motion.test.ts` fails on a new one.
- One exception: the `painting` discs on those sign-in pages open once, after approval.
- Use the tokens in `globals.css` (`duration-fast`, `duration-base`, `duration-slow`, `ease-snappy`, `motion-*`); a timer that waits one out reads `MOTION_MS`.
- Widths snap, content moves. Nothing waits for motion: content renders in the same commit and an exiting element is `inert`.
- No continuously repainting animation (spinners on live streams, pulses, shimmer) and no blur over moving content.
- JS-driven motion checks `prefersReducedMotion()`; the reduced-motion guard in `globals.css` zeroes CSS motion except the trace flash and the scroll-driven `fade-block`.
- A scroller fades its edge with `fade-block`; a sticky header inside it takes `ref={fadeBelow}`.

## Interaction and performance

- A project's pages are one route (`app/(main)/[projectId]/[[...section]]/page.tsx`). A new project page goes in `sections.ts`, not its own `page.tsx`. Navigate with `navigate` or `handlers` from `useRouteIntent`, which preloads on intent and navigates on press; a bare `router.push` or `<Link>` waits on the server.
- A mutation whose result the user watches carries `.withOptimisticUpdate`, so the change shows before the server answers. One field is edited inline (`InlineEdit`); a dialog is for a choice with consequences. What a pointer does, a key does too (`useShortcut`).
- Effects only sync with something outside React. Derive in render, act in handlers.
- A cold page waits only on its own tab. A tab rendered once its data lands loads through `lazyComponent` on a `chunk` loader, not `next/dynamic`; top-level pages keep `next/dynamic`.
- Stream updates commit at most once per 50 ms (`STREAM_COMMIT_INTERVAL_MS`). A list past about 200 rows pages, virtualizes or sets `content-visibility: auto`.
- Dashboard perf has its own committed baseline (`e2e/perf/baseline.json`). CI never writes it, and an allowance is never widened to pass.
