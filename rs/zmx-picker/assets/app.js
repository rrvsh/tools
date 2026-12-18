"use strict";
const $ = selector => document.querySelector(selector);
const nav = $("nav"), filter = $("#filter");
let source, current, following = true, busy = true, count, lastSidebar;
let restore = history.state?.id;
const drafts = new Map();

function highlight() {
  const query = filter.value.toLowerCase();
  $("#cursor").hidden = !!query;
  for (const row of nav.querySelectorAll("button")) {
    row.hidden = !row.dataset.filter.toLowerCase().includes(query);
    row.ariaCurrent = String(row.dataset.id === current);
  }
  for (const heading of nav.querySelectorAll("h2")) {
    let visible = !query || heading.textContent.toLowerCase().includes(query);
    for (let row = heading.nextElementSibling; row?.matches("button"); row = row.nextElementSibling)
      visible ||= !row.hidden;
    heading.hidden = !visible;
  }
}

function controls() {
  if (!current) return;
  const draft = drafts.get(current);
  $("#send").disabled = busy || draft?.sending || !draft?.text.trim();
  $("#notice").textContent = draft?.notice || "";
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
    if (focused) Array.from(nav.querySelectorAll("button")).find(b => b.dataset.id === focused)?.focus();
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
    $("#status").textContent = busy ? "working" : "idle";
    controls();
    if (earlier) log.scrollTop += log.scrollHeight - height;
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
      $("#status").textContent = type === "gone" ? "offline" : "reconnecting";
    }
  });
}

function select(id, push) {
  current = id;
  busy = following = true;
  count = 32;
  $("main").classList.toggle("selected", !!id);
  restore = null;
  if (push) {
    if (history.state?.id) history.replaceState({id}, "", "#chat");
    else history.pushState({id}, "", "#chat");
  }
  if (id) {
    $("textarea").value = drafts.get(id)?.text || "";
    $("#log").onscroll = () => {
      const log = $("#log");
      following = log.scrollHeight - log.scrollTop - log.clientHeight < 48;
      $("#latest").hidden = following;
    };
    controls();
  } else $("#chat").innerHTML = '<div id="empty">Select a live Pi session.</div>';
  highlight();
  connect();
}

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
filter.oninput = highlight;
filter.onkeydown = e => {
  if (e.key === "Enter") nav.querySelector("button:not([hidden])")?.click();
  if (e.key === "Escape") { filter.value = ""; highlight(); filter.blur(); }
};
$("#chat").oninput = e => {
  if (!e.target.matches("textarea")) return;
  // randomUUID requires HTTPS; getRandomValues also works over tailnet HTTP.
  const key = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2,"0")).join("");
  drafts.set(current, { text: e.target.value, key });
  controls();
};
$("#chat").onkeydown = e => {
  if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && !e.isComposing) {
    e.preventDefault();
    if (!e.repeat) $("#send").click();
  }
};
$("#chat").onclick = async e => {
  switch (e.target.id) {
    case "back": history.back(); return;
    case "latest": latest(); return;
    case "earlier": count *= 2; e.target.disabled = true; connect(); return;
    case "send": break;
    default: return;
  }
  const id = current, draft = drafts.get(id);
  if (!draft || $("#send").disabled) return;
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
connect();
