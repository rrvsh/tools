"use strict";

const hosts = Array.from(document.querySelectorAll("nav button"));
const log = document.querySelector("section");
const form = document.querySelector("form");
const editor = form.querySelector("textarea");
const send = form.querySelector("button");
const notice = form.querySelector("[role=status]");
const drafts = new Map();
let active, stream, snapshot;

function element(tag, text, style) {
  const el = document.createElement(tag);
  el.textContent = text;
  if (style) el.className = style;
  return el;
}

// Model output is untrusted. Build text nodes, never inject rendered HTML.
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

function message({role,text}) {
  if (role === "user") return element("article",text,"user");
  if (role === "output") {
    const details = document.createElement("details");
    details.append(element("summary","command output"),element("pre",text));
    return details;
  }
  const article = document.createElement("article");
  // Only complete fences become copyable, including during streaming.
  const parts = text.split(/^```([^\n`]*)\n([\s\S]*?)\n```[ \t]*$/gm);
  for (let i=0; i<parts.length; i+=3) {
    const inline = parts[i].split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/g);
    for (const [j,s] of inline.entries()) {
      if (j%2===0) article.append(s);
      else if (s.startsWith("`")) article.append(element("code",s.slice(1,-1)));
      else article.append(element("strong",s.slice(2,-2)));
    }
    if (i+2<parts.length) article.append(codeBlock(parts[i+1].trim(),parts[i+2]));
  }
  return article;
}

function controls() {
  const draft = drafts.get(active);
  send.disabled = !editor.value.trim() || draft.sending || !snapshot?.runtime || snapshot.status !== "idle";
  notice.textContent = draft.notice;
}

function openHost(button) {
  stream?.close();
  active = button.dataset.host;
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
    const bottom = !snapshot || log.scrollHeight-log.clientHeight-log.scrollTop < 48;
    if (next.runtime) {
      // Preserve unchanged nodes, including open disclosures and selections.
      next.turns.forEach((turn,i) => {
        const old = snapshot?.turns[i];
        if (old?.role === turn.role && old.text === turn.text) return;
        if (log.children[i]) log.children[i].replaceWith(message(turn));
        else log.append(message(turn));
      });
      while (log.childElementCount>next.turns.length) log.lastElementChild.remove();
      if (bottom) log.scrollTop = log.scrollHeight;
    }
    if (!next.runtime && snapshot?.runtime) log.replaceChildren();
    snapshot = next;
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
for (const host of hosts) host.onclick = () => { if (active !== host.dataset.host) openHost(host); };
openHost(hosts[0]);
