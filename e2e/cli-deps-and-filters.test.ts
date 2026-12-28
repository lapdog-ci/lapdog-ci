import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
	type CheckOutcome,
	pickLatestChecksByTrees,
} from "../src/core/outcomes.ts";
import { createLocalStore } from "../src/lib/local-store.ts";
import {
	allOutput,
	BIN,
	git,
	makeRepo,
	type Repo,
	readIfPresent,
	runChecks,
} from "./cli-helpers.ts";

function runChecksAsync(
	repo: Repo,
	args: string[] = [],
	env: NodeJS.ProcessEnv = {},
): Promise<{ status: number | null; stdout: string; stderr: string }> {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [BIN, "checks", ...args], {
			cwd: repo.dir,
			env: {
				...process.env,
				PATH: `${repo.fakeBin}:${process.env.PATH}`,
				LAPDOG_LOCK: repo.lock,
				...env,
			},
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (d: Buffer) => {
			stdout += d.toString("utf8");
		});
		child.stderr.on("data", (d: Buffer) => {
			stderr += d.toString("utf8");
		});
		child.on("error", reject);
		child.on("close", (status) => resolve({ status, stdout, stderr }));
	});
}

async function commitFile(
	repo: Repo,
	path: string,
	content: string,
	message = path,
) {
	const full = join(repo.dir, path);
	await mkdir(join(full, ".."), { recursive: true });
	await writeFile(full, content);
	git(["add", "."], repo.dir);
	git(["commit", "-qm", message], repo.dir);
	return git(["rev-parse", "HEAD"], repo.dir);
}

