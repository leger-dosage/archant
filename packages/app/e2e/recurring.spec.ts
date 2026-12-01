import type { Api } from "./fixtures.ts";
import type { Page } from "@playwright/test";

import { daysAgo, euros, expect, test, typed, uniqueName } from "./fixtures.ts";

// Stories 9.2, 23.1 and 23.5: recurring transactions, listed since Story
// 23.5 in « Toutes les factures » at `/bills?view=all`, detected and cleaned
// from « Réglages › Transactions récurrentes ». One database serves the whole
// run and detection reads every account, so each test finds its rows by a
// label no other test uses.

const PAGE = "/bills?view=all";

const SETTINGS = "/settings/recurring";

const table = (page: Page) => page.getByRole("table", { name: "Toutes les factures" });

const row = (page: Page, label: string) => table(page).getByRole("row").filter({ hasText: label });

const suggestions = (page: Page) =>
	page.getByRole("table", { name: "Nouvelles factures possibles" });

const suggestion = (page: Page, label: string) =>
	suggestions(page).getByRole("row").filter({ hasText: label });

/** Story 12.4: a row's status badge, by its status. */
const badge = (page: Page, label: string, status: string) =>
	row(page, label).locator(`[data-slot="status-badge"][data-status="${status}"]`);

const toast = (page: Page, text: string | RegExp) =>
	page.locator("[data-sonner-toast]").filter({ hasText: text });

const dayMonth = new Intl.DateTimeFormat("fr-FR", {
	day: "numeric",
	month: "long",
	timeZone: "UTC",
});

/** `2026-10-05` as « 5 octobre », as « Prochaine échéance » writes an occurrence's date. */
const spelled = (iso: string) => dayMonth.format(new Date(`${iso}T00:00:00Z`));

/** `iso` moved by `months` calendar months, on `day` of that month. */
function onDay(iso: string, months: number, day: number): string {
	const date = new Date(Date.parse(`${iso.slice(0, 7)}-01T00:00:00Z`));
	date.setUTCMonth(date.getUTCMonth() + months);
	date.setUTCDate(day);

	return date.toISOString().slice(0, 10);
}

/**
 * Three rows on `day` (1 to 28) of the three latest months that have had
 * it, and the next expected date: that day a month after the latest.
 */
function monthly(day: number): { dates: string[]; next: string } {
	const today = daysAgo(0);
	const latest = onDay(today, Number(today.slice(8, 10)) >= day ? 0 : -1, day);

	return {
		dates: [onDay(latest, -2, day), onDay(latest, -1, day), latest],
		next: onDay(latest, 1, day),
	};
}

async function openAccount(api: Api) {
	return api.openAccount({ name: uniqueName("Compte"), openingDate: daysAgo(120) });
}

/** Three monthly rows of `label`, one amount each when `amount` lists three. */
async function addMonthly(
	api: Api,
	accountId: string,
	label: string,
	amount: string | readonly string[],
	day: number,
) {
	const { dates, next } = monthly(day);

	await Promise.all(
		dates.map((date, index) =>
			api.addTransaction(accountId, {
				date,
				label,
				amount: typeof amount === "string" ? amount : amount[index]!,
			}),
		),
	);

	return next;
}

/** Adds a suggestion to the followed series, as its « Ajouter la facture » does. */
async function addSuggestion(page: Page, label: string) {
	await suggestion(page, label).getByRole("button", { name: "Ajouter la facture" }).click();
	await expect(toast(page, "Facture ajoutée à vos récurrences").first()).toBeVisible();
	await expect(suggestion(page, label)).toHaveCount(0);
}

const openMenu = (page: Page, label: string) =>
	row(page, label)
		.getByRole("button", { name: `Actions pour ${label}` })
		.click();

/** Runs detection from the settings page, which lists the suggestions it found. */
async function detect(page: Page) {
	await settings(page);
	await page.getByRole("button", { name: "Identifier les modèles" }).click();
	await expect(toast(page, /récurrences? détectées?/u).first()).toBeVisible();
}

async function settings(page: Page) {
	if (!page.url().endsWith(SETTINGS)) {
		await page.goto(SETTINGS);
	}

	await expect(
		page.getByRole("heading", { level: 1, name: "Transactions récurrentes" }),
	).toBeVisible();
}

async function visit(page: Page) {
	await page.goto(PAGE);
	await expect(page.getByRole("heading", { level: 1, name: "Factures" })).toBeVisible();
	await expect(table(page).or(page.getByText("Aucun résultat")).first()).toBeVisible();
}

test("« Détecter » offers monthly rows as possible bills, with their amount and how often they were seen", async ({
	page,
	api,
}) => {
	const account = await openAccount(api);
	const label = uniqueName("Abonnement");
	await addMonthly(api, account.id, label, "-13,99", 5);

	await detect(page);

	const strip = page.getByRole("region", { name: "Nouvelles factures possibles" });
	await expect(strip).toBeVisible();
	await expect(suggestion(page, label)).toContainText(euros(-1399));
	await expect(suggestion(page, label)).toContainText("Vue 3 fois");
	await expect(suggestion(page, label).getByRole("button")).toHaveText([
		"Ce n'est pas une facture",
		"Ajouter la facture",
	]);
	// A suggestion is no followed series yet.
	await visit(page);
	await expect(row(page, label)).toHaveCount(0);
});

