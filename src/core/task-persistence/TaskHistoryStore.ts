import * as fs from "fs/promises"
import * as fsSync from "fs"
import * as path from "path"
import deepEqual from "fast-deep-equal"

import type { HistoryItem } from "@roo-code/types"

import { GlobalFileNames } from "../../shared/globalFileNames"
import { LOCK_STALE_MS, safeWriteJson } from "../../utils/safeWriteJson"
import { getStorageBasePath } from "../../utils/storage"
import { debugTiming } from "../../utils/debugTiming"

/**
 * Build a `safeWriteJson` merge callback that applies only `delta` to the
 * current disk record, preserving fields written by another process.
 */
function mergeWithDisk(delta: Partial<HistoryItem>): (existing: unknown, incoming: unknown) => unknown {
	return (existing, incoming) => {
		if (!existing || typeof existing !== "object" || !("id" in existing)) {
			return incoming
		}
		const disk = existing as HistoryItem
		const merged = { ...disk, ...delta }
		// Union so a concurrent child addition from another window is not lost.
		if (delta.childIds && disk.childIds) {
			merged.childIds = [...new Set([...disk.childIds, ...delta.childIds])]
		}
		return merged
	}
}

/**
 * Fields of `incoming` that differ from `cached`, plus `id`. An explicit
 * `undefined` for a defined cached field is kept so the merge clears it.
 */
function computeDelta(
	id: string,
	cached: HistoryItem | undefined,
	incoming: Partial<HistoryItem>,
): Partial<HistoryItem> {
	if (!cached) {
		return { ...incoming, id }
	}
	const changed = Object.entries(incoming).filter(
		([key, value]) => !deepEqual(value, (cached as Record<string, unknown>)[key]),
	)
	return { ...(Object.fromEntries(changed) as Partial<HistoryItem>), id }
}

/**
 * TaskHistoryStore encapsulates all task history persistence logic.
 *
 * Each task's HistoryItem is stored as an individual JSON file in its
 * existing task directory (`globalStorage/tasks/<taskId>/history_item.json`).
 * There is no shared index file; the cache is built by scanning task directories.
 *
 * Cross-process safety comes from `safeWriteJson`'s `proper-lockfile` with a
 * `merge` callback: each write merges only its changed fields into the current
 * file under the lock. Within one extension host process, an in-process write
 * lock serializes mutations.
 */
/**
 * Options for TaskHistoryStore constructor.
 */
export interface TaskHistoryStoreOptions {
	/**
	 * Optional callback invoked inside the write lock after each mutation
	 * (upsert, delete, deleteMany). Used for serialized write-through to
	 * globalState during the transition period.
	 */
	onWrite?: (items: HistoryItem[]) => Promise<void>
}

export class TaskHistoryStore {
	private readonly globalStoragePath: string
	private readonly onWrite?: (items: HistoryItem[]) => Promise<void>
	private cache: Map<string, HistoryItem> = new Map()
	/** Modification time of each task file as last read by reconcile. */
	private taskFileMtimes: Map<string, number> = new Map()
	private writeLock: Promise<void> = Promise.resolve()
	private fsWatcher: fsSync.FSWatcher | null = null
	private reconcileTimer: ReturnType<typeof setTimeout> | null = null
	private disposed = false

	/**
	 * Promise that resolves when initialization is complete.
	 * Callers can await this to ensure the store is ready before reading.
	 */
	public readonly initialized: Promise<void>
	private resolveInitialized!: () => void

	/** Periodic reconciliation interval in milliseconds. */
	private static readonly RECONCILE_INTERVAL_MS = 5 * 60 * 1000

	constructor(globalStoragePath: string, options?: TaskHistoryStoreOptions) {
		this.globalStoragePath = globalStoragePath
		this.onWrite = options?.onWrite
		this.initialized = new Promise<void>((resolve) => {
			this.resolveInitialized = resolve
		})
	}

	// ────────────────────────────── Lifecycle ──────────────────────────────

