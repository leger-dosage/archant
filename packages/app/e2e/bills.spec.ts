import type { Api } from "./fixtures.ts";
import type { Page } from "@playwright/test";

import { z } from "zod";

import { daysAgo, euros, expect, test, typed, uniqueName } from "./fixtures.ts";

// Story 23.4: the bills page at `/bills`. One database serves the whole run,
// so the page lists other tests' bills too: each test finds its rows by a
// name no other test uses.

const PAGE = "/bills";

const toast = (page: Page, text: string | RegExp) =>
	page.locator("[data-sonner-toast]").filter({ hasText: text });

const section = (page: Page, name: string) => page.getByRole("region", { name, exact: true });

/**
 * A bill's first row in the sections, « Prochaine » left aside: a series due
 * this month has its next month's row in « Après ce mois-ci » too.
 */
const row = (page: Page, name: string) =>
	page.locator('[data-slot="inset-group"]').getByRole("link").filter({ hasText: name }).first();

const sectionRow = (page: Page, title: string, name: string) =>
	section(page, title).getByRole("link").filter({ hasText: name });

const dayMonth = new Intl.DateTimeFormat("fr-FR", {
	day: "numeric",
	month: "long",
	timeZone: "UTC",
});

/** `2026-10-05` as « 5 octobre », as the bills page writes a due date. */
const spelled = (iso: string) => dayMonth.format(new Date(`${iso}T00:00:00Z`));

const totalsBody = z.object({
	data: z.object({
		totals: z.object({
			remaining: z.number(),
			overdue: z.number(),
			dueSoon: z.number(),
			paid: z.number(),
		}),
	}),
});

async function openAccount(api: Api, currency: "EUR" | "USD" = "EUR") {
	return api.openAccount({ name: uniqueName("Compte"), openingDate: daysAgo(120), currency });
}

/** A monthly bill named `name`, first due `daysAgo(days)`. */
async function declare(api: Api, accountId: string, name: string, amount: string, days: number) {
	return api.declareBill({ name, amount, accountId, firstDueOn: daysAgo(days) });
}

async function visit(page: Page) {
	await page.goto(PAGE);
	await expect(page.getByRole("heading", { level: 1, name: "Factures" })).toBeVisible();
}

/** Opens a bill's sheet from its row. */
async function openSheet(page: Page, name: string) {
	await row(page, name).click();
	const sheet = page.getByRole("dialog", { name });
	await expect(sheet).toBeVisible();
	await expect(page).toHaveURL(/\?occurrence=/u);

	return sheet;
}

test("the rail's « Factures » opens the bills page, which links to every bill", async ({
	page,
}) => {
	await page.goto("/accounts");
	await page
		.getByRole("navigation", { name: "Navigation principale" })
		.getByRole("link", { name: "Factures", exact: true })
		.click();
	await expect(page).toHaveURL(/\/bills$/u);
	await expect(page.getByRole("heading", { level: 1, name: "Factures" })).toBeVisible();

	await page.getByRole("link", { name: "Toutes les factures" }).click();
	await expect(page).toHaveURL(/\/bills\?view=all$/u);
	await expect(page.getByRole("heading", { level: 1, name: "Factures" })).toBeVisible();
	await page.getByRole("link", { name: "Vue d'ensemble" }).click();
	await expect(page).toHaveURL(/\/bills$/u);
});

test("each occurrence sits in its section and reads its due date as Sure's", async ({
	page,
	api,
}) => {
	const account = await openAccount(api);
	const late = uniqueName("Électricité");
	const grace = uniqueName("Internet");
	const due = uniqueName("Cantine");
	const soon = uniqueName("Assurance");
	const later = uniqueName("Taxe");
	const paused = uniqueName("Gaz");
	await declare(api, account.id, late, "84,20", 5);
	await declare(api, account.id, grace, "39,99", 2);
	await declare(api, account.id, due, "50,00", 0);
	await declare(api, account.id, soon, "45,00", -4);
	await declare(api, account.id, later, "120,00", -40);
	await api.setRecurringStatus(await declare(api, account.id, paused, "60,00", 5), "inactive");

	await visit(page);

	await expect(sectionRow(page, "Requiert votre attention", late)).toContainText(
		`5 jours de retard, échéance le ${spelled(daysAgo(5))}`,
	);
	// Inside its grace days: the month's, due soon, never overdue. On the first
	// days of a month its next occurrence, 30 days on, falls in « Ce mois-ci »
	// too, so the earliest row is the one read.
	const graceRow = sectionRow(page, "Ce mois-ci", grace).first();
	await expect(graceRow).toContainText(`Échéance le ${spelled(daysAgo(2))}`);
	await expect(graceRow).toContainText("Bientôt due");
	await expect(sectionRow(page, "Ce mois-ci", due)).toContainText("À payer aujourd'hui");
	await expect(sectionRow(page, "Ce mois-ci", due)).toContainText(euros(5000));
	await expect(row(page, soon)).toContainText(`À payer dans 4 jours, ${spelled(daysAgo(-4))}`);
	await expect(row(page, soon)).not.toContainText("Bientôt due");
	// Two later occurrences, one row: the earliest.
	await expect(sectionRow(page, "Après ce mois-ci", later)).toHaveCount(1);
	await expect(sectionRow(page, "Après ce mois-ci", later)).toContainText(
		`À payer dans 40 jours, ${spelled(daysAgo(-40))}`,
	);
	await expect(sectionRow(page, "Inactives", paused)).toHaveCount(1);
	await expect(sectionRow(page, "Requiert votre attention", paused)).toHaveCount(0);
	// Five days late, but nobody pays a paused bill: never red, as Sure since #3971.
	await expect(sectionRow(page, "Inactives", paused)).toContainText(
		`Échéance le ${spelled(daysAgo(5))}`,
	);
	await expect(sectionRow(page, "Inactives", paused)).not.toContainText("retard");
	await expect(sectionRow(page, "Inactives", paused).locator(".text-destructive")).toHaveCount(0);
});

