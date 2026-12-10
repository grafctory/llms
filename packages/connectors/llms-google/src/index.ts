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
 * Google model connectors.
 *
 * Connects AI jobs to Google models, ready to work alongside any other task in a pipeline. Long runs proceed reliably
 * to completion, and every result a job receives from a model can be trusted as complete. A model request stating no
 * limit on its spend is refused before it costs anything, so no job can run up an open-ended bill. The cost of each
 * request is logged under the labels of the job issuing it, so any spike can be traced back to its source.
 *
 * Stands in for the Google GenAI SDK, whose whole surface it re-exports: import SDK values and types from here rather
 * than from `@google/genai`, so they always match the client and no direct dependency on the SDK is needed.
 *
 * @module index
 *
 * @see [Gemini API documentation][gemini]
 * @see [Google GenAI SDK][genai]
 *
 * [gemini]: https://ai.google.dev/gemini-api/docs
 *
 * [genai]: https://googleapis.github.io/js-genai/release_docs/index.html
 */

import {
	BlockedReason,
	type EmbedContentResponse,
	FinishReason,
	type GenerateContentParameters,
	type GenerateContentResponse,
	GoogleGenAI,
	type GoogleGenAIOptions,
	type InteractionWebRTCConnection,
	type InteractionWebSocketConnection
} from "@google/genai";
import {
	eager,
	error,
	isArray,
	isObject,
	isString,
	type Lazy,
	memo,
	type Optional,
	safe,
	type Value
} from "@grafctory/core";
import { TooManyRequests } from "@grafctory/http";
import { createQuota, QuotaError } from "@grafctory/llms-kit/quotas";
import { charged, type Settlement, track } from "@grafctory/llms-kit/tracking";
import { charge, stated } from "@grafctory/llms-kit/usage";
import { CompletionError, type Labels, type Usage } from "@grafctory/llms/usage";
import type { Vector } from "@grafctory/llms/vectors";
import { report } from "@grafctory/tape";


export * from "@google/genai";
export { CompletionError } from "@grafctory/llms/usage";


////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////

/**
 * The model methods generating content, whose requests must state an output cap.
 */
const Generating: ReadonlySet<string> = new Set([
	"generateContent",
	"streamGenerateContent"
]);

/**
 * The model methods whose requests are paced, logged and, where they take them, labelled.
 */
const Governed: ReadonlySet<string> = new Set([
	"generateContent",
	"streamGenerateContent",
	"embedContent",
	"batchEmbedContents",
	"countTokens",
	"computeTokens",
	"predict",
	"predictLongRunning"
]);

/**
 * The model methods taking labels on Vertex AI, besides image generation on the `predict` method it shares.
 */
const Labelled: ReadonlySet<string> = new Set([
	"generateContent",
	"streamGenerateContent",
	"predictLongRunning"
]);

/**
 * The statuses of an interaction still running, whose usage is yet to be logged.
 */
const Ongoing: ReadonlySet<string> = new Set([
	"in_progress",
	"queued",
	"idle"
]);

/**
 * The events ending a live interaction, mapped to the status they leave it in.
 */
const Terminal: ReadonlyMap<string, string> = new Map([
	["interaction.completed", "completed"],
	["interaction.cancelled", "cancelled"],
	["interaction.canceled", "cancelled"]
]);

/**
 * The finish reasons of a reply withheld by a content filter.
 */
const Filtered: ReadonlySet<string> = new Set([
	FinishReason.SAFETY,
	FinishReason.RECITATION,
	FinishReason.BLOCKLIST,
	FinishReason.PROHIBITED_CONTENT,
	FinishReason.SPII,
	FinishReason.IMAGE_SAFETY,
	FinishReason.IMAGE_PROHIBITED_CONTENT,
	FinishReason.IMAGE_RECITATION,
	FinishReason.MODEL_ARMOR
]);

/**
 * The block reasons of a prompt blocked by a content filter.
 */
const Blocked: ReadonlySet<string> = new Set([
	BlockedReason.SAFETY,
	BlockedReason.BLOCKLIST,
	BlockedReason.PROHIBITED_CONTENT,
	BlockedReason.IMAGE_SAFETY,
	BlockedReason.MODEL_ARMOR,
	BlockedReason.JAILBREAK
]);


////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////

