import type { PageRequest, PageWithin } from "../../domain/pages.ts";
import type { DecimalAmount } from "../../domain/transaction-filter.ts";
import type { Context } from "hono";

import { z } from "zod";

import { sureDecimalText } from "../../domain/sure-money.ts";
import { badRequest, invalid } from "./errors.ts";

const DEFAULT_PER_PAGE = 25;
const MAX_PER_PAGE = 100;

/** Ruby's `to_i`: the leading integer of a text, zero without one. */
const leadingInteger = (text: string | undefined) => {
	const read = Number.parseInt(text ?? "", 10);

	return Number.isSafeInteger(read) ? read : 0;
};

/** Sure's `safe_page_param` and `safe_per_page_param`: an unreadable value is the default. */
export function pageRequest(c: Context): PageRequest {
	const page = leadingInteger(c.req.query("page"));
	const perPage = leadingInteger(c.req.query("per_page"));

	return {
		page: Math.max(page, 1),
		perPage: perPage < 1 ? DEFAULT_PER_PAGE : Math.min(perPage, MAX_PER_PAGE),
	};
}

/** Sure's `pagination` of the page answered. */
export const paginationOf = ({ page, perPage, total, pages }: PageWithin) => ({
	page,
	per_page: perPage,
	total_count: total,
	total_pages: pages,
});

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

/**
 * Sure's `read_filter`: a bare `?key` is absent, any other value must be read,
 * an empty one too, so a misspelt filter never answers the wrong rows.
 */
function readFilter<Value>(
	c: Context,
	key: string,
	message: string,
	read: (text: string) => Value | null,
): Value | undefined {
	const value = queryValue(c, key);

	if (value === undefined || value === null) {
		return undefined;
	}

	const found = typeof value === "string" ? read(value.trim()) : null;

	if (found === null) {
		throw invalid(`${key} ${message}`);
	}

	return found;
}

/** An id as it is stored: Postgres, behind Sure, matches a UUID in any case. */
export function canonicalId(text: string): string | null {
	const parsed = z.guid().safeParse(text.trim());

	return parsed.success ? parsed.data.toLowerCase() : null;
}

/** The path's id; one that is no UUID names nothing, and is read as it is. */
export const pathId = (c: Context, name = "id"): string => {
	const id = c.req.param(name) ?? "";

	return canonicalId(id) ?? id;
};

export const idFilter = (c: Context, key: string) =>
	readFilter(c, key, "must be a valid UUID", canonicalId);

/** `key[]=a&key[]=b`, or a single `key=a`. */
export function idListFilter(c: Context, key: string): string[] | undefined {
	const value = queryValue(c, key);

	if (value === undefined || value === null) {
		return undefined;
	}

	return [value].flat().map((text) => {
		const id = canonicalId(text);

		if (id === null) {
			throw invalid(`${key} must be a list of valid UUIDs`);
		}

		return id;
	});
}

export const dateFilter = (c: Context, key: string) =>
	readFilter(
		c,
		key,
		"must be a date in YYYY-MM-DD format",
		(text) => z.iso.date().safeParse(text).data ?? null,
	);

/** Sure's `DECIMAL_FILTER_MAX_DIGITS`. */
const MAX_DIGITS = 20;

/** Read exactly, never through a float. */
export const decimalFilter = (c: Context, key: string) =>
	readFilter(
		c,
		key,
		`must be a number of at most ${MAX_DIGITS} digits`,
		(text): DecimalAmount | null => {
			const decimal = sureDecimalText(text);

			if (decimal === null) {
				return null;
			}

			const [whole = "", fraction = ""] = decimal.split(".");
			const digits = `${whole}${fraction}`;

			return digits.replace(/^-?0*/u, "").length > MAX_DIGITS
				? null
				: { units: BigInt(digits), scale: fraction.length };
		},
	);

export const textFilter = (c: Context, key: string) =>
	readFilter(c, key, "must be a string", (text) => text) || undefined;

export const choiceFilter = <Choice extends string>(
	c: Context,
	key: string,
	choices: readonly Choice[],
) =>
	readFilter(
		c,
		key,
		`must be one of: ${choices.join(", ")}`,
		(text) => choices.find((choice) => choice === text.toLowerCase()) ?? null,
	);

const record = z.record(z.string(), z.unknown());

const FORM_TYPES = /^(?:application\/x-www-form-urlencoded|multipart\/form-data)\b/iu;

