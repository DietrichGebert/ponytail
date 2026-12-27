import { resolve } from "node:path";
import { pluginFile } from "@earendil-works/chord/plugins";
import { defineFacet } from "@earendil-works/pi-roam/v1";
import { admitOwner } from "@earendil-works/pi-roam/v1/server";
import { Panel } from "./contract.ts";
import { Store } from "./store.ts";
import { checkUpdates, update } from "./updates.ts";
export default defineFacet((host) => {
	const root = resolve(pluginFile("plugin.json"), "../..");
	const store = new Store(root);
	let templateProblem = store.publishTemplates();
	let updates = "Checking…",
		checked = 0,
		busy = false;
	async function refresh(install: boolean) {
		if (busy) return;
		busy = true;
		try {
			updates = install ? await update(root) : await checkUpdates(root);
			if (install) templateProblem = store.publishTemplates();
		} catch (e) {
			updates = !install
				? "Check failed. Verify gh authentication and both GitHub remotes."
				: e instanceof Error && e.message.startsWith("Update requires")
					? e.message
					: "Update failed. Check Git conflicts, gh and git-leak-check.";
		} finally {
			checked = Date.now();
			busy = false;
		}
	}
	host.serve(
		Panel,
		({ session }) => ({
			change: async (cmd) => {
				let problem = "";
				try {
					switch (cmd.kind) {
						case "mode":
							store.mode(session, cmd.value);
							break;
						case "default":
							store.mode(undefined, cmd.value);
							break;
						case "skill":
							store.link(cmd.name, cmd.kind, cmd.on);
							break;
						case "check":
						case "update":
							await refresh(cmd.kind === "update");
							break;
						case "read":
							if (Date.now() - checked > 3600000) void refresh(false);
							break;
					}
				} catch (e) {
					problem = e instanceof Error ? e.message : "Could not save setting";
				}
				return {
					mode: store.mode(session),
					initial: store.mode(),
					updates,
					problem: problem || templateProblem,
					entries: store.names().map((name) => ({ name, skill: store.link(name, "skill") })),
				};
			},
		}),
		{ admit: admitOwner },
	);
});