test("the totals are the month's in euros, « Prochaine » shows four at most, and another currency is named", async ({
	page,
	api,
}) => {
	const account = await openAccount(api);
	const dollars = await openAccount(api, "USD");
	const foreign = uniqueName("Hébergement");
	await declare(api, account.id, uniqueName("Loyer"), "800,00", -3);
	// Due today, so in the month whatever the day.
	await declare(api, dollars.id, foreign, "20,00", 0);
	const answer = page.waitForResponse(
		(response) =>
			response.url().endsWith("/api/recurring/bills") && response.request().method() === "GET",
	);

	await visit(page);
	const { data } = totalsBody.parse(await (await answer).json());

	const totals = page.getByRole("region", { name: "Ce mois-ci en chiffres" });
	await Promise.all(
		(
			[
				["Restant ce mois-ci", data.totals.remaining],
				["En retard", data.totals.overdue],
				["À payer sous 7 jours", data.totals.dueSoon],
				["Payé ce mois-ci", data.totals.paid],
			] as const
		).map(([label, amount]) =>
			expect(totals.getByRole("group", { name: label })).toContainText(euros(amount)),
		),
	);
	const next = page.getByRole("list", { name: "Prochaine" }).getByRole("listitem");
	await expect(next.first()).toBeVisible();
	expect(await next.count()).toBeLessThanOrEqual(4);
	await expect(page.getByText(/^Hors des totaux, faute de conversion/u)).toContainText(foreign);
	// Listed all the same, in its own currency.
	await expect(row(page, foreign)).toContainText("20,00 $US");
});

test("a suggested payment reads as Sure's, and « Appliquer » or « Pas cette facture » settles it", async ({
	page,
	api,
}) => {
	const account = await openAccount(api);
	const bills = await Promise.all(
		["PRLV PRET IMMO", "PRLV CREDIT AUTO"].map(async (prefix) => {
			// Named as its transactions, which a declared bill recognises by name.
			const label = uniqueName(prefix);
			const name = label;
			await api.declareBill({
				name,
				amount: "571,29",
				accountId: account.id,
				firstDueOn: daysAgo(10),
			});
			// Five days late and 28,71 € over: suggested, never confirmed by itself.
			await api.addTransaction(account.id, { date: daysAgo(5), label, amount: "-600,00" });

			return { label, name };
		}),
	);
	await api.detectRecurring();

	await visit(page);

	const queue = page.getByRole("list", { name: "Paiements à vérifier" });
	const [applied, refused] = bills.map(({ label, name }) =>
		queue.getByRole("listitem").filter({ hasText: `${label} ressemble à un paiement de ${name}` }),
	);
	// Within 7.5 % of 571,29 € and alone on its transaction: what was paid, as Sure's #4710.
	await expect(applied!).toContainText(euros(60_000));
	await expect(applied!).toContainText(/\d+\s%/u);
	await expect(
		applied!.getByRole("list", { name: "Pourquoi cette correspondance" }).getByRole("listitem"),
	).toHaveText(["Le nom correspond", `${euros(2871)} d'écart`, "5 jours après l'échéance"]);

	await applied!.getByRole("button", { name: "Appliquer" }).click();
	await expect(toast(page, "Paiement appliqué")).toBeVisible();
	await expect(applied!).toHaveCount(0);

	await refused!.getByRole("button", { name: "Pas cette facture" }).click();
	await expect(toast(page, "Cette opération ne sera plus proposée")).toBeVisible();
	await expect(refused!).toHaveCount(0);
	// Still owed, in place: refusing a payment pays nothing.
	await expect(sectionRow(page, "Requiert votre attention", bills[1]!.name)).toHaveCount(1);
});

test("the sheet marks an occurrence paid with a payment of no transaction, then reopens it", async ({
	page,
	api,
}) => {
	const account = await openAccount(api);
	const name = uniqueName("Cantine");
	await declare(api, account.id, name, "50,00", 0);

	await visit(page);
	const sheet = await openSheet(page, name);
	await expect(sheet).toContainText(`${euros(5000)} restant`);
	await sheet.getByRole("button", { name: "Marquer comme payée" }).click();

	await expect(toast(page, "Échéance marquée comme payée")).toBeVisible();
	await expect(sheet.getByRole("list", { name: "Paiements" })).toContainText("Paiement manuel");
	await expect(sheet.getByRole("list", { name: "Paiements" })).toContainText(euros(5000));
	// Closed: « Rouvrir » alone.
	await expect(sheet.getByRole("button", { name: "Rouvrir" })).toBeVisible();
	await expect(sheet.getByRole("button", { name: "Marquer comme payée" })).toHaveCount(0);
	await expect(sheet.getByRole("button", { name: `Actions pour ${name}` })).toHaveCount(0);

	await page.keyboard.press("Escape");
	await expect(sheet).toBeHidden();
	await expect(page).toHaveURL(/\/bills$/u);
	// The month's paid one, in place under a check.
	await expect(sectionRow(page, "Ce mois-ci", name)).toContainText("Payée");
	await expect(
		sectionRow(page, "Ce mois-ci", name).locator(
			'[data-status="billPaid"] svg.lucide-circle-check',
		),
	).toBeVisible();

	await openSheet(page, name);
	await sheet.getByRole("button", { name: "Rouvrir" }).click();
	await expect(toast(page, "Échéance rouverte")).toBeVisible();
	await expect(sheet.getByRole("button", { name: "Marquer comme payée" })).toBeVisible();
});

