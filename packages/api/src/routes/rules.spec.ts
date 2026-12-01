import type { Auth } from "../services/auth.ts";

import { sql } from "drizzle-orm";
import { testClient } from "hono/testing";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { createLogger } from "../lib/logger.ts";
import { runRulesAfterSync } from "../services/rules.ts";
import {
	buildApp,
	createCategory,
	createMerchant,
	createTag,
	creditAgricole,
	errorBody,
	expense,
	openAccount,
	postTransaction,
	request,
	temp,
	uniqueCategory,
	uploaded,
	useSignedInApp,
} from "../testing/app.ts";
import { addTestUser, buildTestApp, createTestAuth, withSession } from "../testing/auth.ts";

useSignedInApp();

// Story 8.1: categorisation rules.

const labelRule = (value: string, categoryId: string) => ({
	conditions: [{ conditionType: "transaction_name", operator: "like", value }],
	actions: [{ actionType: "set_transaction_category", value: categoryId }],
});

const ruleLeaf = (conditionType: string, operator: string, value: string | null) => ({
	conditionType,
	operator,
	value,
});

const tagAction = (value: string) => ({ actionType: "set_transaction_tags", value });

const categoryAction = (value: string) => ({ actionType: "set_transaction_category", value });

/** What the household's next sync or import runs once it is done. */
const nextSync = () =>
	runRulesAfterSync({ db: temp.db, timeZone: "Europe/Paris", logger: createLogger("silent") });

async function categoriesOf(accountId: string) {
	const rows = await temp.db.all<{
		label: string;
		category: string | null;
		origin: string | null;
	}>(
		sql`select t.label as label, t.category_id as category, t.category_origin as origin from transactions t join entries e on e.id = t.entry_id where e.account_id = ${accountId} order by e.date, t.label`,
	);

	return rows;
}

// Story 8.2: the other conditions and actions.

async function detailsOf(accountId: string) {
	return temp.db.all<{
		label: string;
		category: string | null;
		merchant: string | null;
		excluded: number;
		tags: string | null;
	}>(
		sql`select t.label as label, t.category_id as category, t.merchant_id as merchant, t.excluded as excluded, (select group_concat(tag_id) from taggings where transaction_id = t.entry_id) as tags from transactions t join entries e on e.id = t.entry_id where e.account_id = ${accountId} order by e.date, t.label`,
	);
}

async function pairedAccounts(entryId: string) {
	return temp.db.all<{ outflow: string; inflow: string }>(
		sql`select eo.account_id as outflow, ei.account_id as inflow from transfers t join entries eo on eo.id = t.outflow_transaction_id join entries ei on ei.id = t.inflow_transaction_id where t.outflow_transaction_id = ${entryId} or t.inflow_transaction_id = ${entryId}`,
	);
}

const linkedBody = z.object({ data: z.object({ transfer: z.object({ id: z.string() }) }) });

/**
 * Undoes the transfer `entryId` sits in, as « Dissocier »: the row read
 * through the edit route, as the sheet reads it with an empty patch.
 */
async function dissociate(entryId: string) {
	const row = await request("PATCH", `/api/transactions/${entryId}`, {});
	const { status } = await request(
		"DELETE",
		`/api/transfers/${linkedBody.parse(row.body).data.transfer.id}`,
	);

	expect(status).toBe(200);
}

/** The fields a rule with `actions` and no condition is refused on. */
async function refused(actions: unknown[]) {
	const { status, body } = await request("POST", "/api/rules", { conditions: [], actions });

	expect(status).toBe(400);

	return errorBody.parse(body).error.fields;
}

const page = async (number: number) =>
	(await request("GET", `/api/rules/runs?page=${number}&pageSize=1`)).body;

