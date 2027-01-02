import fs from "fs/promises";
import path from "path";

const SITE_URL = "https://roboump.app";
const ASSET_VER = "1.0.9";
const manifestPath = "content/articles-manifest.json";
const manifest = JSON.parse(await fs.readFile(manifestPath, "utf-8"));
const published = (manifest.articles || []).filter((a) => a.status === "published");

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function escapeXml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function stripFrontmatter(md) {
  return md.replace(/^---[\s\S]*?---\s*/, "");
}

function formatDate(isoDate) {
  if (!isoDate) return "";
  const [y, m, d] = isoDate.split("-").map(Number);
  if (!y || !m || !d) return isoDate;
  return new Date(y, m - 1, d).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric"
  });
}

function renderInline(text) {
  let s = escapeHtml(text);
  // Links [text](url) — rewrite internal article links to static SEO pages
  s = s.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, label, href) => {
    let url = href.trim();
    const artMatch = url.match(/^(?:\/)?articles\.html\?article=([a-z0-9-]+)$/i);
    if (artMatch) url = `/guides/${artMatch[1]}.html`;
    else if (url === "index.html") url = "/";
    else if (url === "articles.html") url = "/articles.html";
    return `<a href="${url}">${label}</a>`;
  });
  // Bold + italic
  s = s.replace(/\*\*\*([^*]+)\*\*\*/g, "<strong><em>$1</em></strong>");
  // Bold
  s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  // Italic
  s = s.replace(/\*([^*\n]+)\*/g, "<em>$1</em>");
  // Inline code
  s = s.replace(/`([^`]+)`/g, "<code>$1</code>");
  return s;
}

/**
 * Clean, zero-dependency Markdown -> Semantic HTML converter tailored for RoboUmp AI articles.
 * Produces real crawlable <h1>/<h2>/<h3>/<table>/<ol>/<ul>/<blockquote> markup for Googlebot
 * and mobile-friendly `data-label` attributes on every <td>.
 */
function markdownToHtml(mdRaw) {
  const lines = stripFrontmatter(mdRaw).split(/\r?\n/);
  const out = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    // Horizontal rule
    if (/^---+$/.test(trimmed)) {
      out.push("<hr>");
      i++;
      continue;
    }

    // Headings
    const hMatch = trimmed.match(/^(#{1,4})\s+(.*)$/);
    if (hMatch) {
      const level = hMatch[1].length;
      out.push(`<h${level}>${renderInline(hMatch[2])}</h${level}>`);
      i++;
      continue;
    }

    // Blockquote
    if (trimmed.startsWith(">")) {
      const bqLines = [];
      while (i < lines.length && lines[i].trim().startsWith(">")) {
        bqLines.push(lines[i].trim().replace(/^>\s?/, ""));
        i++;
      }
      out.push(`<blockquote><p>${bqLines.map(renderInline).join("<br>")}</p></blockquote>`);
      continue;
    }

    // Markdown table
    if (trimmed.startsWith("|") && i + 1 < lines.length && /^\s*\|[\s:|\-]+\|\s*$/.test(lines[i + 1])) {
      const parseRow = (r) => r.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
      const headers = parseRow(lines[i]);
      i += 2; // skip header + separator
      const rows = [];
      while (i < lines.length && lines[i].trim().startsWith("|")) {
        rows.push(parseRow(lines[i]));
        i++;
      }
      const thead = `<thead><tr>${headers.map((h) => `<th>${renderInline(h)}</th>`).join("")}</tr></thead>`;
      const tbody = `<tbody>${rows
        .map(
          (r) =>
            `<tr>${r
              .map((cell, idx) => `<td data-label="${escapeHtml(headers[idx] || "")}">${renderInline(cell)}</td>`)
              .join("")}</tr>`
        )
        .join("")}</tbody>`;
      out.push(`<div class="table-scroll-wrap"><table>${thead}${tbody}</table></div>`);
      continue;
    }

    // Unordered list
    if (/^[-*]\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^[-*]\s+/.test(lines[i].trim())) {
        items.push(`<li>${renderInline(lines[i].trim().replace(/^[-*]\s+/, ""))}</li>`);
        i++;
      }
      out.push(`<ul>${items.join("")}</ul>`);
      continue;
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        items.push(`<li>${renderInline(lines[i].trim().replace(/^\d+\.\s+/, ""))}</li>`);
        i++;
      }
      out.push(`<ol>${items.join("")}</ol>`);
      continue;
    }

    // Paragraph (collect consecutive plain lines)
    const pLines = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(#{1,4}\s+|>\s?|[-*]\s+|\d+\.\s+|\||---+$)/.test(lines[i].trim())
    ) {
      pLines.push(lines[i].trim());
      i++;
    }
    if (pLines.length > 0) {
      out.push(`<p>${renderInline(pLines.join(" "))}</p>`);
    }
  }

  // Inject one clean mid-article AdSense unit before the middle <h2>
  const h2Indices = out
    .map((block, idx) => (block.startsWith("<h2>") ? idx : -1))
    .filter((idx) => idx !== -1);
  if (h2Indices.length >= 3) {
    const insertAt = h2Indices[Math.floor(h2Indices.length / 2)];
    const adSnippet = `<div class="ad-container ad-inline" aria-label="Advertisement"><span class="ad-label">Advertisement</span><div class="ad-box"><ins class="adsbygoogle" style="display:block" data-ad-client="ca-pub-7152143375492065" data-ad-format="auto" data-full-width-responsive="true"></ins></div></div>`;
    out.splice(insertAt, 0, adSnippet);
  }

  return out.join("\n");
}

function getRelated(currentArt, maxCount = 3) {
  const STOP = new Set([
    "the", "and", "for", "with", "from", "into", "that", "this", "across", "under",
    "your", "rules", "rule", "guide", "overview", "complete", "modern", "how", "when",
    "why", "part", "case", "study", "essay", "ncaa", "nfhs", "obr", "cca", "2027", "2028"
  ]);
  const words = (a) =>
    new Set(
      `${a.title} ${a.description || ""} ${a.category}`
        .toLowerCase()
        .replace(/[^a-z0-9\s-]/g, " ")
        .split(/\s+/)
        .filter((w) => w.length >= 3 && !STOP.has(w))
    );
  const curW = words(currentArt);
  return published
    .filter((a) => a.slug !== currentArt.slug)
    .map((cand) => {
      let score = cand.category === currentArt.category ? 5 : 0;
      if (cand.needs2027Update && currentArt.needs2027Update) score += 1;
      for (const w of words(cand)) {
        if (curW.has(w)) score += 2;
      }
      return { art: cand, score };
    })
    .sort((a, b) => b.score - a.score || a.art.title.localeCompare(b.art.title))
    .slice(0, maxCount)
    .map((x) => x.art);
}

// 1. Generate static, crawlable HTML pages under /guides/<slug>.html for every published article
await fs.rm("guides", { recursive: true, force: true });
await fs.mkdir("guides", { recursive: true });

for (const art of published) {
  const mdRaw = await fs.readFile(art.mdPath, "utf-8");
  const bodyHtml = markdownToHtml(mdRaw);
  const related = getRelated(art, 3);
  const canonicalUrl = `${SITE_URL}/guides/${art.slug}.html`;
  const plainDesc = (
    art.description ||
    `Practical baseball officiating guide covering ${art.title} under 2027 NFHS, 2027/28 NCAA, OBR, and 2027/28 CCA mechanics.`
  ).slice(0, 160);
  const pubIso = art.publishedDate || "2027-01-01";
  const pubLabel = formatDate(pubIso);

  const jsonLd = {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "Article",
        headline: art.title,
        description: plainDesc,
        datePublished: pubIso,
        dateModified: pubIso,
        mainEntityOfPage: canonicalUrl,
        articleSection: art.categoryLabel,
        author: { "@type": "Organization", name: "RoboUmp AI" },
        publisher: {
          "@type": "Organization",
          name: "RoboUmp AI",
          url: SITE_URL,
          logo: { "@type": "ImageObject", url: `${SITE_URL}/images/share-image.png` }
        }
      },
      {
        "@type": "BreadcrumbList",
        itemListElement: [
          { "@type": "ListItem", position: 1, name: "RoboUmp AI", item: `${SITE_URL}/` },
          { "@type": "ListItem", position: 2, name: "Articles", item: `${SITE_URL}/articles.html` },
          { "@type": "ListItem", position: 3, name: art.title, item: canonicalUrl }
        ]
      }
    ]
  };

  const relatedHtml = related
    .map(
      (r) => `
        <a href="/guides/${r.slug}.html" class="related-card">
          <span class="ub-card-cat">${escapeHtml(r.categoryLabel)}</span>
          <span class="related-card-title">${escapeHtml(r.title)}</span>
          <span class="related-card-cta">Read Article →</span>
        </a>`
    )
    .join("");

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${escapeHtml(art.title)} | RoboUmp AI</title>
    <link rel="icon" type="image/png" href="/images/favicon.png">
    <meta name="description" content="${escapeHtml(plainDesc)}">
    <link rel="canonical" href="${canonicalUrl}">
    <meta name="theme-color" content="#0f172a">
    <meta property="og:type" content="article">
    <meta property="og:site_name" content="RoboUmp AI">
    <meta property="og:title" content="${escapeHtml(art.title)}">
    <meta property="og:description" content="${escapeHtml(plainDesc)}">
    <meta property="og:url" content="${canonicalUrl}">
    <meta property="og:image" content="${SITE_URL}/images/share-image.png">
    <meta name="twitter:card" content="summary_large_image">
    <meta name="twitter:title" content="${escapeHtml(art.title)}">
    <meta name="twitter:description" content="${escapeHtml(plainDesc)}">
    <meta name="twitter:image" content="${SITE_URL}/images/share-image.png">
    <script type="application/ld+json">${JSON.stringify(jsonLd)}</script>
    <link rel="stylesheet" href="/style.css?v=${ASSET_VER}">
    <script async src="https://www.googletagmanager.com/gtag/js?id=G-K393VRGP52"></script>
    <script>
      window.dataLayer = window.dataLayer || [];
      function gtag(){dataLayer.push(arguments);}
      gtag('js', new Date());
      gtag('config', 'G-K393VRGP52');
    </script>
    <script async src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=ca-pub-7152143375492065"
     crossorigin="anonymous"></script>
</head>
<body>
    <nav class="site-nav" aria-label="Main Navigation">
        <a href="/index.html" class="site-nav-brand">⚾ RoboUmp AI</a>
        <div class="site-nav-links">
            <a href="/index.html" class="nav-pill">🤖 AI Assistant</a>
            <a href="/articles.html" class="nav-pill active">📖 Articles</a>
            <a href="/changelog.html" class="nav-pill">📋 Changelog</a>
            <a href="/contact.html" class="nav-pill">✉️ Contact</a>
            <button id="themeToggleBtn" type="button" class="nav-pill theme-toggle-btn" aria-label="Switch to dark mode">🌙 Dark</button>
        </div>
    </nav>

    <main class="articles-shell">
        <section class="article-reader">
            <div class="reader-topbar">
                <a href="/articles.html" class="reader-back-btn" style="text-decoration:none;">← Back to All Articles</a>
                <a href="/index.html" class="reader-ask-btn">🤖 Ask RoboUmp AI About This Topic</a>
            </div>
            <div class="reader-meta">
                <span class="ub-card-cat">${escapeHtml(art.categoryLabel)}</span>
                <span class="ub-status draft">Published ${escapeHtml(pubLabel)}</span>
                ${art.needs2027Update ? '<span class="ub-status update2027">2027/28 Update</span>' : ""}
            </div>
            <article class="reader-markdown">
${bodyHtml}
            </article>
            <div class="related-articles">
                <div class="related-header">
                    <h3>Related Topics</h3>
                    <span class="related-sub">Keep reading on RoboUmp AI</span>
                </div>
                <div class="related-grid">${relatedHtml}
                </div>
            </div>
        </section>
    </main>

    <div class="ad-container" aria-label="Advertisement">
        <span class="ad-label">Advertisement</span>
        <div class="ad-box">
            <ins class="adsbygoogle"
                 style="display:block"
                 data-ad-client="ca-pub-7152143375492065"
                 data-ad-format="auto"
                 data-full-width-responsive="true"></ins>
        </div>
    </div>

    <div class="version">
        <span>Version 1.0.1.2 | <a href="/changelog.html">Changelog</a></span>
    </div>

    <script src="/theme.js?v=${ASSET_VER}"></script>
    <script>
      document.querySelectorAll('ins.adsbygoogle').forEach(function () {
        try { (window.adsbygoogle = window.adsbygoogle || []).push({}); } catch (e) {}
      });
    </script>
</body>
</html>
`;

  await fs.writeFile(path.join("guides", `${art.slug}.html`), html, "utf-8");
}