test("the sheet adds a payment by amount and date, which reads partial, and removes it after asking", async ({
	page,
	api,
}) => {
	const account = await openAccount(api);
	const name = uniqueName("Eau");
	await declare(api, account.id, name, "300,00", -4);

	await visit(page);
	const sheet = await openSheet(page, name);
	const add = sheet.getByRole("region", { name: "Trouver un paiement" });
	await expect(add.getByLabel("Montant", { exact: true })).toHaveValue("300,00");
	await add.getByLabel("Montant", { exact: true }).fill("abc");
	await add.getByRole("button", { name: "Enregistrer le paiement" }).click();
	await expect(add.getByText("Montant invalide. Exemple : 1 234,56.")).toBeVisible();

	await add.getByLabel("Montant", { exact: true }).fill("180,00");
	await add.getByLabel("Date du paiement").fill(typed(daysAgo(0)));
	await add.getByRole("button", { name: "Enregistrer le paiement" }).click();
	await expect(toast(page, "Paiement ajouté")).toBeVisible();
	await expect(sheet.getByRole("list", { name: "Paiements" })).toContainText("Paiement manuel");
	await expect(sheet).toContainText(`${euros(12_000)} restant`);

	await page.keyboard.press("Escape");
	await expect(row(page, name)).toContainText(`Partiel · ${euros(12_000)} restant`);

	await openSheet(page, name);
	await sheet.getByRole("button", { name: `Retirer le paiement de ${euros(18_000)}` }).click();
	const confirm = page.getByRole("alertdialog", {
		name: `Retirer le paiement de ${euros(18_000)} ?`,
	});
	await confirm.getByRole("button", { name: "Retirer" }).click();
	await expect(toast(page, "Paiement retiré")).toBeVisible();
	await expect(sheet.getByRole("list", { name: "Paiements" })).toHaveCount(0);
	await expect(sheet).toContainText(`${euros(30_000)} restant`);
});

test("« Mettre en pause » from an occurrence's menu pauses its bill and closes the sheet", async ({
	page,
	api,
}) => {
	const account = await openAccount(api);
	const name = uniqueName("Salle de sport");
	await declare(api, account.id, name, "29,00", -1);

	await visit(page);
	const sheet = await openSheet(page, name);
	await sheet.getByRole("button", { name: `Actions pour ${name}` }).click();
	await page.getByRole("menu").getByRole("menuitem", { name: "Mettre en pause" }).click();

	await expect(toast(page, "Récurrence mise en pause")).toBeVisible();
	// Gone, not just hidden behind the menu's exit.
	await expect(page.locator('[role="dialog"]')).toHaveCount(0);
	await expect(sheet).toBeHidden();
});

test("the sheet's menu postpones an occurrence a week, then skips it, and offers no amount field", async ({
	page,
	api,
}) => {
	const account = await openAccount(api);
	const name = uniqueName("Assurance");
	await declare(api, account.id, name, "45,00", -1);

	await visit(page);
	const sheet = await openSheet(page, name);
	await expect(sheet.getByLabel("Montant attendu")).toHaveCount(0);
	await expect(sheet.getByLabel("Reporter au")).toHaveCount(0);
	await expect(sheet.getByRole("button", { name: "Modifier le montant" })).toHaveCount(0);

	await sheet.getByRole("button", { name: `Actions pour ${name}` }).click();
	const menu = page.getByRole("menu");
	// Sure's divider items follow: the bill's edit and pause.
	await expect(menu.getByRole("menuitem")).toHaveText([
		"Ignorer",
		"Reporter d'une semaine",
		"Modifier la facture",
		"Mettre en pause",
	]);
	await menu.getByRole("menuitem", { name: "Modifier la facture" }).click();
	const edit = page.getByRole("dialog", { name: `Modifier ${name}` });
	await expect(edit.getByLabel("Nom")).toHaveValue(name);
	await page.keyboard.press("Escape");
	await expect(edit).toBeHidden();

	await sheet.getByRole("button", { name: `Actions pour ${name}` }).click();
	await menu.getByRole("menuitem", { name: "Reporter d'une semaine" }).click();
	await expect(toast(page, `Reportée au ${spelled(daysAgo(-7))}`)).toBeVisible();
	await expect(sheet).toContainText(`Reportée au ${spelled(daysAgo(-7))}`);

	await page.keyboard.press("Escape");
	await expect(row(page, name)).toContainText(`Reportée au ${spelled(daysAgo(-7))}`);

	await openSheet(page, name);
	await sheet.getByRole("button", { name: `Actions pour ${name}` }).click();
	await page.getByRole("menu").getByRole("menuitem", { name: "Ignorer" }).click();
	await expect(toast(page, "Échéance ignorée")).toBeVisible();
	await expect(sheet).toContainText("Ignorée");
	await expect(sheet.getByRole("button", { name: "Rouvrir" })).toBeVisible();
	await expect(sheet.getByRole("button", { name: `Actions pour ${name}` })).toHaveCount(0);

	await page.keyboard.press("Escape");
	// A skipped occurrence is not listed.
	await expect(row(page, name).filter({ hasText: "Reportée au" })).toHaveCount(0);
});

