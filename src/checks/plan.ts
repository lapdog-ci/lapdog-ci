import picomatch from "picomatch";
import { checkCompleted } from "../core/outcomes.js";
import type { TreeCheckResult } from "../core/store.js";
import type { Check } from "../lib/check-config.js";
import type { Result, ReusedResult } from "./checks.js";

export type Plan = {
	selected: Check[];
	run: Check[];
	skipped: Result[];
};

export type PriorTreeDiff = {
	/** Files differing between the prior tree and HEAD's tree. */
	changed: readonly string[];
	/**
	 * Parsed Checks from `lapdog.yml` at the prior tree when `lapdog.yml` is in
	 * `changed`. `undefined` means `lapdog.yml` did not change; `null` means it
	 * was missing or invalid at the prior tree.
	 */
	priorChecks?: readonly Check[] | null;
};

type PlanOptions = {
	only?: readonly string[];
	force: boolean;
	headSha: string;
	headTree: string;
	latest: ReadonlyMap<string, TreeCheckResult>;
	/** Keyed by prior tree hash (only needed for trees !== headTree). */
	diffs?: ReadonlyMap<string, PriorTreeDiff>;
};

function dependencyClosure(
	byName: ReadonlyMap<string, Check>,
	seeds: Iterable<string>,
): Set<string> {
	const names = new Set(seeds);
	const queue = [...names];
	for (const name of queue) {
		for (const dependency of byName.get(name)?.depends_on ?? []) {
			if (names.has(dependency)) continue;
			names.add(dependency);
			queue.push(dependency);
		}
	}
	return names;
}

function matchesChangedPath(
	patterns: string[],
	files: readonly string[],
): boolean {
	return files.some((file) => {
		let included = false;
		for (const pattern of patterns) {
			const negative = pattern.startsWith("!");
			const matcher = picomatch(negative ? pattern.slice(1) : pattern, {
				// Changed paths such as .github/** or src/.env must match too.
				dot: true,
			});
			if (matcher(file)) included = !negative;
		}
		return included;
	});
}

const checkSignature = (c: Check) =>
	JSON.stringify([
		c.command,
		c.timeout,
		c.copy,
		c.depends_on,
		c.run_if_changed,
	]);

function configMatches(
	checkName: string,
	headByName: ReadonlyMap<string, Check>,
	priorChecks: readonly Check[] | null | undefined,
): boolean {
	if (priorChecks === undefined) return true;
	if (priorChecks === null) return false;
	const priorByName = new Map(priorChecks.map((check) => [check.name, check]));
	for (const name of dependencyClosure(headByName, [checkName])) {
		const head = headByName.get(name);
		const prior = priorByName.get(name);
		if (!(head && prior && checkSignature(head) === checkSignature(prior)))
			return false;
	}
	return true;
}

function reuseSameCommit(
	check: Check,
	prior: TreeCheckResult,
	headSha: string,
	latest: ReadonlyMap<string, TreeCheckResult>,
): { reused: ReusedResult; blockers?: string[] } | undefined {
	if (prior.outcome.status !== "blocked") {
		return { reused: { check, status: "reused", stored: prior } };
	}
	const blockers = prior.outcome.blockedOn;
	const stillBlocked = blockers.every((name) => {
		const dep = latest.get(name);
		if (!(dep && dep.sha === headSha && checkCompleted(dep.outcome)))
			return false;
		const { status } = dep.outcome;
		return (
			status === "failed" || status === "timed-out" || status === "blocked"
		);
	});
	return stillBlocked
		? { reused: { check, status: "reused", stored: prior }, blockers }
		: undefined;
}

function reuseEarlierCommit(
	check: Check,
	prior: TreeCheckResult,
	headTree: string,
	byName: ReadonlyMap<string, Check>,
	diffs?: ReadonlyMap<string, PriorTreeDiff>,
): ReusedResult | undefined {
	if (prior.outcome.status !== "passed") return undefined;
	if (prior.tree === headTree) {
		return {
			check,
			status: "reused",
			stored: prior,
			from: { sha: prior.sha, reason: "same-tree" },
		};
	}
	const diff = check.run_if_changed ? diffs?.get(prior.tree) : undefined;
	if (!diff || matchesChangedPath(check.run_if_changed ?? [], diff.changed))
		return undefined;
	if (!configMatches(check.name, byName, diff.priorChecks)) return undefined;
	return {
		check,
		status: "reused",
		stored: prior,
		from: { sha: prior.sha, reason: "no-matching-changes" },
	};
}

export function planRun(checks: Check[], options: PlanOptions): Plan {
	const byName = new Map(checks.map((check) => [check.name, check]));
	// --only selects the named Checks and their transitive dependencies.
	const selection = options.only && dependencyClosure(byName, options.only);
	const selected = selection
		? checks.filter((check) => selection.has(check.name))
		: checks;

	const { force, headSha, headTree, latest, diffs } = options;
	const skipped = new Map<string, Result>();
	const blockedCandidates = new Map<Check, string[]>();
	const seeds = new Set<string>();

	for (const check of selected) {
		const prior = force ? undefined : latest.get(check.name);
		if (!(prior && checkCompleted(prior.outcome))) {
			seeds.add(check.name);
			continue;
		}
		if (prior.sha === headSha) {
			const match = reuseSameCommit(check, prior, headSha, latest);
			if (match) {
				skipped.set(check.name, match.reused);
				if (match.blockers) blockedCandidates.set(check, match.blockers);
			} else {
				seeds.add(check.name);
			}
			continue;
		}
		const match = reuseEarlierCommit(check, prior, headTree, byName, diffs);
		if (match) skipped.set(check.name, match);
		else seeds.add(check.name);
	}

	const mustRun = resolveRunSet(byName, seeds, blockedCandidates);
	return {
		selected,
		run: selected.filter((check) => mustRun.has(check.name)),
		skipped: [...skipped.values()].filter(
			({ check }) => !mustRun.has(check.name),
		),
	};
}

function resolveRunSet(
	byName: ReadonlyMap<string, Check>,
	seeds: Iterable<string>,
	blockedCandidates: Map<Check, string[]>,
): Set<string> {
	// Required dependencies run because their output may be missing locally.
	let mustRun = dependencyClosure(byName, seeds);
	// A dependency added by the closure can invalidate another blocked result.
	for (;;) {
		const additional: string[] = [];
		for (const [check, dependencies] of blockedCandidates) {
			if (
				mustRun.has(check.name) ||
				!dependencies.some((dep) => mustRun.has(dep))
			)
				continue;
			blockedCandidates.delete(check);
			additional.push(check.name);
		}
		if (additional.length === 0) return mustRun;
		mustRun = dependencyClosure(byName, [...mustRun, ...additional]);
	}
}
