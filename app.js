'use strict';

// Your deployed Google Apps Script Web App URL (ends in /exec)
const APPS_SCRIPT_URL = 'https://script.google.com/macros/s/AKfycbwR4cmTPkfUAj-GqZ_znxNdgxIErGdRx_awkBCxBvRIW4C5CeOlwmyIP6Ph9yUzw3vw/exec';

const STORE = {
  books: 'dlsl-books-v1',     // last list we saw, for an instant first paint
  covers: 'dlsl-covers-v3',   // cover lookups (v3: author must match; drops older picks)
  claims: 'dlsl-my-claims-v1', // claims made from this browser (with release tokens)
  name: 'dlsl-name-v1',       // pre-fill the name box next time
  groupBy: 'dlsl-group-by-v1', // visitor's grouping choice
};
const COVER_MISS_TTL_MS = 7 * 24 * 60 * 60 * 1000; // retry "no cover found" after a week
const RECENT_CLAIM_MS = 5 * 60 * 1000;

let allBooks = [];
let selectedBook = null;
let submitting = false;
let myClaims = loadJson(STORE.claims, []); // [{token, title, author, name, at}]
let coverCache = loadJson(STORE.covers, {});

const $ = (id) => document.getElementById(id);
const grid = $('grid');
const statusMsg = $('statusMsg');
const summary = $('summary');
const myClaimsBox = $('myClaims');
const searchInput = $('searchInput');
const genreFilter = $('genreFilter');
const statusFilter = $('statusFilter');
const groupBy = $('groupBy');
const claimDialog = $('claimDialog');
const claimForm = $('claimForm');
const claimerName = $('claimerName');
const dialogError = $('dialogError');
const confirmClaim = $('confirmClaim');
const cancelClaim = $('cancelClaim');
const claimAnon = $('claimAnon');
const claimHint = $('claimHint');

// ---------- data ----------

async function loadBooks() {
  if (APPS_SCRIPT_URL.startsWith('PASTE_')) {
    setStatus('Setup needed: paste the Apps Script /exec URL into APPS_SCRIPT_URL in app.js.', 'error');
    return;
  }
  try {
    const res = await fetch(APPS_SCRIPT_URL, { cache: 'no-store' });
    const data = await res.json();
    if (!data.ok || !Array.isArray(data.books)) throw new Error(data.error || 'Bad response');
    allBooks = data.books;
    saveJson(STORE.books, { books: allBooks, at: Date.now() });
    pruneMyClaims();
    populateGenres();
    if (statusMsg.dataset.kind === 'info') setStatus('');
    render();
    fetchCovers(allBooks);
  } catch (err) {
    console.error(err);
    setStatus(allBooks.length
      ? "Couldn't refresh the list, so this may be slightly out of date. Try reloading in a minute."
      : "Couldn't load the book list. Please reload the page in a minute.", 'error');
  }
}

function populateGenres() {
  const current = genreFilter.value;
  const genres = [...new Set(allBooks.map(b => b.genre).filter(Boolean))].sort();
  genreFilter.innerHTML = '<option value="ALL">All Genres</option>' +
    genres.map(g => `<option value="${escapeHtml(g)}">${escapeHtml(g)}</option>`).join('');
  if (genres.includes(current)) genreFilter.value = current;
}

// ---------- "my claims" (stored only in this browser) ----------

const norm = (s) => String(s || '').trim().toLowerCase();

function myClaimFor(book) {
  if (book.status !== 'Claimed') return null;
  return myClaims.find(c => norm(c.title) === norm(book.title)) || null;
}

/** Forget claims that no longer exist (David reset the book, or removed it from the list). */
function pruneMyClaims() {
  const now = Date.now();
  const before = myClaims.length;
  myClaims = myClaims.filter(c => {
    if (now - c.at < RECENT_CLAIM_MS) return true; // a response from before the claim may still be in flight
    const book = allBooks.find(b => norm(b.title) === norm(c.title));
    return book && book.status === 'Claimed';
  });
  if (myClaims.length !== before) saveJson(STORE.claims, myClaims);
}