	/**
	 * Build the cache from per-task files and start watchers.
	 */
	async initialize(): Promise<void> {
		try {
			const tasksDir = await this.getTasksDir()
			await fs.mkdir(tasksDir, { recursive: true })

			await this.reconcile()

			// fs.watch for cross-instance reactivity
			this.startWatcher()

			// Periodic reconciliation as a defensive fallback
			this.startPeriodicReconciliation()
		} finally {
			// Mark initialization as complete so callers awaiting `initialized` can proceed
			this.resolveInitialized()
		}
	}

	/**
	 * Clear watchers and timers.
	 */
	dispose(): void {
		this.disposed = true

		if (this.reconcileTimer) {
			clearTimeout(this.reconcileTimer)
			this.reconcileTimer = null
		}

		if (this.fsWatcher) {
			this.fsWatcher.close()
			this.fsWatcher = null
		}
	}

	// ────────────────────────────── Reads ──────────────────────────────

	/**
	 * Get a single history item by task ID.
	 */
	get(taskId: string): HistoryItem | undefined {
		return this.cache.get(taskId)
	}

	/**
	 * Get all history items, sorted by timestamp descending (newest first).
	 */
	getAll(): HistoryItem[] {
		return Array.from(this.cache.values()).sort((a, b) => b.ts - a.ts)
	}

	/**
	 * Get history items filtered by workspace path.
	 */
	getByWorkspace(workspace: string): HistoryItem[] {
		return this.getAll().filter((item) => item.workspace === workspace)
	}

	// ────────────────────────────── Mutations ──────────────────────────────

	/**
	 * Insert or update a history item.
	 *
	 * Merges the fields changed since the cached record into the per-task
	 * file, then caches the record actually written.
	 */
	async upsert(item: HistoryItem): Promise<HistoryItem[]> {
		return this.withLock("upsert", async () => {
			const existing = this.cache.get(item.id)
			const merged = existing ? { ...existing, ...item } : item

			const written = await this.writeTaskFile(merged, computeDelta(item.id, existing, item))
			this.cache.set(item.id, written)

			const all = this.getAll()

			// Call onWrite callback inside the lock for serialized write-through
			if (this.onWrite) {
				await this.onWrite(all)
			}

			return all
		})
	}

	async updateIfPresent(
		taskId: string,
		update: (item: HistoryItem) => Partial<Omit<HistoryItem, "id">> | undefined,
	): Promise<HistoryItem | undefined> {
		return this.withLock("updateIfPresent", async () => {
			const existing = this.cache.get(taskId)
			if (!existing) {
				return undefined
			}
			const changes = update(existing)
			if (!changes) {
				return undefined
			}
			const merged = { ...existing, ...changes, id: taskId }
			const written = await this.writeTaskFile(merged, computeDelta(taskId, existing, changes))
			this.cache.set(taskId, written)
			await this.onWrite?.(this.getAll())
			return written
		})
	}

	/**
	 * Delete a single task's history item.
	 */
	async delete(taskId: string): Promise<void> {
		return this.withLock("delete", async () => {
			await this.removeTask(taskId)

			// Call onWrite callback inside the lock for serialized write-through
			if (this.onWrite) {
				await this.onWrite(this.getAll())
			}
		})
	}

	/**
	 * Delete multiple tasks' history items in a batch.
	 */
	async deleteMany(taskIds: string[]): Promise<void> {
		return this.withLock("deleteMany", async () => {
			for (const taskId of taskIds) {
				await this.removeTask(taskId)
			}

			// Call onWrite callback inside the lock for serialized write-through
			if (this.onWrite) {
				await this.onWrite(this.getAll())
			}
		})
	}

	// ────────────────────────────── Reconciliation ──────────────────────────────

