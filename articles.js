let manifestData = null;
let publishedArticles = [];
let activeCategory = "all";
let searchQuery = "";
let only2027Updates = false;
let sortMode = "default";
let sortDesc = true;

const PINNED_SLUG = "how-roboump-ai-works-and-ensures-accuracy";

const categoryFilterBar = document.getElementById("categoryFilterBar");
const articlesGrid = document.getElementById("articlesGrid");
const articleStatsBar = document.getElementById("articleStatsBar");
const searchInput = document.getElementById("articleSearchInput");
const filter2027Checkbox = document.getElementById("filter2027Only");
const sortSelect = document.getElementById("articleSortSelect");
const sortDirToggle = document.getElementById("sortDirToggle");

function formatPublishDate(isoDate) {
  if (!isoDate) return "";
  const [y, m, d] = isoDate.split("-").map(Number);
  if (!y || !m || !d) return isoDate;
  const dt = new Date(y, m - 1, d);
  return dt.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

const directorySection = document.getElementById("article-directory");
const readerView = document.getElementById("article-reader-view");
const readerMeta = document.getElementById("reader-meta");
const readerContent = document.getElementById("reader-content");
const backToDirectoryBtn = document.getElementById("backToDirectoryBtn");
const askRoboUmpLink = document.getElementById("askRoboUmpLink");
const relatedSection = document.getElementById("related-articles-section");

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "from", "into", "that", "this", "across", "under",
  "your", "rules", "rule", "guide", "overview", "complete", "modern", "how", "when",
  "why", "part", "case", "study", "essay", "ncaa", "nfhs", "obr", "cca", "2027", "2028"
]);

function extractTopicWords(art) {
  return new Set(
    `${art.title} ${art.description || ""} ${art.category}`
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 3 && !STOP_WORDS.has(w))
  );
}

function getRelatedArticles(currentArt, maxCount = 3) {
  const currentWords = extractTopicWords(currentArt);
  return publishedArticles
    .filter((a) => a.slug !== currentArt.slug)
    .map((candidate) => {
      let score = 0;
      if (candidate.category === currentArt.category) score += 5;
      if (candidate.needs2027Update && currentArt.needs2027Update) score += 1;
      const candWords = extractTopicWords(candidate);
      for (const w of candWords) {
        if (currentWords.has(w)) score += 2;
      }
      return { article: candidate, score };
    })
    .sort((a, b) => b.score - a.score || a.article.title.localeCompare(b.article.title))
    .slice(0, maxCount)
    .map((x) => x.article);
}

function createInlineAdBox(label = "Advertisement") {
  const wrapper = document.createElement("div");
  wrapper.className = "ad-container ad-inline";
  wrapper.setAttribute("aria-label", label);
  wrapper.innerHTML = `
    <span class="ad-label">${label}</span>
    <div class="ad-box">
      <ins class="adsbygoogle"
           style="display:block"
           data-ad-client="ca-pub-7152143375492065"
           data-ad-format="auto"
           data-full-width-responsive="true"></ins>
    </div>
  `;
  return wrapper;
}

function initAdSenseUnit(containerEl) {
  if (!containerEl) return;
  const ins = containerEl.querySelector("ins.adsbygoogle");
  if (!ins || ins.dataset.adInitialized === "true") return;
  try {
    (window.adsbygoogle = window.adsbygoogle || []).push({});
    ins.dataset.adInitialized = "true";
  } catch (e) {
    // Gracefully ignore when ad blockers are active or AdSense script hasn't loaded yet
  }
}

function enhanceTablesForMobile(articleEl) {
  articleEl.querySelectorAll("table").forEach((table) => {
    const headerCells = [...table.querySelectorAll("thead th")];
    const headers = headerCells.map((th) => th.textContent.trim());

    table.querySelectorAll("tbody tr").forEach((tr) => {
      const cells = [...tr.querySelectorAll("td")];
      cells.forEach((td, idx) => {
        if (headers[idx]) {
          td.setAttribute("data-label", headers[idx]);
        }
      });
    });

    if (!table.parentElement.classList.contains("table-scroll-wrap")) {
      const wrap = document.createElement("div");
      wrap.className = "table-scroll-wrap";
      table.parentNode.insertBefore(wrap, table);
      wrap.appendChild(table);
    }
  });
}

function injectInArticleAd(articleEl) {
  const headings = articleEl.querySelectorAll("h2");
  if (headings.length < 3) return;
  const targetHeading = headings[Math.floor(headings.length / 2)];
  const adBox = createInlineAdBox("Advertisement");
  targetHeading.parentNode.insertBefore(adBox, targetHeading);
  initAdSenseUnit(adBox);
}

