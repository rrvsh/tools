import { spawnSync } from "node:child_process";

const prLimit = 100;
const fields = "number,headRefName,headRefOid,isCrossRepository,isDraft,reviewDecision,statusCheckRollup";
const nightBranch = /^night\/[^\s\p{C}]+$/u;

function isOid(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{40}$/.test(value);
}

type Runner = (command: string, args: string[]) => { status: number | null; stdout: string };
const execute: Runner = (command, args) => spawnSync(command, args, {
  encoding: "utf8",
  stdio: ["ignore", "pipe", "ignore"],
  timeout: 30_000,
  // An absent PR head must stay unknown, not trigger a partial clone fetch.
  env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1", GH_PROMPT_DISABLED: "1" },
});

type PullRequest = {
  number: number;
  headRefName: string;
  headRefOid?: string;
  isDraft?: boolean;
  reviewDecision?: string;
  statusCheckRollup?: unknown;
};

function openPullRequests(run: Runner) {
  const result = run("gh", [
    "pr", "list", "--repo", "github.com/rrvsh/tools", "--state", "open",
    "--limit", String(prLimit), "--json", fields,
  ]);
  const prs: PullRequest[] = [];
  let data: unknown;
  try {
    data = result.status === 0 ? JSON.parse(result.stdout) : null;
  } catch {
    data = null;
  }
  if (!Array.isArray(data)) return { prs, warning: "gh pr list unavailable" };

  let warning = data.length >= prLimit ? "PR list limit reached" : "";
  for (const pr of data) {
    if (pr?.isCrossRepository === true) continue;
    const name = pr?.headRefName;
    if (typeof name === "string" && name && !name.startsWith("night/")) continue;
    if (pr?.isCrossRepository !== false || typeof name !== "string" || !nightBranch.test(name) ||
        !Number.isSafeInteger(pr.number) || pr.number <= 0) {
      warning = "incomplete PR metadata";
      continue;
    }
    prs.push(pr);
  }
  return { prs, warning };
}

function checks(rollup: unknown): string {
  if (!Array.isArray(rollup) || !rollup.length) return "unknown";
  const states = rollup.map((check) => {
    // CheckRun has status + conclusion, legacy StatusContext only has state.
    if (check?.status === "COMPLETED") {
      const conclusions = ["SUCCESS", "FAILURE", "ACTION_REQUIRED", "CANCELLED", "NEUTRAL", "SKIPPED",
        "STALE", "STARTUP_FAILURE", "TIMED_OUT"];
      return conclusions.includes(check.conclusion) ? check.conclusion : "unknown";
    }
    if (["QUEUED", "IN_PROGRESS", "PENDING", "REQUESTED", "WAITING"].includes(check?.status)) return check.status;
    if (["SUCCESS", "FAILURE", "ERROR", "PENDING", "EXPECTED"].includes(check?.state)) return check.state;
    return "unknown";
  });
  return [...new Set(states)].sort().join(",");
}

export function handoff(integration: string, run: Runner = execute): string {
  const refs = run("git", ["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads/", "refs/remotes/origin/prime"]);
  const tips = new Map<string, string>();
  if (refs.status === 0) {
    for (const line of refs.stdout.trim().split("\n")) {
      const [ref, sha] = line.split(" ");
      if (isOid(sha)) tips.set(ref, sha);
    }
  }
  const target = tips.get(`refs/heads/${integration}`);
  const base = tips.get("refs/remotes/origin/prime");
  const shallow = run("git", ["rev-parse", "--is-shallow-repository"]);
  function ancestor(head?: string, tip?: string): string {
    if (!isOid(head) || !tip) return "unknown";
    const { status } = run("git", ["merge-base", "--is-ancestor", head, tip]);
    if (status === 0) return "yes";
    // A truncated history cannot disprove ancestry.
    if (status === 1 && shallow.status === 0 && shallow.stdout.trim() === "false") return "no";
    return "unknown";
  }

  const { prs, warning } = openPullRequests(run);
  const lines = [`Tools night/* | ${integration} @ ${target?.slice(0, 10) ?? "unknown"} | inclusion by ancestry only`];
  if (refs.status !== 0) lines.push("Local branches unknown: git for-each-ref unavailable");
  if (warning) lines.push(`Open PR coverage unknown: ${warning}`);
  const matched = new Set<string>();
  for (const pr of prs.sort((a, b) => a.number - b.number)) {
    if (pr.headRefName === integration) continue;
    matched.add(pr.headRefName);
    const local = tips.get(`refs/heads/${pr.headRefName}`);
    const mismatch = local && isOid(pr.headRefOid) && local !== pr.headRefOid;
    const draft = typeof pr.isDraft === "boolean" ? (pr.isDraft ? "draft" : "open") : "draft unknown";
    const review = ["APPROVED", "CHANGES_REQUESTED", "REVIEW_REQUIRED"].includes(pr.reviewDecision ?? "")
      ? pr.reviewDecision : "unknown";
    const row = [
      `#${pr.number} ${pr.headRefName}`, draft, `review=${review}`,
      `checks=${checks(pr.statusCheckRollup)}`, `included=${ancestor(pr.headRefOid, target)}`,
    ];
    if (mismatch) row.push("local tip differs");
    lines.push(row.join(" | "));
  }
  for (const [ref, sha] of tips) {
    const branch = ref.replace(/^refs\/heads\//, "");
    if (!nightBranch.test(branch) || branch === integration || matched.has(branch)) continue;
    const onBase = ancestor(sha, base);
    const status = onBase === "yes" ? "no commits beyond origin/prime" :
      `local tip included=${ancestor(sha, target)}${onBase === "unknown" ? " | changes vs origin/prime unknown" : ""}`;
    lines.push(`${branch} | ${warning ? "open PR unknown" : "no open PR"} | ${status}`);
  }
  if (lines.length === 1) lines.push("No matching open PRs or local branches");
  return lines.join("\n");
}

if (import.meta.main) {
  const [integration, ...extra] = process.argv.slice(2);
  if (!integration || extra.length || /^-|[\s\p{C}]/u.test(integration)) {
    console.error("Usage: node scripts/tools-handoff.ts <local-integration-branch>");
    process.exitCode = 2;
  } else {
    console.log(handoff(integration));
  }
}