/**
 * Creates a Gemini API client that works around known API limitations.
 *
 * The client exposes the full {@link GoogleGenAI} surface, behaving as the SDK client does but for the defects it works
 * around and for the requests it refuses as leaving their spend unbounded. Every request naming a model is paced
 * against the published rate quotas and logged with its cost, whichever SDK surface issues it, so requests sent
 * through `models` and `interactions` alike keep within the quota over long runs.
 *
 * @param options The client options, as accepted by the {@link GoogleGenAI} constructor; if omitted, the SDK defaults
 *                apply, reading the API key for the Gemini API from the environment. Vertex AI is reached instead by
 *                setting `vertexai`, `project` and `location`, with Google Cloud project credentials. Transient
 *                failures of `models` requests are retried with the SDK default retry options. Options set in
 *                `httpOptions.retryOptions` apply in their place, and setting it to undefined disables retries. A
 *                custom `httpOptions.fetch` is retained and issues every request, paced or not, so transport
 *                customisations such as proxies and test doubles keep applying to every request
 * @param options.labels The labels identifying the cost source of the requests the client issues, either fixed or
 *                       computed on each request, so that they can name the job issuing it from the context it runs
 *                       in; merged with the labels of the request, which win on shared keys
 *
 * @returns A client sharing throttling and logging among requests to the same model, whether its id is stated bare
 *          or with a `models/` prefix, so that both spellings of a model id draw on the single rate quota they share
 *
 * @remarks
 *
 * A client is meant to be configured once by the consumer binding it, so that credentials and endpoint are settled for
 * a whole execution rather than repeated by each job that draws on the same models.
 *
 * The client takes over four concerns the API and the SDK leave to the caller:
 *
 * - **Spend bounds**: a request is refused unless it states every limit on its spend, as no default fits every task. A
 *   content generation request, streamed or not, must state `maxOutputTokens`. An interaction naming a model must state
 *   `max_output_tokens` in its `generation_config`. A request stating no output cap fails with a 400 error naming the
 *   model, the labels and the missing field. The error is the bad request error of the SDK surface issuing the request,
 *   an `ApiError` on `models` and a `BadRequestError` on `interactions`, and is never retried. A request declaring
 *   `CallableTool` tools with automatic function calling enabled must also state
 *   `automaticFunctionCalling.maximumRemoteCalls`, or it fails with an {@link !Error Error}. Both checks run before
 *   anything reaches the model, and a request stating its bounds is issued exactly as the SDK issues it. Requests
 *   generating no tokens, such as embeddings, token counts and image or video generation, need no output cap. Requests
 *   submitted through a batch job are issued unchecked, so the caller must bound their output by other means.
 *
 *   A generation the API cuts short at its per-request token limit is continued by the SDK with further requests,
 *   unless the request disables automatic continuation. Every further request is checked, paced and logged as the
 *   first one is. The output cap bounds the whole chain only for content generation on the Gemini API. On Vertex AI,
 *   and for interactions on either platform, the cap may apply to each request of the chain, so continuation may
 *   multiply the output it allows. Disable automatic continuation where the total output must stay within the cap.
 *
 * - **Quota control**: every request naming a model is paced against a per-model adaptive throttle. A request rejected
 *   over the rate quota is resumed after the `RetryInfo` delay the API advertises, so a long run keeps within the quota
 *   instead of failing on 429 errors. The API states the request limit of a model only when rejecting a request over
 *   it, so a model runs as fast as the throttle finds feasible until its first rejection over requests per minute, and
 *   is then held to the limit that rejection states. Other transient failures, such as an overloaded model, are left to
 *   the SDK retry, so a run survives a spike in demand rather than aborting on the first one. Requests naming no model,
 *   such as file uploads or interaction polls, are issued unpaced, as no model quota applies to them.
 *
 * - **Function calling**: the SDK resolves the function calls of a request declaring `CallableTool` tools, issuing one
 *   paced request per turn, up to the `automaticFunctionCalling.maximumRemoteCalls` turns the request states. The
 *   request fails with an {@link !Error Error} if the turn limit runs out while the model still requests function
 *   calls, streamed or not, so a generation cut short is never taken as complete and no turn beyond the limit is paid.
 *   The `usageMetadata` of a returned response states the usage of its last turn alone, while the log accounts for
 *   every turn, so the cost of the whole request can still be traced from the log.
 *
 * - **Property order**: a JSON response requested with a `responseJsonSchema` lists the properties of each object in
 *   the order the schema declares them, nested objects included, rather than alphabetically with required ones first.
 *   An object stating its own `propertyOrdering` keeps it, and the caller's schema is never modified. The order is a
 *   strong hint the model may not strictly follow, so properties whose values are needed must still be required.
 *   Property names made of digits alone always come first, as JavaScript lists them ahead of any other key.
 *
 * > [!WARNING]
 * >
 * > An interaction naming an `agent` rather than a model is issued with no output cap check, as the API offers no
 * > output cap on agent interactions. Its spend is left unbounded, so bound agent runs by other means.
 * >
 * > An interaction naming a Genie model must still state an output cap. The API is not known to enforce that cap on
 * > Genie models. Their spend is reliably bounded only by the 120 s limit the API sets on every Genie session.
 *
 * > [!WARNING]
 * >
 * > A JSON response requested with `tools` enabled requires a Gemini 3 or later model. Earlier models reject a response
 * > schema alongside `tools`: the request then fails with the API error, and no other model is ever substituted for the
 * > one the caller named, so the response is always generated by the requested model or not at all.
 *
 * Every response to a content generation request or to an interaction, streamed or not, is logged with its model,
 * labels and token usage, one entry per request, so a cost spike can be traced to the job causing it from the log
 * alone. Input tokens include those spent on tool use prompts, output tokens those spent on reasoning, which are also
 * stated on their own. A stream dropped before it ends is logged with the usage it stated so far. An interaction still
 * running when created, such as a background or a live one, is logged once under its creation labels. The entry is
 * written as soon as the client sees the interaction finished, in a response to the creating request or to a later
 * poll. On a connection opened through `interactions.connect`, the first event completing or cancelling a live
 * interaction also shows it finished, and the entry states the usage of that event. The connection relays every event
 * unchanged, and the interaction is logged whether or not the caller reads them. A connection closed or detached before
 * that event logs nothing, as the interaction stays resumable. An interaction the client never sees finished is never
 * logged, and its usage then appears only in the billing reports and usage dashboards of the provider.
 *
 * Labels are attached to content, image and video generation requests and to interactions on Vertex AI alone, where
 * they also split billing reports. Vertex AI accepts at most 64 labels per request, with keys and values of up to 63
 * lowercase letters, digits, underscores and dashes, keys opening with a letter. The client labels, merged with the
 * labels of the request, are brought within these limits before they are attached, so that a path such as
 * `/events/coimbra-university` is always sent as `events-coimbra-university`, and they are logged as supplied. Where
 * they exceed the label count, client labels are dropped first. The Gemini Developer API rejects labels altogether, so
 * there client labels are only logged, and requests carry only the labels the caller stated on them.
 *
 * > [!NOTE]
 * >
 * > Interactions retry transient failures under their own SDK policy, whatever `httpOptions.retryOptions` states. Live
 * > API sessions opened through `live.connect` are not live interactions. They run over a WebSocket the client cannot
 * > reach, so they are neither paced, labelled nor logged. They are not refused for stating no output cap either, so
 * > their spend stays unbounded unless the caller states an output cap on each session or bounds it by other means.
 *
 * @see [Function calling][function-calling]
 * @see [Structured output][structured-output]
 * @see [Vertex AI structured output][vertex-structured-output]
 * @see [Rate limits][rate-limits]
 * @see [js-genai#727][js-genai-727]
 *
 * [function-calling]: https://ai.google.dev/gemini-api/docs/function-calling
 *
 * [structured-output]: https://ai.google.dev/gemini-api/docs/structured-output
 *
 * [vertex-structured-output]: https://docs.cloud.google.com/vertex-ai/generative-ai/docs/multimodal/control-generated-output
 *
 * [rate-limits]: https://ai.google.dev/gemini-api/docs/rate-limits
 *
 * [js-genai-727]: https://github.com/googleapis/js-genai/issues/727
 */
