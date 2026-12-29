import { stat } from "node:fs/promises";
import { basename } from "node:path";
import type { GitHubRepo } from "../../core/ports.js";
import { DEFAULT_STATUS_URL } from "../../core/status.js";
import { command, commandStderr } from "./process.js";

export async function checkAuth(): Promise<void> {
	await command(["gh", "auth", "token"]);
}

export async function checkCommit(repo: string, sha: string): Promise<void> {
	await command(["gh", "api", `repos/${repo}/commits/${sha}`]);
}

export async function createCommitStatus(
	repo: string,
	sha: string,
	{
		state,
		context,
		description,
		targetUrl,
	}: {
		state: string;
		context: string;
		description: string;
		targetUrl?: string;
	},
	timeout: number,
): Promise<void> {
	await command(
		[
			"gh",
			"api",
			`repos/${repo}/statuses/${sha}`,
			"-f",
			`state=${state}`,
			"-f",
			`context=${context}`,
			"-f",
			`description=${description}`,
			"-f",
			`target_url=${targetUrl ?? DEFAULT_STATUS_URL}`,
		],
		process.cwd(),
		timeout,
	);
}

async function gh(args: string[]) {
	const { stdout } = await command(["gh", ...args], process.cwd(), 10_000);
	return stdout.trim();
}

/** The newest state of each status context on `sha`. */
export async function readStatuses(
	repo: string,
	sha: string,
): Promise<Map<string, string>> {
	const out = await gh([
		"api",
		`repos/${repo}/commits/${sha}/statuses?per_page=100`,
		"--paginate",
		"--jq",
		".[] | {context, state}",
	]);
	const states = new Map<string, string>();
	// GitHub lists the newest status first.
	for (const line of out.split("\n").filter(Boolean)) {
		const { context, state } = JSON.parse(line);
		if (!states.has(context)) states.set(context, state);
	}
	return states;
}

export type PullRequest = { number: number; base: string };

/** The open PR whose head is `branch`, if any. */
export async function findPullRequest(
	repo: GitHubRepo,
	branch: string,
): Promise<number | undefined> {
	const out = await gh([
		"api",
		`repos/${repo.owner}/${repo.name}/pulls?head=${repo.owner}:${branch}&state=open`,
		"--jq",
		".[0].number // empty",
	]);
	return out ? Number(out) : undefined;
}

function parsePullRequest(data: unknown, context: string): PullRequest {
	const pr = data as { number?: unknown; base?: { ref?: unknown } } | null;
	if (
		typeof pr?.number === "number" &&
		Number.isSafeInteger(pr.number) &&
		pr.number >= 1 &&
		typeof pr?.base?.ref === "string" &&
		pr.base.ref
	)
		return { number: pr.number, base: pr.base.ref };
	throw new Error(`unexpected GitHub response for ${context}`);
}

/** Open PRs whose head is `branch`, with their base branches. */
export async function findOpenPullRequests(
	repo: GitHubRepo,
	branch: string,
): Promise<PullRequest[]> {
	const prs: unknown = JSON.parse(
		await gh([
			"api",
			`repos/${repo.owner}/${repo.name}/pulls?head=${repo.owner}:${branch}&state=open`,
		]),
	);
	if (!Array.isArray(prs))
		throw new Error("unexpected GitHub response when listing pull requests");
	return prs.map((pr) => parsePullRequest(pr, "open pull requests"));
}

/** Reads a single PR's number and base branch. */
export async function readPullRequest(
	repo: GitHubRepo,
	pr: number,
): Promise<PullRequest> {
	const out = await gh(["api", `repos/${repo.owner}/${repo.name}/pulls/${pr}`]);
	return parsePullRequest(JSON.parse(out), `PR #${pr}`);
}

