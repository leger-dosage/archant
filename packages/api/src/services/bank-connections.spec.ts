import type { TempDatabase } from "../testing/temp-database.ts";
import type { BankConnectionDeps } from "./bank-connections.ts";
import type { NewAccountInput } from "./ledger/accounts.ts";

import { eq, inArray, sql } from "drizzle-orm";
import { http, HttpResponse } from "msw";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { toMinorUnits } from "@archant/data/money";
import { accounts } from "@archant/data/schema/accounts";
import { bankAccounts } from "@archant/data/schema/bank-accounts";
import { bankConnections } from "@archant/data/schema/bank-connections";
import { settings } from "@archant/data/schema/settings";

import { server } from "../../vitest.setup.ts";
import * as registry from "../connectors/registry.ts";
import { validateEnv } from "../env.ts";
import { createLogger } from "../lib/logger.ts";
import {
	TEST_APPLICATION_ID,
	TEST_ENCRYPTION_KEY_BASE64,
	TEST_PKCS8_BASE64,
	TEST_PRIVATE_KEY,
	TEST_PROVIDER_URL,
} from "../testing/bank.ts";
import {
	FIXTURE_AUTH_URL,
	FIXTURE_CARD_UID,
	FIXTURE_CHECKING_UID,
	FIXTURE_CONSENT_END,
	FIXTURE_IBAN_HEAD,
	FIXTURE_SESSION_ID,
	fixtures,
	mockProvider,
} from "../testing/enable-banking.ts";
import { loggedFigures } from "../testing/logs.ts";
import { createTempDatabase } from "../testing/temp-database.ts";
import {
	bankDepsFromEnv,
	clearEndedPsuAddresses,
	completeConnection,
	disconnectConnection,
	linkBankAccounts,
	listBankAccounts,
	listConnections,
	listInstitutions,
	removeBankCredentials,
	renewConnection,
	startConnection,
	unlinkAccount,
} from "./bank-connections.ts";
import {
	APPLICATION_ID_SETTING,
	COUNTRY_SETTING,
	PRIVATE_KEY_SETTING,
	bankSetup,
	saveBankCredentials,
} from "./bank-credentials.ts";
import { decrypt, encrypt } from "./crypto.ts";
import { createAccount } from "./ledger/accounts.ts";
import { balanceOn } from "./ledger/balances.ts";
import { ingest } from "./ledger/ingest.ts";
import { syncConnection } from "./sync.ts";

// A spy that builds the real connector, so one test can make a single call
// throw something no provider answer produces.
vi.mock("../connectors/registry.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof registry>();

	return { ...actual, createBankConnector: vi.fn(actual.createBankConnector) };
});

const NOW = Date.parse("2026-09-24T10:00:00Z");
const DAY = 86_400_000;
const MINUTE = 60_000;

const BASE_ENV = {
	DATABASE_URL: "file:x.db",
	BETTER_AUTH_SECRET: "0123456789abcdef0123456789abcdef",
	BETTER_AUTH_URL: "http://localhost:5173",
};

const FULL_ENV = {
	...BASE_ENV,
	ENABLE_BANKING_APPLICATION_ID: TEST_APPLICATION_ID,
	ENABLE_BANKING_PRIVATE_KEY: TEST_PKCS8_BASE64,
	ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_BASE64,
};

let temp: TempDatabase;
let logLines: string[];

function deps(): BankConnectionDeps {
	logLines = [];

	return {
		db: temp.db,
		timeZone: "Europe/Paris",
		logger: createLogger("info", { write: (line: string) => logLines.push(line) }),
		...bankDepsFromEnv(validateEnv(FULL_ENV)),
	};
}

/** As a server whose pinned pair lists `country`'s banks. */
function depsIn(country: string): BankConnectionDeps {
	return {
		...deps(),
		...bankDepsFromEnv(validateEnv({ ...FULL_ENV, ENABLE_BANKING_COUNTRY: country })),
	};
}

/** As a server without `ENABLE_BANKING_*`, on the credentials saved from the interface. */
function interfaceDeps(): BankConnectionDeps {
	return { ...deps(), bankCredentials: null };
}

/** The three rows « Réglages › Banques » saves. */
async function storeCredentials(country = "BE") {
	await temp.db.insert(settings).values([
		{ key: APPLICATION_ID_SETTING, value: TEST_APPLICATION_ID, updatedAt: 1 },
		{
			key: PRIVATE_KEY_SETTING,
			value: encrypt(
				Buffer.from(TEST_ENCRYPTION_KEY_BASE64, "base64"),
				TEST_PRIVATE_KEY.export({ type: "pkcs8", format: "pem" }).toString(),
			),
			updatedAt: 1,
		},
		{ key: COUNTRY_SETTING, value: country, updatedAt: 1 },
	]);
}

/** As a server started without `ENCRYPTION_KEY`. */
function depsWithoutKey(): BankConnectionDeps {
	return { ...deps(), ...bankDepsFromEnv(validateEnv({ ...FULL_ENV, ENCRYPTION_KEY: "" })) };
}

beforeAll(async () => {
	temp = await createTempDatabase();
});

afterAll(async () => {
	vi.useRealTimers();
	await temp.dispose();
});

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(NOW);
	// Accounts keep their history, which the ledger alone deletes: earlier
	// tests' ones are set aside rather than removed.
	await temp.db.update(accounts).set({ bankAccountId: null, active: false });
	await temp.db.delete(bankConnections);
});

const rows = () => temp.db.select().from(bankConnections);

/** The `state` the API sent to the provider on its latest `/auth`. */
function sentState(requests: ReturnType<typeof mockProvider>): string {
	const auth = requests.findLast((request) => request.path === "/auth");
	const body = auth?.body;

	if (typeof body !== "object" || body === null || !("state" in body)) {
		throw new Error("No /auth request was sent.");
	}

	return String(body.state);
}

describe("bankDepsFromEnv", () => {
	it("carries the pair, the key and the provider, and redirects to the return page", () => {
		const bank = bankDepsFromEnv(validateEnv(FULL_ENV));

		expect(bank.bankCredentials?.applicationId).toBe(TEST_APPLICATION_ID);
		expect(bank.bankCredentials?.privateKey.asymmetricKeyType).toBe("rsa");
		expect(bank.bankCredentials?.country).toBe("FR");
		expect(bank.encryptionKey).toHaveLength(32);
		expect(bank.bankApiUrl).toBe(TEST_PROVIDER_URL);
		expect(bank.bankConsentDays).toBe(180);
		expect(bank.redirectUrl).toBe("http://localhost:5173/settings/banks/callback");
	});

	it("carries ENABLE_BANKING_CONSENT_DAYS", () => {
		expect(
			bankDepsFromEnv(validateEnv({ ...FULL_ENV, ENABLE_BANKING_CONSENT_DAYS: "90" }))
				.bankConsentDays,
		).toBe(90);
	});

	it("carries ENABLE_BANKING_COUNTRY with the pair", () => {
		expect(depsIn("BE").bankCredentials?.country).toBe("BE");
	});

	it("carries no pair and no key without the variables", () => {
		const bank = bankDepsFromEnv(validateEnv(BASE_ENV));

		expect(bank.bankCredentials).toBeNull();
		expect(bank.encryptionKey).toBeNull();
	});
});

describe("when unavailable", () => {
	it("refuses every operation that reaches the provider with BANK_CONNECTOR_UNAVAILABLE", async () => {
		const unavailable = depsWithoutKey();
		const refused = { code: "BANK_CONNECTOR_UNAVAILABLE", status: 503 };

		await expect(listInstitutions(unavailable)).rejects.toMatchObject(refused);
		await expect(
			startConnection(unavailable, { institution: "Banque Test" }),
		).rejects.toMatchObject(refused);
		await expect(completeConnection(unavailable, { code: "c", state: "s" })).rejects.toMatchObject(
			refused,
		);
		await expect(renewConnection(unavailable, "c1")).rejects.toMatchObject(refused);
		await expect(syncConnection(unavailable, "c1")).rejects.toMatchObject(refused);
		await expect(
			linkBankAccounts(unavailable, "c1", {
				links: [{ bankAccountId: "b1", action: "link", accountId: "a1" }],
			}),
		).rejects.toMatchObject(refused);
	});
});

describe("listInstitutions", () => {
	it("lists a country's banks by name, without their consent length", async () => {
		mockProvider();

		await expect(listInstitutions(deps())).resolves.toEqual([
			{
				name: "Banque Test",
				country: "FR",
				logo: "https://enablebanking.com/brands/FR/Banque%20Test/",
				bic: "BTSTFRPP",
			},
			{ name: "Caisse Sans Limite", country: "FR", logo: null, bic: null },
			{ name: "Crédit Exemple", country: "FR", logo: null, bic: null },
		]);
	});

	it("lists the banks of the country set with the pinned pair", async () => {
		const requests = mockProvider();

		await listInstitutions(depsIn("BE"));

		expect(requests.map(({ path, search }) => path + search)).toEqual(["/aspsps?country=BE"]);
	});

	it("lists the banks of the country saved with the credentials", async () => {
		await storeCredentials("DE");

		try {
			const requests = mockProvider();

			await listInstitutions(interfaceDeps());

			expect(requests.map(({ path, search }) => path + search)).toEqual(["/aspsps?country=DE"]);
		} finally {
			await temp.db.delete(settings);
		}
	});

	it("logs a provider failure with its status and code only", async () => {
		mockProvider({ aspsps: () => HttpResponse.json(fixtures.unauthorized, { status: 401 }) });
		const service = deps();

		await expect(listInstitutions(service)).rejects.toMatchObject({
			code: "BANK_PROVIDER_ERROR",
		});
		expect(logLines.join("")).toContain('"providerCode":"UNAUTHORIZED"');
		expect(logLines.join("")).not.toContain("Invalid token");
	});
});

