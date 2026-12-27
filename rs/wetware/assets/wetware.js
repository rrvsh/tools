import { element, message } from "./message.js";
import { route, activity, loadDraft, persist } from "./client.js";

const directory = document.querySelector("nav");
const toggle = document.querySelector("#directory-toggle");
const main = document.querySelector("main");
const latest = document.querySelector("#latest");
const mobile = matchMedia("(max-width:760px)");
const hosts = Array.from(directory.querySelectorAll("[data-host]"));
const log = document.querySelector("section");
const turns = document.querySelector("#turns");
const form = document.querySelector("form");
const editor = form.querySelector("textarea");
const send = form.querySelector("#send");
const followUp = form.querySelector("#follow");
const stop = form.querySelector("#stop");
const outbox = document.querySelector("#outbox");
const cache = new Map();
const notice = form.querySelector("[role=status]");
const drafts = new Map();
let active, stream, snapshot, shown;
let follow = true;

function drawer(open) {
  directory.classList.toggle("open", open);
  if (document.hidden) directory.getAnimations().forEach((animation) => animation.finish());
  toggle.setAttribute("aria-expanded", String(open));
  main.inert = open;
  if (open) {
    (directory.querySelector('[aria-pressed="true"]') || hosts[0]).focus();
  } else if (mobile.matches) toggle.focus();
}
toggle.onclick = () => drawer(true);
document.querySelector("#close").onclick = () => drawer(false);
document.addEventListener("click", (e) => {
  if (
    directory.classList.contains("open") &&
    !directory.contains(e.target) &&
    !toggle.contains(e.target)
  )
    drawer(false);
});
document.addEventListener("keydown", (e) => {
  if (!directory.classList.contains("open")) return;
  if (e.key === "Escape") drawer(false);
  if (e.key === "Tab") {
    const buttons = Array.from(directory.querySelectorAll("button"));
    const current = buttons.indexOf(document.activeElement);
    e.preventDefault();
    buttons[(current + (e.shiftKey ? -1 : 1) + buttons.length) % buttons.length].focus();
  }
});
mobile.onchange = () => {
  drawer(false);
  directory.getAnimations().forEach((animation) => animation.finish());
};
let start;
document.addEventListener(
  "touchstart",
  (e) => {
    start = e.touches.length === 1 ? e.touches[0] : null;
  },
  { passive: true },
);
document.addEventListener("touchend", (e) => {
  if (!mobile.matches || !start) return;
  const end = e.changedTouches[0],
    dx = end.clientX - start.clientX;
  if (Math.abs(dx) > Math.abs(end.clientY - start.clientY) * 2) {
    if (start.clientX < 28 && dx > 55) drawer(true);
    if (directory.classList.contains("open") && dx < -55) drawer(false);
  }
  start = null;
});
latest.onclick = () => {
  follow = true;
  log.scrollTop = log.scrollHeight;
  latest.hidden = true;
};
log.onscroll = () => {
  follow = log.scrollHeight - log.clientHeight - log.scrollTop < 24;
  latest.hidden = follow;
};

function reading() {
  const selection = getSelection();
  return !selection.isCollapsed && log.contains(selection.anchorNode);
}

function render() {
  if (!snapshot?.runtime || reading()) return;
  // A new snapshot can arrive before the browser delivers a scroll event.
  if (shown) follow = log.scrollHeight - log.clientHeight - log.scrollTop < 24;
  snapshot.turns.forEach((turn, i) => {
    const old = shown?.turns[i],
      node = turns.children[i];
    if (old?.role === turn.role && old.text === turn.text && old.streaming === turn.streaming)
      return;
    const article = message(
      turn,
      old?.role === "assistant" && turn.role === "assistant" ? node : null,
      active,
    );
    if (!node) turns.append(article);
    else if (node !== article) node.replaceWith(article);
  });
  while (turns.childElementCount > snapshot.turns.length) turns.lastElementChild.remove();
  shown = snapshot;
  if (follow) log.scrollTop = log.scrollHeight;
  latest.hidden = follow;
}
document.addEventListener("selectionchange", () => {
  if (shown !== snapshot && !reading()) render();
});
log.addEventListener(
  "load",
  () => {
    if (follow && !reading()) log.scrollTop = log.scrollHeight;
  },
  true,
);

function controls() {
  const draft = drafts.get(active),
    busy = snapshot?.status !== "idle";
  const enhanced = !!snapshot?.controls;
  send.disabled = !editor.value.trim() || !snapshot?.runtime || (busy && !enhanced);
  send.textContent = busy && enhanced ? "steer" : "send";
  followUp.hidden = !busy || !enhanced;
  followUp.disabled = send.disabled;
  stop.hidden = !enhanced || snapshot.status !== "working";
  notice.textContent =
    draft.notice ||
    snapshot?.activity?.tools?.join(" · ") ||
    (snapshot && !snapshot.runtime ? "unavailable" : "");
  // Queue rows and mobile controls resize the viewport without a user scroll.
  if (follow && !reading()) log.scrollTop = log.scrollHeight;
}

