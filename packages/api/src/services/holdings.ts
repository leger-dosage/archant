import type { IsoDate } from "../domain/dates.ts";
import type { CostBasisInput, RemapBody } from "../schemas/holdings.ts";
import type { ServiceDeps } from "./deps.ts";
import type { CurrentHolding, LastHeldHolding } from "./ledger/holdings.ts";

import { and, eq, inArray } from "drizzle-orm";

import { holdsSecurities } from "@archant/data/account-types";
import type { Micros } from "@archant/data/micros";
import { formatMicros } from "@archant/data/micros";
import type { MinorUnits } from "@archant/data/money";
import { toMinorUnits } from "@archant/data/money";
import { accounts } from "@archant/data/schema/accounts";

import { today } from "../domain/dates.ts";
import { positionFigures, weightOf } from "../domain/holdings/positions.ts";
import { validationError } from "../lib/zod-error.ts";
import { costBasisSchema } from "../schemas/holdings.ts";
import { accountScope, requireAccount } from "./account-access.ts";
import { getAccount } from "./accounts.ts";
import { balanceOn } from "./ledger/balances.ts";
import {
	currentHoldings,
	deletePosition as deleteLedgerPosition,
	lastHeldHoldings,
	lockCostBasis,
	notHeld,
	remapPosition as remapLedgerPosition,
	unlockCostBasis as unlockLedgerCostBasis,
} from "./ledger/holdings.ts";
import { idsNamed } from "./names.ts";
import { getReportingCurrency } from "./settings.ts";

/**
 * One position as the API answers it, Sure's holding row: quantities, prices
 * and percentages as plain decimal strings, amounts in minor units of the
 * account's currency.
 */
export type PositionData = {
	security: CurrentHolding["security"];
	quantity: string;
	/** Per unit, in the account's currency. */
	price: string;
	priceDate: IsoDate;
	/** The value: `quantity × price`. */
	amount: MinorUnits;
	/** « PRU », per unit: the lock's when `costBasisLocked`. */
	costBasis: string | null;
	costBasisLocked: boolean;
	bookValue: MinorUnits | null;
	/** « +/- value latente ». */
	gain: MinorUnits | null;
	/** Percent of the book value. */
	gainPercent: string | null;
	/**
	 * Percent of the largest of `total`, the positions' total and its own
	 * value; `null` when none is above zero.
	 */
	weight: string | null;
};

export type HoldingsData = {
	accountId: string;
	currency: string;
	/** The holdings' day; `null` for an account that has never traded. */
	date: IsoDate | null;
	/** By value, then name. */
	positions: PositionData[];
	cash: MinorUnits;
	cashWeight: string | null;
	/** `cash` plus every position's value: the account's balance. */
	total: MinorUnits;
};

const percent = (value: Micros | null) => (value === null ? null : formatMicros(value));

/**
 * The positions of an account today, in `APP_TIMEZONE`, as Sure's holdings
 * table: each security held with its weight, its « PRU », its value and its
 * gain, then the cash. Any account answers; one that has never traded holds
 * nothing and its balance is all cash.
 */
export async function listPositions(deps: ServiceDeps, accountId: string): Promise<HoldingsData> {
	await requireAccount(deps, accountId, "read");
	const account = await getAccount(deps, accountId);
	const held = await currentHoldings(deps.db, accountId, today(deps.timeZone));
	const holdingsTotal = held.holdings.reduce((sum, holding) => sum + holding.amount, 0);
	const total = toMinorUnits(holdingsTotal + Number(held.cash));

	return {
		accountId,
		currency: account.currency,
		date: held.date,
		positions: held.holdings.map((holding) => {
			// Sure's `Holding#weight` since `9b5b97679`: never over less than the
			// holdings, so cash below zero cannot push a weight past 100 %.
			const denominator = toMinorUnits(Math.max(total, holdingsTotal, holding.amount));
			const figures = positionFigures(holding, denominator, account.currency);

			return {
				security: holding.security,
				quantity: holding.quantity,
				price: formatMicros(holding.price),
				priceDate: holding.priceDate,
				amount: holding.amount,
				costBasis: holding.costBasis === null ? null : formatMicros(holding.costBasis),
				costBasisLocked: holding.costBasisLocked,
				bookValue: figures.bookValue,
				gain: figures.gain,
				gainPercent: percent(figures.gainPercent),
				weight: percent(figures.weight),
			};
		}),
		cash: held.cash,
		cashWeight: percent(weightOf(held.cash, total)),
		total,
	};
}

/** Which holdings `listHoldings` reads: every one when nothing is given. */
export type HoldingsFilter = {
	accountIds?: readonly string[] | undefined;
	/** Exact account names, as Sure's `accounts`; an id and a name narrow each other. */
	accountNames?: readonly string[] | undefined;
	/** Tickers, case aside: Archant stores them upper-cased. */
	tickers?: readonly string[] | undefined;
};

/** A security's last held row on an account, with the account and its balance today. */
type AccountHolding = Omit<LastHeldHolding, "accountId"> & {
	account: { id: string; name: string; currency: string };
	/** The account's balance today, Sure's `account.balance`. */
	balance: MinorUnits;
	/** The value of what the account holds today, Sure's `Account#current_holdings_total`. */
	holdingsTotal: MinorUnits;
};

