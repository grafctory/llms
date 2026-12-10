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
 * Connector conformance test suite.
 *
 * Verifies that a model connector holds every model it reaches to the guarantees shared by all connectors, so the
 * same test cases check them across all providers. Each case drives the client of the connector through a fake
 * transport answering with the wire responses the connector builds for it, so no model is ever reached.
 *
 * Connectors call {@link testClient} with a {@link ClientTestFixture} stating how to create their client, how to
 * issue requests through it and read back their results, and how their provider shapes the responses the cases need.
 *
 * @example
 *
 * ```typescript
 * import { testClient } from "@grafctory/llms-suite";
 * import { describe } from "vitest";
 *
 * describe("conformance", () => testClient({
 *   model: "model-test",
 *   client: ({ fetch, labels }) => createMyClient({ fetch, labels, maxRetries: 0 }),
 *   // …
 * }));
 * ```
 *
 * @module index
 */

import type { Lazy } from "@grafctory/core";
import { CompletionError, type Labels, type Usage } from "@grafctory/llms/usage";
import { configureSync, resetSync, type Sink } from "@grafctory/tape";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";


/**
 * Connector under test.
 *
 * States how the suite creates the client of a connector, issues requests through it, extracts their results, and
 * builds the wire responses of its provider. Every request names {@link model}, and every client issues its requests through the transport the
 * suite supplies, so the responses below are the only ones the client ever receives.
 *
 * @typeParam C The type of the client of the connector
 * @typeParam R The type of the response to a request issued through {@link generate}
 */
export type ClientTestFixture<C, R> = {

	/**
	 * The model every request names.
	 */
	readonly model: string

	/**
	 * Creates a client with the retries of its SDK disabled, so that each case controls every attempt.
	 *
	 * @param options The transport the client issues its requests through, and the labels of the client, if any
	 *
	 * @returns A new client of the connector
	 */
	readonly client: (options: { readonly fetch: typeof fetch, readonly labels?: Lazy<Labels> }) => C

	/**
	 * Issues a request stating an output cap through a client.
	 *
	 * @param client The client to issue the request through
	 * @param labels The labels the request states for itself, in the form its provider takes them
	 *
	 * @returns A promise settling with the response once it is complete
	 */
	readonly generate: (client: C, labels?: Labels) => Promise<R>

	/**
	 * Issues a streamed request stating an output cap through a client.
	 *
	 * @param client The client to issue the request through
	 *
	 * @returns The chunks of the response, as the SDK relays them
	 */
	readonly stream: (client: C) => Promise<AsyncIterable<unknown>>

	/**
	 * Issues a request stating no output cap through a client.
	 *
	 * @param client The client to issue the request through
	 * @param stream Whether the request is streamed
	 *
	 * @returns A promise settling once the response is complete, streamed responses included
	 */
	readonly uncapped: (client: C, stream: boolean) => Promise<unknown>

	/**
	 * Runs a function calling loop stating an output cap through a client, with a tool whose calls the SDK resolves.
	 *
	 * @param client The client to run the loop through
	 * @param options The turn limit of the loop, undefined to state none, and whether its requests are streamed
	 *
	 * @returns A promise settling once the loop is complete, streamed responses included
	 */
	readonly loop: (client: C, options: { readonly limit?: number, readonly stream: boolean }) => Promise<unknown>

	/**
	 * Extracts the output text of a response with the extractor of the connector.
	 *
	 * @param response The response to a request issued through {@link generate}
	 *
	 * @returns The output text of `response`
	 */
	readonly text: (response: R) => string

	/**
	 * Extracts the JSON payload of a response with the extractor of the connector.
	 *
	 * @param response The response to a request issued through {@link generate}
	 *
	 * @returns The JSON payload parsed from the output text of `response`
	 */
	readonly json: (response: R) => unknown

	/**
	 * Creates the response to a request, stating its usage.
	 */
	readonly generation: (usage: Usage) => Response

	/**
	 * Creates the response to a streamed request, made of more than one chunk, stating its usage.
	 */
	readonly chunks: (usage: Usage) => Response

	/**
	 * Creates the response to a function calling turn, requesting a call of the tool of {@link loop}.
	 *
	 * @param stream Whether the response is streamed
	 */
	readonly calling: (stream: boolean) => Response

	/**
	 * Creates the response to a request cut short by an exhausted output budget halfway through a JSON payload. The
	 * response states the finish reason the provider of the connector gives to a reply cut short this way.
	 */
	readonly truncated: () => Response

	/**
	 * Creates the response to a request the model finished normally, carrying output text that is not well-formed JSON.
	 */
	readonly malformed: () => Response

	/**
	 * Creates a rejection over the rate quota, advertising the delay the request is to be resumed after.
	 *
	 * @param delay The advertised delay, in ms
	 */
	readonly limited: (delay: number) => Response

	/**
	 * Creates a transient failure of the model, such as an overloaded one.
	 */
	readonly unavailable: () => Response

}


////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////

/**
 * Runs the conformance test suite against a connector.
 *
 * Registers the cases of each shared guarantee with Vitest, so call it within a `describe` block of a test module.
 *
 * @typeParam C The type of the client of the connector
 * @typeParam R The type of the response to a request issued through the client
 *
 * @param fixture The connector under test
 */