function renderMyClaims() {
  if (!myClaims.length) { myClaimsBox.hidden = true; return; }
  myClaimsBox.hidden = false;
  myClaimsBox.innerHTML = `
    <strong>Books you've claimed</strong>
    <ul>${myClaims.map(c => `<li>${escapeHtml(c.title)}${c.author ? ` by ${escapeHtml(c.author)}` : ''}</li>`).join('')}</ul>
    <small>Remembered on this device only. Changed your mind? Use "Release my claim" on the book.</small>`;
}

// ---------- rendering ----------

function render() {
  const q = searchInput.value.trim().toLowerCase();
  const g = genreFilter.value;
  const s = statusFilter.value;

  const available = allBooks.filter(b => b.status === 'Available').length;
  summary.textContent = allBooks.length ? `${available} of ${allBooks.length} books still available` : '';
  renderMyClaims();

  const matches = (b) => {
    if (g !== 'ALL' && b.genre !== g) return false;
    if (s === 'Mine') { if (!myClaimFor(b)) return false; }
    else if (s !== 'ALL' && b.status !== s) return false;
    if (!q) return true;
    return `${b.title} ${b.author} ${b.series}`.toLowerCase().includes(q);
  };

  // Groups are decided from the whole list, so a group keeps its heading even
  // when a filter hides some of its books.
  //   series-author: series groups first, then authors for the books left over
  //   series / author: only that kind of group
  const mode = groupBy.value;
  const seriesGroups = mode === 'series' || mode === 'series-author' ? buildSeriesGroups(allBooks) : [];
  const inSeries = new Set(seriesGroups.flatMap(gr => gr.books));
  const authorGroups = mode === 'author' || mode === 'series-author'
    ? buildAuthorGroups(allBooks.filter(b => !inSeries.has(b)))
    : [];
  const grouped = new Set([...inSeries, ...authorGroups.flatMap(gr => gr.books)]);

  const seriesHtml = seriesGroups.map(gr => groupBlockHtml(gr, matches, 'Series', '')).join('');
  const authorHtml = authorGroups.map(gr => groupBlockHtml(gr, matches, 'Author', ' author-group')).join('');
  const singles = allBooks.filter(b => !grouped.has(b) && matches(b));

  if (!seriesHtml && !authorHtml && !singles.length) {
    grid.innerHTML = allBooks.length ? '<p class="empty">No books match your filters.</p>' : '';
    return;
  }

  const anyGroups = seriesHtml || authorHtml;
  grid.innerHTML =
    (seriesHtml ? `<h2 class="section-title">Series</h2>${seriesHtml}` : '') +
    (authorHtml ? `<h2 class="section-title">By Author</h2>${authorHtml}` : '') +
    (singles.length
      ? `${anyGroups ? '<h2 class="section-title">More Books</h2>' : ''}<div class="grid">${singles.map(cardHtml).join('')}</div>`
      : '');
  jumpToHash();
}

function groupBlockHtml(gr, matches, kind, extraClass) {
  const shown = gr.books.filter(matches);
  if (!shown.length) return '';
  const avail = gr.books.filter(b => b.status === 'Available').length;
  const slug = groupSlug(gr.label);
  return `
    <section class="series-group${extraClass}" id="${slug}">
      <div class="series-head">
        <h3>${escapeHtml(gr.label)}</h3>
        <span>${kind} · ${gr.books.length} books · ${avail} available</span>
        <button type="button" class="btn-share" data-slug="${slug}" data-label="${escapeHtml(gr.label)}"
                title="Copy a link straight to this ${kind.toLowerCase()}">🔗 Share</button>
      </div>
      ${kind === 'Series' ? progressHtml(gr.books.length - avail, gr.books.length) : ''}
      ${kind === 'Series' && gr.books.some(b => b.isbn)
        ? '<p class="match-note">📚 Matching set: the preferred edition (ISBN) is listed on each book so the covers match on the shelf.</p>'
        : ''}
      <div class="grid">${shown.map(cardHtml).join('')}</div>
    </section>`;
}

// ---------- share links (…/library-list/#sun-eater) ----------

