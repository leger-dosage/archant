import type { RefCallback } from "react";

import { useCallback, useState } from "react";

/**
 * Ends the exit animation of a sheet or a popover as soon as the page is
 * pressed, so the click that follows can open it again, from scratch.
 *
 * Since 1.6.0, `radix-ui` counts a press made during the exit as one outside
 * the content, waits for the click, then dismisses what that click has just
 * reopened: https://github.com/radix-ui/primitives/issues/4494. Ignoring that
 * dismissal is not enough: a sheet's overlay leaves before its content, so a
 * sheet reopened halfway gets its overlay back on top of it, out of reach.
 *
 * Remove this hook once `radix-ui` ships the fix for that issue and
 * `e2e/reopen-while-closing.spec.ts` passes without it.
 */
export function usePressEndsExit(): {
	/** The portal's `key`: a new one unmounts content that is still leaving. */
	portalKey: number;
	contentRef: RefCallback<HTMLElement>;
} {
	const [portalKey, setPortalKey] = useState(0);

	const contentRef = useCallback((content: HTMLElement | null) => {
		const endExit = () => {
			if (content?.dataset["state"] === "closed") {
				setPortalKey((key) => key + 1);
			}
		};
		// Capturing, to come before Radix's own listener on the document.
		document.addEventListener("pointerdown", endExit, { capture: true });

		return () => document.removeEventListener("pointerdown", endExit, { capture: true });
	}, []);

	return { portalKey, contentRef };
}
