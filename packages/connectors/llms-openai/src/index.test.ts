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

import type { Lazy } from "@grafctory/core";
import { CompletionError, type Labels, type Usage } from "@grafctory/llms/usage";
import { testClient } from "@grafctory/llms-suite";
import * as sdk from "openai";
import { BadRequestError, type OpenAI, OpenAIError, RateLimitError, toFile } from "openai";
import { DecisionsToolRunner } from "openai/helpers/decisions-tool-runner";
import { ResponsesToolRunner, ResponsesToolRunnerError } from "openai/helpers/responses-tool-runner";
import type { RunnerOptions } from "openai/lib/AbstractChatCompletionRunner";
import { vertex } from "openai/providers/vertex";
import { configureSync, resetSync, type Sink } from "@grafctory/tape";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as connectors from "./index.js";
import { createOpenAI, embedding, json, text } from "./index.js";


/**
 * Records the request limits advertised to the quotas the connector opens, as model and limit pairs.
 */
const limits = vi.hoisted(() => vi.fn<(model: string, limit: number) => void>());

vi.mock("@grafctory/llms-kit/quotas", async importOriginal => {

	const actual = await importOriginal<typeof import("@grafctory/llms-kit/quotas")>();

	return {

		...actual,

		createQuota: (model: string) => {

			const quota = actual.createQuota(model);

			return {
				...quota,
				limit: (value: number) => {
					limits(model, value);
					quota.limit(value);
				}
			};

		}

	};

});


/**
 * Creates a chat completion carrying a single choice.
 */
function completion({
	content = "prose",
	refusal = null,
	finish_reason = "stop"
}: {
	readonly content?: null | string
	readonly refusal?: null | string
	readonly finish_reason?: OpenAI.ChatCompletion.Choice["finish_reason"]
} = {}): OpenAI.ChatCompletion {
	return {
		id: "test",
		object: "chat.completion",
		created: 0,
		model: "test",
		choices: [{
			index: 0,
			finish_reason,
			logprobs: null,
			message: { role: "assistant", content, refusal }
		}]
	};
}


////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////

