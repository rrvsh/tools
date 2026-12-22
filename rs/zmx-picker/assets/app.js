"use strict";
const $ = selector => document.querySelector(selector);
const nav = $("nav");
const picker = $("#new-session"), sessionName = $("#new-name");
let source, current, reader, busy = true, count, lastSidebar;
let creation, creationError, heartbeat, lastEvent = 0;
let renderFrame, pendingFrame;
if (window.isSecureContext && "serviceWorker" in navigator)
  navigator.serviceWorker.register("/sw.js").catch(() => console.warn("Offline launch unavailable"));
let keyboardOpen = false, connected = false, supportsQueue = false;
let restore = history.state?.id;
const drafts = new Map();
// Editing the next message must not replace an outstanding delivery or its retry key.
const deliveries = new Map();
let retryTimer, retryDelay = 500;

const pageTitle = document.title;
let lastPreview;

function arrangeSidebar() {
  const prefs = window.piSettings.values;
  for (const heading of nav.querySelectorAll("h2")) {
    const rows = [];
    for (let row = heading.nextElementSibling; row?.matches("[data-id]"); row = row.nextElementSibling) {
      row.dataset.original ??= String(rows.length);
      rows.push(row);
    }
    heading.hidden = heading.querySelector(".unavailable") ? prefs.showUnavailable === false :
      !rows.length && prefs.showEmpty === false;
    const working = row => row.dataset.state === "working" || row.dataset.compacting === "true";
    rows.sort((a, b) => {
      if (prefs.sessionOrder === "alphabetical") return a.querySelector(".session-title").textContent.localeCompare(b.querySelector(".session-title").textContent);
      if (prefs.sessionOrder === "working-first" && working(a) !== working(b))
        return working(a) ? -1 : 1;
      return a.dataset.original - b.dataset.original;
    });
    let previous = heading;
    for (const row of rows) {
      if (previous.nextElementSibling !== row) previous.after(row);
      previous = row;
    }
  }
}

function applyPreferences() {
  const p = window.piSettings.values;
  const root = document.documentElement;
  for (const key of ["font","accent","blink","wrapCode","wrapTables","showMarkers","showQueue","tools"])
    root.dataset[key] = p[key];
  for (const [key, unit] of Object.entries({
    sidebarWidth:"ch", measure:"ch", editorHeight:"dvh", mediaHeight:"dvh", userEdge:"px",
    messageGap:"px", tabSize:"", textScale:"%"
  })) root.style.setProperty("--" + key, p[key] + unit);
  root.style.setProperty("--lineHeight", String(p.lineHeight / 100));
  if (!p.rememberPosition) positions.clear();
  if (!p.finishNotice) document.title = pageTitle;
  arrangeSidebar();
  highlight();
  if (!reader) return;
  if (lastPreview) renderPreview(reader.live, lastPreview);
  controls();
  sizeEditor();
  setStatus($("#status").dataset.state);
  if (reader.ready) reader.layout();
}
window.addEventListener("pi-settings", applyPreferences);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) document.title = pageTitle;
});

function highlight() {
  const rows = nav.querySelectorAll("button[data-id]");
  for (const row of rows) row.ariaCurrent = String(row.dataset.id === current);
  for (const button of nav.querySelectorAll("[data-host]")) {
    button.disabled = !!creation;
    button.setAttribute("aria-busy", String(creation?.host === button.dataset.host));
  }
  const canStart = nav.querySelector("h2:not([hidden]) [data-host]");
  const notice = creation ? "Starting Pi on " + creation.host + "…" :
    creationError || (rows.length ? "" : nav.querySelector("h2:not([hidden]) [data-discovery-incomplete]")
      ? "Discovery incomplete." : canStart ? "Choose a host to start Pi." : "No visible hosts. Check Settings.");
  if ($("#picker-notice").textContent !== notice) $("#picker-notice").textContent = notice;
}

