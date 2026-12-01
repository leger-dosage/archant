import type { Database } from "./client.ts";

import { sql } from "drizzle-orm";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CATEGORY_COLORS } from "./category-presets.ts";
import { createDb } from "./client.ts";
import { migrateFromEnv, runMigrations } from "./migrate.ts";
import { merchants } from "./schema/merchants.ts";
import { tags } from "./schema/tags.ts";
import { migrateBefore } from "./testing/migrations.ts";

let directory: string;
let url: string;
let db: Database | undefined;

beforeEach(async () => {
	// A file rather than `:memory:`: every libSQL connection to `:memory:` gets a
	// database of its own, so the result could not be inspected afterwards.
	directory = await mkdtemp(join(tmpdir(), "archant-migrate-"));
	url = `file:${join(directory, "test.db")}`;
});

afterEach(async () => {
	db?.$client.close();
	db = undefined;
	await rm(directory, { recursive: true, force: true });
});

async function migrated(): Promise<Database> {
	await runMigrations(url);
	db = await createDb(url);

	return db;
}

const insertAccount = (database: Database, id: string, type: string, subtype: string | null) =>
	database.run(
		sql`insert into accounts (id, name, type, subtype, currency, created_at, updated_at) values (${id}, 'A', ${type}, ${subtype}, 'EUR', 0, 0)`,
	);

// A loan written before 0058, as every migration since leaves it.
const LEGACY_LOAN_AFTER_0058 =
	'{"originalAmount":20000000,"interestRate":34500,"endDate":"2045-01-01","downPayment":null,"startDate":null,"termMonths":null,"rateType":null,"insuranceRate":null,"insuranceRateType":null,"rateChanges":[]}';

const insertEntry = (
	database: Database,
	id: string,
	kind: string,
	valuationKind: string | null,
	date = "2026-09-01",
	accountId = "a1",
) =>
	database.run(
		sql`insert into entries (id, account_id, kind, valuation_kind, date, amount, currency, created_at, updated_at) values (${id}, ${accountId}, ${kind}, ${valuationKind}, ${date}, 100, 'EUR', 0, 0)`,
	);

describe("runMigrations", () => {
	it("backfills ownership and shares while preserving every saved budget period", async () => {
		await migrateBefore(url, "0116");
		db = await createDb(url);
		await db.run(sql`insert into users (id, name, email, role, created_at, updated_at) values
			('older-member', 'Member', 'm@example.test', 'member', 1, 1),
			('oldest-admin', 'Owner', 'o@example.test', 'admin', 2, 2),
			('newer-admin', 'Admin', 'a@example.test', 'admin', 3, 3),
			('guest', 'Guest', 'g@example.test', 'guest', 4, 4)`);
		await insertAccount(db, "a1", "depository", "checking");
		await insertEntry(db, "e1", "valuation", "opening_anchor");
		await db.run(sql`insert into budgets (id, month, start_date, end_date, currency, budgeted_spending, created_at, updated_at)
			values ('common', '2026-09', '2026-09-12', '2026-10-11', 'EUR', 10000, 0, 0)`);
		db.$client.close();
		db = undefined;

		const upgraded = await migrated();
		await expect(upgraded.all(sql`select id, owner_id from accounts`)).resolves.toEqual([
			{ id: "a1", owner_id: "oldest-admin" },
		]);
		await expect(
			upgraded.all(
				sql`select user_id, permission, include_in_finances from account_shares order by user_id`,
			),
		).resolves.toEqual([
			{ user_id: "guest", permission: "read_only", include_in_finances: 1 },
			{ user_id: "newer-admin", permission: "read_write", include_in_finances: 1 },
			{ user_id: "older-member", permission: "read_write", include_in_finances: 1 },
		]);
		await expect(upgraded.all(sql`select id, account_id from entries`)).resolves.toEqual([
			{ id: "e1", account_id: "a1" },
		]);
		await expect(
			upgraded.all(sql`select owner_id, start_date, end_date, budgeted_spending from budgets`),
		).resolves.toEqual([
			{
				owner_id: null,
				start_date: "2026-09-12",
				end_date: "2026-10-11",
				budgeted_spending: 10000,
			},
		]);
		await expect(upgraded.all(sql`pragma foreign_key_check`)).resolves.toEqual([]);
	});

	it("gives existing budgets their calendar dates and keeps their category allocations", async () => {
		await migrateBefore(url, "0107");
		db = await createDb(url);
		await db.run(sql`insert into budgets (id, month, currency, budgeted_spending, created_at, updated_at)
			values ('budget', '2024-02', 'EUR', 10000, 0, 0)`);
		await db.run(sql`insert into categories (id, name, color, icon, created_at, updated_at)
			values ('category', 'Groceries', '#000000', 'tag', 0, 0)`);
		await db.run(sql`insert into budget_categories
			(id, budget_id, category_id, budgeted_spending, created_at, updated_at)
			values ('allocation', 'budget', 'category', 5000, 0, 0)`);
		db.$client.close();
		db = undefined;

		const database = await migrated();
		await expect(
			database.all(sql`select start_date, end_date, budgeted_spending from budgets`),
		).resolves.toEqual([
			{ start_date: "2024-02-01", end_date: "2024-02-29", budgeted_spending: 10000 },
		]);
		await expect(
			database.all(sql`select budget_id, category_id, budgeted_spending from budget_categories`),
		).resolves.toEqual([{ budget_id: "budget", category_id: "category", budgeted_spending: 5000 }]);
	});

	it("creates the ledger tables", async () => {
		const database = await migrated();

		const tables = await database.all<{ name: string }>(
			sql`select name from sqlite_master where type = 'table' and name in ('accounts', 'entries', 'balances', 'transactions', 'imports', 'entry_keys') order by name`,
		);

		expect(tables.map((table) => table.name)).toEqual([
			"accounts",
			"balances",
			"entries",
			"entry_keys",
			"imports",
			"transactions",
		]);
	});

	it("is safe to run twice, which is what a start-up migration would do", async () => {
		await runMigrations(url);

		await expect(runMigrations(url)).resolves.toBeUndefined();
	});

	it("refuses a subtype that does not belong to the type", async () => {
		const database = await migrated();

		await expect(insertAccount(database, "a1", "credit_card", "savings")).rejects.toThrow();
		await expect(insertAccount(database, "a2", "depository", "hsa")).rejects.toThrow();
		await expect(insertAccount(database, "a3", "loan", null)).rejects.toThrow();
		await expect(insertAccount(database, "a4", "credit_card", null)).resolves.toBeDefined();
		await expect(insertAccount(database, "a5", "loan", "mortgage")).resolves.toBeDefined();
		await expect(insertAccount(database, "a6", "loan", "savings")).rejects.toThrow();
		await expect(insertAccount(database, "a7", "brokerage", null)).rejects.toThrow();
		await expect(insertAccount(database, "a8", "investment", "pea")).resolves.toBeDefined();
		await expect(insertAccount(database, "a9", "investment", "other")).resolves.toBeDefined();
		await expect(insertAccount(database, "a10", "investment", "401k")).rejects.toThrow();
		await expect(insertAccount(database, "a11", "investment", "mortgage")).rejects.toThrow();
		await expect(insertAccount(database, "a12", "loan", "pea")).rejects.toThrow();
		await expect(insertAccount(database, "a13", "property", "apartment")).resolves.toBeDefined();
		await expect(insertAccount(database, "a14", "property", null)).rejects.toThrow();
		await expect(insertAccount(database, "a15", "property", "pea")).rejects.toThrow();
		await expect(insertAccount(database, "a16", "vehicle", null)).resolves.toBeDefined();
		await expect(insertAccount(database, "a17", "vehicle", "car")).rejects.toThrow();
	});

	it("allows one opening anchor per account", async () => {
		const database = await migrated();
		await insertAccount(database, "a1", "depository", "checking");

		await insertEntry(database, "e1", "valuation", "opening_anchor");

		await expect(insertEntry(database, "e2", "valuation", "opening_anchor")).rejects.toThrow();
		await expect(insertEntry(database, "e3", "valuation", "reconciliation")).resolves.toBeDefined();
	});

	it("allows one reconciliation per account and date", async () => {
		const database = await migrated();
		await insertAccount(database, "a1", "depository", "checking");
		await insertAccount(database, "a2", "depository", "checking");
		await insertEntry(database, "e1", "valuation", "reconciliation", "2026-09-05");

		await expect(
			insertEntry(database, "e2", "valuation", "reconciliation", "2026-09-05"),
		).rejects.toThrow();
		await expect(
			insertEntry(database, "e3", "valuation", "reconciliation", "2026-09-06"),
		).resolves.toBeDefined();
		await expect(
			insertEntry(database, "e4", "valuation", "reconciliation", "2026-09-05", "a2"),
		).resolves.toBeDefined();
		await expect(
			insertEntry(database, "e5", "transaction", null, "2026-09-05"),
		).resolves.toBeDefined();
	});

	it("refuses a valuation kind on a transaction and an unknown kind", async () => {
		const database = await migrated();
		await insertAccount(database, "a1", "depository", "checking");

		await expect(insertEntry(database, "e1", "transaction", "opening_anchor")).rejects.toThrow();
		await expect(insertEntry(database, "e2", "valuation", null)).rejects.toThrow();
		await expect(insertEntry(database, "e3", "transfer", null)).rejects.toThrow();
	});

	it("starts a transaction with no locked field and refuses to delete its entry first", async () => {
		const database = await migrated();
		await insertAccount(database, "a1", "depository", "checking");
		await insertEntry(database, "e1", "transaction", null);

		await database.run(
			sql`insert into transactions (entry_id, label) values ('e1', 'Boulangerie')`,
		);

		await expect(
			database.get<{ locked: string }>(
				sql`select locked_fields as locked from transactions where entry_id = 'e1'`,
			),
		).resolves.toEqual({ locked: "{}" });
		await expect(database.run(sql`delete from entries where id = 'e1'`)).rejects.toThrow();
	});

	it("starts an account active and included in reports", async () => {
		const database = await migrated();
		await insertAccount(database, "a1", "depository", "checking");

		await expect(
			database.get<{ active: number; excluded: number }>(
				sql`select active, excluded_from_reports as excluded from accounts where id = 'a1'`,
			),
		).resolves.toEqual({ active: 1, excluded: 0 });
	});

	it("refuses a transaction row without its entry", async () => {
		const database = await migrated();

		await expect(
			database.run(sql`insert into transactions (entry_id, label) values ('nope', 'Boulangerie')`),
		).rejects.toThrow();
	});

	it("refuses an entry for an account that does not exist", async () => {
		const database = await migrated();

		await expect(insertEntry(database, "e1", "valuation", "opening_anchor")).rejects.toThrow();
	});
});

const insertImport = (database: Database, id: string, status: string, source = "ofx") =>
	database.run(
		sql`insert into imports (id, account_id, source, file_name, status, content, options, created_at) values (${id}, 'a1', ${source}, 'releve.ofx', ${status}, x'00', '{}', 0)`,
	);

const insertKey = (database: Database, key: string, entryId = "e1", source = "ofx") =>
	database.run(
		sql`insert into entry_keys (entry_id, account_id, source, key, import_id) values (${entryId}, 'a1', ${source}, ${key}, null)`,
	);

describe("imports and entry keys", () => {
	it("refuses an unknown import status or source", async () => {
		const database = await migrated();
		await insertAccount(database, "a1", "depository", "checking");

		await expect(insertImport(database, "i1", "previewed")).resolves.toBeDefined();
		await expect(insertImport(database, "i2", "confirmed")).resolves.toBeDefined();
		await expect(insertImport(database, "i3", "reverted")).resolves.toBeDefined();
		await expect(insertImport(database, "i4", "previewed", "csv")).resolves.toBeDefined();
		await expect(insertImport(database, "i5", "previewed", "qif")).resolves.toBeDefined();
		await expect(insertImport(database, "i6", "previewed", "xls")).rejects.toThrow();
		await expect(insertImport(database, "i7", "cancelled")).rejects.toThrow();
	});

	it("holds a key once per account and source, and protects its entry", async () => {
		const database = await migrated();
		await insertAccount(database, "a1", "depository", "checking");
		await insertEntry(database, "e1", "transaction", null);
		await insertEntry(database, "e2", "transaction", null);

		await expect(insertKey(database, "fp:1")).resolves.toBeDefined();
		await expect(insertKey(database, "fp:1", "e2")).rejects.toThrow();
		await expect(insertKey(database, "fp:2", "e1", "qif")).resolves.toBeDefined();
		await expect(insertKey(database, "fp:2", "e1", "xls")).rejects.toThrow();
		await expect(insertKey(database, "fp:1", "e1", "csv")).resolves.toBeDefined();
		await expect(insertKey(database, "fp:3", "nope")).rejects.toThrow();
		await expect(database.run(sql`delete from entries where id = 'e1'`)).rejects.toThrow();
	});

	it("links a snapshot to the import that wrote it, and protects that import", async () => {
		const database = await migrated();
		await insertAccount(database, "a1", "depository", "checking");
		await insertImport(database, "i1", "confirmed");
		await insertEntry(database, "e1", "valuation", "reconciliation");

		await expect(
			database.run(sql`update entries set import_id = 'nope' where id = 'e1'`),
		).rejects.toThrow();
		await database.run(sql`update entries set import_id = 'i1' where id = 'e1'`);
		await expect(database.run(sql`delete from imports where id = 'i1'`)).rejects.toThrow();
		await expect(
			database.get<{ importId: string | null }>(
				sql`select import_id as importId from entries where id = 'e1'`,
			),
		).resolves.toEqual({ importId: "i1" });
		const indexes = await database.all<{ name: string }>(
			sql`select name from pragma_index_list('entries') where name = 'entries_import'`,
		);
		expect(indexes).toEqual([{ name: "entries_import" }]);
	});

	it("starts a transaction not flagged as a possible duplicate", async () => {
		const database = await migrated();
		await insertAccount(database, "a1", "depository", "checking");
		await insertEntry(database, "e1", "transaction", null);
		await database.run(
			sql`insert into transactions (entry_id, label) values ('e1', 'Boulangerie')`,
		);

		await expect(
			database.get<{ flag: number }>(
				sql`select possible_duplicate as flag from transactions where entry_id = 'e1'`,
			),
		).resolves.toEqual({ flag: 0 });
	});
});

/**
 * A database migrated up to, not including, the migration whose tag starts
 * with `tag`.
 */
async function migratedBefore(tag: string): Promise<Database> {
	await migrateBefore(url, tag);

	return createDb(url);
}

const insertUser = (database: Database, id: string, role: string | null) =>
	database.run(
		sql`insert into users (id, name, email, role) values (${id}, 'A', ${`${id}@example.test`}, ${role})`,
	);

describe("users and settings", () => {
	it("accepts only admin, member and guest roles, and requires one", async () => {
		const database = await migrated();

		await expect(insertUser(database, "u1", "admin")).resolves.toBeDefined();
		await expect(insertUser(database, "u2", "guest")).resolves.toBeDefined();
		await expect(insertUser(database, "u3", "owner")).rejects.toThrow();
		await expect(insertUser(database, "u4", null)).rejects.toThrow();
		await expect(insertUser(database, "u5", "member")).resolves.toBeDefined();
		await expect(insertUser(database, "u6", "viewer")).rejects.toThrow();
	});

	it("upgrades viewers and invitations without losing authentication or invitation data", async () => {
		const before = await migratedBefore("0113_household_roles");
		await insertAccount(before, "a1", "depository", "checking");
		await insertUser(before, "u1", "admin");
		await insertUser(before, "u2", "viewer");
		await before.run(
			sql`update users set default_account_id = 'a1', locale = 'fr', two_factor_enabled = 1 where id = 'u2'`,
		);
		await before.run(
			sql`insert into sessions (id, expires_at, token, updated_at, user_id) values ('s1', 1, 't1', 0, 'u2')`,
		);
		await before.run(
			sql`insert into auth_accounts (id, account_id, provider_id, user_id, password, updated_at) values ('c1', 'u2', 'credential', 'u2', 'hash', 0)`,
		);
		await before.run(
			sql`insert into two_factors (id, secret, backup_codes, user_id) values ('f1', 'secret', 'codes', 'u2')`,
		);
		await before.run(
			sql`insert into passkeys (id, name, public_key, user_id, factor_id, user_handle, credential_id, counter, device_type, backed_up)
				values ('p1', 'Test key', 'public-key', 'u2', 'f1', 'handle', 'credential-id', 1, 'singleDevice', 0)`,
		);
		await before.run(
			sql`insert into invitations (id, email, role, token_hash, inviter_id, expires_at, accepted_at, created_at) values
				('i1', 'pending@example.test', 'viewer', 'pending-hash', 'u1', 10, null, 1),
				('i2', 'u2@example.test', 'viewer', 'used-hash', 'u1', 11, 2, 1),
				('i3', 'admin@example.test', 'admin', 'admin-hash', 'u1', 12, null, 1)`,
		);
		const oldUsers = await before.all<{ role: string }>(sql`select * from users order by id`);
		const oldInvitations = await before.all<{ role: string }>(
			sql`select * from invitations order by id`,
		);
		const authRows = sql`select sessions.token, auth_accounts.password, two_factors.secret
			from sessions join auth_accounts using (user_id) join two_factors using (user_id)`;
		const oldAuth = await before.all(authRows);
		const oldPasskeys = await before.all(sql`select * from passkeys`);
		before.$client.close();

		const database = await migrated();

		await expect(database.all(sql`select * from users order by id`)).resolves.toEqual(
			oldUsers.map((row) => (row.role === "viewer" ? { ...row, role: "guest" } : row)),
		);
		await expect(database.all(sql`select * from invitations order by id`)).resolves.toEqual(
			oldInvitations.map((row) => (row.role === "viewer" ? { ...row, role: "guest" } : row)),
		);
		await expect(database.all(authRows)).resolves.toEqual(oldAuth);
		await expect(database.all(sql`select * from passkeys`)).resolves.toEqual(oldPasskeys);
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
		await expect(
			database.run(sql`update invitations set role = 'viewer' where id = 'i1'`),
		).rejects.toThrow();
	});

	it("keeps an administrator's session, credential, two-factor and consent when 0044 rebuilds users", async () => {
		const before = await migratedBefore("0044");
		await insertUser(before, "u1", "admin");
		await before.run(sql`update users set two_factor_enabled = 1 where id = 'u1'`);
		await before.run(
			sql`insert into sessions (id, expires_at, token, updated_at, user_id) values ('s1', 0, 't1', 0, 'u1')`,
		);
		await before.run(
			sql`insert into auth_accounts (id, account_id, provider_id, user_id, password, updated_at) values ('c1', 'u1', 'credential', 'u1', 'hash', 0)`,
		);
		await before.run(
			sql`insert into two_factors (id, secret, backup_codes, user_id) values ('f1', 'secret', 'codes', 'u1')`,
		);
		await before.run(
			sql`insert into oauth_clients (id, client_id, redirect_uris, user_id) values ('k1', 'client', '[]', 'u1')`,
		);
		await before.run(
			sql`insert into oauth_consents (id, client_id, user_id, scopes, created_at, updated_at) values ('o1', 'client', 'u1', '["archant:read"]', 0, 0)`,
		);
		await before.run(
			sql`insert into oauth_refresh_tokens (id, token, client_id, user_id, expires_at, created_at, scopes) values ('r1', 'refresh', 'client', 'u1', 0, 0, '[]')`,
		);
		await before.run(
			sql`insert into oauth_access_tokens (id, token, client_id, user_id, expires_at, created_at, scopes) values ('a1', 'access', 'client', 'u1', 0, 0, '[]')`,
		);
		before.$client.close();

		const database = await migrated();

		await expect(
			database.all(sql`select id, email, role, two_factor_enabled as twoFactorEnabled from users`),
		).resolves.toEqual([
			{ id: "u1", email: "u1@example.test", role: "admin", twoFactorEnabled: 1 },
		]);
		await expect(database.all(sql`select id from sessions`)).resolves.toEqual([{ id: "s1" }]);
		await expect(database.all(sql`select password from auth_accounts`)).resolves.toEqual([
			{ password: "hash" },
		]);
		await expect(database.all(sql`select id from two_factors`)).resolves.toEqual([{ id: "f1" }]);
		await expect(database.all(sql`select id from oauth_consents`)).resolves.toEqual([{ id: "o1" }]);
		await expect(database.all(sql`select user_id as userId from oauth_clients`)).resolves.toEqual([
			{ userId: "u1" },
		]);
		await expect(database.all(sql`select id from oauth_refresh_tokens`)).resolves.toEqual([
			{ id: "r1" },
		]);
		await expect(database.all(sql`select id from oauth_access_tokens`)).resolves.toEqual([
			{ id: "a1" },
		]);
		await expect(insertUser(database, "u2", "guest")).resolves.toBeDefined();
		await expect(insertUser(database, "u3", "owner")).rejects.toSatisfy(
			(error: unknown) =>
				error instanceof Error && String(error.cause).includes("users_role_check"),
		);
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
	});

	it("keeps a user's default account and session when 0082 rebuilds users, on the name order", async () => {
		const before = await migratedBefore("0082");
		await insertAccount(before, "a1", "depository", "checking");
		await insertUser(before, "u1", "admin");
		await before.run(sql`update users set default_account_id = 'a1' where id = 'u1'`);
		await before.run(
			sql`insert into sessions (id, expires_at, token, updated_at, user_id) values ('s1', 0, 't1', 0, 'u1')`,
		);
		before.$client.close();

		const database = await migrated();

		await expect(
			database.all(
				sql`select default_account_id as defaultAccountId, default_account_order as defaultAccountOrder from users`,
			),
		).resolves.toEqual([{ defaultAccountId: "a1", defaultAccountOrder: "name_asc" }]);
		await expect(database.all(sql`select id from sessions`)).resolves.toEqual([{ id: "s1" }]);
		await expect(
			database.run(sql`update users set default_account_order = 'random' where id = 'u1'`),
		).rejects.toSatisfy(
			(error: unknown) =>
				error instanceof Error && String(error.cause).includes("users_default_account_order_check"),
		);
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
	});

	it("gives an existing user Sure's default period when 0103 adds it, a known key only", async () => {
		const before = await migratedBefore("0103");
		await insertUser(before, "u1", "admin");
		before.$client.close();

		const database = await migrated();

		await expect(
			database.all(sql`select default_period as defaultPeriod from users`),
		).resolves.toEqual([{ defaultPeriod: "last_30_days" }]);
		await expect(
			database.run(sql`update users set default_period = '1M' where id = 'u1'`),
		).rejects.toSatisfy(
			(error: unknown) =>
				error instanceof Error && String(error.cause).includes("users_default_period_check"),
		);
	});

	it("reads no reports layout for an existing user when 0105 adds it", async () => {
		const before = await migratedBefore("0105");
		await insertUser(before, "u1", "admin");
		before.$client.close();

		const database = await migrated();

		await expect(
			database.all(sql`select reports_layout as reportsLayout from users`),
		).resolves.toEqual([{ reportsLayout: null }]);
	});

	it("defaults existing entries to unreconciled and refuses an unknown reconciliation status", async () => {
		const before = await migratedBefore("0106");
		await insertAccount(before, "a1", "depository", "checking");
		await insertEntry(before, "e1", "transaction", null);
		await before.run(sql`insert into transactions (entry_id, label) values ('e1', 'Cotisation')`);
		before.$client.close();

		const database = await migrated();

		await expect(
			database.all(sql`select reconciliation_status as status, label from entries
				join transactions on entry_id = entries.id`),
		).resolves.toEqual([{ status: "unreconciled", label: "Cotisation" }]);
		await expect(
			database.run(sql`update entries set reconciliation_status = 'unknown'`),
		).rejects.toSatisfy(
			(error: unknown) =>
				error instanceof Error &&
				String(error.cause).includes("entries_reconciliation_status_check"),
		);
	});

	it("holds one pending invitation per email, a known role only, gone with its inviter", async () => {
		const database = await migrated();
		await insertUser(database, "u1", "admin");
		const insertInvitation = (
			id: string,
			{
				email = "camille@example.test",
				role = "guest",
				acceptedAt = null,
				hash = id,
			}: { email?: string; role?: string; acceptedAt?: number | null; hash?: string } = {},
		) =>
			database.run(
				sql`insert into invitations (id, email, role, token_hash, inviter_id, expires_at, accepted_at, created_at) values (${id}, ${email}, ${role}, ${hash}, 'u1', 1, ${acceptedAt}, 0)`,
			);

		await expect(insertInvitation("i1")).resolves.toBeDefined();
		await expect(insertInvitation("i2")).rejects.toThrow();
		await expect(insertInvitation("i3", { acceptedAt: 5 })).resolves.toBeDefined();
		await expect(insertInvitation("i4", { acceptedAt: 6 })).resolves.toBeDefined();
		await expect(
			insertInvitation("i5", { email: "dominique@example.test", role: "admin" }),
		).resolves.toBeDefined();
		await expect(
			insertInvitation("i6", { email: "eve@example.test", role: "owner" }),
		).rejects.toSatisfy(
			(error: unknown) =>
				error instanceof Error && String(error.cause).includes("invitations_role_check"),
		);
		await expect(
			insertInvitation("i7", { email: "eve@example.test", hash: "i1" }),
		).rejects.toThrow();

		await database.run(sql`delete from users where id = 'u1'`);

		await expect(database.all(sql`select id from invitations`)).resolves.toEqual([]);
	});

	it("holds a setting once, so inserting its key is a one-time claim", async () => {
		const database = await migrated();
		const claim = () =>
			database.run(
				sql`insert into settings (key, value, updated_at) values ('setup_completed_at', '0', 0)`,
			);

		await expect(claim()).resolves.toBeDefined();
		await expect(claim()).rejects.toThrow();
	});

	it("deletes a user's sessions and credentials with the user", async () => {
		const database = await migrated();
		await insertUser(database, "u1", "admin");
		await database.run(
			sql`insert into sessions (id, expires_at, token, updated_at, user_id) values ('s1', 0, 't1', 0, 'u1')`,
		);
		await database.run(
			sql`insert into auth_accounts (id, account_id, provider_id, user_id, updated_at) values ('c1', 'u1', 'credential', 'u1', 0)`,
		);

		await database.run(sql`delete from users where id = 'u1'`);

		await expect(database.all(sql`select id from sessions`)).resolves.toEqual([]);
		await expect(database.all(sql`select id from auth_accounts`)).resolves.toEqual([]);
	});
});

