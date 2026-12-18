/**
 * `work` - the single pi extension and `/work` command.
 *
 * The feature modules keep their existing tools and state formats. Their slash
 * commands are collected here and served through one base command:
 *
 *   /work ...                 goal commands (status, loop, diary, tasks, ...)
 *   /work goal ...            explicit goal form (needed for `goal fleet`)
 *   /work save | load         session-set snapshot / restore
 *   /work speed               model output speed
 *   /work deepaigate ...      DeepAI gateway status/start/stop/log
 *   /work peers ...           peer session list/send/name
 *   /work fleet ...           multi-agent fleet control panel
 *
 * Nothing below registers a second top-level slash command: every module gets a
 * scoped ExtensionAPI whose registerCommand is captured by this router. All
 * other ExtensionAPI methods, tools, flags and event handlers are forwarded to
 * the real pi API unchanged.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import backgroundJobs from "./modules/background-jobs.ts";
import deepaigate from "./modules/deepaigate.ts";
import fleet from "./fleet/ext/fleet.ts";
import goal from "./modules/goal.ts";
import memory from "./modules/memory.ts";
import peers from "./modules/peers.ts";
import sessionFleet from "./modules/session-fleet.ts";
import speed from "./modules/speed.ts";

type CommandOptions = Parameters<ExtensionAPI["registerCommand"]>[1];
type CommandHandler = CommandOptions["handler"];
type CommandContext = Parameters<CommandHandler>[1];
type Completions = NonNullable<CommandOptions["getArgumentCompletions"]>;

interface CapturedCommand {
	name: string;
	module: string;
	options: CommandOptions;
}

const MODULES: Array<{ name: string; init: (pi: ExtensionAPI) => void }> = [
	// Keep the historical alphabetical load order so event-handler ordering is
	// unchanged from installing these as separate top-level extensions.
	{ name: "background-jobs", init: backgroundJobs },
	{ name: "deepaigate", init: deepaigate },
	{ name: "fleet", init: fleet },
	{ name: "goal", init: goal },
	{ name: "memory", init: memory },
	{ name: "peers", init: peers },
	{ name: "session-fleet", init: sessionFleet },
	{ name: "speed", init: speed },
];

const COMMAND_HELP: Record<string, string> = {
	goal: "goals, diary, tasks, inbox, sessions, daemon, fleet reports",
	save: "snapshot all open pi sessions",
	load: "restore a saved session snapshot",
	jobs: "background jobs: list | status | log <id> | kill <id>",
	speed: "show average output tokens/sec for the current model",
	deepaigate: "DeepAI gateway: status | start | stop | log",
	peers: "peer sessions: list | send <target> <message> | name <name>",
	fleet: "multi-agent fleet control panel: start | stop | status | init | lock | unlock | watch",
};

const LEGACY_PREFIX: Record<string, [string, string]> = {
	goal: ["/goal", "/work goal"],
	save: ["/save", "/work save"],
	load: ["/load", "/work load"],
	speed: ["/speed", "/work speed"],
	deepaigate: ["/deepaigate", "/work deepaigate"],
	peers: ["/peers", "/work peers"],
	fleet: ["/fleet", "/work fleet"],
};

function commandText(text: string | undefined, command: string): string | undefined {
	if (text === undefined) return undefined;
	const pair = LEGACY_PREFIX[command];
	return pair ? text.replaceAll(pair[0], pair[1]) : text;
}

function rewriteNotification(ctx: CommandContext, command: string): CommandContext {
	let ui: typeof ctx.ui;
	try {
		ui = ctx.ui;
	} catch {
		return ctx;
	}
	if (!ui || typeof ui.notify !== "function") return ctx;
	const wrappedUi = new Proxy(ui, {
		get(target, prop) {
			if (prop === "notify") {
				return (message: string, level?: string) => target.notify(commandText(String(message), command) ?? String(message), level as never);
			}
			const value = Reflect.get(target, prop, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	return new Proxy(ctx, {
		get(target, prop) {
			if (prop === "ui") return wrappedUi;
			const value = Reflect.get(target, prop, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

function helpText(commands: Map<string, CapturedCommand>): string {
	const lines = [
		"== work ==",
		"/work [goal command]       goal status is the default; e.g. /work loop <mandate>, /work status, /work today",
		"/work goal ...             explicit goal command; use /work goal fleet for the cross-workspace report",
	];
	for (const [name, entry] of commands) {
		if (name === "goal") continue;
		lines.push(`/work ${name.padEnd(21)} ${COMMAND_HELP[name] ?? commandText(entry.options.description, name) ?? "module command"}`);
	}
	lines.push("/work help                 this list");
	return lines.join("\n");
}

export default function workExtension(pi: ExtensionAPI): void {
	const commands = new Map<string, CapturedCommand>();

	// A module sees the real extension API except for registerCommand, which is
	// captured. Binding forwarded methods to the real API avoids using the Proxy
	// as `this` for host objects that may be private-field-backed.
	const scopedApi = (moduleName: string): ExtensionAPI =>
		new Proxy(pi, {
			get(target, prop) {
				if (prop === "registerCommand") {
					return (name: string, options: CommandOptions): void => {
						if (name === "work") throw new Error("work: a module cannot register the base command");
						if (commands.has(name)) {
							throw new Error(`work: command "${name}" was registered twice (${commands.get(name)?.module} and ${moduleName})`);
						}
						commands.set(name, {
							name,
							module: moduleName,
							options: {
								...options,
								description: commandText(options.description, name),
							},
						});
					};
				}
				const value = Reflect.get(target, prop, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});

	for (const mod of MODULES) mod.init(scopedApi(mod.name));

	const goalEntry = commands.get("goal");
	if (!goalEntry) throw new Error("work: goal module did not register its command");

	const run = async (entry: CapturedCommand, args: string, ctx: CommandContext): Promise<void> => {
		await entry.options.handler(args, rewriteNotification(ctx, entry.name));
	};

	const topNames = (): string[] => [...new Set(["goal", "help", ...commands.keys()])].sort();

	pi.registerCommand("work", {
		description:
			"Work control: /work [goal command] | /work goal ... | /work save | /work load | /work speed | /work deepaigate | /work peers | /work fleet | /work help",
		getArgumentCompletions: (prefix: string): ReturnType<Completions> => {
			const leading = /^(\s*)([\s\S]*)$/.exec(String(prefix ?? ""));
			const trimmed = leading?.[2] ?? "";
			const firstWord = trimmed.split(/\s+/, 1)[0] ?? "";

			if (!trimmed.includes(" ")) {
				const items = topNames()
					.filter((name) => name.startsWith(firstWord))
					.map((name) => ({ value: name, label: name }));
				return items.length > 0 ? items : null;
			}

			const match = /^(\S+)\s+([\s\S]*)$/.exec(trimmed);
			if (!match) return null;
			const head = match[1];
			const rest = match[2];

			if (head === "goal") {
				const inner = goalEntry.options.getArgumentCompletions?.(rest);
				if (!inner || typeof (inner as Promise<unknown>).then === "function") return inner ?? null as never;
				return (inner as Array<{ value: string; label?: string }>).map((item) => ({
					value: `goal ${item.value}`,
					label: `goal ${item.label ?? item.value}`,
				})) as ReturnType<Completions>;
			}

			const auxiliary = commands.get(head);
			if (auxiliary && head !== "goal") {
				const inner = auxiliary.options.getArgumentCompletions?.(rest);
				if (!inner || typeof (inner as Promise<unknown>).then === "function") return inner ?? null as never;
				return (inner as Array<{ value: string; label?: string }>).map((item) => ({
					value: `${head} ${item.value}`,
					label: `${head} ${item.label ?? item.value}`,
				})) as ReturnType<Completions>;
			}

			// Direct goal form: pass the original argument text so `/work task ...`
			// behaves exactly like `/work goal task ...`.
			return goalEntry.options.getArgumentCompletions?.(trimmed) ?? null;
		},
		handler: async (rawArgs, ctx) => {
			const args = String(rawArgs ?? "").trim();
			if (!args) {
				await run(goalEntry, "", ctx);
				return;
			}

			const [head, ...tail] = args.split(/\s+/);
			const rest = args.slice(head.length).trim();

			if (head === "help") {
				ctx.ui.notify(helpText(commands), "info");
				return;
			}
			if (head === "goal") {
				await run(goalEntry, rest, ctx);
				return;
			}
			const auxiliary = commands.get(head);
			if (auxiliary) {
				await run(auxiliary, rest, ctx);
				return;
			}
			// Everything else is a goal command or a new goal mandate, so
			// `/work loop ...`, `/work status`, and `/work refactor the auth module`
			// work without repeating the word "goal".
			await run(goalEntry, args, ctx);
		},
	});
}
