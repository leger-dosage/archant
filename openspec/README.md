# OpenSpec in Archant

[Reference specifications](specs/) describe current behaviour. A folder in [changes/](changes/) gathers a proposal, any design decisions, a checklist and the specification delta for one change. The delta says which requirements are added, changed or removed.

## Work on a change

Install the repository dependencies with `pnpm install --frozen-lockfile`. Use the OpenSpec version from the lockfile through `pnpm exec openspec`.

1. Find an existing proposal with `pnpm exec openspec list`. For a new proposal, use `$openspec-propose` in Codex or `/openspec-propose` in Claude Code.
2. Read the existing specification and any prerequisites. Update the proposal and delta when the implementation would change the agreed behaviour.
3. Implement with `$openspec-apply-change` or `/openspec-apply-change`. Check off the tasks as each passes.
4. Archive the completed change with `$openspec-archive-change` or `/openspec-archive-change` and sync its delta.
5. Run the [repository checks](../CONTRIBUTING.md#check-it), including `pnpm lint:spec`. Commit the reference specification and archived change with the implementation.

The agent skills are checked in under `.agents/skills/`, which `.claude/skills` links to. To update OpenSpec, change its exact version in `package.json`, run `pnpm install`, then `pnpm exec openspec init --scope project --tools codex,claude --profile core`. The command rewrites the `openspec*` folders, so put repository guidance in [`config.yaml`](config.yaml) instead. OpenSpec documents its [project layout and workflow](https://github.com/Fission-AI/OpenSpec/blob/main/docs/README.md).

## Pending changes

Use `pnpm exec openspec list` for current status. For work beyond the archived proposals, see the [feature inventory](../docs/archive/bmad/planning-artifacts/feature-inventory.md) and [deferred findings](../docs/archive/bmad/implementation-artifacts/deferred-work.md).

[35.9]: changes/archive/2026-11-18-a-goals-pace-and-history-as-sure/proposal.md

## Completed changes

- [Add Sure's categories, merchants, tags, splits and attachments API](changes/archive/2027-01-02-classification-splits-and-attachments-api/proposal.md).
- [Harden the public API after its security review](changes/archive/2027-01-02-harden-public-api/proposal.md).
- [Add Sure's transactions and valuations API](changes/archive/2027-01-02-transactions-and-valuations-api/proposal.md).
- [Add API keys and Sure's accounts API](changes/archive/2027-01-02-api-keys-and-accounts-api/proposal.md).
- [Reopen a sheet while it closes](changes/archive/2027-01-01-reopen-a-sheet-while-it-closes/proposal.md).
- [Update outdated dependencies](changes/archive/2027-01-01-update-outdated-dependencies/proposal.md).
- [Keep distinct bank lines apart and name them as Sure](changes/archive/2026-11-29-keep-distinct-bank-lines-apart-and-name-them-as-sure/proposal.md).
- [Read Mint amounts and guard CSV cells](changes/archive/2026-11-29-read-mint-amounts-and-guard-csv-cells/proposal.md), from Sure `cd7a0e43c` and `402ae5b62`.
- [Revoke assistants on every password change](changes/archive/2026-11-30-revoke-assistants-on-password-change/proposal.md).
- [Send a PSU address only when it is public](changes/archive/2026-11-29-send-a-psu-address-only-when-public/proposal.md), from Sure's `a12a125ff`.
- [Pending transfers follow confirmation](changes/archive/2026-11-30-pending-transfers-follow-confirmation/proposal.md).
- [Investment figures as Sure now computes them](changes/archive/2026-11-30-investment-figures-as-sure/proposal.md).
- [Count empty months in category averages](changes/archive/2026-11-30-count-empty-months-in-category-averages/proposal.md).
- [Follow Sure's reports breakdown](changes/archive/2026-11-30-follow-sure-reports-breakdown/proposal.md).
- [get_income_statement insights over the requested period](changes/archive/2026-12-01-income-statement-insights-over-period/proposal.md), from Sure `31269e676`.
- [The bills overview as Sure now shows it](changes/archive/2026-11-30-bills-overview-as-sure-shows-it/proposal.md).
- [Bill matching and occurrence fixes from Sure](changes/archive/2026-11-30-fix-bill-matching-and-occurrences/proposal.md).
- [Claim a pending line only when the match is unambiguous](changes/archive/2026-11-29-claim-pending-only-when-unambiguous/proposal.md), Sure's `a748b7927`.
- [Follow Sure's reorder gestures and Sankey labels](changes/archive/2026-11-30-follow-sure-reorder-gestures-and-sankey-labels/proposal.md).

- Story 36.8: [Sign in through OpenID Connect](changes/archive/2026-11-19-sign-in-through-openid-connect/proposal.md).

- 36.4 [Share each account with chosen members, and personal budgets](changes/archive/2026-11-19-share-each-account-with-chosen-members-and-personal-budgets/proposal.md).

- Story 36.3. [Guests open on the assistant](changes/archive/2026-11-19-guests-open-on-the-assistant/proposal.md).

- 35.1 [Start the month on the household's chosen day](changes/archive/2026-11-18-start-the-month-on-the-households-chosen-day/proposal.md).

- 35.3 [Sure's budget tools' inputs](changes/archive/2026-11-18-sures-budget-tools-inputs/proposal.md).
- 36.6 [Household preferences](changes/archive/2026-11-18-household-preferences/proposal.md).
- 37.3 [Cover both languages end to end](changes/archive/2026-11-18-cover-both-languages-end-to-end/proposal.md).

- Story 35.13. [Sure's `create_goal` contract](changes/archive/2026-11-18-sures-create-goal-contract/proposal.md).
- Story 36.5: [Two-factor backup codes as Sure's](changes/archive/2026-11-18-two-factor-backup-codes-as-sures/proposal.md).

- Story 35.7: [Spend a goal](changes/archive/2026-11-18-spend-a-goal/proposal.md).

- Story 35.5: [Bills reserved inside each envelope](changes/archive/2026-11-18-bills-reserved-inside-each-envelope/proposal.md).

- Story 35.11: [Filter, search and summarise goals](changes/archive/2026-11-18-filter-search-and-summarise-goals/proposal.md).

- Story 36.1: [Reset a forgotten password by e-mail](changes/archive/2026-11-18-reset-a-forgotten-password-by-e-mail/proposal.md).
- [36.2. A member who writes, and a guest as Sure's][story-36-2]

[story-36-2]: changes/archive/2026-11-18-a-member-who-writes-and-a-guest-as-sures/proposal.md

- Story 35.12: [Refresh a months-of-expenses reserve monthly](changes/archive/2026-11-18-refresh-a-months-of-expenses-reserve-monthly/proposal.md).

- Story 35.14: [Explain a goal's state on its page](changes/archive/2026-11-18-explain-a-goals-state-on-its-page/proposal.md).

- Story 36.7: [Sign in with a passkey](changes/archive/2026-11-18-sign-in-with-a-passkey/proposal.md).

- Story 35.6: [Pledge a deposit toward a goal](changes/archive/2026-11-18-pledge-a-deposit-toward-a-goal/proposal.md).

- Story 35.8: [Count contributions on an investment-backed goal](changes/archive/2026-11-18-count-contributions-on-an-investment-backed-goal/proposal.md).

- Story 34.10: [Sure's layout under Archant's visual style](changes/archive/2026-11-18-sures-layout-under-archants-visual-style/proposal.md).

- [Order rules and stop processing](changes/archive/2026-11-18-order-rules-and-stop-processing/proposal.md).

- Story 35.10: [Budgets and goals on a Plan page](changes/archive/2026-11-18-budgets-and-goals-on-a-plan-page/proposal.md).
