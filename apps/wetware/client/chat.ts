import {
  api,
  read,
  write,
  watch,
  Failure,
  outstanding,
  selectable,
  type Row,
  type Pending,
  type Snapshot,
  type Directory,
  type Entry,
} from "./data.js";
import { node, button, renderEntry, release } from "./reader.js";
import { mount, remove, type Change } from "./boot.js";
import { settings, restoreModule } from "./client.js";
import { syncVoice } from "./voice.js";
export const local = location.hostname.split(".")[0];
const $ = <T extends HTMLElement = HTMLElement>(id: string) =>
  document.getElementById(id) as T;
const dir = new Map<string, Row[]>();
const available = new Set<string>();
export let hosts: string[] = JSON.parse(
    localStorage.getItem("hosts") || JSON.stringify([local]),
  ),
  host = "",
  id = "",
  key = "",
  s: Snapshot | undefined,
  online = false,
  channel: AbortController | undefined,
  follow = true,
  earlier: Entry[] = [],
  pending: Pending[] = [],
  first = true;
export function setReading(value: boolean) {
  follow = value;
}
export function prepend(page: Entry[]) {
  earlier = [...page, ...earlier];
  follow = false;
  render();
}
const mobile = matchMedia("(max-width:52rem)");
export const log = node("section"),
  draft = node("textarea"),
  dialog = node("dialog"),
  menu = node("nav");
const storeKey = (field: string, k = key) => field + ":" + k;
const save = (records: Record<string, unknown>) =>
  write(records).catch(() => notice("not saved · check device storage"));