export async function uploadPngAttachments(
	repo: GitHubRepo,
	files: string[],
): Promise<Map<string, string>> {
	const urls = new Map<string, string>();
	if (files.length === 0) return urls;

	for (const file of files) {
		if ((await stat(file)).size > 10 * 1024 * 1024)
			throw new Error(`Image exceeds GitHub's 10 MB attachment limit: ${file}`);
	}

	const repositoryId = await gh([
		"api",
		`repos/${repo.owner}/${repo.name}`,
		"--jq",
		".id",
	]);
	if (!/^[1-9]\d*$/.test(repositoryId))
		throw new Error(
			`Could not determine GitHub repository ID for ${repo.owner}/${repo.name}`,
		);

	for (const file of files) {
		const name = basename(file);
		const query = new URLSearchParams({
			name,
			content_type: "image/png",
			repository_id: repositoryId,
		});
		// Use the same upload endpoint as gh --attach so we can update the
		// report by its comment ID after every upload has succeeded.
		const { stdout } = await command([
			"gh",
			"api",
			`https://uploads.github.com/user-attachments/assets?${query}`,
			"--method",
			"POST",
			"--header",
			"Content-Type: application/octet-stream",
			"--header",
			"Accept: application/vnd.github+json",
			"--input",
			file,
			"--jq",
			".url",
		]).catch((error: unknown) => {
			throw new Error(
				`Could not upload ${name} to GitHub: ${commandStderr(error).trim()}`,
			);
		});
		const url = stdout.trim();
		if (!/^https:\/\/github\.com\/user-attachments\/assets\/[\w-]+$/.test(url))
			throw new Error(`GitHub returned an invalid attachment URL for ${name}`);
		urls.set(file, url);
	}
	return urls;
}

async function listMarkerCommentIds(
	repo: GitHubRepo,
	pr: number,
	marker: string,
): Promise<string[]> {
	const base = `repos/${repo.owner}/${repo.name}`;
	const ids = await gh([
		"api",
		"--paginate",
		`${base}/issues/${pr}/comments`,
		"--jq",
		`.[] | select(.body | contains(${JSON.stringify(marker)})) | .id`,
	]);
	return ids.split("\n").filter(Boolean);
}

/** Edits the PR comment that carries the marker, or creates it. */
export async function upsertComment(
	repo: GitHubRepo,
	pr: number,
	body: string,
	marker: string,
): Promise<string> {
	const base = `repos/${repo.owner}/${repo.name}`;
	const existing = (await listMarkerCommentIds(repo, pr, marker))[0];
	if (existing) {
		return gh([
			"api",
			"-X",
			"PATCH",
			`${base}/issues/comments/${existing}`,
			"-f",
			`body=${body}`,
			"--jq",
			".html_url",
		]);
	}
	const createdUrl = await gh([
		"api",
		"-X",
		"POST",
		`${base}/issues/${pr}/comments`,
		"-f",
		`body=${body}`,
		"--jq",
		".html_url",
	]);
	// If checks and screens raced and both created a comment, keep the oldest
	// and delete the newer duplicate(s).
	const after = (await listMarkerCommentIds(repo, pr, marker)).sort(
		(a, b) => Number(a) - Number(b),
	);
	if (after.length > 1) {
		const [keeper, ...duplicates] = after;
		for (const dup of duplicates) {
			try {
				await gh(["api", "-X", "DELETE", `${base}/issues/comments/${dup}`]);
			} catch {
				/* another concurrent process may have deleted it */
			}
		}
		return gh([
			"api",
			"-X",
			"PATCH",
			`${base}/issues/comments/${keeper}`,
			"-f",
			`body=${body}`,
			"--jq",
			".html_url",
		]);
	}
	return createdUrl;
}

export async function listRulesets(
	repo: string,
): Promise<{ id: number; name: string }[]> {
	return JSON.parse(
		await gh([
			"api",
			`repos/${repo}/rulesets?includes_parents=false&targets=branch`,
		]),
	);
}

export async function readRuleset(repo: string, id: number): Promise<unknown> {
	return JSON.parse(await gh(["api", `repos/${repo}/rulesets/${id}`]));
}

/** Creates the ruleset, or replaces the one with `id`, from a JSON file. */
export async function saveRuleset(
	repo: string,
	file: string,
	id?: number,
): Promise<void> {
	const path = `repos/${repo}/rulesets${id === undefined ? "" : `/${id}`}`;
	await gh([
		"api",
		"-X",
		id === undefined ? "POST" : "PUT",
		path,
		"--input",
		file,
	]);
}

export type RepoAccess = {
	visibility: "public" | "private";
	canWrite: boolean;
};

export async function repoAccess(repo: string): Promise<RepoAccess | null> {
	try {
		const { stdout } = await command(
			[
				"gh",
				"api",
				`repos/${repo}`,
				"--jq",
				'{visibility: (if .private then "private" else "public" end), canWrite: ((.permissions.push // false) or (.permissions.admin // false) or (.permissions.maintain // false))}',
			],
			process.cwd(),
			5000,
		);
		const parsed = JSON.parse(stdout.trim()) as Partial<RepoAccess>;
		if (
			(parsed.visibility === "public" || parsed.visibility === "private") &&
			typeof parsed.canWrite === "boolean"
		) {
			return { visibility: parsed.visibility, canWrite: parsed.canWrite };
		}
		return null;
	} catch {
		return null;
	}
}
