/**
 * Plain-text formatting shared by the manager extension and the terminal CLI.
 *
 * Keeping one implementation means operator-visible columns and list parsing cannot drift
 * between the two surfaces.
 */

import type { WorkerView } from "./registry.ts";

/** Split a comma/whitespace-separated list into non-empty trimmed entries. */
export function splitList(value: string): string[] {
	return value
		.split(/[,\s]+/)
		.map((entry) => entry.trim())
		.filter(Boolean);
}

const TERMINAL_STATES = new Set(["done", "killed", "dead"]);

function humanAge(ms: number | null): string {
	if (ms === null) return "no beat";
	const seconds = Math.max(0, Math.round(ms / 1000));
	if (seconds < 90) return `${seconds}s ago`;
	const minutes = Math.round(seconds / 60);
	if (minutes < 90) return `${minutes}m ago`;
	return `${Math.round(minutes / 60)}h ago`;
}

/**
 * Agent list built for a status widget, not a spreadsheet.
 *
 * Active agents (anything not done/killed/dead — including a "running" worker whose beat
 * went stale, which is exactly the one you must not lose) get one readable line each, in
 * the registry's worst-first order. Terminal agents collapse into one line per state so a
 * graveyard of killed workers can never push the live ones out of the widget. The stall
 * counter is spelled out ("4 repeats" / "stalled ×10") instead of hidden behind a cryptic
 * column, and the model only appears when the router actually reported one.
 */
export function agentTable(views: WorkerView[]): string {
	if (views.length === 0) return "no agents";
	const active = views.filter((view) => !TERMINAL_STATES.has(view.state));
	const finished = views.filter((view) => TERMINAL_STATES.has(view.state));

	const summary = [active.length > 0 ? `${active.length} active` : "no active agents"];
	if (finished.length > 0) summary.push(`${finished.length} finished`);
	const lines = [summary.join(" · ")];

	const idWidth = Math.max(0, ...active.map((view) => view.id.length));
	const stateWidth = Math.max(0, ...active.map((view) => view.state.length));
	for (const view of active) {
		const extras: string[] = [];
		if (view.stalled) extras.push(`stalled ×${view.same}`);
		else if (view.same > 0) extras.push(`${view.same} repeat${view.same === 1 ? "" : "s"}`);
		if (!view.live) extras.push("unresponsive");
		if (view.model) extras.push(view.model);
		const tail = extras.length > 0 ? ` · ${extras.join(" · ")}` : "";
		const beat = view.heartbeatAgeMs === null ? "no beat" : `beat ${humanAge(view.heartbeatAgeMs)}`;
		lines.push(
			`  ${view.id.padEnd(idWidth)}  ${view.state.padEnd(stateWidth)}  ${beat.padEnd(14)}  ${view.ticket}${tail}`,
		);
	}

	const byState = new Map<string, string[]>();
	for (const view of finished) {
		const list = byState.get(view.state) ?? [];
		list.push(view.id);
		byState.set(view.state, list);
	}
	const FINISHED_IDS_SHOWN = 3;
	for (const [state, ids] of byState) {
		const shown = ids.slice(0, FINISHED_IDS_SHOWN);
		const hidden = ids.length - shown.length;
		const tail = hidden > 0 ? `, +${hidden} more` : "";
		lines.push(`  ${state} (${ids.length}): ${shown.join(", ")}${tail}`);
	}
	return lines.join("\n");
}
