import { isAbsolute, join, resolve } from "node:path";
import process from "node:process";
import { isCloudCiBranch } from "../lib/check-config.js";
export const GUARD_START = "# lapdog:pre-push-guard:start";
export const GUARD_END = "# lapdog:pre-push-guard:end";
export const SHIM_SCRIPT = `#!/bin/sh
# Installed by lapdog-ci init. Delegates to the repo's local git-remote-lapdog.
set -eu
if [ -n "\${LAPDOG_REMOTE_HELPER:-}" ]; then
\texec "$LAPDOG_REMOTE_HELPER" "$@"
fi
root=$(git rev-parse --show-toplevel 2>/dev/null || pwd)
if [ -x "$root/node_modules/.bin/git-remote-lapdog" ]; then
\texec "$root/node_modules/.bin/git-remote-lapdog" "$@"
fi
echo "error: git-remote-lapdog not found in $root/node_modules/.bin; install lapdog in this repo" >&2
exit 1
`;
export const PRE_PUSH_GUARD = `${GUARD_START}
if [ "\${1:-}" = "origin" ] && [ -z "\${LAPDOG_ALLOW_ORIGIN_PUSH:-}" ] && git config --get remote.lapdog.url >/dev/null 2>&1; then
\t_lapdog_root=$(git rev-parse --show-toplevel 2>/dev/null || pwd)
\t_lapdog_bin="\${LAPDOG_BIN:-$_lapdog_root/node_modules/.bin/lapdog-ci}"
\tif [ ! -x "$_lapdog_bin" ]; then
\t\techo "error: lapdog-ci not found in $_lapdog_root/node_modules/.bin; install lapdog in this repo" >&2
\t\techo "To push to origin anyway: LAPDOG_ALLOW_ORIGIN_PUSH=1 git push origin ..." >&2
\t\texit 1
\tfi
\tif ! "$_lapdog_bin" _pre-push-guard; then
\t\techo "To push to origin anyway: LAPDOG_ALLOW_ORIGIN_PUSH=1 git push origin ..." >&2
\t\texit 1
\tfi
fi
${GUARD_END}`;
const ZERO_SHA = "0000000000000000000000000000000000000000";
export function parsePrePushBranches(stdin) {
    const branches = [];
    for (const line of stdin.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed)
            continue;
        const [, localSha, remoteRef] = trimmed.split(/\s+/);
        if (!localSha || localSha === ZERO_SHA)
            continue;
        if (remoteRef?.startsWith("refs/heads/")) {
            branches.push(remoteRef.slice("refs/heads/".length));
        }
    }
    return branches;
}
export async function runPrePushGuard(stdin, ports) {
    const branches = parsePrePushBranches(stdin);
    if (branches.length === 0)
        return 0;
    const root = await ports.git.repositoryRoot(ports.cwd);
    const { cloudCiBranches } = await ports.loadChecks(root);
    const defaultBranch = cloudCiBranches === undefined
        ? await ports.git.remoteDefaultBranch(root)
        : undefined;
    const blocked = branches.some((branch) => !isCloudCiBranch(branch, cloudCiBranches, defaultBranch));
    if (!blocked)
        return 0;
    ports.log("error: push with 'git push' (or 'git push lapdog') so lapdog Checks run.");
    return 1;
}
function expandHome(path, home) {
    if (path === "~")
        return home;
    return path.startsWith("~/") ? join(home, path.slice(2)) : path;
}
export function resolveHooksDir(root, commonDir, hooksPath, home) {
    if (hooksPath && hooksPath.trim().length > 0) {
        const expanded = expandHome(hooksPath.trim(), home);
        const resolved = isAbsolute(expanded) ? expanded : resolve(root, expanded);
        const trimmed = resolved.replace(/[\\/]+$/, "");
        // Husky v9 points core.hooksPath at .husky/_ and regenerates it on
        // install; placing the hook in .husky/ survives reinstalls and is run
        // by .husky/_/pre-push.
        if (/[\\/]\.husky[\\/]_$/.test(trimmed)) {
            return trimmed.slice(0, -2);
        }
        return trimmed;
    }
    const resolvedCommon = isAbsolute(commonDir)
        ? commonDir
        : resolve(root, commonDir);
    return join(resolvedCommon, "hooks");
}
export function mergePrePushHook(existing) {
    if (existing === undefined) {
        return {
            content: `#!/bin/sh\n${PRE_PUSH_GUARD}\n`,
            changed: true,
        };
    }
    const startIdx = existing.indexOf(GUARD_START);
    const endIdx = existing.indexOf(GUARD_END);
    if (startIdx !== -1 && endIdx !== -1 && endIdx >= startIdx) {
        const next = existing.slice(0, startIdx) +
            PRE_PUSH_GUARD +
            existing.slice(endIdx + GUARD_END.length);
        return { content: next, changed: next !== existing };
    }
    if (existing.startsWith("#!")) {
        const newline = existing.indexOf("\n");
        if (newline === -1) {
            return {
                content: `${existing}\n${PRE_PUSH_GUARD}\n`,
                changed: true,
            };
        }
        const shebang = existing.slice(0, newline + 1);
        const rest = existing.slice(newline + 1);
        return {
            content: `${shebang}${PRE_PUSH_GUARD}\n${rest}`,
            changed: true,
        };
    }
    return {
        content: `#!/bin/sh\n${PRE_PUSH_GUARD}\n\n${existing}`,
        changed: true,
    };
}
function readIfExists(path, ports) {
    return ports.files.readFile(path, "utf8").catch((error) => {
        if (error.code === "ENOENT")
            return undefined;
        throw error;
    });
}
export async function installPushGate(root, ports) {
    await ports.git.setLocalConfig("remote.lapdog.url", "lapdog::origin", root);
    await ports.git.setLocalConfig("remote.lapdog.skipFetchAll", "true", root);
    await ports.git.setLocalConfig("remote.pushDefault", "lapdog", root);
    ports.print("configured git push gate (pushDefault = lapdog)");
    const shimDir = process.env.LAPDOG_SHIM_DIR || join(ports.platform.homedir(), ".local/bin");
    const shimPath = join(shimDir, "git-remote-lapdog");
    const existingShim = await readIfExists(shimPath, ports);
    if (existingShim !== SHIM_SCRIPT) {
        await ports.files.writeExecutable(shimPath, SHIM_SCRIPT);
        const found = await ports.onPath("git-remote-lapdog");
        const hint = found ? "" : ` (add ${shimDir} to PATH so git can find it)`;
        ports.print(`installed ${shimPath}${hint}`);
    }
    const [hooksPath, commonDir] = await Promise.all([
        ports.git.getConfig("core.hooksPath", root),
        ports.git.commonDir(root),
    ]);
    const hooksDir = resolveHooksDir(root, commonDir, hooksPath, ports.platform.homedir());
    const hookPath = join(hooksDir, "pre-push");
    const existingHook = await readIfExists(hookPath, ports);
    const merged = mergePrePushHook(existingHook);
    if (merged.changed) {
        await ports.files.writeExecutable(hookPath, merged.content);
        ports.print(`installed pre-push guard at ${hookPath}`);
    }
}
