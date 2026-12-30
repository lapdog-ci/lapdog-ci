import { CloudStore } from "../cloud/cloud-store.js";
import {
	describeError,
	formatNotUploadedMessage,
	SIGNED_OUT_NOTICE,
} from "../cloud/upload-transport.js";
import type { GitHubRepo } from "../core/ports.js";
import type { CheckRecord, StoredNotRun } from "../core/records.js";
import {
	CloudStoreError,
	type CommitRecords,
	type LogTarget,
	type Store,
	type StoredCheck,
	type StoredLog,
	type StoredRun,
	type StoredScreens,
	type TreeCheckResult,
	type WriteChecksInput,
	type WriteChecksResult,
	type WriteRunInput,
	type WriteRunResult,
	type WriteScreensInput,
	type WriteScreensResult,
} from "../core/store.js";
import { type PresentRunRef, selectRunsToUpload } from "../core/sync.js";
import { resolveApiUrl, resolveToken } from "./auth-store.js";
import { type RepoAccess, repoAccess } from "./clis/gh.js";
import * as git from "./clis/git.js";
import { createLocalStore } from "./local-store.js";
import { readGitHubRepo, repoSlug } from "./repo-context.js";

export interface SyncPresent {
	checks: ReadonlyArray<{ name: string }>;
	runs: ReadonlyArray<PresentRunRef>;
	screens: unknown | null;
}

export interface SyncOptions {
	repo: string;
	branch: string;
	prepare: (local: CommitRecords) => Promise<{
		present?: SyncPresent;
		token?: string;
		apiUrl?: string;
	}>;
	onUploadStart?: (counts: {
		checks: number;
		runs: number;
		screens: boolean;
	}) => void;
}

export interface SyncResult {
	local: CommitRecords;
	checks: CheckRecord[];
	runs: StoredRun[];
	screens?: StoredScreens;
	uploadedRunId?: string;
	uploadedScreensId?: string;
}

export interface CLIStoreOptions {
	local: Store;
	cloud: Store;
	isLoggedIn: () => Promise<boolean>;
	stderr?: (line: string) => void;
	repoAccess?: (repo: string) => Promise<RepoAccess | null>;
	resolveRepo?: () => Promise<string | null>;
	apiUrl?: string;
	cloudForSync?: (options: { apiUrl?: string; token?: string }) => Store;
}

type Loaded = {
	records: CommitRecords;
	/** False when signed out or when the Cloud Store could not be read. */
	cloudRead: boolean;
};

const checkKey = (commit: string, name: string) => `check:${commit}:${name}`;
const runKey = (commit: string, name: string) => `run:${commit}:${name}`;
const screensKey = (commit: string) => `screens:${commit}`;

export class CLIStore implements Store {
	private readonly local: Store;
	private readonly cloud: Store;
	private readonly isLoggedIn: () => Promise<boolean>;
	private readonly stderr: (line: string) => void;
	private readonly checkRepoAccess: (
		repo: string,
	) => Promise<RepoAccess | null>;
	private readonly resolveRepo?: () => Promise<string | null>;
	private readonly apiUrl?: string;
	private readonly loaded = new Map<string, Promise<Loaded>>();
	private readonly notUploaded = new Set<string>();
	private warnedCloudRead = false;
	private readonly resolveSyncCloud: (options: {
		apiUrl?: string;
		token?: string;
	}) => Store;

	constructor(options: CLIStoreOptions) {
		this.local = options.local;
		this.cloud = options.cloud;
		this.isLoggedIn = options.isLoggedIn;
		this.stderr = options.stderr ?? console.error;
		this.checkRepoAccess = options.repoAccess ?? repoAccess;
		this.resolveRepo = options.resolveRepo;
		this.apiUrl = options.apiUrl;
		this.resolveSyncCloud = options.cloudForSync ?? (() => this.cloud);
	}

	private load(commit: string): Promise<Loaded> {
		let loaded = this.loaded.get(commit);
		if (!loaded) {
			loaded = this.readStores(commit);
			this.loaded.set(commit, loaded);
		}
		return loaded;
	}

