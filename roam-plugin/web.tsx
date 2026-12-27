import { defineFacet } from "@earendil-works/pi-roam/v1";
import { useHeld } from "@earendil-works/pi-roam/v1/web";
import { type ComposerButtonProps, composerPart } from "@earendil-works/pi-roam/v1/web/transcript";
import { Panel, pony } from "./contract.ts";
import { Live } from "./live.tsx";
export default defineFacet((_host, self) => {
	composerPart(self, { slot: "controls", part: pony.id("chip"), component: Chip });
});
const fields = [] as const;
function Chip({ where: { session } }: ComposerButtonProps) {
	const hold = useHeld(Panel, session ? { session } : undefined, fields);
	return hold.kind === "ready" ? <Live key={session} held={hold.held} /> : null;
}