export function createGoogleAI({ labels = {}, ...options }: GoogleGenAIOptions & {

	readonly labels?: Lazy<Labels>

} = {}) {

	const dispatch = options.httpOptions?.fetch ?? fetch;

	/**
	 * Retrieves the rate quota shared by all requests to a model, opening it on first request.
	 *
	 * @param model The target model name, as the request URL or payload states it
	 *
	 * @returns The quota registered for `model`, retained for the lifetime of the client (see {@link memo})
	 */
	const quotas = memo(createQuota);

	/**
	 * The interactions created by the client and still running, with the model and labels they were created under.
	 */
	const running = new Map<string, Source>();

	/**
	 * The interactions whose usage was already logged, retained so that later polls never log them again.
	 */
	const logged = new Set<string>();

	/**
	 * The interactions known to run live, created idle or connected to, which have not finished at `requires_action`.
	 */
	const live = new Set<string>();

	// empty retry options enable the SDK default retry on models requests, as interactions already have it

	const ai = new GoogleGenAI({
		...options,
		httpOptions: { retryOptions: {}, ...options.httpOptions, fetch: submit }
	});

	// the interactions getter has no setter, so the instance it caches is patched in place

	Object.assign(ai.interactions, {

		connect: (connect =>

				async (...args: Parameters<typeof connect>) => observed(await connect(...args))

		)(ai.interactions.connect.bind(ai.interactions))

	});


	return Object.assign(ai, { // patch to work around known issues

		models: Object.assign(ai.models, {

			generateContent: (generateContent =>

					async (params: GenerateContentParameters) => bounded(params, await generateContent(restricted(params)))

			)(ai.models.generateContent.bind(ai.models)),

			generateContentStream: (generateContentStream =>

					async (params: GenerateContentParameters) => streamed(params, await generateContentStream(restricted(params)))

			)(ai.models.generateContentStream.bind(ai.models))

		})

	});


	/**
	 * Dispatches a request, governing it where it targets a model or reports on an interaction.
	 *
	 * @param input The endpoint the request is addressed to
	 * @param init The request to dispatch
	 *
	 * @returns The response to the request, resumed as many times as the rate quota requires; a 400 response if the
	 *          request generates tokens and states no output cap, in which case it never reaches the model
	 *
	 * @throws {@link !TypeError TypeError} If the request cannot be dispatched
	 */
	async function submit(input: string | URL | Request, init?: RequestInit): Promise<Response> {

		const url = input instanceof Request ? input.url : `${input}`;
		const method = (input instanceof Request ? input.method : init?.method ?? "GET").toUpperCase();
		const route = routed(new URL(url).pathname, method);

		if ( route === undefined ) { // nothing to govern

			return await dispatch(input, init);

		} else if ( route.kind === "poll" ) {

			return await track(await dispatch(input, init), interacted(undefined));

		} else {

			return await governed(url, route, input instanceof Request ? {
				method: input.method,
				headers: input.headers,
				signal: input.signal,
				body: await input.text(),
				...init
			} : init ?? {});

		}

	}

	/**
	 * Dispatches a request that targets a model or opens an interaction, under the rate quota of the model it names.
	 *
	 * Its token usage is logged under the client labels merged with the request ones (see {@link label}).
	 *
	 * @param url The endpoint the request is addressed to
	 * @param route The route the request takes
	 * @param request The request to dispatch, its body read in full
	 *
	 * @returns The response to `request`, resumed as many times as the rate quota requires; a 400 response if the
	 *          request generates tokens and states no output cap, in which case it never reaches the model
	 */
	async function governed(url: string, route: Exclude<Route, {
		readonly kind: "poll"
	}>, request: RequestInit): Promise<Response> {

		const text = request.body;
		const payload: unknown = isString(text) ? safe(() => JSON.parse(text)) : undefined;
		const model = route.kind === "interaction" ? named(payload) : route.model;

		if ( model === undefined || !isObject(payload) ) { // nothing to pace against

			return await dispatch(url, request);

		} else {

			const { tags, body } = label(route, payload);
			const missing = uncapped(route, payload);

			if ( missing !== undefined ) {

				return refused(model, tags, missing);

			} else {

				const response = await paced(model, () => dispatch(url, { ...request, body: JSON.stringify(body) }));

				return route.kind === "interaction"
					? await track(response, interacted({ model, tags }))
					: await track(response, charged(model, tags, consumed));

			}

		}

	}

	/**
	 * Labels a request with the client labels, stating the declared property order of its response schema.
	 *
	 * The client labels are computed anew for each request, so that they can name the job issuing it.
	 *
	 * @param route The route the request takes
	 * @param payload The request payload
	 *
	 * @returns The client labels merged with the request ones, which win on shared keys, paired with the payload to
	 *          dispatch, carrying them on Vertex AI brought within its limits (see {@link normalise}) where the route
	 *          takes labels, and left as it stands on the Gemini Developer API, which rejects labels in any form
	 */
	function label(route: Route, payload: Record<string, unknown>): {

		readonly tags: Labels
		readonly body: Record<string, unknown>

	} {

		const request = stated(payload["labels"]);

		// request labels lead, so that the provider count limit drops client labels first, and win on shared keys

		const tags = { ...request, ...eager(labels), ...request };
		const body = ordered(payload);

		return {
			tags,
			body: ai.vertexai && labelled(route, payload) ? { ...body, labels: normalise(tags) } : body
		};

	}

	/**
	 * Submits a request under the quota of the model it targets.
	 *
	 * A rejection over the rate quota holds the model to the request limit it states, if any, from the next request on.
	 *
	 * @param model The model the request targets
	 * @param attempt The request to submit, issued anew on every attempt
	 *
	 * @returns The response to `attempt`, resumed as many times as the rate quota requires; a rejection advertising no
	 *          delay is returned as it stands, leaving its recovery to the retry policy of the SDK
	 */
	function paced(model: string, attempt: () => Promise<Response>): Promise<Response> {

		const quota = quotas(model);

		return quota.submit(async () => {

			const response = await attempt();
			const reasons = await details(response);

			quota.limit(advertised(reasons));

			const delay = retry(reasons);

			return delay === undefined ? response : error(new QuotaError(delay));

		});

	}

	/**
	 * Creates the settlement logging the usage of an interaction once a response shows it finished.
	 *
	 * Each interaction is logged once, under the model and labels it was created with if the client created it.
	 * Otherwise it is logged under the model the response states and the client labels computed when it arrives.
	 *
	 * @param source The model and labels of the request creating the interaction, or undefined for a poll
	 *
	 * @returns A settlement tracking the state the response states for the interaction
	 */
	function interacted(source: Optional<Source>): Settlement<Interaction> {

		return {

			initial: {},
			reduce: (state, payload) => ({ ...state, ...interaction(payload) }),

			settle: ({ id, model, status, usage }) => {

				const pending = id !== undefined && !logged.has(id);
				const waiting = status === undefined || Ongoing.has(status)
					|| pending && status === "requires_action" && live.has(id);

				if ( pending && !waiting ) {

					const origin = running.get(id) ?? source ?? { model: model ?? "", tags: eager(labels) };

					logged.add(id);
					running.delete(id);
					live.delete(id);

					charge(origin.model, origin.tags, usage ?? { input: 0, output: 0, reasoning: 0 });

				} else if ( pending ) {

					if ( status === "idle" ) {
						live.add(id);
					}

					if ( source !== undefined ) {
						running.set(id, source);
					}

				}

			}

		};

	}

	/**
	 * Observes a live interaction connection, logging the interaction once the connection receives its ending event.
	 *
	 * @param connection The connection to observe
	 *
	 * @returns `connection`, relaying every event it receives unchanged
	 */
	function observed<C extends InteractionWebSocketConnection | InteractionWebRTCConnection>(connection: C): C {

		const { id } = connection;
		const { settle } = interacted(undefined);

		// the SDK transports hand every frame to the connection handler, whether or not the caller drains receive()

		const handleMessage = connection.handleMessage.bind(connection);

		live.add(id);

		return Object.assign(connection, {

			handleMessage: (data: unknown) => {

				handleMessage(data);

				framed(data)
					.filter(event => isObject(event) && isString(event["event_type"]) && Terminal.has(event["event_type"]))
					.forEach(event => settle({ id, ...interaction(event) }));

			}

		});

	}

}


