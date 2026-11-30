import type { Auth } from "../../services/auth.ts";
import type { Context } from "hono";

import { createMiddleware } from "hono/factory";

import { AppError } from "../../lib/errors.ts";

/**
 * Routes a visitor without a session may reach: Better Auth's own, setup,
 * the health check (Story 3.3), the scheduled sync, which carries its own
 * secret instead (Epic 10), `/api/mcp`, which takes an assistant's token
 * and never a session (AD-19), and an invitation's preview and acceptance,
 * which take the link's token (AD-21).
 */
const PUBLIC_PREFIXES = ["/api/auth/"];
const PUBLIC_PATHS = new Set([
	"/api/auth",
	"/api/setup",
	"/api/password-reset",
	"/api/sign-in-options",
	"/api/health",
	"/api/sync",
	"/api/mcp",
	"/api/invitations/preview",
	"/api/invitations/accept",
]);

export function isPublicPath(path: string): boolean {
	return PUBLIC_PATHS.has(path) || PUBLIC_PREFIXES.some((prefix) => path.startsWith(prefix));
}

/** The signed-in user, as Better Auth reads it from the session. */
type SessionUser = Auth["$Infer"]["Session"]["user"];
type RequestUser = Pick<SessionUser, "id" | "email" | "role">;

/**
 * What `requireSession` leaves on the context: the user, read by
 * `requireRole`. Optional, since a public path passes without one.
 */
export type SessionEnv = {
	Variables: { user?: RequestUser; authType?: "session" | "api-key" };
};

const unauthorized = () => new AppError("UNAUTHORIZED", "Sign in to continue.");

export type ApiTokenOwnerResolver = (userId: string) => Promise<RequestUser | null>;

/** A supplied Authorization header must be a valid Bearer credential, never a cookie fallback. */
async function authenticateBearer(
	c: Context<SessionEnv>,
	auth: Auth,
	resolveOwner: ApiTokenOwnerResolver | undefined,
): Promise<boolean> {
	const authorization = c.req.header("authorization");

	if (authorization === undefined) {
		return false;
	}

	const match = /^Bearer\s+(\S+)$/iu.exec(authorization.trim());

	if (match?.[1] === undefined) {
		throw unauthorized();
	}

	const verification = await auth.api.verifyApiKey({ body: { key: match[1] } });

	if (!verification.valid || verification.key === null) {
		throw unauthorized();
	}

	const user = await resolveOwner?.(verification.key.referenceId);

	// The current admin role is read from the household database on every request.
	if (user === null || user === undefined || user.role !== "admin") {
		throw unauthorized();
	}

	c.set("user", user);
	c.set("authType", "api-key");
	return true;
}

/** Resolves a machine principal before CSRF, so only a valid key can skip browser CSRF state. */
export function authenticateBearerBeforeCsrf(auth: Auth, resolveOwner: ApiTokenOwnerResolver) {
	return createMiddleware<SessionEnv>(async (c, next) => {
		if (!isPublicPath(c.req.path)) {
			await authenticateBearer(c, auth, resolveOwner);
		}

		await next();
	});
}

/**
 * The one session check (AD-13), in front of every `/api` route, unknown
 * ones included, so a missing route reveals nothing without a session. An API
 * token is considered only on ordinary household routes; `always` is reserved
 * for Better Auth paths which continue to require a browser session.
 */
export function requireSession(
	auth: Auth,
	{
		always = false,
		resolveApiTokenOwner,
	}: { always?: boolean; resolveApiTokenOwner?: ApiTokenOwnerResolver } = {},
) {
	return createMiddleware<SessionEnv>(async (c, next) => {
		if (!always && isPublicPath(c.req.path)) {
			await next();
			return;
		}

		if (!always && c.get("authType") === "api-key") {
			await next();
			return;
		}

		if (!always && (await authenticateBearer(c, auth, resolveApiTokenOwner))) {
			await next();
			return;
		}

		const { headers, response: session } = await auth.api.getSession({
			headers: c.req.raw.headers,
			query: { disableRefresh: always },
			returnHeaders: true,
		});

		if (session === null) {
			throw unauthorized();
		}

		c.set("user", session.user);
		c.set("authType", "session");

		// Better Auth extends a session older than a day and re-sends its cookie.
		// Dropped, a tab used daily without a reload would still be signed out
		// when the first cookie expires, seven days after signing in.
		for (const cookie of headers.getSetCookie()) {
			c.header("set-cookie", cookie, { append: true });
		}

		await next();
	});
}
