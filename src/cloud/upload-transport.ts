import { ORPCError } from "@orpc/client";
import { MAX_LOG_BYTES } from "../core/records.js";
import { CloudStoreError } from "../core/store.js";
import type { FetchLike } from "../lib/auth-client.js";
import {
	hasWarnedPublicUpload,
	markWarnedPublicUpload,
	resolveApiUrl,
	resolveToken,
} from "../lib/auth-store.js";
import { type RepoAccess, repoAccess } from "../lib/clis/gh.js";
import { type CloudClient, createCloudClient } from "./client.js";

export const API_TIMEOUT_MS = 30_000;
export const PUT_TIMEOUT_MS = 60_000;
export const UPLOAD_HELP_URL = "https://lapdog.globalunderdog.com";

export interface UploadDeps {
	apiUrl?: string;
	resolveToken?: (
		apiUrl: string,
	) => Promise<{ token: string; source: "env" | "store" } | null>;
	repoAccess?: (repo: string) => Promise<RepoAccess | null>;
	hasWarnedPublicUpload?: () => Promise<boolean>;
	markWarnedPublicUpload?: () => Promise<void>;
	fetchImpl?: FetchLike;
	stdout?: (line: string) => void;
	stderr?: (line: string) => void;
	apiTimeoutMs?: number;
	putTimeoutMs?: number;
	maxLogBytes?: number;
}

export interface UploadContext {
	apiUrl: string;
	client: CloudClient;
	fetchImpl: FetchLike;
	stdout: (line: string) => void;
	stderr: (line: string) => void;
	putTimeoutMs: number;
	maxLogBytes: number;
	warnIfPublic: (repo: string) => Promise<void>;
}

const encoder = new TextEncoder();

function formatTrimHeader(omittedBytes: number, localLogPath: string): string {
	return `lapdog: first ${omittedBytes} bytes not uploaded; full log in ${localLogPath}\n`;
}

export function prepareLogForUpload(
	content: string,
	localLogPath: string,
	maxBytes: number = MAX_LOG_BYTES,
): Uint8Array {
	const bytes = encoder.encode(content);
	if (bytes.byteLength <= maxBytes) {
		return bytes;
	}

	// Fixed-point calculation so the header's byte count matches the exact
	// number of omitted leading bytes and total size stays within maxBytes.
	let omitted = bytes.byteLength;
	for (let i = 0; i < 4; i++) {
		const headerBytes = encoder.encode(formatTrimHeader(omitted, localLogPath));
		const budget = Math.max(0, maxBytes - headerBytes.byteLength);
		const nextOmitted = Math.max(0, bytes.byteLength - budget);
		if (nextOmitted === omitted) {
			const combined = new Uint8Array(
				headerBytes.byteLength + (bytes.byteLength - omitted),
			);
			combined.set(headerBytes, 0);
			combined.set(bytes.subarray(omitted), headerBytes.byteLength);
			return combined;
		}
		omitted = nextOmitted;
	}

	const headerBytes = encoder.encode(formatTrimHeader(omitted, localLogPath));
	const keepBytes = Math.max(0, maxBytes - headerBytes.byteLength);
	const start = bytes.byteLength - keepBytes;
	const combined = new Uint8Array(headerBytes.byteLength + keepBytes);
	combined.set(headerBytes, 0);
	combined.set(bytes.subarray(start), headerBytes.byteLength);
	return combined;
}

export function isUnauthenticatedError(error: unknown): boolean {
	if (error instanceof ORPCError) {
		return error.code === "UNAUTHENTICATED" || error.status === 401;
	}
	return false;
}

export function isMissingAppError(error: unknown): boolean {
	return error instanceof ORPCError && error.status === 412;
}

export function describeError(error: unknown): string {
	if (error instanceof ORPCError) {
		return error.message || error.code;
	}
	if (error instanceof Error) {
		return error.message;
	}
	return String(error);
}

