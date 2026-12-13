// Index page only: topic tabs, sub-topic filter, collapsible sections and
// the manage drawer. Everything is wired from the DOM, so the same file
// works for any generated index.

// ---------------------------------------------------------------------------
// Tabs, sub-topic filter and collapsible sections
// ---------------------------------------------------------------------------
(() => {
  const tabs = [...document.querySelectorAll('.tabs a')];
  const sections = [...document.querySelectorAll('.category')];

  const show = (name) => {
    for (const tab of tabs) {
      const active = tab.getAttribute('data-tab') === name;
      tab.classList.toggle('active', active);
      if (active) tab.setAttribute('aria-current', 'true');
      else tab.removeAttribute('aria-current');
    }
    for (const section of sections) {
      const visible = name === 'all' || section.getAttribute('data-cat') === name;
      section.style.display = visible ? '' : 'none';
    }
    // Restore the remembered state first, so an auto-opened section does not
    // leak into the All view, then open the section this tab points at.
    for (const section of sections) {
      const key = section.getAttribute('data-cat');
      setOpen(section, key in savedSections ? savedSections[key] : false, false);
    }
    if (name !== 'all') {
      const target = sections.find((section) => section.getAttribute('data-cat') === name);
      if (target) setOpen(target, true, false);
    }
    syncToggleAll();
  };

  for (const tab of tabs) {
    tab.addEventListener('click', (event) => {
      event.preventDefault();
      const name = tab.getAttribute('data-tab');
      show(name);
      try { history.replaceState(null, '', `#${name}`); } catch { /* older browsers */ }
    });
  }

  // Sub-topic drill-down: chips on wide screens, one select on narrow ones.
  const filterSection = (section, subnav, feed) => {
    for (const chip of subnav.querySelectorAll('.chip')) {
      chip.classList.toggle('active', (chip.getAttribute('data-feed') || '') === feed);
    }
    const select = subnav.querySelector('select');
    if (select && select.value !== feed) select.value = feed;
    for (const card of section.querySelectorAll('.feed')) {
      card.hidden = feed !== '' && card.getAttribute('data-feed') !== feed;
    }
  };
  for (const subnav of document.querySelectorAll('.subnav')) {
    const section = subnav.closest('.category');
    for (const chip of subnav.querySelectorAll('.chip')) {
      chip.addEventListener('click', () => filterSection(section, subnav, chip.getAttribute('data-feed') || ''));
    }
    const select = subnav.querySelector('select');
    if (select) select.addEventListener('change', () => filterSection(section, subnav, select.value));
  }

  // Compact feed sub-sections: show a few headlines, expand the rest.
  for (const more of document.querySelectorAll('.feed-more')) {
    more.addEventListener('click', () => {
      const feed = more.closest('.feed');
      const open = more.getAttribute('aria-expanded') !== 'true';
      for (const row of feed.querySelectorAll('.feed-extra')) row.hidden = !open;
      more.setAttribute('aria-expanded', open ? 'true' : 'false');
      more.textContent = open ? 'Show less' : `Show ${more.getAttribute('data-more')} more`;
    });
  }

  // Collapsible section boxes: collapsed by default, state remembered.
  const SECTION_KEY = 'pnSections';
  let savedSections = {};
  try { savedSections = JSON.parse(localStorage.getItem(SECTION_KEY) || '{}') || {}; } catch { savedSections = {}; }

  const setOpen = (section, open, remember) => {
    const body = section.querySelector('.cat-body');
    const toggle = section.querySelector('.cat-toggle');
    if (!body || !toggle) return;
    body.hidden = !open;
    toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (remember) {
      savedSections[section.getAttribute('data-cat')] = open;
      try { localStorage.setItem(SECTION_KEY, JSON.stringify(savedSections)); } catch { /* private mode */ }
    }
  };

  const syncToggleAll = () => {
    const anyOpen = sections.some(
      (section) => section.querySelector('.cat-toggle')?.getAttribute('aria-expanded') === 'true'
    );
    document.getElementById('toggleAll').textContent = anyOpen ? 'Collapse all' : 'Expand all';
  };

  sections.forEach((section) => {
    const key = section.getAttribute('data-cat');
    setOpen(section, key in savedSections ? savedSections[key] : false, false);
  });
  syncToggleAll();

  for (const toggle of document.querySelectorAll('.cat-toggle')) {
    toggle.addEventListener('click', () => {
      const section = toggle.closest('.category');
      setOpen(section, toggle.getAttribute('aria-expanded') !== 'true', true);
      syncToggleAll();
    });
  }
  document.getElementById('toggleAll').addEventListener('click', () => {
    const anyOpen = sections.some(
      (section) => section.querySelector('.cat-toggle')?.getAttribute('aria-expanded') === 'true'
    );
    sections.forEach((section) => setOpen(section, !anyOpen, true));
    syncToggleAll();
  });

  // Drawer tree: jump to a topic, or to one feed and filter to it.
  const closeDrawer = () => document.getElementById('drawerClose').click();
  for (const button of document.querySelectorAll('[data-goto-topic]')) {
    button.addEventListener('click', () => {
      const slug = button.getAttribute('data-goto-topic');
      show(slug);
      const section = sections.find((s) => s.getAttribute('data-cat') === slug);
      if (section) setOpen(section, true, false);
      closeDrawer();
      if (section) section.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  }
  for (const button of document.querySelectorAll('[data-goto-feed]')) {
    button.addEventListener('click', () => {
      const filename = button.getAttribute('data-goto-feed');
      const card = [...document.querySelectorAll('.feed')].find(
        (c) => c.getAttribute('data-feed') === filename
      );
      const section = card ? card.closest('.category') : null;
      if (section) {
        show(section.getAttribute('data-cat'));
        setOpen(section, true, false);
        const chip = [...section.querySelectorAll('.subnav .chip')].find(
          (c) => c.getAttribute('data-feed') === filename
        );
        if (chip) chip.click();
      }
      closeDrawer();
      if (card) card.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  }

  const raw = (location.hash || '#all').slice(1);
  const initial = raw.startsWith('cat-') ? raw.slice(4) : raw;
  const known = tabs.some((tab) => tab.getAttribute('data-tab') === initial);
  show(known ? initial : 'all');
})();

// ---------------------------------------------------------------------------
// Per-feed subscribe
// ---------------------------------------------------------------------------
(() => {
  const copy = async (text) => {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Older browsers / no clipboard permission: fall back to a selection.
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.append(area);
      area.select();
      let ok;
      try { ok = document.execCommand('copy'); } catch { ok = false; }
      area.remove();
      return ok;
    }
  };
  for (const button of document.querySelectorAll('.feed-sub')) {
    button.addEventListener('click', async () => {
      const ok = await copy(button.getAttribute('data-url') || '');
      button.textContent = ok ? 'Copied' : 'Copy failed';
      setTimeout(() => { button.textContent = 'RSS'; }, 1500);
    });
  }
})();

// ---------------------------------------------------------------------------
// Manage drawer
// ---------------------------------------------------------------------------
(() => {
  const panel = document.getElementById('sidePanel');
  const backdrop = document.getElementById('drawerBackdrop');
  const button = document.getElementById('menuBtn');
  const close = document.getElementById('drawerClose');
  const slot = document.getElementById('manageSlot');
  const page = document.getElementById('top');
  let loaded = false;

  const open = () => {
    if (!loaded) {
      const frame = document.createElement('iframe');
      frame.src = 'manage.html?embed=1';
      frame.title = 'Manage feeds';
      slot.append(frame);
      loaded = true;
    }
    panel.classList.add('open');
    panel.setAttribute('aria-hidden', 'false');
    backdrop.hidden = false;
    button.setAttribute('aria-expanded', 'true');
    page.inert = true;
    // Fallback for browsers without inert support.
    page.setAttribute('aria-hidden', 'true');
    document.body.style.overflow = 'hidden';
    close.focus();
  };

  const shut = () => {
    if (!panel.classList.contains('open')) return;
    panel.classList.remove('open');
    panel.setAttribute('aria-hidden', 'true');
    backdrop.hidden = true;
    button.setAttribute('aria-expanded', 'false');
    page.inert = false;
    page.removeAttribute('aria-hidden');
    document.body.style.overflow = '';
    button.focus();
  };

  button.addEventListener('click', open);
  close.addEventListener('click', shut);
  backdrop.addEventListener('click', shut);
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') shut();
  });
  // Escape pressed inside the embedded manage page arrives as a message.
  window.addEventListener('message', (event) => {
    if (event.origin !== location.origin) return;
    if (event.data && event.data.type === 'pn-close-drawer') shut();
  });

  // Touch: a left swipe on the drawer chrome closes it. Touches inside the
  // embedded manage page belong to that document, so they are not affected.
  let touchStart = null;
  panel.addEventListener('touchstart', (event) => {
    const touch = event.changedTouches[0];
    touchStart = { x: touch.clientX, y: touch.clientY };
  }, { passive: true });
  panel.addEventListener('touchend', (event) => {
    if (!touchStart) return;
    const touch = event.changedTouches[0];
    const dx = touch.clientX - touchStart.x;
    const dy = touch.clientY - touchStart.y;
    touchStart = null;
    if (dx < -60 && Math.abs(dy) < 40) shut();
  }, { passive: true });
})();
