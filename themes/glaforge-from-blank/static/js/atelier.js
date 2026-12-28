/* Atelier Ink — Lightweight Progressive Enhancements
 * - Two-state color-scheme toggle (Modern Web Guidance pattern)
 * - Code block copy buttons
 * - Native <dialog closedby="any"> lightbox + Safari fallback
 * - Lazy-loaded Pagefind static search modal (Cmd/Ctrl+K)
 * - Sticky TOC active heading observer
 * - Archive instant filter & year jump bar
 */
(function () {
  'use strict';

  /* 1. Color-scheme toggle (two-state override reverting to system preference) */
  const metaScheme = document.querySelector('meta[name="color-scheme"]');
  const themeBtn = document.getElementById('themeToggleBtn');
  const darkMql = window.matchMedia('(prefers-color-scheme: dark)');

  function getSystemScheme() {
    return darkMql.matches ? 'dark' : 'light';
  }

  function getStoredScheme() {
    try {
      return localStorage.getItem('color-scheme');
    } catch (_) {
      return null;
    }
  }

  function getEffectiveScheme() {
    return getStoredScheme() || getSystemScheme();
  }

  function applyMetaScheme(stored) {
    if (!metaScheme) return;
    metaScheme.content = stored || 'light dark';
  }

  if (themeBtn) {
    themeBtn.addEventListener('click', () => {
      const current = getEffectiveScheme();
      const target = current === 'dark' ? 'light' : 'dark';
      const system = getSystemScheme();
      try {
        if (target === system) {
          localStorage.removeItem('color-scheme');
          applyMetaScheme(null);
        } else {
          localStorage.setItem('color-scheme', target);
          applyMetaScheme(target);
        }
      } catch (_) {
        applyMetaScheme(target);
      }
    });
  }

  window.addEventListener('storage', (e) => {
    if (e.key === 'color-scheme') {
      applyMetaScheme(e.newValue);
    }
  });

  /* Helper: Safari backdrop light-dismiss fallback for <dialog closedby="any"> */
  function attachLightDismissFallback(dialog) {
    if (!dialog || 'closedBy' in HTMLDialogElement.prototype) return;
    dialog.addEventListener('click', (event) => {
      if (event.target !== dialog) return;
      const rect = dialog.getBoundingClientRect();
      const inside =
        rect.top <= event.clientY &&
        event.clientY <= rect.top + rect.height &&
        rect.left <= event.clientX &&
        event.clientX <= rect.left + rect.width;
      if (!inside) dialog.close();
    });
  }

  /* 2. Code block copy buttons */
  document.querySelectorAll('.code-copy-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const shell = btn.closest('.code-shell');
      const codeEl = shell ? shell.querySelector('pre code') : null;
      if (!codeEl) return;
      const text = codeEl.innerText;
      try {
        await navigator.clipboard.writeText(text);
        btn.textContent = '✓ Copied';
      } catch (_) {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
        btn.textContent = '✓ Copied';
      }
      window.setTimeout(() => {
        btn.textContent = 'Copy';
      }, 1600);
    });
  });

  /* 3. Native <dialog> Image Lightbox */
  const lightbox = document.getElementById('imageLightbox');
  const lightboxImg = document.getElementById('lightboxImg');
  const lightboxCap = document.getElementById('lightboxCaption');
  const lightboxClose = document.getElementById('lightboxCloseBtn');
  attachLightDismissFallback(lightbox);

  if (lightbox && lightboxImg) {
    document.querySelectorAll('[data-lightbox-src]').forEach((trigger) => {
      trigger.addEventListener('click', () => {
        lightboxImg.src = trigger.getAttribute('data-lightbox-src') || '';
        lightboxImg.alt = trigger.getAttribute('data-lightbox-alt') || '';
        const cap = trigger.getAttribute('data-lightbox-caption') || '';
        if (lightboxCap) {
          lightboxCap.textContent = cap;
          lightboxCap.hidden = !cap;
        }
        lightbox.showModal();
      });
    });

    if (lightboxClose) {
      lightboxClose.addEventListener('click', () => lightbox.close());
    }
  }

  /* 4. Pagefind Static Search Modal (Cmd/Ctrl + K) */
  const searchDialog = document.getElementById('searchDialog');
  const searchTrigger = document.getElementById('searchTriggerBtn');
  const searchClose = document.getElementById('searchCloseBtn');
  const searchInput = document.getElementById('searchModalInput');
  const searchResults = document.getElementById('searchModalResults');
  attachLightDismissFallback(searchDialog);

  let pagefindModule = null;
  let pagefindUnavailable = false;
  let searchTimer = null;

  async function ensurePagefind() {
    if (pagefindModule || pagefindUnavailable) return pagefindModule;
    try {
      const mod = await import('/pagefind/pagefind.js');
      await mod.init();
      pagefindModule = mod;
      return mod;
    } catch (_) {
      pagefindUnavailable = true;
      return null;
    }
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  async function runSearch(query) {
    if (!searchResults) return;
    const trimmed = query.trim();
    if (!trimmed) {
      searchResults.innerHTML =
        '<div class="search-empty">Type a keyword to search across 24 years of posts and talks…</div>';
      return;
    }

    const pf = await ensurePagefind();
    if (!pf) {
      searchResults.innerHTML =
        '<div class="search-empty">Search index not built yet for this local preview. Run <code>hugo && npx -y pagefind --site public</code> to populate <code>/pagefind/</code>.</div>';
      return;
    }

    const res = await pf.search(trimmed);
    if (!res.results.length) {
      searchResults.innerHTML =
        '<div class="search-empty">No matching posts or talks for “' + escapeHtml(trimmed) + '”.</div>';
      return;
    }

    const top = await Promise.all(res.results.slice(0, 10).map((r) => r.data()));
    searchResults.innerHTML = top
      .map(
        (item) =>
          '<a class="search-result-item" href="' +
          escapeHtml(item.url) +
          '">' +
          '<div class="search-result-title">' +
          escapeHtml(item.meta && item.meta.title ? item.meta.title : item.url) +
          '</div>' +
          (item.excerpt
            ? '<div class="search-result-excerpt">' + item.excerpt + '</div>'
            : '') +
          '</a>'
      )
      .join('');
  }

  function openSearch() {
    if (!searchDialog) return;
    searchDialog.showModal();
    ensurePagefind();
    if (searchInput) {
      searchInput.focus();
      if (!searchInput.value.trim()) {
        runSearch('');
      }
    }
  }

  if (searchTrigger) searchTrigger.addEventListener('click', openSearch);
  if (searchClose && searchDialog) searchClose.addEventListener('click', () => searchDialog.close());

  if (searchInput) {
    searchInput.addEventListener('input', (e) => {
      window.clearTimeout(searchTimer);
      searchTimer = window.setTimeout(() => runSearch(e.target.value), 120);
    });
  }

  window.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      if (searchDialog && searchDialog.open) searchDialog.close();
      else openSearch();
    }
  });

  /* 5. Sticky TOC Active Section Observer */
  const tocLinks = Array.from(document.querySelectorAll('.toc-desktop nav a[href^="#"]'));
  if (tocLinks.length && 'IntersectionObserver' in window) {
    const headingMap = new Map();
    tocLinks.forEach((link) => {
      const id = decodeURIComponent(link.getAttribute('href').slice(1));
      const heading = document.getElementById(id);
      if (heading) headingMap.set(heading, link);
    });

    const observer = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            tocLinks.forEach((l) => l.classList.remove('is-active'));
            const active = headingMap.get(entry.target);
            if (active) active.classList.add('is-active');
          }
        });
      },
      { rootMargin: '-80px 0px -70% 0px', threshold: 0 }
    );

    headingMap.forEach((_, heading) => observer.observe(heading));
  }

  /* 6. Archive Live Filter & Year Jump Pills */
  const archiveInput = document.getElementById('archiveFilterInput');
  const archiveType = document.getElementById('archiveTypeFilter');
  const yearPills = Array.from(document.querySelectorAll('[data-archive-year-pill]'));
  const yearGroups = Array.from(document.querySelectorAll('[data-archive-year-group]'));

  if (yearGroups.length) {
    let selectedYear = 'all';

    function filterArchive() {
      const query = archiveInput ? archiveInput.value.toLowerCase().trim() : '';
      const type = archiveType ? archiveType.value : 'all';

      yearGroups.forEach((group) => {
        const groupYear = group.getAttribute('data-archive-year-group');
        const yearMatches = selectedYear === 'all' || groupYear === selectedYear;
        let visibleInYear = 0;

        const monthGroups = group.querySelectorAll('[data-archive-month-group]');
        if (monthGroups.length) {
          monthGroups.forEach((monthGroup) => {
            let visibleInMonth = 0;
            monthGroup.querySelectorAll('[data-archive-entry]').forEach((entry) => {
              const entryType = entry.getAttribute('data-entry-type') || 'post';
              const text = (entry.getAttribute('data-entry-search') || '').toLowerCase();
              const show =
                yearMatches &&
                (type === 'all' || entryType === type) &&
                (!query || text.includes(query));
              entry.hidden = !show;
              if (show) {
                visibleInMonth++;
                visibleInYear++;
              }
            });
            monthGroup.hidden = visibleInMonth === 0;
          });
        } else {
          group.querySelectorAll('[data-archive-entry]').forEach((entry) => {
            const entryType = entry.getAttribute('data-entry-type') || 'post';
            const text = (entry.getAttribute('data-entry-search') || '').toLowerCase();
            const show =
              yearMatches &&
              (type === 'all' || entryType === type) &&
              (!query || text.includes(query));
            entry.hidden = !show;
            if (show) visibleInYear++;
          });
        }

        group.hidden = visibleInYear === 0;
      });
    }

    if (archiveInput) archiveInput.addEventListener('input', filterArchive);
    if (archiveType) archiveType.addEventListener('change', filterArchive);

    yearPills.forEach((pill) => {
      pill.addEventListener('click', () => {
        selectedYear = pill.getAttribute('data-archive-year-pill') || 'all';
        yearPills.forEach((p) => p.classList.toggle('is-active', p === pill));
        filterArchive();
      });
    });
  }
})();
