/**
 * manage.js
 * ---------
 * The manage page: add and remove feeds from the browser.
 *
 * Reads feeds.json through the GitHub API, applies the change, then opens a
 * branch and a pull request. The user reviews the diff and merges it.
 *
 * The pure logic (building a feed entry, applying it to a config, writing
 * the config back out) lives in manage-core.js so it can be unit tested.
 * This file is the browser half: DOM wiring and the GitHub API calls.
 */

import {
  NEW_SECTION,
  EMPTY_ARCHIVE,
  applyBundle,
  applyEntry,
  applySection,
  archiveBundle,
  archiveFeed,
  archiveTopic,
  buildEntry,
  buildFeedUrl,
  decodeBase64,
  encodeBase64,
  moveFeedInSection,
  moveFeedToSection,
  removeArchivedBundle,
  removeArchivedFeed,
  removeArchivedTopic,
  removeBundle,
  removeFeed,
  removeSection,
  sectionInfo,
  serialize,
  splitList,
  tabLabels,
  updateBundle,
  updateEntry,
  updateSection,
} from './manage-core.js';

const REPO = 'pratapnayakin/pn-broadcast';
const API = 'https://api.github.com';
const FILE = 'feeds.json';
const ARCHIVE_FILE = 'archive.json';

// ?embed=1 is the compact layout used inside the index page's drawer.
const EMBED = new URLSearchParams(location.search).has('embed');
document.body.classList.toggle('embed', EMBED);

// Key events inside this iframe never reach the parent page, so Escape is
// forwarded to the drawer that embeds us.
if (EMBED) {
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      window.parent.postMessage({ type: 'pn-close-drawer' }, window.location.origin);
    }
  });
}

// headBranch is the branch the current pull request lives on. When it is
// set, the next change is pushed onto that branch instead of starting a
// new one, so several edits made in one session end up in one pull
// request instead of overwriting each other.
const state = {
  token: '',
  branch: 'main',
  config: null,
  fileSha: null,
  selected: null,
  mode: 'feed',
  editId: null,
  headBranch: null,
  prUrl: null,
  prNumber: null,
  changes: [],
  lastRemoved: null,
  archive: null,
  archiveSha: null,
};

const $ = (id) => document.getElementById(id);
const tokenInput = $('token');
const branchInput = $('branch');
const savedToken = localStorage.getItem('pnBroadcastToken');
if (savedToken) tokenInput.value = savedToken;

/** Builds an element. Props are applied as properties, except class/text. */
const el = (tag, props = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key.startsWith('aria-') || key === 'role') node.setAttribute(key, value);
    else if (key.startsWith('on')) node.addEventListener(key.slice(2).toLowerCase(), value);
    else node[key] = value;
  }
  node.append(...children.flat().filter((child) => child !== null && child !== undefined));
  return node;
};

/** Shows a message box. Content is text or a node - never raw HTML. */
const show = (target, content, kind) => {
  target.className = `msg show ${kind}`;
  target.replaceChildren(
    ...(typeof content === 'string' ? [document.createTextNode(content)] : [content])
  );
};

const hide = (target) => {
  target.className = 'msg';
};

