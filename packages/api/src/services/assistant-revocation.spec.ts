import type { TempDatabase } from "../testing/temp-database.ts";

import { afterEach, describe, expect, it } from "vitest";

import { users } from "@archant/data/schema/auth";
import { oauthAccessTokens, oauthConsents, oauthRefreshTokens } from "@archant/data/schema/oauth";

import { createLogger } from "../lib/logger.ts";
import { connect, mcp, refresh, registerClient } from "../testing/assistant.ts";
import {
	ADMIN,
	TEST_ORIGIN,
	TEST_SECRET,
	buildTestApp,
	setUpAndSignIn,
	withSession,
} from "../testing/auth.ts";
import { createTempDatabase } from "../testing/temp-database.ts";
import { authenticateApiKey, createApiKey } from "./api-keys.ts";
import { createAuth } from "./auth.ts";
import { resetPassword } from "./password.ts";

const NEW_PASSWORD = "un tout autre mot de passe";

let temp: TempDatabase | undefined;
let peers = 0;

/**
 * An administrator with one connected assistant. Each test has its own client
 * address: Better Auth's sign-in rule allows three attempts per ten seconds
 * for one address, and the rate limits live in each test's own database.
 */
async function connectedAssistant() {
	temp = await createTempDatabase();
	peers += 1;
	const links: URL[] = [];
	const auth = createAuth({
		db: temp.db,
		secret: TEST_SECRET,
		baseURL: TEST_ORIGIN,
		trustedProxies: [],
		logger: createLogger("silent"),
		sendPasswordReset: async (_email: string, url: URL) => void links.push(url),
		fetchClientMetadataResource: async () => {
			throw new Error("No test reaches the network.");
		},
	});
	const bare = buildTestApp(temp.db, createLogger("silent"), auth, {
		peer: `198.51.100.${peers}`,
	});
	const cookie = await setUpAndSignIn(bare);
	const signedIn = withSession(bare, cookie);
	const clientId = await registerClient(bare);
	const tokens = await connect(signedIn, bare, clientId);
	const post = (path: string, body: Record<string, unknown>, sessionCookie?: string) =>
		bare.request(`/api/auth/${path}`, {
			method: "POST",
			headers: {
				origin: TEST_ORIGIN,
				"content-type": "application/json",
				...(sessionCookie === undefined ? {} : { cookie: sessionCookie }),
			},
			body: JSON.stringify(body),
		});

	return { db: temp.db, auth, bare, cookie, clientId, tokens, links, post };
}

type Connected = Awaited<ReturnType<typeof connectedAssistant>>;

async function grantsLeft({ db }: Connected) {
	return {
		consents: (await db.select().from(oauthConsents)).length,
		accessTokens: (await db.select().from(oauthAccessTokens)).length,
		refreshTokens: (await db.select().from(oauthRefreshTokens)).length,
	};
}

/** The assistant is gone: no consent nor token is left, and neither of its tokens works. */
async function expectRevoked(connected: Connected) {
	const { bare, clientId, tokens } = connected;

	expect(await grantsLeft(connected)).toEqual({ consents: 0, accessTokens: 0, refreshTokens: 0 });
	expect((await mcp(bare, tokens.access_token, "tools/list")).status).toBe(401);
	await expect(refresh(bare, clientId, tokens.refresh_token)).resolves.toMatchObject({
		status: 400,
	});
}

afterEach(async () => {
	await temp?.dispose();
	temp = undefined;
});

describe("a password change", () => {
	it("disconnects every assistant of the user in « Sécurité »", async () => {
		const connected = await connectedAssistant();
		expect((await mcp(connected.bare, connected.tokens.access_token, "tools/list")).status).toBe(
			200,
		);

		const change = await connected.post(
			"change-password",
			{ currentPassword: ADMIN.password, newPassword: NEW_PASSWORD, revokeOtherSessions: true },
			connected.cookie,
		);

		expect(change.status).toBe(200);
		await expectRevoked(connected);
	});

	it("keeps the user's API keys, as Sure", async () => {
		const connected = await connectedAssistant();
		const db = temp?.db;
		const user = await db?.select({ id: users.id }).from(users).get();

		if (db === undefined || user === undefined) {
			throw new Error("No administrator.");
		}

		const { key } = await createApiKey({ db }, user.id, { name: "Script", scope: "read" });

		const change = await connected.post(
			"change-password",
			{ currentPassword: ADMIN.password, newPassword: NEW_PASSWORD, revokeOtherSessions: true },
			connected.cookie,
		);

		expect(change.status).toBe(200);
		await expect(authenticateApiKey({ db }, key)).resolves.toEqual({
			userId: user.id,
			scope: "read",
		});
	});

	it("keeps every assistant when the current password is wrong", async () => {
		const connected = await connectedAssistant();

		const change = await connected.post(
			"change-password",
			{ currentPassword: "pas le bon mot de passe", newPassword: NEW_PASSWORD },
			connected.cookie,
		);

		expect(change.status).toBe(400);
		expect(await grantsLeft(connected)).toEqual({
			consents: 1,
			accessTokens: 0,
			refreshTokens: 1,
		});
		expect((await mcp(connected.bare, connected.tokens.access_token, "tools/list")).status).toBe(
			200,
		);
	});

	it("disconnects every assistant through a reset link sent by email", async () => {
		const connected = await connectedAssistant();
		expect((await connected.post("request-password-reset", { email: ADMIN.email })).status).toBe(
			200,
		);
		const token = new URLSearchParams(connected.links[0]?.hash.slice(1)).get("token") ?? "";

		const reset = await connected.post("reset-password", { token, newPassword: NEW_PASSWORD });

		expect(reset.status).toBe(200);
		await expectRevoked(connected);
	});

	it("disconnects every assistant through `pnpm api reset-password`", async () => {
		const connected = await connectedAssistant();

		await resetPassword({ auth: connected.auth }, ADMIN.email, NEW_PASSWORD);

		await expectRevoked(connected);
	});
});

describe("a token issued during a password change", () => {
	it("is deleted once issued, when the change disconnected its assistant first", async () => {
		const connected = await connectedAssistant();
		// A refresh that checked its token just before the change, and stores
		// the next one just after it: the consent is gone, the token still there.
		await connected.db.delete(oauthConsents);

		const late = await refresh(connected.bare, connected.clientId, connected.tokens.refresh_token);

		expect(late.status).toBe(200);
		expect(await grantsLeft(connected)).toEqual({ consents: 0, accessTokens: 0, refreshTokens: 0 });
	});
});