function renderQueue() {
  const host = active,
    draft = drafts.get(host);
  const waiting = snapshot?.queue || [];
  const entries = waiting.concat(draft.pending.filter((p) => !waiting.some((q) => q.id === p.id)));
  outbox.replaceChildren();
  for (const entry of entries) {
    const row = element("article", entry.text, "user");
    const state = entry.failed ? "uncertain" : entry.state;
    const label =
      state === "sending"
        ? ""
        : state === "rejected"
          ? "not sent"
          : state === "uncertain"
            ? "delivery unconfirmed · check chat"
            : entry.mode === "followUp"
              ? "queued follow-up"
              : "queued steer";
    if (label) row.append(element("small", label));
    if (!entry.failed && (state === "rejected" || state === "uncertain")) {
      const edit = element("button", "edit");
      edit.onclick = () => {
        draft.text = [editor.value, entry.text].filter(Boolean).join("\n");
        draft.pending = draft.pending.filter((p) => p.id !== entry.id);
        persist(host, draft);
        editor.value = draft.text;
        renderQueue();
        controls();
        editor.focus();
      };
      row.append(edit);
    }
    outbox.append(row);
  }
}

function openHost(button) {
  if (active === button.dataset.host) return;
  stream?.close();
  if (shown) {
    cache.set(active, { shown, nodes: Array.from(turns.children), top: log.scrollTop, follow });
    if (cache.size > 5) cache.delete(cache.keys().next().value);
  }
  active = button.dataset.host;
  const label = button.firstChild.textContent;
  toggle.querySelector("span").textContent = label;
  toggle.setAttribute("aria-label", "open directory, current agent " + label);
  snapshot = undefined;
  document.title = label === "wetware" ? label : label + " · wetware";
  for (const node of hosts) node.setAttribute("aria-pressed", String(node === button));
  if (!drafts.has(active)) drafts.set(active, loadDraft(active));
  editor.disabled = false;
  editor.value = drafts.get(active).text;
  editor.setAttribute("aria-label", "message " + label);
  const saved = cache.get(active);
  cache.delete(active);
  shown = saved?.shown;
  follow = latest.hidden = saved?.follow ?? true;
  turns.replaceChildren(...(saved?.nodes || []));
  renderQueue();
  if (saved) log.scrollTop = follow ? log.scrollHeight : saved.top;
  controls();
  const source = (stream = new EventSource("/events/" + active));
  source.onerror = () => {
    if (stream !== source) return;
    snapshot = undefined;
    for (const host of hosts) host.querySelector("small").textContent = "reconnecting";
    drafts.get(active).notice = "reconnecting";
    controls();
  };
  source.onmessage = (event) => {
    if (stream !== source) return;
    const [statuses, next] = JSON.parse(event.data);
    for (const host of hosts) {
      const small = host.querySelector("small"),
        label = activity(statuses[host.dataset.host]);
      if (small.textContent !== label) small.textContent = label;
    }
    const draft = drafts.get(active);
    if (draft.notice === "reconnecting") draft.notice = "";
    snapshot = next;
    const remaining = draft.pending.filter((p) => !next.consumed?.includes(p.id));
    for (const p of remaining)
      if (next.runtime && p.runtime !== next.runtime) p.state = "uncertain";
    if (remaining.length !== draft.pending.length) {
      draft.pending = remaining;
      persist(active, draft);
    }
    renderQueue();
    controls();
    render();
  };
}

editor.oninput = () => {
  const draft = drafts.get(active);
  draft.text = editor.value;
  draft.notice = "";
  persist(active, draft);
  controls();
};
editor.onkeydown = (e) => {
  if (e.key !== "Enter" || e.shiftKey || e.isComposing) return;
  e.preventDefault();
  if (!send.disabled) submit(e.altKey && !followUp.hidden ? "followUp" : "steer");
};
form.onsubmit = (e) => {
  e.preventDefault();
  if (!send.disabled) submit("steer");
};
followUp.onclick = () => submit("followUp");
stop.onclick = () => submit("abort");

async function submit(mode) {
  const host = active,
    draft = drafts.get(host),
    runtime = snapshot.runtime;
  const enhanced = snapshot.controls,
    abort = mode === "abort";
  const entry = {
    id: crypto.randomUUID(),
    runtime,
    text: abort ? "" : editor.value,
    mode,
    state: "sending",
  };
  if (!abort) {
    draft.pending.push(entry);
    draft.text = editor.value = "";
    persist(host, draft);
    renderQueue();
    controls();
  }
  try {
    const body = enhanced
      ? { runtime, id: entry.id, text: entry.text, mode }
      : { runtime, text: entry.text };
    const res = await fetch("/messages/" + host, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(12000),
    });
    if (res.status === 202) {
      if (!enhanced) draft.pending = draft.pending.filter((p) => p.id !== entry.id);
      else entry.state = "queued";
    } else if (res.status === 409) {
      entry.state = "rejected";
      if (abort) draft.notice = "could not stop this turn";
    } else throw Error();
  } catch {
    entry.state = "uncertain";
    if (abort) draft.notice = "stop unconfirmed";
  }
  if (!abort) persist(host, draft);
  if (host === active) {
    renderQueue();
    controls();
  }
}

function navigate() {
  const target = hosts.find((b) => "#" + route(b.dataset.host) === location.hash);
  if (!target && location.hash) {
    stream?.close();
    stream = snapshot = shown = active = undefined;
    turns.replaceChildren(element("article", "agent unavailable"));
    toggle.querySelector("span").textContent = "unavailable";
    editor.value = "";
    editor.disabled = send.disabled = true;
    stop.hidden = followUp.hidden = true;
    outbox.replaceChildren();
    notice.textContent = "";
    for (const b of hosts) b.setAttribute("aria-pressed", "false");
    return;
  }
  openHost(target || hosts[0]);
}
for (const host of hosts)
  host.onclick = () => {
    if (active !== host.dataset.host) {
      history.pushState(null, "", "#" + route(host.dataset.host));
      openHost(host);
    }
    if (mobile.matches) drawer(false);
  };
window.addEventListener("hashchange", navigate);
navigate();
