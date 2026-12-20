import * as vscode from "vscode"
import type { Anthropic } from "@anthropic-ai/sdk"

import { VsCodeLmHandler, VsCodeLmTimeoutError, type VsCodeLmTimeoutPhase } from "../vscode-lm"
import { checkContextWindowExceededError } from "../../../core/context/context-management/context-error-handling"
import type { ApiStreamChunk } from "../../transform/stream"

const configuration = vi.hoisted(() => ({ timeoutSeconds: 10 as unknown }))

vi.mock("vscode", () => {
	class LanguageModelTextPart {
		constructor(public value: string) {}
	}
	class LanguageModelToolCallPart {
		constructor(
			public callId: string,
			public name: string,
			public input: object,
		) {}
	}
	class LanguageModelChatMessage {
		constructor(
			public role: string,
			public content: unknown,
		) {}
		static Assistant(content: unknown) {
			return new LanguageModelChatMessage("assistant", content)
		}
		static User(content: unknown) {
			return new LanguageModelChatMessage("user", content)
		}
	}
	class CancellationError extends Error {
		constructor() {
			super("Canceled")
			this.name = "CancellationError"
		}
	}
	class CancellationTokenSource {
		private listeners: Array<() => void> = []
		token = {
			isCancellationRequested: false,
			onCancellationRequested: (listener: () => void) => {
				this.listeners.push(listener)
				return { dispose: () => (this.listeners = this.listeners.filter((entry) => entry !== listener)) }
			},
		}
		cancel = vi.fn(() => {
			if (this.token.isCancellationRequested) return
			this.token.isCancellationRequested = true
			for (const listener of [...this.listeners]) listener()
		})
		dispose = vi.fn()
	}
	return {
		LanguageModelTextPart,
		LanguageModelToolCallPart,
		LanguageModelChatMessage,
		LanguageModelToolResultPart: class {},
		LanguageModelDataPart: undefined,
		CancellationError,
		CancellationTokenSource,
		workspace: {
			onDidChangeConfiguration: () => ({ dispose() {} }),
			getConfiguration: () => ({ get: () => configuration.timeoutSeconds }),
		},
		lm: { selectChatModels: vi.fn(async () => []) },
	}
})

const never = <T>() => new Promise<T>(() => {})

type CountTokens = (input: unknown, token: vscode.CancellationToken) => Thenable<number>
type SendRequest = (
	messages: unknown,
	options: unknown,
	token: vscode.CancellationToken,
) => Thenable<{ stream: AsyncIterable<unknown> }>

function makeClient(overrides: { countTokens?: CountTokens; sendRequest?: SendRequest } = {}) {
	return {
		id: "test",
		name: "test",
		vendor: "test",
		family: "test",
		version: "1",
		maxInputTokens: 1_000_000,
		countTokens: vi.fn(overrides.countTokens ?? (async () => 1)),
		sendRequest: vi.fn(overrides.sendRequest ?? (async () => ({ stream: streamOf(["hello"]) }))),
	}
}

async function* streamOf(parts: string[]) {
	for (const part of parts) yield new vscode.LanguageModelTextPart(part)
}

function stallingStream(first: unknown[], onReturn = vi.fn()) {
	let index = 0
	return {
		onReturn,
		stream: {
			[Symbol.asyncIterator]: () => ({
				next: () =>
					index < first.length
						? Promise.resolve({ done: false, value: first[index++] })
						: never<IteratorResult<unknown>>(),
				return: () => {
					onReturn()
					return Promise.resolve({ done: true, value: undefined })
				},
			}),
		},
	}
}

const userMessages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "hi" }]

function makeHandler(client: ReturnType<typeof makeClient>) {
	vi.mocked(vscode.lm.selectChatModels).mockResolvedValue([client as unknown as vscode.LanguageModelChat])
	const handler = new VsCodeLmHandler({})
	handler["client"] = client as unknown as vscode.LanguageModelChat
	return handler
}

function run(handler: VsCodeLmHandler, metadata?: Parameters<VsCodeLmHandler["createMessage"]>[2]) {
	const chunks: ApiStreamChunk[] = []
	const outcome = (async () => {
		for await (const chunk of handler.createMessage("system", userMessages, metadata)) chunks.push(chunk)
	})().then(
		() => undefined,
		(error: unknown) => error,
	)
	return { chunks, outcome }
}

