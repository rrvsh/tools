"use strict";
const $ = selector => document.querySelector(selector);
const nav = $("nav");
let source, current, following = true, busy = true, count, lastSidebar;
let keyboardOpen = false, connected = false, supportsQueue = false;
let restore = history.state?.id;
const drafts = new Map();
// Editing the next message must not replace an outstanding delivery or its retry key.
const deliveries = new Map();
let retryTimer, retryDelay = 500;

function highlight() {
  const rows = nav.querySelectorAll("button");
  for (const row of rows) row.ariaCurrent = String(row.dataset.id === current);
  const notice = rows.length ? "" : nav.querySelector("[data-discovery-incomplete]")
    ? "Discovery incomplete." : "No chats.";
  if ($("#picker-notice").textContent !== notice) $("#picker-notice").textContent = notice;
}

function setStatus(state) {
  const status = $("#status");
  $("#retry").hidden = state !== "offline";
  status.dataset.state = state;
  const row = nav.querySelector('[aria-current="true"]')?.dataset;
  const parts = [];
  if (state === "offline") parts.push("Offline");
  else if (state === "reconnecting") parts.push("Reconnecting…");
  else if (state === "connecting") parts.push("Connecting…");
  else {
    if (row?.compacting === "true") parts.push("Compacting");
    else if (state === "working") parts.push("Working…");
    if (+row?.jobs) parts.push(row.jobs + (row.jobs === "1" ? " job" : " jobs"));
    if (+row?.agents) parts.push(row.agents + (row.agents === "1" ? " subagent" : " subagents"));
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

// Keep the newest turn visible as the editor grows or a mobile keyboard opens.
const logSize = new ResizeObserver(() => {
  if (current && following) latest();
});

// Resolve only explicit Markdown nodes, while the template is still inert.
function prepareFiles(content) {
  const meta = content.querySelector("template[data-files]");
  const files = JSON.parse(meta?.dataset.files || "null") || {};
  const origin = meta?.dataset.origin || "";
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
      if (embed) node.replaceWith((node.alt || "Image") + " (unavailable)");
      else {
        node.removeAttribute("href");
        node.setAttribute("aria-disabled", "true");
        node.append(" (unavailable)");
      }
      continue;
    }
    const url = origin + file.url;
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

// Late image dimensions must not push the newest message below the viewport.
$("#chat").addEventListener("load", e => {
  if (following && e.target.matches(".markdown img")) latest();
}, true);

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
  $("#send").title = $("#send").ariaLabel + " (Enter)";
  $("#follow").disabled = disabled || !canQueue;
  const notice = delivery?.notice || "";
  if ($("#notice").textContent !== notice) $("#notice").textContent = notice;
}

function latest() {
  if ($("#history").contains(document.activeElement)) {
    const log = $("#log");
    following = log.scrollHeight - log.scrollTop - log.clientHeight < 48;
    $("#latest").hidden = following;
    return;
  }
  following = true;
  $("#latest").hidden = true;
  $("#log").scrollTop = $("#log").scrollHeight;
}

function connect(sidebarOnly = false) {
  clearTimeout(retryTimer);
  retryTimer = null;
  source?.close();
  const stream = source = new EventSource(current && !sidebarOnly ? "/events?id=" + current + "&count=" + count : "/events");
  const on = (type, fn) => stream.addEventListener(type, e => {
    if (source === stream) fn(e);
  });
  on("sidebar", e => {
    const changed = lastSidebar !== e.data;
    if (!changed && !sidebarOnly) return;
    lastSidebar = e.data;
    const focused = nav.contains(document.activeElement) && document.activeElement.dataset.id;
    if (changed) {
      nav.innerHTML = e.data;
      htmx.process(nav);
      highlight();
    }
    const selected = Array.from(nav.querySelectorAll("button")).find(row => row.dataset.id === current);
    if (selected) {
      $("#chat-title").textContent = selected.querySelector(".session-title").textContent;
      setStatus($("#status").dataset.state);
      if (sidebarOnly && retryTimer == null) {
        retryTimer = setTimeout(() => {
          if (source === stream) connect();
        }, retryDelay);
        retryDelay = Math.min(retryDelay * 2, 10000);
      }
    }
    if (restore) {
      const target = Array.from(nav.querySelectorAll("button")).find(b => b.dataset.id === restore);
      if (target) { restore = null; target.click(); }
    }
    if (focused) (Array.from(nav.querySelectorAll("button")).find(b => b.dataset.id === focused) || nav.querySelector("button") || nav).focus();
  });
  on("turn", e => {
    retryDelay = 500;
    const state = JSON.parse(e.data);
    const log = $("#log"), height = log.scrollHeight;
    const earlier = $("#earlier")?.disabled;
    if (state.html !== undefined) {
      const history = $("#history");
      // Preserve expanded tools and text selection in unchanged completed turns.
      const next = document.createElement("template");
      next.innerHTML = state.html;
      prepareFiles(next.content);
      prepareMarkdown(next.content);
      groupActivity(next.content, state.busy && !state.live);
      const expanded = new Set(Array.from(history.querySelectorAll(".activity details[open]"), d => d.dataset.key).filter(Boolean));
      // A group can gain or lose its first item as the history window slides.
      const visibleGroups = new Set(Array.from(history.querySelectorAll(".activity[open] details"), d => d.dataset.key).filter(Boolean));
      const active = document.activeElement;
      const focused = history.contains(active) && active.matches("summary") ? active.parentElement.dataset.key : null;
      const focusGroup = active?.parentElement?.classList.contains("activity");
      for (const row of next.content.querySelectorAll(".activity details")) {
        if (expanded.has(row.dataset.key)) row.open = true;
        if (visibleGroups.has(row.dataset.key)) row.closest(".activity").open = true;
      }
      const size = next.content.children.length;
      if (earlier) history.replaceChildren(next.content);
      else {
        for (const [i, node] of Array.from(next.content.children).entries()) {
          const old = history.children[i];
          if (!old) history.append(node);
          else if (old.innerHTML !== node.innerHTML || old.tagName !== node.tagName) old.replaceWith(node);
        }
        while (history.children.length > size) history.lastElementChild.remove();
      }
      if (focused && !active.isConnected) {
        const target = Array.from(history.querySelectorAll("details")).find(row =>
          row.dataset.key === focused && row.classList.contains("activity") === focusGroup);
        target?.firstElementChild.focus({preventScroll:true});
      }
    }
    if (state.live) {
      const group = $("#history .activity[data-running=true]");
      if (group) activitySummary(group, false);
    }
    $("#live div").textContent = state.live;
    $("#live").hidden = !state.live;
    connected = true;
    busy = state.busy;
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
    if (earlier && state.html !== undefined) {
      log.scrollTop += log.scrollHeight - height;
      log.focus({preventScroll:true});
    }
    else if (following) latest();
  });
  for (const type of ["gone","error"]) on(type, () => {
    if (type === "gone") {
      // Keep receiving sidebar updates even when the selected runtime vanishes.
      stream.close();
      connect(true);
    }
    if (current) {
      connected = false;
      busy = true;
      controls();
      setStatus(type === "gone" ? "offline" : "reconnecting");
    }
  });
}

function select(id, push) {
  const previous = current;
  logSize.disconnect();
  current = id;
  retryDelay = 500;
  connected = supportsQueue = false;
  busy = following = true;
  count = 32;
  $("main").classList.toggle("selected", !!id);
  $("aside .skip").hidden = !id;
  restore = null;
  if (push) {
    if (history.state?.id) history.replaceState({id}, "", "#chat");
    else history.pushState({id}, "", "#chat");
  }
  if (id) {
    $("textarea").value = drafts.get(id)?.text || "";
    sizeEditor();
    const log = $("#log");
    logSize.observe(log);
    function trackPosition() {
      following = log.scrollHeight - log.scrollTop - log.clientHeight < 48;
      $("#latest").hidden = following;
    }
    log.onscroll = trackPosition;
    // Expanding a tool can move the last turn offscreen without a scroll event.
    log.addEventListener("toggle", trackPosition, true);
    controls();
  } else $("#chat").replaceChildren();
  highlight();
  connect();
  if (!id) {
    const rows = Array.from(nav.querySelectorAll("button"));
    (rows.find(row => row.dataset.id === previous) || rows[0] || nav).focus();
  }
  else if (keyboardOpen) $("#message").focus();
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
    select(id, history.state?.id !== id);
  }
});
window.onpopstate = e => {
  const button = Array.from(nav.querySelectorAll("button")).find(b => b.dataset.id === e.state?.id);
  if (button) button.click();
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
  const rows = Array.from(nav.querySelectorAll("button"));
  const index = rows.indexOf(e.target) + (e.key === "ArrowDown" ? 1 : -1);
  rows[index]?.focus();
};
$("#chat").oninput = e => {
  if (!e.target.matches("textarea")) return;
  sizeEditor();
  drafts.set(current, { text: e.target.value });
  controls();
};
$("#chat").onkeydown = e => {
  if (e.isComposing || !current) return;
  if (e.key === "Escape" && !e.repeat) {
    if (e.target.closest("#log")) history.back();
    else $("#log").focus({preventScroll:true});
  }
  if (e.target.id === "message" && e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    const action = e.altKey && busy ? $("#follow") : $("#send");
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
    target?.scrollIntoView({block:"start"});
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
    case "latest": $("#message").focus(); latest(); return;
    case "retry": setStatus("reconnecting"); connect(); return;
    case "earlier": count *= 2; e.target.disabled = true; connect(); return;
  }
};
$("#chat").onsubmit = async e => {
  e.preventDefault();
  const id = current, draft = drafts.get(id), previous = deliveries.get(id);
  if (!draft || previous?.sending || $("#send").disabled) return;
  $("#message").focus();
  // randomUUID requires HTTPS; getRandomValues also works over tailnet HTTP.
  const mode = e.submitter?.id === "follow" ? "followUp" : "steer";
  const key = previous?.text === draft.text && previous.mode === mode ? previous.key :
    Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2,"0")).join("");
  const delivery = { text:draft.text, mode, key, sending:true, notice:"Sending…" };
  deliveries.set(id, delivery);
  controls();
  try {
    const res = await fetch("/messages/" + id, {
      method:"POST", headers:{"Content-Type":"application/json"},
      body:JSON.stringify({key,mode,text:delivery.text}), signal:AbortSignal.timeout(12000)
    });
    if (res.status === 409) delivery.notice = "Not queued. Check Pi and try again.";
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
window.addEventListener("pagehide", () => source?.close());
window.addEventListener("pageshow", e => { if (e.persisted) connect(); });
highlight();
connect();