test("« Ajouter la facture » lists a suggestion with its type, frequency, amount and next date, by next date", async ({
	page,
	api,
}) => {
	const account = await openAccount(api);
	const early = uniqueName("Abonnement");
	const late = uniqueName("Facture");
	const earlyNext = await addMonthly(api, account.id, early, "-13,99", 5);
	const lateNext = await addMonthly(api, account.id, late, "-65,00", 20);

	await detect(page);
	await addSuggestion(page, early);
	await addSuggestion(page, late);
	await visit(page);

	const first = row(page, early);
	await expect(first).toContainText("Mensuelle");
	await expect(first).toContainText(euros(-1399));
	// A monthly bill's equivalent is its own amount: not said twice.
	await expect(first).not.toContainText("/mois");
	// History paid by its rows, the next date is the open occurrence to come.
	await expect(first).toContainText(`À payer le ${spelled(earlyNext)}`);
	await expect(first).toContainText("Active");
	await expect(
		badge(page, early, "recurringActive").locator("svg.lucide-circle-check"),
	).toBeVisible();
	// The name's letter icon.
	const icons = first.locator('[data-slot="tinted-icon"]');
	await expect(icons).toHaveCount(1);
	await expect(icons.first()).toHaveText(early.charAt(0).toLocaleUpperCase("fr"));
	await expect(row(page, late)).toContainText(euros(-6500));
	await expect(row(page, late)).toContainText(`À payer le ${spelled(lateNext)}`);

	const labels = await table(page).getByRole("row").allInnerTexts();
	const at = (label: string) => labels.findIndex((text) => text.includes(label));
	expect(at(early)).toBeGreaterThan(0);
	expect(at(late)).toBeGreaterThan(0);
	expect(at(early) < at(late)).toBe(earlyNext < lateNext);
});

test("an amount that moves by a few cents reads as its range in the suggestion, and as its amount once followed", async ({
	page,
	api,
}) => {
	const account = await openAccount(api);
	const label = uniqueName("Prêt");
	await addMonthly(api, account.id, label, ["-571,29", "-571,36", "-571,22"], 7);

	await detect(page);

	const range = `varie de ${euros(57_122)} à ${euros(57_136)}`;
	await expect(suggestion(page, label)).toContainText(range);

	await addSuggestion(page, label);
	await visit(page);

	// Sure's `all.html.erb` shows the latest amount; the band stays for the drawer.
	await expect(row(page, label)).toContainText(euros(-57_122));
	await expect(row(page, label)).not.toContainText("varie de");
});

test("« Ce n'est pas une facture » removes a suggestion for good", async ({ page, api }) => {
	const account = await openAccount(api);
	const label = uniqueName("Salle de sport");
	await addMonthly(api, account.id, label, "-29,90", 8);

	await detect(page);
	await suggestion(page, label).getByRole("button", { name: "Ce n'est pas une facture" }).click();

	await expect(toast(page, "Écartée. Elle ne sera plus proposée.")).toBeVisible();
	await expect(suggestion(page, label)).toHaveCount(0);

	await detect(page);
	await page.reload();
	await settings(page);
	await expect(suggestion(page, label)).toHaveCount(0);
	// Dismissed, it is ended: « Terminée » lists it, never as a bill to pay.
	await page.goto(`${PAGE}&status=ended&q=${encodeURIComponent(label)}`);
	await expect(row(page, label)).toContainText("Terminée");
	await page.goto(`${PAGE}&status=overdue&q=${encodeURIComponent(label)}`);
	await expect(page.getByText("Aucun résultat")).toBeVisible();
});

test("« Mettre en pause » shows « En pause », and « Reprendre » « Active » again", async ({
	page,
	api,
}) => {
	const account = await openAccount(api);
	const label = uniqueName("Assurance");
	await addMonthly(api, account.id, label, "-32,50", 12);

	await detect(page);
	await addSuggestion(page, label);
	await visit(page);

	await openMenu(page, label);
	await page.getByRole("menuitem", { name: "Mettre en pause" }).click();

	await expect(toast(page, "Récurrence mise en pause")).toBeVisible();
	await expect(row(page, label)).toContainText("En pause");
	await expect(
		badge(page, label, "recurringInactive").locator("svg.lucide-circle-pause"),
	).toBeVisible();

	await openMenu(page, label);
	await page.getByRole("menuitem", { name: "Reprendre" }).click();

	await expect(toast(page, "Récurrence reprise")).toBeVisible();
	await expect(row(page, label)).toContainText("Active");
	await expect(row(page, label)).not.toContainText("En pause");
});

test("« Supprimer » asks first, then the series is gone and detection never offers it again", async ({
	page,
	api,
}) => {
	const account = await openAccount(api);
	const label = uniqueName("Musique");
	await addMonthly(api, account.id, label, "-10,99", 9);

	await detect(page);
	await addSuggestion(page, label);
	await visit(page);
	await openMenu(page, label);
	await page.getByRole("menuitem", { name: "Supprimer" }).click();

	const dialog = page.getByRole("alertdialog");
	await expect(dialog).toContainText(`Supprimer « ${label} » ?`);
	await expect(dialog.getByRole("button", { name: "Annuler" })).toBeFocused();
	await dialog.getByRole("button", { name: "Supprimer" }).click();

	await expect(dialog).toBeHidden();
	await expect(toast(page, "Récurrence supprimée")).toBeVisible();
	// A detected series is ended, so it leaves « Factures en cours », Sure's
	// #4581, and « Terminée » holds it.
	await expect(row(page, label)).toHaveCount(0);

	await detect(page);

	await expect(suggestion(page, label)).toHaveCount(0);
	await page.goto(`${PAGE}&status=ended`);
	await expect(row(page, label)).toContainText("Terminée");
});