function expectTimeout(error: unknown, phase: VsCodeLmTimeoutPhase, seconds = 10) {
	expect(error).toBeInstanceOf(VsCodeLmTimeoutError)
	expect((error as VsCodeLmTimeoutError).phase).toBe(phase)
	expect((error as Error).message).toBe(
		`Roo Code <Language Model API>: Request timed out during the ${phase} phase after ${seconds} seconds. ` +
			'Increase "API Request Timeout" in settings or set it to 0 to disable.',
	)
	expect(checkContextWindowExceededError(error)).toBe(false)
	expect(error).not.toHaveProperty("status")
}

function sourceSpy(handler: VsCodeLmHandler) {
	let captured: vscode.CancellationTokenSource | undefined
	const original = handler["ensureCleanState"].bind(handler)
	vi.spyOn(handler as any, "ensureCleanState").mockImplementation(() => {
		captured ??= handler["currentRequestCancellation"] ?? undefined
		original()
	})
	return () => captured
}

describe("VS Code LM request timeout", () => {
	const handlers: VsCodeLmHandler[] = []
	const track = (handler: VsCodeLmHandler) => (handlers.push(handler), handler)

	beforeEach(() => {
		vi.useFakeTimers()
		configuration.timeoutSeconds = 10
		vi.spyOn(console, "debug").mockImplementation(() => {})
		vi.spyOn(console, "warn").mockImplementation(() => {})
		vi.spyOn(console, "error").mockImplementation(() => {})
	})
	afterEach(() => {
		for (const handler of handlers.splice(0)) handler.dispose()
		vi.useRealTimers()
		vi.restoreAllMocks()
	})

	it("falls back to the length estimate when a pre-send count stalls, then sends the request", async () => {
		const client = makeClient({
			countTokens: (input) => (input === "hello" ? Promise.resolve(1) : never()),
		})
		const handler = track(makeHandler(client))
		const { chunks, outcome } = run(handler)
		await vi.advanceTimersByTimeAsync(4_999)
		expect(client.sendRequest).not.toHaveBeenCalled()
		await vi.advanceTimersByTimeAsync(1)
		expect(await outcome).toBeUndefined()
		expect(client.sendRequest).toHaveBeenCalled()
		expect(client.countTokens.mock.calls[0][1].isCancellationRequested).toBe(true)
		expect(chunks.at(-1)).toMatchObject({ type: "usage", inputTokens: expect.any(Number) })
		expect(handler["currentRequestCancellation"]).not.toBeNull()
	})

	it("refuses to send when a strict (image-capable) pre-send count stalls past the count limit", async () => {
		const client = makeClient({ countTokens: () => never() })
		const handler = track(makeHandler(client))
		const model = handler.getModel()
		vi.spyOn(handler, "getModel").mockReturnValue({ ...model, info: { ...model.info, supportsImages: true } })
		const { outcome } = run(handler)
		await vi.advanceTimersByTimeAsync(5_000)
		const error = await outcome
		expect(error).not.toBeInstanceOf(VsCodeLmTimeoutError)
		expect((error as Error).message).toBe(
			"Roo Code <Language Model API>: Could not measure request size. The request was not sent.",
		)
		expect(client.sendRequest).not.toHaveBeenCalled()
	})

	it("fails a never-resolving sendRequest with the send phase, sharing the budget with a slow count", async () => {
		const client = makeClient({
			countTokens: () => new Promise((resolve) => setTimeout(() => resolve(1), 6_000)),
			sendRequest: () => never(),
		})
		const handler = track(makeHandler(client))
		const { outcome } = run(handler)
		await vi.advanceTimersByTimeAsync(9_999)
		expect(client.sendRequest).toHaveBeenCalled()
		await vi.advanceTimersByTimeAsync(1)
		expectTimeout(await outcome, "send")
		expect(client.sendRequest.mock.calls[0][2].isCancellationRequested).toBe(true)
	})

	it("treats a stream whose first chunk never arrives as the send phase", async () => {
		const stalled = stallingStream([])
		const client = makeClient({ sendRequest: async () => stalled })
		const handler = track(makeHandler(client))
		const { outcome } = run(handler)
		await vi.advanceTimersByTimeAsync(10_000)
		expectTimeout(await outcome, "send")
		expect(stalled.onReturn).toHaveBeenCalled()
	})

	it("fails a stalled stream with stream idle and drops a partial leaked tool call", async () => {
		const stalled = stallingStream([
			new vscode.LanguageModelTextPart("Working.\n"),
			new vscode.LanguageModelTextPart('<function_calls>\n<invoke name="tool">\n'),
		])
		const client = makeClient({ sendRequest: async () => stalled })
		const handler = track(makeHandler(client))
		const { chunks, outcome } = run(handler, {
			taskId: "t",
			tools: [{ type: "function", function: { name: "tool", parameters: { type: "object", properties: {} } } }],
		})
		await vi.advanceTimersByTimeAsync(9_999)
		expect(chunks).toEqual([{ type: "text", text: "Working.\n" }])
		await vi.advanceTimersByTimeAsync(1)
		expectTimeout(await outcome, "stream idle")
		expect(chunks.some((chunk) => chunk.type === "tool_call")).toBe(false)
		expect(stalled.onReturn).toHaveBeenCalled()
	})

	it("completes a long response whose gaps stay below the idle timeout", async () => {
		async function* slowStream() {
			for (const part of ["a", "b", "c", "d"]) {
				await new Promise((resolve) => setTimeout(resolve, 6_000))
				yield new vscode.LanguageModelTextPart(part)
			}
		}
		const client = makeClient({
			countTokens: async (input) => (input === "abcd" ? 7 : 1),
			sendRequest: async () => ({ stream: slowStream() }),
		})
		const handler = track(makeHandler(client))
		const { chunks, outcome } = run(handler)
		await vi.advanceTimersByTimeAsync(30_000)
		expect(await outcome).toBeUndefined()
		expect(chunks.filter((chunk) => chunk.type === "text").map((chunk) => (chunk as any).text)).toEqual([
			"a",
			"b",
			"c",
			"d",
		])
		expect(chunks.at(-1)).toMatchObject({ type: "usage", outputTokens: 7 })
	})

	it("reports a length estimate when the output count stalls", async () => {
		const client = makeClient({
			countTokens: (input) => (input === "hello" ? never() : Promise.resolve(1)),
		})
		const handler = track(makeHandler(client))
		const { chunks, outcome } = run(handler)
		await vi.advanceTimersByTimeAsync(5_000)
		expect(await outcome).toBeUndefined()
		expect(chunks.at(-1)).toMatchObject({ type: "usage", outputTokens: 2 })
	})

	it("reports the timeout, not user cancellation, when the provider rejects on our own cancel", async () => {
		const client = makeClient({
			sendRequest: (_messages, _options, token) =>
				new Promise((_resolve, reject) =>
					token.onCancellationRequested(() => reject(new vscode.CancellationError())),
				),
		})
		const handler = track(makeHandler(client))
		const { outcome } = run(handler)
		await vi.advanceTimersByTimeAsync(10_000)
		expectTimeout(await outcome, "send")
	})

	it.each([
		["input count", { countTokens: () => never<number>() }],
		["send", { sendRequest: () => never<{ stream: AsyncIterable<unknown> }>() }],
		["stream idle", { sendRequest: async () => stallingStream([new vscode.LanguageModelTextPart("x")]) }],
		[
			"output count",
			{ countTokens: (input: unknown) => (input === "hello" ? never<number>() : Promise.resolve(1)) },
		],
	])("reports user cancellation at once when disposed during %s", async (_phase, overrides) => {
		const client = makeClient(overrides as Parameters<typeof makeClient>[0])
		const handler = makeHandler(client)
		const { outcome } = run(handler)
		await vi.advanceTimersByTimeAsync(1_000)
		handler.dispose()
		await vi.advanceTimersByTimeAsync(0)
		const error = await outcome
		expect(error).not.toBeInstanceOf(VsCodeLmTimeoutError)
		expect((error as Error).message).toBe("Roo Code <Language Model API>: Request cancelled by user")
	})

	it("reports user cancellation for a strict count cancelled by reconfiguration", async () => {
		const client = makeClient({ countTokens: () => never() })
		const handler = track(makeHandler(client))
		const model = handler.getModel()
		vi.spyOn(handler, "getModel").mockReturnValue({ ...model, info: { ...model.info, supportsImages: true } })
		const { outcome } = run(handler)
		await vi.advanceTimersByTimeAsync(1_000)
		handler["ensureCleanState"]()
		await vi.advanceTimersByTimeAsync(0)
		expect(((await outcome) as Error).message).toBe("Roo Code <Language Model API>: Request cancelled by user")
	})

	it.each([0, -5])("creates no timer when the timeout is %s, but cancellation still ends the wait", async (value) => {
		configuration.timeoutSeconds = value
		const client = makeClient({ sendRequest: () => never() })
		const handler = makeHandler(client)
		const { outcome } = run(handler)
		await vi.advanceTimersByTimeAsync(0)
		expect(client.sendRequest).toHaveBeenCalled()
		expect(vi.getTimerCount()).toBe(0)
		await vi.advanceTimersByTimeAsync(10_000_000)
		handler.dispose()
		await vi.advanceTimersByTimeAsync(0)
		expect(((await outcome) as Error).message).toBe("Roo Code <Language Model API>: Request cancelled by user")
	})

	it("uses 600 seconds for a non-numeric setting", async () => {
		configuration.timeoutSeconds = "abc"
		const client = makeClient({ sendRequest: () => never() })
		const handler = track(makeHandler(client))
		const { outcome } = run(handler)
		await vi.advanceTimersByTimeAsync(599_999)
		await vi.advanceTimersByTimeAsync(1)
		expectTimeout(await outcome, "send", 600)
	})

	it("returns the standalone length estimate within the count limit without cancelling a live request", async () => {
		const liveRequest = new vscode.CancellationTokenSource()
		const client = makeClient({ countTokens: () => never() })
		const handler = track(makeHandler(client))
		handler["currentRequestCancellation"] = liveRequest
		let settled = false
		const counted = handler
			.countTokens([
				{ type: "text", text: "count me" },
				{ type: "tool_result", tool_use_id: "1", content: "x".repeat(30) },
			] as Anthropic.Messages.ContentBlockParam[])
			.then((value) => {
				settled = true
				return value
			})
		await vi.advanceTimersByTimeAsync(4_999)
		expect(client.countTokens).toHaveBeenCalledTimes(1)
		expect(settled).toBe(false)
		await vi.advanceTimersByTimeAsync(1)
		// 38 characters of text and tool result at 3 chars per token.
		expect(await counted).toBe(13)
		expect(settled).toBe(true)
		expect(client.countTokens.mock.calls[0][1].isCancellationRequested).toBe(true)
		expect(liveRequest.cancel).not.toHaveBeenCalled()
	})

	it.each([
		["send", () => never<{ stream: AsyncIterable<unknown> }>()],
		["stream idle", async () => stallingStream([new vscode.LanguageModelTextPart("x")])],
	] as const)("bounds completePrompt in the %s phase", async (phase, sendRequest) => {
		const client = makeClient({ sendRequest })
		const handler = track(makeHandler(client))
		const result = handler.completePrompt("p").then(
			() => undefined,
			(error: unknown) => error,
		)
		await vi.advanceTimersByTimeAsync(10_000)
		expect(((await result) as Error).message).toBe(
			`VSCode LM completion error: Roo Code <Language Model API>: Request timed out during the ${phase} phase ` +
				'after 10 seconds. Increase "API Request Timeout" in settings or set it to 0 to disable.',
		)
	})

	it("keeps a completed request's timers from affecting a later request", async () => {
		const client = makeClient()
		const handler = track(makeHandler(client))
		const first = run(handler)
		await vi.advanceTimersByTimeAsync(0)
		expect(await first.outcome).toBeUndefined()
		expect(first.chunks).toEqual([
			{ type: "text", text: "hello" },
			{ type: "usage", inputTokens: expect.any(Number), outputTokens: expect.any(Number) },
		])
		expect(vi.getTimerCount()).toBe(0)

		client.sendRequest.mockImplementation(async () => ({
			stream: (async function* () {
				await new Promise((resolve) => setTimeout(resolve, 8_000))
				yield new vscode.LanguageModelTextPart("second")
			})(),
		}))
		const second = run(handler)
		await vi.advanceTimersByTimeAsync(8_000)
		expect(await second.outcome).toBeUndefined()
		expect(second.chunks[0]).toEqual({ type: "text", text: "second" })
	})
})
