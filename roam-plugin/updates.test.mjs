import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkUpdates, update } from "./updates.ts";

test("update preserves local commits and applies both remote tips or neither", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "updates-"));
	const root = join(dir, "local");
	const path = process.env.PATH;
	t.after(() => {
		process.env.PATH = path;
		rmSync(dir, { recursive: true, force: true });
	});
	process.env.PATH = `${dir}:${path}`;
	writeFileSync(
		join(dir, "gh"),
		`#!/bin/sh
set -eu
case "$1" in
 api) repo=$(echo "$2" | cut -d/ -f3); git -C "../$repo" rev-parse main ;;
 repo) test "$2" = clone; git clone -q --bare "../$(basename "$3")" "$4" ;;
 *) exit 1 ;;
esac
`,
		{ mode: 0o755 },
	);
	const git = (cwd, ...args) =>
		execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false", ...args], {
			cwd,
			encoding: "utf8",
		}).trim();
	function commit(cwd, file, data) {
		writeFileSync(join(cwd, file), data);
		git(cwd, "add", file);
		git(cwd, "commit", "-qm", file);
	}
	git(dir, "init", "-qb", "main", root);
	commit(root, "shared", "base");
	for (const name of ["origin", "upstream"]) {
		const repo = join(dir, name);
		git(dir, "clone", "-q", root, repo);
		git(root, "remote", "add", name, `https://github.com/example/${name}.git`);
		commit(repo, name, "new");
	}
	commit(root, "shared", "local");
	const head = git(root, "rev-parse", "HEAD");
	assert.equal(await checkUpdates(root), "Update available: origin/main, upstream/main");
	git(root, "switch", "-qc", "other");
	await assert.rejects(update(root), /clean, unchanged main/);
	git(root, "switch", "-q", "main");
	writeFileSync(join(root, "shared"), "dirty");
	await assert.rejects(update(root), /clean, unchanged main/);
	assert.equal(readFileSync(join(root, "shared"), "utf8"), "dirty");
	git(root, "restore", "shared");
	const checker = join(dir, "git-leak-check");
	writeFileSync(checker, "#!/bin/sh\necho blocked >&2; exit 1\n", { mode: 0o755 });
	await assert.rejects(update(root), /blocked/);
	assert.equal(git(root, "rev-parse", "HEAD"), head);
	writeFileSync(checker, '#!/bin/sh\ngit diff --check "$1"\n');
	await update(root);
	for (const file of ["origin", "upstream"]) assert.equal(readFileSync(join(root, file), "utf8"), "new");
	assert.equal(readFileSync(join(root, "shared"), "utf8"), "local");
	assert.equal(await checkUpdates(root), "Up to date");
	const before = git(root, "rev-parse", "HEAD");
	commit(join(dir, "origin"), "extra", "new");
	commit(join(dir, "upstream"), "shared", "conflict");
	await assert.rejects(update(root), { stdout: /CONFLICT/ });
	assert.equal(git(root, "rev-parse", "HEAD"), before);
	assert.equal(git(root, "status", "--porcelain"), "");
});