test("a detected income is offered as a possible income in the settings, never as a bill", async ({
	page,
	api,
}) => {
	const account = await openAccount(api);
	const label = uniqueName("Salaire");
	await addMonthly(api, account.id, label, "2 400,00", 3);

	await detect(page);

	const strip = page.getByRole("table", { name: "Nouveaux revenus possibles" });
	const offered = strip.getByRole("row").filter({ hasText: label });
	await expect(offered.getByRole("button")).toHaveText([
		"Ce n'est pas un revenu",
		"Ajouter le revenu",
	]);
	await expect(suggestion(page, label)).toHaveCount(0);
	await page.goto("/bills");
	await expect(page.getByRole("heading", { level: 1, name: "Factures" })).toBeVisible();
	await expect(page.getByText(label)).toHaveCount(0);

	await page.goto(SETTINGS);
	await offered.getByRole("button", { name: "Ajouter le revenu" }).click();
	await expect(toast(page, "Revenu ajouté à vos récurrences")).toBeVisible();
});

test("« Nettoyer les obsolètes » sits beside « Identifier les modèles » and says what it retired", async ({
	page,
	api,
}) => {
	const account = await openAccount(api);
	await api.addRecurring(
		await api.addTransaction(account.id, {
			date: daysAgo(1),
			label: uniqueName("Nettoyage"),
			amount: "-5,00",
		}),
	);

	await settings(page);
	await page.getByRole("button", { name: "Nettoyer les obsolètes" }).click();

	await expect(
		toast(page, /^Aucune récurrence obsolète$|récurrences? devenues? inactives?$/u),
	).toBeVisible();
	await expect(page.getByRole("button", { name: "Identifier les modèles" })).toBeVisible();
});

test("« Nettoyer les obsolètes » marks a manual series unpaid for six months inactive", async ({
	page,
	api,
}) => {
	const account = await api.openAccount({ name: uniqueName("Compte"), openingDate: daysAgo(400) });
	const label = uniqueName("Ancien abonnement");
	await api.addRecurring(
		await api.addTransaction(account.id, { date: daysAgo(200), label, amount: "-7,00" }),
	);

	await settings(page);
	await page.getByRole("button", { name: "Nettoyer les obsolètes" }).click();

	await expect(toast(page, /^\d+ récurrences? devenues? inactives?$/u)).toBeVisible();
	await visit(page);
	await expect(badge(page, label, "recurringInactive")).toBeVisible();
});

test("« Ajouter aux récurrences » in the sheet lists the transaction as active and manual", async ({
	page,
	api,
}) => {
	const account = await openAccount(api);
	const label = uniqueName("Cotisation");
	await api.addTransaction(account.id, { date: daysAgo(3), label, amount: "-15,00" });

	await page.goto(`/transactions?q=${encodeURIComponent(label)}`);
	await page
		.getByRole("main")
		.getByRole("listitem")
		.filter({ hasText: label })
		.locator("button[data-transaction-id]")
		.click();
	const sheet = page.getByRole("dialog", { name: "Modifier l'opération" });
	await sheet.getByRole("button", { name: "Ajouter aux récurrences" }).click();
	await expect(toast(page, "Opération ajoutée aux récurrences")).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(sheet).toBeHidden();
	// The list follows the new series without a reload.
	await expect(
		page
			.getByRole("main")
			.getByRole("listitem")
			.filter({ hasText: label })
			.locator('[data-slot="status-badge"]'),
	).toHaveText("Récurrent");

	await visit(page);
	await expect(row(page, label)).toContainText("Active");
	await expect(row(page, label)).toContainText("Ajoutée à la main");
	await expect(row(page, label)).toContainText("Mensuelle");
	// Two neutral badges: a manual series is no alarm.
	await expect(row(page, label).locator('[data-slot="status-badge"]')).toHaveCount(2);
	await expect(badge(page, label, "recurringManual").locator("svg.lucide-hand")).toBeVisible();
	await Promise.all(
		["recurringActive", "recurringManual"].map((status) =>
			expect(badge(page, label, status)).toHaveClass(/\bbg-badge\b/u),
		),
	);

	await detect(page);
	await visit(page);
	await expect(row(page, label)).toContainText("Active");
	await expect(row(page, label)).toContainText("Ajoutée à la main");
});

async function openSheet(page: Page, label: string) {
	await page.goto(`/transactions?q=${encodeURIComponent(label)}`);
	await page
		.getByRole("main")
		.getByRole("listitem")
		.filter({ hasText: label })
		.locator("button[data-transaction-id]")
		.first()
		.click();

	return page.getByRole("dialog", { name: "Modifier l'opération" });
}