describe("import mappings", () => {
	it("holds one mapping per account and goes with its account", async () => {
		const database = await migrated();
		await insertAccount(database, "a1", "depository", "checking");
		const insertMapping = (accountId: string) =>
			database.run(
				sql`insert into import_mappings (account_id, mapping, updated_at) values (${accountId}, '{}', 0)`,
			);

		await expect(insertMapping("a1")).resolves.toBeDefined();
		await expect(insertMapping("a1")).rejects.toThrow();
		await expect(insertMapping("nope")).rejects.toThrow();

		await database.run(sql`delete from accounts where id = 'a1'`);

		await expect(database.all(sql`select account_id from import_mappings`)).resolves.toEqual([]);
	});

	it("keeps every import and key when 0007 rebuilds their source checks", async () => {
		const before = await migratedBefore("0007");
		await insertAccount(before, "a1", "depository", "checking");
		await insertImport(before, "i1", "confirmed");
		await insertEntry(before, "e1", "transaction", null);
		await before.run(sql`update entries set import_id = 'i1' where id = 'e1'`);
		await before.run(
			sql`insert into entry_keys (entry_id, account_id, source, key, import_id) values ('e1', 'a1', 'ofx', 'fp:1', 'i1')`,
		);
		before.$client.close();

		const database = await migrated();

		await expect(
			database.all(sql`select entry_id, source, key, import_id from entry_keys`),
		).resolves.toEqual([{ entry_id: "e1", source: "ofx", key: "fp:1", import_id: "i1" }]);
		await expect(database.all(sql`select id, source from imports`)).resolves.toEqual([
			{ id: "i1", source: "ofx" },
		]);
		// The references to the rebuilt table still hold.
		await expect(database.run(sql`delete from imports where id = 'i1'`)).rejects.toThrow();
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
	});

	it("keeps every import, key and transaction when 0008 admits QIF", async () => {
		const before = await migratedBefore("0008");
		await insertAccount(before, "a1", "depository", "checking");
		await insertImport(before, "i1", "confirmed", "csv");
		await insertEntry(before, "e1", "transaction", null);
		await before.run(sql`insert into transactions (entry_id, label) values ('e1', 'Boulangerie')`);
		await before.run(
			sql`insert into entry_keys (entry_id, account_id, source, key, import_id) values ('e1', 'a1', 'csv', 'fp:1', 'i1')`,
		);
		before.$client.close();

		const database = await migrated();

		await expect(
			database.all(sql`select entry_id, source, key, import_id from entry_keys`),
		).resolves.toEqual([{ entry_id: "e1", source: "csv", key: "fp:1", import_id: "i1" }]);
		await expect(database.all(sql`select id, source from imports`)).resolves.toEqual([
			{ id: "i1", source: "csv" },
		]);
		await expect(database.all(sql`select label, reference from transactions`)).resolves.toEqual([
			{ label: "Boulangerie", reference: null },
		]);
		await expect(database.run(sql`delete from imports where id = 'i1'`)).rejects.toThrow();
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
	});
});

describe("import revert", () => {
	it("keeps every import and its links when 0009 adds the revert columns", async () => {
		const before = await migratedBefore("0009");
		await insertAccount(before, "a1", "depository", "checking");
		await insertImport(before, "i1", "confirmed");
		await insertEntry(before, "e1", "valuation", "reconciliation");
		await before.run(sql`update entries set import_id = 'i1' where id = 'e1'`);
		before.$client.close();

		const database = await migrated();

		// drizzle-kit generated the copy reading the two new columns from the
		// old table, which has neither: the migration failed on every database.
		await expect(
			database.all(
				sql`select id, status, reverted_at as revertedAt, previous_opening_date as previousOpeningDate from imports`,
			),
		).resolves.toEqual([
			{ id: "i1", status: "confirmed", revertedAt: null, previousOpeningDate: null },
		]);
		await expect(database.run(sql`delete from imports where id = 'i1'`)).rejects.toThrow();
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
	});
});

const insertCategory = (
	database: Database,
	id: string,
	name: string,
	parentId: string | null = null,
) =>
	database.run(
		sql`insert into categories (id, name, color, icon, parent_id, created_at, updated_at) values (${id}, ${name}, '#e99537', 'tag', ${parentId}, 0, 0)`,
	);

/** A category before 0092, which still required an income or expense kind. */
const insertKindedCategory = (
	database: Database,
	id: string,
	name: string,
	kind = "expense",
	parentId: string | null = null,
) =>
	database.run(
		sql`insert into categories (id, name, kind, color, icon, parent_id, created_at, updated_at) values (${id}, ${name}, ${kind}, '#e99537', 'tag', ${parentId}, 0, 0)`,
	);

describe("categories", () => {
	it("keeps every category, its children, lines and envelopes when 0092 drops the kind", async () => {
		const before = await migratedBefore("0092");
		await insertKindedCategory(before, "c1", "Revenus", "income");
		await insertKindedCategory(before, "c2", "Salaire", "income", "c1");
		await insertKindedCategory(before, "c3", "Courses", "expense");
		await insertAccount(before, "a1", "depository", "checking");
		await insertEntry(before, "e1", "transaction", null);
		await before.run(
			sql`insert into transactions (entry_id, label, category_id, category_origin) values ('e1', 'Paie', 'c2', 'user')`,
		);
		await before.run(
			sql`insert into budgets (id, month, currency, budgeted_spending, expected_income, created_at, updated_at) values ('b1', '2026-09', 'EUR', 100000, 0, 0, 0)`,
		);
		await before.run(
			sql`insert into budget_categories (id, budget_id, category_id, budgeted_spending, created_at, updated_at) values ('bc1', 'b1', 'c1', 5000, 0, 0)`,
		);
		before.$client.close();

		const database = await migrated();

		await expect(
			database.all(
				sql`select id, name, color, icon, parent_id as parentId from categories order by id`,
			),
		).resolves.toEqual([
			{ id: "c1", name: "Revenus", color: "#e99537", icon: "tag", parentId: null },
			{ id: "c2", name: "Salaire", color: "#e99537", icon: "tag", parentId: "c1" },
			{ id: "c3", name: "Courses", color: "#e99537", icon: "tag", parentId: null },
		]);
		await expect(
			database.all(sql`select name from pragma_table_info('categories') where name = 'kind'`),
		).resolves.toEqual([]);
		await expect(
			database.get(sql`select category_id as categoryId from transactions where entry_id = 'e1'`),
		).resolves.toEqual({ categoryId: "c2" });
		await expect(
			database.get(sql`select category_id as categoryId from budget_categories where id = 'bc1'`),
		).resolves.toEqual({ categoryId: "c1" });
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
		// The rebuilt table keeps its case-folded unique name and its restricted parent.
		await expect(insertCategory(database, "c4", "courses")).rejects.toThrow();
		await expect(database.run(sql`delete from categories where id = 'c1'`)).rejects.toThrow();
	});

	it("holds a name once, ignoring case", async () => {
		const database = await migrated();
		await insertCategory(database, "c1", "Courses");

		await expect(insertCategory(database, "c2", "courses")).rejects.toThrow();
		await expect(insertCategory(database, "c3", "COURSES")).rejects.toThrow();
		await expect(insertCategory(database, "c4", "Courses bio")).resolves.toBeDefined();
	});

	it("refuses an unknown parent, and deleting a parent that still has children", async () => {
		const database = await migrated();
		await insertCategory(database, "c1", "Logement");

		await expect(insertCategory(database, "c2", "Loyer", "nope")).rejects.toThrow();
		await insertCategory(database, "c3", "Loyer", "c1");
		await expect(database.run(sql`delete from categories where id = 'c1'`)).rejects.toThrow();
	});

	it("leaves a transaction without category, and refuses to delete a category in use", async () => {
		const database = await migrated();
		await insertAccount(database, "a1", "depository", "checking");
		await insertEntry(database, "e1", "transaction", null);
		await insertCategory(database, "c1", "Courses");
		await database.run(
			sql`insert into transactions (entry_id, label) values ('e1', 'Boulangerie')`,
		);

		await expect(
			database.get(sql`select category_id as categoryId from transactions where entry_id = 'e1'`),
		).resolves.toEqual({ categoryId: null });
		await expect(
			database.run(sql`update transactions set category_id = 'nope' where entry_id = 'e1'`),
		).rejects.toThrow();
		await database.run(
			sql`update transactions set category_id = 'c1', category_origin = 'user' where entry_id = 'e1'`,
		);
		await expect(database.run(sql`delete from categories where id = 'c1'`)).rejects.toThrow();
		await expect(
			database.all(
				sql`select name from pragma_index_list('transactions') where name = 'transactions_category'`,
			),
		).resolves.toEqual([{ name: "transactions_category" }]);
	});

	it("keeps every transaction when 0011 adds the category column", async () => {
		const before = await migratedBefore("0011");
		await insertAccount(before, "a1", "depository", "checking");
		await insertEntry(before, "e1", "transaction", null);
		await before.run(
			sql`insert into transactions (entry_id, label, locked_fields) values ('e1', 'Boulangerie', '["label"]')`,
		);
		before.$client.close();

		const database = await migrated();

		await expect(
			database.all(
				sql`select entry_id as entryId, label, locked_fields as locked, category_id as categoryId from transactions`,
			),
		).resolves.toEqual([
			{ entryId: "e1", label: "Boulangerie", locked: '{"label":null}', categoryId: null },
		]);
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
	});

	it("accepts a user, rule or provider origin only", async () => {
		const database = await migrated();
		await insertAccount(database, "a1", "depository", "checking");
		await insertEntry(database, "e1", "transaction", null);
		await insertCategory(database, "c1", "Courses");
		await database.run(
			sql`insert into transactions (entry_id, label, category_id, category_origin) values ('e1', 'Boulangerie', 'c1', 'user')`,
		);
		const setOrigin = (origin: string) =>
			database.run(sql`update transactions set category_origin = ${origin} where entry_id = 'e1'`);

		await expect(setOrigin("rule")).resolves.toBeDefined();
		await expect(setOrigin("provider")).resolves.toBeDefined();
		await expect(setOrigin("maintenance")).rejects.toThrow();
	});

	it("records an origin exactly when a category is set", async () => {
		const database = await migrated();
		await insertAccount(database, "a1", "depository", "checking");
		await insertEntry(database, "e1", "transaction", null);
		await insertEntry(database, "e2", "transaction", null);
		await insertEntry(database, "e3", "transaction", null);
		await insertEntry(database, "e4", "transaction", null);
		await insertCategory(database, "c1", "Courses");
		const insertTransaction = (id: string, categoryId: string | null, origin: string | null) =>
			database.run(
				sql`insert into transactions (entry_id, label, category_id, category_origin) values (${id}, 'Boulangerie', ${categoryId}, ${origin})`,
			);

		await expect(insertTransaction("e1", null, null)).resolves.toBeDefined();
		await expect(insertTransaction("e2", "c1", "user")).resolves.toBeDefined();
		await expect(insertTransaction("e3", "c1", null)).rejects.toThrow();
		await expect(insertTransaction("e4", null, "user")).rejects.toThrow();
	});

	it("keeps every transaction and reference when 0012 rebuilds the table", async () => {
		const before = await migratedBefore("0012");
		await insertAccount(before, "a1", "depository", "checking");
		await insertEntry(before, "e1", "transaction", null);
		await insertEntry(before, "e2", "transaction", null);
		await insertKindedCategory(before, "c1", "Courses");
		await before.run(
			sql`insert into transactions (entry_id, label, notes, reference, excluded, possible_duplicate, locked_fields, category_id) values ('e1', 'Boulangerie', 'pain', '12', 1, 1, '["label"]', 'c1'), ('e2', 'Loyer', null, null, 0, 0, '[]', null)`,
		);
		before.$client.close();

		const database = await migrated();

		await expect(
			database.all(
				sql`select entry_id as entryId, label, notes, reference, excluded, possible_duplicate as possibleDuplicate, locked_fields as locked, category_id as categoryId, category_origin as categoryOrigin from transactions order by entry_id`,
			),
		).resolves.toEqual([
			{
				entryId: "e1",
				label: "Boulangerie",
				notes: "pain",
				reference: "12",
				excluded: 1,
				possibleDuplicate: 1,
				locked: '{"label":null,"category":null}',
				categoryId: "c1",
				// Before 0012 only a person could set a category, by hand in the
				// database; the row takes `user` and its lock rather than failing
				// the new check.
				categoryOrigin: "user",
			},
			{
				entryId: "e2",
				label: "Loyer",
				notes: null,
				reference: null,
				excluded: 0,
				possibleDuplicate: 0,
				locked: "{}",
				categoryId: null,
				categoryOrigin: null,
			},
		]);
		// The rebuilt table still refuses to lose its entry or its category.
		await expect(database.run(sql`delete from entries where id = 'e1'`)).rejects.toThrow();
		await expect(database.run(sql`delete from categories where id = 'c1'`)).rejects.toThrow();
		await expect(
			database.all(
				sql`select name from pragma_index_list('transactions') where name = 'transactions_category'`,
			),
		).resolves.toEqual([{ name: "transactions_category" }]);
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
	});
});

const insertMerchant = (database: Database, id: string, name: string) =>
	database.run(
		sql`insert into merchants (id, name, created_at, updated_at) values (${id}, ${name}, 0, 0)`,
	);

describe("merchants", () => {
	it("holds a name once, ignoring case", async () => {
		const database = await migrated();
		await insertMerchant(database, "m1", "Carrefour");

		await expect(insertMerchant(database, "m2", "carrefour")).rejects.toThrow();
		await expect(insertMerchant(database, "m3", "Carrefour Market")).resolves.toBeDefined();
	});

	it("keeps every transaction when 0013 adds the merchant column, and protects a used merchant", async () => {
		const before = await migratedBefore("0013");
		await insertAccount(before, "a1", "depository", "checking");
		await insertEntry(before, "e1", "transaction", null);
		await insertKindedCategory(before, "c1", "Courses");
		await before.run(
			sql`insert into transactions (entry_id, label, locked_fields, category_id, category_origin) values ('e1', 'CB CARREFOUR 1234', '["category"]', 'c1', 'user')`,
		);
		before.$client.close();

		const database = await migrated();

		await expect(
			database.all(
				sql`select entry_id as entryId, label, locked_fields as locked, category_id as categoryId, merchant_id as merchantId from transactions`,
			),
		).resolves.toEqual([
			{
				entryId: "e1",
				label: "CB CARREFOUR 1234",
				locked: '{"category":null}',
				categoryId: "c1",
				merchantId: null,
			},
		]);
		await expect(
			database.run(sql`update transactions set merchant_id = 'nope' where entry_id = 'e1'`),
		).rejects.toThrow();
		await insertMerchant(database, "m1", "Carrefour");
		await database.run(sql`update transactions set merchant_id = 'm1' where entry_id = 'e1'`);
		await expect(database.run(sql`delete from merchants where id = 'm1'`)).rejects.toThrow();
		await expect(
			database.all(
				sql`select name from pragma_index_list('transactions') where name = 'transactions_merchant'`,
			),
		).resolves.toEqual([{ name: "transactions_merchant" }]);
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
	});
});

const insertTag = (database: Database, id: string, name: string) =>
	database.run(
		sql`insert into tags (id, name, created_at, updated_at) values (${id}, ${name}, 0, 0)`,
	);

describe("tags", () => {
	it("holds a name once, ignoring case", async () => {
		const database = await migrated();
		await insertTag(database, "t1", "Vacances");

		await expect(insertTag(database, "t2", "vacances")).rejects.toThrow();
		await expect(insertTag(database, "t3", "Vacances 2026")).resolves.toBeDefined();
	});

	it("keeps every transaction when 0014 adds tags, and protects a tagging on both ends", async () => {
		const before = await migratedBefore("0014");
		await insertAccount(before, "a1", "depository", "checking");
		await insertEntry(before, "e1", "transaction", null);
		await insertMerchant(before, "m1", "Carrefour");
		await before.run(
			sql`insert into transactions (entry_id, label, locked_fields, merchant_id) values ('e1', 'CB CARREFOUR 1234', '["merchant"]', 'm1')`,
		);
		before.$client.close();

		const database = await migrated();

		await expect(
			database.all(
				sql`select entry_id as entryId, label, locked_fields as locked, merchant_id as merchantId from transactions`,
			),
		).resolves.toEqual([
			{ entryId: "e1", label: "CB CARREFOUR 1234", locked: '{"merchant":null}', merchantId: "m1" },
		]);
		await insertTag(database, "t1", "Vacances");
		await expect(
			database.run(sql`insert into taggings (transaction_id, tag_id) values ('e1', 'nope')`),
		).rejects.toThrow();
		await expect(
			database.run(sql`insert into taggings (transaction_id, tag_id) values ('nope', 't1')`),
		).rejects.toThrow();
		await database.run(sql`insert into taggings (transaction_id, tag_id) values ('e1', 't1')`);
		await expect(
			database.run(sql`insert into taggings (transaction_id, tag_id) values ('e1', 't1')`),
		).rejects.toThrow();
		await expect(database.run(sql`delete from tags where id = 't1'`)).rejects.toThrow();
		await expect(
			database.run(sql`delete from transactions where entry_id = 'e1'`),
		).rejects.toThrow();
		await expect(
			database.all(sql`select name from pragma_index_list('taggings') where name = 'taggings_tag'`),
		).resolves.toEqual([{ name: "taggings_tag" }]);
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
	});
});

const insertTransfer = (
	database: Database,
	id: string,
	outflow: string,
	inflow: string,
	kind = "internal_move",
) =>
	database.run(
		sql`insert into transfers (id, outflow_transaction_id, inflow_transaction_id, kind, created_at) values (${id}, ${outflow}, ${inflow}, ${kind}, 0)`,
	);

describe("transfers", () => {
	it("keeps every transaction when 0015 adds transfers, and holds each side once", async () => {
		const before = await migratedBefore("0015");
		await insertAccount(before, "a1", "depository", "checking");
		await insertAccount(before, "a2", "depository", "savings");
		await insertEntry(before, "e1", "transaction", null, "2026-09-01", "a1");
		await insertEntry(before, "e2", "transaction", null, "2026-09-01", "a2");
		await insertEntry(before, "e3", "transaction", null, "2026-09-01", "a2");
		await before.run(
			sql`insert into transactions (entry_id, label) values ('e1', 'Virement'), ('e2', 'Virement'), ('e3', 'Virement')`,
		);
		before.$client.close();

		const database = await migrated();

		await expect(
			database.all(sql`select entry_id as entryId from transactions order by entry_id`),
		).resolves.toEqual([{ entryId: "e1" }, { entryId: "e2" }, { entryId: "e3" }]);
		await expect(insertTransfer(database, "x0", "e1", "e2", "refund")).rejects.toThrow();
		await expect(insertTransfer(database, "x0", "e1", "e1")).rejects.toThrow();
		await expect(insertTransfer(database, "x0", "e1", "nope")).rejects.toThrow();
		await insertTransfer(database, "x1", "e1", "e2", "credit_card_payment");
		await expect(insertTransfer(database, "x2", "e1", "e3")).rejects.toThrow();
		await expect(insertTransfer(database, "x2", "e3", "e2")).rejects.toThrow();
		await expect(
			database.run(sql`delete from transactions where entry_id = 'e2'`),
		).rejects.toThrow();
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
	});
});

const insertRejectedTransfer = (database: Database, id: string, outflow: string, inflow: string) =>
	database.run(
		sql`insert into rejected_transfers (id, outflow_transaction_id, inflow_transaction_id, created_at) values (${id}, ${outflow}, ${inflow}, 0)`,
	);

/** Three transfers, two contributions, one of them already categorised, before 0093. */
async function contributionsBefore0093(withCategory: boolean) {
	const before = await migratedBefore("0093");
	await insertAccount(before, "a1", "depository", "checking");
	await insertAccount(before, "a2", "investment", "pea");
	await insertCategory(before, "c2", "Épargne");
	if (withCategory) {
		await insertCategory(before, "c1", "Contributions aux investissements");
	}
	await Promise.all(
		["e1", "e3", "e5"].map((id) => insertEntry(before, id, "transaction", null, "2026-09-01")),
	);
	await Promise.all(
		["e2", "e4", "e6"].map((id) =>
			insertEntry(before, id, "transaction", null, "2026-09-01", "a2"),
		),
	);
	await before.run(
		sql`insert into transactions (entry_id, label) values ('e1', 'A'), ('e2', 'B'), ('e4', 'D'), ('e5', 'E'), ('e6', 'F')`,
	);
	await before.run(
		sql`insert into transactions (entry_id, label, category_id, category_origin) values ('e3', 'C', 'c2', 'user')`,
	);
	await insertTransfer(before, "t1", "e1", "e2", "investment_contribution");
	await insertTransfer(before, "t2", "e3", "e4", "investment_contribution");
	await insertTransfer(before, "t3", "e5", "e6");
	before.$client.close();

	// Through 0093 only: 0118 then confirms these transfers, as the app does.
	await migrateBefore(url, "0094");
	const database = await createDb(url);
	db = database;

	return database.all(
		sql`select entry_id as id, category_id as categoryId, category_origin as origin from transactions order by entry_id`,
	);
}

describe("investment contributions", () => {
	it("gives 0093 every uncategorised contribution's outflow the household's category, as Sure's backfill", async () => {
		await expect(contributionsBefore0093(true)).resolves.toEqual([
			{ id: "e1", categoryId: "c1", origin: "rule" },
			{ id: "e2", categoryId: null, origin: null },
			{ id: "e3", categoryId: "c2", origin: "user" },
			{ id: "e4", categoryId: null, origin: null },
			{ id: "e5", categoryId: null, origin: null },
			{ id: "e6", categoryId: null, origin: null },
		]);
	});

	it("leaves 0093 every line as it was when the household has no such category", async () => {
		await expect(contributionsBefore0093(false)).resolves.toEqual([
			{ id: "e1", categoryId: null, origin: null },
			{ id: "e2", categoryId: null, origin: null },
			{ id: "e3", categoryId: "c2", origin: "user" },
			{ id: "e4", categoryId: null, origin: null },
			{ id: "e5", categoryId: null, origin: null },
			{ id: "e6", categoryId: null, origin: null },
		]);
	});
});

