"use strict";

// One owner for transcript geometry. A scroll event (including one caused by
// layout) can end following, but only an explicit action can start it.
const positions = new Map();

class Reader {
  constructor(id) {
    this.id = id;
    this.log = document.querySelector("#log");
    this.history = this.log.querySelector("#history");
    this.live = this.log.querySelector("#live");
    this.space = this.log.querySelector("#space");
    this.latest = document.querySelector("#latest");
    this.saved = window.piSettings?.values?.rememberPosition === false ? null : positions.get(id);
    // Keep expanded history only while the configured starting size is unchanged.
    this.initialTurns = window.piSettings?.values?.initialTurns || 32;
    this.count = this.saved?.initialTurns === this.initialTurns ? this.saved.count : this.initialTurns;
    this.follow = false;
    this.ready = false;
    this.top = 0;
    this.observer = new ResizeObserver(() => {
      if (this.ready && this.log.isConnected) this.layout();
    });
    for (const element of [this.log, this.history, this.live]) this.observer.observe(element);
    this.log.addEventListener("scroll", () => {
      const prefs = window.piSettings?.values;
      if (!this.ready) return;
      if (this.log.scrollTop < this.top - 1) this.follow = false;
      else if (prefs?.followAtBottom && this.busy && this.remaining <= 2 && this.log.scrollTop > this.top + 1)
        this.follow = true;
      this.remember();
    });
    this.log.addEventListener("wheel", e => {
      if (e.deltaY < 0) this.follow = false;
    }, {passive:true});
    this.log.addEventListener("touchstart", () => { this.follow = false; }, {passive:true});
    this.log.addEventListener("selectstart", () => { this.follow = false; });
    this.log.addEventListener("focusin", e => {
      if (e.target !== this.log) this.follow = false;
    });
    this.log.addEventListener("keydown", e => {
      if (e.target !== this.log || e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return;
      if (e.key === "End") {
        e.preventDefault();
        this.end();
      } else if (["PageUp","Home","ArrowUp"].includes(e.key)) this.follow = false;
    });
    this.log.addEventListener("click", e => {
      const summary = e.target.closest("summary");
      if (!summary) return;
      this.follow = false;
      this.disclosure = {summary, y:summary.getBoundingClientRect().top};
    }, true);
    this.log.addEventListener("toggle", () => {
      if (this.ready) this.layout();
    }, true);
  }

  save() {
    this.observer.disconnect();
    if (!this.ready || window.piSettings?.values?.rememberPosition === false) return;
    // No detached DOM references or conversation text in navigation state.
    positions.delete(this.id);
    positions.set(this.id, {anchor:this.anchor, top:this.top, count:this.count, initialTurns:this.initialTurns});
    if (positions.size > 64) positions.delete(positions.keys().next().value);
  }

  get remaining() {
    return this.log.scrollHeight - this.space.offsetHeight - this.log.clientHeight - this.log.scrollTop;
  }

  // Resolve a character within a text node, not a percentage of the entire
  // document. A change in wrapping above the line must not move the reader.
  line(node, index) {
    const range = document.createRange();
    range.setStart(node, index);
    range.setEnd(node, index + 1);
    return range.getBoundingClientRect();
  }

  remember() {
    this.top = this.log.scrollTop;
    const latest = window.piSettings?.values?.showLatest;
    this.latest.hidden = latest === "never" || (latest !== "always" && this.remaining <= 2);
    const y = this.log.getBoundingClientRect().top;
    const rows = [...this.history.children, this.live];
    const row = rows.find(el => !el.hidden && el.dataset.key && el.getBoundingClientRect().bottom > y + 2);
    if (!row) { this.anchor = null; return; }
    this.anchor = {key:row.dataset.key, offset:row.getBoundingClientRect().top - y};
    if (this.anchor.offset >= 0) return;
    const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    let offset = 0;
    for (let node; (node = walker.nextNode()); offset += node.length) {
      if (!node.length || !node.data.trim() || this.line(node, node.length-1).bottom <= y + 2) continue;
      let lo = 0, hi = node.length-1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (this.line(node, mid).bottom <= y + 2) lo = mid + 1;
        else hi = mid;
      }
      this.anchor.char = offset + lo;
      this.anchor.line = this.line(node, lo).top - y;
      break;
    }
  }

  destination(anchor) {
    // Legacy positions can refer to different turns after the window shifts.
    if (!anchor || anchor.key.startsWith("legacy:")) return;
    const row = anchor.key === "live" ? this.live :
      Array.from(this.history.children).find(el => el.dataset.key === anchor.key);
    if (!row || row.hidden) return;
    const origin = this.log.scrollTop - this.log.getBoundingClientRect().top;
    if (anchor.char != null) {
      const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
      let index = anchor.char;
      for (let node; (node = walker.nextNode()); index -= node.length) {
        if (index >= node.length) continue;
        const rect = this.line(node, index);
        if (rect.height) return origin + rect.top - anchor.line;
        break;
      }
    }
    return origin + row.getBoundingClientRect().top - anchor.offset;
  }

  end() {
    this.follow = this.busy;
    this.promptFloor = null;
    this.space.style.height = "0px";
    this.log.scrollTop = this.log.scrollHeight;
    this.remember();
  }

  layout(prompt) {
    const log = this.log;
    const bottom = log.scrollHeight - this.space.offsetHeight - log.clientHeight;
    let target;
    if (!this.ready) {
      this.ready = true;
      target = this.saved ? this.destination(this.saved.anchor) ?? Math.min(this.saved.top, bottom) : bottom;
    } else if (prompt) {
      const prefs = window.piSettings?.values || {};
      this.follow = !!prefs.followReply;
      this.promptFloor = this.follow ? prompt : null;
      const start = log.scrollTop + prompt.getBoundingClientRect().top - log.getBoundingClientRect().top;
      const free = log.clientHeight - prompt.offsetHeight;
      if (prefs.afterSend === "bottom") target = bottom;
      else if (prefs.afterSend === "preserve") target = this.destination(this.anchor) ?? Math.min(this.top, bottom);
      else if (prefs.afterSend === "center" && free > 0) target = start - free / 2;
      else target = start - Math.min(prefs.promptOffset ?? 12, log.clientHeight / 2)
        + (prefs.longPrompt === "show-start" ? 0 : Math.max(0, 96 - free));
    } else if (this.disclosure?.summary.isConnected) {
      target = log.scrollTop + this.disclosure.summary.getBoundingClientRect().top - this.disclosure.y;
    } else if (this.follow) {
      // Consume the space under an anchored prompt before following the live edge.
      target = this.promptFloor?.isConnected ? Math.max(bottom, this.destination(this.anchor) ?? bottom) : bottom;
    } else {
      target = this.destination(this.anchor) ?? Math.min(this.top, bottom);
    }
    this.disclosure = null;
    // Reserve only the space needed to keep this position. It is consumed by
    // incoming content, never included in Latest or accumulated between turns.
    target = Math.max(0, target);
    const space = Math.max(0, Math.ceil(target - bottom));
    if (space !== this.space.offsetHeight) this.space.style.height = space + "px";
    if (Math.abs(log.scrollTop - target) > 0.5) log.scrollTop = target;
    if (!this.busy) this.follow = false;
    this.remember();
  }
}
