/**
 * The installable entry point: one extension, two roles.
 *
 * - A worker process (`FLEET_AGENT` set by the manager) gets the policy, the heartbeat and the
 *   tools a working agent needs (src/ext/worker.ts).
 * - Every other session is a *manager candidate*: it still has its normal tools and does
 *   nothing fleet-related until someone runs `/work fleet start`, which promotes it — claiming the
 *   role, dropping file and shell tools, and starting the watch loop (src/ext/manager.ts).
 *
 * So installing this one file is enough for any session to run a fleet, and no session becomes
 * a manager by accident.
 */

import worker from "./worker.ts";
import manager from "./manager.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	if (process.env.FLEET_AGENT) {
		worker(pi);
		return;
	}
	manager(pi);
}