	/**
	 * Sync the cache with per-task files on disk.
	 *
	 * 1. New or changed file: re-read when uncached or its mtime differs from
	 *    the one recorded at the last read; accept only if `id` matches the directory.
	 * 2. Missing file: keep the task only while a fresh `.lock` shows another
	 *    process is replacing it; otherwise remove it.
	 * 3. Cached task with no directory: remove it.
	 */
	async reconcile(): Promise<void> {
		return this.withLock("reconcile", async () => {
			const tasksDir = await this.getTasksDir()

			let dirEntries: string[]
			try {
				dirEntries = await fs.readdir(tasksDir)
			} catch {
				return // tasks dir doesn't exist yet
			}

			// Skip `_index.json` (left over from older versions) and hidden files
			const taskDirNames = dirEntries.filter((name) => !name.startsWith("_") && !name.startsWith("."))
			const onDiskIds = new Set(taskDirNames)

			for (const taskId of taskDirNames) {
				const filePath = path.join(tasksDir, taskId, GlobalFileNames.historyItem)
				let mtimeMs: number
				try {
					mtimeMs = (await fs.stat(filePath)).mtimeMs
				} catch {
					if (this.cache.has(taskId) && !(await this.isBeingWritten(filePath))) {
						this.forget(taskId)
					}
					continue
				}

				if (this.cache.has(taskId) && this.taskFileMtimes.get(taskId) === mtimeMs) {
					continue
				}

				const item = await this.readTaskFile(taskId)
				if (item && item.id === taskId) {
					this.cache.set(taskId, item)
					this.taskFileMtimes.set(taskId, mtimeMs)
				}
			}

			for (const taskId of Array.from(this.cache.keys())) {
				if (!onDiskIds.has(taskId)) {
					this.forget(taskId)
				}
			}
		})
	}

	// ────────────────────────────── Cache invalidation ──────────────────────────────

	/**
	 * Re-read a single task's cache entry from disk.
	 */
	async invalidate(taskId: string): Promise<void> {
		return this.withLock("invalidate", async () => {
			this.taskFileMtimes.delete(taskId)
			const item = await this.readTaskFile(taskId)
			if (item) {
				this.cache.set(taskId, item)
			} else {
				this.cache.delete(taskId)
			}
		})
	}

	/**
	 * Clear the in-memory cache; the next reconcile re-reads every task file.
	 */
	async invalidateAll(): Promise<void> {
		return this.withLock("invalidateAll", async () => {
			this.cache.clear()
			this.taskFileMtimes.clear()
		})
	}

	// ────────────────────────────── Migration ──────────────────────────────

	/**
	 * Migrate from globalState taskHistory array to per-task files.
	 *
	 * For each entry in the globalState array, writes a `history_item.json`
	 * file if one doesn't already exist. This is idempotent and safe to re-run.
	 */
	async migrateFromGlobalState(taskHistoryEntries: HistoryItem[]): Promise<void> {
		if (!taskHistoryEntries || taskHistoryEntries.length === 0) {
			return
		}

		return this.withLock("migrateFromGlobalState", async () => {
			const tasksDir = await this.getTasksDir()

			for (const item of taskHistoryEntries) {
				if (!item.id) {
					continue
				}

				const taskDir = path.join(tasksDir, item.id)

				try {
					await fs.access(taskDir)
				} catch {
					// Task directory doesn't exist; skip this entry as it's orphaned in globalState
					continue
				}

				const filePath = path.join(taskDir, GlobalFileNames.historyItem)
				try {
					await fs.access(filePath)
					// File already exists, skip (don't overwrite existing per-task files)
				} catch {
					await safeWriteJson(filePath, item)
					this.cache.set(item.id, item)
				}
			}
		})
	}

	// ────────────────────────────── Private: Per-task file I/O ──────────────────────────────

	/**
	 * Write `item` by merging `delta` into the current file under its lock.
	 * Returns the record written; when the merge callback never runs (mocked
	 * `safeWriteJson`), returns `item`.
	 */
	private async writeTaskFile(item: HistoryItem, delta: Partial<HistoryItem>): Promise<HistoryItem> {
		const filePath = await this.getTaskFilePath(item.id)
		let written: HistoryItem = item
		const mergeFn = mergeWithDisk(delta)
		await safeWriteJson(filePath, item, {
			merge: (existing, incoming) => {
				written = mergeFn(existing, incoming) as HistoryItem
				return written
			},
		})
		// MUST NOT record the mtime here: another window may rewrite the file
		// after the lock is released, and that change would be hidden.
		this.taskFileMtimes.delete(item.id)
		return written
	}