/** `account[name]=x` and `transaction[tag_ids][]=x`, as Rails nests a form's fields. */
const FORM_FIELD = /^(?<resource>[^[\]]+)\[(?<field>[^[\]]+)\](?<list>\[\])?$/u;

/** The form's fields by name; a body that is no form is a bad request. */
async function formFields(c: Context) {
	try {
		return Object.entries(await c.req.parseBody({ all: true }));
	} catch {
		throw badRequest();
	}
}

async function formBody(c: Context): Promise<Record<string, unknown>> {
	const body = new Map<string, unknown>();
	// Filled in place: copying a resource for each of its fields would hold the
	// server for seconds on a body of a few thousand.
	const resources = new Map<string, Map<string, unknown>>();

	for (const [name, value] of await formFields(c)) {
		const { resource, field, list } = FORM_FIELD.exec(name)?.groups ?? {};
		const values = [value].flat();

		if (resource === undefined || field === undefined) {
			body.set(name, values.at(-1));
		} else {
			const fields = resources.get(resource) ?? new Map<string, unknown>();
			fields.set(field, list === undefined ? values.at(-1) : values);
			resources.set(resource, fields);
		}
	}

	for (const [resource, fields] of resources) {
		body.set(resource, Object.fromEntries(fields));
	}

	return Object.fromEntries(body);
}

/** A JSON body, no body reading as an empty one; text that is not JSON is a bad request. */
async function jsonBody(c: Context): Promise<Record<string, unknown>> {
	const text = await c.req.text();

	if (text.trim() === "") {
		return {};
	}

	let body: unknown;

	try {
		body = JSON.parse(text);
	} catch {
		throw badRequest();
	}

	return record.safeParse(body).data ?? {};
}

const isForm = (c: Context) => FORM_TYPES.test(c.req.header("content-type") ?? "");

/** What a form sends under `key`, `key[]` or `key[0]`, a text where a file goes included; none in JSON. */
export const sentFiles = async (c: Context, key: string): Promise<(File | string)[]> =>
	isForm(c)
		? (await formFields(c)).flatMap(([name, value]) =>
				name === key || name.startsWith(`${key}[`) ? [value].flat() : [],
			)
		: [];

/** What a write sends, in JSON or as a form. */
export const bodyOf = async (c: Context): Promise<Record<string, unknown>> =>
	isForm(c) ? formBody(c) : jsonBody(c);

/** The fields under `key`, none when it is absent. */
export const fieldsOf = (body: Record<string, unknown>, key: string): Record<string, unknown> =>
	record.safeParse(body[key]).data ?? {};

/** The fields under `key`, Rails' `params.require`: absent or empty is a bad request. */
export function resourceOf(body: Record<string, unknown>, key: string): Record<string, unknown> {
	const given = fieldsOf(body, key);

	if (Object.keys(given).length === 0) {
		throw badRequest();
	}

	return given;
}

/**
 * The `fields` a write sends for its resource, or sends bare in JSON, as
 * Rails' `wrap_parameters`. Its `params.expect`: other keys are dropped, and
 * none left is a bad request.
 */
export async function requiredObject(
	c: Context,
	key: string,
	fields: readonly string[],
): Promise<Record<string, unknown>> {
	const body = await bodyOf(c);
	const given = record.safeParse(key in body || isForm(c) ? body[key] : body);
	const kept = Object.entries(given.data ?? {}).filter(([field]) => fields.includes(field));

	if (kept.length === 0) {
		throw badRequest();
	}

	return Object.fromEntries(kept);
}

const isScalar = (value: unknown) =>
	typeof value === "string" || typeof value === "number" || typeof value === "boolean";

/**
 * The `fields` Rails' `permit` keeps, as text: a list or an object where one
 * value goes is dropped, `null` stays.
 */
export function permitted<Field extends string>(
	given: Record<string, unknown>,
	fields: readonly Field[],
): Partial<Record<Field, string | null>> {
	const kept: Partial<Record<Field, string | null>> = {};

	for (const field of fields) {
		const value = given[field];

		if (value === null || isScalar(value)) {
			kept[field] = value === null ? null : String(value);
		}
	}

	return kept;
}

/** Ruby's `presence`: a blank text is absent. */
export const presence = (text: string | null | undefined): string | undefined =>
	text?.trim() ? text.trim() : undefined;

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

/** An id a body sends. A blank one names nothing, and clears nothing, as Sure's `compact_blank`. */
export function idOf(value: string | null | undefined): string | undefined {
	const id = presence(value);

	return id === undefined ? undefined : (canonicalId(id) ?? id);
}
