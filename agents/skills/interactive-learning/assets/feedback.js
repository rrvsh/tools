(() => {
  const pages = new Map();
  const keys = new Set();

  // Validate the whole document before even reading storage. A later duplicate
  // must not receive (or overwrite) the first field's private draft.
  for (const page of document.querySelectorAll('[data-feedback-page]')) {
    pages.set(page, { title: page.querySelector(':scope > [data-feedback-title]'), fields: [] });
  }
  for (const field of document.querySelectorAll('[data-feedback-field]')) {
    const exercise = field.closest('[data-feedback-exercise]');
    const page = exercise?.closest('[data-feedback-page]');
    const material = page?.closest('[data-feedback-material]');
    const ids = [
      material?.dataset.feedbackMaterial,
      page?.dataset.feedbackPage,
      exercise?.dataset.feedbackExercise,
      field.dataset.feedbackField,
    ];
    const key = 'interactive-learning.v1:' + JSON.stringify(ids);
    const prompt = field.closest('label')?.querySelector(':scope > [data-feedback-prompt]');
    if (ids.some(id => !id?.trim()) || keys.has(key) || !pages.get(page)?.title || !prompt ||
        !field.matches('textarea, select:not([multiple])')) {
      const error = document.createElement('p');
      error.setAttribute('role', 'alert');
      error.textContent = 'Feedback setup error: check for missing or duplicate IDs, titles, prompts or unsupported fields. Saving and copying are off.';
      document.body.prepend(error);
      return;
    }
    keys.add(key);
    pages.get(page).fields.push({ field, key, prompt });
  }

  // Only the authored plain text is shareable, never descendants such as hints,
  // answer keys, or the metadata used to identify a field or option.
  function text(element) {
    return Array.from(element.childNodes)
      .filter(node => node.nodeType === Node.TEXT_NODE)
      .map(node => node.data).join('').trim();
  }

  function visible(element) {
    if (element.closest('[hidden], [aria-hidden="true"]') || !element.getClientRects().length ||
        getComputedStyle(element).visibility !== 'visible') return false;
    // Opacity is not inherited, and older browsers ignore checkVisibility's opacity option.
    for (let node = element; node; node = node.parentElement) {
      if (getComputedStyle(node).opacity === '0') return false;
    }
    return true;
  }

  for (const [page, { title, fields }] of pages) {
    if (!fields.length) continue;
    const controls = document.createElement('div');
    controls.className = 'feedback-controls';
    const storage = document.createElement('p');
    storage.setAttribute('role', 'status');
    storage.textContent = 'Drafts use this browser’s local storage when available.';
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.textContent = 'Copy page feedback';
    const status = document.createElement('output');
    const fallback = document.createElement('textarea');
    fallback.readOnly = true;
    fallback.hidden = true;
    fallback.setAttribute('aria-label', 'Page feedback to copy manually');
    controls.append(storage, copy, status, fallback);
    page.append(controls);

    function sessionOnly() {
      storage.textContent = 'Session only: browser storage unavailable. Copy your feedback before leaving.';
    }

    // An old clipboard promise can settle after another edit or copy attempt.
    let revision = 0;
    function invalidate() {
      revision++;
      status.textContent = '';
      fallback.hidden = true;
      fallback.value = '';
    }

    for (const { field, key } of fields) {
      try {
        const saved = localStorage.getItem(key);
        if (saved !== null) field.value = saved;
      } catch {
        sessionOnly();
      }
      field.addEventListener('input', () => {
        invalidate();
        try {
          localStorage.setItem(key, field.value);
        } catch {
          sessionOnly();
        }
      });
    }

    copy.addEventListener('click', async () => {
      invalidate();
      const current = revision;
      if (!visible(title)) return;
      const blocks = [text(title)];
      for (const { field, prompt } of fields) {
        if (!visible(field) || !visible(prompt) || !field.value.trim()) continue;
        const option = field.selectedOptions?.[0];
        if (option && (option.closest(':disabled, [hidden], [aria-hidden="true"]') ||
            getComputedStyle(option).display === 'none')) continue;
        // An option's displayed label can differ from both its text and its stored value.
        const answer = option ? option.getAttribute('label') || text(option) : field.value;
        blocks.push(`${text(prompt)}\n${answer}`);
      }
      if (blocks.length === 1) {
        status.textContent = 'No feedback to copy yet.';
        return;
      }
      const feedback = blocks.join('\n\n');
      try {
        await navigator.clipboard.writeText(feedback);
        if (current === revision) status.textContent = 'Copied.';
      } catch {
        if (current !== revision) return;
        status.textContent = 'Copy the selected text manually.';
        fallback.value = feedback;
        fallback.hidden = false;
        fallback.focus();
        fallback.select();
      }
    });
  }
})();
