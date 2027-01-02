import fs from "fs/promises";
import path from "path";
import { spawnSync } from "child_process";
import { loadSingleParsedFile } from "../netlify/functions/lib/rulebook-parser.js";

const slug = process.argv[2];
if (!slug) {
  console.log("Usage: node sillytavern/prepare_article_prompt.mjs <article-slug>");
  console.log("Example: node sillytavern/prepare_article_prompt.mjs infield-fly-complete-guide");
  console.log("Tip: Run `node sillytavern/prepare_article_prompt.mjs --list-priority` to see 2027/28 priority slugs.");
  process.exit(1);
}

const manifest = JSON.parse(await fs.readFile("content/articles-manifest.json", "utf-8"));

if (slug === "--list-priority") {
  const prio = manifest.articles.filter((a) => a.needs2027Update);
  console.log(`=== 2027/28 Priority Articles (${prio.length}) ===`);
  for (const a of prio) {
    console.log(`  ${a.slug.padEnd(46)} | ${a.title}`);
  }
  process.exit(0);
}

const art = manifest.articles.find((a) => a.slug === slug);
if (!art) {
  console.error(`Article slug not found: "${slug}". Check content/MASTER_ARTICLE_LIST.md for valid slugs.`);
  process.exit(1);
}

const stubMd = await fs.readFile(art.mdPath, "utf-8");

// Build keyword list from title + category + 2027 update note to pull relevant verbatim excerpts from local rulebooks
const STOP = new Set([
  "the", "and", "for", "with", "from", "into", "that", "this", "across", "under", "your",
  "rules", "rule", "guide", "overview", "complete", "modern", "how", "when", "why", "part",
  "case", "study", "essay", "baseball", "umpire", "umpires", "officiating", "2027", "2028",
  "ncaa", "nfhs", "obr", "cca", "master", "differences", "code"
]);

const keywords = [
  ...new Set(
    `${art.title} ${art.description} ${art.update2027Note}`
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 3 && !STOP.has(w))
  )
].slice(0, 12);

async function findTopExcerpts(ruleset, limit = 2) {
  const chunks = await loadSingleParsedFile(ruleset);
  const scored = chunks
    .map((c) => {
      const hay = `${c.rule_id} ${c.section_title} ${c.content}`.toLowerCase();
      let hits = 0;
      for (const kw of keywords) {
        if (hay.includes(kw)) hits += hay.includes(`${kw} `) ? 2 : 1;
      }
      // Boost 2027/28 CCA Section 1 & 2 changes if relevant
      if (ruleset === "CCA" && /^CCA [12]\./.test(c.rule_id) && hits > 0) hits += 3;
      return { chunk: c, hits };
    })
    .filter((x) => x.hits > 0)
    .sort((a, b) => b.hits - a.hits)
    .slice(0, limit);

  return scored.map(({ chunk }) => `[${ruleset} | ${chunk.rule_id} — ${chunk.section_title}]\n${chunk.content.slice(0, 1400)}`);
}

const [ccaHits, ncaaHits, nfhsHits, obrHits] = await Promise.all([
  findTopExcerpts("CCA", 3),
  findTopExcerpts("NCAA", 2),
  findTopExcerpts("NFHS", 2),
  findTopExcerpts("MLB", 2)
]);

const promptPacket = `Write the complete, publication-ready RoboUmp AI article for:
TITLE: ${art.title}
CATEGORY: ${art.categoryLabel}
SLUG: ${art.slug}
${art.needs2027Update ? `2027/28 PRIORITY UPDATE FOCUS: ${art.update2027Note}\n` : ""}
ARTICLE OUTLINE & STUB:
${stubMd}

---
VERIFIED OFFICIAL SOURCE EXCERPTS (GROUND ALL CITATIONS & MECHANICS IN THESE):

### 2027/28 CCA UMPIRES MANUAL EXCERPTS
${ccaHits.length ? ccaHits.join("\n\n") : "(No direct CCA excerpt matched; apply general modern CCA principles: angle over distance, pause-read-react, clear crew communication.)"}

### 2027/28 NCAA RULEBOOK EXCERPTS
${ncaaHits.length ? ncaaHits.join("\n\n") : "(Refer to standard 2027/28 NCAA principles.)"}

### 2027 NFHS RULEBOOK EXCERPTS
${nfhsHits.length ? nfhsHits.join("\n\n") : "(Refer to standard 2027 NFHS principles.)"}

### OBR (MLB) RULEBOOK EXCERPTS
${obrHits.length ? obrHits.join("\n\n") : "(Refer to standard OBR principles.)"}

---
OUTPUT INSTRUCTIONS:
- Return ONLY the finished Markdown article body starting with \`# ${art.title}\` (do not include YAML frontmatter; I will keep the existing frontmatter in \`${art.mdPath}\`).
- Follow all style rules strictly: spoken-word Orson Scott Card cadence, NO em-dashes, NO "beat" pause filler, NO "less like X and more like Y", and put I/me last in lists.
- Emphasize modern 2027/28 CCA mechanics and clear side-by-side NCAA / NFHS / OBR rule accuracy.
`;

await fs.mkdir("scratch", { recursive: true });
const outPath = path.resolve(`scratch/st_prompt_${art.slug}.txt`);
await fs.writeFile(outPath, promptPacket, "utf-8");

// Copy automatically to Windows clipboard if `clip` is available
const clipRes = spawnSync("clip", [], { input: promptPacket, encoding: "utf-8" });
const copied = clipRes.status === 0;

console.log(`Prompt packet written to: ${outPath}`);
console.log(`Matched keywords: ${keywords.join(", ")}`);
console.log(`Excerpts packed: CCA=${ccaHits.length}, NCAA=${ncaaHits.length}, NFHS=${nfhsHits.length}, OBR=${obrHits.length}`);
if (copied) {
  console.log("COPIED TO CLIPBOARD! Open SillyTavern (RoboUmp Article Author), press Ctrl+V, and generate.");
}
