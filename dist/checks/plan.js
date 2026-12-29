import picomatch from "picomatch";
import { checkCompleted } from "../core/outcomes.js";
function dependencyClosure(byName, seeds) {
    const names = new Set(seeds);
    const queue = [...names];
    for (const name of queue) {
        for (const dependency of byName.get(name)?.depends_on ?? []) {
            if (names.has(dependency))
                continue;
            names.add(dependency);
            queue.push(dependency);
        }
    }
    return names;
}
function matchesChangedPath(patterns, files) {
    return files.some((file) => {
        let included = false;
        for (const pattern of patterns) {
            const negative = pattern.startsWith("!");
            const matcher = picomatch(negative ? pattern.slice(1) : pattern, {
                // Changed paths such as .github/** or src/.env must match too.
                dot: true,
            });
            if (matcher(file))
                included = !negative;
        }
        return included;
    });
}
const checkSignature = (c) => JSON.stringify([
    c.command,
    c.timeout,
    c.copy,
    c.depends_on,
    c.run_if_changed,
]);
function configMatches(checkName, headByName, priorChecks) {
    if (priorChecks === undefined)
        return true;
    if (priorChecks === null)
        return false;
    const priorByName = new Map(priorChecks.map((check) => [check.name, check]));
    for (const name of dependencyClosure(headByName, [checkName])) {
        const head = headByName.get(name);
        const prior = priorByName.get(name);
        if (!(head && prior && checkSignature(head) === checkSignature(prior)))
            return false;
    }
    return true;
}
function reuseSameCommit(check, prior, headSha, latest) {
    if (prior.outcome.status !== "blocked") {
        return { reused: { check, status: "reused", stored: prior } };
    }
    const blockers = prior.outcome.blockedOn;
    const stillBlocked = blockers.every((name) => {
        const dep = latest.get(name);
        if (!(dep && dep.sha === headSha && checkCompleted(dep.outcome)))
            return false;
        const { status } = dep.outcome;
        return (status === "failed" || status === "timed-out" || status === "blocked");
    });
    return stillBlocked
        ? { reused: { check, status: "reused", stored: prior }, blockers }
        : undefined;
}
function reuseEarlierCommit(check, prior, headTree, byName, diffs) {
    if (prior.outcome.status !== "passed")
        return undefined;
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
    if (!configMatches(check.name, byName, diff.priorChecks))
        return undefined;
    return {
        check,
        status: "reused",
        stored: prior,
        from: { sha: prior.sha, reason: "no-matching-changes" },
    };
}
export function planRun(checks, options) {
    const byName = new Map(checks.map((check) => [check.name, check]));
    // --only selects the named Checks and their transitive dependencies.
    const selection = options.only && dependencyClosure(byName, options.only);
    const selected = selection
        ? checks.filter((check) => selection.has(check.name))
        : checks;
    const { force, headSha, headTree, latest, diffs } = options;
    const skipped = new Map();
    const blockedCandidates = new Map();
    const seeds = new Set();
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
                if (match.blockers)
                    blockedCandidates.set(check, match.blockers);
            }
            else {
                seeds.add(check.name);
            }
            continue;
        }
        const match = reuseEarlierCommit(check, prior, headTree, byName, diffs);
        if (match)
            skipped.set(check.name, match);
        else
            seeds.add(check.name);
    }
    const mustRun = resolveRunSet(byName, seeds, blockedCandidates);
    return {
        selected,
        run: selected.filter((check) => mustRun.has(check.name)),
        skipped: [...skipped.values()].filter(({ check }) => !mustRun.has(check.name)),
    };
}
function resolveRunSet(byName, seeds, blockedCandidates) {
    // Required dependencies run because their output may be missing locally.
    let mustRun = dependencyClosure(byName, seeds);
    // A dependency added by the closure can invalidate another blocked result.
    for (;;) {
        const additional = [];
        for (const [check, dependencies] of blockedCandidates) {
            if (mustRun.has(check.name) ||
                !dependencies.some((dep) => mustRun.has(dep)))
                continue;
            blockedCandidates.delete(check);
            additional.push(check.name);
        }
        if (additional.length === 0)
            return mustRun;
        mustRun = dependencyClosure(byName, [...mustRun, ...additional]);
    }
}
