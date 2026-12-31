import { z } from "zod";

export const RunOutcomeSchema = z.enum(["passed", "failed", "timed-out"]);
export const DurationSchema = z.number().int().nonnegative();
export const ExitCodeSchema = z.number().int().nullable();

export const CheckOutcomeSchema = z.discriminatedUnion("status", [
	z.object({ status: z.literal("passed"), durationMs: DurationSchema }),
	z.object({
		status: z.literal("failed"),
		durationMs: DurationSchema,
		exitCode: ExitCodeSchema,
	}),
	z.object({
		status: z.literal("timed-out"),
		durationMs: DurationSchema,
		// The workflow backstop can expire before act reports a result.
		incomplete: z.boolean(),
	}),
	z.object({
		status: z.literal("blocked"),
		blockedOn: z.array(z.string()).min(1),
	}),
	z.object({
		status: z.literal("error"),
		durationMs: DurationSchema,
		reason: z.string(),
	}),
]);

export type CheckOutcome = z.infer<typeof CheckOutcomeSchema>;
export type RunOutcome = z.infer<typeof RunOutcomeSchema>;

export function checkFailed({ status }: CheckOutcome): boolean {
	return status !== "passed";
}

export function checkCompleted(outcome: CheckOutcome): boolean {
	return (
		outcome.status !== "error" &&
		(outcome.status !== "timed-out" || !outcome.incomplete)
	);
}

export function describeCheck(outcome: CheckOutcome): string {
	switch (outcome.status) {
		case "passed":
			return `passed in ${Math.round(outcome.durationMs / 1000)}s`;
		case "failed":
			return describeRun(outcome.status, outcome.exitCode, outcome.durationMs);
		case "timed-out":
			return `timed out in ${Math.round(outcome.durationMs / 1000)}s`;
		case "blocked":
			return `not run; depends on ${outcome.blockedOn.join(", ")}`;
		case "error":
			return outcome.reason;
	}
}

export function describeRun(
	outcome: RunOutcome,
	exitCode: number | null,
	durationMs: number,
): string {
	const seconds = Math.round(durationMs / 1000);
	if (outcome === "passed") return `passed in ${seconds}s`;
	if (outcome === "timed-out") return `timed out in ${seconds}s`;
	return exitCode === null
		? `failed in ${seconds}s`
		: `failed in ${seconds}s (exit ${exitCode})`;
}

export function outcomeLabel(
	status: CheckOutcome["status"] | RunOutcome,
): string {
	switch (status) {
		case "timed-out":
			return "timed out";
		default:
			return status;
	}
}

/**
 * Picks the latest result per Check name: the tree earliest in `trees`, then
 * the newest Run (`createdAt`), breaking ties by `rowid`. Unfinished results
 * count, so the planner runs those Checks again instead of reusing an older pass.
 */
export function pickLatestChecksByTrees<
	R extends {
		sha: string;
		tree: string | null;
		createdAt: Date;
		rowid: number;
		name: string;
		outcome: CheckOutcome;
	},
>(trees: readonly string[], rows: readonly R[]): R[] {
	const treeRank = new Map<string, number>();
	for (let i = 0; i < trees.length; i++) {
		if (!treeRank.has(trees[i])) treeRank.set(trees[i], i);
	}
	const best = new Map<string, { rank: number; row: R }>();
	for (const row of rows) {
		if (!row.tree) continue;
		const rank = treeRank.get(row.tree);
		if (rank === undefined) continue;
		const current = best.get(row.name);
		if (!current || isBetterTreeRow(rank, row, current.rank, current.row)) {
			best.set(row.name, { rank, row });
		}
	}
	return [...best.values()]
		.map(({ row }) => row)
		.sort((a, b) => a.name.localeCompare(b.name));
}

function isBetterTreeRow(
	rankA: number,
	a: { createdAt: Date; rowid: number },
	rankB: number,
	b: { createdAt: Date; rowid: number },
): boolean {
	if (rankA !== rankB) return rankA < rankB;
	const timeDiff = a.createdAt.getTime() - b.createdAt.getTime();
	if (timeDiff !== 0) return timeDiff > 0;
	return Number(a.rowid) > Number(b.rowid);
}
