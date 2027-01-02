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

test("a script records a transaction twice and a balance, and the account shows one line", async ({
	page,
	api,
	playwright,
}) => {
	const account = await api.openAccount();
	const created = await page.request.post("/api/api-keys", {
		data: { name: uniqueName("Connecteur"), scope: "read_write" },
	});
	const { data } = z.object({ data: z.object({ key: z.string() }) }).parse(await created.json());
	const script = await playwright.request.newContext({
		baseURL: WEB_URL,
		storageState: { cookies: [], origins: [] },
		extraHTTPHeaders: { "x-api-key": data.key },
	});
	const name = uniqueName("Intérêts");
	const today = new Date().toISOString().slice(0, 10);
	const transaction = {
		account_id: account.id,
		external_id: "versement-1",
		date: today,
		name,
		amount: "12.50",
		nature: "income",
	};

	const first = await script.post("/api/v1/transactions", { data: { transaction } });
	const second = await script.post("/api/v1/transactions", { data: { transaction } });
	expect([first.status(), second.status()]).toEqual([201, 200]);
	await expect(second.json()).resolves.toEqual(await first.json());
	const valuation = { account_id: account.id, date: today, amount: "1512.50" };
	expect((await script.post("/api/v1/valuations", { data: { valuation } })).status()).toBe(201);

	await page.goto(`/accounts/${account.id}`);
	await expect(page.getByText(name)).toHaveCount(1);
	await expect(page.getByText(/1\s512,50\s€/u).first()).toBeVisible();

	await script.dispose();
});

test("a script tags, splits and attaches a receipt, and the sheet shows the three", async ({
	page,
	api,
	playwright,
}) => {
	const account = await api.openAccount();
	const created = await page.request.post("/api/api-keys", {
		data: { name: uniqueName("Tickets"), scope: "read_write" },
	});
	const { data } = z.object({ data: z.object({ key: z.string() }) }).parse(await created.json());
	const script = await playwright.request.newContext({
		baseURL: WEB_URL,
		storageState: { cookies: [], origins: [] },
		extraHTTPHeaders: { "x-api-key": data.key },
	});
	const withId = z.object({ id: z.string() });
	const [tag, fruits, soap] = [uniqueName("Bio"), uniqueName("Fruits"), uniqueName("Savon")];

	const tagged = await script.post("/api/v1/tags", { data: { tag: { name: tag } } });
	const { id: tagId } = withId.parse(await tagged.json());
	// Cents of its own: another test's line of the opposite amount would pair with it.
	const transaction = {
		account_id: account.id,
		date: new Date().toISOString().slice(0, 10),
		name: uniqueName("Hyper"),
		amount: "37.41",
	};
	const recorded = await script.post("/api/v1/transactions", { data: { transaction } });
	const { id } = withId.parse(await recorded.json());
	const split = await script.post(`/api/v1/transactions/${id}/split`, {
		data: {
			split: {
				splits: [
					{ name: fruits, amount: "27.13", tag_ids: [tagId] },
					{ name: soap, amount: "10.28" },
				],
			},
		},
	});
	expect(split.status()).toBe(201);
	const { children } = z.object({ children: z.array(withId) }).parse(await split.json());
	const receipt = {
		name: "ticket.pdf",
		mimeType: "application/pdf",
		buffer: Buffer.from("%PDF-1.7\n"),
	};
	const attached = await script.post(`/api/v1/transactions/${children[0]?.id}/attachments`, {
		multipart: { "attachments[]": receipt },
	});
	expect(attached.status()).toBe(200);

	await page.goto(`/accounts/${account.id}`);
	await expect(page.getByText(soap)).toBeVisible();
	await page.getByText(fruits).click();
	const sheet = page.getByRole("dialog");
	await expect(sheet.getByText(tag)).toBeVisible();
	await expect(sheet.getByText("ticket.pdf")).toBeVisible();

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
