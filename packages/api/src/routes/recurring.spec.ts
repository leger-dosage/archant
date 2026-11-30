import { testClient } from "hono/testing";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
	recurringAllocations,
	recurringOccurrences,
} from "@archant/data/schema/recurring-occurrences";

import { runAutomaticRecurring } from "../services/recurring/pipeline.ts";
import {
	buildApp,
	errorBody,
	listItem,
	ownDatabase,
	ownRecurringAccount,
	recurringRows,
	useSignedInApp,
	valid,
} from "../testing/app.ts";

useSignedInApp();

describe("POST /api/recurring/detect", () => {
	it("detects hand-entered transactions and answers how many patterns it found", async () => {
		const { app, db, account } = await ownRecurringAccount();
		const netflix = (date: string) =>
			app.request(`/api/accounts/${account.id}/transactions`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ date, label: "Netflix", amount: "-13,99" }),
			});
		await netflix("2026-07-05");
		await netflix("2026-08-05");
		await netflix("2026-09-05");

		const response = await testClient(app).api.recurring.detect.$post();

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ data: { detected: 1 } });
		await expect(recurringRows(db)).resolves.toEqual([
			expect.objectContaining({ labelKey: "netflix", amount: -1399, day: 5, count: 3 }),
		]);
	});

	it("answers zero on an empty database", async () => {
		const own = await ownDatabase();

		const response = await testClient(buildApp(own.db)).api.recurring.detect.$post();

		expect(await response.json()).toEqual({ data: { detected: 0 } });
	});
});

async function monthlyNetflix() {
	const { app, db, account } = await ownRecurringAccount();
	const add = async (date: string) => {
		const response = await app.request(`/api/accounts/${account.id}/transactions`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ date, label: "Netflix", amount: "-13,99" }),
		});

		return z.object({ data: z.object({ id: z.string() }) }).parse(await response.json()).data.id;
	};
	const ids = [await add("2026-07-05"), await add("2026-08-05"), await add("2026-09-05")];

	return { app, db, account, ids };
}

