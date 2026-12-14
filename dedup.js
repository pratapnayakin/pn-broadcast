#!/usr/bin/env node
/**
 * PN Broadcast (engine: feeds-dedup)
 * ---------------------------------
 * Fetches a list of RSS feeds, removes near-duplicate headlines
 * (the same story reported by many publishers), and writes:
 *
 *   public/<filename>.xml   clean RSS 2.0 feed, one per source
 *   public/index.html       readable page listing every feed
 *
 * Feeds live in feeds.json. To add one, add an entry:
 *
 *   {
 *     "filename": "my-feed",     -> becomes public/my-feed.xml
 *     "title": "My Feed",
 *     "description": "What it covers",
 *     "keywords": ["single word", "some phrase"],
 *     "exclude": ["noise", "junk"]  -> optional, appends -noise -junk
 *   }
 *
 * Keywords are matched exactly as typed (phrases stay phrases).
 * Need full control (operators, site: filters, non-Google sources)?
 * Set "url" instead of "keywords" and it is used as-is.
 *
 * Usage: npm start   (or: node dedup.js)
 */

const fs = require('fs');
const path = require('path');
const Parser = require('rss-parser');

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const CONFIG_FILE = path.join(__dirname, 'feeds.json');
const OUTPUT_DIR = path.join(__dirname, 'public');

// Used to turn keywords into a Google News search URL for feeds that
// do not define their own "url".
const GOOGLE_NEWS_SEARCH = 'https://news.google.com/rss/search';
const GOOGLE_NEWS_LOCALE = { hl: 'en-IN', gl: 'IN', ceid: 'IN:en' };

// Where the site is published. Used to build absolute URLs in feeds.opml.
// If you rename the repository, update this.
const SITE_URL = 'https://pratapnayakin.github.io/pn-broadcast';

// Items older than this many days are dropped. Google News fills low-volume
// feeds with years-old articles. 365 removes multi-year filler while keeping
// low-volume topics usable; override per feed with "maxAgeDays" (e.g. 30 for
// high-volume topics).
const MAX_AGE_DAYS = 365;

// Words too common to help tell two headlines apart.
const STOPWORDS = new Set([
  'the', 'a', 'an', 'in', 'on', 'at', 'to', 'for', 'of', 'and', 'or',
  'is', 'was', 'are', 'were', 'by', 'with', 'from', 'as', 'into', 'over', 'after',
]);

// Two headlines count as the same story when they share at least this
// fraction of their meaningful words (0 = nothing matches, 1 = identical).
// 0.45, tuned from run data: catches reworded duplicates of big news cycles.
// Raise it if genuinely different stories start merging.
const SIMILARITY_THRESHOLD = 0.45;

// How many headlines per feed the index page shows. The full list stays in
// each XML feed; the index is a scannable summary so the file stays small.
const INDEX_HEADLINES_PER_FEED = 10;
// How many of those are visible before the "show more" button: the rest are
// in the page but hidden until asked for.
const INDEX_COMPACT_ITEMS = 3;

// Per-feed fetch guard. Pure Node, no library option needed.
// TIMEOUT per attempt, RETRIES extra tries on fail or timeout.
const FETCH_TIMEOUT_MS = 15000;
const FETCH_RETRIES = 2;

// ---------------------------------------------------------------------------
// Feed URLs
// ---------------------------------------------------------------------------

/**
 * Resolves the URL for one feed. An explicit "url" always wins;
 * otherwise the keywords become: "a" OR "b" OR "c" on Google News.
 * An optional "exclude" list appends -term filters (keyword feeds only).
 * Multi-word terms are quoted: -"gold rate", not -gold rate.
 */
function buildFeedUrl(feed) {
  if (feed.url) return feed.url;
  if (!Array.isArray(feed.keywords) || feed.keywords.length === 0) {
    throw new Error('feed needs either "keywords" or "url"');
  }
  let query = feed.keywords.map((keyword) => `"${keyword}"`).join(' OR ');
  if (Array.isArray(feed.exclude) && feed.exclude.length > 0) {
    const parts = feed.exclude.map((term) => {
      const t = String(term || '').trim();
      return t.includes(' ') ? `-"${t}"` : `-${t}`;
    });
    query += ` ${parts.join(' ')}`;
  }
  // Per-feed locale, e.g. { "hl": "or-IN", "gl": "IN", "ceid": "IN:or" } for
  // Odia-language results. Defaults to the English/India locale above.
  const locale = feed.locale && typeof feed.locale === 'object'
    ? feed.locale
    : GOOGLE_NEWS_LOCALE;
  const params = new URLSearchParams({ q: query, ...locale });
  return `${GOOGLE_NEWS_SEARCH}?${params}`;
}

/**
 * True for Google News URLs. Publisher-strip applies only here.
 * Generic RSS (custom sites) keeps its hyphens intact.
 */
function isGoogleNewsUrl(url) {
  return String(url || '').includes('news.google.com');
}

/**
 * Parse one URL with timeout. Rejects if parser takes too long.
 * Uses Promise.race so no dependency on parser timeout options.
 */
function parseWithTimeout(parser, url) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`fetch timeout after ${FETCH_TIMEOUT_MS}ms`)), FETCH_TIMEOUT_MS);
  });
  const fetch = parser.parseURL(url).finally(() => {
    if (timer) clearTimeout(timer);
  });
  return Promise.race([fetch, timeout]);
}

/**
 * Fetches with retry. Retries on network fail or timeout.
 * Throws last error after all attempts, caller logs [fail].
 */
async function fetchWithRetry(parser, url) {
  let lastErr = null;
  for (let attempt = 0; attempt <= FETCH_RETRIES; attempt++) {
    try {
      return await parseWithTimeout(parser, url);
    } catch (err) {
      lastErr = err;
      // small backoff: 1s, 2s. Keeps hourly run fast but tolerant.
      if (attempt < FETCH_RETRIES) {
        await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
      }
    }
  }
  throw lastErr;
}

// ---------------------------------------------------------------------------
// freehire.me JSON source
// ---------------------------------------------------------------------------

/**
 * Maps one freehire.me job to our item shape.
 * The title carries the company so the headline reads on its own.
 * Description carries location, skills and the source id, which keeps
 * postings with identical titles apart during dedupe.
 */
function mapFreehireJob(job) {
  const company = String(job.company || '').trim();
  const title = String(job.title || '').trim();
  const head = company ? `${title} at ${company}` : title;
  const location = String(job.location || '').trim();
  const skills = Array.isArray(job.skills) ? job.skills.slice(0, 8).join(', ') : '';
  const id = String(job.external_id || job.public_slug || '').trim();
  return {
    title: head,
    // freehire.me now leaves "url" empty and puts the apply link in
    // "apply_url"; without the fallback every job is dropped as linkless.
    link: job.url || job.apply_url || '',
    guid: job.external_id || job.public_slug || job.url || job.apply_url || '',
    pubDate: job.posted_at || '',
    contentSnippet: [location, skills, id].filter(Boolean).join(' | '),
  };
}