describe("startConnection", () => {
	it("asks for 180 days of a 180-day bank and stores a pending row keyed by the state", async () => {
		const requests = mockProvider();

		await expect(startConnection(deps(), { institution: "Banque Test" })).resolves.toEqual({
			url: FIXTURE_AUTH_URL,
		});

		const auth = requests.find((request) => request.path === "/auth");
		expect(auth?.body).toMatchObject({
			access: { valid_until: new Date(NOW + 180 * DAY - MINUTE).toISOString() },
			aspsp: { name: "Banque Test", country: "FR" },
			redirect_url: "http://localhost:5173/settings/banks/callback",
		});
		await expect(rows()).resolves.toEqual([
			expect.objectContaining({
				connector: "enable-banking",
				institutionName: "Banque Test",
				country: "FR",
				status: "pending",
				authorizationState: sentState(requests),
				sessionId: null,
				consentExpiresAt: null,
				createdAt: NOW,
			}),
		]);
	});

	it("reads the bank again in the country saved with the credentials", async () => {
		const requests = mockProvider();

		await startConnection(depsIn("BE"), { institution: "Banque Test" });

		expect(requests.map(({ path, search }) => path + search)).toEqual([
			"/aspsps?country=BE",
			"/auth",
		]);
	});

	it("asks for no more than ENABLE_BANKING_CONSENT_DAYS", async () => {
		const requests = mockProvider();

		await startConnection(
			{
				...deps(),
				...bankDepsFromEnv(validateEnv({ ...FULL_ENV, ENABLE_BANKING_CONSENT_DAYS: "90" })),
			},
			{ institution: "Banque Test" },
		);

		expect(requests.find((request) => request.path === "/auth")?.body).toMatchObject({
			access: { valid_until: new Date(NOW + 90 * DAY - MINUTE).toISOString() },
		});
	});

	it("asks for 30 days of a 30-day bank", async () => {
		const requests = mockProvider();

		await startConnection(deps(), { institution: "Crédit Exemple" });

		expect(requests.find((request) => request.path === "/auth")?.body).toMatchObject({
			access: { valid_until: new Date(NOW + 30 * DAY - MINUTE).toISOString() },
		});
	});

	it("refuses a bank the provider does not list, and writes nothing", async () => {
		const requests = mockProvider();

		await expect(startConnection(deps(), { institution: "Banque Inconnue" })).rejects.toMatchObject(
			{
				code: "VALIDATION_ERROR",
				fields: [{ path: "institution", code: "invalid_value" }],
			},
		);
		expect(requests.map((request) => request.path)).toEqual(["/aspsps"]);
		await expect(rows()).resolves.toEqual([]);
	});

	it("removes the pending row and names the URL when the redirect is not registered", async () => {
		mockProvider({ auth: () => HttpResponse.json(fixtures.redirectNotAllowed, { status: 400 }) });
		const service = deps();

		await expect(startConnection(service, { institution: "Banque Test" })).rejects.toMatchObject({
			code: "BANK_REDIRECT_NOT_ALLOWED",
			status: 502,
			params: { url: "http://localhost:5173/settings/banks/callback" },
		});
		await expect(rows()).resolves.toEqual([]);
		expect(logLines.join("")).toContain('"providerCode":"REDIRECT_URI_NOT_ALLOWED"');
		expect(logLines.join("")).toContain('"status":400');
		expect(logLines.join("")).toContain('"connectionId":"');
	});

	it("writes nothing when the bank list cannot be read", async () => {
		mockProvider({ aspsps: () => new HttpResponse(null, { status: 503 }) });

		await expect(startConnection(deps(), { institution: "Banque Test" })).rejects.toMatchObject({
			code: "BANK_PROVIDER_ERROR",
		});
		await expect(rows()).resolves.toEqual([]);
	});

	it("deletes pending attempts older than 30 minutes, and keeps recent ones", async () => {
		mockProvider();
		await startConnection(deps(), { institution: "Banque Test" });
		vi.setSystemTime(NOW + 20 * MINUTE);
		await startConnection(deps(), { institution: "Banque Test" });
		vi.setSystemTime(NOW + 31 * MINUTE);

		await startConnection(deps(), { institution: "Banque Test" });

		const kept = await rows();
		expect(kept.map((row) => row.createdAt).toSorted((left, right) => left - right)).toEqual([
			NOW + 20 * MINUTE,
			NOW + 31 * MINUTE,
		]);
	});
});

describe("the PSU address and headers", () => {
	it("stores the bank's required PSU headers and the browser's address at a new start", async () => {
		const requests = mockProvider();

		await startConnection(deps(), { institution: "Banque Test" }, "203.0.113.7");
		await startConnection(deps(), { institution: "Crédit Exemple" }, null);

		const stored = await temp.db
			.select({
				name: bankConnections.institutionName,
				headers: bankConnections.requiredPsuHeaders,
				address: bankConnections.psuIpAddress,
			})
			.from(bankConnections)
			.orderBy(bankConnections.institutionName);
		expect(stored).toEqual([
			{ name: "Banque Test", headers: ["psu-ip-address"], address: "203.0.113.7" },
			{ name: "Crédit Exemple", headers: [], address: null },
		]);
		expect(requests.every(({ psuIpAddress }) => psuIpAddress === null)).toBe(true);
		expect(logLines.join("")).not.toContain("203.0.113.7");
	});

	it("refreshes the address at the callback's claim, and keeps it when none is believable", async () => {
		const requests = mockProvider();
		await startConnection(deps(), { institution: "Banque Test" }, "203.0.113.7");

		const connection = await completeConnection(
			deps(),
			{ code: "the-code", state: sentState(requests) },
			"2001:0db8:0000:0000:0000:0000:0000:0001",
		);

		const [row] = await rows();
		expect(row?.psuIpAddress).toBe("2001:0db8:0000:0000:0000:0000:0000:0001");
		expect(JSON.stringify(connection)).not.toContain("2001:0db8");
		expect(logLines.join("")).not.toContain("2001:0db8");

		vi.setSystemTime(NOW + DAY);
		const renewal = mockProvider();
		await renewConnection(deps(), connection.id);
		await completeConnection(deps(), { code: "new-code", state: sentState(renewal) }, null);

		await expect(rows()).resolves.toEqual([
			expect.objectContaining({ psuIpAddress: "2001:0db8:0000:0000:0000:0000:0000:0001" }),
		]);
	});

	it("takes the bank's headers again at a renewal's start, and no address, as Sure's reauthorize", async () => {
		const connection = await connected();
		await temp.db
			.update(bankConnections)
			.set({ requiredPsuHeaders: [], psuIpAddress: "203.0.113.7" })
			.where(eq(bankConnections.id, connection.id));

		await renew(connection.id);

		await expect(rows()).resolves.toEqual([
			expect.objectContaining({
				requiredPsuHeaders: ["psu-ip-address"],
				psuIpAddress: "203.0.113.7",
			}),
		]);
	});

	it("clears the address once the consent has ended and on a pending attempt past its 30 minutes", async () => {
		const insert = (id: string, fields: Partial<typeof bankConnections.$inferInsert>) =>
			temp.db.insert(bankConnections).values({
				id,
				connector: "enable-banking",
				institutionName: "Banque Test",
				country: "FR",
				status: "active",
				psuIpAddress: "203.0.113.7",
				createdAt: NOW,
				updatedAt: NOW,
				...fields,
			});
		await insert("ended", { consentExpiresAt: NOW });
		await insert("running", { consentExpiresAt: NOW + DAY });
		await insert("stale", { status: "pending", updatedAt: NOW - 31 * MINUTE });
		await insert("waiting", { status: "pending", updatedAt: NOW - 29 * MINUTE });

		await expect(clearEndedPsuAddresses(deps(), NOW)).resolves.toBe(2);

		const stored = await temp.db
			.select({ id: bankConnections.id, address: bankConnections.psuIpAddress })
			.from(bankConnections)
			.orderBy(bankConnections.id);
		expect(stored).toEqual([
			{ id: "ended", address: null },
			{ id: "running", address: "203.0.113.7" },
			{ id: "stale", address: null },
			{ id: "waiting", address: "203.0.113.7" },
		]);
	});
});

async function started() {
	const requests = mockProvider();
	await startConnection(deps(), { institution: "Banque Test" });

	return sentState(requests);
}

describe("completeConnection", () => {
	it("stores an active connection with its session encrypted and its consent end", async () => {
		const state = await started();
		const service = deps();

		const connection = await completeConnection(service, { code: "the-code", state });

		expect(connection).toMatchObject({
			connector: "enable-banking",
			institutionName: "Banque Test",
			country: "FR",
			status: "active",
			consentExpiresAt: FIXTURE_CONSENT_END,
			createdAt: NOW,
		});
		const [row] = await rows();
		expect(row?.status).toBe("active");
		expect(row?.authorizationState).toBeNull();
		expect(row?.authorizationStartedAt).toBe(NOW);
		expect(row?.sessionId).toMatch(/^v1:/u);
		expect(row?.sessionId).not.toContain(FIXTURE_SESSION_ID);
		expect(decrypt(Buffer.from(TEST_ENCRYPTION_KEY_BASE64, "base64"), row?.sessionId ?? "")).toBe(
			FIXTURE_SESSION_ID,
		);
		expect(logLines.join("")).toContain(`"connectionId":"${connection.id}"`);
		expect(logLines.join("")).not.toContain(FIXTURE_SESSION_ID);
	});

	it("refuses an unknown state and writes nothing", async () => {
		await started();
		const before = await rows();

		await expect(
			completeConnection(deps(), { code: "the-code", state: crypto.randomUUID() }),
		).rejects.toMatchObject({ code: "BANK_AUTHORIZATION_INVALID", status: 400 });
		await expect(rows()).resolves.toEqual(before);
	});

	it("refuses a replayed state, leaving the first connection as it was", async () => {
		const state = await started();
		await completeConnection(deps(), { code: "the-code", state });
		const before = await rows();

		await expect(completeConnection(deps(), { code: "the-code", state })).rejects.toMatchObject({
			code: "BANK_AUTHORIZATION_INVALID",
		});
		await expect(rows()).resolves.toEqual(before);
	});

	it("refuses a state 31 minutes old and writes nothing", async () => {
		const state = await started();
		const before = await rows();
		vi.setSystemTime(NOW + 31 * MINUTE);

		await expect(completeConnection(deps(), { code: "the-code", state })).rejects.toMatchObject({
			code: "BANK_AUTHORIZATION_INVALID",
		});
		await expect(rows()).resolves.toEqual(before);
	});

	it("keeps a row claimed at minute 29 while a start at minute 31 cleans up", async () => {
		const state = await started();
		vi.setSystemTime(NOW + 29 * MINUTE);
		// Another tab starts a connection while the provider opens the session.
		server.use(
			http.post(`${TEST_PROVIDER_URL}/sessions`, async () => {
				vi.setSystemTime(NOW + 31 * MINUTE);
				await startConnection(deps(), { institution: "Crédit Exemple" });

				return HttpResponse.json(fixtures.session);
			}),
		);

		await expect(completeConnection(deps(), { code: "the-code", state })).resolves.toMatchObject({
			institutionName: "Banque Test",
			status: "active",
		});
		await expect(rows()).resolves.toEqual(
			expect.arrayContaining([
				expect.objectContaining({ institutionName: "Banque Test", status: "active" }),
			]),
		);
	});

	it("accepts a state 29 minutes old", async () => {
		const state = await started();
		vi.setSystemTime(NOW + 29 * MINUTE);

		await expect(completeConnection(deps(), { code: "the-code", state })).resolves.toMatchObject({
			status: "active",
		});
	});

	it("stores nothing from a session without an id, and logs none of it", async () => {
		const state = await started();
		mockProvider({
			sessions: () =>
				HttpResponse.json({
					accounts: [{ account_id: { iban: "FR7612345" } }],
					access: { valid_until: "2026-12-20T10:00:00Z" },
				}),
		});
		const service = deps();

		await expect(completeConnection(service, { code: "the-code", state })).rejects.toMatchObject({
			code: "BANK_PROVIDER_ERROR",
			status: 502,
		});
		await expect(rows()).resolves.toEqual([]);
		expect(logLines.join("")).toContain('"status":200');
		expect(logLines.join("")).not.toContain("FR7612345");
	});
});

describe("listConnections", () => {
	it("lists active connections without any secret, pending ones left out", async () => {
		const requests = mockProvider();
		await startConnection(deps(), { institution: "Banque Test" });
		const state = sentState(requests);
		await completeConnection(deps(), { code: "the-code", state });
		await startConnection(deps(), { institution: "Crédit Exemple" });

		const list = await listConnections(deps());

		expect(list).toHaveLength(1);
		expect(list).toMatchObject([
			{
				connector: "enable-banking",
				institutionName: "Banque Test",
				country: "FR",
				status: "active",
				consentExpiresAt: FIXTURE_CONSENT_END,
				alert: null,
				createdAt: NOW,
			},
		]);
		expect(JSON.stringify(list)).not.toMatch(/v1:|sessionId|authorizationState/u);
	});

	it("gives each connection the banner it shows", async () => {
		const insert = (id: string, fields: Partial<typeof bankConnections.$inferInsert>) =>
			temp.db.insert(bankConnections).values({
				id,
				connector: "enable-banking",
				institutionName: id,
				country: "FR",
				status: "active",
				createdAt: NOW - Number(id.slice(1)),
				updatedAt: NOW,
				...fields,
			});
		await insert("c5", { consentExpiresAt: NOW + 10 * DAY, lastSyncedAt: NOW });
		await insert("c4", { consentExpiresAt: NOW + 15 * DAY, lastSyncedAt: NOW });
		await insert("c3", { consentExpiresAt: NOW - DAY, lastSyncedAt: NOW - 5 * DAY });
		await insert("c2", { consentExpiresAt: NOW + 60 * DAY, lastSyncedAt: NOW - 49 * 60 * MINUTE });
		await insert("c1", {
			consentExpiresAt: NOW + 87 * DAY,
			lastSyncedAt: null,
			createdAt: NOW - 3 * DAY,
		});

		const list = await listConnections(deps());

		expect(list.map(({ id, alert }) => ({ id, alert }))).toEqual([
			{ id: "c1", alert: null },
			{ id: "c5", alert: "consent_expiring" },
			{ id: "c4", alert: null },
			{ id: "c3", alert: "consent_expired" },
			{ id: "c2", alert: "sync_stale" },
		]);
	});

	it("says a connection syncs while its lease is held, and not once the lease has expired", async () => {
		const insert = (id: string, syncStartedAt: number) =>
			temp.db.insert(bankConnections).values({
				id,
				connector: "enable-banking",
				institutionName: id,
				country: "FR",
				status: "active",
				syncStartedAt,
				createdAt: NOW,
				updatedAt: NOW,
			});
		await insert("held", NOW - 2 * MINUTE);
		await insert("expired", NOW - 11 * MINUTE);

		const list = await listConnections(deps());

		expect(Object.fromEntries(list.map(({ id, syncing }) => [id, syncing]))).toEqual({
			held: true,
			expired: false,
		});
	});
});

