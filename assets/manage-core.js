/**
 * manage-core.js
 * --------------
 * Pure logic for the manage page: turning form input into a feeds.json
 * entry, and applying that entry to a config.
 *
 * Nothing here touches the DOM or the network, so it can be unit tested
 * directly (see test.js). The browser code in manage.js imports it.
 *
 * The repo's package.json has no "type" field, so assets/package.json
 * marks this folder as ESM for Node. That lets test.js require() it while
 * the browser loads it with import.
 */

/** Sentinel value for the "create a new section" option in the picker. */
export const NEW_SECTION = '__new_section__';

/** Turns a title into a safe file name. */
export const slugify = (value) =>
  String(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);

/** Splits a comma separated field into a trimmed list of non-empty parts. */
export const splitList = (value) =>
  String(value ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

/**
 * Builds a feed entry from the form's values.
 *
 * fields is a plain object so this can be tested without a DOM:
 *   { title, kind, keywords, url, maxAge, exclude, filter, notify, topic }
 *
 * kind is one of: 'keywords', 'url', 'freehire'.
 * Throws an Error with a message meant for the user.
 */
export const buildEntry = (fields) => {
  const title = String(fields.title ?? '').trim();
  const kind = fields.kind;
  if (!title) throw new Error('Feed title is required.');
  const entry = { filename: slugify(title), title, description: title };

  if (kind === 'keywords') {
    const keywords = String(fields.keywords ?? '')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (!keywords.length) throw new Error('Add at least one search term.');
    entry.keywords = keywords;
  } else {
    const url = String(fields.url ?? '').trim();
    if (!url) throw new Error('Feed URL is required.');
    entry.url = url;
    if (kind === 'freehire') {
      entry.type = 'freehire';
      entry.dedupeById = true;
    }
  }

  const maxAgeDays = parseInt(fields.maxAge, 10);
  if (!Number.isNaN(maxAgeDays) && maxAgeDays > 0) entry.maxAgeDays = maxAgeDays;

  const exclude = splitList(fields.exclude);
  if (exclude.length) entry.exclude = exclude;

  const filter = splitList(fields.filter);
  if (filter.length) entry.filter = filter;

  if (fields.notify === 'yes') {
    entry.notify = true;
    const topic = String(fields.topic ?? '').trim();
    if (topic) entry.topic = topic;
  }
  return entry;
};

/**
 * The Google News search URL a keyword entry will fetch. Mirrors
 * buildFeedUrl in dedup.js - test.js asserts the two stay identical.
 * Returns '' when the entry has neither a url nor keywords.
 */
export const buildFeedUrl = (entry) => {
  if (entry.url) return entry.url;
  const keywords = Array.isArray(entry.keywords) ? entry.keywords : [];
  if (!keywords.length) return '';
  let query = keywords.map((keyword) => `"${keyword}"`).join(' OR ');
  const exclude = Array.isArray(entry.exclude) ? entry.exclude : [];
  if (exclude.length) {
    query += ` ${exclude.map((term) => {
      const t = String(term || '').trim();
      return t.includes(' ') ? `-"${t}"` : `-${t}`;
    }).join(' ')}`;
  }
  const locale = entry.locale && typeof entry.locale === 'object'
    ? entry.locale
    : { hl: 'en-IN', gl: 'IN', ceid: 'IN:en' };
  const params = new URLSearchParams({ q: query, ...locale });
  return `https://news.google.com/rss/search?${params}`;
};

/**
 * Replaces one existing feed's settings with the form values, keeping its
 * filename, title, description and its place in every section and bundle.
 * Returns a new config; the input is not mutated.
 */
export const updateEntry = (config, filename, fields) => {
  const cfg = structuredClone(config);
  const index = (cfg.feeds ?? []).findIndex((feed) => feed.filename === filename);
  if (index === -1) throw new Error(`Feed "${filename}" no longer exists. Reload the feeds.`);
  const existing = cfg.feeds[index];
  const entry = buildEntry({ ...fields, title: existing.title });
  // Keep fields the form does not manage (e.g. locale), but never keep a
  // setting the form explicitly turned off.
  const next = { ...existing, ...entry };
  const managed = ['url', 'keywords', 'exclude', 'filter', 'maxAgeDays', 'notify', 'topic', 'type', 'dedupeById'];
  for (const key of managed) {
    if (!(key in entry)) delete next[key];
  }
  cfg.feeds[index] = {
    ...next,
    filename: existing.filename,
    title: existing.title,
    description: existing.description ?? existing.title,
  };
  return cfg;
};

/**
 * Builds a site section from the form values. The id becomes the archive
 * page name (category-<id>.html), so it is restricted to safe characters.
 */
export const buildSection = (fields) => {
  const label = String(fields.label ?? '').trim();
  if (!label) throw new Error('Topic name is required.');
  const slug = String(fields.slug ?? '').trim().toLowerCase() || slugify(label);
  if (!/^[a-z0-9-]+$/.test(slug)) {
    throw new Error('Topic id can use lowercase letters, numbers and dashes only.');
  }
  return {
    label,
    slug,
    accent: fields.accent || '#607d8b',
    hidden: fields.hidden === true,
    filenames: [],
  };
};

/** Adds a section to a copy of the config. */
export const applySection = (config, fields) => {
  const cfg = structuredClone(config);
  cfg.categories ??= [];
  const section = buildSection(fields);
  if (cfg.categories.some((cat) => cat.slug === section.slug)) {
    throw new Error(`A topic with id "${section.slug}" already exists.`);
  }
  if (cfg.categories.some((cat) => cat.label.trim().toLowerCase() === section.label.toLowerCase())) {
    throw new Error(`A topic called "${section.label}" already exists.`);
  }
  cfg.categories.push(section);
  return cfg;
};

/** Updates an existing section's label, colour and width; its id and feeds stay. */
export const updateSection = (config, slug, fields) => {
  const cfg = structuredClone(config);
  const index = (cfg.categories ?? []).findIndex((cat) => cat.slug === slug);
  if (index === -1) throw new Error(`Topic "${slug}" no longer exists. Reload the feeds.`);
  const existing = cfg.categories[index];
  const section = buildSection({ ...fields, slug: existing.slug });
  if (cfg.categories.some((cat) => cat.slug !== slug && cat.label.trim().toLowerCase() === section.label.toLowerCase())) {
    throw new Error(`A topic called "${section.label}" already exists.`);
  }
  cfg.categories[index] = { ...section, filenames: existing.filenames ?? [] };
  return cfg;
};

/**
 * An empty archive document. The archive keeps removed topics and feeds (the
 * whole entry, so a restore is lossless) in a tracked file the engine never
 * reads - nothing in it is fetched.
 */
export const EMPTY_ARCHIVE = { topics: [], feeds: [], bundles: [] };

/** Adds a removed feed and the section it lived in to a copy of the archive. */
export const archiveFeed = (archive, entry, sectionSlug) => {
  const next = structuredClone(archive ?? EMPTY_ARCHIVE);
  next.feeds ??= [];
  next.feeds.push({ section: sectionSlug || '', entry: structuredClone(entry) });
  return next;
};

/** Adds a removed bundle and the section it lived in to a copy of the archive. */
export const archiveBundle = (archive, entry, sectionSlug) => {
  const next = structuredClone(archive ?? EMPTY_ARCHIVE);
  next.bundles ??= [];
  next.bundles.push({ section: sectionSlug || '', entry: structuredClone(entry) });
  return next;
};

/** Adds a removed topic to a copy of the archive. */
export const archiveTopic = (archive, topic) => {
  const next = structuredClone(archive ?? EMPTY_ARCHIVE);
  next.topics ??= [];
  next.topics.push(structuredClone(topic));
  return next;
};

/** Drops one archived topic by position (after restoring it). */
export const removeArchivedTopic = (archive, index) => {
  const next = structuredClone(archive ?? EMPTY_ARCHIVE);
  next.topics = (next.topics ?? []).filter((_, i) => i !== index);
  return next;
};

/** Drops one archived feed by position (after restoring it). */
export const removeArchivedFeed = (archive, index) => {
  const next = structuredClone(archive ?? EMPTY_ARCHIVE);
  next.feeds = (next.feeds ?? []).filter((_, i) => i !== index);
  return next;
};

/** Drops one archived bundle by position (after restoring it). */
export const removeArchivedBundle = (archive, index) => {
  const next = structuredClone(archive ?? EMPTY_ARCHIVE);
  next.bundles = (next.bundles ?? []).filter((_, i) => i !== index);
  return next;
};

/**
 * Moves a feed into one section, removing it from every other section first,
 * so a feed left under "More" can be placed again.
 */
export const moveFeedToSection = (config, filename, slug) => {
  const cfg = structuredClone(config);
  const target = (cfg.categories ?? []).find((cat) => cat.slug === slug);
  if (!target) throw new Error(`Section "${slug}" no longer exists. Reload the feeds.`);
  for (const cat of cfg.categories ?? []) {
    cat.filenames = (cat.filenames ?? []).filter((name) => name !== filename);
  }
  target.filenames ??= [];
  if (!target.filenames.includes(filename)) target.filenames.push(filename);
  return cfg;
};

/**
 * Moves an entry one place up or down inside a section's list. That list is
 * the display order. Returns a new config; moving past either end is a no-op.
 */
export const moveFeedInSection = (config, slug, filename, delta) => {
  const cfg = structuredClone(config);
  const cat = (cfg.categories ?? []).find((c) => c.slug === slug);
  if (!cat) throw new Error(`Section "${slug}" no longer exists. Reload the feeds.`);
  const list = cat.filenames ?? [];
  const index = list.indexOf(filename);
  if (index === -1) throw new Error(`"${filename}" is not in section "${slug}".`);
  const target = index + delta;
  if (target < 0 || target >= list.length) return cfg;
  [list[target], list[index]] = [list[index], list[target]];
  cat.filenames = list;
  return cfg;
};

/**
 * Removes a section. Its feeds are NOT removed: they stay in the feed list
 * and appear under "More" on the site until they are put in another section.
 */
export const removeSection = (config, slug) => {
  const cfg = structuredClone(config);
  cfg.categories = (cfg.categories ?? []).filter((cat) => cat.slug !== slug);
  return cfg;
};

/**
 * What one site section holds: its label, feed count and feed titles.
 * Returns null for an unknown slug. Used to help decide whether a new feed
 * belongs in an existing tab or needs a new one.
 */
export const sectionInfo = (config, slug) => {
  const cat = (config.categories ?? []).find((c) => c.slug === slug);
  if (!cat) return null;
  const feeds = (cat.filenames ?? [])
    .map((name) => (config.feeds ?? []).find((feed) => feed.filename === name))
    .filter(Boolean)
    .map((feed) => feed.title || feed.filename);
  return {
    label: cat.label,
    slug: cat.slug,
    count: (cat.filenames ?? []).length,
    feeds,
    hidden: !!cat.hidden,
  };
};

/**
 * The tab labels in order, with a pending new section appended (only when
 * one is being created). Lets the form show the tab bar before saving.
 */
export const tabLabels = (config, pendingLabel) => {
  const labels = (config.categories ?? [])
    .filter((cat) => !cat.hidden)
    .map((cat) => cat.label);
  const pending = String(pendingLabel || '').trim();
  if (pending && !labels.some((label) => label.toLowerCase() === pending.toLowerCase())) {
    labels.push(pending);
  }
  return labels;
};

/** Builds a bundle from the form values. Its id comes from the title. */
export const buildBundle = (fields) => {
  const title = String(fields.title ?? '').trim();
  if (!title) throw new Error('Bundle title is required.');
  const sources = Array.isArray(fields.sources) ? fields.sources.filter(Boolean) : [];
  if (!sources.length) throw new Error('Pick at least one source feed.');
  const bundle = {
    title,
    description: String(fields.description ?? '').trim() || title,
    sources,
  };
  const maxItems = parseInt(fields.maxItems, 10);
  if (!Number.isNaN(maxItems) && maxItems > 0) bundle.maxItems = maxItems;
  return bundle;
};

/** Places a bundle in one section, removing it from every other. */
const placeBundle = (cfg, filename, slug) => {
  for (const cat of cfg.categories ?? []) {
    cat.filenames = (cat.filenames ?? []).filter((name) => name !== filename);
  }
  if (!slug) return;
  const target = (cfg.categories ?? []).find((cat) => cat.slug === slug);
  if (!target) throw new Error(`Section "${slug}" no longer exists. Reload the feeds.`);
  target.filenames ??= [];
  if (!target.filenames.includes(filename)) target.filenames.push(filename);
};

/** Adds a bundle to a copy of the config, placed in the chosen section. */
export const applyBundle = (config, fields) => {
  const cfg = structuredClone(config);
  cfg.bundles ??= [];
  const bundle = buildBundle(fields);
  const filename = slugify(bundle.title);
  if (!filename) throw new Error('That bundle title has no usable letters.');
  if (cfg.bundles.some((b) => b.filename === filename)) {
    throw new Error(`A bundle with id "${filename}" already exists.`);
  }
  if ((cfg.feeds ?? []).some((f) => f.filename === filename)) {
    throw new Error(`A feed with id "${filename}" already exists.`);
  }
  cfg.bundles.push({ filename, ...bundle });
  placeBundle(cfg, filename, fields.section);
  return cfg;
};

/** Updates a bundle in place; its id stays, its section can move. */
export const updateBundle = (config, filename, fields) => {
  const cfg = structuredClone(config);
  const index = (cfg.bundles ?? []).findIndex((b) => b.filename === filename);
  if (index === -1) throw new Error(`Bundle "${filename}" no longer exists. Reload the feeds.`);
  const existing = cfg.bundles[index];
  const bundle = buildBundle(fields);
  const next = { ...existing, ...bundle, filename: existing.filename };
  // A cleared max-items field means "use the engine default", not a stale value.
  if (!('maxItems' in bundle)) delete next.maxItems;
  cfg.bundles[index] = next;
  placeBundle(cfg, filename, fields.section);
  return cfg;
};

/** Removes a bundle and every section reference to it. Source feeds stay. */
export const removeBundle = (config, filename) => {
  const cfg = structuredClone(config);
  cfg.bundles = (cfg.bundles ?? []).filter((b) => b.filename !== filename);
  for (const cat of cfg.categories ?? []) {
    cat.filenames = (cat.filenames ?? []).filter((name) => name !== filename);
  }
  return cfg;
};

/**
 * Applies a new feed to a copy of the config.
 *
 * The feed always lands in a real, named category - never the "More"
 * fallback. If sectionSlug is NEW_SECTION, the section is created here
 * (label, slug, accent) and the feed goes into it.
 *
 * options: { newSectionLabel, newSectionAccent }
 */
export const applyEntry = (config, entry, sectionSlug, bundleName, options = {}) => {
  const cfg = structuredClone(config);
  for (const existing of cfg.feeds ?? []) {
    if (existing.filename === entry.filename) {
      throw new Error(`A feed named "${entry.filename}" already exists.`);
    }
    // The filename is derived from the title, so an existing feed with the
    // same title would get a near-identical filename and pull the same
    // content twice. Catch it here rather than shipping a double feed.
    if (existing.title?.trim().toLowerCase() === entry.title.trim().toLowerCase()) {
      throw new Error(
        `A feed called "${existing.title}" already exists. ` +
        'Remove it first, or give this one a different title.'
      );
    }
  }
  cfg.categories ??= [];

  if (sectionSlug === NEW_SECTION) {
    const label = String(options.newSectionLabel ?? '').trim();
    if (!label) throw new Error('Give the new section a name.');
    const slug = slugify(label);
    if (!slug) throw new Error('That section name has no usable letters.');
    if (cfg.categories.some((cat) => cat.slug === slug)) {
      throw new Error(`A section called "${label}" already exists. Pick it from the list instead.`);
    }
    cfg.categories.push({
      label,
      slug,
      accent: options.newSectionAccent || '#c2185b',
      full: false,
      filenames: [entry.filename],
    });
  } else {
    if (!sectionSlug) {
      throw new Error('Choose a section for this feed (or create a new one).');
    }
    const target = cfg.categories.find((cat) => cat.slug === sectionSlug);
    if (!target) throw new Error(`Section "${sectionSlug}" no longer exists. Reload the feeds.`);
    target.filenames ??= [];
    if (!target.filenames.includes(entry.filename)) target.filenames.push(entry.filename);
  }

  cfg.feeds ??= [];
  cfg.feeds.push(entry);
  for (const bundle of cfg.bundles ?? []) {
    if (bundle.filename !== bundleName) continue;
    bundle.sources ??= [];
    if (!bundle.sources.includes(entry.filename)) bundle.sources.push(entry.filename);
  }
  return cfg;
};

/**
 * Removes a feed from a copy of the config: from the feed list, from every
 * section's filenames, and from every bundle's sources.
 */
export const removeFeed = (config, filename) => {
  const cfg = structuredClone(config);
  cfg.feeds = (cfg.feeds ?? []).filter((feed) => feed.filename !== filename);
  for (const cat of cfg.categories ?? []) {
    cat.filenames = (cat.filenames ?? []).filter((file) => file !== filename);
  }
  for (const bundle of cfg.bundles ?? []) {
    bundle.sources = (bundle.sources ?? []).filter((file) => file !== filename);
  }
  return cfg;
};

/**
 * Formats JSON the way feeds.json is already written: two-space indent,
 * objects expanded, arrays of plain values on one line. This keeps the
 * pull request diff to just the lines that actually changed.
 */
export const formatJson = (value, indent) => {
  const pad = '  '.repeat(indent);
  if (Array.isArray(value)) {
    if (!value.length) return '[]';
    const allPlain = value.every((item) => item === null || typeof item !== 'object');
    if (allPlain) {
      return `[${value.map((item) => JSON.stringify(item)).join(', ')}]`;
    }
    return `[\n${value
      .map((item) => `${pad}  ${formatJson(item, indent + 1)}`)
      .join(',\n')}\n${pad}]`;
  }
  if (value && typeof value === 'object') {
    const keys = Object.keys(value);
    if (!keys.length) return '{}';
    return `{\n${keys
      .map((key) => `${pad}  ${JSON.stringify(key)}: ${formatJson(value[key], indent + 1)}`)
      .join(',\n')}\n${pad}}`;
  }
  return JSON.stringify(value);
};

/** The whole config as a string, in the repo's own format. */
export const serialize = (config) => `${formatJson(config, 0)}\n`;

/** Encodes text as base64, safe for non-ASCII characters. */
export const encodeBase64 = (text) => {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
};

/** Decodes the base64 content field of a GitHub contents response. */
export const decodeBase64 = (base64) => {
  const binary = atob(base64.replace(/\s/g, ''));
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return new TextDecoder().decode(bytes);
};
