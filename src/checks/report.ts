import type { Store } from "../core/store.js";
import { elapsedSince } from "../lib/elapsed.js";
import type { Result } from "./checks.js";
import { checkOutcome } from "./outcome.js";
import type { NotRunJob } from "./workflow-scan.js";

export function printCheckResults(
	results: Result[],
	width: number,
	now: Date,
	notRun: NotRunJob[],
	print: (line: string) => void,
): void {
	for (const result of results) {
		const name = result.check.name.padEnd(width);
		if (result.status === "reused" && result.from) {
			const short = result.from.sha.slice(0, 7);
			const why =
				result.from.reason === "same-tree"
					? `passed on ${short}, same tree`
					: `passed on ${short}, no matching changes since`;
			const where = result.stored.localOnly ? ", only on this machine" : "";
			print(`${name}  reused  ${why}${where}`);
			continue;
		}
		const final =
			result.status === "reused" ? result.stored.outcome : checkOutcome(result);
		const details: string[] = [];
		let label: string = final.status;
		if (final.status === "blocked") {
			details.push(`depends on ${final.blockedOn.join(", ")}`);
		} else {
			label = `${label.padEnd(7)}  ${Math.round(final.durationMs / 1000)}s`;
			if (final.status === "failed" && final.exitCode !== null)
				details.push(`exit ${final.exitCode}`);
			if (final.status === "error") details.push(final.reason);
		}
		if (result.status === "reused") details.push(reuseNote(result, now));
		print(
			`${name}  ${label}${details.length > 0 ? `  ${details.join(", ")}` : ""}`,
		);
	}
	for (const entry of notRun) {
		print(`${entry.job.padEnd(width)}  not run  ${entry.reason}`);
	}
}

function reuseNote(
	result: Extract<Result, { status: "reused" }>,
	now: Date,
): string {
	const { stored } = result;
	const where = stored.localOnly && "only on this machine";
	if (stored.outcome.status === "blocked")
		return ["reused", where].filter(Boolean).join(", ");
	const age = elapsedSince(stored.createdAt, now);
	const author = stored.uploader && `by ${stored.uploader}`;
	const provenance = [age, author].filter(Boolean).join(" ");
	return ["reused", provenance, where].filter(Boolean).join(", ");
}

export async function printFailurePreviews(
	results: Result[],
	store: Store,
	sha: string,
	print: (line: string) => void,
	localPaths?: ReadonlyMap<string, string>,
): Promise<void> {
	for (const result of results) {
		const reused = result.status === "reused";
		const status = reused ? result.stored.outcome.status : result.status;
		if (status !== "failed" && status !== "error" && status !== "timed-out")
			continue;
		const stored = reused
			? await store
					.readLog({ kind: "check", commit: sha, name: result.check.name })
					.catch(() => undefined)
			: undefined;
		const log = reused ? stored?.content : result.log;
		if (log === undefined) {
			continue;
		}
		if (log.length > 1500) {
			print(
				`\n${result.check.name} output (last 1,500 of ${log.length} chars):\n${log.slice(-1500)}`,
			);
		} else {
			print(`\n${result.check.name} output:\n${log}`);
		}
		const path = reused
			? stored?.localPath
			: localPaths?.get(result.check.name);
		if (path) print(`full log: ${path}`);
	}
}