function notice(text: string) {
  $("notice").textContent = text;
}
mobile.addEventListener("change", () => {
  const visible = !!menu.getClientRects().length;
  $("pane").inert = visible && mobile.matches;
  $("sessions").setAttribute("aria-expanded", String(visible));
});
function drawer(on: boolean) {
  $("workspace").classList.toggle("open", on);
  $("workspace").classList.toggle("closed", !on);
  $("pane").inert = on && mobile.matches;
  $("sessions").setAttribute("aria-expanded", String(on));
  if (on)
    menu
      .querySelector<HTMLButtonElement>("[aria-current=true],button")
      ?.focus();
  else $("sessions").focus();
}
function form(title: string) {
  dialog.replaceChildren(node("h2", title));
  dialog.setAttribute("aria-label", title);
  if (!dialog.open) dialog.showModal();
  const f = node("form");
  dialog.append(f);
  f.onsubmit = (e) => e.preventDefault();
  return f;
}
export function callTarget() {
  if (
    online &&
    host === "nemesis" &&
    /^[0-9a-f]{32}$/.test(id) &&
    s?.terminal === "ww-" + id &&
    !s.conflict &&
    s.state !== "saved"
  ) return s;
}
function controls() {
  syncVoice(callTarget());
  const busy = !!s && s.state !== "idle" && s.state !== "background";
  $("send").textContent = busy ? "steer" : "send";
  for (const name of ["send", "follow"])
    $<HTMLButtonElement>(name).disabled = !online || !draft.value.trim();
  $("follow").hidden = !busy;
  $("abort").hidden = !online || !s?.turn;
  $("activity").textContent = online
    ? s?.tools.map((t) => t.name).join(" · ") || (busy ? s!.state : "")
    : key
      ? "offline · draft only"
      : "";
  draft.style.height = "auto";
  draft.style.height = draft.scrollHeight + "px";
}
function title(row: Row) {
  return row.name || row.id.slice(0, 10);
}
function picker() {
  const activeEl = document.activeElement as HTMLElement;
  const target = activeEl?.dataset.key;
  const frag = document.createDocumentFragment();
  const nav = node("header", "sessions");
  const close = button("‹", () => drawer(false));
  close.setAttribute("aria-label", "close sessions");
  nav.append(close);
  frag.append(nav);
  const recent = [] as HTMLElement[];
  for (const h of hosts.toSorted(
    (a, b) => Number(available.has(b)) - Number(available.has(a)),
  )) {
    const rows = dir.get(h) || [];
    const heading = node("h2", h);
    if (available.has(h)) {
      const add = button("+", () => nameForm(h));
      add.setAttribute("aria-label", "new session on " + h);
      heading.append(add);
    } else heading.append(node("small", "unavailable"));
    const group = node("section");
    frag.append(group);
    group.append(heading);
    if (available.has(h) && !rows.length)
      group.append(node("small", "no sessions"));
    for (const row of rows) {
      const k = h + "/" + row.id;
      const item = button(title(row), () => {
        if (row.conflict) {
          const f = form(title(row) + " · " + h);
          f.append(
            node(
              "p",
              "Multiple Pi processes claim this history. Sending is blocked until the duplicate is resolved.",
            ),
          );
          for (const peer of rows.filter((r) => r.id === row.id)) {
            f.append(
              node(
                "p",
                [
                  peer.terminal,
                  "PID " + peer.pid,
                  peer.pid === row.pid ? "selected" : "",
                ]
                  .filter(Boolean)
                  .join(" · "),
              ),
            );
          }
          f.append(button("close", () => dialog.close()));
          return;
        }
        if (key === k) {
          drawer(false);
          return;
        }
        location.hash = k;
      });
      item.dataset.key = row.conflict ? k + ":" + row.pid : k;
      item.className = "session";
      item.setAttribute("aria-current", String(k === key));
      const info = [
        row.conflict
          ? "writer conflict · " + (row.terminal || row.pid)
          : !available.has(h)
            ? "cached"
            : row.state === "idle"
              ? ""
              : row.state,
        row.jobs ? row.jobs + " jobs" : "",
        row.agents ? row.agents + " agents" : "",
      ]
        .filter(Boolean)
        .join(" · ");
      item.append(node("small", info || "idle"));
      if (row.state === "saved") recent.push(item);
      else group.append(item);
    }
  }
  if (recent.length) {
    const d = node("details");
    d.open = menu.querySelector("details")?.open ?? false;
    d.append(node("summary", "recent"), ...recent);
    frag.append(d);
  }
  const foot = node("footer");
  foot.append(
    button("refresh", () => refresh()),
    button("settings", settings),
  );
  frag.append(foot);
  menu.replaceChildren(frag);
  if (target)
    Array.from(menu.querySelectorAll("button"))
      .find((b) => b.dataset.key === target)
      ?.focus({ preventScroll: true });
}
const polling = new Set<string>();
async function discover(h: string) {
  if (polling.has(h)) return;
  polling.add(h);
  try {
    const data: Directory = await (
      await api(h, "sessions", undefined, AbortSignal.timeout(4000))
    ).json();
    data.sessions = data.sessions.filter(selectable);
    available.add(h);
    dir.set(h, data.sessions);
    if (h === local) {
      const known = data.origins.map(
        (origin) => new URL(origin).hostname.split(".")[0],
      );
      if (known.join() !== hosts.join()) {
        hosts = known;
        localStorage.setItem("hosts", JSON.stringify(known));
        for (const peer of hosts) if (peer !== local) void discover(peer);
      }
    }
    await save({ ["list:" + h]: data.sessions });
    if (h === host) {
      const row = data.sessions.find((v) => v.id === id);
      if (row?.conflict) {
        channel?.abort();
        online = false;
        first = true;
        notice("multiple writers · sending suspended");
        controls();
      } else if (row?.state === "saved") {
        online = false;
        $("resume").hidden = false;
        controls();
      } else if (row) {
        if (channel?.signal.aborted) {
          // Reconnecting transport must not execute newly saved JavaScript.
          channel = new AbortController();
          void connect(channel.signal);
        }
        if (channel && !draft.disabled && !document.hidden) void refreshThread(channel.signal);
        $("thread-title").textContent = title(row);
        $("resume").hidden = true;
      }
    }
  } catch {
    available.delete(h);
  } finally {
    polling.delete(h);
    picker();
  }
}
function refresh() {
  hosts.forEach((h) => void discover(h));
}
async function create(h: string, name: string, resume?: string) {
  const request = crypto.randomUUID();
  const result = await (
    await api(h, "sessions", { name, request, resume })
  ).json();
  await discover(h);
  if (key === h + "/" + result.id) await openThread();
  else location.hash = h + "/" + result.id;
  return result;
}
function nameForm(h: string, rename = false) {
  const f = form((rename ? "rename" : "new session") + " · " + h);
  const input = node("input");
  input.placeholder = "field-notes";
  input.required = true;
  input.pattern = "[a-zA-Z0-9_\\-]{1,96}";
  input.setAttribute("aria-label", "session name");
  if (rename) input.value = s?.name || "";
  const go = node("button", rename ? "rename" : "start", "primary");
  const status = node("p");
  f.append(
    input,
    go,
    button("cancel", () => dialog.close()),
    status,
  );
  input.focus();
  f.onsubmit = async (e) => {
    e.preventDefault();
    go.disabled = true;
    try {
      if (rename) await command("rename", input.value);
      else await create(h, input.value);
      dialog.close();
    } catch {
      status.textContent = "could not complete · refresh and check the name";
      go.disabled = false;
    }
  };
}
function anchor() {
  const rect = log.getBoundingClientRect();
  const el = Array.from(log.querySelectorAll<HTMLElement>("[data-entry]")).find(
    (n) => n.getBoundingClientRect().bottom > rect.top,
  );
  const call = el?.matches("details[open]")
    ? Array.from(el.querySelectorAll<HTMLElement>("[data-call]")).find(
        (row) =>
          row.getBoundingClientRect().top <= rect.top &&
          row.getBoundingClientRect().bottom > rect.top,
      )
    : undefined;
  return el
    ? {
        id: el.dataset.entry,
        call: call?.dataset.call,
        y: (call || el).getBoundingClientRect().top - rect.top,
      }
    : null;
}
function restore(pos: ReturnType<typeof anchor>) {
  if (!pos) return;
  const call =
    pos.call &&
    Array.from(
      log.querySelectorAll<HTMLElement>("details[open] [data-call]"),
    ).find((row) => row.dataset.call === pos.call);
  const el =
    call ||
    Array.from(log.querySelectorAll<HTMLElement>("[data-entry]")).find(
      (n) => n.dataset.entry === pos.id,
    );
  if (el)
    log.scrollTop +=
      el.getBoundingClientRect().top - log.getBoundingClientRect().top - pos.y;
}
function bottom() {
  log.scrollTop = log.scrollHeight;
  follow = true;
  $("latest").hidden = true;
}
function reading() {
  const sel = getSelection();
  return sel && !sel.isCollapsed && log.contains(sel.anchorNode);
}
function render() {
  if (reading()) return;
  const pos = anchor();
  const history = $("history");
  const entries = [...earlier, ...(s?.entries || [])];
  if (s?.streaming)
    entries.push({ role: "assistant", text: s.streaming, id: "live" });
  const queued = s?.queue || [];
  for (const p of [
    ...queued,
    ...pending.filter((p) => !queued.some((q) => p.request === q.request)),
  ])
    entries.push({
      role: "user",
      text: p.text,
      id: p.request,
      request: p.request,
    });
  // A page boundary can move the first call of an expanded group.
  const expanded = new Set(
    Array.from(
      history.querySelectorAll<HTMLElement>("details.tool[open] [data-call]"),
      (row) => row.dataset.call,
    ),
  );
  const calls = new Map(
    Array.from(
      history.querySelectorAll<HTMLDetailsElement>("[data-call]"),
      (row) => [row.dataset.call, row],
    ),
  );
  const focused = history.contains(document.activeElement)
    ? (document.activeElement as HTMLElement)
    : null;
  const old = new Map(
    Array.from(history.children).map((n) => [
      (n as HTMLElement).dataset.entry,
      n as HTMLElement,
    ]),
  );
  let cursor = history.firstElementChild;
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    const batch: Entry[] = [];
    if (entry.role === "toolResult") {
      batch.push(entry);
      while (entries[index + 1]?.role === "toolResult")
        batch.push(entries[++index]);
    }
    const eid = entry.request || entry.id;
    const prev = old.get(eid);
    old.delete(eid);
    const p =
      entry.id === entry.request
        ? [...queued, ...pending].find((q) => q.request === eid)
        : undefined;
    const label = p
      ? p.failed
        ? "delivery unconfirmed"
        : p.state || "queued " + (p.mode === "followUp" ? "follow-up" : "steer")
      : "";
    const version = batch.length
      ? JSON.stringify(batch.map((call) => call.id))
      : entry.id === "live"
        ? entry.text
        : entry.id + label;
    let el = prev;
    if (!el || el.dataset.version !== version) {
      if (batch.length) {
        const group = node("details", "", "tool");
        const failures = batch.filter((call) => call.failed).length;
        const seconds =
          batch.reduce((sum, call) => sum + (call.duration || 0), 0) / 1000;
        const summary = [
          batch.length + (batch.length === 1 ? " tool call" : " tool calls"),
        ];
        if (failures) summary.push(failures + " failed");
        if (seconds) summary.push(Number(seconds.toFixed(1)) + "s");
        group.classList.toggle("failed", !!failures);
        group.open = batch.some((call) => expanded.has(call.id));
        const heading =
          focused?.matches(".tool > summary") &&
          batch.some((call) =>
            focused.parentElement?.contains(calls.get(call.id) ?? null),
          )
            ? focused
            : node("summary");
        heading.textContent = summary.join(" · ");
        group.append(heading);
        const list = node("div");
        for (const call of batch) {
          const row = calls.get(call.id) || renderEntry(call, host);
          row.dataset.call = call.id;
          list.append(row);
        }
        group.append(list);
        el = group;
      } else
        el = renderEntry(entry, host, entry.id === "live" ? prev : undefined);
      el.dataset.entry = eid;
      el.dataset.version = version;
      if (label) el.append(node("small", label));
      if (!batch.length && entry.truncated)
        el.append(node("small", "excerpt · truncated"));
      if (p && ["not sent", "delivery unconfirmed"].includes(label))
        el.append(
          button("edit", () => {
            if (
              !confirm(
                "Check the log first. Move this message back to the draft?",
              )
            )
              return;
            draft.value = [draft.value, p.text].filter(Boolean).join("\n");
            pending = pending.filter((q) => q.request !== eid);
            void save({
              [storeKey("pending")]: pending,
              [storeKey("draft")]: draft.value,
            });
            render();
            controls();
          }),
        );
      if (prev && el !== prev) {
        release(prev);
        prev.replaceWith(el);
        if (cursor === prev) cursor = el;
      }
    }
    if (el !== cursor) history.insertBefore(el, cursor);
    cursor = el.nextElementSibling;
  }
  for (const el of old.values()) {
    release(el);
    el.remove();
  }
  if (focused?.isConnected && document.activeElement !== focused)
    focused.focus({ preventScroll: true });
  $("earlier").hidden = entries.length < 100 || !online;
  controls();
  if (follow) bottom();
  else restore(pos);
}
function receive(snapshot: Snapshot) {
  if (snapshot.id !== id) return;
  if (s?.runtime === snapshot.runtime && snapshot.seq < s.seq) return;
  if (
    s &&
    s.leaf !== snapshot.leaf &&
    !snapshot.entries.some((e) => e.id === s?.entries.at(-1)?.id)
  )
    earlier = [];
  s = snapshot;
  online = true;
  // Selection can defer rendering, but not a runtime change during a call.
  syncVoice(callTarget());
  pending = outstanding(pending, s);
  $("thread-title").textContent = title(s);
  $("resume").hidden = true;
  if (first) {
    notice("");
    first = false;
  }
  void save({
    [storeKey("snapshot")]: { ...s, streaming: "", saved: Date.now() },
    [storeKey("pending")]: pending,
  });
  render();
}
async function connect(signal: AbortSignal) {
  let delay = 600;
  while (!signal.aborted) {
    try {
      await watch(host, id, signal, (next) => {
        if (!signal.aborted) {
          receive(next);
          delay = 600;
        }
      });
    } catch (e) {
      if (signal.aborted) return;
      if (e instanceof Failure && e.status === 409) {
        channel?.abort();
        notice("writer conflict · review both branches before sending");
        online = false;
        controls();
        return;
      }
    }
    if (signal.aborted) return;
    online = false;
    first = true;
    controls();
    try {
      const snap = await (
        await api(
          host,
          `sessions/${id}/snapshot`,
          undefined,
          AbortSignal.any([signal, AbortSignal.timeout(3500)]),
        )
      ).json();
      if (!signal.aborted) receive(snap);
    } catch {}
    await new Promise((r) => setTimeout(r, delay));
    delay = Math.min(delay * 2, 15000);
  }
}
const threadStyle = document.createElement("style");
threadStyle.id = "thread-style";
let threadRevision = -1;
let threadSource = "";
export async function activateThread(doc: Change & { css?: string }) {
  if (doc.revision <= threadRevision || localStorage.getItem("disabled") === "yes") return;
  threadRevision = doc.revision;
  threadStyle.textContent = typeof doc.css === "string" ? doc.css : "";
  const code = typeof doc.source === "string" ? doc.source : "";
  // CSS-only updates must not reset a running editor or its undo history.
  if (code === threadSource) return;
  threadSource = code;
  if (code) await mount("thread", $("local"), host, id, code);
  else remove("thread", $("local"));
}
async function refreshThread(signal: AbortSignal) {
  if (localStorage.getItem("disabled") === "yes" || !id) return;
  try {
    const response = await api(
      host,
      "threads/" + id + "?since=" + threadRevision,
      undefined,
      AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    );
    const doc = await response.json();
    if (!signal.aborted) await activateThread(doc);
  } catch {
    if (!signal.aborted) notice("thread tools unavailable");
  }
}
async function openThread() {
  const next = location.hash.slice(1);
  if (!/^[a-z0-9-]+\/[a-zA-Z0-9_-]+$/.test(next)) {
    drawer(true);
    return;
  }
  if (key) void save({ [storeKey("position")]: follow ? null : anchor() });
  channel?.abort();
  const signal = (channel = new AbortController()).signal;
  key = next;
  [host, id] = key.split("/");
  localStorage.setItem("last", key);
  online = false;
  s = undefined;
  pending = [];
  first = true;
  earlier = [];
  follow = true;
  threadStyle.textContent = "";
  threadRevision = -1;
  threadSource = "";
  remove("project", $("project"));
  document.head.append(threadStyle);
  remove("thread", $("local"));
  release(log);
  $("history").replaceChildren();
  $("empty").hidden = true;
  $("resume").hidden = true;
  draft.disabled = true;
  draft.value = "";
  $("thread-title").dataset.host = host;
  $("thread-title").textContent = host;
  notice("connecting");
  if (mobile.matches) drawer(false);
  picker();
  controls();
  const [text, cached, queue, position] = await Promise.all([
    read<string>(storeKey("draft")),
    read<Snapshot & { saved: number }>(storeKey("snapshot")),
    read<Pending[]>(storeKey("pending")),
    read<ReturnType<typeof anchor>>(storeKey("position")),
  ]);
  if (signal.aborted) return;
  draft.value = text || "";
  draft.disabled = false;
  pending = (queue || []).map((p) => ({
    ...p,
    state: p.state === "not sent" ? p.state : "delivery unconfirmed",
  }));
  s = cached;
  if (cached) {
    $("thread-title").textContent = title(cached);
    notice("cached · " + new Date(cached.saved).toLocaleString());
  } else notice("no cached messages");
  render();
  if (position) {
    follow = false;
    restore(position);
  }
  void connect(signal);
  void discover(host);
  void restoreModule("project").catch(() => notice("project tools unavailable"));
  void refreshThread(signal);
}
async function command(op: string, text?: string) {
  if (!s || !online) throw Error("not connected");
  const result = await api(host, `sessions/${id}/commands`, {
    op,
    text,
    request: crypto.randomUUID(),
    runtime: s.runtime,
    turn: s.turn,
  });
  refresh();
  return result.json();
}
export {
  $,
  dir,
  save,
  storeKey,
  notice,
  drawer,
  form,
  controls,
  picker,
  refresh,
  create,
  nameForm,
  anchor,
  bottom,
  render,
  openThread,
  command,
};
export async function send(mode: "steer" | "followUp" = "steer") {
  if (!s || !online || !draft.value.trim()) return;
  const k = key,
    target = host,
    session = id,
    leaf = s.leaf;
  const item: Pending = {
    request: crypto.randomUUID(),
    text: draft.value,
    runtime: s.runtime,
    mode,
    state: "sending",
  };
  pending.push(item);
  draft.value = "";
  render();
  try {
    await write({ [storeKey("pending")]: pending, [storeKey("draft")]: "" });
  } catch {
    if (k === key) {
      pending = pending.filter((x) => x !== item);
      draft.value = [item.text, draft.value].filter(Boolean).join("\n");
      render();
      notice("storage failed · not sent");
    }
    return;
  }
  try {
    const r = await api(target, `sessions/${session}/commands`, {
      ...item,
      op: "send",
      leaf,
    });
    const res = await r.json();
    item.state =
      res.state === "queued"
        ? mode === "followUp"
          ? "queued follow-up"
          : "queued steer"
        : "delivery unconfirmed";
  } catch (e) {
    item.state =
      e instanceof Failure && e.status === 409
        ? "not sent"
        : "delivery unconfirmed";
  }
  if (key === k) {
    await save({ [storeKey("pending")]: pending });
    render();
  }
}
