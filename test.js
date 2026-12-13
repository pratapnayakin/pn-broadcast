#!/usr/bin/env node
/**
 * Tests for dedup.js and the manage page's core logic - run with: npm test
 * Uses only node:assert - no test framework, no dependencies.
 * Requiring dedup.js does NOT trigger a fetch run (guarded by
 * require.main === module inside dedup.js).
 *
 * assets/manage-core.js is an ES module; Node can require() it (supported
 * from Node 20.19 / 22.12, which is what the engines field requires).
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {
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
  mapJsonItems,
  matchesRequire,
  buildPages,
  isGoogleNewsUrl,
  validateConfig,
} = require('./dedup.js');
const { freshItems } = require('./notify.js');
const {
  NEW_SECTION,
  EMPTY_ARCHIVE,
  slugify,
  splitList,
  buildEntry,
  buildFeedUrl: buildFeedUrlUi,
  buildSection,
  updateEntry,
  updateSection,
  applySection,
  removeSection,
  moveFeedToSection,
  moveFeedInSection,
  applyBundle,
  updateBundle,
  removeBundle,
  archiveFeed,
  archiveTopic,
  archiveBundle,
  removeArchivedFeed,
  removeArchivedTopic,
  removeArchivedBundle,
  sectionInfo,
  tabLabels,
  applyEntry,
  removeFeed,
  formatJson,
  serialize,
  encodeBase64,
  decodeBase64,
} = require('./assets/manage-core.js');

// --- extractTokens -------------------------------------------------------
// Strips the " - Publisher" tag Google News appends, lowercases, drops
// punctuation, short words and stopwords.
{
  const tokens = extractTokens('Rourkela Excise Superintendent held with cash - Odisha TV');
  assert(tokens.has('rourkela') && tokens.has('excise'), 'keeps meaningful words');
  assert(!tokens.has('with'), 'drops stopwords');
  assert(!tokens.has('odisha') && !tokens.has('tv'), 'strips the publisher tag');
}

// Odia-script titles tokenize (the Unicode-aware regex keeps non-Latin letters)
{
  const tokens = extractTokens('ରାଉରକେଲା ରେ ଖବର');
  assert(tokens.has('ରାଉରକେଲା'), 'tokenizes Odia-script words');
  assert(!tokens.has('ରେ'), 'drops short Odia words');
}

// Regional scripts tokenize too: letters and combining marks survive.
{
  const cases = [
    'दिल्ली में भारी बारिश',
    'சென்னையில் கனமழை எச்சரிக்கை',
    'কলকাতায় ভারী বৃষ্টি',
    'الطقس بارد في دلهي',
  ];
  for (const title of cases) {
    assert(extractTokens(title).size > 0, `tokenizes: ${title}`);
  }
  assert(extractTokens('दिल्ली में भारी बारिश').has('दिल्ली'), 'keeps a Devanagari word');
  assert(extractTokens('الطقس بارد في دلهي').has('الطقس'), 'keeps an Arabic word');
}

// --- stemming --------------------------------------------------------------
{
  const a = extractTokens('Man arrested in Rourkela theft case');
  const b = extractTokens('Rourkela theft: man arrest by police');
  assert(a.has('arrest') && b.has('arrest'), 'stems suffixes (arrested -> arrest)');

  const c = extractTokens('Power outages reported in city');
  const d = extractTokens('Power outage reported in city');
  assert(c.has('outage') && d.has('outage'), 'stems plurals (outages -> outage, matches outage)');

  const e = extractTokens('Business news update today');
  assert(e.has('business') && e.has('news'), 'keeps exceptions intact (business, news)');

  const f = extractTokens('Sing a song in city');
  assert(f.has('sing'), 'never stems below 3 chars (sing stays sing)');
}

// --- similarityScore -----------------------------------------------------
{
  assert.strictEqual(
    similarityScore(new Set(['a', 'b']), new Set(['a', 'b'])), 1,
    'identical sets score 1'
  );
  assert.strictEqual(
    similarityScore(new Set(['a', 'b']), new Set(['c', 'd'])), 0,
    'disjoint sets score 0'
  );
  assert.strictEqual(
    similarityScore(new Set(), new Set(['a'])), 0,
    'empty set scores 0'
  );
}

// --- isDuplicate ---------------------------------------------------------
{
  const seen = [extractTokens('Rourkela Excise Superintendent held with cash - Odisha TV')];

  // shares rourkela, excise, superintendent: score = 2*3 / (5+4) = 0.67
  const dup = extractTokens('Rourkela Excise Superintendent arrested - New Indian Express');
  assert(isDuplicate(dup, seen), 'near-duplicate headline detected');

  const fresh = extractTokens('Weather office issues heavy rainfall alert for Sundargarh');
  assert(!isDuplicate(fresh, seen), 'different story not flagged');
}

// --- filterByAge ---------------------------------------------------------
{
  const now = Date.now();
  const items = [
    { pubDate: new Date(now - 40 * 24 * 60 * 60 * 1000).toUTCString() }, // 40 days old
    { pubDate: new Date(now - 2 * 24 * 60 * 60 * 1000).toUTCString() },  // 2 days old
    { pubDate: '' }, // missing date
  ];
  const kept = filterByAge(items, 30);
  assert.strictEqual(kept.length, 2, 'drops old items, keeps missing dates');
}

// --- buildFeedUrl --------------------------------------------------------
{
  // keywords mode: quoted, OR-joined, Google News search URL
  const url = buildFeedUrl({ keywords: ['Rourkela', 'Raurkela'] });
  assert(url.startsWith('https://news.google.com/rss/search?'), 'builds a Google News search URL');
  assert(url.includes('%22Rourkela%22'), 'quotes keywords');
  assert(url.includes('OR'), 'joins keywords with OR');

  // the exclude list appends -term filters
  const urlEx = buildFeedUrl({ keywords: ['TypeScript'], exclude: ['football', 'cricket'] });
  assert(urlEx.includes('-football') && urlEx.includes('-cricket'), 'appends exclude terms');

  // multi-word excludes are quoted: -"gold rate", not -gold rate
  const urlPhrase = buildFeedUrl({ keywords: ['Rourkela'], exclude: ['gold rate', 'BikeWale'] });
  assert(urlPhrase.includes('-BikeWale'), 'appends single-word exclude');
  const qPhrase = new URL(urlPhrase).searchParams.get('q');
  assert(qPhrase.includes('-"gold rate"'), 'quotes phrase exclude');

  // an explicit url always wins
  const urlRaw = buildFeedUrl({ keywords: ['ignored'], url: 'https://example.com/rss' });
  assert.strictEqual(urlRaw, 'https://example.com/rss', 'explicit url wins over keywords');

  // neither keywords nor url -> clear error
  assert.throws(() => buildFeedUrl({}), /needs either/, 'fails with a clear error');

  // a per-feed locale targets a regional Google News edition
  const regional = { keywords: ['Odisha'], locale: { hl: 'or-IN', gl: 'IN', ceid: 'IN:or' } };
  const regionalUrl = buildFeedUrl(regional);
  const params = new URL(regionalUrl).searchParams;
  assert.strictEqual(params.get('hl'), 'or-IN', 'per-feed locale is used');
  assert.strictEqual(params.get('ceid'), 'IN:or', 'per-feed locale keeps ceid');
  assert.strictEqual(
    buildFeedUrlUi(regional),
    regionalUrl,
    'manage page builds the same URL for a regional locale'
  );
}

// --- buildBundleItems ----------------------------------------------------
{
  const resultsByFilename = {
    crime: { items: [
      { title: 'Burglary gang busted in Cuttack', pubDate: 'Wed, 16 Sep 2026 10:00:00 GMT' },
    ]},
    accident: { items: [
      // same story, different wording -> must collapse in the bundle
      { title: 'Cuttack burglary gang busted by police', pubDate: 'Wed, 16 Sep 2026 09:00:00 GMT' },
      { title: 'New market opens in Bhubaneswar', pubDate: 'Thu, 17 Sep 2026 08:00:00 GMT' },
    ]},
  };
  const bundle = { sources: ['crime', 'accident'], maxItems: 100 };

  const items = buildBundleItems(bundle, resultsByFilename);
  assert.strictEqual(items.length, 2, 'cross-dedupes the same story across sources');
  assert.strictEqual(items[0].title, 'New market opens in Bhubaneswar', 'sorts newest-first');

  // a source that failed this run (absent from the map) is skipped
  const partial = buildBundleItems(bundle, { crime: resultsByFilename.crime });
  assert.strictEqual(partial.length, 1, 'skips sources that failed this run');

  // Same link = same story, even when the headline shares no words.
  const sameLink = buildBundleItems({ sources: ['a'] }, { a: { items: [
    { title: 'Fire at market', link: 'https://x/same', pubDate: 'Wed, 16 Sep 2026 10:00:00 GMT' },
    { title: 'Cuttack blaze', link: 'https://x/same', pubDate: 'Wed, 16 Sep 2026 09:00:00 GMT' },
  ] } });
  assert.strictEqual(sameLink.length, 1, 'the same link is one story even with a different title');

  // capped at maxItems. Titles share only one word ("story") so each item
  // scores ~0.33 similarity - genuinely distinct, none deduped.
  const many = { items: [] };
  for (let i = 0; i < 150; i++) {
    many.items.push({ title: `Story ${i} alpha${i} beta${i}`, pubDate: 'Wed, 16 Sep 2026 10:00:00 GMT' });
  }
  assert.strictEqual(
    buildBundleItems({ sources: ['a'], maxItems: 100 }, { a: many }).length, 100,
    'caps at maxItems'
  );
}

// --- filterByTitle -------------------------------------------------------
// Keeps only items whose title contains a filter word, case-insensitive.
// No filter list means keep all.
{
  const items = [
    { title: 'Power cut in Rourkela today' },
    { title: 'Cricket match in Cuttack' },
  ];
  const kept = filterByTitle(items, ['rourkela']);
  assert.strictEqual(kept.length, 1, 'keeps matching title only');
  assert.strictEqual(kept[0].title, 'Power cut in Rourkela today', 'keeps correct item');
  assert.strictEqual(filterByTitle(items, []).length, 2, 'empty filter keeps all');
  assert.strictEqual(filterByTitle(items, null).length, 2, 'missing filter keeps all');
}

// --- filterByExcludedTitle ------------------------------------------------
// The inverse of filter: drop titles containing a word, case-insensitive.
{
  const items = [
    { title: 'Anthropic IPO pricing revealed' },
    { title: 'New model release' },
    {},
  ];
  assert.strictEqual(filterByExcludedTitle(items, ['IPO']).length, 2, 'drops matching titles');
  assert.strictEqual(filterByExcludedTitle(items, ['ipo', 'shares']).length, 2, 'matches case-insensitively');
  assert.strictEqual(filterByExcludedTitle(items, []).length, 3, 'an empty list keeps all');
  assert.strictEqual(filterByExcludedTitle(items, null).length, 3, 'a missing list keeps all');
}

// --- escapeText ----------------------------------------------------------
// Escapes XML chars so feeds never break on &, <, >, quotes.
{
  assert.strictEqual(
    escapeText('a&b<c>d"e\'f'),
    'a&amp;b&lt;c&gt;d&quot;e&apos;f',
    'escapes all five XML chars'
  );
  assert.strictEqual(escapeText(null), '', 'handles missing text');
}

// --- relativeTime ---------------------------------------------------------
// Shows age on every item: "just now", "2h ago", "5d ago". Dateless is empty.
{
  assert.strictEqual(relativeTime(new Date().toUTCString()), 'just now', 'fresh items say just now');
  assert.strictEqual(relativeTime(''), '', 'dateless items get no time');

  const twoHours = new Date(Date.now() - 2 * 60 * 60 * 1000).toUTCString();
  assert.strictEqual(relativeTime(twoHours), '2h ago', 'hours format');

  const fiveDays = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toUTCString();
  assert.strictEqual(relativeTime(fiveDays), '5d ago', 'days format');

  const twoMonths = new Date(Date.now() - 61 * 24 * 60 * 60 * 1000).toUTCString();
  assert.strictEqual(relativeTime(twoMonths), '2mo ago', 'months format');
}

// --- publisherOf ----------------------------------------------------------
// Google News titles carry " - Publisher"; custom feeds do not.
{
  const gn = { link: 'https://news.google.com/rss/articles/x', title: 'Rourkela power cut - The New Indian Express' };
  assert.strictEqual(publisherOf(gn), 'The New Indian Express', 'extracts publisher from Google News title');

  const custom = { link: 'https://satyanewsalert.in/?p=1', title: 'Odia headline without suffix' };
  assert.strictEqual(publisherOf(custom), '', 'no publisher for custom feeds');

  const noSuffix = { link: 'https://news.google.com/rss/articles/x', title: 'Plain headline without suffix' };
  assert.strictEqual(publisherOf(noSuffix), '', 'no publisher when suffix missing');
}

// --- displayTitle ---------------------------------------------------------
// Web page strips the " - Publisher" suffix; RSS XML keeps the full title.
{
  const gn = { link: 'https://news.google.com/rss/articles/x', title: 'Rourkela power cut - The New Indian Express' };
  assert.strictEqual(displayTitle(gn), 'Rourkela power cut', 'strips publisher suffix for Google News');

  const custom = { link: 'https://satyanewsalert.in/?p=1', title: 'Odia headline without suffix' };
  assert.strictEqual(displayTitle(custom), 'Odia headline without suffix', 'custom feeds keep full title');

  const middleDash = { link: 'https://news.google.com/rss/articles/x', title: 'Rourkela - Power cut today - The Hindu' };
  assert.strictEqual(displayTitle(middleDash), 'Rourkela - Power cut today', 'keeps middle dash, strips only last segment');
}

// --- buildRssXml pubDate fallback ----------------------------------------
// Missing pubDate falls back to isoDate, then to now. Never empty.
{
  const feed = { title: 'T', description: 'D' };
  const withIso = buildRssXml(feed, [
    { title: 'A', link: 'https://example.com/a', isoDate: 'Wed, 16 Sep 2026 10:00:00 GMT' },
  ]);
  assert(withIso.includes('Wed, 16 Sep 2026'), 'uses isoDate when pubDate missing');

  const withNone = buildRssXml(feed, [{ title: 'B', link: 'https://example.com/b' }]);
  assert(!withNone.includes('<pubDate></pubDate>'), 'never writes empty pubDate');
  assert(withNone.includes('<pubDate>'), 'always writes pubDate tag');

  const withName = buildRssXml({ filename: 'rourkela', title: 'T', description: 'D' }, []);
  assert(withName.includes('xmlns:atom'), 'declares atom namespace');
  assert(withName.includes('rel="self"'), 'includes self link for validators');
}

// --- isGoogleNewsUrl + validateConfig ------------------------------------
// Publisher-strip applies only to Google News. Config fails fast on typos.
{
  assert.strictEqual(
    isGoogleNewsUrl('https://news.google.com/rss/search?q=x'),
    true,
    'detects Google News URL'
  );
  assert.strictEqual(
    isGoogleNewsUrl('https://satyanewsalert.in/?feed=rss2'),
    false,
    'custom RSS is not Google News'
  );
  // Generic titles keep hyphens when strip is false.
  const kept = extractTokens('Rourkela - Power cut today', false);
  assert(kept.has('power') && kept.has('cut'), 'generic title keeps hyphen words');

  assert.throws(
    () => validateConfig([{ filename: 'a', keywords: ['x'] }, { filename: 'a', keywords: ['y'] }], [], []),
    /duplicate filename/,
    'catches duplicate filename'
  );
  assert.throws(
    () => validateConfig([{ filename: 'a', keywords: ['x'] }], [{ filename: 'b', sources: ['missing'] }], []),
    /unknown source/,
    'catches unknown bundle source'
  );
  assert.doesNotThrow(
    () => validateConfig([{ filename: 'a', keywords: ['x'] }], [{ filename: 'b', sources: ['a'] }], []),
    'accepts valid config'
  );
  assert.throws(
    () => validateConfig([{ filename: 'a', keywords: ['x'] }], [], [{ label: 'A', slug: 'a', filenames: ['nope'] }]),
    /category "a" unknown feed/,
    'catches category pointing at a feed that does not exist'
  );
  assert.throws(
    () => validateConfig([{ filename: 'a', keywords: ['x'] }], [], [{ slug: 'a', filenames: ['a'] }]),
    /category needs "label" and "slug"/,
    'catches category missing label'
  );
  assert.doesNotThrow(
    () => validateConfig([{ filename: 'a', keywords: ['x'] }], [], [{ label: 'A', slug: 'a', filenames: ['a'] }]),
    'accepts valid category'
  );
  assert.throws(
    () => validateConfig(
      [{ filename: 'a', keywords: ['x'] }],
      [{ filename: 'b', sources: ['a'] }, { filename: 'b', sources: ['a'] }],
      []
    ),
    /duplicate bundle filename/,
    'catches duplicate bundle filename'
  );
  assert.throws(
    () => validateConfig(
      [{ filename: 'a', keywords: ['x'] }],
      [],
      [
        { label: 'A', slug: 'a', filenames: ['a'] },
        { label: 'B', slug: 'a', filenames: ['a'] },
      ]
    ),
    /duplicate category slug/,
    'catches duplicate category slug'
  );
  assert.throws(
    () => validateConfig([{ filename: 'a', keywords: ['x'] }], [{ filename: 'a', sources: ['a'] }], []),
    /collides with feed filename/,
    'catches a bundle reusing a feed filename'
  );

  // The shape the manage page produces: a feed with a title filter, placed
  // in a brand new category. Both must validate.
  assert.doesNotThrow(
    () => validateConfig(
      [{ filename: 'rourkela-cricket', keywords: ['cricket'], filter: ['cricket', 'T20'] }],
      [],
      [{ label: 'Cricket', slug: 'cricket', accent: '#c2185b', full: false, filenames: ['rourkela-cricket'] }]
    ),
    'accepts a feed with a filter in a new category'
  );
}

// --- freshItems (notify.js) ----------------------------------------------
// Returns only items whose GUID was not seen in the previous run.
{
  const seen = new Set(['a', 'b']);
  const items = [{ guid: 'a' }, { guid: 'c' }, { guid: 'd' }];
  const fresh = freshItems(items, seen);
  assert.strictEqual(fresh.length, 2, 'returns only unseen guids');
  assert.strictEqual(fresh[0].guid, 'c', 'keeps original order');
  assert.strictEqual(freshItems([], seen).length, 0, 'empty items give empty fresh');
}

// --- freehire.me mapping --------------------------------------------------
// Job postings become items: title carries company, guid is the source id.
{
  const job = {
    title: 'Embedded Software Manager',
    company: 'Toyota Tsusho Nexty Electronics',
    location: 'Noida filmcity, India',
    skills: ['cpp', 'firmware'],
    url: 'https://nexty-ele.zohorecruit.in/jobs/Careers/144741000002079053',
    external_id: 'nexty-ele.zohorecruit.in:144741000002079053',
    posted_at: '2026-10-20T20:03:31Z',
  };
  const item = mapFreehireJob(job);
  assert.strictEqual(item.title, 'Embedded Software Manager at Toyota Tsusho Nexty Electronics', 'title carries company');
  assert.strictEqual(item.link, job.url, 'link is the apply url');
  assert.strictEqual(item.guid, job.external_id, 'guid is the stable source id');
  assert.strictEqual(item.pubDate, job.posted_at, 'pubDate is posted_at');
  assert(item.contentSnippet.includes('Noida filmcity'), 'description carries location');
  assert(item.contentSnippet.includes('cpp'), 'description carries skills');

  // A posting with no company must not read "at ".
  const noCo = mapFreehireJob({ title: 'Data Analytics Intern', company: '', url: 'https://x/1', posted_at: '2026-10-20T00:00:00Z' });
  assert.strictEqual(noCo.title, 'Data Analytics Intern', 'no company means no suffix');

  // The API now sends url: "" and the link in apply_url - never drop those.
  const applyOnly = mapFreehireJob({
    title: 'Backend Developer',
    company: 'X',
    url: '',
    apply_url: 'https://freehire.me/api/v1/go/x',
    external_id: 'x:1',
    posted_at: '2026-10-20T00:00:00Z',
  });
  assert.strictEqual(applyOnly.link, 'https://freehire.me/api/v1/go/x', 'falls back to apply_url');
  assert.strictEqual(
    mapFreehireItems({ data: [{ title: 'Backend Developer', apply_url: 'https://freehire.me/api/v1/go/x' }] }).length,
    1,
    'a job with only apply_url is kept'
  );

  // Bad rows are dropped instead of producing empty headlines.
  const items = mapFreehireItems({ data: [job, { title: 'No link' }, { title: '', url: 'https://x/2' }] });
  assert.strictEqual(items.length, 1, 'drops rows without title or link');
  assert.strictEqual(mapFreehireItems({}).length, 0, 'empty payload gives no items');
  assert.strictEqual(mapFreehireItems(null).length, 0, 'null payload gives no items');
  assert.throws(() => mapFreehireItems({ data: 'nope' }), /not a list/, 'a changed payload shape fails loudly');
  assert.throws(
    () => mapFreehireItems({ data: [{ title: 'No link' }] }),
    /none with a title and link/,
    'all-unusable rows fail loudly instead of shipping an empty feed'
  );
}

// --- generic JSON job mapping --------------------------------------------
// One mapper for any JSON job API; the field paths live in feeds.json.
{
  const spec = {
    items: 'jobs',
    title: 'title',
    company: 'company_name',
    link: 'url',
    date: 'publication_date',
    id: 'id',
    location: 'candidate_required_location',
  };
  const payload = { jobs: [
    { id: 1, title: 'Backend Engineer', company_name: 'Acme', url: 'https://x/1', publication_date: '2026-12-11T20:18:13', candidate_required_location: 'Worldwide' },
    { id: 2, title: 'No link here' },
  ] };
  const items = mapJsonItems(payload, spec);
  assert.strictEqual(items.length, 1, 'rows without a link are dropped');
  assert.strictEqual(items[0].title, 'Backend Engineer at Acme', 'company rides in the title');
  assert.strictEqual(items[0].link, 'https://x/1', 'the link path is used');
  assert.strictEqual(items[0].guid, '1', 'the id path is the guid');
  assert.strictEqual(items[0].pubDate, '2026-12-11T20:18:13', 'the date path is used');
  assert(items[0].contentSnippet.includes('Worldwide'), 'location goes in the description');

  // A root array with a leading non-job entry is handled by skip.
  const root = [{ legal: 'notice' }, { position: 'Ops', company: 'Co', url: 'https://x/2' }];
  const skipped = mapJsonItems(root, { skip: 1, title: 'position', company: 'company', link: 'url' });
  assert.strictEqual(skipped.length, 1, 'skip drops the leading entry');
  assert.strictEqual(skipped[0].title, 'Ops at Co', 'root array rows map too');

  // require narrows by the source's own fields (e.g. tech categories only).
  const mixed = { jobs: [
    { title: 'Engineer', url: 'https://x/1', category: 'Software Development' },
    { title: 'Salesperson', url: 'https://x/2', category: 'Sales' },
  ] };
  const techOnly = mapJsonItems(
    mixed,
    { items: 'jobs', title: 'title', link: 'url' },
    [{ path: 'category', any: ['Software Development'] }]
  );
  assert.strictEqual(techOnly.length, 1, 'require keeps only matching rows');
  assert.strictEqual(techOnly[0].title, 'Engineer', 'the matching row is kept');

  assert(
    matchesRequire({ categories: ['Full-Stack Programming'] }, [{ path: 'categories', any: ['Programming'] }]),
    'matches an RSS category list'
  );
  assert(
    !matchesRequire({ categories: ['Sales and Marketing'] }, [{ path: 'categories', any: ['Programming'] }]),
    'rejects a non-matching category'
  );
  assert(
    matchesRequire({ tags: ['python', 'devops'] }, [{ path: 'tags', any: ['DevOps'] }]),
    'matches case-insensitively on arrays'
  );
  assert(matchesRequire({ x: 1 }, []), 'no rules matches everything');

  assert.strictEqual(mapJsonItems(null, spec).length, 0, 'null payload gives no items');
  assert.throws(() => mapJsonItems({ jobs: 'nope' }, spec), /not a list/, 'a changed shape fails loudly');
  assert.throws(
    () => mapJsonItems({ jobs: [{ title: 'No link' }] }, spec),
    /none with a title and link/,
    'all-unusable rows fail loudly'
  );
}

// --- id dedupe (job postings) ---------------------------------------------
// Same company, different role = different job, must NOT be merged.
{
  const mkJob = (role, company, id) => ({
    title: `${role} at ${company}`,
    link: `https://jobs.example/${id}`,
    guid: id,
    pubDate: 'Mon, 20 Oct 2026 10:00:00 GMT',
    contentSnippet: `India | ${id}`,
    _dedupeById: true,
  });
  const items = [
    mkJob('Software Engineer, Backend', 'Glean', 'g1'),
    mkJob('Software Engineer, Machine Learning', 'Glean', 'g2'),
    mkJob('Product Manager', 'Glean', 'g3'),
    mkJob('Software Engineer, Backend', 'Glean', 'g1'),
  ];
  const kept = buildBundleItems({ sources: ['j'], maxItems: 100 }, { j: { items } });
  assert.strictEqual(kept.length, 3, 'distinct roles at one company all survive');
}

// --- archive pages --------------------------------------------------------
// Every category gets its own page listing all its stories, cross-deduped.
{
  const mk = (title, link, pub) => ({
    title,
    link,
    guid: link,
    pubDate: pub,
    contentSnippet: '',
  });
  const results = [
    { feed: { filename: 'rourkela', title: 'Rourkela News' }, items: [
      mk('Same big story in Rourkela reported again', 'https://x/1', 'Mon, 20 Oct 2026 12:00:00 GMT'),
      mk('Totally different Rourkela council meeting', 'https://x/2', 'Mon, 20 Oct 2026 11:00:00 GMT'),
    ] },
    { feed: { filename: 'rourkela-crime', title: 'Rourkela Crime' }, items: [
      mk('Same big story in Rourkela reported again', 'https://x/1', 'Mon, 20 Oct 2026 12:00:00 GMT'),
      mk('Sundargarh police seize illegal arms', 'https://x/3', 'Mon, 20 Oct 2026 10:30:00 GMT'),
    ] },
  ];
  const categories = [
    { label: 'Rourkela', slug: 'rourkela', accent: '#e86a17', full: false, filenames: ['rourkela', 'rourkela-crime'] },
  ];
  const pages = buildPages(results, categories);
  assert(pages.html.includes('PN Broadcast'), 'index page built');
  assert(pages.html.includes('id="menuBtn"'), 'index has the manage menu button');
  assert(pages.html.includes('id="sidePanel"'), 'index has the side panel');
  const indexJs = fs.readFileSync(path.join(__dirname, 'assets', 'index.js'), 'utf8');
  assert(indexJs.includes('manage.html?embed=1'), 'the side panel loads the manage page lazily');
  assert(pages.html.includes('site.css'), 'index links the shared stylesheet');
  assert(pages.html.includes('index.js'), 'index loads its own script');
  assert(pages.html.includes('data-subnav="rourkela"'), 'a multi-feed category gets a drill-down subnav');
  assert(pages.html.includes('class="cat-toggle"'), 'sections are collapsible');
  assert(pages.html.includes('id="toggleAll"'), 'an expand/collapse-all control exists');
  assert(pages.html.includes('data-feed="rourkela-crime"'), 'cards carry a feed id for filtering');
  assert(pages.html.includes('chip-count'), 'sub-topic chips show their item counts');
  assert(pages.html.includes('class="feed-sub"'), 'every feed card has a subscribe action');
  assert(pages.html.includes('/rourkela.xml"'), 'the subscribe action holds the absolute RSS URL');
  assert(pages.html.includes('data-goto-topic="rourkela"'), 'the drawer tree links topics');
  assert(pages.html.includes('data-goto-feed="rourkela-crime"'), 'the drawer tree links feeds');
  assert(pages.html.includes('dir="auto"'), 'feed text declares auto direction for RTL languages');
  assert(
    !buildPages([results[0]], [categories[0]]).html.includes('data-subnav'),
    'a one-feed category gets no subnav'
  );
  const archives = pages.archives.map((a) => a.filename);
  assert(archives.includes('category-rourkela.html'), 'rourkela archive page built');
  assert(archives.length >= 1, 'at least one archive page built');
  const rourkela = pages.archives.find((a) => a.filename === 'category-rourkela.html');
  assert(rourkela.html.includes('All 3 stories'), 'archive counts cross-deduped items');
  assert(rourkela.html.includes('<title>Rourkela - all stories'), 'archive has its own title');
  assert(rourkela.html.includes('Back to PN Broadcast'), 'archive links back to the index');
  assert(pages.html.includes('category-rourkela.html'), 'index links to the archive page');
  assert(pages.html.includes('All 3 stories'), 'index shows the all-stories link');

  // A config with no categories is allowed: every feed lands in "More"
  // rather than disappearing.
  const noCats = buildPages(results, []);
  assert(noCats.html.includes('PN Broadcast'), 'index builds without categories');
  assert(noCats.html.includes('More'), 'uncategorised feeds fall into the More section');
  assert(
    noCats.archives.map((a) => a.filename).includes('category-more.html'),
    'the More fallback gets its own archive page'
  );

  // A brand new category - the shape the manage page creates - gets its own
  // archive page, its own tab, and is linked from the index.
  const withNew = buildPages(results, [
    { label: 'Rourkela', slug: 'rourkela', accent: '#e86a17', full: false, filenames: ['rourkela', 'rourkela-crime'] },
    { label: 'Cricket', slug: 'cricket', accent: '#c2185b', full: false, filenames: ['rourkela'] },
  ]);
  assert(
    withNew.archives.map((a) => a.filename).includes('category-cricket.html'),
    'a new category gets its own archive page'
  );
  const cricket = withNew.archives.find((a) => a.filename === 'category-cricket.html');
  assert(cricket.html.includes('<title>Cricket - all stories'), 'new category archive has its own title');
  assert(cricket.html.includes('Back to PN Broadcast'), 'new category archive links back to the index');
  assert(withNew.html.includes('category-cricket.html'), 'index links to the new category archive');
  assert(withNew.html.includes('>Cricket<'), 'new category gets a tab on the index');

  // A category whose feeds all failed to load must not break the build.
  const emptyCat = buildPages(results, [
    { label: 'Rourkela', slug: 'rourkela', accent: '#e86a17', full: false, filenames: ['rourkela', 'rourkela-crime'] },
    { label: 'Ghost', slug: 'ghost', accent: '#607d8b', full: false, filenames: ['never-fetched'] },
  ]);
  assert(emptyCat.html.includes('PN Broadcast'), 'a category with no feeds does not break the build');
  assert(
    !emptyCat.archives.map((a) => a.filename).includes('category-ghost.html'),
    'a category with no feeds gets no archive page'
  );

  // Compact feed sub-sections: a few rows visible, the rest behind a button.
  const manyItems = Array.from({ length: 5 }, (_, i) => ({
    title: `zeta${i} omega${i} kappa${i}`,
    link: `https://x/${i}`,
    pubDate: new Date().toUTCString(),
  }));
  const compact = buildPages(
    [{ feed: { filename: 'many', title: 'Many' }, items: manyItems }],
    [{ label: 'Many', slug: 'many', filenames: ['many'] }]
  );
  assert(compact.html.includes('class="feed-more"'), 'a feed with more than three items gets an expand button');
  assert(compact.html.includes('data-more="2"'), 'the button counts the hidden items');
  assert(compact.html.includes('class="feed-extra" hidden'), 'extra headlines are hidden by default');

  // Hidden topics render nothing and keep their feeds off the page.
  const hiddenTopic = buildPages(
    [{
      feed: { filename: 'paused-feed', title: 'Paused Feed' },
      items: [{ title: 'Paused story', link: 'https://x/9', pubDate: new Date().toUTCString() }],
    }],
    [{ label: 'Paused', slug: 'paused', accent: '#607d8b', hidden: true, filenames: ['paused-feed'] }]
  );
  assert(!hiddenTopic.html.includes('Paused Feed'), 'a hidden topic is not rendered');
  assert(!hiddenTopic.html.includes('Paused story'), 'a hidden topic hides its feeds');
  assert(
    !hiddenTopic.archives.map((a) => a.filename).includes('category-paused.html'),
    'a hidden topic gets no archive page'
  );

  // A section whose feeds returned nothing keeps its tab with a note.
  const emptySection = buildPages(
    [{ feed: { filename: 'quiet', title: 'Quiet' }, items: [] }],
    [{ label: 'Quiet', slug: 'quiet', filenames: ['quiet'] }]
  );
  assert(emptySection.html.includes('data-tab="quiet"'), 'an empty section keeps its tab');
  assert(emptySection.html.includes('No items this run.'), 'an empty section says so');

  // A feed that failed to fetch is named with its reason.
  const failedSection = buildPages(
    [],
    [{ label: 'Broken', slug: 'broken', filenames: ['broken-feed'] }],
    [{ filename: 'broken-feed', title: 'Broken Feed', message: 'Status code 429' }]
  );
  assert(failedSection.html.includes('data-tab="broken"'), 'a failed section keeps its tab');
  assert(
    failedSection.html.includes('[fail] Broken Feed - Status code 429'),
    'the failed feed is named with its reason'
  );

  // A category with no filenames array at all is valid config and must not
  // crash the page build.
  assert.doesNotThrow(
    () => buildPages(results, [{ label: 'Empty', slug: 'empty', accent: '#607d8b' }]),
    'a category without a filenames array does not crash the build'
  );

  // Feed content is untrusted: only http(s) links may reach href.
  const unsafe = buildPages(
    [{
      feed: { filename: 'untrusted', title: 'Untrusted' },
      items: [{ title: 'Bad link', link: 'javascript:alert(1)', pubDate: new Date().toUTCString() }],
    }],
    [{ label: 'Untrusted', slug: 'untrusted', filenames: ['untrusted'] }]
  );
  assert(!unsafe.html.includes('javascript:'), 'javascript: links are never rendered');
  assert(unsafe.html.includes('href="#"'), 'unsafe links fall back to #');
  assert(!unsafe.archives[0].html.includes('javascript:'), 'archive pages drop javascript: links too');
}

// --- global page dedupe ----------------------------------------------------
// One story appears once across the topic boxes. Bundles are summaries, so
// they still show it, and every XML feed stays complete.
{
  const story = (title) => ({
    title,
    link: `https://x/${encodeURIComponent(title)}`,
    pubDate: 'Mon, 20 Oct 2026 10:00:00 GMT', // old: never in the hero strip
  });
  const shared = 'Shared big story about water supply';
  const results = [
    { feed: { filename: 'a', title: 'A' }, items: [story(shared), story('Alpha zeta unique')] },
    { feed: { filename: 'b', title: 'B' }, items: [story(shared), story('Beta omega different')] },
  ];
  const cats = [
    { label: 'A', slug: 'a', filenames: ['a'] },
    { label: 'B', slug: 'b', filenames: ['b'] },
  ];
  const pages = buildPages(results, cats);
  const count = (text) => pages.html.split(text).length - 1;
  assert.strictEqual(count(shared), 1, 'a story shows in only one topic box');
  assert.strictEqual(count('Alpha zeta unique'), 1, 'unique stories stay');
  assert.strictEqual(count('Beta omega different'), 1, 'unique stories stay in later topics');

  // A bundle is a summary: it shows the story and does not hide it from the
  // topic card that follows.
  const bundle = { filename: 'bundle', title: 'Bundle', sources: ['a'] };
  const withBundle = buildPages(
    [...results, { feed: bundle, items: [story(shared)] }],
    [{ label: 'Breaking', slug: 'breaking', filenames: ['bundle'] }, ...cats]
  );
  assert.strictEqual(
    withBundle.html.split(shared).length - 1,
    2,
    'the bundle summary and the topic card both show the story'
  );

  // Archive pages keep each topic's complete record.
  const archives = pages.archives.map((a) => a.html).join('');
  assert(archives.split(shared).length - 1 >= 1, 'archives still list the story');
}

// --- buildHero ------------------------------------------------------------
// Fresh items only (1-hour window), all topics covered, cap per area, no doubles.
// Each entry names its source topic.
{
  const H = 60 * 60 * 1000;
  const now = Date.now();
  const mk = (title, ageMs, link) => ({
    title,
    link: link || `https://example.com/${title}`,
    pubDate: new Date(now - ageMs).toUTCString(),
  });
  const r1 = [mk('r1', 10 * 60 * 1000), mk('r2', 20 * 60 * 1000), mk('r3', 30 * 60 * 1000)];
  const o1 = [mk('o1', 15 * 60 * 1000)];
  const s1 = [mk('s1', 5 * 60 * 1000)];
  const i1 = [mk('i1', 50 * 60 * 1000)];
  const old = [mk('old1', 5 * H), mk('old2', 9 * H)];
  const results = [
    { feed: { filename: 'rourkela-crime', title: 'Rourkela Crime' }, items: r1 },
    { feed: { filename: 'odisha-crime', title: 'Odisha Crime' }, items: o1 },
    { feed: { filename: 'oshb', title: 'OSHB News' }, items: s1 },
    { feed: { filename: 'india-breaking', title: 'India Breaking News' }, items: i1 },
    { feed: { filename: 'bengaluru-power', title: 'Bengaluru Power Cuts' }, items: old },
  ];
  const hero = buildHero(results);
  const titles = hero.map((w) => w.item.title);
  assert(titles.includes('s1'), 'feeds in no bundle appear in hero');
  assert(titles.includes('r1'), 'bundled topics appear in hero');
  assert(!titles.includes('old1') && !titles.includes('old2'), 'stale items never fill the strip');
  assert(hero.length <= 10, 'hero caps at 10');

  // No hardcoded feed list: any new feed is hero-eligible.
  const solo = [{
    feed: { filename: 'irctc-special-train', title: 'IRCTC Special Train' },
    items: [mk('solo1', 5 * 60 * 1000)],
  }];
  assert(
    buildHero(solo).map((w) => w.item.title).includes('solo1'),
    'a feed in no bundle and no hardcoded list still appears in hero'
  );

  // Area cap: rourkela has 3 fresh candidates but takes at most 2 slots.
  const rourkelaCount = titles.filter((t) => t === 'r1' || t === 'r2' || t === 'r3').length;
  assert(rourkelaCount <= 2, 'busy area cannot sweep the strip');

  // Source topic rides along for the meta line.
  const s1entry = hero.find((w) => w.item.title === 's1');
  assert.strictEqual(s1entry.source, 'OSHB News', 'hero entry names its topic');

  // Cross-dedupe: same story via two bundles appears once.
  const d1 = [mk('Same big fire in market', 10 * 60 * 1000)];
  const d2 = [mk('Same big fire in market reported', 12 * 60 * 1000)];
  const dupResults = [
    { feed: { filename: 'rourkela-crime', title: 'Rourkela Crime' }, items: d1 },
    { feed: { filename: 'odisha-crime', title: 'Odisha Crime' }, items: d2 },
  ];
  const hero2 = buildHero(dupResults);
  assert.strictEqual(hero2.length, 1, 'same story across bundles appears once');
}

// --- overlapReport ---------------------------------------------------------
// Reports which feeds still share stories; it never changes the output.
{
  const report = overlapReport([
    { feed: { filename: 'a' }, items: [{ title: 'Big Rourkela water supply story' }] },
    { feed: { filename: 'b' }, items: [{ title: 'Rourkela water supply story update' }] },
    { feed: { filename: 'c' }, items: [{ title: 'Completely different cricket match' }] },
  ]);
  assert.deepStrictEqual(report, [['a / b', 1]], 'counts the shared story across feeds');
}

// --- manage-core: slugify + splitList --------------------------------------
// These turn form input into the values that end up in feeds.json.
{
  assert.strictEqual(slugify('Rourkela Power Cuts'), 'rourkela-power-cuts', 'slugifies a title');
  assert.strictEqual(slugify('  Cricket!  '), 'cricket', 'trims and strips punctuation');
  assert.strictEqual(slugify('Odisha & Rourkela'), 'odisha-rourkela', 'collapses separators');
  assert.strictEqual(slugify('!!!'), '', 'a name with no usable letters slugifies to empty');
  assert(slugify('a'.repeat(80)).length <= 40, 'slug is capped at 40 characters');

  assert.deepStrictEqual(splitList('a, b ,c'), ['a', 'b', 'c'], 'splits and trims a comma list');
  assert.deepStrictEqual(splitList(''), [], 'an empty list stays empty');
  assert.deepStrictEqual(splitList(' , '), [], 'a list of only separators is empty');
  assert.deepStrictEqual(splitList(null), [], 'a missing list is empty');
}

// --- manage-core: buildEntry -----------------------------------------------
// Turns the form fields into a feeds.json entry.
{
  const base = {
    title: 'Rourkela Power Tariffs',
    kind: 'keywords',
    keywords: 'Rourkela power tariff\nRourkela electricity rate',
    url: '',
    maxAge: '30',
    exclude: 'gold rate, on road price',
    filter: '',
    notify: 'no',
    topic: '',
  };

  const kw = buildEntry(base);
  assert.strictEqual(kw.filename, 'rourkela-power-tariffs', 'filename comes from the title');
  assert.strictEqual(kw.title, 'Rourkela Power Tariffs', 'title is kept');
  assert.deepStrictEqual(kw.keywords, ['Rourkela power tariff', 'Rourkela electricity rate'], 'keywords split by line');
  assert.strictEqual(kw.maxAgeDays, 30, 'max age is read');
  assert.deepStrictEqual(kw.exclude, ['gold rate', 'on road price'], 'exclude list is parsed');
  assert.strictEqual(kw.filter, undefined, 'no filter field means no filter');
  assert.strictEqual(kw.notify, undefined, 'notifications are off by default');
  assert.strictEqual(kw.url, undefined, 'a keyword feed has no url');

  const withFilter = buildEntry({ ...base, filter: 'cricket, T20' });
  assert.deepStrictEqual(withFilter.filter, ['cricket', 'T20'], 'filter list is parsed');

  const direct = buildEntry({ ...base, kind: 'url', url: 'https://example.com/feed' });
  assert.strictEqual(direct.url, 'https://example.com/feed', 'a url feed keeps its url');
  assert.strictEqual(direct.keywords, undefined, 'a url feed has no keywords');
  assert.strictEqual(direct.type, undefined, 'a plain url feed is not freehire');

  const jobs = buildEntry({ ...base, kind: 'freehire', url: 'https://freehire.me/api/v1/jobs/search' });
  assert.strictEqual(jobs.type, 'freehire', 'a freehire feed is marked as such');
  assert.strictEqual(jobs.dedupeById, true, 'a freehire feed dedupes on id');

  const pushed = buildEntry({ ...base, notify: 'yes', topic: 'pn-broadcast-rourkela-power' });
  assert.strictEqual(pushed.notify, true, 'notifications can be turned on');
  assert.strictEqual(pushed.topic, 'pn-broadcast-rourkela-power', 'a custom topic is kept');
  const pushedNoTopic = buildEntry({ ...base, notify: 'yes', topic: '  ' });
  assert.strictEqual(pushedNoTopic.topic, undefined, 'a blank topic is dropped, not written');

  // Errors a user can act on.
  assert.throws(() => buildEntry({ ...base, title: '   ' }), /title is required/, 'a blank title is rejected');
  assert.throws(() => buildEntry({ ...base, keywords: '  \n ' }), /at least one search term/, 'a keyword feed needs a term');
  assert.throws(() => buildEntry({ ...base, kind: 'url', url: '' }), /URL is required/, 'a url feed needs a url');
}

// --- manage-core: buildFeedUrl matches the engine -------------------------
// The manage page shows the URL the engine will fetch, so the two must agree.
{
  const entries = [
    { keywords: ['Rourkela', 'Raurkela'] },
    { keywords: ['TypeScript'], exclude: ['football', 'gold rate'] },
    { url: 'https://example.com/rss' },
  ];
  for (const entry of entries) {
    assert.strictEqual(
      buildFeedUrlUi(entry),
      buildFeedUrl(entry),
      'manage page builds the same fetch URL as the engine'
    );
  }
  assert.strictEqual(buildFeedUrlUi({}), '', 'no url and no keywords means no URL');
}

// --- manage-core: updateEntry ---------------------------------------------
// Editing a feed changes its settings in place: same filename, title,
// description, section and bundle membership.
{
  const config = {
    feeds: [
      { filename: 'rourkela', title: 'Rourkela News', description: 'Custom description', maxAgeDays: 30, keywords: ['Rourkela'], locale: { hl: 'or-IN', gl: 'IN', ceid: 'IN:or' } },
      { filename: 'other', title: 'Other Feed', keywords: ['x'] },
    ],
    categories: [{ label: 'Rourkela', slug: 'rourkela', filenames: ['rourkela'] }],
    bundles: [{ filename: 'rourkela-breaking', sources: ['rourkela'] }],
  };
  const fields = {
    title: 'Ignored title',
    kind: 'keywords',
    keywords: 'Rourkela\nRaurkela',
    url: '',
    maxAge: '14',
    exclude: 'gold rate',
    filter: 'Rourkela',
    notify: 'yes',
    topic: 'pn-rourkela',
  };
  const updated = updateEntry(config, 'rourkela', fields);
  const feed = updated.feeds[0];
  assert.deepStrictEqual(feed.keywords, ['Rourkela', 'Raurkela'], 'keywords are updated in place');
  assert.strictEqual(feed.filename, 'rourkela', 'filename is kept');
  assert.strictEqual(feed.title, 'Rourkela News', 'title is kept');
  assert.strictEqual(feed.description, 'Custom description', 'description is kept');
  assert.strictEqual(feed.maxAgeDays, 14, 'max age is updated');
  assert.deepStrictEqual(feed.exclude, ['gold rate'], 'exclude is updated');
  assert.deepStrictEqual(feed.filter, ['Rourkela'], 'filter is updated');
  assert.strictEqual(feed.notify, true, 'notify is updated');
  assert.strictEqual(feed.topic, 'pn-rourkela', 'topic is updated');
  assert.strictEqual(updated.feeds.length, 2, 'no feed is added or removed');
  assert.strictEqual(updated.categories[0].filenames[0], 'rourkela', 'section membership is untouched');
  assert.strictEqual(updated.bundles[0].sources[0], 'rourkela', 'bundle membership is untouched');
  assert.deepStrictEqual(
    feed.locale,
    { hl: 'or-IN', gl: 'IN', ceid: 'IN:or' },
    'unmanaged fields such as locale are kept'
  );
  assert.deepStrictEqual(config.feeds[0].keywords, ['Rourkela'], 'the original config is not mutated');
  assert.throws(
    () => updateEntry(config, 'missing', fields),
    /no longer exists/,
    'an unknown feed is reported clearly'
  );

  // Switching a job feed back to keywords drops the fields tied to freehire.
  const jobsConfig = {
    feeds: [{ filename: 'jobs', title: 'Jobs', type: 'freehire', dedupeById: true, url: 'https://x' }],
    categories: [],
    bundles: [],
  };
  const asKeywords = updateEntry(jobsConfig, 'jobs', {
    title: 'Jobs', kind: 'keywords', keywords: 'a', url: '',
    maxAge: '', exclude: '', filter: '', notify: 'no', topic: '',
  });
  assert.strictEqual(asKeywords.feeds[0].type, undefined, 'switching to keywords drops the freehire type');
  assert.strictEqual(asKeywords.feeds[0].dedupeById, undefined, 'switching to keywords drops id dedupe');
}

// --- manage-core: section helpers -----------------------------------------
// The add-feed form uses these to say what a tab already holds and what the
// tab bar will look like after the change.
{
  const config = {
    feeds: [
      { filename: 'a', title: 'Alpha Feed' },
      { filename: 'b', title: 'Beta Feed' },
      { filename: 'c', title: 'Gamma Feed' },
    ],
    categories: [
      { label: 'One', slug: 'one', filenames: ['a', 'b'] },
      { label: 'Two', slug: 'two', filenames: ['c'] },
    ],
  };
  const info = sectionInfo(config, 'one');
  assert.strictEqual(info.count, 2, 'section info counts its feeds');
  assert.deepStrictEqual(info.feeds, ['Alpha Feed', 'Beta Feed'], 'section info lists feed titles');
  assert.strictEqual(sectionInfo(config, 'missing'), null, 'unknown section gives null');

  assert.deepStrictEqual(tabLabels(config), ['One', 'Two'], 'tab labels keep the config order');
  assert.deepStrictEqual(tabLabels(config, 'Three'), ['One', 'Two', 'Three'], 'a pending section is appended');
  assert.deepStrictEqual(tabLabels(config, ' two '), ['One', 'Two'], 'a pending duplicate is not added');
  assert.deepStrictEqual(tabLabels(config, ''), ['One', 'Two'], 'no pending label changes nothing');
}

// --- manage-core: topic editing -------------------------------------------
// Topics are tabs: they can be created, renamed and removed. Removing one
// must never delete its feeds - the engine puts them under "More".
{
  const config = {
    feeds: [
      { filename: 'a', title: 'Alpha', keywords: ['x'] },
      { filename: 'b', title: 'Beta', keywords: ['y'] },
    ],
    categories: [
      { label: 'One', slug: 'one', accent: '#111111', full: false, filenames: ['a'] },
      { label: 'Two', slug: 'two', accent: '#222222', full: false, filenames: ['b'] },
    ],
    bundles: [],
  };

  const created = buildSection({ label: 'Cricket', accent: '#c2185b' });
  assert.strictEqual(created.slug, 'cricket', 'a topic id comes from its name');
  assert.deepStrictEqual(created.filenames, [], 'a new topic starts empty');
  assert.strictEqual(created.hidden, false, 'a topic is visible by default');
  assert.strictEqual(buildSection({ label: 'Paused', hidden: true }).hidden, true, 'a topic can be hidden');
  assert.throws(() => buildSection({ label: '  ' }), /Topic name is required/, 'a topic needs a name');
  assert.throws(() => buildSection({ label: 'X', slug: 'Bad Slug' }), /lowercase letters/, 'a topic id is restricted');

  const added = applySection(config, { label: 'Cricket', accent: '#c2185b' });
  assert.strictEqual(added.categories.length, 3, 'the topic is appended');
  assert.strictEqual(added.categories[2].slug, 'cricket', 'the new topic keeps its id');
  assert.throws(() => applySection(config, { label: 'One' }), /already exists/, 'duplicate topic names are refused');
  assert.throws(() => applySection(config, { label: 'Other', slug: 'one' }), /already exists/, 'duplicate topic ids are refused');

  const renamed = updateSection(config, 'one', { label: 'First', accent: '#333333' });
  assert.strictEqual(renamed.categories[0].label, 'First', 'the topic label is updated');
  assert.strictEqual(renamed.categories[0].slug, 'one', 'the topic id stays the same');
  assert.strictEqual(renamed.categories[0].accent, '#333333', 'the colour is updated');
  assert.deepStrictEqual(renamed.categories[0].filenames, ['a'], 'the feeds stay in the topic');
  assert.throws(() => updateSection(config, 'one', { label: 'Two' }), /already exists/, 'renaming onto another topic is refused');
  assert.throws(() => updateSection(config, 'missing', { label: 'X' }), /no longer exists/, 'an unknown topic is reported');

  const pausedConfig = applySection(config, { label: 'Paused', hidden: true });
  assert(!tabLabels(pausedConfig).includes('Paused'), 'a hidden topic is not a tab');
  assert.strictEqual(sectionInfo(pausedConfig, 'paused').hidden, true, 'section info reports a hidden topic');
  const visibleAgain = updateSection(pausedConfig, 'paused', { label: 'Paused', hidden: false });
  assert(tabLabels(visibleAgain).includes('Paused'), 'a hidden topic can be shown again');

  const moved = moveFeedToSection(config, 'a', 'two');
  assert.deepStrictEqual(moved.categories[0].filenames, [], 'the feed leaves its old topic');
  assert.deepStrictEqual(moved.categories[1].filenames, ['b', 'a'], 'the feed joins the chosen topic');
  assert.deepStrictEqual(config.categories[0].filenames, ['a'], 'the original config is not mutated');
  assert.throws(() => moveFeedToSection(config, 'a', 'missing'), /no longer exists/, 'an unknown topic is reported');

  const removed = removeSection(config, 'one');
  assert.strictEqual(removed.categories.length, 1, 'the topic is gone');
  assert.deepStrictEqual(removed.feeds, config.feeds, 'its feeds are kept');
  assert.doesNotThrow(
    () => validateConfig(removed.feeds, removed.bundles, removed.categories),
    'the config still validates after a topic is removed'
  );
  const pages = buildPages(
    [{ feed: removed.feeds[0], items: [{ title: 'Alpha story', link: 'https://x/1', pubDate: new Date().toUTCString() }] }],
    removed.categories
  );
  assert(pages.html.includes('More'), 'feeds of a removed topic fall into the More section');
}

// --- manage-core: bundle editing -----------------------------------------
// Bundles merge feeds into one RSS file. They can be created, updated,
// moved between sections, and removed without touching their sources.
{
  const config = {
    feeds: [
      { filename: 'a', title: 'Alpha', keywords: ['x'] },
      { filename: 'b', title: 'Beta', keywords: ['y'] },
      { filename: 'alpha', title: 'Alpha Feed', keywords: ['z'] },
    ],
    categories: [
      { label: 'One', slug: 'one', filenames: ['a'] },
      { label: 'Two', slug: 'two', filenames: [] },
    ],
    bundles: [],
  };
  const added = applyBundle(config, {
    title: 'Everything', description: 'All', maxItems: '50', section: 'one', sources: ['a', 'b'],
  });
  const bundle = added.bundles[0];
  assert.strictEqual(bundle.filename, 'everything', 'the bundle id comes from its title');
  assert.deepStrictEqual(bundle.sources, ['a', 'b'], 'sources are kept');
  assert.strictEqual(bundle.maxItems, 50, 'max items is a number');
  assert(added.categories[0].filenames.includes('everything'), 'the bundle lands in its section');
  assert.strictEqual(config.bundles.length, 0, 'the original config is not mutated');

  const moved = updateBundle(added, 'everything', {
    title: 'Everything', description: 'All', maxItems: '', section: 'two', sources: ['a'],
  });
  assert.strictEqual(moved.bundles[0].filename, 'everything', 'the bundle id stays');
  assert(!moved.categories[0].filenames.includes('everything'), 'the bundle leaves the old section');
  assert(moved.categories[1].filenames.includes('everything'), 'the bundle joins the new section');
  assert.strictEqual(moved.bundles[0].maxItems, undefined, 'a cleared max items is removed');
  assert.deepStrictEqual(moved.bundles[0].sources, ['a'], 'sources are updated');

  const removed = removeBundle(moved, 'everything');
  assert.strictEqual(removed.bundles.length, 0, 'the bundle is removed');
  assert(
    !removed.categories.some((cat) => cat.filenames.includes('everything')),
    'every section reference is removed'
  );
  assert.strictEqual(removed.feeds.length, 3, 'the source feeds stay');
  assert.doesNotThrow(
    () => validateConfig(removed.feeds, removed.bundles, removed.categories),
    'the config still validates'
  );

  assert.throws(
    () => applyBundle(config, { title: 'X', sources: [] }),
    /at least one source/,
    'a bundle needs a source'
  );
  assert.throws(
    () => applyBundle(config, { title: '  ', sources: ['a'] }),
    /title is required/,
    'a bundle needs a title'
  );
  assert.throws(
    () => applyBundle(config, { title: 'Alpha', sources: ['a'] }),
    /already exists/,
    'a bundle cannot collide with a feed id'
  );

  const archive = archiveBundle(EMPTY_ARCHIVE, bundle, 'one');
  assert.strictEqual(archive.bundles.length, 1, 'a removed bundle is archived whole');
  assert.deepStrictEqual(archive.bundles[0].entry, bundle, 'the whole bundle is kept');
  assert.strictEqual(archive.bundles[0].section, 'one', 'its section is kept');
  assert.strictEqual(removeArchivedBundle(archive, 0).bundles.length, 0, 'a restored bundle leaves the archive');
}

// --- manage-core: reordering ---------------------------------------------
// The order of a section's list is the display order.
{
  const config = {
    feeds: [],
    categories: [{ label: 'One', slug: 'one', filenames: ['a', 'b', 'c'] }],
    bundles: [],
  };
  const up = moveFeedInSection(config, 'one', 'b', -1);
  assert.deepStrictEqual(up.categories[0].filenames, ['b', 'a', 'c'], 'an entry moves up');
  const down = moveFeedInSection(config, 'one', 'b', 1);
  assert.deepStrictEqual(down.categories[0].filenames, ['a', 'c', 'b'], 'an entry moves down');
  assert.deepStrictEqual(
    moveFeedInSection(config, 'one', 'a', -1).categories[0].filenames,
    ['a', 'b', 'c'],
    'moving past the top is a no-op'
  );
  assert.deepStrictEqual(
    moveFeedInSection(config, 'one', 'c', 1).categories[0].filenames,
    ['a', 'b', 'c'],
    'moving past the bottom is a no-op'
  );
  assert.deepStrictEqual(config.categories[0].filenames, ['a', 'b', 'c'], 'the original config is not mutated');
  assert.throws(() => moveFeedInSection(config, 'missing', 'a', 1), /no longer exists/, 'an unknown section is reported');
  assert.throws(() => moveFeedInSection(config, 'one', 'zz', 1), /is not in section/, 'an unknown entry is reported');
}

// --- manage-core: archive ------------------------------------------------
// Removed topics and feeds are kept whole in archive.json, so a later
// restore is lossless. The engine never reads this file.
{
  const entry = { filename: 'gone', title: 'Gone Feed', keywords: ['x'], exclude: ['y'] };
  let archive = archiveFeed(EMPTY_ARCHIVE, entry, 'one');
  assert.strictEqual(archive.feeds.length, 1, 'a removed feed is archived');
  assert.deepStrictEqual(archive.feeds[0].entry, entry, 'the whole entry is kept');
  assert.strictEqual(archive.feeds[0].section, 'one', 'the section is kept');
  assert.strictEqual(EMPTY_ARCHIVE.feeds.length, 0, 'the empty archive is not mutated');

  archive = archiveTopic(archive, { label: 'T', slug: 't', filenames: ['gone'] });
  assert.strictEqual(archive.topics.length, 1, 'a removed topic is archived');

  const withoutFeed = removeArchivedFeed(archive, 0);
  assert.strictEqual(withoutFeed.feeds.length, 0, 'a restored feed leaves the archive');
  assert.strictEqual(withoutFeed.topics.length, 1, 'other archive entries stay');
  const withoutTopic = removeArchivedTopic(withoutFeed, 0);
  assert.strictEqual(withoutTopic.topics.length, 0, 'a restored topic leaves the archive');

  const original = fs.readFileSync(path.join(__dirname, 'archive.json'), 'utf8');
  assert.strictEqual(
    serialize(JSON.parse(original)),
    original,
    'serialize reproduces archive.json byte for byte'
  );
}

// --- manage-core: applyEntry -----------------------------------------------
// Applies a new feed to a copy of the config. The feed must always land in
// a real, named category - never the "More" fallback.
{
  const config = {
    feeds: [
      { filename: 'rourkela', title: 'Rourkela News' },
      { filename: 'rourkela-crime', title: 'Rourkela Crime' },
    ],
    categories: [
      { label: 'Rourkela', slug: 'rourkela', accent: '#e86a17', full: false, filenames: ['rourkela', 'rourkela-crime'] },
    ],
    bundles: [
      { filename: 'rourkela-breaking', title: 'Rourkela Breaking', sources: ['rourkela'] },
    ],
  };

  const entry = buildEntry({ title: 'Rourkela Power', kind: 'keywords', keywords: 'x', maxAge: '30', notify: 'no', exclude: '', filter: '' });

  const added = applyEntry(config, entry, 'rourkela', 'rourkela-breaking');
  assert.strictEqual(added.feeds.length, 3, 'the feed is added to the feed list');
  assert(added.categories[0].filenames.includes('rourkela-power'), 'the feed joins the chosen section');
  assert(added.bundles[0].sources.includes('rourkela-power'), 'the feed joins the chosen bundle');
  assert.strictEqual(config.feeds.length, 2, 'the original config is not mutated');

  // Duplicate guards.
  const sameName = buildEntry({ title: 'Rourkela', kind: 'keywords', keywords: 'x', maxAge: '30', notify: 'no', exclude: '', filter: '' });
  assert.throws(
    () => applyEntry(config, sameName, 'rourkela', ''),
    /already exists/,
    'a feed with an existing filename is rejected'
  );
  const sameTitle = buildEntry({ title: 'rourkela news', kind: 'keywords', keywords: 'x', maxAge: '30', notify: 'no', exclude: '', filter: '' });
  assert.throws(
    () => applyEntry(config, sameTitle, 'rourkela', ''),
    /already exists/,
    'a feed with an existing title is rejected even under a different filename'
  );

  // A section must always be chosen.
  assert.throws(
    () => applyEntry(config, entry, '', ''),
    /Choose a section/,
    'a feed cannot be added without a section'
  );
  assert.throws(
    () => applyEntry(config, entry, 'no-such-section', ''),
    /no longer exists/,
    'a section that is gone is reported clearly'
  );

  // Creating a new section.
  const withNew = applyEntry(config, entry, NEW_SECTION, '', {
    newSectionLabel: 'Cricket',
    newSectionAccent: '#c2185b',
  });
  assert.strictEqual(withNew.categories.length, 2, 'a new section is created');
  const cricket = withNew.categories.find((c) => c.slug === 'cricket');
  assert.strictEqual(cricket.label, 'Cricket', 'the new section keeps its label');
  assert.strictEqual(cricket.accent, '#c2185b', 'the new section keeps its colour');
  assert.deepStrictEqual(cricket.filenames, ['rourkela-power'], 'the feed goes in the new section');
  assert.strictEqual(withNew.categories[0].filenames.length, 2, 'other sections are untouched');

  assert.throws(
    () => applyEntry(config, entry, NEW_SECTION, '', { newSectionLabel: '' }),
    /Give the new section a name/,
    'a new section needs a name'
  );
  assert.throws(
    () => applyEntry(config, entry, NEW_SECTION, '', { newSectionLabel: '!!!' }),
    /no usable letters/,
    'a new section name must have usable letters'
  );
  assert.throws(
    () => applyEntry(config, entry, NEW_SECTION, '', { newSectionLabel: 'Rourkela' }),
    /already exists/,
    'a new section cannot reuse an existing name'
  );
}

// --- manage-core: removeFeed -----------------------------------------------
// Removing a feed must clear it from the feed list, every section, and
// every bundle - otherwise a stale filename would fail validateConfig.
{
  const config = {
    feeds: [
      { filename: 'rourkela', title: 'Rourkela News', keywords: ['Rourkela'] },
      { filename: 'rourkela-crime', title: 'Rourkela Crime', keywords: ['Rourkela crime'] },
    ],
    categories: [
      { label: 'Rourkela', slug: 'rourkela', accent: '#e86a17', full: false, filenames: ['rourkela', 'rourkela-crime'] },
    ],
    bundles: [
      { filename: 'rourkela-breaking', title: 'Rourkela Breaking', sources: ['rourkela', 'rourkela-crime'] },
    ],
  };

  const removed = removeFeed(config, 'rourkela');
  assert.strictEqual(removed.feeds.length, 1, 'the feed leaves the feed list');
  assert(!removed.categories[0].filenames.includes('rourkela'), 'the feed leaves the section');
  assert(!removed.bundles[0].sources.includes('rourkela'), 'the feed leaves the bundle');
  assert(removed.categories[0].filenames.includes('rourkela-crime'), 'other feeds stay in the section');
  assert.strictEqual(config.feeds.length, 2, 'the original config is not mutated');

  // The result must still pass the engine's own validation.
  assert.doesNotThrow(
    () => validateConfig(removed.feeds, removed.bundles, removed.categories),
    'a config after removal still validates'
  );
}

// --- manage-core: serialize -----------------------------------------------
// The config must be written back in the repo's exact format, so the pull
// request diff shows only the lines that changed.
{
  const original = fs.readFileSync(path.join(__dirname, 'feeds.json'), 'utf8');
  const parsed = JSON.parse(original);
  const out = serialize(parsed);
  assert.strictEqual(out, original, 'serialize reproduces feeds.json byte for byte');
  assert(out.endsWith('\n'), 'the file ends with a newline');

  // A one-feed change must not reformat the rest of the file.
  const edited = JSON.parse(original);
  edited.feeds.push({
    filename: 'rourkela-power-tariffs',
    title: 'Rourkela Power Tariffs',
    description: 'Tariff changes in Rourkela',
    maxAgeDays: 30,
    keywords: ['Rourkela power tariff'],
  });
  const editedOut = serialize(edited);
  const before = original.split('\n');
  const after = editedOut.split('\n');
  assert(editedOut.includes('rourkela-power-tariffs'), 'the new feed is in the output');
  // Every original line must still be present somewhere in the new output.
  const afterSet = new Set(after);
  const kept = before.filter((line) => line.trim() !== '' && afterSet.has(line));
  assert(
    kept.length >= before.filter((l) => l.trim() !== '').length - 2,
    'adding a feed leaves the rest of the file untouched'
  );

  // Arrays of plain values stay on one line; nested objects are expanded.
  assert.strictEqual(formatJson(['a', 'b'], 0), '["a", "b"]', 'plain arrays stay inline');
  assert.strictEqual(formatJson([], 0), '[]', 'an empty array is []');
  assert.strictEqual(formatJson({}, 0), '{}', 'an empty object is {}');
  assert.strictEqual(
    formatJson({ a: 1, b: 'x' }, 0),
    '{\n  "a": 1,\n  "b": "x"\n}',
    'objects are expanded with a two-space indent'
  );
}

// --- manage-core: base64 --------------------------------------------------
// The GitHub contents API returns base64. Non-ASCII must survive the trip.
{
  const text = 'Odisha ରାଉରକେଲା cricket 🚀';
  const encoded = encodeBase64(text);
  assert.strictEqual(decodeBase64(encoded), text, 'non-ASCII survives the base64 round trip');
  assert.strictEqual(decodeBase64(encodeBase64('plain ascii')), 'plain ascii', 'ascii round trips');
  assert.strictEqual(
    decodeBase64(encodeBase64('a')).length,
    1,
    'a single character round trips'
  );
}

// --- build time in the reader's timezone -----------------------------------
// The build runs on a UTC runner, so the timestamp is baked in as UTC and
// converted to local time by a script in the page. Both the machine-readable
// value and a truthful UTC fallback must be present.
{
  const pages = buildPages([{ feed: { filename: 'rourkela', title: 'Rourkela News' }, items: [] }], [
    { label: 'Rourkela', slug: 'rourkela', accent: '#e86a17', full: false, filenames: ['rourkela'] },
  ]);
  const m = pages.html.match(/<time class="updated-time" datetime="([^"]+)">([^<]*)<\/time>/);
  assert(m, 'index page has a <time> element for the build time');

  const iso = m[1];
  const fallback = m[2];
  assert(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(iso), 'datetime is ISO 8601 in UTC');
  assert(!Number.isNaN(new Date(iso).getTime()), 'datetime parses as a date');
  assert(fallback.endsWith('GMT'), 'the no-JavaScript fallback still shows UTC');
  assert.strictEqual(fallback, new Date(iso).toUTCString(), 'fallback matches the build time');

  // The page must ship the script that converts it to local time.
  const siteJs = fs.readFileSync(path.join(__dirname, 'assets', 'site.js'), 'utf8');
  assert(pages.html.includes('site.js'), 'page includes the local-time script');
  assert(siteJs.includes('time.updated-time'), 'the script targets the build time');
  assert(siteJs.includes('Intl.DateTimeFormat'), 'local time is formatted with Intl');
  // The formatter must follow the reader's locale and zone, not a fixed one.
  assert(
    /new Intl\.DateTimeFormat\(undefined,/.test(siteJs),
    'local time uses the reader default locale and timezone'
  );
  assert(
    !/new Intl\.DateTimeFormat\('en-US'/.test(siteJs),
    'local time is not pinned to a single locale'
  );

  // The archive pages get the same treatment.
  const archive = pages.archives.find((a) => a.filename === 'category-rourkela.html');
  assert(archive, 'archive page built');
  assert(
    archive.html.includes('<time class="updated-time" datetime="'),
    'archive page has the same <time> element'
  );
  assert(archive.html.includes('site.css'), 'archive page links the shared stylesheet');
  assert(archive.html.includes('site.js'), 'archive page includes the local-time script');
}

// --- shared brand tokens stay in sync --------------------------------------
// site.css and manage.css are deliberately standalone (one request each), so
// every token they share must hold the same value in both.
{
  const readTokens = (file) => {
    const text = fs.readFileSync(path.join(__dirname, 'assets', file), 'utf8');
    const map = {};
    for (const m of text.matchAll(/--([\w-]+)\s*:\s*([^;]+);/g)) map[m[1]] = m[2].trim();
    return map;
  };
  const site = readTokens('site.css');
  const manage = readTokens('manage.css');
  const shared = Object.keys(site).filter((key) => key in manage);
  assert(shared.length > 10, 'the stylesheets share the brand tokens');
  for (const key of shared) {
    assert.strictEqual(manage[key], site[key], `token --${key} matches in both stylesheets`);
  }
}

console.log('All tests passed.');
