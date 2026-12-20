// The real legacy installer checks open descriptors across the process
// namespace. Keep unrelated Worker and browser processes out of that check.
// Both batches run with the same Node flags. A failure in either fails CI.
import { globSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { normalize } from "node:path";
import assert from "node:assert/strict";

const [concurrency, pattern, ...extra] = process.argv.slice(2);
assert.equal(concurrency, "--test-concurrency=2");
assert.equal(pattern, "tests/*.test.*");
const files = globSync(pattern).sort();
const installer = normalize("tests/runtime-installer.test.mjs");
const other = files.filter(file => file !== installer);
assert.equal(other.length + 1, files.length);
assert.ok(other.length);
for (const batch of [[installer], other]) {
  const result = spawnSync(process.execPath,
    ["--experimental-transform-types", "--test", concurrency, ...extra, ...batch],
    { stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
