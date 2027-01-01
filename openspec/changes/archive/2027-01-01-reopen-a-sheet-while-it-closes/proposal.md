## Why

Clicking a bill right after closing its sheet opens the sheet, then closes it at once. The cause is a `radix-ui` defect reported as [radix-ui/primitives#4494](https://github.com/radix-ui/primitives/issues/4494): since 1.6.0, a dialog still playing its exit animation takes the press for a press outside it, waits for the click, and dismisses the dialog that click has just reopened.

The change that updated dependencies (#392) blamed 1.10.0 and held `radix-ui` at 1.9.1. That hid the defect from two tests without fixing it: until 1.10.0, a closing dialog kept the page `aria-hidden` until it unmounted, so Playwright's role locators waited for the end of the animation. A real mouse click fails on 1.9.1 too.

## What Changes

- A press on the page ends the exit of a closing sheet or popover at once, through one hook, `usePressEndsExit`, that `SheetContent` and `PopoverContent` share. The click then opens it from scratch. A press outside an open sheet or popover still closes it, by mouse and by touch.
- `radix-ui` moves to 1.10.1, and Dependabot no longer skips 1.10.0 and 1.10.1.
- The archived plan of #392 gives the right cause.

Two components are concerned:

- Every sheet: a bill's occurrence, a bill's own page, a budget category, a position, an opening balance, the bulk edit and the accounts menu on a small screen. `SheetContent` takes 200 ms to leave, under an overlay that leaves after 100 ms, so for 100 ms a click reaches the page. The overlay still takes a click made before that.
- The transaction filters' popover, which a filter's chip reopens from outside its trigger. It has no overlay, so the whole 100 ms of its exit are exposed.

Measured with real mouse clicks and taps, the other components are not concerned:

- `DialogContent` shares the primitive, but its overlay lasts as long as its content and takes the click.
- `AlertDialogContent` never closes on an outside press.
- Every other popover opens from its own trigger only, and a popover already ignores presses on its trigger.
- A select has no exit animation.

On 1.9.1, a dropdown menu also loses a click on its trigger during its 100 ms exit. That is another mechanism, which 1.10.1 fixes.

Two simpler workarounds fail. Ignoring the dismissal leaves the sheet open under its own overlay, which has left and comes back on top, so nothing in the sheet can be clicked. Keeping the overlay as long as the sheet makes the click do nothing.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `interface`: « Dialog dismissal » covers reopening a drawer or a popover that is still closing, and a press outside an open one.

## Impact

A new hook in `packages/app/src/hooks/`, `packages/app/src/components/ui/sheet.tsx` and `popover.tsx`, `packages/app/e2e/reopen-while-closing.spec.ts`, `packages/app/package.json`, `pnpm-lock.yaml`, `.github/dependabot.yml`, `docs/tech-stack.md` and the archived change `2027-01-01-update-outdated-dependencies`. No new dependency. A self-hoster has nothing to do.
