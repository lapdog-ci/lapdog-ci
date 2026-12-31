import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { RunRecord } from "../core/records.js";
import { CloudStoreError, type Store } from "../core/store.js";
import { CLIStore } from "./cli-store.js";
import { LocalStore } from "./local-store.js";
import { buildPrComment } from "./pr-comment.js";

const sha = "a".repeat(40);
const baseSha = "b".repeat(40);
const runRecord: RunRecord = {
	version: 1,
	name: "lint",
	commit: sha,
	command: { argv: ["pnpm", "lint"], cwd: "." },
	outcome: "passed",
	exitCode: 0,
	startedAt: "2026-12-16T12:00:00.000Z",
	durationMs: 500,
};

function mockStore() {
	return {
		latestRun: vi.fn<Store["latestRun"]>(),
		listRuns: vi.fn<Store["listRuns"]>(),
		writeRun: vi.fn<Store["writeRun"]>(),
		listChecks: vi.fn<Store["listChecks"]>(),
		latestChecksByTrees: vi.fn<Store["latestChecksByTrees"]>(),
		writeChecks: vi.fn<Store["writeChecks"]>(),
		readScreens: vi.fn<Store["readScreens"]>(),
		writeScreens: vi.fn<Store["writeScreens"]>(),
		readLog: vi.fn<Store["readLog"]>(),
		readCommit: vi.fn<Store["readCommit"]>(),
	} satisfies Store;
}

const empty = { checks: [], notRun: [], runs: [] };
const lintLog = { kind: "check" as const, commit: sha, name: "lint" };

function lint(status: "passed" | "failed") {
	const outcome =
		status === "passed"
			? { status, durationMs: 1000 }
			: { status, durationMs: 1000, exitCode: 1 };
	return {
		sha,
		checks: [{ name: "lint", outcome }],
		logs: [{ name: "lint", log: `lint ${status}` }],
	};
}

function realLocal({ loggedIn = true } = {}) {
	const gitDir = mkdtempSync(join(tmpdir(), "lapdog-cli-store-"));
	const local = new LocalStore({ gitDir });
	onTestFinished(async () => {
		await local.close();
		rmSync(gitDir, { force: true, recursive: true });
	});
	const cloud = mockStore();
	const stderr = vi.fn();
	const store = new CLIStore({
		local,
		cloud,
		isLoggedIn: async () => loggedIn,
		stderr,
	});
	return { store, local, cloud, stderr };
}

