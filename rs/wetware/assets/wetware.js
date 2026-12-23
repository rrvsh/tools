import markdownIt from "./markdown.js";
import remend from "./remend.js";

const directory = document.querySelector("nav");
const toggle = document.querySelector("#directory-toggle");
const main = document.querySelector("main");
const latest = document.querySelector("#latest");
const mobile = matchMedia("(max-width:760px)");
const hosts = Array.from(directory.querySelectorAll("[data-host]"));
const log = document.querySelector("section");
const form = document.querySelector("form");
const editor = form.querySelector("textarea");
const send = form.querySelector("button");
const notice = form.querySelector("[role=status]");
const drafts = new Map();
let active, stream, snapshot, shown;
let follow = true;

function drawer(open) {
  directory.classList.toggle("open",open);
  if (document.hidden) directory.getAnimations().forEach(animation => animation.finish());
  toggle.setAttribute("aria-expanded",String(open));
  main.inert = open;
  if (open) {
    directory.style.setProperty("--bracket",hosts.at(-1).offsetTop + hosts.at(-1).offsetHeight - 20 + "px");
    directory.querySelector('[aria-pressed="true"]').focus();
  } else if (mobile.matches) toggle.focus();
}
toggle.onclick = () => drawer(true);
document.querySelector("#close").onclick = () => drawer(false);
document.addEventListener("click",e => {
  if (directory.classList.contains("open") && !directory.contains(e.target) && !toggle.contains(e.target)) drawer(false);
});
document.addEventListener("keydown",e => {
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
  directory.getAnimations().forEach(animation => animation.finish());
};
let start;
document.addEventListener("touchstart",e => {
  start = e.touches.length === 1 ? e.touches[0] : null;
},{passive:true});
document.addEventListener("touchend",e => {
  if (!mobile.matches || !start) return;
  const end = e.changedTouches[0], dx = end.clientX - start.clientX;
  if (Math.abs(dx) > Math.abs(end.clientY-start.clientY)*2) {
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
  follow = log.scrollHeight-log.clientHeight-log.scrollTop < 24;
  latest.hidden = follow;
};

function element(tag, text, style) {
  const el = document.createElement(tag);
  el.textContent = text;
  if (style) el.className = style;
  return el;
}

// No raw HTML. Parse in an inert template and approve URLs before attaching nodes.
const markdown = markdownIt({html:false});
markdown.renderer.rules.image = (tokens,i) => {
  const image = tokens[i], escape = markdown.utils.escapeHtml;
  return '<a data-image href="' + escape(image.attrGet("src")) + '">' + escape(image.content) + '</a>';
};
markdown.renderer.rules.fence = (tokens,i) => {
  const token = tokens[i], escape = markdown.utils.escapeHtml;
  return '<pre data-language="' + escape(token.info.trim().split(/\s/)[0]) + '">' + escape(token.content) + '</pre>';
};

function link(node) {
  const raw = node.getAttribute("href");
  if (/^https?:\/\//i.test(raw)) {
    node.target = "_blank";
    node.rel = "noopener noreferrer";
    return;
  }
  let path;
  try { path = decodeURIComponent(raw); } catch { path = ""; }
  if (!path.startsWith("/") || !path.includes("/Agents/artifacts/")) {
    node.replaceWith(node.textContent);
    return;
  }
  const url = "/file/" + active + "?" + new URLSearchParams({path});
  const reference = node.outerHTML;
  node.dataset.reference = reference;
  node.href = url;
  const ext = path.split(".").pop().toLowerCase();
  const label = node.textContent || path.split("/").pop();
  if (["png","jpg","jpeg","gif","webp"].includes(ext)) {
    const img = new Image();
    img.alt = label;
    img.src = url;
    node.target = "_blank";
    node.rel = "noopener";
    node.replaceChildren(img);
  } else if (["mp4","webm","wav","mp3","flac","ogg"].includes(ext)) {
    const media = document.createElement(["mp4","webm"].includes(ext) ? "video" : "audio");
    media.dataset.reference = reference;
    media.controls = true;
    media.preload = "metadata";
    media.setAttribute("aria-label",label);
    media.src = url;
    node.replaceWith(media);
  } else if (["html","htm","pdf"].includes(ext)) {
    const details = document.createElement("details");
    details.dataset.reference = reference;
    details.append(element("summary",label));
    details.ontoggle = () => {
      if (!details.open || details.childElementCount > 1) return;
      const frame = document.createElement("iframe");
      frame.title = label;
      frame.setAttribute("sandbox","allow-scripts");
      frame.src = url;
      details.append(frame);
    };
    node.replaceWith(details);
  } else node.download = path.split("/").pop();
}

function codeBlock(language, text) {
  const box = document.createElement("figure");
  const header = element("header",language.toLowerCase() || "text");
  const copy = element("button","copy");
  copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(text);
      copy.textContent = "copied";
      setTimeout(() => copy.textContent = "copy",1800);
    } catch { copy.textContent = "retry copy"; }
  };
  header.append(copy);
  const pre = document.createElement("pre");
  const tokens = /("[^"\n]*"|'[^'\n]*'|\b(?:let|var|const|if|else|for|return|fn|def|import|from|function|echo|printf|export|true|false)\b|\b\d+\b)/g;
  for (const [i,part] of text.split(tokens).entries()) {
    if (i%2 === 0) pre.append(part);
    else pre.append(element("span",part,/^\d/.test(part) ? "number" : /^["']/.test(part) ? "string" : "keyword"));
  }
  box.append(header,pre);
  return box;
}

function message({role,text,streaming},old) {
  if (role === "user") return element("article",text,"user");
  if (role === "output") {
    const details = document.createElement("details");
    details.append(element("summary","command output"),element("pre",text));
    return details;
  }
  const article = old || document.createElement("article");
  const template = document.createElement("template");
  template.innerHTML = markdown.render(streaming ? remend(text) : text);
  const blocks = Array.from(template.content.children);
  blocks.forEach((block,i) => {
    const previous = article.children[i], source = block.outerHTML;
    if (previous?.source === source) return;
    // Reuse unchanged blocks, including playing media and expanded previews.
    // While a paragraph grows, update its children in place so the browser
    // never detaches an already playing embed or an interactive frame.
    if (previous?.tagName === "P" && block.tagName === "P") {
      const children = Array.from(block.childNodes);
      children.forEach((child,index) => {
        const existing = previous.childNodes[index];
        if (existing?.dataset?.reference === child.outerHTML && child.nodeName === "A") return;
        if (existing?.isEqualNode(child)) return;
        if (existing) existing.replaceWith(child);
        else previous.append(child);
        if (child.nodeName === "A") link(child);
        else child.querySelectorAll?.("a").forEach(link);
      });
      while (previous.childNodes.length > children.length) previous.lastChild.remove();
      previous.source = source;
      return;
    }
    block.querySelectorAll("a").forEach(link);
    for (const li of block.querySelectorAll("li")) {
      const first = li.firstChild;
      if (first?.nodeType !== Node.TEXT_NODE || !/^\[[ xX]\] /.test(first.data)) continue;
      const check = document.createElement("input");
      check.type = "checkbox";
      check.disabled = true;
      check.checked = first.data[1] !== " ";
      first.deleteData(0,4);
      li.prepend(check);
    }
    if (block.matches("pre[data-language]")) {
      block = codeBlock(block.dataset.language,block.textContent.replace(/\n$/,""));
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

function reading() {
  const selection = getSelection();
  return !selection.isCollapsed && log.contains(selection.anchorNode);
}

function render() {
  if (!snapshot?.runtime || reading()) return;
  // A new snapshot can arrive before the browser delivers a scroll event.
  if (shown) follow = log.scrollHeight-log.clientHeight-log.scrollTop < 24;
  snapshot.turns.forEach((turn,i) => {
    const old = shown?.turns[i], node = log.children[i];
    if (old?.role === turn.role && old.text === turn.text && old.streaming === turn.streaming) return;
    const article = message(turn,old?.role==="assistant" && turn.role==="assistant" ? node : null);
    if (!node) log.append(article);
    else if (node !== article) node.replaceWith(article);
  });
  while (log.childElementCount > snapshot.turns.length) log.lastElementChild.remove();
  shown = snapshot;
  if (follow) log.scrollTop = log.scrollHeight;
  latest.hidden = follow;
}
document.addEventListener("selectionchange",() => {
  if (shown !== snapshot && !reading()) render();
});
log.addEventListener("load",() => {
  if (follow && !reading()) log.scrollTop = log.scrollHeight;
},true);

function controls() {
  const draft = drafts.get(active);
  send.disabled = !editor.value.trim() || draft.sending || !snapshot?.runtime || snapshot.status !== "idle";
  notice.textContent = draft.notice;
}

function openHost(button) {
  stream?.close();
  active = button.dataset.host;
  toggle.querySelector("span").textContent = active;
  toggle.setAttribute("aria-label","open hosts, current host " + active);
  shown = undefined;
  follow = latest.hidden = true;
  snapshot = undefined;
  document.title = active + " · wetware";
  for (const node of hosts) node.setAttribute("aria-pressed",String(node === button));
  if (!drafts.has(active)) drafts.set(active,{text:"",notice:"",sending:false});
  editor.value = drafts.get(active).text;
  editor.setAttribute("aria-label","message " + active);
  log.replaceChildren();
  controls();
  const source = stream = new EventSource("/events/"+active);
  source.onerror = () => {
    if (stream !== source) return;
    snapshot = undefined;
    for (const host of hosts) host.querySelector("small").textContent = "reconnecting";
    controls();
  };
  source.onmessage = event => {
    if (stream !== source) return;
    const [statuses,next] = JSON.parse(event.data);
    for (const host of hosts) host.querySelector("small").textContent = statuses[host.dataset.host] || "unavailable";
    snapshot = next;
    render();
    controls();
  };
}

editor.oninput = () => {
  const draft = drafts.get(active);
  draft.text = editor.value;
  draft.notice = "";
  controls();
};
editor.onkeydown = e => {
  if (e.key !== "Enter" || e.shiftKey || e.isComposing) return;
  e.preventDefault();
  if (!send.disabled) form.requestSubmit();
};
form.onsubmit = async e => {
  e.preventDefault();
  if (send.disabled) return;
  const host = active, draft = drafts.get(host), text = editor.value;
  draft.sending = true;
  draft.notice = "sending…";
  controls();
  try {
    const res = await fetch("/messages/"+host,{
      method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({runtime:snapshot.runtime,text}),signal:AbortSignal.timeout(12000)
    });
    if (res.status === 202) {
      if (draft.text === text) draft.text = "";
      draft.notice = "";
    } else if (res.status === 409) draft.notice = "not sent. check the agent and try again.";
    else throw Error();
  } catch { draft.notice = "delivery unconfirmed. check the conversation before retrying."; }
  draft.sending = false;
  if (host === active) {
    editor.value = draft.text;
    controls();
  }
};
for (const host of hosts) host.onclick = () => {
  if (active !== host.dataset.host) openHost(host);
  if (mobile.matches) drawer(false);
};
openHost(hosts[0]);
