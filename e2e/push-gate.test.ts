import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { BIN, git, makeRepo, readIfPresent } from "./cli-helpers.js";

const HELPER_BIN = join(process.cwd(), "bin/git-remote-lapdog.js");

async function setupPushGateRepo(
	config = "checks:\n  - name: unit\n    command: echo unit-ok\n",
	defaultBranch = "main",
) {
	const repo = await makeRepo(config, defaultBranch);
	const shimDir = mkdtempSync(join(tmpdir(), "lapdog-shim-"));
	onTestFinished(() => {
		rmSync(repo.dir, { recursive: true, force: true });
		rmSync(repo.remote, { recursive: true, force: true });
		rmSync(repo.fakeBin, { recursive: true, force: true });
		rmSync(shimDir, { recursive: true, force: true });
	});

	if (defaultBranch !== "main") {
		git(["symbolic-ref", "HEAD", `refs/heads/${defaultBranch}`], repo.remote);
	}

	// Push initial default branch and set refs/remotes/origin/HEAD before enabling the gate.
	git(["push", "-u", "origin", defaultBranch], repo.dir);
	git(["remote", "set-head", "origin", defaultBranch], repo.dir);

	const initResult = spawnSync(process.execPath, [BIN, "init"], {
		cwd: repo.dir,
		env: { ...process.env, LAPDOG_SHIM_DIR: shimDir },
		encoding: "utf8",
	});
	expect(initResult.status, initResult.stderr).toBe(0);

	// Commit the files init added on the default branch so the tree is clean before branching.
	git(["add", "."], repo.dir);
	git(["commit", "-qm", "init lapdog"], repo.dir);
	git(["push", "origin", defaultBranch], repo.dir, {
		LAPDOG_ALLOW_ORIGIN_PUSH: "1",
	});

	const env = (extra: NodeJS.ProcessEnv = {}) => ({
		...process.env,
		PATH: `${shimDir}:${repo.fakeBin}:${process.env.PATH}`,
		LAPDOG_REMOTE_HELPER: HELPER_BIN,
		LAPDOG_BIN: BIN,
		LAPDOG_LOCK: repo.lock,
		...extra,
	});

	const push = (
		args: string[] = [],
		cwd = repo.dir,
		extraEnv: NodeJS.ProcessEnv = {},
	) =>
		spawnSync("git", ["push", ...args], {
			cwd,
			env: env(extraEnv),
			encoding: "utf8",
			timeout: 15_000,
		});

	return { repo, shimDir, env, push };
}

test("Checks pass: plain git push exits 0, commit lands on origin, and statuses post", async () => {
	const { repo, push } = await setupPushGateRepo();
	const postLog = join(repo.fakeBin, "posts.log");
	git(["switch", "-c", "feat/pass"], repo.dir);
	writeFileSync(join(repo.dir, "a.txt"), "hello\n");
	git(["add", "a.txt"], repo.dir);
	git(["commit", "-qm", "add a"], repo.dir);
	const sha = git(["rev-parse", "HEAD"], repo.dir);

	const result = push([], repo.dir, { GH_POST_LOG: postLog });
	expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
	expect(git(["rev-parse", "refs/heads/feat/pass"], repo.remote)).toBe(sha);
	const posts = await readIfPresent(postLog);
	expect(posts).toContain(`statuses/${sha}`);
	expect(posts).toContain("state=success");
});

test("Check fails: plain git push exits 1, commit is still on origin, and failure is printed", async () => {
	const { repo, push } = await setupPushGateRepo(
		"checks:\n  - name: unit\n    command: echo boom-failure && exit 1\n",
	);
	git(["switch", "-c", "feat/fail"], repo.dir);
	writeFileSync(join(repo.dir, "b.txt"), "broken\n");
	git(["add", "b.txt"], repo.dir);
	git(["commit", "-qm", "break unit"], repo.dir);
	const sha = git(["rev-parse", "HEAD"], repo.dir);

	const result = push();
	expect(result.status).toBe(1);
	expect(git(["rev-parse", "refs/heads/feat/fail"], repo.remote)).toBe(sha);
	expect(result.stderr).toContain("boom-failure");
	expect(result.stderr).toContain("lapdog Checks failed");
});