const snapshotLeaf = (conditionType: string, value: string | null) => ({
	conditionType,
	operator: ">",
	value,
	conditions: [],
});

const runSnapshot = (amount: string, nested: string) =>
	JSON.stringify({
		name: "Gros achat",
		conditions: [
			snapshotLeaf("transaction_amount", amount),
			{
				conditionType: "compound",
				operator: "or",
				value: null,
				conditions: [
					snapshotLeaf("transaction_name", "5000"),
					snapshotLeaf("transaction_amount", nested),
				],
			},
		],
		actions: [{ actionType: "exclude_transaction", value: null }],
	});

describe("merchant and tag colours", () => {
	it("gives 0094 each existing merchant and tag one of Sure's ten colours, and no website", async () => {
		const before = await migratedBefore("0094");
		await before.run(
			sql`insert into merchants (id, name, created_at, updated_at) values ('m1', 'A', 0, 0), ('m2', 'B', 0, 0)`,
		);
		await before.run(
			sql`insert into tags (id, name, created_at, updated_at) values ('t1', 'V', 0, 0)`,
		);
		before.$client.close();

		const database = await migrated();
		const rows = await database.all<{ color: string; website: string | null }>(
			sql`select color, website_url as website from merchants union all select color, null from tags`,
		);

		expect(rows).toHaveLength(3);
		for (const row of rows) {
			expect(CATEGORY_COLORS).toContain(row.color);
			expect(row.website).toBeNull();
		}
	});

	it("draws a colour for an insert that gives none, a bank sync's or an import's", async () => {
		const database = await migrated();
		const random = vi.spyOn(Math, "random").mockReturnValue(0.95);

		try {
			await database
				.insert(merchants)
				.values({ id: "m1", name: "Carrefour", createdAt: 0, updatedAt: 0 });
			await database
				.insert(tags)
				.values({ id: "t1", name: "Vacances", createdAt: 0, updatedAt: 0 });
		} finally {
			random.mockRestore();
		}

		await expect(
			database.all(sql`select color from merchants union all select color from tags`),
		).resolves.toEqual([{ color: CATEGORY_COLORS[9] }, { color: CATEGORY_COLORS[9] }]);
	});
});

describe("rejected transfers", () => {
	it("keeps every transfer when 0016 adds rejected pairs, and holds each pair once", async () => {
		const before = await migratedBefore("0016");
		await insertAccount(before, "a1", "depository", "checking");
		await insertAccount(before, "a2", "depository", "savings");
		await insertEntry(before, "e1", "transaction", null, "2026-09-01", "a1");
		await insertEntry(before, "e2", "transaction", null, "2026-09-01", "a2");
		await insertEntry(before, "e3", "transaction", null, "2026-09-01", "a2");
		await before.run(
			sql`insert into transactions (entry_id, label) values ('e1', 'Virement'), ('e2', 'Virement'), ('e3', 'Virement')`,
		);
		await insertTransfer(before, "x1", "e1", "e3");
		before.$client.close();

		const database = await migrated();

		await expect(
			database.all(sql`select id, outflow_transaction_id as outflow from transfers`),
		).resolves.toEqual([{ id: "x1", outflow: "e1" }]);
		await expect(insertRejectedTransfer(database, "r0", "e1", "e1")).rejects.toThrow();
		await expect(insertRejectedTransfer(database, "r0", "e1", "nope")).rejects.toThrow();
		await insertRejectedTransfer(database, "r1", "e1", "e2");
		await expect(insertRejectedTransfer(database, "r2", "e1", "e2")).rejects.toThrow();
		// One transaction may be refused with several others.
		await insertRejectedTransfer(database, "r2", "e3", "e2");
		await expect(
			database.run(sql`delete from transactions where entry_id = 'e2'`),
		).rejects.toThrow();
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
	});
});

describe("transfer status", () => {
	it("reads every transfer made before 0065 as pending, and holds a status Sure knows", async () => {
		const before = await migratedBefore("0065");
		await insertAccount(before, "a1", "depository", "checking");
		await insertAccount(before, "a2", "depository", "savings");
		await insertEntry(before, "e1", "transaction", null, "2026-09-01", "a1");
		await insertEntry(before, "e2", "transaction", null, "2026-09-01", "a2");
		await insertEntry(before, "e3", "transaction", null, "2026-09-01", "a1");
		await insertEntry(before, "e4", "transaction", null, "2026-09-01", "a2");
		await before.run(
			sql`insert into transactions (entry_id, label) values ('e1', 'Virement'), ('e2', 'Virement'), ('e3', 'Virement'), ('e4', 'Virement')`,
		);
		await insertTransfer(before, "x1", "e1", "e2", "internal_move");
		before.$client.close();

		// Through 0065 only: 0118 confirms what 0065 made pending.
		await migrateBefore(url, "0066");
		const database = await createDb(url);
		db = database;

		await expect(database.all(sql`select id, kind, status from transfers`)).resolves.toEqual([
			{ id: "x1", kind: "internal_move", status: "pending" },
		]);
		await expect(
			database.run(
				sql`insert into transfers (id, outflow_transaction_id, inflow_transaction_id, kind, status, created_at) values ('x2', 'e3', 'e4', 'internal_move', 'rejected', 0)`,
			),
		).rejects.toThrow();
		await database.run(
			sql`insert into transfers (id, outflow_transaction_id, inflow_transaction_id, kind, status, created_at) values ('x2', 'e3', 'e4', 'internal_move', 'confirmed', 0)`,
		);
		await expect(insertTransfer(database, "x3", "e3", "e2")).rejects.toThrow();
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
	});
});

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** 0065's `when` in the journal, the moment 0118 confirms transfers before. */
const TRANSFER_STATUS_WRITTEN_AT = 1_791_531_101_685;

/** Five transfers, three made before 0065 and two after, before 0118. */
async function household(locale: string | null) {
	const before = await migratedBefore("0118");
	await insertAccount(before, "a1", "depository", "checking");
	await insertAccount(before, "a2", "investment", null);
	await Promise.all(
		["e1", "e2", "e3", "e4", "e5", "e6", "e7", "e8", "e9", "e10"].map((id) =>
			insertEntry(
				before,
				id,
				"transaction",
				null,
				"2026-09-01",
				Number(id.slice(1)) % 2 === 1 ? "a1" : "a2",
			),
		),
	);
	await before.run(sql`insert into transactions (entry_id, label, one_time) values
		('e1', 'V', 1), ('e2', 'V', 1), ('e3', 'V', 0), ('e4', 'V', 0), ('e5', 'V', 0),
		('e6', 'V', 0), ('e7', 'V', 1), ('e8', 'V', 1), ('e9', 'V', 1), ('e10', 'V', 1)`);
	if (locale !== null) {
		await before.run(
			sql`insert into settings (key, value, updated_at) values ('locale', ${locale}, 0)`,
		);
	}
	const old = TRANSFER_STATUS_WRITTEN_AT - 1;
	const recent = TRANSFER_STATUS_WRITTEN_AT + 1;
	await before.run(sql`insert into transfers (id, outflow_transaction_id, inflow_transaction_id, kind, status, created_at) values
		('moved', 'e1', 'e2', 'internal_move', 'pending', ${old}),
		('contributed', 'e3', 'e4', 'investment_contribution', 'pending', ${old}),
		('categorised', 'e5', 'e6', 'investment_contribution', 'pending', ${old}),
		('proposed', 'e7', 'e8', 'investment_contribution', 'pending', ${recent}),
		('matched', 'e9', 'e10', 'internal_move', 'confirmed', ${recent})`);

	return before;
}

describe("transfers made before 0065", () => {
	it("confirms them as the app does, and leaves later proposals to review", async () => {
		const before = await household("en");
		await before.run(
			sql`insert into categories (id, name, color, icon, created_at, updated_at) values ('kept', 'Savings', '#000000', 'tag', 0, 0)`,
		);
		await before.run(
			sql`update transactions set category_id = 'kept', category_origin = 'user' where entry_id = 'e5'`,
		);
		before.$client.close();

		const database = await migrated();

		await expect(database.all(sql`select id, status from transfers order by id`)).resolves.toEqual([
			{ id: "categorised", status: "confirmed" },
			{ id: "contributed", status: "confirmed" },
			{ id: "matched", status: "confirmed" },
			{ id: "moved", status: "confirmed" },
			{ id: "proposed", status: "pending" },
		]);
		const created = await database.all<{ id: string; name: string; color: string; icon: string }>(
			sql`select id, name, color, icon from categories where id <> 'kept'`,
		);
		expect(created).toEqual([
			{
				id: expect.stringMatching(UUID_V4) as unknown,
				name: "Investment Contributions",
				color: "#0d9488",
				icon: "trending-up",
			},
		]);
		await expect(
			database.all(
				sql`select entry_id, one_time, category_id, category_origin from transactions order by cast(substr(entry_id, 2) as integer)`,
			),
		).resolves.toEqual([
			{ entry_id: "e1", one_time: 0, category_id: null, category_origin: null },
			{ entry_id: "e2", one_time: 0, category_id: null, category_origin: null },
			{ entry_id: "e3", one_time: 0, category_id: created[0]?.id, category_origin: "rule" },
			{ entry_id: "e4", one_time: 0, category_id: null, category_origin: null },
			{ entry_id: "e5", one_time: 0, category_id: "kept", category_origin: "user" },
			{ entry_id: "e6", one_time: 0, category_id: null, category_origin: null },
			{ entry_id: "e7", one_time: 1, category_id: null, category_origin: null },
			{ entry_id: "e8", one_time: 1, category_id: null, category_origin: null },
			{ entry_id: "e9", one_time: 1, category_id: null, category_origin: null },
			{ entry_id: "e10", one_time: 1, category_id: null, category_origin: null },
		]);
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
	});

	it("reuses the household's category, in French when no language is saved", async () => {
		const before = await household(null);
		await before.run(
			sql`insert into categories (id, name, color, icon, created_at, updated_at) values ('mine', 'contributions AUX investissements', '#000000', 'tag', 0, 0)`,
		);
		before.$client.close();

		const database = await migrated();

		await expect(database.all(sql`select id from categories`)).resolves.toEqual([{ id: "mine" }]);
		await expect(
			database.all(
				sql`select entry_id, category_id from transactions where category_id is not null order by entry_id`,
			),
		).resolves.toEqual([
			{ entry_id: "e3", category_id: "mine" },
			{ entry_id: "e5", category_id: "mine" },
		]);
	});

	it("creates no category when no old contribution needs one", async () => {
		const database = await migrated();

		await expect(database.all(sql`select id from categories`)).resolves.toEqual([]);
		// The cutoff 0118 writes by hand is the `created_at` drizzle records for 0065.
		await expect(
			database.all(
				sql`select count(*) as n from __drizzle_migrations where created_at = ${TRANSFER_STATUS_WRITTEN_AT}`,
			),
		).resolves.toEqual([{ n: 1 }]);
	});
});

describe("loan subtypes", () => {
	it("takes Sure's seven at 0064, a consumer loan becoming Sure's other loan with its details", async () => {
		const before = await migratedBefore("0064");
		await before.run(
			sql`insert into accounts (id, name, type, subtype, currency, details, created_at, updated_at) values ('a1', 'Crédit auto', 'loan', 'consumer', 'EUR', ${LEGACY_LOAN_AFTER_0058}, 0, 0)`,
		);
		await insertAccount(before, "a2", "loan", "mortgage");
		before.$client.close();

		const database = await migrated();

		await expect(
			database.all(sql`select id, subtype, details from accounts order by id`),
		).resolves.toEqual([
			{ id: "a1", subtype: "other", details: LEGACY_LOAN_AFTER_0058 },
			{ id: "a2", subtype: "mortgage", details: null },
		]);
		await expect(
			Promise.all(
				["student", "auto", "home_equity", "line_of_credit", "business"].map((subtype) =>
					insertAccount(database, subtype, "loan", subtype),
				),
			),
		).resolves.toHaveLength(5);
		await expect(insertAccount(database, "s6", "loan", "consumer")).rejects.toThrow();
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
	});
});

describe("depository subtypes", () => {
	it("keeps every account's subtype at 0073, then takes Sure's depository subtypes and none", async () => {
		const before = await migratedBefore("0073");
		await insertAccount(before, "a1", "depository", "checking");
		await insertAccount(before, "a2", "depository", "savings");
		await insertAccount(before, "a3", "credit_card", null);
		await insertAccount(before, "a4", "loan", "mortgage");
		// The rebuild drops `accounts`: an entry on it must outlive the drop.
		await insertEntry(before, "e1", "valuation", "reconciliation");
		await expect(insertAccount(before, "a5", "depository", null)).rejects.toThrow();
		before.$client.close();

		const database = await migrated();

		await expect(database.all(sql`select id, account_id from entries`)).resolves.toEqual([
			{ id: "e1", account_id: "a1" },
		]);

		await expect(
			database.all(sql`select id, type, subtype from accounts order by id`),
		).resolves.toEqual([
			{ id: "a1", type: "depository", subtype: "checking" },
			{ id: "a2", type: "depository", subtype: "savings" },
			{ id: "a3", type: "credit_card", subtype: null },
			{ id: "a4", type: "loan", subtype: "mortgage" },
		]);
		await expect(insertAccount(database, "b1", "depository", null)).resolves.toBeDefined();
		await expect(
			Promise.all(
				["cash", "cd", "money_market"].map((subtype) =>
					insertAccount(database, subtype, "depository", subtype),
				),
			),
		).resolves.toHaveLength(3);
		await expect(insertAccount(database, "b2", "depository", "hsa")).rejects.toThrow();
		await expect(insertAccount(database, "b3", "loan", null)).rejects.toThrow();
		await expect(insertAccount(database, "b4", "credit_card", "cash")).rejects.toThrow();
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
	});
});

describe("investment subtypes", () => {
	it("keeps every account's subtype at 0075, then takes Sure's European and generic subtypes and none", async () => {
		const before = await migratedBefore("0075");
		await insertAccount(before, "a1", "depository", "checking");
		await insertAccount(before, "a2", "investment", "pea");
		await insertAccount(before, "a3", "investment", "assurance_vie");
		await insertAccount(before, "a4", "investment", "brokerage");
		await insertAccount(before, "a5", "investment", "other");
		await insertAccount(before, "a6", "depository", null);
		// The rebuild drops `accounts`: an entry on it must outlive the drop.
		await insertEntry(before, "e1", "valuation", "reconciliation");
		await expect(insertAccount(before, "a7", "investment", "pillar_3a")).rejects.toThrow();
		await expect(insertAccount(before, "a8", "investment", null)).rejects.toThrow();
		before.$client.close();

		const database = await migrated();

		await expect(database.all(sql`select id, account_id from entries`)).resolves.toEqual([
			{ id: "e1", account_id: "a1" },
		]);
		await expect(
			database.all(sql`select id, type, subtype from accounts order by id`),
		).resolves.toEqual([
			{ id: "a1", type: "depository", subtype: "checking" },
			{ id: "a2", type: "investment", subtype: "pea" },
			{ id: "a3", type: "investment", subtype: "assurance_vie" },
			{ id: "a4", type: "investment", subtype: "brokerage" },
			{ id: "a5", type: "investment", subtype: "other" },
			{ id: "a6", type: "depository", subtype: null },
		]);
		await expect(insertAccount(database, "b1", "investment", null)).resolves.toBeDefined();
		const added = [
			"pillar_3a",
			"riester",
			"pension",
			"retirement",
			"mutual_fund",
			"gold",
			"angel",
			"trust",
		];
		await expect(
			Promise.all(added.map((subtype) => insertAccount(database, subtype, "investment", subtype))),
		).resolves.toHaveLength(added.length);
		await expect(insertAccount(database, "b2", "investment", "401k")).rejects.toThrow();
		await expect(insertAccount(database, "b3", "loan", "pension")).rejects.toThrow();
		await expect(insertAccount(database, "b4", "loan", null)).rejects.toThrow();
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
	});
});

describe("property subtypes", () => {
	it("keeps every account and its details at 0077, then takes Sure's ten property subtypes", async () => {
		const before = await migratedBefore("0077");
		await insertAccount(before, "a1", "property", "apartment");
		await insertAccount(before, "a2", "vehicle", null);
		await before.run(
			sql`insert into accounts (id, name, type, subtype, currency, details, created_at, updated_at) values ('a3', 'A', 'credit_card', null, 'EUR', '{"apr":159900}', 0, 0)`,
		);
		// The rebuild drops `accounts`: an entry on it must outlive the drop.
		await insertEntry(before, "e1", "valuation", "reconciliation");
		await expect(insertAccount(before, "a4", "property", "agri_land")).rejects.toThrow();
		before.$client.close();

		const database = await migrated();

		await expect(database.all(sql`select id, account_id from entries`)).resolves.toEqual([
			{ id: "e1", account_id: "a1" },
		]);
		await expect(
			database.all(sql`select id, type, subtype, details from accounts order by id`),
		).resolves.toEqual([
			{ id: "a1", type: "property", subtype: "apartment", details: null },
			{ id: "a2", type: "vehicle", subtype: null, details: null },
			{ id: "a3", type: "credit_card", subtype: null, details: '{"apr":159900}' },
		]);
		const added = ["multi_family_home", "condominium", "townhouse", "agri_land"];
		await expect(
			Promise.all(added.map((subtype) => insertAccount(database, subtype, "property", subtype))),
		).resolves.toHaveLength(added.length);
		await expect(insertAccount(database, "b1", "property", "rented")).rejects.toThrow();
		await expect(insertAccount(database, "b2", "property", null)).rejects.toThrow();
		await expect(insertAccount(database, "b3", "loan", "condominium")).rejects.toThrow();
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
	});
});

describe("other asset and other liability accounts", () => {
	it("keeps every account at 0078, then takes Sure's other asset and other liability without a subtype", async () => {
		const before = await migratedBefore("0078");
		await insertAccount(before, "a1", "property", "apartment");
		await insertAccount(before, "a2", "depository", null);
		await insertEntry(before, "e1", "valuation", "reconciliation");
		await expect(insertAccount(before, "a3", "other_asset", null)).rejects.toThrow();
		before.$client.close();

		const database = await migrated();

		await expect(database.all(sql`select id, account_id from entries`)).resolves.toEqual([
			{ id: "e1", account_id: "a1" },
		]);
		await expect(
			database.all(sql`select id, type, subtype from accounts order by id`),
		).resolves.toEqual([
			{ id: "a1", type: "property", subtype: "apartment" },
			{ id: "a2", type: "depository", subtype: null },
		]);
		await expect(insertAccount(database, "b1", "other_asset", null)).resolves.toBeDefined();
		await expect(insertAccount(database, "b2", "other_liability", null)).resolves.toBeDefined();
		await expect(insertAccount(database, "b3", "other_asset", "savings")).rejects.toThrow();
		await expect(insertAccount(database, "b4", "other_liability", "other")).rejects.toThrow();
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
	});
});

describe("loan accounts", () => {
	it("keeps every account, entry and CSV mapping when 0018 rebuilds accounts", async () => {
		const before = await migratedBefore("0018");
		await insertAccount(before, "a1", "depository", "checking");
		await insertAccount(before, "a2", "credit_card", null);
		await insertEntry(before, "e1", "valuation", "opening_anchor");
		await insertEntry(before, "e2", "transaction", null);
		await before.run(sql`insert into transactions (entry_id, label) values ('e2', 'Boulangerie')`);
		await before.run(
			sql`insert into import_mappings (account_id, mapping, updated_at) values ('a1', '{"skipRows":2}', 0)`,
		);
		await insertImport(before, "i1", "confirmed");
		before.$client.close();

		const database = await migrated();

		await expect(
			database.all(sql`select id, type, subtype, details from accounts order by id`),
		).resolves.toEqual([
			{ id: "a1", type: "depository", subtype: "checking", details: null },
			{ id: "a2", type: "credit_card", subtype: null, details: null },
		]);
		await expect(database.all(sql`select id from entries order by id`)).resolves.toEqual([
			{ id: "e1" },
			{ id: "e2" },
		]);
		// Dropping the old table must not cascade to the mappings that point at it.
		await expect(
			database.all(sql`select account_id as accountId, mapping from import_mappings`),
		).resolves.toEqual([{ accountId: "a1", mapping: '{"skipRows":2}' }]);
		await expect(database.all(sql`select id from imports`)).resolves.toEqual([{ id: "i1" }]);
		await expect(insertAccount(database, "a3", "loan", "auto")).resolves.toBeDefined();
		await expect(database.run(sql`delete from accounts where id = 'a1'`)).rejects.toThrow();
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
	});
});

describe("investment accounts", () => {
	it("keeps every account, entry and CSV mapping when 0019 rebuilds accounts", async () => {
		const before = await migratedBefore("0019");
		await insertAccount(before, "a1", "depository", "checking");
		await insertAccount(before, "a2", "credit_card", null);
		await before.run(
			sql`insert into accounts (id, name, type, subtype, currency, details, created_at, updated_at) values ('a3', 'A', 'loan', 'mortgage', 'EUR', '{"originalAmount":20000000,"interestRate":345,"endDate":"2045-01-01"}', 0, 0)`,
		);
		await insertEntry(before, "e1", "valuation", "opening_anchor");
		await insertEntry(before, "e2", "transaction", null);
		await before.run(sql`insert into transactions (entry_id, label) values ('e2', 'Boulangerie')`);
		await before.run(
			sql`insert into import_mappings (account_id, mapping, updated_at) values ('a1', '{"skipRows":2}', 0)`,
		);
		await insertImport(before, "i1", "confirmed");
		before.$client.close();

		const database = await migrated();

		await expect(
			database.all(sql`select id, type, subtype, details from accounts order by id`),
		).resolves.toEqual([
			{ id: "a1", type: "depository", subtype: "checking", details: null },
			{ id: "a2", type: "credit_card", subtype: null, details: null },
			{
				id: "a3",
				type: "loan",
				subtype: "mortgage",
				details: LEGACY_LOAN_AFTER_0058,
			},
		]);
		await expect(database.all(sql`select id from entries order by id`)).resolves.toEqual([
			{ id: "e1" },
			{ id: "e2" },
		]);
		await expect(
			database.all(sql`select account_id as accountId, mapping from import_mappings`),
		).resolves.toEqual([{ accountId: "a1", mapping: '{"skipRows":2}' }]);
		await expect(database.all(sql`select id from imports`)).resolves.toEqual([{ id: "i1" }]);
		await expect(
			insertAccount(database, "a4", "investment", "assurance_vie"),
		).resolves.toBeDefined();
		await expect(database.run(sql`delete from accounts where id = 'a1'`)).rejects.toThrow();
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
	});
});

describe("property and vehicle accounts", () => {
	it("keeps every account, entry, CSV mapping and import when 0020 rebuilds accounts", async () => {
		const before = await migratedBefore("0020");
		await insertAccount(before, "a1", "depository", "checking");
		await insertAccount(before, "a2", "investment", "pea");
		await before.run(
			sql`insert into accounts (id, name, type, subtype, currency, details, created_at, updated_at) values ('a3', 'A', 'loan', 'mortgage', 'EUR', '{"originalAmount":20000000,"interestRate":345,"endDate":"2045-01-01"}', 0, 0)`,
		);
		await insertEntry(before, "e1", "valuation", "opening_anchor");
		await insertEntry(before, "e2", "transaction", null);
		await before.run(sql`insert into transactions (entry_id, label) values ('e2', 'Boulangerie')`);
		await before.run(
			sql`insert into import_mappings (account_id, mapping, updated_at) values ('a1', '{"skipRows":2}', 0)`,
		);
		await insertImport(before, "i1", "confirmed");
		before.$client.close();

		const database = await migrated();

		await expect(
			database.all(sql`select id, type, subtype, details from accounts order by id`),
		).resolves.toEqual([
			{ id: "a1", type: "depository", subtype: "checking", details: null },
			{ id: "a2", type: "investment", subtype: "pea", details: null },
			{
				id: "a3",
				type: "loan",
				subtype: "mortgage",
				details: LEGACY_LOAN_AFTER_0058,
			},
		]);
		await expect(database.all(sql`select id from entries order by id`)).resolves.toEqual([
			{ id: "e1" },
			{ id: "e2" },
		]);
		await expect(
			database.all(sql`select account_id as accountId, mapping from import_mappings`),
		).resolves.toEqual([{ accountId: "a1", mapping: '{"skipRows":2}' }]);
		await expect(database.all(sql`select id from imports`)).resolves.toEqual([{ id: "i1" }]);
		await expect(
			insertAccount(database, "a4", "property", "single_family_home"),
		).resolves.toBeDefined();
		await expect(insertAccount(database, "a5", "vehicle", null)).resolves.toBeDefined();
		await expect(database.run(sql`delete from accounts where id = 'a1'`)).rejects.toThrow();
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
	});
});