/** A connection through the whole flow, with the session fixture's two accounts. */
async function connected(sessions?: () => Response) {
	const requests = mockProvider(sessions === undefined ? {} : { sessions });
	await startConnection(deps(), { institution: "Banque Test" });

	return completeConnection(deps(), { code: "the-code", state: sentState(requests) });
}

describe("completeConnection and the session's accounts", () => {
	it("keeps each shared account with its last four IBAN characters only", async () => {
		const connection = await connected();

		const stored = await temp.db
			.select()
			.from(bankAccounts)
			.where(eq(bankAccounts.bankConnectionId, connection.id))
			.orderBy(bankAccounts.name);
		expect(stored).toEqual([
			expect.objectContaining({
				identificationHash: "anonymised-hash-card",
				providerUid: FIXTURE_CARD_UID,
				name: "Carte Visa Premier",
				ibanLast4: null,
				currency: "EUR",
				cashAccountType: "CARD",
				creditLimit: 300000,
				treatBalanceAsAvailableCredit: false,
			}),
			expect.objectContaining({
				identificationHash: "anonymised-hash-checking",
				providerUid: FIXTURE_CHECKING_UID,
				name: "Compte courant",
				ibanLast4: "0185",
				currency: "EUR",
				cashAccountType: "CACC",
				creditLimit: null,
			}),
		]);
		expect(JSON.stringify(stored)).not.toContain(FIXTURE_IBAN_HEAD);
		expect(logLines.join("")).toContain('"accounts":2');
		expect(logLines.join("")).not.toContain(FIXTURE_CHECKING_UID);
	});

	it("keeps a card's limit only in its account's currency, and only when positive", async () => {
		const fixture = z
			.object({ accounts: z.array(z.record(z.string(), z.unknown())) })
			.loose()
			.parse(fixtures.session);
		const [checking, card] = fixture.accounts;
		const connection = await connected(() =>
			HttpResponse.json({
				...fixture,
				accounts: [
					{ ...checking, credit_limit: { currency: "USD", amount: "1000.00" } },
					{ ...card, credit_limit: { currency: "EUR", amount: "0" } },
				],
			}),
		);

		await expect(
			temp.db
				.select({ hash: bankAccounts.identificationHash, creditLimit: bankAccounts.creditLimit })
				.from(bankAccounts)
				.where(eq(bankAccounts.bankConnectionId, connection.id))
				.orderBy(bankAccounts.identificationHash),
		).resolves.toEqual([
			// Stored as the bank gave it: a limit of zero counts as none when read.
			{ hash: "anonymised-hash-card", creditLimit: 0 },
			{ hash: "anonymised-hash-checking", creditLimit: null },
		]);
	});

	it("keeps one row per identification hash, the last one listed", async () => {
		const [first] = z
			.array(z.unknown())
			.parse(z.object({ accounts: z.unknown() }).parse(fixtures.session).accounts);
		const connection = await connected(() =>
			HttpResponse.json({
				...z.object({}).passthrough().parse(fixtures.session),
				accounts: [
					first,
					{ ...z.object({}).passthrough().parse(first), uid: "u-2", product: "Renommé" },
				],
			}),
		);

		await expect(
			temp.db
				.select({ uid: bankAccounts.providerUid, name: bankAccounts.name })
				.from(bankAccounts)
				.where(eq(bankAccounts.bankConnectionId, connection.id)),
		).resolves.toEqual([{ uid: "u-2", name: "Renommé" }]);
	});

	it("opens a connection that shares no account", async () => {
		const connection = await connected(() =>
			HttpResponse.json({
				session_id: "s",
				accounts: [],
				access: { valid_until: "2026-12-20T10:00:00Z" },
			}),
		);

		await expect(listBankAccounts(deps(), connection.id)).resolves.toEqual([]);
	});

	it("stores in EUR every account of a session that gives XXX, and says how many", async () => {
		const connection = await connected(() => HttpResponse.json(fixtures.sessionNoCurrency));

		await expect(
			temp.db
				.select({ name: bankAccounts.name, currency: bankAccounts.currency })
				.from(bankAccounts)
				.where(eq(bankAccounts.bankConnectionId, connection.id))
				.orderBy(bankAccounts.name),
		).resolves.toEqual([
			{ name: "BoursoBank Compte", currency: "EUR" },
			{ name: "Livret Bourso+", currency: "EUR" },
		]);
		const warning = logLines.find((line) => line.includes("without a usable currency"));
		expect(JSON.parse(warning ?? "{}")).toMatchObject({
			level: 40,
			connectionId: connection.id,
			accounts: 2,
		});
		expectNoAccountInLogs();
	});

	it("stores in EUR an account whose currency is missing, null, a number or unknown", async () => {
		const connection = await connected(() =>
			HttpResponse.json({
				session_id: "s",
				access: { valid_until: "2026-12-20T10:00:00Z" },
				accounts: [
					{ uid: "u1", identification_hash: "h1", name: "Absente" },
					{ uid: "u2", identification_hash: "h2", name: "Nulle", currency: null },
					{ uid: "u3", identification_hash: "h3", name: "Nombre", currency: 42 },
					{ uid: "u4", identification_hash: "h4", name: "Inconnue", currency: "ZZZ" },
					{ uid: "u5", identification_hash: "h5", name: "Lisible", currency: "USD" },
				],
			}),
		);

		await expect(
			temp.db
				.select({ hash: bankAccounts.identificationHash, currency: bankAccounts.currency })
				.from(bankAccounts)
				.where(eq(bankAccounts.bankConnectionId, connection.id))
				.orderBy(bankAccounts.identificationHash),
		).resolves.toEqual([
			{ hash: "h1", currency: "EUR" },
			{ hash: "h2", currency: "EUR" },
			{ hash: "h3", currency: "EUR" },
			{ hash: "h4", currency: "EUR" },
			{ hash: "h5", currency: "USD" },
		]);
		const warning = logLines.find((line) => line.includes("without a usable currency"));
		expect(JSON.parse(warning ?? "{}")).toMatchObject({
			level: 40,
			connectionId: connection.id,
			accounts: 4,
		});
	});

	it("keeps the readable accounts and logs the count and fields of the dropped ones", async () => {
		const connection = await connected(() =>
			HttpResponse.json({
				session_id: "s",
				access: { valid_until: "2026-12-20T10:00:00Z" },
				accounts: [
					{
						currency: "EUR",
						name: "Compte sans uid",
						account_id: { iban: `${FIXTURE_IBAN_HEAD}0185` },
					},
					{ uid: "u1", identification_hash: "h1", name: "Compte lisible", currency: "EUR" },
				],
			}),
		);

		await expect(
			temp.db
				.select({ name: bankAccounts.name })
				.from(bankAccounts)
				.where(eq(bankAccounts.bankConnectionId, connection.id)),
		).resolves.toEqual([{ name: "Compte lisible" }]);
		const warning = logLines.find((line) => line.includes("unreadable"));
		expect(JSON.parse(warning ?? "{}")).toMatchObject({
			level: 40,
			connectionId: connection.id,
			dropped: 1,
			fields: ["uid"],
		});
		expect(logLines.join("")).not.toContain("without a usable currency");
		expect(logLines.join("")).not.toContain("Compte sans uid");
		expect(logLines.join("")).not.toContain("Compte lisible");
		expect(logLines.join("")).not.toContain(FIXTURE_IBAN_HEAD);
		expect(logLines.join("")).not.toContain("ibanLast4");
	});

	it("opens a connection whose accounts are all unreadable, with none", async () => {
		const connection = await connected(() =>
			HttpResponse.json({
				session_id: "s",
				access: { valid_until: "2026-12-20T10:00:00Z" },
				accounts: [{ currency: "EUR" }, { currency: "EUR", name: "Autre" }],
			}),
		);

		expect(connection.status).toBe("active");
		const warning = logLines.find((line) => line.includes("unreadable"));
		expect(JSON.parse(warning ?? "{}")).toMatchObject({
			level: 40,
			connectionId: connection.id,
			dropped: 2,
			fields: ["uid"],
		});
		await expect(listBankAccounts(deps(), connection.id)).resolves.toEqual([]);
	});

	it("never takes a currency from another connection's row of the same hash", async () => {
		const fixture = z
			.object({ accounts: z.array(z.record(z.string(), z.unknown())) })
			.loose()
			.parse(fixtures.session);
		const [checking] = fixture.accounts;
		await connected(() =>
			HttpResponse.json({ ...fixture, accounts: [{ ...checking, currency: "USD" }] }),
		);

		const second = await connected(() =>
			HttpResponse.json({ ...fixture, accounts: [{ ...checking, currency: "XXX" }] }),
		);

		await expect(
			temp.db
				.select({ currency: bankAccounts.currency })
				.from(bankAccounts)
				.where(eq(bankAccounts.bankConnectionId, second.id)),
		).resolves.toEqual([{ currency: "EUR" }]);
	});

	it("logs nothing more for a session whose accounts are all readable", async () => {
		await connected();

		expect(logLines.join("")).not.toContain("without a usable currency");
		expect(logLines.join("")).not.toContain("unreadable");
	});
});

/** The IBAN, the names and the uids of the XXX session: no log line may carry any of them. */
function expectNoAccountInLogs() {
	const logs = logLines.join("");

	for (const fragment of [
		"b1c2d3e4-f5a6-4b7c-8d9e-0f1a2b3c4d5e",
		"c2d3e4f5-a6b7-4c8d-9e0f-1a2b3c4d5e6f",
		"anonymised-hash-boursorama",
		"BoursoBank Compte",
		"Livret Bourso+",
		"Jean Exemple",
		"FR764061880265000401",
		"ibanLast4",
	]) {
		expect(logs).not.toContain(fragment);
	}
}

const eur: NewAccountInput = {
	name: "Compte joint",
	type: "depository",
	subtype: "checking",
	currency: "EUR",
	openingBalance: toMinorUnits(123456),
	openingDate: "2026-09-01",
};

const openAccount = (overrides: Partial<NewAccountInput> = {}) =>
	createAccount(
		{ db: temp.db, timeZone: "Europe/Paris" },
		{ ...eur, ...overrides },
		{ origin: "user" },
	);

async function bankAccountsOf(connectionId: string) {
	const list = await listBankAccounts(deps(), connectionId);
	const checking = list.find((row) => row.name === "Compte courant");
	const card = list.find((row) => row.name === "Carte Visa Premier");

	if (checking === undefined || card === undefined) {
		throw new Error("The fixture's accounts are missing.");
	}

	return { list, checking, card };
}

// Read through SQL: only the ledger imports the entries table (AD-2).
async function valuations(accountId: string) {
	return temp.db.all<{ kind: string; date: string; amount: number }>(
		sql`select valuation_kind as kind, date, amount from entries where account_id = ${accountId} and kind = 'valuation' order by date`,
	);
}

