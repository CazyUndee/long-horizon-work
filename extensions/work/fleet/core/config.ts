/**
 * Fleet configuration.
 *
 * One file at `<root>/fleet.json`, owned by the human. Defaults: no slot limit (0 = as many
 * concurrent agents as you spawn), no suite configured, nothing enabled implicitly. A config
 * that is missing is not an error at load time — the extension tells you what to run to create
 * one, because a manager that refuses to start with an unclear message is worse than one that
 * explains the setup.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ProjectProfile } from "./checks.ts";

export interface FleetConfig {
	/** Canonical repository: a bare repo preferred, a normal checkout also works. */
	canonical: string;
	/** Branch that accepted patches land on. */
	ref: string;
	/** Maximum concurrent agents (= slots). 0 or negative means no limit. */
	slots: number;
	/** Prepared dependency base, projected into slots as node_modules. */
	base: string;
	/** Model a worker session starts on; the router re-picks per request. */
	workerModel: string;
	/** Deterministic checks run before review. */
	profile: ProjectProfile;
	/** Full validation, run in batches off the submit path. */
	suite?: string[];
	/** Extra args passed to a worker's `pi` process. */
	workerArgs?: string[];
}

export const DEFAULTS = {
	ref: "refs/heads/integration",
	slots: 0,
	workerModel: "vllm/vllm-sr/auto",
} as const;

export function configPath(root: string): string {
	return `${root}/fleet.json`;
}

export function defaultConfig(root: string, canonical: string): FleetConfig {
	return {
		canonical,
		ref: DEFAULTS.ref,
		slots: DEFAULTS.slots,
		base: `${root}/base`,
		workerModel: DEFAULTS.workerModel,
		profile: {},
	};
}

export function loadConfig(root: string): FleetConfig | null {
	const path = configPath(root);
	if (!existsSync(path)) return null;
	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		throw new Error(`${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
	}
	const parsed = objectAt(path, "config", raw);
	const canonical = textAt(path, "canonical", parsed.canonical);
	const ref = parsed.ref === undefined ? DEFAULTS.ref : textAt(path, "ref", parsed.ref);
	const base = parsed.base === undefined ? `${root}/base` : textAt(path, "base", parsed.base);
	const workerModel = parsed.workerModel === undefined ? DEFAULTS.workerModel : textAt(path, "workerModel", parsed.workerModel);

	let slots: number = DEFAULTS.slots;
	if (parsed.slots !== undefined) {
		if (typeof parsed.slots !== "number" || !Number.isSafeInteger(parsed.slots)) {
			invalid(path, "slots", "an integer (0 or negative means unlimited)");
		}
		slots = parsed.slots;
	}

	const profile = parsed.profile === undefined ? {} : objectAt(path, "profile", parsed.profile);
	for (const name of ["typecheck", "lint"] as const) {
		if (profile[name] !== undefined) argvAt(path, `profile.${name}`, profile[name]);
	}
	if (profile.extra !== undefined) {
		if (!Array.isArray(profile.extra)) invalid(path, "profile.extra", "an array of named commands");
		for (const [index, value] of profile.extra.entries()) {
			const extra = objectAt(path, `profile.extra[${index}]`, value);
			textAt(path, `profile.extra[${index}].name`, extra.name);
			argvAt(path, `profile.extra[${index}].argv`, extra.argv);
		}
	}
	if (
		profile.timeoutMs !== undefined &&
		(typeof profile.timeoutMs !== "number" || !Number.isSafeInteger(profile.timeoutMs) || profile.timeoutMs <= 0)
	) {
		invalid(path, "profile.timeoutMs", "a positive integer");
	}

	const suite = parsed.suite === undefined ? undefined : argvAt(path, "suite", parsed.suite);
	let workerArgs: string[] | undefined;
	if (parsed.workerArgs !== undefined) {
		if (!Array.isArray(parsed.workerArgs) || parsed.workerArgs.some((value) => typeof value !== "string")) {
			invalid(path, "workerArgs", "an array of strings");
		}
		workerArgs = parsed.workerArgs as string[];
	}

	return {
		canonical,
		ref,
		slots,
		base,
		workerModel,
		profile: profile as ProjectProfile,
		suite,
		workerArgs,
	};
}

function objectAt(path: string, field: string, value: unknown): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) invalid(path, field, "an object");
	return value as Record<string, unknown>;
}

function textAt(path: string, field: string, value: unknown): string {
	if (typeof value !== "string" || value.trim() === "") invalid(path, field, "a non-empty string");
	return value;
}

function argvAt(path: string, field: string, value: unknown): string[] {
	if (!Array.isArray(value) || value.length === 0 || value.some((entry) => typeof entry !== "string" || entry === "")) {
		invalid(path, field, "a non-empty argv array of non-empty strings");
	}
	return value as string[];
}

function invalid(path: string, field: string, expected: string): never {
	throw new Error(`${path}: "${field}" must be ${expected}`);
}

export function saveConfig(root: string, config: FleetConfig): string {
	mkdirSync(root, { recursive: true });
	const path = configPath(root);
	writeFileSync(path, JSON.stringify(config, null, 2));
	return path;
}