////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////

/**
 * Extracts the output text of a Gemini API response.
 *
 * Thinking parts and function calls are skipped, so only the text generated for the caller is returned. Text the model
 * stopped before finishing is never returned as complete. A response stating any finish reason other than `STOP` is
 * rejected with a {@link CompletionError}, even when it carries some text. A reply cut short by the output budget
 * (`MAX_TOKENS`) is of kind `budget`. A reply withheld by a content filter, such as `SAFETY` or `RECITATION`, is of
 * kind `filter`. A reply stopped for any other reason is of kind `other`. A response whose prompt was blocked is
 * rejected the same way, with the block reason as its reason. A streamed chunk stating no finish reason yet is
 * accepted, so a caller can read the chunks of a stream as they arrive, without waiting for the stream to end.
 *
 * @param response The response of a `generateContent` request, or a chunk of a `generateContentStream` one
 *
 * @returns The trimmed output text of `response`, joining the text of multiple parts with blank lines
 *
 * @throws {@link CompletionError} If the prompt of `response` was blocked, or if the model stopped `response` early
 * @throws {@link !Error Error} If `response` carries no output text, as a finished reply made of function calls alone
 */
export function text(response: GenerateContentResponse): string {

	const blocked = response.promptFeedback?.blockReason;
	const candidate = response.candidates?.[0];
	const reason = candidate?.finishReason;
	const parts = (candidate?.content?.parts ?? []).filter(part => part.text && !part.thought);

	if ( blocked !== undefined ) {

		throw new CompletionError(Blocked.has(blocked) ? "filter" : "other", blocked);

	} else if ( reason !== undefined && reason !== FinishReason.STOP ) {

		throw new CompletionError(kind(reason), reason);

	} else if ( parts.length === 0 ) {

		throw new Error("missing output text");

	} else {

		return parts.map(part => part.text).join("\n\n").trim();

	}

}