async function entriesOf(accountId: string) {
	return temp.db.all<Record<string, unknown>>(
		sql`select * from entries where account_id = ${accountId} order by id`,
	);
}

const allEntries = () =>
	temp.db.all<Record<string, unknown>>(sql`select * from entries order by id`);

/** Answers each uid's balances from `byUid`, the fixture otherwise. */
function balancesBy(byUid: Record<string, unknown>) {
	return (url: URL) => {
		const uid = url.pathname.split("/")[2] ?? "";

		return HttpResponse.json(byUid[uid] ?? fixtures.balances);
	};
}

const itbd = (amount: string) => ({
	balances: [{ balance_amount: { amount, currency: "EUR" }, balance_type: "ITBD" }],
});

describe("listBankAccounts", () => {
	it("offers each bank account its suggestion and the compatible accounts, by name", async () => {
		const connection = await connected();
		const joint = await openAccount({ name: "Compte joint" });
		const other = await openAccount({ name: "Autre compte" });
		const savings = await openAccount({ name: "Livret", subtype: "savings" });
		await openAccount({ name: "Compte USD", currency: "USD" });
		await openAccount({ name: "PEA", type: "investment", subtype: "pea" });
		const inactive = await openAccount({ name: "Ancien compte" });
		await temp.db.update(accounts).set({ active: false }).where(eq(accounts.id, inactive.id));
		const visa = await openAccount({ name: "Visa", type: "credit_card", subtype: null });

		const { checking, card } = await bankAccountsOf(connection.id);

		expect(checking).toMatchObject({
			name: "Compte courant",
			ibanLast4: "0185",
			currency: "EUR",
			suggestion: { type: "depository", subtype: "checking" },
			account: null,
			candidates: [
				{ id: other.id, name: "Autre compte", type: "depository", subtype: "checking" },
				{ id: joint.id, name: "Compte joint", type: "depository", subtype: "checking" },
				{ id: savings.id, name: "Livret", type: "depository", subtype: "savings" },
			],
		});
		expect(card).toMatchObject({
			ibanLast4: null,
			suggestion: { type: "credit_card", subtype: null },
			candidates: [{ id: visa.id, name: "Visa" }],
		});
		expect(JSON.stringify(checking)).not.toContain(FIXTURE_CHECKING_UID);
		expect(JSON.stringify(checking)).not.toContain("anonymised-hash");
	});

	it("suggests skipping a bank account of an unknown type", async () => {
		const connection = await connected(() =>
			HttpResponse.json({
				session_id: "s",
				accounts: [
					{
						uid: "u1",
						identification_hash: "h1",
						name: "Divers",
						currency: "EUR",
						cash_account_type: "OTHR",
					},
				],
				access: { valid_until: "2026-12-20T10:00:00Z" },
			}),
		);

		await expect(listBankAccounts(deps(), connection.id)).resolves.toMatchObject([
			{ name: "Divers", suggestion: null },
		]);
	});

	it("answers NOT_FOUND for an unknown or pending connection", async () => {
		mockProvider();
		await startConnection(deps(), { institution: "Banque Test" });
		const [pending] = await rows();

		await expect(listBankAccounts(deps(), crypto.randomUUID())).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(listBankAccounts(deps(), pending?.id ?? "")).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});
});

async function refusedLink(input: Parameters<typeof linkBankAccounts>[2], connectionId: string) {
	const accountsBefore = await temp.db.select().from(accounts);
	const entriesBefore = await allEntries();
	const requests = mockProvider();

	const error: unknown = await linkBankAccounts(deps(), connectionId, input).catch(
		(reason: unknown) => reason,
	);

	await expect(temp.db.select().from(accounts)).resolves.toEqual(accountsBefore);
	await expect(allEntries()).resolves.toEqual(entriesBefore);
	expect(requests).toEqual([]);

	return error;
}

