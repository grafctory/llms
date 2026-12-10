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

import * as sdk from "@google/genai";
import {
	ApiError,
	BlockedReason,
	type CallableTool,
	EmbedContentResponse,
	FinishReason,
	type GenerateContentParameters,
	GenerateContentResponse,
	type GenerateContentResponseUsageMetadata,
	type GoogleGenAI,
	type GoogleGenAIOptions,
	type Part
} from "@google/genai";
import type { Lazy } from "@grafctory/core";
import { CompletionError, type Labels, type Usage } from "@grafctory/llms/usage";
import { testClient } from "@grafctory/llms-suite";
import { configureSync, resetSync, type Sink } from "@grafctory/tape";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import * as connectors from "./index.js";
import { createGoogleAI, embedding, json, text as output } from "./index.js";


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
 * Creates a response carrying a single candidate, with model content only if parts are given.
 */
function generated({ parts, finishReason = FinishReason.STOP, usage }: {

	readonly parts?: readonly Part[]
	readonly finishReason?: FinishReason
	readonly usage?: GenerateContentResponseUsageMetadata

}): GenerateContentResponse {

	return Object.assign(new GenerateContentResponse(), {
		candidates: [{ finishReason, ...(parts ? { content: { role: "model", parts: [...parts] } } : {}) }],
		usageMetadata: usage
	});

}


////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////