export type HoldingsAcrossAccounts = {
	/** By value, largest first, then security name and account name. */
	holdings: AccountHolding[];
	currency: string;
	/** The value of the listed holdings of accounts in the reporting currency. */
	totalValue: MinorUnits;
};

const byName = new Intl.Collator("fr", { sensitivity: "base", numeric: true });

/**
 * Each security's last held row on every active investment or crypto
 * account, as Sure's `get_holdings` reads its accounts' holdings: a security
 * sold out stays listed at its last quantity. An inactive account is left
 * out, as Sure keeps to visible accounts; one excluded from reports is not,
 * as Sure's is not either. The total sums what is listed, sold-out rows
 * included, as Sure sums its query, but the reporting currency's alone:
 * there are no exchange rates to add the others (AD-6).
 */
export async function listHoldings(
	deps: ServiceDeps,
	filter: HoldingsFilter,
): Promise<HoldingsAcrossAccounts> {
	const currency = await getReportingCurrency(deps.db);
	const day = today(deps.timeZone);
	const named = await idsNamed(deps, "accounts", filter.accountNames);
	const ids = [filter.accountIds, named].filter((list) => list !== undefined);
	const rows = (
		await deps.db
			.select({
				id: accounts.id,
				name: accounts.name,
				type: accounts.type,
				currency: accounts.currency,
			})
			.from(accounts)
			.where(
				and(
					accountScope(deps),
					eq(accounts.active, true),
					...ids.map((list) => inArray(accounts.id, [...list])),
				),
			)
	)
		.filter((account) => holdsSecurities(account.type))
		.map(({ type: _type, ...account }) => account);
	const tickers =
		filter.tickers === undefined
			? undefined
			: new Set(filter.tickers.map((ticker) => ticker.trim().toUpperCase()));
	// Each account with its balance and its holdings' value today, which
	// Sure's `Holding#weight` divides by the larger of.
	const byId = new Map(
		await Promise.all(
			rows.map(async (account) => {
				const [balance, current] = await Promise.all([
					balanceOn(deps, account.id, day),
					currentHoldings(deps.db, account.id, day),
				]);

				return [
					account.id,
					{
						account,
						balance: balance?.amount ?? toMinorUnits(0),
						holdingsTotal: toMinorUnits(
							current.holdings.reduce((sum, holding) => sum + holding.amount, 0),
						),
					},
				] as const;
			}),
		),
	);
	const held = (
		await lastHeldHoldings(
			deps.db,
			rows.map((account) => account.id),
			day,
		)
	).flatMap(({ accountId, ...holding }) => {
		const owner = byId.get(accountId);
		const kept =
			tickers === undefined ||
			(holding.security.ticker !== null && tickers.has(holding.security.ticker));

		return owner === undefined || !kept ? [] : [{ ...holding, ...owner }];
	});
	const holdings = held.toSorted(
		(a, b) =>
			b.amount - a.amount ||
			byName.compare(a.security.name, b.security.name) ||
			byName.compare(a.account.name, b.account.name) ||
			a.account.id.localeCompare(b.account.id),
	);

	return {
		holdings,
		currency,
		totalValue: toMinorUnits(
			holdings
				.filter((holding) => holding.account.currency === currency)
				.reduce((sum, holding) => sum + holding.amount, 0),
		),
	};
}

/** The account's position in `securityId` today. */
async function positionOf(
	deps: ServiceDeps,
	accountId: string,
	securityId: string,
): Promise<PositionData> {
	const { positions } = await listPositions(deps, accountId);
	const position = positions.find(({ security }) => security.id === securityId);

	if (position === undefined) {
		throw notHeld();
	}

	return position;
}

/**
 * Sets a position's cost basis by hand and locks it, as Sure's holding
 * drawer, on the user's behalf. Answers the position.
 */
export async function setCostBasis(
	deps: ServiceDeps,
	accountId: string,
	securityId: string,
	input: CostBasisInput,
): Promise<PositionData> {
	await requireAccount(deps, accountId, "edit");
	const parsed = costBasisSchema.safeParse(input);

	if (!parsed.success) {
		throw validationError(parsed.error);
	}

	await lockCostBasis(deps, accountId, securityId, parsed.data.costBasis, { origin: "user" });

	return positionOf(deps, accountId, securityId);
}

/** Unlocks a position's cost basis, the calculated one back. Answers the position. */
export async function unlockCostBasis(
	deps: ServiceDeps,
	accountId: string,
	securityId: string,
): Promise<PositionData> {
	await requireAccount(deps, accountId, "edit");
	await unlockLedgerCostBasis(deps, accountId, securityId, { origin: "user" });

	return positionOf(deps, accountId, securityId);
}

/**
 * Deletes a position and every trade of its security on the account, as
 * Sure's holding drawer, on the user's behalf. Answers the security's id.
 */
export async function deletePosition(
	deps: ServiceDeps,
	accountId: string,
	securityId: string,
): Promise<{ securityId: string }> {
	await requireAccount(deps, accountId, "edit");
	await deleteLedgerPosition(deps, accountId, securityId, { origin: "user" });

	return { securityId };
}

/**
 * Moves a position's trades to another security, as Sure's holding drawer,
 * on the user's behalf. Answers the security they are now in.
 */
export async function remapPosition(
	deps: ServiceDeps,
	accountId: string,
	securityId: string,
	body: RemapBody,
): Promise<{ securityId: string }> {
	await requireAccount(deps, accountId, "edit");
	return remapLedgerPosition(deps, accountId, securityId, body.security);
}