describe("linkBankAccounts", () => {
	const today = "2026-09-24";

	it("reads the balance with the stored address for an IP-only bank, as a sync does", async () => {
		const connection = await connected();
		await temp.db
			.update(bankConnections)
			.set({ requiredPsuHeaders: ["psu-ip-address"], psuIpAddress: "81.2.69.142" })
			.where(eq(bankConnections.id, connection.id));
		const { checking } = await bankAccountsOf(connection.id);
		const requests = mockProvider();

		await linkBankAccounts(deps(), connection.id, {
			links: [
				{ bankAccountId: checking.id, action: "create", type: "depository", subtype: "checking" },
			],
		});

		const balances = requests.filter(({ path }) => path.endsWith("/balances"));
		expect(balances).toHaveLength(1);
		expect(balances[0]?.psuIpAddress).toBe("81.2.69.142");
		expect(logLines.join("")).not.toContain("81.2.69.142");
	});

	it("creates a checking account at the bank balance, opened two years back", async () => {
		const connection = await connected();
		const { checking } = await bankAccountsOf(connection.id);
		const requests = mockProvider();

		const list = await linkBankAccounts(deps(), connection.id, {
			links: [
				{ bankAccountId: checking.id, action: "create", type: "depository", subtype: "checking" },
			],
		});

		const row = list.find((item) => item.id === checking.id);
		expect(row?.account?.name).toBe("Compte courant");
		expect(row?.candidates).toEqual([]);
		const accountId = row?.account?.id ?? "";
		const created = await temp.db.select().from(accounts).where(eq(accounts.id, accountId)).get();
		expect(created).toMatchObject({
			name: "Compte courant",
			type: "depository",
			subtype: "checking",
			currency: "EUR",
			bankAccountId: checking.id,
		});
		await expect(valuations(accountId)).resolves.toEqual([
			{ kind: "opening_anchor", date: "2024-09-24", amount: 123456 },
			{ kind: "current_anchor", date: today, amount: 123456 },
		]);
		await expect(balanceOn(deps(), accountId, today)).resolves.toEqual({
			amount: 123456,
			currency: "EUR",
		});
		expect(requests.map((request) => request.path)).toEqual([
			`/accounts/${FIXTURE_CHECKING_UID}/balances`,
		]);
		expect(logLines.join("")).not.toContain(FIXTURE_CHECKING_UID);
		expect(loggedFigures(logLines)).not.toContain("123456");
	});

	it("links a file-fed account, keeping its entries and ending on the bank balance", async () => {
		const connection = await connected();
		const { checking } = await bankAccountsOf(connection.id);
		const account = await openAccount();
		await ingest(
			{ db: temp.db, timeZone: "Europe/Paris" },
			account.id,
			{
				transactions: [
					{
						externalId: null,
						date: "2026-09-10",
						amount: toMinorUnits(-4290),
						currency: "EUR",
						label: "Boulangerie",
						reference: null,
						notes: null,
						pending: false,
					},
				],
				balance: null,
				rejected: [],
			},
			{ manual: true },
			{ origin: "user" },
		);
		const before = await entriesOf(account.id);
		mockProvider({ balances: balancesBy({ [FIXTURE_CHECKING_UID]: itbd("1000.00") }) });

		await linkBankAccounts(deps(), connection.id, {
			links: [{ bankAccountId: checking.id, action: "link", accountId: account.id }],
		});

		await expect(entriesOf(account.id)).resolves.toEqual(expect.arrayContaining(before));
		await expect(balanceOn(deps(), account.id, today)).resolves.toMatchObject({ amount: 100000 });
		await expect(balanceOn(deps(), account.id, "2026-09-09")).resolves.toMatchObject({
			amount: 104290,
		});
	});

	it("dates the anchor today, whatever day a closing balance describes", async () => {
		const connection = await connected();
		const { checking } = await bankAccountsOf(connection.id);
		mockProvider({
			balances: balancesBy({
				[FIXTURE_CHECKING_UID]: {
					balances: [
						{
							balance_amount: { amount: "1000.00", currency: "EUR" },
							balance_type: "CLBD",
							reference_date: "2026-09-20",
						},
					],
				},
			}),
		});

		const list = await linkBankAccounts(deps(), connection.id, {
			links: [
				{ bankAccountId: checking.id, action: "create", type: "depository", subtype: "checking" },
			],
		});

		const accountId = list.find((row) => row.id === checking.id)?.account?.id ?? "";
		await expect(valuations(accountId)).resolves.toContainEqual({
			kind: "current_anchor",
			date: "2026-09-24",
			amount: 100000,
		});
	});

	it("starts a relinked bank account's window afresh", async () => {
		const connection = await connected();
		const { checking } = await bankAccountsOf(connection.id);
		const create = { action: "create", type: "depository", subtype: "checking" } as const;
		mockProvider();
		await linkBankAccounts(deps(), connection.id, {
			links: [{ bankAccountId: checking.id, ...create }],
		});
		// Synced once, then its account let go of it.
		await temp.db
			.update(bankAccounts)
			.set({ lastSyncedAt: NOW - DAY })
			.where(eq(bankAccounts.id, checking.id));
		await temp.db
			.update(accounts)
			.set({ bankAccountId: null })
			.where(eq(accounts.bankAccountId, checking.id));

		await linkBankAccounts(deps(), connection.id, {
			links: [{ bankAccountId: checking.id, ...create }],
		});

		const row = await temp.db
			.select({ lastSyncedAt: bankAccounts.lastSyncedAt })
			.from(bankAccounts)
			.where(eq(bankAccounts.id, checking.id))
			.get();
		expect(row).toEqual({ lastSyncedAt: null });
	});

	it("creates a card owing the bank's balance, and leaves a skipped row linkable", async () => {
		const connection = await connected();
		const { checking, card } = await bankAccountsOf(connection.id);
		const joint = await openAccount();
		mockProvider({ balances: balancesBy({ [FIXTURE_CARD_UID]: itbd("-300.00") }) });

		const list = await linkBankAccounts(deps(), connection.id, {
			links: [{ bankAccountId: card.id, action: "create", type: "credit_card", subtype: null }],
		});

		const cardAccount = list.find((row) => row.id === card.id)?.account?.id ?? "";
		await expect(valuations(cardAccount)).resolves.toEqual([
			{ kind: "opening_anchor", date: "2024-09-24", amount: 30000 },
			{ kind: "current_anchor", date: today, amount: 30000 },
		]);
		await expect(balanceOn(deps(), cardAccount, today)).resolves.toMatchObject({ amount: 30000 });
		expect(list.find((row) => row.id === checking.id)).toMatchObject({
			account: null,
			candidates: [{ id: joint.id }],
		});
	});

	it("refreshes a new card's « Crédit disponible » from the bank's limit", async () => {
		const connection = await connected();
		const { card } = await bankAccountsOf(connection.id);
		mockProvider({ balances: balancesBy({ [FIXTURE_CARD_UID]: itbd("-300.00") }) });

		const list = await linkBankAccounts(deps(), connection.id, {
			links: [{ bankAccountId: card.id, action: "create", type: "credit_card", subtype: null }],
		});

		const cardAccount = list.find((row) => row.id === card.id)?.account?.id ?? "";
		await expect(balanceOn(deps(), cardAccount, today)).resolves.toMatchObject({ amount: 30000 });
		await expect(
			temp.db
				.select({ details: accounts.details })
				.from(accounts)
				.where(eq(accounts.id, cardAccount))
				.get(),
		).resolves.toEqual({
			details: {
				availableCredit: 270000,
				minimumPayment: null,
				apr: null,
				expirationDate: null,
				annualFee: null,
			},
		});
	});

	it("links a card whose bank reports its available credit, owing the limit less it", async () => {
		const connection = await connected();
		const { card } = await bankAccountsOf(connection.id);
		await temp.db
			.update(bankAccounts)
			.set({ treatBalanceAsAvailableCredit: true })
			.where(eq(bankAccounts.id, card.id));
		mockProvider({ balances: balancesBy({ [FIXTURE_CARD_UID]: itbd("2700.00") }) });

		const list = await linkBankAccounts(deps(), connection.id, {
			links: [{ bankAccountId: card.id, action: "create", type: "credit_card", subtype: null }],
		});

		const cardAccount = list.find((row) => row.id === card.id)?.account?.id ?? "";
		await expect(balanceOn(deps(), cardAccount, today)).resolves.toMatchObject({ amount: 30000 });
	});

	it("links without an anchor when the bank lists no balance, or one in another currency", async () => {
		const connection = await connected();
		const { checking, card } = await bankAccountsOf(connection.id);
		const account = await openAccount();
		mockProvider({
			balances: balancesBy({
				[FIXTURE_CHECKING_UID]: { balances: [] },
				[FIXTURE_CARD_UID]: {
					balances: [{ balance_amount: { amount: "5.00", currency: "USD" }, balance_type: "ITBD" }],
				},
			}),
		});

		const list = await linkBankAccounts(deps(), connection.id, {
			links: [
				{ bankAccountId: checking.id, action: "link", accountId: account.id },
				{ bankAccountId: card.id, action: "create", type: "credit_card", subtype: null },
			],
		});

		await expect(valuations(account.id)).resolves.toEqual([
			{ kind: "opening_anchor", date: "2026-09-01", amount: 123456 },
		]);
		await expect(balanceOn(deps(), account.id, today)).resolves.toMatchObject({ amount: 123456 });
		const cardAccount = list.find((row) => row.id === card.id)?.account?.id ?? "";
		await expect(valuations(cardAccount)).resolves.toEqual([
			{ kind: "opening_anchor", date: "2024-09-24", amount: 0 },
		]);
	});

	it("anchors on the balance in the account's currency, logging the funded one left out without its amount", async () => {
		const connection = await connected();
		const { checking } = await bankAccountsOf(connection.id);
		const account = await openAccount();
		mockProvider({
			balances: balancesBy({
				[FIXTURE_CHECKING_UID]: {
					balances: [
						{ balance_amount: { amount: "12.00", currency: "USD" }, balance_type: "CLBD" },
						{ balance_amount: { amount: "50.00", currency: "EUR" }, balance_type: "CLBD" },
					],
				},
			}),
		});
		const linkDeps = deps();

		await linkBankAccounts(linkDeps, connection.id, {
			links: [{ bankAccountId: checking.id, action: "link", accountId: account.id }],
		});

		await expect(valuations(account.id)).resolves.toContainEqual({
			kind: "current_anchor",
			date: today,
			amount: 5000,
		});
		const lines = logLines.map((line) => z.record(z.string(), z.unknown()).parse(JSON.parse(line)));
		expect(
			lines.filter((line) => line["msg"] === "bank balances in other currencies left out"),
		).toEqual([
			expect.objectContaining({
				connectionId: connection.id,
				bankAccountId: checking.id,
				currency: "EUR",
				otherCurrencies: 1,
			}),
		]);
		expect(loggedFigures(logLines)).not.toMatch(/"12(?:\.00)?"|1200|"50(?:\.00)?"|5000/u);
	});

	it("refuses an account in another currency and writes nothing", async () => {
		const connection = await connected();
		const { checking } = await bankAccountsOf(connection.id);
		const usd = await openAccount({ currency: "USD" });

		await expect(
			refusedLink(
				{ links: [{ bankAccountId: checking.id, action: "link", accountId: usd.id }] },
				connection.id,
			),
		).resolves.toMatchObject({
			code: "VALIDATION_ERROR",
			status: 400,
			fields: [{ path: "links.0.accountId", code: "invalid_value" }],
		});
	});

	it("refuses an account already fed by a bank, an unknown one, and one given twice", async () => {
		const connection = await connected();
		const { checking, card } = await bankAccountsOf(connection.id);
		const account = await openAccount();
		const visa = await openAccount({ type: "credit_card", subtype: null });
		await linkBankAccounts(deps(), connection.id, {
			links: [{ bankAccountId: card.id, action: "link", accountId: visa.id }],
		});
		const other = await connected();
		const { checking: otherChecking } = await bankAccountsOf(other.id);

		await expect(
			refusedLink(
				{ links: [{ bankAccountId: otherChecking.id, action: "link", accountId: visa.id }] },
				other.id,
			),
		).resolves.toMatchObject({ fields: [{ path: "links.0.accountId" }] });
		await expect(
			refusedLink(
				{ links: [{ bankAccountId: checking.id, action: "link", accountId: "nope" }] },
				connection.id,
			),
		).resolves.toMatchObject({ fields: [{ path: "links.0.accountId" }] });
		await expect(
			refusedLink(
				{
					links: [
						{ bankAccountId: checking.id, action: "link", accountId: account.id },
						{ bankAccountId: otherChecking.id, action: "link", accountId: account.id },
					],
				},
				connection.id,
			),
		).resolves.toMatchObject({
			fields: [{ path: "links.1.bankAccountId" }],
		});
	});

	it("refuses a bank account already linked, of another connection, or given twice", async () => {
		const connection = await connected();
		const { checking, card } = await bankAccountsOf(connection.id);
		const other = await connected();
		const { checking: otherChecking } = await bankAccountsOf(other.id);
		await linkBankAccounts(deps(), connection.id, {
			links: [{ bankAccountId: card.id, action: "create", type: "credit_card", subtype: null }],
		});
		const create = { action: "create", type: "depository", subtype: "checking" } as const;

		await expect(
			refusedLink(
				{
					links: [
						{ bankAccountId: card.id, ...create },
						{ bankAccountId: otherChecking.id, ...create },
						{ bankAccountId: checking.id, ...create },
						{ bankAccountId: checking.id, ...create },
					],
				},
				connection.id,
			),
		).resolves.toMatchObject({
			code: "VALIDATION_ERROR",
			fields: [
				{ path: "links.0.bankAccountId", code: "invalid_value" },
				{ path: "links.1.bankAccountId", code: "invalid_value" },
				{ path: "links.3.bankAccountId", code: "invalid_value" },
			],
		});
	});

	it("stores the first sync's start date with the links, and keeps it when a later link names none", async () => {
		const connection = await connected();
		const { checking, card } = await bankAccountsOf(connection.id);
		mockProvider();

		await linkBankAccounts(deps(), connection.id, {
			links: [
				{ bankAccountId: checking.id, action: "create", type: "depository", subtype: "checking" },
			],
			syncStartDate: "2025-01-15",
		});
		await linkBankAccounts(deps(), connection.id, {
			links: [{ bankAccountId: card.id, action: "create", type: "credit_card", subtype: null }],
		});

		await expect(listConnections(deps())).resolves.toContainEqual(
			expect.objectContaining({ id: connection.id, syncStartDate: "2025-01-15" }),
		);
	});

	it("opens a new account the day before the oldest start date, so that day's lines fit", async () => {
		const connection = await connected();
		const { checking } = await bankAccountsOf(connection.id);
		mockProvider();

		const list = await linkBankAccounts(deps(), connection.id, {
			links: [
				{ bankAccountId: checking.id, action: "create", type: "depository", subtype: "checking" },
			],
			syncStartDate: "2024-09-24",
		});

		const accountId = list.find((row) => row.id === checking.id)?.account?.id ?? "";
		await expect(valuations(accountId)).resolves.toContainEqual({
			kind: "opening_anchor",
			date: "2024-09-23",
			amount: 123456,
		});
	});

	it("refuses a start date more than two years back or after today, writing nothing", async () => {
		const connection = await connected();
		const { checking } = await bankAccountsOf(connection.id);
		const links = [
			{ bankAccountId: checking.id, action: "create", type: "depository", subtype: "checking" },
		] as const;

		await expect(
			refusedLink({ links: [...links], syncStartDate: "2024-09-23" }, connection.id),
		).resolves.toMatchObject({
			code: "VALIDATION_ERROR",
			fields: [{ path: "syncStartDate", code: "sync_start_too_early" }],
		});
		await expect(
			refusedLink({ links: [...links], syncStartDate: "2026-09-25" }, connection.id),
		).resolves.toMatchObject({
			code: "VALIDATION_ERROR",
			fields: [{ path: "syncStartDate", code: "date_in_future" }],
		});
		await expect(listConnections(deps())).resolves.toContainEqual(
			expect.objectContaining({ id: connection.id, syncStartDate: null }),
		);
	});

	it("answers NOT_FOUND for an unknown connection", async () => {
		await expect(
			refusedLink(
				{ links: [{ bankAccountId: "b1", action: "link", accountId: "a1" }] },
				crypto.randomUUID(),
			),
		).resolves.toMatchObject({ code: "NOT_FOUND" });
	});

	it("writes nothing when one balance cannot be read, and logs no uid", async () => {
		const connection = await connected();
		const { checking, card } = await bankAccountsOf(connection.id);
		const accountsBefore = await temp.db.select().from(accounts);
		mockProvider({
			balances: (url) =>
				url.pathname.includes(FIXTURE_CARD_UID)
					? HttpResponse.json({ error: "ASPSP_ERROR" }, { status: 500 })
					: HttpResponse.json(fixtures.balances),
		});
		const service = deps();

		await expect(
			linkBankAccounts(service, connection.id, {
				links: [
					{ bankAccountId: checking.id, action: "create", type: "depository", subtype: "checking" },
					{ bankAccountId: card.id, action: "create", type: "credit_card", subtype: null },
				],
			}),
		).rejects.toMatchObject({ code: "BANK_PROVIDER_ERROR", status: 502 });

		await expect(temp.db.select().from(accounts)).resolves.toEqual(accountsBefore);
		expect(logLines.join("")).toContain(`"connectionId":"${connection.id}"`);
		expect(logLines.join("")).toContain('"providerCode":"ASPSP_ERROR"');
		expect(logLines.join("")).not.toContain(FIXTURE_CARD_UID);
	});
});

/** The session fixture renewed: a new id and consent end, the checking account under a new uid, the card gone, a savings account added. */
function renewedSession() {
	const session = z
		.object({ accounts: z.array(z.record(z.string(), z.unknown())) })
		.loose()
		.parse(fixtures.session);
	const [checking] = session.accounts;

	return HttpResponse.json({
		...session,
		session_id: "renewed-session",
		access: { valid_until: "2027-03-20T10:00:00Z" },
		accounts: [
			{ ...checking, uid: "renewed-checking-uid" },
			{
				uid: "savings-uid",
				identification_hash: "anonymised-hash-savings",
				product: "Livret A",
				currency: "EUR",
				cash_account_type: "SVGS",
			},
		],
	});
}

/** The fixture session with the card's entry replaced by `card`. */
function sessionWithCard(card: Record<string, unknown>) {
	const session = z
		.object({ accounts: z.array(z.record(z.string(), z.unknown())) })
		.loose()
		.parse(fixtures.session);

	return HttpResponse.json({
		...session,
		accounts: session.accounts.map((account) =>
			account["identification_hash"] === "anonymised-hash-card" ? card : account,
		),
	});
}

async function renew(connectionId: string, sessions?: () => Response) {
	const requests = mockProvider(sessions === undefined ? {} : { sessions });
	const { url } = await renewConnection(deps(), connectionId);

	return { url, state: sentState(requests), requests };
}

async function bankRows(connectionId: string) {
	return temp.db
		.select({
			id: bankAccounts.id,
			hash: bankAccounts.identificationHash,
			uid: bankAccounts.providerUid,
		})
		.from(bankAccounts)
		.where(eq(bankAccounts.bankConnectionId, connectionId))
		.orderBy(bankAccounts.identificationHash);
}

/** A connection whose checking account and card feed two new accounts. */
async function linkedConnection() {
	const connection = await connected();
	const { checking, card } = await bankAccountsOf(connection.id);
	mockProvider();
	const list = await linkBankAccounts(deps(), connection.id, {
		links: [
			{ bankAccountId: checking.id, action: "create", type: "depository", subtype: "checking" },
			{ bankAccountId: card.id, action: "create", type: "credit_card", subtype: null },
		],
	});
	const accountIds = list.flatMap((row) => (row.account === null ? [] : [row.account.id]));

	return { connection, checking, card, accountIds };
}

