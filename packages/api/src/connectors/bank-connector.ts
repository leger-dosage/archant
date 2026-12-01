import type { BalanceContext } from "../domain/balances/balance-context.ts";
import type { PendingAmount, PendingCounted } from "../domain/balances/posted-balance.ts";
import type { IsoDate } from "../domain/dates.ts";
import type { ParsedStatement } from "../domain/statement.ts";

import type { Locale } from "@archant/data/locales";
import type { CurrencyCode, MinorUnits } from "@archant/data/money";
import type { BankConnectorId } from "@archant/data/schema/bank-connections";

import { AppError } from "../lib/errors.ts";

/** A bank as the provider lists it for one country. */
export type Institution = {
	name: string;
	/** ISO 3166-1 alpha-2. */
	country: string;
	logo: string | null;
	bic: string | null;
	/** The longest consent the bank grants, in seconds; `null` when it says nothing. */
	maximumConsentValidity: number | null;
	/**
	 * The PSU headers the bank requires on data calls, as the provider lists
	 * them, such as `psu-ip-address`; empty when it names none.
	 */
	requiredPsuHeaders: string[];
};

/**
 * What a data call may tell the bank about the user, Sure's
 * `build_psu_headers` inputs: the headers the bank requires and the
 * browser's address stored at the latest start or callback.
 */
export type PsuContext = { requiredHeaders: readonly string[]; ipAddress: string | null };

/** No PSU header at all: the context of a bank that requires none. */
export const NO_PSU: PsuContext = { requiredHeaders: [], ipAddress: null };

type AuthorizationRequest = {
	institution: Institution;
	/** Opaque, single use; the provider hands it back on the callback. */
	state: string;
	/** Where the bank sends the browser back, registered with the provider. */
	redirectUrl: string;
};

/** An account the bank shares under a session, with nothing that identifies its holder. */
export type BankAccountRef = {
	/** Scoped to the session: the reference every data call takes. */
	uid: string;
	/** Stable across sessions: what a renewed consent's accounts are matched on. */
	identificationHash: string;
	name: string;
	/** The last four characters of the IBAN; the rest never leaves the connector. */
	ibanLast4: string | null;
	/** `null` when the bank gave none usable, such as `XXX`: the service picks one. */
	currency: CurrencyCode | null;
	/** ISO 20022 cash account type, such as `CACC`, upper-cased. */
	cashAccountType: string | null;
	/** A card's limit as the bank lists it, in the currency it names; `null` when none or unreadable. */
	creditLimit: { amount: MinorUnits; currency: CurrencyCode } | null;
};

/** An open session: a bearer credential for the account data until the consent ends. */
type BankSession = {
	sessionId: string;
	/** Epoch milliseconds. */
	consentExpiresAt: number;
	/** The accounts the user shared, which the provider lists only here. */
	accounts: BankAccountRef[];
	/**
	 * The accounts left out because they could not be read, and the distinct
	 * paths of their failing fields, such as `uid`: never a value.
	 */
	dropped: { count: number; fields: string[] };
};

/**
 * A bank's balance as it prints it: signed, never converted to a stored
 * balance (AD-5). No day: the ledger dates it today whatever day the bank
 * says it describes, as Sure's `set_current_balance` (AD-18).
 * `otherCurrencies` counts the non-zero balances left out because they are
 * in another currency, a count the service may log, never an amount.
 */
export type BankBalance = {
	amount: MinorUnits;
	currency: CurrencyCode;
	otherCurrencies: number;
	pendingCounted: PendingCounted;
};

/**
 * An account's lines as a bank connector reads them, without a balance: the
 * sync reads that apart, so a balance failure never costs the lines.
 */
export type BankStatement = Omit<ParsedStatement, "balance"> & {
	/**
	 * The latest start a page was accepted from: the one asked for, or a later
	 * one when the bank refused that period. Lines are kept from the start
	 * asked for; the sync only logs a window shortened this way.
	 */
	from: IsoDate;
	/**
	 * The 400 or 422, no refused period, that ended the read after its first
	 * page, as Sure's
	 * importer keeps the pages read; `null` when every page came back.
	 */
	cutShort: ProviderFailure | null;
	/**
	 * The pending lines the bank lists right now, Sure's
	 * `pending_rows_by_account`: each one kept once, a settled one left out,
	 * whatever its date, since the bank's balance counts every one of them.
	 * Empty when pending lines are not asked for. A line whose amount does
	 * not read is left out.
	 */
	pending: PendingAmount[];
	/**
	 * Whether `pending` holds every pending line, as Sure's
	 * `pending_set_incomplete` does not: false with pending lines off, or
	 * when the read was cut short, met a repeated key or reached the page
	 * limit.
	 */
	pendingComplete: boolean;
};

