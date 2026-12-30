import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { parseChecksYaml, readCloudRequired } from "./check-config.js";
import {
	formatSignInRequiredError,
	type RequireSignInOptions,
	requireSignIn,
} from "./require-sign-in.js";

const SHA = "a".repeat(40);
const API_URL = "https://cloud.example.test";
const BASE_YAML = "checks:\n  - name: unit\n    command: echo ok\n";

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});

const okCommit = () =>
	Promise.resolve(json({ checks: [], notRun: [], runs: [], screens: null }));

function gate(
	overrides: Partial<RequireSignInOptions> & {
		token?: { token: string; source: "env" | "store" } | null;
		fetchImpl?: typeof fetch;
	} = {},
) {
	const log = overrides.log ?? vi.fn();
	const resolveToken = vi.fn(async () =>
		overrides.token === undefined
			? { token: "valid-tok", source: "store" as const }
			: overrides.token,
	);
	const fetchImpl = overrides.fetchImpl ?? vi.fn(okCommit);
	return {
		log,
		resolveToken,
		fetchImpl,
		run: () =>
			requireSignIn({
				command: "checks",
				cloudRequired: true,
				repo: "acme/app",
				commit: SHA,
				log,
				...overrides,
				deps: { apiUrl: API_URL, resolveToken, fetchImpl, ...overrides.deps },
			}),
	};
}

describe("cloud config parsing", () => {
	test("parses optional boolean cloud field in lapdog.yml", () => {
		expect(parseChecksYaml(BASE_YAML)?.cloud).toBe(false);
		expect(parseChecksYaml(`cloud: true\n${BASE_YAML}`)?.cloud).toBe(true);
		expect(parseChecksYaml(`cloud: false\n${BASE_YAML}`)?.cloud).toBe(false);
		expect(parseChecksYaml(`cloud: "yes"\n${BASE_YAML}`)).toBeUndefined();
	});

	test("readCloudRequired reads only cloud and treats missing lapdog.yml as false", async () => {
		const dir = await mkdtemp(join(tmpdir(), "lapdog-cloud-cfg-"));
		try {
			expect(await readCloudRequired(dir)).toBe(false);
			for (const [content, expected] of [
				["cloud: true\n", true],
				["cloud: false\n", false],
				[BASE_YAML, false],
			] as const) {
				await writeFile(join(dir, "lapdog.yml"), content);
				expect(await readCloudRequired(dir)).toBe(expected);
			}
			await writeFile(join(dir, "lapdog.yml"), 'cloud: "yes"\n');
			await expect(readCloudRequired(dir)).rejects.toThrow(
				"cloud must be true or false",
			);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});

describe("requireSignIn", () => {
	test("skips token lookup when cloudRequired is false or noCloud is true", async () => {
		for (const opts of [
			{ cloudRequired: false },
			{ cloudRequired: true, noCloud: true },
		]) {
			const g = gate(opts);
			await g.run();
			expect(g.resolveToken).not.toHaveBeenCalled();
			expect(g.fetchImpl).not.toHaveBeenCalled();
		}
	});

	test("refuses with command-specific bypass when no token is present", async () => {
		for (const [command, bypass] of [
			["checks", "git push -o no-cloud (or lapdog-ci checks --no-cloud)"],
			["run", "lapdog-ci run --no-cloud"],
			["screens", "lapdog-ci screens --no-cloud"],
		] as const) {
			await expect(gate({ command, token: null }).run()).rejects.toThrow(
				formatSignInRequiredError(command),
			);
			expect(formatSignInRequiredError(command)).toContain(bypass);
		}
	});

	test("passes with a session token or lpd_ API key", async () => {
		for (const token of [
			{ token: "session-tok", source: "store" as const },
			{ token: "lpd_key_123", source: "env" as const },
		]) {
			const fetchImpl = vi.fn((input: RequestInfo | URL) => {
				const req = input instanceof Request ? input : new Request(input);
				expect(req.headers.get("authorization")).toBe(`Bearer ${token.token}`);
				return okCommit();
			});
			const g = gate({ token, fetchImpl });
			await g.run();
			expect(fetchImpl).toHaveBeenCalledTimes(1);
			expect(g.log).not.toHaveBeenCalled();
		}
	});

	test("refuses on 401 and passes silently on non-401 4xx (no App or no write access)", async () => {
		await expect(
			gate({
				fetchImpl: vi.fn(() =>
					Promise.resolve(json({ code: "UNAUTHENTICATED" }, 401)),
				),
			}).run(),
		).rejects.toThrow(formatSignInRequiredError("checks"));

		for (const status of [403, 412]) {
			const g = gate({
				fetchImpl: vi.fn(() =>
					Promise.resolve(json({ code: "FORBIDDEN" }, status)),
				),
			});
			await g.run();
			expect(g.log).not.toHaveBeenCalled();
		}
	});

	test("warns and continues on 500 or network error", async () => {
		for (const fetchImpl of [
			vi.fn(() => Promise.resolve(json({ message: "boom" }, 500))),
			vi.fn(() => Promise.reject(new TypeError("fetch failed"))),
		]) {
			const g = gate({ fetchImpl });
			await g.run();
			expect(g.log).toHaveBeenCalledWith(
				expect.stringContaining(
					"warning: could not verify Lapdog Cloud sign-in",
				),
			);
		}
	});
});
