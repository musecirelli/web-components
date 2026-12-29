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

function makeTable(attrs = {}) {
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

console.log('Test 4: text filter + media type');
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
  const type = el.shadowRoot.getElementById('media-type');
  type.value = 'tv';
  type.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  t = rows(el).map(titleOf);
  assert(t.every((x) => !x.includes('Shawshank')), 'movies hidden in TV mode');
  assert(t.some((x) => x.includes('Breaking Bad')), 'TV titles shown');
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
  assert(t[0].includes('Breaking Bad'), `title asc first (${t[0].slice(0, 30)}…)`);
  el.shadowRoot.querySelector('th[data-key="title"]').click();
  t = rows(el).map(titleOf);
  assert(t[0].includes('Unrated Sample Title'), 'title desc after second click');
}

console.log(failures ? `\n${failures} failure(s)` : '\nAll tests passed');
process.exit(failures ? 1 : 0);