test("« Trouver un paiement » offers the transactions the matcher scores, with their percentage and signals", async ({
	page,
	api,
}) => {
	const account = await openAccount(api);
	const name = uniqueName("Mutuelle");
	const bakery = uniqueName("Boulangerie");
	await declare(api, account.id, name, "32,50", 1);
	await api.addTransaction(account.id, { date: daysAgo(1), label: name, amount: "-32,50" });
	await api.addTransaction(account.id, { date: daysAgo(1), label: bakery, amount: "-32,50" });
	await api.addTransaction(account.id, { date: daysAgo(0), label: name, amount: "-33,00" });

	await visit(page);
	const sheet = await openSheet(page, name);
	const best = sheet.getByRole("group", { name });
	await expect(best).toContainText(/95\s%/u);
	await expect(
		best.getByRole("list", { name: "Pourquoi cette correspondance" }).getByRole("listitem"),
	).toHaveText(["Le nom correspond", "Montant exact", "Correspondance de date d'échéance"]);
	// The other one it scores, its reasons on one line.
	await expect(
		sheet.getByRole("list", { name: "Autres correspondances probables" }).getByRole("button"),
	).toHaveAccessibleName(new RegExp(`^Lier le paiement ${name}, .* · Le nom correspond`, "u"));
	// The matcher scored one, so the search stays folded, and lists the other nearby.
	await sheet.getByText("Rechercher dans toutes les transactions").click();
	await expect(
		sheet
			.getByRole("list", { name: "Rechercher dans toutes les transactions" })
			.getByRole("button"),
	).toHaveAccessibleName(new RegExp(`^Lier le paiement ${bakery}`, "u"));

	await best.getByRole("button", { name: "Lier le paiement", exact: true }).click();
	await expect(toast(page, "Paiement ajouté")).toBeVisible();
	await expect(sheet.getByRole("list", { name: "Paiements" })).toContainText(name);
	// It settles the occurrence by itself: paid.
	await expect(sheet.getByRole("button", { name: "Rouvrir" })).toBeVisible();
});

test("« Rechercher dans toutes les transactions » finds a payment months before the due date and links it", async ({
	page,
	api,
}) => {
	const account = await openAccount(api);
	const name = uniqueName("Taxe foncière");
	const label = uniqueName("DGFIP PRELEVEMENT");
	await declare(api, account.id, name, "812,00", -4);
	await api.addTransaction(account.id, { date: daysAgo(330), label, amount: "-812,00" });

	await visit(page);
	const sheet = await openSheet(page, name);
	const found = sheet.getByRole("region", { name: "Trouver un paiement" });
	// Nothing scores, so the search starts open, on nothing nearby.
	await expect(found).toContainText("Rien ici ne ressemble encore à un paiement de cette facture.");
	await expect(found).toContainText("Aucune transaction proche à lier.");

	const search = found.getByRole("searchbox", { name: "Rechercher des transactions" });
	await search.fill("introuvable");
	await search.press("Enter");
	await expect(found).toContainText("Aucun résultat pour introuvable.");

	await search.fill(label);
	await search.press("Enter");
	await found
		.getByRole("list", { name: "Rechercher dans toutes les transactions" })
		.getByRole("button", { name: new RegExp(`^Lier le paiement ${label}`, "u") })
		.click();
	await expect(toast(page, "Paiement ajouté")).toBeVisible();
	await expect(sheet.getByRole("list", { name: "Paiements" })).toContainText(label);
	await expect(sheet.getByRole("button", { name: "Rouvrir" })).toBeVisible();
});

const EMPTY = {
	currency: "EUR",
	attention: [],
	month: [],
	later: [],
	inactive: [],
	next: [],
	totals: { remaining: 0, overdue: 0, dueSoon: 0, paid: 0 },
	leftOut: [],
	review: [],
	notices: [],
};

/**
 * Answers the page as a household with no bill would: no row, `hasTransactions`
 * as given, and `series` as its recurring list.
 */
async function emptyHousehold(page: Page, hasTransactions: boolean, series: unknown[] = []) {
	await page.route("**/api/recurring/bills", (route) =>
		route.fulfill({ json: { data: { ...EMPTY, hasTransactions } } }),
	);
	await page.route("**/api/recurring", (route) =>
		route.request().method() === "GET"
			? route.fulfill({ json: { data: series } })
			: route.fallback(),
	);
}

test("with no bill, the page offers to find them or to add one", async ({ page }) => {
	await emptyHousehold(page, true);
	await visit(page);

	const empty = page.locator('[data-slot="empty-state"]');
	await expect(empty.getByRole("heading", { name: "Aucune facture pour l'instant" })).toBeVisible();
	await expect(empty.getByRole("button")).toHaveText([
		"Trouver les transactions récurrentes",
		"Ajouter une facture",
	]);
	// The page header steps aside for it.
	await expect(page.getByRole("button", { name: "Ajouter une facture" })).toHaveCount(1);
	await expect(page.getByRole("region", { name: "Ce mois-ci en chiffres" })).toHaveCount(0);

	const detection = page.waitForResponse(
		(response) =>
			response.url().endsWith("/api/recurring/detect") && response.request().method() === "POST",
	);
	await empty.getByRole("button", { name: "Trouver les transactions récurrentes" }).click();
	expect((await detection).status()).toBe(200);
	await expect(
		toast(page, /récurrences? détectées?$|^Aucune récurrence détectée$/u).first(),
	).toBeVisible();

	await empty.getByRole("button", { name: "Ajouter une facture" }).click();
	await expect(page.getByRole("dialog", { name: "Ajouter une facture" })).toBeVisible();
});

test("with no transaction either, the page says to connect a bank or import a file", async ({
	page,
}) => {
	await emptyHousehold(page, false);
	await visit(page);

	const empty = page.locator('[data-slot="empty-state"]');
	await expect(empty).toContainText("Connectez une banque ou importez un relevé");
	await expect(empty.getByRole("button")).toHaveText(["Ajouter une facture"]);
});

test("an income alone is no bill: the page still says it has none", async ({ page }) => {
	// The bills overview lists no income; the recurring list holds one, active.
	await emptyHousehold(page, true, [{ id: "salaire", status: "active", billType: "income" }]);
	await visit(page);

	await expect(
		page.locator('[data-slot="empty-state"]').getByRole("heading", {
			name: "Aucune facture pour l'instant",
		}),
	).toBeVisible();
	await expect(page.getByRole("button", { name: "Ajouter une facture" })).toHaveCount(1);
});

// Story 23.5: « Toutes les factures » at `/bills?view=all`, and a bill's
// drawer at `/bills/:id`. Each test narrows the table to its own bills by a
// search on a prefix no other test uses.

