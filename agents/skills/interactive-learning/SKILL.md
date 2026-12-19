---
name: interactive-learning
description: Create self-contained offline HTML lessons, practice exercises, quizzes and study guides with private draft notes and learner-controlled feedback. Use when asked to teach or practise through interactive material on any subject.
---

# Interactive learning

Write the lesson for the learner’s level and goal. Give one concrete task at a time, an example, a way to try it and a way to check or revise the answer. Keep solutions separate from learner input. Explain how to start, move between pages and finish. Include a brief glossary of unfamiliar instructions (for example, “compare” means “say what is alike and what differs”).

Build one offline HTML file. Use semantic HTML, keyboard-accessible controls, visible focus and a narrow-screen layout. Use local Cozette with a monospace fallback, black and #181818 surfaces, warm-white text, square controls and burnished-gold actions. Keep content and native fields usable without JavaScript. Inline any lesson-specific CSS, scripts and media; no network requests, frameworks, server, submissions or telemetry.

## Feedback markup

Give **every page** an optional notes textarea. Write a visible, specific question and a short example answer as its placeholder, not instructions. Add a labelled single-select for each choice to save and share. These fields are independent of any grading logic.

```html
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Comparing examples</title>
</head>
<body data-feedback-material="comparison-basics">
  <section data-feedback-page="observe">
    <h1 data-feedback-title>Comparing examples: first impressions</h1>
    <p>Read “The door opened” and “The red door creaked open”. Compare the details.</p>
    <div data-feedback-exercise="detail">
      <label>
        <span data-feedback-prompt>Which sentence gives you a clearer picture?</span>
        <select data-feedback-field="choice">
          <option value="">—</option>
          <option value="first">The first sentence</option>
          <option value="second">The second sentence</option>
        </select>
      </label>
      <label>
        <span data-feedback-prompt>Notes (optional): which words stood out, and why?</span>
        <textarea data-feedback-field="notes" rows="3" placeholder="Red tells me what the door looks like."></textarea>
      </label>
    </div>
  </section>
  <!-- interactive-learning:feedback -->
</body>
</html>
```

- Use stable, nonempty IDs for material, page, exercise and field. This tuple must be unique in the document. Keep it across edits and reordering; change it for an unrelated task. Never derive it from paths, URLs, prompt text, user data or positions. Use unique, stable option values and reserve the empty value for no answer.
- Put pages side by side in the DOM, not inside one another. Use a direct child heading and one wrapping label per field, as above. Keep the heading, prompts and option labels plain text. Include enough context in the heading and questions for feedback to make sense alone. Do not mark solutions, hidden keys or private data as feedback. If lesson code changes a field, dispatch an `input` event.
- Tell the learner that drafts use local storage on a best-effort basis, not secure storage or sync. They may not survive a move, browser change, private session or blocked storage, especially on `file:` URLs. Suggest copying before leaving. **Copy page feedback** shares nothing automatically: it copies that page’s visible heading, prompts with nonblank notes and selected answer labels as plain text. If denied, copy the selected text manually. Let the learner decide where to paste it.

## Bundle and check

Resolve scripts relative to this skill directory, not the lesson folder. Use a trusted source with the marker exactly once just before `</body>`. The bundler only inserts the fixed feedback assets; it does not sanitise HTML or fetch dependencies. Write to a new path, never back into the source or an existing bundle.

```sh
python3 scripts/bundle.py /path/to/source.html /path/to/new-lesson.html
```

Check the final file offline in Browse: exercise the lesson and navigation with keyboard and narrow layout, verify prompts on every page, edit multiple fields and reload where storage works. Never test copy against a personal clipboard. For synthetic regression tests run `node scripts/check-feedback.js` here and open each printed local URL in Browse. Each real bundle runs its own checks with stubbed storage and clipboard; expect `PASS` for normal, blocked getter, quota failure and duplicate IDs. The generator needs Node and Python; learners only need a browser. Deliver the generated lesson, not the template or test fixtures.
