import { describe, expect, it } from "vitest";

import { keyLabelOf, labelOf, merchantNameOf, primaryRemittance } from "./labels.ts";
import { transactionSchema } from "./schemas.ts";

/** A debit with no counterparty, no bank code and `remittance`, `extra` on top. */
const line = (remittance: unknown[], extra: Record<string, unknown> = {}) =>
	transactionSchema.parse({
		credit_debit_indicator: "DBIT",
		remittance_information: remittance,
		...extra,
	});

const card = (remittance: unknown[]) => line(remittance, { creditor: { name: " card-1234 " } });

/** A line with no counterparty whose bank code names its type, as SEB's. */
const typed = (remittance: unknown[], description = "Card purchase") =>
	line(remittance, { bank_transaction_code: { description } });

describe("primaryRemittance", () => {
	it("drops a wallet prefix, then a card terminal's", () => {
		for (const wallet of ["Apple Pay: ", "google pay :", "SAMSUNG  PAY:  "]) {
			expect(primaryRemittance(line([`${wallet}SUMUP *CAFE DU COIN`]), [])).toBe("CAFE DU COIN");
		}

		for (const terminal of ["SUMUP *", "SQ*", "iZettle * ", "ZETTLE *", "PAYPAL *"]) {
			expect(primaryRemittance(line([`${terminal}GLACIER`]), [])).toBe("GLACIER");
		}
	});

	it("keeps a line that is nothing but a terminal prefix", () => {
		expect(primaryRemittance(line(["SUMUP *"]), [])).toBe("SUMUP *");
	});

	it("skips a technical terminal line, and a line the wallet prefix empties", () => {
		expect(
			primaryRemittance(line(["POS   45,13 AT  D6   31.07. 10:27", "BILLA DANKT 0007114"]), []),
		).toBe("BILLA DANKT 0007114");
		expect(primaryRemittance(line(["ATM 20.00 1.7 08:15", "Retrait"]), [])).toBe("Retrait");
		expect(primaryRemittance(line(["Apple Pay:", "Boulangerie"]), [])).toBe("Boulangerie");
	});

	it("needs both halves of a technical line to skip it", () => {
		expect(primaryRemittance(line(["POS 45,13 BILLA DANKT", "Autre"]), [])).toBe(
			"POS 45,13 BILLA DANKT",
		);
		expect(primaryRemittance(line(["Invoice paid 31.07. 10:27", "Autre"]), [])).toBe(
			"Invoice paid 31.07. 10:27",
		);
	});

	it("falls back to the first line when every line is technical, and to none without any", () => {
		expect(primaryRemittance(line(["POS 1,00 X 1.1. 10:00", "ATM 2,00 Y 2.2. 11:00"]), [])).toBe(
			"POS 1,00 X 1.1. 10:00",
		);
		expect(primaryRemittance(line([]), [])).toBeNull();
		expect(primaryRemittance(line([" ", 3]), [])).toBeNull();
	});

	it("prefers the longest known merchant it names as a whole word, as stored", () => {
		expect(primaryRemittance(line(["BILLA DANKT 0007114"]), ["Billa"])).toBe("Billa");
		expect(primaryRemittance(line(["BILLA PLUS 12"]), ["Billa", "Billa Plus"])).toBe("Billa Plus");
		expect(primaryRemittance(line(["SUMUP *A+B (Café) Wien"]), ["A+B (Café)"])).toBe("A+B (Café)");
	});

	it("keeps the first listed of two known names of the same length", () => {
		expect(primaryRemittance(line(["BILLA HOFER 12"]), ["Hofer", "Billa"])).toBe("Hofer");
		expect(primaryRemittance(line(["BILLA HOFER 12"]), ["Billa", "Hofer"])).toBe("Billa");
	});

	it("never matches a known name inside a word, nor one shorter than three characters", () => {
		expect(primaryRemittance(line(["BILLAS 12"]), ["Billa"])).toBe("BILLAS 12");
		expect(primaryRemittance(line(["ÉBILLA 12"]), ["Billa"])).toBe("ÉBILLA 12");
		expect(primaryRemittance(line(["BILLA_12"]), ["Billa"])).toBe("BILLA_12");
		expect(primaryRemittance(line(["NAME IT"]), ["IT"])).toBe("NAME IT");
	});

	it("keeps a remittance that is the holder's name whole, and never matches the holder", () => {
		expect(primaryRemittance(line(["Jane Doe"]), ["Jane"], ["jane doe"])).toBe("Jane Doe");
		expect(primaryRemittance(line(["SHOP JANE DOE"]), ["Jane Doe"], ["Jane Doe"])).toBe(
			"SHOP JANE DOE",
		);
	});

	it("matches a known name's own characters literally", () => {
		expect(primaryRemittance(line(["SHOP AXC"]), ["A.C"])).toBe("SHOP AXC");
		expect(primaryRemittance(line(["SHOP A.C"]), ["A.C"])).toBe("A.C");
	});
});