describe("createOpenAI", () => {

	const messages: OpenAI.ChatCompletionMessageParam[] = [{ role: "user", content: "query" }];

	const usage = {
		prompt_tokens: 10,
		completion_tokens: 5,
		total_tokens: 15,
		completion_tokens_details: { reasoning_tokens: 3 }
	};

	const sink = vi.fn<Sink>();

	/**
	 * Collects the items of an async iterable, standing in for `Array.fromAsync`, which the ES2022 target lib lacks.
	 */
	async function collect<T>(items: AsyncIterable<T>): Promise<readonly T[]> {

		const collected: T[] = []; // ;(mutation) accumulates async iteration, which has no functional form in ES2022

		for await (const item of items) { // ;(loop) drains an async iterable, one item at a time
			collected.push(item);
		}

		return collected;

	}

	/**
	 * Creates a response of the Responses API.
	 */
	function answer() {
		return {
			id: "test",
			object: "response",
			created_at: 0,
			model: "gpt-test",
			status: "completed",
			output: [],
			usage: {
				input_tokens: 10,
				output_tokens: 5,
				total_tokens: 15,
				input_tokens_details: { cached_tokens: 0 },
				output_tokens_details: { reasoning_tokens: 3 }
			}
		};
	}

	/**
	 * Creates an embedding response.
	 */
	function embedded(): OpenAI.CreateEmbeddingResponse {
		return {
			object: "list",
			model: "embedding-test",
			usage: { prompt_tokens: 10, total_tokens: 10 },
			data: [{ object: "embedding", index: 0, embedding: [1, 2] }]
		};
	}

	/**
	 * Creates a response of the Decisions API.
	 */
	function decided(): OpenAI.Decision {
		return {
			model: "decision-test",
			answers: [{ type: "predicate", name: null, probability: 0.5 }],
			usage: {
				input_tokens: 10,
				output_tokens: 5,
				total_tokens: 15,
				input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
				output_tokens_details: { reasoning_tokens: 3 }
			}
		};
	}

	/**
	 * Creates a chat completion chunk carrying a content delta.
	 */
	function delta(content: string): OpenAI.ChatCompletionChunk {
		return {
			id: "test",
			object: "chat.completion.chunk",
			created: 0,
			model: "gpt-test",
			choices: [{ index: 0, delta: { content }, finish_reason: null }]
		};
	}

	/**
	 * Creates the chat completion chunk closing a stream that requested usage.
	 */
	function metered(): OpenAI.ChatCompletionChunk {
		return { id: "test", object: "chat.completion.chunk", created: 0, model: "gpt-test", choices: [], usage };
	}

	/**
	 * Creates a server-sent event stream carrying the given payloads.
	 */
	function events(...payloads: readonly unknown[]) {
		return new Response([...payloads.map(payload => `data: ${JSON.stringify(payload)}\n\n`), "data: [DONE]\n\n"].join(""), {
			headers: { "content-type": "text/event-stream" }
		});
	}

	/**
	 * Creates a transport answering the given responses in order, then a completion once they run out.
	 *
	 * The probe the SDK issues to a `data:` URL before its first multipart request is answered apart, so that it never
	 * takes a queued response.
	 */
	function transport(...responses: readonly Response[]) {

		const queue = responses.values();

		return vi.fn<typeof fetch>(async input => String(input).startsWith("data:")
			? new Response("")
			: queue.next().value ?? Response.json(completion())
		);

	}

	/**
	 * Creates a rejection over the rate quota, or over billing if given a billing error type or code.
	 */
	function rejection({ headers = {}, type, code = "rate_limit_exceeded" }: {
		readonly headers?: Record<string, string>
		readonly type?: string
		readonly code?: string | null
	} = {}) {
		return Response.json({ error: { type, code } }, { status: 429, headers });
	}

	/**
	 * Creates a client issuing its requests through the given transport, with SDK retries disabled.
	 */
	function client(dispatch: typeof fetch, labels?: Lazy<Labels>) {
		return createOpenAI({ apiKey: "test", maxRetries: 0, fetch: dispatch, ...(labels ? { labels } : {}) });
	}

	/**
	 * Submits a chat completion request.
	 */
	function chat(dispatch: typeof fetch) {
		return client(dispatch).chat.completions.create({
			model: "gpt-test",
			max_completion_tokens: 256,
			messages: [{ role: "user", content: "query" }]
		});
	}

	/**
	 * Submits a Decisions request asking a single predicate question.
	 */
	function decide(openai: OpenAI) {
		return openai.decisions.create({
			model: "decision-test",
			input: "query",
			questions: [{ type: "predicate", instructions: "query" }]
		});
	}

	/**
	 * Creates an agent session running the given model.
	 */
	function session(model = "gpt-test") {
		return {
			id: "session",
			object: "agent.session",
			agent: { id: "agent", model },
			status: "idle",
			usage: null,
			spend_control: { limit: 100, consumed: null }
		};
	}

	/**
	 * Submits an agent session creation request stating its spend limit, running the given model.
	 */
	function open(openai: OpenAI, model = "gpt-test") {
		return openai.beta.agents.sessions.create({
			environment: { type: "none" },
			agent: { model },
			input: "query",
			spend_control: { limit: 100 }
		});
	}

	/**
	 * Submits a turn to the test agent session, answered by the API with an empty 202 response.
	 */
	function prompt(openai: OpenAI) {
		return openai.beta.agents.sessions.events.create("session", {
			events: [{
				type: "agent.session.input.message",
				input: [{ role: "user", content: [{ type: "input_text", text: "query" }] }]
			}]
		});
	}

	/**
	 * Creates the empty 202 response accepting a turn.
	 */
	function accepted() {
		return new Response(null, { status: 202 });
	}

	/**
	 * Lists the usage logged so far, one entry per request.
	 */
	function usages() {
		return sink.mock.calls.map(([{ properties }]) => properties).filter(properties => "input" in properties);
	}

	beforeEach(() => {
		configureSync({
			reset: true,
			sinks: { sink },
			loggers: [
				{ category: ["/"], lowestLevel: "info", sinks: ["sink"] },
				{ category: ["logtape", "meta"], lowestLevel: "warning", sinks: [] }
			]
		});
	});

	afterEach(() => {
		resetSync();
		sink.mockReset();
		vi.unstubAllEnvs();
		limits.mockReset();
	});

	describe("credentials", () => {

		it("fails if no credentials are supplied or published by the environment", async () => {

			vi.stubEnv("OPENAI_API_KEY", "");

			expect(() => createOpenAI()).toThrow(OpenAIError);

		});

	});

	describe("quota recovery", () => {

		/**
		 * Lists the requests issued through a transport to the API, leaving out the multipart probe of the SDK.
		 */
		function requests(dispatch: ReturnType<typeof transport>) {
			return dispatch.mock.calls.filter(([input]) => !String(input).startsWith("data:"));
		}

		it.each<{ readonly label: string, readonly headers: Record<string, string> }>([
			{ label: "after the advertised delay in seconds", headers: { "retry-after": "0.01" } },
			{ label: "advertising no delay", headers: {} }
		])("resumes a request rejected $label", async ({ headers }) => {

			const dispatch = transport(rejection({ headers }));

			expect(text(await chat(dispatch))).toBe("prose");
			expect(dispatch).toHaveBeenCalledTimes(2);

		});

		it("resumes a multipart request naming a model", async () => {

			const dispatch = transport(
				rejection({ headers: { "retry-after-ms": "10" } }),
				Response.json({ text: "transcription" })
			);

			const transcription = await client(dispatch).audio.transcriptions.create({
				model: "whisper-test",
				file: await toFile(Buffer.from("audio"), "audio.mp3")
			});

			expect(transcription.text).toBe("transcription");
			expect(requests(dispatch)).toHaveLength(2);

		});

		it.each([
			"insufficient_quota",
			"api_key_spend_limit_exceeded",
			"project_spend_limit_exceeded",
			"organization_spend_limit_exceeded",
			"organization_usage_limit_exceeded",
			"credit_balance_exhausted"
		])("hands over a billing rejection with code <%s>", async code => {

			const dispatch = transport(rejection({ code, headers: { "retry-after-ms": "10" } }));

			await expect(chat(dispatch)).rejects.toThrow(RateLimitError);
			expect(dispatch).toHaveBeenCalledTimes(1);

		});

		it.each([null, "undocumented_billing_code"])("hands over a billing rejection by its type with code <%s>", async code => {

			const dispatch = transport(rejection({
				type: "insufficient_quota",
				code,
				headers: { "retry-after-ms": "10" }
			}));

			await expect(chat(dispatch)).rejects.toThrow(RateLimitError);
			expect(dispatch).toHaveBeenCalledTimes(1);

		});

		it.each<{
			readonly label: string
			readonly issue: (openai: OpenAI) => Promise<unknown>
		}>([
			{
				label: "carrying no payload",
				issue: openai => openai.models.list()
			},
			{
				label: "carrying a JSON payload",
				issue: openai => openai.moderations.create({ input: "query" })
			},
			{
				label: "carrying a multipart payload",
				issue: async openai => openai.files.create({
					file: await toFile(Buffer.from("data"), "data.jsonl"),
					purpose: "batch"
				})
			}
		])("hands over a rejection of a request $label naming no model", async ({ issue }) => {

			const dispatch = transport(rejection({ headers: { "retry-after-ms": "10" } }));

			await expect(issue(client(dispatch))).rejects.toThrow(RateLimitError);
			expect(requests(dispatch)).toHaveLength(1);

		});

		describe("agent sessions", () => {

			const limited = { "retry-after-ms": "10", "x-ratelimit-limit-requests": "500" };

			it.each<{
				readonly label: string
				readonly paced: string
				readonly agent: Pick<OpenAI.Beta.Agents.SessionCreateParams, "agent" | "agent_id">
			}>([
				{ label: "a model", paced: "gpt-test", agent: { agent: { model: "gpt-test" } } },
				{ label: "a saved agent", paced: "agent", agent: { agent_id: "agent" } }
			])("resumes a session creation naming $label under it", async ({ paced, agent }) => {

				const dispatch = transport(rejection({ headers: limited }), Response.json(session()));

				await client(dispatch).beta.agents.sessions.create({
					environment: { type: "none" },
					input: "query",
					spend_control: { limit: 100 },
					...agent
				});

				expect(dispatch).toHaveBeenCalledTimes(2);
				expect(limits).toHaveBeenCalledWith(paced, 500);

			});

			it("resumes a turn under the model of its session", async () => {

				const dispatch = transport(Response.json(session()), rejection({ headers: limited }), accepted());
				const openai = client(dispatch);

				await open(openai);
				await prompt(openai);

				expect(dispatch).toHaveBeenCalledTimes(3);
				expect(limits).toHaveBeenCalledWith("gpt-test", 500);

			});

			it("resumes a turn under the model an update switched its session to", async () => {

				const dispatch = transport(
					Response.json(session()),
					Response.json(session("gpt-other")),
					rejection({ headers: limited }),
					accepted()
				);

				const openai = client(dispatch);

				await open(openai);
				await openai.beta.agents.sessions.update("session", { agent: { model: "gpt-other" } });
				await prompt(openai);

				expect(dispatch).toHaveBeenCalledTimes(4);
				expect(limits).toHaveBeenCalledWith("gpt-other", 500);
				expect(limits).not.toHaveBeenCalledWith("gpt-test", 500);

			});

			it("sends a turn on a session the client did not create unpaced until a response names its model", async () => {

				const dispatch = transport(
					rejection({ headers: limited }),
					Response.json(session()),
					rejection({ headers: limited }),
					accepted()
				);

				const openai = client(dispatch);

				await expect(prompt(openai)).rejects.toThrow(RateLimitError);
				await openai.beta.agents.sessions.retrieve("session");
				await prompt(openai);

				expect(dispatch).toHaveBeenCalledTimes(4);
				expect(limits).toHaveBeenCalledWith("gpt-test", 500);

			});

		});

	});

	describe("request limits", () => {

		const limited = { "x-ratelimit-limit-requests": "500" };

		it("paces a model at the request limit a response advertises", async () => {

			await chat(transport(Response.json(completion(), { headers: limited })));

			expect(limits).toHaveBeenCalledWith("gpt-test", 500);

		});

		it("paces a model at the request limit a rejection advertises", async () => {

			await chat(transport(rejection({ headers: { ...limited, "retry-after-ms": "10" } })));

			expect(limits).toHaveBeenCalledWith("gpt-test", 500);

		});

		it.each(["", "0", "-5", "unlimited"])("ignores an advertised request limit of '%s'", async limit => {

			await chat(transport(Response.json(completion(), { headers: { "x-ratelimit-limit-requests": limit } })));

			expect(limits).not.toHaveBeenCalledWith(expect.anything());

		});

	});

	describe("spend bounds", () => {

		it.each<{
			readonly label: string
			readonly field: string
			readonly issue: (openai: OpenAI) => Promise<unknown>
		}>([
			{
				label: "response",
				field: "max_output_tokens",
				issue: openai => openai.responses.create({ model: "gpt-test", input: "query" })
			},
			{
				label: "chat completion",
				field: "max_completion_tokens",
				issue: openai => openai.chat.completions.create({ model: "gpt-test", messages })
			},
			{
				label: "legacy completion",
				field: "max_tokens",
				issue: openai => openai.completions.create({ model: "gpt-test", prompt: "query" })
			}
		])("refuses a $label request stating no output cap with a BadRequestError naming $field", async ({
			field, issue
		}) => {

			const dispatch = transport();

			const request = issue(createOpenAI({ apiKey: "test", maxRetries: 2, fetch: dispatch }));

			await expect(request).rejects.toThrow(BadRequestError);
			await expect(request).rejects.toThrow(field);

			expect(dispatch).not.toHaveBeenCalled();

		});

		it("names the model and the labels of a request refused for stating no output cap", async () => {

			const dispatch = transport();

			const request = client(dispatch, { job: "load" }).responses.create({
				model: "gpt-test",
				input: "query",
				metadata: { team: "data" }
			});

			const message = await request.then(() => "", (e: unknown) => String(e));

			expect(message).toMatch(/gpt-test/);
			expect(message).toMatch(/labels \[team=data, job=load\]/);

		});

		it.each<{
			readonly label: string
			readonly issue: (openai: OpenAI) => Promise<unknown>
		}>([
			{
				label: "chat completion stating max_completion_tokens",
				issue: openai => openai.chat.completions.create({
					model: "gpt-test",
					messages,
					max_completion_tokens: 256
				})
			},
			{
				label: "chat completion stating max_tokens",
				issue: openai => openai.chat.completions.create({ model: "gpt-test", messages, max_tokens: 256 })
			},
			{
				label: "legacy completion stating max_tokens",
				issue: openai => openai.completions.create({ model: "gpt-test", prompt: "query", max_tokens: 256 })
			}
		])("lets a $label through", async ({ issue }) => {

			const dispatch = transport();

			await issue(client(dispatch));

			expect(dispatch).toHaveBeenCalledTimes(1);

		});

		it.each<{
			readonly label: string
			readonly answer: () => Response
			readonly issue: (openai: OpenAI) => Promise<unknown>
		}>([
			{
				label: "an embedding",
				answer: () => Response.json(embedded()),
				issue: openai => openai.embeddings.create({ model: "embedding-test", input: "query" })
			},
			{
				label: "a moderation",
				answer: () => Response.json({ id: "test", model: "moderation-test", results: [] }),
				issue: openai => openai.moderations.create({ model: "moderation-test", input: "query" })
			},
			{
				label: "a decision",
				answer: () => Response.json(decided()),
				issue: decide
			}
		])("lets $label through with no output cap", async ({ answer, issue }) => {

			const dispatch = transport(answer());

			await issue(client(dispatch));

			expect(dispatch).toHaveBeenCalledTimes(1);

		});

		describe("agent sessions", () => {

			it.each<{
				readonly label: string
				readonly bound: Pick<OpenAI.Beta.Agents.SessionCreateParams, "spend_control">
			}>([
				{ label: "no spend control", bound: {} },
				{ label: "a null spend control", bound: { spend_control: null } },
				{ label: "a null spend limit", bound: { spend_control: { limit: null } } }
			])("refuses a session stating $label with a BadRequestError naming spend_control", async ({ bound }) => {

				const dispatch = transport();

				const request = createOpenAI({
					apiKey: "test",
					maxRetries: 2,
					fetch: dispatch
				}).beta.agents.sessions.create({
					environment: { type: "none" },
					agent: { model: "gpt-test" },
					input: "query",
					...bound
				});

				await expect(request).rejects.toThrow(BadRequestError);
				await expect(request).rejects.toThrow("spend_control");

				expect(dispatch).not.toHaveBeenCalled();

			});

			it.each<{
				readonly label: string
				readonly subject: string
				readonly issue: (openai: OpenAI) => Promise<unknown>
			}>([
				{
					label: "creation",
					subject: "model <gpt-test>",
					issue: openai => openai.beta.agents.sessions.create({
						environment: { type: "none" },
						agent: { model: "gpt-test" },
						input: "query"
					})
				},
				{
					label: "update",
					subject: "session <session>",
					issue: openai => openai.beta.agents.sessions.update("session", { spend_control: null })
				}
			])("names $subject and the labels of a refused session $label", async ({ subject, issue }) => {

				const message = await issue(client(transport(), { job: "load" })).then(() => "", (e: unknown) => String(e));

				expect(message).toContain(subject);
				expect(message).toContain("labels [job=load]");

			});

			it("lets a session stating its spend limit through unchanged", async () => {

				const dispatch = transport(Response.json(session()));

				await open(client(dispatch));

				expect(dispatch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([{
					environment: { type: "none" },
					agent: { model: "gpt-test" },
					input: "query",
					spend_control: { limit: 100 }
				}]);

			});

			it.each<{
				readonly label: string
				readonly update: OpenAI.Beta.Agents.SessionUpdateParams
			}>([
				{ label: "its spend control", update: { spend_control: null } },
				{ label: "its spend limit", update: { spend_control: { limit: null } } }
			])("refuses a session update removing $label with a BadRequestError naming spend_control", async ({ update }) => {

				const dispatch = transport();

				const request = client(dispatch).beta.agents.sessions.update("session", update);

				await expect(request).rejects.toThrow(BadRequestError);
				await expect(request).rejects.toThrow("spend_control");

				expect(dispatch).not.toHaveBeenCalled();

			});

			it.each<{
				readonly label: string
				readonly update: OpenAI.Beta.Agents.SessionUpdateParams
			}>([
				{ label: "setting a spend limit", update: { spend_control: { limit: 200 } } },
				{ label: "leaving its spend control out", update: { metadata: { team: "data" } } }
			])("lets a session update $label through", async ({ update }) => {

				const dispatch = transport(Response.json(session()));

				await client(dispatch).beta.agents.sessions.update("session", update);

				expect(dispatch).toHaveBeenCalledTimes(1);

			});

			it("lets an automation through unchanged", async () => {

				const automation: OpenAI.Beta.Agents.AutomationCreateParams = {
					type: "periodic",
					name: "nightly",
					expression: "0 0 * * *",
					timezone: "UTC",
					target: {
						type: "new_session",
						environment: { type: "none" },
						agent: { model: "gpt-test" },
						input: [{ role: "user", content: [{ type: "input_text", text: "query" }] }]
					}
				};

				const dispatch = transport(Response.json({ id: "automation" }));

				await client(dispatch).beta.agents.automations.create(automation);

				expect(dispatch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([automation]);

			});

		});

	});

	describe("tool calling", () => {

		const tool = vi.fn(async () => "result");

		/**
		 * Creates a chat completion requesting a call of the test tool.
		 */
		function calling(): OpenAI.ChatCompletion {
			return {
				...completion({ content: null, finish_reason: "tool_calls" }),
				choices: [{
					index: 0,
					finish_reason: "tool_calls",
					logprobs: null,
					message: {
						role: "assistant",
						content: null,
						refusal: null,
						tool_calls: [{ id: "call", type: "function", function: { name: "lookup", arguments: "{}" } }]
					}
				}]
			};
		}

		/**
		 * Runs the test tool through the tool runner of the SDK.
		 */
		function run(dispatch: typeof fetch, { tool_choice, ...options }: RunnerOptions & {
			readonly tool_choice?: OpenAI.ChatCompletionToolChoiceOption
		} = {}) {

			return client(dispatch).chat.completions.runTools({
				model: "gpt-test",
				stream: false,
				max_completion_tokens: 256,
				messages: [{ role: "user", content: "query" }],
				...(tool_choice === undefined ? {} : { tool_choice }),
				tools: [{
					type: "function",
					function: {
						name: "lookup",
						description: "",
						parameters: { type: "object" },
						function: tool,
						parse: JSON.parse
					}
				}]
			}, { maxChatCompletions: 10, ...options });

		}

		afterEach(() => {
			tool.mockClear();
		});

		it("resolves tool calls through the runnable tools", async () => {

			const dispatch = transport(Response.json(calling()));

			expect(await run(dispatch).finalContent()).toBe("prose");
			expect(tool).toHaveBeenCalledTimes(1);

		});

		it("throws on a run stating no turn limit before reaching the model, naming the missing option", async () => {

			const dispatch = transport();

			expect(() => run(dispatch, { maxChatCompletions: undefined })).toThrow(/maxChatCompletions/);

			expect(dispatch).not.toHaveBeenCalled();

		});

		it("completes a run forcing a single function call, which ends after the call by design", async () => {

			const dispatch = transport(Response.json(calling()));

			await expect(run(dispatch, {
				maxChatCompletions: 1,
				tool_choice: { type: "function", function: { name: "lookup" } }
			}).done()).resolves.toBeUndefined();

			expect(tool).toHaveBeenCalledTimes(1);

		});

		it("still runs the completion callback of the caller on every turn", async () => {

			const afterCompletion = vi.fn();

			await run(transport(Response.json(calling())), { afterCompletion }).done();

			expect(afterCompletion).toHaveBeenCalledTimes(2);

		});

		it("refuses the first step of a Responses tool runner run stating no output cap", async () => {

			const dispatch = transport();

			const request = new ResponsesToolRunner({}).run(client(dispatch), { model: "gpt-test", input: "query" });

			await expect(request).rejects.toThrow(ResponsesToolRunnerError);

			expect(dispatch).not.toHaveBeenCalled();

		});

		it("lets the steps of a Responses tool runner run stating an output cap through", async () => {

			const dispatch = transport(Response.json({
				...answer(),
				output: [{
					type: "message",
					id: "message",
					role: "assistant",
					status: "completed",
					content: [{ type: "output_text", text: "prose", annotations: [] }]
				}]
			}));

			await new ResponsesToolRunner({}).run(client(dispatch), {
				model: "gpt-test",
				max_output_tokens: 256,
				input: "query"
			});

			expect(dispatch).toHaveBeenCalledTimes(1);

		});

	});

	describe("streamed usage", () => {

		it("requests usage on a streamed chat completion, withholding the chunk carrying it", async () => {

			const dispatch = transport(events(delta("pro"), delta("se"), metered()));

			const chunks = await client(dispatch).chat.completions.create({
				model: "gpt-test",
				max_completion_tokens: 256,
				messages: [{ role: "user", content: "query" }],
				stream: true
			});

			expect((await collect(chunks)).map(({ choices }) => choices[0]?.delta.content)).toEqual(["pro", "se"]);

			expect(dispatch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).stream_options))
				.toEqual([{ include_usage: true }]);

		});

		it("hands over the chunk carrying usage to a streamed chat completion requesting it", async () => {

			const dispatch = transport(events(delta("prose"), metered()));

			const chunks = await client(dispatch).chat.completions.create({
				model: "gpt-test",
				max_completion_tokens: 256,
				messages: [{ role: "user", content: "query" }],
				stream: true,
				stream_options: { include_usage: true }
			});

			expect((await collect(chunks)).map(({ usage }) => usage)).toEqual([undefined, usage]);

		});

	});

	describe("usage log", () => {

		it("logs the labels as supplied, before normalisation", async () => {

			const dispatch = transport(Response.json({ ...completion(), usage }));

			await client(dispatch, { ["k".repeat(100)]: "/events/coimbra-university" }).chat.completions.create({
				model: "gpt-test",
				max_completion_tokens: 256,
				messages: [{ role: "user", content: "query" }],
				metadata: { Pipe: "v".repeat(1000) },
				store: true
			});

			expect(usages()).toEqual([expect.objectContaining({
				labels: { ["k".repeat(100)]: "/events/coimbra-university", Pipe: "v".repeat(1000) }
			})]);

		});

		it("logs the token usage of a response", async () => {

			const dispatch = transport(Response.json(answer()));

			await client(dispatch).responses.create({ model: "gpt-test", max_output_tokens: 256, input: "query" });

			expect(usages()).toEqual([{ model: "gpt-test", labels: {}, input: 10, output: 5, reasoning: 3 }]);

		});

		it("logs the token usage of an embedding", async () => {

			const dispatch = transport(Response.json(embedded()));

			await client(dispatch).embeddings.create({ model: "embedding-test", input: "query" });

			expect(usages()).toEqual([{ model: "embedding-test", labels: {}, input: 10, output: 0, reasoning: 0 }]);

		});

		it("logs the token usage of a decision, reasoning included", async () => {

			const dispatch = transport(Response.json(decided()));

			await decide(client(dispatch));

			expect(usages()).toEqual([{ model: "decision-test", labels: {}, input: 10, output: 5, reasoning: 3 }]);

		});

		it("logs the usage of each Decisions tool runner step on its own", async () => {

			const choosing = (choice: string) => Response.json({
				...decided(),
				answers: [{
					type: "choice",
					name: "next_action",
					choice,
					confidence: 1,
					probabilities: [{ value: choice, probability: 1 }]
				}]
			});

			const dispatch = transport(choosing("act"), choosing("done"));

			const run = await new DecisionsToolRunner({
				observe: () => "state",
				candidates: () => [
					{ id: "act", description: "act", execute: () => undefined },
					{ id: "done", description: "finish", done: true }
				]
			}).run(client(dispatch), { model: "decision-test", input: "query" });

			expect(run.decisions).toHaveLength(2);
			expect(usages()).toEqual([
				{ model: "decision-test", labels: {}, input: 10, output: 5, reasoning: 3 },
				{ model: "decision-test", labels: {}, input: 10, output: 5, reasoning: 3 }
			]);

		});

		it("logs the token usage of a streamed response", async () => {

			const dispatch = transport(events({ type: "response.completed", sequence_number: 0, response: answer() }));

			await collect(await client(dispatch).responses.create({
				model: "gpt-test",
				max_output_tokens: 256,
				input: "query",
				stream: true
			}));

			expect(usages()).toEqual([{ model: "gpt-test", labels: {}, input: 10, output: 5, reasoning: 3 }]);

		});

		describe("agent sessions", () => {

			const spent = {
				input_tokens: 10,
				output_tokens: 5,
				total_tokens: 15,
				input_tokens_details: { cached_tokens: 0 },
				output_tokens_details: { reasoning_tokens: 3 }
			};

			/**
			 * Creates a completed turn of the test session run by the root agent, with the given changes.
			 */
			function turn(changes: {
				readonly usage?: null | typeof spent
				readonly subagent_id?: string
				readonly status?: string
				readonly model?: string
			} = {}) {
				return {
					id: "turn",
					object: "agent.session.turn",
					session_id: "session",
					agent_id: "agent",
					subagent_id: null,
					status: "completed",
					usage: spent,
					...changes
				};
			}

			/**
			 * Creates the event completing the given turn.
			 */
			function completed(finished = turn()) {
				return {
					type: "agent.session.turn.completed",
					event_id: "event",
					session_id: "session",
					turn_id: finished.id,
					turn: finished,
					usage: finished.usage
				};
			}

			it("logs the usage of a turn once under the model and labels of its session", async () => {

				const openai = client(transport(
					Response.json(session()),
					accepted(),
					events(completed()),
					Response.json(turn())
				), { job: "load" });

				await open(openai);
				await prompt(openai);
				await collect(await openai.beta.agents.sessions.events.stream("session"));
				await openai.beta.agents.sessions.turns.retrieve("turn", { session_id: "session" });

				expect(usages()).toEqual([{
					model: "gpt-test",
					labels: { job: "load" },
					input: 10,
					output: 5,
					reasoning: 3
				}]);

			});

			it("logs the usage of a turn completed in a streamed session creation", async () => {

				const openai = client(transport(events(
					{ type: "agent.session.created", event_id: "created", session: session() },
					completed()
				)));

				await collect(await openai.beta.agents.sessions.create({
					environment: { type: "none" },
					agent: { model: "gpt-test" },
					input: "query",
					spend_control: { limit: 100 },
					stream: true
				}));

				expect(usages()).toEqual([{ model: "gpt-test", labels: {}, input: 10, output: 5, reasoning: 3 }]);

			});

			it("logs nothing for a turn carrying no usage", async () => {

				const openai = client(transport(Response.json(session()), events(completed(turn({ usage: null })))));

				await open(openai);
				await collect(await openai.beta.agents.sessions.events.stream("session"));

				expect(usages()).toEqual([]);

			});

			it("logs nothing for a turn still running", async () => {

				const openai = client(transport(Response.json(session()), Response.json(turn({ status: "in_progress" }))));

				await open(openai);
				await openai.beta.agents.sessions.turns.retrieve("turn", { session_id: "session" });

				expect(usages()).toEqual([]);

			});

			it("logs a turn of a session the client did not create under the model a retrieval names and the client labels", async () => {

				const openai = client(transport(Response.json(session("gpt-other")), Response.json(turn())), { job: "load" });

				await openai.beta.agents.sessions.retrieve("session");
				await openai.beta.agents.sessions.turns.retrieve("turn", { session_id: "session" });

				expect(usages()).toEqual([{
					model: "gpt-other",
					labels: { job: "load" },
					input: 10,
					output: 5,
					reasoning: 3
				}]);

			});

			it("logs a turn of a session whose model the client never learned under the agent running it", async () => {

				const openai = client(transport(Response.json(turn())));

				await openai.beta.agents.sessions.turns.retrieve("turn", { session_id: "session" });

				expect(usages()).toEqual([{ model: "agent", labels: {}, input: 10, output: 5, reasoning: 3 }]);

			});

			it("logs the usage of a subagent turn once under the model and labels of its session", async () => {

				const openai = client(transport(
					Response.json(session()),
					Response.json(turn({ subagent_id: "subagent" })),
					Response.json(turn({ subagent_id: "subagent" }))
				), { job: "load" });

				const retrieve = () => openai.beta.agents.sessions.subagents.turns.retrieve("turn", {
					session_id: "session",
					subagent_id: "subagent"
				});

				await open(openai);
				await retrieve();
				await retrieve();

				expect(usages()).toEqual([{
					model: "gpt-test",
					labels: { job: "load" },
					input: 10,
					output: 5,
					reasoning: 3
				}]);

			});

			it("logs the usage of a subagent turn under the model it names", async () => {

				const openai = client(transport(
					Response.json(session()),
					Response.json(turn({ subagent_id: "subagent", model: "gpt-mini" }))
				));

				await open(openai);
				await openai.beta.agents.sessions.subagents.turns.retrieve("turn", {
					session_id: "session",
					subagent_id: "subagent"
				});

				expect(usages()).toEqual([{ model: "gpt-mini", labels: {}, input: 10, output: 5, reasoning: 3 }]);

			});

		});

		describe("background responses", () => {

			/**
			 * Creates a background response waiting to run or running, stating no usage yet.
			 */
			function running(status = "queued") {
				return { ...answer(), id: "background", background: true, status, usage: null };
			}

			/**
			 * Creates a background response in the final status given, stating its usage.
			 */
			function finished(status = "completed") {
				return { ...answer(), id: "background", background: true, status };
			}

			const request = {
				model: "gpt-test",
				max_output_tokens: 256,
				input: "query",
				background: true,
				metadata: { team: "data" }
			};

			const logged = { model: "gpt-test", labels: { team: "data" }, input: 10, output: 5, reasoning: 3 };

			it("logs nothing while a background response is still running", async () => {

				const openai = client(transport(Response.json(running()), Response.json(running("in_progress"))));

				await openai.responses.create(request);
				await openai.responses.retrieve("background");

				expect(usages()).toEqual([]);

			});

			it.each(["completed", "failed", "incomplete"])("logs a background response once a poll first shows it %s, under its creation labels", async status => {

				const openai = client(transport(
					Response.json(running()),
					Response.json(running("in_progress")),
					Response.json(finished(status))
				));

				await openai.responses.create(request);
				await openai.responses.retrieve("background");
				await openai.responses.retrieve("background");

				expect(usages()).toEqual([logged]);

			});

			it("logs a background response once a resumed stream shows it completed", async () => {

				const openai = client(transport(
					Response.json(running()),
					events({ type: "response.completed", sequence_number: 1, response: finished() })
				));

				await openai.responses.create(request);
				await collect(await openai.responses.retrieve("background", { stream: true, starting_after: 0 }));

				expect(usages()).toEqual([logged]);

			});

			it("logs a background response once its cancellation shows it finished", async () => {

				const openai = client(transport(Response.json(running()), Response.json(finished("cancelled"))));

				await openai.responses.create(request);
				await openai.responses.cancel("background");

				expect(usages()).toEqual([logged]);

			});

			it("logs a finished response the client did not create under its own model and the client labels", async () => {

				const dispatch = transport(Response.json({ ...finished(), model: "gpt-other" }));

				await client(dispatch, { job: "load" }).responses.retrieve("background");

				expect(usages()).toEqual([{
					model: "gpt-other",
					labels: { job: "load" },
					input: 10,
					output: 5,
					reasoning: 3
				}]);

			});

			it("never logs again a background response polled after it finished", async () => {

				const openai = client(transport(
					Response.json(running()),
					Response.json(finished()),
					Response.json(finished())
				));

				await openai.responses.create(request);
				await openai.responses.retrieve("background");
				await openai.responses.retrieve("background");

				expect(usages()).toEqual([logged]);

			});

			it("never logs again a background stream logged as it completed", async () => {

				const openai = client(transport(
					events({ type: "response.completed", sequence_number: 0, response: finished() }),
					Response.json(finished())
				));

				await collect(await openai.responses.create({ ...request, stream: true }));
				await openai.responses.retrieve("background");

				expect(usages()).toEqual([logged]);

			});

			it("never logs again a foreground response fetched after it was created", async () => {

				const openai = client(transport(Response.json(answer()), Response.json(answer())));

				await openai.responses.create({ model: "gpt-test", max_output_tokens: 256, input: "query" });
				await openai.responses.retrieve("test");

				expect(usages()).toEqual([{ model: "gpt-test", labels: {}, input: 10, output: 5, reasoning: 3 }]);

			});

		});

	});

	describe("labels", () => {

		/**
		 * Lists the payloads of the requests issued through the given transport.
		 */
		function payloads(dispatch: ReturnType<typeof transport>) {
			return dispatch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
		}

		/**
		 * Submits a response request through a new client, returning the metadata submitted on the wire.
		 */
		async function respond(labels: Lazy<Labels>, metadata?: Labels) {

			const dispatch = transport(Response.json(answer()));

			await client(dispatch, labels).responses.create({
				model: "gpt-test",
				max_output_tokens: 256,
				input: "query",
				...(metadata ? { metadata } : {})
			});

			return payloads(dispatch).map(({ metadata }) => metadata);

		}

		it("attaches labels as metadata to stored chat completion requests", async () => {

			const dispatch = transport();

			await client(dispatch, { job: "load" }).chat.completions.create({
				model: "gpt-test",
				max_completion_tokens: 256,
				messages,
				store: true
			});

			expect(payloads(dispatch)).toEqual([expect.objectContaining({ metadata: { job: "load" } })]);

		});

		it("leaves chat completion requests not stored as they stand", async () => {

			const dispatch = transport();

			await client(dispatch, { job: "load" }).chat.completions.create({
				model: "gpt-test",
				max_completion_tokens: 256,
				messages
			});

			expect(payloads(dispatch)).toEqual([expect.not.objectContaining({ metadata: expect.anything() })]);

		});

		it("attaches labels as metadata to response requests", async () => {

			expect(await respond({ job: "load" })).toEqual([{ job: "load" }]);

		});

		it("computes labels on each request", async () => {

			const dispatch = transport();

			const labels = vi.fn<() => Labels>()
				.mockReturnValueOnce({ job: "one" })
				.mockReturnValueOnce({ job: "two" });

			const openai = client(dispatch, labels);

			await openai.chat.completions.create({
				model: "gpt-test",
				max_completion_tokens: 256,
				messages,
				store: true
			});
			await openai.chat.completions.create({
				model: "gpt-test",
				max_completion_tokens: 256,
				messages,
				store: true
			});

			expect(payloads(dispatch).map(({ metadata }) => metadata)).toEqual([{ job: "one" }, { job: "two" }]);

		});

		it("lets the metadata of the request win on shared keys", async () => {

			const dispatch = transport();

			await client(dispatch, { job: "load", team: "data" }).chat.completions.create({
				model: "gpt-test",
				max_completion_tokens: 256,
				messages,
				metadata: { job: "probe" },
				store: true
			});

			expect(payloads(dispatch).map(({ metadata }) => metadata)).toEqual([{ job: "probe", team: "data" }]);

		});

		it("attaches client labels within the API limits as they stand", async () => {

			expect(await respond({ trace: "/events/coimbra-university" }))
				.toEqual([{ trace: "/events/coimbra-university" }]);

		});

		it("clips client label keys to 64 characters and values to 512", async () => {

			expect(await respond({ ["k".repeat(100)]: "v".repeat(1000) }))
				.toEqual([{ ["k".repeat(64)]: "v".repeat(512) }]);

		});

		it("keeps the first 16 client labels", async () => {

			const labels = Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`k${index}`, "v"]));

			expect((await respond(labels)).map(metadata => Object.keys(metadata))).toEqual([
				Array.from({ length: 16 }, (_, index) => `k${index}`)
			]);

		});

		it("clips the metadata of the request to the API limits", async () => {

			expect(await respond({}, {
				Pipe: "/Events/Coimbra-University",
				["k".repeat(100)]: "v".repeat(1000)
			})).toEqual([{
				Pipe: "/Events/Coimbra-University",
				["k".repeat(64)]: "v".repeat(512)
			}]);

		});

		it("keeps the metadata of the request ahead of the client labels within the 16 entry limit", async () => {

			const labels = Object.fromEntries(Array.from({ length: 10 }, (_, index) => [`k${index}`, "v"]));
			const metadata = Object.fromEntries(Array.from({ length: 10 }, (_, index) => [`r${index}`, "v"]));

			expect((await respond(labels, metadata)).map(metadata => Object.keys(metadata))).toEqual([[
				...Array.from({ length: 10 }, (_, index) => `r${index}`),
				...Array.from({ length: 6 }, (_, index) => `k${index}`)
			]]);

		});

		it("leaves requests to other endpoints without metadata", async () => {

			const dispatch = transport(Response.json(embedded()));

			await client(dispatch, { job: "load" }).embeddings.create({ model: "embedding-test", input: "query" });

			expect(payloads(dispatch)).toEqual([expect.not.objectContaining({ metadata: expect.anything() })]);

		});

	});

	describe("providers", () => {

		/**
		 * Creates a client served by Vertex AI, issuing its requests through the given transport.
		 */
		function served(dispatch: typeof fetch) {
			return createOpenAI({
				maxRetries: 0,
				fetch: dispatch,
				provider: vertex({ baseURL: "https://vertex.test/v1", tokenProvider: () => "token" })
			});
		}

		it("refuses a Vertex AI response request stating no output cap before it reaches the transport", async () => {

			const dispatch = transport();

			const request = served(dispatch).responses.create({ model: "gpt-test", input: "query" });

			await expect(request).rejects.toThrow(BadRequestError);
			await expect(request).rejects.toThrow("max_output_tokens");

			expect(dispatch).not.toHaveBeenCalled();

		});

		it("logs the token usage of a Vertex AI response", async () => {

			const dispatch = transport(Response.json(answer()));

			await served(dispatch).responses.create({ model: "gpt-test", max_output_tokens: 256, input: "query" });

			expect(usages()).toEqual([{ model: "gpt-test", labels: {}, input: 10, output: 5, reasoning: 3 }]);

		});

	});

});