/** "The Sun Eater" -> "sun-eater"; used as the group's id and its link. */
function groupSlug(label) {
  return String(label).toLowerCase().replace(/^the\s+/, '').replace(/['’]/g, '').replace(/&/g, ' and ')
    .trim().replace(SERIES_SUFFIX, '') // "Arkship Trilogy" -> "arkship"
    .replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '') || 'group';
}

let pendingHash = decodeURIComponent(location.hash.slice(1)); // jump target once the list has loaded

/** Scroll to the linked group and flash it. Returns false if it isn't on the page yet. */
function jumpToHash() {
  if (!pendingHash) return true;
  const el = document.getElementById(pendingHash);
  if (!el) return false;
  pendingHash = '';
  el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  el.classList.remove('flash');
  void el.offsetWidth; // restart the animation
  el.classList.add('flash');
  return true;
}

window.addEventListener('hashchange', () => {
  pendingHash = decodeURIComponent(location.hash.slice(1));
  jumpToHash();
});

async function shareGroup(btn) {
  const url = location.origin + location.pathname + '#' + btn.dataset.slug;
  const title = `${btn.dataset.label} on David's Library Shopping List`;
  try {
    if (navigator.share && matchMedia('(pointer: coarse)').matches) { // phones: native share sheet
      await navigator.share({ title, url });
      return;
    }
    await navigator.clipboard.writeText(url);
    btn.textContent = '✓ Link copied';
  } catch (err) {
    if (err && err.name === 'AbortError') return; // closed the share sheet
    window.prompt('Copy this link:', url);
    return;
  }
  clearTimeout(btn._t);
  btn._t = setTimeout(() => { btn.textContent = '🔗 Share'; }, 2000);
}

/** "3 of 7 claimed" bar for a series; celebrates when the whole set is covered. */
function progressHtml(claimed, total) {
  const pct = Math.round((claimed / total) * 100);
  const text = claimed === total ? `🎉 Complete set claimed (${total} of ${total})`
    : claimed === 0 ? `0 of ${total} claimed. Be the first!`
    : `${claimed} of ${total} claimed`;
  return `
      <div class="series-progress${claimed === total ? ' done' : ''}">
        <div class="bar" role="progressbar" aria-valuemin="0" aria-valuemax="${total}" aria-valuenow="${claimed}"
             aria-label="${claimed} of ${total} claimed"><div style="width:${pct}%"></div></div>
        <span>${text}</span>
      </div>`;
}

// ---------- author grouping ----------
// Authors with 2+ books get a group. In "Series & Author" mode this only sees the
// books not already in a series group; in "By Author" mode it sees every book.

function buildAuthorGroups(books) {
  const map = new Map();
  for (const b of books) {
    const author = String(b.author || '').trim();
    if (!author) continue;
    const key = author.toLowerCase().replace(/\s+/g, ' ');
    if (!map.has(key)) map.set(key, { label: author, books: [] });
    map.get(key).books.push(b);
  }
  return [...map.values()]
    .filter(gr => gr.books.length >= 2)
    .map(gr => ({ label: gr.label, books: gr.books.sort(compareSeriesOrder) }))
    .sort((x, y) => y.books.length - x.books.length || x.label.localeCompare(y.label));
}

// ---------- series grouping ----------
// Books group together when their "Series & Book #" values share a base name:
//   "Warhammer 40,000: Blood Angels"           -> Warhammer 40,000
//   "Commonwealth: The Void Trilogy (Book 1)"  -> Commonwealth  (same group as "The Commonwealth Saga")
//   "Imperial Radch Universe (Standalone)"     -> Imperial Radch
// Only names shared by 2+ books become a group. "Standalone" never groups.

const SERIES_SUFFIX = /\s+(universe|saga|series|trilogy|duology|quartet|quintet|cycle|sequence|chronicles)$/;

function seriesInfo(b) {
  const raw = String(b.series || '').trim();
  if (!raw || /^standalone\b/i.test(raw)) return null;
  const num = raw.match(/\((?:book|vol\.?|volume|#)\s*(\d+(?:\.\d+)?)/i);
  const base = raw.replace(/\s*\([^)]*\)\s*$/, '').trim(); // e.g. "Polity Universe: Agent Cormac"
  const label = base.split(':')[0].trim();
  if (!label) return null;
  const key = label.toLowerCase().replace(/^the\s+/, '').replace(SERIES_SUFFIX, '').trim();
  return { key, label, sub: base.toLowerCase(), num: num ? parseFloat(num[1]) : Infinity };
}

/** Reading order inside a group: sub-series together, then book number, then sheet order. */
function compareSeriesOrder(a, b) {
  const x = seriesInfo(a), y = seriesInfo(b);
  const xs = x ? x.sub : '￿', ys = y ? y.sub : '￿'; // books with no series go last
  return xs.localeCompare(ys) || (x ? x.num : Infinity) - (y ? y.num : Infinity) || a.row - b.row;
}

function buildSeriesGroups(books) {
  const map = new Map();
  for (const b of books) {
    const info = seriesInfo(b);
    if (!info) continue;
    if (!map.has(info.key)) map.set(info.key, { labels: [], items: [] });
    const gr = map.get(info.key);
    gr.labels.push(info.label);
    gr.items.push(b);
  }
  return [...map.values()]
    .filter(gr => gr.items.length >= 2)
    .map(gr => ({
      label: gr.labels.reduce((a, c) => (c.length < a.length ? c : a)), // shortest name reads best
      books: gr.items.sort(compareSeriesOrder),
    }))
    .sort((x, y) => x.label.localeCompare(y.label));
}

function cardHtml(b) {
    const isAvailable = b.status === 'Available';
    const mine = myClaimFor(b);
    let badge, action;
    if (isAvailable) {
      badge = '<span class="badge available">Available</span>';
      action = `<button class="btn-claim" data-row="${b.row}">Claim This Book</button>`;
    } else if (mine) {
      badge = '<span class="badge mine">Claimed by you</span>';
      action = `<button class="btn-release" data-token="${escapeHtml(mine.token)}">Release my claim</button>`;
    } else {
      badge = `<span class="badge claimed">Claimed by ${escapeHtml(b.claimedBy || 'Anonymous')}</span>`;
      action = '<button class="btn-disabled" disabled>Already Claimed</button>';
    }
    return `
      <article class="card${isAvailable ? '' : mine ? ' is-mine' : ' is-claimed'}">
        <div>
          <a class="cover-link" href="${escapeHtml(amazonUrl(b))}" target="_blank" rel="noopener noreferrer"
             title="Find &quot;${escapeHtml(b.title)}&quot; on Amazon">
            <div class="cover-wrap" data-cover-row="${b.row}">${coverHtml(b)}</div>
            <span class="cover-hint">View on Amazon ↗</span>
          </a>
          <div style="margin-top:0.65rem">
            <div class="genre">${escapeHtml(b.genre || 'Book')}</div>
            <h2 class="title">${escapeHtml(b.title)}</h2>
            <div class="author">${escapeHtml(b.author)}</div>
            ${b.series ? `<div class="meta">${escapeHtml(b.series)}</div>` : ''}
            ${b.isbn
              ? `<div class="edition">Preference: ${b.edition ? escapeHtml(b.edition) + ' · ' : ''}ISBN ${escapeHtml(b.isbn)}</div>`
              : `<div class="meta">Format: ${escapeHtml(b.format)}</div>`}
            ${b.notes ? `<div class="meta">${escapeHtml(b.notes)}</div>` : ''}
          </div>
        </div>
        <div>
          <div style="margin-bottom:0.55rem">${badge}</div>
          ${action}
        </div>
      </article>`;
}

/** Amazon book search: the ISBN if there is one, otherwise title + first author. */
function amazonUrl(b) {
  const k = b.isbn || [b.title, firstAuthor(b.author)].filter(Boolean).join(' ');
  return 'https://www.amazon.com/s?' + new URLSearchParams({ k, i: 'stripbooks' });
}

function fallbackCoverHtml(b) {
  return `<div class="fallback-cover">
    <div class="fc-title">${escapeHtml(b.title)}</div>
    ${b.author ? `<div class="fc-author">${escapeHtml(b.author)}</div>` : ''}
  </div>`;
}

/** ISBN-13 (978…) -> ISBN-10, which Amazon's image server is keyed on. */
function isbn10(isbn) {
  if (!/^978\d{10}$/.test(isbn)) return isbn.length === 10 ? isbn : null;
  const core = isbn.slice(3, 12);
  let s = 0;
  for (let i = 0; i < 9; i++) s += (10 - i) * Number(core[i]);
  const c = (11 - (s % 11)) % 11;
  return core + (c === 10 ? 'X' : String(c));
}

/** Cover URLs to try in order: exact edition (Amazon, then Open Library) for a pinned ISBN, else the search result. */
function coverUrls(b) {
  if (b.isbn) {
    const ten = isbn10(b.isbn);
    return [
      ten && `https://images-na.ssl-images-amazon.com/images/P/${ten}.01.L.jpg`,
      `https://covers.openlibrary.org/b/isbn/${encodeURIComponent(b.isbn)}-M.jpg?default=false`,
    ].filter(Boolean);
  }
  const entry = coverCache[coverKey(b)];
  return entry && entry.url ? [entry.url] : [];
}

function coverHtml(b) {
  const [first, ...rest] = coverUrls(b);
  return first
    ? `<img src="${escapeHtml(first)}" data-next="${escapeHtml(rest.join(' '))}" alt="Cover of ${escapeHtml(b.title)}" loading="lazy" />`
    : fallbackCoverHtml(b);
}

// A cover that fails to load moves on to the next source, then to the styled text cover.
// Amazon answers a missing cover with a 1x1 image instead of an error, so treat tiny images as missing.
// ('load'/'error' don't bubble, so listen in the capture phase.)
function nextCover(img) {
  const rest = (img.dataset.next || '').split(' ').filter(Boolean);
  if (rest.length) {
    img.dataset.next = rest.slice(1).join(' ');
    img.src = rest[0];
    return;
  }
  const wrap = img.closest('.cover-wrap');
  const book = wrap && allBooks.find(b => b.row === Number(wrap.dataset.coverRow));
  if (book) wrap.innerHTML = fallbackCoverHtml(book);
}
grid.addEventListener('error', (e) => { if (e.target.tagName === 'IMG') nextCover(e.target); }, true);
grid.addEventListener('load', (e) => {
  if (e.target.tagName === 'IMG' && e.target.naturalWidth < 10) nextCover(e.target);
}, true);

// ---------- covers (Open Library) ----------
// The Covers API can't look up by title, so search for the book and use the
// cover id of the best match. Results are cached in localStorage.

function coverKey(b) { return `${b.title}|${b.author}`.toLowerCase(); }

// Cover choice, in order:
//   1. the book's default Open Library cover, if that edition is in English
//      (the default is usually the most widely used cover)
//   2. otherwise the best-matching English edition's cover (then any English edition)
//   3. otherwise the styled text cover; misses are retried weekly as Open Library grows
// An ISBN in Col I skips all of this (see coverUrl).

async function getJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return res.json();
}

const olCover = (id) => `https://covers.openlibrary.org/b/id/${id}-M.jpg`;
const quoted = (s) => String(s).replace(/["\\]/g, ' ').trim();
const firstAuthor = (a) => String(a || '').split(/\s*(?:&|,|\band\b)\s*/)[0].trim();

async function isEnglishEdition(editionKey) {
  if (!editionKey) return true; // unknown: trust the default
  const ed = await getJson(`https://openlibrary.org/books/${editionKey}.json`);
  const langs = (ed.languages || []).map(l => l.key);
  return !langs.length || langs.includes('/languages/eng');
}

// Last name of the first author ("Neal Asher" -> "asher"), for matching
// Open Library's spellings like "Neal L. Asher".
const surname = (a) => (firstAuthor(a).split(/\s+/).pop() || '').replace(/[^\p{L}'-]/gu, '').toLowerCase();

// Comparable title: lowercase, "&" = "and", no punctuation or leading "The".
const titleKey = (t) => String(t || '').toLowerCase().replace(/&/g, ' and ')
  .replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/^the /, '');

async function openLibraryCover(b) {
  const author = firstAuthor(b.author);
  const last = surname(b.author);
  const title = `title:"${quoted(b.title)}"`;
  const queries = author
    ? [`${title} author:"${quoted(author)}"`, `${title} author:"${quoted(last)}"`, title]
    : [title];
  for (const q of queries) {
    const params = new URLSearchParams({
      q, lang: 'en', limit: '5',
      fields: 'key,title,author_name,author_alternative_name,cover_i,cover_edition_key,editions,editions.cover_i,editions.language',
    });
    const data = await getJson('https://openlibrary.org/search.json?' + params);
    // Never take a different book: one title must start with the other (OL may have
    // "Exodus" for "Exodus: The Archimedes Engine", but never "The Good Soldier" for
    // "The Soldier", nor a box set), and the author must match (any spelling OL knows).
    const want = titleKey(b.title);
    const docs = (data.docs || []).filter(doc => {
      const got = titleKey(doc.title);
      return got && (got.startsWith(want) || want.startsWith(got));
    }).filter(doc =>

      (!last || [...(doc.author_name || []), ...(doc.author_alternative_name || [])]
        .some(n => n.toLowerCase().includes(last))));
    for (const doc of docs) {
      if (doc.cover_i && await isEnglishEdition(doc.cover_edition_key)) return olCover(doc.cover_i);
      const eng = ((doc.editions && doc.editions.docs) || [])
        .find(e => e.cover_i && (e.language || []).includes('eng'));
      if (eng) return olCover(eng.cover_i);
      if (doc.key && doc.cover_i) { // default cover is foreign: look through all editions
        const fromEditions = await englishEditionCover(doc.key);
        if (fromEditions) return fromEditions;
      }
    }
  }
  return null;
}

async function englishEditionCover(workKey) {
  const data = await getJson(`https://openlibrary.org${workKey}/editions.json?limit=100`);
  const eng = (data.entries || []).find(e =>
    (e.covers || []).some(c => c > 0) &&
    (e.languages || []).some(l => l.key === '/languages/eng'));
  return eng ? olCover(eng.covers.find(c => c > 0)) : null;
}

async function lookupCover(b) {
  return openLibraryCover(b);
}

async function fetchCovers(books) {
  const now = Date.now();
  const seen = new Set();
  const todo = books.filter(b => {
    if (b.isbn) return false;
    const key = coverKey(b);
    if (seen.has(key)) return false;
    seen.add(key);
    const entry = coverCache[key];
    return !entry || (!entry.url && now - entry.t > COVER_MISS_TTL_MS);
  });

  let next = 0;
  async function worker() {
    while (next < todo.length) {
      const b = todo[next++];
      try {
        coverCache[coverKey(b)] = { url: await lookupCover(b), t: Date.now() };
      } catch {
        continue; // network hiccup: don't cache, try again next visit
      }
      saveJson(STORE.covers, coverCache);
      const wrap = grid.querySelector(`[data-cover-row="${b.row}"]`);
      if (wrap) wrap.innerHTML = coverHtml(b);
    }
  }
  await Promise.all([worker(), worker(), worker()]); // be polite: 3 at a time
}

// ---------- claiming & releasing ----------

async function postJson(body) {
  try {
    // text/plain keeps this a "simple" request, so no CORS preflight
    // (Apps Script can't answer OPTIONS requests).
    const res = await fetch(APPS_SCRIPT_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(body),
    });
    return await res.json();
  } catch (err) {
    console.error(err);
    return { ok: false, error: 'Network problem. Please check your connection and try again.' };
  }
}

grid.addEventListener('click', (e) => {
  const claimBtn = e.target.closest('.btn-claim');
  if (claimBtn) return openClaimDialog(Number(claimBtn.dataset.row));
  const releaseBtn = e.target.closest('.btn-release');
  if (releaseBtn) return releaseClaim(releaseBtn);
  const shareBtn = e.target.closest('.btn-share');
  if (shareBtn) return shareGroup(shareBtn);
});

function openClaimDialog(row) {
  selectedBook = allBooks.find(b => b.row === row);
  if (!selectedBook) return;
  $('claimBookLabel').textContent =
    `"${selectedBook.title}"${selectedBook.author ? ' by ' + selectedBook.author : ''}`;
  claimerName.value = loadJson(STORE.name, '');
  claimAnon.checked = false; // public is the default
  updateClaimHint();
  dialogError.textContent = '';
  setSubmitting(false);
  claimDialog.showModal();
  claimerName.focus();
}

function updateClaimHint() {
  const name = claimerName.value.trim() || 'your name';
  claimHint.textContent = claimAnon.checked
    ? 'Other visitors will see "Claimed by Anonymous". David still sees your name.'
    : `Other visitors will see "Claimed by ${name}".`;
}
claimAnon.addEventListener('change', updateClaimHint);
claimerName.addEventListener('input', updateClaimHint);

cancelClaim.addEventListener('click', () => { if (!submitting) claimDialog.close(); });
claimDialog.addEventListener('cancel', (e) => { if (submitting) e.preventDefault(); });

claimForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!selectedBook || submitting) return;
  const name = claimerName.value.trim();
  if (!name) { dialogError.textContent = 'Please enter your name.'; return; }

  const book = selectedBook;
  const anonymous = claimAnon.checked;
  setSubmitting(true);
  dialogError.textContent = '';
  const result = await postJson({ action: 'claim', row: book.row, title: book.title, name, anonymous });
  setSubmitting(false);

  if (result.ok) {
    claimDialog.close();
    saveJson(STORE.name, name);
    if (result.token) {
      myClaims.push({ token: result.token, title: book.title, author: book.author, name, at: Date.now() });
      saveJson(STORE.claims, myClaims);
    }
    book.status = 'Claimed';
    book.claimedBy = anonymous ? '' : name;
    render();
    setStatus(`Thanks, ${name}! "${book.title}" is now marked as claimed.`, 'success');
    loadBooks();
  } else {
    dialogError.textContent = result.error || 'Something went wrong. Please try again.';
    if (result.code === 'ALREADY_CLAIMED' || result.code === 'STALE') loadBooks();
  }
});

async function releaseClaim(btn) {
  const claim = myClaims.find(c => c.token === btn.dataset.token);
  if (!claim) return;
  if (!confirm(`Release your claim on "${claim.title}"?\n\nIt will show as available for someone else to buy.`)) return;

  btn.disabled = true;
  btn.textContent = 'Releasing...';
  const result = await postJson({ action: 'release', token: claim.token });

  if (result.ok || result.code === 'NOT_FOUND') {
    myClaims = myClaims.filter(c => c.token !== claim.token);
    saveJson(STORE.claims, myClaims);
    const book = allBooks.find(b => norm(b.title) === norm(claim.title));
    if (book && result.ok) book.status = 'Available';
    render();
    setStatus(result.ok ? `Released "${claim.title}".` : result.error, result.ok ? 'success' : 'error');
    loadBooks();
  } else {
    btn.disabled = false;
    btn.textContent = 'Release my claim';
    setStatus(result.error || "Couldn't release the claim. Please try again.", 'error');
  }
}

function setSubmitting(on) {
  submitting = on;
  confirmClaim.disabled = on;
  cancelClaim.disabled = on;
  claimerName.disabled = on;
  claimAnon.disabled = on;
  confirmClaim.textContent = on ? 'Claiming...' : 'Confirm Claim';
}

// ---------- utils ----------

function setStatus(text, kind = 'info') {
  statusMsg.textContent = text;
  statusMsg.className = kind;
  statusMsg.dataset.kind = kind;
}

function loadJson(key, fallback) {
  try {
    const v = JSON.parse(localStorage.getItem(key));
    return v == null ? fallback : v;
  } catch {
    return fallback;
  }
}

function saveJson(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage full or blocked */ }
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

searchInput.addEventListener('input', render);
genreFilter.addEventListener('change', render);
statusFilter.addEventListener('change', render);
groupBy.value = loadJson(STORE.groupBy, 'series-author');
if (!groupBy.value) groupBy.value = 'series-author'; // saved value no longer an option
groupBy.addEventListener('change', () => { saveJson(STORE.groupBy, groupBy.value); render(); });

// Show the last-seen list instantly (Apps Script can take a couple of seconds), then refresh.
const saved = loadJson(STORE.books, null);
if (saved && Array.isArray(saved.books) && saved.books.length) {
  allBooks = saved.books;
  populateGenres();
  render();
  setStatus('Checking for updates...');
}
loadBooks();
