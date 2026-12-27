import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { Store } from "./store.ts";

function fixture(t) {
	const dir = mkdtempSync(join(tmpdir(), "pony-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return new Store(resolve(".."), dir);
}
test("current session, fresh session and reopened session use independent levels", (t) => {
	const s = fixture(t);
	assert.match(s.prompt("a"), /level: full/);
	s.mode(undefined, "off");
	assert.equal(s.prompt("b"), undefined);
	assert.match(new Store(s.root, s.config).prompt("a"), /level: full/);
	s.mode("a", "lite");
	assert.match(s.prompt("a"), /\*\*lite\*\*/);
	assert.doesNotMatch(s.prompt("a"), /\*\*ultra\*\*/);
	s.mode("a", "ultra");
	assert.match(s.prompt("a"), /\*\*ultra\*\*/);
	assert.equal(s.prompt("b"), undefined);
});
test("a slash template works without a skill and unrelated files survive", (t) => {
	const s = fixture(t);
	const name = "ponytail-review";
	const path = join(s.config, "prompts", `${name}.md`);
	assert.equal(s.publishTemplates(), "");
	assert.match(readFileSync(path, "utf8"), /Review a change[\s\S]*\$ARGUMENTS/i);
	assert.equal(s.link(name, "skill"), false);
	s.link(name, "skill", true);
	assert.ok(existsSync(join(s.config, "skills", name, "SKILL.md")));
	s.link(name, "template", false);
	assert.ok(s.link(name, "skill"));
	writeFileSync(path, "mine");
	assert.match(s.publishTemplates(), /ponytail-review/);
	assert.equal(readFileSync(path, "utf8"), "mine");
	assert.throws(() => s.link("../other", "skill", true));
});