describe("labelOf", () => {
	it("names a line from its readable counterparty", () => {
		expect(labelOf(line(["CB"], { creditor: { name: "Boulangerie Martin" } }), true, [])).toBe(
			"Boulangerie Martin",
		);
		expect(
			labelOf(
				line(["VIR"], { credit_debit_indicator: "CRDT", debtor: { name: "Employeur" } }),
				false,
				[],
			),
		).toBe("Employeur");
	});

	it("names a card placeholder's line from its cleaned remittance, before the bank code", () => {
		expect(
			labelOf(
				line(["Apple Pay: SUMUP *CAFE DU COIN"], {
					creditor: { name: "CARD-1234" },
					bank_transaction_code: { description: "Paiement carte" },
				}),
				true,
				[],
			),
		).toBe("CAFE DU COIN");
	});

	it("cuts a remittance longer than 100 code points as Rails' truncate", () => {
		const long = "é".repeat(150);

		expect(labelOf(card([long]), true, [])).toBe(`${"é".repeat(97)}...`);
		expect(labelOf(line([long]), true, [])).toBe(`${"é".repeat(97)}...`);
		expect(labelOf(line(["é".repeat(100)]), true, [])).toBe("é".repeat(100));
	});

	it("falls back on the bank code, the remittance, then the direction", () => {
		expect(
			labelOf(line(["52220151204"], { bank_transaction_code: { description: "Carte" } }), true, []),
		).toBe("Carte");
		expect(labelOf(card([]), true, [])).toBe("Virement sortant");
		expect(labelOf(card([]), true, [], "en")).toBe("Outgoing transfer");
		expect(labelOf(line([], { credit_debit_indicator: "CRDT" }), false, [], "en")).toBe(
			"Incoming transfer",
		);
		expect(labelOf(line(["SUMUP *GLACIER"]), true, [])).toBe("GLACIER");
		expect(labelOf(line([], { credit_debit_indicator: "CRDT" }), false, [])).toBe(
			"Virement entrant",
		);
	});

	it("names a line from a known merchant its remittance holds", () => {
		expect(labelOf(line(["BILLA DANKT 0007114"]), true, ["Billa"])).toBe("Billa");
	});

	it("puts a descriptive payee before the bank's type, as Sure's #5065", () => {
		expect(labelOf(typed(["RACKSTA KROG"]), true, [])).toBe("RACKSTA KROG - Card purchase");
		expect(labelOf(typed(["TELIA SVERIGE"], "Direct debit"), true, [])).toBe(
			"TELIA SVERIGE - Direct debit",
		);
		expect(labelOf(typed(["SUMUP *GLACIER"], "Carte"), true, [])).toBe("GLACIER - Carte");
		expect(labelOf(typed(["REFILL STATION 2"]), true, [])).toBe("REFILL STATION 2 - Card purchase");
		expect(labelOf(typed(["card purchase"]), true, [])).toBe("card purchase");
		expect(labelOf(line(["RACKSTA KROG"]), true, [])).toBe("RACKSTA KROG");
	});

	it("skips references, masked cards and terminal lines to find the payee", () => {
		expect(labelOf(typed(["52220151204", "TELIA SVERIGE"], "Direct debit"), true, [])).toBe(
			"TELIA SVERIGE - Direct debit",
		);
		expect(labelOf(typed(["Faktura nr 12345", "TELIA SVERIGE"], "Direct debit"), true, [])).toBe(
			"TELIA SVERIGE - Direct debit",
		);
		expect(labelOf(typed(["POS 45,13 AT D6 31.07. 10:27", "BILLA DANKT"]), true, [])).toBe(
			"BILLA DANKT - Card purchase",
		);

		for (const reference of [
			"474836 XXXXXX 6879",
			"474836xxxxxx6879",
			"474836xxxxxx6879 003015315475",
			"Reference 0394676",
			"OCR: 4711",
			"52220151204 092408560500",
		]) {
			expect(labelOf(typed([reference]), true, [])).toBe("Card purchase");
		}

		// With no bank code to fall back on, the reference still names the line, as Sure.
		expect(labelOf(line(["Reference 0394676"]), true, [])).toBe("Reference 0394676");
	});

	it("trusts a short known merchant before the letter count", () => {
		expect(labelOf(line(["H&M", "LONDON"]), true, ["H&M"])).toBe("H&M");
		expect(labelOf(typed(["H&M"]), true, [])).toBe("Card purchase");
	});

	it("never names the payee after the account holder, as Sure's #4840", () => {
		const credit = line(["Jane Doe"], {
			credit_debit_indicator: "CRDT",
			creditor: { name: "JANE DOE" },
			bank_transaction_code: { description: "Transfer" },
		});

		expect(labelOf(credit, false, [])).toBe("Transfer");
		const paid = (remittance: unknown[]) =>
			line(remittance, {
				debtor: { name: "Jane Doe" },
				bank_transaction_code: { description: "Card purchase" },
			});

		expect(labelOf(paid(["jane doe", "SHOP"]), true, [])).toBe("SHOP - Card purchase");
		expect(labelOf(paid(["ZARA JANE DOE"]), true, ["Zara", "Jane Doe"])).toBe(
			"Zara - Card purchase",
		);
	});
});