const ALL = "/bills?view=all";

const allTable = (page: Page) => page.getByRole("table", { name: "Toutes les factures" });

const allRow = (page: Page, name: string) =>
	allTable(page).getByRole("row").filter({ hasText: name });

/** « Toutes les factures » narrowed to `prefix`, and more search params. */
async function visitAll(page: Page, prefix: string, more = "") {
	await page.goto(`${ALL}&q=${encodeURIComponent(prefix)}${more}`);
	await expect(page.getByRole("heading", { level: 1, name: "Factures" })).toBeVisible();
}

/** Picks `option` in the table's select labelled `label`. */
async function pick(page: Page, label: string, option: string) {
	await page.getByRole("combobox", { name: label }).click();
	await page.getByRole("option", { name: option, exact: true }).click();
}

const names = async (page: Page) => allTable(page).getByRole("link").allInnerTexts();

test("« Toutes les factures » lists every bill with its type, frequency, monthly equivalent and state, filtered and sorted from the URL", async ({
	page,
	api,
}) => {
	const account = await openAccount(api);
	const prefix = uniqueName("Tout");
	const water = `${prefix} Eau`;
	const late = `${prefix} Électricité`;
	const partial = `${prefix} Gaz`;
	const paused = `${prefix} Assurance`;
	const salary = `${prefix} Salaire`;
	await api.declareBill({
		name: water,
		amount: "90,00",
		accountId: account.id,
		firstDueOn: daysAgo(-20),
		frequency: { preset: "quarterly" },
	});
	await declare(api, account.id, late, "84,20", 10);
	const gas = await declare(api, account.id, partial, "300,00", -15);
	await api.addPayment(await api.currentOccurrence(gas), { amount: "180,00", paidOn: daysAgo(0) });
	await api.setRecurringStatus(await declare(api, account.id, paused, "45,00", -5), "inactive");
	await api.declareBill({
		name: salary,
		amount: "2 500,00",
		accountId: account.id,
		firstDueOn: daysAgo(-25),
		kind: "income",
	});

	await visitAll(page, prefix);

	await expect(allTable(page).getByRole("columnheader")).toHaveText([
		"Nom",
		"Type",
		"Fréquence",
		"Montant",
		"Prochaine échéance",
		"Statut",
		"Actions",
	]);
	await expect(allRow(page, water)).toContainText("Facture");
	await expect(allRow(page, water)).toContainText("Trimestrielle");
	await expect(allRow(page, water)).toContainText(`${euros(3000)}/mois`);
	await expect(allRow(page, salary)).toContainText("Revenu");
	await expect(allRow(page, salary)).toContainText(`+${euros(250_000)}`);
	await expect(allRow(page, late)).toContainText("10 jours de retard");
	await expect(allRow(page, paused)).toContainText("En pause");
	// Active by due date, then paused.
	expect(await names(page)).toEqual([late, partial, water, salary, paused]);

	await pick(page, "Statut", "Partiellement payée");
	await expect(page).toHaveURL(/status=partial/u);
	await expect.poll(() => names(page)).toEqual([partial]);
	await pick(page, "Statut", "En retard");
	await expect.poll(() => names(page)).toEqual([late]);
	await pick(page, "Statut", "En pause");
	await expect.poll(() => names(page)).toEqual([paused]);
	await pick(page, "Statut", "Payée");
	await expect(page.getByRole("heading", { name: "Aucun résultat" })).toBeVisible();
	await pick(page, "Statut", "Factures en cours");

	await pick(page, "Type", "Revenu");
	await expect(page).toHaveURL(/type=income/u);
	await expect.poll(() => names(page)).toEqual([salary]);
	await pick(page, "Type", "Tous les types");

	await pick(page, "Tri", "Par nom");
	await expect(page).toHaveURL(/sort=name/u);
	await expect.poll(() => names(page)).toEqual([paused, water, late, partial, salary]);
	// The largest outflow first, incomes last.
	await pick(page, "Tri", "Par montant");
	await expect.poll(() => names(page)).toEqual([partial, water, late, paused, salary]);

	const search = page.getByRole("searchbox", { name: "Rechercher une facture" });
	await search.fill(`${prefix} ga`);
	await expect(page).toHaveURL(/q=/u);
	await expect.poll(() => names(page)).toEqual([partial]);
	await search.fill(`${prefix} rien`);
	await expect(page.getByRole("heading", { name: "Aucun résultat" })).toBeVisible();
});

/**
 * A subscription of `amount` due today, paid twice at `paid` today, so detection
 * records its new price. Everything happens today: the second payment settles
 * the occurrence due next month, which the drawer's twelve months, ending this
 * month, never show, and the price change stays in this year, even on the 1st.
 */
async function repriced(api: Api, accountId: string, name: string, amount: string, paid: string) {
	const id = await declare(api, accountId, name, amount, 0);
	await api.editBill(id, { billType: "subscription" });
	const entryId = await api.addTransaction(accountId, {
		date: daysAgo(0),
		label: `${name} prélèvement`,
		amount: `-${paid}`,
	});
	await api.addPayment(await api.currentOccurrence(id), { entryId, amount: paid });
	await api.addPayment(await api.currentOccurrence(id), { amount: paid, paidOn: daysAgo(0) });
	await api.detectRecurring();

	return id;
}

