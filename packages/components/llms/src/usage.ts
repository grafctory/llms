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
 * Model usage.
 *
 * Keeps the tokens model calls spend bounded per call and traceable to their source. A task sizes the output cap of
 * each call with a {@link budget}, from {@link Limits} it states once. A {@link CompletionError} tells the task that a
 * call returned an incomplete answer, and why. The task names the source of its cost with {@link Labels}. Every
 * model connector logs the {@link Usage} of each request under them, so the log alone traces a cost spike to its job.
 *
 * # Output Budgets
 *
 * A {@link budget} sizes the output cap of a model call on the text it is given, for tasks whose answer grows with
 * their input, such as extraction or translation. No fixed cap serves these tasks well. A cap that suits the usual
 * input cuts off the longest one on every run. A cap sized for the longest input lets a short one spin through
 * thousands of tokens in a repetition loop before it fails. A task states its {@link Limits} once, and
 * {@link budget} turns them into the cap each call passes to the SDK, in the output cap field the SDK declares for it:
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
 * # Incomplete Answers
 *
 * The text extractors of every connector reject an answer the model did not complete with a {@link CompletionError},
 * whichever provider served the call. The answer may have been cut short, withheld by a filter or never generated.
 * The error carries the reason the provider stated, and the {@link CompletionError.kind | kind} of failure that reason
 * belongs to. Each kind calls for its own response. A caller can choose it without matching the error message or
 * mapping the reasons of each provider itself. The example below retries an answer cut short by its output cap:
 *
 * ```typescript
 * try {
 *
 *   return text(response);
 *
 * } catch ( error ) {
 *
 *   if ( error instanceof CompletionError && error.kind === "budget" ) {
 *     // retry under a fresh seed or with a larger output cap
 *   }
 *
 *   throw error;
 *
 * }
 * ```
 *
 * # Cost Attribution
 *
 * Model requests are attributed to the source of their cost, such as the job or team issuing them. A cost spike can
 * be traced to its source from the log alone, and from the provider billing reports where the provider accepts labels.
 *
 * Each entry is logged at the `info` level under the category `["/", model]`, naming the model the request was
 * submitted to. Its `model` and `labels` properties let a log sink aggregate spend by model or by any label.
 *
 * A log sink can read the `input`, `output` and `reasoning` properties of an entry as a {@link Usage}. The `output`
 * count already includes the `reasoning` tokens, so adding the two would count reasoning twice.
 *
 * @module
 */

import type { Optional } from "@grafctory/core";
import { some, type Some } from "@grafctory/core/arrays";


/**
 * Model request labels.
 *
 * Identify the source the {@link Usage} of a request is attributed to: each key names a label, such as `job` or
 * `team`, and its value identifies the source along that label, such as `events-loader` or `data`.
 *
 * The labels of a request are logged with its usage. Where the provider accepts them, they are also attached to the
 * request itself, so its cost is split by source in the provider billing reports as well.
 *
 * > [!NOTE]
 * >
 * > Each provider sets its own limits on keys, values and their number: model connectors bring labels within the
 * > limits of their provider before attaching them to a request, and log them as supplied.
 *
 * @example
 *
 * ```typescript
 * const labels: Labels = { job: "events-loader", team: "data" };
 * ```
 */
export type Labels = {

	readonly [label: string]: string

}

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

/**
 * Token usage of a model request.
 *
 * States what a request consumed in the terms all providers bill by, so usage logged for any of them reads alike.
 */
export type Usage = {

	/**
	 * The input tokens the request consumed, including those spent on tool use prompts.
	 */
	readonly input: number

	/**
	 * The output tokens the request consumed, including those spent on reasoning.
	 */
	readonly output: number

	/**
	 * The output tokens the request spent on reasoning alone.
	 */
	readonly reasoning: number

}


/**
 * Rejection of an answer the model did not complete.
 *
 * Sets an incomplete answer apart from a malformed one. A complete answer may still follow from another attempt,
 * once the caller has acted on the {@link kind} of failure that left this one incomplete.
 */
export class CompletionError extends Error {

	/**
	 * The name logs and stack traces show for the error.
	 */
	override readonly name = "CompletionError";

	/**
	 * The kind of failure {@link reason} belongs to.
	 *
	 * - `budget` The answer was cut short by its output cap; a retry under a fresh seed or a larger cap may complete it
	 * - `filter` The answer was withheld by a content filter; a different prompt may get it through
	 * - `other` The answer is incomplete for any other reason the provider states
	 */
	readonly kind: "budget" | "filter" | "other";

	/**
	 * The reason the provider gave for the incomplete answer, verbatim.
	 *
	 * The reason is a finish reason for an answer the model stopped, or a block reason for a prompt the provider
	 * refused. Its values differ from provider to provider, while {@link kind} reads alike for every one of them.
	 */
	readonly reason: string;

	/**
	 * Creates a rejection of an incomplete answer.
	 *
	 * @param kind The kind of failure `reason` belongs to
	 * @param reason The reason the provider gave for the incomplete answer
	 */
	constructor(kind: CompletionError["kind"], reason: string) {

		super(`incomplete generation of kind <${kind}> with reason <${reason}>`);

		this.kind = kind;
		this.reason = reason;

	}

}


////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////

/**
 * Computes the output cap of a model call from the input it is given.
 *
 * @param limits The limits of the task issuing the call
 * @param input The text or texts handed to the call, as a lone value or any iterable of them; `undefined` texts,
 *              such as optional fields left empty, count as no text and add nothing to the budget beyond the reserve
 *
 * @returns The `reserve` plus `density` tokens for each character of `input`, rounded up and held at the `ceiling`
 *
 * @throws {@link !RangeError RangeError} If the `ceiling` of `limits` falls below its `reserve`
 */
export function budget({ reserve, density, ceiling }: Limits, input: Some<Optional<string>>): number {

	if ( ceiling < reserve ) {

		throw new RangeError(`inconsistent ceiling <${ceiling}> below reserve <${reserve}>`);

	} else {

		const chars = some(input).reduce((total, text) => total+(text?.length ?? 0), 0);

		return Math.min(ceiling, reserve+Math.ceil(density*chars));

	}

}
