---
paths:
  - "apps/docs/**"
---

# apps/docs

- Two sidebars serve two audiences, so keep implementation detail in `internals/`. `docs/` outside `internals/` is for people building agents on Broods: no source paths, Convex tables, NATS subjects or infra env vars; example first, then a table, then gotchas. `docs/internals/` is for contributors, self-hosters and operators. A feature usually has both; link across, do not repeat.
- Add a new page to `sidebar.ts`, or readers cannot find it. `onBrokenLinks: "throw"`, so a dead relative link fails the build.
- Two versions of a peer dependency in the Docusaurus tree split `@docusaurus/core` and can break SSG with `ReactContextError`. Pin the duplicate in root `overrides`; after a bump `ls node_modules/.bun | grep theme-common` must show one entry.
- Mermaid renders through Pele in `src/theme/Mermaid`; keep `markdown.mermaid` enabled. `{param}` inside a Mermaid label breaks MDX; write `:param`.
- `bun run test` renders Mermaid at mobile, tablet and desktop widths; `bun run build` checks links and static generation.
- Check facts against the code, because the existing page can be stale.