/**
 * Extracts the output text of a Gemini API response as a JSON payload.
 *
 * The payload is parsed from the output text produced under the requested response schema, and typed as `T` without
 * further validation: callers needing guarantees on its shape must validate it themselves.
 *
 * @typeParam T The expected shape of the JSON payload
 *
 * @param response The response of a `generateContent` request carrying a response schema
 *
 * @returns The JSON payload parsed from the output text of `response`
 *
 * @throws {@link CompletionError} If the prompt of `response` was blocked or the model stopped `response` early
 * @throws {@link !Error Error} If `response` carries no output text, or if its finished text is not well-formed JSON
 */
export function json<T extends Value = Value>(response: GenerateContentResponse): T {

	const output = text(response);

	try {

		return JSON.parse(output);

	} catch ( e ) {

		throw new Error(`malformed model response <${report(e)}>`);

	}

}

/**
 * Extracts the embedding of a Gemini API response.
 *
 * @param response The response of an `embedContent` request
 *
 * @returns The {@link Vector} embedded for the first content of `response`, or an empty array if it carries none
 */
export function embedding(response: EmbedContentResponse): Vector {

	return response.embeddings?.[0]?.values ?? [];

}


////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////

/**
 * The model and labels a request was submitted with.
 */
type Source = {

	readonly model: string
	readonly tags: Labels

}

/**
 * What the responses of an interaction state about it so far.
 */
type Interaction = {

	readonly id?: string
	readonly model?: string
	readonly status?: string
	readonly usage?: Usage

}

/**
 * The route a request governed by the client takes.
 */
type Route =
	| { readonly kind: "model", readonly model: string, readonly method: string }
	| { readonly kind: "interaction" }
	| { readonly kind: "poll" }


////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////

/**
 * States the route a request takes through the client.
 *
 * @param path The path of the request URL
 * @param method The HTTP method of the request
 *
 * @returns The route of a model method call naming its model in the URL, of an interaction creation or of an
 *          interaction poll; undefined for any other request, which the client leaves ungoverned
 */
function routed(path: string, method: string): Optional<Route> {

	const [, model, verb] = path.match(/\/([^/:]+):(\w+)$/) ?? [];

	if ( isString(model) && isString(verb) && Governed.has(verb) ) {

		return { kind: "model", model, method: verb };

	} else if ( method === "POST" && path.endsWith("/interactions") ) {

		return { kind: "interaction" };

	} else if ( method === "GET" && /\/interactions\/[^/:]+$/.test(path) ) {

		return { kind: "poll" };

	} else {

		return undefined;

	}

}

/**
 * States whether a request takes labels on Vertex AI.
 *
 * @param route The route the request takes
 * @param payload The request payload
 *
 * @returns True for content, image and video generation and for interaction creation; false otherwise, including the
 *          embedding requests that share the `predict` method with image generation on Vertex AI
 */