describe("/api/recurring", () => {
	it("lists the detected patterns with their account", async () => {
		const { app, account } = await monthlyNetflix();
		await testClient(app).api.recurring.detect.$post();

		const response = await testClient(app).api.recurring.$get();

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			data: [
				expect.objectContaining({
					accountId: account.id,
					accountName: valid.name,
					accountType: valid.type,
					merchantName: null,
					label: "Netflix",
					amount: -1399,
					currency: "EUR",
					expectedAmountMin: -1399,
					expectedAmountMax: -1399,
					expectedDayOfMonth: 5,
					status: "suggested",
					manual: false,
				}),
			],
		});
	});

	it("adds a pattern from a transaction", async () => {
		const { app, ids } = await monthlyNetflix();

		const response = await testClient(app).api.recurring.$post({ json: { entryId: ids[2]! } });

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			data: { label: "Netflix", occurrenceCount: 1, status: "active", manual: true },
		});
	});

	it("answers NOT_FOUND for an unknown transaction, VALIDATION_ERROR for a missing one", async () => {
		const own = await ownDatabase();
		const client = testClient(buildApp(own.db)).api.recurring;

		const unknown = await client.$post({ json: { entryId: "nope" } });

		expect(unknown.status).toBe(404);
		expect(errorBody.parse(await unknown.json()).error.code).toBe("NOT_FOUND");

		const missing = await buildApp(own.db).request("/api/recurring", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: "{}",
		});

		expect(missing.status).toBe(400);
		expect(errorBody.parse(await missing.json()).error).toMatchObject({
			code: "VALIDATION_ERROR",
			fields: [{ path: "entryId" }],
		});
	});

	it("activates a suggestion, and refuses a move its status cannot make", async () => {
		const { app } = await monthlyNetflix();
		const client = testClient(app).api.recurring;
		await client.detect.$post();
		const { data } = await (await client.$get()).json();
		const id = data[0]!.id;

		const deactivated = await client[":id"].$patch({
			param: { id },
			json: { status: "inactive" },
		});

		expect(deactivated.status).toBe(400);
		expect(errorBody.parse(await deactivated.json()).error).toMatchObject({
			code: "VALIDATION_ERROR",
			fields: [{ path: "status", code: "invalid_value" }],
		});

		const activated = await client[":id"].$patch({ param: { id }, json: { status: "active" } });

		expect(activated.status).toBe(200);
		expect(await activated.json()).toMatchObject({ data: { id, status: "active" } });
	});

	it("marks the rows of a series recurring in both lists, until it is deleted", async () => {
		const { app, account, ids } = await monthlyNetflix();
		const other = await app.request(`/api/accounts/${account.id}/transactions`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ date: "2026-09-06", label: "Boulangerie", amount: "-4,20" }),
		});
		const otherId = z.object({ data: z.object({ id: z.string() }) }).parse(await other.json())
			.data.id;
		const flags = async (path: string) => {
			const response = await app.request(path);
			const { data } = z
				.object({ data: z.object({ items: z.array(listItem) }) })
				.parse(await response.json());

			return new Map(data.items.map((item) => [item.id, item.recurring]));
		};
		const added = await testClient(app).api.recurring.$post({ json: { entryId: ids[2]! } });
		const { data: series } = z
			.object({ data: z.object({ id: z.string() }) })
			.parse(await added.json());

		const lists = await Promise.all(
			["/api/transactions", `/api/accounts/${account.id}/transactions`].map(flags),
		);

		for (const flagged of lists) {
			expect(ids.map((id) => flagged.get(id))).toEqual([true, true, true]);
			expect(flagged.get(otherId)).toBe(false);
		}

		await testClient(app).api.recurring[":id"].$delete({ param: { id: series.id } });

		expect([...(await flags("/api/transactions")).values()]).toEqual([false, false, false, false]);
	});

	it("answers the series of a transaction, null without one, NOT_FOUND for an unknown entry", async () => {
		const { app, ids } = await monthlyNetflix();
		const client = testClient(app).api.recurring["by-entry"][":entryId"];

		const before = await client.$get({ param: { entryId: ids[2]! } });

		expect(before.status).toBe(200);
		expect(await before.json()).toEqual({ data: null });

		await testClient(app).api.recurring.detect.$post();
		const found = await client.$get({ param: { entryId: ids[2]! } });

		expect(found.status).toBe(200);
		expect(await found.json()).toMatchObject({
			data: { label: "Netflix", amount: -1399, status: "suggested" },
		});

		const unknown = await client.$get({ param: { entryId: "nope" } });

		expect(unknown.status).toBe(404);
		expect(errorBody.parse(await unknown.json()).error.code).toBe("NOT_FOUND");
	});

	it("refuses an unknown status, and answers NOT_FOUND for an unknown id", async () => {
		const own = await ownDatabase();
		const app = buildApp(own.db);

		const unknownStatus = await app.request("/api/recurring/nope", {
			method: "PATCH",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ status: "paused" }),
		});

		expect(unknownStatus.status).toBe(400);
		expect(errorBody.parse(await unknownStatus.json()).error).toMatchObject({
			code: "VALIDATION_ERROR",
			fields: [{ path: "status" }],
		});

		const unknownId = await testClient(app).api.recurring[":id"].$patch({
			param: { id: "nope" },
			json: { status: "active" },
		});

		expect(unknownId.status).toBe(404);
		expect(errorBody.parse(await unknownId.json()).error.code).toBe("NOT_FOUND");

		const unknownDelete = await testClient(app).api.recurring[":id"].$delete({
			param: { id: "nope" },
		});

		expect(unknownDelete.status).toBe(404);
	});

	it("ends a detected series on DELETE, which « Ajouter aux récurrences » brings back", async () => {
		const { app, ids } = await monthlyNetflix();
		const client = testClient(app).api.recurring;
		await client.detect.$post();
		const { data } = await (await client.$get()).json();
		const detected = data[0]!.id;

		const ended = await client[":id"].$delete({ param: { id: detected } });

		expect(ended.status).toBe(200);
		expect(await ended.json()).toEqual({ data: { id: detected } });
		expect((await (await client.$get()).json()).data).toEqual([]);

		await client.detect.$post();

		expect((await (await client.$get()).json()).data).toEqual([]);

		const added = await client.$post({ json: { entryId: ids[2]! } });

		expect(await added.json()).toMatchObject({ data: { id: detected, status: "active" } });
	});

	it("deletes a manual series on DELETE", async () => {
		const { app, db, ids } = await monthlyNetflix();
		const client = testClient(app).api.recurring;
		const added = await client.$post({ json: { entryId: ids[2]! } });
		const { id } = z.object({ data: z.object({ id: z.string() }) }).parse(await added.json()).data;

		const deleted = await client[":id"].$delete({ param: { id } });

		expect(deleted.status).toBe(200);
		await expect(recurringRows(db)).resolves.toEqual([]);
	});
});

