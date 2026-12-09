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
 * Model cost attribution.
 *
 * Attributes model requests to the source of their cost, such as the job or team issuing them. Every model connector
 * logs each request it issues with its {@link Labels} and its token {@link Usage}, so a cost spike can be traced to
 * the job causing it from the log alone, and from the provider billing reports where the provider accepts labels.
 *
 * Each entry is logged at the `info` level under the category `["/", model]`, naming the model the request was
 * submitted to. Its properties state the `model`, the `labels` of the request and its `input`, `output` and
 * `reasoning` tokens, as {@link Usage} defines them, so a log sink can aggregate spend by any label it carries.
 *
 * @module
 */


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