export async function putBlob(
	uploadUrl: string,
	body: Uint8Array,
	fetchImpl: FetchLike,
	timeoutMs: number,
	contentType = "text/plain",
): Promise<boolean> {
	try {
		const response = await fetchImpl(uploadUrl, {
			method: "PUT",
			headers: {
				"Content-Type": contentType,
			},
			body: Buffer.from(body),
			signal: AbortSignal.timeout(timeoutMs),
		});
		if (response.ok) {
			return true;
		}
		if (response.status === 400) {
			const text = await response.text().catch(() => "");
			if (text.toLowerCase().includes("already exists")) {
				return true;
			}
		}
		return false;
	} catch {
		return false;
	}
}

export function formatNotUploadedMessage(
	repo: string,
	access: RepoAccess | null,
	installUrl: string = resolveApiUrl(),
): string {
	if (!access) {
		return `not uploaded: see ${UPLOAD_HELP_URL}`;
	}
	if (access.canWrite) {
		return `not uploaded: an admin of ${repo} needs to install the lapdog GitHub App: ${installUrl}. To send these results now, run lapdog-ci share`;
	}
	if (access.visibility === "public") {
		return `not uploaded: you can't push to ${repo}. To upload from your own fork, run gh repo fork --remote. To send these results now, run lapdog-ci share`;
	}
	return `not uploaded: you need write access to ${repo}. To send these results now, run lapdog-ci share`;
}

export const SIGNED_OUT_NOTICE =
	"saved on this machine. To send these results to someone, run lapdog-ci share";

export async function resolveUploadContext(
	_repo: string,
	deps: UploadDeps = {},
): Promise<UploadContext> {
	const apiUrl = deps.apiUrl ?? resolveApiUrl();
	const tokenResolver = deps.resolveToken ?? resolveToken;
	const auth = await tokenResolver(apiUrl);
	if (!auth) {
		throw new CloudStoreError(
			"not_authenticated",
			"not authenticated with lapdog cloud",
		);
	}

	const fetchImpl = deps.fetchImpl ?? fetch;
	const stdout = deps.stdout ?? console.log;
	const stderr = deps.stderr ?? console.error;
	const apiTimeoutMs = deps.apiTimeoutMs ?? API_TIMEOUT_MS;
	const putTimeoutMs = deps.putTimeoutMs ?? PUT_TIMEOUT_MS;
	const maxLogBytes = deps.maxLogBytes ?? MAX_LOG_BYTES;
	const checkAccess = deps.repoAccess ?? repoAccess;
	const hasWarned = deps.hasWarnedPublicUpload ?? hasWarnedPublicUpload;
	const markWarned = deps.markWarnedPublicUpload ?? markWarnedPublicUpload;

	const client = createCloudClient({
		apiUrl,
		token: auth.token,
		fetchImpl,
		timeoutMs: apiTimeoutMs,
	});

	return {
		apiUrl,
		client,
		fetchImpl,
		stdout,
		stderr,
		putTimeoutMs,
		maxLogBytes,
		warnIfPublic: async (repoName: string) => {
			if (await hasWarned()) return;
			const access = await checkAccess(repoName);
			if (access?.visibility === "public") {
				stderr(
					`warning: ${repoName} is public — uploaded logs are visible to everyone and are not masked for secrets`,
				);
				await markWarned();
			}
		},
	};
}

export function classifyCloudError(
	error: unknown,
	localLocation?: string,
): CloudStoreError {
	if (error instanceof CloudStoreError) {
		return error;
	}
	if (isMissingAppError(error)) {
		return new CloudStoreError(
			"missing_app",
			"Upload requires the lapdog GitHub App and write access to the repository",
			{ localLocation },
		);
	}
	if (isUnauthenticatedError(error)) {
		return new CloudStoreError(
			"unauthenticated",
			"lapdog-ci login expired; run lapdog-ci auth login",
			{ localLocation },
		);
	}
	return new CloudStoreError("upload_failed", describeError(error), {
		localLocation,
	});
}
