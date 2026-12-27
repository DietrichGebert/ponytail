import { isChordError } from "@earendil-works/pi-roam/v1";
import { ErrorLine, type Held, PickerShell, SettingsIcon, useAction } from "@earendil-works/pi-roam/v1/web";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import s from "./chip.module.css";
import { type Command, modes, type Panel, type Status } from "./contract.ts";
export function Live({ held }: { held: Held<typeof Panel, readonly []> }) {
	const action = useAction(held.plain);
	const [data, set] = useState<Status>();
	const [retry, setRetry] = useState(false);
	const pending = useRef(false);
	async function change(command: Command) {
		if (pending.current) return;
		pending.current = true;
		try {
			const result = await action.run(async (ctx) => {
				try {
					return await held.plain.change(command, ctx);
				} catch (error) {
					if (command.kind === "read" && isChordError(error, "unavailable")) return undefined;
					throw error;
				}
			});
			if (result.kind === "done") {
				setRetry(result.value === undefined);
				if (result.value !== undefined) set(result.value);
			}
		} finally {
			pending.current = false;
		}
	}
	const refresh = useEffectEvent(() => {
		if (!document.hidden) void change({ kind: "read" });
	});
	useEffect(() => {
		refresh();
		const resume = () => refresh();
		window.addEventListener("online", resume);
		document.addEventListener("visibilitychange", resume);
		return () => {
			window.removeEventListener("online", resume);
			document.removeEventListener("visibilitychange", resume);
		};
	}, []);
	useEffect(() => {
		const id = setInterval(refresh, retry || data?.updates === "Checking…" ? 3000 : 60000);
		return () => clearInterval(id);
	}, [retry, data?.updates]);
	return (
		<>
			<ErrorLine text={action.error} />
			{data && <Picker data={data} busy={action.pending} change={change} />}
		</>
	);
}
const descriptions = {
	off: "No added rules",
	lite: "Suggest a smaller option",
	full: "Make the smallest complete change",
	ultra: "Question unnecessary work first",
};
const label = (v: string) => v.charAt(0).toUpperCase() + v.slice(1);
function Picker({ data, busy, change }: { data: Status; busy: boolean; change: (cmd: Command) => void }) {
	const [confirming, confirm] = useState(false);
	// Base UI focuses the first button once the popover is open; the chosen row takes the focus instead, so the ring
	// sits on the chosen one and Tab goes on from there.
	const chosen = useRef<HTMLButtonElement>(null);
	useEffect(() => {
		const move = (event: FocusEvent) => {
			const first = chosen.current?.parentElement?.querySelector<HTMLElement>("[data-first]");
			if (event.target === first) chosen.current?.focus({ preventScroll: true });
		};
		document.addEventListener("focusin", move, true);
		return () => document.removeEventListener("focusin", move, true);
	}, []);
	const available = data.updates.startsWith("Update available");
	return (
		<PickerShell
			title="Ponytail"
			data={{ "data-ponytail": "" }}
			trigger={
				<button
					type="button"
					className={s.chip}
					title={`Ponytail: ${label(data.mode)}`}
					aria-label={`Ponytail: ${label(data.mode)}${available ? " · Update available" : ""}`}
				>
					<SettingsIcon />
					<span>
						Ponytail: <b className={s[data.mode]}>{label(data.mode)}</b>
						{available ? " · Update available" : ""}
					</span>
				</button>
			}
		>
			{(close) => (
				<div className={s.panel}>
					<strong>This session</strong>
					{modes.map((value) => (
						<button
							type="button"
							key={value}
							className={s[value]}
							data-first={value === "off" ? "" : undefined}
							ref={data.mode === value ? chosen : undefined}
							aria-pressed={data.mode === value}
							disabled={busy}
							onClick={() => {
								change({ kind: "mode", value });
								close();
							}}
						>
							<b>{label(value)}</b>
							{descriptions[value]}
						</button>
					))}
					<fieldset className={s.defaults}>
						<legend>New sessions</legend>
						{modes.map((value) => (
							<button
								type="button"
								key={value}
								aria-label={`New sessions: ${label(value)}`}
								aria-pressed={data.initial === value}
								disabled={busy}
								onClick={() => change({ kind: "default", value })}
							>
								{label(value)}
							</button>
						))}
					</fieldset>
					<div className={s.skills}>
						<strong>Skills on this device</strong>
						{data.entries.map((row) => (
							<label key={row.name}>
								<span>{row.name}</span>
								<input
									type="checkbox"
									aria-label={`${row.name} skill`}
									checked={row.skill}
									disabled={busy}
									onChange={(e) => change({ kind: "skill", name: row.name, on: e.target.checked })}
								/>
							</label>
						))}
					</div>
					<output>{data.problem || data.updates}</output>
					{available && confirming ? (
						<>
							<p>
								Merge both main branches locally? Skills change immediately. Review plugin code before applying
								it.
							</p>
							<footer>
								<button type="button" onClick={() => confirm(false)}>
									Cancel
								</button>
								<button
									type="button"
									disabled={busy}
									onClick={() => {
										confirm(false);
										change({ kind: "update" });
									}}
								>
									Merge updates
								</button>
							</footer>
						</>
					) : (
						<footer>
							<button type="button" disabled={busy} onClick={() => change({ kind: "check" })}>
								Check now
							</button>
							{available && (
								<button type="button" disabled={busy} onClick={() => confirm(true)}>
									Update
								</button>
							)}
						</footer>
					)}
				</div>
			)}
		</PickerShell>
	);
}