describe("renewConnection", () => {
	it("stores a fresh state on the active row, which keeps its session and status", async () => {
		const connection = await connected();
		const [before] = await rows();
		vi.setSystemTime(NOW + DAY);

		const { url, state, requests } = await renew(connection.id);

		expect(url).toBe(FIXTURE_AUTH_URL);
		expect(requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
			"GET /aspsps",
			"POST /auth",
		]);
		await expect(rows()).resolves.toEqual([
			{
				...before,
				authorizationState: state,
				authorizationStartedAt: NOW + DAY,
				updatedAt: NOW + DAY,
			},
		]);
		expect(logLines.join("")).toContain(`"connectionId":"${connection.id}"`);
	});

	it("keeps the connection, its bank accounts and their links, with the new uids and consent", async () => {
		const { connection, checking, card, accountIds } = await linkedConnection();
		const linksBefore = await temp.db
			.select({ id: accounts.id, bankAccountId: accounts.bankAccountId })
			.from(accounts)
			.where(inArray(accounts.id, accountIds));
		vi.setSystemTime(NOW + DAY);
		const { state } = await renew(connection.id, renewedSession);

		const renewed = await completeConnection(deps(), { code: "new-code", state });

		expect(renewed).toMatchObject({
			id: connection.id,
			status: "active",
			consentExpiresAt: Date.parse("2027-03-20T10:00:00Z"),
		});
		const [row] = await rows();
		expect(row?.authorizationState).toBeNull();
		expect(decrypt(Buffer.from(TEST_ENCRYPTION_KEY_BASE64, "base64"), row?.sessionId ?? "")).toBe(
			"renewed-session",
		);
		const bank = await bankRows(connection.id);
		expect(bank).toMatchObject([
			{ id: card.id, hash: "anonymised-hash-card", uid: FIXTURE_CARD_UID },
			{ id: checking.id, hash: "anonymised-hash-checking", uid: "renewed-checking-uid" },
			{ hash: "anonymised-hash-savings", uid: "savings-uid" },
		]);
		expect(bank).toHaveLength(3);
		await expect(
			temp.db
				.select({ id: accounts.id, bankAccountId: accounts.bankAccountId })
				.from(accounts)
				.where(inArray(accounts.id, accountIds)),
		).resolves.toEqual(linksBefore);
		const savings = (await listBankAccounts(deps(), connection.id)).find(
			(item) => item.name === "Livret A",
		);
		expect(savings?.account).toBeNull();
		expect(logLines.join("")).not.toContain("renewed-session");
	});

	it("refreshes a card's limit with the renewal, and keeps its toggle", async () => {
		const { connection, card } = await linkedConnection();
		await temp.db
			.update(bankAccounts)
			.set({ treatBalanceAsAvailableCredit: true })
			.where(eq(bankAccounts.id, card.id));
		const fixture = z
			.object({ accounts: z.array(z.record(z.string(), z.unknown())) })
			.loose()
			.parse(fixtures.session);
		vi.setSystemTime(NOW + DAY);
		const { state } = await renew(connection.id, () =>
			HttpResponse.json({
				...fixture,
				session_id: "renewed-session",
				accounts: fixture.accounts.map((account) =>
					account["identification_hash"] === "anonymised-hash-card"
						? { ...account, credit_limit: { currency: "EUR", amount: "4500.00" } }
						: account,
				),
			}),
		);

		await completeConnection(deps(), { code: "new-code", state });

		await expect(
			temp.db
				.select({
					creditLimit: bankAccounts.creditLimit,
					toggle: bankAccounts.treatBalanceAsAvailableCredit,
				})
				.from(bankAccounts)
				.where(eq(bankAccounts.id, card.id))
				.get(),
		).resolves.toEqual({ creditLimit: 450000, toggle: true });
	});

	it("keeps a stored account's currency when the renewal gives XXX, and EUR for a new one", async () => {
		const fixture = z
			.object({ accounts: z.array(z.record(z.string(), z.unknown())) })
			.loose()
			.parse(fixtures.session);
		const [checking] = fixture.accounts;
		const connection = await connected(() =>
			HttpResponse.json({ ...fixture, accounts: [{ ...checking, currency: "USD" }] }),
		);
		const [stored] = await listBankAccounts(deps(), connection.id);
		mockProvider();
		const [linked] = await linkBankAccounts(deps(), connection.id, {
			links: [
				{
					bankAccountId: stored?.id ?? "",
					action: "create",
					type: "depository",
					subtype: "checking",
				},
			],
		});
		vi.setSystemTime(NOW + DAY);
		const { state } = await renew(connection.id, () =>
			HttpResponse.json({
				...fixture,
				session_id: "renewed-session",
				accounts: [
					{ ...checking, uid: "renewed-checking-uid", currency: "XXX" },
					{
						uid: "savings-uid",
						identification_hash: "anonymised-hash-savings",
						product: "Livret A",
						currency: "XXX",
					},
				],
			}),
		);

		await completeConnection(deps(), { code: "new-code", state });

		await expect(
			temp.db
				.select({ hash: bankAccounts.identificationHash, currency: bankAccounts.currency })
				.from(bankAccounts)
				.where(eq(bankAccounts.bankConnectionId, connection.id))
				.orderBy(bankAccounts.identificationHash),
		).resolves.toEqual([
			{ hash: "anonymised-hash-checking", currency: "USD" },
			{ hash: "anonymised-hash-savings", currency: "EUR" },
		]);
		await expect(
			temp.db
				.select({ currency: accounts.currency, bankAccountId: accounts.bankAccountId })
				.from(accounts)
				.where(eq(accounts.id, linked?.account?.id ?? "")),
		).resolves.toEqual([{ currency: "USD", bankAccountId: stored?.id }]);
		const warning = logLines.find((line) => line.includes("without a usable currency"));
		expect(JSON.parse(warning ?? "{}")).toMatchObject({ connectionId: connection.id, accounts: 2 });
		expect(logLines.join("")).not.toContain("renewed-checking-uid");
		expect(logLines.join("")).not.toContain("Livret A");
	});

	it("keeps a bank account the renewal leaves out, its uid and its link, until one lists it again", async () => {
		const { connection, card, accountIds } = await linkedConnection();
		const cardLink = () =>
			temp.db.select({ id: accounts.id }).from(accounts).where(eq(accounts.bankAccountId, card.id));
		const linkedBefore = await cardLink();
		expect(linkedBefore).toHaveLength(1);
		expect(accountIds).toContain(linkedBefore[0]?.id);

		const dropped = await renew(connection.id, renewedSession);
		await completeConnection(deps(), { code: "new-code", state: dropped.state });

		await expect(bankRows(connection.id)).resolves.toContainEqual({
			id: card.id,
			hash: "anonymised-hash-card",
			uid: FIXTURE_CARD_UID,
		});
		await expect(cardLink()).resolves.toEqual(linkedBefore);

		const listedAgain = await renew(connection.id, () =>
			sessionWithCard({
				uid: "renewed-card-uid",
				identification_hash: "anonymised-hash-card",
				currency: "EUR",
			}),
		);
		await completeConnection(deps(), { code: "newer-code", state: listedAgain.state });

		await expect(bankRows(connection.id)).resolves.toContainEqual({
			id: card.id,
			hash: "anonymised-hash-card",
			uid: "renewed-card-uid",
		});
		await expect(cardLink()).resolves.toEqual(linkedBefore);
	});

	it("keeps a linked bank account the renewal sends unreadable, under its old uid", async () => {
		const { connection, card } = await linkedConnection();
		const { state } = await renew(connection.id, () =>
			sessionWithCard({ identification_hash: "anonymised-hash-card" }),
		);

		await completeConnection(deps(), { code: "new-code", state });

		await expect(bankRows(connection.id)).resolves.toContainEqual({
			id: card.id,
			hash: "anonymised-hash-card",
			uid: FIXTURE_CARD_UID,
		});
		await expect(
			temp.db.select({ id: accounts.id }).from(accounts).where(eq(accounts.bankAccountId, card.id)),
		).resolves.toHaveLength(1);
		const warning = logLines.find((line) =>
			line.includes("bank accounts the provider sent unreadable"),
		);
		expect(JSON.parse(warning ?? "{}")).toMatchObject({ connectionId: connection.id, dropped: 1 });
	});

	it("keeps the active row and its old session when the bank refuses the renewal", async () => {
		const connection = await connected();
		const [before] = await rows();
		const { state } = await renew(connection.id, () =>
			HttpResponse.json(fixtures.unauthorized, { status: 401 }),
		);

		await expect(completeConnection(deps(), { code: "new-code", state })).rejects.toMatchObject({
			code: "BANK_PROVIDER_ERROR",
		});

		const [row] = await rows();
		expect(row).toMatchObject({
			id: connection.id,
			status: "active",
			sessionId: before?.sessionId,
			consentExpiresAt: before?.consentExpiresAt,
			authorizationState: null,
		});
		await expect(completeConnection(deps(), { code: "new-code", state })).rejects.toMatchObject({
			code: "BANK_AUTHORIZATION_INVALID",
		});
	});

	it("refuses a renewal state 31 minutes old, leaving the connection as it was", async () => {
		const connection = await connected();
		const { state } = await renew(connection.id);
		const before = await rows();
		vi.setSystemTime(NOW + 31 * MINUTE);

		await expect(completeConnection(deps(), { code: "new-code", state })).rejects.toMatchObject({
			code: "BANK_AUTHORIZATION_INVALID",
		});
		await expect(rows()).resolves.toEqual(before);
	});

	it("clears its state and keeps the active row when the bank's page cannot be opened", async () => {
		const connection = await connected();
		const [before] = await rows();
		mockProvider({ auth: () => HttpResponse.json({ error: "ASPSP_ERROR" }, { status: 500 }) });

		await expect(renewConnection(deps(), connection.id)).rejects.toMatchObject({
			code: "BANK_PROVIDER_ERROR",
		});
		await expect(rows()).resolves.toEqual([
			expect.objectContaining({
				id: connection.id,
				status: "active",
				sessionId: before?.sessionId,
				authorizationState: null,
			}),
		]);
		expect(logLines.join("")).toContain('"providerCode":"ASPSP_ERROR"');
	});

	it("refuses a bank the provider no longer lists, and stores no state", async () => {
		const connection = await connected();
		const before = await rows();
		mockProvider({ aspsps: () => HttpResponse.json({ aspsps: [] }) });

		await expect(renewConnection(deps(), connection.id)).rejects.toMatchObject({
			code: "BANK_PROVIDER_ERROR",
			status: 502,
		});
		await expect(rows()).resolves.toEqual(before);
		expect(logLines.join("")).toContain(`"connectionId":"${connection.id}"`);
	});

	it("passes a failure to read the bank list on, storing no state", async () => {
		const connection = await connected();
		const before = await rows();
		mockProvider({ aspsps: () => HttpResponse.json({ error: "ASPSP_ERROR" }, { status: 500 }) });

		await expect(renewConnection(deps(), connection.id)).rejects.toMatchObject({
			code: "BANK_PROVIDER_ERROR",
		});
		await expect(rows()).resolves.toEqual(before);
	});

	it("answers NOT_FOUND for a pending or unknown connection", async () => {
		const requests = mockProvider();
		await startConnection(deps(), { institution: "Banque Test" });
		const [pending] = await rows();

		await expect(renewConnection(deps(), pending?.id ?? "")).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(renewConnection(deps(), crypto.randomUUID())).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		expect(requests.filter(({ path }) => path === "/auth")).toHaveLength(1);
	});
});

