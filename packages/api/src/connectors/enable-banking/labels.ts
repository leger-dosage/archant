import type { transactionSchema } from "./schemas.ts";
import type { z } from "zod";

import type { Locale } from "@archant/data/locales";
import { MERCHANT_NAME_MAX_LENGTH } from "@archant/data/name-limits";

import { IMPORT_LABELS } from "../../lib/import-labels.ts";
import { LABEL_MAX_LENGTH } from "../../schemas/transactions.ts";

type Line = z.output<typeof transactionSchema>;

/** By code points, so an emoji at the limit is never cut in half. */
export const capped = (value: string, length: number) =>
	Array.from(value).slice(0, length).join("");

/** Rails' `truncate(100)`: 97 code points and `...` when longer. */
function truncated(value: string): string {
	return Array.from(value).length > 100 ? `${capped(value, 97)}...` : value;
}

/**
 * Sure's `PAYMENT_PROCESSOR_PREFIX`: small-merchant card terminals that put
 * their own name before the payee's.
 */
const PAYMENT_PROCESSOR_PREFIX = /^(?:SUMUP|SQ|IZETTLE|ZETTLE|PAYPAL)\s*\*\s*/i;

/**
 * Sure's `WALLET_PREFIX`: how the card was presented, not who was paid. Left
 * in, a household that once bought from Apple would see every Apple Pay
 * payment named and filed after Apple.
 */
const WALLET_PREFIX = /^(?:apple|google|samsung)\s+pay\s*:\s*/i;

/**
 * Sure's `technical_remittance_line?`: a terminal booking line such as
 * « POS 45,13 AT D6 31.07. 10:27 ». The keyword and amount and the trailing
 * date and time must both be there: either alone matches real descriptors.
 */
const TECHNICAL_LINE = /^(?:POS|ATM)\s+\d+[.,]\d{2}\b.*\d{1,2}[./]\d{1,2}\.?\s+\d{2}:\d{2}$/i;

/** Sure's `technical_card_counterparty?`: Wise's `CARD-<digits>` placeholder. */
const CARD_PLACEHOLDER = /^CARD-\d+$/i;

/**
 * Sure's `MIN_KNOWN_MERCHANT_MATCH_LENGTH`: a two-letter name such as « IT »
 * would otherwise match inside « NAME IT ».
 */
const MIN_KNOWN_MERCHANT_LENGTH = 3;

/**
 * Sure's `REFERENCE_LINE`: a remittance line that is only a labelled
 * reference, « Reference 0394676 » or « OCR: 4711 », which names no payee.
 */
