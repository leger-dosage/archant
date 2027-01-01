## 1. The defect

- [x] 1.1 Write `packages/app/e2e/reopen-while-closing.spec.ts`: by mouse and by touch, press a bill's row at its coordinates while the bill's sheet closes, then press outside the reopened sheet; the same for a filter's chip and the filters' popover. All fail on `main` with `radix-ui` 1.9.1 and after the bump to 1.10.1.
- [x] 1.2 Make a press end the exit of `SheetContent` and `PopoverContent`, through one hook in `packages/app/src/hooks/`, with a comment that links radix-ui/primitives#4494 and says when to remove it. The tests of 1.1 pass.

## 2. `radix-ui`

- [x] 2.1 Move `radix-ui` to 1.10.1, remove its block from `.github/dependabot.yml` and update `docs/tech-stack.md`. `pnpm install --frozen-lockfile` passes and the whole of `bills.spec.ts` passes.

## 3. Records

- [x] 3.1 Correct the cause in the proposal and tasks of `2027-01-01-update-outdated-dependencies`. No file outside this change and that one blames 1.10.0.

## 4. Gate

- [x] 4.1 Run the whole verification gate of AGENTS.md, `pnpm test:e2e` included.