test("the type « Abonnement » adds what the active ones cost a month and a year, and the year's price changes", async ({
	page,
	api,
}) => {
	const account = await openAccount(api);
	const dollars = await openAccount(api, "USD");
	const prefix = uniqueName("Abo");
	const netflix = `${prefix} Netflix`;
	const music = await declare(api, account.id, `${prefix} Musique`, "9,99", -3);
	await api.editBill(music, { billType: "subscription" });
	const paused = await declare(api, account.id, `${prefix} Presse`, "8,99", -3);
	await api.editBill(paused, { billType: "subscription" });
	await api.setRecurringStatus(paused, "inactive");
	const hosting = await declare(api, dollars.id, `${prefix} Hébergement`, "5,00", -3);
	await api.editBill(hosting, { billType: "subscription" });
	await repriced(api, account.id, netflix, "13,49", "15,99");
	const basket = await api.declareBill({
		name: `${prefix} Panier`,
		amount: "10,00",
		accountId: account.id,
		firstDueOn: daysAgo(-3),
		frequency: { preset: "weekly" },
	});
	await api.editBill(basket, { billType: "subscription" });

	await visitAll(page, prefix, "&type=subscription");

	const rollup = page.getByRole("region", { name: "Abonnements" });
	// 9,99 €, 13,49 €, Netflix's stated amount, and 10 € a week, 43,482… € a
	// month: summed unrounded, then rounded once a month and once a year, as
	// Sure's rollup, where 12 × 66,96 € would read 803,52 €. The dollars are
	// left out and named.
	await expect(allRow(page, `${prefix} Panier`)).toContainText(`${euros(4348)}/mois`);
	await expect(rollup.getByRole("group", { name: "Par mois" })).toContainText(euros(6696));
	await expect(rollup.getByRole("group", { name: "Par an" })).toContainText(euros(80_355));
	await expect(rollup.getByRole("group", { name: "Actif" })).toContainText("4");
	await expect(rollup).toContainText(`${prefix} Hébergement`);
	const changes = page.getByRole("list", { name: "Changements de prix cette année" });
	const line = changes.getByRole("listitem").filter({ hasText: netflix });
	await expect(line).toContainText(`${euros(1349)} → ${euros(1599)} (+18,5\u202f%)`);
	await expect(line.locator(".text-warning")).toBeVisible();

	await visitAll(page, `${prefix} rien`, "&type=subscription");
	await expect(rollup.getByRole("group", { name: "Par mois" })).toContainText("–");
	await expect(rollup.getByRole("group", { name: "Par an" })).toContainText("–");
});

/** `iso` moved by `months` calendar months, on `day` of that month. */
function onDay(iso: string, months: number, day: number): string {
	const date = new Date(Date.parse(`${iso.slice(0, 7)}-01T00:00:00Z`));
	date.setUTCMonth(date.getUTCMonth() + months);
	date.setUTCDate(day);

	return date.toISOString().slice(0, 10);
}

/**
 * A bill detection found in three monthly rows of `amounts`, oldest first,
 * on `day` of the three latest months that have had it, then followed: its
 * amounts spread, so it carries Sure's band.
 */
async function movingBill(
	api: Api,
	accountId: string,
	label: string,
	amounts: string[],
	day: number,
) {
	const today = daysAgo(0);
	const latest = onDay(today, Number(today.slice(8, 10)) >= day ? 0 : -1, day);
	const entries = await Promise.all(
		[onDay(latest, -2, day), onDay(latest, -1, day), latest].map((date, index) =>
			api.addTransaction(accountId, { date, label, amount: amounts[index]! }),
		),
	);
	await api.detectRecurring();

	return api.addRecurring(entries[2]!);
}

test("a moving bill reads one amount in the table, « ~ » on its line with its band from a wide list, and its band in the drawer", async ({
	page,
	api,
}) => {
	const account = await openAccount(api);
	const name = uniqueName("Électricité variable");
	const id = await movingBill(api, account.id, name, ["-50,00", "-53,00", "-52,00"], 5);
	const band = `varie de ${euros(5000)} à ${euros(5300)}`;

	await visitAll(page, name);
	// Sure's `all.html.erb`: the latest amount, never the band.
	await expect(allRow(page, name)).toContainText(euros(-5200));
	await expect(allRow(page, name)).not.toContainText("varie de");

	// Its history is paid by its rows, one of them perhaps this month: the open one.
	const open = page
		.locator('[data-slot="inset-group"]')
		.getByRole("link")
		.filter({ hasText: name })
		.filter({ hasNot: page.locator('[data-status="billPaid"]') })
		.first();
	await visit(page);
	await expect(open).toContainText(`~${euros(5200)}`);
	await expect(open.getByText(band)).toBeVisible();

	// Below Sure's `@lg` container width, the line keeps « ~ » and drops the band.
	await page.setViewportSize({ width: 375, height: 800 });
	await expect(open).toContainText(`~${euros(5200)}`);
	await expect(open.getByText(band)).toBeHidden();

	await page.setViewportSize({ width: 1440, height: 900 });
	await page.goto(`/bills/${id}`);
	await expect(
		page.getByRole("dialog", { name }).getByRole("region", { name: "Prochain paiement" }),
	).toContainText(band);
});