function setStatus(state) {
  const status = $("#status");
  $("#retry").hidden = !["offline","reconnecting"].includes(state);
  status.dataset.state = state;
  const row = nav.querySelector('[aria-current="true"]')?.dataset;
  const parts = [];
  if (state === "offline") parts.push("Offline");
  else if (state === "reconnecting") parts.push("Reconnecting…");
  else if (state === "connecting") parts.push("Connecting…");
  else {
    if (row?.compacting === "true") parts.push("Compacting");
    else if (state === "working") parts.push("Working…");
    if (window.piSettings.values.showActivity !== false && +row?.jobs) parts.push(row.jobs + (row.jobs === "1" ? " job" : " jobs"));
    if (window.piSettings.values.showActivity !== false && +row?.agents) parts.push(row.agents + (row.agents === "1" ? " subagent" : " subagents"));
  }
  const text = parts.join(" · ");
  if (status.textContent !== text) status.textContent = text;
}

// Firefox versions without field-sizing need an explicit height after edits and draft restoration.
function sizeEditor() {
  if (CSS.supports("field-sizing", "content")) return;
  const box = $("#message");
  if (!box) return;
  box.style.height = "auto";
  box.style.height = box.scrollHeight + "px";
}
window.addEventListener("resize", sizeEditor);

// Resolve only explicit Markdown nodes, while the template is still inert.
function prepareFiles(content, stream) {
  const meta = content.querySelector("template[data-files]");
  const files = stream?.preview_files || JSON.parse(meta?.dataset.files || "null") || {};
  const origin = stream?.preview_origin || meta?.dataset.origin || "";
  meta?.remove();
  for (const article of content.querySelectorAll(".markdown")) {
    const used = new Set();
    for (const heading of article.querySelectorAll("h1,h2,h3,h4,h5,h6")) {
      const base = heading.textContent.trim().toLowerCase().replace(/[^\p{L}\p{N}_\s-]/gu, "").replace(/\s+/g, "-");
      let slug = base;
      for (let n = 1; used.has(slug); n++) slug = base + "-" + n;
      used.add(slug);
      heading.dataset.slug = slug;
      heading.tabIndex = -1;
    }
  }
  for (const node of content.querySelectorAll(".markdown a, .markdown img")) {
    const embed = node.tagName === "IMG";
    const src = node.getAttribute(embed ? "src" : "href") || "";
    if (/^https?:\/\//i.test(src)) {
      if (!embed) {
        if (window.piWorkspace?.accepts(src)) node.dataset.surface = "";
        node.target = "_blank";
        node.rel = "noopener noreferrer";
        continue;
      }
      const link = document.createElement("a");
      link.href = src;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = node.alt || "Open external image";
      if (node.closest("a")) node.replaceWith(link.textContent);
      else if (/^https:\/\//i.test(src)) {
        const load = document.createElement("button");
        load.type = "button";
        load.dataset.remoteImage = src;
        load.textContent = "Load external image";
        node.replaceWith(load, " ", link);
      } else node.replaceWith(link);
      continue;
    }
    let path;
    try { path = decodeURIComponent(src); } catch { path = ""; }
    if (!embed && /^mailto:/i.test(src)) continue;
    if (!embed && path.startsWith("#") && path.length > 1) {
      const slug = path.slice(1).toLowerCase();
      if (Array.from(node.closest(".markdown").querySelectorAll("[data-slug]")).some(h => h.dataset.slug === slug)) {
        node.dataset.fragment = slug;
        continue;
      }
    }
    const file = files[path];
    if (!file || !/^\/files\/\d+-\d+\/[a-f0-9]{64}\?path=/.test(file.url)) {
      // Older peers only sign completed history. Keep the label inert until then.
      const suffix = stream && path.startsWith("/") ? "" : " (unavailable)";
      if (embed) node.replaceWith((node.alt || "Image") + suffix);
      else {
        node.removeAttribute("href");
        node.setAttribute("aria-disabled", "true");
        node.append(suffix);
      }
      continue;
    }
    const url = origin + file.url;
    const surface = window.piWorkspace?.accepts(file.preview);
    if (surface || /^https:\/\/[a-z0-9.-]+:8446\/site\//i.test(file.preview || "")) {
      const preview = document.createElement("a");
      preview.href = file.preview;
      if (surface) preview.dataset.surface = "";
      preview.target = "_blank";
      preview.rel = "noopener noreferrer";
      preview.textContent = (embed ? node.alt : node.textContent) || file.name;
      const download = document.createElement("a");
      download.href = url + "&download";
      download.textContent = "Download";
      download.setAttribute("aria-label", "Download " + file.name);
      (node.parentElement.closest("a") || node).replaceWith(preview, " · ", download);
      continue;
    }
    if (!embed) {
      node.href = url + "&download";
      node.title = file.name;
      continue;
    }
    const type = file.type.split("/")[0];
    const label = node.alt || file.name;
    const linked = node.closest("a");
    if (linked) {
      if (type === "image") {
        node.loading = "lazy";
        node.src = url;
      } else node.replaceWith(label);
      continue;
    }
    const card = document.createElement("span");
    card.className = "attachment";
    if (type === "image") {
      const full = document.createElement("a");
      full.href = url;
      if (window.piWorkspace?.accepts(full.href)) full.dataset.surface = label;
      full.target = "_blank";
      full.rel = "noopener";
      const image = document.createElement("img");
      image.alt = label;
      image.loading = "lazy";
      image.src = url;
      full.append(image);
      card.append(full);
    } else if (type === "audio" || type === "video") {
      const player = document.createElement(type);
      player.controls = true;
      player.preload = "metadata";
      player.setAttribute("aria-label", label);
      player.src = url;
      card.append(player);
      if (window.piWorkspace?.accepts(player.src)) {
        const open = document.createElement("a");
        open.href = url;
        open.dataset.surface = label;
        open.textContent = "Open " + type;
        card.append(open, " · ");
      }
    }
    const download = document.createElement("a");
    download.href = url + "&download";
    download.textContent = "Download " + file.name;
    const size = file.size < 1024 ? file.size + " B" : file.size < 1048576
      ? Math.ceil(file.size / 1024) + " KiB" : (file.size / 1048576).toFixed(1) + " MiB";
    card.append(download, " · " + size);
    node.replaceWith(card);
  }
}