function labelled(route: Route, payload: Record<string, unknown>): boolean {

	const instances = payload["instances"];

	return route.kind === "interaction" || route.kind === "model" && (Labelled.has(route.method)
		|| route.method === "predict" && isArray(instances)
		&& instances.some(instance => isObject(instance) && "prompt" in instance)
	);

}

/**
 * States the model an interaction is created for.
 *
 * @param payload The payload of the interaction creation request
 *
 * @returns The model or the agent named by `payload`, or undefined if it names neither
 */
function named(payload: unknown): Optional<string> {

	if ( isObject(payload) && isString(payload["model"]) ) {

		return payload["model"];

	} else if ( isObject(payload) && isString(payload["agent"]) ) {

		return payload["agent"];

	} else {

		return undefined;

	}

}

/**
 * Identifies the output cap field missing from a request that generates tokens.
 *
 * @param route The route the request takes
 * @param payload The request payload
 *
 * @returns The name of the output cap field the request leaves unstated, if it generates content or creates an
 *          interaction naming a model; undefined if it states its cap, generates no tokens or names an agent
 */
function uncapped(route: Route, payload: Record<string, unknown>): Optional<string> {

	if ( route.kind === "model" && Generating.has(route.method) ) {

		return missing(payload["generationConfig"], "maxOutputTokens");

	} else if ( route.kind === "interaction" && isString(payload["model"]) ) {

		return missing(payload["generation_config"], "max_output_tokens");

	} else { // interactions naming an agent are exempt, as the API offers no output cap on them

		return undefined;

	}


	function missing(config: unknown, field: string): Optional<string> {
		return isObject(config) && typeof config[field] === "number" ? undefined : field;
	}

}

/**
 * Answers a request stating no output cap on behalf of the API, so that it never reaches the model.
 *
 * @param model The model the request targets
 * @param labels The labels of the request
 * @param field The output cap field the request leaves unstated
 *
 * @returns A 400 response the SDK raises as a bad request error and never retries, naming `model`, `labels` and `field`
 */
function refused(model: string, labels: Labels, field: string): Response {

	return Response.json({
		error: {
			code: 400,
			status: "INVALID_ARGUMENT",
			message: `missing <${field}> output cap for model <${model}> with labels [${listed()}]`
		}
	}, { status: 400 });


	function listed(): string {
		return Object.entries(labels).map(([key, value]) => `${key}=${value}`).join(", ");
	}

}

/**
 * Fails a content generation request whose function calling loop states no turn limit.
 *
 * @param params The request to check
 *
 * @returns `params`, unchanged
 *
 * @throws {@link !Error Error} If `params` runs a function calling loop and states no `maximumRemoteCalls` turn limit
 */
function restricted(params: GenerateContentParameters): GenerateContentParameters {

	const { automaticFunctionCalling: { maximumRemoteCalls } = {} } = params.config ?? {};

	return looping(params) && maximumRemoteCalls === undefined
		? error(`missing <automaticFunctionCalling.maximumRemoteCalls> turn limit for model <${params.model}>`)
		: params;

}

/**
 * States whether the SDK resolves the function calls of a content generation request.
 *
 * @param params The request to inspect
 *
 * @returns True if `params` declares callable tools and leaves automatic function calling enabled; false otherwise
 */
function looping(params: GenerateContentParameters): boolean {

	const { tools = [], automaticFunctionCalling: { disable = false } = {} } = params.config ?? {};

	// callable tools are class instances, which the plain object guard isObject rejects

	return !disable && tools.some(tool =>
		typeof tool === "object" && tool !== null && "callTool" in tool && typeof tool.callTool === "function"
	);

}

/**
 * Fails a content generation whose function calling loop ran out of turns.
 *
 * The SDK returns the last response of a loop that runs out of turns as it stands, function calls included, so the
 * caller would otherwise take a generation cut short for a complete one and act on a partial answer.
 *
 * @param params The request the response was generated for
 * @param response The response returned by the SDK
 *
 * @returns `response`, unless it still requests function calls the SDK loop was expected to resolve
 *
 * @throws {@link !Error Error} If the turn limit of the loop ran out with function calls still pending
 */
function bounded(params: GenerateContentParameters, response: GenerateContentResponse): GenerateContentResponse {

	const { automaticFunctionCalling: { maximumRemoteCalls } = {} } = params.config ?? {};

	return looping(params) && (response.functionCalls?.length ?? 0) > 0
		? error(`exhausted turn limit <${maximumRemoteCalls}> with pending function calls`)
		: response;

}

/**
 * Fails a streamed content generation whose function calling loop ran out of turns.
 *
 * Once the turn limit is spent, the SDK still issues one more request and ends the stream with its function calls left
 * unresolved. The caller would then pay for a turn beyond the limit and take a generation cut short for a complete
 * one, whereas a generation that is not streamed stops at the limit and fails, as checked by {@link bounded}.
 *
 * @param params The request the stream was generated for
 * @param chunks The stream returned by the SDK
 *
 * @returns A stream relaying every chunk of `chunks` as it arrives
 *
 * @throws {@link !Error Error} Once the turn limit runs out, before the SDK issues a request beyond it
 */
