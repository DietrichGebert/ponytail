import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "pony-page-"));
try {
	writeFileSync(
		join(home, "gh"),
		'#!/bin/sh\n[ "$1" = api ] || exit 1\necho 1111111111111111111111111111111111111111\n',
		{ mode: 0o700 },
	);
	writeFileSync(
		join(home, "gitconfig"),
		'[remote "origin"]\nurl = https://github.com/example/origin.git\n[remote "upstream"]\nurl = https://github.com/example/upstream.git\n',
	);
	process.exitCode =
		spawnSync(
			process.execPath,
			[
				"--import",
				"@earendil-works/pi-roam/v1/testing/register",
				"--test",
				"--test-force-exit",
				"test/chip.test.tsx",
			],
			{
				stdio: "inherit",
				env: {
					...process.env,
					HOME: home,
					GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
					PATH: `${home}:${process.env.PATH}`,
				},
			},
		).status ?? 1;
} finally {
	rmSync(home, { recursive: true, force: true });
}