test("pushing main with unset cloud_ci_branches runs no Checks, prints hint, and exits 0", async () => {
	const { repo, push } = await setupPushGateRepo(
		"checks:\n  - name: unit\n    command: exit 1\n",
	);
	const postLog = join(repo.fakeBin, "posts.log");
	writeFileSync(join(repo.dir, "main.txt"), "main change\n");
	git(["add", "main.txt"], repo.dir);
	git(["commit", "-qm", "main commit"], repo.dir);
	const sha = git(["rev-parse", "HEAD"], repo.dir);

	const result = push([], repo.dir, { GH_POST_LOG: postLog });
	expect(result.status, result.stderr).toBe(0);
	expect(git(["rev-parse", "refs/heads/main"], repo.remote)).toBe(sha);
	expect(await readIfPresent(postLog)).toBe("");
	expect(result.stderr).toContain(
		"main: cloud CI verifies this branch; not running Checks",
	);
	expect(result.stderr).toContain("cloud_ci_branches: []");
});

test("works from a linked worktree", async () => {
	const { repo, push } = await setupPushGateRepo();
	const wt = mkdtempSync(join(tmpdir(), "lapdog-wt-"));
	onTestFinished(() => rmSync(wt, { recursive: true, force: true }));
	git(["worktree", "add", "-b", "feat/wt", wt], repo.dir);

	writeFileSync(join(wt, "wt.txt"), "from worktree\n");
	git(["add", "wt.txt"], wt);
	git(["commit", "-qm", "worktree commit"], wt);
	const sha = git(["rev-parse", "HEAD"], wt);

	const result = push([], wt);
	expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
	expect(git(["rev-parse", "refs/heads/feat/wt"], repo.remote)).toBe(sha);
});

test("git push origin on a feature branch is refused with the right command", async () => {
	const { repo, push } = await setupPushGateRepo();
	git(["switch", "-c", "feat/direct"], repo.dir);
	writeFileSync(join(repo.dir, "c.txt"), "direct\n");
	git(["add", "c.txt"], repo.dir);
	git(["commit", "-qm", "direct push"], repo.dir);

	const result = push(["origin", "feat/direct"]);
	expect(result.status).toBe(1);
	expect(result.stderr).toContain("git push");
	expect(result.stderr).toContain("git push lapdog");
});

test("pre-push guard works when core.hooksPath is set", async () => {
	const repo = await makeRepo(
		"checks:\n  - name: unit\n    command: echo ok\n",
		"main",
	);
	const shimDir = mkdtempSync(join(tmpdir(), "lapdog-shim-"));
	const customHooks = mkdtempSync(join(tmpdir(), "lapdog-hooks-"));
	onTestFinished(() => {
		rmSync(repo.dir, { recursive: true, force: true });
		rmSync(repo.remote, { recursive: true, force: true });
		rmSync(repo.fakeBin, { recursive: true, force: true });
		rmSync(shimDir, { recursive: true, force: true });
		rmSync(customHooks, { recursive: true, force: true });
	});

	git(["push", "-u", "origin", "main"], repo.dir);
	git(["remote", "set-head", "origin", "main"], repo.dir);
	git(["config", "--local", "core.hooksPath", customHooks], repo.dir);

	const initResult = spawnSync(process.execPath, [BIN, "init"], {
		cwd: repo.dir,
		env: { ...process.env, LAPDOG_SHIM_DIR: shimDir },
		encoding: "utf8",
	});
	expect(initResult.status, initResult.stderr).toBe(0);

	git(["switch", "-c", "feat/hooks-path"], repo.dir);
	writeFileSync(join(repo.dir, "h.txt"), "hooks\n");
	git(["add", "."], repo.dir);
	git(["commit", "-qm", "hooks test"], repo.dir);

	const result = spawnSync("git", ["push", "origin", "feat/hooks-path"], {
		cwd: repo.dir,
		env: { ...process.env, LAPDOG_BIN: BIN },
		encoding: "utf8",
	});
	expect(result.status).toBe(1);
	expect(result.stderr).toContain("git push");
});

test("force push is refused and push options rerun a single Check", async () => {
	const { repo, push } = await setupPushGateRepo(
		"checks:\n  - name: lint\n    command: echo lint-ran\n  - name: unit\n    command: echo unit-ran\n",
	);
	git(["switch", "-c", "feat/opts"], repo.dir);
	writeFileSync(join(repo.dir, "d.txt"), "opts\n");
	git(["add", "d.txt"], repo.dir);
	git(["commit", "-qm", "opts commit"], repo.dir);

	const forced = push(["-f"]);
	expect(forced.status).toBe(1);
	expect(forced.stderr).toContain("force pushes are not supported");

	const first = push();
	expect(first.status, first.stderr).toBe(0);

	const postLog = join(repo.fakeBin, "rerun-posts.log");
	const rerun = push(["-o", "only=lint", "-o", "force"], repo.dir, {
		GH_POST_LOG: postLog,
	});
	expect(rerun.status, rerun.stderr).toBe(0);
	const posts = await readIfPresent(postLog);
	expect(posts).toContain("context=lapdog/lint");
	expect(posts).not.toContain("context=lapdog/unit");
	expect(
		execFileSync("git", ["rev-parse", "refs/heads/feat/opts"], {
			cwd: repo.remote,
			encoding: "utf8",
		}).trim(),
	).toBe(git(["rev-parse", "HEAD"], repo.dir));
});