async function* streamed(
	params: GenerateContentParameters,
	chunks: AsyncGenerator<GenerateContentResponse>
): AsyncGenerator<GenerateContentResponse> {

	const { automaticFunctionCalling: { maximumRemoteCalls = Infinity } = {} } = params.config ?? {};

	let turns = 0; // ;(let) the turns whose function calls the SDK resolved so far

	for await (const chunk of chunks) { // ;(loop) relays an async stream, which has no functional form in ES2022

		yield chunk;

		// the SDK closes each turn with a user chunk carrying the responses to the calls it resolved; it only runs
		// turns for requests stating a turn limit, as restricted ensures before the stream opens

		if ( chunk.candidates?.[0]?.content?.role === "user" && ++turns >= maximumRemoteCalls ) {
			error(`exhausted turn limit <${maximumRemoteCalls}> with pending function calls`);
		}

	}

}

/**
 * States the declared property order of the response schema of a content generation request.
 *
 * Gemini generates the properties of a structured answer alphabetically, required ones first, unless the schema
 * states a `propertyOrdering`, which the SDK never derives from a `responseJsonSchema`.
 *
 * @param payload The request payload to prepare
 *
 * @returns A copy of `payload` whose `responseJsonSchema` states the declared property order of every object schema
 *          lacking one, or `payload` itself, unchanged, if it requests no JSON schema for the response
 *
 * @see [Vertex AI structured output][vertex-structured-output]
 *
 * [vertex-structured-output]: https://docs.cloud.google.com/vertex-ai/generative-ai/docs/multimodal/control-generated-output
 */
function ordered(payload: Record<string, unknown>): Record<string, unknown> {

	const config = payload["generationConfig"];

	return !isObject(config) || config["responseJsonSchema"] === undefined ? payload : {
		...payload,
		generationConfig: { ...config, responseJsonSchema: order(config["responseJsonSchema"]) }
	};


	function order(schema: unknown): unknown {

		if ( isObject(schema) ) {

			const { properties } = schema;

			const keys = isObject(properties) ? Object.keys(properties) : [];

			return {
				...Object.fromEntries(Object.entries(schema).map(([keyword, value]) =>
					[keyword, nested(keyword, value)]
				)),
				...(keys.length > 0 && !("propertyOrdering" in schema) ? { propertyOrdering: keys } : {})
			};

		} else {

			return schema;

		}

	}

	function nested(keyword: string, value: unknown): unknown {

		if ( keyword === "properties" || keyword === "$defs" ) {

			return isObject(value)
				? Object.fromEntries(Object.entries(value).map(([name, schema]) => [name, order(schema)]))
				: value;

		} else if ( keyword === "items" || keyword === "additionalProperties" ) {

			return order(value);

		} else if ( keyword === "prefixItems" || keyword === "anyOf" || keyword === "oneOf" ) {

			return isArray(value) ? value.map(order) : value;

		} else {

			return value;

		}

	}

}


/**
 * Retrieves the details of a rejection over the rate quota.
 *
 * @param response The response to inspect
 *
 * @returns The error details stated by `response`, if it reports an exhausted quota; an empty list otherwise
 */
async function details(response: Response): Promise<readonly Record<string, unknown>[]> {

	const text = response.status === TooManyRequests ? await response.clone().text().catch(() => "") : "";
	const payload: unknown = safe(() => JSON.parse(text));

	const reasons = isObject(payload) && isObject(payload["error"]) ? payload["error"]["details"] : undefined;

	return isArray(reasons) ? reasons.filter(reason => isObject(reason)) : [];

}

/**
 * States the delay a request rejected over the rate quota is to be retried after.
 *
 * @param details The details of the rejection to recover from
 *
 * @returns The delay advertised by the API, in ms, if `details` carry a `RetryInfo` detail; undefined otherwise, which
 *          leaves the rejection to the SDK and to the retry policy it was configured with
 *
 * @see [Rate limits][rate-limits]
 *
 * [rate-limits]: https://ai.google.dev/gemini-api/docs/rate-limits
 */
function retry(details: readonly Record<string, unknown>[]): Optional<number> {

	const delay = details
		.find(detail => `${detail["@type"]}`.includes("RetryInfo"))
		?.["retryDelay"];

	const match = `${delay}`.match(/^(\d+(?:\.\d+)?)s$/);

	return match?.[1] !== undefined ? Math.ceil(parseFloat(match[1])*1000) : undefined;

}

/**
 * States the request limit a rejection over the rate quota advertises for its model.
 *
 * @param details The details of the rejection to inspect
 *
 * @returns The requests per minute stated by a `QuotaFailure` violation of a per-minute request quota, if `details`
 *          carry one; undefined otherwise, as the limits of token and daily quotas have no bearing on the pace
 *
 * @see [Rate limits][rate-limits]
 *
 * [rate-limits]: https://ai.google.dev/gemini-api/docs/rate-limits
 */
function advertised(details: readonly Record<string, unknown>[]): Optional<number> {

	const violations = details
		.find(detail => `${detail["@type"]}`.includes("QuotaFailure"))
		?.["violations"];

	const limit = Number((isArray(violations) ? violations : [])
		.filter(violation => isObject(violation))
		.find(violation => `${violation["quotaId"]}`.includes("RequestsPerMinute"))
		?.["quotaValue"]
	);

	return Number.isFinite(limit) && limit > 0 ? limit : undefined;

}


