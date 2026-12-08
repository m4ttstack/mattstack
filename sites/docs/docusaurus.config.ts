import type { Config } from "@docusaurus/types";
import type * as Preset from "@docusaurus/preset-classic";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { derive, type BrandFile } from "../../packages/brand/src/derive";
import { prismTheme } from "./src/prism-theme";

const brand = derive(JSON.parse(readFileSync(join(__dirname, "../../brand/brand.json"), "utf8")) as BrandFile);
const repoUrl = `https://github.com/${brand.repoSlug}`;

const config: Config = {
  title: brand.displayName,
  tagline: "An agentic application stack for engineers.",
  favicon: "img/app-icon.png",
  headTags: [
    { tagName: "link", attributes: { rel: "preconnect", href: "https://fonts.googleapis.com" } },
    { tagName: "link", attributes: { rel: "preconnect", href: "https://fonts.gstatic.com", crossorigin: "anonymous" } },
    {
      tagName: "link",
      attributes: {
        rel: "stylesheet",
        href: "https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@400;700&display=swap",
      },
    },
  ],
  url: "https://docs.mattstack.dev",
  baseUrl: "/",
  organizationName: brand.repo.owner,
  projectName: brand.repo.name,
  onBrokenLinks: "throw",
  onBrokenAnchors: "throw",
  markdown: {
    mermaid: true,
    hooks: {
      onBrokenMarkdownLinks: "throw",
    },
  },
  themes: ["@docusaurus/theme-mermaid"],
  i18n: { defaultLocale: "en", locales: ["en"] },
  presets: [
    [
      "classic",
      {
        docs: {
          routeBasePath: "/",
          sidebarPath: "./sidebars.ts",
          editUrl: `${repoUrl}/tree/main/sites/docs/`,
        },
        blog: false,
        theme: { customCss: "./src/css/custom.css" },
      } satisfies Preset.Options,
    ],
  ],
  themeConfig: {
    navbar: {
      logo: { alt: "", src: "img/horsey-logo.svg", width: 42.5, height: 24 },
      items: [
        { type: "docSidebar", sidebarId: "start", label: "Get started", position: "left" },
        { type: "docSidebar", sidebarId: "apps", label: "Apps", position: "left" },
        { type: "docSidebar", sidebarId: "rt", label: "rt CLI", position: "left" },
        { type: "docSidebar", sidebarId: "gitq", label: "gitq", position: "left" },
        { type: "docSidebar", sidebarId: "skills", label: "Skills", position: "left" },
        { href: repoUrl, label: "GitHub", position: "right" },
        { href: `${repoUrl}/releases`, label: "Releases", position: "right" },
        { href: `${repoUrl}/releases/latest`, label: "Download", position: "right", className: "nav-dl" },
      ],
    },
    footer: {
      style: "light",
      links: [
        { label: brand.displayName, href: "https://mattstack.dev" },
        { label: "GitHub", href: repoUrl },
        { label: "Releases", href: `${repoUrl}/releases` },
      ],
      copyright: brand.displayName,
    },
    prism: {
      theme: prismTheme,
      darkTheme: prismTheme,
      additionalLanguages: ["bash", "json", "diff"],
    },
    colorMode: { respectPrefersColorScheme: true },
    mermaid: {
      theme: { light: "neutral", dark: "dark" },
      options: { fontFamily: "Inter, system-ui, -apple-system, \"Segoe UI\", Helvetica, sans-serif" },
    },
  } satisfies Preset.ThemeConfig,
};

export default config;
