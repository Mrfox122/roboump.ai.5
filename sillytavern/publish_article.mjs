import fs from "fs/promises";
import { execFileSync } from "child_process";

const slug = process.argv[2];
if (!slug) {
  console.log("Usage: node sillytavern/publish_article.mjs <article-slug>");
  process.exit(1);
}

const manifestPath = "content/articles-manifest.json";
const masterPath = "content/MASTER_ARTICLE_LIST.md";

const manifest = JSON.parse(await fs.readFile(manifestPath, "utf-8"));
const art = manifest.articles.find((a) => a.slug === slug);
if (!art) {
  console.error(`Slug "${slug}" not found in ${manifestPath}`);
  process.exit(1);
}

const mdContent = await fs.readFile(art.mdPath, "utf-8");

// 1. Style & quality guardrail checks before publishing
const warnings = [];
if (mdContent.includes("Draft Pending")) warnings.push("File still contains 'Draft Pending' placeholder text.");
if (mdContent.includes("<!--")) warnings.push("File still contains HTML template comments (<!-- ... -->).");
if (/—/.test(mdContent)) warnings.push("Found em-dash ('—') — consider replacing with commas or periods per author style rules.");
if (/\ba beat\b|\bfor a beat\b/i.test(mdContent)) warnings.push("Found 'beat' pause filler.");
if (/umpire\s*bible/i.test(mdContent)) warnings.push("Found legacy brand reference — remove before publishing!");

const wordCount = mdContent.replace(/^---[\s\S]*?---/, "").trim().split(/\s+/).length;
if (wordCount < 250) warnings.push(`Article body is short (${wordCount} words).`);

if (warnings.length > 0 && !process.argv.includes("--force")) {
  console.warn(`Style / QA warnings for "${slug}":`);
  for (const w of warnings) console.warn("  - " + w);
  console.warn("Fix these warnings or re-run with --force to publish anyway.");
  process.exit(1);
}

// 2. Flip status to "published" and stamp true YYYY-MM-DD publish date in frontmatter + manifest + MASTER_ARTICLE_LIST.md
const todayIso = new Date().toISOString().slice(0, 10);
let updatedMd = mdContent.replace(/^status:\s*".*"$/m, 'status: "published"');
if (/^published_date:/m.test(updatedMd)) {
  updatedMd = updatedMd.replace(/^published_date:.*$/m, `published_date: "${todayIso}"`);
} else {
  updatedMd = updatedMd.replace(/^status:\s*"published"$/m, `status: "published"\npublished_date: "${todayIso}"`);
}
await fs.writeFile(art.mdPath, updatedMd, "utf-8");

art.status = "published";
if (!art.publishedDate) art.publishedDate = todayIso;
manifest.generatedAt = new Date().toISOString();
await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2), "utf-8");

let masterMd = await fs.readFile(masterPath, "utf-8");
const escapedSlug = slug.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
masterMd = masterMd.replace(
  new RegExp(`- \\[ \\] \\*\\*\\[([^\\]]+)\\]\\(([^)]*${escapedSlug}\\.md)\\)\\*\\*`),
  "- [x] **[$1]($2)**"
);
const pubCount = manifest.articles.filter((a) => a.status === "published").length;
masterMd = masterMd.replace(/\*\*Published:\*\* \d+ \/ \d+/, `**Published:** ${pubCount} / ${manifest.totalArticles}`);
await fs.writeFile(masterPath, masterMd, "utf-8");

// Automatically rebuild static SEO pages (guides/*.html) and sitemap.xml
try {
  execFileSync("node", ["sillytavern/build_seo.mjs"], { stdio: "inherit" });
} catch (seoErr) {
  console.warn("Warning: SEO build failed:", seoErr.message);
}

console.log(`PUBLISHED: "${art.title}" (${wordCount} words)`);
console.log(`Live URL once pushed: https://roboump.app/guides/${art.slug}.html`);
console.log(`Next step: git add content/ guides/ sitemap.xml && git commit -m "Publish article: ${art.slug}" && git push origin master`);