const insertRule = (database: Database, id: string) =>
	database.run(sql`insert into rules (id, created_at, updated_at) values (${id}, 0, 0)`);
const insertCondition = (
	database: Database,
	id: string,
	type: string,
	operator: string,
	parentId: string | null = null,
) =>
	database.run(
		sql`insert into rule_conditions (id, rule_id, parent_id, position, condition_type, operator, value) values (${id}, 'r1', ${parentId}, 0, ${type}, ${operator}, 'x')`,
	);
const insertAction = (database: Database, id: string, type: string) =>
	database.run(
		sql`insert into rule_actions (id, rule_id, position, action_type, value) values (${id}, 'r1', 0, ${type}, 'c1')`,
	);

describe("rules", () => {
	it("starts a rule enabled, without name or start date", async () => {
		const database = await migrated();
		await insertRule(database, "r1");

		await expect(
			database.get(sql`select name, enabled, effective_date as effectiveDate from rules`),
		).resolves.toEqual({ name: null, enabled: 1, effectiveDate: null });
	});

	it("accepts only the operators of each condition type, and known action types", async () => {
		const database = await migrated();
		await insertRule(database, "r1");

		await expect(
			insertCondition(database, "c1", "transaction_name", "like"),
		).resolves.toBeDefined();
		await expect(insertCondition(database, "c2", "transaction_name", ">")).rejects.toThrow();
		await expect(
			insertCondition(database, "c3", "transaction_amount", ">="),
		).resolves.toBeDefined();
		await expect(insertCondition(database, "c4", "transaction_amount", "like")).rejects.toThrow();
		await expect(insertCondition(database, "c5", "transaction_account", ">")).rejects.toThrow();
		await expect(
			insertCondition(database, "c9", "transaction_amount", "!="),
		).resolves.toBeDefined();
		await expect(
			insertCondition(database, "c10", "transaction_account", "="),
		).resolves.toBeDefined();
		await expect(insertCondition(database, "c6", "compound", "or")).resolves.toBeDefined();
		await expect(insertCondition(database, "c7", "compound", "=")).rejects.toThrow();
		await expect(insertCondition(database, "c8", "transaction_other", "=")).rejects.toThrow();
		await expect(insertAction(database, "a1", "set_transaction_category")).resolves.toBeDefined();
		await expect(insertAction(database, "a2", "set_transaction_color")).rejects.toThrow();
	});

	it("accepts Story 8.2's conditions with their operators, and its actions", async () => {
		const database = await migrated();
		await insertRule(database, "r1");

		await expect(
			insertCondition(database, "m1", "transaction_merchant", "="),
		).resolves.toBeDefined();
		await expect(
			insertCondition(database, "m2", "transaction_merchant", "is_null"),
		).resolves.toBeDefined();
		await expect(
			insertCondition(database, "k1", "transaction_category", "is_null"),
		).resolves.toBeDefined();
		await expect(insertCondition(database, "t1", "transaction_tag", "=")).resolves.toBeDefined();
		await expect(
			insertCondition(database, "n1", "transaction_notes", "like"),
		).resolves.toBeDefined();
		await expect(
			insertCondition(database, "n2", "transaction_notes", "is_null"),
		).resolves.toBeDefined();
		await expect(insertCondition(database, "y1", "transaction_type", "=")).resolves.toBeDefined();

		await expect(insertCondition(database, "m3", "transaction_merchant", "like")).rejects.toThrow();
		await expect(insertCondition(database, "y2", "transaction_type", "is_null")).rejects.toThrow();
		await expect(insertCondition(database, "x1", "transaction_name", ">")).rejects.toThrow();

		await expect(insertAction(database, "a1", "set_transaction_merchant")).resolves.toBeDefined();
		await expect(insertAction(database, "a2", "set_transaction_tags")).resolves.toBeDefined();
		await expect(insertAction(database, "a3", "set_transaction_name")).resolves.toBeDefined();
		await expect(insertAction(database, "a4", "set_as_transfer_or_payment")).resolves.toBeDefined();

		// Exclusion needs no value, so the column takes null.
		await expect(
			database.run(
				sql`insert into rule_actions (id, rule_id, position, action_type, value) values ('a5', 'r1', 0, 'exclude_transaction', null)`,
			),
		).resolves.toBeDefined();
	});

	it("keeps every rule, condition and action when 0022 rebuilds their tables", async () => {
		const before = await migratedBefore("0022");
		await insertRule(before, "r1");
		await insertCondition(before, "c1", "compound", "or");
		await insertCondition(before, "c2", "transaction_name", "like", "c1");
		await insertCondition(before, "c3", "transaction_amount", ">");
		await insertAction(before, "a1", "set_transaction_category");
		before.$client.close();

		const database = await migrated();

		await expect(
			database.all(sql`select id, parent_id as parentId from rule_conditions order by id`),
		).resolves.toEqual([
			{ id: "c1", parentId: null },
			{ id: "c2", parentId: "c1" },
			{ id: "c3", parentId: null },
		]);
		await expect(database.all(sql`select id, value from rule_actions`)).resolves.toEqual([
			{ id: "a1", value: "c1" },
		]);
		await database.run(sql`delete from rules where id = 'r1'`);
		await expect(database.all(sql`select id from rule_conditions`)).resolves.toEqual([]);
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
	});

	it("accepts a replacement in the label with its text, and keeps older actions through 0037", async () => {
		const before = await migratedBefore("0037");
		await insertRule(before, "r1");
		const kept = [
			"set_transaction_category",
			"set_transaction_merchant",
			"set_transaction_tags",
			"set_transaction_name",
			"set_as_transfer_or_payment",
		];
		await Promise.all(kept.map((type, index) => insertAction(before, `a${index + 1}`, type)));
		await before.run(
			sql`insert into rule_actions (id, rule_id, position, action_type, value) values ('a6', 'r1', 0, 'exclude_transaction', null)`,
		);
		before.$client.close();

		const database = await migrated();

		await expect(
			database.all(
				sql`select id, action_type as type, value, replacement from rule_actions order by id`,
			),
		).resolves.toEqual([
			...kept.map((type, index) => ({ id: `a${index + 1}`, type, value: "c1", replacement: null })),
			{ id: "a6", type: "exclude_transaction", value: null, replacement: null },
		]);
		await database.run(
			sql`insert into rule_actions (id, rule_id, position, action_type, value, replacement) values ('a7', 'r1', 1, 'replace_in_transaction_name', '^CARTE ', ' ')`,
		);
		await expect(
			database.get(sql`select value, replacement from rule_actions where id = 'a7'`),
		).resolves.toEqual({ value: "^CARTE ", replacement: " " });
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
	});

	it("keeps every action through 0099 and accepts Sure's activity label action", async () => {
		const before = await migratedBefore("0099");
		await insertRule(before, "r1");
		await before.run(
			sql`insert into rule_actions (id, rule_id, position, action_type, value, replacement) values ('a1', 'r1', 0, 'replace_in_transaction_name', '^CARTE ', ' ')`,
		);
		await expect(
			before.run(
				sql`insert into rule_actions (id, rule_id, position, action_type, value) values ('a2', 'r1', 1, 'set_investment_activity_label', 'Dividend')`,
			),
		).rejects.toThrow();
		before.$client.close();

		const database = await migrated();

		await database.run(
			sql`insert into rule_actions (id, rule_id, position, action_type, value) values ('a2', 'r1', 1, 'set_investment_activity_label', 'Dividend')`,
		);
		await expect(
			database.all(
				sql`select id, action_type as type, value, replacement from rule_actions order by id`,
			),
		).resolves.toEqual([
			{ id: "a1", type: "replace_in_transaction_name", value: "^CARTE ", replacement: " " },
			{ id: "a2", type: "set_investment_activity_label", value: "Dividend", replacement: null },
		]);
		await database.run(sql`delete from rules where id = 'r1'`);
		await expect(database.all(sql`select id from rule_actions`)).resolves.toEqual([]);
	});

	it("keeps every condition through 0095 and accepts Sure's negative and empty operators", async () => {
		const before = await migratedBefore("0095");
		await insertRule(before, "r1");
		await insertCondition(before, "c1", "compound", "and");
		await insertCondition(before, "c2", "transaction_notes", "is_null", "c1");
		await insertCondition(before, "c3", "transaction_merchant", "=");
		await expect(insertCondition(before, "c4", "transaction_name", "not_like")).rejects.toThrow();
		before.$client.close();

		const database = await migrated();

		await expect(
			database.all(
				sql`select id, parent_id as parentId, condition_type as type, operator from rule_conditions order by id`,
			),
		).resolves.toEqual([
			{ id: "c1", parentId: null, type: "compound", operator: "and" },
			{ id: "c2", parentId: "c1", type: "transaction_notes", operator: "is_null" },
			{ id: "c3", parentId: null, type: "transaction_merchant", operator: "=" },
		]);

		const accepted = [
			["transaction_name", "not_like"],
			["transaction_name", "!="],
			["transaction_name", "is_not_null"],
			["transaction_notes", "not_like"],
			["transaction_notes", "is_not_null"],
			["transaction_account", "!="],
			["transaction_account", "is_null"],
			["transaction_merchant", "!="],
			["transaction_category", "is_not_null"],
		];

		await expect(
			Promise.all(
				accepted.map(([type, operator], index) =>
					insertCondition(database, `n${index}`, type ?? "", operator ?? ""),
				),
			),
		).resolves.toHaveLength(accepted.length);

		await expect(insertCondition(database, "t1", "transaction_tag", "!=")).rejects.toThrow();
		await expect(
			insertCondition(database, "t2", "transaction_tag", "is_not_null"),
		).rejects.toThrow();
		await expect(insertCondition(database, "y1", "transaction_type", "!=")).rejects.toThrow();
		await expect(
			insertCondition(database, "m1", "transaction_amount", "not_like"),
		).rejects.toThrow();
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
	});

	it("turns 0096 every amount condition and run snapshot from euro cents into decimal text", async () => {
		const before = await migratedBefore("0096");
		await insertRule(before, "r1");
		const amountCondition = (id: string, value: string, parentId: string | null = null) =>
			before.run(
				sql`insert into rule_conditions (id, rule_id, parent_id, position, condition_type, operator, value) values (${id}, 'r1', ${parentId}, 0, 'transaction_amount', '>', ${value})`,
			);
		await amountCondition("c1", "5000");
		await amountCondition("c2", "5");
		await insertCondition(before, "c3", "compound", "or");
		await amountCondition("c4", "123456", "c3");
		await insertCondition(before, "c5", "transaction_name", "like");
		await before.run(
			sql`insert into rule_runs (id, rule_id, rule, matched_count, changed_count, executed_at, position) values ('u1', 'r1', ${runSnapshot("5000", "99")}, 1, 1, 0, 0)`,
		);
		before.$client.close();

		const database = await migrated();

		await expect(
			database.all(sql`select id, value from rule_conditions order by id`),
		).resolves.toEqual([
			{ id: "c1", value: "50.00" },
			{ id: "c2", value: "0.05" },
			{ id: "c3", value: "x" },
			{ id: "c4", value: "1234.56" },
			{ id: "c5", value: "x" },
		]);

		const [run] = await database.all<{ rule: string }>(sql`select rule from rule_runs`);

		expect(JSON.parse(run?.rule ?? "")).toEqual(JSON.parse(runSnapshot("50.00", "0.99")));
	});

	it("folds 0097 a rule's tag actions into the first, holding every tag once in order", async () => {
		const before = await migratedBefore("0097");
		await insertRule(before, "r1");
		await insertRule(before, "r2");
		const action = (id: string, ruleId: string, position: number, type: string, value: string) =>
			before.run(
				sql`insert into rule_actions (id, rule_id, position, action_type, value) values (${id}, ${ruleId}, ${position}, ${type}, ${value})`,
			);
		await action("a1", "r1", 0, "set_transaction_category", "c");
		await action("a2", "r1", 1, "set_transaction_tags", "t1");
		await action("a3", "r1", 2, "set_transaction_name", "Amazon");
		await action("a4", "r1", 3, "set_transaction_tags", "t2, t3,t1");
		await action("b1", "r2", 0, "set_transaction_tags", "t3,t2");
		before.$client.close();

		const database = await migrated();

		await expect(
			database.all(sql`select id, position, value from rule_actions order by id`),
		).resolves.toEqual([
			{ id: "a1", position: 0, value: "c" },
			{ id: "a2", position: 1, value: "t1,t2,t3" },
			{ id: "a3", position: 2, value: "Amazon" },
			{ id: "b1", position: 0, value: "t3,t2" },
		]);
	});

	it("keeps every condition through 0098, takes Sure's three details operators and starts every line without details", async () => {
		const before = await migratedBefore("0098");
		await insertRule(before, "r1");
		await insertCondition(before, "c1", "transaction_tag", "=");
		await expect(insertCondition(before, "c2", "transaction_details", "like")).rejects.toThrow();
		await insertAccount(before, "a1", "depository", "checking");
		await insertEntry(before, "e1", "transaction", null);
		await before.run(sql`insert into transactions (entry_id, label) values ('e1', 'Café')`);
		before.$client.close();

		const database = await migrated();

		await expect(
			database.all(sql`select id, condition_type as type from rule_conditions`),
		).resolves.toEqual([{ id: "c1", type: "transaction_tag" }]);
		await expect(database.get(sql`select extra from transactions`)).resolves.toEqual({
			extra: null,
		});

		await expect(
			Promise.all(
				["like", "=", "is_null"].map((operator, index) =>
					insertCondition(database, `d${index}`, "transaction_details", operator),
				),
			),
		).resolves.toHaveLength(3);

		await expect(insertCondition(database, "d3", "transaction_details", "!=")).rejects.toThrow();
		await expect(
			insertCondition(database, "d4", "transaction_details", "not_like"),
		).rejects.toThrow();
	});

	it("starts a transaction expecting no counterpart, and forgets the account once it goes", async () => {
		const database = await migrated();
		await insertAccount(database, "a1", "depository", "checking");
		await insertAccount(database, "a2", "depository", "savings");
		await insertEntry(database, "e1", "transaction", null);
		await database.run(sql`insert into transactions (entry_id, label) values ('e1', 'Épargne')`);

		await expect(
			database.get(sql`select expected_transfer_account_id as expected from transactions`),
		).resolves.toEqual({ expected: null });
		await expect(
			database.run(sql`update transactions set expected_transfer_account_id = 'nope'`),
		).rejects.toThrow();

		await database.run(sql`update transactions set expected_transfer_account_id = 'a2'`);
		await database.run(sql`delete from accounts where id = 'a2'`);

		await expect(
			database.get(sql`select expected_transfer_account_id as expected from transactions`),
		).resolves.toEqual({ expected: null });
	});

	it("deletes a rule's conditions, sub-conditions and actions with it", async () => {
		const database = await migrated();
		await insertRule(database, "r1");
		await insertCondition(database, "c1", "compound", "and");
		await insertCondition(database, "c2", "transaction_name", "like", "c1");
		await insertCondition(database, "c3", "transaction_amount", ">");
		await insertAction(database, "a1", "set_transaction_category");

		await database.run(sql`delete from rules where id = 'r1'`);

		await expect(database.all(sql`select id from rule_conditions`)).resolves.toEqual([]);
		await expect(database.all(sql`select id from rule_actions`)).resolves.toEqual([]);
	});

	it("refuses a condition or an action for a rule that does not exist", async () => {
		const database = await migrated();

		await expect(insertCondition(database, "c1", "transaction_name", "like")).rejects.toThrow();
		await expect(insertAction(database, "a1", "set_transaction_category")).rejects.toThrow();
	});

	it("keeps a run and its snapshot once its rule goes, and refuses an unknown rule or status", async () => {
		const database = await migrated();
		await insertRule(database, "r1");
		const insertRun = (id: string, ruleId: string, status = "success") =>
			database.run(
				sql`insert into rule_runs (id, rule_id, rule, execution_type, status, transactions_queued, transactions_processed, transactions_modified, executed_at, position) values (${id}, ${ruleId}, '{"name":"Courses"}', 'scheduled', ${status}, 5, 5, 3, 0, 0)`,
			);

		await expect(insertRun("u1", "r1")).resolves.toBeDefined();
		await expect(insertRun("u2", "nope")).rejects.toThrow();
		await expect(insertRun("u3", "r1", "done")).rejects.toThrow();

		await database.run(sql`delete from rules where id = 'r1'`);

		await expect(
			database.all(
				sql`select id, rule_id as ruleId, rule, transactions_queued as queued, transactions_modified as modified from rule_runs`,
			),
		).resolves.toEqual([
			{ id: "u1", ruleId: null, rule: '{"name":"Courses"}', queued: 5, modified: 3 },
		]);
	});

	it("reads every run before 0100 as a confirmed, successful one, its matches queued and processed", async () => {
		const before = await migratedBefore("0100");
		await insertRule(before, "r1");
		await before.run(
			sql`insert into rule_runs (id, rule_id, rule, matched_count, changed_count, executed_at, position) values ('u1', 'r1', '{"name":"Courses"}', 5, 3, 7, 1)`,
		);
		before.$client.close();

		const database = await migrated();

		await expect(
			database.all(
				sql`select execution_type as type, status, transactions_queued as queued, transactions_processed as processed, transactions_modified as modified, error_message as error, executed_at as executedAt, position from rule_runs`,
			),
		).resolves.toEqual([
			{
				type: "manual",
				status: "success",
				queued: 5,
				processed: 5,
				modified: 3,
				error: null,
				executedAt: 7,
				position: 1,
			},
		]);
	});
});

const insertRecurring = (
	database: Database,
	id: string,
	key: { merchantId?: string; labelKey?: string },
	amount = -1399,
	day = 5,
	dedupScope = "",
	currency = "EUR",
) =>
	database.run(
		sql`insert into recurring_transactions (id, account_id, merchant_id, label_key, label, amount, currency, expected_day_of_month, last_occurrence_date, next_expected_date, occurrence_count, dedup_scope, created_at, updated_at) values (${id}, 'a1', ${key.merchantId ?? null}, ${key.labelKey ?? null}, 'NETFLIX', ${amount}, ${currency}, ${day}, '2026-09-05', '2026-10-05', 3, ${dedupScope}, 0, 0)`,
	);

// Before 0055 the table has no dedup scope.
const insertOldRecurring = (
	database: Database,
	id: string,
	accountId: string,
	status: string,
	manual = 0,
) =>
	database.run(
		sql`insert into recurring_transactions (id, account_id, merchant_id, label_key, label, amount, currency, expected_day_of_month, last_occurrence_date, next_expected_date, occurrence_count, status, manual, created_at, updated_at) values (${id}, ${accountId}, null, ${`key-${id}`}, 'NETFLIX', -1399, 'EUR', 5, '2026-09-05', '2026-10-05', 3, ${status}, ${manual}, 0, 0)`,
	);

const insertRecurrenceRule = (
	database: Database,
	id: string,
	rule: {
		frequency?: string;
		interval?: number;
		day?: number | null;
		weekday?: number | null;
		month?: number | null;
		position?: number;
	},
) =>
	database.run(
		sql`insert into recurrence_rules (id, recurring_transaction_id, frequency, interval, day_of_month, weekday, month_of_year, position) values (${id}, 'r1', ${rule.frequency ?? "monthly"}, ${rule.interval ?? 1}, ${rule.day === undefined ? 5 : rule.day}, ${rule.weekday ?? null}, ${rule.month ?? null}, ${rule.position ?? 0})`,
	);

