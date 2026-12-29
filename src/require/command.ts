import type { Command } from "commander";
import { invoke } from "../lib/invoke.js";

export function configureRequire(command: Command): void {
	command
		.description("Require passing Checks before a pull request can merge")
		.option(
			"--up-to-date",
			"Require pull requests to be up to date with the default branch before merging",
		)
		.addHelpText(
			"after",
			`
Creates or updates the "lapdog" ruleset so the default branch requires the
"lapdog" Commit Status. lapdog checks posts it as success only when at least
one Check exists and every one has passed on that commit, so adding or renaming
Checks needs no change here. --from-workflow Runs do not post it. Direct pushes to the default branch are refused
without it too.

Pass --up-to-date to require PRs to contain the latest base before merging
(recommended when the default branch has no cloud CI).

Example:
  lapdog-ci require
  lapdog-ci require --up-to-date`,
		)
		.action((options: { upToDate?: boolean }) =>
			invoke(async (ports) => {
				const { requireChecks } = await import("./require.js");
				await requireChecks(ports, { upToDate: Boolean(options.upToDate) });
			}),
		);
}
