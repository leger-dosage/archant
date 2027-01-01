import type { Locator, Page } from "@playwright/test";

import { daysAgo, expect, test, uniqueName } from "./fixtures.ts";

// radix-ui/primitives#4494: the press that reopens a sheet or a popover still
// playing its exit animation must not dismiss what it has just opened.

type Point = { x: number; y: number };
type Press = (page: Page, point: Point) => Promise<void>;

/**
 * A point of the page rather than an element: a locator's click may wait for
 * the exit to end. Near the left edge, which a sheet on the right leaves free.
 */
async function pointOn(locator: Locator): Promise<Point> {
	const box = await locator.boundingBox();
	if (box === null) {
		throw new Error("The element to press is not on screen.");
	}

	return { x: box.x + 16, y: box.y + box.height / 2 };
}

/**
 * Presses `opener` while `content` leaves, expects it open again, then closes
 * it with a press outside.
 */
async function reopenWhileClosing(page: Page, press: Press, opener: Locator, slot: string) {
	const content = page.locator(`[data-slot="${slot}-content"]`);
	const overlay = page.locator(`[data-slot="${slot}-overlay"]`);
	// The exit lasts 100 to 200 ms, too short for a loaded machine to press in time.
	await page.addStyleTag({
		content: `[data-slot="${slot}-content"][data-state="closed"] { animation-duration: 3s !important; }`,
	});
	// What the latest press found. Set up before the sheet opens: a locator by
	// role finds nothing behind an open sheet, nor behind a closing one until
	// `radix-ui` 1.10.0.
	const pressed = await opener.evaluateHandle((element, contentSlot) => {
		const found: { opener: boolean; state: string | undefined } = {
			opener: false,
			state: undefined,
		};
		document.addEventListener(
			"pointerdown",
			(event) => {
				found.opener = event.target instanceof Node && element.contains(event.target);
				found.state = document.querySelector<HTMLElement>(
					`[data-slot="${contentSlot}-content"]`,
				)?.dataset["state"];
			},
			{ capture: true },
		);

		return found;
	}, slot);
	// What loads last moves the page, and the presses aim at a fixed point.
	await page.waitForLoadState("networkidle");
	const openerPoint = await pointOn(opener);

	await press(page, openerPoint);
	await expect(content).toHaveAttribute("data-state", "open");
	await page.keyboard.press("Escape");
	await expect(content).toHaveAttribute("data-state", "closed");
	// A sheet's overlay takes the presses until it has left, before the sheet.
	await expect(overlay).toHaveCount(0);
	await press(page, openerPoint);
	expect(await pressed.jsonValue()).toEqual({ opener: true, state: "closed" });
	await expect(content).toHaveAttribute("data-state", "open");
	// Within reach, not under its own overlay.
	await content.getByRole("button").first().click({ trial: true });
	// Radix listens for outside presses from the frame after an opening: no
	// person presses that fast, but Playwright does.
	await content.evaluate((element) =>
		Promise.all(element.getAnimations().map((animation) => animation.finished)),
	);

	// The page's corner, where nothing else reacts.
	await press(page, { x: 2, y: 2 });
	await expect(content).toHaveCount(0);
}

const inputs: { name: string; hasTouch: boolean; press: Press }[] = [
	{ name: "click", hasTouch: false, press: (page, { x, y }) => page.mouse.click(x, y) },
	{ name: "tap", hasTouch: true, press: (page, { x, y }) => page.touchscreen.tap(x, y) },
];

for (const { name: input, hasTouch, press } of inputs) {
	test.describe(`with a ${input}`, () => {
		test.use({ hasTouch });

		test(`a bill reopens its sheet while it closes, and a ${input} outside closes it`, async ({
			page,
			api,
		}) => {
			const account = await api.openAccount({
				name: uniqueName("Compte"),
				openingDate: daysAgo(120),
			});
			const name = uniqueName("Internet");
			await api.declareBill({
				name,
				amount: "39,99",
				accountId: account.id,
				firstDueOn: daysAgo(0),
			});

			await page.goto("/bills");
			const bill = page
				.locator('[data-slot="inset-group"]')
				.getByRole("link")
				.filter({ hasText: name })
				.first();
			await bill.scrollIntoViewIfNeeded();
			await reopenWhileClosing(page, press, bill, "sheet");
		});

		test(`a filter's chip reopens the filters while they close, and a ${input} outside closes them`, async ({
			page,
			api,
		}) => {
			await api.openAccount({ name: uniqueName("Compte"), openingDate: daysAgo(120) });

			await page.goto("/transactions?direction=expense");
			const chip = page.getByRole("button", { name: "Dépenses", exact: true });
			await expect(chip).toBeVisible();
			await reopenWhileClosing(page, press, chip, "popover");
		});
	});
}