describe("conformance", () => {

	const model = "gpt-test";

	const cap = 256;

	// ;(cast) the literal type selects the function tool call variant of the SDK types

	const call = { id: "call", type: "function", function: { name: "lookup", arguments: "{}" } } as const;

	/**
	 * States a usage in the form of the usage of a chat completion.
	 */
	function consumed({ input, output, reasoning }: Usage) {
		return {
			prompt_tokens: input,
			completion_tokens: output,
			total_tokens: input+output,
			completion_tokens_details: { reasoning_tokens: reasoning }
		};
	}

	/**
	 * Creates a chat completion chunk carrying the given delta.
	 */
	function chunk(delta: object, finish_reason: null | string = null) {
		return {
			id: "test",
			object: "chat.completion.chunk",
			created: 0,
			model,
			choices: [{ index: 0, delta, finish_reason }]
		};
	}

	/**
	 * Creates a server-sent event stream carrying the given payloads, closed as the API closes it.
	 */
	function events(...payloads: readonly unknown[]) {
		const lines = [...payloads.map(payload => `data: ${JSON.stringify(payload)}\n\n`), "data: [DONE]\n\n"];

		return new Response(lines.join(""), { headers: { "content-type": "text/event-stream" } });
	}


	testClient<OpenAI, OpenAI.ChatCompletion>({

		model,

		client: ({ fetch, labels }) => createOpenAI({
			apiKey: "test",
			maxRetries: 0,
			fetch, ...(labels ? { labels } : {})
		}),

		generate: (client, labels) => client.chat.completions.create({
			model,
			messages: [{ role: "user", content: "query" }],
			max_completion_tokens: cap,
			...(labels ? { metadata: { ...labels } } : {})
		}),

		stream: client => client.chat.completions.create({
			model, messages: [{ role: "user", content: "query" }], max_completion_tokens: cap, stream: true
		}),

		uncapped: async (client, stream) => {

			const messages: OpenAI.ChatCompletionMessageParam[] = [{ role: "user", content: "query" }];

			if ( stream ) {

				for await (const _ of await client.chat.completions.create({ model, messages, stream })) { // ;(loop) drains the stream
				}

				return undefined;

			} else {

				return client.chat.completions.create({ model, messages });

			}

		},

		loop: async (client, { limit, stream }) => {

			// ;(cast) literal roles and tool types select the runTools overloads of the SDK

			const body = {
				model,
				messages: [{ role: "user" as const, content: "query" }],
				max_completion_tokens: cap,
				tools: [{
					type: "function" as const,
					function: {
						name: "lookup",
						description: "",
						parameters: {},
						function: async () => "result",
						parse: JSON.parse
					}
				}]
			};

			const options = limit === undefined ? {} : { maxChatCompletions: limit };

			const runner = stream
				? client.chat.completions.runTools({ ...body, stream: true }, options)
				: client.chat.completions.runTools({ ...body, stream: false }, options);

			await runner.done();

		},

		text,

		json,

		generation: usage => Response.json({
			id: "test",
			object: "chat.completion",
			created: 0,
			model,
			choices: [{
				index: 0,
				finish_reason: "stop",
				logprobs: null,
				message: { role: "assistant", content: "prose", refusal: null }
			}],
			usage: consumed(usage)
		}),

		chunks: usage => events(
			chunk({ role: "assistant", content: "pro" }),
			chunk({ content: "se" }, "stop"),
			{ ...chunk({}), choices: [], usage: consumed(usage) }
		),

		calling: stream => stream
			? events(chunk({ role: "assistant", tool_calls: [{ index: 0, ...call }] }, "tool_calls"))
			: Response.json({
				id: "test",
				object: "chat.completion",
				created: 0,
				model,
				choices: [{
					index: 0,
					finish_reason: "tool_calls",
					logprobs: null,
					message: { role: "assistant", content: null, refusal: null, tool_calls: [call] }
				}]
			}),

		truncated: () => Response.json({
			...completion({ content: `{ "label": "unfin`, finish_reason: "length" }),
			model
		}),

		malformed: () => Response.json({ ...completion({ content: `{ "label": ` }), model }),

		limited: delay => Response.json({ error: { code: "rate_limit_exceeded" } }, {
			status: 429, headers: { "retry-after-ms": `${delay}` }
		}),

		unavailable: () => Response.json({ error: { code: "server_error" } }, { status: 503 })

	});

});