function prepareMarkdown(content) {
  for (const table of content.querySelectorAll(".markdown table")) {
    const wrap = document.createElement("div");
    wrap.className = "table-scroll";
    wrap.tabIndex = 0;
    wrap.setAttribute("role", "region");
    wrap.setAttribute("aria-label", "Scrollable table");
    table.replaceWith(wrap);
    wrap.append(table);
  }
  for (const pre of content.querySelectorAll(".markdown pre")) {
    const bar = document.createElement("div");
    bar.className = "code-bar";
    const copy = document.createElement("button");
    copy.type = "button";
    copy.textContent = "Copy";
    bar.append(pre.firstElementChild?.className.replace(/^language-/, "") || "Code", copy);
    pre.before(bar);
  }
}

function activitySummary(group, running) {
  const items = Array.from(group.children).slice(1);
  const calls = items.filter(row => row.dataset.tool === "true").length;
  const errors = items.filter(row => row.dataset.failed === "true").length;
  const starts = items.map(row => Number(row.dataset.start)).filter(Boolean);
  const start = starts.length ? Math.min(...starts) : 0;
  const end = running ? Date.now() : Math.max(0, ...items.map(row => Number(row.dataset.end)));
  const seconds = Math.max(0, Math.floor((end - start) / 1000));
  const time = seconds >= 60 ? Math.floor(seconds / 60) + "m " + seconds % 60 + "s" : seconds + "s";
  let label = running ? "Working…" : "Activity";
  if (start && end >= start) label = running ? "Working… " + time : "Worked for " + time;
  if (calls) label += " · " + calls + (calls === 1 ? " tool call" : " tool calls");
  if (errors) label += " · " + errors + (errors === 1 ? " error" : " errors");
  group.dataset.running = String(running);
  group.dataset.failed = String(!!errors);
  group.firstElementChild.textContent = label;
}