test("cloud_ci_branches: [] runs Checks on main for git push and lapdog-ci checks without pushing", async () => {
	const { repo, env, push } = await setupPushGateRepo(
		"cloud_ci_branches: []\nchecks:\n  - name: unit\n    command: echo unit-ok\n",
	);
	const postLog = join(repo.fakeBin, "posts.log");
	writeFileSync(join(repo.dir, "solo.txt"), "solo\n");
	git(["add", "solo.txt"], repo.dir);
	git(["commit", "-qm", "solo commit"], repo.dir);
	const sha = git(["rev-parse", "HEAD"], repo.dir);

	// lapdog-ci checks on default branch never pushes; fails when commit is not on GitHub.
	const unpushed = spawnSync(process.execPath, [BIN, "checks"], {
		cwd: repo.dir,
		env: env({ GH_COMMIT_MISSING: "1" }),
		encoding: "utf8",
	});
	expect(unpushed.status).toBe(1);
	expect(unpushed.stderr).toContain("is not on GitHub; run git push");
	expect(git(["rev-parse", "refs/heads/main"], repo.remote)).not.toBe(sha);

	// Pre-push guard refuses git push origin main when cloud_ci_branches: [].
	const directOrigin = push(["origin", "main"]);
	expect(directOrigin.status).toBe(1);
	expect(directOrigin.stderr).toContain("LAPDOG_ALLOW_ORIGIN_PUSH=1");

	// Plain git push on main pushes and runs Checks.
	const pushed = push([], repo.dir, { GH_POST_LOG: postLog });
	expect(pushed.status, pushed.stderr).toBe(0);
	expect(git(["rev-parse", "refs/heads/main"], repo.remote)).toBe(sha);
	expect(await readIfPresent(postLog)).toContain(`statuses/${sha}`);

	// lapdog-ci checks on main runs Checks after the commit is on GitHub.
	const afterMerge = spawnSync(process.execPath, [BIN, "checks", "--force"], {
		cwd: repo.dir,
		env: env({ GH_POST_LOG: postLog }),
		encoding: "utf8",
	});
	expect(afterMerge.status, afterMerge.stderr).toBe(0);
	expect(afterMerge.stdout).toContain("unit");
	expect(afterMerge.stdout).toContain("passed");
});

