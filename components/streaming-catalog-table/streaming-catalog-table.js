/**
 * <streaming-catalog-table> — streaming-service catalogs in one table,
 * ordered by IMDb rating.
 *
 * The component is data-source agnostic: it renders a feed JSON (schema in
 * feed-schema.md) produced by tools/export-streaming-feed.py or any other
 * exporter that emits the same shape. One row per title, deduplicated
 * across services: IMDb rating (+ vote count), poster + title, the
 * services it is available on, and the description.
 *
 *   <streaming-catalog-table src="./feed.json.gz"></streaming-catalog-table>
 *
 * Attributes:
 *   src          - URL of the feed to load (plain .json or .json.gz; gzip
 *                  is detected by magic bytes, since GH Pages doesn't
 *                  send Content-Encoding)
 *   page-size    - rows rendered per page (default 50; catalogs run to
 *                  tens of thousands of titles, so rendering is paged)
 *   event-source - inherited (defaults resolve to this element's parent)
 *
 * Tabs: All / Movies / Series / Animated Movies / Animated Series /
 * Anime. Categories are mutually exclusive: anime (Japanese animation,
 * movie or series) gets its own tab and is excluded from the animated
 * tabs; the Movies/Series tabs are live-action. Movies are English-only
 * (original_language "en"), with anime the one exception;
 * foreign-language series are kept.
 *
 * Toolbar: text filter (title/description/genres), service toggle chips
 * (a title shows when it is on at least one enabled service), minimum
 * IMDb rating and minimum vote-count selects. The vote
 * floor matters: sorted by raw rating alone, the top of the table fills
 * with obscure 10.0s backed by a handful of votes.
 *
 * Sorting: click a header to sort (click again to reverse); Ctrl/Cmd+click
 * adds columns to a multi-column sort. Default: IMDb rating descending,
 * vote count descending as the tiebreak. Unrated titles sort last.
 *
 * A page can also push data directly by dispatching `streaming:data`
 * with `{ feed }` on the component's event source (its parent by default).
 *
 * Emits: `streaming:data` ({ feed }) on load; `streaming:error`
 *        ({ error }) on fetch/parse failure. Both bubble and are composed.
 *
 * Slots:
 *   <slot name="header"> — rendered above the toolbar
 *   <slot name="footer"> — rendered below the table (attribution etc.)
 */
import { WebComponent } from '../../shared/component-base.js';

const GZIP_MAGIC_1 = 0x1f;
const GZIP_MAGIC_2 = 0x8b;

const TABS = [
  { key: 'all', label: 'All' },
  { key: 'movies', label: 'Movies' },
  { key: 'series', label: 'Series' },
  { key: 'animated-movies', label: 'Animated Movies' },
  { key: 'animated-series', label: 'Animated Series' },
  { key: 'anime', label: 'Anime' },
];

const COLUMNS = [
  { key: 'imdb_rating', label: 'IMDb' },
  { key: 'title', label: 'Title' },
  { key: 'year', label: 'Year' },
  { key: 'genres', label: 'Genre' },
  { key: 'services', label: 'Available on' },
  { key: 'description', label: 'Description', sortable: false },
];

export class StreamingCatalogTable extends WebComponent {
  static get observedAttributes() {
    return ['src', 'tab'];
  }