/** Calls the GitHub API and returns the parsed body. Throws on failure. */
const api = async (path, { method = 'GET', body } = {}) => {
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  const res = await fetch(`${API}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 204) return null;
  const data = await res.json();
  if (!res.ok) {
    const error = new Error(data?.message || res.statusText);
    error.status = res.status;
    throw error;
  }
  return data;
};

/** Loads archive.json, or an empty archive when the file does not exist yet. */
const loadArchive = async () => {
  try {
    const data = await api(
      `/repos/${REPO}/contents/${ARCHIVE_FILE}?ref=${encodeURIComponent(state.branch)}`
    );
    state.archiveSha = data.sha;
    state.archive = JSON.parse(decodeBase64(data.content));
  } catch (err) {
    if (err.status !== 404) throw err;
    state.archive = structuredClone(EMPTY_ARCHIVE);
    state.archiveSha = null;
  }
};

// ---------------------------------------------------------------------------
// Connect
// ---------------------------------------------------------------------------

$('forgetToken').addEventListener('click', () => {
  localStorage.removeItem('pnBroadcastToken');
  tokenInput.value = '';
  state.token = '';
  show($('connectMsg'), 'Token removed from this browser.', 'ok');
});

$('connect').addEventListener('click', async () => {
  state.token = tokenInput.value.trim();
  state.branch = branchInput.value.trim() || 'main';
  hide($('connectMsg'));
  if (!state.token) {
    show($('connectMsg'), 'Paste a personal access token first.', 'err');
    return;
  }
  $('connect').disabled = true;
  $('connect').textContent = 'Loading...';
  try {
    const data = await api(
      `/repos/${REPO}/contents/${FILE}?ref=${encodeURIComponent(state.branch)}`
    );
    state.fileSha = data.sha;
    state.headBranch = null;
    state.prUrl = null;
    state.prNumber = null;
    state.changes = [];
    state.lastRemoved = null;
    $('undoRemove').style.display = 'none';
    state.config = JSON.parse(decodeBase64(data.content));
    await loadArchive();
    state.selected = null;
    setEditMode(null);
    localStorage.setItem('pnBroadcastToken', state.token);
    $('repoLabel').textContent = `Connected to ${REPO}`;
    show($('connectMsg'), `Connected. ${state.config.feeds.length} feeds loaded.`, 'ok');
    $('editorCard').style.display = '';
    $('listCard').style.display = '';
    fillPickers();
    renderList();
    renderPrStatus();
  } catch (err) {
    const hint =
      err.status === 401 || err.status === 403 ? ' - check the token and its permissions.' : '';
    show($('connectMsg'), `Could not load feeds.json: ${err.message}${hint}`, 'err');
  } finally {
    $('connect').disabled = false;
    $('connect').textContent = 'Load feeds';
  }
});

// ---------------------------------------------------------------------------
// Pickers
// ---------------------------------------------------------------------------

const fillPickers = (keepSection) => {
  const sec = $('section');
  const prev = keepSection ?? sec.value;
  sec.replaceChildren();
  const cats = state.config.categories ?? [];
  if (!cats.length) {
    sec.append(el('option', { value: '', text: 'No sections defined' }));
  }
  for (const cat of cats) {
    sec.append(el('option', {
      value: cat.slug,
      text: `${cat.label} (${(cat.filenames || []).length})${cat.hidden ? ' - hidden' : ''}`,
    }));
  }
  // Option to create a brand new section rather than pick an existing one.
  sec.append(el('option', { value: NEW_SECTION, text: '+ Create a new section...' }));
  // Keep the user's choice across a refresh.
  if (prev && [...sec.options].some((option) => option.value === prev)) {
    sec.value = prev;
  }

  const bun = $('bundle');
  bun.replaceChildren(el('option', { value: '', text: 'None' }));
  for (const bundle of state.config.bundles ?? []) {
    bun.append(el('option', { value: bundle.filename, text: bundle.title }));
  }

  const bsec = $('bundleSection');
  const bprev = bsec.value;
  bsec.replaceChildren(el('option', { value: '', text: 'None - shows under More' }));
  for (const cat of cats) {
    bsec.append(el('option', { value: cat.slug, text: cat.label }));
  }
  if (bprev && [...bsec.options].some((option) => option.value === bprev)) {
    bsec.value = bprev;
  }
  syncSection();
  renderSectionHint();
};

/** Shows the new-section fields only when that option is picked. */
const syncSection = () => {
  $('newSectionBox').style.display = $('section').value === NEW_SECTION ? '' : 'none';
};
$('section').addEventListener('change', () => {
  syncSection();
  renderSectionHint();
});
$('newSection').addEventListener('input', () => renderSectionHint());

// ---------------------------------------------------------------------------
// List
// ---------------------------------------------------------------------------

/** The display label for a section slug. */
const sectionLabel = (slug) => {
  const cat = (state.config.categories ?? []).find((c) => c.slug === slug);
  return cat ? cat.label : slug;
};

const isSelected = (kind, id) =>
  state.selected?.kind === kind && state.selected?.id === id;

/** Enables the move buttons only when the selected entry has room to move. */
const syncMoveButtons = () => {
  const selected = state.selected;
  const section = selected
    ? (state.config?.categories ?? []).find((cat) => (cat.filenames || []).includes(selected.id))
    : null;
  const index = section && selected ? (section.filenames || []).indexOf(selected.id) : -1;
  $('moveUp').disabled = index <= 0;
  $('moveDown').disabled = index === -1 || index >= (section.filenames || []).length - 1;
};

const selectRow = (kind, id) => {
  state.selected = { kind, id };
  $('editBtn').disabled = false;
  $('removeBtn').disabled = false;
  syncMoveButtons();
  renderList();
};

/** The topic tree: sections, feeds and bundles, searchable. */
const renderList = () => {
  const box = $('feedRows');
  box.replaceChildren();
  const query = ($('feedSearch').value || '').trim().toLowerCase();
  const allFeeds = state.config?.feeds ?? [];
  const allBundles = state.config?.bundles ?? [];
  const cats = state.config?.categories ?? [];
  const matches = (entry) =>
    !query || `${entry.title || ''} ${entry.filename}`.toLowerCase().includes(query);
  const groups = cats.map((cat) => ({
    cat,
    feeds: allFeeds.filter((feed) => (cat.filenames || []).includes(feed.filename)),
    bundles: allBundles.filter((bundle) => (cat.filenames || []).includes(bundle.filename)),
  }));
  const known = new Set(cats.flatMap((cat) => cat.filenames || []));
  const leftovers = allFeeds.filter((feed) => !known.has(feed.filename));
  const leftoverBundles = allBundles.filter((bundle) => !known.has(bundle.filename));
  if (leftovers.length || leftoverBundles.length) {
    groups.push({
      cat: {
        label: 'More',
        slug: '',
        filenames: [
          ...leftovers.map((feed) => feed.filename),
          ...leftoverBundles.map((bundle) => bundle.filename),
        ],
      },
      feeds: leftovers,
      bundles: leftoverBundles,
    });
  }

  for (const group of groups) {
    const feeds = group.feeds.filter(matches);
    const bundles = group.bundles.filter(matches);
    const label = `${group.cat.label} (${(group.cat.filenames || []).length})`;
    if (query && !feeds.length && !bundles.length && !label.toLowerCase().includes(query)) continue;
    if (group.cat.slug) {
      box.append(
        el('button', {
          type: 'button',
          class: `tree-group${isSelected('section', group.cat.slug) ? ' active' : ''}`,
          style: `--cat:${group.cat.accent || '#607d8b'}`,
          'aria-current': isSelected('section', group.cat.slug) ? 'true' : 'false',
          onclick: () => selectRow('section', group.cat.slug),
        },
          el('span', { dir: 'auto', text: label }),
          el('span', { class: 'pill', text: 'topic', title: 'A site section (tab)' }),
          group.cat.hidden ? el('span', { class: 'pill', text: 'hidden', title: 'Kept in feeds.json but not shown on the site' }) : null
        )
      );
    } else {
      box.append(el('div', { class: 'tree-group' }, el('span', { text: label })));
    }
    for (const feed of feeds) {
      box.append(
        el('button', {
          type: 'button',
          class: `tree-item${isSelected('feed', feed.filename) ? ' active' : ''}`,
          'aria-current': isSelected('feed', feed.filename) ? 'true' : 'false',
          onclick: () => selectRow('feed', feed.filename),
        },
          el('span', { class: 'tree-title', dir: 'auto', text: feed.title || feed.filename }),
          el('span', { class: 'tree-meta', text: feed.filename }),
          feed.notify ? el('span', { class: 'pill on', text: 'push', title: 'Push notifications on' }) : null
        )
      );
    }
    for (const bundle of bundles) {
      box.append(
        el('button', {
          type: 'button',
          class: `tree-item${isSelected('bundle', bundle.filename) ? ' active' : ''}`,
          'aria-current': isSelected('bundle', bundle.filename) ? 'true' : 'false',
          onclick: () => selectRow('bundle', bundle.filename),
        },
          el('span', { class: 'tree-title', dir: 'auto', text: bundle.title || bundle.filename }),
          el('span', { class: 'tree-meta', text: bundle.filename }),
          el('span', { class: 'pill', text: 'bundle', title: 'Merged feed' })
        )
      );
    }
  }

  // The kept copy of removed topics, feeds and bundles (archive.json).
  const archive = state.archive ?? EMPTY_ARCHIVE;
  const archivedTopics = archive.topics ?? [];
  const archivedFeeds = archive.feeds ?? [];
  const archivedBundles = archive.bundles ?? [];
  if (archivedTopics.length || archivedFeeds.length || archivedBundles.length) {
    box.append(
      el('div', { class: 'tree-group' },
        el('span', { text: `Archive (${archivedTopics.length + archivedFeeds.length + archivedBundles.length})` }),
        el('span', { class: 'pill', text: 'kept', title: 'Kept in archive.json until restored' })
      )
    );
    archivedTopics.forEach((topic, index) => {
      box.append(
        el('div', { class: 'tree-item archived' },
          el('span', { class: 'tree-title', text: topic.label }),
          el('span', { class: 'tree-meta', text: `topic - ${(topic.filenames || []).length} feeds` }),
          el('button', { type: 'button', class: 'pill restore', text: 'Restore', title: 'Put it back into feeds.json', onclick: () => restoreTopic(index) })
        )
      );
    });
    archivedFeeds.forEach((item, index) => {
      box.append(
        el('div', { class: 'tree-item archived' },
          el('span', { class: 'tree-title', text: item.entry?.title || item.entry?.filename || 'feed' }),
          el('span', { class: 'tree-meta', text: `${item.section || 'no topic'} - ${item.entry?.filename || ''}` }),
          el('button', { type: 'button', class: 'pill restore', text: 'Restore', title: 'Put it back into feeds.json', onclick: () => restoreFeed(index) })
        )
      );
    });
    archivedBundles.forEach((item, index) => {
      box.append(
        el('div', { class: 'tree-item archived' },
          el('span', { class: 'tree-title', text: item.entry?.title || item.entry?.filename || 'bundle' }),
          el('span', { class: 'tree-meta', text: `${item.section || 'no topic'} - ${item.entry?.filename || ''}` }),
          el('button', { type: 'button', class: 'pill restore', text: 'Restore', title: 'Put it back into feeds.json', onclick: () => restoreBundle(index) })
        )
      );
    });
  }
};
$('feedSearch').addEventListener('input', renderList);

// ---------------------------------------------------------------------------
// Form
// ---------------------------------------------------------------------------

/** The current form values, in the shape buildEntry expects. */
const formValues = () => ({
  title: $('title').value,
  kind: $('kind').value,
  keywords: $('keywords').value,
  url: $('url').value,
  maxAge: $('maxAge').value,
  exclude: $('exclude').value,
  filter: $('filter').value,
  notify: $('notify').value,
  topic: $('topic').value,
});

/** The current topic form values. */
const sectionValues = () => ({
  label: $('sectionLabel').value,
  accent: $('sectionAccent').value,
  hidden: $('sectionHidden').value === 'yes',
});

/** The current bundle form values. */
const bundleValues = () => ({
  title: $('bundleTitle').value,
  description: $('bundleDescription').value,
  maxItems: $('bundleMaxItems').value,
  section: $('bundleSection').value,
  sources: [...$('bundleSources').querySelectorAll('input:checked')].map((input) => input.value),
});

/** Applies the current form to a copy of the config. */
const applyForm = () =>
  applyEntry(
    state.config,
    buildEntry(formValues()),
    $('section').value,
    $('bundle').value,
    {
      newSectionLabel: $('newSection').value,
      newSectionAccent: $('newSectionAccent').value,
    }
  );

// ---------------------------------------------------------------------------
// Preview
// ---------------------------------------------------------------------------

$('preview').addEventListener('click', () => {
  hide($('saveMsg'));
  try {
    let cfg;
    if (state.mode === 'bundle') {
      cfg = state.editId
        ? updateBundle(state.config, state.editId, bundleValues())
        : applyBundle(state.config, bundleValues());
    } else if (state.mode === 'section') {
      cfg = state.editId
        ? updateSection(state.config, state.editId, sectionValues())
        : applySection(state.config, sectionValues());
    } else {
      cfg = state.editId
        ? updateEntry(state.config, state.editId, formValues())
        : applyForm();
    }
    show(
      $('saveMsg'),
      el('div', {},
        el('strong', { text: 'Preview of feeds.json' }),
        el('pre', { class: 'preview', text: serialize(cfg) })
      ),
      'ok'
    );
  } catch (err) {
    show($('saveMsg'), err.message, 'err');
  }
});

// ---------------------------------------------------------------------------
// Commit
// ---------------------------------------------------------------------------

/** Shows the open pull request, if any, above the editor. */
const renderPrStatus = () => {
  const box = $('prStatus');
  if (!state.prUrl) {
    box.style.display = 'none';
    box.replaceChildren();
    return;
  }
  box.style.display = '';
  box.replaceChildren(
    document.createTextNode('Open pull request: '),
    el('a', { href: state.prUrl, target: '_blank', rel: 'noopener', text: `#${state.prNumber}` }),
    document.createTextNode(` - ${state.changes.length} change${state.changes.length === 1 ? '' : 's'}`)
  );
};

