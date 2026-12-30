import { ORPCError } from "@orpc/client";
import { createCloudClient } from "../cloud/client.js";
import {
	describeError,
	isUnauthenticatedError,
} from "../cloud/upload-transport.js";
import type { FetchLike } from "./auth-client.js";
import { resolveApiUrl, resolveToken } from "./auth-store.js";

export const SIGN_IN_TIMEOUT_MS = 5_000;

export type SignInCommand = "checks" | "run" | "screens";

export interface RequireSignInDeps {
	apiUrl?: string;
	resolveToken?: (
		apiUrl: string,
	) => Promise<{ token: string; source: "env" | "store" } | null>;
	fetchImpl?: FetchLike;
	timeoutMs?: number;
}

export interface RequireSignInOptions {
	command: SignInCommand;
	cloudRequired: boolean;
	noCloud?: boolean;
	repo?: string;
	commit: string;
	log: (message: string) => void;
	deps?: RequireSignInDeps;
}

export function formatSignInRequiredError(command: SignInCommand): string {
	const bypass =
		command === "checks"
			? "git push -o no-cloud (or lapdog-ci checks --no-cloud)"
			: `lapdog-ci ${command} --no-cloud`;
	return [
		"error: lapdog.yml sets cloud: true, and you are not signed in to Lapdog Cloud",
		"  sign in:             lapdog-ci auth login",
		`  run without account: ${bypass}`,
	].join("\n");
}

export async function requireSignIn(
	options: RequireSignInOptions,
): Promise<void> {
	if (!options.cloudRequired || options.noCloud) return;

	const apiUrl = options.deps?.apiUrl ?? resolveApiUrl();
	const tokenResolver = options.deps?.resolveToken ?? resolveToken;
	const auth = await tokenResolver(apiUrl);
	if (!auth) {
		throw new Error(formatSignInRequiredError(options.command));
	}

	const client = createCloudClient({
		apiUrl,
		token: auth.token,
		fetchImpl: options.deps?.fetchImpl ?? fetch,
		timeoutMs: options.deps?.timeoutMs ?? SIGN_IN_TIMEOUT_MS,
	});

	try {
		await client.commits.get({
			repo: options.repo ?? "lapdog/check",
			commit: options.commit,
		});
	} catch (error) {
		if (isUnauthenticatedError(error)) {
			throw new Error(formatSignInRequiredError(options.command));
		}
		if (error instanceof ORPCError && error.status < 500) {
			return;
		}
		options.log(
			`warning: could not verify Lapdog Cloud sign-in (${describeError(error)}); continuing`,
		);
	}
}
