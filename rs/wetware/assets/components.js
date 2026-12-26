import { element, message } from "./message.js";
import { activity } from "./client.js";

const log = document.querySelector("section");
log.append(message({ role: "user", text: "what changed since yesterday?" }));
for (const [name, text] of [
  [
    "type & emphasis",
    `# release report
## build status
### desktop
#### linux
##### results
###### summary

**all checks passed** · *emphasis* · ***both*** · ~~removed~~

A soft break
continues the paragraph.\\
A hard break starts a new line.

---

Use \`git status\` or read the [guide](https://example.org). See [notes][1] and <https://example.org>.

[1]: https://example.org/notes

Escaped: \\*literal\\* · &amp; · <em>raw HTML stays text</em>`,
  ],
  [
    "structure",
    `1. review changes
   - inspect the diff
   - check the tests
2. verify the destination

- [x] local checks
- [ ] remote checks

> The conversation stays put.
> > The host can change.

| host | status | jobs |
| :--- | :---: | ---: |
| alpha | ${activity({ state: "working", activity: { agents: 2 } })} | 3 |
| nemesis | ${activity({ state: "idle", activity: { jobs: 1 } })} | 1 |`,
  ],
  [
    "code",
    `\`\`\`rust
let host = "alpha";
if jobs > 0 { return; }
\`\`\`

~~~
plain fenced text
~~~

    indented code`,
  ],
  [
    "attachments",
    `![external image](https://example.org/image.png)

[report](/demo/Agents/artifacts/report.html) [data](/demo/Agents/artifacts/data.csv)`,
  ],
]) {
  const source = element("details", "");
  source.append(element("summary", "source"), element("pre", text));
  const replay = element("button", "replay stream");
  const article = message({ role: "assistant", text }, null, null);
  replay.onclick = () => {
    replay.disabled = true;
    let end = 0;
    const timer = setInterval(() => {
      end += 6;
      const streaming = end < text.length;
      message({ role: "assistant", text: text.slice(0, end), streaming }, article, null);
      if (!streaming) {
        clearInterval(timer);
        replay.disabled = false;
      }
    }, 60);
  };
  log.append(element("h2", name), article, source, replay);
}
log.append(message({ role: "output", text: "48 passed · 0 failed" }));