function groupActivity(content, running) {
  let group;
  for (const row of Array.from(content.children)) {
    if (row.tagName !== "DETAILS") { group = null; continue; }
    if (!group) {
      group = document.createElement("details");
      group.className = "activity";
      group.dataset.key = row.dataset.key;
      group.append(document.createElement("summary"));
      row.before(group);
    }
    group.append(row);
  }
  for (const block of content.querySelectorAll(".activity"))
    activitySummary(block, running && block === content.lastElementChild);
}

setInterval(() => {
  const group = $("#history .activity[data-running=true]");
  if (group && busy) activitySummary(group, true);
}, 1000);

function shortcuts(draft) {
  const prefs = draft?.keys ?? window.piSettings.values;
  const enter = (busy ? prefs.busyEnter : prefs.enter) || "newline";
  return {
    enter,
    send: enter === "newline" ? "Ctrl+Enter" : enter === "follow-up" ? "Alt+Enter" : "Enter",
    queue: enter === "follow-up" ? "Enter" : "Alt+Enter"
  };
}

function controls() {
  if (!current) return;
  const draft = drafts.get(current);
  const delivery = deliveries.get(current);
  const canQueue = busy && connected && supportsQueue;
  const disabled = !connected || (busy && !supportsQueue) || delivery?.sending || !draft?.text.trim();
  const editor = $(".editor");
  if (editor.classList.contains("queueable") !== canQueue) {
    editor.classList.toggle("queueable", canQueue);
    sizeEditor();
  }
  $("#send").disabled = disabled;
  $("#send").ariaLabel = canQueue ? "Steer" : "Send";
  const {send: primary, queue: queued} = shortcuts(draft);
  $("#send").title = $("#send").ariaLabel + " (" + primary + ")";
  $("#follow").title = "Queue follow-up (" + queued + ")";
  $("#shortcut").textContent = primary + " to " + $("#send").ariaLabel.toLowerCase() + ". " +
    (canQueue ? queued + " queues a follow-up. " : "") + "Shift+Enter inserts a newline. Escape focuses message history.";
  $("#follow").disabled = disabled || !canQueue;
  const notice = delivery?.notice || "";
  if ($("#notice").textContent !== notice) $("#notice").textContent = notice;
}

function paint(state) {
  const earlier = $("#earlier")?.disabled;
  const prompt = state.html !== undefined ? reconcile(reader, state) : null;
  if (state.preview || state.live) {
    const group = $("#history .activity[data-running=true]");
    if (group) activitySummary(group, false);
  }
  const {preview, live, preview_files, preview_origin} = state;
  lastPreview = {preview, live, preview_files, preview_origin};
  renderPreview(reader.live, lastPreview);
  connected = true;
  busy = reader.busy = state.busy;
  reader.count = count;
  supportsQueue = Array.isArray(state.queue);
  const queue = $("#queue");
  const entries = JSON.stringify(state.queue);
  if (queue.dataset.entries !== entries) {
    queue.dataset.entries = entries;
    queue.replaceChildren();
    for (const item of state.queue || []) {
      const line = document.createElement("div");
      const mode = document.createElement("b");
      mode.textContent = item.failed ? "Unconfirmed " : item.mode === "followUp" ? "↳ follow-up " : "↳ steer ";
      line.title = item.text;
      line.append(mode, item.text);
      queue.append(line);
    }
  }
  setStatus(busy ? "working" : "idle");
  controls();
  if (earlier && state.html !== undefined) reader.log.focus({preventScroll:true});
  reader.layout(prompt);
}