/**
 * Pushes a changed feeds.json onto the working branch and keeps one pull
 * request open for the whole session. The first change creates the branch
 * and the pull request; every later change just adds a commit to that
 * branch, so the pull request ends up showing every edit made here.
 * cfg is the full new config, commitMessage the git message, title and
 * note describe the change for the pull request.
 */
const pushChange = async (cfg, commitMessage, title, note, archive) => {
  const first = !state.headBranch;
  let branchName = state.headBranch;

  if (first) {
    const ref = await api(
      `/repos/${REPO}/git/ref/heads/${encodeURIComponent(state.branch)}`
    );
    branchName = `feeds-ui/${Date.now()}`;
    await api(`/repos/${REPO}/git/refs`, {
      method: 'POST',
      body: { ref: `refs/heads/${branchName}`, sha: ref.object.sha },
    });
  }

  const put = await api(`/repos/${REPO}/contents/${FILE}`, {
    method: 'PUT',
    body: {
      message: commitMessage,
      content: encodeBase64(serialize(cfg)),
      branch: branchName,
      sha: state.fileSha,
    },
  });
  // The commit exists now, so the branch state is valid even if the pull
  // request call below fails. The note is recorded only after the pull
  // request succeeds, so a retry does not duplicate it.
  state.headBranch = branchName;
  state.fileSha = put.content.sha;
  state.config = cfg;

  // The archive rides along in the same pull request, as its own commit.
  if (archive) {
    const archivePut = await api(`/repos/${REPO}/contents/${ARCHIVE_FILE}`, {
      method: 'PUT',
      body: {
        message: `${commitMessage} (archive)`,
        content: encodeBase64(serialize(archive)),
        branch: branchName,
        sha: state.archiveSha ?? undefined,
      },
    });
    state.archive = archive;
    state.archiveSha = archivePut.content.sha;
  }

  const changeCount = state.changes.length + 1;
  const prTitle = changeCount === 1 ? title : `Update feed list (${changeCount} changes)`;
  const prBody = [
    'Changed from the PN Broadcast manage page.',
    '',
    ...[...state.changes, note].map((change) => `- ${change}`),
    '',
    'The next refresh picks this up within 30 minutes.',
  ].join('\n');

  // Keyed on the pull request number, not the branch: if an earlier attempt
  // created the branch and commit but failed to open the PR, this retries
  // the PR instead of patching /pulls/null.
  const pr = state.prNumber
    ? await api(`/repos/${REPO}/pulls/${state.prNumber}`, {
      method: 'PATCH',
      body: { title: prTitle, body: prBody },
    })
    : await api(`/repos/${REPO}/pulls`, {
      method: 'POST',
      body: { title: prTitle, head: branchName, base: state.branch, body: prBody },
    });

  state.changes.push(note);
  if (pr?.html_url) {
    state.prUrl = pr.html_url;
    state.prNumber = pr.number;
  }
  $('reset').style.display = '';
  renderPrStatus();
  return state.prUrl;
};

