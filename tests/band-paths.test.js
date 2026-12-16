#!/usr/bin/env node
// #1375: Windows hands the band flag path back with backslashes and a drive, so
// the band tests must compare the normalized tail, not the exact POSIX path.
const test = require("node:test");
const assert = require("node:assert/strict");
const flagPathMatches = require("./helpers/flag-path.mjs").default;

test("a Windows flag path matches the POSIX path the test set", () => {
  assert.equal(flagPathMatches("D:\\home\\u\\.claude\\.ponytail-band", "/home/u/.claude/.ponytail-band"), true);
  assert.equal(flagPathMatches("D:\\home\\u\\.claude\\.ponytail-active", "/home/u/.claude/.ponytail-band"), false);
});

test("a POSIX flag path still matches", () => {
  assert.equal(flagPathMatches("/home/u/.claude/.ponytail-band", "/home/u/.claude/.ponytail-band"), true);
  assert.equal(flagPathMatches("/home/u/.claude/.ponytail-band", "/home/u/.claude/.ponytail-active"), false);
});