describe("createGoogleAI", () => {

	const prose: Part = { text: "prose" };
	const call: Part = { functionCall: { name: "lookup", args: {} } };
	const result: Part = { functionResponse: { name: "lookup", response: {} } };

	const tool: CallableTool = {
		tool: async () => ({ functionDeclarations: [{ name: "lookup" }] }),
		callTool: async () => [result]
	};

	const vertex: GoogleGenAIOptions = { vertexai: true, project: "test", location: "us-central1", apiKey: "test" };

	const cap = { maxOutputTokens: 256 };
	const capped = { generation_config: { max_output_tokens: 256 } };
	const looping = { tools: [tool], automaticFunctionCalling: { maximumRemoteCalls: 10 } };

	/**
	 * Generations cut short at the per-request token limit and continued by the SDK with a further request, each
	 * answering its first hop with a continuation token, then completing on the second hop, every hop spending
	 * `input` input and `output` output tokens.
	 */
	const continuations: readonly {
		readonly label: string
		readonly hop: (input: number, output: number) => Response
		readonly last: (input: number, output: number) => Response
		readonly issue: (ai: ReturnType<typeof client>) => Promise<unknown>
		readonly limit: (body: Record<string, Record<string, unknown>>) => unknown
	}[] = [
		{
			label: "content generation",
			hop: (input, output) => Response.json({
				candidates: [{
					content: { role: "model", parts: [prose] },
					finishReason: FinishReason.CONTINUATION,
					continuationToken: "resume"
				}],
				usageMetadata: { promptTokenCount: input, candidatesTokenCount: output }
			}),
			last: (input, output) => generation({ usage: { promptTokenCount: input, candidatesTokenCount: output } }),
			issue: ai => ai.models.generateContent({ model: "gemini-3-flash", contents: "query", config: cap }),
			limit: body => body.generationConfig?.maxOutputTokens
		},
		{
			label: "model interaction",
			hop: (input, output) => interaction({
				id: "hop",
				status: "requires_continuation",
				continuation: "resume",
				usage: { total_input_tokens: input, total_output_tokens: output }
			}),
			last: (input, output) => interaction({ usage: { total_input_tokens: input, total_output_tokens: output } }),
			issue: ai => ai.interactions.create({ model: "gemini-3-flash", input: "query", ...capped }),
			limit: body => body.generation_config?.max_output_tokens
		}
	];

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
	 * Creates the wire response to a content generation request, carrying a single candidate.
	 */
	function generation({ parts = [prose], usage }: {
		readonly parts?: readonly Part[]
		readonly usage?: GenerateContentResponseUsageMetadata
	} = {}) {
		return Response.json({
			candidates: [{ content: { role: "model", parts }, finishReason: FinishReason.STOP }],
			...(usage ? { usageMetadata: usage } : {})
		});
	}

	/**
	 * Creates the wire response to an interaction request, handing back a continuation token if one is given.
	 */
	function interaction({ id = "interaction", status = "completed", continuation, usage }: {
		readonly id?: string
		readonly status?: string
		readonly continuation?: string
		readonly usage?: Record<string, number>
	} = {}) {
		return Response.json({
			id,
			status,
			model: "gemini-3-flash",
			...(continuation ? { continuation_token: continuation } : {}),
			...(usage ? { usage } : {})
		});
	}

	/**
	 * Creates a server-sent event stream carrying the given payloads.
	 */
	function events(...payloads: readonly unknown[]) {
		return new Response(payloads.map(payload => `data: ${JSON.stringify(payload)}\r\n\r\n`).join(""), {
			headers: { "content-type": "text/event-stream" }
		});
	}

	/**
	 * Creates a rejection over the rate quota, advertising a retry delay if one is given, and listing the violated
	 * quotas as `QuotaFailure` violations, each naming the id and the limit of its quota.
	 */
	function exhausted(retryDelay?: string, violations: readonly {
		readonly quotaId: string
		readonly quotaValue: string
	}[] = []) {
		return Response.json({
			error: {
				code: 429,
				message: "quota exhausted",
				status: "RESOURCE_EXHAUSTED",
				details: [
					...(violations.length ? [{
						"@type": "type.googleapis.com/google.rpc.QuotaFailure",
						violations
					}] : []),
					...(retryDelay ? [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay }] : [])
				]
			}
		}, { status: 429 });
	}

	/**
	 * Creates a transient failure of the model, answered with the given status code.
	 */
	function unavailable(code = 503) {
		return Response.json({ error: { code, message: "overloaded", status: "UNAVAILABLE" } }, { status: code });
	}

	/**
	 * Creates a transport answering the given responses in order, then a generation once they run out.
	 */
	function transport(...responses: readonly Response[]) {

		const queue = responses.values();

		return vi.fn<typeof fetch>(async () => queue.next().value ?? generation());

	}

	/**
	 * Lists the requests issued through a transport so far, with their payloads decoded.
	 */
	async function issued(dispatch: Mock<typeof fetch>) {
		return Promise.all(dispatch.mock.calls.map(async ([input, init]) => {

			const request = new Request(input, init);
			const body = await request.text();

			return {
				path: new URL(request.url).pathname,
				method: request.method,
				body: body ? JSON.parse(body) : undefined
			};

		}));
	}

	/**
	 * Creates a client issuing its requests through a transport, with transient failures not retried unless stated.
	 */
	function client(dispatch: typeof fetch, { labels, ...options }: GoogleGenAIOptions & {
		readonly labels?: Lazy<Labels>
	} = {}) {
		return createGoogleAI({
			apiKey: "test",
			...options,
			...(labels ? { labels } : {}),
			httpOptions: { retryOptions: { attempts: 1 }, ...options.httpOptions, fetch: dispatch }
		});
	}

	/**
	 * Submits a content generation request through a new client.
	 */
	function submit(dispatch: typeof fetch, config?: sdk.GenerateContentConfig) {
		return client(dispatch).models.generateContent({
			model: "gemini-3-flash", contents: "query", config: { ...cap, ...config }
		});
	}

	afterEach(() => {
		limits.mockReset();
	});


	describe("spend bounds", () => {

		it.each<{
			readonly label: string
			readonly error: string
			readonly field: string
			readonly issue: (ai: ReturnType<typeof client>) => Promise<unknown>
		}>([
			{
				label: "content generation",
				error: "ApiError",
				field: "maxOutputTokens",
				issue: ai => ai.models.generateContent({ model: "gemini-3-flash", contents: "query" })
			},
			{
				label: "streamed content generation",
				error: "ApiError",
				field: "maxOutputTokens",
				issue: async ai => collect(await ai.models.generateContentStream({
					model: "gemini-3-flash",
					contents: "query"
				}))
			},
			{
				label: "model interaction",
				error: "BadRequestError",
				field: "max_output_tokens",
				issue: ai => ai.interactions.create({ model: "gemini-3-flash", input: "query" })
			},
			{
				label: "Genie model interaction",
				error: "BadRequestError",
				field: "max_output_tokens",
				issue: ai => ai.interactions.create({ model: "genie-4", input: "query" })
			}
		])("refuses a $label request stating no output cap with a 400 $error naming $field", async ({
			error, field, issue
		}) => {

			const dispatch = transport();

			const request = issue(client(dispatch));

			await expect(request).rejects.toThrow(expect.objectContaining({
				status: 400,
				message: expect.stringContaining(field)
			}));

			expect(Object.getPrototypeOf(await request.catch((e: unknown) => e)).constructor.name).toBe(error);

			expect(dispatch).not.toHaveBeenCalled();

		});

		it("names the model and the labels of a request refused for stating no output cap", async () => {

			const dispatch = transport();

			const request = client(dispatch, { labels: { job: "load" } }).models.generateContent({
				model: "gemini-3-flash",
				contents: "query",
				config: { labels: { team: "data" } }
			});

			const message = await request.then(() => "", (e: unknown) => String(e));

			expect(message).toMatch(/gemini-3-flash/);
			expect(message).toMatch(/labels \[team=data, job=load\]/);

		});

		it("lets an agent interaction stating no output cap through", async () => {

			const dispatch = transport(interaction());

			await client(dispatch).interactions.create({ agent: "deep-research-preview-04-2026", input: "query" });

			expect(dispatch).toHaveBeenCalledTimes(1);

		});

		it.each(continuations)("issues every continuation request of a $label checked for the output cap", async ({
			hop, last, issue, limit
		}) => {

			const dispatch = transport(hop(1, 1), last(1, 1));

			await issue(client(dispatch));

			const requests = await issued(dispatch);

			expect(requests.map(({ body }) => limit(body))).toEqual([256, 256]);
			expect(JSON.stringify(requests[1]?.body)).toContain(`"resume"`);

		});

		it.each([
			{ mode: "plain", stream: false },
			{ mode: "streamed", stream: true }
		])("refuses a $mode request declaring callable tools with no turn limit, naming the missing field", async ({
			stream
		}) => {

			const dispatch = transport();

			const params = { model: "gemini-3-flash", contents: "query", config: { ...cap, tools: [tool] } };

			const request = stream
				? client(dispatch).models.generateContentStream(params).then(collect)
				: client(dispatch).models.generateContent(params);

			await expect(request).rejects.toThrow(/maximumRemoteCalls/);

			expect(dispatch).not.toHaveBeenCalled();

		});

	});

	describe("retry", () => {

		const quick = { initialDelay: 0.001, maxDelay: 0.001 };

		it.each([503, 529])("retries a transient %i failure under the default SDK retry options", async code => {

			const dispatch = transport(unavailable(code));

			const response = await createGoogleAI({ apiKey: "test", httpOptions: { fetch: dispatch } }).models
				.generateContent({ model: "gemini-3-flash", contents: "query", config: cap });

			expect(dispatch).toHaveBeenCalledTimes(2);
			expect(output(response)).toBe("prose");

		});

		it("disables retries if the caller states retry options as undefined", async () => {

			const dispatch = transport(unavailable());

			await expect(createGoogleAI({ apiKey: "test", httpOptions: { retryOptions: undefined, fetch: dispatch } })
				.models.generateContent({ model: "gemini-3-flash", contents: "query", config: cap })
			).rejects.toThrow(ApiError);

			expect(dispatch).toHaveBeenCalledTimes(1);

		});

		it("applies the retry options stated by the caller in place of the defaults", async () => {

			const dispatch = transport(unavailable(), unavailable(), unavailable());

			await expect(client(dispatch, { httpOptions: { retryOptions: { attempts: 4, ...quick } } }).models
				.generateContent({ model: "gemini-3-flash", contents: "query", config: cap })
			).resolves.toBeDefined();

			expect(dispatch).toHaveBeenCalledTimes(4);

		});

		it.each([503, 529])("retries a model request failing with %i on a single layer", async code => {

			const dispatch = transport(unavailable(code), unavailable(code), unavailable(code));

			await expect(client(dispatch, { httpOptions: { retryOptions: { attempts: 2, ...quick } } }).models
				.generateContent({ model: "gemini-3-flash", contents: "query", config: cap })
			).rejects.toThrow(ApiError);

			expect(dispatch).toHaveBeenCalledTimes(2);

		});

		it("leaves the transient failures of an interaction to the SDK retry policy", async () => {

			const dispatch = transport(unavailable(), interaction());

			const response = await client(dispatch).interactions.create({
				model: "gemini-3-flash",
				input: "query", ...capped
			});

			expect(dispatch).toHaveBeenCalledTimes(2);
			expect(response.status).toBe("completed");

		});

	});

	describe("quota recovery", () => {

		it.each<{
			readonly label: string
			readonly answer: () => Response
			readonly issue: (ai: ReturnType<typeof client>) => Promise<unknown>
		}>([
			{
				label: "streamed content generation",
				answer: () => events({ candidates: [{ content: { role: "model", parts: [prose] } }] }),
				issue: async ai => collect(await ai.models.generateContentStream({
					model: "gemini-3-flash",
					contents: "query",
					config: cap
				}))
			},
			{
				label: "embedding",
				answer: () => Response.json({ embeddings: [{ values: [1, 2] }] }),
				issue: ai => ai.models.embedContent({ model: "gemini-embedding-001", contents: "query" })
			},
			{
				label: "token counting",
				answer: () => Response.json({ totalTokens: 1 }),
				issue: ai => ai.models.countTokens({ model: "gemini-3-flash", contents: "query" })
			},
			{
				label: "model interaction",
				answer: () => interaction(),
				issue: ai => ai.interactions.create({ model: "gemini-3-flash", input: "query", ...capped })
			},
			{
				label: "agent interaction",
				answer: () => interaction(),
				issue: ai => ai.interactions.create({ agent: "deep-research-preview-04-2026", input: "query" })
			}
		])("resumes a $label request rejected over the quota after the advertised delay", async ({ answer, issue }) => {

			const dispatch = transport(exhausted("0s"), answer());

			await issue(client(dispatch));

			expect(dispatch).toHaveBeenCalledTimes(2);

		});

		it.each(continuations)("resumes a continuation request of a $label rejected over the quota", async ({
			hop, last, issue
		}) => {

			const dispatch = transport(hop(1, 1), exhausted("0s"), last(1, 1));

			await issue(client(dispatch));

			expect(dispatch).toHaveBeenCalledTimes(3);

		});

		it("resumes a request after an advertised fractional delay", async () => {

			const dispatch = transport(exhausted("0.01s"));

			const response = await submit(dispatch);

			expect(dispatch).toHaveBeenCalledTimes(2);
			expect(output(response)).toBe("prose");

		});

		it("paces a model at the request limit a rate rejection advertises", async () => {

			await submit(transport(exhausted("0s", [{
				quotaId: "GenerateRequestsPerMinutePerProjectPerModel-FreeTier",
				quotaValue: "15"
			}])));

			expect(limits).toHaveBeenCalledWith("gemini-3-flash", 15);

		});

		it("paces the bare and prefixed ids of a model as one", async () => {

			await client(transport(exhausted("0s", [{
				quotaId: "GenerateRequestsPerMinutePerProjectPerModel-FreeTier",
				quotaValue: "15"
			}]))).models.generateContent({ model: "models/gemini-3-flash", contents: "query", config: cap });

			expect(limits).toHaveBeenCalledWith("gemini-3-flash", 15);

		});

		it.each([
			{ quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier", quotaValue: "20" },
			{ quotaId: "GenerateContentInputTokensPerModelPerMinute-FreeTier", quotaValue: "250000" },
			{ quotaId: "GenerateRequestsPerMinutePerProjectPerModel-FreeTier", quotaValue: "unlimited" }
		])("ignores the limit of a $quotaId violation of $quotaValue", async violation => {

			await submit(transport(exhausted("0s", [violation])));

			expect(limits).not.toHaveBeenCalledWith(expect.anything());

		});

		it("hands a quota rejection advertising no delay over to the SDK", async () => {

			const dispatch = transport(exhausted());

			await expect(submit(dispatch)).rejects.toThrow(ApiError);

			expect(dispatch).toHaveBeenCalledTimes(1);

		});

		it("passes requests naming no model through unpaced and unchanged", async () => {

			const dispatch = transport(exhausted("0s"));

			await expect(client(dispatch).files.list()).rejects.toThrow(Error);

			expect(dispatch).toHaveBeenCalledTimes(1);

		});

	});

	describe("function calling", () => {

		it("resolves function calls through the callable tools", async () => {

			const dispatch = transport(generation({ parts: [call] }));

			const response = await submit(dispatch, looping);

			expect((await issued(dispatch))[1]?.body.contents).toEqual([
				{ role: "user", parts: [{ text: "query" }] },
				{ role: "model", parts: [call] },
				{ role: "user", parts: [result] }
			]);

			expect(output(response)).toBe("prose");

		});

		it("submits the response schema on every turn", async () => {

			const dispatch = transport(generation({ parts: [call] }), generation({ parts: [{ text: `{ "label": "x" }` }] }));

			const responseJsonSchema = { type: "object", properties: { label: { type: "string" } } };

			const response = await submit(dispatch, {
				...looping,
				responseMimeType: "application/json",
				responseJsonSchema
			});

			expect((await issued(dispatch)).map(({ body }) => body.generationConfig.responseJsonSchema)).toEqual([
				{ ...responseJsonSchema, propertyOrdering: ["label"] },
				{ ...responseJsonSchema, propertyOrdering: ["label"] }
			]);

			expect(json(response)).toEqual({ label: "x" });

		});

		it("hands over the function calls of a request disabling automatic function calling", async () => {

			const dispatch = transport(generation({ parts: [call] }));

			const response = await submit(dispatch, { tools: [tool], automaticFunctionCalling: { disable: true } });

			expect(dispatch).toHaveBeenCalledTimes(1);
			expect(response.functionCalls).toEqual([call.functionCall]);

		});

		it("needs no turn limit on a request declaring no callable tools", async () => {

			const dispatch = transport(generation({ parts: [call] }));

			const response = await submit(dispatch, { tools: [{ functionDeclarations: [{ name: "lookup" }] }] });

			expect(dispatch).toHaveBeenCalledTimes(1);
			expect(response.functionCalls).toEqual([call.functionCall]);

		});

		describe("streamed", () => {

			/**
			 * Creates the wire response to a streamed content generation request, carrying the given parts.
			 */
			function chunks(...parts: readonly Part[]) {
				return events(...parts.map(part => ({ candidates: [{ content: { role: "model", parts: [part] } }] })));
			}

			/**
			 * Collects the texts of a streamed content generation request submitted through a new client.
			 */
			async function stream(dispatch: typeof fetch, config?: sdk.GenerateContentConfig) {

				const generation = await client(dispatch).models.generateContentStream({
					model: "gemini-3-flash", contents: "query", config: { ...cap, ...config }
				});

				return (await collect(generation)).map(chunk => chunk.text);

			}

			it("resolves function calls through the callable tools", async () => {

				const dispatch = transport(chunks(call), chunks(prose));

				expect(await stream(dispatch, looping)).toContain("prose");
				expect(dispatch).toHaveBeenCalledTimes(2);

			});

			it("hands over the function calls of a request disabling automatic function calling", async () => {

				const dispatch = transport(chunks(call));

				await expect(stream(dispatch, { tools: [tool], automaticFunctionCalling: { disable: true } }))
					.resolves.toHaveLength(1);

			});

		});

	});

	describe("property order", () => {

		const unordered = { type: "object", properties: { name: { type: "string" }, credential: { type: "string" } } };
		const ordered = { ...unordered, propertyOrdering: ["name", "credential"] };

		/**
		 * Submits a request carrying a response schema, returning the schema submitted on the wire.
		 */
		async function order(responseJsonSchema: unknown) {

			const dispatch = transport();

			await submit(dispatch, { responseMimeType: "application/json", responseJsonSchema });

			return (await issued(dispatch)).map(({ body }) => body.generationConfig.responseJsonSchema);

		}

		it("states the declared order of the properties of an object", async () => {

			expect(await order({ ...unordered, required: ["credential"] }))
				.toEqual([{ ...ordered, required: ["credential"] }]);

		});

		it.each<{ readonly label: string, readonly wrap: (schema: unknown) => unknown }>([
			{
				label: "a property",
				wrap: schema => ({ type: "object", properties: { item: schema }, propertyOrdering: ["item"] })
			},
			{ label: "array items", wrap: schema => ({ type: "array", items: schema }) },
			{ label: "a tuple item", wrap: schema => ({ type: "array", prefixItems: [schema] }) },
			{ label: "an anyOf option", wrap: schema => ({ anyOf: [schema, { type: "null" }] }) },
			{ label: "a oneOf option", wrap: schema => ({ oneOf: [schema] }) },
			{ label: "a definition", wrap: schema => ({ $defs: { item: schema }, $ref: "#/$defs/item" }) },
			{ label: "additional properties", wrap: schema => ({ type: "object", additionalProperties: schema }) }
		])("states the declared order of an object nested as $label", async ({ wrap }) => {

			expect(await order(wrap(unordered))).toEqual([wrap(ordered)]);

		});

		it("keeps the order an object states, ordering the objects nested in it", async () => {

			const schema = (nested: unknown) => ({
				type: "object",
				properties: { nested, label: { type: "string" } },
				propertyOrdering: ["label", "nested"]
			});

			expect(await order(schema(unordered))).toEqual([schema(ordered)]);

		});

		it("tells properties named after schema keywords from the keywords themselves", async () => {

			const properties = { properties: { type: "string" }, items: { type: "string" }, anyOf: { type: "string" } };

			expect(await order({ type: "object", properties })).toEqual([{
				type: "object",
				properties,
				propertyOrdering: ["properties", "items", "anyOf"]
			}]);

		});

		it.each([
			{ label: "a scalar", schema: { type: "string" } },
			{ label: "an object without properties", schema: { type: "object" } },
			{ label: "an object with no properties", schema: { type: "object", properties: {} } },
			{ label: "a boolean schema", schema: true }
		])("leaves $label as it stands", async ({ schema }) => {

			expect(await order(schema)).toEqual([schema]);

		});

		it("leaves the schema of the caller unchanged", async () => {

			const schema = structuredClone(unordered);

			await order(schema);

			expect(schema).toEqual(unordered);

		});

		it("states the declared order on streamed requests", async () => {

			const dispatch = transport(events({ candidates: [{ content: { role: "model", parts: [prose] } }] }));

			await collect(await client(dispatch).models.generateContentStream({
				model: "gemini-3-flash",
				contents: "query",
				config: { ...cap, responseMimeType: "application/json", responseJsonSchema: unordered }
			}));

			expect((await issued(dispatch)).map(({ body }) => body.generationConfig.responseJsonSchema))
				.toEqual([ordered]);

		});

	});

	describe("usage log", () => {

		const sink = vi.fn<Sink>();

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
		});

		/**
		 * Lists the usage logged so far, one entry per request.
		 */
		function usages() {
			return sink.mock.calls.map(([{ properties }]) => properties).filter(properties => "input" in properties);
		}

		const spent = {
			total_input_tokens: 10,
			total_tool_use_tokens: 1,
			total_output_tokens: 2,
			total_thought_tokens: 3
		};

		it("logs the model, labels and token usage of a request, labels included on the Gemini Developer API", async () => {

			await client(transport(generation({
				usage: {
					promptTokenCount: 10,
					toolUsePromptTokenCount: 1,
					candidatesTokenCount: 2,
					thoughtsTokenCount: 3
				}
			})), { labels: { job: "load" } }).models.generateContent({
				model: "gemini-3-flash",
				contents: "query",
				config: cap
			});

			expect(usages()).toEqual([{
				model: "gemini-3-flash",
				labels: { job: "load" },
				input: 11,
				output: 5,
				reasoning: 3
			}]);

		});

		it("logs the labels merged with those of the request, as supplied", async () => {

			await client(transport(generation({ usage: { promptTokenCount: 1 } })), {
				...vertex,
				labels: { job: "load", trace: "/events/coimbra-university" }
			}).models.generateContent({
				model: "gemini-3-flash",
				contents: "query",
				config: { ...cap, labels: { job: "probe" } }
			});

			expect(usages()).toEqual([expect.objectContaining({
				labels: { job: "probe", trace: "/events/coimbra-university" }
			})]);

		});

		it("logs every function calling turn on its own", async () => {

			await submit(transport(
				generation({ parts: [call], usage: { promptTokenCount: 10, candidatesTokenCount: 1 } }),
				generation({ usage: { promptTokenCount: 20, candidatesTokenCount: 2 } })
			), looping);

			expect(usages()).toEqual([
				expect.objectContaining({ input: 10, output: 1 }),
				expect.objectContaining({ input: 20, output: 2 })
			]);

		});

		it.each(continuations)("logs every continuation request of a $label on its own", async ({
			hop, last, issue
		}) => {

			await issue(client(transport(hop(10, 1), last(20, 2))));

			expect(usages()).toEqual([
				expect.objectContaining({ input: 10, output: 1 }),
				expect.objectContaining({ input: 20, output: 2 })
			]);

		});

		it("logs a streamed generation once it completes", async () => {

			const chunks = await client(transport(events(
				{
					candidates: [{ content: { role: "model", parts: [{ text: "pro" }] } }],
					usageMetadata: { promptTokenCount: 10 }
				},
				{
					candidates: [{ content: { role: "model", parts: [{ text: "se" }] } }],
					usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2 }
				}
			))).models.generateContentStream({ model: "gemini-3-flash", contents: "query", config: cap });

			expect((await collect(chunks)).map(output)).toEqual(["pro", "se"]);

			expect(usages()).toEqual([{ model: "gemini-3-flash", labels: {}, input: 10, output: 2, reasoning: 0 }]);

		});

		it("logs an interaction completed at creation", async () => {

			await client(transport(interaction({ usage: spent })), { labels: { job: "load" } })
				.interactions.create({ model: "gemini-3-flash", input: "query", ...capped });

			expect(usages()).toEqual([{
				model: "gemini-3-flash",
				labels: { job: "load" },
				input: 11,
				output: 5,
				reasoning: 3
			}]);

		});

		it("logs an agent interaction under the agent it names", async () => {

			await client(transport(interaction({ usage: spent })))
				.interactions.create({ agent: "deep-research-preview-04-2026", input: "query" });

			expect(usages()).toEqual([expect.objectContaining({ model: "deep-research-preview-04-2026", input: 11 })]);

		});

		it("logs a streamed interaction once it completes", async () => {

			const stream = await client(transport(events(
				{ event_type: "interaction.created", interaction: { id: "interaction", status: "in_progress" } },
				{
					event_type: "interaction.completed",
					interaction: { id: "interaction", status: "completed", usage: spent }
				}
			))).interactions.create({ model: "gemini-3-flash", input: "query", ...capped, stream: true });

			await collect(stream);

			expect(usages()).toEqual([expect.objectContaining({ model: "gemini-3-flash", input: 11, output: 5 })]);

		});

		it("logs a background interaction once a poll first shows it completed, under its creation labels", async () => {

			const labels = vi.fn<() => Labels>()
				.mockReturnValueOnce({ job: "one" })
				.mockReturnValue({ job: "two" });

			const ai = client(transport(
				interaction({ status: "in_progress" }),
				interaction({ status: "in_progress" }),
				interaction({ usage: spent }),
				interaction({ usage: spent })
			), { labels });

			await ai.interactions.create({ model: "gemini-3-flash", input: "query", ...capped, background: true });

			expect(usages()).toEqual([]);

			await ai.interactions.get("interaction");
			await ai.interactions.get("interaction");
			await ai.interactions.get("interaction");

			expect(usages()).toEqual([{
				model: "gemini-3-flash",
				labels: { job: "one" },
				input: 11,
				output: 5,
				reasoning: 3
			}]);

		});

		it("never logs again an interaction completed at creation", async () => {

			const ai = client(transport(interaction({ usage: spent }), interaction({ usage: spent })));

			await ai.interactions.create({ model: "gemini-3-flash", input: "query", ...capped });
			await ai.interactions.get("interaction");

			expect(usages()).toHaveLength(1);

		});

		it("logs a completed interaction the client did not create under the client labels", async () => {

			await client(transport(interaction({ usage: spent })), { labels: { job: "load" } })
				.interactions.get("interaction");

			expect(usages()).toEqual([expect.objectContaining({ model: "gemini-3-flash", labels: { job: "load" } })]);

		});

		describe("live", () => {

			/**
			 * The callbacks the SDK hands a WebSocket factory, standing in for the internal type it does not export.
			 */
			type Callbacks = {

				readonly onopen: () => void
				readonly onmessage: (event: { readonly data: unknown }) => void
				readonly onclose: (event: { readonly code: number }) => void

			}

			const update = {
				event_type: "interaction.status_update",
				interaction_id: "interaction",
				status: "in_progress"
			};

			const completed = {
				event_type: "interaction.completed",
				interaction: { id: "interaction", status: "completed", usage: spent }
			};

			/**
			 * Connects to a live interaction over a WebSocket double, returning the connection along with the server end
			 * of the socket, which sends events one frame each, sends raw frames and closes the socket.
			 */
			async function connect(ai: GoogleGenAI) {

				const create = vi.fn((_url: string, _headers: Record<string, string>, callbacks: Callbacks) => ({
					connect: () => callbacks.onopen(),
					send: () => {},
					close: () => {}
				}));

				Object.assign(ai.interactions, { webSocketFactory: { create } });

				const connection = await ai.interactions.connect("interaction");
				const callbacks = create.mock.calls[0]?.[2];

				return {
					connection,
					send: (...events: readonly unknown[]) => events.forEach(event =>
						callbacks?.onmessage({ data: JSON.stringify(event) })
					),
					frame: (data: unknown) => callbacks?.onmessage({ data }),
					close: () => callbacks?.onclose({ code: 1000 })
				};

			}

			/**
			 * Creates a client whose interactions are created idle, as live ones are, then answer polls as completed.
			 */
			async function created(labels?: Lazy<Labels>) {

				const ai = client(transport(interaction({ status: "idle" }), interaction({ usage: spent })), {
					...(labels ? { labels } : {})
				});

				await ai.interactions.create({ model: "gemini-3-flash", input: "query", ...capped });

				return ai;

			}

			it("never logs a live interaction at creation", async () => {

				await created();

				expect(usages()).toEqual([]);

			});

			it("logs a live interaction once a poll first shows it completed, under its creation labels", async () => {

				await (await created({ job: "load" })).interactions.get("interaction");

				expect(usages()).toEqual([{
					model: "gemini-3-flash",
					labels: { job: "load" },
					input: 11,
					output: 5,
					reasoning: 3
				}]);

			});

			it("waits on a live interaction requiring action, while logging any other requiring it", async () => {

				const ai = client(transport(
					interaction({ status: "idle" }),
					interaction({ id: "background", status: "in_progress" }),
					interaction({ status: "requires_action", usage: spent }),
					interaction({ id: "background", status: "requires_action", usage: spent })
				));

				await ai.interactions.create({ model: "gemini-3-flash", input: "query", ...capped });
				await ai.interactions.create({ model: "gemini-3-flash", input: "query", ...capped, background: true });

				await ai.interactions.get("interaction");

				expect(usages()).toEqual([]);

				await ai.interactions.get("background");

				expect(usages()).toEqual([expect.objectContaining({ model: "gemini-3-flash", input: 11 })]);

			});

			it("logs a live interaction once it completes, under its creation labels", async () => {

				const labels = vi.fn<() => Labels>()
					.mockReturnValueOnce({ job: "one" })
					.mockReturnValue({ job: "two" });

				const ai = await created(labels);
				const { connection, send } = await connect(ai);

				send(completed);

				await collect(connection.receive());
				await ai.interactions.get("interaction");

				expect(usages()).toEqual([{
					model: "gemini-3-flash",
					labels: { job: "one" },
					input: 11,
					output: 5,
					reasoning: 3
				}]);

			});

			it.each([
				"interaction.cancelled",
				"interaction.canceled"
			])("logs a live interaction cancelled by %s with the usage the event states", async event_type => {

				const { send } = await connect(await created());

				send({ event_type, usage: spent });

				expect(usages()).toEqual([{ model: "gemini-3-flash", labels: {}, input: 11, output: 5, reasoning: 3 }]);

			});

			it("logs a live interaction the client did not create under the client labels", async () => {

				const { send } = await connect(client(transport(), { labels: { job: "load" } }));

				send({ ...completed, interaction: { ...completed.interaction, model: "gemini-3-flash" } });

				expect(usages()).toEqual([{
					model: "gemini-3-flash",
					labels: { job: "load" },
					input: 11,
					output: 5,
					reasoning: 3
				}]);

			});

			it("relays the events of a live interaction unchanged", async () => {

				const events = [
					update,
					{ event_type: "step.delta", index: 0, delta: { type: "text", text: "prose" } },
					completed
				];

				const { connection, send } = await connect(await created());

				send(...events);

				expect(await collect(connection.receive())).toEqual(events);

			});

			it.each([
				{
					label: "batched",
					data: JSON.stringify({ events: [update, completed] }),
					events: [update, completed]
				},
				{ label: "binary", data: new TextEncoder().encode(JSON.stringify(completed)), events: [completed] }
			])("relays and logs the events of $label frames", async ({ data, events }) => {

				const { connection, frame } = await connect(await created());

				frame(data);

				expect(await collect(connection.receive())).toEqual(events);
				expect(usages()).toEqual([expect.objectContaining({ model: "gemini-3-flash", input: 11 })]);

			});

			it("logs nothing for a connection closed or detached before completion", async () => {

				const ai = await created({ job: "load" });

				const closed = await connect(ai);

				closed.send(update);
				closed.close();

				const detached = await connect(ai);

				detached.connection.detach();

				expect(usages()).toEqual([]);

				const resumed = await connect(ai);

				resumed.send(completed);

				expect(usages()).toEqual([{
					model: "gemini-3-flash",
					labels: { job: "load" },
					input: 11,
					output: 5,
					reasoning: 3
				}]);

			});

		});

	});

	describe("labels", () => {

		/**
		 * Submits a content generation request through a new client, returning the labels submitted on the wire.
		 */
		async function label(options: GoogleGenAIOptions & { readonly labels?: Lazy<Labels> }, labels?: Labels) {

			const dispatch = transport();

			await client(dispatch, options).models.generateContent({
				model: "gemini-3-flash",
				contents: "query",
				config: { ...cap, ...(labels ? { labels } : {}) }
			});

			return (await issued(dispatch)).map(({ body }) => body.labels);

		}

		it("attaches fixed labels to requests on Vertex AI", async () => {

			expect(await label({ ...vertex, labels: { job: "load" } })).toEqual([{ job: "load" }]);

		});

		it("rewrites the client labels to the characters Vertex AI accepts", async () => {

			expect(await label({
				...vertex,
				labels: {
					"trace": "/events/coimbra-university",
					"Team": "Università Coimbra",
					"/2nd-job": "load",
					"/": "load",
					"run": "/2026-11-23/"
				}
			})).toEqual([{
				"trace": "events-coimbra-university",
				"team": "universita-coimbra",
				"nd-job": "load",
				"run": "2026-11-23"
			}]);

		});

		it("clips the client labels to 63 characters", async () => {

			expect(await label({ ...vertex, labels: { [`${"x".repeat(62)}/y`]: "y".repeat(100) } }))
				.toEqual([{ ["x".repeat(62)]: "y".repeat(63) }]);

		});

		it("keeps the first 64 client labels", async () => {

			const labels = Object.fromEntries(Array.from({ length: 70 }, (_, index) => [`k${index}`, "v"]));

			expect((await label({ ...vertex, labels })).map(labels => Object.keys(labels ?? {}))).toEqual([
				Array.from({ length: 64 }, (_, index) => `k${index}`)
			]);

		});

		it("rewrites the labels of the request within the Vertex AI limits", async () => {

			expect(await label(vertex, { Pipe: "/Events/Coimbra-University/", note: "n".repeat(100) })).toEqual([{
				pipe: "events-coimbra-university",
				note: "n".repeat(63)
			}]);

		});

		it("keeps the labels of the request ahead of the client ones within the 64 label limit", async () => {

			const labels = Object.fromEntries(Array.from({ length: 60 }, (_, index) => [`k${index}`, "v"]));
			const extra = Object.fromEntries(Array.from({ length: 10 }, (_, index) => [`r${index}`, "v"]));

			expect((await label({ ...vertex, labels }, extra)).map(labels => Object.keys(labels ?? {}))).toEqual([[
				...Array.from({ length: 10 }, (_, index) => `r${index}`),
				...Array.from({ length: 54 }, (_, index) => `k${index}`)
			]]);

		});

		it("lets the labels of the request win on shared keys", async () => {

			expect(await label({ ...vertex, labels: { job: "load", team: "data" } }, { job: "probe" }))
				.toEqual([{ job: "probe", team: "data" }]);

		});

		it("computes labels on each request", async () => {

			const dispatch = transport();

			const labels = vi.fn<() => Labels>()
				.mockReturnValueOnce({ job: "one" })
				.mockReturnValueOnce({ job: "two" });

			const ai = client(dispatch, { ...vertex, labels });

			await ai.models.generateContent({ model: "gemini-3-flash", contents: "query", config: cap });
			await ai.models.generateContent({ model: "gemini-3-flash", contents: "query", config: cap });

			expect((await issued(dispatch)).map(({ body }) => body.labels)).toEqual([{ job: "one" }, { job: "two" }]);

		});

		it("leaves client labels out of requests to the Gemini Developer API", async () => {

			expect(await label({ labels: { job: "load" } })).toEqual([undefined]);

		});

		it.each<{
			readonly label: string
			readonly answer: () => Response
			readonly issue: (ai: ReturnType<typeof client>) => Promise<unknown>
		}>([
			{
				label: "every function calling turn",
				answer: () => generation({ parts: [call] }),
				issue: ai => ai.models.generateContent({
					model: "gemini-3-flash", contents: "query", config: { ...cap, ...looping }
				})
			},
			{
				label: "streamed content generation",
				answer: () => events({ candidates: [{ content: { role: "model", parts: [prose] } }] }),
				issue: async ai => collect(await ai.models.generateContentStream({
					model: "gemini-3-flash",
					contents: "query",
					config: cap
				}))
			},
			{
				// the id is retired and no successor is served through generateImages, which the SDK still offers

				label: "image generation",
				answer: () => Response.json({ predictions: [] }),
				issue: ai => ai.models.generateImages({ model: "imagen-4.0-generate-001", prompt: "query" })
			},
			{
				label: "video generation",
				answer: () => Response.json({ name: "operations/test" }),
				issue: ai => ai.models.generateVideos({ model: "veo-3.1-generate-001", source: { prompt: "query" } })
			},
			{
				label: "model interaction creation",
				answer: () => interaction(),
				issue: ai => ai.interactions.create({ model: "gemini-3-flash", input: "query", ...capped })
			},
			{
				label: "agent interaction creation",
				answer: () => interaction(),
				issue: ai => ai.interactions.create({ agent: "deep-research-preview-04-2026", input: "query" })
			}
		])("attaches labels to $label on Vertex AI", async ({ answer, issue }) => {

			const dispatch = transport(answer());

			await issue(client(dispatch, { ...vertex, labels: { job: "load" } }));

			const requests = await issued(dispatch);

			expect(requests).not.toHaveLength(0);
			expect(requests.map(({ body }) => body?.labels)).toEqual(requests.map(() => ({ job: "load" })));

		});

		it("leaves embedding requests unlabelled", async () => {

			const dispatch = transport(Response.json({ predictions: [{ embeddings: { values: [1, 2] } }] }));

			await client(dispatch, { ...vertex, labels: { job: "load" } }).models.embedContent({
				model: "gemini-embedding-001",
				contents: "query"
			});

			expect((await issued(dispatch)).map(({ body }) => body.labels)).toEqual([undefined]);

		});

	});

});