/**
 * Maps a freehire.me search response to our item list.
 * Fails loudly when the response shape changes - an empty result that
 * silently hides every job is worse than a visible [fail] line.
 */
function mapFreehireItems(payload) {
  if (payload == null || payload.data === undefined) return [];
  const rows = payload.data;
  if (!Array.isArray(rows)) {
    throw new Error('freehire response changed: "data" is not a list');
  }
  const items = rows.map(mapFreehireJob).filter((it) => it.title && it.link);
  if (rows.length > 0 && items.length === 0) {
    throw new Error(`freehire response changed: ${rows.length} rows, none with a title and link`);
  }
  return items;
}

/** Reads a dotted path ("a.b.c") from a value, or undefined when missing. */
function readPath(source, path) {
  if (!path) return source;
  let value = source;
  for (const key of String(path).split('.')) {
    if (value == null) return undefined;
    value = value[key];
  }
  return value;
}

/**
 * True when a raw source row matches every require rule. A rule is
 * { path, any }: the value at path (a string or a list) must contain one of
 * the words, case-insensitive. Works for JSON rows and RSS items alike.
 */
function matchesRequire(row, rules) {
  if (!Array.isArray(rules) || rules.length === 0) return true;
  return rules.every((rule) => {
    const value = readPath(row, rule.path);
    const values = Array.isArray(value) ? value : value == null ? [] : [value];
    const haystack = values.map((entry) => String(entry).toLowerCase());
    return (rule.any || []).some((word) =>
      haystack.some((entry) => entry.includes(String(word).toLowerCase()))
    );
  });
}

/**
 * Maps one row from a generic JSON job API to our item shape, using the
 * field paths in the feed's "json" config:
 *   { title, company, link, date, id, location, description }
 */
function mapJsonJob(row, spec = {}) {
  const read = (key) => {
    if (!spec[key]) return '';
    const value = readPath(row, spec[key]);
    return value == null ? '' : String(value).trim();
  };
  const title = read('title');
  const company = read('company');
  const head = company ? `${title} at ${company}` : title;
  return {
    title: head,
    link: read('link'),
    guid: read('id') || read('link'),
    pubDate: read('date'),
    contentSnippet: [read('location'), read('description')].filter(Boolean).join(' | '),
  };
}

/**
 * Maps a generic JSON job response to our item list. Like the freehire
 * source, a changed shape fails loudly instead of producing an empty feed.
 */
function mapJsonItems(payload, spec = {}, requireRules) {
  const source = readPath(payload, spec.items);
  if (source == null) return [];
  if (!Array.isArray(source)) throw new Error('JSON feed changed: items is not a list');
  const rows = source.slice(Number(spec.skip) || 0);
  const mapped = rows
    .map((row) => ({ row, item: mapJsonJob(row, spec) }))
    .filter((pair) => pair.item.title && pair.item.link);
  // The shape guard runs before the field filter: "no tech jobs today" is an
  // empty feed, while "no usable rows at all" is a broken API.
  if (rows.length > 0 && mapped.length === 0) {
    throw new Error(`JSON feed changed: ${rows.length} rows, none with a title and link`);
  }
  return mapped
    .filter((pair) => matchesRequire(pair.row, requireRules))
    .map((pair) => pair.item);
}

