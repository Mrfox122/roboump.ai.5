# RoboUmp AI — SillyTavern Authoring & Article Rewrite Suite

This folder contains everything you need to use **SillyTavern** (`http://127.0.0.1:8000/`) to rewrite, modernize, and publish all 93 **RoboUmp AI** articles using your spoken-word Orson Scott Card prose style and grounded in the **2027/28 CCA Manual**, **2027/28 NCAA**, **2027 NFHS**, and **OBR** rulebooks.

## Files Included
1. **[RoboUmp_Expert.json](file:///C:/Users/FOX/Documents/Roboump.ai/sillytavern/RoboUmp_Expert.json)** — Interactive Q&A Character Card for quick rule/mechanics checks.
2. **[RoboUmp_Article_Author.json](file:///C:/Users/FOX/Documents/Roboump.ai/sillytavern/RoboUmp_Article_Author.json)** — Long-Form Article Author Character Card (engineered for publication-ready Markdown articles in your voice + modern CCA mechanics).
3. **[RoboUmp_2027_Rules_CCA_Lorebook.json](file:///C:/Users/FOX/Documents/Roboump.ai/sillytavern/RoboUmp_2027_Rules_CCA_Lorebook.json)** — World Info / Lorebook that automatically injects 2027/28 CCA mechanics changes, double first base rules, eye shade/electronic comms, player-to-player meetings, and NCAA/NFHS/OBR differences whenever those keywords appear.
4. **[prepare_article_prompt.mjs](file:///C:/Users/FOX/Documents/Roboump.ai/sillytavern/prepare_article_prompt.mjs)** — Packs any article's outline + matching verbatim excerpts from `rulebooks/` and copies the prompt straight to your clipboard.
5. **[publish_article.mjs](file:///C:/Users/FOX/Documents/Roboump.ai/sillytavern/publish_article.mjs)** — Runs style & QA checks (zero em-dashes, zero `"beat"` filler, zero legacy brand mentions), flips the article to `"published"` in `content/articles-manifest.json`, and checks it off in `content/MASTER_ARTICLE_LIST.md`.

---

## One-Time SillyTavern Setup
1. Open SillyTavern (`http://127.0.0.1:8000/`).
2. **Import the Author Character:** Character Management -> Import Character from File -> select `sillytavern/RoboUmp_Article_Author.json`.
3. **Import the 2027/28 Rules & CCA Lorebook:** World Info (Book icon) -> Import -> select `sillytavern/RoboUmp_2027_Rules_CCA_Lorebook.json` and bind it to `RoboUmp Article Author`.

---

## 4-Step Workflow to Rewrite & Publish Any Article
1. **Pick a priority article slug** (see the 15 high-priority 2027/28 articles first):
   ```powershell
   node sillytavern/prepare_article_prompt.mjs --list-priority
   ```
2. **Pack the prompt + verbatim 2027/28 CCA/NCAA/NFHS/OBR excerpts (auto-copied to clipboard!):**
   ```powershell
   node sillytavern/prepare_article_prompt.mjs two-umpire-rotations-2027-cca
   ```
3. **Paste (`Ctrl+V`) into SillyTavern** with `RoboUmp Article Author` active, review/tweak the generated Markdown, and paste the finished article body into `content/articles/<category>/<slug>.md` (keeping the YAML frontmatter at the top).
4. **QA-check & Publish to `roboump.app/articles.html`:**
   ```powershell
   node sillytavern/publish_article.mjs two-umpire-rotations-2027-cca
   ```
   Then commit and push to GitHub—the article appears live on `https://roboump.app/articles.html` immediately!