const water = (accountId: string | null) => ({
	kind: "bill",
	name: "Eau",
	amount: "84,20",
	accountId,
	firstDueOn: "2026-10-10",
	frequency: { preset: "quarterly" },
	paymentUrl: "eau.example/payer",
});

describe("POST /api/recurring/declare", () => {
	it("creates an active manual bill, negative, and answers 409 for the same one twice", async () => {
		const { app, account } = await ownRecurringAccount();
		const client = testClient(app).api.recurring.declare;

		const created = await client.$post({ json: water(account.id) });

		expect(created.status).toBe(201);
		expect(await created.json()).toMatchObject({
			data: {
				name: "Eau",
				amount: -8420,
				status: "active",
				manual: true,
				billType: "bill",
				paymentUrl: "https://eau.example/payer",
				nextExpectedDate: "2026-10-10",
				frequency: { key: "quarterly", dayOfMonth: 10 },
			},
		});

		const again = await client.$post({ json: water(account.id) });

		expect(again.status).toBe(409);
		expect(errorBody.parse(await again.json()).error.code).toBe("RECURRING_ALREADY_EXISTS");
	});

	it("creates a bill paid from any account in the reporting currency", async () => {
		const { app } = await ownRecurringAccount();

		const created = await testClient(app).api.recurring.declare.$post({ json: water(null) });

		expect(created.status).toBe(201);
		expect(await created.json()).toMatchObject({
			data: { accountId: null, accountName: null, currency: "EUR", amount: -8420 },
		});
	});

	it("creates an income positive", async () => {
		const { app, account } = await ownRecurringAccount();

		const created = await testClient(app).api.recurring.declare.$post({
			json: { ...water(account.id), kind: "income", name: "Salaire", amount: "2 500,00" },
		});

		expect(await created.json()).toMatchObject({ data: { amount: 250_000, billType: "income" } });
	});

	it("refuses a link that is not http or https, and a body it cannot read", async () => {
		const { app, account } = await ownRecurringAccount();

		const ftp = await testClient(app).api.recurring.declare.$post({
			json: { ...water(account.id), paymentUrl: "ftp://x" },
		});

		expect(ftp.status).toBe(400);
		expect(errorBody.parse(await ftp.json()).error).toMatchObject({
			code: "VALIDATION_ERROR",
			fields: [{ path: "paymentUrl", code: "invalid_url" }],
		});

		const empty = await app.request("/api/recurring/declare", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: "{}",
		});

		expect(empty.status).toBe(400);
	});
});

describe("PATCH /api/recurring/:id with the edit fields", () => {
	it("edits a series, and moves its status when given one", async () => {
		const { app, ids } = await monthlyNetflix();
		const client = testClient(app).api.recurring;
		const added = await client.$post({ json: { entryId: ids[2]! } });
		const { id } = z.object({ data: z.object({ id: z.string() }) }).parse(await added.json()).data;

		const edited = await client[":id"].$patch({
			param: { id },
			json: {
				name: "Netflix Premium",
				amount: "17,99",
				billType: "subscription",
				frequency: { preset: "monthly", dayOfMonth: "5" },
				autopay: true,
				paymentUrl: "netflix.com/account",
			},
		});

		expect(edited.status).toBe(200);
		expect(await edited.json()).toMatchObject({
			data: {
				name: "Netflix Premium",
				amount: -1799,
				billType: "subscription",
				autopay: true,
				paymentUrl: "https://netflix.com/account",
			},
		});

		const paused = await client[":id"].$patch({ param: { id }, json: { status: "inactive" } });

		expect(await paused.json()).toMatchObject({
			data: { status: "inactive", name: "Netflix Premium" },
		});

		const refused = await client[":id"].$patch({ param: { id }, json: { paymentUrl: "ftp://x" } });

		expect(refused.status).toBe(400);
		expect(errorBody.parse(await refused.json()).error.fields).toEqual([
			{ path: "paymentUrl", code: "invalid_url" },
		]);
	});
});