// ---------------------------------------------------------------------------
// Save
// ---------------------------------------------------------------------------

$('save').addEventListener('click', async () => {
  hide($('saveMsg'));
  const mode = state.mode;
  const editId = state.editId;
  const picked = $('section').value;
  let commit;
  let note;
  let cfg;
  try {
    if (mode === 'bundle') {
      if (editId) {
        cfg = updateBundle(state.config, editId, bundleValues());
        const bundle = cfg.bundles.find((b) => b.filename === editId);
        commit = `Edit bundle: ${bundle.title}`;
        note = `Updated bundle "${bundle.title}"`;
      } else {
        cfg = applyBundle(state.config, bundleValues());
        const bundle = cfg.bundles[cfg.bundles.length - 1];
        commit = `Add bundle: ${bundle.title}`;
        note = `Created bundle "${bundle.title}"`;
      }
    } else if (mode === 'section') {
      if (editId) {
        cfg = updateSection(state.config, editId, sectionValues());
        const section = cfg.categories.find((cat) => cat.slug === editId);
        commit = `Edit section: ${section.label}`;
        note = `Updated topic "${section.label}"`;
      } else {
        cfg = applySection(state.config, sectionValues());
        const section = cfg.categories[cfg.categories.length - 1];
        commit = `Add section: ${section.label}`;
        note = `Created topic "${section.label}"`;
      }
    } else if (editId) {
      cfg = updateEntry(state.config, editId, formValues());
      const feed = cfg.feeds.find((f) => f.filename === editId);
      const current = (state.config.categories ?? []).find(
        (cat) => (cat.filenames || []).includes(editId)
      );
      if (picked === NEW_SECTION) {
        cfg = applySection(cfg, {
          label: $('newSection').value,
          accent: $('newSectionAccent').value,
        });
        const created = cfg.categories[cfg.categories.length - 1];
        cfg = moveFeedToSection(cfg, editId, created.slug);
        commit = `Edit feed: ${feed.title}`;
        note = `Updated feed "${feed.title}" and moved it to the new topic "${created.label}"`;
      } else if (picked && (!current || current.slug !== picked)) {
        cfg = moveFeedToSection(cfg, editId, picked);
        commit = `Edit feed: ${feed.title}`;
        note = `Updated feed "${feed.title}" and moved it to "${sectionLabel(picked)}"`;
      } else {
        commit = `Edit feed: ${feed.title}`;
        note = `Updated feed "${feed.title}"`;
      }
    } else {
      const entry = buildEntry(formValues());
      cfg = applyForm();
      commit = `Add feed: ${entry.title}`;
      note = picked === NEW_SECTION
        ? `Added feed "${entry.title}" and created a new section "${$('newSection').value.trim()}"`
        : `Added feed "${entry.title}" to the ${sectionLabel(picked)} section`;
    }
  } catch (err) {
    show($('saveMsg'), err.message, 'err');
    return;
  }
  $('save').disabled = true;
  $('save').textContent = 'Creating...';
  try {
    const prUrl = await pushChange(cfg, commit, commit, note);
    show(
      $('saveMsg'),
      el('span', {},
        'Pull request ready: ',
        el('a', { href: prUrl, target: '_blank', rel: 'noopener', text: prUrl }),
        el('br'),
        'Review the diff and tap Merge. The change goes live within 30 minutes.'
      ),
      'ok'
    );
    $('newSection').value = '';
    setEditMode(null);
    // The section list may have gained a new entry.
    fillPickers(mode === 'feed' && !editId ? (picked === NEW_SECTION ? '' : picked) : undefined);
    renderList();
  } catch (err) {
    const hint =
      err.status === 403 ? ' - the token may lack Contents: write or Pull requests: write.' : '';
    show($('saveMsg'), `Failed: ${err.message}${hint}`, 'err');
  } finally {
    $('save').disabled = false;
    // Once a pull request is open, further edits join it.
    $('save').textContent = state.mode === 'section'
      ? state.editId ? 'Save topic changes' : 'Create topic pull request'
      : state.editId ? 'Save changes' : state.prUrl ? 'Add to pull request' : 'Create pull request';
  }
});

