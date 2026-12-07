import { codeIndexLog } from "./code-index-log"
import { Worker } from "node:worker_threads"
import * as path from "node:path"
import { CodeParser } from "./processors/parser"
import type { CodeBlock, ICodeParser } from "./interfaces"
import { abortError, ParserFatalError, isParserAbort } from "./parser-errors"
import { PARSE_TIMEOUT_MS } from "./constants"

export interface ParseRequest {
	id: number
	filePath: string
	content: string
	fileHash: string
}

export interface ParseReply {
	id: number
	blocks?: CodeBlock[]
	fallback?: boolean
	error?: { message: string; fatal: boolean }
	diagnostic?: { level: import("./code-index-log").CodeIndexLogLevel; message: string; fields?: unknown }
}

export interface ParseWorker {
	postMessage(request: ParseRequest): void
	on(event: "message", listener: (reply: ParseReply) => void): unknown
	on(event: "error", listener: (error: Error) => void): unknown
	on(event: "exit", listener: (code: number) => void): unknown
	terminate(): Promise<number>
}

interface PendingParse {
	request: ParseRequest
	resolve: (blocks: CodeBlock[]) => void
	reject: (error: Error) => void
	signal?: AbortSignal
	cancel: () => void
}

export class ParseWorkerClient implements ICodeParser {
	private worker?: ParseWorker
	private queue: PendingParse[] = []
	private active?: PendingParse
	private timer?: NodeJS.Timeout
	private nextId = 0
	private isStopped = false
	private resolveStopped!: () => void
	readonly stopped = new Promise<void>((resolve) => {
		this.resolveStopped = resolve
	})
	private stopStartedAt?: number
	private exitObserved = false
	private stopTimeoutLogged = false
	private readonly parser: CodeParser
	private idleFailure?: Pick<ParserFatalError, "category" | "message">

	constructor(
		private readonly workerFactory: () => ParseWorker = () => new Worker(path.join(__dirname, "parse-worker.js")),
		private readonly timeoutMs = PARSE_TIMEOUT_MS,
	) {
		this.parser = new CodeParser((filePath, content, fileHash, signal) =>
			this.enqueue(filePath, content, fileHash, signal),
		)
	}

	parseFile(
		filePath: string,
		options?: { content?: string; fileHash?: string; signal?: AbortSignal },
	): Promise<CodeBlock[]> {
		const stopError = this.getStopError(filePath, options?.signal)
		if (stopError) return Promise.reject(stopError)
		return this.parser.parseFile(filePath, options)
	}

	private getStopError(filePath: string, signal?: AbortSignal): Error | undefined {
		if (signal?.aborted) return abortError()
		if (this.idleFailure) {
			const { category, message } = this.idleFailure
			this.idleFailure = undefined
			return new ParserFatalError(category, filePath, message)
		}
		if (this.isStopped) return abortError()
		return undefined
	}

	private enqueue(filePath: string, content: string, fileHash: string, signal?: AbortSignal): Promise<CodeBlock[]> {
		const stopError = this.getStopError(filePath, signal)
		if (stopError) return Promise.reject(stopError)
		return new Promise((resolve, reject) => {
			const pending: PendingParse = {
				request: { id: ++this.nextId, filePath, content, fileHash },
				resolve,
				reject,
				signal,
				cancel: () => {
					// Defer so a synchronous session stop retains the worker and waits for its exit.
					if (this.active === pending)
						queueMicrotask(() => {
							if (!this.isStopped && this.active === pending) this.replaceWorker()
						})
					else {
						this.queue = this.queue.filter((entry) => entry !== pending)
						this.settle(pending, abortError())
					}
				},
			}
			signal?.addEventListener("abort", pending.cancel, { once: true })
			this.queue.push(pending)
			this.dispatch()
		})
	}

	private settle(pending: PendingParse, error?: Error, blocks: CodeBlock[] = []): void {
		pending.signal?.removeEventListener("abort", pending.cancel)
		if (error) pending.reject(error)
		else pending.resolve(blocks)
	}

	// Design Decision 5: request cancellation must not stop the client or its queue.
	private replaceWorker(): void {
		clearTimeout(this.timer)
		const cancelled = this.active!
		this.active = undefined
		const replaced = this.worker
		this.worker = undefined
		this.settle(cancelled, abortError())
		void replaced?.terminate().catch(() => undefined)
		this.dispatch()
	}

	private dispatch(): void {
		if (this.isStopped || this.active || this.queue.length === 0) return
		this.active = this.queue.shift()!
		try {
			if (!this.worker) {
				const worker = this.workerFactory()
				this.worker = worker
				worker.on("message", (reply) => {
					if (worker !== this.worker) return
					if (reply.diagnostic) {
						const { level, message, fields } = reply.diagnostic
						codeIndexLog[level](message, fields)
						return
					}
					if (this.isStopped || reply.id !== this.active?.request.id) return
					if (reply.error?.fatal || (reply.error && isParserAbort(reply.error.message))) {
						this.fail("parser-abort", reply.error?.message)
						return
					}
					clearTimeout(this.timer)
					const completed = this.active
					this.active = undefined
					const blocks = !reply.fallback
						? reply.blocks
						: this.parser.fallbackContent(
								completed.request.filePath,
								completed.request.content,
								completed.request.fileHash,
							)
					this.settle(completed, reply.error ? new Error(reply.error.message) : undefined, blocks)
					this.dispatch()
				})
				worker.on("error", (error) => {
					if (worker === this.worker) this.fail("parser-abort", error.message)
				})
				worker.on("exit", (code) => {
					if (worker !== this.worker) return
					this.exitObserved = true
					this.fail("parser-abort", `Parse worker exited (${code})`)
					codeIndexLog.info(
						`parse worker exited after ${Math.round(performance.now() - this.stopStartedAt!)} ms`,
					)
					this.worker = undefined
					this.resolveStopped()
				})
			}
			this.timer = setTimeout(() => this.fail("parse-timeout"), this.timeoutMs)
			this.worker.postMessage(this.active.request)
		} catch (error) {
			this.fail("parser-abort", String(error))
		}
	}

	private fail(category: ParserFatalError["category"], message?: string): void {
		if (this.isStopped) return
		const failed = this.active
		this.active = undefined
		if (failed) this.settle(failed, new ParserFatalError(category, failed.request.filePath, message))
		else this.idleFailure = { category, message: message ?? category }
		this.stop()
	}

	stop(): void {
		if (this.isStopped) return
		this.isStopped = true
		this.stopStartedAt = performance.now()
		clearTimeout(this.timer)
		if (this.active) this.settle(this.active, abortError())
		this.active = undefined
		for (const pending of this.queue) this.settle(pending, abortError())
		this.queue = []
		if (!this.worker) {
			this.exitObserved = true
			this.resolveStopped()
		} else if (!this.exitObserved) {
			// Termination acknowledgement alone is not evidence of physical exit.
			void this.worker.terminate().catch(() => undefined)
		}
	}

	logStopTimeout(): void {
		if (!this.isStopped || this.exitObserved || this.stopTimeoutLogged) return
		this.stopTimeoutLogged = true
		codeIndexLog.info("parse worker exit not observed within stop limit")
	}

	dispose(): void {
		this.stop()
	}
}