export function testClient<C, R>(fixture: ClientTestFixture<C, R>): void {

	const { model } = fixture;
	const usage: Usage = { input: 10, output: 5, reasoning: 3 };
	const modes: readonly { readonly mode: string, readonly stream: boolean }[] = [
		{ mode: "plain", stream: false },
		{ mode: "streamed", stream: true }
	];

	const sink = vi.fn<Sink>();

	/**
	 * Creates a transport answering the given responses in order, then repeating the last one.
	 */
	function transport(...responses: readonly (() => Response)[]) {

		const dispatch: Mock<typeof fetch> = vi.fn<typeof fetch>(async () => {

			const respond = responses[dispatch.mock.calls.length-1] ?? responses.at(-1);

			return respond ? respond() : Response.error();

		});

		return dispatch;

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
	});


	describe("spend bounds", () => {

		it.each(modes)("refuses a $mode request stating no output cap before reaching the model", async ({ stream }) => {

			const fetch = transport(() => fixture.generation(usage));

			await expect(fixture.uncapped(fixture.client({ fetch }), stream)).rejects.toThrow(model);

			expect(fetch).not.toHaveBeenCalled();

		});

		it.each(modes)("refuses a $mode loop stating no turn limit before reaching the model", async ({ stream }) => {

			const fetch = transport(() => fixture.generation(usage));

			await expect(fixture.loop(fixture.client({ fetch }), { stream })).rejects.toThrow(Error);

			expect(fetch).not.toHaveBeenCalled();

		});

		it.each(modes)("runs every turn of a $mode loop stating both bounds", async ({ stream }) => {

			const fetch = transport(
				() => fixture.calling(stream),
				() => stream ? fixture.chunks(usage) : fixture.generation(usage)
			);

			await fixture.loop(fixture.client({ fetch }), { limit: 2, stream });

			expect(fetch).toHaveBeenCalledTimes(2);

		});

	});

	describe("rate quotas", () => {

		it("resumes a request rejected over the rate quota after the advertised delay", async () => {

			const fetch = transport(() => fixture.limited(50), () => fixture.generation(usage));
			const start = performance.now();

			await fixture.generate(fixture.client({ fetch }));

			expect(fetch).toHaveBeenCalledTimes(2);
			expect(performance.now()-start).toBeGreaterThanOrEqual(45);

		});

	});

	describe("retries", () => {

		it("leaves other transient failures to the retry policy of the SDK", async () => {

			const fetch = transport(() => fixture.unavailable(), () => fixture.generation(usage));

			await expect(fixture.generate(fixture.client({ fetch }))).rejects.toThrow();

			expect(fetch).toHaveBeenCalledTimes(1);

		});

	});

	describe("usage logging", () => {

		it("logs a request with its model, labels and token usage", async () => {

			const fetch = transport(() => fixture.generation(usage));

			await fixture.generate(fixture.client({ fetch, labels: { job: "test" } }));

			expect(usages()).toEqual([{ model, labels: { job: "test" }, ...usage }]);

		});

		it("logs a streamed request once its stream ends", async () => {

			const fetch = transport(() => fixture.chunks(usage));

			const chunks = await fixture.stream(fixture.client({ fetch }));

			for await (const _ of chunks) { // ;(loop) drains the stream
			}

			expect(usages()).toEqual([{ model, labels: {}, ...usage }]);

		});

		it("logs a stream dropped before it ends with the usage it carried so far", async () => {

			const fetch = transport(() => fixture.chunks(usage));

			const chunks = await fixture.stream(fixture.client({ fetch }));

			for await (const _ of chunks) { // ;(loop) drops the stream after its first chunk
				break;
			}

			await vi.waitFor(() => expect(usages()).toEqual([{ model, labels: {}, ...usage }]));

		});

	});

	describe("labels", () => {

		it("merges client and request labels, request labels winning on shared keys", async () => {

			const fetch = transport(() => fixture.generation(usage));

			await fixture.generate(fixture.client({
				fetch,
				labels: { job: "client", team: "data" }
			}), { job: "request" });

			expect(usages()).toEqual([expect.objectContaining({ labels: { job: "request", team: "data" } })]);

		});

		it("computes the client labels anew for each request", async () => {

			const labels = vi.fn<() => Labels>()
				.mockReturnValueOnce({ job: "one" })
				.mockReturnValue({ job: "two" });

			const client = fixture.client({ fetch: transport(() => fixture.generation(usage)), labels });

			await fixture.generate(client);
			await fixture.generate(client);

			expect(usages().map(entry => entry["labels"])).toEqual([{ job: "one" }, { job: "two" }]);

		});

	});

	describe("function calling", () => {

		it.each(modes)("fails a $mode loop running out of turns with calls still pending", async ({ stream }) => {

			const fetch = transport(() => fixture.calling(stream));

			await expect(fixture.loop(fixture.client({ fetch }), { limit: 2, stream })).rejects.toThrow(/2/);

			expect(fetch).toHaveBeenCalledTimes(2);

		});

	});

	describe("complete results", () => {

		it("fails text on a response cut short by the output budget as incomplete of kind budget", async () => {

			const response = await fixture.generate(fixture.client({ fetch: transport(() => fixture.truncated()) }));

			expect(() => fixture.text(response)).toThrow(expect.objectContaining({
				constructor: CompletionError,
				reason: expect.stringMatching(/^\w+$/),
				kind: "budget"
			}));

		});

		it("fails json on a response cut short by the output budget as incomplete rather than malformed", async () => {

			const response = await fixture.generate(fixture.client({ fetch: transport(() => fixture.truncated()) }));

			expect(() => fixture.json(response)).toThrow(expect.objectContaining({
				constructor: CompletionError,
				reason: expect.stringMatching(/^\w+$/),
				kind: "budget"
			}));

		});

		it("fails json on a finished response carrying text that is not well-formed JSON as malformed", async () => {

			const response = await fixture.generate(fixture.client({ fetch: transport(() => fixture.malformed()) }));

			expect(() => fixture.json(response)).toThrow(/^malformed model response </);

		});

	});

}
