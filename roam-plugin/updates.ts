import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
function commands(cwd: string) {
	const run = async (file: string, ...args: string[]) => {
		const { stdout } = await exec(file, args, {
			cwd,
			timeout: 90000,
			maxBuffer: 16 * 1024 * 1024,
			env: {
				...process.env,
				GH_PROMPT_DISABLED: "1",
				GIT_TERMINAL_PROMPT: "0",
				GIT_CONFIG_COUNT: "2",
				GIT_CONFIG_KEY_0: "core.hooksPath",
				GIT_CONFIG_VALUE_0: "/dev/null",
				GIT_CONFIG_KEY_1: "core.fsmonitor",
				GIT_CONFIG_VALUE_1: "false",
			},
		});
		return stdout.trim();
	};
	const git = (...args: string[]) => run("git", ...args);
	return { run, git };
}

async function pending(root: string, head: string) {
	const { run, git } = commands(root);
	// Local plugin commits need not exist on GitHub, so compare ancestry locally.
	const history = new Set((await git("rev-list", head)).split("\n"));
	const tips = await Promise.all(
		["origin", "upstream"].map(async (remote) => {
			const url = await git("remote", "get-url", remote);
			const repo = /^(?:https:\/\/github\.com\/|git@github\.com:)([\w-]+\/[\w.-]+?)(?:\.git)?$/.exec(url)?.[1];
			if (!repo) throw new Error(`Expected a GitHub URL for ${remote}`);
			const sha = await run("gh", "api", `repos/${repo}/commits/main`, "--jq", ".sha");
			if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error(`Invalid ${remote}/main commit`);
			return { remote, repo, sha };
		}),
	);
	return tips.filter((tip) => !history.has(tip.sha));
}

export async function checkUpdates(root: string): Promise<string> {
	const tips = await pending(root, await commands(root).git("rev-parse", "HEAD"));
	return tips.length ? `Update available: ${tips.map((t) => `${t.remote}/main`).join(", ")}` : "Up to date";
}

export async function update(root: string): Promise<string> {
	const { git, run } = commands(root);
	const head = await git("rev-parse", "HEAD");
	async function guard() {
		if (
			(await git("symbolic-ref", "HEAD")) !== "refs/heads/main" ||
			(await git("rev-parse", "HEAD")) !== head ||
			(await git("status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"))
		)
			throw new Error("Update requires a clean, unchanged main branch");
	}
	await guard();
	let target = head;
	for (const { remote, repo, sha } of await pending(root, head)) {
		const local = await git("rev-parse", "--verify", "--quiet", `${sha}^{commit}`).catch((error) => {
			if (error.code !== 1) throw error;
			return false;
		});
		if (!local) {
			const dir = await mkdtemp(join(tmpdir(), "ponytail-"));
			try {
				await run(
					"gh",
					"repo",
					"clone",
					repo,
					dir,
					"--no-upstream",
					"--",
					"--bare",
					"--single-branch",
					"--branch",
					"main",
					"--no-tags",
				);
				await git("fetch", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", dir, sha);
			} finally {
				await rm(dir, { recursive: true, force: true });
			}
		}
		// Prepare both merges without touching the index or leaving conflict markers.
		const base = await git("merge-base", target, sha);
		if (base === sha) continue;
		if (base === target) target = sha;
		else {
			const tree = await git("merge-tree", "--write-tree", target, sha);
			target = await git("commit-tree", tree, "-p", target, "-p", sha, "-m", `Merge ${remote}/main`);
		}
	}
	if (target === head) return "Up to date";
	await run("git-leak-check", `${head}..${target}`);
	await guard();
	await git("merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", target);
	return `Updated main to ${target.slice(0, 8)}. Review changes, then run npm ci and pi-roam apply in roam-plugin.`;
}
