import process from "node:process";
import { Command, CommanderError } from "commander";
import packageJson from "../package.json" with { type: "json" };
import { configureAuth } from "./auth/command.js";
import { configureChecks } from "./checks/command.js";
import { configureInit } from "./init/command.js";
import { invoke } from "./lib/invoke.js";
import { configureRequire } from "./require/command.js";
import { configureRun } from "./run/command.js";
import { configureScreens } from "./screens/command.js";
import { configureShare } from "./share/command.js";
import { configureSummary } from "./summary/command.js";
export async function main() {
    const { version } = packageJson;
    const program = new Command("lapdog-ci")
        .usage("<command> [options]")
        .version(version)
        .enablePositionalOptions()
        .exitOverride();
    configureInit(program.command("init"));
    configureRun(program.command("run"));
    configureAuth(program.command("auth"));
    configureChecks(program.command("checks"), version);
    configureScreens(program.command("screens"));
    configureRequire(program.command("require"));
    configureShare(program.command("share"));
    configureSummary(program.command("summary"));
    program.command("_pre-push-guard", { hidden: true }).action(() => invoke(async (ports) => {
        const { runPrePushGuard } = await import("./init/push-gate.js");
        let stdin = "";
        for await (const chunk of process.stdin) {
            stdin += chunk.toString();
        }
        return runPrePushGuard(stdin, ports);
    }));
    try {
        await program.parseAsync();
    }
    catch (error) {
        if (!(error instanceof CommanderError))
            throw error;
        process.exitCode = error.exitCode === 0 ? 0 : 2;
    }
}
