import type { CategoryIcon } from "@archant/data/category-presets";

/** Sure's `Category::ICON_KEYWORDS`. The order decides: « car » is read before « credit card ». */
const KEYWORDS: readonly (readonly [RegExp, CategoryIcon])[] = [
	[/income|salary|paycheck|wage|earning/u, "circle-dollar-sign"],
	[/groceries|grocery|supermarket/u, "shopping-bag"],
	[/food|dining|restaurant|meal|lunch|dinner|breakfast/u, "utensils"],
	[/coffee|cafe|café/u, "coffee"],
	[/shopping|retail/u, "shopping-cart"],
	[/transport|transit|commute|subway|metro/u, "bus"],
	[/parking/u, "circle-parking"],
	[/car|auto|vehicle/u, "car"],
	[/gas|fuel|petrol/u, "fuel"],
	[/flight|airline/u, "plane"],
	[/travel|trip|vacation|holiday/u, "plane"],
	[/hotel|lodging|accommodation/u, "hotel"],
	[/movie|cinema|film|theater|theatre/u, "film"],
	[/music|concert/u, "music"],
	[/game|gaming/u, "gamepad-2"],
	[/entertainment|leisure/u, "drama"],
	[/sport|fitness|gym|workout|exercise/u, "dumbbell"],
	[/pharmacy|drug|medicine|pill|medication|dental|dentist/u, "pill"],
	[/health|medical|clinic|doctor|physician/u, "stethoscope"],
	[/personal care|beauty|salon|spa|hair/u, "scissors"],
	[/mortgage|rent/u, "home"],
	[/home|house|apartment|housing/u, "home"],
	[/improvement|renovation|remodel/u, "hammer"],
	[/repair|maintenance/u, "wrench"],
	[/electric|power|energy/u, "zap"],
	[/water|sewage/u, "waves"],
	[/internet|cable|broadband|subscription|streaming/u, "wifi"],
	[/utilities|utility/u, "lightbulb"],
	[/phone|telephone/u, "phone"],
	[/mobile|cell/u, "smartphone"],
	[/insurance/u, "shield"],
	[/gift|present/u, "gift"],
	[/donat|charity|nonprofit/u, "hand-helping"],
	[/tax|irs|revenue/u, "landmark"],
	[/loan|debt|credit card/u, "credit-card"],
	[/service|professional/u, "briefcase"],
	[/fee|charge/u, "receipt"],
	[/bank|banking/u, "landmark"],
	[/saving/u, "piggy-bank"],
	[/invest|stock|fund|portfolio/u, "trending-up"],
	[/pet|dog|cat|animal|vet/u, "paw-print"],
	[/education|school|university|college|tuition/u, "graduation-cap"],
	[/book|reading|library/u, "book"],
	[/child|kid|baby|infant|daycare/u, "baby"],
	[/cloth|apparel|fashion|wear/u, "shirt"],
	[/ticket/u, "ticket"],
];

/**
 * Sure's `Category.suggested_icon`, for a category created without one. Its
 * fallback, `shapes`, is not among the icons the interface draws: `tag` is
 * what a picker gives a new category.
 */
export function suggestedIcon(name: string): CategoryIcon {
	const text = name.toLowerCase();

	return KEYWORDS.find(([pattern]) => pattern.test(text))?.[1] ?? "tag";
}