/**
 * States the token usage of a content generation response.
 *
 * @param payload The response payload or streamed chunk to inspect
 *
 * @returns The usage stated by `payload`, input tokens including tool use prompts and output tokens including
 *          reasoning, or undefined if `payload` states none, as streamed chunks and other methods may not
 */
function consumed(payload: unknown): Optional<Usage> {

	const usage = isObject(payload) && isObject(payload["usageMetadata"]) ? payload["usageMetadata"] : undefined;

	return usage === undefined ? undefined : {
		input: count(usage["promptTokenCount"])+count(usage["toolUsePromptTokenCount"]),
		output: count(usage["candidatesTokenCount"])+count(usage["thoughtsTokenCount"]),
		reasoning: count(usage["thoughtsTokenCount"])
	};

}

/**
 * States what an interaction response or streamed event reports about its interaction.
 *
 * An event ending the interaction without stating a status reports the status the event implies.
 *
 * @param payload The interaction, or the streamed event, to inspect
 *
 * @returns The id, model, status and usage stated by `payload`, each left out where it states none; events not
 *          reporting on the interaction as a whole, such as step events, state nothing
 */
function interaction(payload: unknown): Interaction {

	const type = isObject(payload) ? payload["event_type"] : undefined;

	const state = !isObject(payload) || isString(type) && !type.startsWith("interaction.") ? {}
		: isObject(payload["interaction"]) ? payload["interaction"]
			: payload;

	const id = state["id"] ?? state["interaction_id"];
	const model = state["model"] ?? state["agent"];
	const status = state["status"] ?? (isString(type) ? Terminal.get(type) : undefined);
	const usage = state["usage"];

	return {
		...(isString(id) ? { id } : {}),
		...(isString(model) ? { model } : {}),
		...(isString(status) ? { status } : {}),
		...(isObject(usage) ? {
			usage: {
				input: count(usage["total_input_tokens"])+count(usage["total_tool_use_tokens"]),
				output: count(usage["total_output_tokens"])+count(usage["total_thought_tokens"]),
				reasoning: count(usage["total_thought_tokens"])
			}
		} : {})
	};

}

/**
 * Decodes a frame received on a live interaction connection.
 *
 * @param data The frame to decode, as text or as UTF-8 bytes
 *
 * @returns The events carried by `data`, either a batch or a single one; an empty list if `data` is not well-formed
 */
function framed(data: unknown): readonly unknown[] {

	const text = isString(data) ? data
		: data instanceof ArrayBuffer || ArrayBuffer.isView(data) ? new TextDecoder().decode(data)
			: undefined;

	const payload: unknown = text === undefined ? undefined : safe(() => JSON.parse(text));

	return isObject(payload) && isArray(payload["events"]) ? payload["events"]
		: payload === undefined ? []
			: [payload];

}

/**
 * Reads a token count.
 *
 * @param value The value to read
 *
 * @returns `value` if it is a number, 0 otherwise
 */
function count(value: unknown): number {
	return typeof value === "number" ? value : 0;
}


/**
 * Brings labels within the limits Vertex AI sets on request labels.
 *
 * Lets free-form labels, such as the `/events/coimbra-university` path of a job, be attached to requests:
 *
 * - keys and values are lowercased and stripped of diacritics
 * - every run of characters other than letters, digits, underscores and dashes is replaced by a single dash
 * - leading characters are ignored until a letter opens a key, or a letter or a digit opens a value
 * - separators closing a key or a value are ignored, and both are clipped to 63 characters
 * - entries whose key is left empty are dropped, and only the first 64 entries are kept
 *
 * @param labels The labels to normalise
 *
 * @returns The labels in `labels` rewritten within the Vertex AI limits, conforming labels unchanged
 *
 * @see [Vertex AI labels][vertex-labels]
 *
 * [vertex-labels]: https://cloud.google.com/vertex-ai/docs/general/labels
 */
function normalise(labels: Labels): Labels {

	const normalised = Object.fromEntries(Object.entries(labels)
		.map(([key, value]): [string, string] => [clean(key, /^[^a-z]+/), clean(value, /^[^a-z0-9]+/)])
		.filter(([key]) => key !== "")
	);

	return Object.fromEntries(Object.entries(normalised).slice(0, 64));


	function clean(text: string, lead: RegExp): string {
		return text
			.normalize("NFKD")
			.replace(/\p{M}+/gu, "")
			.toLowerCase()
			.replace(/[^a-z0-9_-]+/g, "-")
			.replace(lead, "")
			.slice(0, 63)
			.replace(/[-_]+$/, "");
	}

}

/**
 * Classifies the finish reason of a reply the model stopped before finishing.
 *
 * @param reason A finish reason other than `STOP`
 *
 * @returns `budget` for a reply cut short by the output budget, `filter` for one withheld by a content filter, or
 *          `other` for any other reason, including reasons added by a later API release
 */
function kind(reason: string): CompletionError["kind"] {

	return reason === FinishReason.MAX_TOKENS ? "budget"
		: Filtered.has(reason) ? "filter"
			: "other";

}