test("the sheet names a transaction's suggested series and links to its drawer, and offers to add one otherwise", async ({
	page,
	api,
}) => {
	const account = await openAccount(api);
	const label = uniqueName("Abonnement");
	const single = uniqueName("Achat");
	await addMonthly(api, account.id, label, "-9,99", 7);
	await api.addTransaction(account.id, { date: daysAgo(2), label: single, amount: "-24,00" });

	await detect(page);

	const sheet = await openSheet(page, label);
	await expect(sheet).toContainText(`Cette opération fait partie de la récurrence « ${label} ».`);
	await expect(sheet.getByRole("button", { name: "Ajouter aux récurrences" })).toHaveCount(0);
	await sheet.getByRole("link", { name: "Voir la facture" }).click();
	await expect(page).toHaveURL(/\/bills\/[^/?]+$/u);
	const drawer = page.getByRole("dialog", { name: label });
	await expect(drawer.getByRole("region", { name: "Prochain paiement" })).toBeVisible();
	// A suggestion is added or dismissed there, never edited, paused or deleted.
	await expect(drawer.getByRole("button", { name: "Ajouter la facture" })).toBeVisible();
	await expect(drawer.getByRole("button", { name: `Actions pour ${label}` })).toHaveCount(0);
	await drawer.getByRole("button", { name: "Ce n'est pas une facture" }).click();
	await expect(toast(page, "Écartée. Elle ne sera plus proposée.")).toBeVisible();
	// Ended, a detected series has nothing left to delete.
	await drawer.getByRole("button", { name: `Actions pour ${label}` }).click();
	await expect(page.getByRole("menu").getByRole("menuitem")).toHaveText([
		"Modifier la facture",
		"Reprendre",
	]);
	await page.keyboard.press("Escape");
	// The menu's exit leaves the drawer hidden to assistive technology until it ends.
	await expect(page.getByRole("menu")).toBeHidden();
	await page.keyboard.press("Escape");
	await expect(drawer).toBeHidden();

	const other = await openSheet(page, single);
	await expect(other.getByRole("button", { name: "Ajouter aux récurrences" })).toBeVisible();
	await expect(other).not.toContainText("fait partie de la récurrence");
});

// Story 23.2: bills and incomes declared by hand, and their schedules.

const billDialog = (page: Page, name: string | RegExp) => page.getByRole("dialog", { name });

/** Picks `option` in the dialog's select labelled `label`. */
async function choose(
	page: Page,
	dialog: ReturnType<typeof billDialog>,
	label: string,
	option: string,
) {
	await dialog.getByRole("combobox", { name: label }).click();
	await page.getByRole("option", { name: option, exact: true }).click();
}

test("a one-off bill keeps its overdue date until moved to its new date", async ({ page }) => {
	const name = uniqueName("Frais d'inscription");
	const original = daysAgo(8);
	const moved = daysAgo(-4);
	await visit(page);
	await page.getByRole("button", { name: "Ajouter une facture" }).click();
	const dialog = billDialog(page, "Ajouter une facture");
	await dialog.getByLabel("Nom").fill(name);
	await dialog.getByLabel("Montant").fill("84,20");
	await dialog.getByLabel("Prochaine échéance").fill(typed(original));
	await choose(page, dialog, "Fréquence", "Une seule fois");
	await dialog.getByRole("button", { name: "Enregistrer la facture" }).click();

	await expect(row(page, name)).toContainText("Une seule fois");
	await expect(row(page, name)).toContainText("retard");
	await expect(row(page, name)).not.toContainText("/mois");

	await openMenu(page, name);
	await page.getByRole("menuitem", { name: "Modifier" }).click();
	const edit = billDialog(page, `Modifier ${name}`);
	const date = edit.getByLabel("Date d'échéance");
	await expect(date).toHaveValue(typed(original));
	await date.clear();
	await date.pressSequentially(typed(moved));
	await edit.getByRole("button", { name: "Enregistrer la facture" }).click();
	await expect(edit).toBeHidden();
	await expect(row(page, name)).toContainText(spelled(moved));
	await expect(row(page, name)).not.toContainText(spelled(original));
});

test("« Ajouter une facture » declares a quarterly bill, listed active and manual, due on its first date", async ({
	page,
	api,
}) => {
	const account = await openAccount(api);
	const name = uniqueName("Eau");
	const due = daysAgo(-20);

	await visit(page);
	await page.getByRole("button", { name: "Ajouter une facture" }).click();
	const dialog = billDialog(page, "Ajouter une facture");
	await dialog.getByLabel("Nom").fill(name);
	await dialog.getByLabel("Montant").fill("84,20");
	await dialog.getByLabel("Prochaine échéance").fill(typed(due));
	await choose(page, dialog, "Payée depuis", account.name);
	await choose(page, dialog, "Fréquence", "Trimestrielle");
	await dialog.getByLabel("Lien de paiement").fill("eau.example/payer");
	await dialog.getByRole("button", { name: "Enregistrer la facture" }).click();

	await expect(toast(page, "Facture ajoutée")).toBeVisible();
	await expect(dialog).toBeHidden();
	await expect(row(page, name)).toContainText(euros(-8420));
	// 84,20 € four times a year, a month's twelfth of it.
	await expect(row(page, name)).toContainText(`${euros(2807)}/mois`);
	await expect(row(page, name)).toContainText("Trimestrielle");
	await expect(row(page, name)).toContainText(`À payer le ${spelled(due)}`);
	await expect(row(page, name)).toContainText("Active");
	await expect(row(page, name)).toContainText("Ajoutée à la main");

	await openMenu(page, name);
	await page.getByRole("menuitem", { name: "Modifier" }).click();
	const edit = billDialog(page, `Modifier ${name}`);
	await expect(edit.getByRole("combobox", { name: "Fréquence" })).toHaveText("Trimestrielle");
	await expect(edit.getByLabel("Lien de paiement")).toHaveValue("https://eau.example/payer");
});

