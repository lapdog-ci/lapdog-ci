import { describe, expect, test } from "vitest";
import type { CheckOutcome } from "../core/outcomes.js";
import { gateStatus } from "../core/status.js";
import type { CommandPorts } from "../lib/ports.js";
import { requireChecks } from "./require.js";
import { requireGate } from "./ruleset.js";

const passed = { status: "passed", durationMs: 1000 } as const;
const failed = { status: "failed", durationMs: 1000, exitCode: 1 } as const;

describe("gateStatus", () => {
	test.each<[string, string[], [string, CheckOutcome][], string]>([
		["no Checks", [], [], "failure"],
		[
			"all passed",
			["a", "b"],
			[
				["a", passed],
				["b", passed],
			],
			"success",
		],
		[
			"one failed",
			["a", "b"],
			[
				["a", passed],
				["b", failed],
			],
			"failure",
		],
		["one never run", ["a", "b"], [["a", passed]], "pending"],
		["only a removed Check passed", ["a"], [["old", passed]], "pending"],
	])("%s", (_, names, outcomes, state) => {
		expect(gateStatus(names, new Map(outcomes)).state).toBe(state);
	});
});

describe("requireGate", () => {
	test("creates a rule for the gate, then has nothing to change", () => {
		const created = requireGate();
		expect(created?.rules[0]?.parameters?.required_status_checks).toEqual([
			{ context: "lapdog" },
		]);
		expect(requireGate(created)).toBeUndefined();
	});

	test("keeps other rules and required statuses", () => {
		const updated = requireGate({
			enforcement: "disabled",
			conditions: { ref_name: { include: ["~ALL"], exclude: [] } },
			rules: [
				{ type: "deletion" },
				{
					type: "required_status_checks",
					parameters: { required_status_checks: [{ context: "ci" }] },
				},
			],
		});
		expect(updated?.enforcement).toBe("active");
		expect(updated?.rules.map(({ type }) => type)).toEqual([
			"deletion",
			"required_status_checks",
		]);
		expect(updated?.rules[1]?.parameters?.required_status_checks).toEqual([
			{ context: "ci" },
			{ context: "lapdog" },
		]);
	});

	test("refuses a ruleset that does not cover the default branch", () => {
		const elsewhere = {
			...requireGate(),
			conditions: {
				ref_name: { include: ["refs/heads/release/*"], exclude: [] },
			},
		};
		expect(() => requireGate(elsewhere)).toThrow("may not cover");
	});

	test("accepts a ruleset naming the default branch explicitly", () => {
		const named = {
			...requireGate(),
			conditions: {
				ref_name: { include: ["refs/heads/staging"], exclude: [] },
			},
		};
		expect(requireGate(named, { defaultBranch: "staging" })).toBeUndefined();
		expect(() => requireGate(named, { defaultBranch: "main" })).toThrow(
			"may not cover",
		);
	});

	test("enables strict_required_status_checks_policy only when upToDate is set", () => {
		const created = requireGate(undefined, { upToDate: true });
		expect(
			created?.rules[0]?.parameters?.strict_required_status_checks_policy,
		).toBe(true);
		expect(requireGate(created, { upToDate: true })).toBeUndefined();

		const nonStrict = requireGate();
		expect(
			nonStrict?.rules[0]?.parameters?.strict_required_status_checks_policy,
		).toBe(false);
		const upgraded = requireGate(nonStrict, { upToDate: true });
		expect(
			upgraded?.rules[0]?.parameters?.strict_required_status_checks_policy,
		).toBe(true);
	});
});

describe("requireChecks", () => {
	test("mentions --up-to-date when default branch has no cloud CI", async () => {
		const printed: string[] = [];
		const ports = {
			repoContext: async () => ({
				root: "/repo",
				repo: { owner: "acme", name: "web" },
				branch: "staging",
				defaultBranch: "staging",
				head: "aaaa",
			}),
			platform: { tmpdir: () => "/tmp" },
			files: {
				mkdtemp: async () => "/tmp/lapdog-require-test",
				writeFile: async () => undefined,
				rm: async () => undefined,
			},
			gh: {
				listRulesets: async () => [],
				saveRuleset: async () => undefined,
			},
			loadChecks: async () => ({
				checks: [],
				cloudCiBranches: ["canary", "production"],
			}),
			print: (msg: string) => printed.push(msg),
		} as unknown as CommandPorts;

		await requireChecks(ports);
		expect(printed.join("\n")).toContain("--up-to-date");
	});
});
