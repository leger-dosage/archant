import type { Quantity, TradePrice } from "@archant/data/decimals";
import {
	QUANTITY_UNIT,
	TRADE_PRICE_UNIT,
	scaledQuantity,
	scaledTradePrice,
} from "@archant/data/decimals";
import type { Micros } from "@archant/data/micros";
import { divideHalfEven } from "@archant/data/micros";
import type { MinorUnits } from "@archant/data/money";
import { toMinorUnits } from "@archant/data/money";

import { minorUnitsPerMajor, unsignedQuantity } from "../trades.ts";

export type PurchaseAverage = { quantity: bigint; value: bigint };

type Purchase = { quantity: Quantity; price: TradePrice; fee: MinorUnits };

/** A fee in minor units, in the units of a scaled quantity times a scaled price. */
const scaledFee = (fee: MinorUnits, currency: string) =>
	(BigInt(fee) * QUANTITY_UNIT * TRADE_PRICE_UNIT) / minorUnitsPerMajor(currency);

/**
 * Sure averages all positive purchases, including closed positions and the
 * entire snapshot day, each buy's fee in its cost since `251b7bc2d`.
 */
export function purchaseAverage(purchases: readonly Purchase[], currency: string): PurchaseAverage {
	return purchases.reduce<PurchaseAverage>(
		(sum, purchase) => {
			const quantity = scaledQuantity(purchase.quantity);
			return quantity <= 0n
				? sum
				: {
						quantity: sum.quantity + quantity,
						value:
							sum.value +
							quantity * scaledTradePrice(purchase.price) +
							scaledFee(purchase.fee, currency),
					};
		},
		{ quantity: 0n, value: 0n },
	);
}

/**
 * Policy A: snapshot basis first, otherwise the exact historical purchase
 * average. The sale's fee comes off its proceeds, as Sure's
 * `Trade#realized_gain_loss` since `251b7bc2d`.
 */
export function historicalSaleGain(
	sale: {
		quantity: Quantity;
		price: TradePrice;
		fee: MinorUnits;
		costBasis: Micros | null;
		costBasisLocked: boolean;
		purchases: readonly Purchase[] | PurchaseAverage;
	},
	currency: string,
): MinorUnits | null {
	const quantity = scaledQuantity(unsignedQuantity(sale.quantity));
	const proceeds = scaledTradePrice(sale.price);
	const fee = scaledFee(sale.fee, currency);
	let difference: bigint;
	let denominator = QUANTITY_UNIT * TRADE_PRICE_UNIT;
	if (sale.costBasis !== null && (sale.costBasis > 0 || sale.costBasisLocked)) {
		const cost = BigInt(sale.costBasis) * (TRADE_PRICE_UNIT / 1_000_000n);
		difference = quantity * (proceeds - cost) - fee;
	} else {
		const average =
			"value" in sale.purchases ? sale.purchases : purchaseAverage(sale.purchases, currency);
		if (average.quantity === 0n) {
			return null;
		}
		difference = (quantity * proceeds - fee) * average.quantity - quantity * average.value;
		denominator *= average.quantity;
	}
	return toMinorUnits(
		Number(divideHalfEven(difference * minorUnitsPerMajor(currency), denominator)),
	);
}
