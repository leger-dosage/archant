import type { ErrorCode } from "../../lib/errors.ts";
import type { ContentfulStatusCode } from "hono/utils/http-status";

import { HTTPException } from "hono/http-exception";

import { AppError } from "../../lib/errors.ts";

export type PublicErrorBody = { error: string; message: string; errors?: string[] };

/** A failure of `/api/v1` in Sure's shape, which its `render_json` answers. */
export class PublicApiError extends Error {
	readonly status: ContentfulStatusCode;
	readonly body: PublicErrorBody;

	constructor(status: ContentfulStatusCode, error: string, message: string, errors?: string[]) {
		super(message);
		this.name = "PublicApiError";
		this.status = status;
		this.body = { error, message, ...(errors === undefined ? {} : { errors }) };
	}
}

/** Sure's `render_validation_error`. */
export const invalid = (message: string, errors: string[] = [message]) =>
	new PublicApiError(422, "validation_failed", message, errors);

export const notFound = (resource: string) =>
	new PublicApiError(404, "not_found", `${resource} not found`);

/** Sure's `handle_bad_request`: a body that is not JSON, or lacks its resource's key. */
export const badRequest = () =>
	new PublicApiError(400, "bad_request", "Required parameters are missing or invalid");

/** The service errors Sure names otherwise; any other answers its own code in lower case. */
const SURE_ERRORS: Partial<Record<ErrorCode, { status: ContentfulStatusCode; error: string }>> = {
	FORBIDDEN: { status: 403, error: "forbidden" },
	ORIGIN_MISMATCH: { status: 403, error: "forbidden" },
	NOT_FOUND: { status: 404, error: "not_found" },
	VALIDATION_ERROR: { status: 422, error: "validation_failed" },
};

/** What `/api/v1` answers for `error`, `null` for a failure nobody expected. */
export function publicErrorOf(error: unknown): PublicApiError | null {
	if (error instanceof PublicApiError) {
		return error;
	}

	// Hono raises it for a body that is not JSON.
	if (error instanceof HTTPException && error.status === 400) {
		return badRequest();
	}

	if (!(error instanceof AppError) || error.code === "INTERNAL_ERROR") {
		return null;
	}

	const known = SURE_ERRORS[error.code];

	return new PublicApiError(
		known?.status ?? error.status,
		known?.error ?? error.code.toLowerCase(),
		error.message,
		error.fields?.map(({ path, code }) => `${path}: ${code}`),
	);
}