describe("conformance", () => {

	const model = "gemini-3-flash";

	const cap = { maxOutputTokens: 256 };

	const call: Part = { functionCall: { name: "lookup", args: {} } };

	const tool: CallableTool = {
		tool: async () => ({ functionDeclarations: [{ name: "lookup" }] }),
		callTool: async () => [{ functionResponse: { name: "lookup", response: {} } }]
	};

	/**
	 * Creates a response payload carrying a single candidate made of the given parts.
	 */
	function candidate(...parts: readonly Part[]) {
		return { candidates: [{ content: { role: "model", parts } }] };
	}

	/**
	 * States a usage in the form of the usage metadata of a response.
	 */
	function metadata({ input, output, reasoning }: Usage) {
		return { promptTokenCount: input, candidatesTokenCount: output-reasoning, thoughtsTokenCount: reasoning };
	}

	/**
	 * Issues a content generation request through a client, draining the stream of a streamed one.
	 */
	async function issue(client: GoogleGenAI, params: GenerateContentParameters, stream: boolean): Promise<unknown> {

		if ( stream ) {

			for await (const _ of await client.models.generateContentStream(params)) { // ;(loop) drains the stream
			}

			return undefined;

		} else {

			return client.models.generateContent(params);

		}

	}

	/**
	 * Creates a server-sent event stream carrying the given payloads.
	 */
	function events(...payloads: readonly unknown[]) {
		return new Response(payloads.map(payload => `data: ${JSON.stringify(payload)}\r\n\r\n`).join(""), {
			headers: { "content-type": "text/event-stream" }
		});
	}


	testClient<GoogleGenAI, GenerateContentResponse>({

		model,

		client: ({ fetch, labels }) => createGoogleAI({
			apiKey: "test",
			...(labels ? { labels } : {}),
			httpOptions: { retryOptions: { attempts: 1 }, fetch }
		}),

		generate: (client, labels) => client.models.generateContent({
			model, contents: "query", config: { ...cap, ...(labels ? { labels: { ...labels } } : {}) }
		}),

		stream: client => client.models.generateContentStream({ model, contents: "query", config: cap }),

		uncapped: (client, stream) => issue(client, { model, contents: "query" }, stream),

		loop: (client, { limit, stream }) => issue(client, {
			model,
			contents: "query",
			config: {
				...cap,
				tools: [tool],
				...(limit === undefined ? {} : { automaticFunctionCalling: { maximumRemoteCalls: limit } })
			}
		}, stream),

		text: output,

		json,

		generation: usage => Response.json({ ...candidate({ text: "prose" }), usageMetadata: metadata(usage) }),

		chunks: usage => events(
			{ ...candidate({ text: "pro" }), usageMetadata: metadata(usage) },
			{ ...candidate({ text: "se" }), usageMetadata: metadata(usage) }
		),

		calling: stream => stream ? events(candidate(call)) : Response.json(candidate(call)),

		truncated: () => Response.json({
			candidates: [{
				content: { role: "model", parts: [{ text: `{ "label": "unfin` }] },
				finishReason: "MAX_TOKENS"
			}]
		}),

		malformed: () => Response.json({
			candidates: [{ content: { role: "model", parts: [{ text: `{ "label": ` }] }, finishReason: "STOP" }]
		}),

		limited: delay => Response.json({
			error: {
				code: 429,
				status: "RESOURCE_EXHAUSTED",
				details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: `${delay/1000}s` }]
			}
		}, { status: 429 }),

		unavailable: () => Response.json({ error: { code: 503, status: "UNAVAILABLE" } }, { status: 503 })

	});

});