// Coalesce snapshots without losing a full history frame behind a later delta.
function schedulePaint() {
  if (renderFrame || !pendingFrame) return;
  renderFrame = requestAnimationFrame(() => {
    renderFrame = null;
    const selection = getSelection();
    if (!selection.isCollapsed && reader.log.contains(selection.anchorNode)) return;
    const state = pendingFrame;
    pendingFrame = null;
    paint(state);
  });
}
document.addEventListener("selectionchange", schedulePaint);

function disconnect() {
  clearTimeout(retryTimer);
  clearTimeout(heartbeat);
  cancelAnimationFrame(renderFrame);
  pendingFrame = renderFrame = retryTimer = null;
  source?.close();
  source = null;
}

function retry() {
  if (retryTimer != null) return;
  retryTimer = setTimeout(() => connect(), retryDelay);
  retryDelay = Math.min(retryDelay * 2, 10000);
}

function connect(sidebarOnly = false) {
  disconnect();
  const stream = source = new EventSource(current && !sidebarOnly ? "/events?id=" + current + "&count=" + count : "/events");
  const lost = () => {
    if (source !== stream) return;
    disconnect();
    if (current) {
      connected = false;
      controls();
      setStatus("reconnecting");
    } else $("#picker-notice").textContent = "Reconnecting…";
    retry();
  };
  const alive = () => {
    lastEvent = Date.now();
    clearTimeout(heartbeat);
    heartbeat = setTimeout(lost, 36000);
  };
  alive();
  const on = (type, fn) => stream.addEventListener(type, e => {
    if (source !== stream) return;
    alive();
    fn(e);
  });
  on("heartbeat", () => {});
  on("settings", () => window.piSettings.refresh());
  on("error", lost);
  on("sidebar", e => {
    const focused = nav.querySelector("button:focus")?.dataset;
    if (lastSidebar !== e.data) {
      lastSidebar = e.data;
      nav.innerHTML = e.data;
      htmx.process(nav);
      arrangeSidebar();
      if (focused) {
        const old = Array.from(nav.querySelectorAll("button")).find(b => focused.id ?
          b.dataset.id === focused.id : b.dataset.host === focused.host);
        (old || nav).focus({preventScroll:true});
      }
    }
    highlight();
    if (!current) retryDelay = 500;
    const selected = Array.from(nav.querySelectorAll("[data-id]")).find(row => row.dataset.id === current);
    if (selected) {
      $("#chat-title").textContent = selected.querySelector(".session-title").textContent;
      setStatus($("#status").dataset.state);
      if (sidebarOnly) retry();
    }
    if (restore && !picker.open && !$("#settings").open) {
      const target = Array.from(nav.querySelectorAll("[data-id]")).find(b => b.dataset.id === restore);
      if (target) { restore = null; target.click(); }
    }
    if (!current && !history.state?.newSession) window.piWorkspace?.restore();
    openCreated();
  });
  // Background tabs can suspend animation frames. Observe transitions on the
  // stream, not in paint(), and never announce a reconnect's first snapshot.
  let wasBusy = false;
  on("turn", e => {
    retryDelay = 500;
    const frame = JSON.parse(e.data);
    if (frame.surface) window.piWorkspace?.request(frame.surface);
    if (wasBusy && !frame.busy && document.hidden && window.piSettings.values.finishNotice)
      document.title = "Done · " + pageTitle;
    wasBusy = frame.busy;
    pendingFrame = {...pendingFrame, ...frame};
    schedulePaint();
  });
  on("gone", () => {
    // Only a reappearance of this exact runtime can resume its conversation.
    connected = false;
    controls();
    setStatus("offline");
    connect(true);
  });
}

function resume() {
  if (!document.hidden && (!source || Date.now() - lastEvent > 15000 || (current && !connected)))
    connect();
}
window.addEventListener("online", resume);
document.addEventListener("visibilitychange", resume);