	private async readStores(commit: string): Promise<Loaded> {
		if (!(await this.isLoggedIn()))
			return {
				records: await this.local.readCommit(commit),
				cloudRead: false,
			};
		const [local, cloud] = await Promise.all([
			this.local.readCommit(commit),
			this.cloud.readCommit(commit).catch((error) => {
				if (!this.warnedCloudRead)
					this.stderr(
						`warning: could not read Lapdog Cloud (${describeError(error)}); using the results on this machine`,
					);
				this.warnedCloudRead = true;
				return undefined;
			}),
		]);
		if (!cloud) return { records: local, cloudRead: false };
		const notRunJobs = new Set(cloud.notRun.map(({ job }) => job));
		return {
			cloudRead: true,
			records: {
				...cloud,
				checks: this.fillGaps(cloud.checks, local.checks, (name) =>
					checkKey(commit, name),
				),
				runs: this.fillGaps(cloud.runs, local.runs, (name) =>
					runKey(commit, name),
				),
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
	private fillGaps<T extends { name: string }>(
		cloud: T[],
		local: T[],
		key: (name: string) => string,
	): T[] {
		const kept = cloud.filter(({ name }) => !this.notUploaded.has(key(name)));
		const names = new Set(kept.map(({ name }) => name));
		return [
			...kept,
			...local
				.filter(({ name }) => !names.has(name))
				.map((entry) => ({ ...entry, localOnly: true })),
		];
	}

	private wroteLocally(commit: string, keys: string[]) {
		this.loaded.delete(commit);
		for (const key of keys) this.notUploaded.add(key);
	}

	private async tryCloudWrite<
		T extends { id?: string; url?: string; uploadError?: string },
	>(
		localResult: T,
		keys: string[],
		cloudWrite: () => Promise<{ id?: string; url?: string }>,
		keepLocalId = false,
		repo?: string,
	): Promise<T> {
		try {
			const cloudResult = await cloudWrite();
			for (const key of keys) this.notUploaded.delete(key);
			return {
				...localResult,
				...(cloudResult.id && !keepLocalId ? { id: cloudResult.id } : {}),
				...(cloudResult.url ? { url: cloudResult.url } : {}),
			};
		} catch (error) {
			if (error instanceof CloudStoreError) {
				if (error.code === "not_authenticated") {
					this.stderr(SIGNED_OUT_NOTICE);
					return localResult;
				}
				if (error.code === "missing_app") {
					const repoName = repo ?? (await this.resolveRepo?.()) ?? undefined;
					const access = repoName ? await this.checkRepoAccess(repoName) : null;
					this.stderr(
						formatNotUploadedMessage(
							repoName ?? "this repository",
							access,
							this.apiUrl ?? resolveApiUrl(),
						),
					);
					return localResult;
				}
				if (error.code === "partial_upload") {
					for (const key of keys) this.notUploaded.delete(key);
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

	async latestRun(
		commit: string,
		name: string,
	): Promise<StoredRun | undefined> {
		const { runs } = await this.readCommit(commit);
		return runs.find((entry) => entry.name === name);
	}

	async listRuns(commit: string): Promise<StoredRun[]> {
		return (await this.readCommit(commit)).runs;
	}

	async listChecks(
		commit: string,
	): Promise<{ checks: StoredCheck[]; notRun: StoredNotRun[] }> {
		const { checks, notRun } = await this.readCommit(commit);
		return { checks, notRun };
	}

	async latestChecksByTrees(
		trees: readonly string[],
	): Promise<TreeCheckResult[]> {
		if (trees.length === 0) return [];
		if (!(await this.isLoggedIn()))
			return await this.local.latestChecksByTrees(trees);
		const [local, cloud] = await Promise.all([
			this.local.latestChecksByTrees(trees),
			this.cloud.latestChecksByTrees(trees).catch((error) => {
				if (!this.warnedCloudRead)
					this.stderr(
						`warning: could not read Lapdog Cloud (${describeError(error)}); using the results on this machine`,
					);
				this.warnedCloudRead = true;
				return undefined;
			}),
		]);
		if (!cloud) return local;
		const merged = new Map(cloud.map((entry) => [entry.name, entry]));
		for (const entry of local) {
			const existing = merged.get(entry.name);
			if (
				!existing ||
				trees.indexOf(entry.tree) < trees.indexOf(existing.tree)
			) {
				merged.set(entry.name, { ...entry, localOnly: true });
			}
		}
		return [...merged.values()].sort((a, b) => a.name.localeCompare(b.name));
	}

	async readLog(target: LogTarget): Promise<StoredLog | undefined> {
		const { records, cloudRead } = await this.load(target.commit);
		const entry =
			target.kind === "check"
				? records.checks.find(({ name }) => name === target.name)
				: records.runs.find(({ id }) => id === target.id);
		const store = cloudRead && !entry?.localOnly ? this.cloud : this.local;
		return await store.readLog(target);
	}

	async readScreens(commit: string): Promise<StoredScreens | undefined> {
		return (await this.readCommit(commit)).screens;
	}

	async readCommit(commit: string): Promise<CommitRecords> {
		return (await this.load(commit)).records;
	}

	async writeRun(input: WriteRunInput): Promise<WriteRunResult> {
		const localResult = await this.local.writeRun(input);
		const result: WriteRunResult = { id: localResult.id };
		const { commit, name } = input.record;
		const keys = [runKey(commit, name)];
		this.wroteLocally(commit, keys);
		if (input.noUpload) {
			return result;
		}
		const upload: WriteRunInput = {
			...input,
			localId: localResult.id,
			...(localResult.localPath ? { localPath: localResult.localPath } : {}),
		};
		return await this.tryCloudWrite(
			result,
			keys,
			() => this.cloud.writeRun(upload),
			true,
			input.repo,
		);
	}

	async writeChecks(input: WriteChecksInput): Promise<WriteChecksResult> {
		const localResult = await this.local.writeChecks(input);
		const result: WriteChecksResult = {
			...(localResult.id ? { id: localResult.id } : {}),
			...(localResult.localPaths ? { localPaths: localResult.localPaths } : {}),
		};
		const keys = input.checks.map(({ name }) => checkKey(input.sha, name));
		this.wroteLocally(input.sha, keys);
		if (input.noUpload) {
			return result;
		}
		const upload: WriteChecksInput = {
			...input,
			...(localResult.localPaths ? { localPaths: localResult.localPaths } : {}),
		};
		return await this.tryCloudWrite(
			result,
			keys,
			() => this.cloud.writeChecks(upload),
			false,
			input.repo,
		);
	}

	async writeScreens(input: WriteScreensInput): Promise<WriteScreensResult> {
		const localResult = await this.local.writeScreens(input);
		const result: WriteScreensResult = {
			...(localResult.id ? { id: localResult.id } : {}),
		};
		const keys = [screensKey(input.headSha)];
		this.wroteLocally(input.headSha, keys);
		if (input.noUpload) {
			return result;
		}
		return await this.tryCloudWrite(
			result,
			keys,
			() => this.cloud.writeScreens(input),
			false,
			input.repo,
		);
	}

	async sync(commit: string, options: SyncOptions): Promise<SyncResult> {
		const local = await this.local.readCommit(commit);
		const {
			present = { checks: [], runs: [], screens: null },
			token,
			apiUrl,
		} = await options.prepare(local);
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
		let uploadedRunId: string | undefined;
		let uploadedScreensId: string | undefined;
		if (checks.length > 0) {
			const localPaths = new Map<string, string>();
			const logs = await Promise.all(
				checks.map(async ({ name }) => {
					const stored = await this.local.readLog({
						kind: "check",
						commit,
						name,
					});
					if (stored?.localPath) localPaths.set(name, stored.localPath);
					return { name, log: stored?.content };
				}),
			);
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
				files:
					stored === undefined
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

export async function createCLIStore(options?: {
	cwd?: string;
	context?: { root: string; branch: string; repo?: GitHubRepo };
	print?: (line: string) => void;
}): Promise<CLIStore> {
	const cwd = options?.cwd ?? process.cwd();
	const root = options?.context?.root ?? (await git.repositoryRoot(cwd));
	const local = await createLocalStore(cwd);
	const cloud = new CloudStore({
		deps: { stdout: options?.print },
		resolveRepoContext: async () => {
			try {
				const [repo, branch] = await Promise.all([
					options?.context?.repo ?? readGitHubRepo(root),
					options?.context?.branch ?? git.currentBranch(root),
				]);
				return { repo: repoSlug(repo), branch };
			} catch {
				return null;
			}
		},
	});
	return new CLIStore({
		local,
		cloud,
		isLoggedIn: async () => Boolean(await resolveToken(resolveApiUrl())),
		resolveRepo: async () => {
			try {
				const repo = options?.context?.repo ?? (await readGitHubRepo(root));
				return repoSlug(repo);
			} catch {
				return null;
			}
		},
		cloudForSync: ({ apiUrl, token }) =>
			new CloudStore({
				deps: {
					apiUrl,
					resolveToken: async () =>
						token ? { token, source: "env" as const } : null,
					stdout: () => undefined,
				},
			}),
	});
}