const REFERENCE_LINE =
	/^(?:ref(?:erence|erens)?|invoice|faktura|ocr)\b\.?\s*(?:no\.?|nr\.?|number)?\s*[:#]?\s*(?=\S*\d)[\w/-]+$/i;

/** Sure's `SPACED_MASKED_CARD`: « 474836 XXXXXX 6879 », whose mask would pass as letters. */
const SPACED_MASKED_CARD = /^\d{4,6}\s+[x*]{4,8}\s+\d{4}$/i;

/** Sure's `MASKED_CARD_DESCRIPTOR`: « 474836xxxxxx6879 003015315475 », a card, not a payee. */
const MASKED_CARD = /^\d{4,6}[x*]{4,8}\d{4}(?:\s+\d+)?$/i;

const isCardPlaceholder = (value: string | null) =>
	value !== null && CARD_PLACEHOLDER.test(value.trim());

const escaped = (value: string) => value.replaceAll(/[\\^$.*+?()[\]{}|/]/g, String.raw`\$&`);

/**
 * Sure's `matched_known_merchant_name`: the longest known name found in
 * `line` as a whole word, case aside, as stored. Lookarounds rather than
 * `\b`, which never fires after a name ending in punctuation.
 */
function knownMerchantIn(
	line: string,
	knownMerchants: readonly string[],
	holders: readonly string[],
): string | null {
	let best: string | null = null;

	for (const name of knownMerchants) {
		const length = Array.from(name).length;

		if (
			length < MIN_KNOWN_MERCHANT_LENGTH ||
			isHolder(name, holders) ||
			(best !== null && length <= Array.from(best).length)
		) {
			continue;
		}

		const word = new RegExp(
			`(?<![\\p{L}\\p{M}\\p{Nd}_])${escaped(name)}(?![\\p{L}\\p{M}\\p{Nd}_])`,
			"iu",
		);

		if (word.test(line)) {
			best = name;
		}
	}

	return best;
}

/** Sure's `casecmp?`. */
const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

const isHolder = (value: string, holders: readonly string[]) =>
	holders.some((holder) => sameName(holder, value));

/**
 * Sure's `account_holder_names`, from the line alone: its own side, the
 * debtor of a debit, the creditor of a credit. Some banks end a card
 * payment's remittance with the holder's name, which a transfer between the
 * holder's own accounts makes a known merchant: the holder is never the
 * payee. Sure also reads the account's `name`, which the port never carries.
 */
function holdersOf(line: Line, debit: boolean): string[] {
	const own = (debit ? line.debtor : line.creditor)?.name?.trim() ?? "";

	return own === "" ? [] : [own];
}

/** The remittance lines, each without its wallet prefix, blank ones dropped. */
const remittanceLines = (line: Line) =>
	line.remittance_information
		.map((value) => value.trim().replace(WALLET_PREFIX, "").trim())
		.filter((value) => value !== "");

/** Sure's `strip_payment_processor_prefix`: the whole line when nothing else is left. */
const withoutProcessor = (value: string) =>
	value.replace(PAYMENT_PROCESSOR_PREFIX, "").trim() || value;

/**
 * Sure's `primary_remittance_information`: the first remittance line that is
 * no terminal booking line, its wallet prefix gone; then the known merchant
 * it names, else the line without its card-terminal prefix. A line that is
 * the holder's name stays whole, so a known merchant matching part of it is
 * never picked out. `null` without remittance.
 */
export function primaryRemittance(
	line: Line,
	knownMerchants: readonly string[],
	holders: readonly string[] = [],
): string | null {
	const lines = remittanceLines(line);
	const descriptive = lines.find((value) => !TECHNICAL_LINE.test(value)) ?? lines[0];

	if (descriptive === undefined) {
		return null;
	}

	const cleaned = withoutProcessor(descriptive);

	return isHolder(cleaned, holders)
		? cleaned
		: (knownMerchantIn(descriptive, knownMerchants, holders) ?? cleaned);
}

/**
 * Sure's `descriptive_remittance_name`: the first remittance line naming a
 * payee, neither a terminal booking line, a masked card nor the holder; the
 * known merchant it names, which a short name such as « H&M » may be, else
 * the line when it reads as a name: at least three letters, and no labelled
 * reference nor spaced masked card. `null` when no line does.
 */
function descriptivePayee(
	line: Line,
	knownMerchants: readonly string[],
	holders: readonly string[],
): string | null {
	for (const value of remittanceLines(line)) {
		const cleaned = withoutProcessor(value);

		if (TECHNICAL_LINE.test(cleaned) || MASKED_CARD.test(cleaned) || isHolder(cleaned, holders)) {
			continue;
		}

		const known = knownMerchantIn(cleaned, knownMerchants, holders);

		if (known !== null) {
			return known;
		}

		if (
			!REFERENCE_LINE.test(cleaned) &&
			!SPACED_MASKED_CARD.test(cleaned) &&
			(cleaned.match(/\p{L}/gu)?.length ?? 0) >= 3
		) {
			return cleaned;
		}
	}

	return null;
}

/** The other side of the line: the creditor of a debit, the debtor of a credit. */
const counterpartyOf = (line: Line, debit: boolean) =>
	(debit ? line.creditor : line.debtor)?.name ?? null;

/**
 * Sure's `EnableBankingEntry::Processor#name`: the readable counterparty;
 * for a `CARD-` placeholder, the remittance; a descriptive payee from the
 * remittance, followed by the bank's code description when it differs, as
 * « RACKSTA KROG - Card purchase », since that description is the
 * operation's type, not who was paid; the description; the remittance; else
 * the direction.
 */
export function labelOf(
	line: Line,
	debit: boolean,
	knownMerchants: readonly string[],
	locale: Locale = "fr",
): string {
	const counterparty = counterpartyOf(line, debit);
	const card = isCardPlaceholder(counterparty);
	const holders = holdersOf(line, debit);
	const remittance = primaryRemittance(line, knownMerchants, holders);

	return capped(
		(card ? null : counterparty) ??
			(card && remittance !== null ? truncated(remittance) : null) ??
			payeeLabel(line, knownMerchants, holders) ??
			line.bank_transaction_code?.description ??
			(remittance === null ? null : truncated(remittance)) ??
			(debit ? IMPORT_LABELS[locale].transferOut : IMPORT_LABELS[locale].transferIn),
		LABEL_MAX_LENGTH,
	);
}

/** « payee - description », or the payee alone when the bank gives no other description. */
function payeeLabel(
	line: Line,
	knownMerchants: readonly string[],
	holders: readonly string[],
): string | null {
	const found = descriptivePayee(line, knownMerchants, holders);

	if (found === null) {
		return null;
	}

	const payee = truncated(found);
	const description = line.bank_transaction_code?.description ?? null;

	return description === null || sameName(payee, description) ? payee : `${payee} - ${description}`;
}

/**
 * The label as Archant read it before Sure's clean-ups: the counterparty, the
 * bank's code description, the first remittance line, else the direction.
 * Only the fingerprint hashes it (AD-7): a label that now changes with the
 * household's merchants must not change the key of a line already synced.
 */
export function keyLabelOf(line: Line, debit: boolean): string {
	return capped(
		counterpartyOf(line, debit) ??
			line.bank_transaction_code?.description ??
			line.remittance_information[0] ??
			(debit ? "Virement sortant" : "Virement entrant"),
		LABEL_MAX_LENGTH,
	);
}

/**
 * Sure's `merchant_name_candidate`: the readable counterparty; for a `CARD-`
 * placeholder, the remittance; the remittance when it is a known merchant's
 * name; else none, and never a remittance that is only the holder's name.
 * Cut to a merchant name's length, shorter than the 100 code points Sure
 * keeps of a remittance.
 */
export function merchantNameOf(
	line: Line,
	debit: boolean,
	knownMerchants: readonly string[],
): string | null {
	const counterparty = counterpartyOf(line, debit);
	const card = isCardPlaceholder(counterparty);
	const holders = holdersOf(line, debit);
	const found = primaryRemittance(line, knownMerchants, holders);
	const remittance = found === null || isHolder(found, holders) ? null : found;
	const candidate =
		(card ? null : counterparty) ??
		(remittance === null
			? null
			: card
				? remittance
				: knownMerchants.includes(remittance)
					? remittance
					: null);

	// Never empty: every source of a candidate is trimmed and non-blank.
	return candidate === null ? null : merchantName(candidate);
}

/**
 * A name the merchant form would accept: composed as `merchantSchema` stores
 * it, within `MERCHANT_NAME_MAX_LENGTH` UTF-16 units, which its `max` counts,
 * never cutting an emoji in half.
 */
function merchantName(candidate: string): string {
	let name = "";

	for (const character of candidate.normalize("NFC")) {
		if (name.length + character.length > MERCHANT_NAME_MAX_LENGTH) {
			break;
		}

		name += character;
	}

	return name.trim();
}
