import { CloudStore } from "../cloud/cloud-store.js";
import { describeError } from "../cloud/upload-transport.js";
import { CloudStoreError, } from "../core/store.js";
import { selectRunsToUpload } from "../core/sync.js";
import { resolveApiUrl, resolveToken } from "./auth-store.js";
import * as git from "./clis/git.js";
import { createLocalStore } from "./local-store.js";
import { readGitHubRepo, repoSlug } from "./repo-context.js";
const checkKey = (commit, name) => `check:${commit}:${name}`;
const runKey = (commit, name) => `run:${commit}:${name}`;
const screensKey = (commit) => `screens:${commit}`;
export class CLIStore {
    local;
    cloud;
    isLoggedIn;
    stderr;
    loaded = new Map();
    notUploaded = new Set();
    warnedCloudRead = false;
    resolveSyncCloud;
    constructor(options) {
        this.local = options.local;
        this.cloud = options.cloud;
        this.isLoggedIn = options.isLoggedIn;
        this.stderr = options.stderr ?? console.error;
        this.resolveSyncCloud = options.cloudForSync ?? (() => this.cloud);
    }
    load(commit) {
        let loaded = this.loaded.get(commit);
        if (!loaded) {
            loaded = this.readStores(commit);
            this.loaded.set(commit, loaded);
        }
        return loaded;
    }
    async readStores(commit) {
        if (!(await this.isLoggedIn()))
            return {
                records: await this.local.readCommit(commit),
                cloudRead: false,
            };
        const [local, cloud] = await Promise.all([
            this.local.readCommit(commit),
            this.cloud.readCommit(commit).catch((error) => {
                if (!this.warnedCloudRead)
                    this.stderr(`warning: could not read Lapdog Cloud (${describeError(error)}); using the results on this machine`);
                this.warnedCloudRead = true;
                return undefined;
            }),
        ]);
        if (!cloud)
            return { records: local, cloudRead: false };
        const notRunJobs = new Set(cloud.notRun.map(({ job }) => job));
        return {
            cloudRead: true,
            records: {
                ...cloud,
                checks: this.fillGaps(cloud.checks, local.checks, (name) => checkKey(commit, name)),
                runs: this.fillGaps(cloud.runs, local.runs, (name) => runKey(commit, name)),
                notRun: [
                    ...cloud.notRun,
                    ...local.notRun.filter(({ job }) => !notRunJobs.has(job)),
                ],
                screens: this.notUploaded.has(screensKey(commit))
                    ? local.screens
                    : (cloud.screens ?? local.screens),
            },
        };
    }
    /** The cloud entry wins, except over one this process wrote and could not upload. */
    fillGaps(cloud, local, key) {
        const kept = cloud.filter(({ name }) => !this.notUploaded.has(key(name)));
        const names = new Set(kept.map(({ name }) => name));
        return [
            ...kept,
            ...local
                .filter(({ name }) => !names.has(name))
                .map((entry) => ({ ...entry, localOnly: true })),
        ];
    }
    wroteLocally(commit, keys) {
        this.loaded.delete(commit);
        for (const key of keys)
            this.notUploaded.add(key);
    }
    async tryCloudWrite(localResult, keys, cloudWrite, keepLocalId = false) {
        try {
            const cloudResult = await cloudWrite();
            for (const key of keys)
                this.notUploaded.delete(key);
            return {
                ...localResult,
                ...(cloudResult.id && !keepLocalId ? { id: cloudResult.id } : {}),
                ...(cloudResult.url ? { url: cloudResult.url } : {}),
            };
        }
        catch (error) {
            if (error instanceof CloudStoreError) {
                if (error.code === "not_authenticated" ||
                    error.code === "missing_app") {
                    return localResult;
                }
                if (error.code === "partial_upload") {
                    for (const key of keys)
                        this.notUploaded.delete(key);
                    this.stderr(`warning: ${error.message}`);
                    return {
                        ...localResult,
                        ...(error.recordId && !keepLocalId ? { id: error.recordId } : {}),
                        ...(error.recordUrl ? { url: error.recordUrl } : {}),
                    };
                }
                return { ...localResult, uploadError: error.message };
            }
            return { ...localResult, uploadError: describeError(error) };
        }
    }
    async latestRun(commit, name) {
        const { runs } = await this.readCommit(commit);
        return runs.find((entry) => entry.name === name);
    }
    async listRuns(commit) {
        return (await this.readCommit(commit)).runs;
    }
    async listChecks(commit) {
        const { checks, notRun } = await this.readCommit(commit);
        return { checks, notRun };
    }
    async latestChecksByTrees(trees) {
        if (trees.length === 0)
            return [];
        if (!(await this.isLoggedIn()))
            return await this.local.latestChecksByTrees(trees);
        const [local, cloud] = await Promise.all([
            this.local.latestChecksByTrees(trees),
            this.cloud.latestChecksByTrees(trees).catch((error) => {
                if (!this.warnedCloudRead)
                    this.stderr(`warning: could not read Lapdog Cloud (${describeError(error)}); using the results on this machine`);
                this.warnedCloudRead = true;
                return undefined;
            }),
        ]);
        if (!cloud)
            return local;
        const merged = new Map(cloud.map((entry) => [entry.name, entry]));
        for (const entry of local) {
            const existing = merged.get(entry.name);
            if (!existing ||
                trees.indexOf(entry.tree) < trees.indexOf(existing.tree)) {
                merged.set(entry.name, { ...entry, localOnly: true });
            }
        }
        return [...merged.values()].sort((a, b) => a.name.localeCompare(b.name));
    }
    async readLog(target) {
        const { records, cloudRead } = await this.load(target.commit);
        const entry = target.kind === "check"
            ? records.checks.find(({ name }) => name === target.name)
            : records.runs.find(({ id }) => id === target.id);
        const store = cloudRead && !entry?.localOnly ? this.cloud : this.local;
        return await store.readLog(target);
    }
    async readScreens(commit) {
        return (await this.readCommit(commit)).screens;
    }
    async readCommit(commit) {
        return (await this.load(commit)).records;
    }
    async writeRun(input) {
        const localResult = await this.local.writeRun(input);
        const result = { id: localResult.id };
        const { commit, name } = input.record;
        const keys = [runKey(commit, name)];
        this.wroteLocally(commit, keys);
        if (input.noUpload) {
            return result;
        }
        const upload = {
            ...input,
            localId: localResult.id,
            ...(localResult.localPath ? { localPath: localResult.localPath } : {}),
        };
        return await this.tryCloudWrite(result, keys, () => this.cloud.writeRun(upload), true);
    }
    async writeChecks(input) {
        const localResult = await this.local.writeChecks(input);
        const result = {
            ...(localResult.id ? { id: localResult.id } : {}),
            ...(localResult.localPaths ? { localPaths: localResult.localPaths } : {}),
        };
        const keys = input.checks.map(({ name }) => checkKey(input.sha, name));
        this.wroteLocally(input.sha, keys);
        if (input.noUpload) {
            return result;
        }
        const upload = {
            ...input,
            ...(localResult.localPaths ? { localPaths: localResult.localPaths } : {}),
        };
        return await this.tryCloudWrite(result, keys, () => this.cloud.writeChecks(upload));
    }
    async writeScreens(input) {
        const localResult = await this.local.writeScreens(input);
        const result = {
            ...(localResult.id ? { id: localResult.id } : {}),
        };
        const keys = [screensKey(input.headSha)];
        this.wroteLocally(input.headSha, keys);
        if (input.noUpload) {
            return result;
        }
        return await this.tryCloudWrite(result, keys, () => this.cloud.writeScreens(input));
    }
    async sync(commit, options) {
        const local = await this.local.readCommit(commit);
        const { present = { checks: [], runs: [], screens: null }, token, apiUrl, } = await options.prepare(local);
        const presentCheckNames = new Set(present.checks.map((c) => c.name));
        const checks = local.checks.filter((c) => !presentCheckNames.has(c.name));
        const runs = selectRunsToUpload(local.runs, present.runs);
        const screens = present.screens ? undefined : local.screens;
        options.onUploadStart?.({
            checks: checks.length,
            runs: runs.length,
            screens: Boolean(screens),
        });
        const targetCloud = this.resolveSyncCloud({ apiUrl, token });
        let uploadedRunId;
        let uploadedScreensId;
        if (checks.length > 0) {
            const localPaths = new Map();
            const logs = await Promise.all(checks.map(async ({ name }) => {
                const stored = await this.local.readLog({
                    kind: "check",
                    commit,
                    name,
                });
                if (stored?.localPath)
                    localPaths.set(name, stored.localPath);
                return { name, log: stored?.content };
            }));
            const res = await targetCloud.writeChecks({
                repo: options.repo,
                branch: options.branch,
                sha: commit,
                checks,
                logs,
                ...(localPaths.size > 0 ? { localPaths } : {}),
            });
            uploadedRunId = res.id;
        }
        for (const r of runs) {
            const stored = await this.local.readLog({
                kind: "run",
                commit,
                id: r.id,
            });
            await targetCloud.writeRun({
                repo: options.repo,
                branch: options.branch,
                localId: r.id,
                ...(stored?.localPath ? { localPath: stored.localPath } : {}),
                record: r.record,
                files: stored === undefined
                    ? []
                    : [
                        {
                            name: "output.log",
                            bytes: Buffer.from(stored.content, "utf8"),
                            mediaType: "text/plain",
                        },
                    ],
            });
        }
        if (screens?.outDir) {
            const res = await targetCloud.writeScreens({
                ...screens,
                outDir: screens.outDir,
                repo: options.repo,
                branch: options.branch,
            });
            uploadedScreensId = res.id;
        }
        return {
            local,
            checks,
            runs,
            screens,
            uploadedRunId,
            uploadedScreensId,
        };
    }
}
export async function createCLIStore(options) {
    const cwd = options?.cwd ?? process.cwd();
    const root = options?.context?.root ?? (await git.repositoryRoot(cwd));
    const local = await createLocalStore(cwd);
    const cloud = new CloudStore({
        resolveRepoContext: async () => {
            try {
                const [repo, branch] = await Promise.all([
                    options?.context?.repo ?? readGitHubRepo(root),
                    options?.context?.branch ?? git.currentBranch(root),
                ]);
                return { repo: repoSlug(repo), branch };
            }
            catch {
                return null;
            }
        },
    });
    return new CLIStore({
        local,
        cloud,
        isLoggedIn: async () => Boolean(await resolveToken(resolveApiUrl())),
        cloudForSync: ({ apiUrl, token }) => new CloudStore({
            deps: {
                apiUrl,
                resolveToken: async () => token ? { token, source: "env" } : null,
                requireApp: false,
                stdout: () => undefined,
            },
        }),
    });
}