// ---------------------------------------------------------------------------
// Remove
// ---------------------------------------------------------------------------

$('removeBtn').addEventListener('click', async () => {
  hide($('removeMsg'));
  const selected = state.selected;
  if (!selected) return;
  const before = state.config;
  const beforeArchive = state.archive;
  let cfg;
  let archive;
  let commit;
  let note;
  let what;
  let removedLabel;
  if (selected.kind === 'section') {
    const cat = (state.config.categories ?? []).find((c) => c.slug === selected.id);
    if (!cat) return;
    removedLabel = cat.label;
    const count = (cat.filenames || []).length;
    if (!window.confirm(
      `Remove topic "${cat.label}"? Its ${count} feeds are NOT deleted from the feed list, and the topic ` +
      'is kept in archive.json for restoring later. You can still review the pull request before merging.'
    )) return;
    archive = archiveTopic(state.archive, cat);
    cfg = removeSection(state.config, selected.id);
    commit = `Remove section: ${cat.label}`;
    note = `Removed topic "${cat.label}" (${count} feeds left in the feed list)`;
    what = 'topic';
  } else if (selected.kind === 'bundle') {
    const bundle = (state.config.bundles ?? []).find((b) => b.filename === selected.id);
    if (!bundle) return;
    if (!window.confirm(
      `Remove bundle "${bundle.title}"? Its source feeds are NOT deleted, and the bundle ` +
      'is kept in archive.json for restoring later. You can still review the pull request before merging.'
    )) return;
    removedLabel = bundle.title;
    const sectionSlug = (before.categories ?? [])
      .find((cat) => (cat.filenames || []).includes(bundle.filename))?.slug || '';
    archive = archiveBundle(state.archive, bundle, sectionSlug);
    cfg = removeBundle(state.config, selected.id);
    commit = `Remove bundle: ${bundle.title}`;
    note = `Removed bundle "${bundle.title}"`;
    what = 'bundle';
  } else {
    const name = selected.id;
    if (!window.confirm(
      `Remove feed "${name}"? It leaves the feed list, every section and every bundle. ` +
      'You can still review the change in the pull request before merging.'
    )) return;
    removedLabel = name;
    const entry = (before.feeds ?? []).find((feed) => feed.filename === name);
    const sectionSlug = (before.categories ?? [])
      .find((cat) => (cat.filenames || []).includes(name))?.slug || '';
    archive = entry ? archiveFeed(state.archive, entry, sectionSlug) : undefined;
    cfg = removeFeed(state.config, name);
    commit = `Remove feed: ${name}`;
    note = `Removed feed "${name}"`;
    what = 'feed';
  }
  if (state.mode === selected.kind && state.editId === selected.id) {
    setEditMode(null);
  }
  $('removeBtn').disabled = true;
  try {
    const prUrl = await pushChange(cfg, commit, commit, note, archive);
    state.lastRemoved = { config: before, archive: beforeArchive, what, label: removedLabel };
    $('undoRemove').style.display = '';
    show(
      $('removeMsg'),
      el('span', {},
        'Pull request ready: ',
        el('a', { href: prUrl, target: '_blank', rel: 'noopener', text: prUrl }),
        el('br'),
        `Review and tap Merge to remove the ${what}.`
      ),
      'ok'
    );
    state.selected = null;
    renderList();
  } catch (err) {
    show($('removeMsg'), `Failed: ${err.message}`, 'err');
  } finally {
    $('removeBtn').disabled = true;
    $('editBtn').disabled = true;
  }
});