describe("PATCH /api/recurring/:id with nothing, or a status beside edits", () => {
	it("answers VALIDATION_ERROR and changes nothing", async () => {
		const { app, ids } = await monthlyNetflix();
		const client = testClient(app).api.recurring;
		const added = await client.$post({ json: { entryId: ids[2]! } });
		const { id } = z.object({ data: z.object({ id: z.string() }) }).parse(await added.json()).data;
		const patch = (body: unknown) =>
			app.request(`/api/recurring/${id}`, {
				method: "PATCH",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			});

		const empty = await patch({});

		expect(empty.status).toBe(400);
		expect(errorBody.parse(await empty.json()).error).toMatchObject({
			code: "VALIDATION_ERROR",
			fields: [{ path: "", code: "invalid_value" }],
		});

		const mixed = await patch({ status: "inactive", name: "Netflix Premium" });

		expect(mixed.status).toBe(400);
		expect(errorBody.parse(await mixed.json()).error).toMatchObject({
			code: "VALIDATION_ERROR",
			fields: [{ path: "status", code: "invalid_value" }],
		});
		expect((await (await client.$get()).json()).data).toEqual([
			expect.objectContaining({ id, status: "active", name: null }),
		]);
	});
});

describe("GET /api/recurring/candidates", () => {
	it("offers bills or incomes by kind, and refuses another kind", async () => {
		const { app, ids } = await monthlyNetflix();
		const client = testClient(app).api.recurring.candidates;

		const bills = await client.$get({ query: { kind: "bill" } });

		expect(bills.status).toBe(200);
		expect(await bills.json()).toEqual({
			data: [
				expect.objectContaining({
					entryId: ids[2],
					name: "Netflix",
					amount: 1399,
					occurrenceCount: 3,
					lastOccurrenceDate: "2026-09-05",
				}),
			],
		});
		expect(await (await client.$get({ query: { kind: "income" } })).json()).toEqual({ data: [] });

		const other = await app.request("/api/recurring/candidates?kind=transfer");

		expect(other.status).toBe(400);
	});
});

describe("GET /api/recurring/picker", () => {
	it("lists the transactions a bill may start from, searched, and refuses another kind", async () => {
		const { app, ids } = await monthlyNetflix();
		const client = testClient(app).api.recurring.picker;

		const all = await client.$get({ query: { kind: "bill" } });

		expect(all.status).toBe(200);
		expect((await all.json()).data.map((entry) => entry.entryId)).toEqual(ids.toReversed());
		expect((await (await client.$get({ query: { kind: "bill", q: "zzz" } })).json()).data).toEqual(
			[],
		);
		expect((await app.request("/api/recurring/picker?kind=transfer")).status).toBe(400);
	});
});

describe("POST /api/recurring/cleanup", () => {
	it("answers how many series became inactive", async () => {
		const own = await ownDatabase();

		const response = await testClient(buildApp(own.db)).api.recurring.cleanup.$post();

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ data: { inactive: 0 } });
	});
});

/**
 * The mortgage declared due on 5 September, and a payment of 600,00 € on the
 * 10th that « Détecter » only suggests, at 0.7913.
 */
async function suggestedMortgage() {
	const { app, db, account } = await ownRecurringAccount();
	const declared = await testClient(app).api.recurring.declare.$post({
		json: {
			kind: "bill",
			name: "Prêt immobilier",
			amount: "571,29",
			accountId: account.id,
			firstDueOn: "2026-09-05",
			frequency: { preset: "monthly" },
		},
	});
	const series = (await declared.json()) as { data: { id: string } };
	const paid = await app.request(`/api/accounts/${account.id}/transactions`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ date: "2026-09-10", label: "Prêt immobilier", amount: "-600,00" }),
	});
	const entryId = z.object({ data: z.object({ id: z.string() }) }).parse(await paid.json()).data.id;
	await testClient(app).api.recurring.detect.$post();
	const [payment] = await db
		.select({ id: recurringAllocations.id, state: recurringAllocations.state })
		.from(recurringAllocations);
	const occurrences = await db
		.select({ id: recurringOccurrences.id, dueOn: recurringOccurrences.dueOn })
		.from(recurringOccurrences)
		.orderBy(recurringOccurrences.dueOn);

	return { app, db, account, seriesId: series.data.id, entryId, payment: payment!, occurrences };
}

describe("POST /api/recurring/payments/:id/confirm", () => {
	it("confirms a suggestion, which the transaction's sheet then names", async () => {
		const { app, entryId, payment } = await suggestedMortgage();
		expect(payment.state).toBe("suggested");

		const response = await testClient(app).api.recurring.payments[":id"].confirm.$post({
			param: { id: payment.id },
		});

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			data: {
				id: payment.id,
				entryId,
				amount: 57_129,
				state: "confirmed",
				source: "user_confirmed",
			},
		});
		const sheet = await testClient(app).api.recurring["by-entry"][":entryId"].$get({
			param: { entryId },
		});
		expect(await sheet.json()).toMatchObject({
			data: {
				name: "Prêt immobilier",
				pays: { dueOn: "2026-09-05" },
				currentOccurrence: { dueOn: "2026-10-05", status: "scheduled", state: "upcoming" },
			},
		});
	});

	it("answers NOT_FOUND for an unknown payment", async () => {
		const { app } = await suggestedMortgage();

		const response = await testClient(app).api.recurring.payments[":id"].confirm.$post({
			param: { id: "nope" },
		});

		expect(response.status).toBe(404);
		expect(errorBody.parse(await response.json()).error.code).toBe("NOT_FOUND");
	});
});

