import {
	arr,
	bool,
	lit,
	method,
	obj,
	oneOf,
	Server,
	SessionId,
	type Static,
	str,
	union,
} from "@earendil-works/pi-roam/v1";
import { ponytailPlugin as pony } from "./plugin.ts";
export { pony };
export const modes = ["off", "lite", "full", "ultra"] as const;
const mode = oneOf(...modes);
const command = union([
	obj({ kind: oneOf("read", "check", "update") }),
	obj({ kind: oneOf("mode", "default"), value: mode }),
	obj({ kind: lit("skill"), name: str(), on: bool() }),
]);
export type Command = Static<typeof command>;
const status = obj({
	mode,
	initial: mode,
	updates: str(),
	entries: arr(obj({ name: str(), skill: bool() })),
	problem: str(),
});
export type Status = Static<typeof status>;
export const Panel = pony.remote("panel", {
	version: 2,
	params: { session: SessionId },
	hostAddress: () => Server(),
	admission: obj({}),
	methods: { change: method(command, status) },
});
