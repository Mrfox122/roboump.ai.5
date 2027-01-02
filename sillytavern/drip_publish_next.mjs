import fs from "fs/promises";
import { execFileSync } from "child_process";

const manifestPath = "content/articles-manifest.json";
const manifest = JSON.parse(await fs.readFile(manifestPath, "utf-8"));

const nextQueued = (manifest.articles || []).find((a) => a.status === "queued");
if (!nextQueued) {
  console.log("No articles with status 'queued' found. Nothing to publish today.");
  process.exit(0);
}

console.log(`Drip-publishing next queued article: ${nextQueued.slug} (${nextQueued.title})`);
const out = execFileSync("node", ["sillytavern/publish_article.mjs", nextQueued.slug], {
  encoding: "utf-8"
});
console.log(out);