	/**
	 * Read a HistoryItem from its per-task `history_item.json` file.
	 */
	private async readTaskFile(taskId: string): Promise<HistoryItem | null> {
		const filePath = await this.getTaskFilePath(taskId)

		try {
			const raw = await fs.readFile(filePath, "utf8")
			const item: HistoryItem = JSON.parse(raw)
			return item.id ? item : null
		} catch {
			return null
		}
	}

	private async removeTask(taskId: string): Promise<void> {
		this.forget(taskId)
		try {
			const filePath = await this.getTaskFilePath(taskId)
			await fs.unlink(filePath)
		} catch {
			// File may already be deleted
		}
	}

	private forget(taskId: string): void {
		this.cache.delete(taskId)
		this.taskFileMtimes.delete(taskId)
	}

	private async isBeingWritten(filePath: string): Promise<boolean> {
		try {
			const lockStat = await fs.stat(`${filePath}.lock`)
			return Date.now() - lockStat.mtimeMs < LOCK_STALE_MS
		} catch {
			return false
		}
	}

	// ────────────────────────────── Private: fs.watch ──────────────────────────────

	/**
	 * Watch the tasks directory for changes from other instances.
	 */
	private startWatcher(): void {
		if (this.disposed) {
			return
		}

		// Use a debounced handler to avoid excessive reconciliation
		let watchDebounce: ReturnType<typeof setTimeout> | null = null

		this.getTasksDir()
			.then((tasksDir) => {
				if (this.disposed) {
					return
				}

				try {
					this.fsWatcher = fsSync.watch(tasksDir, { recursive: false }, (_eventType, _filename) => {
						if (this.disposed) {
							return
						}

						// Debounce the reconciliation triggered by fs.watch
						if (watchDebounce) {
							clearTimeout(watchDebounce)
						}
						watchDebounce = setTimeout(() => {
							this.reconcile().catch((err) => {
								console.error("[TaskHistoryStore] Reconciliation after fs.watch failed:", err)
							})
						}, 500)
					})

					this.fsWatcher.on("error", (err) => {
						console.error("[TaskHistoryStore] fs.watch error:", err)
						// fs.watch is unreliable on some platforms; periodic reconciliation
						// serves as the fallback.
					})
				} catch (err) {
					console.error("[TaskHistoryStore] Failed to start fs.watch:", err)
				}
			})
			.catch((err) => {
				console.error("[TaskHistoryStore] Failed to get tasks dir for watcher:", err)
			})
	}

	/**
	 * Start periodic reconciliation as a defensive fallback for platforms
	 * where fs.watch is unreliable.
	 */
	private startPeriodicReconciliation(): void {
		if (this.disposed) {
			return
		}

		this.reconcileTimer = setTimeout(async () => {
			if (this.disposed) {
				return
			}
			try {
				await this.reconcile()
			} catch (err) {
				console.error("[TaskHistoryStore] Periodic reconciliation failed:", err)
			}
			this.startPeriodicReconciliation()
		}, TaskHistoryStore.RECONCILE_INTERVAL_MS)
	}

	// ────────────────────────────── Private: Write lock ──────────────────────────────

	/**
	 * Serializes all read-modify-write operations within a single extension
	 * host process to prevent concurrent interleaving.
	 */
	private withLock<T>(label: string, fn: () => Promise<T>): Promise<T> {
		const queuedAt = Date.now()
		const timed = async () => {
			const startedAt = Date.now()
			try {
				return await fn()
			} finally {
				debugTiming("[LOCK] withLock", { label, waitMs: startedAt - queuedAt, runMs: Date.now() - startedAt })
			}
		}
		const result = this.writeLock.then(timed, timed)
		this.writeLock = result.then(
			() => {},
			() => {},
		)
		return result
	}

	// ────────────────────────────── Private: Path helpers ──────────────────────────────

	/**
	 * Get the tasks base directory path, resolving custom storage paths.
	 */
	private async getTasksDir(): Promise<string> {
		const basePath = await getStorageBasePath(this.globalStoragePath)
		return path.join(basePath, "tasks")
	}

	/**
	 * Get the path to a task's `history_item.json` file.
	 */
	private async getTaskFilePath(taskId: string): Promise<string> {
		const tasksDir = await this.getTasksDir()
		return path.join(tasksDir, taskId, GlobalFileNames.historyItem)
	}
}
