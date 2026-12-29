import { MAX_REUSE_COMMITS } from "../core/records.js";
import { GATE_CONTEXT, gateStatus } from "../core/status.js";
import { parseChecksYaml } from "../lib/check-config.js";
import { errorMessage } from "../lib/clis/process.js";
import { runWorkflowWithAct } from "./act-driver.js";
import { postGate } from "./gate.js";
import { checkOutcome } from "./outcome.js";
import { planRun } from "./plan.js";
import { preflight } from "./preflight.js";
import { publishChecks } from "./publish.js";
import { shutdownRun } from "./run-state.js";
import { resolveJobs } from "./schedule.js";
import { runScheduled } from "./scheduler-driver.js";
async function loadPriorDiffs(root, headTree, checks, latest, ports) {
    const diffs = new Map();
    const trees = new Set();
    for (const check of checks) {
        if (!check.run_if_changed)
            continue;
        const prior = latest.get(check.name);
        if (prior && prior.tree !== headTree && prior.outcome.status === "passed") {
            trees.add(prior.tree);
        }
    }
    await Promise.all([...trees].map(async (tree) => {
        try {
            const changed = await ports.git.diffPaths(root, tree, headTree);
            if (changed.includes("lapdog.yml")) {
                const yaml = await ports.git.showFile(root, tree, "lapdog.yml");
                const priorChecks = yaml === undefined ? null : (parseChecksYaml(yaml)?.checks ?? null);
                diffs.set(tree, { changed, priorChecks });
            }
            else {
                diffs.set(tree, { changed });
            }
        }
        catch {
            // Leave missing: planRun runs affected Checks when diff is unavailable.
        }
    }));
    return diffs;
}
export async function runChecks(options, ports) {
    const info = await preflight(options, ports);
    await ports.push(info.branch, info.noPush, info.sha, ports.log, ports.signal);
    ports.signal.throwIfAborted();
    const state = {
        phase: "running",
        stop: new AbortController(),
        toRun: [],
        results: new Map(),
        pendingPosted: new Set(),
        pendingDone: new Set(),
        finalPosts: new Map(),
        workers: new Set(),
        sha: info.sha,
        post: ports.postStatus.bind(null, info.slug),
    };
    ports.onInterrupt((deadline) => shutdownRun(state, deadline));
    try {
        const store = await ports.createCLIStore({ cwd: info.root, context: info });
        const commits = await ports.git
            .recentCommits(info.root, MAX_REUSE_COMMITS)
            .catch(() => []);
        const headTree = commits[0]?.tree ?? "";
        const trees = [...new Set(commits.map((commit) => commit.tree))];
        const latestStatuses = await store
            .latestChecksByTrees(trees)
            .then((checks) => new Map(checks.map((check) => [check.name, check])))
            .catch((error) => {
            ports.log(`warning: could not read earlier results (${errorMessage(error)}); running every selected Check`);
            return new Map();
        });
        const diffs = options.force
            ? new Map()
            : await loadPriorDiffs(info.root, headTree, info.checks, latestStatuses, ports);
        const plan = planRun(info.checks, {
            only: options.only,
            force: options.force,
            headSha: info.sha,
            headTree,
            latest: latestStatuses,
            diffs,
        });
        state.toRun = plan.run;
        if (state.stop.signal.aborted)
            return;
        // An interrupted Run must not leave an earlier green gate standing.
        // The gate speaks for lapdog.yml only, so a workflow Run never posts it.
        const gatePending = !info.workflow && plan.run.length > 0
            ? state.post({
                context: GATE_CONTEXT,
                state: "pending",
                description: "running…",
            }, info.sha)
            : undefined;
        if (gatePending) {
            state.pendingDone.add(gatePending.then(() => undefined));
            // An old green gate would survive a failure nobody can post over it.
            const cleared = await gatePending;
            if (state.stop.signal.aborted)
                return;
            if (!cleared) {
                const posted = await ports.gh
                    .readStatuses(info.slug, info.sha)
                    .catch(() => undefined);
                if (!posted || posted.get(GATE_CONTEXT) === "success")
                    return 1;
            }
        }
        const execution = info.workflow
            ? runWorkflowWithAct(info.workflow, plan.run, state, options.jobs, info.root, ports, info.repo.name)
            : runScheduled(plan.run, state, resolveJobs(options.jobs, info.jobs), info.root, ports);
        state.workers.add(execution);
        const { results, announceFailures } = await execution;
        state.workers.delete(execution);
        if (state.stop.signal.aborted)
            return;
        state.phase = "posting";
        const exitCode = await publishChecks({
            plan,
            results,
            announceFailures,
            info,
            tree: headTree,
            state,
            store,
            noUpload: options.noUpload,
            ports,
        });
        if (state.stop.signal.aborted || info.workflow)
            return exitCode;
        const current = [...plan.skipped, ...results];
        const latest = new Map([...latestStatuses]
            .filter(([, check]) => check.sha === info.sha)
            .map(([name, check]) => [name, check.outcome]));
        for (const result of current)
            latest.set(result.check.name, result.status === "reused"
                ? result.stored.outcome
                : checkOutcome(result));
        const names = info.checks.map((check) => check.name);
        const gated = await postGate(gateStatus(names, latest), names, {
            read: () => ports.gh.readStatuses(info.slug, info.sha),
            post: (post) => state.post(post, info.sha),
            log: ports.log,
        });
        return gated ? exitCode : 1;
    }
    catch (error) {
        if (!ports.signal.aborted)
            await shutdownRun(state, ports.now().getTime() + 10_000);
        throw error;
    }
}
