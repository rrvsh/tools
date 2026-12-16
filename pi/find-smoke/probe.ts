import assert from "node:assert/strict";
import { createFindTool } from "@earendil-works/pi-coding-agent";

export default async function () {
  const find = createFindTool(process.cwd());
  for (const [pattern, path, expected] of [
    ["target.txt", ".", ".hidden/target.txt"],
    ["absent.txt", ".", "No files found matching pattern"],
    ["with space.txt", "doc space", "with space.txt"],
    ["src/*.ts", ".", "src/Case.TS"],
    ["-odd.txt", ".", "src/-odd.txt"],
    ["folder.hit", ".", "folder.hit/"],
  ]) {
    const result = await find.execute("lookup", { pattern, path });
    assert.equal(result.content[0].text, expected);
  }
  for (const limit of [2, 4]) {
    const result = await find.execute("limited", { pattern: "*.log", limit });
    const hits = result.content[0].text.split("\n\n")[0].split("\n");
    assert.equal(new Set(hits).size, limit);
    assert.equal(result.details?.resultLimitReached, limit === 2 ? 2 : undefined);
  }
  console.log("Native file discovery passed");
}
