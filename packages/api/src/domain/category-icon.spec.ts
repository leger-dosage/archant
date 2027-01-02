import { describe, expect, it } from "vitest";

import { suggestedIcon } from "./category-icon.ts";

describe("suggestedIcon", () => {
	it.each([
		["Groceries", "shopping-bag"],
		["CAFÉ", "coffee"],
		// Sure's order: « car » comes before « credit card », « rent » before « home ».
		["Credit card", "car"],
		["Student loan", "credit-card"],
		["Concert ticket", "music"],
	])("reads %s as Sure does", (name, icon) => {
		expect(suggestedIcon(name)).toBe(icon);
	});

	it("gives the default icon to a name it does not know", () => {
		expect(suggestedIcon("Divers")).toBe("tag");
	});
});
