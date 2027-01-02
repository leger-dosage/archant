import { describe, expect, it } from "vitest";

import { pageWithin } from "./pages.ts";

describe("pageWithin", () => {
	it.each([
		[1, 0, 1, 1],
		[2, 51, 2, 3],
		[3, 50, 2, 2],
		[99, 51, 3, 3],
	])("answers page %i of %i rows as %i of %i", (page, total, answered, pages) => {
		expect(pageWithin({ page, perPage: 25 }, total)).toEqual({
			page: answered,
			perPage: 25,
			total,
			pages,
		});
	});
});
