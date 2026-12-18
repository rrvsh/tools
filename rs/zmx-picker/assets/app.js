"use strict";
const $ = selector => document.querySelector(selector);
const nav = $("nav"), filter = $("#filter");
let source, current, following = true, busy = true, count, lastSidebar;
let keyboardOpen = false;
let restore = history.state?.id;
const drafts = new Map();

function highlight() {
  const query = filter.value.toLowerCase();
  let matches = 0;
  for (const row of nav.querySelectorAll("button")) {
    row.hidden = !row.dataset.filter.toLowerCase().includes(query);
    if (!row.hidden) matches++;
    row.ariaCurrent = String(row.dataset.id === current);
  }
  for (const heading of nav.querySelectorAll("h2")) {
    let visible = !query || heading.textContent.toLowerCase().includes(query);
    for (let row = heading.nextElementSibling; row?.matches("button"); row = row.nextElementSibling)
      visible ||= !row.hidden;
    heading.hidden = !visible;
  }
  const notice = matches ? "" : query ? "No matching sessions." : "No live sessions.";
  if ($("#picker-notice").textContent !== notice) $("#picker-notice").textContent = notice;
}

function setStatus(state) {
  const status = $("#status");
  if (status.textContent === state) return;
  status.dataset.state = state;
  status.textContent = state;
}

// Keep the newest turn visible as the editor grows or a mobile keyboard opens.
const logSize = new ResizeObserver(() => {
  if (current && following) latest();
});

// Work in the inert template, before any Markdown image can start a request.
function prepareImages(content) {
  for (const image of content.querySelectorAll(".markdown img")) {
    const src = image.getAttribute("src") || "";
    const path = src.startsWith(location.origin + "/") ? src.slice(location.origin.length) : src;
    if (!/^\/files\/[a-f0-9]{48}$/.test(path)) {
      image.replaceWith(image.alt ? `[Image: ${image.alt}]` : "[Image]");
      continue;
    }
    // The share may be download-only or blocked by the page's image policy.
    if (!image.closest("a")) {
      const link = document.createElement("a");
      link.href = path;
      link.textContent = "Download: " + (image.alt || "image");
      image.alt = "";
      image.replaceWith(link);
      link.prepend(image);
    }
  }
}

function controls() {
  if (!current) return;
  const draft = drafts.get(current);
  $("#send").disabled = busy || draft?.sending || !draft?.text.trim();
  const notice = draft?.notice || "";
  if ($("#notice").textContent !== notice) $("#notice").textContent = notice;
}

function latest() {
  following = true;
  $("#latest").hidden = true;
  $("#log").scrollTop = $("#log").scrollHeight;
}

function connect(sidebarOnly = false) {
  source?.close();
  const stream = source = new EventSource(current && !sidebarOnly ? "/events?id=" + current + "&count=" + count : "/events");
  const on = (type, fn) => stream.addEventListener(type, e => {
    if (source === stream) fn(e);
  });
  on("sidebar", e => {
    if (lastSidebar === e.data) return;
    lastSidebar = e.data;
    const focused = nav.contains(document.activeElement) && document.activeElement.dataset.id;
    nav.innerHTML = e.data;
    htmx.process(nav);
    highlight();
    if (restore) {
      const target = Array.from(nav.querySelectorAll("button")).find(b => b.dataset.id === restore);
      if (target) { restore = null; target.click(); }
    }
    if (focused) (Array.from(nav.querySelectorAll("button")).find(b => b.dataset.id === focused) || filter).focus();
  });
  on("turn", e => {
    const state = JSON.parse(e.data);
    const log = $("#log"), height = log.scrollHeight;
    const earlier = $("#earlier")?.disabled;
    if (state.html !== undefined) {
      const history = $("#history");
      // Preserve expanded tools and text selection in unchanged completed turns.
      const next = document.createElement("template");
      next.innerHTML = state.html;
      prepareImages(next.content);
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
    }
    $("#live div").textContent = state.live;
    $("#live").hidden = !state.live;
    busy = state.busy;
    $("#no-messages").hidden = busy || !!state.live || !!$("#history").childElementCount;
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
      busy = true;
      controls();
      setStatus(type === "gone" ? "offline" : "reconnecting");
    }
  });
}

function select(id, push) {
  logSize.disconnect();
  current = id;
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
  if (!id) filter.focus();
  else if (keyboardOpen) $("#message").focus();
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
$("#empty button").onclick = () => filter.focus();
filter.oninput = highlight;
filter.onkeydown = e => {
  if (e.isComposing) return;
  if (e.key === "ArrowDown") nav.querySelector("button:not([hidden])")?.focus();
  if (e.key === "Enter" && !e.repeat) nav.querySelector("button:not([hidden])")?.click();
  if (e.key === "Escape") { filter.value = ""; highlight(); }
};
nav.onkeydown = e => {
  if (e.key === "Escape") return filter.focus();
  if (!e.target.matches("button") || e.isComposing) return;
  if (e.key === "Enter") {
    e.preventDefault();
    if (!e.repeat) e.target.click();
    return;
  }
  if (!["ArrowUp","ArrowDown"].includes(e.key)) return;
  e.preventDefault();
  const rows = Array.from(nav.querySelectorAll("button:not([hidden])"));
  const index = rows.indexOf(e.target) + (e.key === "ArrowDown" ? 1 : -1);
  (index < 0 ? filter : rows[index])?.focus();
};
$("#chat").oninput = e => {
  if (!e.target.matches("textarea")) return;
  // randomUUID requires HTTPS; getRandomValues also works over tailnet HTTP.
  const key = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2,"0")).join("");
  drafts.set(current, { text: e.target.value, key });
  controls();
};
$("#chat").onkeydown = e => {
  if (e.isComposing || !current) return;
  if (e.key === "Escape" && !e.repeat) {
    if ($("aside").getClientRects().length) filter.focus();
    else history.back();
  }
  if (e.target.id === "message" && e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    if (!e.repeat && !$("#send").disabled) e.target.form.requestSubmit();
  }
};
$("#chat").onclick = e => {
  switch (e.target.id) {
    case "back": history.back(); return;
    case "latest": latest(); $("#message").focus(); return;
    case "earlier": count *= 2; e.target.disabled = true; connect(); return;
  }
};
$("#chat").onsubmit = async e => {
  e.preventDefault();
  const id = current, draft = drafts.get(id);
  if (!draft || $("#send").disabled) return;
  $("#message").focus();
  draft.sending = true;
  draft.notice = "Sending…";
  controls();
  try {
    const res = await fetch("/messages/" + id, {
      method:"POST", headers:{"Content-Type":"application/json"},
      body:JSON.stringify({key:draft.key,text:draft.text}), signal:AbortSignal.timeout(12000)
    });
    if (res.status === 409) draft.notice = "Busy. Try again.";
    else if (res.status === 202) {
      if (drafts.get(id) === draft) {
        drafts.delete(id);
        if (current === id) $("textarea").value = "";
      }
    } else throw Error();
  } catch {
    draft.notice = "Unconfirmed. Check chat before retrying.";
  } finally {
    draft.sending = false;
    controls();
  }
};
window.addEventListener("pagehide", () => source?.close());
window.addEventListener("pageshow", e => { if (e.persisted) connect(); });
highlight();
connect();