describe("POST /api/recurring/payments/:id/reject", () => {
	it("rejects a suggestion, which « Détecter » never proposes again", async () => {
		const { app, db, payment } = await suggestedMortgage();

		const response = await testClient(app).api.recurring.payments[":id"].reject.$post({
			param: { id: payment.id },
		});

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ data: { id: payment.id } });
		await testClient(app).api.recurring.detect.$post();
		await expect(db.select().from(recurringAllocations)).resolves.toEqual([]);
	});
});

describe("POST /api/recurring/occurrences/:id/payments", () => {
	it("attaches a transaction, and answers 409 once its amount is spent", async () => {
		const { app, entryId, payment, occurrences } = await suggestedMortgage();
		await testClient(app).api.recurring.payments[":id"].reject.$post({ param: { id: payment.id } });
		const client = testClient(app).api.recurring.occurrences[":id"].payments;
		const [september, october] = occurrences;

		const attached = await client.$post({ param: { id: september!.id }, json: { entryId } });

		expect(attached.status).toBe(201);
		expect(await attached.json()).toMatchObject({
			data: { entryId, amount: 57_129, state: "confirmed", source: "user_confirmed" },
		});

		// 28,71 € are left of 600,00 €: October takes them, then nothing is left.
		const rest = await client.$post({ param: { id: october!.id }, json: { entryId } });
		expect(await rest.json()).toMatchObject({ data: { amount: 2871 } });

		const spent = await client.$post({ param: { id: occurrences[2]!.id }, json: { entryId } });

		expect(spent.status).toBe(409);
		expect(errorBody.parse(await spent.json()).error.code).toBe("PAYMENT_EXCEEDS_TRANSACTION");
	});

	it("answers NOT_FOUND for an unknown occurrence, VALIDATION_ERROR without a transaction or an amount", async () => {
		const { app, entryId, occurrences } = await suggestedMortgage();
		const client = testClient(app).api.recurring.occurrences[":id"].payments;

		const unknown = await client.$post({ param: { id: "nope" }, json: { entryId } });
		const missing = await client.$post({
			param: { id: occurrences[0]!.id },
			json: { paidOn: "2026-09-20" },
		});
		const badDate = await client.$post({
			param: { id: occurrences[0]!.id },
			json: { amount: "10,00", paidOn: "20/09/2026" },
		});

		expect(unknown.status).toBe(404);
		expect(missing.status).toBe(400);
		expect(errorBody.parse(await missing.json()).error).toMatchObject({
			code: "VALIDATION_ERROR",
			fields: [{ path: "amount", code: "invalid_type" }],
		});
		expect(badDate.status).toBe(400);
	});

	it("records a payment of no transaction, which DELETE /api/recurring/payments/:id removes", async () => {
		const { app, occurrences } = await suggestedMortgage();
		const client = testClient(app).api.recurring;

		const added = await client.occurrences[":id"].payments.$post({
			param: { id: occurrences[0]!.id },
			json: { amount: "100,00", paidOn: "2026-09-20" },
		});

		expect(added.status).toBe(201);
		const payment = (await added.json()) as { data: { id: string } };
		expect(payment).toMatchObject({
			data: { entryId: null, amount: 10_000, source: "user_created", paidOn: "2026-09-20" },
		});

		const removed = await client.payments[":id"].$delete({ param: { id: payment.data.id } });
		const again = await client.payments[":id"].$delete({ param: { id: payment.data.id } });

		expect(removed.status).toBe(200);
		expect(await removed.json()).toEqual({ data: { id: payment.data.id } });
		expect(again.status).toBe(404);
	});
});