async function balancesOf(accountId: string) {
	return temp.db.all<{ date: string; balance: number }>(
		sql`select date, balance from balances where account_id = ${accountId} order by date`,
	);
}

/** `kept` with the bank's anchor turned `reconciliation`, as an unlink keeps it. */
function retired(kept: readonly { kind: string; date: string; amount: number }[]) {
	return kept.map((row) =>
		row.kind === "current_anchor" ? { ...row, kind: "reconciliation" } : row,
	);
}

async function dayOf(accountId: string, date: string) {
	const days = await balancesOf(accountId);

	return days.find((row) => row.date === date)?.balance;
}

async function keysOf(accountId: string) {
	return temp.db.all<{ key: string; connectionId: string | null }>(
		sql`select key, connection_id as connectionId from entry_keys where account_id = ${accountId} order by key`,
	);
}

/** A linked connection with a booked and a pending synced line on its checking account. */
async function synced() {
	const linked = await linkedConnection();
	const [checkingAccount = ""] = linked.accountIds;
	const line = {
		currency: "EUR" as const,
		label: "Boulangerie",
		reference: null,
		notes: null,
	};
	await ingest(
		{ db: temp.db, timeZone: "Europe/Paris" },
		checkingAccount,
		{
			transactions: [
				{
					...line,
					externalId: "b-1",
					date: "2026-09-20",
					amount: toMinorUnits(-1717),
					pending: false,
				},
				{
					...line,
					externalId: "p-1",
					date: "2026-09-23",
					amount: toMinorUnits(-1919),
					pending: true,
				},
			],
			balance: null,
			rejected: [],
		},
		{ connectionId: linked.connection.id, pendingTotal: toMinorUnits(0) },
		{ origin: "sync" },
	);

	return { ...linked, checkingAccount };
}

describe("disconnectConnection", () => {
	it("revokes the session, keeps the accounts as manual ones computed forward, and deletes the connection", async () => {
		const { connection, accountIds, checkingAccount } = await synced();
		const kept = await Promise.all(accountIds.map(valuations));
		const other = accountIds.find((id) => id !== checkingAccount);
		if (other === undefined) {
			throw new Error("The fixture links two accounts.");
		}
		const otherHistory = await balancesOf(other);
		// Backward from the bank's balance, the day before the line differs.
		await expect(dayOf(checkingAccount, "2026-09-19")).resolves.not.toBe(123456);
		const keys = await keysOf(checkingAccount);
		const pending = await temp.db.all(
			sql`select e.id from entries e join transactions t on t.entry_id = e.id where e.account_id = ${checkingAccount} and t.pending = 1`,
		);
		const requests = mockProvider();
		const service = deps();

		await expect(disconnectConnection(service, connection.id)).resolves.toEqual({
			id: connection.id,
			accounts: 2,
		});

		expect(requests).toEqual([
			expect.objectContaining({ method: "DELETE", path: `/sessions/${FIXTURE_SESSION_ID}` }),
		]);
		await expect(rows()).resolves.toEqual([]);
		await expect(bankRows(connection.id)).resolves.toEqual([]);
		await expect(
			temp.db
				.select({ bankAccountId: accounts.bankAccountId, active: accounts.active })
				.from(accounts)
				.where(inArray(accounts.id, accountIds)),
		).resolves.toEqual([
			{ bankAccountId: null, active: true },
			{ bankAccountId: null, active: true },
		]);
		// Every valuation stays, the bank's anchor as a reconciliation, and the
		// accounts are computed forward from them, as Sure's `Account::Syncer`
		// once not `linked?`.
		await expect(Promise.all(accountIds.map(valuations))).resolves.toEqual(kept.map(retired));
		expect(kept[accountIds.indexOf(checkingAccount)]).toContainEqual({
			kind: "current_anchor",
			date: "2026-09-24",
			amount: 123456,
		});
		await expect(balancesOf(other)).resolves.toEqual(otherHistory);
		await expect(dayOf(checkingAccount, "2026-09-19")).resolves.toBe(123456);
		await expect(dayOf(checkingAccount, "2026-09-24")).resolves.toBe(123456);
		expect(keys.length).toBeGreaterThan(0);
		await expect(keysOf(checkingAccount)).resolves.toEqual(
			keys.map(({ key }) => ({ key, connectionId: null })),
		);
		await expect(
			temp.db.all(
				sql`select e.id from entries e join transactions t on t.entry_id = e.id where e.account_id = ${checkingAccount} and t.pending = 1`,
			),
		).resolves.toEqual(pending);
		expect(logLines.join("")).toContain('"accounts":2');
		expect(logLines.join("")).not.toContain(FIXTURE_SESSION_ID);
	});

	it("disconnects even when the provider refuses the revocation, logging its code", async () => {
		const { connection } = await linkedConnection();
		mockProvider({ revoke: () => HttpResponse.json({ error: "ASPSP_ERROR" }, { status: 500 }) });
		const service = deps();

		await expect(disconnectConnection(service, connection.id)).resolves.toMatchObject({
			accounts: 2,
		});
		await expect(rows()).resolves.toEqual([]);
		expect(logLines.join("")).toContain('"code":"BANK_PROVIDER_ERROR"');
		expect(logLines.join("")).toContain('"providerCode":"ASPSP_ERROR"');
		expect(logLines.join("")).not.toContain(FIXTURE_SESSION_ID);
	});

	it("disconnects when the revocation throws something unexpected", async () => {
		const { connection } = await linkedConnection();
		const actual = await vi.importActual<typeof registry>("../connectors/registry.ts");
		vi.mocked(registry.createBankConnector).mockImplementationOnce((id, config) => ({
			...actual.createBankConnector(id, config),
			revokeAuthorization: () => Promise.reject(new Error("boom")),
		}));

		await expect(disconnectConnection(deps(), connection.id)).resolves.toMatchObject({
			accounts: 2,
		});
		expect(logLines.join("")).toContain('"code":"INTERNAL_ERROR"');
	});

	it("disconnects without calling the provider when the session cannot be read", async () => {
		const { connection } = await linkedConnection();
		// Encrypted under a key other than `ENCRYPTION_KEY`, as after a rotation.
		const otherKey = Buffer.alloc(32, 0xab);
		await temp.db
			.update(bankConnections)
			.set({ sessionId: encrypt(otherKey, FIXTURE_SESSION_ID) })
			.where(eq(bankConnections.id, connection.id));
		const requests = mockProvider();
		const service = deps();

		await expect(disconnectConnection(service, connection.id)).resolves.toMatchObject({
			accounts: 2,
		});
		expect(requests).toEqual([]);
		expect(logLines.join("")).toContain('"code":"SESSION_UNREADABLE"');
	});

	it("disconnects without revoking while ENCRYPTION_KEY is unset, logging BANK_CONNECTOR_UNAVAILABLE", async () => {
		const { connection, accountIds } = await linkedConnection();
		const requests = mockProvider();
		const service = depsWithoutKey();

		await expect(listConnections(service)).resolves.toEqual([
			expect.objectContaining({ id: connection.id }),
		]);
		await expect(listBankAccounts(service, connection.id)).resolves.toHaveLength(2);
		await expect(disconnectConnection(service, connection.id)).resolves.toEqual({
			id: connection.id,
			accounts: 2,
		});

		expect(requests).toEqual([]);
		await expect(rows()).resolves.toEqual([]);
		await expect(
			temp.db
				.select({ bankAccountId: accounts.bankAccountId })
				.from(accounts)
				.where(inArray(accounts.id, accountIds)),
		).resolves.toEqual([{ bankAccountId: null }, { bankAccountId: null }]);
		const warning = logLines.find((line) => line.includes("bank session not revoked"));
		expect(JSON.parse(warning ?? "{}")).toMatchObject({
			connectionId: connection.id,
			code: "BANK_CONNECTOR_UNAVAILABLE",
		});
	});

	it("disconnects when the stored credentials no longer decrypt, then takes new ones", async () => {
		const { connection } = await linkedConnection();
		// Saved from the interface under a key other than today's `ENCRYPTION_KEY`.
		await temp.db.insert(settings).values([
			{ key: APPLICATION_ID_SETTING, value: TEST_APPLICATION_ID, updatedAt: 1 },
			{
				key: PRIVATE_KEY_SETTING,
				value: encrypt(Buffer.alloc(32, 0xcd), "a private key"),
				updatedAt: 1,
			},
		]);

		try {
			const requests = mockProvider();
			const service = {
				...deps(),
				...bankDepsFromEnv(
					validateEnv({
						...FULL_ENV,
						ENABLE_BANKING_APPLICATION_ID: "",
						ENABLE_BANKING_PRIVATE_KEY: "",
					}),
				),
			};
			await expect(bankSetup(service)).resolves.toMatchObject({ available: false, locked: true });

			await expect(disconnectConnection(service, connection.id)).resolves.toMatchObject({
				accounts: 2,
			});

			expect(requests).toEqual([]);
			expect(logLines.join("")).toContain('"code":"BANK_CONNECTOR_UNAVAILABLE"');
			await expect(bankSetup(service)).resolves.toMatchObject({ locked: false });
			await expect(
				saveBankCredentials(service, {
					country: "FR",
					applicationId: TEST_APPLICATION_ID,
					privateKey: TEST_PRIVATE_KEY.export({ type: "pkcs8", format: "pem" }).toString(),
				}),
			).resolves.toMatchObject({ available: true, source: "interface" });
		} finally {
			// The file's other tests read their credentials from the environment.
			await temp.db.delete(settings);
		}
	});

	it("disconnects a connection without a session or a linked account", async () => {
		const connection = await connected();
		await temp.db
			.update(bankConnections)
			.set({ sessionId: null })
			.where(eq(bankConnections.id, connection.id));
		const requests = mockProvider();

		await expect(disconnectConnection(deps(), connection.id)).resolves.toEqual({
			id: connection.id,
			accounts: 0,
		});
		expect(requests).toEqual([]);
		await expect(rows()).resolves.toEqual([]);
	});

	it("refuses while a sync holds the lease, changing nothing", async () => {
		const { connection } = await linkedConnection();
		await temp.db
			.update(bankConnections)
			.set({ syncStartedAt: NOW - 2 * MINUTE })
			.where(eq(bankConnections.id, connection.id));
		const before = await rows();
		const requests = mockProvider();

		await expect(disconnectConnection(deps(), connection.id)).rejects.toMatchObject({
			code: "SYNC_IN_PROGRESS",
			status: 409,
		});
		expect(requests).toEqual([]);
		await expect(rows()).resolves.toEqual(before);
	});

	it("takes a lease older than ten minutes, minutes after a sync", async () => {
		const { connection } = await linkedConnection();
		await temp.db
			.update(bankConnections)
			.set({ syncStartedAt: NOW - 11 * MINUTE, lastSyncedAt: NOW - MINUTE })
			.where(eq(bankConnections.id, connection.id));
		mockProvider();

		await expect(disconnectConnection(deps(), connection.id)).resolves.toMatchObject({
			accounts: 2,
		});
		await expect(rows()).resolves.toEqual([]);
	});

	it("keeps the connection and every link, and frees the lease, when unlinking fails", async () => {
		const { connection, accountIds } = await linkedConnection();
		mockProvider();
		const service = deps();
		const { db } = service;
		const failing: BankConnectionDeps = {
			...service,
			db: {
				select: db.select.bind(db),
				selectDistinct: db.selectDistinct.bind(db),
				insert: db.insert.bind(db),
				delete: db.delete.bind(db),
				update: db.update.bind(db),
				transaction: () => Promise.reject(new Error("disk full")),
			},
		};

		await expect(disconnectConnection(failing, connection.id)).rejects.toThrow("disk full");
		await expect(rows()).resolves.toEqual([
			expect.objectContaining({ id: connection.id, syncStartedAt: null }),
		]);
		await expect(
			temp.db
				.select({ bankAccountId: accounts.bankAccountId })
				.from(accounts)
				.where(inArray(accounts.id, accountIds)),
		).resolves.not.toContainEqual({ bankAccountId: null });
	});

	it("answers NOT_FOUND for a pending or unknown connection", async () => {
		mockProvider();
		await startConnection(deps(), { institution: "Banque Test" });
		const [pending] = await rows();

		await expect(disconnectConnection(deps(), pending?.id ?? "")).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(disconnectConnection(deps(), crypto.randomUUID())).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(rows()).resolves.toHaveLength(1);
	});
});

