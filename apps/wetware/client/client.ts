import { layout, template, shellExample } from "./interface.js";
import { api, read, selectable, type Snapshot, type Row } from "./data.js";
import { node, button } from "./reader.js";
import { mountVoice } from "./voice.js";
import { actions, mount, remove, type Change } from "./boot.js";
import {
  $,
  dir,
  save,
  storeKey,
  notice,
  drawer,
  form,
  controls,
  callTarget,
  picker,
  refresh,
  create,
  nameForm,
  anchor,
  bottom,
  render,
  openThread,
  activateThread,
  command,
  send,
  log,
  draft,
  dialog,
  menu,
  hosts,
  host,
  id,
  key,
  s,
  follow,
  online,
  earlier,
  prepend,
} from "./chat.js";
const disabled = () => localStorage.getItem("disabled") === "yes";
const modulePath = () => `threads/${id}`;
const projectName = () => localStorage.getItem("membership:" + key) || "";
const storageKey = (scope: string) =>
  scope === "project" ? "project:" + projectName() : scope;

export async function restoreModule(scope: "project" | "global") {
  if (disabled()) return;
  if (scope === "project" && !projectName()) return;
  const code = localStorage.getItem(storageKey(scope));
  if (code) await mount(scope, $(scope), host, id, code);
}
async function install(scope: string, source: string, prev?: Change) {
  if (!["global", "project", "thread", "shell"].includes(scope))
    throw Error("unknown scope");
  const h = host,
    k = id,
    path = modulePath();
  const root = $(scope === "thread" || scope === "shell" ? "local" : scope);
  const storage = storageKey(scope);
  if (scope === "shell") {
    localStorage.setItem("previous-shell", localStorage.getItem(scope) || "");
    if (source) {
      await mount("shell", $("app"), h, k, source);
      localStorage.setItem(scope, source);
    } else {
      localStorage.removeItem(scope);
      location.reload();
    }
    return;
  }
  if (scope === "thread") {
    const old: Change = prev || (await (await api(h, path)).json());
    if (!k || h !== host || k !== id) throw Error("session changed");
    const result = await api(
      h,
      path,
      { ...old, source, previous: old.source },
      undefined,
      "PUT",
    );
    const doc = await result.json();
    if (h !== host || k !== id) return;
    localStorage.removeItem("disabled");
    await activateThread(doc);
    return;
  }
  if (source) await mount(scope, root, h, k, source);
  else remove(scope, root);
  localStorage.setItem("previous-" + storage, localStorage.getItem(storage) || "");
  localStorage.setItem(storage, source);
  localStorage.removeItem("disabled");
}
async function editor(scope: string) {
  const originalKey = key;
  const storage = storageKey(scope);
  const f = form(scope + " · interface code");
  const text = node("textarea");
  text.setAttribute("aria-label", "module source");
  text.placeholder = scope === "shell" ? shellExample : template;
  const status = node("p");
  let old: Change;
  try {
    old =
      scope === "thread"
        ? await (await api(host, modulePath())).json()
        : {
            revision: 0,
            source: localStorage.getItem(storage) || "",
            previous: localStorage.getItem("previous-" + storage) || "",
          };
  } catch {
    f.append("unavailable", button("back", settings));
    return;
  }
  text.value = old.source || "";
  const run = async (code: string) => {
    try {
      if ((scope === "thread" || scope === "project") && originalKey !== key)
        throw Error("session changed");
      await install(scope, code, old);
      dialog.close();
    } catch (e) {
      status.textContent = "not activated · " + String(e);
    }
  };
  f.append(
    node(
      "p",
      "Only install trusted code. It can use every connected machine. Open /?rescue to disable it.",
    ),
    text,
    status,
    button("apply", () => run(text.value)),
    button("example", () => {
      text.value = text.placeholder;
    }),
    button("rollback", () => run(old.previous || "")),
    button("remove", () => run("")),
    button("back", settings),
  );
}
const prefs = [
  ["size", "font size", "24px"],
  ["family", "typeface", "cozette, monospace"],
  ["line", "line height", "1.35"],
  ["width", "reading width", "81ch"],
  ["space", "message spacing", "1.4em"],
  ["rail", "picker width", "25ch"],
  ["wrap", "code wrapping", "pre-wrap"],
  ["sea", "actions", "#86ecd2"],
  ["gold", "your messages", "#e3b873"],
  ["wine", "selection", "#9b2345"],
];
function set(name: string, value: string) {
  if (!prefs.some((p) => p[0] === name)) throw Error("unknown setting");
  document.documentElement.style.setProperty("--" + name, value);
  localStorage.setItem("theme:" + name, value);
}
export function settings() {
  const f = form("settings");
  const row = node("div", "", "row");
  row.append(button("done", () => dialog.close()));
  if (key && online) {
    row.append(
      button("rename", () => nameForm(host, true)),
      button("stop session", async () => {
        if (
          !confirm(
            "Stop this idle Pi session? Its history stays on " + host + ".",
          )
        )
          return;
        try {
          await command("stop");
          dialog.close();
          setTimeout(refresh, 550);
        } catch {
          notice("could not stop · check activity");
          dialog.close();
        }
      }),
    );
  }
  f.append(row);
  const target = callTarget();
  if (target) {
    const selected = key;
    const runtime = target.runtime;
    const calls = button("Use for calls", async () => {
      calls.disabled = true;
      try {
        if (selected !== key || runtime !== s?.runtime)
          throw Error("session changed");
        const reply = await command("useForCalls");
        if (reply.state !== "accepted") throw Error("not confirmed");
        calls.textContent = "Selected for calls";
      } catch {
        calls.textContent = "Calls unavailable · send a message or reload Pi, then retry";
        calls.disabled = false;
      }
    });
    f.append(calls);
  }
  const appearance = node("details");
  appearance.append(node("summary", "appearance · this device"));
  for (const [name, label, example] of prefs) {
    const field = node("label", label + " ");
    const input = node("input");
    input.placeholder = example;
    input.value = localStorage.getItem("theme:" + name) || "";
    input.oninput = () => set(name, input.value);
    field.append(input);
    appearance.append(field);
  }
  appearance.append(
    button("reset", () => {
      for (const [name] of prefs) set(name, "");
      settings();
    }),
  );
  f.append(appearance);
  const tools = node("details");
  tools.append(node("summary", "interface code"));
  if (key) {
    const selected = key;
    const label = node("label", "project · this device ");
    const input = node("input");
    input.placeholder = "music";
    input.value = projectName();
    label.append(input);
    tools.append(label, button("set project", async () => {
      if (selected !== key) return;
      const name = input.value.trim();
      if (name) localStorage.setItem("membership:" + key, name);
      else localStorage.removeItem("membership:" + key);
      remove("project", $("project"));
      settings();
      await restoreModule("project").catch(() => notice("project tools unavailable"));
    }));
    if (projectName()) tools.append(button("project · " + projectName(), () => editor("project")));
  }
  for (const scope of ["thread", "global", "shell"]) {
    if (scope !== "thread" || online)
      tools.append(button(scope, () => editor(scope)));
  }
  tools.append(button("recovery", () => location.assign("/?rescue")));
  f.append(
    tools,
    node(
      "p",
      "Enter · send or steer\nAlt+Enter · follow up\nShift+Enter · new line",
      "muted",
    ),
  );
  if (s) f.append(node("p", s.terminal || s.id, "muted"));
}
export async function start(app: HTMLElement) {
  for (const [name] of prefs)
    set(name, localStorage.getItem("theme:" + name) || "");
  app.innerHTML = layout;
  mountVoice($("resume"));
  menu.id = "picker";
  menu.setAttribute("aria-label", "sessions");
  $("workspace").prepend(menu);
  document.body.append(dialog);
  log.id = "log";
  log.tabIndex = 0;
  log.setAttribute("aria-label", "conversation");
  $("composer").before(log);
  const history = node("div");
  history.id = "history";
  const more = button("earlier messages", async () => {
    const before = earlier[0]?.id || s?.entries[0]?.id,
      k = key;
    if (!before) return;
    more.disabled = true;
    try {
      const page: Snapshot = await (
        await api(
          host,
          `sessions/${id}/snapshot?before=${encodeURIComponent(before)}`,
        )
      ).json();
      if (k === key) {
        prepend(page.entries);
        more.hidden = !page.entries.length;
      }
    } catch {
      notice("could not load earlier messages");
    } finally {
      more.disabled = false;
    }
  });
  more.id = "earlier";
  more.hidden = true;
  log.append(more, history);
  // Images and fonts can finish loading after the transcript was reconciled.
  new ResizeObserver(() => {
    if (follow && !history.querySelector("details[open]:focus-within"))
      bottom();
  }).observe(history);
  draft.id = "draft";
  draft.rows = 1;
  draft.placeholder = "what changed?";
  draft.maxLength = 32000;
  draft.disabled = true;
  draft.setAttribute("aria-label", "message");
  $("quote").after(draft);
  draft.oninput = () => {
    controls();
    void save({ [storeKey("draft")]: draft.value });
  };
  draft.onkeydown = (e) => {
    if (!e.isComposing && e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (!e.repeat) void send(e.altKey ? "followUp" : "steer");
    }
  };
  $("sessions").onclick = () => drawer(!menu.getClientRects().length);
  $("cover").onclick = () => drawer(false);
  $("options").onclick = settings;
  $("latest").onclick = bottom;
  $("send").onclick = () => send();
  $("follow").onclick = () => send("followUp");
  $("abort").onclick = () =>
    command("abort").catch(() =>
      notice("turn changed · check before stopping"),
    );
  $("resume").onclick = () => {
    const row = dir.get(host)?.find((r) => r.id === id);
    if (row)
      void create(host, row.name, id).catch(() =>
        notice("unable to resume · refresh sessions"),
      );
  };
  log.onscroll = () => {
    const atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 36;
    setReading(atEnd);
    $("latest").hidden = atEnd;
  };
  document.addEventListener("selectionchange", () => {
    if (getSelection()?.isCollapsed) render();
  });
  document.addEventListener("keydown", (e) => {
    if (dialog.open || e.isComposing) return;
    if (e.key === "Escape") {
      drawer(false);
      draft.focus();
    }
    if (e.altKey && e.key === "ArrowLeft") {
      e.preventDefault();
      drawer(true);
    }
  });
  window.onpagehide = () => {
    if (key) void save({ [storeKey("position")]: follow ? null : anchor() });
  };
  window.onhashchange = openThread;
  window.ononline = refresh;
  const handlers: Record<string, (...args: string[]) => unknown> = {
    send: (text, mode) => {
      if (text !== undefined) draft.value = text;
      return send(mode === "followUp" ? "followUp" : "steer");
    },
    quote: (text) => {
      if (!text) return;
      draft.value +=
        text
          .split("\n")
          .map((line) => "> " + line)
          .join("\n") + "\n\n";
      draft.dispatchEvent(new Event("input"));
      draft.focus();
    },
    rename: (name) => command("rename", name),
    abort: () => command("abort"),
    stop: () => command("stop"),
    useForCalls: () => command("useForCalls"),
    sessions: () => dir,
    select: (k) => (location.hash = k),
    create,
    settings,
    refresh,
    install: (scope, code) => install(scope, code),
    set,
    latest: bottom,
    snapshot: () => s,
  };
  for (const [name, handler] of Object.entries(handlers))
    actions.set(name, handler);
  await Promise.all(
    hosts.map(async (h) =>
      dir.set(h, ((await read<Row[]>("list:" + h)) || []).filter(selectable)),
    ),
  );
  picker();
  controls();
  if (!location.hash && localStorage.getItem("last"))
    window.history.replaceState(null, "", "#" + localStorage.getItem("last")!);
  void openThread();
  refresh();
  setInterval(refresh, 15000);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) refresh();
  });
  void restoreModule("global").catch(() => notice("global tools unavailable"));
}
import { setReading } from "./chat.js";
