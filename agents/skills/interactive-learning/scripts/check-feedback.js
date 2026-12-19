// Generate synthetic file:// tests. No browser driver, server or clipboard access.
const { execFileSync, spawnSync } = require('node:child_process');
const { existsSync, mkdtempSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');

function check(scenario) {
  const result = document.querySelector('#result');
  function assert(condition, message) {
    if (!condition) throw new Error(message);
  }
  function edit(field, value) {
    field.value = value;
    field.dispatchEvent(new Event('input', { bubbles: true }));
  }

  async function run() {
    const writes = [];
    let outcome = () => Promise.resolve();
    const clipboard = { writeText(text) { writes.push(text); return outcome(); } };
    Object.defineProperty(navigator, 'clipboard', { value: clipboard });
    assert(navigator.clipboard === clipboard, 'clipboard stub failed');

    const [first, second] = document.querySelectorAll('section');
    const note = first.querySelector('textarea');
    const choice = first.querySelector('select');
    const other = second.querySelector('textarea');
    if (scenario === 'duplicate') second.dataset.feedbackPage = first.dataset.feedbackPage;

    const prefix = 'interactive-learning.v1:';
    const noteKey = prefix + '["PRIVATE","one","compare","note"]';
    const otherKey = prefix + '["PRIVATE","two","compare","note"]';
    const choiceKey = prefix + '["PRIVATE","one","compare","pick"]';
    const drafts = new Map([[noteKey, ''], [otherKey, 'OTHER PAGE'], [choiceKey, 'INTERNAL']]);
    let accesses = 0;
    Object.defineProperty(window, 'localStorage', {
      get() {
        accesses++;
        if (scenario === 'blocked') throw new Error('getter blocked');
        return {
          getItem(key) { return drafts.get(key) ?? null; },
          setItem(key, value) {
            if (scenario === 'quota') throw new Error('quota exceeded');
            drafts.set(key, value);
          },
        };
      },
    });
    await new Promise(resolve => document.addEventListener('DOMContentLoaded', resolve));
    assert(!writes.length, 'unsolicited copy');
    const button = first.querySelector('button');
    if (scenario === 'duplicate') {
      assert(!button && document.querySelector('[role=alert]'), 'duplicate not rejected');
      edit(note, 'edit after failure');
      assert(accesses === 0, 'storage accessed despite duplicate');
      return;
    }

    const warning = first.querySelector('[role=status]');
    const status = first.querySelector('output');
    const manual = first.querySelector('textarea[readonly]');
    if (scenario === 'blocked') {
      assert(warning.textContent.includes('Session only'), 'missing warning on load');
    } else {
      assert(note.value === '' && other.value === 'OTHER PAGE', 'empty or isolated restoration failed');
      assert(choice.value === 'INTERNAL', 'choice restoration failed');
    }
    const answer = '<b>literal</b> & more';
    edit(note, answer);
    edit(choice, 'INTERNAL');
    if (scenario === 'normal') {
      assert(drafts.get(noteKey) === answer && drafts.get(otherKey) === 'OTHER PAGE', 'cross-page write');
      edit(choice, '');
      assert(drafts.get(choiceKey) === '' && drafts.get(noteKey) === answer, 'cross-field write');
      edit(choice, 'INTERNAL');
    } else {
      assert(warning.textContent.includes('Session only'), 'missing storage warning after edit');
    }
    assert(!writes.length, 'copy on input');
    const expected = `Compare examples\n\nWhat changed?\n${answer}\n\nYour pick?\nSecond example`;
    button.click();
    await Promise.resolve();
    assert(writes.length === 1 && writes[0] === expected && status.textContent === 'Copied.', 'unsafe or missing export');
    edit(note, 'changed');
    assert(!status.textContent, 'stale success');
    outcome = () => Promise.reject(new Error('denied'));
    edit(note, answer);
    button.click();
    await Promise.resolve();
    assert(writes[1] === expected && !manual.hidden && manual.value === expected && manual.selectionStart === 0 &&
      manual.selectionEnd === expected.length, 'unsafe or unselected fallback');
    edit(choice, '');
    assert(manual.hidden && !manual.value && !status.textContent, 'stale manual copy');
    let deny;
    outcome = () => new Promise((_, reject) => { deny = reject; });
    button.click();
    edit(note, '');
    deny(new Error('late denial'));
    await Promise.resolve();
    assert(manual.hidden && !manual.value && !status.textContent, 'late denial exposed stale feedback');
    button.click();
    assert(writes.length === 3, 'empty page copied unrelated content');
  }

  run().then(() => {
    result.textContent = document.title = `PASS: ${scenario}`;
  }).catch(error => {
    result.textContent = document.title = `FAIL: ${scenario}: ${error.message}`;
  });
}

const dir = mkdtempSync(join(tmpdir(), 'interactive-learning-'));
const source = join(dir, 'source.html');
const bundle = join(__dirname, 'bundle.py');
const misplaced = join(dir, 'misplaced.html');
writeFileSync(source, '<body><!-- interactive-learning:feedback --><textarea></textarea></body>');
const rejected = spawnSync('python3', [bundle, source, misplaced]);
if (rejected.status !== 2 || existsSync(misplaced)) throw new Error('misplaced marker not rejected before output');

for (const scenario of ['normal', 'blocked', 'quota', 'duplicate']) {
  writeFileSync(source, `<!doctype html>
<meta charset="utf-8"><title>PRIVATE TITLE</title>
<body data-feedback-material="PRIVATE">
<p id="result">Running</p>
<section data-feedback-page="one">
  <h2 data-feedback-title>Compare examples<span hidden>KEY</span></h2>
  <div data-feedback-exercise="compare">
    <label><span data-feedback-prompt>What changed?<span hidden>SECRET</span></span>
      <textarea data-feedback-field="note" placeholder="The second is longer.">DEFAULT</textarea></label>
    <label><span data-feedback-prompt>Your pick?</span>
      <select data-feedback-field="pick"><option value="">—</option>
        <option value="OTHER">UNSELECTED</option><option value="INTERNAL" label="Second example">KEY</option></select></label>
    <input type="hidden" value="ANSWER KEY"><textarea aria-label="Unrelated" placeholder="Extra detail.">UNRELATED</textarea>
    <label hidden><span data-feedback-prompt>HIDDEN</span><textarea data-feedback-field="hidden">SECRET</textarea></label>
    <label style="opacity: 0"><span data-feedback-prompt>TRANSPARENT LABEL</span>
      <textarea data-feedback-field="transparent-label">ANCESTOR SECRET</textarea></label>
    <label><span data-feedback-prompt>TRANSPARENT FIELD</span>
      <textarea data-feedback-field="transparent-field" style="opacity: 0">FIELD SECRET</textarea></label>
  </div>
</section>
<section data-feedback-page="two">
  <h2 data-feedback-title>PRIVATE PAGE</h2>
  <div data-feedback-exercise="compare">
    <label><span data-feedback-prompt>Other note?</span><textarea data-feedback-field="note" placeholder="A shorter ending."></textarea></label>
  </div>
</section>
<script>(${check.toString()})('${scenario}')</script>
<!-- interactive-learning:feedback -->
</body>`);
  const output = join(dir, `${scenario}.html`);
  execFileSync('python3', [bundle, source, output]);
  console.log(pathToFileURL(output).href);
}