// One-step undo: the removal is already a commit in the pull request, so the
// undo is the inverse change pushed onto the same pull request.
$('undoRemove').addEventListener('click', async () => {
  const last = state.lastRemoved;
  if (!last) return;
  $('undoRemove').disabled = true;
  try {
    await pushChange(
      last.config,
      `Restore ${last.what}: ${last.label}`,
      `Restore ${last.what}: ${last.label}`,
      `Restored ${last.what} "${last.label}"`,
      last.archive
    );
    state.lastRemoved = null;
    $('undoRemove').style.display = 'none';
    show($('removeMsg'), 'Restored in the pull request.', 'ok');
    fillPickers();
    renderList();
    renderSectionHint();
  } catch (err) {
    show($('removeMsg'), `Failed to undo: ${err.message}`, 'err');
  } finally {
    $('undoRemove').disabled = false;
  }
});

// ---------------------------------------------------------------------------
// Restore from the archive
// ---------------------------------------------------------------------------

/** Puts one archived feed back into feeds.json and out of archive.json. */
const restoreFeed = async (index) => {
  const item = (state.archive?.feeds ?? [])[index];
  if (!item) return;
  const entry = item.entry;
  if ((state.config.feeds ?? []).some((feed) => feed.filename === entry.filename)) {
    show($('removeMsg'), `A feed "${entry.filename}" already exists - remove it first.`, 'err');
    return;
  }
  let cfg = structuredClone(state.config);
  cfg.feeds ??= [];
  cfg.feeds.push(structuredClone(entry));
  if (item.section && (cfg.categories ?? []).some((cat) => cat.slug === item.section)) {
    cfg = moveFeedToSection(cfg, entry.filename, item.section);
  }
  const archive = removeArchivedFeed(state.archive, index);
  state.lastRemoved = null;
  $('undoRemove').style.display = 'none';
  try {
    await pushChange(
      cfg,
      `Restore feed: ${entry.title || entry.filename}`,
      `Restore feed: ${entry.title || entry.filename}`,
      `Restored feed "${entry.title || entry.filename}"`,
      archive
    );
    show($('removeMsg'), 'Feed restored in the pull request.', 'ok');
    fillPickers();
    renderList();
    renderSectionHint();
  } catch (err) {
    show($('removeMsg'), `Failed to restore: ${err.message}`, 'err');
  }
};

/** Puts one archived topic back and drops references to feeds that are gone. */
const restoreTopic = async (index) => {
  const topic = (state.archive?.topics ?? [])[index];
  if (!topic) return;
  if ((state.config.categories ?? []).some((cat) => cat.slug === topic.slug)) {
    show($('removeMsg'), `A topic "${topic.slug}" already exists - rename or remove it first.`, 'err');
    return;
  }
  const cfg = structuredClone(state.config);
  cfg.categories ??= [];
  const existing = new Set([
    ...(cfg.feeds ?? []).map((feed) => feed.filename),
    ...(cfg.bundles ?? []).map((bundle) => bundle.filename),
  ]);
  cfg.categories.push({
    ...structuredClone(topic),
    filenames: (topic.filenames || []).filter((name) => existing.has(name)),
  });
  const archive = removeArchivedTopic(state.archive, index);
  state.lastRemoved = null;
  $('undoRemove').style.display = 'none';
  try {
    await pushChange(
      cfg,
      `Restore section: ${topic.label}`,
      `Restore section: ${topic.label}`,
      `Restored topic "${topic.label}"`,
      archive
    );
    show($('removeMsg'), 'Topic restored in the pull request.', 'ok');
    fillPickers();
    renderList();
    renderSectionHint();
  } catch (err) {
    show($('removeMsg'), `Failed to restore: ${err.message}`, 'err');
  }
};

/** Puts one archived bundle back and out of archive.json. */
const restoreBundle = async (index) => {
  const item = (state.archive?.bundles ?? [])[index];
  if (!item) return;
  const entry = item.entry;
  if ((state.config.bundles ?? []).some((b) => b.filename === entry.filename)) {
    show($('removeMsg'), `A bundle "${entry.filename}" already exists - remove it first.`, 'err');
    return;
  }
  const cfg = structuredClone(state.config);
  cfg.bundles ??= [];
  cfg.bundles.push(structuredClone(entry));
  if (item.section && (cfg.categories ?? []).some((cat) => cat.slug === item.section)) {
    const target = cfg.categories.find((cat) => cat.slug === item.section);
    target.filenames ??= [];
    if (!target.filenames.includes(entry.filename)) target.filenames.push(entry.filename);
  }
  const archive = removeArchivedBundle(state.archive, index);
  state.lastRemoved = null;
  $('undoRemove').style.display = 'none';
  try {
    await pushChange(
      cfg,
      `Restore bundle: ${entry.title || entry.filename}`,
      `Restore bundle: ${entry.title || entry.filename}`,
      `Restored bundle "${entry.title || entry.filename}"`,
      archive
    );
    show($('removeMsg'), 'Bundle restored in the pull request.', 'ok');
    fillPickers();
    renderList();
  } catch (err) {
    show($('removeMsg'), `Failed to restore: ${err.message}`, 'err');
  }
};

