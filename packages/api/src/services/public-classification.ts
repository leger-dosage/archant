import type { PageRequest, PageWithin } from "../domain/pages.ts";
import type { ServiceDeps } from "./deps.ts";

import { eq } from "drizzle-orm";

import { categories } from "@archant/data/schema/categories";
import { merchants } from "@archant/data/schema/merchants";
import { tags } from "@archant/data/schema/tags";
import type { Category, Merchant, Tag } from "@archant/data/types";

import { pageWithin } from "../domain/pages.ts";
import { AppError } from "../lib/errors.ts";

// What `/api/v1` reads of categories, merchants and tags: whole rows, without
// the transaction counts the interface's lists carry.

const byName = new Intl.Collator("fr", { sensitivity: "base", numeric: true });

/** Sorted as the interface's lists, « Épargne » under E, then by id for a stable page. */
const sorted = <Row extends { id: string; name: string }>(rows: readonly Row[]) =>
	rows.toSorted((a, b) => byName.compare(a.name, b.name) || (a.id < b.id ? -1 : 1));

const notFound = () => new AppError("NOT_FOUND", "Nothing has this id.");

/** A category as Sure's `_category` view reads it. */
export type PublicCategory = Category & {
	parent: { id: string; name: string } | null;
	childCount: number;
};

/** Every category: a household keeps a few dozen, so the page is cut here. */
async function allCategories(deps: ServiceDeps): Promise<PublicCategory[]> {
	const rows = await deps.db.select().from(categories);

	return sorted(rows).map((row) => {
		const parent = rows.find(({ id }) => id === row.parentId);

		return {
			...row,
			parent: parent === undefined ? null : { id: parent.id, name: parent.name },
			childCount: rows.filter(({ parentId }) => parentId === row.id).length,
		};
	});
}

/** A page of the categories by name, top-level ones alone with `rootsOnly`, or one parent's. */
export async function listPublicCategories(
	deps: ServiceDeps,
	filter: { rootsOnly: boolean; parentId: string | undefined },
	request: PageRequest,
): Promise<{ items: PublicCategory[]; page: PageWithin }> {
	const kept = (await allCategories(deps)).filter(
		({ parentId }) =>
			(!filter.rootsOnly || parentId === null) &&
			(filter.parentId === undefined || parentId === filter.parentId),
	);
	const page = pageWithin(request, kept.length);

	return { items: kept.slice((page.page - 1) * page.perPage, page.page * page.perPage), page };
}

export async function getPublicCategory(deps: ServiceDeps, id: string): Promise<PublicCategory> {
	const found = (await allCategories(deps)).find((category) => category.id === id);

	if (found === undefined) {
		throw notFound();
	}

	return found;
}

export async function listPublicMerchants(deps: ServiceDeps): Promise<Merchant[]> {
	return sorted(await deps.db.select().from(merchants));
}

export async function getPublicMerchant(deps: ServiceDeps, id: string): Promise<Merchant> {
	const found = await deps.db.select().from(merchants).where(eq(merchants.id, id)).get();

	if (found === undefined) {
		throw notFound();
	}

	return found;
}

export async function listPublicTags(deps: ServiceDeps): Promise<Tag[]> {
	return sorted(await deps.db.select().from(tags));
}

export async function getPublicTag(deps: ServiceDeps, id: string): Promise<Tag> {
	const found = await deps.db.select().from(tags).where(eq(tags.id, id)).get();

	if (found === undefined) {
		throw notFound();
	}

	return found;
}