////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////

describe("text", () => {

	it("joins the output text of the parts generated for the caller", async () => {

		expect(output(generated({
			parts: [
				{ text: " one " },
				{ text: "skipped", thought: true },
				{ functionCall: { name: "lookup", args: {} } },
				{ text: "two" }
			]
		}))).toBe("one \n\ntwo");

	});

	it("extracts the output text of a streamed chunk stating no finish reason yet", async () => {

		expect(output(Object.assign(new GenerateContentResponse(), {
			candidates: [{ content: { role: "model", parts: [{ text: "pro" }] } }]
		}))).toBe("pro");

	});

	// ;(cast) the literal types are consumed as completion error kinds

	it.each([
		[FinishReason.MAX_TOKENS, "budget"],
		[FinishReason.SAFETY, "filter"]
	] as const)("fails on a generation stopped for <%s> with partial text as incomplete of kind <%s>", async (finishReason, kind) => {

		expect(() => output(generated({ parts: [{ text: "partial" }], finishReason })))
			.toThrow(expect.objectContaining({ constructor: CompletionError, reason: finishReason, kind }));

	});

	describe("completion error kinds", () => {

		// ;(cast) the literal types are consumed as completion error kinds; the unknown reason stands for a finish reason
		// added by a later SDK release

		it.each([
			[FinishReason.MAX_TOKENS, "budget"],
			[FinishReason.SAFETY, "filter"],
			[FinishReason.RECITATION, "filter"],
			[FinishReason.BLOCKLIST, "filter"],
			[FinishReason.PROHIBITED_CONTENT, "filter"],
			[FinishReason.SPII, "filter"],
			[FinishReason.IMAGE_SAFETY, "filter"],
			[FinishReason.IMAGE_PROHIBITED_CONTENT, "filter"],
			[FinishReason.IMAGE_RECITATION, "filter"],
			[FinishReason.MODEL_ARMOR, "filter"],
			[FinishReason.LANGUAGE, "other"],
			[FinishReason.OTHER, "other"],
			[FinishReason.MALFORMED_FUNCTION_CALL, "other"],
			[FinishReason.FINISH_REASON_UNSPECIFIED, "other"],
			["FUTURE_REASON" as FinishReason, "other"]
		] as const)("classifies finish reason <%s> as <%s>", async (finishReason, kind) => {

			expect(() => output(generated({ finishReason })))
				.toThrow(expect.objectContaining({ constructor: CompletionError, reason: finishReason, kind }));

		});

		// ;(cast) the literal types are consumed as completion error kinds; the unknown reason stands for a block reason
		// added by a later SDK release

		it.each([
			[BlockedReason.SAFETY, "filter"],
			[BlockedReason.BLOCKLIST, "filter"],
			[BlockedReason.PROHIBITED_CONTENT, "filter"],
			[BlockedReason.IMAGE_SAFETY, "filter"],
			[BlockedReason.MODEL_ARMOR, "filter"],
			[BlockedReason.JAILBREAK, "filter"],
			[BlockedReason.OTHER, "other"],
			[BlockedReason.BLOCKED_REASON_UNSPECIFIED, "other"],
			["FUTURE_REASON" as BlockedReason, "other"]
		] as const)("classifies a prompt blocked for <%s> as <%s>", async (blockReason, kind) => {

			expect(() => output(Object.assign(new GenerateContentResponse(), { promptFeedback: { blockReason } })))
				.toThrow(expect.objectContaining({ constructor: CompletionError, reason: blockReason, kind }));

		});

	});

	it("fails on a finished generation carrying no output text", async () => {

		expect(() => output(generated({}))).toThrow("missing output text");

	});

	it("fails on a response carrying no candidate", async () => {

		expect(() => output(Object.assign(new GenerateContentResponse(), { candidates: [] })))
			.toThrow("missing output text");

	});

});

