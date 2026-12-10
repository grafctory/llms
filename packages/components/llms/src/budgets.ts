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

/**
 * Output budgets.
 *
 * Sizes the output cap of a model call on the text it is given, for tasks whose answer grows with their input, such
 * as extraction or translation. No fixed cap serves these tasks well. A cap that suits the usual input cuts off the
 * longest one on every run. A cap sized for the longest input lets a short one spin through thousands of tokens in a
 * repetition loop before it fails. A task states its {@link Limits} once, and {@link budget} turns them into the cap
 * each call passes to the SDK, in the output cap field the SDK already declares for it:
 *
 * ```typescript
 * const limits: Limits = { reserve: 1024, density: 3/4, ceiling: 32768 };
 *
 * const response = await client.models.generateContent({
 *   model,
 *   contents: document,
 *   config: { maxOutputTokens: budget(limits, [document]) }
 * });
 * ```
 *
 * Limits belong to a task, not to a model. The output tokens per character of input depend on both the kind of text
 * and the tokenizer of the model serving the task. Densities are measured from the usage the task logs, and measured
 * again whenever the model or the kind of text changes. As an example, extraction from link-heavy markdown pages ran
 * to about 1.6 characters a token on one corpus, a density of about 0.6 tokens a character. A density of 1/3 or less,
 * estimated at 3 or more characters a token, would have cut those answers off before they were complete.
 *
 * Reasoning does not scale with the input. It is also best kept out of the reserve. On the same corpus, the same page
 * extracted under two seeds reasoned for 981 tokens and for 15,724, while returning the same answer both times.
 * A reserve covering the worst regime raises the cap of every short input to pay for the rare bad one. The reserve
 * thus covers the frame of the answer alone, and the ceiling covers the worst regime. Retrying a call that was cut off
 * is left to the caller, under a fresh seed. A later attempt usually lands in a regime that fits within the budget.
 *
 * Budgets are distinct from rate quotas, which connector clients apply on their own. A quota paces how many requests
 * a model receives over time, while a budget bounds what a single request may spend on its output.
 *
 * @module
 */


/**
 * The output limits of a task whose answer grows with its input.
 *
 * Limits are stated once per task, and measured again when the model serving it or the kind of text it handles changes.
 */
export type Limits = {

	/**
	 * The output tokens granted whatever the input, covering the frame of the answer.
	 */
	readonly reserve: number

	/**
	 * The output tokens granted for each character of input.
	 *
	 * Characters are counted as the `length` of JavaScript strings, where a character outside the Basic Multilingual
	 * Plane, such as an emoji, counts as two. A density measured from logged usage holds only if the logged input is
	 * counted the same way, rather than by code points or bytes as some other languages and tools count it.
	 */
	readonly density: number

	/**
	 * The most output tokens a single call may be granted, whatever its input.
	 *
	 * The ceiling bounds what a runaway call can spend. It is sized on the longest input the task expects, and allows
	 * for the worst reasoning regime observed in the logged usage of the task, on top of the longest answer.
	 */
	readonly ceiling: number

}


////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////

/**
 * Computes the output cap of a model call from the texts it is given.
 *
 * @param limits The limits of the task issuing the call
 * @param texts The texts handed to the call; `undefined` entries, such as optional fields left empty, count as no text
 *
 * @returns The `reserve` plus `density` tokens for each character of `texts`, rounded up and held at the `ceiling`
 *
 * @throws {@link !RangeError RangeError} If the `ceiling` of `limits` falls below its `reserve`
 */
export function budget({ reserve, density, ceiling }: Limits, texts: readonly (undefined | string)[]): number {

	if ( ceiling < reserve ) {

		throw new RangeError(`inconsistent ceiling <${ceiling}> below reserve <${reserve}>`);

	} else {

		const chars = texts.reduce((total, text) => total+(text?.length ?? 0), 0);

		return Math.min(ceiling, reserve+Math.ceil(density*chars));

	}

}
