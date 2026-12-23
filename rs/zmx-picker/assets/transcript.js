"use strict";

// Patch stable blocks, especially a growing code block. Replacing the whole
// preview every token would reset horizontal scrolling, selection and focus.
function patchBlocks(container, next) {
  const count = next.childElementCount;
  for (const [i, block] of Array.from(next.children).entries()) {
    const old = container.children[i];
    if (!old) container.append(block);
    else if (old.isEqualNode(block)) continue;
    else if (old.matches("pre") && block.matches("pre") &&
             old.firstElementChild?.matches("code") && block.firstElementChild?.matches("code")) {
      const code = old.firstElementChild;
      const value = block.textContent;
      if (code.firstChild?.nodeType === Node.TEXT_NODE && value.startsWith(code.textContent))
        code.firstChild.appendData(value.slice(code.textContent.length));
      else code.textContent = value;
    } else if (old.matches(".partial") && block.matches(".partial") &&
               old.firstChild && block.textContent.startsWith(old.textContent)) {
      old.firstChild.appendData(block.textContent.slice(old.textContent.length));
    } else old.replaceWith(block);
  }
  while (container.childElementCount > count) container.lastElementChild.remove();
}

function renderPreview(live, state) {
  live.hidden = window.piSettings?.values?.streaming === "final-only" || (!state.preview && !state.live);
  const container = live.firstElementChild;
  if (live.hidden) {
    container.replaceChildren();
    return;
  }
  if (!state.preview) {
    // Older servers provide raw text, never trusted markup.
    container.textContent = state.live;
    return;
  }
  const template = document.createElement("template");
  template.innerHTML = '<div class="markdown">' + state.preview + '</div>';
  prepareFiles(template.content, state);
  prepareMarkdown(template.content);
  const next = template.content.firstElementChild;
  patchBlocks(container, next);
}

function reconcile(reader, state) {
  const history = reader.history;
  const next = document.createElement("template");
  next.innerHTML = state.html;
  prepareFiles(next.content);
  prepareMarkdown(next.content);
  // Older bridges omit turn IDs. Positional keys are local to this snapshot,
  // never evidence that two sliding history windows overlap.
  const turns = Array.from(next.content.children).filter(row => row.matches("article, details"));
  for (const [index, row] of turns.entries()) {
    if (!row.dataset.key) row.dataset.key = "legacy:" + index;
  }
  groupActivity(next.content, state.busy && !state.preview);
  const expanded = new Set(Array.from(history.querySelectorAll(".activity details[open]"), d => d.dataset.key));
  const visible = new Set(Array.from(history.querySelectorAll(".activity[open] details"), d => d.dataset.key));
  for (const row of next.content.querySelectorAll(".activity details")) {
    if (expanded.has(row.dataset.key)) row.open = true;
    if (visible.has(row.dataset.key)) row.closest(".activity").open = true;
  }

  const active = document.activeElement;
  const focus = history.contains(active) && active.matches("summary") ? active.parentElement : null;
  const oldRows = Array.from(history.children).filter(el => el.dataset.key);
  const incoming = Array.from(next.content.children).filter(el => el.dataset.key);
  const existing = new Map(oldRows.map(el => [el.dataset.key, el]));
  if (window.piSettings?.values?.tools === "expanded") {
    for (const row of incoming) {
      if (row.matches(".activity") && !existing.has(row.dataset.key)) row.open = true;
    }
  }
  const first = incoming[0]?.dataset.key.startsWith("legacy:") ? -1 :
    oldRows.findIndex(el => el.dataset.key === incoming[0]?.dataset.key);
  // The server sends a sliding window. Preserve already loaded rows before
  // its leading edge, but don't splice unrelated branches together.
  let prefix = first > 0 && next.content.querySelector("#earlier") ? oldRows.slice(0, first) : [];
  const anchorIndex = prefix.findIndex(el => el.dataset.key === reader.anchor?.key);
  const keep = Math.max(0, 256 - incoming.length);
  if (prefix.length > keep) {
    const start = prefix.length - keep;
    if (anchorIndex >= 0 && anchorIndex < start) {
      const gap = document.createElement("button");
      gap.type = "button";
      gap.id = "gap";
      gap.textContent = "Return to recent messages";
      prefix = [...prefix.slice(Math.max(0,anchorIndex-16), anchorIndex+32),gap];
    } else prefix = prefix.slice(start);
  }
  const earlier = next.content.querySelector("#earlier");
  const rows = earlier ? [earlier,...prefix] : prefix;
  let prompt;
  for (const row of incoming) {
    const old = existing.get(row.dataset.key);
    if (!old && row.matches(".user") && reader.sent && row.firstElementChild.textContent === reader.sent) {
      if (reader.remaining <= 2) prompt = row;
      reader.sent = null;
    }
    if (!old && row.matches('article[aria-label="Pi"]') && reader.anchor?.key === "live")
      reader.anchor.key = row.dataset.key;
    if (old && old.isEqualNode(row)) rows.push(old);
    else rows.push(row);
  }
  const keepNodes = new Set(rows);
  for (const el of Array.from(history.children)) if (!keepNodes.has(el)) el.remove();
  for (const [i, row] of rows.entries()) {
    if (history.children[i] !== row) history.insertBefore(row, history.children[i] || null);
  }
  if (focus && !active.isConnected) {
    const target = Array.from(history.querySelectorAll("details")).find(row =>
      row.dataset.key === focus.dataset.key && row.classList.contains("activity") === focus.classList.contains("activity"));
    target?.firstElementChild.focus({preventScroll:true});
  }
  return prompt;
}