test("« N'importe quel compte » declares a bill paid from any account, listed on « Factures »", async ({
	page,
}) => {
	const name = uniqueName("Électricité");

	await visit(page);
	await page.getByRole("button", { name: "Ajouter une facture" }).click();
	const dialog = billDialog(page, "Ajouter une facture");
	await expect(dialog.getByRole("combobox", { name: "Payée depuis" })).toHaveText(
		"N'importe quel compte",
	);
	await dialog.getByLabel("Nom").fill(name);
	await dialog.getByLabel("Montant").fill("12,00");
	await dialog.getByLabel("Prochaine échéance").fill(typed(daysAgo(-5)));
	await dialog.getByRole("button", { name: "Enregistrer la facture" }).click();

	await expect(toast(page, "Facture ajoutée")).toBeVisible();
	await expect(row(page, name)).toContainText(euros(-1200));

	await page.goto("/bills");
	await expect(page.getByRole("heading", { level: 1, name: "Factures" })).toBeVisible();
	await expect(
		page.locator('[data-slot="inset-group"]').getByRole("link").filter({ hasText: name }).first(),
	).toContainText(euros(1200));

	await page.goto(PAGE);
	await openMenu(page, name);
	await page.getByRole("menuitem", { name: "Modifier" }).click();
	await expect(
		billDialog(page, `Modifier ${name}`).getByRole("combobox", { name: "Payée depuis" }),
	).toHaveText("N'importe quel compte");
});

test("« Modifier » moves a bill to « N'importe quel compte »", async ({ page, api }) => {
	const account = await openAccount(api);
	const name = uniqueName("Gaz");
	await api.declareBill({ name, amount: "45,00", accountId: account.id, firstDueOn: daysAgo(-5) });

	await visit(page);
	await openMenu(page, name);
	await page.getByRole("menuitem", { name: "Modifier" }).click();
	const dialog = billDialog(page, `Modifier ${name}`);
	await expect(dialog.getByRole("combobox", { name: "Payée depuis" })).toHaveText(account.name);
	await choose(page, dialog, "Payée depuis", "N'importe quel compte");
	await dialog.getByRole("button", { name: "Enregistrer la facture" }).click();

	await expect(toast(page, "Facture mise à jour")).toBeVisible();
	await expect(dialog).toBeHidden();
	await openMenu(page, name);
	await page.getByRole("menuitem", { name: "Modifier" }).click();
	await expect(dialog.getByRole("combobox", { name: "Payée depuis" })).toHaveText(
		"N'importe quel compte",
	);
});

test("« Ajouter un revenu » declares an income, positive, without a link or autopay", async ({
	page,
	api,
}) => {
	const account = await openAccount(api);
	const name = uniqueName("Salaire");

	await visit(page);
	await page.getByRole("button", { name: "Ajouter un revenu" }).click();
	const dialog = billDialog(page, "Ajouter un revenu");
	await expect(dialog.getByRole("combobox", { name: "Fréquence de versement" })).toHaveText(
		"Toutes les 2 semaines",
	);
	await expect(dialog.getByLabel("Lien de paiement")).toHaveCount(0);
	await expect(dialog.getByLabel("Paiement automatique")).toHaveCount(0);
	await dialog.getByLabel("Source").fill(name);
	await dialog.getByLabel("Montant par paie").fill("2 500,00");
	await dialog.getByLabel("Prochaine paie").fill(typed(daysAgo(-5)));
	await choose(page, dialog, "Versé sur", account.name);
	await choose(page, dialog, "Fréquence de versement", "Mensuelle");
	await dialog.getByRole("button", { name: "Enregistrer le revenu" }).click();

	await expect(toast(page, "Revenu ajouté")).toBeVisible();
	await expect(row(page, name)).toContainText(`+${euros(250_000)}`);
});

test("a deposit seen twice is offered as a starting point, and choosing it fills the form", async ({
	page,
	api,
}) => {
	const account = await openAccount(api);
	const label = uniqueName("Loyer perçu");
	const last = daysAgo(3);
	// Far above any other deposit of the run: income starting points come largest first.
	await api.addTransaction(account.id, { date: daysAgo(33), label, amount: "900 000,00" });
	await api.addTransaction(account.id, { date: last, label, amount: "900 000,00" });

	await visit(page);
	await page.getByRole("button", { name: "Ajouter un revenu" }).click();
	const dialog = billDialog(page, "Ajouter un revenu");
	const starts = dialog.getByRole("region", {
		name: "Partir d'un versement récurrent que nous avons repéré",
	});
	await expect(starts.getByRole("button").first()).toContainText(label);
	await expect(starts.getByRole("button").first()).toContainText("2×");
	await starts.getByRole("button", { name: new RegExp(label, "u") }).click();

	await expect(starts).toBeHidden();
	await expect(dialog.getByLabel("Source")).toHaveValue(label);
	await expect(dialog.getByLabel("Montant par paie")).toHaveValue("900000,00");
	await expect(dialog.getByRole("combobox", { name: "Versé sur" })).toHaveText(account.name);
	await dialog.getByRole("button", { name: "Enregistrer le revenu" }).click();

	await expect(toast(page, "Revenu ajouté")).toBeVisible();
	await expect(row(page, label)).toContainText(`+${euros(90_000_000)}`);
});

