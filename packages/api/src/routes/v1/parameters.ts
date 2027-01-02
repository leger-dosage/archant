import type { Context } from "hono";

import { z } from "zod";

import { badRequest, invalid } from "./errors.ts";

const DEFAULT_PER_PAGE = 25;
const MAX_PER_PAGE = 100;

/** Ruby's `to_i`: the leading integer of a text, zero without one. */
const leadingInteger = (text: string | undefined) => {
	const read = Number.parseInt(text ?? "", 10);

	return Number.isSafeInteger(read) ? read : 0;
};

export type PageRequest = { page: number; perPage: number };

/** Sure's `safe_page_param` and `safe_per_page_param`: an unreadable value is the default. */
export function pageRequest(c: Context): PageRequest {
	const page = leadingInteger(c.req.query("page"));
	const perPage = leadingInteger(c.req.query("per_page"));

	return {
		page: Math.max(page, 1),
		perPage: perPage < 1 ? DEFAULT_PER_PAGE : Math.min(perPage, MAX_PER_PAGE),
	};
}

/**
 * `pagination` of a list of `total`, past the end answering the last page as
 * Sure's Pagy does: a script that deletes while it pages never gets an error.
 */
export function paginationOf({ page, perPage }: PageRequest, total: number) {
	const pages = Math.max(Math.ceil(total / perPage), 1);

	return {
		page: Math.min(page, pages),
		per_page: perPage,
		total_count: total,
		total_pages: pages,
	};
}

const BOOLEANS = new Map([
	["true", true],
	["1", true],
	["false", false],
	["0", false],
]);

/**
 * A query parameter as Rails reads it: `null` for a bare `?key`, a list for
 * `?key[]=a`, the last of several. Hono's `query` reads the first as an empty
 * text and misses the second, so a filter sent that way would be ignored.
 */
export function queryValue(c: Context, key: string): string | string[] | null | undefined {
	let value: string | string[] | null | undefined;

	for (const part of new URL(c.req.url).search.slice(1).split("&")) {
		for (const [name, text] of new URLSearchParams(part)) {
			if (name === key) {
				value = part.includes("=") ? text : null;
			} else if (name.startsWith(`${key}[`)) {
				value = [...(Array.isArray(value) ? value : []), text];
			}
		}
	}

	return value;
}

/** Sure's `boolean_filter_param`: strict, since a misread filter would answer the wrong rows. */
export function readBoolean(key: string, value: unknown): boolean | undefined {
	if (value === undefined || value === null) {
		return undefined;
	}

	const read =
		typeof value === "string" || typeof value === "number" || typeof value === "boolean"
			? BOOLEANS.get(String(value).trim().toLowerCase())
			: undefined;

	if (read === undefined) {
		throw invalid(`${key} must be true or false`);
	}

	return read;
}

const record = z.record(z.string(), z.unknown());

const FORM_TYPES = /^(?:application\/x-www-form-urlencoded|multipart\/form-data)\b/iu;

/** `account[name]=x` and `transaction[tag_ids][]=x`, as Rails nests a form's fields. */
const FORM_FIELD = /^(?<resource>[^[\]]+)\[(?<field>[^[\]]+)\](?<list>\[\])?$/u;

async function formObject(c: Context, key: string): Promise<Record<string, unknown>> {
	const fields: Record<string, unknown> = {};

	for (const [name, value] of Object.entries(await c.req.parseBody({ all: true }))) {
		const { resource, field, list } = FORM_FIELD.exec(name)?.groups ?? {};

		if (resource === key && field !== undefined) {
			const values = [value].flat();
			fields[field] = list === undefined ? values.at(-1) : values;
		}
	}

	return fields;
}

/** A JSON body's resource, or the body itself without its key, as Rails' `wrap_parameters`. */
async function jsonObject(c: Context, key: string): Promise<unknown> {
	// Text that is not JSON throws, and reads as no object.
	const body = record.safeParse(await c.req.json<unknown>().catch(() => null));

	return body.success && key in body.data ? body.data[key] : body.data;
}

/**
 * The `fields` a write sends for its resource, in JSON or as a form. Rails'
 * `params.expect`: other keys are dropped, and none left is a bad request.
 */
export async function requiredObject(
	c: Context,
	key: string,
	fields: readonly string[],
): Promise<Record<string, unknown>> {
	const form = FORM_TYPES.test(c.req.header("content-type") ?? "");
	const given = record.safeParse(form ? await formObject(c, key) : await jsonObject(c, key));
	const kept = Object.entries(given.data ?? {}).filter(([field]) => fields.includes(field));

	if (kept.length === 0) {
		throw badRequest();
	}

	return Object.fromEntries(kept);
}

/** A single value as text, `null` for a JSON null; a list or an object is refused, as Sure does. */
export function readText(key: string, value: unknown): string | null | undefined {
	if (value === undefined || value === null) {
		return value;
	}

	if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
		return String(value);
	}

	throw invalid(`${key} must be a single value, not a list or an object`);
}
