import "./mock-code-index-log"
import { codeIndexLog } from "../code-index-log"
import { EventEmitter } from "node:events"
import { ParseWorkerClient, type ParseRequest } from "../parse-worker-client"
import { PARSE_TIMEOUT_MS } from "../constants"

class MockWorker extends EventEmitter {
	requests: ParseRequest[] = []
	terminate = vi.fn().mockResolvedValue(0)
	postMessage(request: ParseRequest): void {
		this.requests.push(request)
	}
}

const options = {
	content: "function example() { return 'a sufficiently long function body for indexing'; }",
	fileHash: "hash",
}

async function drain(): Promise<void> {
	for (let turn = 0; turn < 10; turn++) await Promise.resolve()
}

describe("ParseWorkerClient", () => {
	afterEach(() => vi.useRealTimers())

	it("settles stopped immediately when stopped before creating a worker", async () => {
		const factory = vi.fn()
		const client = new ParseWorkerClient(factory)
		expect(client.stop()).toBeUndefined()
		await client.stopped
		expect(factory).not.toHaveBeenCalled()
	})

	it.each(["resolved", "rejected", "pending"])(
		"waits for physical exit with a %s termination promise and logs the parent's timeout once",
		async (termination) => {
			vi.useFakeTimers()
			const log = vi.spyOn(codeIndexLog, "info").mockImplementation(() => {})
			try {
				const worker = new MockWorker()
				if (termination === "rejected") worker.terminate.mockRejectedValue(new Error("termination failed"))
				if (termination === "pending") worker.terminate.mockReturnValue(new Promise(() => {}))
				const client = new ParseWorkerClient(() => worker)
				let exited = false
				void client.stopped.then(() => {
					exited = true
				})
				const pending = client.parseFile("active.ts", options).catch((error) => error)
				await drain()
				expect(client.stop()).toBeUndefined()
				expect(await pending).toMatchObject({ name: "AbortError" })
				await vi.advanceTimersByTimeAsync(2000)
				expect(exited).toBe(false)
				client.logStopTimeout()
				client.logStopTimeout()
				expect(log).toHaveBeenCalledExactlyOnceWith("parse worker exit not observed within stop limit")
				worker.emit("exit", 1)
				await client.stopped
				expect(exited).toBe(true)
				expect(log).toHaveBeenLastCalledWith(expect.stringMatching(/^parse worker exited after \d+ ms$/))
				client.logStopTimeout()
				expect(log).toHaveBeenCalledTimes(2)
			} finally {
				log.mockRestore()
			}
		},
	)

	it("observes an unexpected physical exit even when terminate never settles", async () => {
		const worker = new MockWorker()
		worker.terminate.mockReturnValue(new Promise(() => {}))
		const client = new ParseWorkerClient(() => worker)
		const pending = client.parseFile("active.ts", options).catch((error) => error)
		await drain()
		worker.emit("exit", 1)
		expect(await pending).toMatchObject({ name: "ParserFatalError" })
		await client.stopped
		expect(worker.terminate).not.toHaveBeenCalled()
	})

	it("forwards diagnostics without completing or interrupting the active parse", async () => {
		const worker = new MockWorker()
		const client = new ParseWorkerClient(() => worker)
		const pending = client.parseFile("active.ts", options)
		await drain()
		worker.emit("message", {
			id: 0,
			diagnostic: {
				level: "warn",
				message: "parser warning",
				fields: { path: "active.ts" },
			},
		})
		expect(codeIndexLog.warn).toHaveBeenLastCalledWith("parser warning", { path: "active.ts" })
		expect(worker.terminate).not.toHaveBeenCalled()
		worker.emit("message", { id: worker.requests[0].id, blocks: [] })
		await expect(pending).resolves.toEqual([])
		client.stop()
	})

	it("dispatches FIFO and starts each deadline at dispatch, not enqueue", async () => {
		vi.useFakeTimers()
		const worker = new MockWorker()
		const client = new ParseWorkerClient(() => worker, 100)
		const first = client.parseFile("first.ts", options)
		const second = client.parseFile("second.ts", options)
		await drain()
		expect(worker.requests.map((request) => request.filePath)).toEqual(["first.ts"])
		await vi.advanceTimersByTimeAsync(90)
		worker.emit("message", { id: worker.requests[0].id, blocks: [] })
		await first
		await vi.advanceTimersByTimeAsync(90)
		expect(worker.terminate).not.toHaveBeenCalled()
		worker.emit("message", { id: worker.requests[1].id, blocks: [] })
		await second
		client.stop()
	})

	it.each(["Aborted()", "memory access out of bounds", "error", "exit", "hang"])(
		"contains %s and terminally rejects queued work",
		async (failure) => {
			vi.useFakeTimers()
			const worker = new MockWorker()
			const client = new ParseWorkerClient(() => worker, 100)
			const active = client.parseFile("bad.ts", options).catch((error) => error)
			const queued = client.parseFile("queued.ts", options).catch((error) => error)
			await drain()
			if (failure === "hang") await vi.advanceTimersByTimeAsync(100)
			else if (failure === "error") worker.emit("error", new Error("crash"))
			else if (failure === "exit") worker.emit("exit", 1)
			else worker.emit("message", { id: worker.requests[0].id, error: { message: failure, fatal: false } })
			expect(await active).toMatchObject({
				name: "ParserFatalError",
				filePath: "bad.ts",
				category: failure === "hang" ? "parse-timeout" : "parser-abort",
			})
			expect(await queued).toMatchObject({ name: "AbortError" })
			await expect(client.parseFile("later.md", options)).rejects.toMatchObject({ name: "AbortError" })
			expect(worker.requests).toHaveLength(1)
			expect(worker.terminate).toHaveBeenCalledTimes(failure === "exit" ? 0 : 1)
		},
	)

	it("removes a cancelled queue entry without stopping another caller", async () => {
		const worker = new MockWorker()
		const client = new ParseWorkerClient(() => worker)
		const controller = new AbortController()
		const first = client.parseFile("first.ts", options)
		const cancelled = client
			.parseFile("cancelled.ts", { ...options, signal: controller.signal })
			.catch((error) => error)
		const last = client.parseFile("last.ts", options)
		await drain()
		controller.abort()
		expect(await cancelled).toMatchObject({ name: "AbortError" })
		worker.emit("message", { id: worker.requests[0].id, blocks: [] })
		await first
		expect(worker.requests[1].filePath).toBe("last.ts")
		worker.emit("message", { id: worker.requests[1].id, blocks: [] })
		await last
		client.stop()
	})

	it("stop synchronously settles active and queued requests without waiting for termination", async () => {
		const worker = new MockWorker()
		worker.terminate.mockReturnValue(new Promise(() => {}))
		const client = new ParseWorkerClient(() => worker)
		const active = client.parseFile("active.ts", options).catch((error) => error)
		const queued = client.parseFile("queued.ts", options).catch((error) => error)
		await drain()
		client.stop()
		expect(await active).toMatchObject({ name: "AbortError" })
		expect(await queued).toMatchObject({ name: "AbortError" })
		client.stop()
		expect(worker.terminate).toHaveBeenCalledTimes(1)
	})

	it("same-turn stop after active cancellation waits for exit without replacing the worker", async () => {
		const worker = new MockWorker()
		const factory = vi.fn(() => worker)
		const client = new ParseWorkerClient(factory)
		const controller = new AbortController()
		const active = client.parseFile("active.ts", { ...options, signal: controller.signal }).catch((error) => error)
		const queued = client.parseFile("queued.ts", options).catch((error) => error)
		const stopped = vi.fn()
		const observedStop = client.stopped.then(stopped)
		await drain()
		controller.abort()
		client.stop()
		expect(await active).toMatchObject({ name: "AbortError" })
		expect(await queued).toMatchObject({ name: "AbortError" })
		await drain()
		expect(worker.terminate).toHaveBeenCalledOnce()
		expect(factory).toHaveBeenCalledOnce()
		expect(worker.requests).toHaveLength(1)
		expect(stopped).not.toHaveBeenCalled()
		worker.emit("exit", 1)
		await observedStop
		expect(stopped).toHaveBeenCalledOnce()
	})

	// Design Decision 5 / ADR-0010: cancelling the in-flight request replaces the worker, never stops the client.
	it("cancelling the active request rejects only it and continues the queue on a new worker", async () => {
		const workers: MockWorker[] = []
		const client = new ParseWorkerClient(() => {
			const worker = new MockWorker()
			worker.terminate.mockReturnValue(new Promise(() => {}))
			workers.push(worker)
			return worker
		})
		const controller = new AbortController()
		const first = client.parseFile("a.ts", { ...options, signal: controller.signal }).catch((error) => error)
		const second = client.parseFile("b.ts", options)
		await drain()
		controller.abort()
		expect(await first).toMatchObject({ name: "AbortError" })
		await drain()
		expect(workers).toHaveLength(2)
		expect(workers[0].terminate).toHaveBeenCalledTimes(1)
		expect(workers[1].requests.map((request) => request.filePath)).toEqual(["b.ts"])
		workers[0].emit("message", { id: workers[1].requests[0].id, error: { message: "Aborted()", fatal: true } })
		workers[0].emit("error", new Error("late"))
		workers[0].emit("exit", 1)
		workers[1].emit("message", { id: workers[1].requests[0].id, blocks: [] })
		await expect(second).resolves.toEqual([])
		const third = client.parseFile("c.ts", options)
		await drain()
		workers[1].emit("message", { id: workers[1].requests[1].id, blocks: [] })
		await expect(third).resolves.toEqual([])
		client.stop()
	})

	it("clears the cancelled request's deadline and times the next request from its own dispatch", async () => {
		vi.useFakeTimers()
		const workers: MockWorker[] = []
		const client = new ParseWorkerClient(() => {
			const worker = new MockWorker()
			workers.push(worker)
			return worker
		}, 100)
		const controller = new AbortController()
		const first = client.parseFile("a.ts", { ...options, signal: controller.signal }).catch((error) => error)
		await drain()
		await vi.advanceTimersByTimeAsync(90)
		controller.abort()
		expect(await first).toMatchObject({ name: "AbortError" })
		await vi.advanceTimersByTimeAsync(PARSE_TIMEOUT_MS + 1)
		const second = client.parseFile("b.ts", options)
		await drain()
		await vi.advanceTimersByTimeAsync(90)
		workers[1].emit("message", { id: workers[1].requests[0].id, blocks: [] })
		await expect(second).resolves.toEqual([])
		const hung = client.parseFile("c.ts", options).catch((error) => error)
		await drain()
		await vi.advanceTimersByTimeAsync(100)
		expect(await hung).toMatchObject({ name: "ParserFatalError", category: "parse-timeout" })
	})

	// Spec FR6 / design Decision 3: a worker crash is a parser failure, even when no request is in flight.
	it.each(["error", "exit"])("reports an idle worker %s as a parser failure on the next parse", async (failure) => {
		const worker = new MockWorker()
		const client = new ParseWorkerClient(() => worker)
		const first = client.parseFile("first.ts", options)
		await drain()
		worker.emit("message", { id: worker.requests[0].id, blocks: [] })
		await first
		if (failure === "error") worker.emit("error", new Error("crash"))
		else worker.emit("exit", 1)
		await expect(client.parseFile("next.ts", options)).rejects.toMatchObject({ name: "ParserFatalError" })
	})

	it("keeps independent workspaces isolated and a replacement usable", async () => {
		const failedWorker = new MockWorker()
		const otherWorker = new MockWorker()
		const failed = new ParseWorkerClient(() => failedWorker)
		const other = new ParseWorkerClient(() => otherWorker)
		const failure = failed.parseFile("bad.ts", options).catch((error) => error)
		const success = other.parseFile("good.ts", options)
		await drain()
		failedWorker.emit("exit", 1)
		await failure
		otherWorker.emit("message", { id: otherWorker.requests[0].id, blocks: [] })
		await expect(success).resolves.toEqual([])
		expect(otherWorker.terminate).not.toHaveBeenCalled()
		other.stop()
	})
})
