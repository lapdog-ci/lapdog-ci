import { createHash } from "node:crypto";
import { isAbsolute, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { GitHubRepo } from "../core/ports.js";
import type { CommandPorts } from "../lib/ports.js";
import { repoSlug } from "../lib/repo-context.js";
import {
	buildStorybook,
	captureStories,
	manifestSchema,
	renderSentinel,
	type StorybookOptions,
} from "./capture.js";
import { compareStories, type StoryResult } from "./compare.js";
import { touchesUi } from "./paths.js";
import { publishReport } from "./publish.js";
import { buildReport } from "./report.js";

const hash = (input: string | Buffer) =>
	createHash("sha256").update(input).digest("hex").slice(0, 12);

function repositoryPath(path: string): string {
	const relative = posix
		.normalize(path.replaceAll("\\", "/"))
		.replace(/\/+$/, "");
	if (
		!relative ||
		relative === "." ||
		isAbsolute(path) ||
		relative.startsWith("/") ||
		relative === ".." ||
		relative.startsWith("../")
	)
		throw new Error(`Expected a path inside the repository: ${path}`);
	return relative;
}

export type Options = {
	storybookConfig: string;
	storybookOutput: string;
	installCommand: string;
	buildCommand: string;
	storySelector: string;
	watch: string[];
	installBrowser?: boolean;
	withDeps?: boolean;
	head: string;
	base?: string;
	pr?: string;
	dryRun?: boolean;
	noUpload?: boolean;
	noCloud?: boolean;
	cache: boolean;
	out?: string;
};

export async function runScreens(options: Options, ports: CommandPorts) {
	const log = ports.timestampedLog(ports.monotonicTime());
	const { mkdir, writeFile } = ports.files;
	const { git, signal } = ports;

	if (options.installBrowser || options.withDeps) {
		const cli = fileURLToPath(
			new URL("./cli.js", import.meta.resolve("playwright/package.json")),
		);
		const args = [
			cli,
			"install",
			...(options.withDeps ? ["--with-deps"] : []),
			"chromium",
		];
		return ports.runNodeCli(args);
	}

	if (!options.dryRun) {
		const root = await git.repositoryRoot(ports.cwd);
		const cloudRequired = await ports.readCloudRequired(root);
		if (cloudRequired && !options.noCloud) {
			const [head, github] = await Promise.all([
				git.headCommit(root),
				ports.readGitHubRepo().catch(() => undefined),
			]);
			await ports.requireSignIn({
				command: "screens",
				cloudRequired,
				noCloud: options.noCloud,
				repo: github ? repoSlug(github) : undefined,
				commit: head,
				log: ports.log,
			});
		}
	}

	const storybook = {
		config: repositoryPath(options.storybookConfig),
		output: repositoryPath(options.storybookOutput),
		installCommand: options.installCommand,
		buildCommand: options.buildCommand,
		selector: options.storySelector,
	};
	const watch = options.watch.map(
		(path) => repositoryPath(path) + (path.endsWith("/") ? "/" : ""),
	);
	const { context, base, head, pr } = await resolveComparison(
		options,
		ports,
		log,
	);
	const { root: repo, branch, repo: github } = context;
	log(`base ${base.slice(0, 7)} → head ${head.slice(0, 7)}`);

	const commonDir = resolve(repo, await git.commonDir(repo));
	const cache = join(
		ports.platform.homedir(),
		".cache/lapdog",
		"screens",
		hash(commonDir),
		hash(JSON.stringify(storybook)),
	);
	const outDir =
		options.out ??
		join(cache, "out", `${head.slice(0, 7)}-${base.slice(0, 7)}`);
	const comparison = {
		repo,
		storybook,
		watch,
		cache,
		outDir,
		base,
		head,
		useCache: options.cache,
	};
	const { results, note } = await captureComparison(comparison, ports, log);

	signal.throwIfAborted();
	if (!(github && pr)) {
		await mkdir(outDir, { recursive: true });
		const report = join(outDir, "comment.md");
		await writeFile(
			report,
			buildReport(base, head, results, (file) => file, note),
		);
		log(`dry run: ${report}`);
		return;
	}

	const store = await ports.createCLIStore({ cwd: repo, context });
	const storyCount = results.filter(({ images }) => images.length > 0).length;
	if (storyCount > 0)
		log(
			`Uploading ${storyCount} ${storyCount === 1 ? "story" : "stories"} to GitHub`,
		);
	await publishReport(github, { results, outDir }, ports.gh);
	const written = await store.writeScreens({
		repo: repoSlug(github),
		branch: branch || undefined,
		baseSha: base,
		headSha: head,
		note,
		storybookConfig: storybook.config,
		results,
		outDir,
		noUpload: Boolean(options.noUpload),
	});
	if (written.uploadError) {
		ports.log(
			`warning: results not uploaded (${written.uploadError}); they are only on this machine, and later commands use the Lapdog Cloud result if there is one`,
		);
	}

	signal.throwIfAborted();
	const comment = await ports.postPrComment(repoSlug(github), branch, head, {
		pr,
		store,
	});
	if (comment) log(`comment: ${comment.url}`);
}

export async function resolveComparison(
	options: Pick<Options, "base" | "dryRun" | "head" | "pr">,
	ports: CommandPorts,
	log: (message: string) => void = () => undefined,
) {
	const { git, signal } = ports;
	const context = await ports.repoContext({
		github: !options.dryRun,
		defaultBranch: Boolean(options.dryRun && !options.base),
		offline: options.dryRun,
	});
	const { root: repo, branch, defaultBranch, repo: github } = context;
	signal.throwIfAborted();
	const head =
		options.head === "HEAD"
			? context.head
			: await git.resolveCommit(repo, options.head);

	if (options.dryRun || !github) {
		const baseBranch = defaultBranch ?? "main";
		const base = options.base
			? await git.resolveCommit(repo, options.base)
			: await git.mergeBase(repo, `origin/${baseBranch}`, head);
		log(
			options.base
				? `comparing with ${options.base}`
				: `comparing with ${baseBranch} (default branch, --dry-run)`,
		);
		return { context, base, head, pr: undefined };
	}

	const { pr, baseBranch } = await resolvePullRequest(
		options,
		github,
		branch,
		head,
		ports,
	);
	signal.throwIfAborted();
	if (options.base) {
		const base = await git.resolveCommit(repo, options.base);
		log(`comparing with ${options.base} (PR #${pr})`);
		return { context, base, head, pr };
	}
	await git.fetchOriginBranch(repo, baseBranch);
	signal.throwIfAborted();
	const base = await git.mergeBase(repo, `origin/${baseBranch}`, head);
	log(`comparing with ${baseBranch} (PR #${pr})`);
	return { context, base, head, pr };
}

function lookupReason(error: unknown): string {
	return (
		(error instanceof Error &&
			"stderr" in error &&
			typeof error.stderr === "string" &&
			error.stderr.trim()) ||
		(error instanceof Error ? error.message : String(error))
	);
}

async function resolvePullRequest(
	options: Pick<Options, "base" | "pr">,
	github: GitHubRepo,
	branch: string,
	head: string,
	ports: CommandPorts,
): Promise<{ pr: number; baseBranch: string }> {
	if (!(branch || options.pr))
		throw new Error("switch to a branch or pass --pr when publishing screens");
	const requestedPr = options.pr === undefined ? undefined : Number(options.pr);
	if (
		requestedPr !== undefined &&
		(!Number.isSafeInteger(requestedPr) || requestedPr < 1)
	)
		throw new Error(
			`invalid PR number "${options.pr}"; pass a positive integer to --pr`,
		);
	await ports.requirePushed(github, head).catch(() => {
		throw new Error(
			`push ${head.slice(0, 7)} to GitHub before publishing screens`,
		);
	});
	ports.signal.throwIfAborted();

	if (requestedPr !== undefined) {
		if (options.base) return { pr: requestedPr, baseBranch: "" };
		const pr = await ports.gh
			.readPullRequest(github, requestedPr)
			.catch((error: unknown) => {
				throw new Error(
					`could not look up PR #${requestedPr} on GitHub (${lookupReason(error)}); check --pr or pass --base <ref>`,
				);
			});
		return { pr: pr.number, baseBranch: pr.base };
	}

	const prs = await ports.gh
		.findOpenPullRequests(github, branch)
		.catch((error: unknown) => {
			throw new Error(
				`could not look up open PRs for ${branch} on GitHub (${lookupReason(error)}); run gh auth login or pass --pr <number> and --base <ref>`,
			);
		});
	if (prs.length === 0)
		throw new Error(`no open PR for ${branch}; open one or pass --pr`);
	if (options.base) return { pr: prs[0].number, baseBranch: "" };
	if (new Set(prs.map((pr) => pr.base)).size > 1) {
		const list = prs.map((pr) => `#${pr.number} (${pr.base})`).join(", ");
		throw new Error(
			`open PRs for ${branch} target different bases (${list}); pass --pr <number> or --base <ref>`,
		);
	}
	return { pr: prs[0].number, baseBranch: prs[0].base };
}

type Comparison = {
	repo: string;
	storybook: StorybookOptions;
	watch: string[];
	cache: string;
	outDir: string;
	base: string;
	head: string;
	useCache: boolean;
};

async function captureComparison(
	comparison: Comparison,
	ports: CommandPorts,
	log: (line: string) => void,
): Promise<{ results: StoryResult[]; note?: string }> {
	const { repo, storybook, base, head, watch } = comparison;
	const changed = await ports.git.diffPaths(repo, base, head);
	if (!touchesUi(changed, watch))
		return {
			results: [],
			note: "Skipped capture because no watched files changed.",
		};

	const [baseHasStories, headHasStories] = await Promise.all([
		ports.git.hasTrackedPath(repo, base, storybook.config),
		ports.git.hasTrackedPath(repo, head, storybook.config),
	]);
	if (!(baseHasStories || headHasStories))
		return {
			results: [],
			note: "Neither commit has a Storybook at the configured path.",
		};

	const note = baseHasStories
		? headHasStories
			? undefined
			: "The head commit has no Storybook. Existing base stories are shown as removed."
		: "The base commit has no Storybook. Existing head stories are shown as added.";
	const results = await captureBoth(
		comparison,
		{ baseHasStories, headHasStories },
		ports,
		log,
	);
	return { results, note };
}

async function captureBoth(
	{ repo, storybook, base, head, cache, outDir, useCache }: Comparison,
	{
		baseHasStories,
		headHasStories,
	}: { baseHasStories: boolean; headHasStories: boolean },
	ports: CommandPorts,
	log: (line: string) => void,
) {
	const { mkdir, readFile, rm, writeFile } = ports.files;
	const { signal } = ports;
	await mkdir(cache, { recursive: true });
	signal.throwIfAborted();
	const { chromium } = await import("playwright");
	const browser = await chromium.launch();
	const closeBrowser = () => void browser.close().catch(() => undefined);
	signal.addEventListener("abort", closeBrowser, { once: true });
	try {
		signal.throwIfAborted();
		const captureCode = await readFile(
			new URL("./capture.js", import.meta.url),
			"utf8",
		);
		const key = hash(
			[
				captureCode,
				browser.version(),
				chromium.executablePath(),
				ports.platform.name,
				ports.platform.arch(),
			].join("\n"),
		);
		const sentinel = await renderSentinel(browser);
		const sentinelFile = join(cache, `sentinel-${key}.png`);
		const previous = await readFile(sentinelFile).catch(() => undefined);
		const captures = join(cache, "stories", key);
		if (previous && !previous.equals(sentinel)) {
			await rm(captures, { recursive: true, force: true });
		}
		await writeFile(sentinelFile, sentinel);

		const capture = async (
			side: "base" | "head",
			sha: string,
			present: boolean,
		) => {
			const dir = join(captures, sha);
			if (!present) return { manifest: [], dir };
			const manifestFile = join(dir, "manifest.json");
			const cached =
				useCache &&
				(await readFile(manifestFile, "utf8").catch(() => undefined));
			if (cached) {
				log(`${side}: cached capture`);
				return {
					manifest: manifestSchema.parse(JSON.parse(cached)),
					dir,
				};
			}
			const build = await buildStorybook(
				repo,
				join(cache, "worktrees", side),
				sha,
				storybook,
				(message) => log(`${side}: ${message}`),
				ports,
			);
			signal.throwIfAborted();
			await rm(manifestFile, { force: true });
			const manifest = await captureStories(
				browser,
				build,
				dir,
				storybook.selector,
			);
			log(`${side}: captured ${manifest.length} stories`);
			return { manifest, dir };
		};
		// Keep the browser and cache lock until both captures finish, even on failure.
		const [before, after] = await Promise.allSettled([
			capture("base", base, baseHasStories),
			capture("head", head, headHasStories),
		]);
		if (before.status === "rejected") throw before.reason;
		if (after.status === "rejected") throw after.reason;
		await mkdir(outDir, { recursive: true });
		const results = await compareStories(before.value, after.value, outDir);
		log(`${results.length} changed stories`);
		return results;
	} finally {
		signal.removeEventListener("abort", closeBrowser);
		await browser.close();
	}
}