describe("GET /api/recurring/bills", () => {
	it("answers the overdue occurrence with its suggestion queued, the next month later", async () => {
		const { app, seriesId, payment, occurrences } = await suggestedMortgage();

		const response = await testClient(app).api.recurring.bills.$get();

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			data: {
				currency: "EUR",
				attention: [
					{
						occurrenceId: occurrences[0]!.id,
						seriesId,
						name: "Prêt immobilier",
						dueOn: "2026-09-05",
						days: -16,
						state: "overdue",
						remaining: 57_129,
						suggestionId: payment.id,
					},
				],
				month: [],
				later: [{ dueOn: "2026-10-05" }],
				inactive: [],
				next: [{ dueOn: "2026-10-05" }],
				// An overdue bill is no bill due this week, as Sure's #4562.
				totals: { remaining: 57_129, overdue: 57_129, dueSoon: 0, paid: 0 },
				dueSoonUntil: "2026-09-27",
				leftOut: [],
				review: [
					{
						id: payment.id,
						seriesName: "Prêt immobilier",
						label: "Prêt immobilier",
						entryAmount: 60_000,
						paidOn: "2026-09-10",
						confidence: 7913,
					},
				],
				hasTransactions: true,
			},
		});
	});
});

describe("GET /api/recurring/bills/all", () => {
	it("lists the bills with their monthly equivalent, filtered, and refuses a filter it does not know", async () => {
		const { app, seriesId } = await suggestedMortgage();
		const client = testClient(app).api.recurring.bills.all;

		const all = await client.$get({ query: {} });
		const overdue = await client.$get({ query: { status: "overdue", q: "prêt" } });
		const paid = await client.$get({ query: { status: "paid" } });
		const subscriptions = await client.$get({ query: { type: "subscription" } });
		const unknown = await app.request("/api/recurring/bills/all?status=late&sort=date");

		expect(all.status).toBe(200);
		expect(await all.json()).toMatchObject({
			data: {
				bills: [
					{
						id: seriesId,
						monthlyEquivalent: 57_129,
						currentOccurrence: { dueOn: "2026-09-05", confirmed: 0, remaining: 57_129 },
					},
				],
				subscriptions: null,
			},
		});
		expect(await overdue.json()).toMatchObject({ data: { bills: [{ id: seriesId }] } });
		expect(await paid.json()).toMatchObject({ data: { bills: [] } });
		expect(await subscriptions.json()).toMatchObject({
			data: {
				bills: [],
				subscriptions: { count: 0, monthly: null, annual: null, priceChanges: [] },
			},
		});
		expect(unknown.status).toBe(400);
		const refused = errorBody.parse(await unknown.json()).error;
		expect(refused.code).toBe("VALIDATION_ERROR");
		expect(refused.fields?.map((field) => field.path).toSorted()).toEqual(["sort", "status"]);
	});
});

describe("GET /api/recurring/upcoming", () => {
	it("answers the active series expected within ten days", async () => {
		const { app, account } = await suggestedMortgage();
		await testClient(app).api.recurring.declare.$post({
			json: {
				kind: "bill",
				name: "Internet",
				amount: "39,99",
				accountId: account.id,
				firstDueOn: "2026-09-25",
				frequency: { preset: "monthly" },
			},
		});

		const response = await testClient(app).api.recurring.upcoming.$get();

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			data: [{ name: "Internet", nextExpectedDate: "2026-09-25", amount: -3999 }],
		});
	});
});

describe("GET /api/recurring/:id", () => {
	it("answers a bill's story, NOT_FOUND for an unknown id", async () => {
		const { app, seriesId } = await suggestedMortgage();
		const client = testClient(app).api.recurring[":id"];

		const found = await client.$get({ param: { id: seriesId } });
		const unknown = await client.$get({ param: { id: "nope" } });

		expect(found.status).toBe(200);
		expect(await found.json()).toMatchObject({
			data: {
				record: { id: seriesId, name: "Prêt immobilier", monthlyEquivalent: 57_129 },
				months: { 11: { month: "2026-09", paid: 0 } },
				analytics: null,
				yearly: [],
				history: [],
				priceChanges: [],
				installment: null,
				lastAccount: null,
			},
		});
		expect(unknown.status).toBe(404);
		expect(errorBody.parse(await unknown.json()).error).toMatchObject({ code: "NOT_FOUND" });
	});
});

describe("GET /api/recurring/occurrences/:id", () => {
	it("answers the occurrence, its payments and its suggestion, NOT_FOUND for an unknown id", async () => {
		const { app, payment, occurrences } = await suggestedMortgage();
		const client = testClient(app).api.recurring.occurrences[":id"];

		const found = await client.$get({ param: { id: occurrences[0]!.id } });
		const unknown = await client.$get({ param: { id: "nope" } });

		expect(found.status).toBe(200);
		expect(await found.json()).toMatchObject({
			data: {
				occurrence: { occurrenceId: occurrences[0]!.id, state: "overdue" },
				payments: [],
				suggestion: { id: payment.id, amount: 57_129 },
			},
		});
		expect(unknown.status).toBe(404);
	});
});