function pickerControls(notice = "", invalid = false) {
  sessionName.readOnly = !!creation;
  sessionName.setAttribute("aria-invalid", String(invalid));
  $("#new-create").disabled = !!creation || !sessionName.value.trim();
  $("#new-cancel").textContent = creation ? "Close" : "Cancel";
  $("#new-session p").hidden = !!creation;
  $("#new-notice").textContent = notice;
}

function showPicker(host) {
  if (creation || picker.open || $("#settings").open) return;
  // A preceding chat request must not navigate out of the picker.
  htmx.trigger(nav, "htmx:abort");
  $("#new-host").textContent = host;
  sessionName.value = "";
  pickerControls();
  // Back dismisses only the picker, leaving any open conversation untouched.
  if (!history.state?.newSession) history.pushState({id:current, newSession:host}, "");
  picker.showModal();
}

function dismissPicker() {
  if (!picker.open) return;
  // Closing cannot undo a POST, but it cancels any pending navigation.
  if (creation?.id) {
    htmx.trigger(nav, "htmx:abort");
    creation = null;
    creationError = "Pi started. Check the session list.";
    highlight();
  }
  picker.close("cancel");
  if (history.state?.newSession) history.back();
}

picker.onclose = () => {
  // Sidebar replacement and #chat history traversal can both remove the opener's focus.
  if (picker.returnValue !== "cancel" || picker.open) return;
  if (document.activeElement !== document.body && !picker.contains(document.activeElement)) return;
  const host = $("#new-host").textContent;
  const button = Array.from(nav.querySelectorAll("[data-host]:enabled")).find(b => b.dataset.host === host);
  (button || nav).focus({preventScroll:true});
};

nav.addEventListener("click", e => {
  const host = e.target.closest("[data-host]")?.dataset.host;
  if (host) showPicker(host);
});
$("#new-cancel").onclick = dismissPicker;
picker.oncancel = e => { e.preventDefault(); dismissPicker(); };
sessionName.oninput = () => pickerControls();
picker.onkeydown = e => {
  if (e.isComposing || e.keyCode === 229) return;
  if ((e.key === "Enter" && e.target === sessionName) ||
      (e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey && e.key.toLowerCase() === "p")) {
    e.preventDefault();
    if (!e.repeat && !$("#new-create").disabled) sessionName.form.requestSubmit();
  }
};

function openCreated() {
  if (!creation?.id || creation.opening || !picker.open) return;
  const target = Array.from(nav.querySelectorAll("[data-id]")).find(b => b.dataset.id === creation.id);
  if (!target) return;
  creation.opening = true;
  target.click();
}

function creationFailed(notice, invalid = false) {
  creation = null;
  if (picker.open) {
    pickerControls(notice, invalid);
    sessionName.focus();
  } else creationError = notice;
  highlight();
}

sessionName.form.onsubmit = async e => {
  e.preventDefault();
  const name = sessionName.value.trim();
  if (!picker.open || creation || !name) return;
  const host = $("#new-host").textContent;
  const key = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2,"0")).join("");
  const request = creation = {host};
  creationError = "";
  pickerControls("Starting Pi…");
  highlight();
  try {
    const res = await fetch("/sessions/" + encodeURIComponent(host), {
      method:"POST", headers:{"Content-Type":"application/json"},
      body:JSON.stringify({key,name}), signal:AbortSignal.timeout(55000)
    });
    if (res.status === 400 || res.status === 409) {
      const reason = (await res.text()).trim();
      return creationFailed(reason || "Choose another session name.", true);
    }
    if (!res.ok) throw Error();
    const {id} = await res.json();
    if (typeof id !== "string" || !id) throw Error();
    request.id = id;
  } catch {
    return creationFailed("Start unconfirmed. Check " + host + " before retrying.");
  }
  if (!picker.open) {
    creation = null;
    creationError = "Pi started. Check the session list.";
    highlight();
    return;
  }
  openCreated();
  setTimeout(() => { if (creation === request) dismissPicker(); }, 12000);
};