/**
 * A bank aggregator behind the connector port (AD-3). Like a file source it
 * never touches the database: the service stores what it returns.
 */
export type BankConnector = {
	id: BankConnectorId;
	/**
	 * The application the credentials sign for, as the provider knows it:
	 * a refused pair throws with its HTTP status, before anything is saved.
	 */
	describeApplication: () => Promise<{ redirectUrls: string[] }>;
	listInstitutions: (country: string) => Promise<Institution[]>;
	/** The URL of the bank's consent page. */
	startAuthorization: (request: AuthorizationRequest) => Promise<{ url: string }>;
	/** Trades the callback's `code` for a session. */
	completeAuthorization: (code: string) => Promise<BankSession>;
	/**
	 * Ends a session at the provider, Sure's `revoke_session`: the bank stops
	 * sharing the accounts under it.
	 */
	revokeAuthorization: (sessionId: string) => Promise<void>;
	/**
	 * Reads a session at the provider, Sure's `get_session`: when its consent
	 * ends, `null` when the answer does not say. A refused session throws
	 * with its HTTP status, a 401 or a 404 when the bank or the user revoked it.
	 */
	readSession: (sessionId: string) => Promise<{ consentExpiresAt: number | null }>;
	/**
	 * The account's current balance (AD-18), Sure's choice: among the
	 * balances in `currency`, else in the first currency listed, the first
	 * of its booked then available types, available first for a card read
	 * as available credit, a strictly fresher one beating a closing booked
	 * balance or a period's boundary, a type listed twice settled by
	 * `context`, else the first balance; `null` when the bank lists none.
	 * `psu` carries the PSU headers the bank requires, when they can all be
	 * sent.
	 */
	fetchBalance: (
		uid: string,
		currency: CurrencyCode | null,
		psu?: PsuContext,
		context?: BalanceContext,
	) => Promise<BankBalance | null>;
	/**
	 * The account's booked and pending lines dated `since` or later, every
	 * page, a line the bank lists twice kept once. A page whose period the
	 * bank refuses is asked again from the start it suggests, else for a
	 * shorter window ending `today`. A 400 or 422 after the first page that
	 * is no refused period ends the read with the pages read and says so in
	 * `cutShort`; any other failure throws. A line it cannot read goes to `rejected`; a cancelled or
	 * informational one is left out. `knownMerchants`, the household's
	 * merchant names, name a line and its merchant where the bank's text
	 * holds one. With `includePending` false, Sure's `syncs_include_pending`
	 * turned off, only booked lines are asked for, and a pending one the bank
	 * returns all the same is left out. `psu` as for `fetchBalance`, on every
	 * page. `locale`, the household's, names a line the bank leaves unnamed.
	 */
	fetchStatement: (
		uid: string,
		since: IsoDate,
		today: IsoDate,
		knownMerchants: readonly string[],
		includePending: boolean,
		psu?: PsuContext,
		locale?: Locale,
	) => Promise<BankStatement>;
};

/** What a log line may say about a provider failure: numbers and a code, never a payload. */
export type ProviderFailure = {
	/** The provider's HTTP status, `null` when no response came back. */
	status: number | null;
	/** The provider's own error code, such as `REDIRECT_URI_NOT_ALLOWED`. */
	providerCode: string | null;
};

/**
 * A sanitised provider failure. The API answers with the `AppError` part;
 * the service logs `failure` with the connection id.
 */
export class BankProviderError extends AppError {
	readonly failure: ProviderFailure;

	constructor(
		code: "BANK_PROVIDER_ERROR" | "BANK_REDIRECT_NOT_ALLOWED",
		message: string,
		failure: ProviderFailure,
		params?: Record<string, string>,
	) {
		super(code, message, undefined, params);
		this.name = "BankProviderError";
		this.failure = failure;
	}
}
