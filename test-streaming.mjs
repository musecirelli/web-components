/**
 * Functional test for the streaming-catalog-table component.
 * Run: node test-streaming.mjs (requires jsdom: npm install jsdom)
 */
import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';

const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
  url: 'http://localhost/',
  runScripts: 'dangerously',
});

global.window = dom.window;
global.document = dom.window.document;
global.HTMLElement = dom.window.HTMLElement;
global.CustomEvent = dom.window.CustomEvent;
global.ShadowRoot = dom.window.ShadowRoot;
global.customElements = dom.window.customElements;

await import('./shared/component-base.js');
await import('./components/streaming-catalog-table/streaming-catalog-table.js');

const feed = JSON.parse(readFileSync(
  new URL('./components/streaming-catalog-table/sample-feed.json', import.meta.url),
  'utf8'));

function makeTable(attrs = { 'min-votes': '0' }) {
  document.body.innerHTML = '';
  const el = document.createElement('streaming-catalog-table');
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  document.body.appendChild(el);
  document.body.dispatchEvent(new CustomEvent('streaming:data', {
    detail: { feed }, bubbles: true, composed: true,
  }));
  return el;
}

const rows = (el) => [...el.shadowRoot.querySelectorAll('tbody tr')];
const titles = (el) => rows(el).map((r) =>
  r.querySelector('.title-cell a, .title-cell div div').textContent.trim());
const titleOf = (r) => r.querySelector('.title-cell').textContent;

let failures = 0;
function assert(cond, msg) {
  if (cond) { console.log(`  PASS: ${msg}`); }
  else { console.log(`  FAIL: ${msg}`); failures++; }
}

console.log('Test 1: default sort is IMDb rating desc, unrated last');
{
  const el = makeTable();
  const t = rows(el).map(titleOf);
  assert(t[0].includes('Obscure Sample Short'),
    `raw 10.0 first before vote filtering (${t[0].slice(0, 40)}…)`);
  assert(t[1].includes('Breaking Bad'), '9.5 second');
  assert(t[t.length - 1].includes('Unrated Sample Title'), 'unrated last');
  assert(rows(el).length === feed.items.length,
    `all ${feed.items.length} sample rows rendered`);
}

console.log('Test 1b: default min-votes is 1000 (obscure 10.0 hidden)');
{
  const el = makeTable({});
  const t = rows(el).map(titleOf);
  assert(t[0].includes('Breaking Bad'), 'Breaking Bad first by default');
  assert(!t.some((x) => x.includes('Obscure')), 'obscure 10.0 hidden by default');
}

console.log('Test 2: minimum-votes filter removes the obscure 10.0');
{
  const el = makeTable();
  const sel = el.shadowRoot.getElementById('min-votes');
  sel.value = '1000';
  sel.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  const t = rows(el).map(titleOf);
  assert(t[0].includes('Breaking Bad'), 'Breaking Bad now first');
  assert(!t.some((x) => x.includes('Obscure')), 'obscure title filtered out');
}

console.log('Test 3: service chip toggle filters to enabled services');
{
  const el = makeTable();
  const chips = [...el.shadowRoot.querySelectorAll('#services .chip')];
  assert(chips.length === 8, `8 service chips (got ${chips.length})`);
  // Turn everything off except Apple TV+.
  for (const chip of chips) {
    if (chip.textContent !== 'Apple TV+') chip.click();
  }
  const t = rows(el).map(titleOf);
  assert(t.length === 1 && t[0].includes('Ted Lasso'),
    `only Apple TV+ title remains (${t.length} rows)`);
}

console.log('Test 4: text filter + tabs');
{
  const el = makeTable();
  const q = el.shadowRoot.getElementById('q');
  q.value = 'crime dynasty';
  q.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  let t = rows(el).map(titleOf);
  assert(t.length === 1 && t[0].includes('The Godfather'),
    'description search finds The Godfather');
  q.value = '';
  q.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  const tab = (key) => el.shadowRoot.querySelector(`.tab[data-tab="${key}"]`);
  tab('series').click();
  t = rows(el).map(titleOf);
  assert(t.every((x) => !x.includes('Shawshank')), 'movies hidden on Series tab');
  assert(t.some((x) => x.includes('Breaking Bad')), 'series shown on Series tab');
  assert(t.some((x) => x.includes('Dark')),
    'foreign-language series kept (Dark, German)');
  assert(!t.some((x) => x.includes('Avatar')),
    'animated series not on live-action Series tab');
  tab('animated-movies').click();
  t = rows(el).map(titleOf);
  assert(t.length === 1 && t[0].includes('Spider-Verse'),
    'Animated Movies tab has only the English animated movie');
  tab('animated-series').click();
  t = rows(el).map(titleOf);
  assert(t.length === 1 && t[0].includes('Avatar'),
    'Animated Series tab has only Avatar');
  tab('anime').click();
  t = rows(el).map(titleOf);
  assert(t.length === 2 && t.some((x) => x.includes('Spirited Away')) &&
    t.some((x) => x.includes('Cowboy Bebop')),
    'Anime tab has anime movie + series');
  tab('movies').click();
  t = rows(el).map(titleOf);
  assert(!t.some((x) => x.includes('Spirited Away')),
    'anime movie not on Movies tab');
  assert(tab('all').textContent.includes(String(feed.items.length)),
    'All tab shows total count');
}

