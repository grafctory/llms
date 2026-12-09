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
 * Model response tracking.
 *
 * Lets a model connector read what a provider states in its responses, such as token usage, while handing the caller
 * the response it would have received anyway. Streamed responses keep streaming as they arrive, and a stream that the
 * caller drops early still reports what it carried up to that point, so its cost is accounted for in the usage log.
 *
 * @module
 */

import { type Optional, safe } from "@grafctory/core";
import type { Labels, Usage } from "@grafctory/llms/labels";
import { charge } from "./usage.js";


/**
 * Fold of the payloads of a response.
 *
 * Accumulates what a connector needs from each payload of a response, such as the last token usage it states, and
 * acts on the result once the response is complete, or once the caller drops a stream before it ends.
 *
 * @typeParam S The type of the accumulated state
 */
export type Settlement<S> = {

	/**
	 * The state before any payload is folded in.
	 */
	readonly initial: S

	/**
	 * Folds a payload into the state.
	 *
	 * @param state The state accumulated so far
	 * @param payload The JSON payload of the response or of one of its events, or undefined if it is not well-formed
	 *
	 * @returns The state accumulated including `payload`
	 */
	readonly reduce: (state: S, payload: unknown) => S

	/**
	 * Acts on the accumulated state, once per response.
	 *
	 * @param state The state accumulated over the whole response, or over the part a cancelled stream carried
	 */
	readonly settle: (state: S) => void

}


////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////

/**
 * Creates the settlement logging the usage a model response states.
 *
 * Streamed responses state usage as accumulated so far, and other responses state it once, so the last usage stated
 * accounts for the whole request, or for the part of it a cancelled stream carried.
 *
 * @param model The model the request was submitted to
 * @param labels The labels the request was submitted with
 * @param read Reads the usage a payload states, returning undefined if it states none
 *
 * @returns A settlement logging with {@link charge} the last usage the response states, or logging nothing at all if
 *          the response states no usage, as responses to requests consuming no tokens may not
 */
export function charged(
	model: string,
	labels: Labels,
	read: (payload: unknown) => Optional<Usage>
): Settlement<Optional<Usage>> {

	return {

		initial: undefined,

		reduce: (usage, payload) => read(payload) ?? usage,

		settle: usage => {
			if ( usage !== undefined ) {
				charge(model, labels, usage);
			}
		}

	};

}

/**
 * Tracks the payloads of a model response.
 *
 * Meant for the custom `fetch` of a model connector. A JSON response is settled as soon as it arrives. A stream of
 * server-sent events is settled once it ends, or once the caller cancels it with the events received so far.
 *
 * @typeParam S The type of the accumulated state
 *
 * @param response The response to track
 * @param settlement The fold of the payloads of `response`
 * @param keep Whether the event carrying a payload is relayed to the caller; all events are relayed if omitted, and
 *             every payload is folded into the settlement either way, withheld events included
 *
 * @returns A response equivalent to `response`, relaying a stream event by event as it arrives; a failed response and
 *          one carrying neither JSON nor server-sent events are returned as they stand, with nothing settled
 */
export async function track<S>(
	response: Response,
	settlement: Settlement<S>,
	keep: (payload: unknown) => boolean = () => true
): Promise<Response> {

	const type = response.headers.get("content-type") ?? "";

	if ( !response.ok || response.body === null ) {

		return response;

	} else if ( type.includes("text/event-stream") ) {

		return new Response(response.body
			.pipeThrough(new TextDecoderStream())
			.pipeThrough(relay(settlement, keep))
			.pipeThrough(new TextEncoderStream()), {
			status: response.status,
			statusText: response.statusText,
			headers: response.headers
		});

	} else if ( type.includes("application/json") ) {

		const text = await response.clone().text();

		settlement.settle(settlement.reduce(settlement.initial, safe(() => JSON.parse(text))));

		return response;

	} else {

		return response;

	}

}


////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////

/**
 * Relays a server-sent event stream, folding the payloads of its events.
 *
 * @param settlement The fold of the event payloads, settled once the stream ends or is cancelled
 * @param keep Whether the event carrying a payload is relayed
 *
 * @returns A stream relaying each complete event kept by `keep` as soon as it arrives
 */
function relay<S>(
	{ initial, reduce, settle }: Settlement<S>,
	keep: (payload: unknown) => boolean
): TransformStream<string, string> {

	let pending = ""; // ;(let) an event split across chunks, carried over to the next one
	let state = initial; // ;(let) folded across chunks, settled once the stream ends

	// cancel is supported by the runtime but missing from the DOM typings of Transformer

	const transformer: Transformer<string, string> & { cancel: () => void } = {

		transform(text, controller) {

			const events = `${pending}${text}`.split(/\r?\n\r?\n/);

			pending = events.at(-1) ?? "";

			forward(events.slice(0, -1), controller);

		},

		flush(controller) {

			forward(pending.trim() ? [pending] : [], controller);

			settle(state);

		},

		cancel() {
			settle(state);
		}

	};

	return new TransformStream<string, string>(transformer);


	function forward(events: readonly string[], controller: TransformStreamDefaultController<string>) {

		const payloads = events.map(event => ({ event, payload: data(event) }));

		state = payloads.reduce((folded, { payload }) => reduce(folded, payload), state);

		const relayed = payloads
			.filter(({ payload }) => keep(payload))
			.map(({ event }) => `${event}\n\n`);

		if ( relayed.length > 0 ) {
			controller.enqueue(relayed.join(""));
		}

	}

}

/**
 * Extracts the payload of a server-sent event.
 *
 * @param event The event to inspect
 *
 * @returns The JSON value carried by the `data` fields of `event`, or undefined if they carry none
 */
function data(event: string): unknown {

	const text = event
		.split(/\r?\n/)
		.filter(line => line.startsWith("data:"))
		.map(line => line.slice("data:".length).trimStart())
		.join("\n");

	return safe(() => JSON.parse(text));

}