// ---------------------------------------------------------------------------
// Reorder
// ---------------------------------------------------------------------------

/** Moves the selected entry one place up (-1) or down (1) in its section. */
const moveSelected = async (delta) => {
  const selected = state.selected;
  if (!selected) return;
  const section = (state.config.categories ?? []).find(
    (cat) => (cat.filenames || []).includes(selected.id)
  );
  if (!section) return;
  const index = (section.filenames || []).indexOf(selected.id);
  const target = index + delta;
  if (index === -1 || target < 0 || target >= section.filenames.length) return;
  try {
    const cfg = moveFeedInSection(state.config, section.slug, selected.id, delta);
    await pushChange(
      cfg,
      `Reorder: ${selected.id}`,
      `Reorder: ${selected.id}`,
      `Moved "${selected.id}" ${delta < 0 ? 'up' : 'down'} in ${section.label}`
    );
    renderList();
    syncMoveButtons();
  } catch (err) {
    show($('removeMsg'), `Failed to move: ${err.message}`, 'err');
  }
};
$('moveUp').addEventListener('click', () => moveSelected(-1));
$('moveDown').addEventListener('click', () => moveSelected(1));

// ---------------------------------------------------------------------------
// Reset
// ---------------------------------------------------------------------------

$('reset').addEventListener('click', () => {
  // Start over: forget the open pull request and reload the live config.
  setEditMode(null);
  state.headBranch = null;
  state.prUrl = null;
  state.prNumber = null;
  state.changes = [];
  renderPrStatus();
  $('save').textContent = 'Create pull request';
  $('reset').style.display = 'none';
  hide($('saveMsg'));
  hide($('removeMsg'));
  $('connect').click();
});

// ---------------------------------------------------------------------------
// Kind Toggle
// ---------------------------------------------------------------------------

const syncKind = () => {
  const kind = $('kind').value;
  $('kwBox').style.display = kind === 'keywords' ? '' : 'none';
  $('urlBox').style.display = kind === 'keywords' ? 'none' : '';
  $('kindHint').textContent =
    kind === 'freehire'
      ? 'A freehire.me search URL. It is used as-is, and the feed dedupes on job id so two roles at one company both show.'
      : kind === 'url'
        ? 'Used as-is. Any RSS feed that serves valid XML works.'
        : 'Each line becomes a quoted phrase. Great for topics like "Rourkela power cut".';
};
$('kind').addEventListener('change', syncKind);
syncKind();

// ---------------------------------------------------------------------------
// Edit mode
// ---------------------------------------------------------------------------

/** Shows the topic field only when push notifications are on. */
const syncNotify = () => {
  $('topicBox').style.display = $('notify').value === 'yes' ? '' : 'none';
};
$('notify').addEventListener('change', syncNotify);

/** Shows the feed form, optionally editing an existing feed. */
const setEditMode = (feed) => {
  state.mode = 'feed';
  state.editId = feed ? feed.filename : null;
  $('feedFields').style.display = '';
  $('sectionFields').style.display = 'none';
  $('bundleFields').style.display = 'none';
  $('title').readOnly = !!feed;
  // The section picker stays active when editing: changing it moves the feed.
  $('section').disabled = false;
  $('bundle').disabled = !!feed;
  $('editHint').style.display = feed ? '' : 'none';
  $('editHint').textContent = feed
    ? 'Editing an existing feed. Title and file name stay the same; keywords, filters and its topic can change.'
    : '';
  $('cancelEdit').style.display = feed ? '' : 'none';
  $('editorHeading').textContent = feed ? 'Edit a feed' : 'Add a feed';
  $('title').value = feed ? feed.title : '';
  $('kind').value = feed?.type === 'freehire' ? 'freehire' : feed?.url ? 'url' : 'keywords';
  $('keywords').value = feed ? (feed.keywords || []).join('\n') : '';
  $('url').value = feed ? (feed.url || '') : '';
  $('maxAge').value = feed?.maxAgeDays ? String(feed.maxAgeDays) : '30';
  $('exclude').value = feed ? (feed.exclude || []).join(', ') : '';
  $('filter').value = feed ? (feed.filter || []).join(', ') : '';
  $('notify').value = feed?.notify ? 'yes' : 'no';
  $('topic').value = feed ? (feed.topic || '') : '';
  if (feed) {
    const cat = (state.config.categories ?? []).find((c) => (c.filenames || []).includes(feed.filename));
    if (cat) $('section').value = cat.slug;
  }
  syncKind();
  syncNotify();
  updateSearchPreview();
  renderSectionHint();
  $('save').textContent = state.editId
    ? 'Save changes'
    : state.prUrl ? 'Add to pull request' : 'Create pull request';
};

/** Shows the topic form, optionally editing an existing section. */
const setSectionMode = (section) => {
  state.mode = 'section';
  state.editId = section ? section.slug : null;
  $('feedFields').style.display = 'none';
  $('sectionFields').style.display = '';
  $('bundleFields').style.display = 'none';
  $('editHint').style.display = '';
  $('editHint').textContent = section
    ? 'Editing an existing topic. Its id stays the same so archive links keep working.'
    : 'A new topic becomes a tab and an archive page.';
  $('cancelEdit').style.display = '';
  $('editorHeading').textContent = section ? 'Edit a topic' : 'Add a topic';
  $('sectionLabel').value = section ? section.label : '';
  $('sectionSlug').value = section ? section.slug : '';
  $('sectionSlug').readOnly = !!section;
  $('sectionAccent').value = section?.accent || '#607d8b';
  $('sectionHidden').value = section?.hidden ? 'yes' : 'no';
  $('save').textContent = section
    ? 'Save topic changes'
    : state.prUrl ? 'Add topic to pull request' : 'Create topic pull request';
};

