export type PageRequest = { page: number; perPage: number };

/** The page answered for a request on a list of `total`. */
export type PageWithin = PageRequest & { total: number; pages: number };

/**
 * `request` within a list of `total`, past the end answering the last page as
 * Sure's Pagy does: a script that deletes while it pages never gets an error.
 */
export function pageWithin({ page, perPage }: PageRequest, total: number): PageWithin {
	const pages = Math.max(Math.ceil(total / perPage), 1);

	return { page: Math.min(page, pages), perPage, total, pages };
}