test("a bill opens as a drawer with its summary, « Payer », « Aperçu », « À venir », « Historique » and « Remarques »; closing keeps the search", async ({
	page,
	api,
}) => {
	const account = await openAccount(api);
	const prefix = uniqueName("Tiroir");
	const name = `${prefix} Netflix`;
	const id = await repriced(api, account.id, name, "13,49", "15,99");
	await api.editBill(id, { notes: "Contrat 4821", paymentUrl: "netflix.example/compte" });

	await visitAll(page, prefix);
	await allRow(page, name).getByRole("link", { name }).click();

	await expect(page).toHaveURL(new RegExp(`/bills/${id}\\?view=all&q=`, "u"));
	const drawer = page.getByRole("dialog", { name });
	const summary = drawer.getByRole("region", { name: "Prochain paiement" });
	await expect(summary).toContainText(`${euros(1349)} restants`);
	await expect(summary).toContainText(`${euros(0)} sur ${euros(1349)} payés`);
	const pay = summary.getByRole("link", { name: `Payer ${name} (ouvre un nouvel onglet)` });
	await expect(pay).toHaveText("Payer");
	await expect(pay).toHaveAttribute("href", "https://netflix.example/compte");
	await expect(pay).toHaveAttribute("target", "_blank");
	await expect(pay).toHaveAttribute("rel", "noopener noreferrer");

	// « Aperçu » starts open, as Sure's.
	const rules = drawer.getByRole("region", { name: "Comment cette facture est reconnue" });
	await expect(rules.getByRole("listitem")).toContainText(["Mensuelle", account.name]);
	// Linked by hand, the 15,99 € payment taught the matcher its label and an 18,6 % tolerance,
	// 18,53 % rounded up so that payment stays inside its own band.
	await expect(rules).toContainText(`Correspond aussi à ${name} prélèvement`);
	await expect(rules).toContainText(
		"Les montants situés à 18,6\u202f% près du montant habituel correspondent à cette facture",
	);
	await expect(drawer.getByText("Moyenne payée")).toBeVisible();
	await expect(drawer).toContainText(`de ${euros(1599)} à ${euros(1599)}`);
	await expect(drawer.getByText("Par an")).toBeVisible();
	await expect(drawer.getByText("Payé cette année")).toBeVisible();
	const months = drawer.getByRole("list", { name: "12 derniers mois" });
	await expect(months.getByRole("listitem")).toHaveCount(12);
	// Paid today for the occurrence due today: this month holds 15,99 €.
	await expect(months.getByRole("listitem", { name: /: 15,99\s€$/u })).toHaveCount(1);
	await drawer.getByText("Indicateurs clés").click();
	const years = drawer.getByRole("table");
	await expect(years.getByRole("columnheader")).toHaveText(["Année", "Dépensé", "Paiement moyen"]);
	await expect(years.getByRole("rowheader").first()).toHaveText(/^\d{4}$/u);
	await expect(drawer.getByRole("region", { name: "Changements de prix" })).toContainText(
		`${euros(1349)} → ${euros(1599)} (+18,5\u202f%)`,
	);
	await expect(drawer.getByRole("region", { name: "Dernier compte utilisé" })).toContainText(
		account.name,
	);

	// The other sections start folded.
	const upcoming = drawer.getByRole("list", { name: "À venir" });
	await expect(upcoming).toBeHidden();
	await drawer.getByText("À venir", { exact: true }).click();
	await expect(upcoming.getByRole("listitem")).toHaveCount(3);
	await expect(upcoming.getByRole("listitem").first()).toContainText("~");
	await drawer.getByText("Historique", { exact: true }).click();
	await expect(drawer.getByRole("list", { name: "Historique" })).toContainText(
		`Payée · ${name} prélèvement`,
	);
	await drawer.getByText("Remarques", { exact: true }).click();
	await expect(drawer.getByText("Contrat 4821")).toBeVisible();

	// Edit, pause and delete sit in Sure's header menu.
	await drawer.getByRole("button", { name: `Actions pour ${name}` }).click();
	await page.getByRole("menuitem", { name: "Modifier la facture" }).click();
	const edit = page.getByRole("dialog", { name: `Modifier ${name}` });
	await expect(edit.getByLabel("Nom")).toHaveValue(name);
	await page.keyboard.press("Escape");
	await expect(edit).toBeHidden();

	await drawer.getByRole("button", { name: `Actions pour ${name}` }).click();
	await page.getByRole("menuitem", { name: "Mettre en pause" }).click();
	await expect(toast(page, "Récurrence mise en pause")).toBeVisible();
	// Paused, its open occurrence goes; the latest, paid, is the current one.
	await expect(summary).toContainText(`${euros(1599)} payés`);
	await drawer.getByRole("button", { name: `Actions pour ${name}` }).click();
	await expect(page.getByRole("menuitem", { name: "Reprendre" })).toBeVisible();
	await page.keyboard.press("Escape");
	// The menu's exit leaves the drawer hidden to assistive technology until it ends.
	await expect(page.getByRole("menu")).toBeHidden();

	// Autopaid, the link stays, quiet.
	await api.editBill(id, { autopay: true });
	await page.reload();
	await expect(
		summary.getByRole("link", {
			name: `${name} est payée automatiquement, ouvrir son portail dans un nouvel onglet`,
		}),
	).toHaveText("Paiement automatique");
	await expect(summary.getByRole("link", { name: /^Payer/u })).toHaveCount(0);

	await page.keyboard.press("Escape");
	await expect(drawer).toBeHidden();
	await expect(page).toHaveURL(new RegExp(`/bills\\?view=all&q=`, "u"));
	await expect(allRow(page, name)).toContainText("En pause");
});

test("« Changements » announces a recent price change, the minor ones folded, and an autopaid row recedes", async ({
	page,
	api,
}) => {
	const account = await openAccount(api);
	const prefix = uniqueName("Prix");
	const netflix = `${prefix} Netflix`;
	const water = `${prefix} Eau`;
	const late = `${prefix} Gaz`;
	const netflixId = await repriced(api, account.id, netflix, "13,49", "15,99");
	await repriced(api, account.id, water, "10,00", "10,50");
	await api.editBill(netflixId, { autopay: true });
	await api.editBill(await declare(api, account.id, late, "60,00", 5), { autopay: true });

	await visit(page);

	const notices = section(page, "Changements");
	// 18,5 % is material: on top, in the foreground.
	const material = notices.getByRole("listitem").filter({
		hasText: `${netflix} a changé de prix : ${euros(1349)} → ${euros(1599)} (+19\u202f%)`,
	});
	await expect(material).toBeVisible();
	await expect(material.locator("p")).toHaveClass(/font-medium/u);
	// 5 % is not: folded below the material ones.
	const minor = notices.getByRole("listitem").filter({ hasText: `${water} a changé de prix` });
	await expect(minor).toBeHidden();
	await notices.getByText(/^\d+ changements? mineurs?$/u).click();
	await expect(minor).toContainText(`${euros(1000)} → ${euros(1050)} (+5\u202f%)`);

	// Autopaid: the name and amount recede and the line says why; late, it still needs attention.
	const autopaid = row(page, netflix);
	await expect(autopaid).toContainText("Paiement automatique");
	await expect(autopaid.getByText(netflix, { exact: true })).toHaveClass(/text-muted-foreground/u);
	const overdue = sectionRow(page, "Requiert votre attention", late);
	await expect(overdue).toContainText("Paiement automatique");
	await expect(overdue).toContainText("5 jours de retard");

	await material.getByRole("link", { name: `Gérer ${netflix}` }).click();
	await expect(page).toHaveURL(new RegExp(`/bills/${netflixId}$`, "u"));
	await expect(page.getByRole("dialog", { name: netflix })).toBeVisible();
});