describe("keyLabelOf", () => {
	it("reads the label as before Sure's clean-ups", () => {
		expect(keyLabelOf(card(["Apple Pay: SUMUP *CAFE"]), true)).toBe("card-1234");
		expect(keyLabelOf(line(["POS 45,13 AT D6 31.07. 10:27", "BILLA"]), true)).toBe(
			"POS 45,13 AT D6 31.07. 10:27",
		);
		expect(keyLabelOf(line(["X"], { bank_transaction_code: { description: "Carte" } }), true)).toBe(
			"Carte",
		);
		expect(keyLabelOf(line([]), true)).toBe("Virement sortant");
	});

	it("keeps the bank's type when the label takes the payee, so a stored line keeps its key", () => {
		const purchase = line(["RACKSTA KROG"], {
			bank_transaction_code: { description: "Card purchase" },
		});

		expect(labelOf(purchase, true, [])).toBe("RACKSTA KROG - Card purchase");
		expect(keyLabelOf(purchase, true)).toBe("Card purchase");
	});
});

describe("merchantNameOf", () => {
	it("takes the readable counterparty", () => {
		expect(merchantNameOf(line([], { creditor: { name: "Boulangerie Martin" } }), true, [])).toBe(
			"Boulangerie Martin",
		);
	});

	it("takes a card placeholder's cleaned remittance, cut to a merchant name and trimmed", () => {
		expect(merchantNameOf(card(["Apple Pay: SUMUP *CAFE DU COIN"]), true, [])).toBe("CAFE DU COIN");
		expect(merchantNameOf(card([`${"a".repeat(59)} ${"b".repeat(90)}`]), true, [])).toBe(
			"a".repeat(59),
		);
		expect(merchantNameOf(card([]), true, [])).toBeNull();
	});

	it("takes a remittance only when it is a known merchant's name", () => {
		expect(merchantNameOf(line(["BILLA DANKT 0007114"]), true, ["Billa"])).toBe("Billa");
		expect(merchantNameOf(line(["SUMUP *GLACIER"]), true, ["Billa"])).toBeNull();
		expect(merchantNameOf(line([]), true, [])).toBeNull();
	});

	it("never takes the account holder for a merchant", () => {
		const holder = { debtor: { name: "Jane Doe" } };

		expect(merchantNameOf(line(["SHOP JANE DOE"], holder), true, ["Jane Doe"])).toBeNull();
		expect(merchantNameOf(line(["Jane Doe"], holder), true, ["Jane"])).toBeNull();
		expect(
			merchantNameOf(line(["Jane Doe"], { ...holder, creditor: { name: "CARD-1" } }), true, []),
		).toBeNull();
		expect(merchantNameOf(line(["ZARA JANE DOE"], holder), true, ["Jane Doe", "Zara"])).toBe(
			"Zara",
		);
		expect(merchantNameOf(line(["Jane Doe"]), true, ["Jane Doe"])).toBe("Jane Doe");
	});

	it("cuts a long counterparty to a merchant name", () => {
		expect(merchantNameOf(line([], { creditor: { name: "x".repeat(80) } }), true, [])).toBe(
			"x".repeat(60),
		);
	});

	it("counts UTF-16 units as the merchant form does, never cutting an emoji in half", () => {
		const name = merchantNameOf(
			line([], { creditor: { name: `${"x".repeat(59)}🥐 Café` } }),
			true,
			[],
		);

		expect(name).toBe("x".repeat(59));
	});

	it("composes a decomposed name, as the merchant form stores it", () => {
		expect(merchantNameOf(line([], { creditor: { name: "E\u0301picerie" } }), true, [])).toBe(
			"\u00C9picerie",
		);
	});
});
