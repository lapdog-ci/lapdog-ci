import { checkStatus } from "../core/status.js";
import { errorMessage } from "../lib/clis/process.js";
import { outcome, postingOutcome } from "./outcome.js";
import { printCheckResults, printFailurePreviews } from "./report.js";
import { postFinal } from "./run-state.js";
export async function publishChecks({ plan, results, announceFailures, info, tree, state, store, noUpload, ports, }) {
    const result = outcome(plan, results, info.sha, info.workflow?.scanned.notRun ?? []);
    const checkWritePayload = {
        sha: info.sha,
        tree,
        branch: info.branch,
        checks: result.checks,
        logs: result.logs.map((entry) => ({
            name: entry.check.name,
            log: entry.log,
        })),
        notRun: info.workflow
            ? {
                workflowFile: info.workflow.scanned.workflowFile,
                entries: result.notRun.map(({ job, reason }) => ({ job, reason })),
            }
            : undefined,
    };
    const hasStorePayload = checkWritePayload.checks.length > 0 ||
        checkWritePayload.notRun !== undefined;
    let exitCode = result.exitCode;
    printCheckResults(result.results, result.width, ports.now(), result.notRun, ports.print);
    if (result.message === undefined) {
        const runPosts = result.checks.map(({ name, outcome }) => checkStatus(name, outcome));
        const posts = [...runPosts, ...result.carriedOverPosts];
        const reports = await Promise.all(posts.map((post) => postFinal(state, post)));
        const posted = reports.filter(Boolean).length;
        state.phase = "done";
        const repo = info.slug;
        const summary = postingOutcome(result, repo, info.sha, {
            posted,
            pendingFailures: announceFailures,
            finalFailures: posts.length - posted,
        });
        exitCode = summary.exitCode;
        const printSummary = () => {
            if (summary.message !== undefined)
                ports.print(summary.message);
        };
        if (state.stop.signal.aborted) {
            await printFailurePreviews(result.results, store, info.sha, ports.print);
            printSummary();
        }
        else {
            // Previews come before the totals line, and still print if the write fails.
            const written = hasStorePayload
                ? await store
                    .writeChecks({
                    ...checkWritePayload,
                    repo,
                    noUpload,
                })
                    .catch(async (writeError) => {
                    await printFailurePreviews(result.results, store, info.sha, ports.print);
                    printSummary();
                    throw writeError;
                })
                : undefined;
            await printFailurePreviews(result.results, store, info.sha, ports.print, written?.localPaths);
            printSummary();
            if (written?.uploadError)
                ports.log(`warning: results not uploaded (${written.uploadError}); they are only on this machine, and later commands use the Lapdog Cloud result if there is one`);
            if (state.stop.signal.aborted)
                return exitCode;
            if (written?.url) {
                await Promise.all(runPosts.map((post) => state.post({ ...post, targetUrl: written.url }, info.sha)));
            }
            if (state.stop.signal.aborted)
                return exitCode;
            try {
                const comment = await ports.postPrComment(repo, info.branch, info.sha, {
                    store,
                    extraChecks: result.carriedOverPosts,
                });
                if (comment) {
                    ports.print(`updated the lapdog comment on ${repo}#${comment.pr}`);
                }
                else {
                    ports.print(`no open pull request on ${repo} for ${info.branch}; not posting a comment`);
                }
            }
            catch (commentError) {
                ports.log(`warning: could not update PR comment (${errorMessage(commentError)})`);
            }
        }
    }
    else {
        if (hasStorePayload) {
            await store.writeChecks({
                ...checkWritePayload,
                noUpload: true,
            });
        }
        state.phase = "done";
        await printFailurePreviews(result.results, store, info.sha, ports.print);
        ports.print(result.message);
    }
    return exitCode;
}
