# Tools morning handoff

From this checkout, pass one local integration branch:

```sh
nix develop -c node scripts/tools-handoff.ts integration/1215-nemesis
nix develop -c node --test scripts/tools-handoff.test.ts
```

The report goes to stdout only. It pairs local `night/*` branches with open, same-repository `rrvsh/tools` PRs from `gh pr list`, including PRs without a local branch. It lists distinct check states, not a merge-readiness verdict. Missing data and incomplete PR coverage are marked unknown.

`included` tests whether the PR head commit is an ancestor of the integration tip, **not** whether anything was activated. Unmatched branches use the local tip; branches already contained in the cached `origin/prime` are labelled separately. The script never runs `git fetch` or posts the report.
