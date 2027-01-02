(function () {
  const STORAGE_KEY = "roboump_theme";

  function applyTheme(theme) {
    const isDark = theme === "dark";
    document.documentElement.classList.toggle("dark-mode", isDark);
    document.body && document.body.classList.toggle("dark-mode", isDark);

    const btn = document.getElementById("themeToggleBtn");
    if (btn) {
      btn.textContent = isDark ? "☀️ Light" : "🌙 Dark";
      btn.setAttribute("aria-label", isDark ? "Switch to light mode" : "Switch to dark mode");
      btn.setAttribute("aria-pressed", String(isDark));
    }
  }

  // Apply saved theme immediately to minimize flash
  let initialTheme = "light";
  try {
    initialTheme = localStorage.getItem(STORAGE_KEY) || "light";
  } catch (e) {}
  applyTheme(initialTheme);

  function mountToggle() {
    applyTheme(initialTheme);
    const btn = document.getElementById("themeToggleBtn");
    if (!btn) return;
    btn.addEventListener("click", () => {
      const next = document.documentElement.classList.contains("dark-mode") ? "light" : "dark";
      initialTheme = next;
      try {
        localStorage.setItem(STORAGE_KEY, next);
      } catch (e) {}
      applyTheme(next);
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mountToggle);
  } else {
    mountToggle();
  }
})();