describe("recurring transactions", () => {
	it("holds a merchant or a label key, never both nor neither, and a day from 1 to 31", async () => {
		const database = await migrated();
		await insertAccount(database, "a1", "depository", "checking");
		await insertMerchant(database, "m1", "Netflix");

		await expect(insertRecurring(database, "r1", { merchantId: "m1" })).resolves.toBeDefined();
		await expect(insertRecurring(database, "r2", { labelKey: "netflix" })).resolves.toBeDefined();
		await expect(
			insertRecurring(database, "r3", { merchantId: "m1", labelKey: "netflix" }, -1),
		).rejects.toThrow();
		await expect(insertRecurring(database, "r4", {}, -2)).rejects.toThrow();
		await expect(insertRecurring(database, "r5", { labelKey: "x" }, -3, 0)).rejects.toThrow();
		await expect(insertRecurring(database, "r6", { labelKey: "y" }, -3, 32)).rejects.toThrow();
		await expect(insertRecurring(database, "r7", { labelKey: "z" }, -3, 31)).resolves.toBeDefined();
	});

	it("holds one pattern per account, merchant, amount, currency and dedup scope", async () => {
		const database = await migrated();
		await insertAccount(database, "a1", "depository", "checking");
		await insertMerchant(database, "m1", "Netflix");
		await insertRecurring(database, "r1", { merchantId: "m1" });

		await expect(insertRecurring(database, "r2", { merchantId: "m1" })).rejects.toThrow();
		await expect(
			insertRecurring(database, "r3", { merchantId: "m1" }, -1799),
		).resolves.toBeDefined();
		await expect(
			insertRecurring(database, "r4", { merchantId: "m1" }, -1399, 5, "-1400"),
		).resolves.toBeDefined();
		await expect(
			insertRecurring(database, "r5", { merchantId: "m1" }, -1399, 5, "", "USD"),
		).resolves.toBeDefined();
	});

	it("holds one pattern per account, label key, amount, currency and dedup scope", async () => {
		const database = await migrated();
		await insertAccount(database, "a1", "depository", "checking");
		await insertRecurring(database, "r1", { labelKey: "prlv edf" });

		await expect(insertRecurring(database, "r2", { labelKey: "prlv edf" })).rejects.toThrow();
		await expect(
			insertRecurring(database, "r3", { labelKey: "prlv edf" }, -5000),
		).resolves.toBeDefined();
		await expect(
			insertRecurring(database, "r4", { labelKey: "prlv edf" }, -1399, 5, "-1400"),
		).resolves.toBeDefined();
		await expect(
			insertRecurring(database, "r5", { labelKey: "prlv edf" }, -1399, 5, "", "USD"),
		).resolves.toBeDefined();
	});

	it("goes with its account or its merchant", async () => {
		const database = await migrated();
		await insertAccount(database, "a1", "depository", "checking");
		await insertMerchant(database, "m1", "Netflix");
		await insertRecurring(database, "r1", { merchantId: "m1" });
		await insertRecurring(database, "r2", { labelKey: "prlv edf" });

		await database.run(sql`delete from merchants where id = 'm1'`);

		await expect(database.all(sql`select id from recurring_transactions`)).resolves.toEqual([
			{ id: "r2" },
		]);

		await database.run(sql`delete from accounts where id = 'a1'`);

		await expect(database.all(sql`select id from recurring_transactions`)).resolves.toEqual([]);
	});

	it("starts a pattern suggested, not manual, without a band or a dedup scope, and accepts only a known status", async () => {
		const database = await migrated();
		await insertAccount(database, "a1", "depository", "checking");
		await database.run(
			sql`insert into recurring_transactions (id, account_id, label_key, label, amount, currency, expected_day_of_month, last_occurrence_date, next_expected_date, occurrence_count, created_at, updated_at) values ('r1', 'a1', 'netflix', 'NETFLIX', -1399, 'EUR', 5, '2026-09-05', '2026-10-05', 3, 0, 0)`,
		);
		const setStatus = (status: string) =>
			database.run(sql`update recurring_transactions set status = ${status} where id = 'r1'`);

		await expect(
			database.get(
				sql`select status, manual, dedup_scope as dedupScope, expected_amount_min as min, expected_amount_max as max, expected_amount_avg as avg from recurring_transactions where id = 'r1'`,
			),
		).resolves.toEqual({
			status: "suggested",
			manual: 0,
			dedupScope: "",
			min: null,
			max: null,
			avg: null,
		});
		await expect(setStatus("active")).resolves.toBeDefined();
		await expect(setStatus("inactive")).resolves.toBeDefined();
		await expect(setStatus("ended")).resolves.toBeDefined();
		await expect(setStatus("paused")).rejects.toThrow();
		await expect(setStatus("detected")).rejects.toThrow();
	});

	it("marks every existing pattern detected when 0025 adds the status, suggested since 0055", async () => {
		const before = await migratedBefore("0025");
		await insertAccount(before, "a1", "depository", "checking");
		await before.run(
			sql`insert into recurring_transactions (id, account_id, label_key, label, amount, currency, expected_day_of_month, last_occurrence_date, next_expected_date, occurrence_count, created_at, updated_at) values ('r1', 'a1', 'netflix', 'NETFLIX', -1399, 'EUR', 5, '2026-09-05', '2026-10-05', 3, 0, 0)`,
		);
		before.$client.close();

		const database = await migrated();

		await expect(
			database.all(sql`select id, status, manual from recurring_transactions`),
		).resolves.toEqual([{ id: "r1", status: "suggested", manual: 0 }]);
	});

	it("maps each status to Sure's when 0055 renames them, and ends a series on an investment account", async () => {
		const before = await migratedBefore("0055");
		await insertAccount(before, "a1", "depository", "checking");
		await insertAccount(before, "a2", "investment", "pea");
		await insertOldRecurring(before, "r1", "a1", "detected");
		await insertOldRecurring(before, "r2", "a1", "confirmed", 1);
		await insertOldRecurring(before, "r3", "a1", "inactive");
		await insertOldRecurring(before, "r4", "a1", "dismissed");
		await insertOldRecurring(before, "r5", "a2", "confirmed");
		await insertOldRecurring(before, "r6", "a2", "detected");
		before.$client.close();

		const database = await migrated();

		await expect(
			database.all(
				sql`select id, status, manual, dedup_scope as dedupScope, expected_amount_avg as avg from recurring_transactions order by id`,
			),
		).resolves.toEqual([
			{ id: "r1", status: "suggested", manual: 0, dedupScope: "", avg: null },
			{ id: "r2", status: "active", manual: 1, dedupScope: "", avg: null },
			{ id: "r3", status: "inactive", manual: 0, dedupScope: "", avg: null },
			{ id: "r4", status: "ended", manual: 0, dedupScope: "", avg: null },
			{ id: "r5", status: "ended", manual: 0, dedupScope: "", avg: null },
			{ id: "r6", status: "ended", manual: 0, dedupScope: "", avg: null },
		]);
	});

	it("gives every series one monthly rule on its day, anchored on its last date, an income when money comes in, when 0056 adds bills", async () => {
		const before = await migratedBefore("0056");
		await insertAccount(before, "a1", "depository", "checking");
		await insertRecurring(before, "r1", { labelKey: "netflix" }, -1399, 5);
		await insertRecurring(before, "r2", { labelKey: "salaire" }, 250_000, 28);
		before.$client.close();

		const database = await migrated();

		await expect(
			database.all(
				sql`select id, name, anchor_date as anchor, end_after_count as count, bill_type as type, category_id as category, autopay, notes, payment_url as url, schedule_pinned_at as pinned from recurring_transactions order by id`,
			),
		).resolves.toEqual([
			{
				id: "r1",
				name: null,
				anchor: "2026-09-05",
				count: null,
				type: "bill",
				category: null,
				autopay: 0,
				notes: null,
				url: null,
				pinned: null,
			},
			{
				id: "r2",
				name: null,
				anchor: "2026-09-05",
				count: null,
				type: "income",
				category: null,
				autopay: 0,
				notes: null,
				url: null,
				pinned: null,
			},
		]);
		const rules = await database.all<{ id: string }>(
			sql`select id, recurring_transaction_id as series, frequency, interval, day_of_month as day, weekday, month_of_year as month, position from recurrence_rules order by series`,
		);
		for (const { id } of rules) {
			expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
		}
		expect(rules.map(({ id: _id, ...rule }) => rule)).toEqual([
			{
				series: "r1",
				frequency: "monthly",
				interval: 1,
				day: 5,
				weekday: null,
				month: null,
				position: 0,
			},
			expect.objectContaining({ series: "r2", frequency: "monthly", day: 28 }),
		]);
		expect(rules[0]?.id).not.toBe(rules[1]?.id);
	});

	it("holds a rule's checks, as Sure's `day_spec_coherent` without the nth weekday", async () => {
		const database = await migrated();
		await insertAccount(database, "a1", "depository", "checking");
		await insertRecurring(database, "r1", { labelKey: "netflix" });
		let position = 0;
		const rule = (fields: Parameters<typeof insertRecurrenceRule>[2]) => {
			position += 1;

			return insertRecurrenceRule(database, `x${position}`, { position, ...fields });
		};

		await expect(rule({ day: 15 })).resolves.toBeDefined();
		await expect(rule({ day: -1 })).resolves.toBeDefined();
		await expect(rule({ day: 31, interval: 3 })).resolves.toBeDefined();
		await expect(rule({ frequency: "weekly", day: null, weekday: 0 })).resolves.toBeDefined();
		await expect(rule({ frequency: "weekly", day: null, weekday: 6 })).resolves.toBeDefined();
		await expect(rule({ frequency: "yearly", day: 1, month: 12 })).resolves.toBeDefined();

		await expect(rule({ frequency: "daily" })).rejects.toThrow();
		await expect(rule({ interval: 0 })).rejects.toThrow();
		await expect(rule({ day: 0 })).rejects.toThrow();
		await expect(rule({ day: 32 })).rejects.toThrow();
		await expect(rule({ day: -2 })).rejects.toThrow();
		await expect(rule({ frequency: "weekly", day: null, weekday: 7 })).rejects.toThrow();
		await expect(rule({ frequency: "yearly", day: 1, month: 13 })).rejects.toThrow();
		await expect(rule({ frequency: "yearly", day: 1, month: 0 })).rejects.toThrow();
		await expect(insertRecurrenceRule(database, "neg", { position: -1 })).rejects.toThrow();
		// Never a day and a weekday.
		await expect(rule({ day: 5, weekday: 1 })).rejects.toThrow();
		await expect(rule({ frequency: "weekly", day: 5, weekday: 1 })).rejects.toThrow();
		// Weekly has a weekday, no day and no month.
		await expect(rule({ frequency: "weekly", day: null })).rejects.toThrow();
		await expect(rule({ frequency: "weekly", day: null, weekday: 1, month: 3 })).rejects.toThrow();
		// Monthly has a day and no month.
		await expect(rule({ day: null })).rejects.toThrow();
		await expect(rule({ day: 5, month: 3 })).rejects.toThrow();
		// Yearly has a day and a month.
		await expect(rule({ frequency: "yearly", day: 5 })).rejects.toThrow();
		await expect(rule({ frequency: "yearly", day: null, month: 3 })).rejects.toThrow();
	});

	it("holds one rule per series and position, and deletes the rules with their series", async () => {
		const database = await migrated();
		await insertAccount(database, "a1", "depository", "checking");
		await insertRecurring(database, "r1", { labelKey: "netflix" });
		await insertRecurrenceRule(database, "x1", { day: 1 });

		await expect(insertRecurrenceRule(database, "x2", { day: 15 })).rejects.toThrow();
		await expect(
			insertRecurrenceRule(database, "x3", { day: 15, position: 1 }),
		).resolves.toBeDefined();

		await database.run(sql`delete from recurring_transactions where id = 'r1'`);

		await expect(database.all(sql`select id from recurrence_rules`)).resolves.toEqual([]);
	});

	it("keeps every series' account, rules and occurrences when 0069 lets a series have none", async () => {
		const before = await migratedBefore("0069");
		await insertAccount(before, "a1", "depository", "checking");
		await insertRecurring(before, "r1", { labelKey: "netflix" });
		await insertRecurrenceRule(before, "x1", { day: 5 });
		await insertOccurrence(before, "o1", {});
		before.$client.close();

		const database = await migrated();

		await expect(
			database.all(sql`select id, account_id as account from recurring_transactions`),
		).resolves.toEqual([{ id: "r1", account: "a1" }]);
		await expect(database.all(sql`select id from recurrence_rules`)).resolves.toEqual([
			{ id: "x1" },
		]);
		await expect(database.all(sql`select id from recurring_occurrences`)).resolves.toEqual([
			{ id: "o1" },
		]);
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);

		await database.run(
			sql`insert into recurring_transactions (id, account_id, label_key, label, amount, currency, expected_day_of_month, last_occurrence_date, next_expected_date, occurrence_count, created_at, updated_at) values ('r2', null, 'edf', 'EDF', -4500, 'EUR', 5, '2026-09-05', '2026-10-05', 0, 0, 0)`,
		);
		await expect(
			database.get(sql`select account_id as account from recurring_transactions where id = 'r2'`),
		).resolves.toEqual({ account: null });
	});

	it("holds a recurring transfer from one account into another, keyed by neither merchant nor label, once per pair and amount", async () => {
		const database = await migrated();
		await insertAccount(database, "a1", "depository", "checking");
		await insertAccount(database, "l1", "loan", "mortgage");
		await insertMerchant(database, "m1", "Banque");
		const transfer = (
			id: string,
			fields: {
				account?: string | null;
				destination?: string;
				merchant?: string | null;
				type?: string;
				amount?: number;
			},
		) =>
			database.run(
				sql`insert into recurring_transactions (id, account_id, destination_account_id, merchant_id, label, amount, currency, expected_day_of_month, last_occurrence_date, next_expected_date, occurrence_count, bill_type, created_at, updated_at) values (${id}, ${fields.account === undefined ? "a1" : fields.account}, ${fields.destination ?? "l1"}, ${fields.merchant ?? null}, 'PRET', ${fields.amount ?? -80000}, 'EUR', 5, '2026-09-05', '2026-10-05', 1, ${fields.type ?? "transfer"}, 0, 0)`,
			);

		await expect(transfer("r1", {})).resolves.toBeDefined();
		await expect(transfer("r2", {})).rejects.toThrow();
		await expect(transfer("r3", { amount: -90000 })).resolves.toBeDefined();
		await expect(transfer("r4", { account: null, amount: -1 })).rejects.toThrow();
		await expect(transfer("r5", { destination: "a1", amount: -2 })).rejects.toThrow();
		await expect(transfer("r6", { merchant: "m1", amount: -3 })).rejects.toThrow();
		await expect(transfer("r7", { type: "bill", amount: -4 })).rejects.toThrow();

		await database.run(sql`delete from accounts where id = 'l1'`);

		await expect(database.all(sql`select id from recurring_transactions`)).resolves.toEqual([]);
	});

	it("turns a series paid only by loan payments into one account into a recurring transfer when 0072 adds them", async () => {
		const before = await migratedBefore("0072");
		await insertAccount(before, "a1", "depository", "checking");
		await insertAccount(before, "l1", "loan", "mortgage");
		await insertAccount(before, "s1", "depository", "savings");
		await insertMerchant(before, "m1", "Crédit Agricole");
		await insertEntry(before, "e1", "transaction", null, "2026-08-05", "a1");
		await insertEntry(before, "e2", "transaction", null, "2026-08-05", "l1");
		await insertEntry(before, "e3", "transaction", null, "2026-09-05", "a1");
		await insertEntry(before, "e4", "transaction", null, "2026-09-05", "l1");
		await insertEntry(before, "e5", "transaction", null, "2026-09-10", "a1");
		await insertEntry(before, "e6", "transaction", null, "2026-09-10", "s1");
		await insertEntry(before, "e7", "transaction", null, "2026-09-05", "a1");
		await before.run(
			sql`insert into transactions (entry_id, label) values ('e1', 'PRET'), ('e2', 'PRET'), ('e3', 'PRET'), ('e4', 'PRET'), ('e5', 'EPARGNE'), ('e6', 'EPARGNE'), ('e7', 'PRET')`,
		);
		await insertTransfer(before, "x1", "e1", "e2", "loan_payment");
		await insertTransfer(before, "x2", "e3", "e4", "loan_payment");
		await insertTransfer(before, "x3", "e5", "e6", "internal_move");
		const series = (
			id: string,
			status: string,
			merchant: string | null,
			labelKey: string | null,
			{ manual = 1, amount = -80_000, createdAt = 0 } = {},
		) =>
			before.run(
				sql`insert into recurring_transactions (id, account_id, merchant_id, label_key, label, name, amount, currency, expected_day_of_month, last_occurrence_date, next_expected_date, occurrence_count, status, manual, bill_type, created_at, updated_at) values (${id}, 'a1', ${merchant}, ${labelKey}, 'PRET', ${`Série ${id}`}, ${amount}, 'EUR', 5, '2026-09-05', '2026-10-05', 2, ${status}, ${manual}, 'bill', ${createdAt}, 0)`,
			);
		const paid = (occurrence: string, seriesId: string, due: string, entry: string) =>
			before
				.run(
					sql`insert into recurring_occurrences (id, recurring_transaction_id, original_due_on, due_on, currency, status, closed_at, closed_source, created_at, updated_at) values (${occurrence}, ${seriesId}, ${due}, ${due}, 'EUR', 'paid', 0, 'auto', 0, 0)`,
				)
				.then(() =>
					before.run(
						sql`insert into recurring_allocations (id, recurring_occurrence_id, entry_id, allocated_amount, state, source, created_at, updated_at) values (${`p-${occurrence}`}, ${occurrence}, ${entry}, 80000, 'confirmed', 'auto_matched', 0, 0)`,
					),
				);
		// Detected and paid by two loan payments into the loan: a manual recurring transfer.
		await series("r1", "active", "m1", null, { manual: 0 });
		await paid("o1", "r1", "2026-08-05", "e1");
		await paid("o2", "r1", "2026-09-05", "e3");
		// Paid by a move into savings: no loan payment, left as it is.
		await series("r2", "active", null, "epargne");
		await paid("o3", "r2", "2026-09-10", "e5");
		// Ended: left as it is.
		await series("r3", "ended", null, "pret ended");
		await paid("o4", "r3", "2026-09-05", "e3");
		// Never paid: left as it is.
		await series("r4", "inactive", null, "pret");
		// Paid by a loan payment and an ordinary line: left as it is.
		await series("r5", "active", null, "pret mixte", { amount: -70_000 });
		await paid("o5", "r5", "2026-08-05", "e1");
		await paid("o6", "r5", "2026-09-05", "e7");
		// Two that would share a pair, amount, currency and dedup scope: the oldest converts.
		await series("r6", "active", null, "pret ancien", { amount: -50_000, createdAt: 1 });
		await paid("o7", "r6", "2026-08-05", "e1");
		await series("r7", "active", null, "pret recent", { amount: -50_000, createdAt: 2 });
		await paid("o8", "r7", "2026-09-05", "e3");
		before.$client.close();

		const database = await migrated();

		await expect(
			database.all(
				sql`select id, account_id as account, destination_account_id as destination, merchant_id as merchant, label_key as labelKey, name, bill_type as type, status from recurring_transactions where id <= 'r4' order by id`,
			),
		).resolves.toEqual([
			{
				id: "r1",
				account: "a1",
				destination: "l1",
				merchant: null,
				labelKey: null,
				name: "Série r1",
				type: "transfer",
				status: "active",
			},
			{
				id: "r2",
				account: "a1",
				destination: null,
				merchant: null,
				labelKey: "epargne",
				name: "Série r2",
				type: "bill",
				status: "active",
			},
			{
				id: "r3",
				account: "a1",
				destination: null,
				merchant: null,
				labelKey: "pret ended",
				name: "Série r3",
				type: "bill",
				status: "ended",
			},
			{
				id: "r4",
				account: "a1",
				destination: null,
				merchant: null,
				labelKey: "pret",
				name: "Série r4",
				type: "bill",
				status: "inactive",
			},
		]);
		await expect(
			database.all(
				sql`select a.entry_id as entry from recurring_allocations a join recurring_occurrences o on o.id = a.recurring_occurrence_id where o.recurring_transaction_id = 'r1' order by a.entry_id`,
			),
		).resolves.toEqual([{ entry: "e1" }, { entry: "e3" }]);
		await expect(
			database.all(
				sql`select id, destination_account_id as destination, label_key as labelKey, bill_type as type, manual from recurring_transactions order by id`,
			),
		).resolves.toEqual([
			{ id: "r1", destination: "l1", labelKey: null, type: "transfer", manual: 1 },
			{ id: "r2", destination: null, labelKey: "epargne", type: "bill", manual: 1 },
			{ id: "r3", destination: null, labelKey: "pret ended", type: "bill", manual: 1 },
			{ id: "r4", destination: null, labelKey: "pret", type: "bill", manual: 1 },
			{ id: "r5", destination: null, labelKey: "pret mixte", type: "bill", manual: 1 },
			{ id: "r6", destination: "l1", labelKey: null, type: "transfer", manual: 1 },
			{ id: "r7", destination: null, labelKey: "pret recent", type: "bill", manual: 1 },
		]);
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
	});

	it("turns each lock list into an object of unknown times when 0070 times the locks", async () => {
		const before = await migratedBefore("0070");
		await insertAccount(before, "a1", "depository", "checking");
		await insertEntry(before, "e1", "transaction", null);
		await insertEntry(before, "e2", "transaction", null);
		await before.run(
			sql`insert into transactions (entry_id, label, locked_fields) values ('e1', 'Boulangerie', '["date","amount","label","category"]'), ('e2', 'Loyer', '[]')`,
		);
		// The rebuild drops a table others reference: their rows must survive it.
		await insertTag(before, "t1", "Pain");
		await before.run(sql`insert into taggings (transaction_id, tag_id) values ('e1', 't1')`);
		before.$client.close();

		const database = await migrated();

		await expect(
			database.all(
				sql`select entry_id as entryId, locked_fields as locked from transactions order by entry_id`,
			),
		).resolves.toEqual([
			{ entryId: "e1", locked: '{"date":null,"amount":null,"label":null,"category":null}' },
			{ entryId: "e2", locked: "{}" },
		]);
		await expect(database.all(sql`select transaction_id as id from taggings`)).resolves.toEqual([
			{ id: "e1" },
		]);
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
	});

	it("keeps every transaction's values, and its taggings, when 0084 adds the activity label", async () => {
		const before = await migratedBefore("0084");
		await insertAccount(before, "a1", "depository", "checking");
		await insertAccount(before, "a2", "depository", "savings");
		await insertEntry(before, "e1", "transaction", null);
		await insertKindedCategory(before, "c1", "Courses");
		await insertMerchant(before, "m1", "Carrefour");
		await before.run(
			sql`insert into transactions (entry_id, label, notes, reference, excluded, one_time, possible_duplicate, pending, pending_missed_syncs, pending_missed_on, locked_fields, category_id, category_origin, merchant_id, expected_transfer_account_id) values ('e1', 'Carrefour', 'Courses', '123', 1, 1, 1, 1, 1, '2026-09-20', '{"label":1789984800000}', 'c1', 'user', 'm1', 'a2')`,
		);
		// The rebuild drops a table others reference: their rows must survive it.
		await insertTag(before, "t1", "Pain");
		await before.run(sql`insert into taggings (transaction_id, tag_id) values ('e1', 't1')`);
		before.$client.close();

		// 0086 drops the missed syncs again.
		const database = await migratedBefore("0086");

		await expect(
			database.all(
				sql`select entry_id as entryId, label, notes, reference, excluded, one_time as oneTime, possible_duplicate as possibleDuplicate, pending, pending_missed_syncs as missedSyncs, pending_missed_on as missedOn, locked_fields as locked, category_id as categoryId, category_origin as categoryOrigin, merchant_id as merchantId, expected_transfer_account_id as expected, investment_activity_label as activityLabel from transactions`,
			),
		).resolves.toEqual([
			{
				entryId: "e1",
				label: "Carrefour",
				notes: "Courses",
				reference: "123",
				excluded: 1,
				oneTime: 1,
				possibleDuplicate: 1,
				pending: 1,
				missedSyncs: 1,
				missedOn: "2026-09-20",
				locked: '{"label":1789984800000}',
				categoryId: "c1",
				categoryOrigin: "user",
				merchantId: "m1",
				expected: "a2",
				activityLabel: null,
			},
		]);
		await expect(database.all(sql`select transaction_id as id from taggings`)).resolves.toEqual([
			{ id: "e1" },
		]);
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
	});

	it("holds a known bill type and 1 to 600 payments, and leaves a series uncategorised when its category goes", async () => {
		const database = await migrated();
		await insertAccount(database, "a1", "depository", "checking");
		await insertCategory(database, "c1", "Énergie");
		await insertRecurring(database, "r1", { labelKey: "edf" });
		const set = (assignment: ReturnType<typeof sql>) =>
			database.run(sql`update recurring_transactions set ${assignment} where id = 'r1'`);

		await expect(
			database.get(
				sql`select bill_type as type, autopay from recurring_transactions where id = 'r1'`,
			),
		).resolves.toEqual({ type: "bill", autopay: 0 });
		await expect(set(sql`bill_type = 'subscription'`)).resolves.toBeDefined();
		await expect(set(sql`bill_type = 'transfer'`)).rejects.toThrow();
		await expect(set(sql`end_after_count = 1`)).resolves.toBeDefined();
		await expect(set(sql`end_after_count = 600`)).resolves.toBeDefined();
		await expect(set(sql`end_after_count = 0`)).rejects.toThrow();
		await expect(set(sql`end_after_count = 601`)).rejects.toThrow();
		await expect(set(sql`category_id = 'c1'`)).resolves.toBeDefined();

		await database.run(sql`delete from categories where id = 'c1'`);

		await expect(
			database.get(sql`select id, category_id as category from recurring_transactions`),
		).resolves.toEqual({ id: "r1", category: null });
	});

	it("gives every existing series no alias and no learned tolerance when 0057 adds occurrences", async () => {
		const before = await migratedBefore("0057");
		await insertAccount(before, "a1", "depository", "checking");
		await insertRecurring(before, "r1", { labelKey: "netflix" });
		before.$client.close();

		const database = await migrated();

		await expect(
			database.all(
				sql`select id, name_aliases as aliases, learned_tolerance as tolerance from recurring_transactions`,
			),
		).resolves.toEqual([{ id: "r1", aliases: "[]", tolerance: null }]);
	});

	it("holds an occurrence's checks, one per series and original date, and deletes it with its series", async () => {
		const database = await migrated();
		await insertAccount(database, "a1", "depository", "checking");
		await insertRecurring(database, "r1", { labelKey: "netflix" });
		let count = 0;
		const occurrence = (fields: {
			due?: string;
			status?: string;
			closedAt?: number | null;
			source?: string | null;
			amount?: number | null;
		}) => {
			count += 1;

			return insertOccurrence(database, `o${count}`, fields);
		};

		await expect(occurrence({})).resolves.toBeDefined();
		await expect(
			database.get(
				sql`select status, expected_amount as amount, closed_source as source from recurring_occurrences where id = 'o1'`,
			),
		).resolves.toEqual({ status: "scheduled", amount: null, source: null });
		await expect(occurrence({ due: "2026-11-05", amount: 0 })).resolves.toBeDefined();
		await expect(
			occurrence({ due: "2026-12-05", status: "paid", closedAt: 1, source: "auto" }),
		).resolves.toBeDefined();
		await expect(
			occurrence({ due: "2027-01-05", status: "skipped", closedAt: 1, source: "user" }),
		).resolves.toBeDefined();
		await expect(
			occurrence({ due: "2027-02-05", status: "missed", closedAt: 1 }),
		).resolves.toBeDefined();

		// One per series and original date.
		await expect(occurrence({})).rejects.toThrow();
		await expect(occurrence({ due: "2027-03-05", status: "late" })).rejects.toThrow();
		await expect(
			occurrence({ due: "2027-03-05", status: "paid", closedAt: 1, source: "bank" }),
		).rejects.toThrow();
		await expect(occurrence({ due: "2027-03-05", amount: -1 })).rejects.toThrow();
		// Closed exactly when not scheduled.
		await expect(occurrence({ due: "2027-03-05", status: "paid" })).rejects.toThrow();
		await expect(occurrence({ due: "2027-03-05", closedAt: 1 })).rejects.toThrow();

		await database.run(sql`delete from recurring_transactions where id = 'r1'`);

		await expect(database.all(sql`select id from recurring_occurrences`)).resolves.toEqual([]);
	});

	it("holds a payment's checks, once per occurrence and transaction, and keeps it when its transaction goes", async () => {
		const database = await migrated();
		await insertAccount(database, "a1", "depository", "checking");
		await insertEntry(database, "e1", "transaction", null);
		await insertEntry(database, "e2", "transaction", null);
		await insertRecurring(database, "r1", { labelKey: "netflix" });
		await insertOccurrence(database, "o1", {});
		await insertOccurrence(database, "o2", { due: "2026-11-05" });
		let count = 0;
		const payment = (fields: Parameters<typeof insertAllocation>[2]) => {
			count += 1;

			return insertAllocation(database, `p${count}`, fields);
		};

		await expect(payment({ entryId: "e1" })).resolves.toBeDefined();
		await expect(
			database.get(sql`select match_signals as signals from recurring_allocations where id = 'p1'`),
		).resolves.toEqual({ signals: "{}" });
		await expect(payment({ entryId: "e1", occurrenceId: "o2" })).resolves.toBeDefined();
		await expect(payment({ entryId: null })).resolves.toBeDefined();
		await expect(payment({ entryId: null })).resolves.toBeDefined();
		await expect(
			payment({ entryId: "e2", state: "suggested", source: "auto_matched" }),
		).resolves.toBeDefined();

		await expect(payment({ entryId: "e1" })).rejects.toThrow();
		await expect(payment({ entryId: null, amount: 0 })).rejects.toThrow();
		await expect(payment({ entryId: null, state: "pending" })).rejects.toThrow();
		await expect(payment({ entryId: null, source: "bank" })).rejects.toThrow();
		await expect(payment({ entryId: null, occurrenceId: "nope" })).rejects.toThrow();

		await database.run(sql`delete from entries where id = 'e1'`);

		await expect(
			database.all(
				sql`select id, entry_id as entryId from recurring_allocations where id in ('p1', 'p2') order by id`,
			),
		).resolves.toEqual([
			{ id: "p1", entryId: null },
			{ id: "p2", entryId: null },
		]);

		await database.run(sql`delete from recurring_occurrences where id = 'o1'`);

		await expect(
			database.all(sql`select id from recurring_allocations order by id`),
		).resolves.toEqual([{ id: "p2" }]);
	});

	it("holds one rejection per series and transaction, gone with either", async () => {
		const database = await migrated();
		await insertAccount(database, "a1", "depository", "checking");
		await insertEntry(database, "e1", "transaction", null);
		await insertEntry(database, "e2", "transaction", null);
		await insertRecurring(database, "r1", { labelKey: "netflix" });
		await insertRecurring(database, "r2", { labelKey: "edf" });
		const reject = (id: string, series: string, entry: string) =>
			database.run(
				sql`insert into recurring_match_rejections (id, recurring_transaction_id, entry_id, created_at, updated_at) values (${id}, ${series}, ${entry}, 0, 0)`,
			);

		await expect(reject("j1", "r1", "e1")).resolves.toBeDefined();
		await expect(reject("j2", "r2", "e1")).resolves.toBeDefined();
		await expect(reject("j3", "r1", "e2")).resolves.toBeDefined();
		await expect(reject("j4", "r1", "e1")).rejects.toThrow();

		await database.run(sql`delete from entries where id = 'e1'`);
		await expect(database.all(sql`select id from recurring_match_rejections`)).resolves.toEqual([
			{ id: "j3" },
		]);

		await database.run(sql`delete from recurring_transactions where id = 'r1'`);
		await expect(database.all(sql`select id from recurring_match_rejections`)).resolves.toEqual([]);
	});

	it("holds one price change per series and date, positive amounts, its transaction set null on delete", async () => {
		const database = await migrated();
		await insertAccount(database, "a1", "depository", "checking");
		await insertEntry(database, "e1", "transaction", null);
		await insertRecurring(database, "r1", { labelKey: "netflix" });
		const change = (id: string, on: string, previous: number, next: number) =>
			database.run(
				sql`insert into recurring_price_changes (id, recurring_transaction_id, effective_on, previous_amount, new_amount, currency, entry_id, created_at, updated_at) values (${id}, 'r1', ${on}, ${previous}, ${next}, 'EUR', 'e1', 0, 0)`,
			);

		await expect(change("c1", "2026-09-05", 1399, 1599)).resolves.toBeDefined();
		await expect(change("c2", "2026-09-05", 1599, 1799)).rejects.toThrow();
		await expect(change("c3", "2026-10-05", 1599, 0)).rejects.toThrow();
		await expect(change("c4", "2026-10-05", -1, 1599)).rejects.toThrow();

		await database.run(sql`delete from entries where id = 'e1'`);
		await expect(
			database.all(sql`select id, entry_id as entryId from recurring_price_changes`),
		).resolves.toEqual([{ id: "c1", entryId: null }]);

		await database.run(sql`delete from recurring_transactions where id = 'r1'`);
		await expect(database.all(sql`select id from recurring_price_changes`)).resolves.toEqual([]);
	});
});