// 2. Generate sitemap.xml listing all core pages + every static published article page
const todayIso = new Date().toISOString().slice(0, 10);
const urls = [
  { loc: `${SITE_URL}/`, lastmod: todayIso, changefreq: "weekly", priority: "1.0" },
  { loc: `${SITE_URL}/articles.html`, lastmod: todayIso, changefreq: "daily", priority: "0.9" },
  { loc: `${SITE_URL}/changelog.html`, lastmod: todayIso, changefreq: "weekly", priority: "0.4" },
  { loc: `${SITE_URL}/contact.html`, lastmod: todayIso, changefreq: "monthly", priority: "0.3" },
  ...published.map((a) => ({
    loc: `${SITE_URL}/guides/${a.slug}.html`,
    lastmod: a.publishedDate || todayIso,
    changefreq: "monthly",
    priority: a.slug === "how-roboump-ai-works-and-ensures-accuracy" ? "0.85" : a.needs2027Update ? "0.9" : "0.8"
  }))
];

const sitemapXml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls
  .map(
    (u) => `  <url>
    <loc>${escapeXml(u.loc)}</loc>
    <lastmod>${u.lastmod}</lastmod>
    <changefreq>${u.changefreq}</changefreq>
    <priority>${u.priority}</priority>
  </url>`
  )
  .join("\n")}
</urlset>
`;

await fs.writeFile("sitemap.xml", sitemapXml, "utf-8");
console.log(`SEO BUILD COMPLETE: Generated ${published.length} static pages in guides/ and sitemap.xml (${urls.length} URLs).`);
