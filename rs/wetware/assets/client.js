export function route(key) {
  return key.startsWith("project:") ? "projects/" + key.slice(8) : "hosts/" + key;
}

export function activity(value) {
  const { state, activity: { jobs = 0, agents = 0 } = {} } =
    typeof value === "string" ? { state: value } : value || {};
  if (!state) return "unavailable";
  const labels = [];
  if (state !== "idle" || !(agents || jobs)) labels.push(state);
  if (agents) labels.push(`${agents} agent${agents === 1 ? "" : "s"}`);
  if (jobs) labels.push(`${jobs} job${jobs === 1 ? "" : "s"}`);
  return labels.join(" · ");
}

// Only drafts and unconfirmed submissions go to disk. History stays in this tab.
export function loadDraft(key) {
  let saved;
  try {
    saved = JSON.parse(localStorage.getItem("wetware:" + route(key)));
  } catch {}
  return {
    text: typeof saved?.text === "string" ? saved.text : "",
    pending: Array.isArray(saved?.pending)
      ? saved.pending
          .filter((p) => typeof p?.text === "string" && typeof p.id === "string")
          .map((p) => ({ ...p, state: p.state === "rejected" ? "rejected" : "uncertain" }))
      : [],
    notice: "",
  };
}

export function persist(key, draft) {
  try {
    const name = "wetware:" + route(key);
    if (!draft.text && !draft.pending.length) localStorage.removeItem(name);
    else localStorage.setItem(name, JSON.stringify({ text: draft.text, pending: draft.pending }));
  } catch {
    draft.notice = "browser storage unavailable. keep this tab open.";
  }
}