const insertOccurrence = (
	database: Database,
	id: string,
	fields: {
		due?: string;
		status?: string;
		closedAt?: number | null;
		source?: string | null;
		amount?: number | null;
	},
) =>
	database.run(
		sql`insert into recurring_occurrences (id, recurring_transaction_id, original_due_on, due_on, currency, expected_amount, status, closed_at, closed_source, created_at, updated_at) values (${id}, 'r1', ${fields.due ?? "2026-10-05"}, ${fields.due ?? "2026-10-05"}, 'EUR', ${fields.amount ?? null}, ${fields.status ?? "scheduled"}, ${fields.closedAt ?? null}, ${fields.source ?? null}, 0, 0)`,
	);

const insertAllocation = (
	database: Database,
	id: string,
	fields: {
		entryId: string | null;
		occurrenceId?: string;
		amount?: number;
		state?: string;
		source?: string;
	},
) =>
	database.run(
		sql`insert into recurring_allocations (id, recurring_occurrence_id, entry_id, allocated_amount, state, source, created_at, updated_at) values (${id}, ${fields.occurrenceId ?? "o1"}, ${fields.entryId}, ${fields.amount ?? 1399}, ${fields.state ?? "confirmed"}, ${fields.source ?? "user_confirmed"}, 0, 0)`,
	);

const insertConnection = (
	database: Database,
	id: string,
	fields: { status?: string; state?: string | null; connector?: string } = {},
) =>
	database.run(
		sql`insert into bank_connections (id, connector, institution_name, country, status, authorization_state, created_at, updated_at) values (${id}, ${fields.connector ?? "enable-banking"}, 'Banque Test', 'FR', ${fields.status ?? "pending"}, ${fields.state === undefined ? `state-${id}` : fields.state}, 0, 0)`,
	);

describe("bank connections", () => {
	it("accepts only a known status and connector", async () => {
		const database = await migrated();

		await expect(insertConnection(database, "c1")).resolves.toBeDefined();
		await expect(insertConnection(database, "c2", { status: "active" })).resolves.toBeDefined();
		await expect(insertConnection(database, "c3", { status: "revoked" })).rejects.toThrow();
		await expect(insertConnection(database, "c4", { connector: "plaid" })).rejects.toThrow();
	});

	it("keeps an authorization state unique, and any number of cleared ones", async () => {
		const database = await migrated();
		await insertConnection(database, "c1", { state: "s1" });

		await expect(insertConnection(database, "c2", { state: "s1" })).rejects.toThrow();
		await expect(insertConnection(database, "c3", { state: null })).resolves.toBeDefined();
		await expect(insertConnection(database, "c4", { state: null })).resolves.toBeDefined();
	});

	it.each([
		[
			"the latest connection's country",
			[
				["FR", "active"],
				["BE", "active"],
			],
			"BE",
		],
		[
			"the latest active connection's country, over a newer attempt",
			[
				["FR", "active"],
				["BE", "active"],
				["DE", "pending"],
			],
			"BE",
		],
		["France without a connection", [], "FR"],
	])("gives saved credentials %s when 0085 adds the country", async (_, countries, expected) => {
		const before = await migratedBefore("0085");
		await before.run(
			sql`insert into settings (key, value, updated_at) values ('enable_banking_application_id', 'app', 1), ('enable_banking_private_key', 'v1:key', 1)`,
		);
		await countries.reduce<Promise<unknown>>(
			(previous, [country, status], index) =>
				previous.then(() =>
					before.run(
						sql`insert into bank_connections (id, connector, institution_name, country, status, created_at, updated_at) values (${`c${index}`}, 'enable-banking', 'Banque Test', ${country}, ${status}, ${index}, 0)`,
					),
				),
			Promise.resolve(),
		);
		before.$client.close();

		const database = await migrated();

		await expect(
			database.all(
				sql`select key, value from settings where key like 'enable_banking_%' order by key`,
			),
		).resolves.toEqual([
			{ key: "enable_banking_application_id", value: "app" },
			{ key: "enable_banking_country", value: expected },
			{ key: "enable_banking_private_key", value: "v1:key" },
		]);
	});

	it("adds no country where no credentials are saved", async () => {
		const before = await migratedBefore("0085");
		await insertConnection(before, "c1", { status: "active" });
		before.$client.close();

		const database = await migrated();

		await expect(database.all(sql`select key from settings`)).resolves.toEqual([]);
	});

	it("starts without a session or a consent expiry", async () => {
		const database = await migrated();
		await insertConnection(database, "c1");

		await expect(
			database.get(
				sql`select session_id as sessionId, consent_expires_at as expiresAt from bank_connections`,
			),
		).resolves.toEqual({ sessionId: null, expiresAt: null });
	});
});

const insertBankAccount = (database: Database, id: string, connectionId: string, hash: string) =>
	database.run(
		sql`insert into bank_accounts (id, bank_connection_id, identification_hash, provider_uid, name, currency, created_at, updated_at) values (${id}, ${connectionId}, ${hash}, ${`uid-${id}`}, 'Compte courant', 'EUR', 0, 0)`,
	);

describe("bank accounts", () => {
	it("holds an identification hash once per connection", async () => {
		const database = await migrated();
		await insertConnection(database, "c1");
		await insertConnection(database, "c2");
		await insertBankAccount(database, "b1", "c1", "hash-1");

		await expect(insertBankAccount(database, "b2", "c1", "hash-1")).rejects.toThrow();
		await expect(insertBankAccount(database, "b3", "c2", "hash-1")).resolves.toBeDefined();
		await expect(insertBankAccount(database, "b4", "c1", "hash-2")).resolves.toBeDefined();
	});

	it("feeds one account at most, and an account from one bank account at most", async () => {
		const database = await migrated();
		await insertConnection(database, "c1");
		await insertBankAccount(database, "b1", "c1", "hash-1");
		await insertBankAccount(database, "b2", "c1", "hash-2");
		await insertAccount(database, "a1", "depository", "checking");
		await insertAccount(database, "a2", "depository", "checking");
		await insertAccount(database, "a3", "depository", "checking");

		await expect(
			database.run(sql`update accounts set bank_account_id = 'b1' where id = 'a1'`),
		).resolves.toBeDefined();
		await expect(
			database.run(sql`update accounts set bank_account_id = 'b1' where id = 'a2'`),
		).rejects.toThrow();
		await expect(
			database.run(sql`update accounts set bank_account_id = 'nope' where id = 'a2'`),
		).rejects.toThrow();
		// Any number of accounts fed by no bank.
		await expect(
			database.all(sql`select id from accounts where bank_account_id is null order by id`),
		).resolves.toEqual([{ id: "a2" }, { id: "a3" }]);
	});

	it("goes with its connection, and leaves the account it fed with its history", async () => {
		const database = await migrated();
		await insertConnection(database, "c1");
		await insertBankAccount(database, "b1", "c1", "hash-1");
		await insertAccount(database, "a1", "depository", "checking");
		await insertEntry(database, "e1", "valuation", "opening_anchor");
		await database.run(sql`update accounts set bank_account_id = 'b1' where id = 'a1'`);

		await database.run(sql`delete from bank_connections where id = 'c1'`);

		await expect(database.all(sql`select id from bank_accounts`)).resolves.toEqual([]);
		await expect(
			database.all(sql`select id, bank_account_id as bankAccountId from accounts`),
		).resolves.toEqual([{ id: "a1", bankAccountId: null }]);
		await expect(database.all(sql`select id from entries`)).resolves.toEqual([{ id: "e1" }]);
	});

	it("keeps every account unlinked when 0027 adds the column", async () => {
		const before = await migratedBefore("0027");
		await insertAccount(before, "a1", "depository", "checking");
		before.$client.close();

		const database = await migrated();

		await expect(
			database.all(sql`select id, bank_account_id as bankAccountId from accounts`),
		).resolves.toEqual([{ id: "a1", bankAccountId: null }]);
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
	});
});

describe("bank sync", () => {
	it("accepts a key from a bank connector, and forgets its connection once it goes", async () => {
		const database = await migrated();
		await insertAccount(database, "a1", "depository", "checking");
		await insertEntry(database, "e1", "transaction", null);
		await insertConnection(database, "c1");

		await expect(
			database.run(
				sql`insert into entry_keys (entry_id, account_id, source, key, connection_id) values ('e1', 'a1', 'enable-banking', 'ext:1', 'c1')`,
			),
		).resolves.toBeDefined();
		await expect(
			database.run(
				sql`insert into entry_keys (entry_id, account_id, source, key, connection_id) values ('e1', 'a1', 'enable-banking', 'ext:2', 'nope')`,
			),
		).rejects.toThrow();
		await expect(insertKey(database, "fp:1", "e1", "plaid")).rejects.toThrow();

		await database.run(sql`delete from bank_connections where id = 'c1'`);

		await expect(
			database.all(sql`select source, key, connection_id as connectionId from entry_keys`),
		).resolves.toEqual([{ source: "enable-banking", key: "ext:1", connectionId: null }]);
	});

	it("starts a connection and a bank account never synced and unleased", async () => {
		const database = await migrated();
		await insertConnection(database, "c1");
		await insertBankAccount(database, "b1", "c1", "hash-1");

		await expect(
			database.get(
				sql`select last_synced_at as lastSyncedAt, last_error as lastError, sync_started_at as syncStartedAt from bank_connections`,
			),
		).resolves.toEqual({ lastSyncedAt: null, lastError: null, syncStartedAt: null });
		await expect(
			database.get(sql`select last_synced_at as lastSyncedAt from bank_accounts`),
		).resolves.toEqual({ lastSyncedAt: null });
	});

	it("leaves an existing connection without a start date when 0059 adds it", async () => {
		const before = await migratedBefore("0059");
		await insertConnection(before, "c1", { status: "active" });
		before.$client.close();

		const database = await migrated();

		await expect(
			database.all(sql`select id, sync_start_date as syncStartDate from bank_connections`),
		).resolves.toEqual([{ id: "c1", syncStartDate: null }]);
	});

	it("keeps every key when 0028 rebuilds entry_keys", async () => {
		const before = await migratedBefore("0028");
		await insertAccount(before, "a1", "depository", "checking");
		await insertEntry(before, "e1", "transaction", null);
		await insertKey(before, "fp:1", "e1", "csv");
		before.$client.close();

		const database = await migrated();

		await expect(
			database.all(
				sql`select entry_id as entryId, source, key, import_id as importId, connection_id as connectionId from entry_keys`,
			),
		).resolves.toEqual([
			{ entryId: "e1", source: "csv", key: "fp:1", importId: null, connectionId: null },
		]);
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
		await expect(
			database.all(
				sql`select name from pragma_index_list('entry_keys') where name = 'entry_keys_connection'`,
			),
		).resolves.toEqual([{ name: "entry_keys_connection" }]);
	});
});

describe("pending transactions", () => {
	it("keeps every transaction and key booked with no missed sync when 0029 adds pending", async () => {
		const before = await migratedBefore("0029");
		await insertAccount(before, "a1", "depository", "checking");
		await insertEntry(before, "e1", "transaction", null);
		await before.run(
			sql`insert into transactions (entry_id, label, excluded, locked_fields) values ('e1', 'Boulangerie', 1, '["label"]')`,
		);
		await insertKey(before, "fp:1", "e1", "csv");
		before.$client.close();

		// 0086 drops the missed syncs again.
		const database = await migratedBefore("0086");

		await expect(
			database.all(
				sql`select entry_id as entryId, label, excluded, locked_fields as locked, pending, pending_missed_syncs as missed from transactions`,
			),
		).resolves.toEqual([
			{
				entryId: "e1",
				label: "Boulangerie",
				excluded: 1,
				locked: '{"label":null}',
				pending: 0,
				missed: 0,
			},
		]);
		await expect(
			database.all(sql`select entry_id as entryId, key from entry_keys`),
		).resolves.toEqual([{ entryId: "e1", key: "fp:1" }]);
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
	});

	it("starts a transaction booked with no missed sync", async () => {
		// 0086 drops the missed syncs again.
		const database = await migratedBefore("0086");
		await insertAccount(database, "a1", "depository", "checking");
		await insertEntry(database, "e1", "transaction", null);
		await database.run(sql`insert into transactions (entry_id, label) values ('e1', 'A')`);

		await expect(
			database.get(sql`select pending, pending_missed_syncs as missed from transactions`),
		).resolves.toEqual({ pending: 0, missed: 0 });
	});

	it("keeps every transaction, with no suggestion, and its taggings when 0087 adds the posted match", async () => {
		const before = await migratedBefore("0087");
		await insertAccount(before, "a1", "depository", "checking");
		await insertAccount(before, "a2", "depository", "savings");
		await insertEntry(before, "e1", "transaction", null);
		await insertKindedCategory(before, "c1", "Courses");
		await insertMerchant(before, "m1", "Carrefour");
		await before.run(
			sql`insert into transactions (entry_id, label, notes, reference, excluded, one_time, possible_duplicate, pending, locked_fields, category_id, category_origin, merchant_id, expected_transfer_account_id, investment_activity_label) values ('e1', 'Carrefour', 'Courses', '123', 1, 1, 1, 1, '{"label":1789984800000}', 'c1', 'user', 'm1', 'a2', 'Fee')`,
		);
		await insertTag(before, "t1", "Pain");
		await before.run(sql`insert into taggings (transaction_id, tag_id) values ('e1', 't1')`);
		before.$client.close();

		const database = await migrated();

		await expect(
			database.all(
				sql`select entry_id as entryId, label, notes, reference, excluded, one_time as oneTime, possible_duplicate as possibleDuplicate, pending, posted_match_id as matchId, posted_match_confidence as confidence, posted_match_dismissed as dismissed, locked_fields as locked, category_id as categoryId, category_origin as categoryOrigin, merchant_id as merchantId, expected_transfer_account_id as expected, investment_activity_label as activityLabel from transactions`,
			),
		).resolves.toEqual([
			{
				entryId: "e1",
				label: "Carrefour",
				notes: "Courses",
				reference: "123",
				excluded: 1,
				oneTime: 1,
				possibleDuplicate: 1,
				pending: 1,
				matchId: null,
				confidence: null,
				dismissed: 0,
				locked: '{"label":1789984800000}',
				categoryId: "c1",
				categoryOrigin: "user",
				merchantId: "m1",
				expected: "a2",
				activityLabel: "Fee",
			},
		]);
		await expect(database.all(sql`select transaction_id as id from taggings`)).resolves.toEqual([
			{ id: "e1" },
		]);
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
	});

	it("holds a medium or low suggestion, gone with the booked entry it names", async () => {
		const database = await migrated();
		await insertAccount(database, "a1", "depository", "checking");
		await insertEntry(database, "e1", "transaction", null);
		await insertEntry(database, "e2", "transaction", null);
		await database.run(sql`insert into transactions (entry_id, label) values ('e2', 'B')`);
		const suggest = (confidence: string) =>
			database.run(
				sql`insert or replace into transactions (entry_id, label, pending, posted_match_id, posted_match_confidence) values ('e1', 'A', 1, 'e2', ${confidence})`,
			);

		await expect(suggest("high")).rejects.toThrow();
		await expect(suggest("low")).resolves.toBeDefined();
		await expect(suggest("medium")).resolves.toBeDefined();

		await database.run(sql`delete from transactions where entry_id = 'e2'`);
		await database.run(sql`delete from entries where id = 'e2'`);

		await expect(
			database.get(
				sql`select posted_match_id as matchId, posted_match_confidence as confidence, posted_match_dismissed as dismissed from transactions`,
			),
		).resolves.toEqual({ matchId: null, confidence: "medium", dismissed: 0 });
	});
});

describe("consent renewal", () => {
	it("keeps every connection with no authorisation times, and every bank account, when 0030 runs", async () => {
		const before = await migratedBefore("0030");
		await insertConnection(before, "c1", { status: "active", state: null });
		await insertBankAccount(before, "b1", "c1", "hash-1");
		before.$client.close();

		// 0088 drops `authorized_at` again.
		const database = await migratedBefore("0088");

		await expect(
			database.all(
				sql`select id, status, authorization_started_at as startedAt, authorized_at as authorizedAt from bank_connections`,
			),
		).resolves.toEqual([{ id: "c1", status: "active", startedAt: null, authorizedAt: null }]);
		await expect(database.all(sql`select id from bank_accounts`)).resolves.toEqual([{ id: "b1" }]);
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
	});

	it("keeps a bank account a renewal left out, and its link, when 0071 drops `listed`", async () => {
		const before = await migratedBefore("0071");
		await insertConnection(before, "c1", { status: "active", state: null });
		await insertBankAccount(before, "b1", "c1", "hash-1");
		await before.run(sql`update bank_accounts set listed = 0 where id = 'b1'`);
		await insertAccount(before, "a1", "depository", "checking");
		await before.run(sql`update accounts set bank_account_id = 'b1' where id = 'a1'`);
		before.$client.close();

		const database = await migrated();

		await expect(
			database.all(sql`select id, bank_account_id as bankAccountId from accounts`),
		).resolves.toEqual([{ id: "a1", bankAccountId: "b1" }]);
		await expect(
			database.all(
				sql`select id, provider_uid as uid, identification_hash as hash from bank_accounts`,
			),
		).resolves.toEqual([{ id: "b1", uid: "uid-b1", hash: "hash-1" }]);
		await expect(
			database.all(sql`select name from pragma_table_info('bank_accounts') where name = 'listed'`),
		).resolves.toEqual([]);
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
	});

	it("keeps every bank account with no credit limit and the toggle off when 0074 adds them", async () => {
		const before = await migratedBefore("0074");
		await insertConnection(before, "c1", { status: "active", state: null });
		await insertBankAccount(before, "b1", "c1", "hash-1");
		before.$client.close();

		const database = await migrated();

		await expect(
			database.all(
				sql`select id, credit_limit as creditLimit, treat_balance_as_available_credit as toggle from bank_accounts`,
			),
		).resolves.toEqual([{ id: "b1", creditLimit: null, toggle: 0 }]);
	});

	it("keeps every connection with no PSU header and no address when 0088 drops the renewal's hour", async () => {
		const before = await migratedBefore("0088");
		await insertConnection(before, "c1", { status: "active", state: null });
		await before.run(sql`update bank_connections set authorized_at = 5 where id = 'c1'`);
		await insertBankAccount(before, "b1", "c1", "hash-1");
		before.$client.close();

		const database = await migrated();

		await expect(
			database.all(
				sql`select id, status, required_psu_headers as headers, psu_ip_address as address from bank_connections`,
			),
		).resolves.toEqual([{ id: "c1", status: "active", headers: "[]", address: null }]);
		await expect(
			database.all(
				sql`select name from pragma_table_info('bank_connections') where name = 'authorized_at'`,
			),
		).resolves.toEqual([]);
		await expect(database.all(sql`select id from bank_accounts`)).resolves.toEqual([{ id: "b1" }]);
	});

	it("still refuses a status other than pending or active", async () => {
		const database = await migrated();

		await expect(insertConnection(database, "c1", { status: "expired" })).rejects.toThrow();
	});
});

