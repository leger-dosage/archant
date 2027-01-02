import type { APIRequestContext } from "@playwright/test";

import { randomInt, randomUUID } from "node:crypto";
import { z } from "zod";

import { acceptInvitation, expect, test, uniqueName } from "./fixtures.ts";
import { WEB_URL } from "./settings.ts";

// « Réglages › Clés API », then the key in a script's hands: a context with no
// session, as `curl` has.

const PAGE = "/settings/api-keys";

const accountsBody = z.object({ accounts: z.array(z.object({ name: z.string() })) });

const withKey = (script: APIRequestContext, key: string) =>
	script.get("/api/v1/accounts?per_page=100", { headers: { "x-api-key": key } });

test("a key is created, shown once, reads the accounts, then is revoked", async ({
	page,
	api,
	playwright,
}) => {
	const account = await api.openAccount();
	const name = uniqueName("Tableau de bord");
	const script = await playwright.request.newContext({
		baseURL: WEB_URL,
		storageState: { cookies: [], origins: [] },
	});

	await page.goto(PAGE);
	await expect(page.getByRole("heading", { level: 1, name: "Clés API" })).toBeVisible();
	await page.getByRole("button", { name: "Nouvelle clé API" }).click();
	const dialog = page.getByRole("dialog", { name: "Créer une clé API" });
	await dialog.getByLabel("Nom").fill(name);
	const scope = dialog.getByRole("combobox", { name: "Autorisations" });
	await expect(scope).toHaveText("Lecture seule");
	await dialog.getByRole("button", { name: "Créer la clé" }).click();

	const shown = page.getByRole("dialog", { name: `Clé ${name}` });
	await expect(shown.getByText("Cette clé ne sera plus affichée.", { exact: false })).toBeVisible();
	await expect(shown.getByRole("button", { name: "Copier la clé API" })).toBeVisible();
	const key = (await shown.locator("code").textContent()) ?? "";
	expect(key).toMatch(/^[\da-f]{64}$/u);
	// Only « Terminé » closes it: the key is never shown again.
	await page.keyboard.press("Escape");
	await expect(shown).toBeVisible();
	await shown.getByRole("button", { name: "Terminé" }).click();

	const row = page
		.getByRole("list", { name: "Clés actives" })
		.getByRole("listitem")
		.filter({ hasText: name });
	await expect(row).toContainText("Lecture seule");
	await expect(row).toContainText("jamais utilisée");

	await test.step("the name of an active key is refused on its field", async () => {
		await page.getByRole("button", { name: "Nouvelle clé API" }).click();
		await dialog.getByLabel("Nom").fill(name);
		await dialog.getByRole("button", { name: "Créer la clé" }).click();
		await expect(dialog.getByText("Une de vos clés actives porte déjà ce nom.")).toBeVisible();
		await dialog.getByRole("button", { name: "Annuler" }).click();
	});

	await test.step("the key reads the accounts", async () => {
		const response = await withKey(script, key);
		expect(response.status()).toBe(200);
		const { accounts } = accountsBody.parse(await response.json());
		expect(accounts.map((item) => item.name)).toContain(account.name);

		await page.reload();
		await expect(row).toContainText("utilisée le");
		await expect(page.getByText(key)).toHaveCount(0);
	});

	await test.step("once revoked, it is refused", async () => {
		await row.getByRole("button", { name: `Révoquer ${name}` }).click();
		await page
			.getByRole("alertdialog", { name: `Révoquer ${name} ?` })
			.getByRole("button", { name: "Révoquer" })
			.click();
		await expect(page.getByText(`La clé ${name} est révoquée.`)).toBeVisible();
		await expect(row).toHaveCount(0);

		expect((await withKey(script, key)).status()).toBe(401);
	});

	await script.dispose();
});

test("a member does not reach the page nor its route", async ({ api, browser }) => {
	const { url } = await api.invite(`membre-${randomUUID().slice(0, 8)}@archant.test`, "member");
	const context = await browser.newContext({
		baseURL: WEB_URL,
		storageState: { cookies: [], origins: [] },
		extraHTTPHeaders: { "x-forwarded-for": `10.${randomInt(256)}.${randomInt(256)}.9` },
	});
	await acceptInvitation(context.request, url, {
		name: "Sacha",
		password: "mot de passe du membre",
	});

	expect((await context.request.get("/api/api-keys")).status()).toBe(403);
	const page = await context.newPage();
	await page.goto(PAGE);
	await expect(page).toHaveURL(`${WEB_URL}/settings/security`);
	await expect(page.getByRole("link", { name: "Clés API" })).toHaveCount(0);

	await context.close();
});
