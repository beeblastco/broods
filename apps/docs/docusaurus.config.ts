import type { LoadedContent } from "@docusaurus/plugin-content-docs";
import type * as Preset from "@docusaurus/preset-classic";
import type { Config, LoadContext, Plugin } from "@docusaurus/types";
import scalarDocusaurus, { type ScalarOptions } from "@scalar/docusaurus";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SITE_URL = "https://docs.broods.app";
const OPENAPI_PATH = path.resolve(__dirname, "docs/api-reference/openapi.yaml");
const LLMS_INTRO = `# Broods

> Broods runs AI agents: you describe an agent in TypeScript and \`broods deploy\` puts it in the cloud.

Every page below is plain Markdown at its URL plus \`.md\` (\`index.md\` when the URL ends in \`/\`). The HTTP API is [openapi.yaml](${SITE_URL}/openapi.yaml). The agent skill ships in the \`broods\` npm package at \`skills/broods/SKILL.md\`, and \`broods dev\` installs it into a project's \`.agents/skills/broods\`.
`;

const API_REFERENCE: ScalarOptions = {
  label: "API Reference",
  route: "/api-reference",
  // The navbar has its own "API" item; Scalar would add a second link to the page.
  showNavLink: false,
  configuration: {
    spec: {
      content: fs.readFileSync(OPENAPI_PATH, "utf8"),
    },
  },
};

// Scalar's plugin minus the 1 MB render-blocking script it puts on every page.
function apiReferencePlugin(context: LoadContext): Plugin {
  const plugin = scalarDocusaurus(context, API_REFERENCE);

  return {
    name: plugin.name,
    contentLoaded: async function ({ actions }) {
      await plugin.contentLoaded?.({
        content: (await plugin.loadContent?.()) ?? {},
        actions: {
          ...actions,
          addRoute: (route) =>
            actions.addRoute({
              ...route,
              component: path.resolve(
                __dirname,
                "src/components/ApiReference.tsx",
              ),
            }),
        },
      });
    },
  };
}

type DocsVersion = LoadedContent["loadedVersions"][number];
type SidebarItem = DocsVersion["sidebars"][string][number];

