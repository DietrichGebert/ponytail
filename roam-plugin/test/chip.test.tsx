import assert from "node:assert/strict";
import { it } from "node:test";
import { ChordError } from "@earendil-works/pi-roam/v1";
import { DESKTOP, PHONE } from "@earendil-works/pi-roam/v1/testing";
import { componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { Composer, TranscriptColumn } from "@earendil-works/pi-roam/v1/web/transcript";
import { waitFor } from "@testing-library/dom";
import { Live } from "../live.tsx";

for (const viewport of [DESKTOP, PHONE, { width: 844, height: 390, phone: true }])
	it(
		`sets the next session level independently of the current level and skills at ${viewport.width}px`,
		{ timeout: 20000 },
		async () => {
			const page = await componentPage({ as: "owner" });
			await page.setViewport(viewport);
			const show = (session: string) =>
				page.render(
					<div style={{ display: "flex", flexDirection: "column", height: "100dvh" }}>
						<TranscriptColumn>
							<Composer
								draft="test"
								send={async () => undefined}
								where={{ workspace: page.team, session: session as never }}
							/>
						</TranscriptColumn>
					</div>,
				);
			show(page.team);
			await page.loaded();
			const open = async (level: string) =>
				page.user.click(await page.screen.findByRole("button", { name: new RegExp(`^Ponytail: ${level}`) }));
			await waitFor(() => assert.match(document.body.textContent ?? "", /Full · Update available/), {
				timeout: 4000,
			});
			const chip = document.querySelector("[data-composer-field] button[aria-label^=Ponytail]");
			assert.ok(chip);
			assert.equal(chip.querySelector("svg")?.getBoundingClientRect().width !== 0, viewport.width < 512);
			await open("Full");
			await page.screen.findByText("ponytail-review");
			const choose = async (name: string) => {
				const button = page.screen.getByRole("button", { name: `New sessions: ${name}` });
				await page.user.click(button);
				await waitFor(() => assert.equal(button.getAttribute("aria-pressed"), "true"));
			};
			await choose("Lite");
			assert.ok(page.screen.getByText("Ponytail: Full", { exact: false }));
			assert.equal(page.screen.queryByLabelText("ponytail-review template"), null);
			const box = page.screen.getByLabelText("ponytail-review skill") as HTMLInputElement;
			for (const on of [true, false]) {
				await page.user.click(box);
				await waitFor(() => assert.equal(box.checked, on));
			}
			await page.user.click(await page.screen.findByText("Check now"));
			await waitFor(() => assert.equal((page.screen.getByText("Update") as HTMLButtonElement).disabled, false));
			await page.user.click(await page.screen.findByText("Update"));
			await page.screen.findByText("Merge updates");
			await page.user.click(await page.screen.findByText("Cancel"));
			await page.user.click(await page.screen.findByText("Ultra", { selector: "b" }));
			await page.screen.findByText("Ponytail: Ultra", { exact: false });
			show(crypto.randomUUID());
			await open("Lite");
			await choose("Full");
		},
	);

it("recovers a closed background link without showing an error or replaying writes", { timeout: 12000 }, async () => {
	const page = await componentPage({ as: "owner" });
	let reads = 0,
		writes = 0;
	const plain = {
		change: async ({ kind }: { kind: string }) => {
			if (kind === "read" && ++reads > 1)
				return { mode: "lite", initial: "full", updates: "Up to date", problem: "", entries: [] };
			if (kind !== "read") writes++;
			throw new ChordError({ code: "unavailable", message: "the link closed" });
		},
	};
	page.render(<Live held={{ plain } as never} />);
	await page.loaded();
	await waitFor(() => assert.equal(reads, 1));
	await new Promise((resolve) => setTimeout(resolve, 150));
	assert.doesNotMatch(document.body.innerText, /the link closed/);
	await page.screen.findByText("Ponytail: Lite");
	await page.user.click(page.screen.getByText("Ponytail: Lite"));
	await page.user.click(await page.screen.findByText("Ultra", { selector: "b" }));
	await page.screen.findByText(/the link closed/);
	window.dispatchEvent(new Event("online"));
	await waitFor(() => assert.ok(reads >= 3));
	assert.equal(writes, 1);
});