describe("pending misses by day", () => {
	it("keeps every pending transaction with its missed syncs and no missed day when 0031 runs", async () => {
		const before = await migratedBefore("0031");
		await insertAccount(before, "a1", "depository", "checking");
		await insertEntry(before, "e1", "transaction", null);
		await before.run(
			sql`insert into transactions (entry_id, label, pending, pending_missed_syncs) values ('e1', 'Carte', 1, 1)`,
		);
		before.$client.close();

		// 0086 drops both columns again.
		const database = await migratedBefore("0086");

		await expect(
			database.all(
				sql`select entry_id as entryId, pending, pending_missed_syncs as missed, pending_missed_on as missedOn from transactions`,
			),
		).resolves.toEqual([{ entryId: "e1", pending: 1, missed: 1, missedOn: null }]);
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
	});

	it("keeps every pending transaction, its keys and taggings, and drops the missed syncs when 0086 runs", async () => {
		const before = await migratedBefore("0086");
		await insertAccount(before, "a1", "depository", "checking");
		await insertEntry(before, "e1", "transaction", null);
		await before.run(
			sql`insert into transactions (entry_id, label, pending, pending_missed_syncs, pending_missed_on) values ('e1', 'Carte', 1, 1, '2026-09-20')`,
		);
		await insertKey(before, "ext:1", "e1", "enable-banking");
		await insertTag(before, "t1", "Pain");
		await before.run(sql`insert into taggings (transaction_id, tag_id) values ('e1', 't1')`);
		before.$client.close();

		const database = await migrated();

		await expect(
			database.all(sql`select entry_id as entryId, label, pending from transactions`),
		).resolves.toEqual([{ entryId: "e1", label: "Carte", pending: 1 }]);
		await expect(
			database.all(
				sql`select name from pragma_table_info('transactions') where name like 'pending_missed%'`,
			),
		).resolves.toEqual([]);
		await expect(
			database.all(sql`select entry_id as entryId, key from entry_keys`),
		).resolves.toEqual([{ entryId: "e1", key: "ext:1" }]);
		await expect(database.all(sql`select transaction_id as id from taggings`)).resolves.toEqual([
			{ id: "e1" },
		]);
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
	});
});

describe("deleted entry keys", () => {
	it("drops the tombstones at 0063, so a deleted bank line comes back at the next sync as in Sure", async () => {
		const before = await migratedBefore("0063");
		await insertAccount(before, "a1", "depository", "checking");
		await before.run(
			sql`insert into deleted_entry_keys (account_id, source, key, deleted_at) values ('a1', 'enable-banking', 'fp:1', 0)`,
		);
		before.$client.close();

		const database = await migrated();

		await expect(
			database.all(sql`select name from sqlite_master where name = 'deleted_entry_keys'`),
		).resolves.toEqual([]);
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
	});
});

const insertBudget = (
	database: Database,
	id: string,
	month: string,
	spending: number | null,
	income: number | null,
) =>
	database.run(
		sql`insert into budgets (id, month, start_date, end_date, currency, budgeted_spending, expected_income, created_at, updated_at)
			values (${id}, ${month}, ${month + "-01"}, date(${month + "-01"}, '+1 month', '-1 day'), 'EUR', ${spending}, ${income}, 0, 0)`,
	);

describe("budgets", () => {
	it("holds one budget per month, amounts unset or never negative", async () => {
		const database = await migrated();

		await expect(insertBudget(database, "b1", "2026-10", null, null)).resolves.toBeDefined();
		await expect(insertBudget(database, "b2", "2026-10", 100, 100)).rejects.toThrow();
		await expect(insertBudget(database, "b3", "2026-11", 0, 250_000)).resolves.toBeDefined();
		await expect(insertBudget(database, "b4", "2026-12", -1, 0)).rejects.toThrow();
		await expect(insertBudget(database, "b5", "2027-01", 0, -1)).rejects.toThrow();
		await expect(
			database.run(sql`update budgets set end_date = '2026-11-30' where id = 'b1'`),
		).rejects.toThrow();
	});

	it("holds one amount per category and budget, never negative, gone with either", async () => {
		const database = await migrated();
		const insertAmount = (id: string, budgetId: string, categoryId: string, amount: number) =>
			database.run(
				sql`insert into budget_categories (id, budget_id, category_id, budgeted_spending, created_at, updated_at) values (${id}, ${budgetId}, ${categoryId}, ${amount}, 0, 0)`,
			);
		const remaining = async () =>
			(await database.all<{ id: string }>(sql`select id from budget_categories order by id`)).map(
				(row) => row.id,
			);
		await insertBudget(database, "b1", "2026-10", 100_000, 0);
		await insertBudget(database, "b2", "2026-11", 100_000, 0);
		await insertCategory(database, "c1", "Courses");
		await insertCategory(database, "c2", "Loisirs");

		await expect(insertAmount("bc1", "b1", "c1", 50_000)).resolves.toBeDefined();
		await expect(insertAmount("bc2", "b1", "c1", 10_000)).rejects.toThrow();
		await expect(insertAmount("bc3", "b1", "c2", -1)).rejects.toThrow();
		await expect(insertAmount("bc4", "b1", "unknown", 0)).rejects.toThrow();
		await insertAmount("bc5", "b1", "c2", 0);
		await insertAmount("bc6", "b2", "c1", 20_000);

		await database.run(sql`delete from categories where id = 'c2'`);
		await expect(remaining()).resolves.toEqual(["bc1", "bc6"]);

		await database.run(sql`delete from budgets where id = 'b1'`);
		await expect(remaining()).resolves.toEqual(["bc6"]);
	});
});

const insertGoal = (
	database: Database,
	id: string,
	{ target = 100_000, state = "active", kind = "one_off" } = {},
) =>
	database.run(
		sql`insert into goals (id, name, target_amount, currency, color, icon, state, kind, created_at, updated_at) values (${id}, 'Vacances', ${target}, 'EUR', '#fc7840', 'piggy-bank', ${state}, ${kind}, 0, 0)`,
	);

describe("goals", () => {
	it("keeps existing completion, funding and outflow rows when adding spending columns", async () => {
		const before = await migratedBefore("0110_goal_consumption");
		await insertAccount(before, "a1", "depository", "savings");
		await insertGoal(before, "g1", { state: "completed" });
		await before.run(
			sql`update goals set completed_amount = 40000, completed_at = 123 where id = 'g1'`,
		);
		await before.run(
			sql`insert into goal_accounts (goal_id, account_id, allocated_amount) values ('g1', 'a1', 40000)`,
		);
		await insertEntry(before, "e1", "transaction", null);
		await before.run(sql`update entries set amount = -10000 where id = 'e1'`);
		await before.run(sql`insert into transactions (entry_id, label) values ('e1', 'Train')`);
		before.$client.close();

		const database = await migrated();

		await expect(
			database.get(
				sql`select completed_amount, completed_at, consumed_amount from goals where id = 'g1'`,
			),
		).resolves.toEqual({ completed_amount: 40_000, completed_at: 123, consumed_amount: 0 });
		await expect(
			database.get(sql`select allocated_amount from goal_accounts where goal_id = 'g1'`),
		).resolves.toEqual({ allocated_amount: 40_000 });
		await expect(
			database.get(sql`select consumed_goal_id from transactions where entry_id = 'e1'`),
		).resolves.toEqual({ consumed_goal_id: null });
	});

	it("holds a positive target, Sure's states and kinds", async () => {
		const database = await migrated();

		await expect(insertGoal(database, "g1")).resolves.toBeDefined();
		await expect(
			database.all(sql`select state, kind, target_date as targetDate from goals`),
		).resolves.toEqual([{ state: "active", kind: "one_off", targetDate: null }]);
		await expect(insertGoal(database, "g2", { target: 0 })).rejects.toThrow();
		await expect(insertGoal(database, "g3", { state: "done" })).rejects.toThrow();
		await expect(insertGoal(database, "g4", { kind: "reserve" })).rejects.toThrow();
		await expect(
			insertGoal(database, "g5", { state: "archived", kind: "maintained" }),
		).resolves.toBeDefined();
	});

	it("links an account once per goal, whole or a fixed amount never negative, gone with either", async () => {
		const database = await migrated();
		const link = (goalId: string, accountId: string, amount: number | null) =>
			database.run(
				sql`insert into goal_accounts (goal_id, account_id, allocated_amount) values (${goalId}, ${accountId}, ${amount})`,
			);
		const remaining = async () =>
			(
				await database.all<{ link: string }>(
					sql`select goal_id || ' ' || account_id as link from goal_accounts order by link`,
				)
			).map((row) => row.link);
		await insertAccount(database, "a1", "depository", "savings");
		await insertAccount(database, "a2", "depository", "checking");
		await insertGoal(database, "g1");
		await insertGoal(database, "g2");

		await expect(link("g1", "a1", null)).resolves.toBeDefined();
		await expect(link("g1", "a1", 0)).rejects.toThrow();
		await expect(link("g1", "a2", -1)).rejects.toThrow();
		await expect(link("g1", "unknown", 0)).rejects.toThrow();
		await expect(link("unknown", "a1", 0)).rejects.toThrow();
		await link("g1", "a2", 30_000);
		await link("g2", "a1", 0);
		await link("g2", "a2", null);
		await expect(
			database.all(
				sql`select name from pragma_index_list('goal_accounts') where name = 'goal_accounts_account'`,
			),
		).resolves.toHaveLength(1);

		await database.run(sql`delete from accounts where id = 'a1'`);
		await expect(remaining()).resolves.toEqual(["g1 a2", "g2 a2"]);

		await database.run(sql`delete from goals where id = 'g1'`);
		await expect(remaining()).resolves.toEqual(["g2 a2"]);
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
	});

	it("holds a completed amount and its time together, or neither", async () => {
		const database = await migrated();
		await insertGoal(database, "g1");
		const complete = (amount: number | null, at: number | null) =>
			database.run(sql`update goals set completed_amount = ${amount}, completed_at = ${at}`);

		await expect(complete(45_000, 1_790_000_000_000)).resolves.toBeDefined();
		await expect(complete(null, null)).resolves.toBeDefined();
		await expect(complete(45_000, null)).rejects.toThrow();
		await expect(complete(null, 1_790_000_000_000)).rejects.toThrow();
	});

	it("keeps every goal and its links when 0047 rebuilds goals, none completed", async () => {
		const before = await migratedBefore("0047");
		await insertAccount(before, "a1", "depository", "savings");
		await insertGoal(before, "g1", { state: "paused" });
		await before.run(
			sql`insert into goal_accounts (goal_id, account_id, allocated_amount) values ('g1', 'a1', 30000)`,
		);
		before.$client.close();

		const database = await migrated();

		await expect(
			database.all(
				sql`select id, state, completed_amount as completedAmount, completed_at as completedAt from goals`,
			),
		).resolves.toEqual([{ id: "g1", state: "paused", completedAmount: null, completedAt: null }]);
		await expect(
			database.all(sql`select goal_id as goalId, allocated_amount as amount from goal_accounts`),
		).resolves.toEqual([{ goalId: "g1", amount: 30_000 }]);
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
	});

	it("keeps every goal, its icon and its links when 0061 lets a goal go without an icon", async () => {
		const before = await migratedBefore("0061");
		await insertAccount(before, "a1", "depository", "savings");
		await insertGoal(before, "g1");
		await before.run(
			sql`insert into goal_accounts (goal_id, account_id, allocated_amount) values ('g1', 'a1', null)`,
		);
		before.$client.close();

		const database = await migrated();

		await expect(database.all(sql`select id, icon from goals`)).resolves.toEqual([
			{ id: "g1", icon: "piggy-bank" },
		]);
		await expect(
			database.all(sql`select goal_id as goalId, account_id as accountId from goal_accounts`),
		).resolves.toEqual([{ goalId: "g1", accountId: "a1" }]);
		// Sure's `goals.icon` is nullable: a goal without one shows its initial.
		await expect(
			database.run(
				sql`insert into goals (id, name, target_amount, currency, color, icon, created_at, updated_at) values ('g2', 'Vacances', 100000, 'EUR', '#fc7840', null, 0, 0)`,
			),
		).resolves.toBeDefined();
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
	});

	it("preserves reserves, linked accounts, pledges and attributed spending when widening the month bound", async () => {
		const before = await migratedBefore("0111_goal_target_months_precision");
		await insertAccount(before, "a1", "depository", "savings");
		await insertGoal(before, "g1", { kind: "maintained" });
		await before.run(
			sql`update goals set target_mode = 'months_of_expenses', target_months = 6 where id = 'g1'`,
		);
		await before.run(
			sql`insert into goal_accounts (goal_id, account_id, allocated_amount) values ('g1', 'a1', 30000)`,
		);
		await insertGoal(before, "g2");
		await before.run(sql`update goals set consumed_amount = 10000 where id = 'g2'`);
		await insertEntry(before, "e1", "transaction", null);
		await before.run(sql`update entries set amount = -10000 where id = 'e1'`);
		await before.run(
			sql`insert into transactions (entry_id, label, consumed_goal_id) values ('e1', 'Train', 'g2')`,
		);
		await before.run(
			sql`insert into goal_pledges (id, goal_id, account_id, amount, currency, created_at, expires_at) values ('p1', 'g2', 'a1', 25000, 'EUR', 0, 1000)`,
		);
		before.$client.close();

		const database = await migrated();

		await expect(
			database.all(sql`select id, target_mode, target_months from goals where id = 'g1'`),
		).resolves.toEqual([{ id: "g1", target_mode: "months_of_expenses", target_months: 6 }]);
		await expect(
			database.all(sql`select goal_id, account_id, allocated_amount from goal_accounts`),
		).resolves.toEqual([{ goal_id: "g1", account_id: "a1", allocated_amount: 30_000 }]);
		await expect(
			database.all(sql`select id, goal_id, account_id, amount from goal_pledges`),
		).resolves.toEqual([{ id: "p1", goal_id: "g2", account_id: "a1", amount: 25_000 }]);
		await expect(
			database.get(sql`select consumed_amount from goals where id = 'g2'`),
		).resolves.toEqual({ consumed_amount: 10_000 });
		await expect(
			database.get(sql`select consumed_goal_id from transactions where entry_id = 'e1'`),
		).resolves.toEqual({ consumed_goal_id: "g2" });
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
	});

	it("defaults existing goals to market value, preserving frozen amounts, links and pledges", async () => {
		const before = await migratedBefore("0112_goal_progress_basis");
		await insertAccount(before, "a1", "investment", "pea");
		await insertGoal(before, "g1", { state: "archived" });
		await before.run(sql`update goals set completed_amount = 45000, completed_at = 1790000000000`);
		await before.run(
			sql`insert into goal_accounts (goal_id, account_id, allocated_amount) values ('g1', 'a1', 30000)`,
		);
		await before.run(
			sql`insert into goal_pledges (id, goal_id, account_id, amount, currency, status, created_at, expires_at, matched_date) values ('p1', 'g1', 'a1', 10000, 'EUR', 'matched', 1790000000000, 1790604800000, '2026-09-21')`,
		);
		before.$client.close();

		const database = await migrated();

		await expect(
			database.all(sql`select state, progress_basis, completed_amount, completed_at from goals`),
		).resolves.toEqual([
			{
				state: "archived",
				progress_basis: "balance",
				completed_amount: 45_000,
				completed_at: 1_790_000_000_000,
			},
		]);
		await expect(database.all(sql`select * from goal_accounts`)).resolves.toEqual([
			{ goal_id: "g1", account_id: "a1", allocated_amount: 30_000 },
		]);
		await expect(
			database.all(
				sql`select id, goal_id, account_id, amount, status, matched_date from goal_pledges`,
			),
		).resolves.toEqual([
			{
				id: "p1",
				goal_id: "g1",
				account_id: "a1",
				amount: 10_000,
				status: "matched",
				matched_date: "2026-09-21",
			},
		]);
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
		await expect(database.run(sql`update goals set progress_basis = 'other'`)).rejects.toThrow();
	});

	it("holds a fixed target, or a reserve's months of expenses as a positive safe integer", async () => {
		const database = await migrated();
		await insertGoal(database, "g1");
		await insertGoal(database, "g2", { kind: "maintained" });
		const target = (id: string, mode: string, months: number | null) =>
			database.run(
				sql`update goals set target_mode = ${mode}, target_months = ${months} where id = ${id}`,
			);

		await expect(
			database.all(sql`select target_mode as mode, target_months as months from goals`),
		).resolves.toEqual([
			{ mode: "fixed", months: null },
			{ mode: "fixed", months: null },
		]);
		await expect(target("g2", "months_of_expenses", 6)).resolves.toBeDefined();
		await expect(target("g2", "months_of_expenses", 1)).resolves.toBeDefined();
		await expect(
			target("g2", "months_of_expenses", Number.MAX_SAFE_INTEGER),
		).resolves.toBeDefined();
		await expect(target("g2", "months_of_expenses", 0)).rejects.toThrow();
		await expect(target("g2", "months_of_expenses", 1.5)).rejects.toThrow();
		await expect(target("g2", "months_of_expenses", Number.MAX_SAFE_INTEGER + 1)).rejects.toThrow();
		await expect(target("g2", "months_of_expenses", null)).rejects.toThrow();
		await expect(target("g2", "fixed", 6)).rejects.toThrow();
		await expect(target("g2", "weekly", null)).rejects.toThrow();
		// Months of expenses size a reserve, never a one-off goal.
		await expect(target("g1", "months_of_expenses", 6)).rejects.toThrow();
	});

	it("keeps a reserve without a date, and a one-off goal with one", async () => {
		const database = await migrated();
		await insertGoal(database, "g1");
		await insertGoal(database, "g2", { kind: "maintained" });
		const date = (id: string, targetDate: string | null) =>
			database.run(sql`update goals set target_date = ${targetDate} where id = ${id}`);

		await expect(date("g1", "2027-06-30")).resolves.toBeDefined();
		await expect(date("g2", null)).resolves.toBeDefined();
		await expect(date("g2", "2027-06-30")).rejects.toThrow();
	});

	it("gives every goal a fixed target when 0048 rebuilds goals, dropping a reserve's date", async () => {
		const before = await migratedBefore("0048");
		await insertAccount(before, "a1", "depository", "savings");
		await insertGoal(before, "g1", { state: "completed" });
		await before.run(
			sql`update goals set target_date = '2027-06-30', completed_amount = 45000, completed_at = 1790000000000`,
		);
		await insertGoal(before, "g2", { kind: "maintained" });
		await before.run(sql`update goals set target_date = '2027-01-01' where id = 'g2'`);
		await before.run(
			sql`insert into goal_accounts (goal_id, account_id, allocated_amount) values ('g1', 'a1', null)`,
		);
		before.$client.close();

		const database = await migrated();

		await expect(
			database.all(
				sql`select id, kind, target_amount as target, target_date as targetDate, target_mode as mode, target_months as months, completed_amount as completedAmount from goals order by id`,
			),
		).resolves.toEqual([
			{
				id: "g1",
				kind: "one_off",
				target: 100_000,
				targetDate: "2027-06-30",
				mode: "fixed",
				months: null,
				completedAmount: 45_000,
			},
			{
				id: "g2",
				kind: "maintained",
				target: 100_000,
				targetDate: null,
				mode: "fixed",
				months: null,
				completedAmount: null,
			},
		]);
		await expect(
			database.all(sql`select goal_id as goalId, allocated_amount as amount from goal_accounts`),
		).resolves.toEqual([{ goalId: "g1", amount: null }]);
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
	});
});

describe("migrateFromEnv", () => {
	it("names DATABASE_URL when it is missing", async () => {
		await expect(migrateFromEnv({})).rejects.toThrow(/DATABASE_URL/);
	});

	it("names DATABASE_URL when it is empty", async () => {
		await expect(migrateFromEnv({ DATABASE_URL: "" })).rejects.toThrow(/DATABASE_URL/);
	});

	it("migrates the database the environment points at, ignoring an empty token", async () => {
		await expect(
			migrateFromEnv({ DATABASE_URL: url, DATABASE_AUTH_TOKEN: "" }),
		).resolves.toBeUndefined();
	});
});

describe("budgets", () => {
	it("keeps each amount and turns rollover off when 0041 adds it", async () => {
		const before = await migratedBefore("0041");
		await insertKindedCategory(before, "c1", "Cadeaux");
		await before.run(
			sql`insert into budgets (id, month, currency, budgeted_spending, expected_income, created_at, updated_at) values ('b1', '2026-06', 'EUR', 100000, 0, 0, 0)`,
		);
		await before.run(
			sql`insert into budget_categories (id, budget_id, category_id, budgeted_spending, created_at, updated_at) values ('bc1', 'b1', 'c1', 10000, 0, 0)`,
		);
		before.$client.close();

		const database = await migrated();

		await expect(
			database.all(
				sql`select budgeted_spending as amount, rollover_enabled as enabled, rolled_over_amount as carried from budget_categories`,
			),
		).resolves.toEqual([{ amount: 10_000, enabled: 0, carried: 0 }]);
		await expect(
			database.run(sql`update budget_categories set rolled_over_amount = -1`),
		).rejects.toSatisfy(
			(error: unknown) =>
				error instanceof Error &&
				String(error.cause).includes("budget_categories_rolled_over_check"),
		);
	});
});

describe("splits", () => {
	it("keeps every entry unsplit when 0042 adds the parent, and restricts deleting a parent", async () => {
		const before = await migratedBefore("0042");
		await insertAccount(before, "a1", "depository", "checking");
		await insertEntry(before, "e1", "transaction", null);
		before.$client.close();

		const database = await migrated();

		await expect(
			database.all(sql`select id, parent_entry_id as parentEntryId from entries`),
		).resolves.toEqual([{ id: "e1", parentEntryId: null }]);
		await insertEntry(database, "e2", "transaction", null);
		await database.run(sql`update entries set parent_entry_id = 'e1' where id = 'e2'`);
		await expect(
			database.run(sql`update entries set parent_entry_id = 'nope' where id = 'e2'`),
		).rejects.toThrow();
		await expect(database.run(sql`delete from entries where id = 'e1'`)).rejects.toThrow();
		await expect(
			database.all(
				sql`select name, partial from pragma_index_list('entries') where name = 'entries_parent_entry'`,
			),
		).resolves.toEqual([{ name: "entries_parent_entry", partial: 1 }]);
		await database.run(sql`delete from entries where id = 'e2'`);
		await database.run(sql`delete from entries where id = 'e1'`);
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
	});
});

describe("transaction attachments", () => {
	it("holds an allowed type's bytes per transaction, and restricts deleting the transaction", async () => {
		const before = await migratedBefore("0043");
		await insertAccount(before, "a1", "depository", "checking");
		await insertEntry(before, "e1", "transaction", null);
		await before.run(sql`insert into transactions (entry_id, label) values ('e1', 'Boulangerie')`);
		before.$client.close();

		const database = await migrated();
		const insertAttachment = (id: string, transactionId: string, contentType: string) =>
			database.run(
				sql`insert into transaction_attachments (id, transaction_id, filename, content_type, byte_size, content, created_at) values (${id}, ${transactionId}, 'ticket.png', ${contentType}, 4, ${Buffer.from("%PDF")}, 0)`,
			);

		await expect(insertAttachment("t1", "e1", "application/pdf")).resolves.toBeDefined();
		await expect(insertAttachment("t2", "e1", "text/html")).rejects.toThrow();
		await expect(insertAttachment("t3", "nope", "image/png")).rejects.toThrow();
		await expect(
			database.all(sql`select hex(content) as content from transaction_attachments`),
		).resolves.toEqual([{ content: "25504446" }]);
		await expect(
			database.all(
				sql`select name from pragma_index_list('transaction_attachments') where name = 'transaction_attachments_transaction'`,
			),
		).resolves.toHaveLength(1);
		await expect(
			database.run(sql`delete from transactions where entry_id = 'e1'`),
		).rejects.toThrow();
		await database.run(sql`delete from transaction_attachments where id = 't1'`);
		await database.run(sql`delete from transactions where entry_id = 'e1'`);
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
	});
});

const insertSecurity = (
	database: Database,
	id: string,
	{
		ticker = "MC.PA",
		mic = "XPAR",
		provider = "yahoo",
	}: { ticker?: string | null; mic?: string | null; provider?: string | null } = {},
) =>
	database.run(
		sql`insert into securities (id, ticker, mic, name, currency, provider, created_at, updated_at) values (${id}, ${ticker}, ${mic}, 'LVMH', 'EUR', ${provider}, 0, 0)`,
	);