test("« Rechercher dans toutes vos transactions » finds a charge seen once, and choosing it fills the form", async ({
	page,
	api,
}) => {
	const account = await openAccount(api);
	const label = uniqueName("PRLV GARDE MEUBLE");
	const merchant = await api.createMerchant(uniqueName("Garde-meuble"));
	const charge = await api.addTransaction(account.id, {
		date: daysAgo(40),
		label,
		amount: "-45,00",
	});
	await api.setMerchant([charge], merchant.id);
	// A closed account's charges are listed, as Sure's: the form, which offers
	// active accounts only, then pays it from any account.
	await api.deactivateAccount(account.id);

	await visit(page);
	await page.getByRole("button", { name: "Ajouter une facture" }).click();
	const form = billDialog(page, "Ajouter une facture");
	await expect(form).toContainText("Vous ne trouvez pas ce que vous cherchez ?");
	await form.getByRole("button", { name: "Rechercher dans toutes vos transactions" }).click();

	const picker = billDialog(page, "Trouver une transaction pour démarrer");
	await picker
		.getByRole("searchbox", { name: "Rechercher par nom, remarque ou marchand" })
		.fill("zzz-nothing");
	await picker.getByRole("searchbox").press("Enter");
	await expect(picker).toContainText("Aucun résultat pour « zzz-nothing ».");
	await picker.getByRole("searchbox").fill(label);
	await picker.getByRole("searchbox").press("Enter");
	const found = picker.getByRole("button", { name: new RegExp(label, "u") });
	await expect(found).toContainText(account.name);
	await expect(found).toContainText(euros(4500));
	await found.click();

	// The merchant's name, else the label, as Sure's `prefill_recurring_from_entry`.
	await expect(form.getByLabel("Nom")).toHaveValue(merchant.name);
	await expect(form.getByLabel("Montant")).toHaveValue("45,00");
	await expect(form.getByRole("combobox", { name: "Payée depuis" })).toHaveText(
		"N'importe quel compte",
	);
	await expect(form.getByRole("button", { name: "Partir d'une autre transaction" })).toBeVisible();
	await form.getByRole("button", { name: "Enregistrer la facture" }).click();

	await expect(toast(page, "Facture ajoutée")).toBeVisible();
	await expect(row(page, merchant.name)).toContainText(euros(-4500));
});

test("« Créer une facture » in the sheet opens the declare dialog filled from the transaction", async ({
	page,
	api,
}) => {
	const account = await openAccount(api);
	const label = uniqueName("Assurance");
	await api.addTransaction(account.id, { date: daysAgo(4), label, amount: "-32,50" });

	const sheet = await openSheet(page, label);
	await expect(sheet.getByRole("button", { name: "Ajouter aux récurrences" })).toBeVisible();
	await sheet.getByRole("button", { name: "Créer une facture" }).click();
	const dialog = billDialog(page, "Ajouter une facture");
	await expect(dialog.getByLabel("Nom")).toHaveValue(label);
	await expect(dialog.getByLabel("Montant")).toHaveValue("32,50");
	await expect(dialog.getByRole("combobox", { name: "Payée depuis" })).toHaveText(account.name);
	// Its day from today on: next month's, four days ago this month.
	await expect(dialog.getByLabel("Prochaine échéance")).not.toHaveValue("");
	await choose(page, dialog, "Fréquence", "Annuelle");
	// A search in the picker submits its own form, never the sheet's.
	await dialog.getByRole("button", { name: "Partir d'une autre transaction" }).click();
	const picker = billDialog(page, "Trouver une transaction pour démarrer");
	await picker.getByRole("searchbox").fill(label);
	await picker.getByRole("searchbox").press("Enter");
	await expect(picker.getByRole("button", { name: new RegExp(label, "u") })).toBeVisible();
	await picker.getByRole("button", { name: "Revenir au formulaire" }).click();
	await expect(dialog.getByRole("combobox", { name: "Fréquence" })).toHaveText("Annuelle");
	await dialog.getByRole("button", { name: "Enregistrer la facture" }).click();

	await expect(toast(page, "Facture ajoutée")).toBeVisible();
	await expect(dialog).toBeHidden();
	await expect(sheet).toContainText(`Cette opération fait partie de la récurrence « ${label} ».`);

	await page.keyboard.press("Escape");
	await visit(page);
	await expect(row(page, label)).toContainText(euros(-3250));
});

