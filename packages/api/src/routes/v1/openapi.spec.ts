import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { temp, useSignedInApp } from "../../testing/app.ts";
import { buildTestApp } from "../../testing/auth.ts";
import { openApiDocument } from "../../testing/openapi.ts";

useSignedInApp();

describe("docs/api/openapi.json", () => {
	// Stale after a schema changed: run this file with `vitest run -u`.
	it("is what the server's schemas describe", async () => {
		await expect(`${JSON.stringify(openApiDocument, null, "\t")}\n`).toMatchFileSnapshot(
			fileURLToPath(new URL("../../../../../docs/api/openapi.json", import.meta.url)),
		);
	});

	it("describes every route of /api/v1, and no other", () => {
		const served = buildTestApp(temp.db)
			.routes.filter(({ method, path }) => method !== "ALL" && path.startsWith("/api/v1/"))
			.map(
				({ method, path }) =>
					`${method} ${path.slice("/api/v1".length).replaceAll(/:([^/]+)/gu, "{$1}")}`,
			);
		const described = Object.entries(openApiDocument.paths).flatMap(([path, operations]) =>
			Object.keys(operations).map((method) => `${method.toUpperCase()} ${path}`),
		);

		expect([...new Set(served)].toSorted()).toEqual(described.toSorted());
	});
});