// Agent-readable output: llms.txt indexes the pages by sidebar, each page also as .md.
function llmsTextPlugin(): Plugin {
  let version: DocsVersion | undefined;

  return {
    name: "llms-text",
    allContentLoaded: function ({ allContent }) {
      const docs = allContent["docusaurus-plugin-content-docs"]?.default as
        | LoadedContent
        | undefined;
      version = docs?.loadedVersions[0];
    },
    postBuild: async function ({ outDir }) {
      if (!version) throw new Error("llms.txt: the docs plugin loaded no docs");
      const docs = new Map(version.docs.map((doc) => [doc.id, doc]));
      const sections = Object.entries(version.sidebars).map(
        ([sidebar, items]) => {
          const lines = sidebarDocIds(items).flatMap((id) => {
            const doc = docs.get(id);

            return doc
              ? [
                  `- [${doc.title}](${SITE_URL}/${markdownPath(doc.permalink)})${doc.description ? `: ${doc.description.replace(/\s+/g, " ")}` : ""}`,
                ]
              : [];
          });

          return `## ${sidebar[0]?.toUpperCase()}${sidebar.slice(1)}\n\n${lines.join("\n")}\n`;
        },
      );
      await fs.promises.writeFile(
        path.join(outDir, "llms.txt"),
        [LLMS_INTRO, ...sections].join("\n"),
      );
      await fs.promises.copyFile(
        OPENAPI_PATH,
        path.join(outDir, "openapi.yaml"),
      );
      for (const doc of version.docs) {
        const source = await fs.promises.readFile(
          path.resolve(__dirname, doc.source.replace(/^@site\//, "")),
          "utf8",
        );
        const body = source.replace(/^---\n[\s\S]*?\n---\n+/, "");
        const target = path.join(outDir, markdownPath(doc.permalink));
        await fs.promises.mkdir(path.dirname(target), { recursive: true });
        await fs.promises.writeFile(
          target,
          body.startsWith("# ") ? body : `# ${doc.title}\n\n${body}`,
        );
      }
    },
  };
}

function markdownPath(permalink: string): string {
  const route = permalink.replace(/^\//, "");

  return route === "" || route.endsWith("/")
    ? `${route}index.md`
    : `${route}.md`;
}

function sidebarDocIds(items: SidebarItem[]): string[] {
  return items.flatMap((item) => {
    if (item.type === "doc" || item.type === "ref") return [item.id];
    if (item.type !== "category") return [];

    return [
      ...(item.link?.type === "doc" ? [item.link.id] : []),
      ...sidebarDocIds(item.items),
    ];
  });
}

const LEGACY_REDIRECTS: { from: string; to: string }[] = [
  { from: "/getting-started", to: "/quickstart" },
  { from: "/cli", to: "/reference/cli" },
  { from: "/sdk", to: "/reference/sdk" },
  { from: "/resources", to: "/reference/configuration" },
  { from: "/architecture", to: "/internals/architecture" },
  { from: "/architecture/queue-and-steer", to: "/internals/queue-and-steer" },
  { from: "/data-security", to: "/guides/security" },
  { from: "/roles", to: "/guides/security" },
  { from: "/observability", to: "/guides/observability" },
  { from: "/deployment", to: "/internals/self-hosting" },
  { from: "/operations", to: "/internals/operations" },
  { from: "/ci-cd", to: "/internals/ci-cd" },
  { from: "/extending", to: "/internals/" },
  { from: "/hooks", to: "/guides/hooks" },
  { from: "/webhook", to: "/guides/webhooks" },
  { from: "/tools", to: "/guides/tools" },
  { from: "/skills", to: "/guides/skills" },
  { from: "/sub-agents", to: "/guides/subagents" },
  { from: "/crons", to: "/guides/scheduling" },
  { from: "/workspace", to: "/guides/workspaces" },
  { from: "/workspace/storage", to: "/guides/workspaces" },
  { from: "/workspace/memory-and-session", to: "/guides/memory-and-sessions" },
  { from: "/workspace/sandbox", to: "/guides/sandboxes/" },
  { from: "/workspace/sandbox/getting-started", to: "/guides/sandboxes/" },
  { from: "/workspace/sandbox/snapshot", to: "/guides/sandboxes/" },
  { from: "/workspace/sandbox/networking", to: "/guides/sandboxes/" },
  { from: "/workspace/sandbox/security", to: "/guides/sandboxes/" },
  { from: "/workspace/sandbox/hook", to: "/guides/sandboxes/persistent" },
  {
    from: "/workspace/sandbox/best-practice",
    to: "/guides/sandboxes/persistent",
  },
  { from: "/workspace/sandbox/lambda", to: "/guides/sandboxes/providers" },
  { from: "/workspace/sandbox/daytona", to: "/guides/sandboxes/providers" },
  { from: "/workspace/sandbox/e2b", to: "/guides/sandboxes/providers" },
  { from: "/workspace/sandbox/vercel", to: "/guides/sandboxes/providers" },
  { from: "/workspace/sandbox/machine", to: "/guides/sandboxes/machine" },
  { from: "/guides/cloudflare-mcp", to: "/guides/tools" },
  { from: "/guides/cloudflare-browser", to: "/guides/sandboxes/browsing" },
  { from: "/guides/sandboxes/cloudflare", to: "/guides/sandboxes/providers" },
  { from: "/guides/dashboard-links", to: "/guides/observability" },
];

const presetOptions: Preset.Options = {
  blog: false,
  docs: {
    sidebarPath: "./sidebar.ts",
    routeBasePath: "/",
    path: "docs",
    exclude: ["**/*.test.*", "**/_*/**"],
  },
};

const themeConfig: Preset.ThemeConfig = {
  image: "https://broods.app/og.png",
  metadata: [
    {
      name: "description",
      content:
        "Documentation for Broods: write an AI agent in TypeScript, run it in a sandbox, connect channels, and deploy to the cloud.",
    },
    { property: "og:site_name", content: "Broods Docs" },
  ],
  navbar: {
    logo: {
      alt: "Broods Logo",
      src: "img/logo.svg",
    },
    items: [
      {
        type: "docSidebar",
        sidebarId: "docs",
        label: "Docs",
        position: "left",
      },
      {
        to: "/api-reference",
        label: "API",
        position: "left",
      },
      {
        type: "docSidebar",
        sidebarId: "internals",
        label: "Internals",
        position: "left",
      },
      {
        href: "https://broods.app/",
        label: "Home",
        position: "right",
      },
      {
        href: "https://dashboard.broods.app/",
        label: "Dashboard",
        position: "right",
      },
      {
        href: "https://github.com/beeblastco/broods",
        label: "GitHub",
        position: "right",
      },
    ],
  },
};

const config: Config = {
  title: "Broods Docs",
  tagline: "Write an AI agent in TypeScript and deploy it with broods deploy.",
  favicon: "img/broods-favicon.ico",

  url: "https://docs.broods.app",
  baseUrl: "/",

  onBrokenLinks: "throw",
  markdown: {
    mermaid: true,
    hooks: {
      onBrokenMarkdownLinks: "warn",
    },
  },

  i18n: {
    defaultLocale: "en",
    locales: ["en"],
  },

  presets: [["classic", presetOptions]],

  plugins: [
    [
      "@docusaurus/plugin-client-redirects",
      {
        redirects: LEGACY_REDIRECTS,
      },
    ],
    apiReferencePlugin,
    llmsTextPlugin,
    function generatedModulesWebpackMode() {
      return {
        name: "generated-modules-webpack-mode",
        configureWebpack: function () {
          return {
            module: {
              rules: [
                {
                  test: /\.js$/,
                  include: /[\\/]\.docusaurus[\\/]/,
                  type: "javascript/auto",
                },
                {
                  test: /\.js$/,
                  resolve: {
                    fullySpecified: false,
                  },
                },
              ],
            },
          };
        },
      };
    },
  ],

  themeConfig: themeConfig,
};

export default config;
