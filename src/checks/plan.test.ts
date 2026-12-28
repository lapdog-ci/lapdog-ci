import { expect, test } from "vitest";
import type { CheckOutcome } from "../core/outcomes.js";
import type { TreeCheckResult } from "../core/store.js";
import { ConfigSchema } from "../lib/check-config.js";
import { type PriorTreeDiff, planRun } from "./plan.js";

const headSha = "1".repeat(40);
const headTree = "a".repeat(40);
const prevSha = "2".repeat(40);
const prevTree = "b".repeat(40);

const { checks } = ConfigSchema.parse({
	checks: [
		{ name: "app", command: "build app", depends_on: ["bundle"] },
		{ name: "lint", command: "lint" },
		{
			name: "bundle",
			command: "bundle",
			depends_on: ["compile"],
			run_if_changed: ["bundle/**"],
		},
		{ name: "compile", command: "compile" },
		{
			name: "docs",
			command: "build docs",
			run_if_changed: ["docs/**", "!docs/drafts/**", "docs/drafts/index.md"],
		},
	],
});

const passed = (
	name: string,
	sha = prevSha,
	tree = prevTree,
): [string, TreeCheckResult] => [
	name,
	{ name, sha, tree, outcome: { status: "passed", durationMs: 1000 } },
];

test.each([
	{
		rule: "--only includes transitive dependencies in config order",
		only: ["app", "app"],
		selected: ["app", "bundle", "compile"],
		run: ["app", "bundle", "compile"],
	},
	{
		rule: "no earlier result runs even when run_if_changed files are unchanged",
		only: ["docs"],
		changed: ["src/main.ts"],
		selected: ["docs"],
		run: ["docs"],
	},
	{
		rule: "earlier pass is reused when no matching file changed",
		only: ["docs"],
		passed: ["docs"],
		changed: ["src/main.ts"],
		selected: ["docs"],
		run: [],
		reused: ["docs"],
	},
	{
		rule: "--force bypasses a previous pass even when no matching file changed",
		only: ["lint", "docs"],
		force: true,
		passed: ["lint", "docs"],
		changed: ["src/main.ts"],
		selected: ["lint", "docs"],
		run: ["lint", "docs"],
	},
	{
		rule: "the last matching glob can exclude a changed file and reuse an earlier pass",
		only: ["docs"],
		passed: ["docs"],
		changed: ["docs/drafts/chapter.md"],
		selected: ["docs"],
		run: [],
		reused: ["docs"],
	},
	{
		rule: "a later positive glob can reinclude a changed file and run the Check",
		only: ["docs"],
		passed: ["docs"],
		changed: ["docs/drafts/chapter.md", "docs/drafts/index.md"],
		selected: ["docs"],
		run: ["docs"],
	},
	{
		rule: "an unavailable diff runs path-filtered Checks even with an earlier pass",
		only: ["docs"],
		passed: ["docs"],
		selected: ["docs"],
		run: ["docs"],
	},
	{
		rule: "a Check without run_if_changed runs when the tree changed",
		only: ["lint"],
		passed: ["lint"],
		changed: ["docs/readme.md"],
		selected: ["lint"],
		run: ["lint"],
	},
	{
		rule: "required dependencies run despite an earlier pass",
		only: ["app"],
		passed: ["compile", "bundle"],
		changed: ["src/main.ts"],
		selected: ["app", "bundle", "compile"],
		run: ["app", "bundle", "compile"],
	},
	{
		rule: "a reused Check stays out of the scheduler even when its dependency runs",
		only: ["bundle"],
		passed: ["bundle"],
		changed: ["src/main.ts"],
		selected: ["bundle", "compile"],
		run: ["compile"],
		reused: ["bundle"],
	},
])("$rule", (scenario) => {
	const diffs =
		scenario.changed === undefined
			? undefined
			: new Map<string, PriorTreeDiff>([
					[prevTree, { changed: scenario.changed }],
				]);
	const plan = planRun(checks, {
		only: scenario.only,
		force: scenario.force ?? false,
		headSha,
		headTree,
		latest: new Map(scenario.passed?.map((name) => passed(name))),
		diffs,
	});

	expect(plan.selected.map((check) => check.name)).toEqual(scenario.selected);
	expect(plan.run.map((check) => check.name)).toEqual(scenario.run);
	expect(
		plan.skipped
			.filter((result) => result.status === "reused")
			.map((result) => result.check.name),
	).toEqual(scenario.reused ?? []);
});

test("same-tree different-commit pass is reused even without run_if_changed", () => {
	const plan = planRun(checks, {
		only: ["lint"],
		force: false,
		headSha,
		headTree,
		latest: new Map([passed("lint", prevSha, headTree)]),
	});
	expect(plan.run).toEqual([]);
	expect(plan.skipped).toEqual([
		expect.objectContaining({
			status: "reused",
			from: { sha: prevSha, reason: "same-tree" },
		}),
	]);
});

