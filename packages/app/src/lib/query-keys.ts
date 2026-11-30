import type { ChartPeriod } from "@/lib/periods";
import type { TransactionFilters } from "@/lib/transaction-filters";

// One entry per resource, so an invalidation after a write names exactly the
// queries it makes stale. `accounts.all` prefixes every account query.
export const queryKeys = {
	/** Better Auth's session, `null` when signed out (lib/auth-client.ts). */
	session: ["session"] as const,
	passwordResetAvailability: ["password-reset-availability"] as const,
	accounts: {
		all: ["accounts"] as const,
		detail: (id: string) => ["accounts", "detail", id] as const,
		/**
		 * Under `detail(id)`, so every transaction write, which invalidates the
		 * account, redraws its chart with no change to the mutations.
		 */
		balances: (id: string, period: ChartPeriod) =>
			["accounts", "detail", id, "balances", period] as const,
		/**
		 * Under `detail(id)` too: a snapshot's gap depends on the transactions
		 * of its day, so every transaction write must refresh the table.
		 */
		snapshots: (id: string, page: number) => ["accounts", "detail", id, "snapshots", page] as const,
		/**
		 * Under `detail(id)` too: confirming an import adds a row, and any
		 * transaction write can change what a revert would delete.
		 */
		imports: (id: string, page: number) => ["accounts", "detail", id, "imports", page] as const,
		/** Under `detail(id)` too: every trade write invalidates the account. */
		trades: (id: string, page: number) => ["accounts", "detail", id, "trades", page] as const,
		/**
		 * Under `detail(id)` too: a trade, a snapshot or a typed price moves
		 * what the account holds, and a lock its cost basis alone.
		 */
		holdings: (id: string) => ["accounts", "detail", id, "holdings"] as const,
		/**
		 * Under `detail(id)` too: saving a loan's terms invalidates the
		 * account, and the schedule is computed from them.
		 */
		schedule: (id: string) => ["accounts", "detail", id, "schedule"] as const,
		/**
		 * Under `detail(id)` too: the overview reads the terms and the balance,
		 * and every write to either invalidates the account.
		 */
		overview: (id: string) => ["accounts", "detail", id, "overview"] as const,
		/**
		 * Under `detail(id)` too: the chart reads the terms and the balances,
		 * and every write to either invalidates the account.
		 */
		payoffChart: (id: string, period: ChartPeriod) =>
			["accounts", "detail", id, "payoff-chart", period] as const,
		/** A position sheet's trades, under `detail(id)` with the account's other trades. */
		positionTrades: (id: string, securityId: string) =>
			["accounts", "detail", id, "position-trades", securityId] as const,
		/**
		 * Under `all`, not under one account: every write that moves a
		 * balance, flips an account's flags or adds an account already
		 * invalidates `all`, so the dashboard follows with no change to them.
		 */
		netWorth: (period: ChartPeriod) => ["accounts", "net-worth", period] as const,
		/**
		 * The dashboard's « Investissements », under `all` as `netWorth`: every
		 * trade, balance and account write already invalidates `all`. Fetching
		 * prices, which sets `prices.status` alone, and a cost basis lock, which
		 * invalidates `holdings(id)`, refresh it only once it is stale, as
		 * `netWorth`.
		 */
		investmentSummary: (period: ChartPeriod) => ["accounts", "investment-summary", period] as const,
		/**
		 * « Rapports » of a period, under `all` as `netWorth`: it reads the
		 * balances and the transactions, and every write that moves a balance
		 * invalidates `all`; a category's own edit refreshes it once stale.
		 */
		reportsPages: ["accounts", "reports-page"] as const,
		reportsPage: (period: {
			periodType: string;
			startDate?: string;
			endDate?: string;
			tag?: string[];
		}) => ["accounts", "reports-page", period] as const,
		/**
		 * Every goal, and one goal, under `all` too: a goal reads its accounts'
		 * balances, so every write that moves one refreshes it with no change
		 * to the mutations. A goal's own write invalidates `goals`, and so does
		 * a bulk write that moves no balance, such as an exclusion or a
		 * category: a reserve's target follows the cash flow.
		 */
		goals: ["accounts", "goals"] as const,
		goal: (id: string) => ["accounts", "goals", id] as const,
		/** Under `goal(id)`: a chart reads the same balances and links as its goal. */
		goalHistory: (id: string) => ["accounts", "goals", id, "history"] as const,
		/**
		 * The Plan card, under `goals`: a goal's own write changes the
		 * totals, and an id is a UUID, never « summary ».
		 */
		goalsSummary: ["accounts", "goals", "summary"] as const,
		/** Both a balance and a goal allocation change the cash available beside the budget. */
		budgetCash: ["accounts", "goals", "budget-cash"] as const,
	},
	/** The whole category list, one query: a household keeps a few dozen. */
	categories: {
		all: ["categories"] as const,
	},
	/** The whole merchant list, one query: each row's merchant name is read from it. */
	merchants: {
		all: ["merchants"] as const,
	},
	/** The whole tag list, one query: each row's tag names are read from it. */
	tags: {
		all: ["tags"] as const,
	},
	/** Every rule, one query: a household keeps a few dozen. */
	rules: {
		all: ["rules"] as const,
		/** Under `all`: every write to the rules, an application included, refreshes the runs. */
		runs: (page: number) => ["rules", "runs", page] as const,
		/** Under `all`, one rule's or, for `null`, every rule's count. */
		preview: (ruleId: string | null) => ["rules", "preview", ruleId] as const,
	},
	/**
	 * « Activer les transactions récurrentes », outside `recurring` so a bill
	 * write does not read it again; the rail and the bill pages follow it.
	 */
	recurringSettings: ["recurring-settings"] as const,
	/**
	 * Every recurring pattern, one query: a household has a few dozen. Not
	 * invalidated by transaction writes: a confirmed or reverted import, which
	 * runs the detection, invalidates it, and once stale the page refetches it
	 * on mount.
	 */
	recurring: {
		all: ["recurring"] as const,
		/** Under `all`: adding, confirming or detecting refreshes the sheet's series. */
		ofEntry: (entryId: string) => ["recurring", "entry", entryId] as const,
		/** Under `all`: a declared bill takes its starting point off the list. */
		candidates: (kind: string) => ["recurring", "candidates", kind] as const,
		/** Under `all`: a payment changes which row reads « Rattachée à ». */
		picker: (kind: string, q: string) => ["recurring", "picker", kind, q] as const,
		/** Under `all`: every recurring write moves the bills page. */
		bills: ["recurring", "bills"] as const,
		/** Under `all`, « Toutes les factures » by its search, filters and sort. */
		allBills: (query: Record<string, string | undefined>) =>
			["recurring", "bills", "all", query] as const,
		/** Under `all`, one bill's drawer. */
		bill: (id: string) => ["recurring", "bill", id] as const,
		/** Under `all`: the « À venir » tab of `/transactions`. */
		upcoming: ["recurring", "upcoming"] as const,
		/** Under `all`, one occurrence's sheet. */
		occurrence: (id: string) => ["recurring", "occurrence", id] as const,
		/** Under `all`: a payment added or removed changes what a transaction has left. */
		paymentCandidates: (id: string) => ["recurring", "occurrence", id, "candidates"] as const,
		/** Under `all`, by its search: a payment linked leaves the list. */
		otherCandidates: (id: string, q: string) =>
			["recurring", "occurrence", id, "others", q] as const,
	},
	/**
	 * Bank connections. `setup` changes when credentials are saved or removed,
	 * and when a connection completes or goes, since an active one locks them;
	 * a new connection, and removing the credentials, also invalidate `list`.
	 * `institutions` is keyed by the country saved with the credentials, which
	 * the server reads, so a new country is a new list. Linking rewrites
	 * `accounts(id)` from its own answer; a disconnection drops it; unlinking an
	 * account invalidates `list` and `allAccounts`.
	 */
	bankConnections: {
		setup: ["bank-connections", "setup"] as const,
		settings: ["bank-connections", "settings"] as const,
		list: ["bank-connections", "list"] as const,
		/** Every country's list, gone stale once the credentials are saved or removed. */
		allInstitutions: ["bank-connections", "institutions"] as const,
		institutions: (country: string) => ["bank-connections", "institutions", country] as const,
		/** Every connection's bank accounts, gone stale once an account is unlinked. */
		allAccounts: ["bank-connections", "accounts"] as const,
		accounts: (connectionId: string) => ["bank-connections", "accounts", connectionId] as const,
	},
	/**
	 * The trade form's security search, by text typed. A trade write
	 * invalidates `all`: it may have created a security the search now knows.
	 */
	securities: {
		all: ["securities"] as const,
		search: (query: string) => ["securities", "search", query] as const,
	},
	/** The running release. */
	version: ["version"] as const,
	/**
	 * Price fetching's state, one query: the switch and the button answer the
	 * new state, and the first visit of the day's run is polled until it ends.
	 */
	prices: {
		status: ["prices", "status"] as const,
	},
	/**
	 * Connected assistants, with the address to give one. A disconnection
	 * invalidates `all`; `client(id)` is the consent page's, read once.
	 */
	assistants: {
		all: ["assistants"] as const,
		client: (clientId: string) => ["assistants", "client", clientId] as const,
	},
	/** Administrator-managed machine credentials; list responses never contain secrets. */
	apiTokens: {
		all: ["api-tokens"] as const,
	},
	/**
	 * The pending invitations, one query: inviting or revoking invalidates
	 * `all`. `preview(token)` is the link's page's, read once, outside it.
	 */
	invitations: {
		all: ["invitations"] as const,
		preview: (token: string) => ["invitation-preview", token] as const,
	},
	/**
	 * The signed-in user's preferences, one query: a save sets it from its
	 * answer, and invalidates `accounts.all`, whose lists follow the order;
	 * a chart period's save sets it alone.
	 */
	preferences: {
		all: ["preferences"] as const,
	},
	householdPreferences: ["household-preferences"] as const,
	/**
	 * The signed-in user's dashboard layout, one query: each save sets it
	 * from its answer, and no other query depends on it.
	 */
	dashboardLayout: ["dashboard-layout"] as const,
	/** The signed-in user's reports layout, one query, as `dashboardLayout`. */
	reportsLayout: ["reports-layout"] as const,
	/** The household's members, one query: a role change or a removal invalidates `all`. */
	members: {
		all: ["members"] as const,
	},
	transactions: {
		/**
		 * Prefixes every transaction list, one account's or all of them. A
		 * write invalidates it whole: an edit on an account page changes a row
		 * of the cross-account list, and the other way round.
		 */
		all: ["transactions"] as const,
		/**
		 * The quick-categorise wizard, under `all` so a write elsewhere refreshes
		 * it; its own categorisation refreshes the rest only, keeping the group
		 * shown, as Sure's page removes the rows it categorised.
		 */
		categorize: ["transactions", "categorize"] as const,
		/** Under `all`, not under `categorize`: the wizard's own write refreshes it. */
		uncategorisedCount: ["transactions", "uncategorised-count"] as const,
		categorizeStep: (position: number) => ["transactions", "categorize", position] as const,
		categorizePreview: (filter: string, type: string) =>
			["transactions", "categorize", "preview", filter, type] as const,
		/** A page of the cross-account list under its filters. */
		list: (filters: TransactionFilters, page: number) =>
			["transactions", "list", filters, page] as const,
		/**
		 * The count and the sums of the cross-account list under its filters.
		 * No page, so turning one reads them from the cache.
		 */
		totals: (filters: TransactionFilters) => ["transactions", "totals", filters] as const,
		/** The latest rows under its filters, a budget category's sheet's three. */
		recent: (filters: TransactionFilters) => ["transactions", "recent", filters] as const,
		/** Prefixes every page of one account's list. */
		ofAccount: (accountId: string) => ["transactions", "account", accountId] as const,
		byAccount: (accountId: string, page: number) =>
			["transactions", "account", accountId, page] as const,
		/**
		 * Under `all`: any transaction write can add or remove a candidate, and
		 * every one of them already invalidates `all`.
		 */
		transferCandidates: (transactionId: string) =>
			["transactions", "transfer-candidates", transactionId] as const,
		/**
		 * A transfer's drawer, under `all`: every transaction write can change a
		 * side's date, category or tags.
		 */
		transfer: (transferId: string) => ["transactions", "transfer", transferId] as const,
		/** Under `all`, for the same reason as `transferCandidates`. */
		duplicateCandidates: (transactionId: string) =>
			["transactions", "duplicate-candidates", transactionId] as const,
		/** The booked line a sync suggests a pending transaction repeats. */
		postedMatch: (transactionId: string) =>
			["transactions", "posted-match", transactionId] as const,
		/** « Ouvrir la fusion »'s page of booked lines, ten from `offset`. */
		pendingMergeCandidates: (transactionId: string, offset: number) =>
			["transactions", "pending-merge-candidates", transactionId, offset] as const,
		/**
		 * The split a transaction's sheet shows, from its parent or a line.
		 * Under `all`: an edit of a line, or of the parent, changes what it lists.
		 */
		split: (transactionId: string) => ["transactions", "split", transactionId] as const,
		/** Prefixes every split: undoing one leaves nothing to read at its key. */
		splits: ["transactions", "split"] as const,
		/**
		 * A transaction's attachments. Under `all`: a merge moves the absorbed
		 * row's onto the survivor, and every merge already invalidates `all`.
		 */
		attachments: (transactionId: string) => ["transactions", "attachments", transactionId] as const,
		/**
		 * The dashboard's net cash flow over its period, the Sankey's and the
		 * donut's. Under `all`: every transaction, category-assignment,
		 * transfer and account-flag write already invalidates it, and so does
		 * a category's own edit, which renames or recolours a line.
		 */
		cashFlow: (period: ChartPeriod) => ["transactions", "cash-flow", period] as const,
		/** « Entrées / sorties d'argent » of a month and its accounts, under `all` as `cashFlow`. */
		moneyFlow: (month: string | undefined, accountIds: readonly string[] | undefined) =>
			["transactions", "money-flow", month ?? null, accountIds ?? null] as const,
		/** « Dépenses » of a month, under `all` as `cashFlow`. */
		spendingTrend: (month: string | undefined) =>
			["transactions", "spending-trend", month ?? null] as const,
		/**
		 * A month's budget with its actuals and suggestions. Under `all`, as
		 * `cashFlow`: every write that moves the month's cash flow refreshes it.
		 */
		budget: (month: string, owner?: string) => ["transactions", "budget", month, owner] as const,
		/**
		 * Prefixes every month's budget: a month set up becomes the one a later
		 * month offers to copy, and any budget write can change what a later
		 * month receives, so every budget write stales the others.
		 */
		budgets: ["transactions", "budget"] as const,
	},
};