describe("rules", () => {
	// A rule reaches every later transaction of this shared database.
	afterEach(async () => {
		await temp.db.run(sql`delete from rule_runs`);
		await temp.db.run(sql`delete from rules`);
	});

	const transactionBody = z.object({
		data: z.object({ id: z.string(), tagIds: z.array(z.string()) }),
	});

	const ruleBody = z.object({
		data: z.object({
			id: z.string(),
			name: z.string().nullable(),
			enabled: z.boolean(),
			conditions: z.array(z.unknown()),
		}),
	});

	/** Creates a rule enabled at once, as a confirmed one: these tests run it after a sync. */
	async function createRule(body: object) {
		const { status, body: created } = await request("POST", "/api/rules", {
			enabled: true,
			...body,
		});

		expect(status).toBe(201);

		return ruleBody.parse(created).data;
	}

	async function transferLine(accountId: string, label: string, amount: string) {
		return transactionBody.parse(
			(await postTransaction(accountId, { ...expense, label, amount })).body,
		).data.id;
	}

	it("runs the enabled ordered prefix on creation, preserves opt-out and skips no-op edits", async () => {
		const account = await openAccount();
		const category = await createCategory(uniqueCategory("Immediate"));
		const other = await createCategory(uniqueCategory("Other"));
		const tag = await createTag("Immediate tag");
		const rule = labelRule("Immediate", category.id);

		const first = await createRule({ ...rule, name: "Prefix" });
		const earlier = await postTransaction(account.id, { ...expense, label: "Immediate old" });
		expect(earlier.body).toMatchObject({ data: { categoryId: null } });

		const immediate = await createRule({
			...labelRule("Immediate", other.id),
			name: "Immediate",
			applyImmediately: true,
			actions: [categoryAction(other.id), tagAction(tag.id)],
		});
		await createRule({ ...rule, name: "Later", actions: [{ actionType: "exclude_transaction" }] });
		await createRule({
			...rule,
			enabled: false,
			applyImmediately: true,
		});

		expect(
			(
				await request("PUT", `/api/rules/${immediate.id}`, {
					...rule,
					name: "Immediate",
					actions: [categoryAction(other.id), tagAction(tag.id)],
				})
			).body,
		).toMatchObject({ data: { applyImmediately: true } });

		const saved = await postTransaction(account.id, { ...expense, label: "Immediate new" });
		const { id } = z.object({ data: z.object({ id: z.string() }) }).parse(saved.body).data;
		expect(saved.body).toMatchObject({
			data: { categoryId: category.id, tagIds: [tag.id], excluded: false },
		});
		await request("PATCH", `/api/transactions/${id}`, { label: "Immediate new" });
		expect((await request("GET", "/api/rules/runs")).body).toMatchObject({
			data: {
				items: [
					{ ruleId: first.id, executionType: "immediate" },
					{ ruleId: immediate.id, executionType: "immediate" },
				],
			},
		});
		const optedOut = await request("PUT", `/api/rules/${immediate.id}`, {
			...rule,
			applyImmediately: false,
		});
		expect(optedOut.body).toMatchObject({ data: { applyImmediately: false } });
		await postTransaction(account.id, { ...expense, label: "Immediate opted out" });
		expect(await categoriesOf(account.id)).toEqual([
			{ label: "Immediate new", category: category.id, origin: "rule" },
			{ label: "Immediate old", category: null, origin: null },
			{ label: "Immediate opted out", category: null, origin: null },
		]);
	});

	it("runs after individual edits, bulk edits and categorisation only on changed rows", async () => {
		const account = await openAccount();
		const category = await createCategory(uniqueCategory("Assigned"));
		const other = await createCategory(uniqueCategory("Rule category"));
		const tag = await createTag("Bulk immediate tag");
		const idOf = async (label: string) =>
			z
				.object({ data: z.object({ id: z.string() }) })
				.parse((await postTransaction(account.id, { ...expense, label })).body).data.id;
		await idOf("Manual bulk stopped");
		const untouched = await idOf("Manual bulk untouched");
		const edited = await idOf("Manual edited");
		const group = await idOf("Manual group");
		await request("PATCH", `/api/transactions/${untouched}`, { notes: "trigger" });

		await createRule({
			...labelRule("stopped", other.id),
			stopProcessing: true,
		});
		await createRule({
			applyImmediately: true,
			conditions: [
				{
					...ruleLeaf("compound", "or", null),
					conditions: [
						ruleLeaf("transaction_notes", "like", "trigger"),
						ruleLeaf("transaction_category", "=", category.id),
					],
				},
			],
			actions: [{ actionType: "set_transaction_tags", value: tag.id }],
		});

		const patch = await request("PATCH", `/api/transactions/${edited}`, { notes: "trigger" });
		expect(patch.body).toMatchObject({ data: { tagIds: [tag.id] } });
		const bulk = await request("POST", "/api/transactions/bulk-update", {
			filter: { q: "Manual bulk" },
			patch: { notes: "trigger" },
		});
		expect(bulk.body).toEqual({ data: { updated: 2, changed: 1 } });
		const categorized = await request("POST", "/api/transactions/categorize", {
			ids: [group],
			categoryId: category.id,
		});
		expect(categorized.status).toBe(200);
		expect(await detailsOf(account.id)).toEqual([
			expect.objectContaining({ label: "Manual bulk stopped", category: other.id, tags: null }),
			expect.objectContaining({ label: "Manual bulk untouched", tags: null }),
			expect.objectContaining({ label: "Manual edited", tags: tag.id }),
			expect.objectContaining({ label: "Manual group", category: category.id, tags: tag.id }),
		]);
	});

	it("keeps the user write when an immediate action fails", async () => {
		const account = await openAccount();
		const category = await createCategory(uniqueCategory("Refused category"));
		const tag = await createTag("After immediate failure");
		await temp.db.run(
			sql`create trigger refuse_immediate_category before update of category_id on transactions when new.category_id is not null begin select raise(abort, 'refused'); end`,
		);

		try {
			await createRule({ ...labelRule("Immediate failure", category.id), applyImmediately: true });
			await createRule({
				applyImmediately: true,
				conditions: [ruleLeaf("transaction_name", "like", "Immediate failure")],
				actions: [tagAction(tag.id)],
			});
			const saved = await postTransaction(account.id, { ...expense, label: "Immediate failure" });
			expect(saved.status).toBe(201);
			expect(saved.body).toMatchObject({
				data: { label: "Immediate failure", categoryId: null, tagIds: [tag.id] },
			});
			expect((await request("GET", "/api/rules/runs")).body).toMatchObject({
				data: {
					items: [
						{ executionType: "immediate", status: "failed", errorMessage: "INTERNAL_ERROR" },
						{ executionType: "immediate", status: "success" },
					],
				},
			});
		} finally {
			await temp.db.run(sql`drop trigger refuse_immediate_category`);
		}
	});

	it("preserves rule-added tags when the editor saves its own tag changes", async () => {
		const account = await openAccount();
		const initial = await createTag("Immediate picker initial");
		const automatic = await createTag("Immediate picker rule");
		const added = await createTag("Immediate picker new");
		await createRule({
			applyImmediately: true,
			conditions: [ruleLeaf("transaction_name", "like", "Immediate picker")],
			actions: [tagAction(initial.id)],
		});
		const saved = await postTransaction(account.id, { ...expense, label: "Immediate picker" });
		const { id } = transactionBody.parse(saved.body).data;

		await createRule({
			applyImmediately: true,
			conditions: [ruleLeaf("transaction_notes", "like", "trigger picker")],
			actions: [tagAction(automatic.id)],
		});
		const noted = await request("PATCH", `/api/transactions/${id}`, { notes: "trigger picker" });
		expect(transactionBody.parse(noted.body).data.tagIds.toSorted()).toEqual(
			[initial.id, automatic.id].toSorted(),
		);

		const selected = await request("PATCH", `/api/transactions/${id}`, {
			tagIds: [added.id],
			previousTagIds: [initial.id],
		});
		const { tagIds } = transactionBody.parse(selected.body).data;
		expect(tagIds.toSorted()).toEqual([added.id, automatic.id].toSorted());
	});

	it("matches transfers changed by an immediate rule without pairing unrelated rows", async () => {
		const source = await openAccount();
		const target = await openAccount({ name: "Transfer target", subtype: "savings" });
		await transferLine(target.id, "Rule inflow", "271,38");
		const changed = await transferLine(source.id, "Rule outflow", "-271,38");

		const other = await openAccount({ name: "Unrelated source" });
		await transferLine(target.id, "Unrelated inflow", "391,46");
		const untouched = await transferLine(other.id, "Unrelated outflow", "-391,46");

		await temp.db.run(
			sql`delete from transfers where outflow_transaction_id in (${changed}, ${untouched})`,
		);
		await createRule({
			applyImmediately: true,
			conditions: [ruleLeaf("transaction_notes", "like", "trigger transfer")],
			actions: [{ actionType: "set_as_transfer_or_payment", value: target.id }],
		});
		const saved = await request("PATCH", `/api/transactions/${changed}`, {
			notes: "trigger transfer",
		});
		expect(saved.status).toBe(200);
		await expect(pairedAccounts(changed)).resolves.toEqual([
			{ outflow: source.id, inflow: target.id },
		]);
		await expect(pairedAccounts(untouched)).resolves.toEqual([]);
	});

	it("creates a rule disabled, lists, replaces, switches on and deletes it", async () => {
		const groceries = await createCategory(uniqueCategory("Courses"));
		const leisure = await createCategory(uniqueCategory("Loisirs"));
		const client = testClient(buildApp()).api.rules;

		const created = await client.$post({ json: labelRule("carrefour", groceries.id) });
		expect(created.status).toBe(201);
		const { data: rule } = await created.json();
		// Sure's `rules.active` defaults to false: the owner confirms it first.
		expect(rule).toEqual({
			id: rule.id,
			name: null,
			enabled: false,
			position: 0,
			stopProcessing: false,
			applyImmediately: false,
			effectiveDate: null,
			updatedAt: rule.updatedAt,
			conditions: [
				{ conditionType: "transaction_name", operator: "like", value: "carrefour", conditions: [] },
			],
			actions: [{ actionType: "set_transaction_category", value: groceries.id }],
		});

		const replaced = await client[":id"].$put({
			param: { id: rule.id },
			json: {
				name: "Sorties",
				stopProcessing: true,
				effectiveDate: "2026-09-01",
				conditions: [{ conditionType: "transaction_amount", operator: ">=", value: "1234,5" }],
				actions: [{ actionType: "set_transaction_category", value: leisure.id }],
			},
		});
		expect(replaced.status).toBe(200);
		expect((await replaced.json()).data).toMatchObject({
			name: "Sorties",
			stopProcessing: true,
			effectiveDate: "2026-09-01",
			conditions: [{ conditionType: "transaction_amount", operator: ">=", value: "1234.5" }],
			actions: [{ value: leisure.id }],
		});

		const switched = await client[":id"].$patch({
			param: { id: rule.id },
			json: { enabled: true },
		});
		expect((await switched.json()).data.enabled).toBe(true);

		const list = await client.$get();
		expect((await list.json()).data.map((item) => item.id)).toEqual([rule.id]);

		await expect(request("DELETE", `/api/rules/${rule.id}`)).resolves.toEqual({
			status: 200,
			body: { data: { id: rule.id } },
		});
		expect((await (await client.$get()).json()).data).toEqual([]);
	});

	it("deletes every rule with its conditions and actions, leaving what they wrote and their runs", async () => {
		const account = await openAccount();
		const groceries = await createCategory(uniqueCategory("Courses"));
		const leisure = await createCategory(uniqueCategory("Loisirs"));
		const first = await createRule(labelRule("carrefour", groceries.id));
		await createRule({
			conditions: [
				{
					conditionType: "compound",
					operator: "or",
					conditions: [
						ruleLeaf("transaction_name", "like", "cinema"),
						ruleLeaf("transaction_name", "like", "theatre"),
					],
				},
			],
			actions: [categoryAction(leisure.id)],
		});
		await postTransaction(account.id, { ...expense, label: "CB CARREFOUR" });
		await nextSync();
		expect((await request("POST", `/api/rules/${first.id}/apply`)).status).toBe(200);

		await expect(request("DELETE", "/api/rules")).resolves.toEqual({
			status: 200,
			body: { data: { deleted: 2 } },
		});

		await expect(request("GET", "/api/rules")).resolves.toMatchObject({ body: { data: [] } });
		await expect(
			temp.db.all(sql`select id from rule_conditions union all select id from rule_actions`),
		).resolves.toEqual([]);
		// As a single deletion: the line keeps the rule's category, still the rule's.
		await expect(categoriesOf(account.id)).resolves.toEqual([
			{ label: "CB CARREFOUR", category: groceries.id, origin: "rule" },
		]);
		// The sync's run of each rule, then the application's, each kept without its rule.
		await expect(request("GET", "/api/rules/runs")).resolves.toMatchObject({
			body: { data: { items: [{ ruleId: null }, { ruleId: null }, { ruleId: null }], total: 3 } },
		});
		await expect(request("DELETE", "/api/rules")).resolves.toEqual({
			status: 200,
			body: { data: { deleted: 0 } },
		});
	});

	it.each([
		[
			"no action",
			[ruleLeaf("transaction_name", "like", "x")],
			[],
			[{ path: "actions", code: "action_required" }],
		],
		["two category actions", [], "twice", [{ path: "actions.1", code: "duplicate_action" }]],
		[
			"an empty label",
			[ruleLeaf("transaction_name", "like", "  ")],
			"once",
			[{ path: "conditions.0.value", code: "too_small" }],
		],
		[
			"a missing value",
			[{ conditionType: "transaction_account", operator: "=" }],
			"once",
			[{ path: "conditions.0.value", code: "too_small" }],
		],
		[
			"a negative amount",
			[ruleLeaf("transaction_amount", ">", "-50,00")],
			"once",
			[{ path: "conditions.0.value", code: "invalid_amount" }],
		],
		[
			"an unreadable amount",
			[ruleLeaf("transaction_amount", ">", "1 234")],
			"once",
			[{ path: "conditions.0.value", code: "invalid_amount" }],
		],
		[
			"an amount over 200 characters",
			[ruleLeaf("transaction_amount", ">", "1".repeat(201))],
			"once",
			[{ path: "conditions.0.value", code: "invalid_amount" }],
		],
		[
			"an amount with more than eight decimals",
			[ruleLeaf("transaction_amount", ">", "0.000000001")],
			"once",
			[{ path: "conditions.0.value", code: "invalid_amount" }],
		],
		[
			"an operator of another type",
			[ruleLeaf("transaction_name", ">", "x")],
			"once",
			[{ path: "conditions.0.operator", code: "invalid_value" }],
		],
		[
			"a group in a group",
			[
				{
					conditionType: "compound",
					operator: "or",
					conditions: [ruleLeaf("compound", "and", null), ruleLeaf("transaction_name", "like", "")],
				},
			],
			"once",
			[
				{ path: "conditions.0.conditions.0", code: "nested_group" },
				{ path: "conditions.0.conditions.1.value", code: "too_small" },
			],
		],
		[
			"an unknown account",
			[ruleLeaf("transaction_account", "=", "nope")],
			"once",
			[{ path: "conditions.0.value", code: "invalid_value" }],
		],
		["an unknown category", [], "unknown", [{ path: "actions.0.value", code: "invalid_value" }]],
	])("refuses %s with the field", async (_label, conditions, actions, fields) => {
		const groceries = await createCategory(uniqueCategory("Courses"));
		const actionList =
			actions === "once"
				? [categoryAction(groceries.id)]
				: actions === "twice"
					? [categoryAction(groceries.id), categoryAction(groceries.id)]
					: actions === "unknown"
						? [categoryAction("nope")]
						: actions;

		const { status, body } = await request("POST", "/api/rules", {
			conditions,
			actions: actionList,
		});

		expect(status).toBe(400);
		expect(errorBody.parse(body).error).toEqual({
			code: "VALIDATION_ERROR",
			message: "The request is invalid.",
			fields,
		});
		expect((await request("GET", "/api/rules")).body).toEqual({ data: [] });
	});

	it.each([
		["a name over 100 characters", { name: "x".repeat(101) }, [{ path: "name", code: "too_big" }]],
		[
			"a label over 200 characters",
			{ conditions: [ruleLeaf("transaction_name", "like", "x".repeat(201))] },
			[{ path: "conditions.0.value", code: "too_big" }],
		],
		[
			"51 conditions",
			{ conditions: Array.from({ length: 51 }, () => ruleLeaf("transaction_name", "like", "x")) },
			[{ path: "conditions", code: "too_big" }],
		],
		[
			"a start date that is no date",
			{ effectiveDate: "2026-13-01" },
			[{ path: "effectiveDate", code: "invalid_format" }],
		],
	])("refuses %s with the field", async (_label, overrides, fields) => {
		const groceries = await createCategory(uniqueCategory("Courses"));

		const { status, body } = await request("POST", "/api/rules", {
			conditions: [],
			actions: [categoryAction(groceries.id)],
			...overrides,
		});

		expect(status).toBe(400);
		expect(errorBody.parse(body).error.fields).toEqual(fields);
	});

	it("clears the start date on a PUT with a null one", async () => {
		const groceries = await createCategory(uniqueCategory("Courses"));
		const rule = await createRule({ ...labelRule("x", groceries.id), effectiveDate: "2026-09-01" });

		const { status, body } = await request("PUT", `/api/rules/${rule.id}`, {
			...labelRule("x", groceries.id),
			effectiveDate: null,
		});

		expect(status).toBe(200);
		expect(body).toMatchObject({ data: { effectiveDate: null } });
	});

	it("refuses a body without conditions and a switch that is not a boolean", async () => {
		const { status } = await request("POST", "/api/rules", { actions: [] });
		expect(status).toBe(400);

		const groceries = await createCategory(uniqueCategory("Courses"));
		const rule = await createRule(labelRule("x", groceries.id));
		const patched = await request("PATCH", `/api/rules/${rule.id}`, { enabled: "yes" });
		expect(patched.status).toBe(400);
	});

	it.each([
		// A valid body, so the refusal is the unknown id's and not the body's.
		["PUT", (categoryId: string) => ({ conditions: [], actions: [categoryAction(categoryId)] })],
		["PATCH", () => ({ enabled: true })],
		["DELETE", () => undefined],
	])("answers %s with NOT_FOUND", async (method, bodyFor) => {
		const groceries = await createCategory(uniqueCategory("Courses"));
		const response = await request(method, "/api/rules/nope", bodyFor(groceries.id));

		expect(response.status).toBe(404);
		expect(errorBody.parse(response.body).error.code).toBe("NOT_FOUND");
	});

	it("categorises a transaction typed by hand at the next sync, and leaves it when the rule is off", async () => {
		const account = await openAccount();
		const groceries = await createCategory(uniqueCategory("Courses"));
		const rule = await createRule(labelRule("carrefour", groceries.id));

		await postTransaction(account.id, { ...expense, label: "CB CARREFOUR" });
		// A line typed by hand meets the rules at the household's next sync, as Sure's.
		await expect(categoriesOf(account.id)).resolves.toMatchObject([{ category: null }]);
		await nextSync();
		await request("PATCH", `/api/rules/${rule.id}`, { enabled: false });
		await postTransaction(account.id, { ...expense, label: "CB CARREFOUR CITY" });
		await nextSync();

		await expect(categoriesOf(account.id)).resolves.toEqual([
			{ label: "CB CARREFOUR", category: groceries.id, origin: "rule" },
			{ label: "CB CARREFOUR CITY", category: null, origin: null },
		]);
	});

	it("lets the first matching rule win after an automatic run and respects a saved reorder", async () => {
		const account = await openAccount();
		const groceries = await createCategory(uniqueCategory("Courses"));
		const leisure = await createCategory(uniqueCategory("Loisirs"));
		const first = await createRule(labelRule("carrefour", groceries.id));
		const second = await createRule(labelRule("carrefour", leisure.id));

		await postTransaction(account.id, { ...expense, label: "CB CARREFOUR" });
		await nextSync();

		await expect(categoriesOf(account.id)).resolves.toEqual([
			{ label: "CB CARREFOUR", category: groceries.id, origin: "rule" },
		]);
		await expect(
			request("PUT", "/api/rules/order", { ids: [second.id, first.id] }),
		).resolves.toMatchObject({
			status: 200,
			body: { data: [{ id: second.id }, { id: first.id }] },
		});
		await nextSync();

		await expect(categoriesOf(account.id)).resolves.toEqual([
			{ label: "CB CARREFOUR", category: leisure.id, origin: "rule" },
		]);
	});

	it("categorises the lines of a confirmed OFX import it matches, and none at preview", async () => {
		const account = await openAccount();
		const bakery = await createCategory(uniqueCategory("Boulangerie"));
		await createRule(labelRule("boulangerie", bakery.id));
		const preview = await uploaded(account.id, await creditAgricole());
		await expect(categoriesOf(account.id)).resolves.toEqual([]);

		await request("POST", `/api/imports/${preview.id}/confirm`);

		const rows = await categoriesOf(account.id);
		expect(rows).toHaveLength(5);
		expect(rows.filter((row) => row.category === bakery.id).map((row) => row.label)).toEqual([
			"CB BOULANGERIE",
			"CB BOULANGERIE",
		]);
		expect(rows.filter((row) => row.category === null)).toHaveLength(3);
	});

	it("sets the merchant, a tag and the label and excludes the lines of an OFX import, chaining two rules", async () => {
		const account = await openAccount();
		const bakery = await createMerchant(uniqueCategory("Boulangerie"));
		const breakfast = await createTag(uniqueCategory("Petit-déjeuner"));
		await createRule({
			conditions: [ruleLeaf("transaction_name", "like", "boulangerie")],
			actions: [
				{ actionType: "set_transaction_merchant", value: bakery.id },
				{ actionType: "set_transaction_name", value: "Boulangerie du coin" },
				{ actionType: "exclude_transaction" },
			],
		});
		vi.setSystemTime(new Date("2026-09-21T10:00:01Z"));
		await createRule({
			conditions: [
				ruleLeaf("transaction_merchant", "=", bakery.id),
				ruleLeaf("transaction_category", "is_null", null),
				ruleLeaf("transaction_tag", "is_null", null),
			],
			actions: [{ actionType: "set_transaction_tags", value: breakfast.id }],
		});
		const preview = await uploaded(account.id, await creditAgricole());

		await request("POST", `/api/imports/${preview.id}/confirm`);

		const rows = await detailsOf(account.id);
		expect(rows.filter((row) => row.merchant === bakery.id)).toEqual([
			{
				label: "Boulangerie du coin",
				category: null,
				merchant: bakery.id,
				excluded: 1,
				tags: breakfast.id,
			},
			{
				label: "Boulangerie du coin",
				category: null,
				merchant: bakery.id,
				excluded: 1,
				tags: breakfast.id,
			},
		]);
		expect(rows.filter((row) => row.excluded === 1)).toHaveLength(2);
		expect(rows.filter((row) => row.tags !== null)).toHaveLength(2);
	});

	it("matches notes and type on a transaction typed by hand, and never renames it", async () => {
		const account = await openAccount();
		const gifts = await createCategory(uniqueCategory("Cadeaux"));
		await createRule({
			conditions: [
				ruleLeaf("transaction_notes", "like", "anniversaire"),
				ruleLeaf("transaction_type", "=", "expense"),
			],
			actions: [categoryAction(gifts.id), { actionType: "set_transaction_name", value: "Cadeau" }],
		});

		await postTransaction(account.id, { ...expense, label: "Fnac", notes: "Anniversaire Léa" });
		await postTransaction(account.id, {
			...expense,
			label: "Remboursement",
			amount: "42,90",
			notes: "Anniversaire Léa",
		});
		await postTransaction(account.id, { ...expense, label: "Sans notes", notes: "" });
		await nextSync();

		await expect(detailsOf(account.id)).resolves.toMatchObject([
			{ label: "Fnac", category: gifts.id },
			{ label: "Remboursement", category: null },
			{ label: "Sans notes", category: null },
		]);
	});

	it("sets the activity label of a line typed by hand", async () => {
		const account = await openAccount();
		await createRule({
			conditions: [ruleLeaf("transaction_name", "like", "dividende")],
			actions: [{ actionType: "set_investment_activity_label", value: "Dividend" }],
		});

		await postTransaction(account.id, { ...expense, label: "DIVIDENDE TTE", notes: "" });
		await postTransaction(account.id, { ...expense, label: "Fnac", notes: "" });
		await nextSync();

		await expect(
			temp.db.all(
				sql`select t.label as label, t.investment_activity_label as activity from transactions t join entries e on e.id = t.entry_id where e.account_id = ${account.id} order by t.label`,
			),
		).resolves.toEqual([
			{ label: "DIVIDENDE TTE", activity: "Dividend" },
			{ label: "Fnac", activity: null },
		]);
	});

	it("never rewrites the label of a line typed by hand", async () => {
		const account = await openAccount();
		await createRule({
			conditions: [ruleLeaf("transaction_name", "like", "leclerc")],
			actions: [{ actionType: "replace_in_transaction_name", value: "\\\\", replacement: " " }],
		});

		await postTransaction(account.id, {
			...expense,
			label: "LECLERC SANS CONTAC\\ANCENIS-SAINT\\ FR",
			notes: "",
		});

		await expect(detailsOf(account.id)).resolves.toMatchObject([
			{ label: "LECLERC SANS CONTAC\\ANCENIS-SAINT\\ FR" },
		]);
	});

	it("pairs a line with the one candidate on the account « Virement avec » names", async () => {
		const joint = await openAccount();
		const livret = await openAccount({ name: "Livret A", subtype: "savings" });
		const card = await openAccount({ name: "Carte", type: "credit_card", subtype: null });
		await createRule({
			conditions: [ruleLeaf("transaction_name", "like", "epargne")],
			actions: [{ actionType: "set_as_transfer_or_payment", value: livret.id }],
		});
		// Alone at first: transfers match before rules run, as Sure's post-sync.
		await postTransaction(joint.id, { ...expense, label: "VIR EPARGNE", amount: "-777,31" });
		await nextSync();

		await postTransaction(card.id, { ...expense, label: "REMBOURSEMENT", amount: "777,31" });
		await postTransaction(livret.id, { ...expense, label: "VIR RECU", amount: "777,31" });

		const pairs = await temp.db.all<{ outflow: string; inflow: string; kind: string }>(
			sql`select eo.account_id as outflow, ei.account_id as inflow, t.kind as kind from transfers t join entries eo on eo.id = t.outflow_transaction_id join entries ei on ei.id = t.inflow_transaction_id where eo.account_id = ${joint.id}`,
		);
		expect(pairs).toEqual([{ outflow: joint.id, inflow: livret.id, kind: "internal_move" }]);
	});

	it.each([
		[
			"an empty rename",
			[],
			[{ actionType: "set_transaction_name", value: " " }],
			[{ path: "actions.0.value", code: "too_small" }],
		],
		[
			"a value on an exclusion",
			[],
			[{ actionType: "exclude_transaction", value: "yes" }],
			[{ path: "actions.0.value", code: "invalid_value" }],
		],
		[
			"an activity label outside Sure's list",
			[],
			[{ actionType: "set_investment_activity_label", value: "Dividende" }],
			[{ path: "actions.0.value", code: "invalid_value" }],
		],
		[
			"an empty activity label",
			[],
			[{ actionType: "set_investment_activity_label", value: "" }],
			[{ path: "actions.0.value", code: "too_small" }],
		],
		[
			"a pattern RE2 refuses",
			[],
			[{ actionType: "replace_in_transaction_name", value: "(a)\\1", replacement: "" }],
			[{ path: "actions.0.value", code: "invalid_pattern" }],
		],
		[
			"an unknown merchant, tag and account",
			[],
			[
				{ actionType: "set_transaction_merchant", value: "nope" },
				{ actionType: "set_transaction_tags", value: "nope" },
				{ actionType: "set_as_transfer_or_payment", value: "nope" },
			],
			[
				{ path: "actions.0.value", code: "invalid_value" },
				{ path: "actions.1.value", code: "invalid_value" },
				{ path: "actions.2.value", code: "invalid_value" },
			],
		],
		[
			"an unknown merchant, category and tag in conditions",
			[
				ruleLeaf("transaction_merchant", "=", "nope"),
				ruleLeaf("transaction_category", "=", "nope"),
				ruleLeaf("transaction_tag", "=", "nope"),
			],
			[{ actionType: "exclude_transaction" }],
			[
				{ path: "conditions.0.value", code: "invalid_value" },
				{ path: "conditions.1.value", code: "invalid_value" },
				{ path: "conditions.2.value", code: "invalid_value" },
			],
		],
		[
			"an unknown type",
			[ruleLeaf("transaction_type", "=", "refund")],
			[{ actionType: "exclude_transaction" }],
			[{ path: "conditions.0.value", code: "invalid_value" }],
		],
		[
			"« Différent de » on a tag, which Sure's TransactionTag never applies",
			[ruleLeaf("transaction_tag", "!=", "nope")],
			[{ actionType: "exclude_transaction" }],
			[{ path: "conditions.0.operator", code: "invalid_value" }],
		],
	])("refuses %s with the field", async (_label, conditions, actions, fields) => {
		const { status, body } = await request("POST", "/api/rules", { conditions, actions });

		expect(status).toBe(400);
		expect(errorBody.parse(body).error.fields).toEqual(fields);
		expect((await request("GET", "/api/rules")).body).toEqual({ data: [] });
	});

	// Story 32.6: one tag action adds several tags, as Sure's multi_select.
	it("stores a tag action's ids once, in order, and adds them all beside an earlier rule's tag", async () => {
		const account = await openAccount();
		const kept = await createTag(uniqueCategory("Courses"));
		const trip = await createTag(uniqueCategory("Vacances"));
		const italy = await createTag(uniqueCategory("Italie"));
		await createRule({
			conditions: [ruleLeaf("transaction_name", "like", "pizzeria")],
			actions: [{ actionType: "set_transaction_tags", value: kept.id }],
		});
		vi.setSystemTime(new Date("2026-09-21T10:00:01Z"));
		const { status, body } = await request("POST", "/api/rules", {
			enabled: true,
			conditions: [ruleLeaf("transaction_name", "like", "pizzeria")],
			actions: [
				{ actionType: "set_transaction_tags", value: ` ${trip.id} , ,${italy.id},${trip.id}` },
			],
		});

		expect(status).toBe(201);
		expect(body).toMatchObject({
			data: { actions: [{ actionType: "set_transaction_tags", value: `${trip.id},${italy.id}` }] },
		});

		await postTransaction(account.id, { ...expense, label: "Pizzeria Roma" });
		await nextSync();

		const [row] = await detailsOf(account.id);
		expect(row?.tags?.split(",").toSorted()).toEqual([kept.id, trip.id, italy.id].toSorted());
	});

	it("refuses an unknown tag among known ones, too many tags and two tag actions", async () => {
		const trip = await createTag(uniqueCategory("Vacances"));

		await expect(
			refused([{ actionType: "set_transaction_tags", value: `${trip.id},nope,gone` }]),
		).resolves.toEqual([{ path: "actions.0.value", code: "invalid_value" }]);
		await expect(
			refused([
				{
					actionType: "set_transaction_tags",
					value: Array.from({ length: 21 }, (_, index) => `t${index}`).join(","),
				},
			]),
		).resolves.toEqual([{ path: "actions.0.value", code: "too_big" }]);
		await expect(refused([{ actionType: "set_transaction_tags", value: " , " }])).resolves.toEqual([
			{ path: "actions.0.value", code: "too_small" },
		]);
		await expect(
			refused([
				{ actionType: "set_transaction_tags", value: trip.id },
				{ actionType: "set_transaction_tags", value: trip.id },
			]),
		).resolves.toEqual([{ path: "actions.1", code: "duplicate_action" }]);
		expect((await request("GET", "/api/rules")).body).toEqual({ data: [] });
	});

	// Story 8.3: applying rules to existing transactions. Rows are created
	// before the rule, so ingestion leaves them alone; each test labels its
	// rows with a word of its own, since every test shares this database.

	const idBody = z.object({ data: z.object({ id: z.string() }) });
	const previewBody = z.object({ data: z.object({ changed: z.number() }) });
	const applicationBody = z.object({
		data: z.object({
			changed: z.number(),
			runs: z.array(
				z.object({
					ruleId: z.string().nullable(),
					rule: z.object({ name: z.string().nullable() }),
					transactionsQueued: z.number(),
					transactionsModified: z.number(),
				}),
			),
		}),
	});

	async function typed(accountId: string, json: Record<string, string | null>) {
		return idBody.parse((await postTransaction(accountId, json)).body).data.id;
	}

	async function previewOf(path: string) {
		const { status, body } = await request("GET", path);

		expect(status).toBe(200);

		return previewBody.parse(body).data.changed;
	}

	async function applied(path: string) {
		const { status, body } = await request("POST", path);

		expect(status).toBe(200);

		return applicationBody.parse(body).data.runs;
	}

	it("counts, then changes, only the rows neither locked nor already there, and records the run", async () => {
		const account = await openAccount();
		const groceries = await createCategory(uniqueCategory("Courses"));
		const leisure = await createCategory(uniqueCategory("Loisirs"));
		await Promise.all(
			[1, 2, 3].map((index) =>
				typed(account.id, { ...expense, label: `CB CARREFOUR ORPHEE ${index}` }),
			),
		);
		const locked = await typed(account.id, { ...expense, label: "CB CARREFOUR ORPHEE 4" });
		const already = await typed(account.id, { ...expense, label: "CB CARREFOUR ORPHEE 5" });
		await request("PATCH", `/api/transactions/${locked}`, { categoryId: leisure.id });
		await temp.db.run(
			sql`update transactions set category_id = ${groceries.id}, category_origin = 'rule' where entry_id = ${already}`,
		);
		// Saved as the form saves it: disabled until « Confirmer les modifications ».
		const rule = await createRule({
			name: "Courses",
			enabled: undefined,
			...labelRule("orphee", groceries.id),
		});
		expect(rule.enabled).toBe(false);

		await expect(previewOf(`/api/rules/${rule.id}/preview`)).resolves.toBe(3);
		// The dialog states every match, the locked line included, as `affected_resource_count`.
		await expect(request("GET", `/api/rules/${rule.id}/preview`)).resolves.toMatchObject({
			body: { data: { matched: 5 } },
		});
		const { status, body } = await request("POST", `/api/rules/${rule.id}/apply`);
		expect(status).toBe(200);
		expect(applicationBody.parse(body).data).toMatchObject({
			changed: 3,
			runs: [
				{
					ruleId: rule.id,
					rule: { name: "Courses" },
					transactionsQueued: 5,
					transactionsModified: 3,
				},
			],
		});

		const rows = await categoriesOf(account.id);
		expect(rows.filter((row) => row.category === groceries.id)).toHaveLength(4);
		expect(rows.filter((row) => row.category === leisure.id)).toEqual([
			{ label: "CB CARREFOUR ORPHEE 4", category: leisure.id, origin: "user" },
		]);
		// Rules add no lock: the rows the rule changed hold none on their category.
		const locks = await temp.db.all<{ locked: string }>(
			sql`select (select json_group_array(key) from json_each(t.locked_fields)) as locked from transactions t join entries e on e.id = t.entry_id where e.account_id = ${account.id} and t.entry_id != ${locked}`,
		);
		expect(locks.every(({ locked: fields }) => !fields.includes("category"))).toBe(true);
		// Confirmed, it runs on the lines to come, as Sure's `rules#apply` enables it.
		await expect(request("GET", "/api/rules")).resolves.toMatchObject({
			body: { data: [{ id: rule.id, enabled: true }] },
		});
	});

	it("matches the bank's details on applying to history, a line typed by hand only on « Est vide »", async () => {
		const account = await openAccount();
		const groceries = await createCategory(uniqueCategory("Courses"));
		const leisure = await createCategory(uniqueCategory("Loisirs"));
		const synced = await typed(account.id, { ...expense, label: "CB DETAILS SUPERMARCHE" });
		await typed(account.id, { ...expense, label: "CB DETAILS A LA MAIN" });
		await temp.db.run(
			sql`update transactions set extra = ${JSON.stringify({ enable_banking: { merchant_category_code: "5411" } })} where entry_id = ${synced}`,
		);
		const details = await createRule({
			conditions: [
				ruleLeaf("transaction_name", "like", "cb details"),
				ruleLeaf("transaction_details", "like", "5411"),
			],
			actions: [categoryAction(groceries.id)],
		});
		const empty = await createRule({
			conditions: [
				ruleLeaf("transaction_name", "like", "cb details"),
				ruleLeaf("transaction_details", "is_null", null),
			],
			actions: [categoryAction(leisure.id)],
		});

		expect(details.conditions).toContainEqual(
			expect.objectContaining({ conditionType: "transaction_details", value: "5411" }),
		);
		await expect(previewOf(`/api/rules/${details.id}/preview`)).resolves.toBe(1);
		await expect(previewOf(`/api/rules/${empty.id}/preview`)).resolves.toBe(2);
		await request("POST", "/api/rules/apply");

		await expect(categoriesOf(account.id)).resolves.toEqual([
			{ label: "CB DETAILS A LA MAIN", category: leisure.id, origin: "rule" },
			{ label: "CB DETAILS SUPERMARCHE", category: groceries.id, origin: "rule" },
		]);
	});

	it("refuses an operator Sure's details condition does not offer", async () => {
		const groceries = await createCategory(uniqueCategory("Courses"));
		const { status, body } = await request("POST", "/api/rules", {
			conditions: [ruleLeaf("transaction_details", "!=", "5411")],
			actions: [categoryAction(groceries.id)],
		});

		expect(status).toBe(400);
		expect(errorBody.parse(body).error.fields).toContainEqual({
			path: "conditions.0.operator",
			code: "invalid_value",
		});
	});

	it("reaches only the rows dated on or after the rule's start date", async () => {
		const account = await openAccount({ openingDate: "2026-05-01" });
		const groceries = await createCategory(uniqueCategory("Courses"));
		await typed(account.id, { ...expense, date: "2026-05-20", label: "CB PERSEE MAI" });
		await typed(account.id, { ...expense, date: "2026-06-10", label: "CB PERSEE JUIN" });
		const rule = await createRule({
			effectiveDate: "2026-06-01",
			...labelRule("persee", groceries.id),
		});

		await expect(previewOf(`/api/rules/${rule.id}/preview`)).resolves.toBe(1);
		await applied(`/api/rules/${rule.id}/apply`);

		await expect(categoriesOf(account.id)).resolves.toEqual([
			{ label: "CB PERSEE MAI", category: null, origin: null },
			{ label: "CB PERSEE JUIN", category: groceries.id, origin: "rule" },
		]);
	});

	it("applies every rule in order, a disabled one included and left so, as Sure's `ApplyAllRulesJob`", async () => {
		const account = await openAccount();
		const amazon = await createMerchant(uniqueCategory("Amazon"));
		const purchases = await createTag(uniqueCategory("Achats"));
		const groceries = await createCategory(uniqueCategory("Courses"));
		await typed(account.id, { ...expense, label: "AMZN ANDROMEDE" });
		const first = await createRule({
			conditions: [ruleLeaf("transaction_name", "like", "andromede")],
			actions: [{ actionType: "set_transaction_merchant", value: amazon.id }],
		});
		vi.setSystemTime(new Date("2026-09-21T10:00:01Z"));
		const second = await createRule({
			conditions: [ruleLeaf("transaction_merchant", "=", amazon.id)],
			actions: [{ actionType: "set_transaction_tags", value: purchases.id }],
		});
		vi.setSystemTime(new Date("2026-09-21T10:00:02Z"));
		const disabled = await createRule(labelRule("andromede", groceries.id));
		await request("PATCH", `/api/rules/${disabled.id}`, { enabled: false });

		await expect(previewOf("/api/rules/preview")).resolves.toBe(1);
		const runs = await applied("/api/rules/apply");

		expect(
			runs.map(({ ruleId, transactionsQueued, transactionsModified }) => ({
				ruleId,
				transactionsQueued,
				transactionsModified,
			})),
		).toEqual([
			{ ruleId: first.id, transactionsQueued: 1, transactionsModified: 1 },
			{ ruleId: second.id, transactionsQueued: 1, transactionsModified: 1 },
			{ ruleId: disabled.id, transactionsQueued: 1, transactionsModified: 1 },
		]);
		await expect(detailsOf(account.id)).resolves.toMatchObject([
			{ merchant: amazon.id, tags: purchases.id, category: groceries.id },
		]);
		await expect(request("GET", "/api/rules")).resolves.toMatchObject({
			body: { data: [{ enabled: true }, { enabled: true }, { enabled: false }] },
		});
	});

	it("tags a row already in a transfer on « Type est Virement »", async () => {
		const joint = await openAccount();
		const livret = await openAccount({ name: "Livret A", subtype: "savings" });
		const moved = await createTag(uniqueCategory("Épargne"));
		const outflow = await typed(joint.id, {
			...expense,
			label: "VIR CASSIOPEE",
			amount: "-613,17",
		});
		await typed(livret.id, { ...expense, label: "VIR RECU", amount: "613,17" });
		await expect(pairedAccounts(outflow)).resolves.toHaveLength(1);
		// Only a confirmed transfer is « Virement » to a rule, as Sure's kind since `d55eac220`.
		const row = await request("PATCH", `/api/transactions/${outflow}`, {});
		const confirmed = await request(
			"POST",
			`/api/transfers/${linkedBody.parse(row.body).data.transfer.id}/confirm`,
		);
		expect(confirmed.status).toBe(200);
		const rule = await createRule({
			conditions: [
				ruleLeaf("transaction_name", "like", "cassiopee"),
				ruleLeaf("transaction_type", "=", "transfer"),
			],
			actions: [{ actionType: "set_transaction_tags", value: moved.id }],
		});

		await applied(`/api/rules/${rule.id}/apply`);

		await expect(detailsOf(joint.id)).resolves.toMatchObject([{ tags: moved.id }]);
	});

	it("pairs an unmatched row with the candidate on the account « Virement avec » names, though another is closer", async () => {
		const joint = await openAccount();
		const livret = await openAccount({ name: "Livret A", subtype: "savings" });
		const card = await openAccount({ name: "Carte", type: "credit_card", subtype: null });
		await typed(card.id, { ...expense, label: "REMBOURSEMENT", amount: "521,09" });
		await typed(livret.id, {
			...expense,
			date: "2026-09-12",
			label: "VIR RECU",
			amount: "521,09",
		});
		const outflow = await typed(joint.id, { ...expense, label: "VIR ORION", amount: "-521,09" });
		// The matcher proposed the card's line, the same day; « Dissocier » undoes it.
		await expect(pairedAccounts(outflow)).resolves.toEqual([
			{ outflow: joint.id, inflow: card.id },
		]);
		await dissociate(outflow);
		const rule = await createRule({
			conditions: [ruleLeaf("transaction_name", "like", "orion")],
			actions: [{ actionType: "set_as_transfer_or_payment", value: livret.id }],
		});

		await applied(`/api/rules/${rule.id}/apply`);

		await expect(pairedAccounts(outflow)).resolves.toEqual([
			{ outflow: joint.id, inflow: livret.id },
		]);
	});

	it("pairs the closest of the candidates on the named account", async () => {
		const joint = await openAccount();
		const livret = await openAccount({ name: "Livret A", subtype: "savings" });
		await typed(livret.id, {
			...expense,
			date: "2026-09-13",
			label: "VIR RECU 1",
			amount: "433,51",
		});
		const near = await typed(livret.id, {
			...expense,
			date: "2026-09-11",
			label: "VIR RECU 2",
			amount: "433,51",
		});
		const outflow = await typed(joint.id, { ...expense, label: "VIR LYRE", amount: "-433,51" });
		await dissociate(outflow);
		const rule = await createRule({
			conditions: [ruleLeaf("transaction_name", "like", "lyre")],
			actions: [{ actionType: "set_as_transfer_or_payment", value: livret.id }],
		});

		await expect(applied(`/api/rules/${rule.id}/apply`)).resolves.toMatchObject([
			{ transactionsModified: 1 },
		]);
		await expect(
			temp.db.all(
				sql`select inflow_transaction_id as inflow from transfers where outflow_transaction_id = ${outflow}`,
			),
		).resolves.toEqual([{ inflow: near }]);
	});

	it("counts nothing and records no run without a rule", async () => {
		await expect(previewOf("/api/rules/preview")).resolves.toBe(0);
		await expect(applied("/api/rules/apply")).resolves.toEqual([]);
		await expect(request("GET", "/api/rules/runs")).resolves.toMatchObject({
			body: { data: { items: [], page: 1, total: 0 } },
		});
	});

	it("pages the runs, the latest first, keeping each once its rule is deleted", async () => {
		const groceries = await createCategory(uniqueCategory("Courses"));
		const rule = await createRule({ name: "Première", ...labelRule("hydre", groceries.id) });
		await applied(`/api/rules/${rule.id}/apply`);
		vi.setSystemTime(new Date("2026-09-21T10:00:01Z"));
		await request("PUT", `/api/rules/${rule.id}`, {
			name: "Seconde",
			...labelRule("hydre", groceries.id),
		});
		await applied(`/api/rules/${rule.id}/apply`);
		await request("DELETE", `/api/rules/${rule.id}`);

		await expect(page(1)).resolves.toMatchObject({
			data: { items: [{ ruleId: null, rule: { name: "Seconde" } }], page: 1, pageSize: 1 },
		});
		await expect(page(2)).resolves.toMatchObject({
			data: { items: [{ ruleId: null, rule: { name: "Première" } }], page: 2, pageSize: 1 },
		});
		const { status, body } = await request("GET", "/api/rules/runs?page=0");
		expect(status).toBe(400);
		expect(errorBody.parse(body).error.code).toBe("VALIDATION_ERROR");
	});

	it.each([
		["GET", "/api/rules/nope/preview"],
		["POST", "/api/rules/nope/apply"],
	])("answers %s %s with NOT_FOUND", async (method, path) => {
		const response = await request(method, path);

		expect(response.status).toBe(404);
		expect(errorBody.parse(response.body).error.code).toBe("NOT_FOUND");
	});
});

describe("a guest and every rule", () => {
	let guestCookie: string;
	let auth: Auth;
	const silent = createLogger("silent");

	beforeAll(async () => {
		auth = createTestAuth(temp.db, silent);
		guestCookie = await addTestUser(buildTestApp(temp.db, silent, auth), auth);
	});

	afterEach(async () => {
		await temp.db.run(sql`delete from rules`);
	});

	it("is refused FORBIDDEN by `guestReadOnly`, every rule kept", async () => {
		const groceries = await createCategory(uniqueCategory("Courses"));
		expect((await request("POST", "/api/rules", labelRule("carrefour", groceries.id))).status).toBe(
			201,
		);
		const guest = withSession(buildTestApp(temp.db, silent, auth), guestCookie);

		const reorder = await guest.request("/api/rules/order", {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ ids: [] }),
		});
		expect(reorder.status).toBe(403);
		const response = await guest.request("/api/rules", { method: "DELETE" });

		expect(response.status).toBe(403);
		expect(errorBody.parse(await response.json()).error.code).toBe("FORBIDDEN");
		await expect(request("GET", "/api/rules")).resolves.toMatchObject({
			body: { data: [{ name: null }] },
		});
	});
});
