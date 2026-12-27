import { resolve } from "node:path";
import { pluginFile } from "@earendil-works/chord/plugins";
import { contribute, defineFacet } from "@earendil-works/pi-roam/v1";
import { defineExtension, section, WorkerRuntime } from "@earendil-works/pi-roam/v1/worker";
import { HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";
import { pony } from "./contract.ts";
import { Store } from "./store.ts";
export default defineFacet((host) => {
	contribute(host, pony.id("levels"), (part) => {
		const runtime = part.registry(WorkerRuntime);
		const store = new Store(resolve(pluginFile("plugin.json"), "../.."));
		part.contribute(HarnessPlugins, [
			defineExtension({
				name: pony.id("level"),
				sections: [
					section("ponytail", () => {
						try {
							return store.prompt(runtime.value.session);
						} catch {
							return undefined;
						}
					}),
				],
			}),
		]);
	});
});