function renderRelatedArticles(currentArt) {
  const related = getRelatedArticles(currentArt, 3);
  if (related.length === 0) {
    relatedSection.classList.add("hidden");
    relatedSection.innerHTML = "";
    return;
  }

  relatedSection.classList.remove("hidden");
  relatedSection.innerHTML = `
    <div class="related-header">
      <h3>Related Topics</h3>
      <span class="related-sub">Keep reading on RoboUmp AI</span>
    </div>
    <div class="related-grid">
      ${related
        .map(
          (art) => `
        <a href="articles.html?article=${encodeURIComponent(art.slug)}" class="related-card" data-slug="${art.slug}">
          <span class="ub-card-cat">${art.categoryLabel}</span>
          <span class="related-card-title">${art.title}</span>
          <span class="related-card-cta">Read Article →</span>
        </a>
      `
        )
        .join("")}
    </div>
  `;

  relatedSection.querySelectorAll(".related-card").forEach((card) => {
    card.addEventListener("click", (e) => {
      e.preventDefault();
      openArticle(card.dataset.slug, true);
    });
  });
}

function stripFrontmatter(mdText) {
  return mdText.replace(/^---[\s\S]*?---\s*/, "");
}

function renderCategories() {
  if (!manifestData) return;
  const totalPub = publishedArticles.length;
  const buttons = [
    `<button class="ub-cat-pill ${activeCategory === "all" ? "active" : ""}" data-cat="all">All Articles${totalPub > 0 ? ` (${totalPub})` : ""}</button>`
  ];
  for (const cat of manifestData.categories) {
    const catPubCount = publishedArticles.filter((a) => a.category === cat.id).length;
    buttons.push(
      `<button class="ub-cat-pill ${activeCategory === cat.id ? "active" : ""}" data-cat="${cat.id}">${cat.label}${catPubCount > 0 ? ` (${catPubCount})` : ""}</button>`
    );
  }
  categoryFilterBar.innerHTML = buttons.join("");

  categoryFilterBar.querySelectorAll(".ub-cat-pill").forEach((btn) => {
    btn.addEventListener("click", () => {
      activeCategory = btn.dataset.cat;
      renderCategories();
      renderArticles();
    });
  });
}

