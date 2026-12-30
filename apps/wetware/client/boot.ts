import { node, button } from "./reader.js";
import { api, read, write } from "./data.js";
type Mount = {
  root: HTMLElement;
  host: string;
  id: string;
  signal: AbortSignal;
  api: typeof api;
  action: (name: string, ...args: string[]) => unknown;
  read: typeof read;
  write: typeof write;
};
type Command = (...args: string[]) => unknown;
export const actions = new Map<string, Command>();
export function action(name: string, ...args: string[]) {
  const fn = actions.get(name);
  if (!fn) throw Error("unknown action: " + name);
  return fn(...args);
}
const safe = location.search.includes("rescue");
const active = new Map<string, AbortController>();
const pending = new Map<string, AbortController>();
export type Change = { source: string; revision: number; previous?: string };
export async function mount(
  scope: string,
  root: HTMLElement,
  host: string,
  id: string,
  source: string,
) {
  const previous = active.get(scope);
  const current = new AbortController();
  pending.get(scope)?.abort();
  pending.set(scope, current);
  const container = node("div");
  const url = URL.createObjectURL(
    new Blob([source], { type: "text/javascript" }),
  );
  try {
    const mod = await import(url);
    if (current.signal.aborted) return;
    if (typeof mod.default !== "function")
      throw Error("export a default function");
    const unmount = await mod.default({
      root: container,
      host,
      id,
      signal: current.signal,
      api,
      action,
      read,
      write,
    } satisfies Mount);
    // Navigation or a newer apply can win while an async module starts.
    if (current.signal.aborted) {
      if (typeof unmount === "function") unmount();
      return;
    }
    if (typeof unmount === "function")
      current.signal.addEventListener("abort", unmount, { once: true });
    previous?.abort();
    root.replaceChildren(container);
    active.set(scope, current);
  } catch (err) {
    current.abort();
    throw err;
  } finally {
    if (pending.get(scope) === current) pending.delete(scope);
    URL.revokeObjectURL(url);
  }
}
export function remove(scope: string, root: HTMLElement) {
  pending.get(scope)?.abort();
  pending.delete(scope);
  active.get(scope)?.abort();
  active.delete(scope);
  root.replaceChildren();
}
export const inspect = () => ({
  commands: [...actions.keys()],
  modules: [...active.keys()],
  safe,
});
Object.assign(window, {
  wetware: { inspect, action, actions, read, write, api, mount },
});
const app = document.querySelector<HTMLElement>("#app")!;
async function load() {
  const shell = localStorage.getItem("shell");
  if (safe) {
    app.replaceChildren(
      node("h1", "wetware · recovery"),
      node(
        "p",
        "Start the bundled interface without modifications. Your conversations, drafts and saved code stay intact.",
      ),
      button("disable modifications and restart", () => {
        localStorage.removeItem("shell");
        localStorage.setItem("disabled", "yes");
        location.replace("/");
      }),
      button("restore previous shell", () => {
        localStorage.setItem(
          "shell",
          localStorage.getItem("previous-shell") || "",
        );
        location.replace("/");
      }),
    );
    return;
  }
  if (shell) {
    await mount("shell", app, "", "", shell);
    return;
  }
  const { start } = await import("./client.js");
  await start(app);
}
load().catch((e) => {
  app.replaceChildren(
    node("p", "startup failed · " + e.message),
    button("recover", () => location.assign("/?rescue")),
  );
});
if ("serviceWorker" in navigator && !safe)
  navigator.serviceWorker.register("/worker.js").catch(() => {});