function select(id, push) {
  const previous = current;
  reader?.save();
  reader = null;
  lastPreview = null;
  current = id;
  window.piWorkspace?.select(id);
  retryDelay = 500;
  connected = supportsQueue = false;
  busy = true;
  $("main").classList.toggle("selected", !!id);
  $("aside .skip").hidden = !id;
  restore = null;
  if (push) {
    if (history.state?.id || history.state?.newSession) history.replaceState({id}, "", "#chat");
    else history.pushState({id}, "", "#chat");
  }
  if (id) {
    $("#message").value = drafts.get(id)?.text || "";
    sizeEditor();
    reader = new Reader(id);
    count = reader.count;
    controls();
  } else $("#chat").replaceChildren();
  highlight();
  connect();
  if (!id) {
    const rows = Array.from(nav.querySelectorAll("button")).filter(row => !row.closest("[hidden]"));
    (rows.find(row => row.dataset.id === previous) || rows[0] || nav).focus();
  }
  else if (window.piSettings.values.openFocus === "composer" ||
      (keyboardOpen && window.piSettings.values.openFocus !== "reader")) $("#message").focus();
  else $("#log").focus({preventScroll:true});
  keyboardOpen = false;
}

// Native fragment navigation would add extra history entries before Back.
document.addEventListener("click", e => {
  if (e.target.matches(".skip")) {
    e.preventDefault();
    $("#message").focus();
  }
  if (nav.contains(e.target) && e.target.closest("button")) keyboardOpen = e.detail === 0;
}, true);
document.addEventListener("htmx:afterSwap", e => {
  if (e.detail.target.id === "chat") {
    const id = $("#chat header").dataset.id;
    if (creation?.id === id) {
      creation = null;
      picker.close("created");
    }
    select(id, history.state?.id !== id);
  }
});
window.onpopstate = e => {
  if (e.state?.newSession) { showPicker(e.state.newSession); return; }
  if (picker.open) dismissPicker();
  if ((e.state?.id ?? null) === (current ?? null)) return;
  const button = Array.from(nav.querySelectorAll("[data-id]")).find(b => b.dataset.id === e.state?.id);
  if (e.state?.id && button) button.click();
  else select(null, false);
};
nav.onkeydown = e => {
  if (!e.target.matches("button") || e.isComposing) return;
  if (e.key === "Enter") {
    e.preventDefault();
    if (!e.repeat) e.target.click();
    return;
  }
  if (!["ArrowUp","ArrowDown"].includes(e.key)) return;
  e.preventDefault();
  const rows = Array.from(nav.querySelectorAll("button:enabled")).filter(row => !row.closest("[hidden]"));
  const index = rows.indexOf(e.target) + (e.key === "ArrowDown" ? 1 : -1);
  rows[index]?.focus();
};
$("#chat").oninput = e => {
  if (!e.target.matches("textarea")) return;
  sizeEditor();
  if (e.target.value) {
    // An edit in another browser must not turn a newline into a send mid-draft.
    const {enter, busyEnter} = window.piSettings.values;
    const keys = drafts.get(current)?.keys ?? (enter ? {enter, busyEnter} : {enter:"newline", busyEnter:"newline"});
    drafts.set(current, {text:e.target.value, keys});
  } else drafts.delete(current);
  controls();
};
$("#chat").onkeydown = e => {
  if (e.isComposing || !current || $("#settings").open) return;
  if (e.key === "Escape" && !e.repeat) {
    if (e.target.closest("#log")) history.back();
    else $("#log").focus({preventScroll:true});
  }
  if (e.target.id === "message" && e.key === "Enter" && !e.shiftKey) {
    const keys = shortcuts(drafts.get(current));
    const chord = e.altKey ? "Alt+Enter" : e.ctrlKey || e.metaKey ? "Ctrl+Enter" : "Enter";
    if (chord === "Enter" && keys.enter === "newline") return;
    e.preventDefault();
    const action = busy && chord === keys.queue ? $("#follow") : $("#send");
    if (!e.repeat && !action.disabled) e.target.form.requestSubmit(action);
  }
};
$("#chat").onclick = async e => {
  const fragment = e.target.closest("a[data-fragment]");
  if (fragment) {
    e.preventDefault();
    const target = Array.from(fragment.closest(".markdown").querySelectorAll("[data-slug]"))
      .find(h => h.dataset.slug === fragment.dataset.fragment);
    target?.focus({preventScroll:true});
    reader.follow = false;
    target?.scrollIntoView({block:"start"});
    reader.remember();
    return;
  }
  if (e.target.matches(".code-bar button")) {
    const button = e.target;
    const code = button.parentElement.nextElementSibling;
    try {
      if (navigator.clipboard) await navigator.clipboard.writeText(code.textContent);
      else {
        // Clipboard API is unavailable on plain tailnet HTTP.
        const selection = getSelection();
        selection.selectAllChildren(code);
        if (!document.execCommand("copy")) throw Error();
        selection.removeAllRanges();
      }
      button.textContent = "Copied";
    } catch {
      getSelection().selectAllChildren(code);
      button.textContent = "Selected";
    }
    setTimeout(() => { button.textContent = "Copy"; }, 1800);
    return;
  }
  if (e.target.dataset.remoteImage) {
    const img = document.createElement("img");
    img.alt = e.target.nextElementSibling.textContent;
    img.referrerPolicy = "no-referrer";
    img.src = e.target.dataset.remoteImage;
    e.target.nextElementSibling.focus();
    e.target.replaceWith(img);
    return;
  }
  switch (e.target.id) {
    case "back": history.back(); return;
    case "gap":
    case "latest": reader.log.focus({preventScroll:true}); reader.end(); return;
    case "retry": setStatus("reconnecting"); connect(); return;
    case "earlier": count = Math.min(256, count * 2); e.target.disabled = true; connect(); return;
  }
};
$("#chat").onsubmit = async e => {
  e.preventDefault();
  const id = current, draft = drafts.get(id), previous = deliveries.get(id);
  if (!draft || previous?.sending || $("#send").disabled) return;
  const focus = window.piSettings.values.afterSubmit;
  if (focus === "reader") $("#log").focus({preventScroll:true});
  else if (focus === "dismiss") document.activeElement?.blur();
  else $("#message").focus();
  // randomUUID requires HTTPS; getRandomValues also works over tailnet HTTP.
  const mode = e.submitter?.id === "follow" ? "followUp" : "steer";
  const key = previous?.text === draft.text && previous.mode === mode ? previous.key :
    Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2,"0")).join("");
  const delivery = { text:draft.text, mode, key, sending:true, notice:"Sending…" };
  if (!busy && reader.remaining <= 2) reader.sent = draft.text;
  deliveries.set(id, delivery);
  controls();
  try {
    const res = await fetch("/messages/" + id, {
      method:"POST", headers:{"Content-Type":"application/json"},
      body:JSON.stringify({key,mode,text:delivery.text}), signal:AbortSignal.timeout(12000)
    });
    if (res.status === 409) {
      if (current === id) reader.sent = null;
      delivery.notice = "Not queued. Check Pi and try again.";
    }
    else if (res.status === 202) {
      deliveries.delete(id);
      if (drafts.get(id)?.text === delivery.text) {
        drafts.delete(id);
        if (current === id) {
          $("#message").value = "";
          sizeEditor();
        }
      }
    } else throw Error();
  } catch {
    delivery.notice = "Unconfirmed. Check chat before retrying.";
  } finally {
    delivery.sending = false;
    controls();
  }
};
window.addEventListener("pagehide", disconnect);
window.addEventListener("pageshow", e => { if (e.persisted) connect(); });
if (history.state?.newSession) showPicker(history.state.newSession);
if (window.piSettings.values.afterSend) applyPreferences();
highlight();
connect();