describe("json", () => {

	it("parses the output text as a JSON payload", async () => {

		expect(json(generated({ parts: [{ text: `{ "label": "x" }` }] }))).toEqual({ label: "x" });

	});

	it("fails on a generation withheld without output text as incomplete rather than malformed", async () => {

		expect(() => json(generated({ finishReason: FinishReason.RECITATION })))
			.toThrow(expect.objectContaining({ constructor: CompletionError, reason: "RECITATION", kind: "filter" }));

	});

	it("fails on a generation cut short by the output budget as incomplete rather than malformed", async () => {

		expect(() => json(generated({ parts: [{ text: `{ "label": "unfin` }], finishReason: FinishReason.MAX_TOKENS })))
			.toThrow(expect.objectContaining({ constructor: CompletionError, reason: "MAX_TOKENS", kind: "budget" }));

	});

	it("fails on output text that is not well-formed JSON", async () => {

		expect(() => json(generated({ parts: [{ text: `{ "label": ` }] }))).toThrow(/^malformed model response </);

	});

});

describe("embedding", () => {

	it("extracts the embedding of the first content", async () => {

		expect(embedding(Object.assign(new EmbedContentResponse(), {
			embeddings: [{ values: [1, 2] }, { values: [3, 4] }]
		}))).toEqual([1, 2]);

	});

	it("extracts an empty embedding from a response carrying none", async () => {

		expect(embedding(new EmbedContentResponse())).toEqual([]);

	});

});


////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////

describe("@google/genai", () => {

	it("re-exports the whole SDK surface", async () => {

		expect(connectors).toMatchObject(sdk);

	});

});

describe("@grafctory/llms", () => {

	it("re-exports the incomplete answer rejection", async () => {

		expect(connectors.CompletionError).toBe(CompletionError);

	});

});
