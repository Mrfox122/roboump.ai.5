let manifestData = null;
let publishedArticles = [];
let activeCategory = "all";
let searchQuery = "";
let only2027Updates = false;

const categoryFilterBar = document.getElementById("categoryFilterBar");
const articlesGrid = document.getElementById("articlesGrid");
const articleStatsBar = document.getElementById("articleStatsBar");
const searchInput = document.getElementById("articleSearchInput");
const filter2027Checkbox = document.getElementById("filter2027Only");

const directorySection = document.getElementById("article-directory");
const readerView = document.getElementById("article-reader-view");
const readerMeta = document.getElementById("reader-meta");
const readerContent = document.getElementById("reader-content");
const backToDirectoryBtn = document.getElementById("backToDirectoryBtn");
const askRoboUmpLink = document.getElementById("askRoboUmpLink");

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

  const filtered = publishedArticles.filter((art) => {
    if (activeCategory !== "all" && art.category !== activeCategory) return false;
    if (only2027Updates && !art.needs2027Update) return false;
    if (q) {
      const hay = `${art.title} ${art.categoryLabel} ${art.description} ${art.update2027Note}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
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
      const summary =
        art.description ||
        `Plainspoken umpiring guide covering ${art.title} across NCAA, NFHS, OBR, and CCA.`;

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
  readerMeta.innerHTML = `
    <span class="ub-card-cat">${art.categoryLabel}</span>
    ${art.needs2027Update ? '<span class="ub-status update2027">2027/28 Update</span>' : ""}
  `;
  askRoboUmpLink.href = `index.html`;
  readerContent.innerHTML = "<p>Loading article...</p>";

  try {
    const res = await fetch(`/${art.mdPath}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const mdRaw = await res.text();
    const bodyMd = stripFrontmatter(mdRaw);
    readerContent.innerHTML = window.marked ? window.marked.parse(bodyMd) : `<pre>${bodyMd}</pre>`;
  } catch (err) {
    readerContent.innerHTML = `<p>Could not load this article (${err.message}).</p>`;
  }

  window.scrollTo({ top: 0, behavior: "smooth" });
}

function closeArticle(pushHistory = false) {
  readerView.classList.add("hidden");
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

window.addEventListener("popstate", () => {
  const params = new URLSearchParams(window.location.search);
  const slug = params.get("article");
  if (slug) openArticle(slug, false);
  else closeArticle(false);
});

async function init() {
  try {
    const res = await fetch("/content/articles-manifest.json?v=1.0.3");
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
