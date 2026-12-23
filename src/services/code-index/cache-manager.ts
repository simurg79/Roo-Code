import { codeIndexLog } from "./code-index-log"
import * as vscode from "vscode"
import { createHash } from "crypto"
import { ICacheManager } from "./interfaces/cache"
import debounce from "lodash.debounce"
import { safeWriteJson } from "../../utils/safeWriteJson"
import * as path from "path"
import { toIndexPath } from "../glob/discovery-options"

export class CacheManager implements ICacheManager {
	private readonly cachePath: vscode.Uri
	private fileHashes: Record<string, string> = {}
	private fileGenerations: Record<string, number> = {}
	private openFiles: Record<string, true> = {}
	private watermark?: number
	private saveTail: Promise<void> = Promise.resolve()
	private readonly debouncedSave
	public loadSucceeded = false
	public loadedAt = 0

	constructor(
		context: vscode.ExtensionContext,
		private readonly workspacePath: string,
	) {
		this.cachePath = vscode.Uri.joinPath(
			context.globalStorageUri,
			`roo-index-cache-${createHash("sha256").update(workspacePath).digest("hex")}.json`,
		)
		this.debouncedSave = debounce(() => {
			void this.saveNow().catch((error) => codeIndexLog.error("Failed to save cache:", error))
		}, 1500)
	}

	async initialize(): Promise<void> {
		this.fileHashes = {}
		this.fileGenerations = {}
		this.openFiles = {}
		this.watermark = undefined
		this.loadSucceeded = false
		try {
			const buffer = await vscode.workspace.fs.readFile(this.cachePath)
			const data = JSON.parse(buffer.toString())
			if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid indexing cache")
			if (data.version === 2) {
				if (!data.fileHashes || !data.openFiles) throw new Error("Invalid indexing cache records")
				for (const [filePath, hash] of Object.entries(data.fileHashes)) {
					if (typeof hash !== "string") throw new Error("Invalid indexing hash")
					this.fileHashes[this.key(filePath)] = hash
				}
				// Optional and ignored by older builds, so the format stays version 2.
				for (const [filePath, generation] of Object.entries(data.fileGenerations ?? {})) {
					const key = this.key(filePath)
					if (Number.isSafeInteger(generation) && Object.hasOwn(this.fileHashes, key)) {
						this.fileGenerations[key] = generation as number
					}
				}
				for (const [filePath, open] of Object.entries(data.openFiles)) {
					if (open !== true) throw new Error("Invalid open-file record")
					this.openFiles[this.key(filePath)] = true
					delete this.fileHashes[this.key(filePath)]
					delete this.fileGenerations[this.key(filePath)]
				}
				if (Number.isSafeInteger(data.generationWatermark) && data.generationWatermark >= 0) {
					this.watermark = data.generationWatermark
				}
			} else {
				for (const [filePath, hash] of Object.entries(data)) {
					if (typeof hash !== "string") throw new Error("Invalid legacy indexing cache")
					this.fileHashes[this.key(filePath)] = hash
				}
			}
			this.loadSucceeded = true
		} catch {
			this.fileHashes = {}
			this.fileGenerations = {}
			this.openFiles = {}
			this.watermark = undefined
		}
		this.loadedAt = Date.now()
	}

	get generationWatermark(): number | undefined {
		return this.watermark
	}

	async reserveGenerations(watermark: number): Promise<void> {
		this.watermark = watermark
		await this.saveNow()
	}

	async saveNow(): Promise<void> {
		this.debouncedSave.cancel?.()
		const data = {
			version: 2,
			fileHashes: { ...this.fileHashes },
			fileGenerations: { ...this.fileGenerations },
			openFiles: { ...this.openFiles },
			generationWatermark: this.watermark,
		}
		// Serialize snapshots: an older debounce must never overwrite a durable invalidation.
		const pending = this.saveTail.catch(() => {}).then(() => safeWriteJson(this.cachePath.fsPath, data))
		this.saveTail = pending
		await pending
	}

	async clearCacheFile(): Promise<void> {
		this.fileHashes = {}
		this.fileGenerations = {}
		this.openFiles = {}
		await this.saveNow()
	}

	private key(filePath: string): string {
		return toIndexPath(path.resolve(this.workspacePath, filePath), path.resolve(this.workspacePath))
	}

	async invalidateFile(filePath: string): Promise<void> {
		filePath = this.key(filePath)
		delete this.fileHashes[filePath]
		delete this.fileGenerations[filePath]
		this.openFiles[filePath] = true
		await this.saveNow()
	}

	completeFile(filePath: string, hash: string, generation?: number): void {
		filePath = this.key(filePath)
		this.fileHashes[filePath] = hash
		if (generation === undefined) delete this.fileGenerations[filePath]
		else this.fileGenerations[filePath] = generation
		delete this.openFiles[filePath]
		this.debouncedSave()
	}

	completeRemoval(filePath: string): void {
		filePath = this.key(filePath)
		delete this.fileHashes[filePath]
		delete this.fileGenerations[filePath]
		delete this.openFiles[filePath]
		this.debouncedSave()
	}

	// Recovery and reconciliation operate on physical paths, not persisted index keys.
	getOpenFiles(): Record<string, true> {
		return Object.fromEntries(
			Object.keys(this.openFiles).map((filePath) => [path.resolve(this.workspacePath, filePath), true as const]),
		)
	}

	getTrackedPaths(): string[] {
		return [...new Set([...Object.keys(this.fileHashes), ...Object.keys(this.openFiles)])].map((filePath) =>
			path.resolve(this.workspacePath, filePath),
		)
	}

	isTracked(filePath: string): boolean {
		const key = this.key(filePath)
		return Object.hasOwn(this.fileHashes, key) || Object.hasOwn(this.openFiles, key)
	}

	getHash(filePath: string): string | undefined {
		return this.fileHashes[this.key(filePath)]
	}

	getGeneration(filePath: string): number | undefined {
		return this.fileGenerations[this.key(filePath)]
	}

	isOpen(filePath: string): boolean {
		return Object.hasOwn(this.openFiles, this.key(filePath))
	}

	async flush(): Promise<void> {
		await this.saveNow()
	}

	getAllHashes(): Record<string, string> {
		return { ...this.fileHashes }
	}
}
