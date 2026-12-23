"use strict";
(() => {
  const {chat,schema} = window.phoneData;
  const defaults = Object.fromEntries(Object.entries(schema).map(([k,s]) => [k,s.default]));
  Object.assign(defaults,{afterSend:"preserve",followAtBottom:true,promptOffset:12,busyEnter:"steer"});
  const md = window.markdownit({html:false,linkify:true});
  const esc = md.utils.escapeHtml;
  const nodes = JSON.parse(Peer.hosts());
  const peers = new Map(), replies = new Map();
  let serial = 0, stream, epoch = 0;
  const route = (host,id) => host + ":" + id;
  function sidebar() {
    return nodes.map(host => {
      const snapshot = peers.get(host);
      if (!snapshot?.sessions) return `<h2><span class="unavailable">${esc(host)} <small data-discovery-incomplete>${esc(snapshot?.error || "connecting")}</small></span></h2>`;
      const rows = snapshot.sessions.map(row => {
        const state = row.state.toLowerCase();
        const marker = row.compacting || state === "working" ? "●" : row.background || row.subagents ? "◆" : "!";
        return `<button aria-controls="chat" data-id="${esc(route(host,row.chat))}" data-state="${esc(state)}" data-jobs="${+row.background}" data-agents="${+row.subagents}" data-compacting="${!!row.compacting}"><span class="marker" aria-hidden="true">${marker}</span><span class="session-title">${esc(row.title)}</span></button>`;
      }).join("");
      return `<h2><button class="host" data-host="${esc(host)}" aria-haspopup="dialog" aria-controls="new-session" aria-label="New Pi session on ${esc(host)}"><span>${esc(host)}${rows ? "" : " <small>no chats</small>"}</span><span aria-hidden="true">+</span></button></h2>${rows}`;
    }).join("");
  }
  function transcript(data) {
    const frame = {busy:data.busy,queue:data.queue,revision:data.revision,preview:md.render(data.live || "")};
    if (Array.isArray(data.messages)) {
      frame.html = (data.more ? '<button id="earlier">↑ Earlier messages</button>' : '') + data.messages.map(turn => {
        const key = esc(String(turn.id || "")), label = turn.label, text = turn.text || "";
        if (label === "Pi") return `<article data-key="${key}" aria-label="Pi"><div class="markdown">${md.render(text)}</div></article>`;
        if (label === "You") return `<article data-key="${key}" class="user" aria-label="You"><div>${esc(text)}</div></article>`;
        return `<details data-key="${key}" data-start="${+turn.start || 0}" data-end="${+turn.end || 0}" data-tool="${!!turn.tool}" data-pending="${!!turn.pending}" data-failed="${!!turn.failed}"><summary>${esc(label.replace(/^> /,""))}</summary><div>${turn.pending ? "Awaiting result" : esc(text)}</div></details>`;
      }).join("");
    }
    return frame;
  }
  // The same app.js owns navigation and reading state. Only its transport is local.
  window.htmx = {process(){},trigger(){}};
  document.querySelector("nav").addEventListener("click", e => {
    const row = e.target.closest("button[data-id]");
    if (!row) return;
    const id = row.dataset.id, target = document.querySelector("#chat");
    const values = {id,host:id.split(":")[0],title:row.querySelector(".session-title").textContent};
    target.innerHTML = chat.replace(/{{ (id|host|title) }}/g, (_,key) => esc(values[key]));
    document.dispatchEvent(new CustomEvent("htmx:afterSwap",{detail:{target}}));
  });
  window.EventSource = class extends EventTarget {
    constructor(path) {
      super(); stream = this;
      const params = new URL(path,location.origin).searchParams;
      this.token = ++epoch;
      this.id = params.get("id") || "";
      Peer.select(this.token,this.id,Number(params.get("count")) || 32);
      queueMicrotask(() => this.emit("sidebar",sidebar()));
      this.timer = setInterval(() => this.emit("heartbeat",""),10000);
    }
    emit(type,data) { if (stream === this) this.dispatchEvent(new MessageEvent(type,{data})); }
    close() { clearInterval(this.timer); if (stream === this) stream = null; }
  };
  window.phoneReceive = (type,key,data) => {
    if (type === "host") {
      peers.set(key,data); stream?.emit("sidebar",sidebar());
    } else if (type === "reply") {
      const resolve = replies.get(key); replies.delete(key);
      resolve?.(new Response(data.body,{status:data.status}));
    } else if (stream?.token === key) {
      if (type === "turn") stream.emit("turn",JSON.stringify(transcript(data)));
      else if (type === "stopped") {
        stream.emit("turn",JSON.stringify({busy:false,queue:[],preview:""}));
        if (history.state?.settings) history.go(-2);
        else history.back();
      } else stream.emit("error","");
    }
  };
  window.fetch = async (path,options = {}) => {
    if (path === "/settings") {
      const {revision,overrides} = JSON.parse(Peer.settings(options.body || ""));
      return new Response(JSON.stringify({revision,overrides,host:"perseus",schema,defaults,effective:{...defaults,...overrides},error:null}));
    }
    if (!/^\/(messages|sessions)\//.test(path)) throw Error("Not a local operation");
    return new Promise((resolve,reject) => {
      const key = ++serial;
      replies.set(key,resolve);
      options.signal?.addEventListener("abort",() => {replies.delete(key); reject(Error("Unconfirmed"));},{once:true});
      Peer.submit(key,path,options.body);
    });
  };
  document.addEventListener("DOMContentLoaded", () => {
    const actions = document.querySelector(".settings-actions");
    const button = document.createElement("button");
    button.textContent = "SSH hosts";
    button.onclick = () => Peer.configure();
    const local = document.createElement("button");
    local.textContent = "Local Pi";
    local.onclick = () => Peer.localSettings();
    actions.prepend(local,button);
    Peer.ready();
  });
})();