describe("GET /api/recurring/occurrences/:id/candidates", () => {
	it("offers the window's transactions the matcher scores, never one rejected for the series", async () => {
		const { app, payment, occurrences, account } = await suggestedMortgage();
		const client = testClient(app).api.recurring;
		await client.payments[":id"].reject.$post({ param: { id: payment.id } });
		const added = await app.request(`/api/accounts/${account.id}/transactions`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ date: "2026-09-06", label: "Prêt immobilier", amount: "-571,29" }),
		});
		const entryId = z.object({ data: z.object({ id: z.string() }) }).parse(await added.json())
			.data.id;

		const response = await client.occurrences[":id"].candidates.$get({
			param: { id: occurrences[0]!.id },
		});
		const unknown = await client.occurrences[":id"].candidates.$get({ param: { id: "nope" } });

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			data: [{ entryId, label: "Prêt immobilier", amount: -57_129, date: "2026-09-06" }],
		});
		expect(unknown.status).toBe(404);
	});
});

describe("GET /api/recurring/occurrences/:id/others", () => {
	it("finds a transaction by its label past the window, refuses a long query and an unknown occurrence", async () => {
		const { app, occurrences, account } = await suggestedMortgage();
		const client = testClient(app).api.recurring.occurrences[":id"].others;
		const added = await app.request(`/api/accounts/${account.id}/transactions`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ date: "2025-01-06", label: "VIR SEPA BANQUE", amount: "-571,29" }),
		});
		const entryId = z.object({ data: z.object({ id: z.string() }) }).parse(await added.json())
			.data.id;
		const param = { id: occurrences[0]!.id };

		const found = await client.$get({ param, query: { q: "banque" } });
		const long = await client.$get({ param, query: { q: "x".repeat(201) } });
		const unknown = await client.$get({ param: { id: "nope" }, query: {} });

		expect(found.status).toBe(200);
		expect(await found.json()).toEqual({
			data: [
				{
					entryId,
					label: "VIR SEPA BANQUE",
					date: "2025-01-06",
					accountName: account.name,
					amount: -57_129,
					currency: "EUR",
				},
			],
		});
		expect(long.status).toBe(400);
		expect(unknown.status).toBe(404);
	});
});

describe("the occurrence's actions", () => {
	it("mark it paid, reopen it, skip it, postpone it and change its amount", async () => {
		const { app, occurrences } = await suggestedMortgage();
		const client = testClient(app).api.recurring.occurrences[":id"];
		const param = { id: occurrences[0]!.id };

		const paid = await client.paid.$post({ param, json: { paidOn: "2026-09-12" } });
		expect(paid.status).toBe(200);
		expect(await paid.json()).toMatchObject({ data: { status: "paid", closedSource: "user" } });

		const closedAgain = await client.skip.$post({ param });
		expect(closedAgain.status).toBe(400);
		expect(errorBody.parse(await closedAgain.json()).error.code).toBe("VALIDATION_ERROR");

		expect(await (await client.reopen.$post({ param })).json()).toMatchObject({
			data: { status: "scheduled", closedSource: null },
		});
		expect(await (await client.skip.$post({ param })).json()).toMatchObject({
			data: { status: "skipped", closedSource: "user" },
		});
		await client.reopen.$post({ param });

		const snoozed = await client.$patch({ param, json: { snoozedUntil: "2026-09-30" } });
		expect(await snoozed.json()).toMatchObject({ data: { snoozedUntil: "2026-09-30" } });
		const amount = await client.$patch({ param, json: { expectedAmount: "600,00" } });
		expect(await amount.json()).toMatchObject({ data: { expectedAmount: 60_000 } });
	});

	it("answer VALIDATION_ERROR for a patch of nothing or of both, NOT_FOUND for an unknown id", async () => {
		const { app, occurrences } = await suggestedMortgage();
		const patch = (id: string, body: unknown) =>
			app.request(`/api/recurring/occurrences/${id}`, {
				method: "PATCH",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			});
		const id = occurrences[0]!.id;

		const nothing = await patch(id, {});
		const both = await patch(id, { snoozedUntil: null, expectedAmount: null });
		const unknown = await patch("nope", { snoozedUntil: null });
		const paidUnknown = await testClient(app).api.recurring.occurrences[":id"].paid.$post({
			param: { id: "nope" },
			json: {},
		});

		expect(nothing.status).toBe(400);
		expect(errorBody.parse(await nothing.json()).error.code).toBe("VALIDATION_ERROR");
		expect(both.status).toBe(400);
		expect(unknown.status).toBe(404);
		expect(paidUnknown.status).toBe(404);
	});
});

