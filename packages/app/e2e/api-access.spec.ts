import { randomUUID } from "node:crypto";
import { z } from "zod";

import { expect, test } from "./fixtures.ts";
import { WEB_URL } from "./settings.ts";

const createdTokens = z.object({
	data: z.array(z.object({ id: z.string(), name: z.string() })),
});

test("an administrator creates, copies once, uses and revokes a full-authority API token", async ({
	page,
	playwright,
	request,
}) => {
	const name = `Bank importer ${randomUUID().slice(0, 8)}`;
	let tokenId: string | undefined;
	const connector = await playwright.request.newContext({ baseURL: WEB_URL });

	try {
		await page.goto("/settings/api-access");
		await expect(page.getByRole("heading", { level: 1, name: "Accès API" })).toBeVisible();
		await expect(page.getByText("Accès complet administrateur")).toBeVisible();
		await page.getByLabel("Nom du connecteur").fill(name);
		await page.getByRole("button", { name: "Créer un jeton", exact: true }).click();

		const dialog = page.getByRole("dialog", { name: "Copiez votre jeton" });
		await expect(dialog).toBeVisible();
		await expect(dialog).toContainText("tous les droits d'administrateur");
		const secret = (await dialog.locator("code").innerText()).trim();
		expect(secret).toMatch(/^archant_[A-Za-z]{64}$/u);

		await page
			.context()
			.grantPermissions(["clipboard-read", "clipboard-write"], { origin: WEB_URL });
		await dialog.getByRole("button", { name: "Copier le jeton" }).click();
		await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(secret);
		await dialog.getByRole("button", { name: "J'ai copié le jeton" }).click();
		await expect(dialog).toBeHidden();
		await expect(page.getByText(secret, { exact: true })).toHaveCount(0);

		const listed = createdTokens.parse(await (await request.get("/api/api-tokens")).json()).data;
		tokenId = listed.find((token) => token.name === name)?.id;
		expect(tokenId).toBeDefined();
		await page.reload();
		const row = page
			.getByRole("list", { name: "Jetons API" })
			.getByRole("listitem")
			.filter({ hasText: name });
		await expect(row).toBeVisible();
		await expect(row.getByText(secret, { exact: true })).toHaveCount(0);

		const accounts = await connector.get("/api/accounts", {
			headers: { authorization: `Bearer ${secret}` },
		});
		expect(accounts.status()).toBe(200);
		expect(
			(
				await connector.get("/api/api-tokens", {
					headers: { authorization: `Bearer ${secret}` },
				})
			).status(),
		).toBe(403);

		await row.getByRole("button", { name: `Révoquer le jeton ${name}` }).click();
		const confirmation = page.getByRole("alertdialog", { name: `Révoquer ${name} ?` });
		await confirmation.getByRole("button", { name: "Révoquer", exact: true }).click();
		await expect(page.getByText(`Le jeton ${name} a été révoqué.`)).toBeVisible();
		tokenId = undefined;
		expect(
			(
				await connector.get("/api/accounts", {
					headers: { authorization: `Bearer ${secret}` },
				})
			).status(),
		).toBe(401);
	} finally {
		if (tokenId !== undefined) {
			await request.delete(`/api/api-tokens/${tokenId}`);
		}
		await connector.dispose();
	}
});
