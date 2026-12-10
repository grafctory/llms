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
 * OpenAI model connectors.
 *
 * Connects AI jobs to OpenAI models, ready to work alongside any other task in a pipeline. Long runs proceed reliably
 * to completion, and every result a job receives from a model can be trusted as complete. A model request stating no
 * limit on its spend is refused before it costs anything, so no job can run up an open-ended bill. The cost of each
 * request is logged under the labels of the job issuing it, so any spike can be traced back to its source.
 *
 * Stands in for the OpenAI Node API Library, re-exporting its whole surface, default export included: import SDK values
 * and types from here rather than from `openai`, so they always match the client without a direct SDK dependency.
 *
 * @module index
 *
 * @see [OpenAI API documentation][openai]
 * @see [OpenAI API reference][api-reference]
 * @see [OpenAI Node API Library][openai-node]
 *
 * [openai]: https://platform.openai.com/docs
 *
 * [api-reference]: https://platform.openai.com/docs/api-reference
 *
 * [openai-node]: https://github.com/openai/openai-node
 */

import {
	eager,
	error,
	isArray,
	isBoolean,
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
import { type ClientOptions, OpenAI } from "openai";
import type { RunnerOptions } from "openai/lib/AbstractChatCompletionRunner";


export * from "openai";
export { default } from "openai";
export { CompletionError } from "@grafctory/llms/usage";


////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////

/**
 * The error type the API reports on a rejection over billing rather than over the rate quota.
 *
 * Some billing rejections report it as their error code as well, so it is also one of the `Billing` codes.
 *
 * @see [API error codes][error-codes]
 *
 * [error-codes]: https://platform.openai.com/docs/guides/error-codes
 */
const Exhausted = "insufficient_quota";

/**
 * The error codes the API reports when the account, the project or the API key has no quota left to spend.
 *
 * @see [API error codes][error-codes]
 * @see [Spend limits][spend-limits]
 *
 * [error-codes]: https://platform.openai.com/docs/guides/error-codes
 *
 * [spend-limits]: https://platform.openai.com/docs/guides/spend-limits
 */
const Billing: ReadonlySet<unknown> = new Set([
	Exhausted,
	"api_key_spend_limit_exceeded",
	"project_spend_limit_exceeded",
	"organization_spend_limit_exceeded",
	"organization_usage_limit_exceeded",
	"credit_balance_exhausted"
]);

/**
 * The statuses of a response still waiting to run or running.
 */
const Running: ReadonlySet<string> = new Set(["queued", "in_progress"]);

/**
 * The statuses of an agent session turn that ended, whose usage is stated in full.
 */
const Ended: ReadonlySet<unknown> = new Set(["completed", "failed", "cancelled"]);


////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////

/**
 * Creates an OpenAI API client paced against the published rate quotas.
 *
 * The client exposes the full {@link OpenAI} surface, with overloads, streaming and response helpers unaltered. Every
 * request naming a model is paced by a per-model adaptive throttle, so a long run keeps within the published rate
 * quota instead of failing on the 429 errors the SDK neither paces nor recovers from.
 *
 * @param options The client options, as accepted by the {@link OpenAI} constructor; if omitted, the SDK defaults
 *                apply, reading the API key from the environment. A custom `fetch` is retained and
 *                issues every request, paced or not, so transport customisations keep applying
 * @param options.labels The labels identifying the cost source of the requests the client issues, either fixed or
 *                       computed on each request, so that they can name the job issuing it from the context it runs
 *                       in; merged with the `metadata` of the request, which wins on shared keys
 *
 * @returns A client sharing throttling and logging among all requests naming the same model. Models are told apart
 *          by their exact id, so variant spellings of a model are paced independently
 *
 * @throws {@link !Error Error} An `OpenAIError` if neither `options` nor the environment supplies credentials
 *
 * @remarks
 *
 * A client is meant to be configured once by the consumer binding it, so that credentials and endpoint are settled for
 * a whole execution rather than repeated by each job that draws on the same models.
 *
 * A client served by Vertex AI through the SDK `vertex` provider keeps every guarantee the client adds. Its requests
 * are paced, checked and logged exactly as the requests the client addresses to the OpenAI API itself.
 *
 * Quota control covers every request naming a model, whichever resource issues it and whatever the SDK version
 * offers. Each model is held to the requests per minute the API states for it in the `x-ratelimit-limit-requests`
 * header of its responses, and runs as fast as the throttle finds feasible until the first response states it. A
 * request rejected over the rate quota is resumed after the `retry-after-ms` or `retry-after` delay the API
 * advertises, or at the pace the throttle settles on if no delay is advertised. A rejection over billing is returned
 * as it stands, as no delay recovers from it. Such a rejection reports an account, a project or an API key with no
 * quota left, for instance over its spend limit. Requests naming no model, such as listing files or models, and
 * requests whose payload cannot be sent twice, such as streamed uploads, are issued unpaced.
 *
 * An agent session is paced under the model its agent runs, or under the saved agent it names through `agent_id`. Each
 * turn posted to the session is paced under the same model or agent. A session update switching `agent.model` moves the
 * turns that follow to the new model. Turns of a session the client did not create are issued unpaced until a response
 * of this client states the model of the session, such as a session retrieval or an event stream.
 *
 * Retrying is left to the SDK for everything but the rate quota, so `maxRetries` still governs recovery from network
 * failures and server errors exactly as it does on a client created directly through the SDK constructor.
 *
 * A request is refused unless it states every limit on its spend, as no default fits every task. A response request
 * must state `max_output_tokens`, a chat completion request either `max_completion_tokens` or `max_tokens`, and a
 * legacy completion request `max_tokens`. A request stating no output cap fails with a 400 error naming the model, the
 * labels and the missing field. The error is a `BadRequestError` the SDK never retries.
 *
 * An agent session must state a numeric `spend_control.limit`, as the API leaves the spend of a session unlimited
 * otherwise. A session update setting `spend_control` or its limit to `null` would remove that bound, so it is refused
 * as well. Either request fails with the same `BadRequestError`, naming `spend_control` and the labels. The error also
 * names the model of a new session, or else the id of the session being updated.
 *
 * Every check runs before anything reaches the model, and a request stating its bounds is issued exactly as the SDK
 * issues it. Requests generating no tokens, such as embeddings and moderations, need no output cap. Requests submitted
 * through a batch job are issued unchecked, so the caller must bound their output by other means.
 *
 * Decisions requests are issued unchecked too, as the API accepts no output cap for them. Their answers stay short, as
 * a request asks at most 400 questions, each answered by a yes or no, a choice or a score. No request field bounds the
 * tokens the model spends reasoning over those questions, so the caller must bound reasoning by other means.
 *
 * A `chat.completions.runTools` call must state `maxChatCompletions` in its runner options, or it throws an
 * {@link !Error Error} before any request is issued. The SDK tool runner then resolves tool calls for at most the turns
 * the run states. A run fails with an {@link !Error Error} if the turn limit runs out while the model still requests
 * tool calls, so a generation cut short is never returned as complete. A run forcing a single function call through
 * `tool_choice` still ends after that call, as the SDK intends, and a caller's `afterCompletion` keeps running.
 *
 * The SDK `ResponsesToolRunner` and `DecisionsToolRunner` drive their tool loops from outside the client. The client
 * never sees their `maxSteps` limit, so a run is held to the runner's own limit alone, 20 steps by default. Each step
 * of a `ResponsesToolRunner` run is a response request, refused unless it states `max_output_tokens` and logged on its
 * own. A refused step fails the run with a `ResponsesToolRunnerError`, which does not name the missing field. Each step
 * of a `DecisionsToolRunner` run is a Decisions request, issued unchecked and logged on its own.
 *
 * Every response to a request naming a model, streamed or not, is logged with its model, labels and token usage, one
 * entry per request, so a cost spike can be traced to the job causing it from the log alone: OpenAI billing is split
 * by project and API key alone, never by labels. Output tokens include those spent on reasoning, which are also stated
 * on their own. Usage is requested on streamed chat completions not asking for it, and the chunk carrying it is
 * withheld from the stream, so the caller receives the same chunks it would have received without the request.
 *
 * A background response still running when created is logged once under its creation labels. The entry is written as
 * soon as a response of this client shows it finished, either to the creating request or to a later retrieval, resumed
 * stream or cancellation. A finished response the client did not create is logged under the model it states and the
 * client labels. No response is ever logged twice, however often it is retrieved.
 *
 * Each ended turn of an agent session is logged once, with the token usage the API states for it, under the labels of
 * its session. A session the client created carries its creation labels, and any other session carries the client
 * labels. Turns of the root agent and of subagents are logged alike, each on its own. The entry states the model the
 * turn names, or else the model of its session, or else the agent running the turn. It is written as soon as a response
 * of this client reports the turn ended, such as an event of a session stream, a streamed session creation or a turn
 * retrieval. The API reports usage on a best effort basis, and the client logs it exactly as stated.
 *
 * Labels are attached as `metadata` to response requests and to chat completion requests setting `store`, as the API
 * keeps metadata only on stored objects and the other endpoints accept none; other requests carry labels in the log
 * alone. The API accepts at most 16 entries, with keys of up to 64 characters and values of up to 512 characters. The
 * client labels, merged with the `metadata` of the request, are brought within these limits before they are attached,
 * dropping client labels first beyond 16 entries and clipping longer keys and values, and they are logged as supplied.
 *
 * > [!WARNING]
 * >
 * > A client authenticated with X.509 workload identity credentials is served by the SDK transport alone: its requests
 * > are neither paced nor logged, and carry no labels beyond the `metadata` each request states for itself. They are
 * > not refused for stating no output cap either, so bound their spend by other means.
 *
 * > [!WARNING]
 * >
 * > An automation is issued unchanged, as its request states no spend bound for the sessions it schedules. Those
 * > sessions run on the server and never pass through the client. The client neither bounds, paces nor logs them, so
 * > the caller must bound the spend of every scheduled session by other means of its own.
 *
 * > [!WARNING]
 * >
 * > The usage of a turn is logged only once it reaches the client. The API states the usage of a root turn for the
 * > root agent alone, and the usage of each subagent turn on its own. A turn whose usage never reaches the client is
 * > never logged, as when the events of a root turn or the turns of a subagent are never read.
 *
 * @see [Rate limits][rate-limits]
 * @see [API error codes][error-codes]
 *
 * [rate-limits]: https://platform.openai.com/docs/guides/rate-limits
 *
 * [error-codes]: https://platform.openai.com/docs/guides/error-codes
 */
export function createOpenAI({ labels = {}, ...options }: ClientOptions & {

	readonly labels?: Lazy<Labels>

} = {}) {

	const dispatch = options.fetch ?? fetch;

	/**
	 * Retrieves the rate quota shared by all requests to a model, opening it on first request.
	 *
	 * Quotas are memoised by model id exactly as submitted.
	 *
	 * @param model The target model name
	 *
	 * @returns The quota registered for `model`, retained for the lifetime of the client (see {@link memo})
	 */
	const quotas = memo(createQuota);

	/**
	 * The background responses created by the client and still running, with their creation model and labels.
	 */
	const running = new Map<string, Source>();

	/**
	 * The agent sessions known to the client, with the model or agent their turns are paced and logged under.
	 */
	const sessions = new Map<string, Source>();

	/**
	 * The responses and agent session turns already logged, retained so that later polls never log them again.
	 */
	const logged = new Set<string>();


	const client = new OpenAI({ ...options, fetch: submit });
	const { completions } = client.chat;
	const runTools = completions.runTools.bind(completions);

	// ;(cast) a single wrapper cannot implement the overloads of runTools, which it forwards unchanged

	completions.runTools = ((body: Run, options?: RunnerOptions) => {

		const checked = restricted(body, options);

		return runTools(body, { ...checked, afterCompletion: bounded(body, checked) });

	}) as typeof completions.runTools;

	return client;


	/**
	 * Dispatches a request under the quota of the model it targets.
	 *
	 * @param input The endpoint the request is addressed to
	 * @param init The request to dispatch
	 *
	 * @returns The response to `init`, resumed as many times as the rate quota requires; a 400 response if the request
	 *          leaves its spend unbounded, in which case it never reaches the model
	 *
	 * @throws {@link !TypeError TypeError} If the request cannot be dispatched
	 */
	async function submit(input: string | URL | Request, init?: RequestInit): Promise<Response> {

		const body = init?.body;
		const payload: unknown = isString(body) ? safe(() => JSON.parse(body)) : undefined;
		const model = target(body, payload);
		const path = new URL(input instanceof Request ? input.url : input).pathname;
		const method = (input instanceof Request ? input.method : init?.method ?? "GET").toUpperCase();
		const route = routed(path, method);

		if ( polled(path, method) ) {

			return await track(await dispatch(input, init), responded(undefined));

		} else if ( route !== undefined ) {

			return await steered(route, payload, input, init);

		} else if ( model === undefined ) { // no model to pace against

			return await dispatch(input, init);

		} else {

			const { tags, request, withhold } = label(path, payload, init);
			const missing = uncapped(path, payload);

			if ( missing !== undefined ) {

				return refused(`model <${model}>`, tags, missing, "output cap");

			} else {

				const response = await paced(model, () => dispatch(input, request));

				return path.endsWith("/responses")
					? await track(response, responded({ model, tags }))
					: await track(response, charged(model, tags, consumed), payload => !(withhold && metered(payload)));

			}

		}

	}

	/**
	 * Submits a request under the quota of the model it targets.
	 *
	 * Every response holds the model to the request limit its headers state, if any, from the next request on.
	 *
	 * @param model The model the request targets
	 * @param attempt The request to submit, issued anew on every attempt
	 *
	 * @returns The response to `attempt`, resumed as many times as the rate quota requires
	 */
	function paced(model: string, attempt: () => Promise<Response>): Promise<Response> {

		const quota = quotas(model);

		return quota.submit(async () => {

			const response = await attempt();

			quota.limit(advertised(response.headers));

			const delay = await limited(response);

			return delay === undefined ? response : error(new QuotaError(delay));

		});

	}

	/**
	 * Dispatches a request on agent sessions.
	 *
	 * A session creation is paced under the model or the agent it names. A turn is paced under those of its session,
	 * once the client knows them. Any other request on sessions is issued unpaced.
	 *
	 * @param route The kind of request on agent sessions
	 * @param payload The parsed request body, if any
	 * @param input The endpoint the request is addressed to
	 * @param init The request to dispatch
	 *
	 * @returns The response to `init`, resumed as many times as the rate quota requires if paced; a 400 response if the
	 *          request leaves the spend of its session unbounded, in which case it never reaches the API
	 */
	async function steered(
		route: Route,
		payload: unknown,
		input: string | URL | Request,
		init?: RequestInit
	): Promise<Response> {

		const tags = eager(labels);
		const known = route.kind === "update" || route.kind === "turn" ? sessions.get(route.id) : undefined;
		const agent = route.kind === "create" || route.kind === "update" ? named(payload) : undefined;
		const model = route.kind === "create" ? agent : route.kind === "turn" ? known?.model : undefined;
		const missing = unbounded(route, payload);

		if ( missing !== undefined ) {

			const subject = route.kind === "update" ? `session <${route.id}>` : `model <${model}>`;

			return refused(subject, tags, missing, "spend limit");

		} else {

			const response = model === undefined
				? await dispatch(input, init)
				: await paced(model, () => dispatch(input, init));

			const source = agent === undefined ? undefined : { model: agent, tags: known?.tags ?? tags };

			return await track(response, sessioned(source));

		}

	}

	/**
	 * Creates the settlement keeping track of the agent sessions and turns a response reports on.
	 *
	 * A session the client created, or switched to another model, is kept under `source`. Any other session is kept
	 * under the model stated by the first response naming it, with the client labels computed when that response
	 * arrives. Each ended turn stating its usage is logged once, whether of the root agent or of a subagent. Its entry
	 * carries the labels of its session and the model the turn states, or else the model of its session.
	 *
	 * @param source The model and labels the request sets for its session, if it creates or switches one
	 *
	 * @returns A settlement acting on each payload of the response as it arrives
	 */
	function sessioned(source: Optional<Source>): Settlement<undefined> {

		// a session event stream may stay open across many turns, so each payload is acted on as soon as it arrives

		return {

			initial: undefined,

			reduce: (state, payload) => {

				carried(payload).forEach(item => {

					const session = held(item);
					const turn = ended(item);

					if ( session !== undefined ) {

						const origin = source ?? sessions.get(session.id) ?? (session.model === undefined
							? undefined
							: { model: session.model, tags: eager(labels) });

						if ( origin !== undefined ) {
							sessions.set(session.id, origin);
						}

					} else if ( turn !== undefined && !logged.has(turn.id) ) {

						const origin = sessions.get(turn.session) ?? { model: turn.agent, tags: eager(labels) };

						logged.add(turn.id);
						charge(turn.model ?? origin.model, origin.tags, turn.usage);

					}

				});

				return state;

			},

			settle: () => {}

		};

	}

	/**
	 * Creates the settlement logging the usage of a response once it finished.
	 *
	 * Each response is logged once. A background response still running when created is logged as soon as a response of
	 * this client shows it finished, under the model and labels it was created with. A response the client did not
	 * create is logged under the model it states and the client labels computed when it arrives.
	 *
	 * @param source The model and labels of the request creating the response, or undefined for a poll
	 *
	 * @returns A settlement gathering what the payloads of the response state about it
	 */
	function responded(source: Optional<Source>): Settlement<Reply> {

		return {

			initial: {},
			reduce: (state, payload) => ({ ...state, ...reply(payload) }),

			settle: ({ id, model, status, background, usage }) => {

				const fresh = id === undefined || !logged.has(id);
				const finished = status !== undefined && !Running.has(status);

				// a background response, or one polled while still running, states its whole usage only once finished

				if ( fresh && !finished && (background === true || source === undefined) ) {

					if ( id !== undefined && source !== undefined ) {
						running.set(id, source);
					}

				} else if ( fresh ) {

					const origin = (id === undefined ? undefined : running.get(id))
						?? source ?? { model: model ?? "", tags: eager(labels) };

					const spent = usage ?? (finished ? { input: 0, output: 0, reasoning: 0 } : undefined);

					if ( id !== undefined ) {
						logged.add(id);
						running.delete(id);
					}

					if ( spent !== undefined ) {
						charge(origin.model, origin.tags, spent);
					}

				}

			}

		};

	}

	/**
	 * Labels a request with the client labels.
	 *
	 * The client labels are computed anew for each request, so that they can name the job issuing it.
	 *
	 * @param path The path of the endpoint the request is addressed to
	 * @param payload The parsed request body, if any
	 * @param init The request to label
	 *
	 * @returns The labels to log, merging the client labels with the request `metadata`, which wins on shared keys; the
	 *          request to dispatch, carrying those labels as `metadata` within the API limits (see {@link normalise}) on
	 *          response and stored chat completion requests; and whether usage was requested on behalf of the client,
	 *          in which case the chunk carrying it is withheld from a caller that never asked for it
	 */
	function label(path: string, payload: unknown, init?: RequestInit): {

		readonly tags: Labels
		readonly request?: RequestInit
		readonly withhold: boolean

	} {

		const chat = path.endsWith("/chat/completions");
		const client = eager(labels);

		if ( !isObject(payload) || !(chat || path.endsWith("/responses")) ) {

			return { tags: client, request: init, withhold: false };

		} else {

			const metadata = stated(payload["metadata"]);

			// request metadata leads, so that the API entry limit drops client labels first, and wins on shared keys

			const tags = { ...metadata, ...client, ...metadata };
			const attached = normalise(tags);
			const options = isObject(payload["stream_options"]) ? payload["stream_options"] : {};

			// chat completions take metadata on stored completions alone, while responses are stored by default

			const attach = Object.keys(attached).length > 0 && (!chat || payload["store"] === true);
			const withhold = chat && payload["stream"] === true && options["include_usage"] !== true;

			return {

				tags, withhold, request: {
					...init, body: JSON.stringify({
						...payload,
						...(attach ? { metadata: attached } : {}),
						...(withhold ? { stream_options: { ...options, include_usage: true } } : {})
					})
				}

			};

		}

	}

	/**
	 * States the delay a request rejected over the rate quota is to be resumed after.
	 *
	 * @param response The response to recover from
	 *
	 * @returns The delay in ms the API advertises for resuming a rejection over the rate quota, or 0 if it advertises
	 *          none; undefined for any other response, an exhausted account included, which is left to the SDK
	 */
	async function limited(response: Response): Promise<Optional<number>> {

		if ( response.status !== TooManyRequests || await exhausted(response) ) {

			return undefined;

		} else {

			return delay(response.headers);

		}

	}

}


////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////

/**
 * Extracts the output text of a chat completion.
 *
 * Text the model stopped before finishing is never returned as complete. A completion cut short by the output budget
 * (`length`) or withheld by a filter (`content_filter`) is rejected with a {@link CompletionError} of kind `budget` or
 * `filter` respectively. A refusal is rejected with an error quoting it. Neither rejection can be mistaken for the
 * error reporting a malformed payload, so a caller can respond to each cause on its own.
 *
 * @param completion The completion of a `chat.completions.create` request
 *
 * @returns The trimmed output text of the first choice of `completion`
 *
 * @throws {@link CompletionError} If the model stopped `completion` before finishing
 * @throws {@link !Error Error} If the model refused `completion`, or if `completion` has no choice or no output text
 */
export function text(completion: OpenAI.ChatCompletion): string {

	const {
		finish_reason,
		message: { content, refusal }
	} = completion.choices[0] ?? error("missing completion choice");

	if ( refusal ) {

		throw new Error(`refused generation <${refusal}>`);

	} else if ( finish_reason === "length" || finish_reason === "content_filter" ) {

		throw new CompletionError(finish_reason === "length" ? "budget" : "filter", finish_reason);

	} else if ( !content ) {

		throw new Error("missing output text");

	} else {

		return content.trim();

	}

}

/**
 * Extracts the output text of a chat completion as a JSON payload.
 *
 * The payload is parsed from the output text produced under the requested response format, and typed as `T` without
 * further validation: callers needing guarantees on its shape must validate it themselves.
 *
 * A strict response format states an absent member as `null` instead of leaving it out. Object members stated as
 * `null` are therefore dropped, while `null` array items are kept. A payload generated under a strict schema thus
 * conforms to the shape the schema was converted from, as long as that shape has no member which may be `null` itself.
 *
 * @typeParam T The expected shape of the JSON payload
 *
 * @param completion The completion of a `chat.completions.create` request carrying a JSON response format
 *
 * @returns The JSON payload parsed from the output text of `completion`
 *
 * @throws {@link CompletionError} If the model stopped `completion` before finishing, as {@link text} does
 * @throws {@link !Error Error} If the model refused `completion`, if `completion` has no output text, or if its
 *         finished text is not well-formed JSON, such as a payload wrapped in prose or in a code fence
 */
export function json<T extends Value = Value>(completion: OpenAI.ChatCompletion): T {

	const output = text(completion);

	try {

		return JSON.parse(output, function (this: unknown, _key, value) {
			return value === null && !isArray(this) ? undefined : value;
		});

	} catch ( e ) {

		throw new Error(`malformed model response <${report(e)}>`);

	}

}

/**
 * Extracts the embedding of an OpenAI API response.
 *
 * @param response The response of an `embeddings.create` request
 *
 * @returns The {@link Vector} embedded for the first input of `response`, or an empty array if it carries none
 */
export function embedding(response: OpenAI.CreateEmbeddingResponse): Vector {

	return response.data[0]?.embedding ?? [];

}


////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////

/**
 * The parameters of a tool runner run.
 */
type Run = Parameters<OpenAI["chat"]["completions"]["runTools"]>[0]

/**
 * The runner options of a tool runner run stating its turn limit.
 */
type Restricted = RunnerOptions & { readonly maxChatCompletions: number }

/**
 * The model and labels a request was submitted with.
 */
type Source = {

	readonly model: string
	readonly tags: Labels

}

/**
 * What the payloads of a response state about it so far.
 */
type Reply = {

	readonly id?: string
	readonly model?: string
	readonly status?: string
	readonly background?: boolean
	readonly usage?: Usage

}

/**
 * The kind of a request on agent sessions.
 */
type Route =
	| { readonly kind: "create" }
	| { readonly kind: "update", readonly id: string }
	| { readonly kind: "turn", readonly id: string }
	| { readonly kind: "read" }

/**
 * What a payload states about an agent session.
 */
type Held = {

	readonly id: string
	readonly model?: string

}

/**
 * What a payload states about an ended turn of the root agent or of a subagent.
 */
type Spent = {

	readonly id: string
	readonly session: string
	readonly agent: string
	readonly model?: string
	readonly usage: Usage

}


////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////

/**
 * Fails a tool runner run that states no turn limit.
 *
 * @param body The parameters of the run
 * @param options The runner options of the run
 *
 * @returns `options`, unchanged
 *
 * @throws {@link !Error Error} If `options` state no `maxChatCompletions` turn limit
 */
function restricted(
	{ model }: Run,
	options: RunnerOptions = {}
): Restricted {

	const { maxChatCompletions } = options;

	return maxChatCompletions === undefined
		? error(`missing <maxChatCompletions> turn limit for model <${model}>`)
		: { ...options, maxChatCompletions };

}

/**
 * Fails a tool runner run whose turn limit ran out with tool calls still pending.
 *
 * @param body The parameters of the run
 * @param options The runner options of the run
 *
 * @returns A completion callback running the `afterCompletion` callback of `options`, if any, then failing the run
 *          if the completion of its last turn still requests tool calls; a run forcing a single function call through
 *          `tool_choice` is never failed, as the SDK ends it after that call by design
 */
function bounded(
	{ messages, tool_choice }: Run,
	{ afterCompletion, maxChatCompletions }: Restricted
): NonNullable<RunnerOptions["afterCompletion"]> {

	const forced = isObject(tool_choice) && tool_choice.type === "function";
	const initial = messages.filter(({ role }) => role === "assistant").length;

	return async (completion, runner) => {

		await afterCompletion?.(completion, runner);

		const turns = runner.messages.filter(({ role }) => role === "assistant").length-initial;
		const pending = (completion.choices[0]?.message.tool_calls?.length ?? 0) > 0;

		return !forced && pending && turns >= maxChatCompletions
			? error(`exhausted turn limit <${maxChatCompletions}> with pending tool calls`)
			: undefined;

	};

}

/**
 * States the model a request is addressed to.
 *
 * Only a request whose payload can be dispatched again is taken to name a model. A request resumed under the rate
 * quota thus never resends a payload that the rejected attempt already consumed, such as a streamed upload.
 *
 * @param body The body of the request to inspect
 * @param payload The parsed `body`, if it is JSON text
 *
 * @returns The model the payload names, or undefined if it names none or cannot be dispatched again
 */
function target(body: RequestInit["body"], payload: unknown): Optional<string> {

	if ( isObject(payload) ) {

		return isString(payload["model"]) ? payload["model"] : undefined;

	} else if ( body instanceof FormData ) {

		const model = body.get("model");

		return isString(model) ? model : undefined;

	} else {

		return undefined;

	}

}

/**
 * States the model or the agent an agent session request names.
 *
 * @param payload The parsed body of a session creation or update request
 *
 * @returns The `agent.model` named by `payload`, or else its `agent_id`; undefined if it names neither
 */
function named(payload: unknown): Optional<string> {

	const agent = isObject(payload) && isObject(payload["agent"]) ? payload["agent"]["model"] : undefined;
	const id = isObject(payload) ? payload["agent_id"] : undefined;

	return isString(agent) ? agent : isString(id) ? id : undefined;

}

/**
 * States whether a request reports on a response created earlier.
 *
 * @param path The path of the endpoint the request is addressed to
 * @param method The HTTP method of the request
 *
 * @returns True for a response retrieval, streamed or not, and for a response cancellation; false otherwise
 */
function polled(path: string, method: string): boolean {

	return method === "GET" && /\/responses\/[^/]+$/.test(path)
		|| method === "POST" && /\/responses\/[^/]+\/cancel$/.test(path);

}

/**
 * States the kind of a request on agent sessions.
 *
 * @param path The path of the endpoint the request is addressed to
 * @param method The HTTP method of the request
 *
 * @returns The kind of the request, if it is addressed to agent sessions; undefined otherwise
 */
function routed(path: string, method: string): Optional<Route> {

	const match = /\/agents\/sessions(?:\/([^/]+)(\/events)?)?$/.exec(path);
	const id = match?.[1];

	if ( !/\/agents\/sessions(\/|$)/.test(path) ) {

		return undefined;

	} else if ( method !== "POST" || match === null ) {

		return { kind: "read" };

	} else if ( id === undefined ) {

		return { kind: "create" };

	} else if ( match[2] === undefined ) {

		return { kind: "update", id };

	} else {

		return { kind: "turn", id };

	}

}

/**
 * Identifies the output cap field missing from a request that generates tokens.
 *
 * @param path The path of the endpoint the request is addressed to
 * @param payload The parsed request body, if any
 *
 * @returns The name of the output cap field the request leaves unstated, if it asks for a response, a chat completion
 *          or a legacy completion; undefined if it states its cap or generates no tokens
 */
function uncapped(path: string, payload: unknown): Optional<string> {

	if ( path.endsWith("/responses") ) {

		return capped("max_output_tokens") ? undefined : "max_output_tokens";

	} else if ( path.endsWith("/chat/completions") ) {

		return capped("max_completion_tokens") || capped("max_tokens") ? undefined : "max_completion_tokens";

	} else if ( path.endsWith("/completions") ) {

		return capped("max_tokens") ? undefined : "max_tokens";

	} else {

		return undefined;

	}


	function capped(field: string): boolean {
		return isObject(payload) && typeof payload[field] === "number";
	}

}

/**
 * Identifies the spend limit field an agent session request leaves unstated or removes.
 *
 * @param route The kind of request on agent sessions
 * @param payload The parsed request body, if any
 *
 * @returns `spend_control` for a session creation stating no numeric spend limit, or for a session update setting
 *          `spend_control` or its limit to `null`; undefined for any other request
 */
function unbounded(route: Route, payload: unknown): Optional<string> {

	const control = isObject(payload) ? payload["spend_control"] : undefined;

	if ( route.kind === "create" ) {

		return isObject(control) && typeof control["limit"] === "number" ? undefined : "spend_control";

	} else if ( route.kind === "update" ) {

		return control === null || isObject(control) && control["limit"] === null ? "spend_control" : undefined;

	} else {

		return undefined;

	}

}

/**
 * Answers a request stating no spend bound on behalf of the API, so that it never reaches the model.
 *
 * @param subject What the request is addressed to, such as `model <gpt-5>`
 * @param labels The labels of the request
 * @param field The field the request leaves unstated
 * @param bound What `field` bounds, such as `output cap`
 *
 * @returns A 400 response naming `field`, `subject` and `labels`, raised as a `BadRequestError` the SDK never retries
 */
function refused(subject: string, labels: Labels, field: string, bound: string): Response {

	return Response.json({
		error: {
			type: "invalid_request_error",
			code: null,
			param: field,
			message: `missing <${field}> ${bound} for ${subject} with labels [${listed()}]`
		}
	}, { status: 400 });


	function listed(): string {
		return Object.entries(labels).map(([key, value]) => `${key}=${value}`).join(", ");
	}

}

/**
 * States whether a rejection is over billing, which no delay recovers from.
 *
 * @param response The rejection to inspect
 *
 * @returns True if `response` reports an account, a project or an API key with no quota left; false otherwise
 */
async function exhausted(response: Response): Promise<boolean> {

	const text = await response.clone().text().catch(() => "");
	const payload: unknown = safe(() => JSON.parse(text));

	return isObject(payload)
		&& isObject(payload["error"])
		&& (payload["error"]["type"] === Exhausted || Billing.has(payload["error"]["code"]));

}

/**
 * States the request limit a response advertises for its model.
 *
 * @param headers The headers of the response to inspect
 *
 * @returns The requests per minute advertised by `headers`, or undefined if they advertise no usable limit
 *
 * @see [Rate limits in headers][rate-limit-headers]
 *
 * [rate-limit-headers]: https://platform.openai.com/docs/guides/rate-limits#rate-limits-in-headers
 */
function advertised(headers: Headers): Optional<number> {

	const limit = Number(headers.get("x-ratelimit-limit-requests"));

	return Number.isFinite(limit) && limit > 0 ? limit : undefined;

}

/**
 * States the delay a rejection advertises.
 *
 * @param headers The headers of the rejection to inspect
 *
 * @returns The delay advertised by `headers`, in ms, or 0 if they advertise none, leaving the pace to the throttle
 *
 * @see [Rate limits][rate-limits]
 *
 * [rate-limits]: https://platform.openai.com/docs/guides/rate-limits
 */
function delay(headers: Headers): number {

	const ms = Number(headers.get("retry-after-ms"));
	const s = Number(headers.get("retry-after"));

	if ( Number.isFinite(ms) && ms > 0 ) {

		return Math.ceil(ms);

	} else if ( Number.isFinite(s) && s > 0 ) {

		return Math.ceil(s*1000);

	} else {

		return 0;

	}

}

/**
 * States whether a chat completion chunk carries usage alone, as sent when usage is requested on a stream.
 *
 * @param payload The chunk to inspect
 *
 * @returns True if `payload` carries usage and no choice; false otherwise
 */
function metered(payload: unknown): boolean {

	return isObject(payload)
		&& isArray(payload["choices"]) && payload["choices"].length === 0
		&& isObject(payload["usage"]);

}

/**
 * States the token usage of a response.
 *
 * Covers chat completions, embeddings and responses, streamed or not.
 *
 * @param payload The response payload to inspect
 *
 * @returns The token usage stated by `payload`, output tokens including reasoning, or undefined if it states none
 */
function consumed(payload: unknown): Optional<Usage> {

	const usage = !isObject(payload) ? undefined
		: isObject(payload["usage"]) ? payload["usage"]
			: isObject(payload["response"]) && isObject(payload["response"]["usage"]) ? payload["response"]["usage"]
				: undefined;

	if ( usage === undefined ) {

		return undefined;

	} else {

		const details = isObject(usage["completion_tokens_details"]) ? usage["completion_tokens_details"]
			: isObject(usage["output_tokens_details"]) ? usage["output_tokens_details"]
				: {};

		return {
			input: count(usage["prompt_tokens"] ?? usage["input_tokens"]),
			output: count(usage["completion_tokens"] ?? usage["output_tokens"]),
			reasoning: count(details["reasoning_tokens"])
		};

	}


	function count(value: unknown): number {
		return typeof value === "number" ? value : 0;
	}

}

/**
 * States what a response or a streamed response event reports about the response.
 *
 * @param payload The response, or the streamed event, to inspect
 *
 * @returns What `payload` states about the response; an event carrying no response, such as a delta, states nothing
 */
function reply(payload: unknown): Reply {

	const state = !isObject(payload) ? {}
		: isObject(payload["response"]) ? payload["response"]
			: payload["object"] === "response" ? payload
				: {};

	const { id, model, status, background } = state;
	const usage = consumed(state);

	return {
		...(isString(id) ? { id } : {}),
		...(isString(model) ? { model } : {}),
		...(isString(status) ? { status } : {}),
		...(isBoolean(background) ? { background } : {}),
		...(usage !== undefined ? { usage } : {})
	};

}

/**
 * Lists the objects an agent session response or streamed event reports on.
 *
 * @param payload The response, or the streamed event, to inspect
 *
 * @returns `payload` itself, with the session, the turn and the page items it carries, if any; a turn carried by a
 *          streamed event takes on the token usage the event states for it, if any
 */
function carried(payload: unknown): readonly unknown[] {

	if ( !isObject(payload) ) {

		return [];

	} else {

		const { session, turn, usage, data } = payload;

		return [
			payload,
			session,
			isObject(turn) && isObject(usage) ? { ...turn, usage } : turn,
			...(isArray(data) ? data : [])
		];

	}

}

/**
 * States what an object reports about an agent session.
 *
 * @param item The object to inspect
 *
 * @returns The id of the agent session `item` describes and the model its agent runs, if stated; undefined otherwise
 */
function held(item: unknown): Optional<Held> {

	if ( !isObject(item) || item["object"] !== "agent.session" || !isString(item["id"]) ) {

		return undefined;

	} else {

		const model = isObject(item["agent"]) ? item["agent"]["model"] : undefined;

		return { id: item["id"], ...(isString(model) ? { model } : {}) };

	}

}

/**
 * States what an object reports about an ended turn of the root agent or of a subagent.
 *
 * @param item The object to inspect
 *
 * @returns The ids of the turn `item` describes, of its session and of its agent, with the model and the token usage it
 *          states; undefined if `item` describes no turn, a turn still running, or a turn stating no usage
 */
function ended(item: unknown): Optional<Spent> {

	const usage = consumed(item);

	if ( !isObject(item) || item["object"] !== "agent.session.turn" || usage === undefined ) {

		return undefined;

	} else {

		const { id, session_id, agent_id, model, status } = item;

		return isString(id) && isString(session_id) && Ended.has(status) ? {
				id,
				session: session_id,
				agent: isString(agent_id) ? agent_id : "",
				...(isString(model) ? { model } : {}),
				usage
			}
			: undefined;

	}

}

/**
 * Brings labels within the limits the API sets on request metadata.
 *
 * @param labels The labels to normalise
 *
 * @returns The first 16 entries of `labels`, with keys clipped to 64 characters and values to 512
 *
 * @see [Metadata][metadata]
 *
 * [metadata]: https://platform.openai.com/docs/api-reference/responses/create#responses-create-metadata
 */
function normalise(labels: Labels): Labels {

	return Object.fromEntries(Object.entries(labels)
		.slice(0, 16)
		.map(([key, value]) => [key.slice(0, 64), value.slice(0, 512)])
	);

}