console.log('Test 5: pagination respects page-size');
{
  const el = makeTable({ 'page-size': '5' });
  assert(rows(el).length === 5, `5 rows on first page (got ${rows(el).length})`);
  el.shadowRoot.getElementById('more').click();
  assert(rows(el).length === 10, `10 rows after Show more (got ${rows(el).length})`);
  assert(el.shadowRoot.getElementById('showing').textContent.includes('10 of'),
    'showing count updates');
}

console.log('Test 6: header click sorts by title, click again reverses');
{
  const el = makeTable();
  const th = el.shadowRoot.querySelector('th[data-key="title"]');
  th.click();
  let t = rows(el).map(titleOf);
  assert(t[0].includes('Avatar'), `title asc first (${t[0].slice(0, 30)}…)`);
  el.shadowRoot.querySelector('th[data-key="title"]').click();
  t = rows(el).map(titleOf);
  assert(t[0].includes('Unrated Sample Title'), 'title desc after second click');
}

console.log('Test 7: English-only movies, anime excepted (derived categories)');
{
  // No category stamps: component must derive from genres/language.
  const custom = { services: [{ name: 'Netflix' }], items: [
    { id: 'movie:1', title: 'Parasite-like', media_type: 'movie', year: 2019,
      imdb_rating: 8.5, imdb_votes: 100000, services: ['Netflix'],
      genres: ['Drama'], original_language: 'ko', origin_countries: ['KR'],
      description: 'Korean live-action movie.' },
    { id: 'movie:2', title: 'Anime Film', media_type: 'movie', year: 2001,
      imdb_rating: 8.6, imdb_votes: 100000, services: ['Netflix'],
      genres: ['Animation'], original_language: 'ja', origin_countries: ['JP'],
      description: 'Japanese animated movie.' },
    { id: 'movie:3', title: 'English Film', media_type: 'movie', year: 2000,
      imdb_rating: 8.0, imdb_votes: 100000, services: ['Netflix'],
      genres: ['Drama'], original_language: 'en', origin_countries: ['US'],
      description: 'English movie.' },
  ] };
  document.body.innerHTML = '';
  const el = document.createElement('streaming-catalog-table');
  document.body.appendChild(el);
  document.body.dispatchEvent(new CustomEvent('streaming:data', {
    detail: { feed: custom }, bubbles: true, composed: true,
  }));
  let t = rows(el).map(titleOf);
  assert(t.length === 2 && !t.some((x) => x.includes('Parasite')),
    'non-English movie excluded even on All tab');
  assert(t.some((x) => x.includes('Anime Film')), 'anime movie kept');
  el.shadowRoot.querySelector('.tab[data-tab="anime"]').click();
  t = rows(el).map(titleOf);
  assert(t.length === 1 && t[0].includes('Anime Film'),
    'derived anime category tabs correctly');
}

console.log('Test: genre column, chips, toggle filtering, hover extras');
{
  const el = makeTable();
  const headers = [...el.shadowRoot.querySelectorAll('th')].map((h) => h.textContent);
  assert(headers.some((h) => h.includes('Genre')), 'Genre column present');
  const chips = [...el.shadowRoot.querySelectorAll('#genres .chip')];
  assert(chips.length === 12, `12 genre chips from sample feed (got ${chips.length})`);
  assert(el.shadowRoot.getElementById('genre-summary').textContent.includes('Genres (12)'),
    'genre summary shows count');
  // Dark has 3 genres: 2 shown + +1 extra hidden until hover.
  const bb = rows(el).find((r) => titles(el)[rows(el).indexOf(r)] === 'Dark');
  const cell = bb.querySelector('.genre-cell');
  assert(cell.querySelectorAll('.gtag:not(.extra):not(.more)').length === 2,
    'two genre tags shown inline');
  assert(cell.querySelector('.gtag.more').textContent === '+1',
    '+1 tag signals hidden genres');
  assert(cell.querySelectorAll('.gtag.extra').length === 1,
    'extra genre present for hover reveal');
  // Toggle Drama off via chip: Drama-only titles vanish, multi-genre stay.
  const before = rows(el).length;
  chips.find((c) => c.dataset.genre === 'Drama').click();
  const after = rows(el).map(titleOf);
  assert(after.length < before, 'toggling Drama off filters rows');
  assert(after.some((x) => x.includes('Breaking Bad')),
    'multi-genre title stays via Crime (OR logic)');
  assert(el.shadowRoot.getElementById('genre-summary').textContent.includes('1 off'),
    'summary reports 1 genre off');
  // Toggle back on via a genre tag in the table.
  const tag = el.shadowRoot.querySelector('.gtag[data-genre="Crime"]');
  tag.click();
  assert(el.shadowRoot.getElementById('genre-summary').textContent.includes('2 off'),
    'clicking a table genre tag toggles it too');
}

console.log(failures ? `\n${failures} failure(s)` : '\nAll tests passed');
process.exit(failures ? 1 : 0);