test("« Modifier » sets a cadence by hand, reads it back, and returns it to its preset", async ({
	page,
	api,
}) => {
	const account = await openAccount(api);
	const name = uniqueName("Électricité");
	await api.declareBill({
		name,
		amount: "65,00",
		accountId: account.id,
		firstDueOn: daysAgo(-10),
	});

	await visit(page);
	const edit = async () => {
		await openMenu(page, name);
		await page.getByRole("menuitem", { name: "Modifier" }).click();

		return billDialog(page, `Modifier ${name}`);
	};

	let dialog = await edit();
	await expect(dialog.getByRole("combobox", { name: "Fréquence" })).toHaveText("Mensuelle");
	await choose(page, dialog, "Fréquence", "Trimestrielle");
	await dialog.getByRole("button", { name: "Enregistrer la facture" }).click();
	await expect(toast(page, "Facture mise à jour")).toBeVisible();
	await expect(dialog).toBeHidden();

	dialog = await edit();
	await expect(dialog.getByRole("combobox", { name: "Fréquence" })).toHaveText("Trimestrielle");
	await choose(page, dialog, "Fréquence", "Intervalle personnalisé");
	await dialog.getByLabel("Intervalle").fill("4");
	await choose(page, dialog, "Unité", "mois");
	await dialog.getByRole("button", { name: "Enregistrer la facture" }).click();
	await expect(dialog).toBeHidden();

	dialog = await edit();
	await expect(dialog.getByRole("combobox", { name: "Fréquence" })).toHaveText(
		"Intervalle personnalisé",
	);
	await expect(dialog.getByLabel("Intervalle")).toHaveValue("4");
	await choose(page, dialog, "Fréquence", "Mensuelle");
	await dialog.getByRole("button", { name: "Enregistrer la facture" }).click();
	await expect(dialog).toBeHidden();

	dialog = await edit();
	await expect(dialog.getByRole("combobox", { name: "Fréquence" })).toHaveText("Mensuelle");

	// A typed name is what the list shows.
	const renamed = uniqueName("Électricité maison");
	await dialog.getByLabel("Nom").fill(renamed);
	await dialog.getByRole("button", { name: "Enregistrer la facture" }).click();
	await expect(dialog).toBeHidden();
	await expect(row(page, renamed)).toContainText(euros(-6500));
	await expect(row(page, name)).toHaveCount(0);
});

test("a link that is not http or https is refused on its field", async ({ page, api }) => {
	const account = await openAccount(api);
	const name = uniqueName("Internet");
	await api.declareBill({ name, amount: "29,99", accountId: account.id, firstDueOn: daysAgo(-3) });

	await visit(page);
	await openMenu(page, name);
	await page.getByRole("menuitem", { name: "Modifier" }).click();
	const dialog = billDialog(page, `Modifier ${name}`);
	await dialog.getByLabel("Lien de paiement").fill("ftp://box.example");
	await dialog.getByRole("button", { name: "Enregistrer la facture" }).click();

	await expect(dialog.getByLabel("Lien de paiement")).toHaveAttribute("aria-invalid", "true");
	await expect(dialog).toContainText(
		"Lien invalide : une adresse http ou https. Exemple : banque.fr/payer.",
	);
});

/** `iso` a month later, its day clamped to that month's end, as the schedule's monthly rule. */
function nextMonth(iso: string): string {
	const year = Number(iso.slice(0, 4));
	const month = Number(iso.slice(5, 7));
	const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();

	return new Date(Date.UTC(year, month, Math.min(Number(iso.slice(8, 10)), lastDay)))
		.toISOString()
		.slice(0, 10);
}

test("a paid transaction's sheet names the occurrence it pays, and the list shows the next one, then « Payée » once paused", async ({
	page,
	api,
}) => {
	const account = await openAccount(api);
	const name = uniqueName("Prêt");
	const due = daysAgo(1);
	await api.declareBill({ name, amount: "571,29", accountId: account.id, firstDueOn: due });
	await api.addTransaction(account.id, { date: due, label: name, amount: "-571,29" });
	await api.detectRecurring();

	const sheet = await openSheet(page, name);
	await expect(sheet).toContainText(`Paie l'échéance du ${spelled(due)} de ${name}`);
	await page.keyboard.press("Escape");

	await visit(page);
	await expect(row(page, name)).toContainText(`À payer le ${spelled(nextMonth(due))}`);
	// Its next one is open, so it is not « Payée ».
	await page.goto(`${PAGE}&status=paid&q=${encodeURIComponent(name)}`);
	await expect(page.getByText("Aucun résultat")).toBeVisible();
	await visit(page);

	// Paused, it keeps only the occurrence it paid.
	await openMenu(page, name);
	await page.getByRole("menuitem", { name: "Mettre en pause" }).click();
	await expect(toast(page, "Récurrence mise en pause")).toBeVisible();
	await expect(row(page, name)).toContainText("Payée");
	await page.goto(`${PAGE}&status=paid&q=${encodeURIComponent(name)}`);
	await expect(row(page, name)).toBeVisible();
});

test("an occurrence nothing pays reads how many days late it is past its grace days", async ({
	page,
	api,
}) => {
	const account = await openAccount(api);
	const name = uniqueName("Eau");
	await api.declareBill({ name, amount: "84,20", accountId: account.id, firstDueOn: daysAgo(10) });

	await visit(page);

	// In « Prochaine échéance », Sure's one date: no second column contradicts it.
	await expect(row(page, name)).toContainText("10 jours de retard");
	await expect(table(page).getByRole("columnheader")).toHaveText([
		"Nom",
		"Type",
		"Fréquence",
		"Montant",
		"Prochaine échéance",
		"Statut",
		"Actions",
	]);
	await page.goto(`${PAGE}&status=overdue&q=${encodeURIComponent(name)}`);
	await expect(row(page, name)).toBeVisible();
});

// Story 23.5: « Réglages › Transactions récurrentes », and the old address.