async function startFakeCloud() {
	const rows: Array<{
		sha: string;
		tree: string | null;
		createdAt: Date;
		rowid: number;
		name: string;
		outcome: CheckOutcome;
		uploader: string | null;
	}> = [];
	let seq = 0;
	const seed = (
		sha: string,
		tree: string | null,
		checks: Array<{ name: string; outcome: CheckOutcome }>,
	) => {
		const createdAt = new Date();
		seq += 1;
		for (const { name, outcome } of checks) {
			rows.push({
				sha,
				tree,
				createdAt,
				rowid: seq,
				name,
				outcome,
				uploader: "teammate",
			});
		}
		return `run-${seq}`;
	};
	const server = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => {
			const url = req.url ?? "";
			const body = Buffer.concat(chunks).toString("utf8");
			const json = (status: number, data: unknown) => {
				res.writeHead(status, { "Content-Type": "application/json" });
				res.end(JSON.stringify(data));
			};
			if (req.method === "POST" && url === "/api/v1/checks") {
				const input = JSON.parse(body) as {
					sha: string;
					tree?: string;
					checks: Array<{ name: string; outcome: CheckOutcome }>;
				};
				const id = seed(input.sha, input.tree ?? null, input.checks);
				return json(200, {
					id,
					url: `https://cloud.test/r/${id}`,
					uploads: [],
				});
			}
			if (req.method === "POST" && url.endsWith("/finalize")) {
				return json(200, { missing: [] });
			}
			if (req.method === "POST" && url === "/api/v1/checks/latest-by-trees") {
				const { trees } = JSON.parse(body) as { trees: string[] };
				const checks = pickLatestChecksByTrees(trees, rows).map((r) => ({
					...r,
					createdAt: r.createdAt.toISOString(),
				}));
				return json(200, { checks });
			}
			if (req.method === "GET" && url.startsWith("/api/v1/commits/")) {
				return json(200, { checks: [], notRun: [], runs: [], screens: null });
			}
			return json(404, { error: "not found" });
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	return {
		apiUrl: `http://127.0.0.1:${port}`,
		seed,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}

async function seedHead(
	repo: Repo,
	checks: Array<{ name: string; outcome: CheckOutcome }>,
	cloud?: Awaited<ReturnType<typeof startFakeCloud>>,
) {
	const sha = git(["rev-parse", "HEAD"], repo.dir);
	const tree = git(["rev-parse", "HEAD^{tree}"], repo.dir);
	if (cloud) {
		cloud.seed(sha, tree, checks);
	} else {
		const local = await createLocalStore(repo.dir);
		await local.writeChecks({ sha, tree, checks, logs: [] });
		await local.close();
	}
	return sha;
}

describe("lapdog CLI contract: dependencies, run_if_changed, and copy", () => {
	test("MC-11 MC-18 MC-19 MC-20 MC-40 MC-41: schedules dependencies, blocks failures, and reruns required dependencies", async () => {
		const config = `checks:
  - name: base
    command: exit 2
  - name: other
    command: echo other
  - name: dependent
    command: echo dependent
    depends_on: [base, other]
  - name: transitive
    command: echo transitive
    depends_on: [dependent]
`;
		const repo = await makeRepo(config);
		const result = runChecks(repo, ["--jobs", "1"]);
		expect(result.status).toBe(1);
		expect(result.stdout).toContain("dependent   blocked  depends on base");
		expect(result.stdout).toContain(
			"transitive  blocked  depends on dependent",
		);
		expect(result.stdout).toContain("posted 4 Commit Statuses");
		const rerun = await makeRepo(`checks:
  - name: base
    command: echo base
  - name: unit
    command: echo unit
    depends_on: [base]
`);
		expect(runChecks(rerun, ["--only", "base"]).status).toBe(0);
		const rerunResult = runChecks(rerun, []);
		expect(rerunResult.status).toBe(0);
		expect(rerunResult.stdout).toContain("base  passed");
	});

	test("a dependent that becomes ready while later pending posts are in flight runs and posts once", async () => {
		const repo = await makeRepo(`checks:
  - name: dependent
    command: echo ran >> "$RUN_LOG"
    depends_on: [base]
  - name: base
    command: echo base
  - name: later
    command: echo later
`);
		const runLog = join(repo.dir, "..", `runs-${Date.now()}.log`);
		const postLog = join(repo.dir, "..", `posts-${Date.now()}.log`);
		const result = runChecks(repo, [], {
			RUN_LOG: runLog,
			GH_POST_LOG: postLog,
			GH_PENDING_DELAY: "1",
		});
		expect(result.status, allOutput(result)).toBe(0);
		expect((await readFile(runLog, "utf8")).match(/ran/g)).toHaveLength(1);
		const posts = await readFile(postLog, "utf8");
		expect(posts.match(/context=lapdog\/dependent/g)).toHaveLength(2); // one pending, one result
		expect(result.stdout.match(/dependent +passed/g)).toHaveLength(1);
	});

	test("MC-12 MC-13 MC-14 MC-15 MC-16 MC-17 MC-33 MC-34 MC-35 MC-36 MC-37 MC-38: rejects invalid list configurations with paths and fixes", {
		timeout: 30000,
	}, async () => {
		const cases = [
			[
				"checks:\n  unit: echo old\n",
				"checks must be a list; see usage.md for the list form",
			],
			[
				"checks:\n  - name: unit\n    command: echo ok\n    depends-on: [base]\n",
				"unknown field",
			],
			[
				"checks:\n  - name: unit\n    command: echo a\n  - name: unit\n    command: echo b\n",
				"listed twice",
			],
			[
				"checks:\n  - name: unit\n    command: echo ok\n    depends_on: [missing]\n",
				"not a Check",
			],
			[
				"checks:\n  - name: unit\n    command: echo ok\n    depends_on: [unit]\n",
				"Check itself",
			],
			[
				"checks:\n  - name: unit\n    command: echo ok\n    depends_on: [build]\n  - name: build\n    command: echo ok\n    depends_on: [unit]\n",
				"depends_on cycle",
			],
			["checks:\n  - name: bad name\n    command: '   '\n", "valid Check name"],
			["checks:\n  - name: unit\n    command: '   '\n", "has no command"],
			[
				"timeout: 0\nchecks:\n  - name: unit\n    command: echo ok\n",
				"positive finite",
			],
			["checks: []\n", "at least one Check"],
			[
				"bogus: true\nchecks:\n  - name: unit\n    command: echo ok\n",
				"unknown field",
			],
			[
				"checks:\n  - name: unit\n    command: echo ok\n    depends_on: nope\n",
				"depends_on must be a list",
			],
		] as const;
		for (const [config, message] of cases) {
			const repo = await makeRepo(config);
			const result = runChecks(repo);
			expect(result.status).toBe(1);
			expect(result.stderr).toContain(message);
		}
	});

	test("MC-22 MC-23 MC-24 MC-26 MC-27 MC-29 MC-30: run_if_changed reuses an earlier pass when no matching file changed", async () => {
		const config = `checks:
  - name: source
    command: "echo source"
    run_if_changed: ["src/**", "!src/generated/**"]
  - name: generated
    command: "touch generated-ran"
    run_if_changed: ["src/generated/**", "!src/generated/**"]
  - name: docs
    command: "echo docs"
    run_if_changed: ["docs/**"]
`;
		const repo = await makeRepo(config);
		const baseSha = await seedHead(repo, [
			{ name: "source", outcome: { status: "passed", durationMs: 1000 } },
			{ name: "generated", outcome: { status: "passed", durationMs: 1000 } },
			{ name: "docs", outcome: { status: "passed", durationMs: 1000 } },
		]);
		await mkdir(join(repo.dir, "src"), { recursive: true });
		await mkdir(join(repo.dir, "src/generated"), { recursive: true });
		await writeFile(join(repo.dir, "src/app.ts"), "changed");
		await writeFile(join(repo.dir, "src/generated/out.ts"), "generated");
		git(["add", "."], repo.dir);
		git(["commit", "-qm", "source change"], repo.dir);
		const postLog = join(await mkdtemp(join(tmpdir(), "lapdog-p4-")), "posts");
		const result = runChecks(repo, [], { GH_POST_LOG: postLog });
		expect(result.status, allOutput(result)).toBe(0);
		expect(result.stdout).toMatch(/source\s+passed/);
		expect(result.stdout).toContain(
			`generated  reused  passed on ${baseSha.slice(0, 7)}, no matching changes since`,
		);
		expect(result.stdout).toContain(
			`docs       reused  passed on ${baseSha.slice(0, 7)}, no matching changes since`,
		);
		expect(existsSync(join(repo.dir, "generated-ran"))).toBe(false);
		const posts = await readFile(postLog, "utf8");
		expect(posts).toContain("state=success");
		expect(posts).toContain("context=lapdog/generated");
		expect(posts).toContain(
			`description=passed on ${baseSha.slice(0, 7)}; no matching changes since`,
		);
		const empty = await makeRepo(
			`checks:\n  - name: empty\n    command: echo bad\n    run_if_changed: []\n`,
		);
		const invalid = runChecks(empty);
		expect(invalid.status).toBe(1);
		expect(invalid.stderr).toContain(
			"run_if_changed must contain at least one glob",
		);
	});

	test("run_if_changed globs match dotfiles", async () => {
		const repo = await makeRepo(
			`checks:\n  - name: env\n    command: echo env\n    run_if_changed: [src/**]\n  - name: all\n    command: echo all\n    run_if_changed: ["**"]\n  - name: docs\n    command: echo docs\n    run_if_changed: [docs/**]\n`,
		);
		const baseSha = await seedHead(repo, [
			{ name: "env", outcome: { status: "passed", durationMs: 1000 } },
			{ name: "all", outcome: { status: "passed", durationMs: 1000 } },
			{ name: "docs", outcome: { status: "passed", durationMs: 1000 } },
		]);
		await mkdir(join(repo.dir, "src"));
		await writeFile(join(repo.dir, "src/.env"), "changed");
		await mkdir(join(repo.dir, ".github/workflows"), { recursive: true });
		await writeFile(join(repo.dir, ".github/workflows/ci.yml"), "changed");
		git(["add", "."], repo.dir);
		git(["commit", "-qm", "dotfile change"], repo.dir);
		const result = runChecks(repo);
		expect(result.status, allOutput(result)).toBe(0);
		expect(result.stdout).toMatch(/env\s+passed/);
		expect(result.stdout).toMatch(/all\s+passed/);
		expect(result.stdout).toContain(
			`docs  reused  passed on ${baseSha.slice(0, 7)}, no matching changes since`,
		);
	});

	test.each(["signed out", "signed in"] as const)(
		"cross-commit reuse matrix (%s)",
		async (mode) => {
			const cloud = mode === "signed in" ? await startFakeCloud() : undefined;
			const cloudEnv: NodeJS.ProcessEnv = cloud
				? { LAPDOG_API_URL: cloud.apiUrl, LAPDOG_TOKEN: "lpd_test_token" }
				: {
						LAPDOG_TOKEN: "",
						XDG_CONFIG_HOME: await mkdtemp(join(tmpdir(), "lapdog-xdg-")),
					};
			const config = `checks:
  - name: lint
    command: echo lint
  - name: e2e
    command: '[ -f e2e/ok ]'
    run_if_changed: ["e2e/**"]
`;
			try {
				// Row 1: e2e passed on main -> reused on docs-only PR commit.
				const r1 = await makeRepo(config);
				const mainSha1 = await seedHead(
					r1,
					[{ name: "e2e", outcome: { status: "passed", durationMs: 1000 } }],
					cloud,
				);
				await commitFile(r1, "README.md", "docs only\n");
				const postLog1 = join(
					await mkdtemp(join(tmpdir(), "lapdog-r1-")),
					"posts",
				);
				const res1 = await runChecksAsync(r1, [], {
					...cloudEnv,
					GH_POST_LOG: postLog1,
				});
				expect(res1.status, allOutput(res1)).toBe(0);
				expect(res1.stdout).toMatch(/lint\s+passed/);
				expect(res1.stdout).toContain(
					`e2e   reused  passed on ${mainSha1.slice(0, 7)}, no matching changes since`,
				);
				expect(await readFile(postLog1, "utf8")).toContain(
					`description=passed on ${mainSha1.slice(0, 7)}; no matching changes since`,
				);

				// Row 2: e2e failed on main -> runs, and lapdog gate is NOT green.
				const r2 = await makeRepo(config);
				await seedHead(
					r2,
					[
						{
							name: "e2e",
							outcome: { status: "failed", durationMs: 1000, exitCode: 1 },
						},
					],
					cloud,
				);
				await commitFile(r2, "README.md", "docs only\n");
				const postLog2 = join(
					await mkdtemp(join(tmpdir(), "lapdog-r2-")),
					"posts",
				);
				const res2 = await runChecksAsync(r2, [], {
					...cloudEnv,
					GH_POST_LOG: postLog2,
				});
				expect(res2.status, allOutput(res2)).toBe(1);
				expect(res2.stdout).toMatch(/e2e\s+failed/);
				expect(await readFile(postLog2, "utf8")).toMatch(
					/state=failure.*context=lapdog(?:\s|$)/,
				);

				// Rows 3 & 4: no earlier result -> runs; second commit -> reuses first pass.
				const r3 = await makeRepo(config);
				const firstSha3 = await commitFile(r3, "e2e/ok", "ok\n");
				const res3 = await runChecksAsync(r3, [], cloudEnv);
				expect(res3.status, allOutput(res3)).toBe(0);
				expect(res3.stdout).toMatch(/e2e\s+passed/);
				await commitFile(r3, "README.md", "second commit docs\n");
				const res4 = await runChecksAsync(r3, [], cloudEnv);
				expect(res4.status, allOutput(res4)).toBe(0);
				expect(res4.stdout).toContain(
					`e2e   reused  passed on ${firstSha3.slice(0, 7)}, no matching changes since`,
				);

				// Row 5: second commit after failure on first -> runs again.
				const r5 = await makeRepo(config);
				expect((await runChecksAsync(r5, [], cloudEnv)).status).toBe(1);
				await commitFile(r5, "README.md", "unrelated\n");
				const res5Second = await runChecksAsync(r5, [], cloudEnv);
				expect(res5Second.status, allOutput(res5Second)).toBe(1);
				expect(res5Second.stdout).toMatch(/e2e\s+failed/);
			} finally {
				await cloud?.close();
			}
		},
		30000,
	);

	test("squash merge reuses passes when up to date and reruns when main moved", async () => {
		const config = `checks:
  - name: lint
    command: echo lint
  - name: e2e
    command: echo e2e
    run_if_changed: ["e2e/**"]
`;
		const repo = await makeRepo(config, "main");
		git(["push", "-q", "origin", "main"], repo.dir);
		git(["switch", "-q", "-c", "pr-branch"], repo.dir);
		await mkdir(join(repo.dir, "e2e"), { recursive: true });
		await writeFile(join(repo.dir, "e2e/test.txt"), "v1\n");
		git(["add", "."], repo.dir);
		git(["commit", "-qm", "pr commit 1"], repo.dir);
		await writeFile(join(repo.dir, "e2e/test.txt"), "v2\n");
		git(["add", "."], repo.dir);
		git(["commit", "-qm", "pr commit 2"], repo.dir);
		const prSha = git(["rev-parse", "HEAD"], repo.dir);
		expect(runChecks(repo).status).toBe(0);

		// Squash merge up-to-date PR onto main: same tree as prSha!
		git(["switch", "-q", "main"], repo.dir);
		git(["merge", "-q", "--squash", "pr-branch"], repo.dir);
		git(["commit", "-qm", "squash pr"], repo.dir);
		git(["switch", "-q", "-c", "next-branch"], repo.dir);
		const sameTreeRes = runChecks(repo);
		expect(sameTreeRes.status, allOutput(sameTreeRes)).toBe(0);
		expect(sameTreeRes.stdout).toContain(
			`lint  reused  passed on ${prSha.slice(0, 7)}, same tree`,
		);
		expect(sameTreeRes.stdout).toContain(
			`e2e   reused  passed on ${prSha.slice(0, 7)}, same tree`,
		);

		// Now main moves before another PR is squash-merged: new tree, does NOT reuse PR's passes.
		git(["switch", "-q", "-c", "stale-pr"], repo.dir);
		await writeFile(join(repo.dir, "e2e/stale.txt"), "stale\n");
		git(["add", "."], repo.dir);
		git(["commit", "-qm", "stale pr"], repo.dir);
		expect(runChecks(repo).status).toBe(0);

		git(["switch", "-q", "main"], repo.dir);
		await writeFile(join(repo.dir, "main-moved.txt"), "moved\n");
		git(["add", "."], repo.dir);
		git(["commit", "-qm", "main moved"], repo.dir);
		git(["merge", "-q", "--squash", "stale-pr"], repo.dir);
		git(["commit", "-qm", "squash stale pr"], repo.dir);
		git(["switch", "-q", "-c", "after-stale"], repo.dir);
		const staleRes = runChecks(repo);
		expect(staleRes.status, allOutput(staleRes)).toBe(0);
		expect(staleRes.stdout).toMatch(/lint\s+passed/);
		expect(staleRes.stdout).toMatch(/e2e\s+passed/);
	}, 30000);

	test("changing a Check's command or a dependency's command runs it again", async () => {
		const repo = await makeRepo(`checks:
  - name: build
    command: echo build-v1
  - name: e2e
    command: echo e2e-v1
    depends_on: [build]
    run_if_changed: ["e2e/**"]
`);
		expect(runChecks(repo).status).toBe(0);

		// Change e2e's command without touching e2e/ -> e2e must run.
		await writeFile(
			join(repo.dir, "lapdog.yml"),
			`checks:
  - name: build
    command: echo build-v1
  - name: e2e
    command: echo e2e-v2
    depends_on: [build]
    run_if_changed: ["e2e/**"]
`,
		);
		git(["add", "lapdog.yml"], repo.dir);
		git(["commit", "-qm", "change e2e command"], repo.dir);
		const res1 = runChecks(repo);
		expect(res1.status, allOutput(res1)).toBe(0);
		expect(res1.stdout).toMatch(/e2e\s+passed/);

		// Change build's command (a dependency of e2e) without touching e2e/ -> e2e must run.
		await writeFile(
			join(repo.dir, "lapdog.yml"),
			`checks:
  - name: build
    command: echo build-v2
  - name: e2e
    command: echo e2e-v2
    depends_on: [build]
    run_if_changed: ["e2e/**"]
`,
		);
		git(["add", "lapdog.yml"], repo.dir);
		git(["commit", "-qm", "change build command"], repo.dir);
		const res2 = runChecks(repo);
		expect(res2.status, allOutput(res2)).toBe(0);
		expect(res2.stdout).toMatch(/build\s+passed/);
		expect(res2.stdout).toMatch(/e2e\s+passed/);
	}, 30000);

	test("MC-43 MC-44 MC-45: copy runs the Check in a fresh copy of its folder at the tested commit", async () => {
		const out = await mkdtemp(join(tmpdir(), "lapdog-copy-out-"));
		const config = `checks:
  - name: inside
    copy: ./app/
    command: 'ls -A > "$OUT/listing"; pwd > "$OUT/cwd"; printf %s "$LAPDOG_ROOT" > "$OUT/root"; cat committed.txt > "$OUT/content"'
  - name: kept
    copy: app
    command: 'pwd > "$OUT/kept-cwd"; echo kept-output; exit 3'
  - name: plain
    command: 'printf %s "$LAPDOG_ROOT" > "$OUT/plain-root"; pwd > "$OUT/plain-cwd"'
`;
		const repo = await makeRepo(config);
		await mkdir(join(repo.dir, "app/nested"), { recursive: true });
		await writeFile(
			join(repo.dir, ".gitignore"),
			"app/ignored.txt\napp/node_modules/\n",
		);
		await writeFile(join(repo.dir, "app/committed.txt"), "committed\n");
		await writeFile(join(repo.dir, "app/nested/deep.txt"), "deep\n");
		git(["add", "."], repo.dir);
		git(["commit", "-qm", "app"], repo.dir);
		const sha = git(["rev-parse", "HEAD"], repo.dir);
		// Ignored files keep the tree clean but must never reach the copy.
		await writeFile(join(repo.dir, "app/ignored.txt"), "ignored\n");
		await mkdir(join(repo.dir, "app/node_modules"), { recursive: true });
		await writeFile(join(repo.dir, "app/node_modules/dep.js"), "dep\n");
		const result = runChecks(repo, [], { OUT: out });
		expect(result.status).toBe(1);
		expect(result.stdout.split("\n")).toContain("inside  passed   1s");
		expect(result.stdout.split("\n")).toContain("kept    failed   1s  exit 3");
		expect(result.stdout.split("\n")).toContain("plain   passed   1s");
		// MC-43: only that folder's committed files, nothing from outside it.
		expect(
			(await readFile(join(out, "listing"), "utf8"))
				.split("\n")
				.filter(Boolean),
		).toEqual(["committed.txt", "nested"]);
		expect(await readFile(join(out, "content"), "utf8")).toBe("committed\n");
		const cwd = (await readFile(join(out, "cwd"), "utf8")).trim();
		expect(cwd.startsWith(join(repo.dir, ""))).toBe(false);
		// MC-44: LAPDOG_ROOT is the worktree, for copied and in-place Checks.
		const root = git(["rev-parse", "--show-toplevel"], repo.dir);
		expect(await readFile(join(out, "root"), "utf8")).toBe(root);
		expect(await readFile(join(out, "plain-root"), "utf8")).toBe(root);
		expect((await readFile(join(out, "plain-cwd"), "utf8")).trim()).toBe(root);
		// MC-45: deleted on success, kept and named in the log on failure.
		expect(existsSync(cwd)).toBe(false);
		const keptCwd = (await readFile(join(out, "kept-cwd"), "utf8")).trim();
		expect(existsSync(join(keptCwd, "committed.txt"))).toBe(true);
		const log = (
			await (
				await createLocalStore(repo.dir)
			).readLog({
				kind: "check",
				commit: sha,
				name: "kept",
			})
		)?.content;
		expect(log).toBe(`kept-output\nlapdog: copy of app kept in ${keptCwd}\n`);
		expect(result.stdout).toContain(`lapdog: copy of app kept in ${keptCwd}`);
	});

	test("MC-46: copy of a folder that is missing at the tested commit fails the Check without running it", async () => {
		const out = await mkdtemp(join(tmpdir(), "lapdog-copy-missing-"));
		const repo = await makeRepo(
			`checks:\n  - name: missing\n    copy: nope\n    command: 'touch "$OUT/ran"'\n  - name: file\n    copy: tracked.txt\n    command: 'touch "$OUT/ran"'\n`,
		);
		const result = runChecks(repo, [], { OUT: out });
		expect(result.status).toBe(1);
		expect(result.stdout.split("\n")).toContain("missing  failed   1s  exit 1");
		expect(result.stdout.split("\n")).toContain("file     failed   1s  exit 1");
		expect(result.stdout).toContain(
			`lapdog: copy: nope is not a folder at ${repo.sha.slice(0, 7)}; fix copy in lapdog.yml`,
		);
		expect(result.stdout).toContain(
			`lapdog: copy: tracked.txt is not a folder at ${repo.sha.slice(0, 7)}`,
		);
		expect(existsSync(join(out, "ran"))).toBe(false);
	});

	test("MC-47: rejects a copy path that is absolute, leaves the tree, or is not a string", async () => {
		for (const copy of ["/etc", "../outside", "app/../../x", "''", "3"]) {
			const repo = await makeRepo(
				`checks:\n  - name: unit\n    copy: ${copy}\n    command: echo ok\n`,
			);
			const result = runChecks(repo);
			expect(result.status, copy).toBe(1);
			expect(result.stderr, copy).toContain(
				"checks[0].copy: copy must be a folder path relative to the repository root, e.g. copy: packages/app",
			);
		}
	});

	test("MC-27: stale origin/main only causes extra Checks to run", async () => {
		const repo = await makeRepo(
			`checks:\n  - name: base\n    command: echo base\n    run_if_changed: [docs/**]\n  - name: source\n    command: echo source\n    run_if_changed: [src/**]\n`,
		);
		const branchPoint = repo.sha;
		git(["branch", "main", branchPoint], repo.dir);
		git(["switch", "main"], repo.dir);
		await mkdir(join(repo.dir, "docs"));
		await writeFile(join(repo.dir, "docs/base.md"), "base");
		git(["add", "."], repo.dir);
		git(["commit", "-qm", "default branch change"], repo.dir);
		git(["push", "-q", "origin", "main"], repo.dir);
		git(["switch", "-C", "feature/login", "main"], repo.dir);
		await mkdir(join(repo.dir, "src"));
		await writeFile(join(repo.dir, "src/app.ts"), "source");
		git(["add", "."], repo.dir);
		git(["commit", "-qm", "source change"], repo.dir);
		// Make origin/main stale: the actual branch point contains docs/base.md,
		// but origin/main is reset to the original commit.
		git(["push", "-qf", "origin", `${branchPoint}:refs/heads/main`], repo.dir);
		const result = runChecks(repo, ["--force"]);
		expect(result.status).toBe(0);
		expect(result.stdout).toMatch(/base\s+passed/);
		expect(result.stdout).toMatch(/source\s+passed/);
	});

	test("MC-25: no merge base runs every path-filtered Check", async () => {
		const repo = await makeRepo(
			`checks:\n  - name: filtered\n    command: echo ran\n    run_if_changed: [docs/**]\n`,
		);
		const result = runChecks(repo);
		expect(result.status).toBe(0);
		expect(result.stdout).toContain("filtered  passed");
	});

	test("MC-28: a stored pass on HEAD posts nothing", async () => {
		const repo = await makeRepo(
			`checks:\n  - name: docs\n    command: echo docs\n    run_if_changed: [docs/**]\n`,
		);
		await writeFile(join(repo.dir, "other.txt"), "unrelated");
		git(["add", "."], repo.dir);
		git(["commit", "-qm", "unrelated change"], repo.dir);
		const postLog = join(
			await mkdtemp(join(tmpdir(), "lapdog-p4-passed-")),
			"posts",
		);
		expect(runChecks(repo).status).toBe(0);
		const result = runChecks(repo, [], {
			GH_POST_LOG: postLog,
		});
		expect(result.status).toBe(0);
		expect(result.stdout).toContain("0 Checks run on");
		expect(result.stdout).toContain("reused");
		expect(await readIfPresent(postLog)).not.toContain("context=lapdog/");
	});

	test("MC-29: every Check reused from an earlier commit posts success without zero-run message", async () => {
		const repo = await makeRepo(
			`checks:\n  - name: docs\n    command: echo docs\n    run_if_changed: [docs/**]\n  - name: source\n    command: echo source\n    run_if_changed: [src/**]\n`,
		);
		expect(runChecks(repo).status).toBe(0);
		await writeFile(join(repo.dir, "other.txt"), "unrelated");
		git(["add", "."], repo.dir);
		git(["commit", "-qm", "unrelated change"], repo.dir);
		const postLog = join(
			await mkdtemp(join(tmpdir(), "lapdog-p4-all-reused-")),
			"posts",
		);
		const result = runChecks(repo, [], { GH_POST_LOG: postLog });
		expect(result.status).toBe(0);
		expect(result.stdout).toContain("no matching changes since");
		expect(result.stdout).not.toContain("0 Checks run on");
		const posts = await readFile(postLog, "utf8");
		expect(posts.match(/state=success -f context=lapdog\//g)?.length).toBe(2);
		expect(posts).toContain("state=success -f context=lapdog -f");
	});

	test("the lapdog status stays pending until every Check has run", async () => {
		const repo = await makeRepo(
			"checks:\n  - name: a\n    command: echo a\n  - name: b\n    command: echo b\n",
		);
		const postLog = join(
			await mkdtemp(join(tmpdir(), "lapdog-gate-")),
			"posts",
		);
		const gate = async () =>
			(await readFile(postLog, "utf8"))
				.match(/state=\w+ -f context=lapdog -f/g)
				?.at(-1);
		expect(
			runChecks(repo, ["--only", "a"], { GH_POST_LOG: postLog }).status,
		).toBe(0);
		expect(await gate()).toBe("state=pending -f context=lapdog -f");
		expect(
			runChecks(repo, ["--only", "b"], { GH_POST_LOG: postLog }).status,
		).toBe(0);
		expect(await gate()).toBe("state=success -f context=lapdog -f");
	});

	test("MC-31: --only reuses a nonmatching selected Check that passed earlier", async () => {
		const repo = await makeRepo(
			`checks:\n  - name: docs\n    command: echo docs\n    run_if_changed: [docs/**]\n  - name: source\n    command: echo source\n    run_if_changed: [src/**]\n`,
		);
		const baseSha = repo.sha;
		expect(runChecks(repo).status).toBe(0);
		await mkdir(join(repo.dir, "docs"));
		await writeFile(join(repo.dir, "docs/readme.md"), "docs");
		git(["add", "."], repo.dir);
		git(["commit", "-qm", "docs change"], repo.dir);
		const result = runChecks(repo, ["--only", "source"]);
		expect(result.status).toBe(0);
		expect(result.stdout).toContain(
			`source  reused  passed on ${baseSha.slice(0, 7)}, no matching changes since`,
		);
		expect(result.stdout).not.toMatch(/docs\s+(passed|reused)/);
	});

	test("MC-32: precedence and dependency rerun", async () => {
		const repo = await makeRepo(
			`checks:\n  - name: build\n    command: echo build\n    run_if_changed: [src/**]\n  - name: unit\n    command: echo unit\n    depends_on: [build]\n    run_if_changed: [tests/**]\n`,
		);
		git(["push", "-q", "origin", "HEAD:refs/heads/main"], repo.dir);
		await mkdir(join(repo.dir, "tests"));
		await writeFile(join(repo.dir, "tests/unit.ts"), "changed");
		git(["add", "."], repo.dir);
		git(["commit", "-qm", "test change"], repo.dir);
		expect(runChecks(repo, ["--only", "build"]).status).toBe(0);
		const result = runChecks(repo, ["--only", "unit"]);
		expect(result.status).toBe(0);
		expect(result.stdout).toContain("build  passed");
		expect(result.stdout).toContain("unit   passed");
	});

	test("uses the resolved git directory for linked-worktree logs", async () => {
		const root = await makeRepo(
			'checks:\n  - name: unit\n    command: "echo linked"\n',
		);
		const linked = join(root.dir, "linked");
		git(["worktree", "add", "-qb", "linked-branch", linked], root.dir);
		const result = runChecks({ ...root, dir: linked });
		expect(result.status).toBe(0);
		expect(
			(
				await (
					await createLocalStore(root.dir)
				).readLog({
					kind: "check",
					commit: root.sha,
					name: "unit",
				})
			)?.content,
		).toContain("linked");
	});
});