/** GET a JSON endpoint with the same timeout guard as the RSS fetcher. */
async function fetchJsonWithTimeout(url) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`fetch timeout after ${FETCH_TIMEOUT_MS}ms`)), FETCH_TIMEOUT_MS);
  });
  // The timeout covers the whole request, not just the JSON parse. The
  // AbortSignal also cancels the socket when the timeout wins the race.
  const req = (async () => {
    const res = await fetch(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'PN Broadcast (feeds-dedup)' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  })();
  try {
    return await Promise.race([req, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
/** Fetches JSON with retry. Throws after all attempts, caller logs [fail]. */
async function fetchJsonWithRetry(url) {
  let lastErr = null;
  for (let attempt = 0; attempt <= FETCH_RETRIES; attempt++) {
    try {
      return await fetchJsonWithTimeout(url);
    } catch (err) {
      lastErr = err;
      if (attempt < FETCH_RETRIES) {
        await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
      }
    }
  }
  throw lastErr;
}

/**
 * Fails fast on config mistakes. Call once in main before fetching.
 * Checks duplicate filenames, unknown bundle sources, and category
 * entries that point at feeds which do not exist.
 */
function validateConfig(feeds, bundles, categories) {
  const feedNames = new Set();
  for (const feed of feeds) {
    if (!feed.filename) throw new Error('feed missing "filename"');
    if (feedNames.has(feed.filename)) throw new Error(`duplicate filename "${feed.filename}"`);
    feedNames.add(feed.filename);
    if (!feed.url && (!Array.isArray(feed.keywords) || feed.keywords.length === 0)) {
      throw new Error(`feed "${feed.filename}" needs either "keywords" or "url"`);
    }
  }
  const bundleNames = new Set();
  for (const bundle of bundles || []) {
    if (!bundle.filename) throw new Error('bundle missing "filename"');
    if (bundleNames.has(bundle.filename)) {
      throw new Error(`duplicate bundle filename "${bundle.filename}"`);
    }
    if (feedNames.has(bundle.filename)) {
      throw new Error(`bundle filename "${bundle.filename}" collides with feed filename`);
    }
    bundleNames.add(bundle.filename);
    for (const src of bundle.sources || []) {
      if (!feedNames.has(src)) throw new Error(`bundle "${bundle.filename}" unknown source "${src}"`);
    }
  }
  const names = new Set([...feedNames, ...bundleNames]);
  const slugs = new Set();
  for (const cat of categories || []) {
    if (!cat.slug || !cat.label) throw new Error('category needs "label" and "slug"');
    if (slugs.has(cat.slug)) throw new Error(`duplicate category slug "${cat.slug}"`);
    slugs.add(cat.slug);
    for (const f of cat.filenames || []) {
      if (!names.has(f)) throw new Error(`category "${cat.slug}" unknown feed "${f}"`);
    }
  }
}

// ---------------------------------------------------------------------------
// Headline comparison
// ---------------------------------------------------------------------------

/**
 * Light stemmer: strips common English suffixes so "arrested"/"arrest" and
 * "outages"/"outage" compare as the same word. A heuristic, not linguistics.
 * No "es" rule on purpose: for headline words (outages, issues, cases,
 * releases) the "e" belongs to the stem, so stripping bare "s" is correct.
 * Non-Latin words (Odia) never match these suffixes, so they pass through.
 * Guard: keeps exceptions intact (news, business) and never returns a
 * stem shorter than 3 chars (sing stays sing, not s).
 */
const STEM_EXCEPTIONS = new Set(['news', 'business', 'status', 'this', 'does']);
function stem(word) {
  if (STEM_EXCEPTIONS.has(word)) return word;
  const out = word.replace(/(ing|ed|s)$/, '');
  return out.length >= 3 ? out : word;
}

/**
 * Turns a headline into a Set of meaningful lowercase words.
 * Strips trailing " - Publisher" only for Google News titles.
 * Generic RSS keeps hyphens, else "Rourkela - Power cut" would break.
 */
function extractTokens(title, stripPublisher = true) {
  const input = String(title || '');
  const withoutPublisher = stripPublisher
    ? input.replace(/\s*-\s*[^-]+$/, '')
    : input;
  const lowered = withoutPublisher.toLowerCase();
  const words = lowered
    // drop punctuation (Unicode-aware). \p{M} keeps combining marks - Odia
    // and other Indic vowel signs are marks, not letters, and would
    // otherwise be stripped, corrupting every word.
    .replace(/[^\p{L}\p{M}\p{N}\s]/gu, '')
    .split(/\s+/)
    .filter((word) => word.length > 2 && !STOPWORDS.has(word))
    .map(stem)
    .filter((word) => word.length > 2);
  return new Set(words);
}

/**
 * Sorensen-Dice score: how much two word-sets overlap.
 * 0 = nothing in common, 1 = identical.
 */
function similarityScore(setA, setB) {
  if (setA.size === 0 || setB.size === 0) return 0;
  let matches = 0;
  for (const token of setA) {
    if (setB.has(token)) matches++;
  }
  return (2 * matches) / (setA.size + setB.size);
}

/** True when `tokens` matches any headline we already accepted. */
function isDuplicate(tokens, acceptedSets) {
  return acceptedSets.some(
    (seen) => similarityScore(tokens, seen) >= SIMILARITY_THRESHOLD
  );
}

/**
 * Drops items older than `maxAgeDays`. Items with a missing or unparseable
 * date are kept - we do not discard content we cannot date.
 */
function filterByAge(items, maxAgeDays) {
  const cutoff = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;
  return items.filter((item) => {
    const date = new Date(item.pubDate || item.isoDate || '');
    return Number.isNaN(date.getTime()) || date.getTime() >= cutoff;
  });
}

/**
 * Keeps only items whose title contains any of the filter words
 * (case-insensitive). Slices a broad source down to one topic, e.g. an
 * Odia-language agency filtered to Rourkela. No "filter" field = keep all.
 */
function filterByTitle(items, filterWords) {
  if (!Array.isArray(filterWords) || filterWords.length === 0) return items;
  const words = filterWords.map((word) => String(word).toLowerCase());
  return items.filter((item) => {
    const title = String(item.title || '').toLowerCase();
    return words.some((word) => title.includes(word));
  });
}

// Sorting calls dateValue O(n log n) times per list. Parsing the same date
// string over and over is the only repeated cost in that path, so each item's
// epoch value is computed once and kept for the life of the object.
const DATE_VALUES = new WeakMap();

/**
 * Drops items whose title contains any of the words (case-insensitive).
 * The inverse of `filter`: for noise a search engine matches in the wrong
 * sense, such as "IPO pricing" in a feed about API pricing.
 */
function filterByExcludedTitle(items, words) {
  if (!Array.isArray(words) || words.length === 0) return items;
  const lowered = words.map((word) => String(word).toLowerCase());
  return items.filter((item) => {
    const title = String(item.title || '').toLowerCase();
    return !lowered.some((word) => title.includes(word));
  });
}

/** Milliseconds since epoch for sorting, or 0 when the item has no usable date. */
function dateValue(item) {
  if (DATE_VALUES.has(item)) return DATE_VALUES.get(item);
  const date = new Date(item.pubDate || item.isoDate || '');
  const value = Number.isNaN(date.getTime()) ? 0 : date.getTime();
  DATE_VALUES.set(item, value);
  return value;
}

// ---------------------------------------------------------------------------
// Output helpers
// ---------------------------------------------------------------------------

// Characters that must be escaped inside XML/HTML, mapped to their
// named entities (e.g. the ampersand maps to "amp").
const XML_ENTITIES = { '&': 'amp', '<': 'lt', '>': 'gt', '"': 'quot', "'": 'apos' };

/** Escapes text so it is safe inside both XML and HTML. */
function escapeText(unsafe) {
  return String(unsafe || '').replace(
    /[&<>"']/g,
    (char) => `&${XML_ENTITIES[char]};`
  );
}

/**
 * Allows only http(s) links into href attributes. Feed content is not ours:
 * without this, a source returning "javascript:..." would become a clickable
 * script link on the generated pages.
 */
function safeLink(url) {
  const value = String(url || '').trim();
  return /^https?:\/\//i.test(value) ? value : '#';
}

/** Relative age for index rows, e.g. "2h ago", "5d ago". Empty when dateless. */
function relativeTime(dateString) {
  const t = new Date(dateString).getTime();
  if (Number.isNaN(t)) return '';
  const mins = Math.floor((Date.now() - t) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return `${Math.floor(days / 30)}mo ago`;
}

/** Publisher name from a Google News title suffix, e.g. " - The Hindu". */
function publisherOf(item) {
  if (!isGoogleNewsUrl(item.link)) return '';
  const m = String(item.title || '').match(/\s*-\s*([^-]+)$/);
  return m ? m[1].trim() : '';
}

/**
 * Headline for the web page: strips the trailing " - Publisher" suffix that
 * Google News appends, since the source is shown in the meta line instead.
 * RSS XML keeps the full title; this is display-only.
 */
function displayTitle(item) {
  const title = String(item.title || '');
  if (!isGoogleNewsUrl(item.link)) return title;
  return title.replace(/\s*-\s*[^-]+$/, '');
}

/** Builds one RSS 2.0 channel from a feed config and its unique items. */
function buildRssXml(feed, items) {
  // Self link for validators and readers. Base feeds carry filename,
  // bundles are passed with filename too, so prefer SITE_URL + filename.
  const selfUrl = feed.filename ? `${SITE_URL}/${feed.filename}.xml` : (feed.link || `${SITE_URL}/`);
  const itemsXml = items
    .map((item) => {
      // Fallback chain: pubDate -> isoDate -> now. Avoids empty pubDate
      // which some readers reject. Same chain as dateValue().
      const pub = item.pubDate || item.isoDate || new Date().toUTCString();
      return `
    <item>
      <title>${escapeText(item.title)}</title>
      <link>${escapeText(item.link)}</link>
      <guid isPermaLink="false">${escapeText(item.guid || item.link)}</guid>
      <pubDate>${escapeText(pub)}</pubDate>
      <description>${escapeText(item.contentSnippet || item.content || '')}</description>
    </item>`;
    })
    .join('');

  return `<?xml version="1.0" encoding="UTF-8" ?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>${escapeText(feed.title)}</title>
    <link>${escapeText(feed.link || 'https://news.google.com')}</link>
    <atom:link href="${escapeText(selfUrl)}" rel="self" type="application/rss+xml" />
    <description>${escapeText(feed.description)}</description>
    <lastBuildDate>${new Date().toUTCString()}</lastBuildDate>
    ${itemsXml}
  </channel>
</rss>`;
}

// Note on categories: the list of site sections (label, slug, accent, and
// which feeds go in them) lives in feeds.json under "categories", not here.
// That is what lets the manage UI add a feed to a real section without
// touching this file. Order in that array = order on the page. A "full"
// category spans the full width (breaking bundles on top). Each category
// also gets its own archive page with every story in it.

/** One feed card: title, description, top headlines. */
function renderFeedCard(result) {
  const feed = result.feed;
  const shown = result.items.slice(0, INDEX_HEADLINES_PER_FEED);
  const rows = shown
    .map((item, index) => {
      const pub = item.pubDate || item.isoDate || '';
      const publisher = publisherOf(item);
      const meta = [publisher, relativeTime(pub)].filter(Boolean).join(' | ');
      const extra = index >= INDEX_COMPACT_ITEMS;
      return `
          <li${extra ? ' class="feed-extra" hidden' : ''}>
            <a class="headline" dir="auto" href="${escapeText(safeLink(item.link))}">${escapeText(displayTitle(item))}</a>
            ${meta ? `<span class="meta" dir="auto" title="${escapeText(pub)}">${escapeText(meta)}</span>` : ''}
          </li>`;
    })
    .join('');
  const extraCount = Math.max(0, shown.length - INDEX_COMPACT_ITEMS);
  const more = extraCount
    ? `<button type="button" class="feed-more" aria-expanded="false" data-more="${extraCount}">Show ${extraCount} more</button>`
    : '';

  return `
        <section class="feed" data-feed="${escapeText(feed.filename)}">
          <div class="feed-head">
            <h3 dir="auto">
              <a href="${escapeText(feed.filename)}.xml" title="Open the raw RSS feed">${escapeText(feed.title)}</a>
            </h3>
            <span class="feed-actions">
              <span class="count" title="Headlines shown here vs unique stories in this feed">${shown.length} of ${result.total ?? result.items.length} unique</span>
              <button type="button" class="feed-sub" data-url="${escapeText(SITE_URL)}/${escapeText(feed.filename)}.xml" aria-label="Copy the RSS link for ${escapeText(feed.title)}" title="Copy this feed's RSS URL">RSS</button>
            </span>
          </div>
          <p class="desc" dir="auto">${escapeText(feed.description)}</p>
          <ul>${rows}
          </ul>
          ${more}
        </section>`;
}

/**
 * Per-section drill-down: one chip per feed (a select on narrow screens), so
 * a broad topic like Odisha can be narrowed to one source. Filters the cards
 * in the browser only; the XML feeds are untouched.
 */
function renderSubnav(cat, results) {
  if (results.length < 2) return '';
  const chips = results
    .map((r) => `<button type="button" class="chip" data-feed="${escapeText(r.feed.filename)}">${escapeText(r.feed.title)}<span class="chip-count">${r.items.length}</span></button>`)
    .join('');
  const options = results
    .map((r) => `<option value="${escapeText(r.feed.filename)}">${escapeText(r.feed.title)} (${r.items.length})</option>`)
    .join('');
  return `
        <div class="subnav" data-subnav="${escapeText(cat.slug)}" role="group" aria-label="Filter ${escapeText(cat.label)} by feed">
          <span class="subnav-label" aria-hidden="true">Feeds</span>
          <div class="chips">
            <button type="button" class="chip active" data-feed="">All</button>
            ${chips}
          </div>
          <select class="subnav-select" aria-label="Filter ${escapeText(cat.label)} feeds">
            <option value="">All ${escapeText(cat.label)}</option>
            ${options}
          </select>
        </div>`;
}

/**
 * One category block: a collapsible box with the feed cards inside.
 * emptyNote keeps the box (and its tab) when every card was deduped away.
 */
function renderCategory(cat, results, totalItems, emptyNote, failed = []) {
  const nonEmpty = results.filter((r) => r.items.length > 0);
  if (nonEmpty.length === 0 && !emptyNote && failed.length === 0) return '';
  const cards = nonEmpty.map((r) => renderFeedCard(r)).join('\n');
  const slug = escapeText(cat.slug);
  const allLink = totalItems
    ? `<a class="all-link" href="category-${slug}.html" title="Open the full archive for this topic">All ${totalItems} stories</a>`
    : '';
  const failRows = failed
    .map((f) => `<p class="feed-fail">[fail] ${escapeText(f.title)} - ${escapeText(f.message)}</p>`)
    .join('\n          ');
  const body = nonEmpty.length
    ? `${renderSubnav(cat, nonEmpty)}
          <div class="grid">${cards}
          </div>
          ${failRows}`
    : `${emptyNote ? `<p class="empty-note">${escapeText(emptyNote)}</p>` : ''}
          ${failRows}`;
  return `
      <section class="category" id="cat-${slug}" data-cat="${slug}" style="--cat:${escapeText(cat.accent)}">
        <div class="cat-head">
          <h2 dir="auto">
            <button type="button" class="cat-toggle" aria-expanded="true" aria-controls="cat-body-${slug}" title="Show or hide this topic">
              <span class="chevron" aria-hidden="true"></span>${escapeText(cat.label)}
            </button>
          </h2>
          ${allLink}
        </div>
        <div class="cat-body" id="cat-body-${slug}">
          ${body}
        </div>
      </section>`;
}

/**
 * The reader's topic tree inside the drawer: every visible section with the
 * feeds that have items. The entries are buttons, wired in index.js, so a
 * feed can open its section and filter to itself.
 */
function renderTopicTree(cats, byFilename) {
  return cats
    .map((cat) => {
      const feeds = (cat.filenames || [])
        .map((name) => byFilename[name])
        .filter((r) => r && r.items.length > 0)
        .map((r) => `<li><button type="button" class="tree-link" data-goto-feed="${escapeText(r.feed.filename)}">${escapeText(r.feed.title)}</button></li>`)
        .join('');
      return `
        <div class="tree-topic">
          <button type="button" class="tree-link tree-topic-link" data-goto-topic="${escapeText(cat.slug)}" style="--cat:${escapeText(cat.accent)}">${escapeText(cat.label)}</button>
          <ul>${feeds}</ul>
        </div>`;
    })
    .join('');
}

/** Sticky tab bar. Plain anchors scroll without JS; the inline script below
 * upgrades them to filter tabs. */
function renderTabs(cats) {
  const tabs = [{ slug: 'all', label: 'All', accent: '' }]
    .concat(cats.map((c) => ({ slug: c.slug, label: c.label, accent: c.accent || '' })));
  const links = tabs
    .map((t) => {
      const attrs = t.accent
        ? ` style="--cat:${escapeText(t.accent)}"`
        : ' class="tab-all"';
      return `<a href="#${t.slug === 'all' ? 'top' : `cat-${escapeText(t.slug)}`}" data-tab="${escapeText(t.slug)}" dir="auto"${attrs} title="Show ${escapeText(t.label)}"><span class="tab-dot"></span>${escapeText(t.label)}</a>`;
    })
    .join('\n          ');
  return `
      <nav class="tabs">
          ${links}
          <button type="button" class="tabs-action" id="toggleAll">Collapse all</button>
      </nav>`;
}

/** Top stories for the lead strip: only fresh items qualify. A topic with
 * nothing fresh sits out instead of filling with stale items. At most
 * HERO_AREA_CAP slots per area, so no busy topic sweeps the strip.
 * Every feed is a candidate, so a new feed needs no change here. */
const HERO_MAX_ITEMS = 10;
const HERO_FRESH_HOURS = 1;
const HERO_AREA_CAP = 2;

/**
 * Topic area for the hero cap: the first segment of the filename, so
 * "rourkela-breaking" and "rourkela-crime" share one area, and any new
 * feed is covered without a hardcoded list.
 */
function heroArea(filename) {
  return String(filename || 'more').split('-')[0] || 'more';
}

function buildHero(results) {
  // Source topic per item: bundle items are the same objects as their base
  // feed items, so the first feed holding an item names its topic.
  const sourceOf = new Map();
  for (const r of results || []) {
    const title = r.feed && r.feed.title;
    for (const it of r.items || []) {
      if (!sourceOf.has(it)) sourceOf.set(it, title || '');
    }
  }
  const cutoff = Date.now() - HERO_FRESH_HOURS * 60 * 60 * 1000;
  const candidates = [];
  for (const r of results || []) {
    const area = heroArea(r.feed && r.feed.filename);
    for (const item of (r.items || []).slice(0, 3)) candidates.push({ area, item });
  }
  candidates.sort((a, b) => dateValue(b.item) - dateValue(a.item));
  const seen = [];
  const areaCount = {};
  const hero = [];
  for (const c of candidates) {
    if (hero.length >= HERO_MAX_ITEMS) break;
    if (dateValue(c.item) < cutoff) continue;
    if ((areaCount[c.area] || 0) >= HERO_AREA_CAP) continue;
    const strip = isGoogleNewsUrl(c.item.link);
    const tokens = itemTokens(c.item, strip);
    if (isDuplicate(tokens, seen)) continue;
    seen.push(tokens);
    areaCount[c.area] = (areaCount[c.area] || 0) + 1;
    hero.push({ item: c.item, source: sourceOf.get(c.item) || '' });
  }
  return hero;
}

/**
 * All stories of one category, newest first, cross-deduped across its feeds.
 * Job postings are kept by id: two roles at one company are different items.
 */
function buildCategoryItems(cat, byFilename) {
  const seen = [];
  const seenIds = new Set();
  const seenLinks = new Set();
  const items = [];
  for (const filename of cat.filenames || []) {
    const result = byFilename[filename];
    if (!result) continue;
    for (const item of result.items) {
      const link = String(item.link || '');
      if (link && seenLinks.has(link)) continue;
      if (link) seenLinks.add(link);
      if (item._dedupeById) {
        const id = item.guid || item.link;
        if (seenIds.has(id)) continue;
        seenIds.add(id);
        items.push(item);
        continue;
      }
      const strip = isGoogleNewsUrl(item.link);
      const tokens = itemTokens(item, strip);
      if (!isDuplicate(tokens, seen)) {
        seen.push(tokens);
        items.push(item);
      }
    }
  }
  items.sort((a, b) => dateValue(b) - dateValue(a));
  return items;
}

/**
 * The build time, as a <time> element.
 *
 * The build runs on a UTC runner, so the timestamp baked into the HTML is
 * always UTC. The datetime attribute carries the machine-readable value and
 * a small script converts it to the reader's own timezone, so the page
 * shows local time. The visible text is the UTC form, which is what shows
 * if the script does not run.
 */
function updatedTime() {
  const now = new Date();
  return `<time class="updated-time" datetime="${now.toISOString()}">${now.toUTCString()}</time>`;
}

/**
 * One archive page per category: every story in that category, newest first.
 * The front page stays a scannable summary; this is the full list.
 */
function buildArchiveHtml(cat, items) {
  const rows = items
    .map((item) => {
      const pub = item.pubDate || item.isoDate || '';
      const publisher = publisherOf(item);
      const meta = [publisher, relativeTime(pub)].filter(Boolean).join(' | ');
      return `
          <li>
            <a class="headline" dir="auto" href="${escapeText(safeLink(item.link))}">${escapeText(displayTitle(item))}</a>
            ${meta ? `<span class="meta" dir="auto" title="${escapeText(pub)}">${escapeText(meta)}</span>` : ''}
          </li>`;
    })
    .join('');

  const updated = updatedTime();
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="description" content="All ${escapeText(String(items.length))} ${escapeText(cat.label)} stories, deduplicated. PN Broadcast.">
  <link rel="icon" type="image/png" sizes="32x32" href="favicon-32.png">
  <link rel="icon" type="image/svg+xml" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'><rect width='32' height='32' rx='7' fill='%23e86a17'/><circle cx='10' cy='22' r='3' fill='white'/><path d='M6 14a10 10 0 0 1 10 10' stroke='white' stroke-width='3' fill='none' stroke-linecap='round'/><path d='M6 7a17 17 0 0 1 17 17' stroke='white' stroke-width='3' fill='none' stroke-linecap='round'/></svg>">
  <title>${escapeText(cat.label)} - all stories - PN Broadcast</title>
  <link rel="stylesheet" href="site.css">
</head>
<body>
  <div class="wrap" id="top">
    <header class="masthead archive-head" style="--cat:${escapeText(cat.accent)}">
      <h1 class="brand" dir="auto">${escapeText(cat.label)}</h1>
      <p class="tagline">All ${items.length} stories, deduplicated. Updated ${updated}.</p>
      <div class="mast-row">
        <a class="all-link" href="./" title="Back to the front page">Back to PN Broadcast</a>
        <a class="subscribe" href="feeds.opml" title="Import every feed into your reader (OPML)">Subscribe to all feeds</a>
      </div>
    </header>
    <main class="archive">
      <ul>${rows}
      </ul>
    </main>
    <footer>Generated by PN Broadcast. Personal project, view-only.</footer>
  </div>
<script src="site.js"></script>
</body>
</html>`;
}

/** Lead story strip under the masthead. Each row names its topic. */function renderHero(entries) {
  if (entries.length === 0) return '';
  const rows = entries
    .map((w) => {
      const item = w.item;
      const pub = item.pubDate || item.isoDate || '';
      const publisher = publisherOf(item);
      const meta = [publisher, w.source, relativeTime(pub)].filter(Boolean).join(' | ');
      return `
          <li>
            <a class="hero-headline" dir="auto" href="${escapeText(safeLink(item.link))}">${escapeText(displayTitle(item))}</a>
            ${meta ? `<span class="meta" dir="auto" title="${escapeText(pub)}">${escapeText(meta)}</span>` : ''}
          </li>`;
    })
    .join('');
  return `
      <section class="hero">
        <h2 class="hero-label">Top Stories</h2>
        <ol class="hero-list">${rows}
        </ol>
      </section>`;
}


/**
 * Builds the index page and one archive page per category.
 * Returns { html, archives } where archives is a list of
 * { filename, html } pairs to write to public/.
 * categories comes from feeds.json so the manage UI can edit it.
 */
function buildPages(results, categories, failures = []) {
  const failedByFilename = new Map((failures || []).map((failure) => [failure.filename, failure]));
  const byFilename = {};
  for (const result of results) byFilename[result.feed.filename] = result;

  // A config without categories is allowed: every feed falls into "More".
  const cats = Array.isArray(categories) ? categories : [];
  // Hidden topics stay in feeds.json (and keep their feeds out of "More")
  // but are not rendered at all.
  const visibleCats = cats.filter((cat) => !cat.hidden);
  // Feeds (or bundles) that live only in hidden topics are hidden from the
  // hero too - otherwise a paused topic would still surface in Top Stories.
  const hiddenOnly = new Set(
    cats
      .filter((cat) => cat.hidden)
      .flatMap((cat) => cat.filenames || [])
      .filter((name) => !visibleCats.some((cat) => (cat.filenames || []).includes(name)))
  );
  // One story once across the topic boxes. Bundles are summaries, so they
  // neither consume nor filter; regular feed cards do. Each card keeps at
  // most the 10 headlines it would show anyway.
  const pageSeen = [];
  const pageLinks = new Set();
  const pageResults = (list) =>
    list.map((result) => {
      if (Array.isArray(result.feed.sources)) return result;
      const kept = [];
      for (const item of result.items) {
        if (kept.length >= INDEX_HEADLINES_PER_FEED) break;
        const link = String(item.link || '');
        if (link && pageLinks.has(link)) continue;
        const tokens = itemTokens(item, isGoogleNewsUrl(item.link));
        if (isDuplicate(tokens, pageSeen)) continue;
        if (link) pageLinks.add(link);
        pageSeen.push(tokens);
        kept.push(item);
      }
      return { ...result, items: kept, total: result.items.length };
    });

  const sections = [];
  const shownCats = [];
  const archives = [];
  // The page-filtered results, so the drawer tree never links to an empty card.
  const shownByFilename = {};
  for (const cat of visibleCats) {
    const catResults = pageResults(
      (cat.filenames || []).map((f) => byFilename[f]).filter(Boolean)
    );
    for (const result of catResults) shownByFilename[result.feed.filename] = result;
    const failed = (cat.filenames || []).map((name) => failedByFilename.get(name)).filter(Boolean);
    if (catResults.length === 0 && failed.length === 0) continue;
    const items = buildCategoryItems(cat, byFilename);
    archives.push({ filename: `category-${cat.slug}.html`, html: buildArchiveHtml(cat, items) });
    // A section with nothing to show keeps its tab: it says why (all deduped
    // away, no items this run) and names any feed that failed to fetch.
    const hasCards = catResults.some((r) => r.items.length > 0);
    const hadItems = catResults.some((r) => (r.total ?? r.items.length) > 0);
    const emptyNote = hasCards
      ? ''
      : hadItems
        ? 'Nothing new here - these stories are already shown in another topic.'
        : 'No items this run.';
    const html = renderCategory(cat, catResults, items.length, emptyNote, failed);
    if (html) {
      sections.push(html);
      shownCats.push(cat);
    }
  }
  // Safety net: any feed not listed above still appears.
  const known = new Set(cats.flatMap((c) => c.filenames || []));
  const leftovers = results.filter((r) => !known.has(r.feed.filename));
  if (leftovers.length > 0) {
    const more = { label: 'More', slug: 'more', accent: '#607d8b', filenames: leftovers.map((r) => r.feed.filename) };
    const items = buildCategoryItems(more, byFilename);
    archives.push({ filename: `category-${more.slug}.html`, html: buildArchiveHtml(more, items) });
    const html = renderCategory(more, pageResults(leftovers), items.length);
    if (html) {
      sections.push(html);
      shownCats.push(more);
    }
  }

  const updated = updatedTime();
  const hero = renderHero(buildHero(results.filter((r) => !hiddenOnly.has(r.feed.filename))));
  const tabs = renderTabs(shownCats);
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="description" content="PN Broadcast - deduped RSS feeds for Rourkela, Odisha, AI and web dev. Same story, many publishers, one headline.">
  <link rel="icon" type="image/png" sizes="32x32" href="favicon-32.png">
  <link rel="icon" type="image/svg+xml" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'><rect width='32' height='32' rx='7' fill='%23e86a17'/><circle cx='10' cy='22' r='3' fill='white'/><path d='M6 14a10 10 0 0 1 10 10' stroke='white' stroke-width='3' fill='none' stroke-linecap='round'/><path d='M6 7a17 17 0 0 1 17 17' stroke='white' stroke-width='3' fill='none' stroke-linecap='round'/></svg>">
  <title>PN Broadcast</title>
  <link rel="stylesheet" href="site.css">
</head>
<body>
  <div class="wrap" id="top">
    <header class="masthead">
      <div class="mast-top">
        <h1 class="brand">
          <svg class="brand-mark" width="28" height="28" viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="7" fill="#e86a17"/><circle cx="10" cy="22" r="3" fill="#fff"/><path d="M6 14a10 10 0 0 1 10 10" stroke="#fff" stroke-width="3" fill="none" stroke-linecap="round"/><path d="M6 7a17 17 0 0 1 17 17" stroke="#fff" stroke-width="3" fill="none" stroke-linecap="round"/></svg>
          PN Broadcast
        </h1>
        <button class="menu-btn" id="menuBtn" aria-label="Open the feed manager" aria-expanded="false" aria-controls="sidePanel" title="Open the menu">
          <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M2 4h12M2 8h12M2 12h12" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>
          <span class="menu-label">Manage</span>
        </button>
      </div>
      <p class="tagline">Same story, many publishers - one headline.</p>
      <div class="mast-row">
        <span class="updated"><span class="live-dot" aria-hidden="true"></span>Updated ${updated}</span>
        <a class="subscribe" href="feeds.opml" title="Import every feed into your reader (OPML)">Subscribe to all feeds</a>
      </div>
    </header>
    <main>
      ${tabs}
      ${hero}
      ${sections.join('\n')}
    </main>
    <footer>Generated by PN Broadcast. Personal project, view-only.</footer>
  </div>
  <div class="drawer-backdrop" id="drawerBackdrop" hidden></div>
  <aside class="drawer" id="sidePanel" role="dialog" aria-modal="true" aria-labelledby="drawerTitle" aria-hidden="true">
    <div class="drawer-head">
      <h2 id="drawerTitle">Topics and tools</h2>
      <button class="drawer-close" id="drawerClose" aria-label="Close the menu" title="Close the menu">Close</button>
    </div>
    <p class="drawer-hint">Jump to a topic or feed, or manage the list. Changes open a pull request you review and merge on GitHub.</p>
    <details class="drawer-browse">
      <summary>Browse topics and feeds</summary>
      <nav class="drawer-tree" aria-label="Topics and feeds">
        ${renderTopicTree(shownCats, shownByFilename)}
      </nav>
    </details>
    <div class="drawer-slot" id="manageSlot"></div>
  </aside>
<script src="site.js"></script>
<script src="index.js"></script>
</body>
</html>`;
  return { html, archives };
}

/**
 * Builds an OPML 2.0 subscription list from the feed config. RSS readers
 * can import this single file instead of adding each feed URL by hand.
 * Derived from config alone, so it is valid even if a fetch fails.
 */
function buildOpml(feeds, bundles) {
  const outlines = feeds.concat(bundles)
    .map((feed) => {
      const xmlUrl = `${SITE_URL}/${feed.filename}.xml`;
      return `    <outline type="rss" text="${escapeText(feed.title)}" title="${escapeText(feed.title)}" xmlUrl="${escapeText(xmlUrl)}" htmlUrl="${escapeText(`${SITE_URL}/`)}"/>`;
    })
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <head>
    <title>PN Broadcast</title>
    <dateCreated>${new Date().toUTCString()}</dateCreated>
  </head>
  <body>
${outlines}
  </body>
</opml>`;
}

// ---------------------------------------------------------------------------
// Bundles
// ---------------------------------------------------------------------------

/**
 * Merges the deduped items of a bundle's source feeds into one list.
 * Cross-dedupes across sources (the same story in two feeds collapses),
 * sorts newest-first, and caps the length.
 */
/**
 * Tokens for dedupe. Title only: one headline per story. Job postings use
 * id-dedupe instead, since two roles at one company are different items.
 */
function itemTokens(item, strip) {
  return extractTokens(item.title || '', strip);
}

function buildBundleItems(bundle, resultsByFilename) {
  const seen = [];
  const seenIds = new Set();
  const seenLinks = new Set();
  const merged = [];
  for (const filename of bundle.sources || []) {
    const result = resultsByFilename[filename];
    if (!result) continue; // source failed this run - the bundle skips it
    for (const item of result.items) {
      // Same URL means the same story, whatever the headline says.
      const link = String(item.link || '');
      if (link && seenLinks.has(link)) continue;
      if (link) seenLinks.add(link);
      // Id-dedupe items (job postings) are kept as-is: same company, different
      // role is a different item, not a repeat of one story.
      if (item._dedupeById) {
        const id = item.guid || item.link;
        if (seenIds.has(id)) continue;
        seenIds.add(id);
        merged.push(item);
        continue;
      }
      // Per-item decision: only Google News links get publisher-strip.
      // Mixed bundles (Google + custom RSS) stay correct.
      const strip = isGoogleNewsUrl(item.link);
      const tokens = itemTokens(item, strip);
      if (!isDuplicate(tokens, seen)) {
        seen.push(tokens);
        merged.push(item);
      }
    }
  }
  merged.sort((a, b) => dateValue(b) - dateValue(a));
  const maxItems = Number.isFinite(bundle.maxItems) ? bundle.maxItems : 100;
  return merged.slice(0, maxItems);
}

/**
 * Counts stories that appear in more than one base feed after each feed's own
 * dedupe. This is the guide for tightening a query when a new feed overlaps an
 * old one - it only reports, it never changes the output.
 */
function overlapReport(results) {
  const entries = [];
  for (const result of results || []) {
    for (const item of result.items || []) {
      entries.push({
        feed: result.feed.filename,
        tokens: itemTokens(item, isGoogleNewsUrl(item.link)),
      });
    }
  }
  const counts = new Map();
  for (let i = 0; i < entries.length; i++) {
    for (let j = i + 1; j < entries.length; j++) {
      const a = entries[i];
      const b = entries[j];
      if (a.feed === b.feed) continue;
      if (similarityScore(a.tokens, b.tokens) < SIMILARITY_THRESHOLD) continue;
      const key = [a.feed, b.feed].sort().join(' / ');
      counts.set(key, (counts.get(key) || 0) + 1);
    }
  }
  return [...counts].sort((a, b) => b[1] - a[1]);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

/** Loads and validates feeds.json. */
function loadConfig() {
  let raw;
  try {
    raw = fs.readFileSync(CONFIG_FILE, 'utf8');
  } catch (err) {
    throw new Error(`Cannot read feeds.json: ${err.message}`, { cause: err });
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`feeds.json is not valid JSON: ${err.message}`, { cause: err });
  }
}

/** Fetches one feed, drops off-topic and old items, dedupes, returns the result (no writing). */
async function processFeed(feed, parser) {
  const url = buildFeedUrl(feed);
  const strip = isGoogleNewsUrl(url);
  // JSON sources are fetched directly, RSS goes through the parser.
  let parsed;
  if (feed.type === 'freehire') {
    parsed = { items: mapFreehireItems(await fetchJsonWithRetry(url)) };
  } else if (feed.type === 'json') {
    parsed = { items: mapJsonItems(await fetchJsonWithRetry(url), feed.json || {}, feed.require) };
  } else {
    parsed = await fetchWithRetry(parser, url);
    // Optional field filter, e.g. only tech categories from a job board.
    if (Array.isArray(feed.require) && feed.require.length > 0) {
      parsed = { ...parsed, items: (parsed.items || []).filter((item) => matchesRequire(item, feed.require)) };
    }
  }

  const titleFiltered = filterByExcludedTitle(
    filterByTitle(parsed.items, feed.filter),
    feed.titleExclude
  );
  const titleDropped = parsed.items.length - titleFiltered.length;

  const maxAgeDays = Number.isFinite(feed.maxAgeDays)
    ? feed.maxAgeDays
    : MAX_AGE_DAYS;
  const recentItems = filterByAge(titleFiltered, maxAgeDays);
  const ageDropped = titleFiltered.length - recentItems.length;

  // Newest first, so the freshest version of each story wins dedup and the
  // output order stays stable across runs (less re-notify churn in readers).
  recentItems.sort((a, b) => dateValue(b) - dateValue(a));

  // Id-dedupe sources keep every posting: two roles at the same company are
  // different jobs, not the same story, so title overlap must not merge them.
  if (feed.dedupeById) {
    for (const item of recentItems) item._dedupeById = true;
  }

  const acceptedSets = [];
  const seenIds = new Set();
  const uniqueItems = [];
  for (const item of recentItems) {
    if (item._dedupeById) {
      const id = item.guid || item.link;
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      uniqueItems.push(item);
      continue;
    }
    const tokens = itemTokens(item, strip);
    if (!isDuplicate(tokens, acceptedSets)) {
      acceptedSets.push(tokens);
      uniqueItems.push(item);
    }
  }
  return { feed, items: uniqueItems, total: parsed.items.length, ageDropped, titleDropped };
}

async function main() {
  const config = loadConfig();
  const feeds = Array.isArray(config.feeds) ? config.feeds : [];
  const bundles = Array.isArray(config.bundles) ? config.bundles : [];
  // Category list lives in feeds.json so the manage UI can edit it.
  const categories = Array.isArray(config.categories) ? config.categories : [];
  // Fail fast on typos: duplicate filenames, unknown bundle sources.
  validateConfig(feeds, bundles, categories);
  if (feeds.length === 0) {
    console.log('No feeds found in feeds.json - nothing to do.');
    return;
  }

  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  const parser = new Parser();
  const results = [];
  // Feeds that could not be fetched this run, kept so the page can say so
  // instead of silently dropping them.
  const failures = [];

  // The subscription list comes from config alone, so it is written even
  // if every feed fetch below fails.
  fs.writeFileSync(
    path.join(OUTPUT_DIR, 'feeds.opml'),
    buildOpml(feeds, bundles),
    'utf8'
  );

  for (const feed of feeds) {
    const startedAt = Date.now();
    try {
      const result = await processFeed(feed, parser);
      results.push(result);

      fs.writeFileSync(
        path.join(OUTPUT_DIR, `${feed.filename}.xml`),
        buildRssXml(feed, result.items),
        'utf8'
      );

      const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
      const ageNote = result.ageDropped > 0 ? ` (-${result.ageDropped} old)` : '';
      const offNote = result.titleDropped > 0 ? ` (-${result.titleDropped} off-topic)` : '';
      // An empty feed is not an error, but it should not look like success.
      const tag = result.items.length === 0 ? '[warn]' : '[ok]  ';
      console.log(
        `${tag} ${String(feed.title).padEnd(18)} ` +
          `${String(result.total).padStart(3)}${offNote}${ageNote} -> ${String(result.items.length).padStart(3)} unique  (${seconds}s)`
      );
    } catch (err) {
      failures.push({ filename: feed.filename, title: feed.title || feed.filename, message: err.message });
      console.error(`[fail] ${feed.title || feed.filename}: ${err.message}`);
    }
  }

  // Bundles merge the deduped output of their source feeds into one XML.
  const resultsByFilename = {};
  for (const result of results) {
    resultsByFilename[result.feed.filename] = result;
  }

  const bundleResults = [];
  for (const bundle of bundles) {
    const items = buildBundleItems(bundle, resultsByFilename);
    fs.writeFileSync(
      path.join(OUTPUT_DIR, `${bundle.filename}.xml`),
      buildRssXml({ ...bundle, link: `${SITE_URL}/` }, items),
      'utf8'
    );
    const totalIn = (bundle.sources || []).reduce(
      (sum, f) => sum + (resultsByFilename[f] ? resultsByFilename[f].items.length : 0),
      0
    );
    bundleResults.push({ feed: bundle, items, total: totalIn, ageDropped: 0 });
    console.log(
      `[ok]   ${String(bundle.title).padEnd(18)} ` +
        `${String(totalIn).padStart(3)} -> ${String(items.length).padStart(3)} merged`
    );
  }

  // Which feeds still share stories after their own dedupe? A hint for the
  // next query edit, never a change to the output.
  const overlaps = overlapReport(results);
  if (overlaps.length > 0) {
    console.log('\nFeeds sharing stories (a hint to tighten the queries):');
    for (const [pair, count] of overlaps.slice(0, 10)) {
      console.log(`  [overlap] ${pair}: ${count} shared`);
    }
  }

  if (results.length + bundleResults.length > 0) {
    const pages = buildPages(results.concat(bundleResults), categories, failures);
    fs.writeFileSync(path.join(OUTPUT_DIR, 'index.html'), pages.html, 'utf8');
    for (const archive of pages.archives) {
      fs.writeFileSync(path.join(OUTPUT_DIR, archive.filename), archive.html, 'utf8');
    }
    console.log(`Wrote index.html + ${pages.archives.length} category archive pages.`);
  }

  // Static assets are kept in assets/ and copied here, since public/ is
  // gitignored and rebuilt from scratch on every run. They are copied even if
  // every feed failed, so the pages stay reachable.
  //
  // The manage page and its assets get a build-time version in every URL: it
  // is loaded inside the drawer, and a cached copy would otherwise hide a
  // fresh deploy for the cache lifetime. The version changes every build.
  const version = Date.now().toString(36);
  const readAsset = (name) => fs.readFileSync(path.join(__dirname, 'assets', name), 'utf8');
  const writeAsset = (name, text) => fs.writeFileSync(path.join(OUTPUT_DIR, name), text, 'utf8');
  writeAsset('manage.css', readAsset('manage.css'));
  writeAsset('manage-core.js', readAsset('manage-core.js'));
  writeAsset(
    'manage.js',
    readAsset('manage.js').replace('./manage-core.js', `./manage-core.js?v=${version}`)
  );
  writeAsset(
    'manage.html',
    readAsset('manage.html')
      .replace('href="manage.css"', `href="manage.css?v=${version}"`)
      .replace('src="manage.js"', `src="manage.js?v=${version}"`)
  );
  writeAsset(
    'index.js',
    readAsset('index.js').replace('manage.html?embed=1', `manage.html?embed=1&v=${version}`)
  );
  for (const name of ['site.css', 'site.js', 'favicon-32.png']) {
    const src = path.join(__dirname, 'assets', name);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(OUTPUT_DIR, name));
    }
  }

  const totalIn = results.reduce((sum, r) => sum + r.total, 0);
  const totalOut = results.reduce((sum, r) => sum + r.items.length, 0);
  console.log(`\nDone: ${totalIn} items -> ${totalOut} unique. Output in public/`);

  // HTTP keep-alive sockets keep the event loop alive after the work is
  // done, so the process would hang here without an explicit exit. Exit from
  // the write callback so buffered output is flushed first - process.exit
  // alone can truncate piped output on Windows.
  process.stdout.write('', () => process.exit(0));
}

// Only run the pipeline when executed directly (node dedup.js / npm start).
// Requiring this file (e.g. from tests) must not trigger a fetch run.
if (require.main === module) {
  main().catch((err) => {
    console.error('Script failed:', err.message);
    process.exit(1);
  });
}

// Exported for tests.
module.exports = {
  extractTokens,
  similarityScore,
  isDuplicate,
  filterByAge,
  filterByTitle,
  filterByExcludedTitle,
  escapeText,
  relativeTime,
  publisherOf,
  displayTitle,
  buildRssXml,
  buildFeedUrl,
  buildBundleItems,
  buildHero,
  overlapReport,
  mapFreehireJob,
  mapFreehireItems,
  mapJsonJob,
  mapJsonItems,
  matchesRequire,
  buildPages,
  isGoogleNewsUrl,
  validateConfig,
};