test("« Transactions récurrentes » in the settings says when detection runs, and leads to every bill", async ({
	page,
}) => {
	await page.goto("/settings/categories");
	await page
		.getByRole("navigation", { name: "Réglages" })
		.getByRole("link", { name: "Transactions récurrentes" })
		.click();
	await expect(page).toHaveURL(/\/settings\/recurring$/u);
	await settings(page);

	const info = page.getByRole("region", { name: "Détection automatique des modèles" });
	await expect(info).toContainText("après un import ou son annulation");
	await expect(info).toContainText("après la synchronisation d'une banque");
	await expect(info).toContainText("à la première visite");
	await expect(page.getByRole("button", { name: "Identifier les modèles" })).toBeVisible();
	await expect(page.getByRole("button", { name: "Nettoyer les obsolètes" })).toBeVisible();

	await page.getByRole("link", { name: "Ouvrir toutes les factures" }).click();
	await expect(page).toHaveURL(/\/bills\?view=all$/u);
	await expect(table(page).or(page.getByText("Aucun résultat")).first()).toBeVisible();
});

test("the old `/recurring` lands on every bill", async ({ page }) => {
	await page.goto("/recurring");

	await expect(page).toHaveURL(/\/bills\?view=all$/u);
	await expect(page.getByRole("heading", { level: 1, name: "Factures" })).toBeVisible();
});

// Story 27.24: a recurring transfer, as Sure follows one.

test("« Marquer comme récurrent » follows a mortgage payment, which the next transfer pays on « Factures »", async ({
	page,
	api,
}) => {
	const checking = await openAccount(api);
	const loan = await api.openAccount({
		name: uniqueName("Prêt"),
		kind: "mortgage",
		openingBalance: "180 000,00",
		openingDate: daysAgo(120),
	});
	// An amount no other test writes, so the matcher pairs these two lines only.
	const cents = 80_000 + Math.floor(Math.random() * 90_000);
	const amount = `${Math.floor(cents / 100)},${String(cents % 100).padStart(2, "0")}`;
	const { dates } = monthly(1);
	const [previous = "", current = ""] = dates.slice(1);
	const label = uniqueName("ECHEANCE PRET");
	await api.addTransaction(checking.id, { date: previous, label, amount: `-${amount}` });
	await api.addTransaction(loan.id, { date: previous, label: "ECHEANCE", amount });

	await openSheet(page, label);
	// A transfer row opens the transfer's drawer, which follows a series through « Paramètres ».
	const sheet = page.getByRole("dialog", { name: /^Paiement vers / });
	await expect(sheet.getByRole("button", { name: "Ajouter aux récurrences" })).toHaveCount(0);
	await sheet.getByText("Paramètres", { exact: true }).click();
	await sheet.getByRole("button", { name: "Marquer comme récurrent" }).click();
	await expect(toast(page, "Virement marqué comme récurrent")).toBeVisible();
	// Never hidden, as Sure's: a second one is refused.
	await sheet.getByRole("button", { name: "Marquer comme récurrent" }).click();
	await expect(
		toast(page, "Un virement récurrent existe déjà pour cette paire de comptes."),
	).toBeVisible();
	await page.keyboard.press("Escape");

	await api.addTransaction(checking.id, { date: current, label, amount: `-${amount}` });
	await api.addTransaction(loan.id, { date: current, label: "ECHEANCE", amount });

	const name = `Remboursement vers ${loan.name}`;
	await page.goto("/bills");
	await expect(page.getByRole("heading", { level: 1, name: "Factures" })).toBeVisible();
	// The picker offers the transfer's outflow, by its accounts rather than its label.
	await page
		.locator('[data-slot="inset-group"]')
		.getByRole("link")
		.filter({ hasText: name })
		.first()
		.click();
	const occurrence = page.getByRole("dialog", { name });
	await expect(
		occurrence
			.getByRole("region", { name: "Trouver un paiement" })
			.getByRole("list", { name: "Pourquoi cette correspondance" })
			.getByRole("listitem"),
	).toHaveText([
		"Virement vers le même compte",
		"Montant exact",
		"Correspondance de date d'échéance",
	]);
	await page.keyboard.press("Escape");

	await detect(page);
	await page.goto("/bills");
	await expect(page.getByRole("heading", { level: 1, name: "Factures" })).toBeVisible();
	const paid = page
		.getByRole("region", { name: "Ce mois-ci", exact: true })
		.getByRole("link")
		.filter({ hasText: name });
	await expect(paid).toContainText("Remboursement de dette");
	await expect(paid.locator('[data-slot="status-badge"][data-status="billPaid"]')).toBeVisible();

	await visit(page);
	await expect(row(page, name)).toContainText("Virement");

	// Sure's dialog moves neither end of a recurring transfer, nor its type.
	await openMenu(page, name);
	await page.getByRole("menuitem", { name: "Modifier" }).click();
	const dialog = billDialog(page, `Modifier ${name}`);
	await expect(dialog.getByLabel("Montant")).toBeVisible();
	await expect(dialog.getByRole("combobox", { name: "Payée depuis" })).toHaveCount(0);
	await expect(dialog.getByRole("combobox", { name: "Type" })).toHaveCount(0);
	await dialog.getByLabel("Montant").fill(`${Math.floor(cents / 100) + 1},00`);
	await dialog.getByRole("button", { name: "Enregistrer la facture" }).click();
	await expect(toast(page, "Facture mise à jour")).toBeVisible();
	await expect(dialog).toBeHidden();
});
