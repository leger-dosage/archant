import type { ErrorCode } from "../../lib/errors.ts";
import type { ContentfulStatusCode } from "hono/utils/http-status";

import { HTTPException } from "hono/http-exception";

import { AppError } from "../../lib/errors.ts";

/** `message` is left out by the controllers of Sure that write a sentence in `error`. */
export type PublicErrorBody = { error: string; message?: string; errors?: string[] };

/** A failure of `/api/v1` in Sure's shape, which its `render_json` answers. */
export class PublicApiError extends Error {
	readonly status: ContentfulStatusCode;
	readonly body: PublicErrorBody;

	constructor(status: ContentfulStatusCode, error: string, message?: string, errors?: string[]) {
		super(message ?? error);
		this.name = "PublicApiError";
		this.status = status;
		this.body = {
			error,
			...(message === undefined ? {} : { message }),
			...(errors === undefined ? {} : { errors }),
		};
	}
}

/** Sure's `render_validation_error`. */
export const invalid = (message: string, errors: string[] = [message]) =>
	new PublicApiError(422, "validation_failed", message, errors);

/** A refused write's problems, by the path and code a service names them with. */
export type Refusals = { message: string; fields: Record<string, string> };

/** Rails' ends of sentence for the codes of `schemas/`, after the field's name. */
const PROBLEMS: Record<string, string> = {
	required: "can't be blank",
	too_small: "can't be blank",
	too_big: "is too long",
	invalid_format: "must be a date in YYYY-MM-DD format",
	invalid_amount: "is not a valid amount in the account's currency",
	date_too_early: "is too early",
	date_too_late: "is more than a year ahead",
	snapshot_exists: "has already been taken",
	name_taken: "has already been taken",
	invalid_parent: "can't have more than 2 levels of subcategories",
	opening_date: "of the opening balance cannot change",
	bank_balance: "cannot be changed",
};

/** Sure's `errors.full_messages` of a refused value, `null` for any other failure. */
function problemsOf(error: unknown, fields: Refusals["fields"]): string[] | null {
	return error instanceof AppError && error.code === "VALIDATION_ERROR"
		? (error.fields ?? []).map(
				({ path, code }) => `${fields[path] ?? path} ${PROBLEMS[code] ?? "is invalid"}`,
			)
		: null;
}

/**
 * Runs `write`, answering a refused value as Sure's `errors.full_messages`:
 * `fields` names each path as the caller sent it.
 */
export async function savedOr<Saved>(
	{ message, fields }: Refusals,
	write: () => Promise<Saved>,
): Promise<Saved> {
	return savedOrAs(fields, (problems) => invalid(message, problems), write);
}

/** `savedOr` for the controllers whose refusal has a shape of its own. */
export async function savedOrAs<Saved>(
	fields: Refusals["fields"],
	refusal: (problems: string[]) => PublicApiError,
	write: () => Promise<Saved>,
): Promise<Saved> {
	try {
		return await write();
	} catch (error) {
		const problems = problemsOf(error, fields);

		throw problems === null ? error : refusal(problems);
	}
}

/** `read`, answering what the caller cannot see as `unknown`, and what it may not do as `denied`. */
export async function reachedOr<Found>(
	unknown: PublicApiError,
	read: () => Promise<Found>,
	denied?: PublicApiError,
): Promise<Found> {
	try {
		return await read();
	} catch (error) {
		if (error instanceof AppError && error.code === "NOT_FOUND") {
			throw unknown;
		}

		throw denied !== undefined && error instanceof AppError && error.code === "FORBIDDEN"
			? denied
			: error;
	}
}

export const forbidden = (message: string) => new PublicApiError(403, "forbidden", message);

/** A refusal Sure words without `errors`. */
export const refused = (message: string) => new PublicApiError(422, "validation_failed", message);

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