describe("CLIStore", () => {
	it("uses the Cloud Store's result when both Stores have one, even if the local one is newer", async () => {
		const { store, local, cloud } = realLocal();
		await local.writeChecks(lint("failed"));
		await local.writeRun({ record: runRecord, files: [] });
		const cloudRun = { ...runRecord, outcome: "failed" as const, exitCode: 1 };
		cloud.readCommit.mockResolvedValue({
			...empty,
			checks: [{ ...lint("passed").checks[0], uploader: "sam" }],
			runs: [{ id: "cloud-1", name: "lint", record: cloudRun, hasLog: true }],
		});
		cloud.readLog.mockResolvedValue({ content: "cloud log" });

		expect((await store.listChecks(sha)).checks).toEqual([
			{ ...lint("passed").checks[0], uploader: "sam" },
		]);
		expect(await store.latestRun(sha, "lint")).toMatchObject({
			id: "cloud-1",
			record: cloudRun,
		});
		expect(await store.readLog(lintLog)).toEqual({ content: "cloud log" });
	});

	it("fills gaps in the Cloud Store from the Local Store and marks them local only", async () => {
		const { store, local, cloud } = realLocal();
		await local.writeChecks(lint("failed"));
		const { id } = await local.writeRun({ record: runRecord, files: [] });
		const unit = {
			name: "unit",
			outcome: { status: "passed" as const, durationMs: 5 },
		};
		cloud.readCommit.mockResolvedValue({ ...empty, checks: [unit] });

		expect((await store.listChecks(sha)).checks).toEqual([
			unit,
			expect.objectContaining({ ...lint("failed").checks[0], localOnly: true }),
		]);
		expect(await store.latestRun(sha, "lint")).toMatchObject({
			id,
			record: runRecord,
			localOnly: true,
		});
		expect(await store.readLog(lintLog)).toMatchObject({
			content: "lint failed",
		});
	});

	it("puts a local-only result in the PR comment", async () => {
		const { store, local, cloud } = realLocal();
		await local.writeChecks(lint("failed"));
		cloud.readCommit.mockResolvedValue(empty);

		const body = await buildPrComment(sha, store);
		expect(body).toContain("lapdog/lint");
		expect(body).toContain("lint failed");
	});

	it("warns once and uses the Local Store when the Cloud Store cannot be read", async () => {
		const { store, local, cloud, stderr } = realLocal();
		await local.writeChecks(lint("failed"));
		cloud.readCommit.mockRejectedValue(new Error("cloud offline"));

		const { checks } = await store.listChecks(sha);
		expect(checks).toMatchObject([lint("failed").checks[0]]);
		expect(checks[0]).not.toHaveProperty("localOnly");
		expect(await store.readLog(lintLog)).toMatchObject({
			content: "lint failed",
		});
		expect(stderr.mock.calls).toEqual([
			[
				"warning: could not read Lapdog Cloud (cloud offline); using the results on this machine",
			],
		]);
	});

	it("reads back what this process wrote when the upload failed, not the older cloud result", async () => {
		const { store, cloud } = realLocal();
		cloud.readCommit.mockResolvedValue({
			...empty,
			checks: lint("passed").checks,
		});
		expect((await store.listChecks(sha)).checks).toEqual(lint("passed").checks);

		cloud.writeChecks.mockRejectedValue(new Error("offline"));
		await store.writeChecks(lint("failed"));

		const body = await buildPrComment(sha, store);
		expect(body).toContain("lint failed");
	});

	it("reads the Cloud Store again after an upload", async () => {
		const { store, cloud } = realLocal();
		cloud.readCommit.mockResolvedValueOnce(empty);
		expect((await store.listChecks(sha)).checks).toEqual([]);

		cloud.writeChecks.mockResolvedValue({ id: "cloud-checks-1" });
		await store.writeChecks(lint("passed"));
		const uploaded = { ...lint("passed").checks[0], uploader: "sam" };
		cloud.readCommit.mockResolvedValue({ ...empty, checks: [uploaded] });
		expect((await store.listChecks(sha)).checks).toEqual([uploaded]);
	});

	it("when logged out, reads from local and never calls cloud", async () => {
		const { store, local, cloud } = realLocal({ loggedIn: false });
		await local.writeChecks(lint("failed"));

		const { checks } = await store.listChecks(sha);
		expect(checks).toMatchObject([lint("failed").checks[0]]);
		expect(checks[0]).not.toHaveProperty("localOnly");
		expect(await store.readLog(lintLog)).toMatchObject({
			content: "lint failed",
		});
		expect(cloud.readCommit).not.toHaveBeenCalled();
		expect(cloud.readLog).not.toHaveBeenCalled();
	});

	it("always tries writing to both local and cloud regardless of login state", async () => {
		const local = mockStore();
		const cloud = mockStore();
		local.writeRun.mockResolvedValue({ id: "local-run-1" });
		cloud.writeRun.mockResolvedValue({
			id: "cloud-run-1",
			url: "https://cloud.test/runs/1",
		});
		local.writeChecks.mockResolvedValue({});
		cloud.writeChecks.mockResolvedValue({
			id: "cloud-checks-1",
			url: "https://cloud.test/checks/1",
		});
		local.writeScreens.mockResolvedValue({});
		cloud.writeScreens.mockResolvedValue({
			id: "cloud-screens-1",
			url: "https://cloud.test/screens/1",
		});

		const store = new CLIStore({
			local,
			cloud,
			isLoggedIn: async () => false,
		});

		const runResult = await store.writeRun({ record: runRecord, files: [] });
		expect(runResult).toEqual({
			id: "local-run-1",
			url: "https://cloud.test/runs/1",
		});
		expect(local.writeRun).toHaveBeenCalledTimes(1);
		expect(cloud.writeRun).toHaveBeenCalledWith({
			record: runRecord,
			files: [],
			localId: "local-run-1",
		});

		const checksInput = {
			sha,
			checks: [
				{
					name: "lint",
					outcome: { status: "passed" as const, durationMs: 1000 },
				},
			],
			logs: [{ name: "lint", log: "ok" }],
		};
		expect(await store.writeChecks(checksInput)).toEqual({
			id: "cloud-checks-1",
			url: "https://cloud.test/checks/1",
		});
		expect(local.writeChecks).toHaveBeenCalledWith(checksInput);
		expect(cloud.writeChecks).toHaveBeenCalledWith(checksInput);

		const screensInput = {
			baseSha,
			headSha: sha,
			results: [],
			outDir: "/tmp/out",
		};
		expect(await store.writeScreens(screensInput)).toEqual({
			id: "cloud-screens-1",
			url: "https://cloud.test/screens/1",
		});
		expect(local.writeScreens).toHaveBeenCalledWith(screensInput);
		expect(cloud.writeScreens).toHaveBeenCalledWith(screensInput);
	});

	it("applies one error policy across all record kinds and silently skips not_authenticated / missing_app", async () => {
		const local = mockStore();
		const cloud = mockStore();
		const stderr = vi.fn();
		local.writeRun.mockResolvedValue({ id: "local-run-1" });
		local.writeChecks.mockResolvedValue({ id: "local-checks-1" });
		local.writeScreens.mockResolvedValue({ id: "local-screens-1" });

		const store = new CLIStore({
			local,
			cloud,
			isLoggedIn: async () => true,
			stderr,
		});

		cloud.writeRun.mockRejectedValueOnce(new Error("network down"));
		cloud.writeChecks.mockRejectedValueOnce(new Error("offline"));
		cloud.writeScreens.mockRejectedValueOnce(
			new CloudStoreError("missing_origin", "expected a GitHub origin"),
		);

		expect(await store.writeRun({ record: runRecord, files: [] })).toEqual({
			id: "local-run-1",
			uploadError: "network down",
		});
		expect(
			await store.writeChecks({ sha, checks: [], logs: [] }),
		).toMatchObject({ id: "local-checks-1", uploadError: "offline" });
		expect(
			await store.writeScreens({
				baseSha,
				headSha: sha,
				results: [],
				outDir: "/tmp/out",
			}),
		).toEqual({
			id: "local-screens-1",
			uploadError: "expected a GitHub origin",
		});

		cloud.writeRun.mockRejectedValueOnce(
			new CloudStoreError("not_authenticated", "not authenticated"),
		);
		cloud.writeChecks.mockRejectedValueOnce(
			new CloudStoreError("missing_app", "install app"),
		);
		cloud.writeScreens.mockRejectedValueOnce(
			new CloudStoreError("partial_upload", "could not upload diff", {
				recordId: "cloud-scr-1",
				recordUrl: "https://cloud.test/screens/1",
				missing: ["btn/diff"],
			}),
		);

		expect(await store.writeRun({ record: runRecord, files: [] })).toEqual({
			id: "local-run-1",
		});
		expect(await store.writeChecks({ sha, checks: [], logs: [] })).toEqual({
			id: "local-checks-1",
		});
		expect(
			await store.writeScreens({
				baseSha,
				headSha: sha,
				results: [],
				outDir: "/tmp/out",
			}),
		).toEqual({
			id: "cloud-scr-1",
			url: "https://cloud.test/screens/1",
		});
		expect(stderr).toHaveBeenCalledWith("warning: could not upload diff");
	});

	it("preserves local ids and skips cloud write when noUpload is true", async () => {
		const local = mockStore();
		const cloud = mockStore();
		local.writeRun.mockResolvedValue({ id: "local-run-1" });
		local.writeChecks.mockResolvedValue({ id: "local-checks-1" });
		local.writeScreens.mockResolvedValue({ id: "local-screens-1" });

		const store = new CLIStore({
			local,
			cloud,
			isLoggedIn: async () => true,
		});

		expect(
			await store.writeRun({ record: runRecord, files: [], noUpload: true }),
		).toEqual({ id: "local-run-1" });
		expect(
			await store.writeChecks({ sha, checks: [], logs: [], noUpload: true }),
		).toEqual({ id: "local-checks-1" });
		expect(
			await store.writeScreens({
				baseSha,
				headSha: sha,
				results: [],
				outDir: "/tmp/out",
				noUpload: true,
			}),
		).toEqual({ id: "local-screens-1" });

		expect(cloud.writeRun).not.toHaveBeenCalled();
		expect(cloud.writeChecks).not.toHaveBeenCalled();
		expect(cloud.writeScreens).not.toHaveBeenCalled();
	});

	it("sync uploads missing local checks, runs, and screens and throws on cloud errors", async () => {
		const local = mockStore();
		const cloud = mockStore();
		const syncCloud = mockStore();
		local.readCommit.mockResolvedValue({
			checks: [
				{ name: "lint", outcome: { status: "passed", durationMs: 100 } },
				{
					name: "unit",
					outcome: { status: "failed", durationMs: 200, exitCode: 1 },
				},
			],
			notRun: [],
			runs: [{ id: "run-1", name: "migrate", record: runRecord, hasLog: true }],
			screens: {
				baseSha,
				headSha: sha,
				outDir: "/tmp/screens",
				results: [],
			},
		});
		local.readLog.mockResolvedValue({
			content: "log body",
			localPath: ".git/lapdog/a.log",
		});
		syncCloud.writeChecks.mockResolvedValue({ id: "cloud-check-run" });
		syncCloud.writeRun.mockResolvedValue({ id: "cloud-cmd-run" });
		syncCloud.writeScreens.mockResolvedValue({ id: "cloud-screen-run" });

		const store = new CLIStore({
			local,
			cloud,
			isLoggedIn: async () => false,
			cloudForSync: () => syncCloud,
		});

		const res = await store.sync(sha, {
			repo: "acme/web",
			branch: "feat",
			prepare: async () => ({
				present: {
					checks: [{ name: "lint" }],
					runs: [],
					screens: null,
				},
				token: "tok",
			}),
		});

		expect(res.checks.map((c) => c.name)).toEqual(["unit"]);
		expect(res.uploadedRunId).toBe("cloud-check-run");
		expect(res.uploadedScreensId).toBe("cloud-screen-run");
		expect(syncCloud.writeChecks).toHaveBeenCalledWith(
			expect.objectContaining({
				repo: "acme/web",
				branch: "feat",
				sha,
				checks: [
					{
						name: "unit",
						outcome: { status: "failed", durationMs: 200, exitCode: 1 },
					},
				],
				logs: [{ name: "unit", log: "log body" }],
			}),
		);
		expect(syncCloud.writeRun).toHaveBeenCalledTimes(1);
		expect(syncCloud.writeScreens).toHaveBeenCalledTimes(1);

		syncCloud.writeChecks.mockRejectedValueOnce(
			new CloudStoreError("partial_upload", "missing", { missing: ["unit"] }),
		);
		await expect(
			store.sync(sha, {
				repo: "acme/web",
				branch: "feat",
				prepare: async () => ({
					present: { checks: [], runs: [], screens: null },
				}),
			}),
		).rejects.toMatchObject({ code: "partial_upload" });
	});

	it("latestChecksByTrees merges cloud and local by tree rank, preferring cloud on ties", async () => {
		const tree0 = "1".repeat(40);
		const tree1 = "2".repeat(40);
		const { store, local, cloud } = realLocal({ loggedIn: true });
		await local.writeChecks({
			sha,
			tree: tree0,
			checks: [
				{
					name: "local-closer",
					outcome: { status: "passed", durationMs: 100 },
				},
				{
					name: "same-tree",
					outcome: { status: "failed", durationMs: 100, exitCode: 1 },
				},
				{
					name: "cloud-error",
					outcome: { status: "passed", durationMs: 100 },
				},
			],
			logs: [],
		});
		cloud.latestChecksByTrees.mockResolvedValue([
			{
				name: "cloud-error",
				sha,
				tree: tree0,
				outcome: { status: "error", durationMs: 0, reason: "boom" },
				uploader: "sam",
			},
			{
				name: "local-closer",
				sha: baseSha,
				tree: tree1,
				outcome: { status: "passed", durationMs: 500 },
			},
			{
				name: "same-tree",
				sha,
				tree: tree0,
				outcome: { status: "passed", durationMs: 500 },
				uploader: "sam",
			},
			{
				name: "cloud-only",
				sha: baseSha,
				tree: tree1,
				outcome: { status: "passed", durationMs: 500 },
				uploader: "sam",
			},
		]);

		const results = await store.latestChecksByTrees([tree0, tree1]);
		expect(results).toEqual([
			expect.objectContaining({
				name: "cloud-error",
				outcome: { status: "error", durationMs: 0, reason: "boom" },
			}),
			expect.objectContaining({
				name: "cloud-only",
				tree: tree1,
				uploader: "sam",
			}),
			expect.objectContaining({
				name: "local-closer",
				tree: tree0,
				localOnly: true,
			}),
			expect.objectContaining({
				name: "same-tree",
				tree: tree0,
				outcome: { status: "passed", durationMs: 500 },
				uploader: "sam",
			}),
		]);
		expect(results[3]?.localOnly).toBeUndefined();
	});
});
