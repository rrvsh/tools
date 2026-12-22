// Work stays mounted. A surface is a view of a file, never a copy or a Pi client.
(() => {
  'use strict';
  const origins = new Set(document.currentScript.dataset.sites.split(' ').filter(Boolean));
  const mediaOrigins = new Set(document.currentScript.dataset.media.split(' '));
  const work = document.querySelector('main');
  const heading = document.querySelector('.picker-heading h1');
  const host = heading.firstChild.textContent.split('>')[0];
  const surfaces = new Map();
  for (const [url, label] of Object.entries(JSON.parse(document.currentScript.dataset.apps))) {
    surfaces.set(url, {url, label, name:url, host:new URL(url).hostname.split('.')[0],
      service:true, global:true, live:true});
  }
  const wide = matchMedia('(min-width: 72rem)');
  let selected = null, active = null, previousFocus, closeTimer, opener;
  let pending = null, width = 42, device, loaded = false, touched = false, failed = false;
  let writes = Promise.resolve();
  const panes = new Map(), seen = new Map();
  let deferredRequest;
  function rememberPane() {
    if (active?.side && !active.global && selected && active.owner === selected)
      panes.set(selected, {url:active.url, width});
  }
  function restorePane() {
    const pane = panes.get(selected);
    const site = pane && surfaces.get(pane.url);
    if (!wide.matches || !site || site.global || site.owner !== selected) return;
    site.side = true;
    resize(pane.width);
    activate(site, false, false);
  }
  const shell = document.createElement('div');
  shell.id = 'workspace';
  shell.setAttribute('hx-disable', '');
  shell.innerHTML = `<div id="surface-prompt"></div>
    <div id="surface-palette" role="group" aria-label="Surfaces" hidden></div>
    <div id="surface-divider" role="separator" aria-label="Site width" aria-orientation="vertical" tabindex="0" aria-valuemin="25" aria-valuemax="60" aria-valuenow="42"></div>
    <div id="surface-pages"></div>
    <div id="surface-error" role="status" hidden></div>
    <dialog id="surface-add" aria-label="Open a site"><form>
      <label>Site or media URL<input required type="url" placeholder="https://alpha.example.ts.net:8446/site/…"></label>
      <p role="alert"></p><button>Open</button> <button type="button">Cancel</button>
    </form></dialog>`;
  document.body.append(shell);
  const palette = shell.querySelector('#surface-palette');
  const pages = shell.querySelector('#surface-pages');
  const dialog = shell.querySelector('dialog');
  const urlInput = dialog.querySelector('input');

  function mediaKind(url) {
    if (!mediaOrigins.has(url.origin) || url.username || url.password || url.hash ||
        !/^\/files\/\d+-\d+\/[a-f0-9]{64}$/.test(url.pathname) ||
        !/^\?path=[^&]+$/.test(url.search)) return null;
    const path = url.searchParams.get('path');
    if (!path?.startsWith('/')) return null;
    if (/\.(png|jpe?g|webp|gif|avif)$/i.test(path)) return 'img';
    if (/\.(flac|mp3|m4a|wav|ogg|opus)$/i.test(path)) return 'audio';
    if (/\.(mp4|webm|mov)$/i.test(path)) return 'video';
    return null;
  }
  function accepts(href) {
    try {
      const url = new URL(href);
      return !!mediaKind(url) || origins.has(url.origin) && !url.username && !url.password && !url.search &&
        /^\/site\/site-(?:local-|file-)?\d+-\d+\/[a-f0-9]{64}\/[a-f0-9]+\/[^/]+$/i.test(url.pathname);
    } catch { return false; }
  }

  const divider = shell.querySelector('#surface-divider');
  const error = shell.querySelector('#surface-error');
  function resize(value) {
    width = Math.min(60, Math.max(25, Math.round(value)));
    document.body.style.setProperty('--site-width', width + 'vw');
    divider.setAttribute('aria-valuenow', width);
    divider.setAttribute('aria-valuetext', width + '%');
  }
  divider.onkeydown = event => {
    const next = {ArrowLeft:width+2, ArrowRight:width-2, Home:25, End:60}[event.key];
    if (next === undefined) return;
    event.preventDefault();
    resize(next);
    save();
  };
  divider.onpointerdown = event => {
    if (event.button === 0) divider.setPointerCapture(event.pointerId);
  };
  divider.onpointermove = event => {
    if (divider.hasPointerCapture(event.pointerId)) resize(100 - event.clientX * 100 / innerWidth);
  };
  divider.onlostpointercapture = () => save();
  divider.ondblclick = () => { resize(42); save(); };

  function randomId() {
    return [...crypto.getRandomValues(new Uint8Array(16))].map(b => b.toString(16).padStart(2,'0')).join('');
  }
  function registration(site) {
    return {label:site.label, owner:site.global ? null : site.owner};
  }
  function failure(conflict) {
    failed = true;
    error.hidden = false;
    error.textContent = conflict ? 'Workspace changed elsewhere. Refresh to reload.' : 'Workspace not saved. Refresh to retry.';
  }
  function save(edit) {
    touched = true;
    pending = null;
    if (!loaded || failed) return;
    rememberPane();
    const layout = {selected, panes:Object.fromEntries(panes), seen:Object.fromEntries(seen), active:active?.url || null, side:!!active?.side, width,
      paused:[...surfaces.values()].filter(site => !site.live).map(site => site.url)};
    const body = JSON.stringify({device, layout, edit});
    // Serialize actions so opening, pinning and closing cannot overtake one another.
    writes = writes.then(async () => {
      if (failed) return;
      const response = await fetch('/workspace', {method:'POST', headers:{'Content-Type':'application/json'},
        body, keepalive:true, signal:AbortSignal.timeout(8000)});
      if (!response.ok) failure(response.status === 409);
    }).catch(() => failure(false));
  }
  function conversation(row) {
    return row?.dataset.conversation ? 'pi:' + row.dataset.conversation :
      row?.dataset.id ? 'runtime:' + row.dataset.id : null;
  }
  function restore() {
    if (!pending || touched || document.querySelector('dialog[open]')) return;
    if (pending.selected && !selected) {
      const rows = [...document.querySelectorAll('nav [data-id]')].filter(row => conversation(row) === pending.selected);
      // Never resume a different chat by name or guess between duplicate runtimes.
      if (rows.length === 1 && !pending.opening && history.state?.id !== rows[0].dataset.id) {
        pending.opening = true;
        rows[0].click();
      }
      if (!pending.active || !surfaces.get(pending.active)?.global) return;
    }
    const site = surfaces.get(pending.active);
    if (site && (site.global || site.owner === selected) && active !== site) {
      site.side = pending.side;
      activate(site, false);
    }
    if (!pending.selected || selected) pending = null;
  }

  function hide() {
    clearTimeout(closeTimer);
    palette.hidden = true;
    opener?.setAttribute('aria-expanded', 'false');
  }
  function leave() {
    clearTimeout(closeTimer);
    closeTimer = setTimeout(() => {
      if (!palette.contains(document.activeElement)) hide();
    }, 180);
  }
  let group;
  function section(label) {
    group = document.createElement('section');
    group.className = 'scope';
    const title = document.createElement('h3');
    title.textContent = label;
    group.append(title);
    palette.append(group);
  }
  function command(label, run, current = false) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    if (current) button.setAttribute('aria-current', 'true');
    button.onclick = () => { hide(); run(); };
    group.append(button);
    return button;
  }
  function show(trigger, keyboard) {
    hide();
    opener = trigger;
    trigger.setAttribute('aria-expanded', 'true');
    const search = document.createElement('input');
    search.type = 'search';
    search.placeholder = 'e.g. music';
    search.setAttribute('aria-label', 'Filter surfaces and actions');
    search.autocomplete = 'off';
    const empty = document.createElement('p');
    empty.textContent = 'No matches';
    empty.hidden = true;
    empty.setAttribute('role','status');
    palette.replaceChildren(search, empty);
    section('Workspace');
    command('work', () => {
      if (active && !active.global) panes.delete(active.owner);
      activate(null);
    }, !active);
    for (const global of [true, false]) {
      if (!global) section('Conversation');
      for (const site of surfaces.values()) {
        if (site.global !== global || (!global && site.owner !== selected && site !== active)) continue;
        const label = `${site.label} · ${site.host}`;
        command(label, () => activate(site), site === active).title = site.name;
      }
    }
    section('Actions');
    command('open site or media…', () => {
      dialog.querySelector('p').textContent = '';
      urlInput.value = '';
      dialog.showModal();
      urlInput.focus();
    });
    if (active) {
      if (wide.matches) command(active.side ? 'full page' : 'open beside work', () => {
        active.side = !active.side;
        if (!active.side && !active.global) panes.delete(active.owner);
        layout();
        save();
        (active.side ? heading : shell).querySelector('.surface-trigger').focus({preventScroll:true});
      });
      if (!active.service) command(active.global ? 'keep in this conversation' : 'pin globally', () => {
        const before = registration(active);
        if (!active.global) panes.delete(active.owner);
        active.global = !active.global;
        active.owner = selected;
        save({url:active.url, before, after:registration(active)});
        show(trigger, true);
      }).disabled = active.global && !selected;
      const unavailable = active.status === 'unavailable' ? ' · asset unavailable' : '';
      if (!active.kind && !active.service) command(active.live ? 'pause live reload' + unavailable : 'resume live reload', () => {
        active.live = !active.live;
        watch(active);
        save();
      });
      command('reload', () => {
        if (active.kind) active.frame.querySelector('.media-error').hidden = true;
        const target = active.kind ? active.frame.querySelector(active.kind) : active.frame;
        target.src = target.src;
      });
      const external = document.createElement('a');
      external.href = active.url;
      external.target = '_blank';
      external.rel = 'noopener noreferrer';
      external.textContent = 'open separately ↗';
      external.onclick = hide;
      group.append(external);
      command('close surface', () => {
        const site = active;
        if (!site.global) panes.delete(site.owner);
        activate(null);
        site.port?.close();
        site.frame.remove();
        site.frame = null;
      });
      if (!active.service) command('forget surface and saved data…', () => {
        if (!window.confirm('Forget this surface and its saved data for every browser on this host? The original files will stay on disk.')) return;
        const site = active;
        if (!site.global) panes.delete(site.owner);
        activate(null, false);
        site.port?.close();
        site.frame.remove();
        surfaces.delete(site.url);
        save({url:site.url, before:registration(site), after:null});
      });
    }
    search.oninput = () => {
      const query = search.value.trim().toLowerCase();
      for (const item of palette.querySelectorAll('button,a'))
        item.hidden = !item.textContent.toLowerCase().includes(query);
      for (const section of palette.querySelectorAll('section'))
        section.hidden = !section.querySelector(':is(button,a):not([hidden])');
      empty.hidden = !!palette.querySelector('section:not([hidden])');
    };
    search.oninput();
    palette.hidden = false;
    palette.scrollTop = 0;
    if (keyboard) search.focus({preventScroll:true});
  }
  function prompt(container) {
    const trigger = document.createElement('button');
    trigger.className = 'surface-trigger';
    trigger.innerHTML = '&gt; <span class="cursor" aria-hidden="true">_</span>';
    trigger.prepend(host);
    trigger.setAttribute('aria-label', `${host} · surfaces`);
    trigger.setAttribute('aria-expanded', 'false');
    trigger.setAttribute('aria-controls', 'surface-palette');
    trigger.onpointerenter = e => { if (e.pointerType === 'mouse' && palette.hidden) show(trigger, false); };
    trigger.onpointerleave = leave;
    trigger.onclick = e => {
      if (e.pointerType === 'touch' && !palette.hidden) hide();
      else show(trigger, e.pointerType !== 'touch');
    };
    trigger.onkeydown = e => {
      if (e.key === 'ArrowDown' || e.key === 'Enter') {
        e.preventDefault();
        if (!e.repeat) show(trigger, true);
      }
    };
    container?.replaceChildren(trigger);
    return trigger;
  }
  prompt(heading);
  prompt(shell.querySelector('#surface-prompt'));
  palette.onpointerenter = () => clearTimeout(closeTimer);
  palette.onpointerleave = leave;
  palette.onkeydown = e => {
    if (e.isComposing) return;
    const items = [...palette.querySelectorAll(':is(a, button:enabled):not([hidden])')];
    if (e.key === 'Enter' && e.target.matches('input')) {
      e.preventDefault();
      if (!e.repeat && e.target.value.trim()) items[0]?.click();
      return;
    }
    if (e.key === 'Enter' && e.target.matches('button:enabled')) {
      e.preventDefault();
      if (!e.repeat) e.target.click();
      return;
    }
    items.unshift(palette.querySelector('input'));
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      items[(items.indexOf(e.target) + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length].focus();
    }
  };
  for (const type of ['focusin', 'pointerdown']) document.addEventListener(type, event => {
    if (!palette.hidden && !palette.contains(event.target) && !opener.contains(event.target)) hide();
  });
  document.addEventListener('keydown', e => {
    if (dialog.open || document.querySelector('dialog[open]')) return;
    if (e.key === 'Escape' && !palette.hidden) {
      e.preventDefault(); e.stopPropagation(); hide(); opener.focus();
    } else if (e.altKey && e.key === '`') {
      e.preventDefault();
      const trigger = [...document.querySelectorAll('.surface-trigger')].find(el =>
        el.getClientRects().length && getComputedStyle(el).visibility === 'visible');
      if (trigger && !palette.hidden) { hide(); opener.focus(); }
      else if (trigger) show(trigger, true);
    }
  }, true);
  function watch(site) {
    if (site.kind || site.service) return;
    site.frame.contentWindow?.postMessage({type:'pi-watch',active:site === active && site.live && !document.hidden}, '*');
  }
  // Never reparent the iframe: moving it between containers reloads its document.
  function layout() {
    const side = !!active?.side;
    work.inert = !!active && !(side && matchMedia(wide.media).matches);
    document.body.classList.toggle('surface-open', !!active);
    document.body.classList.toggle('surface-side', side);
  }
  wide.addEventListener('change', () => {
    hide();
    if (!active && wide.matches) restorePane();
    layout();
  });
  function activate(site, remember = true, focusPrompt = true) {
    hide();
    if (active) {
      const old = active;
      active = null;
      old.frame.hidden = true;
      // A hidden viewer should not keep playing without visible controls.
      if (old.kind) old.frame.querySelector('video,audio')?.pause();
      watch(old);
    }
    active = site;
    if (site?.kind && !site.frame) {
      const frame = document.createElement('section');
      site.frame = frame;
      frame.className = 'media-view';
      frame.setAttribute('aria-label', site.label);
      const media = document.createElement(site.kind);
      const error = document.createElement('p');
      error.className = 'media-error';
      error.setAttribute('role', 'alert');
      error.hidden = true;
      error.textContent = 'Cannot load this file. Check the host, file and browser format support.';
      media.onerror = () => { error.hidden = false; };
      media.onload = media.onloadedmetadata = () => { error.hidden = true; };
      if (site.kind === 'img') {
        media.alt = site.label;
        const zoom = document.createElement('button');
        zoom.className = 'media-zoom';
        zoom.setAttribute('aria-label','Show image at original size');
        zoom.setAttribute('aria-pressed','false');
        zoom.onclick = () => {
          const original = frame.classList.toggle('original');
          zoom.setAttribute('aria-pressed', String(original));
          zoom.setAttribute('aria-label', original ? 'Fit image to window' : 'Show image at original size');
        };
        zoom.append(media);
        frame.append(zoom);
      } else {
        media.controls = true;
        media.playsInline = true;
        media.preload = 'metadata';
        media.setAttribute('aria-label', site.label);
        if (site.kind === 'audio') {
          const title = document.createElement('p');
          title.textContent = site.label;
          frame.append(title);
        }
        frame.append(media);
      }
      frame.append(error);
      pages.append(frame);
      media.src = site.url;
    } else if (site && !site.frame) {
      // Registration is inert: don't load every pinned website at startup.
      const frame = document.createElement('iframe');
      site.frame = frame;
      frame.title = site.label;
      frame.sandbox = site.service ? 'allow-scripts' : 'allow-scripts allow-downloads';
      frame.referrerPolicy = 'no-referrer';
      const url = new URL(site.url);
      if (!site.service) {
        site.token = randomId();
        url.searchParams.set('workspace',site.token);
      }
      frame.src = url.href;
      frame.onload = () => { if (site.frame === frame) watch(site); };
      pages.append(frame);
    }
    layout();
    if (remember) save();
    if (site) {
      site.frame.hidden = false;
      watch(site);
      if (focusPrompt) (site.side && wide.matches ? heading : shell).querySelector('.surface-trigger').focus({preventScroll:true});
    } else {
      const focus = previousFocus?.isConnected ? previousFocus :
        [...document.querySelectorAll('.surface-trigger')].find(el => el.getClientRects().length && getComputedStyle(el).visibility === 'visible');
      if (focusPrompt) focus?.focus({preventScroll:true});
    }
  }
  function register(href, label, owner) {
    const url = new URL(href);
    const kind = mediaKind(url);
    let name = (kind ? url.searchParams.get('path') : url.pathname).split('/').pop();
    if (!kind) try { name = decodeURIComponent(name); } catch { /* use escaped name */ }
    const site = {kind, url:url.href, host:url.hostname.split('.')[0], label:[...(label || name)].slice(0, 200).join(''),
      name, owner, global:!owner, live:true, status:'loading'};
    surfaces.set(site.url, site);
    return site;
  }
  function openSite(href, label) {
    const key = new URL(href).href;
    const existing = surfaces.get(key);
    const before = existing ? registration(existing) : null;
    const site = existing || register(key, label, selected);
    // A link clicked in a split conversation replaces the right pane, not Work.
    if (active?.side && wide.matches) site.side = true;
    if (!site.global) {
      if (site.owner !== selected) panes.delete(site.owner);
      site.owner = selected;
      site.global = !selected;
    }
    activate(site, false);
    save(!before || before.owner !== site.owner ? {url:key, before, after:registration(site)} : undefined);
  }
  document.addEventListener('click', e => {
    const link = e.target.closest('#chat a[data-surface]');
    if (!link || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || !accepts(link.href)) return;
    e.preventDefault();
    previousFocus = link;
    const player = link.closest('.attachment')?.querySelector('audio,video');
    player?.pause();
    openSite(link.href, link.dataset.surface || link.textContent.trim());
    if (player && player.currentTime) {
      const viewer = active.frame.querySelector('audio,video');
      if (viewer) viewer.currentTime = player.currentTime;
    }
  });
  dialog.querySelector('[type=button]').onclick = () => dialog.close();
  dialog.querySelector('form').onsubmit = event => {
    event.preventDefault();
    if (!accepts(urlInput.value)) {
      dialog.querySelector('p').textContent = 'Use a signed URL from a configured peer (zmx-pickerd site PATH or link PATH).';
      return;
    }
    dialog.close();
    openSite(urlInput.value);
  };
  // Opaque child origins all look alike. Bind the transferred port to a single
  // mounted frame and a fresh nonce, and choose the URL here, never in the child.
  window.addEventListener('message', event => {
    if (event.origin !== 'null' || event.data?.type !== 'pi-state' || event.ports.length !== 1) return;
    const site = [...surfaces.values()].find(s => !s.service && !s.kind && s.frame && event.source === s.frame.contentWindow);
    if (!site || site.token !== event.data.token || !loaded || failed) return;
    const [port] = event.ports;
    site.port?.close();
    site.port = port;
    const frame = site.frame;
    let busy = false;
    port.onmessage = async ({data}) => {
      if (busy || site.port !== port || site.frame !== frame) return;
      const {value,revision} = data || {};
      if ((value !== undefined && (typeof value !== 'string' || value.length > 32768)) ||
          (revision != null && (typeof revision !== 'string' || !/^[0-9a-f]{64}$/.test(revision)))) {
        port.postMessage({error:'Invalid state'});
        return;
      }
      busy = true;
      try {
        // A new frame can start its first read before its registration is durable.
        await writes;
        if (failed || site.frame !== frame || site.port !== port) throw Error();
        const response = await fetch('/workspace', {method:'POST', headers:{'Content-Type':'application/json'},
          body:JSON.stringify({device,app:{url:site.url,value,revision}}), signal:AbortSignal.timeout(8000)});
        if (response.status === 409) port.postMessage({error:'State changed elsewhere. Reload before saving.'});
        else if (response.ok) port.postMessage(await response.json());
        else throw Error();
      } catch { port.postMessage({error:'Storage unavailable'}); }
      finally { busy = false; }
    };
  });

  // Lifecycle hints cannot ask Pi to execute commands or navigate.
  window.addEventListener('message', event => {
    if (!active || active.service || active.kind || event.source !== active.frame.contentWindow || event.origin !== 'null' || event.data?.type !== 'pi-site') return;
    if (event.data.state === 'ready') watch(active);
    if (['live','updating','unavailable'].includes(event.data.state)) active.status = event.data.state;
  });
  document.addEventListener('visibilitychange', () => {
    // A background tab may have crossed the split breakpoint while suspended.
    layout();
    if (active) watch(active);
  });
  function request(command) {
    if (!selected || selected !== 'pi:' + command.session || typeof command.id !== 'string' ||
        seen.get(selected) === command.id || failed) return;
    if (!loaded) { deferredRequest = command; return; }
    const url = typeof command.url === 'string' && command.url.startsWith('/files/')
      ? location.origin + command.url : command.url;
    if (url !== undefined && (typeof url !== 'string' || !accepts(url))) return;
    // Remember an instruction even when the user has priority. Repeated watch
    // snapshots must not undo a manual close, move or pin.
    if (url && !surfaces.has(url) && [...surfaces.values()].filter(site => !site.service).length >= 128) return;
    seen.delete(selected);
    seen.set(selected, command.id);
    if (seen.size > 128) seen.delete(seen.keys().next().value);
    if (url === undefined) {
      panes.delete(selected);
      if (active?.owner === selected && !active.global) activate(null, false, false);
      save();
      return;
    }
    const existing = surfaces.get(url);
    if (existing && (existing.global || existing.owner !== selected)) { save(); return; }
    const site = existing || register(url, command.label, selected);
    site.side = true;
    panes.set(selected, {url, width});
    // Keep a global surface in front. On phones avoid replacing the chat
    // while the user is typing; the conversation palette still lists the site.
    if (!active?.global && wide.matches) activate(site, false, false);
    save(existing ? undefined : {url, before:null, after:registration(site)});
  }
  window.piWorkspace = {accepts, restore, request, select(id) {
    rememberPane();
    deferredRequest = undefined;
    // Reuse the chat header on narrow screens instead of adding a second bar.
    const label = document.querySelector('#chat .chat-host');
    if (id && label && !document.querySelector('#chat .surface-trigger')) {
      label.closest('h2').before(prompt());
      if (label.textContent === host + ' / ') label.hidden = true;
    }
    const row = [...document.querySelectorAll('nav [data-id]')].find(el => el.dataset.id === id);
    selected = id ? conversation(row) || 'runtime:' + id : null;
    previousFocus = null;
    hide();
    if (pending && pending.selected === selected) { restore(); return; }
    if (active && !(active.global && active.side && wide.matches && id)) activate(null, false);
    if (!active && selected) restorePane();
    if (loaded) save();
  }};

  (async () => {
    // Only an opaque layout selector is browser-local, never file grants or settings.
    device = localStorage.getItem('pi.workspace.device');
    if (!/^[0-9a-f]{32}$/.test(device || '')) {
      device = randomId();
      localStorage.setItem('pi.workspace.device', device);
    }
    const response = await fetch('/workspace', {method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({device}), signal:AbortSignal.timeout(8000)});
    if (!response.ok) throw Error();
    const snapshot = await response.json();
    for (const [url, record] of Object.entries(snapshot.sites)) {
      if (!accepts(url) || surfaces.has(url)) continue;
      const site = register(url, record.label, record.owner);
      site.live = !snapshot.layout?.paused.includes(url);
    }
    for (const [owner, pane] of Object.entries(snapshot.layout?.panes || {}))
      if (surfaces.get(pane.url)?.owner === owner) panes.set(owner, pane);
    for (const [owner, id] of Object.entries(snapshot.layout?.seen || {})) seen.set(owner, id);
    loaded = true;
    if (touched) { failure(true); return; }
    pending = snapshot.layout;
    if (pending) {
      resize(pending.width);
      if (selected && selected !== pending.selected) {
        pending = null;
        restorePane();
      } else restore();
    }
    if (deferredRequest) request(deferredRequest);
  })().catch(() => failure(false));
})();