function renderArticles() {
  if (!manifestData) return;
  const q = searchQuery.trim().toLowerCase();

  const filtered = publishedArticles
    .filter((art) => {
      if (activeCategory !== "all" && art.category !== activeCategory) return false;
      if (only2027Updates && !art.needs2027Update) return false;
      if (q) {
        const hay = `${art.title} ${art.categoryLabel} ${art.description} ${art.update2027Note}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    })
    .sort((a, b) => {
      const dir = sortDesc ? -1 : 1;
      if (sortMode === "default") {
        const aPin = a.pinned || a.slug === PINNED_SLUG ? 1 : 0;
        const bPin = b.pinned || b.slug === PINNED_SLUG ? 1 : 0;
        if (aPin !== bPin) return bPin - aPin;
        const dA = a.publishedDate || "0000-00-00";
        const dB = b.publishedDate || "0000-00-00";
        if (dA !== dB) return dA.localeCompare(dB) * dir;
        return a.title.localeCompare(b.title);
      }
      if (sortMode === "az") {
        return a.title.localeCompare(b.title) * (sortDesc ? -1 : 1);
      }
      // date
      const dA = a.publishedDate || "0000-00-00";
      const dB = b.publishedDate || "0000-00-00";
      if (dA !== dB) return dA.localeCompare(dB) * dir;
      return a.title.localeCompare(b.title);
    });

  if (publishedArticles.length === 0) {
    articleStatsBar.innerHTML = "";
    articlesGrid.innerHTML = `
      <div class="ub-empty">
        <h3>Articles Launching Soon</h3>
        <p>Our library of plainspoken baseball rules, mechanics, and officiating guides is currently being written for the 2027/28 season. Check back soon—or ask <a href="index.html">RoboUmp AI</a> any rule or mechanics question right now.</p>
      </div>
    `;
    return;
  }

  articleStatsBar.innerHTML = `Showing <strong>${filtered.length}</strong> of <strong>${publishedArticles.length}</strong> published article${publishedArticles.length === 1 ? "" : "s"}`;

  if (filtered.length === 0) {
    articlesGrid.innerHTML = `<div class="ub-empty">No published articles in this section yet. Check back soon or ask <a href="index.html">RoboUmp AI</a> directly!</div>`;
    return;
  }

  articlesGrid.innerHTML = filtered
    .map((art) => {
      const updateBadge = art.needs2027Update
        ? `<span class="ub-status update2027">2027/28 Update</span>`
        : "";
      const dateStr = formatPublishDate(art.publishedDate);
      const dateBadge = dateStr ? `<span class="ub-card-date">${dateStr}</span>` : "";
      const summary =
        art.description ||
        `Plainspoken umpiring guide covering ${art.title} across NFHS, NCAA, OBR, and CCA.`;

      return `
        <article class="ub-card" data-slug="${art.slug}">
          <div class="ub-card-top">
            <span class="ub-card-cat">${art.categoryLabel}</span>
            <div class="ub-card-badges">${updateBadge}</div>
          </div>
          <h3 class="ub-card-title">${art.title}</h3>
          <p class="ub-card-desc">${summary}</p>
          <div class="ub-card-footer">
            <a href="articles.html?article=${encodeURIComponent(art.slug)}" class="ub-read-link" data-slug="${art.slug}">
              Read Article →
            </a>
            ${dateBadge}
          </div>
        </article>
      `;
    })
    .join("");

  articlesGrid.querySelectorAll(".ub-read-link").forEach((link) => {
    link.addEventListener("click", (e) => {
      e.preventDefault();
      openArticle(link.dataset.slug, true);
    });
  });
}

async function openArticle(slug, pushHistory = false) {
  if (!manifestData) return;
  const art = publishedArticles.find((a) => a.slug === slug);
  if (!art) {
    closeArticle(false);
    return;
  }

  if (pushHistory) {
    const url = new URL(window.location.href);
    url.searchParams.set("article", slug);
    window.history.pushState({ slug }, "", url.toString());
  }

  directorySection.classList.add("hidden");
  readerView.classList.remove("hidden");
  const readerDateStr = formatPublishDate(art.publishedDate);
  readerMeta.innerHTML = `
    <span class="ub-card-cat">${art.categoryLabel}</span>
    ${readerDateStr ? `<span class="ub-status draft">Published ${readerDateStr}</span>` : ""}
    ${art.needs2027Update ? '<span class="ub-status update2027">2027/28 Update</span>' : ""}
  `;
  askRoboUmpLink.href = `index.html`;
  readerContent.innerHTML = "<p>Loading article...</p>";
  relatedSection.classList.add("hidden");
  relatedSection.innerHTML = "";

  try {
    const res = await fetch(`/${art.mdPath}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const mdRaw = await res.text();
    const bodyMd = stripFrontmatter(mdRaw);
    readerContent.innerHTML = window.marked ? window.marked.parse(bodyMd) : `<pre>${bodyMd}</pre>`;
    enhanceTablesForMobile(readerContent);
    injectInArticleAd(readerContent);
    renderRelatedArticles(art);
  } catch (err) {
    readerContent.innerHTML = `<p>Could not load this article (${err.message}).</p>`;
  }

  window.scrollTo({ top: 0, behavior: "smooth" });
}

function closeArticle(pushHistory = false) {
  readerView.classList.add("hidden");
  relatedSection.classList.add("hidden");
  directorySection.classList.remove("hidden");
  if (pushHistory) {
    const url = new URL(window.location.href);
    url.searchParams.delete("article");
    window.history.pushState({}, "", url.toString());
  }
}

backToDirectoryBtn.addEventListener("click", () => closeArticle(true));

searchInput.addEventListener("input", (e) => {
  searchQuery = e.target.value;
  renderArticles();
});

filter2027Checkbox.addEventListener("change", (e) => {
  only2027Updates = e.target.checked;
  renderArticles();
});

if (sortSelect) {
  sortSelect.addEventListener("change", (e) => {
    sortMode = e.target.value;
    // Default A-Z to ascending naturally
    if (sortMode === "az") {
      sortDesc = false;
    } else {
      sortDesc = true;
    }
    if (sortDirToggle) {
      sortDirToggle.textContent = sortDesc ? "↓ Desc" : "↑ Asc";
    }
    renderArticles();
  });
}

if (sortDirToggle) {
  sortDirToggle.addEventListener("click", () => {
    sortDesc = !sortDesc;
    sortDirToggle.textContent = sortDesc ? "↓ Desc" : "↑ Asc";
    renderArticles();
  });
}

window.addEventListener("popstate", () => {
  const params = new URLSearchParams(window.location.search);
  const slug = params.get("article");
  if (slug) openArticle(slug, false);
  else closeArticle(false);
});

async function init() {
  try {
    const res = await fetch("/content/articles-manifest.json?v=1.0.8");
    manifestData = await res.json();
    publishedArticles = (manifestData.articles || []).filter((a) => a.status === "published");
    renderCategories();
    renderArticles();

    const params = new URLSearchParams(window.location.search);
    const initialSlug = params.get("article");
    if (initialSlug) {
      openArticle(initialSlug, false);
    }
  } catch (err) {
    articleStatsBar.textContent = "Unable to load articles.";
    console.error(err);
  }
}

init();