async function linkOf(accountId: string) {
	const row = await temp.db
		.select({ bankAccountId: accounts.bankAccountId })
		.from(accounts)
		.where(eq(accounts.id, accountId))
		.get();

	return row?.bankAccountId;
}

const transactionsAmong = (list: Record<string, unknown>[]) =>
	list.filter((entry) => entry["kind"] === "transaction");

/** `synced()` with its lines' account, the bank account feeding it, and the other account. */
async function unlinkable() {
	const linked = await synced();
	const target = linked.checkingAccount;
	const bankAccountId = (await linkOf(target)) ?? "";
	const other = linked.accountIds.find((id) => id !== target) ?? "";

	return { ...linked, target, bankAccountId, other, otherBankAccountId: await linkOf(other) };
}

describe("unlinkAccount", () => {
	it("turns one account manual with its lines and balances, the other still linked", async () => {
		const {
			connection,
			target: checkingAccount,
			bankAccountId,
			other,
			otherBankAccountId,
		} = await unlinkable();
		await temp.db
			.update(bankConnections)
			.set({ lastSyncedAt: NOW - DAY, lastError: "BANK_PROVIDER_ERROR" })
			.where(eq(bankConnections.id, connection.id));
		const before = await rows();
		const kept = await valuations(checkingAccount);
		const otherHistory = await balancesOf(other);
		await expect(dayOf(checkingAccount, "2026-09-19")).resolves.not.toBe(123456);
		const entries = await entriesOf(checkingAccount);
		const keys = await keysOf(checkingAccount);
		const requests = mockProvider();

		await expect(unlinkAccount(deps(), checkingAccount)).resolves.toEqual({
			id: checkingAccount,
		});

		expect(requests).toEqual([]);
		await expect(linkOf(checkingAccount)).resolves.toBeNull();
		expect(otherBankAccountId).not.toBeNull();
		await expect(linkOf(other)).resolves.toBe(otherBankAccountId);
		// Its lines and valuations stay, the bank's anchor as a reconciliation,
		// and it is computed forward from them; the other account, still linked,
		// keeps its balances.
		await expect(valuations(checkingAccount)).resolves.toEqual(retired(kept));
		await expect(dayOf(checkingAccount, "2026-09-19")).resolves.toBe(123456);
		await expect(dayOf(checkingAccount, "2026-09-24")).resolves.toBe(123456);
		await expect(balancesOf(other)).resolves.toEqual(otherHistory);
		expect(transactionsAmong(entries)).toHaveLength(2);
		await expect(entriesOf(checkingAccount).then(transactionsAmong)).resolves.toEqual(
			transactionsAmong(entries),
		);
		expect(keys.length).toBeGreaterThan(0);
		await expect(keysOf(checkingAccount)).resolves.toEqual(keys);
		await expect(rows()).resolves.toEqual(before);
		await expect(bankRows(connection.id)).resolves.toHaveLength(2);
		expect(logLines.join("")).toContain("bank account unlinked");

		const offered = (await listBankAccounts(deps(), connection.id)).find(
			(row) => row.id === bankAccountId,
		);
		expect(offered).toMatchObject({ account: null });
		expect(offered?.candidates).toContainEqual(expect.objectContaining({ id: checkingAccount }));
	});

	it("links the bank account to the account again, its window started afresh", async () => {
		const { connection, target: checkingAccount, bankAccountId } = await unlinkable();
		await temp.db
			.update(bankAccounts)
			.set({ lastSyncedAt: NOW - DAY })
			.where(eq(bankAccounts.id, bankAccountId));
		await unlinkAccount(deps(), checkingAccount);
		mockProvider();

		await linkBankAccounts(deps(), connection.id, {
			links: [{ bankAccountId: bankAccountId, action: "link", accountId: checkingAccount }],
		});

		await expect(linkOf(checkingAccount)).resolves.toBe(bankAccountId);
		await expect(
			temp.db
				.select({ lastSyncedAt: bankAccounts.lastSyncedAt })
				.from(bankAccounts)
				.where(eq(bankAccounts.id, bankAccountId))
				.get(),
		).resolves.toEqual({ lastSyncedAt: null });
	});

	it("frees the lease once done, so the connection syncs at once", async () => {
		const { connection, target: checkingAccount } = await unlinkable();
		await unlinkAccount(deps(), checkingAccount);
		mockProvider();

		await expect(rows()).resolves.toEqual([
			expect.objectContaining({ id: connection.id, syncStartedAt: null }),
		]);
		await expect(syncConnection(deps(), connection.id)).resolves.toMatchObject({
			lastError: null,
		});
	});

	it("refuses while a sync holds the lease, the account still linked", async () => {
		const { connection, target: checkingAccount, bankAccountId } = await unlinkable();
		await temp.db
			.update(bankConnections)
			.set({ syncStartedAt: NOW - 2 * MINUTE })
			.where(eq(bankConnections.id, connection.id));
		const before = await rows();

		await expect(unlinkAccount(deps(), checkingAccount)).rejects.toMatchObject({
			code: "SYNC_IN_PROGRESS",
			status: 409,
		});
		await expect(linkOf(checkingAccount)).resolves.toBe(bankAccountId);
		await expect(rows()).resolves.toEqual(before);
	});

	it("keeps the link and frees the lease when unlinking fails", async () => {
		const { connection, target: checkingAccount, bankAccountId } = await unlinkable();
		const service = deps();
		const { db } = service;
		const failing: BankConnectionDeps = {
			...service,
			db: {
				select: db.select.bind(db),
				selectDistinct: db.selectDistinct.bind(db),
				insert: db.insert.bind(db),
				delete: db.delete.bind(db),
				update: db.update.bind(db),
				transaction: () => Promise.reject(new Error("disk full")),
			},
		};

		await expect(unlinkAccount(failing, checkingAccount)).rejects.toThrow("disk full");
		await expect(linkOf(checkingAccount)).resolves.toBe(bankAccountId);
		await expect(rows()).resolves.toEqual([
			expect.objectContaining({ id: connection.id, syncStartedAt: null }),
		]);
	});

	it("refuses a manual account with ACCOUNT_NOT_LINKED, and an unknown one with NOT_FOUND", async () => {
		const manual = await openAccount({ name: "Espèces" });

		await expect(unlinkAccount(deps(), manual.id)).rejects.toMatchObject({
			code: "ACCOUNT_NOT_LINKED",
			status: 409,
		});
		await expect(unlinkAccount(deps(), crypto.randomUUID())).rejects.toMatchObject({
			code: "NOT_FOUND",
			status: 404,
		});
	});
});

const storedKeys = async () =>
	(await temp.db.select({ key: settings.key }).from(settings)).map((row) => row.key);

describe("removeBankCredentials", () => {
	beforeEach(async () => {
		await temp.db.delete(settings);
		await storeCredentials();
	});

	// The file's other tests read their credentials from the environment.
	afterEach(async () => {
		await temp.db.delete(settings);
	});

	it("disconnects every bank, keeping its accounts as manual ones, drops attempts, then the credentials", async () => {
		const first = await linkedConnection();
		const second = await connected();
		await started();
		await expect(rows()).resolves.toHaveLength(3);
		const requests = mockProvider();

		await expect(removeBankCredentials(interfaceDeps())).resolves.toMatchObject({
			available: false,
			source: null,
			applicationId: null,
			country: null,
			locked: false,
		});

		expect(requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
			`DELETE /sessions/${FIXTURE_SESSION_ID}`,
			`DELETE /sessions/${FIXTURE_SESSION_ID}`,
		]);
		await expect(rows()).resolves.toEqual([]);
		await expect(bankRows(second.id)).resolves.toEqual([]);
		await expect(
			temp.db
				.select({ bankAccountId: accounts.bankAccountId, active: accounts.active })
				.from(accounts)
				.where(inArray(accounts.id, first.accountIds)),
		).resolves.toEqual([
			{ bankAccountId: null, active: true },
			{ bankAccountId: null, active: true },
		]);
		await expect(storedKeys()).resolves.toEqual([]);
		expect(logLines.join("")).toContain("bank credentials removed");
		expect(logLines.join("")).not.toContain(FIXTURE_SESSION_ID);
	});

	it("keeps the credentials when an attempt turns active after the banks were disconnected", async () => {
		await started();
		const service = interfaceDeps();
		const { db } = service;
		// The callback lands between the disconnections and the final deletion.
		const racing: BankConnectionDeps = {
			...service,
			db: {
				select: db.select.bind(db),
				selectDistinct: db.selectDistinct.bind(db),
				insert: db.insert.bind(db),
				delete: db.delete.bind(db),
				update: db.update.bind(db),
				transaction: async <T>(
					work: Parameters<typeof db.transaction<T>>[0],
					config?: Parameters<typeof db.transaction<T>>[1],
				) => {
					await db
						.update(bankConnections)
						.set({ status: "active" })
						.where(eq(bankConnections.status, "pending"));

					return db.transaction(work, config);
				},
			},
		};

		await expect(removeBankCredentials(racing)).rejects.toMatchObject({
			code: "BANK_CREDENTIALS_LOCKED",
		});
		await expect(rows()).resolves.toEqual([expect.objectContaining({ status: "active" })]);
		await expect(storedKeys()).resolves.toHaveLength(3);
	});

	it("answers SYNC_IN_PROGRESS while a sync holds a bank, removing nothing", async () => {
		const connection = await connected();
		await temp.db
			.update(bankConnections)
			.set({ syncStartedAt: NOW - MINUTE })
			.where(eq(bankConnections.id, connection.id));
		const requests = mockProvider();

		await expect(removeBankCredentials(interfaceDeps())).rejects.toMatchObject({
			code: "SYNC_IN_PROGRESS",
			status: 409,
		});
		expect(requests).toEqual([]);
		await expect(rows()).resolves.toHaveLength(1);
		await expect(storedKeys()).resolves.toHaveLength(3);
	});

	it("removes the credentials over a lease older than ten minutes", async () => {
		const { connection } = await linkedConnection();
		await temp.db
			.update(bankConnections)
			.set({ syncStartedAt: NOW - 11 * MINUTE })
			.where(eq(bankConnections.id, connection.id));
		mockProvider();

		await expect(removeBankCredentials(interfaceDeps())).resolves.toMatchObject({
			source: null,
		});
		await expect(rows()).resolves.toEqual([]);
		await expect(storedKeys()).resolves.toEqual([]);
	});

	it("refuses credentials the environment pins, removing nothing", async () => {
		await connected();
		const requests = mockProvider();

		await expect(removeBankCredentials(deps())).rejects.toMatchObject({
			code: "BANK_CREDENTIALS_FROM_ENVIRONMENT",
			status: 409,
		});
		expect(requests).toEqual([]);
		await expect(rows()).resolves.toHaveLength(1);
		await expect(storedKeys()).resolves.toHaveLength(3);
	});

	it("removes credentials that no longer decrypt, revoking nothing", async () => {
		await connected();
		await temp.db
			.update(settings)
			.set({ value: encrypt(Buffer.alloc(32, 0xcd), "a private key") })
			.where(eq(settings.key, PRIVATE_KEY_SETTING));
		const requests = mockProvider();

		await expect(removeBankCredentials(interfaceDeps())).resolves.toMatchObject({
			source: null,
		});
		expect(requests).toEqual([]);
		await expect(rows()).resolves.toEqual([]);
		await expect(storedKeys()).resolves.toEqual([]);
	});
});
