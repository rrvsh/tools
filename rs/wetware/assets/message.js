import markdownIt from "./markdown.js";
import remend from "./remend.js";

export function element(tag, text, style) {
  const el = document.createElement(tag);
  el.textContent = text;
  if (style) el.className = style;
  return el;
}

// No raw HTML. Parse in an inert template and approve URLs before attaching nodes.
const markdown = markdownIt({ html: false });
markdown.renderer.rules.image = (tokens, i) => {
  const image = tokens[i],
    escape = markdown.utils.escapeHtml;
  return (
    '<a data-image href="' + escape(image.attrGet("src")) + '">' + escape(image.content) + "</a>"
  );
};
markdown.renderer.rules.fence = (tokens, i) => {
  const token = tokens[i],
    escape = markdown.utils.escapeHtml;
  return (
    '<pre data-language="' +
    escape(token.info.trim().split(/\s/)[0]) +
    '">' +
    escape(token.content) +
    "</pre>"
  );
};

function link(node, active) {
  const raw = node.getAttribute("href");
  if (/^https?:\/\//i.test(raw)) {
    node.target = "_blank";
    node.rel = "noopener noreferrer";
    return;
  }
  let path;
  try {
    path = decodeURIComponent(raw);
  } catch {
    path = "";
  }
  if (!path.startsWith("/") || !path.includes("/Agents/artifacts/")) {
    node.replaceWith(node.textContent);
    return;
  }
  const url = active === null ? "/components/" + path.split("/").pop() : "/file/" + active + "?" + new URLSearchParams({ path });
  const reference = node.outerHTML;
  node.dataset.reference = reference;
  node.href = url;
  const ext = path.split(".").pop().toLowerCase();
  const label = node.textContent || path.split("/").pop();
  if (["png", "jpg", "jpeg", "gif", "webp"].includes(ext)) {
    const img = new Image();
    img.alt = label;
    img.src = url;
    node.target = "_blank";
    node.rel = "noopener";
    node.replaceChildren(img);
  } else if (["mp4", "webm", "wav", "mp3", "flac", "ogg"].includes(ext)) {
    const media = document.createElement(["mp4", "webm"].includes(ext) ? "video" : "audio");
    media.dataset.reference = reference;
    media.controls = true;
    media.preload = "metadata";
    media.setAttribute("aria-label", label);
    media.src = url;
    node.replaceWith(media);
  } else if (["html", "htm", "pdf"].includes(ext)) {
    const details = document.createElement("details");
    details.dataset.reference = reference;
    details.append(element("summary", label));
    details.ontoggle = () => {
      if (!details.open || details.childElementCount > 1) return;
      const frame = document.createElement("iframe");
      frame.title = label;
      frame.setAttribute("sandbox", "allow-scripts");
      frame.src = url;
      details.append(frame);
    };
    node.replaceWith(details);
  } else node.download = path.split("/").pop();
}

function codeBlock(language, text) {
  const box = document.createElement("figure");
  const header = element("header", language.toLowerCase() || "text");
  const copy = element("button", "copy");
  copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(text);
      copy.textContent = "copied";
      setTimeout(() => (copy.textContent = "copy"), 1800);
    } catch {
      copy.textContent = "retry copy";
    }
  };
  header.append(copy);
  const pre = document.createElement("pre");
  const tokens =
    /("[^"\n]*"|'[^'\n]*'|\b(?:let|var|const|if|else|for|return|fn|def|import|from|function|echo|printf|export|true|false)\b|\b\d+\b)/g;
  for (const [i, part] of text.split(tokens).entries()) {
    if (i % 2 === 0) pre.append(part);
    else
      pre.append(
        element(
          "span",
          part,
          /^\d/.test(part) ? "number" : /^["']/.test(part) ? "string" : "keyword",
        ),
      );
  }
  box.append(header, pre);
  return box;
}

export function message({ role, text, streaming, tool }, old, active) {
  if (role === "user") return element("article", text, "user");
  if (role === "output") {
    const details = document.createElement("details");
    details.append(
      element("summary", tool && tool !== "bash" ? tool + " output" : "command output"),
      element("pre", text),
    );
    return details;
  }
  const article = old || document.createElement("article");
  const template = document.createElement("template");
  template.innerHTML = markdown.render(streaming ? remend(text) : text);
  const blocks = Array.from(template.content.children);
  blocks.forEach((block, i) => {
    const previous = article.children[i],
      source = block.outerHTML;
    if (previous?.source === source) return;
    // Reuse unchanged blocks, including playing media and expanded previews.
    // While a paragraph grows, update its children in place so the browser
    // never detaches an already playing embed or an interactive frame.
    if (previous?.tagName === "P" && block.tagName === "P") {
      const children = Array.from(block.childNodes);
      children.forEach((child, index) => {
        const existing = previous.childNodes[index];
        if (existing?.dataset?.reference === child.outerHTML && child.nodeName === "A") return;
        if (existing?.isEqualNode(child)) return;
        if (existing) existing.replaceWith(child);
        else previous.append(child);
        if (child.nodeName === "A") link(child, active);
        else child.querySelectorAll?.("a").forEach((n) => link(n, active));
      });
      while (previous.childNodes.length > children.length) previous.lastChild.remove();
      previous.source = source;
      return;
    }
    block.querySelectorAll("a").forEach((n) => link(n, active));
    for (const li of block.querySelectorAll("li")) {
      const first = li.firstChild;
      if (first?.nodeType !== Node.TEXT_NODE || !/^\[[ xX]\] /.test(first.data)) continue;
      const check = document.createElement("input");
      check.type = "checkbox";
      check.disabled = true;
      check.checked = first.data[1] !== " ";
      first.deleteData(0, 4);
      li.prepend(check);
    }
    if (block.matches("pre[data-language]")) {
      block = codeBlock(block.dataset.language, block.textContent.replace(/\n$/, ""));
    }
    block.source = source;
    const scroll = previous?.querySelector("pre")?.scrollLeft;
    if (previous) previous.replaceWith(block);
    else article.append(block);
    if (scroll && block.querySelector("pre")) block.querySelector("pre").scrollLeft = scroll;
  });
  while (article.childElementCount > blocks.length) article.lastElementChild.remove();
  return article;
}
