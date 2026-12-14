import assert from "node:assert/strict";
import test from "node:test";

import { handoff } from "./tools-handoff.ts";

const base = "a".repeat(40);
const target = "b".repeat(40);
const included = "c".repeat(40);
const excluded = "d".repeat(40);
const missing = "e".repeat(40);
const pr = {
  number: 42, headRefName: "night/ui", headRefOid: included, isCrossRepository: false,
  isDraft: false, reviewDecision: "APPROVED", statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }],
};

function report(data: unknown, options: { shallow?: boolean; refsFail?: boolean; ghFail?: boolean; branch?: string } = {}) {
  return handoff(options.branch ?? "integration/test", (command, args) => {
    const ok = (stdout: string) => ({ status: 0, stdout });
    const error = { status: 128, stdout: "private diagnostic" };
    if (command === "gh") {
      assert.deepEqual(args, ["pr", "list", "--repo", "github.com/rrvsh/tools", "--state", "open", "--limit", "100",
        "--json", "number,headRefName,headRefOid,isCrossRepository,isDraft,reviewDecision,statusCheckRollup"]);
      if (options.ghFail) return error;
      return ok(typeof data === "string" ? data : JSON.stringify(data));
    }
    assert.equal(command, "git");
    if (args[0] === "for-each-ref") {
      assert.deepEqual(args.slice(1), ["--format=%(refname) %(objectname)", "refs/heads/", "refs/remotes/origin/prime"]);
      return options.refsFail ? error : ok([
        `refs/heads/integration/test ${target}`,
        `refs/heads/night/idle ${base}`,
        `refs/heads/night/local ${included}`,
        `refs/heads/night/ui ${excluded}`,
        `refs/heads/other ${included}`,
        `refs/remotes/origin/prime ${base}`,
      ].join("\n"));
    }
    if (args[0] === "rev-parse") {
      assert.deepEqual(args.slice(1), ["--is-shallow-repository"]);
      return ok(String(options.shallow ?? false));
    }
    assert.deepEqual(args.slice(0, 2), ["merge-base", "--is-ancestor"]);
    const [, , head, tip] = args;
    if (head === missing) return error;
    assert.ok([included, excluded, base].includes(head));
    assert.ok([target, base].includes(tip));
    return { status: head === base || (head === included && tip === target) ? 0 : 1, stdout: "" };
  });
}

test("uses each PR head, not the local tip; separates untouched branches and ignores forks and unrelated work", () => {
  const output = report([
    pr,
    { ...pr, number: 3, headRefName: "night/ci", headRefOid: excluded, isDraft: true,
      reviewDecision: "CHANGES_REQUESTED", statusCheckRollup: [
        { status: "IN_PROGRESS" }, { state: "PENDING" }, { status: "COMPLETED", conclusion: "FAILURE" },
      ] },
    { ...pr, number: 99, headRefName: "night/local", isCrossRepository: true },
    { ...pr, number: 100, headRefName: "other" },
  ]);
  assert.equal(output, [
    "Tools night/* | integration/test @ bbbbbbbbbb | inclusion by ancestry only",
    "#3 night/ci | draft | review=CHANGES_REQUESTED | checks=FAILURE,IN_PROGRESS,PENDING | included=no",
    "#42 night/ui | open | review=APPROVED | checks=SUCCESS | included=yes | local tip differs",
    "night/idle | no open PR | no commits beyond origin/prime",
    "night/local | no open PR | local tip included=yes",
  ].join("\n"));
});

test("missing or malformed fields are unknown, never inferred from local branch or a successful sibling", () => {
  const output = report([
    { ...pr, headRefOid: null, isDraft: null, reviewDecision: "", statusCheckRollup: [] },
    { ...pr, number: 43, headRefName: "night/missing", headRefOid: missing, statusCheckRollup: [
      { state: "SUCCESS" }, { status: "COMPLETED" }, null,
    ] },
    { ...pr, number: 44, headRefName: "night/invalid", headRefOid: "--help", statusCheckRollup: null },
  ]);
  assert.match(output, /#42 night\/ui \| draft unknown \| review=unknown \| checks=unknown \| included=unknown/);
  assert.match(output, /#43 .*checks=SUCCESS,unknown \| included=unknown/);
  assert.match(output, /#44 .*checks=unknown \| included=unknown/);
});

test("unavailable, malformed or capped PR lists never imply no PR", () => {
  for (const output of [report([], { ghFail: true }), report("invalid"), report({}), report([null]),
    report(Array(100).fill({ ...pr, headRefName: "other" }))]) {
    assert.match(output, /Open PR coverage unknown/);
    assert.match(output, /night\/local \| open PR unknown/);
    assert.doesNotMatch(output, /no open PR|private diagnostic/);
  }
});

test("partial lists retain identified PRs without assuming a fork or branch association", () => {
  const output = report([pr, { ...pr, number: 43, headRefName: "night/local", isCrossRepository: null }]);
  assert.match(output, /Open PR coverage unknown: incomplete PR metadata/);
  assert.match(output, /#42 night\/ui/);
  assert.match(output, /night\/local \| open PR unknown/);
  assert.doesNotMatch(output, /#43/);
});

test("missing integration or refs do not discard PRs or claim inclusion", () => {
  for (const output of [report([pr], { branch: "absent" }), report([pr], { refsFail: true })]) {
    assert.match(output, /@ unknown/);
    assert.match(output, /#42 .*included=unknown/);
    assert.doesNotMatch(output, /private diagnostic/);
  }
});

test("shallow histories prove positive ancestry only", () => {
  const output = report([{ ...pr, headRefOid: excluded }], { shallow: true });
  assert.match(output, /#42 .*included=unknown/);
  assert.match(output, /night\/local .*local tip included=yes/);
});