test("staging default branch with cloud_ci_branches: [canary, production] handles every workflow", async () => {
	const { repo, env, push } = await setupPushGateRepo(
		"cloud_ci_branches: [canary, production]\nchecks:\n  - name: unit\n    command: echo unit-ok\n",
		"staging",
	);
	const postLog = join(repo.fakeBin, "posts.log");

	// 1. Pushes to staging -> runs Checks.
	writeFileSync(join(repo.dir, "s.txt"), "staging\n");
	git(["add", "s.txt"], repo.dir);
	git(["commit", "-qm", "staging commit"], repo.dir);
	const stagingSha = git(["rev-parse", "HEAD"], repo.dir);

	const pushStaging = push([], repo.dir, { GH_POST_LOG: postLog });
	expect(pushStaging.status, pushStaging.stderr).toBe(0);
	expect(git(["rev-parse", "refs/heads/staging"], repo.remote)).toBe(
		stagingSha,
	);
	expect(await readIfPresent(postLog)).toContain(`statuses/${stagingSha}`);

	// 2. Runs lapdog-ci checks on staging after a merge -> runs Checks.
	const checksStaging = spawnSync(
		process.execPath,
		[BIN, "checks", "--force"],
		{
			cwd: repo.dir,
			env: env(),
			encoding: "utf8",
		},
	);
	expect(checksStaging.status, checksStaging.stderr).toBe(0);
	expect(checksStaging.stdout).toContain("passed");

	// 3. Runs git push origin staging:canary -> pre-push guard allows it, pushes, no Checks.
	const canaryPostLog = join(repo.fakeBin, "canary-posts.log");
	const pushCanary = push(["origin", "staging:canary"], repo.dir, {
		GH_POST_LOG: canaryPostLog,
	});
	expect(pushCanary.status, pushCanary.stderr).toBe(0);
	expect(git(["rev-parse", "refs/heads/canary"], repo.remote)).toBe(stagingSha);
	expect(await readIfPresent(canaryPostLog)).toBe("");

	// 4. Runs git push on production -> pushes, no Checks, and says why.
	git(["switch", "-c", "production"], repo.dir);
	writeFileSync(join(repo.dir, "p.txt"), "prod\n");
	git(["add", "p.txt"], repo.dir);
	git(["commit", "-qm", "prod commit"], repo.dir);
	const prodSha = git(["rev-parse", "HEAD"], repo.dir);

	const prodPostLog = join(repo.fakeBin, "prod-posts.log");
	const pushProd = push([], repo.dir, { GH_POST_LOG: prodPostLog });
	expect(pushProd.status, pushProd.stderr).toBe(0);
	expect(git(["rev-parse", "refs/heads/production"], repo.remote)).toBe(
		prodSha,
	);
	expect(await readIfPresent(prodPostLog)).toBe("");
	expect(pushProd.stderr).toContain(
		"production: cloud CI verifies this branch; not running Checks",
	);
	expect(pushProd.stderr).not.toContain("cloud_ci_branches: []");

	// 5. lapdog-ci checks on production refuses with the same reason.
	const checksProd = spawnSync(process.execPath, [BIN, "checks"], {
		cwd: repo.dir,
		env: env(),
		encoding: "utf8",
	});
	expect(checksProd.status).toBe(1);
	expect(checksProd.stderr).toContain(
		"production: cloud CI verifies this branch; not running Checks",
	);
});

test("pre-push guard refuses with override hint when lapdog.yml is invalid or binary is missing", async () => {
	const { repo, push } = await setupPushGateRepo();
	git(["switch", "-c", "feat/broken"], repo.dir);
	writeFileSync(join(repo.dir, "lapdog.yml"), "not: [valid\n");
	git(["add", "lapdog.yml"], repo.dir);
	git(["commit", "-qm", "break config"], repo.dir);

	const badConfig = push(["origin", "feat/broken"]);
	expect(badConfig.status).toBe(1);
	expect(badConfig.stderr).toContain("LAPDOG_ALLOW_ORIGIN_PUSH=1");

	const missingBin = push(["origin", "feat/broken"], repo.dir, {
		LAPDOG_BIN: "/nonexistent/lapdog-ci",
	});
	expect(missingBin.status).toBe(1);
	expect(missingBin.stderr).toContain("LAPDOG_ALLOW_ORIGIN_PUSH=1");
});

test("default branch resolution asks origin first even when local origin/HEAD is stale", async () => {
	const { repo, env } = await setupPushGateRepo(
		"checks:\n  - name: unit\n    command: echo unit-ok\n",
		"staging",
	);
	// Make local origin/HEAD stale by pointing it at main while origin HEAD is staging.
	git(
		["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"],
		repo.dir,
	);
	const res = spawnSync(process.execPath, [BIN, "checks"], {
		cwd: repo.dir,
		env: env(),
		encoding: "utf8",
	});
	expect(res.status).toBe(1);
	expect(res.stderr).toContain(
		"staging: cloud CI verifies this branch; not running Checks",
	);
});

test("cloud: true refuses git push when signed out and succeeds with -o no-cloud", async () => {
	const { repo, push } = await setupPushGateRepo(
		"cloud: true\nchecks:\n  - name: unit\n    command: echo unit-ok\n",
	);
	const xdg = mkdtempSync(join(tmpdir(), "lapdog-xdg-"));
	onTestFinished(() => rmSync(xdg, { recursive: true, force: true }));
	git(["switch", "-c", "feat/cloud"], repo.dir);
	writeFileSync(join(repo.dir, "a.txt"), "hello\n");
	git(["add", "a.txt"], repo.dir);
	git(["commit", "-qm", "add a"], repo.dir);

	const signedOut = { XDG_CONFIG_HOME: xdg, LAPDOG_TOKEN: "" };
	const refused = push([], repo.dir, signedOut);
	expect(refused.status).toBe(1);
	expect(refused.stderr).toContain(
		"error: lapdog.yml sets cloud: true, and you are not signed in to Lapdog Cloud",
	);
	const bypassed = push(["-o", "no-cloud"], repo.dir, signedOut);
	expect(bypassed.status, bypassed.stderr).toBe(0);
});
