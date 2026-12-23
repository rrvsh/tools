"use strict";

(() => {
  const dialog = document.querySelector("#settings");
  const picker = document.querySelector("#new-session");
  const rows = new Map(), editing = new Set();
  let snapshot, pending, preview, opener;
  let reading = false, requested = false, syncing = false, failure = "";

  function add(parent, tag, properties = {}) {
    const node = Object.assign(document.createElement(tag), properties);
    parent.append(node);
    return node;
  }

  function button(parent, textContent, onclick) {
    return add(parent, "button", {type:"button", textContent, onclick});
  }

  const header = add(dialog, "header");
  const title = add(header, "h2", {id:"settings-title", className:"wire", textContent:"Settings"});
  dialog.setAttribute("aria-labelledby", title.id);
  button(header, "Close", dismiss).autofocus = true;
  add(dialog, "p", {textContent:"Changes apply to every browser using this interface host."});
  const status = add(dialog, "p", {role:"status"});
  const notice = add(dialog, "p", {role:"alert"});
  const reload = button(dialog, "Discard and reload", () => {
    failure = notice.textContent = "";
    pending = snapshot = null;
    editing.clear();
    render();
    refresh();
  });
  const editor = add(dialog, "div");
  const search = add(editor, "input", {
    type:"search", ariaLabel:"Search settings", placeholder:"e.g. Reading",
    autocomplete:"off", oninput:filter
  });
  const actions = add(editor, "div", {className:"settings-actions"});
  const download = button(actions, "Export", exportSettings);
  const upload = button(actions, "Import", () => file.click());
  const file = add(actions, "input", {type:"file", accept:".json,application/json", hidden:true, onchange:importSettings});
  const resetAll = button(actions, "Reset all", () => showPreview({}, resetAll));
  const list = add(editor, "fieldset");
  const empty = add(editor, "p", {role:"status", textContent:"No matching settings."});
  const confirmation = add(dialog, "div", {hidden:true});
  const heading = add(confirmation, "h3", {tabIndex:-1});
  const explanation = add(confirmation, "p");
  const changes = add(confirmation, "ul");
  const confirmActions = add(confirmation, "div", {className:"settings-actions"});
  button(confirmActions, "Cancel", () => endPreview());
  const replace = button(confirmActions, "Replace overrides", () => endPreview(true));

  function filter() {
    const term = search.value.trim().toLowerCase();
    for (const {row, terms} of rows.values()) row.hidden = !terms.includes(term);
    for (const group of list.children) group.hidden = !group.querySelector(".setting:not([hidden])");
    empty.hidden = !rows.size || !!list.querySelector(".setting:not([hidden])");
  }

  function build(schema) {
    const groups = new Map();
    rows.clear();
    list.replaceChildren();
    for (const [key, spec] of Object.entries(schema)) {
      if (!groups.has(spec.group)) {
        const section = add(list, "section", {className:"scope"});
        add(section, "h3", {textContent:spec.group});
        groups.set(spec.group, section);
      }
      const row = add(groups.get(spec.group), "div", {className:"setting"});
      const label = add(row, "label", {htmlFor:"setting-" + key});
      const name = add(label, "span", {id:label.htmlFor + "-name", textContent:spec.label});
      const detail = add(label, "small", {id:label.htmlFor + "-detail"});
      const input = add(row, spec.options ? "select" : "input", {id:label.htmlFor, name:key});
      input.setAttribute("aria-labelledby", name.id);
      input.setAttribute("aria-describedby", detail.id);
      if (spec.options) {
        for (const value of spec.options) add(input, "option", {value, textContent:value});
      } else if (typeof spec.default === "boolean") {
        input.type = "checkbox";
      } else {
        Object.assign(input, {type:"number", min:spec.min, max:spec.max, required:true,
          inputMode:"numeric", placeholder:"e.g. " + spec.default});
        input.oninput = () => {
          editing.add(key);
          render();
        };
        input.onkeydown = e => {
          if (e.key === "Enter" && !e.isComposing && input.reportValidity()) input.blur();
        };
        // Blur also covers an edit that ended at its original value (no change event).
        input.onblur = () => { if (editing.has(key)) input.onchange(); };
      }
      input.onchange = () => {
        if (!input.validity.valid) return;
        const value = input.type === "checkbox" ? input.checked :
          input.type === "number" ? input.valueAsNumber : input.value;
        edit(key, value);
      };
      const reset = button(row, "Reset", () => {
        input.focus({preventScroll:true});
        edit(key);
      });
      reset.ariaLabel = "Reset " + spec.label;
      const terms = [key, spec.label, spec.group, ...(spec.options || [])].join(" ").toLowerCase();
      rows.set(key, {row, input, detail, reset, terms});
    }
    filter();
  }

  function render() {
    reload.hidden = !failure;
    editor.hidden = !!preview || !snapshot;
    confirmation.hidden = !preview;
    status.textContent = failure ? "Read only." : !snapshot ? "Loading…" :
      pending ? "Saving…" : reading ? "Reading file…" : preview ? "" :
      editing.size ? "Finish editing to save." : "Changes save automatically.";
    if (!snapshot) return;
    list.disabled = !!failure || reading;
    download.disabled = upload.disabled = list.disabled || !!pending || !!editing.size;
    resetAll.disabled = download.disabled || !Object.keys(snapshot.overrides).length;
    const overrides = pending || snapshot.overrides;
    for (const [key, {input, detail, reset}] of rows) {
      const inherited = !Object.hasOwn(overrides, key);
      const value = overrides[key] ?? snapshot.defaults[key];
      if (!editing.has(key)) {
        if (input.type === "checkbox") input.checked = value;
        else if (input.value !== String(value)) input.value = value;
      }
      reset.disabled = inherited && !editing.has(key);
      const range = input.type === "number" ? ` · ${input.min}–${input.max}` : "";
      input.ariaInvalid = String(!input.validity.valid);
      // The control already shows its value. Only repeat the effective value during an edit.
      const source = inherited ? "Inherited" : "Default: " + snapshot.defaults[key];
      const effective = editing.has(key) || value !== snapshot.effective[key] ? " · Effective: " + snapshot.effective[key] : "";
      detail.textContent = source + effective + range +
        (input.validity.valid ? "" : " · Enter a whole number in range or reset.");
    }
  }

  function edit(key, value) {
    if (failure || !snapshot) return;
    editing.delete(key);
    const overrides = pending || snapshot.overrides;
    if (overrides[key] !== value && !(value === snapshot.defaults[key] && !Object.hasOwn(overrides, key))) {
      pending = {...overrides};
      if (value === undefined) delete pending[key];
      else pending[key] = value;
      notice.textContent = "";
    }
    render();
    sync();
  }

  function refresh() {
    // A clean tab can recover after a file repair or network outage. A failed
    // write, however, must remain blocked until the user discards it.
    if (failure && !deferRead()) failure = notice.textContent = "";
    requested = true;
    return sync();
  }

  function deferRead() {
    return pending || editing.size || preview || reading;
  }

  // Send one immutable replacement at a time. Only its acknowledgement can
  // supply the revision for edits made while the request was in flight.
  async function sync() {
    if (syncing || failure) return;
    syncing = true;
    try {
      while (pending || (requested && !deferRead())) {
        const sent = pending;
        if (!sent) requested = false;
        const response = await fetch("/settings", {
          cache:"no-store", signal:AbortSignal.timeout(15000),
          ...(sent && {method:"POST", headers:{"Content-Type":"application/json"},
            body:JSON.stringify({revision:snapshot.revision, overrides:sent})})
        });
        if (!response.ok) {
          const message = await response.text();
          throw new Error(response.status === 409 ? "Settings changed elsewhere. " + message :
            message || `Settings request failed (${response.status}).`);
        }
        const next = await response.json();
        // A GET may have started before a keystroke or import preview.
        if (!sent && deferRead()) {
          requested = true;
          continue;
        }
        if (!snapshot || JSON.stringify(snapshot.schema) !== JSON.stringify(next.schema)) build(next.schema);
        snapshot = next;
        title.textContent = "Settings · " + next.host;
        // The daemon retains valid defaults even when it cannot parse the override file.
        window.piSettings.values = next.effective;
        window.dispatchEvent(new Event("pi-settings"));
        if (next.error) throw new Error(next.error);
        if (sent === pending) pending = null;
        render();
      }
    } catch (error) {
      // Never replay a failed write: the server may already have applied it.
      failure = notice.textContent = error.message || "Could not load settings.";
      preview = null;
      render();
      if (dialog.open) reload.focus();
    } finally {
      syncing = false;
    }
  }

  function exportSettings() {
    const json = JSON.stringify({version:1, overrides:snapshot.overrides}, null, 2);
    const url = URL.createObjectURL(new Blob([json], {type:"application/json"}));
    const link = document.createElement("a");
    link.href = url;
    link.download = "pi-settings.json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function validate(data) {
    const overrides = data?.overrides;
    if (data?.version !== 1 || Object.keys(data).length !== 2 ||
        !overrides || typeof overrides !== "object" || Array.isArray(overrides))
      throw new Error("Expected a version 1 export with only version and overrides.");
    for (const [key, value] of Object.entries(overrides)) {
      if (!Object.hasOwn(snapshot.schema, key)) throw new Error(`Unknown setting: ${key}`);
      const spec = snapshot.schema[key];
      const valid = spec.options ? spec.options.includes(value) : typeof spec.default === "boolean" ?
        typeof value === "boolean" : Number.isInteger(value) && value >= spec.min && value <= spec.max;
      if (!valid) throw new Error(`Invalid value for ${spec.label}.`);
    }
    return overrides;
  }

  async function importSettings() {
    const selected = file.files[0];
    file.value = "";
    if (!selected || upload.disabled) return;
    reading = true;
    render();
    try {
      if (selected.size > 65536) throw new Error("Choose a JSON file up to 64 KiB.");
      const overrides = validate(JSON.parse(await selected.text()));
      if (dialog.open && !failure) showPreview(overrides, upload);
    } catch (error) {
      if (!failure) notice.textContent = "Import failed. " + error.message;
    } finally {
      reading = false;
      render();
      sync();
    }
  }

  function showPreview(overrides, source) {
    preview = {overrides, source};
    notice.textContent = "";
    heading.textContent = source === resetAll ? "Reset all settings?" : "Import preview";
    explanation.textContent = `Replace all overrides on ${snapshot.host}? Omitted settings will inherit their defaults.`;
    changes.replaceChildren();
    for (const [key, spec] of Object.entries(snapshot.schema)) {
      if (snapshot.overrides[key] === overrides[key]) continue;
      const after = overrides[key] ?? `${snapshot.defaults[key]} (inherited)`;
      add(changes, "li", {textContent:`${spec.label}: ${snapshot.effective[key]} → ${after}`});
    }
    replace.disabled = !changes.childElementCount;
    if (replace.disabled) explanation.textContent = "No changes.";
    render();
    heading.focus();
  }

  function endPreview(apply = false) {
    const {overrides, source} = preview;
    preview = null;
    if (apply) pending = overrides;
    render();
    if (dialog.open) (source.disabled ? search : source).focus();
    sync();
  }

  function open(button) {
    if (dialog.open || picker.open || history.state?.newSession) return;
    opener = button;
    if (!history.state?.settings) {
      // As with New session, an outstanding chat swap must not replace this entry.
      window.htmx?.trigger(document.querySelector("nav"), "htmx:abort");
      history.pushState({...history.state, settings:true}, "");
    }
    if (failure && !deferRead()) refresh();
    dialog.showModal();
    dialog.scrollTop = 0;
  }

  function dismiss() {
    dialog.close();
    if (history.state?.settings) history.back();
  }

  document.addEventListener("click", e => {
    const button = e.target.closest("[data-settings]");
    if (button) open(button);
  });
  dialog.oncancel = e => { e.preventDefault(); dismiss(); };
  dialog.onclose = () => {
    if (dialog.open) return;
    if (preview) endPreview();
    // Invalid number inputs cannot be committed. Never let a hidden edit stall updates.
    if (editing.size && !failure) {
      editing.clear();
      render();
      refresh();
    }
    if (!failure) notice.textContent = "";
    if (picker.open) return;
    const fallback = Array.from(document.querySelectorAll("[data-settings]")).find(b => b.getClientRects().length);
    (opener?.getClientRects().length ? opener : fallback)?.focus({preventScroll:true});
  };
  window.addEventListener("popstate", e => {
    if (e.state?.settings) open();
    else if (dialog.open) dialog.close();
  });
  window.piSettings = {values:{}, refresh};
  render();
  if (history.state?.settings) open();
  refresh();
})();
