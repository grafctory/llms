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

import type { Usage } from "@grafctory/llms/labels";
import { testClient } from "@grafctory/llms-suite";
import { describe } from "vitest";
import { createOpenAI, type OpenAI } from "./index.js";


const model = "gpt-test";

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
		id: "test", object: "chat.completion.chunk", created: 0, model, choices: [{ index: 0, delta, finish_reason }]
	};
}

/**
 * Creates a server-sent event stream carrying the given payloads, closed as the API closes it.
 */
function events(...payloads: readonly unknown[]) {
	const lines = [...payloads.map(payload => `data: ${JSON.stringify(payload)}\n\n`), "data: [DONE]\n\n"];

	return new Response(lines.join(""), { headers: { "content-type": "text/event-stream" } });
}


describe("conformance", () => testClient<OpenAI>({

	model,

	client: ({ fetch, labels }) => createOpenAI({ apiKey: "test", maxRetries: 0, fetch, ...(labels ? { labels } : {}) }),

	generate: (client, labels) => client.chat.completions.create({
		model, messages: [{ role: "user", content: "query" }], ...(labels ? { metadata: { ...labels } } : {})
	}),

	stream: client => client.chat.completions.create({
		model, messages: [{ role: "user", content: "query" }], stream: true
	}),

	loop: async (client, { limit, stream }) => {

		// ;(cast) literal roles and tool types select the runTools overloads of the SDK

		const body = {
			model,
			messages: [{ role: "user" as const, content: "query" }],
			tools: [{
				type: "function" as const,
				function: {
					name: "lookup", description: "", parameters: {}, function: async () => "result", parse: JSON.parse
				}
			}]
		};

		const runner = stream
			? client.chat.completions.runTools({ ...body, stream: true }, { maxChatCompletions: limit })
			: client.chat.completions.runTools({ ...body, stream: false }, { maxChatCompletions: limit });

		await runner.done();

	},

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
		chunk({ content: "pro" }),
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

	limited: delay => Response.json({ error: { code: "rate_limit_exceeded" } }, {
		status: 429, headers: { "retry-after-ms": `${delay}` }
	}),

	unavailable: () => Response.json({ error: { code: "server_error" } }, { status: 503 })

}));
