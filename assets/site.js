// Shared by the index and archive pages: the build time is written as UTC,
// so convert every <time class="updated-time"> to the reader's timezone.
// The page is static, so this has to happen in the browser.
(() => {
  const format = new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  });
  for (const el of document.querySelectorAll('time.updated-time')) {
    const when = new Date(el.getAttribute('datetime'));
    if (Number.isNaN(when.getTime())) continue;
    el.textContent = format.format(when);
    el.title = when.toUTCString();
  }
})();