  #feed = null;
  #loadToken = 0; // generation counter: stale #load() calls bail out
  #pendingSrc = null; // src currently being fetched (dedupes double-load)
  #sortKeys = [{ key: 'imdb_rating', dir: -1 }];
  #query = '';
  #enabledServices = null; // Set of service names; null = all enabled
  #enabledGenres = null; // Set of genre names; null = all enabled
  #tab = 'all';
  #minRating = 0;
  #minVotes = 0;
  #shown = 50;

  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    this.#renderShell();
    this.on('streaming:data', (e) => {
      if (e.target === this || !e.detail || !e.detail.feed) return;
      this.#setFeed(e.detail.feed);
    });
  }

  connectedCallback() {
    this.#shown = this.#pageSize();
    this.#load();
  }

  attributeChangedCallback(name, oldValue, newValue) {
    if (name === 'src' && oldValue !== newValue && this.isConnected) {
      this.#load();
    }
    if (name === 'tab' && oldValue !== newValue && this.#feed) {
      this.#tab = TABS.some((t) => t.key === newValue) ? newValue : 'all';
      this.#shown = this.#pageSize();
      this.#renderTabs();
      this.#renderTable();
    }
  }

  #pageSize() {
    const n = parseInt(this.getAttribute('page-size'), 10);
    return Number.isFinite(n) && n > 0 ? n : 50;
  }

  // -- data loading -------------------------------------------------------

  async #load() {
    const src = this.getAttribute('src');
    if (!src) {
      this.#showStatus('No feed configured (missing src attribute).');
      return;
    }
    if (this.#pendingSrc === src) return;
    const token = ++this.#loadToken;
    this.#pendingSrc = src;
    this.#showStatus('Loading catalog…');
    try {
      const res = await fetch(src);
      if (token !== this.#loadToken) return;
      if (!res.ok) throw new Error(`HTTP ${res.status} loading ${src}`);
      let buf = new Uint8Array(await res.arrayBuffer());
      if (token !== this.#loadToken) return;
      if (buf.length >= 2 && buf[0] === GZIP_MAGIC_1 && buf[1] === GZIP_MAGIC_2) {
        const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'));
        buf = new Uint8Array(await new Response(stream).arrayBuffer());
        if (token !== this.#loadToken) return;
      }
      const feed = JSON.parse(new TextDecoder().decode(buf));
      this.#setFeed(feed);
      this.emit('streaming:data', { feed });
    } catch (err) {
      if (token !== this.#loadToken) return;
      this.#showStatus(`Could not load feed: ${err.message}`);
      this.emit('streaming:error', { error: String((err && err.message) || err) });
    } finally {
      if (token === this.#loadToken) this.#pendingSrc = null;
    }
  }

  /** Re-fetch the current src. */
  refresh() {
    return this.#load();
  }

  #setFeed(feed) {
    this.#feed = feed;
    this.#sortKeys = [{ key: 'imdb_rating', dir: -1 }];
    this.#query = '';
    this.#enabledServices = null;
    this.#enabledGenres = null;
    this.#tab = TABS.some((t) => t.key === this.getAttribute('tab'))
      ? this.getAttribute('tab') : 'all';
    this.#minRating = 0;
    // Default >=1,000 votes: raw rating order otherwise tops out with
    // obscure 10.0s backed by a handful of votes. min-votes="0" opts out.
    const mv = parseInt(this.getAttribute('min-votes'), 10);
    this.#minVotes = Number.isNaN(mv) ? 1000 : mv;
    this.#shown = this.#pageSize();
    this.#render();
  }

  // -- filtering / sorting --------------------------------------------------

  #serviceNames() {
    const names = new Set();
    for (const s of this.#feed.services || []) {
      names.add(typeof s === 'string' ? s : s.name);
    }
    if (!names.size) {
      for (const it of this.#feed.items || []) {
        for (const s of it.services || []) names.add(s);
      }
    }
    return [...names].filter(Boolean);
  }

  // -- categories ---------------------------------------------------------
  // The exporter stamps `category` on each item; derive it when absent so
  // older/hand-made feeds still tab correctly.

  #categoryOf(it) {
    if (it.category) return it.category;
    const animated = (it.genres || []).includes('Animation');
    const japanese = it.original_language === 'ja' ||
      (it.origin_countries || []).includes('JP');
    if (animated && japanese) return 'anime';
    if (it.media_type === 'tv') return animated ? 'animated-series' : 'series';
    return animated ? 'animated-movies' : 'movies';
  }

  /** Movies are English-only; anime is the exception. Series unrestricted. */
  #passesLanguageRule(it) {
    if (it.media_type !== 'movie') return true;
    if (this.#categoryOf(it) === 'anime') return true;
    // Unknown language (old feeds) passes rather than vanishing.
    return !it.original_language || it.original_language === 'en';
  }

  #visibleItems() {
    if (!this.#feed || !Array.isArray(this.#feed.items)) return [];
    const q = this.#query.trim().toLowerCase();
    return this.#feed.items
      .filter((it) => {
        if (!this.#passesLanguageRule(it)) return false;
        if (this.#tab !== 'all' && this.#categoryOf(it) !== this.#tab) return false;
        if (this.#enabledServices &&
            !(it.services || []).some((s) => this.#enabledServices.has(s))) {
          return false;
        }
        // Genre toggles are OR, like services. Genre-less titles pass:
        // unknown genre is not an excluded genre.
        if (this.#enabledGenres && (it.genres || []).length &&
            !it.genres.some((g) => this.#enabledGenres.has(g))) {
          return false;
        }
        if (this.#minRating > 0 &&
            !(typeof it.imdb_rating === 'number' && it.imdb_rating >= this.#minRating)) {
          return false;
        }
        if (this.#minVotes > 0 && !((it.imdb_votes || 0) >= this.#minVotes)) return false;
        if (q) {
          const hay = [it.title, it.description, it.year, it.media_type,
            this.#categoryOf(it), ...(it.genres || []), ...(it.services || [])]
            .join(' ').toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .sort((a, b) => this.#compare(a, b));
  }

  #cellValue(item, key) {
    if (key === 'imdb_rating') {
      return typeof item.imdb_rating === 'number' ? item.imdb_rating : null;
    }
    if (key === 'title') return (item.title || '').toLowerCase();
    if (key === 'year') return typeof item.year === 'number' ? item.year : null;
    if (key === 'services') return (item.services || []).length;
    if (key === 'genres') return ((item.genres || [])[0] || '').toLowerCase();
    return '';
  }

  #compare(a, b) {
    for (const { key, dir } of this.#sortKeys) {
      const va = this.#cellValue(a, key);
      const vb = this.#cellValue(b, key);
      // Missing values always sort last, in either direction.
      if (va === null && vb === null) continue;
      if (va === null) return 1;
      if (vb === null) return -1;
      const cmp = typeof va === 'number' && typeof vb === 'number'
        ? va - vb
        : String(va).localeCompare(String(vb));
      if (cmp !== 0) return cmp * dir;
    }
    // Stable, meaningful tiebreaks: more votes first, then title.
    const votes = (b.imdb_votes || 0) - (a.imdb_votes || 0);
    if (votes !== 0) return votes;
    return String(a.title || '').localeCompare(String(b.title || ''));
  }

  // -- rendering ------------------------------------------------------------

  #renderShell() {
    const style = document.createElement('style');
    style.textContent = `
      :host { display: block; font-family: system-ui, -apple-system, sans-serif; }
      .toolbar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center;
        margin: 8px 0; }
      .toolbar input[type="search"] { flex: 1 1 200px; padding: 6px 10px;
        border: 1px solid var(--streaming-border, #ccc); border-radius: 6px; }
      .toolbar select { padding: 6px 8px; border: 1px solid var(--streaming-border, #ccc);
        border-radius: 6px; background: transparent; color: inherit; }
      .tabs { display: flex; flex-wrap: wrap; gap: 2px; margin: 8px 0 0;
        border-bottom: 2px solid var(--streaming-border, #e0e0e0); }
      .tab { font: inherit; font-size: 14px; padding: 7px 14px; cursor: pointer;
        background: transparent; color: var(--streaming-muted, #666);
        border: 1px solid transparent; border-bottom: none;
        border-radius: 8px 8px 0 0; margin-bottom: -2px; }
      .tab:hover { color: inherit; }
      .tab[aria-selected="true"] { color: var(--streaming-accent, #1a73e8);
        font-weight: 700; border-color: var(--streaming-border, #e0e0e0);
        border-bottom: 2px solid var(--streaming-tab-bg, #fff);
        background: var(--streaming-tab-bg, #fff); }
      .tab .tab-count { font-size: 11px; font-weight: 400;
        color: var(--streaming-muted, #666); margin-left: 5px; }
      .chips { display: flex; flex-wrap: wrap; gap: 6px; }
      .chip { padding: 4px 10px; border: 1px solid var(--streaming-border, #ccc);
        border-radius: 999px; background: var(--streaming-chip-bg, #fff);
        cursor: pointer; font-size: 13px; }
      .chip[aria-pressed="false"] { opacity: 0.45; text-decoration: line-through; }
      .chip[aria-pressed="true"] { background: var(--streaming-accent, #1a73e8);
        color: #fff; border-color: var(--streaming-accent, #1a73e8); }
      .meta { color: var(--streaming-muted, #666); font-size: 13px; }
      .table-wrap { overflow-x: auto; }
      table { border-collapse: collapse; width: 100%; font-size: 14px; }
      th, td { padding: 8px 10px; border-bottom: 1px solid var(--streaming-border, #e0e0e0);
        text-align: left; vertical-align: top; }
      th { white-space: nowrap; user-select: none; }
      th.sortable { cursor: pointer; }
      th.sortable:hover { text-decoration: underline; }
      .sort-prio { font-size: 11px; color: var(--streaming-muted, #666); }
      .rating { font-weight: 700; text-align: center; white-space: nowrap;
        border-radius: 4px; }
      .votes { display: block; font-weight: 400; font-size: 11px;
        color: var(--streaming-muted, #666); }
      .title-cell { display: flex; gap: 10px; align-items: flex-start; min-width: 200px; }
      .title-cell img { width: 46px; height: 69px; object-fit: cover;
        border: 1px solid var(--streaming-border, #e0e0e0); border-radius: 4px;
        background: #fff; flex: none; cursor: zoom-in; }
      .poster-placeholder { width: 46px; height: 69px; flex: none;
        display: flex; align-items: center; justify-content: center;
        border: 1px solid var(--streaming-border, #e0e0e0); border-radius: 4px;
        background: var(--streaming-placeholder-bg, #f1f3f4);
        color: var(--streaming-muted, #666); font-weight: 700; font-size: 15px; }
      .title-cell a { color: inherit; font-weight: 600; }
      .sub { color: var(--streaming-muted, #666); font-size: 12px; margin-top: 2px; }
      .badge { display: inline-block; font-size: 11px; padding: 1px 7px; margin: 1px 2px 1px 0;
        border-radius: 999px; background: var(--streaming-badge-bg, #e8f0fe);
        color: var(--streaming-badge-fg, #1a73e8); white-space: nowrap; }
      .description { min-width: 260px; max-width: 560px; }
      .genre-cell { min-width: 130px; max-width: 210px; }
      .gtag { display: inline-block; font-size: 11px; padding: 1px 7px;
        margin: 1px 2px 1px 0; border-radius: 999px; cursor: pointer;
        background: var(--streaming-genre-bg, #f3e8fd);
        color: var(--streaming-genre-fg, #6b21a8); white-space: nowrap; }
      .gtag.off { opacity: 0.45; text-decoration: line-through; }
      .gtag.more { background: transparent; color: var(--streaming-muted, #666);
        border: 1px dashed var(--streaming-border, #ccc); cursor: default; }
      /* Extra genres stay hidden until hover/focus on the cell, so rows
         keep a uniform height; the +n tag signals there are more. */
      .genre-cell .extra { display: none; }
      .genre-cell:hover .extra, .genre-cell:focus-within .extra {
        display: inline-block; }
      .genre-cell:hover .gtag.more, .genre-cell:focus-within .gtag.more {
        display: none; }
      details.genres { margin: 4px 0; }
      details.genres summary { cursor: pointer; font-size: 13px;
        color: var(--streaming-muted, #666); padding: 4px 0; }
      details.genres .chips { margin-top: 6px; }
      .chip .chip-count { font-size: 11px; opacity: 0.75; margin-left: 4px; }
      .status { padding: 24px; text-align: center; color: var(--streaming-muted, #666); }
      .foot { display: flex; justify-content: space-between; align-items: center;
        padding-top: 10px; font-size: 13px; color: var(--streaming-muted, #666); }
      .foot button { font: inherit; font-size: 13px; padding: 6px 12px;
        border-radius: 8px; border: 1px solid var(--streaming-border, #ccc);
        background: transparent; cursor: pointer; color: inherit; }
      .lightbox { position: fixed; inset: 0; z-index: 9999; display: none;
        align-items: center; justify-content: center;
        background: rgba(0,0,0,.8); cursor: zoom-out; }
      .lightbox.open { display: flex; }
      .lightbox img { max-width: 92vw; max-height: 92vh; object-fit: contain;
        background: #fff; border-radius: 8px; }
      @media (max-width: 640px) {
        table { font-size: 13px; }
        th, td { padding: 6px; }
        .title-cell { min-width: 140px; }
        .description { min-width: 170px; }
        .title-cell img, .poster-placeholder { width: 36px; height: 54px; }
      }
    `;
    this.shadowRoot.appendChild(style);

    const wrap = document.createElement('div');
    wrap.innerHTML = `
      <slot name="header"></slot>
      <div class="tabs" id="tabs" role="tablist" aria-label="Catalog category"></div>
      <div class="toolbar">
        <input type="search" id="q" placeholder="Filter titles…" aria-label="Filter titles">
        <select id="min-rating" aria-label="Minimum IMDb rating">
          <option value="0">Any rating</option>
          <option value="6">IMDb ≥ 6.0</option>
          <option value="7">IMDb ≥ 7.0</option>
          <option value="7.5">IMDb ≥ 7.5</option>
          <option value="8">IMDb ≥ 8.0</option>
          <option value="8.5">IMDb ≥ 8.5</option>
        </select>
        <select id="min-votes" aria-label="Minimum IMDb votes">
          <option value="0">Any votes</option>
          <option value="100">≥ 100 votes</option>
          <option value="1000" selected>≥ 1,000 votes</option>
          <option value="10000">≥ 10,000 votes</option>
          <option value="100000">≥ 100,000 votes</option>
        </select>
        <span class="meta" id="count"></span>
      </div>
      <div class="toolbar"><div class="chips" id="services"></div></div>
      <details class="genres" id="genre-box">
        <summary id="genre-summary">Genres</summary>
        <div class="chips" id="genres"></div>
      </details>
      <div class="meta" id="generated"></div>
      <div class="table-wrap"><div id="body"></div></div>
      <div class="foot">
        <span id="showing"></span>
        <button type="button" id="more">Show more</button>
      </div>
      <div class="lightbox" id="lightbox" role="dialog" aria-label="Poster">
        <img id="lightbox-img" alt="">
      </div>
      <slot name="footer"></slot>
    `;
    this.shadowRoot.appendChild(wrap);

    const resetPage = () => { this.#shown = this.#pageSize(); };
    this.shadowRoot.getElementById('q').addEventListener('input', (e) => {
      this.#query = e.target.value;
      resetPage();
      this.#renderTable();
    });
    this.shadowRoot.getElementById('min-rating').addEventListener('change', (e) => {
      this.#minRating = parseFloat(e.target.value) || 0;
      resetPage();
      this.#renderTable();
    });
    this.shadowRoot.getElementById('min-votes').addEventListener('change', (e) => {
      this.#minVotes = parseInt(e.target.value, 10) || 0;
      resetPage();
      this.#renderTable();
    });
    this.shadowRoot.getElementById('more').addEventListener('click', () => {
      this.#shown += this.#pageSize();
      this.#renderTable();
    });

    const lightbox = this.shadowRoot.getElementById('lightbox');
    lightbox.addEventListener('click', () => lightbox.classList.remove('open'));
    this.shadowRoot.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') lightbox.classList.remove('open');
    });
  }

  #zoom(src) {
    const lightbox = this.shadowRoot.getElementById('lightbox');
    this.shadowRoot.getElementById('lightbox-img').src = src;
    lightbox.classList.add('open');
  }

  #showStatus(msg) {
    const body = this.shadowRoot.getElementById('body');
    if (body) body.innerHTML = `<div class="status">${this.#esc(msg)}</div>`;
  }

  #esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  #render() {
    const feed = this.#feed;
    const gen = this.shadowRoot.getElementById('generated');
    const parts = [];
    if (feed.generated) {
      const d = new Date(feed.generated);
      parts.push(`Catalog checked ${Number.isNaN(d.getTime()) ? feed.generated : d.toLocaleString()}.`);
    }
    if (feed.region) parts.push(`Region: ${feed.region}.`);
    if (feed.sample) parts.push('SAMPLE DATA — not a live catalog.');
    gen.textContent = parts.join(' ');

    // Service toggle chips: all on by default; click to toggle one off/on.
    const chips = this.shadowRoot.getElementById('services');
    chips.innerHTML = '';
    for (const name of this.#serviceNames()) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'chip';
      b.textContent = name;
      b.setAttribute('aria-pressed', 'true');
      b.addEventListener('click', () => {
        if (!this.#enabledServices) {
          this.#enabledServices = new Set(this.#serviceNames());
        }
        if (this.#enabledServices.has(name)) this.#enabledServices.delete(name);
        else this.#enabledServices.add(name);
        b.setAttribute('aria-pressed', String(this.#enabledServices.has(name)));
        this.#shown = this.#pageSize();
        this.#renderTable();
      });
      chips.appendChild(b);
    }
    this.#renderGenreChips();
    this.#renderTabs();
    this.#renderTable();
  }

  #genreCounts() {
    const counts = new Map();
    for (const it of this.#feed.items || []) {
      for (const g of it.genres || []) counts.set(g, (counts.get(g) || 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1]);
  }

  #toggleGenre(name) {
    if (!this.#enabledGenres) {
      this.#enabledGenres = new Set(this.#genreCounts().map(([g]) => g));
    }
    if (this.#enabledGenres.has(name)) this.#enabledGenres.delete(name);
    else this.#enabledGenres.add(name);
    this.#shown = this.#pageSize();
    this.#renderGenreChips();
    this.#renderTable();
  }

  #renderGenreChips() {
    const box = this.shadowRoot.getElementById('genres');
    if (!box || !this.#feed) return;
    const counts = this.#genreCounts();
    const off = this.#enabledGenres
      ? counts.filter(([g]) => !this.#enabledGenres.has(g)).length : 0;
    this.shadowRoot.getElementById('genre-summary').textContent =
      `Genres (${counts.length})` + (off ? ` — ${off} off` : '');
    box.innerHTML = '';
    for (const [name, count] of counts) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'chip';
      b.dataset.genre = name;
      b.innerHTML = `${this.#esc(name)}<span class="chip-count">${count.toLocaleString()}</span>`;
      b.setAttribute('aria-pressed',
        String(!this.#enabledGenres || this.#enabledGenres.has(name)));
      b.addEventListener('click', () => this.#toggleGenre(name));
      box.appendChild(b);
    }
  }

  #renderTabs() {
    const box = this.shadowRoot.getElementById('tabs');
    if (!box || !this.#feed) return;
    const counts = { all: 0 };
    for (const it of this.#feed.items || []) {
      if (!this.#passesLanguageRule(it)) continue;
      counts.all++;
      const cat = this.#categoryOf(it);
      counts[cat] = (counts[cat] || 0) + 1;
    }
    box.innerHTML = '';
    for (const tab of TABS) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'tab';
      b.setAttribute('role', 'tab');
      b.dataset.tab = tab.key;
      b.setAttribute('aria-selected', String(this.#tab === tab.key));
      b.innerHTML = `${this.#esc(tab.label)}` +
        `<span class="tab-count">${(counts[tab.key] || 0).toLocaleString()}</span>`;
      b.addEventListener('click', () => {
        this.#tab = tab.key;
        this.#shown = this.#pageSize();
        this.#renderTabs();
        this.#renderTable();
      });
      box.appendChild(b);
    }
  }

  #sortIndicator(key) {
    const i = this.#sortKeys.findIndex((s) => s.key === key);
    if (i < 0) return '';
    const arrow = this.#sortKeys[i].dir === 1 ? '▲' : '▼';
    const prio = this.#sortKeys.length > 1
      ? `<span class="sort-prio">${i + 1}</span>` : '';
    return ` ${arrow}${prio}`;
  }

  #onHeaderSort(key, evt) {
    const multi = !!(evt.ctrlKey || evt.metaKey);
    const existing = this.#sortKeys.findIndex((s) => s.key === key);
    if (!multi) {
      if (existing === 0 && this.#sortKeys.length === 1) {
        this.#sortKeys[0].dir *= -1;
      } else {
        // Ratings/years read best descending first; titles ascending.
        this.#sortKeys = [{ key, dir: (key === 'title' || key === 'genres') ? 1 : -1 }];
      }
    } else if (existing >= 0) {
      this.#sortKeys[existing].dir *= -1;
    } else {
      this.#sortKeys.push({ key, dir: (key === 'title' || key === 'genres') ? 1 : -1 });
    }
    this.#shown = this.#pageSize();
    this.#renderTable();
  }

  #renderTable() {
    const body = this.shadowRoot.getElementById('body');
    const items = this.#visibleItems();
    const total = (this.#feed.items || []).length;
    this.shadowRoot.getElementById('count').textContent =
      `${items.length.toLocaleString()} of ${total.toLocaleString()} titles`;

    const slice = items.slice(0, this.#shown);
    this.shadowRoot.getElementById('showing').textContent = items.length
      ? `Showing ${slice.length.toLocaleString()} of ${items.length.toLocaleString()}`
      : '';
    this.shadowRoot.getElementById('more').style.display =
      items.length > this.#shown ? '' : 'none';

    if (!items.length) {
      body.innerHTML = '<div class="status">No titles match the current filters.</div>';
      return;
    }

    const th = (col) => col.sortable === false
      ? `<th>${this.#esc(col.label)}</th>`
      : `<th class="sortable" data-key="${col.key}" role="columnheader" tabindex="0" ` +
        `title="Click to sort. Ctrl/Cmd+click adds to a multi-column sort.">` +
        `${this.#esc(col.label)}${this.#sortIndicator(col.key)}</th>`;

    const cellFor = (it, key) => {
      if (key === 'imdb_rating') {
        if (typeof it.imdb_rating !== 'number') return '<td class="rating">—</td>';
        // 5.0 = red, 7.5 = yellow-green, 10 = green.
        const hue = Math.round(Math.max(0, Math.min(120, (it.imdb_rating - 5) * 24)));
        const votes = it.imdb_votes
          ? `<span class="votes">${it.imdb_votes.toLocaleString()} votes</span>` : '';
        return `<td class="rating" style="background:hsl(${hue},75%,88%)" ` +
          `title="IMDb rating">${it.imdb_rating.toFixed(1)}${votes}</td>`;
      }
      if (key === 'title') {
        const initial = this.#esc((it.title || '?').trim().charAt(0).toUpperCase());
        // onerror: sandboxed previews (e.g. chat attachments) block
        // external images; fall back to the initial placeholder instead
        // of a broken-image icon.
        const poster = it.poster
          ? `<img loading="lazy" src="${this.#esc(it.poster)}" alt="" ` +
            `data-full="${this.#esc(it.poster_full || it.poster)}" ` +
            `data-initial="${initial}" ` +
            `onerror="this.outerHTML='<span class=poster-placeholder aria-hidden=true>'+this.dataset.initial+'</span>'">`
          : `<span class="poster-placeholder" aria-hidden="true">${initial}</span>`;
        const label = this.#esc(it.title || '—');
        const title = it.url
          ? `<a href="${this.#esc(it.url)}" target="_blank" rel="noopener">${label}</a>`
          : label;
        const sub = [it.media_type === 'tv' ? 'TV' : 'Movie',
          ...(it.genres || [])].filter(Boolean).join(' · ');
        return `<td><div class="title-cell">${poster}<div>${title}` +
          `<div class="sub">${this.#esc(sub)}</div></div></div></td>`;
      }
      if (key === 'year') {
        return `<td>${typeof it.year === 'number' ? it.year : '—'}</td>`;
      }
      if (key === 'genres') {
        const genres = it.genres || [];
        if (!genres.length) return '<td class="genre-cell">—</td>';
        const tag = (g, extra) => {
          const off = this.#enabledGenres && !this.#enabledGenres.has(g);
          return `<span class="gtag${extra ? ' extra' : ''}${off ? ' off' : ''}" ` +
            `data-genre="${this.#esc(g)}" tabindex="0" ` +
            `title="Toggle ${this.#esc(g)}">${this.#esc(g)}</span>`;
        };
        const shown = genres.slice(0, 2).map((g) => tag(g, false)).join('');
        const rest = genres.slice(2);
        const more = rest.length
          ? `<span class="gtag more">+${rest.length}</span>` +
            rest.map((g) => tag(g, true)).join('')
          : '';
        return `<td class="genre-cell" title="${this.#esc(genres.join(', '))}">` +
          `${shown}${more}</td>`;
      }
      if (key === 'services') {
        const badges = (it.services || []).map((s) => {
          const types = (it.service_types || {})[s] || [];
          const suffix = types.includes('flatrate') ? ''
            : types.includes('free') ? ' (free)'
            : types.includes('ads') ? ' (ads)' : '';
          return `<span class="badge">${this.#esc(s + suffix)}</span>`;
        }).join('');
        return `<td>${badges || '—'}</td>`;
      }
      if (key === 'description') {
        return `<td class="description">${this.#esc(it.description || '—')}</td>`;
      }
      return '<td>—</td>';
    };

    let html = '<table><thead><tr>';
    for (const col of COLUMNS) html += th(col);
    html += '</tr></thead><tbody>';
    for (const it of slice) {
      html += '<tr>';
      for (const col of COLUMNS) html += cellFor(it, col.key);
      html += '</tr>';
    }
    html += '</tbody></table>';
    body.innerHTML = html;

    body.querySelectorAll('.gtag[data-genre]').forEach((el) => {
      el.addEventListener('click', () => this.#toggleGenre(el.dataset.genre));
    });
    body.querySelectorAll('th.sortable').forEach((el) => {
      const go = (evt) => this.#onHeaderSort(el.getAttribute('data-key'), evt || {});
      el.addEventListener('click', go);
      el.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go({}); }
      });
    });
    body.querySelectorAll('.title-cell img').forEach((img) => {
      img.addEventListener('click', (e) => {
        e.stopPropagation();
        this.#zoom(img.getAttribute('data-full'));
      });
    });
  }
}

customElements.define('streaming-catalog-table', StreamingCatalogTable);