describe("GET /api/recurring", () => {
	it("shows each series' current occurrence", async () => {
		const { app, seriesId, payment } = await suggestedMortgage();
		const list = async () =>
			(
				(await (await testClient(app).api.recurring.$get()).json()) as {
					data: { id: string; currentOccurrence: unknown }[];
				}
			).data.find((row) => row.id === seriesId)?.currentOccurrence;

		// 5 September is open 16 days later: overdue.
		await expect(list()).resolves.toMatchObject({
			dueOn: "2026-09-05",
			effectiveDueOn: "2026-09-05",
			status: "scheduled",
			state: "overdue",
			daysLate: 16,
		});

		await testClient(app).api.recurring.payments[":id"].confirm.$post({
			param: { id: payment.id },
		});

		await expect(list()).resolves.toMatchObject({
			dueOn: "2026-10-05",
			state: "upcoming",
			daysLate: null,
		});
	});
});

const settings = (app: ReturnType<typeof buildApp>, enabled: boolean) =>
	testClient(app).api.recurring.settings.$put({ json: { enabled } });

describe("« Activer les transactions récurrentes »", () => {
	it("is on by default, and saves the household's choice", async () => {
		const { app } = await ownRecurringAccount();

		const fresh = await testClient(app).api.recurring.settings.$get();
		expect(await fresh.json()).toEqual({ data: { enabled: true } });

		const saved = await settings(app, false);
		expect(saved.status).toBe(200);
		expect(await saved.json()).toEqual({ data: { enabled: false } });

		const read = await testClient(app).api.recurring.settings.$get();
		expect(await read.json()).toEqual({ data: { enabled: false } });
	});

	it("refuses the bill pages while off, keeps the series and Sure's ungated actions", async () => {
		const { app, db, ids } = await monthlyNetflix();
		await testClient(app).api.recurring.detect.$post();
		const [series] = z
			.object({ data: z.array(z.object({ id: z.string() })) })
			.parse(await (await testClient(app).api.recurring.$get()).json()).data;
		await settings(app, false);

		const refused = [
			["GET", "/api/recurring/bills"],
			["GET", "/api/recurring/bills/all"],
			["GET", "/api/recurring/upcoming"],
			["GET", "/api/recurring/candidates?kind=bill"],
			["GET", "/api/recurring/picker?kind=bill"],
			["POST", "/api/recurring/declare"],
			["GET", `/api/recurring/${series?.id}`],
			["PATCH", `/api/recurring/${series?.id}`],
			["GET", "/api/recurring/occurrences/unknown"],
			["POST", "/api/recurring/payments/unknown/confirm"],
		] as const;

		const answers = await Promise.all(
			refused.map(async ([method, path]) => {
				const response = await app.request(path, {
					method,
					headers: { "content-type": "application/json" },
					...(method === "GET" ? {} : { body: JSON.stringify({ status: "inactive" }) }),
				});

				return [path, response.status, errorBody.parse(await response.json()).error.code];
			}),
		);

		expect(answers).toEqual(refused.map(([, path]) => [path, 403, "RECURRING_DISABLED"]));
		expect((await testClient(app).api.recurring.$get()).status).toBe(200);
		expect((await testClient(app).api.recurring.detect.$post()).status).toBe(200);
		expect((await testClient(app).api.recurring.cleanup.$post()).status).toBe(200);
		const ofEntry = await testClient(app).api.recurring["by-entry"][":entryId"].$get({
			param: { entryId: ids[0] ?? "" },
		});
		expect(ofEntry.status).toBe(200);
		await expect(recurringRows(db)).resolves.toHaveLength(1);

		await settings(app, true);
		expect((await testClient(app).api.recurring.bills.$get()).status).toBe(200);
	});

	it("leaves the run of a sync or an import out while off", async () => {
		const { app, db } = await monthlyNetflix();
		const deps = { db, timeZone: "Europe/Paris" };
		await settings(app, false);

		await runAutomaticRecurring(deps);
		await expect(recurringRows(db)).resolves.toEqual([]);

		await settings(app, true);
		await runAutomaticRecurring(deps);
		await expect(recurringRows(db)).resolves.toHaveLength(1);
	});
});