////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////

describe("text", () => {

	it("extracts the trimmed output text of the first choice", async () => {

		expect(text(completion({ content: "  prose\n" }))).toBe("prose");

	});

	it("fails on a completion carrying no choice", async () => {

		expect(() => text({ ...completion(), choices: [] })).toThrow(Error);

	});

	it("fails on a refused generation as refused rather than incomplete", async () => {

		expect(() => text(completion({ content: null, refusal: "refused" })))
			.toThrow(expect.objectContaining({ constructor: Error }));

	});

	// ;(cast) the literal types are consumed as finish reasons of the SDK completion type

	it.each([
		["length", "budget"],
		["content_filter", "filter"]
	] as const)("fails on a generation stopped for <%s> as incomplete of kind <%s>", async (finish_reason, kind) => {

		expect(() => text(completion({ finish_reason })))
			.toThrow(expect.objectContaining({ constructor: CompletionError, reason: finish_reason, kind }));

	});

	it.each([null, ""])("fails on a generation carrying output text <%j>", async content => {

		expect(() => text(completion({ content }))).toThrow("missing output text");

	});

});

describe("json", () => {

	it("parses the output text as JSON", async () => {

		expect(json(completion({ content: `{ "label": "text", "count": 1 }` }))).toEqual({ label: "text", count: 1 });

	});

	it("drops object members stated as null", async () => {

		expect(json(completion({ content: `{ "label": null, "venue": { "label": "venue", "city": null } }` })))
			.toStrictEqual({ venue: { label: "venue" } });

	});

	it("keeps null array items", async () => {

		expect(json(completion({ content: `{ "labels": [null, "text"] }` }))).toStrictEqual({ labels: [null, "text"] });

	});

	it("fails on a completion carrying no output text as missing rather than malformed", async () => {

		expect(() => json(completion({ content: null }))).toThrow(/^missing output text$/);

	});

	it("fails on a generation cut short by the output budget as incomplete rather than malformed", async () => {

		expect(() => json(completion({ content: `{ "label": "unfin`, finish_reason: "length" })))
			.toThrow(expect.objectContaining({ constructor: CompletionError, reason: "length", kind: "budget" }));

	});

	it("fails on output text that is not well-formed JSON", async () => {

		expect(() => json(completion({ content: `{ "label": ` }))).toThrow(/^malformed model response </);

	});

});

describe("embedding", () => {

	function response(data: readonly number[][]): OpenAI.CreateEmbeddingResponse {
		return {
			object: "list",
			model: "test",
			usage: { prompt_tokens: 0, total_tokens: 0 },
			data: data.map((embedding, index) => ({ object: "embedding", index, embedding }))
		};
	}

	it("extracts the embedding of the first input", async () => {

		expect(embedding(response([[1, 2], [3, 4]]))).toEqual([1, 2]);

	});

	it("extracts an empty embedding from a response carrying none", async () => {

		expect(embedding(response([]))).toEqual([]);

	});

});


////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////

describe("openai", () => {

	it("re-exports the whole SDK surface", async () => {

		expect(connectors).toMatchObject(sdk);

	});

});

describe("@grafctory/llms", () => {

	it("re-exports the incomplete answer rejection", async () => {

		expect(connectors.CompletionError).toBe(CompletionError);

	});

});
