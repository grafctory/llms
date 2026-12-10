/*
 * Copyright © 2026 Metreeca srl
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { describe, expect, it } from "vitest";
import { budget, type Limits } from "./budgets.js";


describe("budget", () => {

	const limits: Limits = {
		reserve: 1024,
		density: 3/4,
		ceiling: 25600
	};

	describe("reserve", () => {

		it("grants the reserve alone to a call given no texts", async () => {
			expect(budget(limits, [])).toBe(1024);
		});

		it("grants the reserve alone to a call given only empty texts", async () => {
			expect(budget(limits, ["", ""])).toBe(1024);
		});

		it("counts undefined texts as no text", async () => {
			expect(budget(limits, [undefined, "x".repeat(100), undefined])).toBe(1024+75);
		});

	});

	describe("density", () => {

		it("grants the reserve plus the density share of the input", async () => {
			expect(budget(limits, ["x".repeat(1000)])).toBe(1024+750);
		});

		it("sums the texts a call is given", async () => {
			expect(budget(limits, ["x".repeat(400), "x".repeat(600)])).toBe(1024+750);
		});

		it("rounds a fractional share up, leaving no character unbudgeted", async () => {
			expect(budget(limits, ["x".repeat(3)])).toBe(1024+3);
		});

	});

	describe("ceiling", () => {

		it("holds the budget at the ceiling, whatever the input", async () => {
			expect(budget(limits, ["x".repeat(1000000)])).toBe(25600);
		});

		it("grants the ceiling exactly where the input reaches it", async () => {
			expect(budget(limits, ["x".repeat(32768)])).toBe(1024+24576);
		});

		it("grants the reserve where the ceiling equals it", async () => {
			expect(budget({ reserve: 1024, density: 3/4, ceiling: 1024 }, ["x".repeat(1000)])).toBe(1024);
		});

		it("rejects limits whose ceiling falls below the reserve", async () => {
			expect(() => budget({ reserve: 2048, density: 3/4, ceiling: 1024 }, [])).toThrow(RangeError);
		});

	});

});