/** Lists every feed as a checkbox for the bundle's source picker. */
const renderBundleSources = (selected) => {
  const box = $('bundleSources');
  box.replaceChildren();
  for (const feed of state.config.feeds ?? []) {
    const input = el('input', { type: 'checkbox', value: feed.filename });
    input.checked = selected.has(feed.filename);
    box.append(el('label', {}, input, el('span', { dir: 'auto', text: feed.title || feed.filename })));
  }
};

/** Shows the bundle form, optionally editing an existing bundle. */
const setBundleMode = (bundle) => {
  state.mode = 'bundle';
  state.editId = bundle ? bundle.filename : null;
  $('feedFields').style.display = 'none';
  $('sectionFields').style.display = 'none';
  $('bundleFields').style.display = '';
  $('editHint').style.display = '';
  $('editHint').textContent = bundle
    ? 'Editing an existing bundle. Its id stays the same; sources and layout can change.'
    : 'A bundle merges feeds into one RSS file, rebuilt on every run.';
  $('cancelEdit').style.display = '';
  $('editorHeading').textContent = bundle ? 'Edit a bundle' : 'Add a bundle';
  $('bundleTitle').value = bundle ? bundle.title : '';
  $('bundleDescription').value = bundle ? (bundle.description || '') : '';
  $('bundleMaxItems').value = bundle?.maxItems ? String(bundle.maxItems) : '100';
  const cat = (state.config.categories ?? []).find(
    (c) => (c.filenames || []).includes(bundle?.filename)
  );
  $('bundleSection').value = cat ? cat.slug : '';
  renderBundleSources(new Set(bundle ? bundle.sources || [] : []));
  $('save').textContent = bundle
    ? 'Save bundle changes'
    : state.prUrl ? 'Add bundle to pull request' : 'Create bundle pull request';
};

// A tab with this many feeds is a sign the topic should be split.
const CROWDED_SECTION = 8;

/**
 * Helps decide which tab a feed belongs to: what the chosen section already
 * holds, whether it is getting crowded, and the tab bar after the change.
 */
const renderSectionHint = () => {
  const hint = $('sectionHint');
  const preview = $('tabPreview');
  if (!state.config) {
    hint.replaceChildren();
    preview.replaceChildren();
    return;
  }
  const slug = $('section').value;
  const pending = slug === NEW_SECTION ? $('newSection').value : '';
  const labels = tabLabels(state.config, pending);
  preview.replaceChildren(
    document.createTextNode('Tabs after this change: '),
    ...labels.map((label) => el('span', { class: 'tab-pill', text: label }))
  );

  if (slug === NEW_SECTION) {
    hint.textContent = 'A new tab is added at the end. Use it when no existing tab covers this topic.';
    return;
  }
  const info = sectionInfo(state.config, slug);
  if (!info) {
    hint.replaceChildren();
    return;
  }
  if (info.hidden) {
    hint.textContent = 'This topic is hidden - its feeds do not appear on the site until you make it visible.';
    return;
  }
  const crowded = info.count >= CROWDED_SECTION;
  hint.replaceChildren(
    document.createTextNode(
      `This tab already has ${info.count} feeds${info.feeds.length ? `: ${info.feeds.join(', ')}` : ''}.`
    ),
    crowded ? el('strong', { text: ' Consider creating a new section instead.' }) : document.createTextNode('')
  );
};

/**
 * Shows the exact URL the engine will fetch for the current form, so a new
 * keyword can be checked against Google News before the pull request.
 */
const updateSearchPreview = () => {
  const box = $('searchPreview');
  const url = buildFeedUrl({
    url: $('url').value.trim(),
    keywords: $('keywords').value.split('\n').map((line) => line.trim()).filter(Boolean),
    exclude: splitList($('exclude').value),
  });
  if (!url) {
    box.replaceChildren();
    return;
  }
  box.replaceChildren(
    document.createTextNode('Fetched URL: '),
    el('a', { href: url, target: '_blank', rel: 'noopener', text: url })
  );
};

$('addFeedBtn').addEventListener('click', () => {
  setEditMode(null);
  $('editorCard').style.display = '';
  $('title').focus();
});
$('addTopicBtn').addEventListener('click', () => {
  setSectionMode(null);
  $('editorCard').style.display = '';
  $('sectionLabel').focus();
});
$('addBundleBtn').addEventListener('click', () => {
  setBundleMode(null);
  $('editorCard').style.display = '';
  $('bundleTitle').focus();
});
$('editBtn').addEventListener('click', () => {
  const selected = state.selected;
  if (!selected) return;
  if (selected.kind === 'section') {
    const section = (state.config?.categories ?? []).find((c) => c.slug === selected.id);
    if (!section) return;
    setSectionMode(section);
  } else if (selected.kind === 'bundle') {
    const bundle = (state.config?.bundles ?? []).find((b) => b.filename === selected.id);
    if (!bundle) return;
    setBundleMode(bundle);
  } else {
    const feed = (state.config?.feeds ?? []).find((f) => f.filename === selected.id);
    if (!feed) return;
    setEditMode(feed);
  }
  $('editorCard').style.display = '';
  $('editorCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
});
$('cancelEdit').addEventListener('click', () => setEditMode(null));
for (const id of ['keywords', 'url', 'exclude']) {
  $(id).addEventListener('input', updateSearchPreview);
}
