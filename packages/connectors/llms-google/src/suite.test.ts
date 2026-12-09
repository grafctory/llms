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
import { type CallableTool, createGoogleAI, type GoogleGenAI, type Part } from "./index.js";


const model = "gemini-3-flash";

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
 * Creates a server-sent event stream carrying the given payloads.
 */
function events(...payloads: readonly unknown[]) {
	return new Response(payloads.map(payload => `data: ${JSON.stringify(payload)}\r\n\r\n`).join(""), {
		headers: { "content-type": "text/event-stream" }
	});
}


describe("conformance", () => testClient<GoogleGenAI>({

	model,

	client: ({ fetch, labels }) => createGoogleAI({
		apiKey: "test",
		...(labels ? { labels } : {}),
		httpOptions: { retryOptions: { attempts: 1 }, fetch }
	}),

	generate: (client, labels) => client.models.generateContent({
		model, contents: "query", ...(labels ? { config: { labels: { ...labels } } } : {})
	}),

	stream: client => client.models.generateContentStream({ model, contents: "query" }),

	loop: async (client, { limit, stream }) => {

		const params = {
			model, contents: "query", config: { tools: [tool], automaticFunctionCalling: { maximumRemoteCalls: limit } }
		};

		if ( stream ) {

			for await (const _ of await client.models.generateContentStream(params)) { // ;(loop) drains the stream
			}

		} else {

			await client.models.generateContent(params);

		}

	},

	generation: usage => Response.json({ ...candidate({ text: "prose" }), usageMetadata: metadata(usage) }),

	chunks: usage => events(
		{ ...candidate({ text: "pro" }), usageMetadata: metadata(usage) },
		{ ...candidate({ text: "se" }), usageMetadata: metadata(usage) }
	),

	calling: stream => stream ? events(candidate(call)) : Response.json(candidate(call)),

	limited: delay => Response.json({
		error: {
			code: 429,
			status: "RESOURCE_EXHAUSTED",
			details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: `${delay/1000}s` }]
		}
	}, { status: 429 }),

	unavailable: () => Response.json({ error: { code: 503, status: "UNAVAILABLE" } }, { status: 503 })

}));
