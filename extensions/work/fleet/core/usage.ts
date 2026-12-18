/**
 * Extract model usage from pi message events.
 *
 * Usage arrives on `message_end` (authoritative completed messages), so the worker can sum it
 * into its heartbeat without exposing any provider-specific details to the manager.
 */

export interface UsageDelta {
	tokens: number;
	cost: number;
}

export function usageFromMessage(message: unknown): UsageDelta {
	if (typeof message !== "object" || message === null) return { tokens: 0, cost: 0 };
	const usage = (message as { usage?: unknown }).usage;
	if (typeof usage !== "object" || usage === null) return { tokens: 0, cost: 0 };
	const record = usage as { totalTokens?: unknown; cost?: { total?: unknown } | unknown };
	const tokens = numberOrZero(record.totalTokens);
	const costRecord = typeof record.cost === "object" && record.cost !== null ? (record.cost as { total?: unknown }) : undefined;
	const cost = numberOrZero(costRecord?.total);
	return { tokens, cost };
}

function numberOrZero(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}
