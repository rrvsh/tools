// Runs only inside an opaque-origin preview. The parent never grants this frame
// access to Pi actions, cookies, storage, or arbitrary filesystem paths.
(() => {
  if (parent === window) return;
  const entry = new URL(location.href);
  const root = entry.pathname.split('/').slice(0, 5).join('/') + '/';
  // The port belongs to this document, not to the iframe's next navigation.
  // A caller must load before saving so a stale tab cannot overwrite newer data.
  const token = entry.searchParams.get('workspace');
  if (/^[a-f0-9]{32}$/.test(token)) {
    let channel, revision, loaded = false, busy = false;
    async function request(value) {
      if (busy) throw Error('State operation in progress');
      if (!channel) {
        const {port1, port2} = new MessageChannel();
        channel = port1;
        parent.postMessage({type:'pi-state', token}, '*', [port2]);
      }
      busy = true;
      try {
        const response = await new Promise((resolve, reject) => {
          const timeout = setTimeout(() => reject(Error('Storage unavailable')), 10000);
          channel.onmessage = event => { clearTimeout(timeout); resolve(event.data); };
          channel.postMessage({revision, value});
        });
        if (response.error) throw Error(response.error);
        revision = response.revision;
        loaded = true;
        return response.value == null ? null : JSON.parse(response.value);
      } catch (error) {
        channel.close();
        channel = null;
        loaded = false;
        throw error;
      } finally { busy = false; }
    }
    window.piState = Object.freeze({
      load: () => request(),
      async save(data) {
        if (!loaded) throw Error('Load state before saving');
        const value = JSON.stringify(data);
        if (value === undefined || new TextEncoder().encode(value).length > 32768)
          throw Error('Expected up to 32 KiB of JSON');
        await request(value);
      }
    });
  }
  const versions = new Map();
  let running = false, timer, generation = 0, ready = false;
  function report(state) { parent.postMessage({type: 'pi-site', state}, '*'); }

  function assets() {
    // Include nested imports and dynamically fetched data, but never follow an
    // arbitrary URL or continuously growing resource list supplied by the page.
    const files = new Map([[entry.href, null]]);
    function add(href, sheet) {
      if (!href || files.size >= 64) return;
      const url = new URL(href, entry);
      if (url.origin !== entry.origin || !url.pathname.startsWith(root)) return;
      url.hash = '';
      url.searchParams.delete('__pi_style');
      if (!files.has(url.href)) files.set(url.href, sheet);
    }
    for (const link of document.querySelectorAll('link[rel~=stylesheet]')) add(link.href, link);
    for (const el of document.querySelectorAll('script[src],img[src],source[src]')) add(el.src);
    for (const resource of performance.getEntriesByType('resource')) {
      if (resource.initiatorType !== 'fetch' || !versions.has(resource.name)) add(resource.name);
    }
    return files;
  }

  async function poll(epoch) {
    if (epoch !== generation) return;
    const files = assets();
    let failed = false, reload = false;
    const changes = [];
    const pending = [...files];
    async function worker() {
      while (pending.length && epoch === generation) {
        const [url, sheet] = pending.shift();
        try {
          const response = await fetch(url, {method: 'HEAD', cache: 'no-store', credentials: 'omit',
            redirect: 'error', signal: AbortSignal.timeout(5000)});
          if (epoch !== generation) return;
          const tag = response.headers.get('etag');
          if (!response.ok || !tag) { failed = true; continue; }
          if (versions.has(url) && versions.get(url) !== tag) {
            if (sheet) changes.push(sheet); else reload = true;
          }
          versions.set(url, tag);
        } catch { failed = true; }
      }
    }
    await Promise.all(Array.from({length: 4}, worker));
    if (epoch !== generation) return;
    // Wait for a quiet interval so one editor save batch causes one reload.
    if (reload) {
      report('updating');
      timer = setTimeout(() => { if (epoch === generation) location.reload(); }, 400);
      return;
    }
    for (const sheet of changes) {
      // Firefox can reuse a parsed stylesheet within a document despite no-store.
      const next = sheet.cloneNode();
      const url = new URL(sheet.href);
      url.searchParams.set('__pi_style', String(Date.now()));
      next.href = url.href;
      next.onload = () => sheet.remove();
      next.onerror = () => { next.remove(); report('unavailable'); };
      sheet.after(next);
    }
    report(failed ? 'unavailable' : 'live');
    timer = setTimeout(() => poll(epoch), 1800);
  }
  window.addEventListener('message', event => {
    if (event.source !== parent || event.data?.type !== 'pi-watch') return;
    const active = event.data.active === true;
    if (active === running && ready) return;
    ready = true;
    running = active;
    clearTimeout(timer);
    generation++;
    if (running) poll(generation);
  });
  report('ready');
})();
