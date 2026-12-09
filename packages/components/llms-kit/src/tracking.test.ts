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

import { configureSync, resetSync, type Sink } from "@grafctory/tape";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { charged, type Settlement, track } from "./tracking.js";


describe("charged", () => {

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
	 * Reads the usage stated by a test payload as its `input` tokens.
	 */
	function read(payload: unknown) {
		return typeof payload === "object" && payload !== null && "input" in payload && typeof payload.input === "number"
			? { input: payload.input, output: 0, reasoning: 0 }
			: undefined;
	}

	/**
	 * Settles a response carrying the given payloads, listing the usage logged.
	 */
	function logged(...payloads: readonly unknown[]) {

		const { initial, reduce, settle } = charged("model", { job: "test" }, read);

		settle(payloads.reduce(reduce, initial));

		return sink.mock.calls.map(([{ properties }]) => properties);

	}

	it("logs the last usage the payloads state, under the model and labels", async () => {

		expect(logged({ input: 1 }, {}, { input: 2 }, {})).toEqual([
			{ model: "model", labels: { job: "test" }, input: 2, output: 0, reasoning: 0 }
		]);

	});

	it("logs nothing if no payload states usage", async () => {

		expect(logged({}, undefined)).toEqual([]);

	});

});


describe("track", () => {

	/**
	 * Creates a settlement collecting every payload it is handed, recording what it settles on.
	 */
	function collecting() {

		const settle = vi.fn<(payloads: readonly unknown[]) => void>();

		const settlement: Settlement<readonly unknown[]> = {
			initial: [],
			reduce: (payloads, payload) => [...payloads, payload],
			settle
		};

		return { settlement, settle };

	}

	/**
	 * Creates a server-sent event stream carrying the given payloads, events separated as stated.
	 */
	function events(payloads: readonly unknown[], separator = "\n\n") {
		return new Response(payloads.map(payload => `data: ${JSON.stringify(payload)}${separator}`).join(""), {
			headers: { "content-type": "text/event-stream" }
		});
	}

	describe("JSON responses", () => {

		it("settles on the payload, leaving the response readable", async () => {

			const { settlement, settle } = collecting();

			const response = await track(Response.json({ value: 1 }), settlement);

			expect(settle).toHaveBeenCalledWith([{ value: 1 }]);
			expect(await response.json()).toEqual({ value: 1 });

		});

		it("settles on no payload if the body is not well-formed JSON", async () => {

			const { settlement, settle } = collecting();

			await track(new Response("{", { headers: { "content-type": "application/json" } }), settlement);

			expect(settle).toHaveBeenCalledWith([undefined]);

		});

	});

	describe("event streams", () => {

		it.each(["\n\n", "\r\n\r\n"])("relays events separated by %j, settling once the stream ends", async separator => {

			const { settlement, settle } = collecting();

			const response = await track(events([{ value: 1 }, { value: 2 }], separator), settlement);

			expect(settle).not.toHaveBeenCalled();

			expect(await response.text()).toBe(`data: {"value":1}\n\ndata: {"value":2}\n\n`);
			expect(settle).toHaveBeenCalledWith([{ value: 1 }, { value: 2 }]);

		});

		it("relays an event split across chunks once it is complete", async () => {

			const { settlement, settle } = collecting();

			const body = new ReadableStream<Uint8Array>({
				start: controller => {
					controller.enqueue(new TextEncoder().encode(`data: {"val`));
					controller.enqueue(new TextEncoder().encode(`ue":1}\n\n`));
					controller.close();
				}
			});

			const response = await track(new Response(body, {
				headers: { "content-type": "text/event-stream" }
			}), settlement);

			expect(await response.text()).toBe(`data: {"value":1}\n\n`);
			expect(settle).toHaveBeenCalledWith([{ value: 1 }]);

		});

		it("relays a last event the stream ends without closing", async () => {

			const { settlement, settle } = collecting();

			const response = await track(new Response(`data: {"value":1}\n\ndata: {"value":2}`, {
				headers: { "content-type": "text/event-stream" }
			}), settlement);

			expect(await response.text()).toBe(`data: {"value":1}\n\ndata: {"value":2}\n\n`);
			expect(settle).toHaveBeenCalledWith([{ value: 1 }, { value: 2 }]);

		});

		it("relays events carrying no JSON payload, folding them as no payload", async () => {

			const { settlement, settle } = collecting();

			const response = await track(new Response(`data: {"value":1}\n\ndata: [DONE]\n\n`, {
				headers: { "content-type": "text/event-stream" }
			}), settlement);

			expect(await response.text()).toBe(`data: {"value":1}\n\ndata: [DONE]\n\n`);
			expect(settle).toHaveBeenCalledWith([{ value: 1 }, undefined]);

		});

		it("settles a stream cancelled early on the payloads it carried so far", async () => {

			const { settlement, settle } = collecting();

			const body = new ReadableStream<Uint8Array>({
				start: controller => controller.enqueue(new TextEncoder().encode(`data: {"value":1}\n\n`))
			});

			const response = await track(new Response(body, {
				headers: { "content-type": "text/event-stream" }
			}), settlement);

			const reader = response.body?.getReader();

			await reader?.read();
			await reader?.cancel();

			expect(settle).toHaveBeenCalledWith([{ value: 1 }]);

		});

		it("withholds the events whose payload is not to be kept, folding them all", async () => {

			const { settlement, settle } = collecting();

			const response = await track(events([{ value: 1 }, { value: 2 }]), settlement, payload =>
				!(typeof payload === "object" && payload !== null && "value" in payload && payload.value === 2)
			);

			expect(await response.text()).toBe(`data: {"value":1}\n\n`);
			expect(settle).toHaveBeenCalledWith([{ value: 1 }, { value: 2 }]);

		});

		it("preserves the status and headers of the response", async () => {

			const response = await track(events([]), collecting().settlement);

			expect(response.status).toBe(200);
			expect(response.headers.get("content-type")).toBe("text/event-stream");

		});

	});

	describe("other responses", () => {

		it.each([
			{ label: "a failed response", response: () => Response.json({ error: {} }, { status: 500 }) },
			{ label: "a response with no body", response: () => new Response(null, { status: 204 }) },
			{ label: "a plain text response", response: () => new Response("text") }
		])("returns $label as it stands, settling nothing", async ({ response }) => {

			const { settlement, settle } = collecting();

			const original = response();

			expect(await track(original, settlement)).toBe(original);
			expect(settle).not.toHaveBeenCalled();

		});

	});

});
