import { describe, expect, it } from "vitest";

import { autoscrollStep } from "@/lib/drag-autoscroll";

// A box on screen from 100 to 700, 0 to 1000 across.
const box = { top: 100, bottom: 700, left: 0, right: 1000 };

describe("autoscrollStep", () => {
	it("does not scroll away from the edges", () => {
		expect(autoscrollStep(box, 500, 400)).toBe(0);
		expect(autoscrollStep(box, 500, 180)).toBe(0);
		expect(autoscrollStep(box, 500, 620)).toBe(0);
	});

	it("scrolls up near the top and down near the bottom, eased towards 20 px at the edge", () => {
		expect(autoscrollStep(box, 500, 100)).toBe(-20);
		expect(autoscrollStep(box, 500, 700)).toBe(20);
		// Half-way into the 80 px zone: a quarter of the speed.
		expect(autoscrollStep(box, 500, 140)).toBe(-5);
		expect(autoscrollStep(box, 500, 660)).toBe(5);
	});

	it("keeps the full speed past an edge", () => {
		expect(autoscrollStep(box, 500, 20)).toBe(-20);
		expect(autoscrollStep(box, 500, 900)).toBe(20);
	});

	it("does not scroll for a pointer beside the box", () => {
		expect(autoscrollStep({ ...box, left: 300 }, 200, 700)).toBe(0);
		expect(autoscrollStep({ ...box, right: 600 }, 700, 700)).toBe(0);
	});

	it("does not scroll a box out of view", () => {
		expect(autoscrollStep({ ...box, top: 900, bottom: 900 }, 500, 900)).toBe(0);
	});

	it("narrows the zone to a quarter of a short box", () => {
		const short = { ...box, top: 100, bottom: 200 };

		expect(autoscrollStep(short, 500, 130)).toBe(0);
		expect(autoscrollStep(short, 500, 112.5)).toBe(-5);
	});
});
