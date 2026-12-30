import markdownIt from "./markdown.js";
import remend from "./remend.js";
import { api, type Entry } from "./data.js";
const md = markdownIt({ html: false, linkify: false });
export function node<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text = "",
  cls = "",
) {
  const n = document.createElement(tag);
  n.className = cls;
  n.textContent = text;
  return n;
}
export function button(label: string, click: () => void) {
  const b = node("button", label);
  b.type = "button";
  b.onclick = click;
  return b;
}
export function fileAddress(value: string, peer: string) {
  const m = value.match(/^([a-z0-9-]+:)?(\/[^/].*)$/);
  if (!m || /^https?:/i.test(value)) return;
  try {
    return { host: m[1]?.slice(0, -1) ?? peer, path: decodeURIComponent(m[2]) };
  } catch {
    return;
  }
}
const loading = new WeakMap<Element, AbortController>();
function fileLink(
  ref: { host: string; path: string },
  title: string,
  inline = false,
) {
  const wrap = node("span");
  const { path, host } = ref;
  const show = button(title || path, async () => {
    show.disabled = true;
    const controller = new AbortController();
    loading.set(wrap, controller);
    wrap.dataset.loading = "";
    try {
      const r = await api(
        host,
        "files?path=" + encodeURIComponent(path),
        undefined,
        AbortSignal.any([controller.signal, AbortSignal.timeout(120000)]),
      );
      if (
        inline &&
        (!/^image\/(png|jpeg|gif|webp)$/i.test(
          r.headers.get("content-type") || "",
        ) ||
          Number(r.headers.get("content-length") || Infinity) >
            16 * 1024 * 1024)
      ) {
        controller.abort();
        inline = false;
        return;
      }
      const blob = await r.blob();
      if (controller.signal.aborted || !wrap.isConnected) return;
      const url = URL.createObjectURL(blob);
      wrap.dataset.url = url;
      const save = node("a", "save " + path.split("/").pop());
      save.href = url;
      save.download = path.split("/").pop() || "file";
      const close = button("close", () => {
        URL.revokeObjectURL(url);
        delete wrap.dataset.url;
        wrap.replaceChildren(show);
      });
      const action = button("refresh", () => {
        close.click();
        show.click();
      });
      wrap.replaceChildren(save, action, close);
      if (blob.type.startsWith("image/")) {
        const img = node("img");
        img.src = url;
        img.alt = title;
        // Never navigate the trusted application origin to a scriptable SVG.
        const full = button("full size", () => {
          img.style.maxHeight = "none";
          img.style.maxWidth = "none";
        });
        wrap.append(img, full);
      } else if (/^(audio|video)\//.test(blob.type)) {
        const media = node(blob.type.startsWith("audio") ? "audio" : "video");
        media.controls = true;
        media.src = url;
        wrap.append(media);
      } else if (blob.type === "text/html" || blob.type === "application/pdf") {
        const frame = node("iframe");
        frame.sandbox.value = "";
        frame.title = title;
        frame.src = url;
        wrap.append(frame);
      } else if (blob.type.startsWith("text/"))
        wrap.append(node("pre", await blob.text()));
    } catch {
      show.textContent = "unavailable · retry " + title;
    } finally {
      loading.delete(wrap);
      delete wrap.dataset.loading;
      show.disabled = false;
    }
  });
  wrap.append(show);
  if (inline)
    queueMicrotask(() => {
      if (wrap.isConnected) show.click();
    });
  return wrap;
}
function enhance(block: HTMLElement, peer: string) {
  for (const a of block.querySelectorAll<HTMLAnchorElement | HTMLImageElement>(
    "a,img",
  )) {
    const raw = a.getAttribute("href") || a.getAttribute("src") || "";
    const label = a.textContent || a.getAttribute("alt") || raw;
    const file = fileAddress(raw, peer);
    if (file) {
      // Inline only standalone Markdown images from this peer's artifact directory.
      const inline =
        a instanceof HTMLImageElement &&
        file.host === peer &&
        a.parentElement?.tagName === "P" &&
        a.parentElement.childNodes.length === 1 &&
        /^\/(?:home|Users)\/[\w-]+\/Agents\/artifacts\/(?:[\w-][\w.-]*\/)*[\w-][\w.-]*\.(png|jpe?g|webp|gif)$/i.test(
          file.path,
        );
      a.replaceWith(fileLink(file, label, inline));
    } else if (!/^https?:\/\//i.test(raw)) a.replaceWith(node("span", label));
    else if (a instanceof HTMLImageElement) {
      const open = node("a", label || "open image");
      open.href = raw;
      open.target = "_blank";
      open.rel = "noreferrer";
      a.replaceWith(open);
    } else {
      a.target = "_blank";
      a.rel = "noreferrer";
    }
  }
  const walk = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
  const texts: Node[] = [];
  while (walk.nextNode())
    if (!walk.currentNode.parentElement?.closest("a,button,pre,code"))
      texts.push(walk.currentNode);
  for (const t of texts) {
    const text = t.textContent || "";
    let last = 0;
    const parts = document.createDocumentFragment();
    for (const match of text.matchAll(/\b[a-z0-9-]+:\/(?!\/)[^\s<>`]+/g)) {
      const raw = match[0].replace(/[.,;)]$/, "");
      const file = fileAddress(raw, peer);
      if (file) {
        parts.append(text.slice(last, match.index), fileLink(file, raw));
        last = match.index! + raw.length;
      }
    }
    if (last) {
      parts.append(text.slice(last));
      t.parentNode?.replaceChild(parts, t);
    }
  }
  for (const li of block.querySelectorAll("li")) {
    const child = li.firstChild;
    if (child?.nodeType !== Node.TEXT_NODE) continue;
    const m = child.textContent?.match(/^\[([ xX])\] /);
    if (m) {
      const box = node("input");
      box.type = "checkbox";
      box.checked = m[1] !== " ";
      box.disabled = true;
      child.textContent = child.textContent!.slice(4);
      li.prepend(box);
    }
  }
  for (const code of block.querySelectorAll<HTMLElement>("pre code")) {
    const text = code.textContent || "";
    const head = node("div", code.className.replace("language-", ""), "row");
    const copy = button("copy", async () => {
      try {
        await navigator.clipboard.writeText(text);
        copy.textContent = "copied";
      } catch {
        copy.textContent = "copy failed";
      }
    });
    copy.className = "end";
    head.append(copy);
    code.parentElement!.before(head);
    code.replaceChildren();
    for (const part of text
      .split(
        /("[^"\n]*"|'[^'\n]*'|\b(?:let|mut|const|if|else|async|await|function|fn|return|import|from|class|def|true|false|\d+)\b)/g,
      )
      .entries()) {
      const [i, x] = part;
      code.append(
        i % 2
          ? node(
              "span",
              x,
              /^["']/.test(x) ? "str" : /^\d/.test(x) ? "num" : "kw",
            )
          : x,
      );
    }
  }
}
export function release(n: Element) {
  for (const e of n.querySelectorAll("[data-loading]")) loading.get(e)?.abort();
  for (const e of n.querySelectorAll<HTMLElement>("[data-url]"))
    if (e.dataset.url) URL.revokeObjectURL(e.dataset.url);
}
export function renderEntry(entry: Entry, peer: string, old?: HTMLElement) {
  const text = entry.text;
  if (entry.role === "toolResult") {
    const details = node("details", "", entry.failed ? "failed" : "");
    details.append(
      node(
        "summary",
        `${entry.tool} · ${entry.failed ? "failed" : "done"}${entry.duration ? " · " + (entry.duration / 1000).toFixed(1) + "s" : ""}`,
      ),
      node("pre", text),
    );
    if (entry.truncated) details.append(node("small", "excerpt · truncated"));
    return details;
  }
  if (entry.role === "user") return node("article", text, "user");
  const out = old || node("article");
  const tmp = node("template");
  tmp.innerHTML = md.render(entry.id === "live" ? remend(text) : text);
  const blocks = Array.from(tmp.content.children) as HTMLElement[];
  blocks.forEach((block, i) => {
    const prev = out.children[i] as HTMLElement | undefined;
    const raw = block.outerHTML;
    if (prev?.dataset.source === raw) return;
    const box = node("div");
    box.dataset.source = raw;
    box.append(block);
    if (entry.id !== "live") enhance(box, peer);
    if (prev) {
      const left = prev.querySelector("pre")?.scrollLeft;
      release(prev);
      prev.replaceWith(box);
      if (left && box.querySelector("pre"))
        box.querySelector("pre")!.scrollLeft = left;
    } else out.append(box);
  });
  while (out.children.length > blocks.length) out.lastElementChild!.remove();
  return out;
}