test("earlier failure does not carry over to a new commit, even with same tree or unchanged files", () => {
	const latest = new Map<string, TreeCheckResult>([
		[
			"lint",
			{
				name: "lint",
				sha: prevSha,
				tree: headTree,
				outcome: { status: "failed", durationMs: 1000, exitCode: 1 },
			},
		],
		[
			"docs",
			{
				name: "docs",
				sha: prevSha,
				tree: prevTree,
				outcome: { status: "failed", durationMs: 1000, exitCode: 1 },
			},
		],
	]);
	const plan = planRun(checks, {
		only: ["lint", "docs"],
		force: false,
		headSha,
		headTree,
		latest,
		diffs: new Map([[prevTree, { changed: ["README.md"] }]]),
	});
	expect(plan.run.map((c) => c.name)).toEqual(["lint", "docs"]);
	expect(plan.skipped).toEqual([]);
});

test("changing a Check's command or a dependency's command runs it again", () => {
	const { checks: changedSelf } = ConfigSchema.parse({
		checks: checks.map((c) =>
			c.name === "docs" ? { ...c, command: "build docs --strict" } : c,
		),
	});
	const { checks: changedDep } = ConfigSchema.parse({
		checks: checks.map((c) =>
			c.name === "compile" ? { ...c, command: "compile --release" } : c,
		),
	});

	const selfPlan = planRun(changedSelf, {
		only: ["docs"],
		force: false,
		headSha,
		headTree,
		latest: new Map([passed("docs")]),
		diffs: new Map([
			[prevTree, { changed: ["lapdog.yml"], priorChecks: checks }],
		]),
	});
	expect(selfPlan.run.map((c) => c.name)).toEqual(["docs"]);

	const depPlan = planRun(changedDep, {
		only: ["bundle"],
		force: false,
		headSha,
		headTree,
		latest: new Map([passed("bundle"), passed("compile")]),
		diffs: new Map([
			[prevTree, { changed: ["lapdog.yml"], priorChecks: checks }],
		]),
	});
	expect(depPlan.run.map((c) => c.name)).toEqual(["bundle", "compile"]);

	// Editing an unrelated Check in lapdog.yml does not invalidate docs.
	const unrelatedPlan = planRun(changedDep, {
		only: ["docs"],
		force: false,
		headSha,
		headTree,
		latest: new Map([passed("docs")]),
		diffs: new Map([
			[prevTree, { changed: ["lapdog.yml"], priorChecks: checks }],
		]),
	});
	expect(unrelatedPlan.run).toEqual([]);
	expect(unrelatedPlan.skipped).toHaveLength(1);
});

test.each<CheckOutcome>([
	{ status: "failed", durationMs: 2000, exitCode: 17 },
	{ status: "timed-out", durationMs: 3000, incomplete: false },
	{ status: "timed-out", durationMs: 3000, incomplete: true },
	{ status: "error", durationMs: 1000, reason: "act exited without a result" },
])("on the same commit, reuses $status only when final", (outcome) => {
	const expected =
		outcome.status !== "error" &&
		(outcome.status !== "timed-out" || !outcome.incomplete);
	const plan = planRun(checks, {
		only: ["lint"],
		force: false,
		headSha,
		headTree,
		latest: new Map([
			["lint", { name: "lint", sha: headSha, tree: headTree, outcome }],
		]),
	});
	if (expected)
		expect(plan.skipped[0]).toMatchObject({
			status: "reused",
			stored: { outcome },
		});
	else expect(plan.skipped).toEqual([]);
	expect(plan.run.map(({ name }) => name)).toEqual(expected ? [] : ["lint"]);
});

test.each([
	[{ status: "failed", durationMs: 1000, exitCode: 1 }, []],
	[{ status: "timed-out", durationMs: 1000, incomplete: false }, []],
	[{ status: "passed", durationMs: 1000 }, ["app", "bundle", "compile"]],
	[undefined, ["app", "bundle", "compile"]],
] as const)(
	"reconsiders a chain of blocked Checks on HEAD when the root is %s",
	(outcome, run) => {
		const latest = new Map<string, TreeCheckResult>([
			[
				"app",
				{
					name: "app",
					sha: headSha,
					tree: headTree,
					outcome: { status: "blocked", blockedOn: ["bundle"] },
				},
			],
			[
				"bundle",
				{
					name: "bundle",
					sha: headSha,
					tree: headTree,
					outcome: { status: "blocked", blockedOn: ["compile"] },
				},
			],
		]);
		if (outcome)
			latest.set("compile", {
				name: "compile",
				sha: headSha,
				tree: headTree,
				outcome,
			});
		const plan = planRun(checks, {
			only: ["app"],
			force: false,
			headSha,
			headTree,
			latest,
		});
		expect(plan.run.map(({ name }) => name)).toEqual(run);
		expect(plan.skipped).toHaveLength(3 - run.length);
	},
);
