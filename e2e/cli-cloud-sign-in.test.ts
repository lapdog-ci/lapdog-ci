import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import {
	allOutput,
	BIN,
	makeRepo,
	type Repo,
	runChecks,
	runCli,
} from "./cli-helpers.js";

function runChecksAsync(
	repo: Repo,
	args: string[],
	env: NodeJS.ProcessEnv,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
	return new Promise((resolve) => {
		execFile(
			process.execPath,
			[BIN, "checks", ...args],
			{
				cwd: repo.dir,
				env: {
					...process.env,
					PATH: `${repo.fakeBin}:${process.env.PATH}`,
					LAPDOG_LOCK: repo.lock,
					...env,
				},
				encoding: "utf8",
				timeout: 15_000,
			},
			(error, stdout, stderr) =>
				resolve({
					status:
						error && "code" in error && typeof error.code === "number"
							? error.code
							: error
								? 1
								: 0,
					stdout,
					stderr,
				}),
		);
	});
}

function signedOutEnv(): NodeJS.ProcessEnv {
	const dir = mkdtempSync(join(tmpdir(), "lapdog-xdg-"));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	return { XDG_CONFIG_HOME: dir, LAPDOG_TOKEN: "" };
}

describe("cloud: true sign-in gate", () => {
	const cloudConfig =
		"cloud: true\nchecks:\n  - name: unit\n    command: echo ran-unit\n";

	test("checks, run, and screens refuse when signed out and allow --no-cloud / --dry-run", async () => {
		const repo = await makeRepo(cloudConfig);
		const env = signedOutEnv();

		// checks: refuses signed out and with --no-upload alone; runs with --no-cloud.
		for (const args of [[], ["--no-upload"]]) {
			const res = runChecks(repo, args, env);
			expect(res.status, allOutput(res)).toBe(1);
			expect(res.stderr).toContain(
				"error: lapdog.yml sets cloud: true, and you are not signed in to Lapdog Cloud",
			);
			expect(res.stdout).not.toContain("ran-unit");
		}
		const checksBypass = runChecks(repo, ["--no-cloud"], env);
		expect(checksBypass.status, allOutput(checksBypass)).toBe(0);
		expect(checksBypass.stdout).toContain("unit  passed");

		// run: refuses signed out; runs with --no-cloud.
		const runRefused = runCli(
			repo,
			["run", "--name", "hello", "--", "echo", "hi"],
			env,
		);
		expect(runRefused.status, allOutput(runRefused)).toBe(1);
		expect(runRefused.stderr).toContain("lapdog-ci run --no-cloud");
		const runBypass = runCli(
			repo,
			["run", "--no-cloud", "--name", "hello", "--", "echo", "hi"],
			env,
		);
		expect(runBypass.status, allOutput(runBypass)).toBe(0);
		expect(runBypass.stdout).toContain("hi");

		// screens: refuses signed out; --dry-run is exempt.
		const screensRefused = runCli(
			repo,
			["screens", "--base", "HEAD", "--pr", "1"],
			env,
		);
		expect(screensRefused.status, allOutput(screensRefused)).toBe(1);
		expect(screensRefused.stderr).toContain("lapdog-ci screens --no-cloud");
		const out = mkdtempSync(join(tmpdir(), "lapdog-screens-out-"));
		onTestFinished(() => rmSync(out, { recursive: true, force: true }));
		const dryRun = runCli(
			repo,
			["screens", "--base", "HEAD", "--dry-run", "--out", out],
			env,
		);
		expect(dryRun.status, allOutput(dryRun)).toBe(0);
	});

	test("checks accepts LAPDOG_TOKEN lpd_ key, refuses 401, and warns on 500", async () => {
		const repo = await makeRepo(cloudConfig);
		let lastAuth: string | undefined;
		let status = 200;
		const bodies: Record<number, unknown> = {
			200: { checks: [], notRun: [], runs: [], screens: null },
			401: { code: "UNAUTHENTICATED", message: "expired" },
			500: { message: "unavailable" },
		};
		const server = createServer((req, res) => {
			lastAuth = req.headers.authorization;
			res.writeHead(status, { "Content-Type": "application/json" });
			res.end(JSON.stringify(bodies[status]));
		});
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		onTestFinished(() => new Promise<void>((r) => server.close(() => r())));

		const baseEnv = {
			...signedOutEnv(),
			LAPDOG_API_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
			LAPDOG_TOKEN: "lpd_test_api_key",
		};

		const ok = await runChecksAsync(repo, ["--no-upload"], baseEnv);
		expect(ok.status, allOutput(ok)).toBe(0);
		expect(lastAuth).toBe("Bearer lpd_test_api_key");

		status = 401;
		const expired = await runChecksAsync(
			repo,
			["--force", "--no-upload"],
			baseEnv,
		);
		expect(expired.status, allOutput(expired)).toBe(1);
		expect(expired.stderr).toContain("lapdog.yml sets cloud: true");

		status = 500;
		const outage = await runChecksAsync(
			repo,
			["--force", "--no-upload"],
			baseEnv,
		);
		expect(outage.status, allOutput(outage)).toBe(0);
		expect(outage.stderr).toContain(
			"warning: could not verify Lapdog Cloud sign-in",
		);
	});
});
