import { join } from "node:path";
import { GATE_CONTEXT } from "../core/status.js";
import { isCloudCiBranch } from "../lib/check-config.js";
import { commandStderr } from "../lib/clis/process.js";
import { repoSlug } from "../lib/repo-context.js";
import { RULESET_NAME, requireGate, UncoveredRulesetError } from "./ruleset.js";
export async function requireChecks(ports, options) {
    const context = await ports.repoContext({
        github: true,
        defaultBranch: true,
    });
    if (!context.repo)
        throw new Error("could not resolve GitHub repository");
    const repo = repoSlug(context.repo);
    const defaultBranch = context.defaultBranch;
    const dir = await ports.files.mkdtemp(join(ports.platform.tmpdir(), "lapdog-require-"));
    try {
        const id = (await ports.gh.listRulesets(repo)).find(({ name }) => name === RULESET_NAME)?.id;
        const ruleset = requireGate(id === undefined ? undefined : await ports.gh.readRuleset(repo, id), { defaultBranch, upToDate: options?.upToDate });
        if (ruleset) {
            const file = join(dir, "ruleset.json");
            await ports.files.writeFile(file, JSON.stringify(ruleset));
            await ports.gh.saveRuleset(repo, file, id);
        }
        ports.print(`${repo}'s default branch ${ruleset ? "now" : "already"} requires the ${GATE_CONTEXT} status${options?.upToDate ? " (and branches to be up to date)" : ""}, which passes only when every Check has passed`);
        if (!options?.upToDate && defaultBranch) {
            const config = await ports
                .loadChecks(context.root)
                .catch(() => undefined);
            if (config &&
                !isCloudCiBranch(defaultBranch, config.cloudCiBranches, defaultBranch)) {
                ports.print(`Note: ${defaultBranch} has no cloud CI. Pass --up-to-date to require PRs to contain the latest ${defaultBranch} before merging.`);
            }
        }
    }
    catch (error) {
        if (error instanceof UncoveredRulesetError)
            throw error;
        throw new Error(`error: could not update the ${RULESET_NAME} ruleset on ${repo}: ${commandStderr(error).trim()}\nYou need admin access; private repos also need a paid GitHub plan.`);
    }
    finally {
        await ports.files.rm(dir, { recursive: true, force: true });
    }
}
