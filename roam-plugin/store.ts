import { randomUUID } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	renameSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Status } from "./contract.ts";

type Mode = Status["mode"];
function write(path: string, value: string) {
	const temp = `${path}.${randomUUID()}`;
	writeFileSync(temp, value, { flag: "wx", mode: 0o600 });
	renameSync(temp, path);
}
export class Store {
	readonly dir: string;
	readonly root: string;
	readonly config: string;
	constructor(root: string, config = join(homedir(), ".config/pi")) {
		this.root = root;
		this.config = config;
		this.dir = join(config, "ponytail");
		mkdirSync(this.dir, { recursive: true, mode: 0o700 });
	}
	mode(session?: string, next?: Mode): Mode {
		const file = join(
			this.dir,
			session === undefined ? "default" : `session-${Buffer.from(session).toString("base64url")}`,
		);
		if (next !== undefined) write(file, next);
		if (!existsSync(file)) {
			if (session === undefined) return "full";
			const initial = this.mode();
			try {
				writeFileSync(file, initial, { flag: "wx", mode: 0o600 });
			} catch (e) {
				if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
			}
		}
		const value = readFileSync(file, "utf8");
		if (value === "lite" || value === "ultra" || value === "full" || value === "off") return value;
		return "off";
	}
	names() {
		return readdirSync(join(this.root, "skills")).filter(
			(name) => /^ponytail(-[a-z0-9-]+)?$/.test(name) && existsSync(join(this.root, "skills", name, "SKILL.md")),
		);
	}
	body(name: string) {
		return readFileSync(join(this.root, "skills", name, "SKILL.md"), "utf8")
			.replace(/^---[\s\S]*?---\s*/, "")
			.replace(/\p{Extended_Pictographic}\uFE0F?/gu, "")
			.replace(
				/^Active for the whole session.*$/m,
				"Change persistent levels with the Ponytail chip below the composer.",
			);
	}
	prompt(session: string) {
		const mode = this.mode(session);
		if (mode === "off") return undefined;
		const body = this.body("ponytail")
			.split("\n")
			.filter((line) => {
				const label =
					line.match(/^\|\s*\*\*(lite|full|ultra)\*\*\s*\|/i)?.[1] ??
					line.match(/^-\s*(lite|full|ultra):\s*"/i)?.[1];
				return !label || label.toLowerCase() === mode;
			})
			.join("\n");
		return `PONYTAIL MODE ACTIVE — level: ${mode}\n\n${body}`;
	}
	publishTemplates() {
		const conflicts: string[] = [];
		for (const name of this.names()) {
			try {
				this.link(name, "template", true);
			} catch {
				conflicts.push(name);
			}
		}
		return conflicts.length ? `Could not publish: ${conflicts.join(", ")}` : "";
	}
	link(name: string, kind: "skill" | "template", on?: boolean) {
		if (!this.names().includes(name)) throw Error("Unknown Ponytail entry");
		const skill = kind === "skill";
		const dir = join(this.config, skill ? "skills" : "prompts");
		const path = join(dir, skill ? name : `${name}.md`);
		const source = skill ? join(this.root, "skills", name) : join(this.dir, `${name}.md`);
		const stat = lstatSync(path, { throwIfNoEntry: false });
		const ours = stat?.isSymbolicLink() === true && readlinkSync(path) === source;
		if (on === undefined) return ours;
		if (stat && !ours) throw Error(`Existing ${kind} not managed by Ponytail: ${name}`);
		if (on) {
			mkdirSync(dir, { recursive: true });
			if (!skill)
				write(
					source,
					`---\ndescription: Run ${name} for this request\n---\n${this.body(name)}\n\nTask: $ARGUMENTS\n`,
				);
			if (!ours) symlinkSync(source, path);
		} else if (ours) unlinkSync(path);
		return on;
	}
}