test("an installment reads which payment is next, and deleting a bill from its drawer goes back to the table", async ({
	page,
	api,
}) => {
	const account = await openAccount(api);
	const prefix = uniqueName("Plan");
	const name = `${prefix} Voiture`;
	const id = await declare(api, account.id, name, "250,00", -5);
	await api.editBill(id, { billType: "installment", endAfterCount: "12" });

	await page.goto(`/bills/${id}?view=all&q=${encodeURIComponent(prefix)}&sort=name`);
	const drawer = page.getByRole("dialog", { name });
	await expect(drawer).toContainText("Paiement 1 sur 12");
	// Nothing paid yet: no average, no yearly table, no history.
	await expect(drawer.getByText("Moyenne payée")).toHaveCount(0);
	await expect(drawer.getByText("Indicateurs clés")).toHaveCount(0);
	await expect(drawer.getByText("Historique", { exact: true })).toHaveCount(0);
	// No link yet: an administrator adds one; an autopaid bill says so instead.
	await drawer.getByRole("button", { name: `Ajouter un lien de paiement pour ${name}` }).click();
	const edit = page.getByRole("dialog", { name: `Modifier ${name}` });
	await expect(edit.getByLabel("Lien de paiement")).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(edit).toBeHidden();
	await api.editBill(id, { autopay: true });
	await page.reload();
	await expect(drawer.getByText("Paiement automatique", { exact: true })).toBeVisible();
	await expect(drawer.getByRole("button", { name: /^Ajouter un lien/u })).toHaveCount(0);

	await drawer.getByRole("button", { name: `Actions pour ${name}` }).click();
	await page.getByRole("menuitem", { name: "Supprimer" }).click();
	const confirm = page.getByRole("alertdialog");
	await expect(confirm).toContainText(`Supprimer « ${name} » ?`);
	await confirm.getByRole("button", { name: "Supprimer" }).click();

	await expect(toast(page, "Récurrence supprimée")).toBeVisible();
	await expect(drawer).toBeHidden();
	// The deleted bill's drawer read answers NOT_FOUND without a toast.
	await expect(toast(page, "Cette ressource n'existe pas.")).toHaveCount(0);
	await expect(page).toHaveURL(/\/bills\?view=all&q=[^&]+&sort=name$/u);
	await expect(page.getByRole("heading", { name: "Aucun résultat" })).toBeVisible();
});

test("a search of digits alone, which the router reads as a number, still filters the table", async ({
	page,
	api,
}) => {
	const account = await openAccount(api);
	const digits = String(Math.floor(Math.random() * 9e11) + 1e11);
	const name = `${uniqueName("Contrat")} ${digits}`;
	await declare(api, account.id, name, "12,00", -3);
	await declare(api, account.id, uniqueName("Contrat"), "12,00", -3);

	await page.goto(`${ALL}&q=${digits}`);

	await expect(page.getByRole("heading", { level: 1, name: "Factures" })).toBeVisible();
	await expect.poll(() => names(page)).toEqual([name]);
});

test("« Activer les transactions récurrentes » off takes « Factures », its pages and « À venir » away, and on brings them back", async ({
	page,
	request,
}) => {
	const rail = page.getByRole("navigation", { name: "Navigation principale" });
	const toggle = page.getByRole("switch", { name: "Activer les transactions récurrentes" });

	try {
		await page.goto("/settings/recurring");
		await expect(toggle).toBeChecked();
		await expect(toggle).toHaveAccessibleDescription(/afficher les transactions projetées/u);
		await toggle.click();
		await expect(toast(page, "Paramètres des transactions récurrentes mis à jour")).toBeVisible();
		await expect(toggle).not.toBeChecked();
		await expect(page.getByRole("button", { name: "Identifier les modèles" })).toHaveCount(0);
		await expect(page.getByRole("button", { name: "Nettoyer les obsolètes" })).toHaveCount(0);
		await expect(rail.getByRole("link", { name: "Factures", exact: true })).toHaveCount(0);

		await page.goto(PAGE);
		await expect(page).toHaveURL(/\/$/u);

		await page.goto("/transactions");
		await expect(page.getByRole("heading", { level: 1, name: "Opérations" })).toBeVisible();
		await expect(page.getByRole("tab", { name: "À venir" })).toHaveCount(0);

		await page.goto("/settings/recurring");
		await toggle.click();
		await expect(toggle).toBeChecked();
		await expect(page.getByRole("button", { name: "Identifier les modèles" })).toBeVisible();
		await rail.getByRole("link", { name: "Factures", exact: true }).click();
		await expect(page.getByRole("heading", { level: 1, name: "Factures" })).toBeVisible();
	} finally {
		// One database serves the whole run: every later test needs the bills.
		expect((await request.put("/api/recurring/settings", { data: { enabled: true } })).ok()).toBe(
			true,
		);
	}
});
