let manifestData = null;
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
  const buttons = [
    `<button class="ub-cat-pill ${activeCategory === "all" ? "active" : ""}" data-cat="all">All Topics (${manifestData.totalArticles})</button>`
  ];
  for (const cat of manifestData.categories) {
    buttons.push(
      `<button class="ub-cat-pill ${activeCategory === cat.id ? "active" : ""}" data-cat="${cat.id}">${cat.label} (${cat.count})</button>`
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

  const filtered = manifestData.articles.filter((art) => {
    if (activeCategory !== "all" && art.category !== activeCategory) return false;
    if (only2027Updates && !art.needs2027Update) return false;
    if (q) {
      const hay = `${art.title} ${art.categoryLabel} ${art.description} ${art.update2027Note}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const publishedCount = manifestData.articles.filter((a) => a.status === "published").length;
  articleStatsBar.innerHTML = `Showing <strong>${filtered.length}</strong> of <strong>${manifestData.totalArticles}</strong> UmpireBible Reboot articles &bull; <strong>${publishedCount}</strong> published, <strong>${manifestData.totalArticles - publishedCount}</strong> queued for authoring`;

  if (filtered.length === 0) {
    articlesGrid.innerHTML = `<div class="ub-empty">No articles matched your filter. Try clearing the search or ask <a href="index.html">RoboUmp AI</a> directly!</div>`;
    return;
  }

  articlesGrid.innerHTML = filtered
    .map((art) => {
      const statusBadge =
        art.status === "published"
          ? `<span class="ub-status published">Published</span>`
          : `<span class="ub-status draft">Outline Ready</span>`;
      const updateBadge = art.needs2027Update
        ? `<span class="ub-status update2027">2027/28 Update</span>`
        : "";
      const summary =
        art.description ||
        (art.update2027Note
          ? art.update2027Note
          : `Plainspoken umpiring guide covering ${art.title} across NCAA, NFHS, OBR, and CCA.`);

      return `
        <article class="ub-card" data-slug="${art.slug}">
          <div class="ub-card-top">
            <span class="ub-card-cat">${art.categoryLabel}</span>
            <div class="ub-card-badges">${updateBadge}${statusBadge}</div>
          </div>
          <h3 class="ub-card-title">${art.title}</h3>
          <p class="ub-card-desc">${summary}</p>
          <div class="ub-card-footer">
            <a href="articles.html?article=${encodeURIComponent(art.slug)}" class="ub-read-link" data-slug="${art.slug}">
              ${art.status === "published" ? "Read Article →" : "View Outline →"}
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
  const art = manifestData.articles.find((a) => a.slug === slug);
  if (!art) return;

  if (pushHistory) {
    const url = new URL(window.location.href);
    url.searchParams.set("article", slug);
    window.history.pushState({ slug }, "", url.toString());
  }

  directorySection.classList.add("hidden");
  readerView.classList.remove("hidden");
  readerMeta.innerHTML = `
    <span class="ub-card-cat">${art.categoryLabel}</span>
    ${art.needs2027Update ? '<span class="ub-status update2027">2027/28 Update Priority</span>' : ""}
    <span class="ub-status ${art.status === "published" ? "published" : "draft"}">${art.status === "published" ? "Published" : "Draft / Outline"}</span>
  `;
  askRoboUmpLink.href = `index.html`;
  readerContent.innerHTML = "<p>Loading article...</p>";

  try {
    const res = await fetch(art.mdPath);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const mdRaw = await res.text();
    const bodyMd = stripFrontmatter(mdRaw);
    readerContent.innerHTML = window.marked ? window.marked.parse(bodyMd) : `<pre>${bodyMd}</pre>`;
  } catch (err) {
    readerContent.innerHTML = `<p>Could not load this article draft (${err.message}).</p>`;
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
    const res = await fetch("umpirebible/articles-manifest.json");
    manifestData = await res.json();
    renderCategories();
    renderArticles();

    const params = new URLSearchParams(window.location.search);
    const initialSlug = params.get("article");
    if (initialSlug) {
      openArticle(initialSlug, false);
    }
  } catch (err) {
    articleStatsBar.textContent = "Unable to load UmpireBible article catalog.";
    console.error(err);
  }
}

init();