describe("securities", () => {
	it("holds one listing per ticker, whatever its case, and venue", async () => {
		const database = await migrated();

		await expect(insertSecurity(database, "s1")).resolves.toBeDefined();
		await expect(insertSecurity(database, "s2", { ticker: "mc.pa" })).rejects.toThrow();
		await expect(insertSecurity(database, "s3", { mic: "XAMS" })).resolves.toBeDefined();
		await expect(insertSecurity(database, "s4", { mic: null })).resolves.toBeDefined();
		await expect(insertSecurity(database, "s5", { mic: null })).rejects.toThrow();
		// Created offline, by ISIN and name: no ticker, and never a collision.
		await expect(
			insertSecurity(database, "s6", { ticker: null, mic: null, provider: null }),
		).resolves.toBeDefined();
		await expect(
			insertSecurity(database, "s7", { ticker: null, mic: null, provider: null }),
		).resolves.toBeDefined();
		await expect(
			insertSecurity(database, "s8", { ticker: "AI.PA", provider: "boursorama" }),
		).rejects.toThrow();
		await expect(
			database.all(
				sql`select offline, failed_fetch_count as count, first_price_on as first from securities where id = 's1'`,
			),
		).resolves.toEqual([{ offline: 0, count: 0, first: null }]);
		await expect(
			database.run(sql`update securities set failed_fetch_count = -1 where id = 's1'`),
		).rejects.toThrow();
	});

	it("holds one positive price per security and day, gone with its security", async () => {
		const database = await migrated();
		await insertSecurity(database, "s1");
		const price = (date: string, value: number, source = "provider") =>
			database.run(
				sql`insert into security_prices (security_id, date, price, currency, source) values ('s1', ${date}, ${value}, 'EUR', ${source})`,
			);

		await expect(price("2026-09-21", 612_400_000)).resolves.toBeDefined();
		await expect(price("2026-09-21", 612_500_000)).rejects.toThrow();
		await expect(price("2026-09-22", 0)).rejects.toThrow();
		await expect(price("2026-09-22", 1, "typed")).rejects.toThrow();
		await expect(price("2026-09-22", 1, "manual")).resolves.toBeDefined();
		await expect(
			database.all(sql`select provisional from security_prices where date = '2026-09-22'`),
		).resolves.toEqual([{ provisional: 0 }]);

		await database.run(sql`delete from securities where id = 's1'`);
		await expect(database.all(sql`select * from security_prices`)).resolves.toEqual([]);
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
	});
});

const insertTrade = (
	database: Database,
	entryId: string,
	{
		securityId = "s1",
		incomeKind = null,
		quantity = "10",
		price = "612.4",
		fee = 250,
	}: {
		securityId?: string | null;
		incomeKind?: string | null;
		// Text since 0080, millionths before.
		quantity?: string | number;
		price?: string | number;
		fee?: number;
	} = {},
) =>
	database.run(
		sql`insert into trades (entry_id, security_id, income_kind, quantity, price, fee) values (${entryId}, ${securityId}, ${incomeKind}, ${quantity}, ${price}, ${fee})`,
	);

describe("trades", () => {
	it("keeps every entry, its links and its indexes when 0050 rebuilds entries for trades", async () => {
		const before = await migratedBefore("0050");
		await insertAccount(before, "a1", "depository", "checking");
		await insertEntry(before, "e0", "valuation", "opening_anchor", "2026-08-01");
		await insertEntry(before, "e1", "transaction", null);
		await insertEntry(before, "e2", "transaction", null);
		await before.run(sql`update entries set parent_entry_id = 'e1' where id = 'e2'`);
		await before.run(sql`insert into transactions (entry_id, label) values ('e1', 'Courses')`);
		await before.run(sql`insert into transactions (entry_id, label) values ('e2', 'Repas')`);
		await before.run(
			sql`insert into entry_keys (entry_id, account_id, source, key, import_id) values ('e1', 'a1', 'ofx', 'fp:1', null)`,
		);
		before.$client.close();

		const database = await migrated();

		await expect(
			database.all(
				sql`select id, kind, valuation_kind as valuationKind, parent_entry_id as parentEntryId from entries order by id`,
			),
		).resolves.toEqual([
			{ id: "e0", kind: "valuation", valuationKind: "opening_anchor", parentEntryId: null },
			{ id: "e1", kind: "transaction", valuationKind: null, parentEntryId: null },
			{ id: "e2", kind: "transaction", valuationKind: null, parentEntryId: "e1" },
		]);
		await expect(
			database.all(sql`select name from pragma_index_list('entries') order by name`),
		).resolves.toEqual(
			[
				"entries_account_date",
				"entries_import",
				"entries_kind_amount_date",
				"entries_kind_currency_amount",
				"entries_kind_date",
				"entries_one_opening_anchor",
				"entries_one_reconciliation_per_day",
				"entries_parent_entry",
				"sqlite_autoindex_entries_1",
			].map((name) => ({ name })),
		);
		// The references to the rebuilt table, its own parent included, still hold.
		await expect(database.run(sql`delete from entries where id = 'e1'`)).rejects.toThrow();
		await expect(
			database.run(sql`update entries set parent_entry_id = 'nope' where id = 'e2'`),
		).rejects.toThrow();
		await expect(insertEntry(database, "e3", "valuation", "opening_anchor")).rejects.toThrow();
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
	});

	it("holds a trade's row beside its entry, signed and never zero, and protects both ends", async () => {
		const database = await migrated();
		await insertAccount(database, "a1", "investment", "pea");
		await insertSecurity(database, "s1");

		await expect(insertEntry(database, "e1", "trade", null)).resolves.toBeDefined();
		await expect(insertEntry(database, "e2", "trade", "reconciliation")).rejects.toThrow();
		await expect(insertTrade(database, "e1")).resolves.toBeDefined();
		await expect(insertTrade(database, "e1")).rejects.toThrow();
		await insertEntry(database, "e3", "trade", null);
		await insertEntry(database, "e4", "trade", null);
		await insertEntry(database, "e5", "trade", null);
		await insertEntry(database, "e6", "trade", null);
		await expect(insertTrade(database, "e3", { quantity: "0" })).rejects.toThrow();
		await expect(insertTrade(database, "e3", { price: "-1" })).rejects.toThrow();
		await expect(insertTrade(database, "e3", { fee: -1 })).rejects.toThrow();
		await expect(insertTrade(database, "e3", { securityId: "nope" })).rejects.toThrow();
		await expect(insertTrade(database, "nope")).rejects.toThrow();
		// A sale, a free share and no fee are all real trades.
		await expect(insertTrade(database, "e4", { quantity: "-4" })).resolves.toBeDefined();
		await expect(insertTrade(database, "e5", { price: "0" })).resolves.toBeDefined();
		await expect(insertTrade(database, "e6", { fee: 0 })).resolves.toBeDefined();

		await expect(database.run(sql`delete from entries where id = 'e1'`)).rejects.toThrow();
		await expect(database.run(sql`delete from securities where id = 's1'`)).rejects.toThrow();
		await expect(
			database.all(
				sql`select name from pragma_index_list('trades') where name = 'trades_security'`,
			),
		).resolves.toHaveLength(1);
		await database.run(sql`delete from trades where entry_id = 'e1'`);
		await database.run(sql`delete from entries where id = 'e1'`);
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
	});

	it("keeps every trade a buy or a sale when 0053 rebuilds trades for income", async () => {
		const before = await migratedBefore("0053");
		await insertAccount(before, "a1", "investment", "pea");
		await insertSecurity(before, "s1");
		await insertEntry(before, "e1", "trade", null);
		await insertEntry(before, "e2", "trade", null);
		await before.run(
			sql`insert into trades (entry_id, security_id, quantity, price, fee) values ('e1', 's1', 10000000, 612400000, 250), ('e2', 's1', -4000000, 650000000, 0)`,
		);
		before.$client.close();

		const database = await migrated();

		await expect(
			database.all(
				sql`select entry_id as entryId, security_id as securityId, income_kind as incomeKind, quantity, price, fee from trades order by entry_id`,
			),
		).resolves.toEqual([
			{
				entryId: "e1",
				securityId: "s1",
				incomeKind: null,
				quantity: "10",
				price: "612.4",
				fee: 250,
			},
			{
				entryId: "e2",
				securityId: "s1",
				incomeKind: null,
				quantity: "-4",
				price: "650",
				fee: 0,
			},
		]);
		await expect(
			database.all(
				sql`select name from pragma_index_list('trades') where name = 'trades_security'`,
			),
		).resolves.toHaveLength(1);
		// Both ends still restrict.
		await expect(database.run(sql`delete from entries where id = 'e1'`)).rejects.toThrow();
		await expect(database.run(sql`delete from securities where id = 's1'`)).rejects.toThrow();
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
	});

	it("holds an income of quantity zero, price and fee zero, on a security or interest on cash", async () => {
		const database = await migrated();
		await insertAccount(database, "a1", "investment", "pea");
		await insertSecurity(database, "s1");

		await Promise.all(
			["e1", "e2", "e3", "e4"].map(async (id) => insertEntry(database, id, "trade", null)),
		);

		const income = { quantity: "0", price: "0", fee: 0 };

		await expect(
			insertTrade(database, "e1", { ...income, incomeKind: "dividend" }),
		).resolves.toBeDefined();
		await expect(
			insertTrade(database, "e2", { ...income, incomeKind: "interest", securityId: null }),
		).resolves.toBeDefined();
		await expect(
			insertTrade(database, "e3", { ...income, incomeKind: "interest" }),
		).resolves.toBeDefined();
		// A dividend is paid by a security; a buy or a sale is of one.
		await expect(
			insertTrade(database, "e4", { ...income, incomeKind: "dividend", securityId: null }),
		).rejects.toThrow();
		await expect(insertTrade(database, "e4", { securityId: null })).rejects.toThrow();
		// A buy of nothing, an income that moves a quantity, a price or a fee.
		await expect(insertTrade(database, "e4", { quantity: "0" })).rejects.toThrow();
		await expect(
			insertTrade(database, "e4", { ...income, incomeKind: "dividend", quantity: "1" }),
		).rejects.toThrow();
		await expect(
			insertTrade(database, "e4", { ...income, incomeKind: "dividend", price: "1" }),
		).rejects.toThrow();
		await expect(
			insertTrade(database, "e4", { ...income, incomeKind: "dividend", fee: 1 }),
		).rejects.toThrow();
		await expect(insertTrade(database, "e4", { ...income, incomeKind: "fee" })).rejects.toThrow();
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
	});
});

const insertHolding = (
	database: Database,
	{
		date = "2026-09-10",
		securityId = "s1",
		quantity = "10",
		price = 612_400_000,
		amount = 612_400,
		costBasis = 612_400_000,
	}: {
		date?: string;
		securityId?: string;
		// Text since 0080, millionths before.
		quantity?: string | number;
		price?: number;
		amount?: number;
		costBasis?: number | null;
	} = {},
) =>
	database.run(
		sql`insert into holdings (account_id, security_id, date, quantity, price, amount, cost_basis) values ('a1', ${securityId}, ${date}, ${quantity}, ${price}, ${amount}, ${costBasis})`,
	);

describe("holdings", () => {
	it("fills every balance's cash from its balance when 0051 adds it", async () => {
		const before = await migratedBefore("0051");
		await insertAccount(before, "a1", "investment", "pea");
		await before.run(
			sql`insert into balances (account_id, date, balance, currency) values ('a1', '2026-09-01', 2500000, 'EUR'), ('a1', '2026-09-02', -1200, 'EUR')`,
		);
		before.$client.close();

		const database = await migrated();

		await expect(
			database.all(sql`select date, balance, cash from balances order by date`),
		).resolves.toEqual([
			{ date: "2026-09-01", balance: 2_500_000, cash: 2_500_000 },
			{ date: "2026-09-02", balance: -1200, cash: -1200 },
		]);
		await expect(
			database.run(
				sql`insert into balances (account_id, date, balance, currency) values ('a1', '2026-09-03', 1, 'EUR')`,
			),
		).rejects.toThrow();
		await expect(
			database.run(
				sql`insert into balances (account_id, date, balance, cash, currency) values ('a1', '2026-09-02', 1, 1, 'EUR')`,
			),
		).rejects.toThrow();
		await expect(database.run(sql`delete from accounts where id = 'a1'`)).rejects.toThrow();
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
	});

	it("holds one holding per account, day and security, below zero when sold short, and protects both ends", async () => {
		const database = await migrated();
		await insertAccount(database, "a1", "investment", "pea");
		await insertSecurity(database, "s1");
		await insertSecurity(database, "s2", { ticker: "AI.PA" });

		await expect(insertHolding(database)).resolves.toBeDefined();
		await expect(insertHolding(database)).rejects.toThrow();
		await expect(insertHolding(database, { securityId: "s2" })).resolves.toBeDefined();
		// A day after a full sale: nothing held, no cost basis, still a row.
		await expect(
			insertHolding(database, { date: "2026-09-11", quantity: "0", amount: 0, costBasis: null }),
		).resolves.toBeDefined();
		// A sale above what was held, as Sure's `ForwardCalculator`.
		await expect(
			insertHolding(database, {
				date: "2026-09-12",
				quantity: "-5",
				amount: -306_200,
				costBasis: null,
			}),
		).resolves.toBeDefined();
		await expect(insertHolding(database, { date: "2026-09-13", price: -1 })).rejects.toThrow();
		await expect(insertHolding(database, { securityId: "nope" })).rejects.toThrow();

		await expect(database.run(sql`delete from securities where id = 's1'`)).rejects.toThrow();
		await expect(database.run(sql`delete from accounts where id = 'a1'`)).rejects.toThrow();
		await database.run(sql`delete from holdings`);
		await database.run(sql`delete from accounts where id = 'a1'`);
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
	});

	it("keeps every holding at 0076, then takes one below zero and indexes the days not held", async () => {
		const before = await migratedBefore("0076");
		await insertAccount(before, "a1", "investment", "pea");
		await insertSecurity(before, "s1");
		await insertHolding(before, { quantity: 10_000_000 });
		await insertHolding(before, { date: "2026-09-11", quantity: 0, amount: 0, costBasis: null });
		await expect(
			insertHolding(before, { date: "2026-09-12", quantity: -1, amount: -1, costBasis: null }),
		).rejects.toThrow();
		before.$client.close();

		const database = await migrated();

		await expect(
			database.all(sql`select date, quantity, amount, cost_basis from holdings order by date`),
		).resolves.toEqual([
			{ date: "2026-09-10", quantity: "10", amount: 612_400, cost_basis: 612_400_000 },
			{ date: "2026-09-11", quantity: "0", amount: 0, cost_basis: null },
		]);
		await expect(
			insertHolding(database, { date: "2026-09-12", quantity: "-1", amount: -1, costBasis: null }),
		).resolves.toBeDefined();
		await expect(
			database.all(
				sql`select name from sqlite_master where type = 'index' and tbl_name = 'holdings' and sql is not null`,
			),
		).resolves.toEqual([{ name: "holdings_not_held" }]);
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
	});

	it("holds one cost basis lock per account and security, never negative, gone with its account", async () => {
		const database = await migrated();
		await insertAccount(database, "a1", "investment", "pea");
		await insertSecurity(database, "s1");
		await insertSecurity(database, "s2", { ticker: "AI.PA" });
		const lock = (securityId: string, costBasis: number) =>
			database.run(
				sql`insert into cost_basis_locks (account_id, security_id, cost_basis, locked_on) values ('a1', ${securityId}, ${costBasis}, '2026-09-21')`,
			);

		await expect(lock("s1", 40_000_000)).resolves.toBeDefined();
		await expect(lock("s1", 41_000_000)).rejects.toThrow();
		await expect(lock("nope", 1)).rejects.toThrow();
		await expect(lock("s2", -1)).rejects.toThrow();
		// A free share's cost basis is zero, still a lock.
		await expect(lock("s2", 0)).resolves.toBeDefined();
		await expect(database.run(sql`delete from securities where id = 's1'`)).rejects.toThrow();

		await database.run(sql`delete from accounts where id = 'a1'`);

		await expect(database.all(sql`select * from cost_basis_locks`)).resolves.toEqual([]);
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
	});
});

describe("trade decimals", () => {
	it("writes every quantity and trade price at 0080 as its exact canonical text, holdings untouched", async () => {
		const before = await migratedBefore("0080");
		await insertAccount(before, "a1", "investment", "pea");
		await insertSecurity(before, "s1");
		await Promise.all(
			["e1", "e2", "e3", "e4", "e5"].map(async (id) => insertEntry(before, id, "trade", null)),
		);
		await insertTrade(before, "e1", { quantity: 1_500_000, price: 612_400_000 });
		await insertTrade(before, "e2", { quantity: -4_000_000, price: 650_000_000, fee: 0 });
		await insertTrade(before, "e3", { quantity: 1, price: 1 });
		await insertTrade(before, "e4", { quantity: 123_456_789_012, price: 0 });
		await insertTrade(before, "e5", {
			incomeKind: "dividend",
			quantity: 0,
			price: 0,
			fee: 0,
		});
		await insertHolding(before, { quantity: 1_500_000, amount: 918_600 });
		await insertHolding(before, { date: "2026-09-11", quantity: 0, amount: 0, costBasis: null });
		await insertHolding(before, {
			date: "2026-09-12",
			quantity: -2_500_000,
			amount: -1_531_000,
			costBasis: null,
		});
		await insertHolding(before, {
			date: "2026-09-13",
			quantity: 10_000_010,
			amount: 6_124_006,
			costBasis: 612_345_678,
		});
		before.$client.close();

		const database = await migrated();

		await expect(
			database.all(
				sql`select entry_id as id, quantity, price, fee, typeof(quantity) as kind from trades order by entry_id`,
			),
		).resolves.toEqual([
			{ id: "e1", quantity: "1.5", price: "612.4", fee: 250, kind: "text" },
			{ id: "e2", quantity: "-4", price: "650", fee: 0, kind: "text" },
			{ id: "e3", quantity: "0.000001", price: "0.000001", fee: 250, kind: "text" },
			{ id: "e4", quantity: "123456.789012", price: "0", fee: 250, kind: "text" },
			{ id: "e5", quantity: "0", price: "0", fee: 0, kind: "text" },
		]);
		await expect(
			database.all(
				sql`select date, quantity, price, amount, cost_basis as costBasis from holdings order by date`,
			),
		).resolves.toEqual([
			{
				date: "2026-09-10",
				quantity: "1.5",
				price: 612_400_000,
				amount: 918_600,
				costBasis: 612_400_000,
			},
			{ date: "2026-09-11", quantity: "0", price: 612_400_000, amount: 0, costBasis: null },
			{
				date: "2026-09-12",
				quantity: "-2.5",
				price: 612_400_000,
				amount: -1_531_000,
				costBasis: null,
			},
			{
				date: "2026-09-13",
				quantity: "10.00001",
				price: 612_400_000,
				amount: 6_124_006,
				costBasis: 612_345_678,
			},
		]);
		await expect(
			database.all(
				sql`select name, sql from sqlite_master where type = 'index' and tbl_name = 'holdings' and sql is not null`,
			),
		).resolves.toEqual([
			{
				name: "holdings_not_held",
				sql: "CREATE INDEX `holdings_not_held` ON `holdings` (`account_id`,`security_id`,`date`,`quantity`) WHERE quantity = '0' or quantity like '-%'",
			},
		]);
		await expect(
			database.all(
				sql`select name from pragma_index_list('trades') where name = 'trades_security'`,
			),
		).resolves.toHaveLength(1);
		await expect(database.run(sql`delete from entries where id = 'e1'`)).rejects.toThrow();
		await expect(database.run(sql`delete from securities where id = 's1'`)).rejects.toThrow();
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
	});

	it("holds Sure's eighteen decimals of a quantity and ten of a price after 0080", async () => {
		const database = await migrated();
		await insertAccount(database, "a1", "crypto", "exchange");
		await insertSecurity(database, "s1");
		await insertEntry(database, "e1", "trade", null);
		await insertEntry(database, "e2", "trade", null);

		await expect(
			insertTrade(database, "e1", {
				quantity: "12345.123456789012345678",
				price: "60000.0123456789",
			}),
		).resolves.toBeDefined();
		await expect(
			insertTrade(database, "e2", { quantity: "-0.000166666666666667" }),
		).resolves.toBeDefined();
		await expect(
			database.all(sql`select quantity, price from trades order by entry_id`),
		).resolves.toEqual([
			{ quantity: "12345.123456789012345678", price: "60000.0123456789" },
			{ quantity: "-0.000166666666666667", price: "612.4" },
		]);
	});
});

describe("crypto accounts", () => {
	it("keeps every account at 0079, then takes Sure's crypto with a wallet, an exchange or no subtype", async () => {
		const before = await migratedBefore("0079");
		await insertAccount(before, "a1", "investment", "pea");
		await insertAccount(before, "a2", "other_asset", null);
		await insertEntry(before, "e1", "valuation", "reconciliation");
		await expect(insertAccount(before, "a3", "crypto", "wallet")).rejects.toThrow();
		before.$client.close();

		const database = await migrated();

		await expect(database.all(sql`select id, account_id from entries`)).resolves.toEqual([
			{ id: "e1", account_id: "a1" },
		]);
		await expect(
			database.all(sql`select id, type, subtype from accounts order by id`),
		).resolves.toEqual([
			{ id: "a1", type: "investment", subtype: "pea" },
			{ id: "a2", type: "other_asset", subtype: null },
		]);
		await expect(insertAccount(database, "b1", "crypto", "wallet")).resolves.toBeDefined();
		await expect(insertAccount(database, "b2", "crypto", "exchange")).resolves.toBeDefined();
		await expect(insertAccount(database, "b3", "crypto", null)).resolves.toBeDefined();
		await expect(insertAccount(database, "b4", "crypto", "brokerage")).rejects.toThrow();
		await expect(insertAccount(database, "b5", "investment", "exchange")).rejects.toThrow();
		await expect(database.all(sql`select * from pragma_foreign_key_check`)).resolves.toEqual([]);
	});
});

const parseJson = (text: string): unknown => JSON.parse(text);

describe("loan terms", () => {
	it("moves a loan's rate to millionths and adds Sure's terms when 0058 runs, its end date kept", async () => {
		const before = await migratedBefore("0058");
		await before.run(
			sql`insert into accounts (id, name, type, subtype, currency, details, created_at, updated_at) values ('a1', 'A', 'loan', 'mortgage', 'EUR', '{"originalAmount":20000000,"interestRate":345,"endDate":"2045-12-05"}', 0, 0)`,
		);
		await before.run(
			sql`insert into accounts (id, name, type, subtype, currency, details, created_at, updated_at) values ('a2', 'A', 'loan', 'consumer', 'EUR', '{"originalAmount":null,"interestRate":null,"endDate":null}', 0, 0)`,
		);
		await insertAccount(before, "a3", "depository", "checking");
		// A loan linked to a bank has no details at all.
		await insertAccount(before, "a4", "loan", "mortgage");
		before.$client.close();

		const database = await migrated();
		const rows = await database.all<{ id: string; details: string | null }>(
			sql`select id, details from accounts order by id`,
		);
		const terms = {
			downPayment: null,
			startDate: null,
			termMonths: null,
			rateType: null,
			insuranceRate: null,
			insuranceRateType: null,
			rateChanges: [],
		};

		expect(
			rows.map((row) => ({
				id: row.id,
				details: row.details === null ? null : parseJson(row.details),
			})),
		).toEqual([
			{
				id: "a1",
				details: {
					originalAmount: 20000000,
					interestRate: 34500,
					endDate: "2045-12-05",
					...terms,
				},
			},
			{
				id: "a2",
				details: { originalAmount: null, interestRate: null, endDate: null, ...terms },
			},
			{ id: "a3", details: null },
			{ id: "a4", details: null },
		]);
	});
});

it("preserves existing rule order by creation date and id on upgrade", async () => {
	await migrateBefore(url, "0107_order_rules");
	const previous = await createDb(url);

	try {
		await previous.run(
			sql`insert into rules (id, created_at, updated_at) values ('b', 1, 0), ('c', 0, 2), ('a', 1, 1)`,
		);
	} finally {
		previous.$client.close();
	}

	const database = await migrated();
	await expect(
		database.all(
			sql`select id, position, stop_processing, apply_immediately from rules order by position`,
		),
	).resolves.toEqual([
		{ id: "c", position: 0, stop_processing: 0, apply_immediately: 0 },
		{ id: "a", position: 1, stop_processing: 0, apply_immediately: 0 },
		{ id: "b", position: 2, stop_processing: 0, apply_immediately: 0 },
	]);
});
