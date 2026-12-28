import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PNG } from "pngjs";
import { describe, expect, it, vi } from "vitest";
import { realPorts } from "../lib/ports.js";
import { compareStories } from "./compare.js";
import { touchesUi } from "./paths.js";
import { buildReport } from "./report.js";
import { resolveComparison } from "./run.js";

it("pairs stories by ID and reports changed, resized, added and removed screenshots", async () => {
	const root = await mkdtemp(join(tmpdir(), "lapdog-screens-test-"));
	try {
		const base = join(root, "base");
		const head = join(root, "head");
		const out = join(root, "out");
		await Promise.all([base, head, out].map((dir) => mkdir(dir)));
		const capture = async (
			dir: string,
			files: [string, number, number, string?][],
		) => {
			const manifest = await Promise.all(
				files.map(async ([id, value, height, name = "Default"]) => {
					const image = new PNG({ width: 4, height });
					image.data.fill(value);
					for (let offset = 3; offset < image.data.length; offset += 4) {
						image.data[offset] = 255;
					}
					image.data.fill(255, 0, 4);
					await writeFile(join(dir, `${id}.png`), PNG.sync.write(image));
					return { id, title: `Marketing/${id}`, name };
				}),
			);
			return { dir, manifest };
		};
		const before = await capture(base, [
			["same", 255, 4],
			["removed", 255, 4],
			["resized", 0, 4],
			["changed", 255, 4, "Custom"],
		]);
		const after = await capture(head, [
			["added", 255, 4],
			["changed", 0, 4, "Custom"],
			["same", 255, 4],
			["resized", 0, 8],
		]);
		const results = await compareStories(before, after, out);
		expect(
			results.map(({ title, name, status, images }) => [
				title,
				name,
				status,
				images.map(({ variant }) => variant),
			]),
		).toEqual([
			["added", "Default", "added", ["after"]],
			["changed", "Custom", "changed", ["before", "after", "diff"]],
			["removed", "Default", "removed", ["before"]],
			["resized", "Default", "changed", ["before", "after", "diff"]],
		]);
		const overlay = PNG.sync.read(
			await readFile(join(out, "changed-diff.png")),
		);
		expect([...overlay.data.subarray(0, 8)]).toEqual([
			255, 255, 255, 255, 21, 64, 35, 255,
		]);
		const report = buildReport(
			"b862c15abcdef",
			"577ad33abcdef",
			results,
			(file) => file,
		);
		expect(report).toContain("## Visual Diff");
		expect(report).toContain("### changed — Custom (Changed)");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

it("captures changes to watched files or directories", () => {
	const watch = ["apps/web/", "packages/ui/", "pnpm-lock.yaml"];
	expect(touchesUi(["apps/web/.storybook/preview.tsx"], watch)).toBe(true);
	expect(touchesUi(["packages/ui/components/button.tsx"], watch)).toBe(true);
	expect(touchesUi(["pnpm-lock.yaml"], watch)).toBe(true);
	expect(touchesUi(["docs/guide.md", "apps/web-other/index.ts"], watch)).toBe(
		false,
	);
	expect(touchesUi(["docs/guide.md"], [])).toBe(true);
	expect(touchesUi([], [])).toBe(false);
});

describe("resolveComparison", () => {
	const headSha = "b".repeat(40);
	const repo = { owner: "example", name: "app" };
	const conflictingPrs = [
		{ number: 41, base: "staging" },
		{ number: 42, base: "production" },
	];

	function setup(overrides?: {
		branch?: string;
		prs?: { number: number; base: string }[];
		findError?: Error;
		readError?: Error;
	}) {
		const ports = realPorts(new AbortController().signal, () => undefined);
		const fetchOriginBranch = vi.fn(async () => "");
		const mergeBase = vi.fn(
			async (_root: string, ref: string) => `base:${ref}`,
		);
		const resolveCommit = vi.fn(
			async (_root: string, ref: string) => `sha:${ref}`,
		);
		const findOpenPullRequests = vi.fn(() =>
			overrides?.findError
				? Promise.reject(overrides.findError)
				: Promise.resolve(
						overrides?.prs ?? [{ number: 42, base: "production" }],
					),
		);
		const readPullRequest = vi.fn((_r, pr: number) =>
			overrides?.readError
				? Promise.reject(overrides.readError)
				: Promise.resolve({ number: pr, base: "production" }),
		);
		const repoContext = vi.fn(
			async (opts?: { github?: boolean; defaultBranch?: boolean }) => ({
				root: "/repo",
				head: headSha,
				branch: overrides?.branch ?? "staging",
				defaultBranch: opts?.defaultBranch ? "staging" : undefined,
				repo: opts?.github ? repo : undefined,
			}),
		);
		Object.assign(ports, {
			repoContext,
			requirePushed: vi.fn(async () => undefined),
			git: { ...ports.git, fetchOriginBranch, mergeBase, resolveCommit },
			gh: { ...ports.gh, findOpenPullRequests, readPullRequest },
		});
		const logs: string[] = [];
		const run = (opts: { base?: string; dryRun?: boolean; pr?: string }) =>
			resolveComparison({ head: "HEAD", ...opts }, ports, (line) =>
				logs.push(line),
			);
		return {
			run,
			logs,
			repoContext,
			fetchOriginBranch,
			findOpenPullRequests,
			readPullRequest,
		};
	}

	it.each([
		{
			name: "uses the open PR's non-default base branch",
			opts: {},
			want: {
				pr: 42,
				base: "base:origin/production",
				log: "comparing with production (PR #42)",
				fetched: "production",
			},
		},
		{
			name: "uses the base branch of --pr",
			opts: { pr: "42" },
			overrides: { branch: "" },
			want: {
				pr: 42,
				base: "base:origin/production",
				log: "comparing with production (PR #42)",
				fetched: "production",
			},
		},
		{
			name: "prefers --base over --pr lookup",
			opts: { pr: "42", base: "abc1234" },
			want: {
				pr: 42,
				base: "sha:abc1234",
				log: "comparing with abc1234 (PR #42)",
			},
		},
		{
			name: "allows --base when open PRs have different bases",
			opts: { base: "origin/production" },
			overrides: { prs: conflictingPrs },
			want: {
				pr: 41,
				base: "sha:origin/production",
				log: "comparing with origin/production (PR #41)",
			},
		},
		{
			name: "stays offline on --dry-run using the default branch",
			opts: { dryRun: true },
			want: {
				pr: undefined,
				base: "base:origin/staging",
				log: "comparing with staging (default branch, --dry-run)",
			},
		},
		{
			name: "uses --base offline on --dry-run",
			opts: { dryRun: true, base: "v1.0.0" },
			want: { pr: undefined, base: "sha:v1.0.0", log: "comparing with v1.0.0" },
		},
	])("$name", async ({ opts, overrides, want }) => {
		const ctx = setup(overrides);
		const result = await ctx.run(opts);
		expect({ pr: result.pr, base: result.base }).toEqual({
			pr: want.pr,
			base: want.base,
		});
		expect(ctx.logs).toEqual([want.log]);
		if (want.fetched) {
			expect(ctx.fetchOriginBranch).toHaveBeenCalledWith("/repo", want.fetched);
		} else {
			expect(ctx.fetchOriginBranch).not.toHaveBeenCalled();
		}
		if (opts.dryRun) {
			expect(ctx.findOpenPullRequests).not.toHaveBeenCalled();
			expect(ctx.readPullRequest).not.toHaveBeenCalled();
		}
	});

	it.each([
		{
			name: "conflicting open PR bases",
			opts: {},
			overrides: { branch: "hotfix/login", prs: conflictingPrs },
			error:
				"open PRs for hotfix/login target different bases (#41 (staging), #42 (production)); pass --pr <number> or --base <ref>",
		},
		{
			name: "failed open PR lookup",
			opts: {},
			overrides: {
				branch: "feature/ui",
				findError: Object.assign(new Error("Command failed"), {
					stderr: "gh: HTTP 401: Bad credentials",
				}),
			},
			error:
				"could not look up open PRs for feature/ui on GitHub (gh: HTTP 401: Bad credentials); run gh auth login or pass --pr <number> and --base <ref>",
		},
		{
			name: "failed --pr lookup",
			opts: { pr: "999" },
			overrides: {
				readError: Object.assign(new Error("Command failed"), {
					stderr: "gh: Not Found (HTTP 404)",
				}),
			},
			error:
				"could not look up PR #999 on GitHub (gh: Not Found (HTTP 404)); check --pr or pass --base <ref>",
		},
		{
			name: "no open PR for branch",
			opts: {},
			overrides: { branch: "feature/ui", prs: [] },
			error: "no open PR for feature/ui; open one or pass --pr",
		},
	])(
		"stops with an actionable error on $name",
		async ({ opts, overrides, error }) => {
			const ctx = setup(overrides);
			await expect(ctx.run(opts)).rejects.toThrow(error);
			expect(ctx.fetchOriginBranch).not.toHaveBeenCalled();
		},
	);
});
