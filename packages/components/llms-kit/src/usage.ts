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
 * Model usage logging.
 *
 * Lets a model connector honour the cost attribution contract of `@grafctory/llms/labels`. The connector reads the
 * labels a caller states on a request, then logs the usage of each request it issues under those labels.
 *
 * @module
 */

import { isObject, isString } from "@grafctory/core";
import type { Labels, Usage } from "@grafctory/llms/labels";
import { log } from "@grafctory/tape";


////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////

/**
 * Logs the token usage of a model request.
 *
 * Meant for model connectors, which log every request they issue. Each entry is filed under the model and states the
 * labels and tokens of the request, so a cost spike can be traced to its source from the log alone.
 *
 * @param model The id of the model the request was submitted to
 * @param labels The labels identifying the cost source of the request
 * @param usage The tokens the request consumed
 */
export function charge(model: string, labels: Labels, usage: Usage): void {

	log(["/", model]).info(
		"tokens {input} in · {output} out · {reasoning} reasoning · {labels}",
		{ model, labels, ...usage }
	);

}

/**
 * Reads the labels a request states.
 *
 * Meant for model connectors merging the labels a caller states on a request, such as its `labels` or `metadata`,
 * with the labels of the client: entries whose value is not a string carry no label and are left out.
 *
 * @param value The value the request states its labels in
 *
 * @returns The string-valued entries of `value`, or no label if it is not an object
 */
export function stated(value: unknown): Labels {

	return isObject(value)
		? Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => isString(entry[1])))
		: {};

}
