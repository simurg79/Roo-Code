// pnpm --filter roo-cline test core/task-persistence/__tests__/TaskHistoryStore.spec.ts

import * as fs from "fs/promises"
import * as path from "path"
import * as os from "os"

import type { HistoryItem } from "@roo-code/types"

import { TaskHistoryStore } from "../TaskHistoryStore"
import { GlobalFileNames } from "../../../shared/globalFileNames"

vi.mock("../../../utils/debugTiming", () => ({
	debugTiming: vi.fn(),
}))

vi.mock("../../../utils/storage", () => ({
	getStorageBasePath: vi.fn().mockImplementation((defaultPath: string) => defaultPath),
}))

// Mock safeWriteJson to use plain fs writes in tests (avoids proper-lockfile issues)
vi.mock("../../../utils/safeWriteJson", () => ({
	LOCK_STALE_MS: 31_000,
	safeWriteJson: vi.fn().mockImplementation(async (filePath: string, data: any, options?: any) => {
		await fs.mkdir(path.dirname(filePath), { recursive: true })
		if (options?.merge) {
			let existing: unknown = null
			try {
				existing = JSON.parse(await fs.readFile(filePath, "utf8"))
			} catch {
				// missing or invalid
			}
			data = options.merge(existing, data)
		}
		await fs.writeFile(filePath, JSON.stringify(data, null, "\t"), "utf8")
	}),
}))

function makeHistoryItem(overrides: Partial<HistoryItem> = {}): HistoryItem {
	return {
		id: `task-${Date.now()}-${Math.random().toString(36).substring(2, 8)}`,
		number: 1,
		ts: Date.now(),
		task: "Test task",
		tokensIn: 100,
		tokensOut: 50,
		totalCost: 0.01,
		workspace: "/test/workspace",
		...overrides,
	}
}

describe("TaskHistoryStore", () => {
	let tmpDir: string
	let store: TaskHistoryStore

	beforeEach(async () => {
		tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "task-history-test-"))
		store = new TaskHistoryStore(tmpDir)
	})

	afterEach(async () => {
		store.dispose()
		await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
	})

	describe("updateIfPresent()", () => {
		it("SH-11: checks existence inside the lock after a queued deletion", async () => {
			await store.upsert(makeHistoryItem({ id: "parent", status: "delegated", awaitingChildId: "child" }))
			let releaseWrite!: () => void
			const blockedWrite = new Promise<void>((resolve) => {
				releaseWrite = resolve
			})
			const { safeWriteJson } = await import("../../../utils/safeWriteJson")
			vi.mocked(safeWriteJson).mockImplementationOnce(async () => blockedWrite)
			const blocker = store.upsert(makeHistoryItem({ id: "blocker" }))
			const deletion = store.delete("parent")
			const update = vi.fn(() => ({ status: "active" as const, awaitingChildId: undefined }))
			const repair = store.updateIfPresent("parent", update)
			releaseWrite()
			await Promise.all([blocker, deletion, repair])
			expect(await repair).toBeUndefined()
			expect(update).not.toHaveBeenCalled()
			expect(store.get("parent")).toBeUndefined()
			await expect(fs.access(path.join(tmpDir, "tasks", "parent", GlobalFileNames.historyItem))).rejects.toThrow()
		})

		it("rechecks relationships under lock and preserves unrelated fields", async () => {
			await store.upsert(makeHistoryItem({ id: "parent", sessionCompletedAt: 123, status: "delegated" }))
			await store.updateIfPresent("parent", () => ({ status: "active", awaitingChildId: undefined }))
			expect(store.get("parent")).toMatchObject({ status: "active", sessionCompletedAt: 123 })
			const update = await store.updateIfPresent("parent", (entry) =>
				entry.status === "delegated" ? { status: "completed" } : undefined,
			)
			expect(update).toBeUndefined()
			expect(store.get("parent")!.status).toBe("active")
		})
	})

	describe("initialize()", () => {
		it("initializes from empty state (no task dirs)", async () => {
			await store.initialize()
			expect(store.getAll()).toEqual([])
		})

		it("initializes from per-task files and ignores a stale _index.json", async () => {
			const tasksDir = path.join(tmpDir, "tasks")
			const item1 = makeHistoryItem({ id: "task-1", ts: 1000 })
			const item2 = makeHistoryItem({ id: "task-2", ts: 2000 })
			await fs.mkdir(path.join(tasksDir, "task-1"), { recursive: true })
			await fs.mkdir(path.join(tasksDir, "task-2"), { recursive: true })
			await fs.writeFile(path.join(tasksDir, "task-1", GlobalFileNames.historyItem), JSON.stringify(item1))
			await fs.writeFile(path.join(tasksDir, "task-2", GlobalFileNames.historyItem), JSON.stringify(item2))
			const staleIndex = JSON.stringify({ version: 1, updatedAt: 0, entries: [makeHistoryItem({ id: "ghost" })] })
			await fs.writeFile(path.join(tasksDir, "_index.json"), staleIndex)

			await store.initialize()

			expect(store.getAll().map((item) => item.id)).toEqual(["task-2", "task-1"])
			expect(store.get("ghost")).toBeUndefined()
			expect(await fs.readFile(path.join(tasksDir, "_index.json"), "utf8")).toBe(staleIndex)
		})

		it("skips non-task entries, corrupt files and records whose id differs from the directory", async () => {
			const tasksDir = path.join(tmpDir, "tasks")
			await fs.mkdir(path.join(tasksDir, "good"), { recursive: true })
			await fs.mkdir(path.join(tasksDir, "corrupt"), { recursive: true })
			await fs.mkdir(path.join(tasksDir, "mismatch"), { recursive: true })
			await fs.mkdir(path.join(tasksDir, ".hidden"), { recursive: true })
			await fs.writeFile(
				path.join(tasksDir, "good", GlobalFileNames.historyItem),
				JSON.stringify(makeHistoryItem({ id: "good" })),
			)
			await fs.writeFile(path.join(tasksDir, "corrupt", GlobalFileNames.historyItem), "{not json")
			await fs.writeFile(
				path.join(tasksDir, "mismatch", GlobalFileNames.historyItem),
				JSON.stringify(makeHistoryItem({ id: "other" })),
			)

			await store.initialize()

			expect(store.getAll().map((item) => item.id)).toEqual(["good"])
		})

		it("never creates _index.json", async () => {
			await store.initialize()
			await store.upsert(makeHistoryItem({ id: "a" }))
			await store.upsert(makeHistoryItem({ id: "b" }))
			await store.delete("a")
			await store.reconcile()
			store.dispose()
			await new Promise((resolve) => setTimeout(resolve, 50))
			await expect(fs.access(path.join(tmpDir, "tasks", "_index.json"))).rejects.toThrow()
		})
	})

	describe("get()", () => {
		it("returns undefined for non-existent task", async () => {
			await store.initialize()
			expect(store.get("non-existent")).toBeUndefined()
		})

		it("returns the item after upsert", async () => {
			await store.initialize()
			const item = makeHistoryItem({ id: "task-get" })
			await store.upsert(item)
			expect(store.get("task-get")).toMatchObject({ id: "task-get" })
		})
	})

	describe("getAll()", () => {
		it("returns items sorted by ts descending", async () => {
			await store.initialize()

			await store.upsert(makeHistoryItem({ id: "old", ts: 1000 }))
			await store.upsert(makeHistoryItem({ id: "mid", ts: 2000 }))
			await store.upsert(makeHistoryItem({ id: "new", ts: 3000 }))

			const all = store.getAll()
			expect(all).toHaveLength(3)
			expect(all[0].id).toBe("new")
			expect(all[1].id).toBe("mid")
			expect(all[2].id).toBe("old")
		})
	})

	describe("getByWorkspace()", () => {
		it("filters by workspace path", async () => {
			await store.initialize()

			await store.upsert(makeHistoryItem({ id: "ws-a-1", workspace: "/workspace-a" }))
			await store.upsert(makeHistoryItem({ id: "ws-a-2", workspace: "/workspace-a" }))
			await store.upsert(makeHistoryItem({ id: "ws-b-1", workspace: "/workspace-b" }))

			const wsA = store.getByWorkspace("/workspace-a")
			expect(wsA).toHaveLength(2)
			expect(wsA.every((item) => item.workspace === "/workspace-a")).toBe(true)

			const wsB = store.getByWorkspace("/workspace-b")
			expect(wsB).toHaveLength(1)
			expect(wsB[0].id).toBe("ws-b-1")
		})
	})

	describe("upsert()", () => {
		it("writes per-task file and updates cache", async () => {
			await store.initialize()

			const item = makeHistoryItem({ id: "upsert-task" })
			const result = await store.upsert(item)

			// Cache should be updated
			expect(store.get("upsert-task")).toBeDefined()
			expect(result.length).toBe(1)

			// Per-task file should exist
			const filePath = path.join(tmpDir, "tasks", "upsert-task", GlobalFileNames.historyItem)
			const raw = await fs.readFile(filePath, "utf8")
			const written = JSON.parse(raw)
			expect(written.id).toBe("upsert-task")
		})

		it("preserves existing metadata on partial updates (delegation fields)", async () => {
			await store.initialize()

			const original = makeHistoryItem({
				id: "delegate-task",
				status: "delegated",
				delegatedToId: "child-1",
				awaitingChildId: "child-1",
				childIds: ["child-1"],
			})
			await store.upsert(original)

			// Partial update that doesn't include delegation fields
			const partialUpdate: HistoryItem = makeHistoryItem({
				id: "delegate-task",
				tokensIn: 500,
				tokensOut: 200,
			})
			await store.upsert(partialUpdate)

			const result = store.get("delegate-task")!
			expect(result.status).toBe("delegated")
			expect(result.delegatedToId).toBe("child-1")
			expect(result.awaitingChildId).toBe("child-1")
			expect(result.childIds).toEqual(["child-1"])
			expect(result.tokensIn).toBe(500)
			expect(result.tokensOut).toBe(200)
		})

		it("returns updated task history array", async () => {
			await store.initialize()

			const item1 = makeHistoryItem({ id: "item-1", ts: 1000 })
			const item2 = makeHistoryItem({ id: "item-2", ts: 2000 })

			await store.upsert(item1)
			const result = await store.upsert(item2)

			expect(result).toHaveLength(2)
			// Should be sorted by ts descending
			expect(result[0].id).toBe("item-2")
			expect(result[1].id).toBe("item-1")
		})

		it("merges an uncached upsert with an existing record on disk", async () => {
			await store.initialize()
			const taskDir = path.join(tmpDir, "tasks", "disk-task")
			await fs.mkdir(taskDir, { recursive: true })
			await fs.writeFile(
				path.join(taskDir, GlobalFileNames.historyItem),
				JSON.stringify(makeHistoryItem({ id: "disk-task", childIds: ["c1"], mode: "code" })),
			)

			const { mode: _mode, ...incoming } = makeHistoryItem({ id: "disk-task", childIds: ["c2"], tokensIn: 7 })
			await store.upsert(incoming as HistoryItem)

			const persisted = JSON.parse(await fs.readFile(path.join(taskDir, GlobalFileNames.historyItem), "utf8"))
			expect(persisted).toMatchObject({ mode: "code", tokensIn: 7, childIds: ["c1", "c2"] })
			expect(store.get("disk-task")).toEqual(persisted)
		})

		it("clears a field passed as explicit undefined on disk and in memory", async () => {
			await store.initialize()
			await store.upsert(makeHistoryItem({ id: "clear-task", sessionCompletedAt: 5, awaitingChildId: "c" }))
			await store.updateIfPresent("clear-task", () => ({
				sessionCompletedAt: undefined,
				awaitingChildId: undefined,
			}))

			const filePath = path.join(tmpDir, "tasks", "clear-task", GlobalFileNames.historyItem)
			const persisted = JSON.parse(await fs.readFile(filePath, "utf8"))
			expect(persisted).not.toHaveProperty("sessionCompletedAt")
			expect(persisted).not.toHaveProperty("awaitingChildId")
			expect(store.get("clear-task")!.sessionCompletedAt).toBeUndefined()
			expect(store.get("clear-task")!.awaitingChildId).toBeUndefined()
		})

		it("clears a field passed as explicit undefined through upsert on disk and in memory", async () => {
			await store.initialize()
			const item = makeHistoryItem({ id: "clear-upsert-task", awaitingChildId: "child-1" })
			await store.upsert(item)
			await store.upsert({ ...item, awaitingChildId: undefined })

			const filePath = path.join(tmpDir, "tasks", "clear-upsert-task", GlobalFileNames.historyItem)
			const persisted = JSON.parse(await fs.readFile(filePath, "utf8"))
			expect(persisted).not.toHaveProperty("awaitingChildId")
			expect(store.get("clear-upsert-task")!.awaitingChildId).toBeUndefined()
		})

		it("leaves the cache unchanged when the write fails", async () => {
			await store.initialize()
			await store.upsert(makeHistoryItem({ id: "fail-task", tokensIn: 1 }))
			const { safeWriteJson } = await import("../../../utils/safeWriteJson")
			vi.mocked(safeWriteJson).mockRejectedValueOnce(new Error("EIO"))

			await expect(store.upsert(makeHistoryItem({ id: "fail-task", tokensIn: 2 }))).rejects.toThrow("EIO")
			expect(store.get("fail-task")!.tokensIn).toBe(1)
		})
	})

	describe("delete()", () => {
		it("removes per-task file and updates cache", async () => {
			await store.initialize()

			const item = makeHistoryItem({ id: "del-task" })
			await store.upsert(item)
			expect(store.get("del-task")).toBeDefined()

			await store.delete("del-task")
			expect(store.get("del-task")).toBeUndefined()
			expect(store.getAll()).toHaveLength(0)
		})

		it("handles deleting non-existent task gracefully", async () => {
			await store.initialize()
			await expect(store.delete("non-existent")).resolves.not.toThrow()
		})

		it("updateIfPresent on a deleted task returns undefined and writes no file", async () => {
			await store.initialize()
			await store.upsert(makeHistoryItem({ id: "deleted-task" }))
			await store.delete("deleted-task")

			expect(await store.updateIfPresent("deleted-task", () => ({ tokensIn: 9 }))).toBeUndefined()
			await expect(
				fs.access(path.join(tmpDir, "tasks", "deleted-task", GlobalFileNames.historyItem)),
			).rejects.toThrow()
		})
	})

	describe("deleteMany()", () => {
		it("removes multiple tasks in batch", async () => {
			await store.initialize()

			await store.upsert(makeHistoryItem({ id: "batch-1" }))
			await store.upsert(makeHistoryItem({ id: "batch-2" }))
			await store.upsert(makeHistoryItem({ id: "batch-3" }))
			expect(store.getAll()).toHaveLength(3)

			await store.deleteMany(["batch-1", "batch-3"])
			expect(store.getAll()).toHaveLength(1)
			expect(store.get("batch-2")).toBeDefined()
		})
	})

	describe("reconcile()", () => {
		it("detects tasks on disk missing from the cache", async () => {
			await store.initialize()

			// Manually create a task directory with history_item.json
			const tasksDir = path.join(tmpDir, "tasks")
			const taskDir = path.join(tasksDir, "orphan-task")
			await fs.mkdir(taskDir, { recursive: true })

			const item = makeHistoryItem({ id: "orphan-task" })
			await fs.writeFile(path.join(taskDir, GlobalFileNames.historyItem), JSON.stringify(item))

			// Reconcile should pick it up
			await store.reconcile()

			expect(store.get("orphan-task")).toBeDefined()
			expect(store.get("orphan-task")!.id).toBe("orphan-task")
		})

		it("removes tasks from cache that no longer exist on disk", async () => {
			await store.initialize()

			const item = makeHistoryItem({ id: "removed-task" })
			await store.upsert(item)
			expect(store.get("removed-task")).toBeDefined()

			// Remove the task directory from disk
			const taskDir = path.join(tmpDir, "tasks", "removed-task")
			await fs.rm(taskDir, { recursive: true, force: true })

			// Reconcile should remove it from cache
			await store.reconcile()

			expect(store.get("removed-task")).toBeUndefined()
		})

		it("evicts a task whose file is gone but keeps one whose file is being replaced", async () => {
			await store.initialize()
			await store.upsert(makeHistoryItem({ id: "gone" }))
			await store.upsert(makeHistoryItem({ id: "mid-write" }))
			const tasksDir = path.join(tmpDir, "tasks")
			await fs.unlink(path.join(tasksDir, "gone", GlobalFileNames.historyItem))
			await fs.unlink(path.join(tasksDir, "mid-write", GlobalFileNames.historyItem))
			await fs.mkdir(path.join(tasksDir, "mid-write", `${GlobalFileNames.historyItem}.lock`))

			await store.reconcile()

			expect(store.get("gone")).toBeUndefined()
			expect(store.get("mid-write")).toBeDefined()
		})

		it("evicts a task whose lock is stale", async () => {
			await store.initialize()
			await store.upsert(makeHistoryItem({ id: "stale-lock" }))
			const taskDir = path.join(tmpDir, "tasks", "stale-lock")
			await fs.unlink(path.join(taskDir, GlobalFileNames.historyItem))
			const lockPath = path.join(taskDir, `${GlobalFileNames.historyItem}.lock`)
			await fs.mkdir(lockPath)
			const old = new Date(Date.now() - 60_000)
			await fs.utimes(lockPath, old, old)

			await store.reconcile()

			expect(store.get("stale-lock")).toBeUndefined()
		})

		it("refreshes externally modified tasks and ignores id mismatches", async () => {
			await store.initialize()
			await store.upsert(makeHistoryItem({ id: "ext", tokensIn: 1 }))
			const filePath = path.join(tmpDir, "tasks", "ext", GlobalFileNames.historyItem)
			await store.reconcile()

			await fs.writeFile(filePath, JSON.stringify(makeHistoryItem({ id: "ext", tokensIn: 2 })))
			await fs.utimes(filePath, new Date(), new Date(Date.now() + 5_000))
			await store.reconcile()
			expect(store.get("ext")!.tokensIn).toBe(2)

			await fs.writeFile(filePath, JSON.stringify(makeHistoryItem({ id: "intruder", tokensIn: 3 })))
			await fs.utimes(filePath, new Date(), new Date(Date.now() + 10_000))
			await store.reconcile()
			expect(store.get("ext")!.tokensIn).toBe(2)
			expect(store.get("intruder")).toBeUndefined()
		})

		it("skips re-reading a file whose mtime is unchanged", async () => {
			await store.initialize()
			const filePath = path.join(tmpDir, "tasks", "steady", GlobalFileNames.historyItem)
			await fs.mkdir(path.dirname(filePath), { recursive: true })
			await fs.writeFile(filePath, JSON.stringify(makeHistoryItem({ id: "steady", tokensIn: 1 })))
			const fixedTime = new Date(Date.now() - 10_000)
			await fs.utimes(filePath, fixedTime, fixedTime)
			await store.reconcile()

			// Same mtime with new content proves the file was not re-read.
			await fs.writeFile(filePath, JSON.stringify(makeHistoryItem({ id: "steady", tokensIn: 2 })))
			await fs.utimes(filePath, fixedTime, fixedTime)
			await store.reconcile()
			expect(store.get("steady")!.tokensIn).toBe(1)
		})

		it("re-reads a file after a local write", async () => {
			await store.initialize()
			await store.upsert(makeHistoryItem({ id: "local", tokensIn: 1 }))
			const filePath = path.join(tmpDir, "tasks", "local", GlobalFileNames.historyItem)
			const fixedTime = new Date(Date.now() - 10_000)
			await fs.utimes(filePath, fixedTime, fixedTime)
			await store.reconcile()

			await store.upsert(makeHistoryItem({ id: "local", tokensIn: 42 }))
			// Simulates another window rewriting the file in the same mtime tick as the local write.
			await fs.writeFile(filePath, JSON.stringify(makeHistoryItem({ id: "local", tokensIn: 77 })))
			await fs.utimes(filePath, fixedTime, fixedTime)
			await store.reconcile()
			expect(store.get("local")!.tokensIn).toBe(77)
		})
	})

	describe("concurrent upsert() calls are serialized", () => {
		it("serializes concurrent writes so no entries are lost", async () => {
			await store.initialize()

			// Fire 5 concurrent upserts
			const promises = Array.from({ length: 5 }, (_, i) =>
				store.upsert(makeHistoryItem({ id: `concurrent-${i}`, ts: 1000 + i })),
			)

			await Promise.all(promises)

			const all = store.getAll()
			expect(all).toHaveLength(5)
			const ids = all.map((h) => h.id)
			for (let i = 0; i < 5; i++) {
				expect(ids).toContain(`concurrent-${i}`)
			}
		})

		it("serializes interleaved upsert and delete", async () => {
			await store.initialize()

			const item = makeHistoryItem({ id: "interleave-test", ts: 1000 })
			await store.upsert(item)

			// Concurrent update and delete of different items
			const promise1 = store.upsert(makeHistoryItem({ id: "survivor", ts: 2000 }))
			const promise2 = store.delete("interleave-test")

			await Promise.all([promise1, promise2])

			expect(store.get("interleave-test")).toBeUndefined()
			expect(store.get("survivor")).toBeDefined()
		})
	})

	describe("migrateFromGlobalState()", () => {
		it("writes history_item.json for tasks with existing directories", async () => {
			await store.initialize()

			const tasksDir = path.join(tmpDir, "tasks")

			// Create task directories (simulating existing tasks)
			await fs.mkdir(path.join(tasksDir, "legacy-1"), { recursive: true })
			await fs.mkdir(path.join(tasksDir, "legacy-2"), { recursive: true })

			const items = [
				makeHistoryItem({ id: "legacy-1", task: "Legacy task 1" }),
				makeHistoryItem({ id: "legacy-2", task: "Legacy task 2" }),
				makeHistoryItem({ id: "legacy-orphan", task: "Orphaned task" }), // No directory
			]

			await store.migrateFromGlobalState(items)

			// Should have migrated 2 items (skipping orphan)
			expect(store.get("legacy-1")).toBeDefined()
			expect(store.get("legacy-2")).toBeDefined()
			expect(store.get("legacy-orphan")).toBeUndefined()
		})

		it("does not overwrite existing per-task files", async () => {
			await store.initialize()

			const tasksDir = path.join(tmpDir, "tasks")
			const taskDir = path.join(tasksDir, "existing-task")
			await fs.mkdir(taskDir, { recursive: true })

			// Write an existing history_item.json with specific data
			const existingItem = makeHistoryItem({
				id: "existing-task",
				task: "Original task text",
				tokensIn: 999,
			})
			await fs.writeFile(path.join(taskDir, GlobalFileNames.historyItem), JSON.stringify(existingItem))

			// Try to migrate with different data
			const migratedItem = makeHistoryItem({
				id: "existing-task",
				task: "Different task text",
				tokensIn: 1,
			})
			await store.migrateFromGlobalState([migratedItem])

			// Existing file should not be overwritten
			const raw = await fs.readFile(path.join(taskDir, GlobalFileNames.historyItem), "utf8")
			const persisted = JSON.parse(raw)
			expect(persisted.task).toBe("Original task text")
			expect(persisted.tokensIn).toBe(999)
			await expect(fs.access(path.join(tasksDir, "_index.json"))).rejects.toThrow()
		})

		it("is idempotent (can be called multiple times safely)", async () => {
			await store.initialize()

			const tasksDir = path.join(tmpDir, "tasks")
			await fs.mkdir(path.join(tasksDir, "idem-task"), { recursive: true })

			const item = makeHistoryItem({ id: "idem-task" })

			await store.migrateFromGlobalState([item])
			await store.migrateFromGlobalState([item]) // Second call

			expect(store.get("idem-task")).toBeDefined()
		})
	})

	describe("invalidateAll()", () => {
		it("clears the cache so the next reconcile reloads every task", async () => {
			await store.initialize()
			await store.upsert(makeHistoryItem({ id: "reload" }))
			await store.invalidateAll()
			expect(store.getAll()).toEqual([])
			await store.reconcile()
			expect(store.get("reload")).toBeDefined()
		})
	})

	describe("invalidate()", () => {
		it("re-reads a task from disk", async () => {
			await store.initialize()

			const item = makeHistoryItem({ id: "invalidate-task", tokensIn: 100 })
			await store.upsert(item)

			// Manually update the file on disk
			const filePath = path.join(tmpDir, "tasks", "invalidate-task", GlobalFileNames.historyItem)
			const updated = { ...item, tokensIn: 999 }
			await fs.writeFile(filePath, JSON.stringify(updated))

			await store.invalidate("invalidate-task")

			expect(store.get("invalidate-task")!.tokensIn).toBe(999)
		})

		it("removes item from cache if file no longer exists", async () => {
			await store.initialize()

			const item = makeHistoryItem({ id: "gone-task" })
			await store.upsert(item)

			// Delete the file
			const filePath = path.join(tmpDir, "tasks", "gone-task", GlobalFileNames.historyItem)
			await fs.unlink(filePath)

			await store.invalidate("gone-task")

			expect(store.get("gone-task")).toBeUndefined()
		})
	})

	describe("withLock timing", () => {
		it("logs [LOCK] withLock with literal caller label, waitMs, and runMs", async () => {
			const { debugTiming } = await import("../../../utils/debugTiming")
			vi.mocked(debugTiming).mockClear()

			await store.initialize()
			await store.upsert(makeHistoryItem({ id: "lock-timing-task" }))
			await store.delete("lock-timing-task")

			expect(debugTiming).toHaveBeenCalledWith("[LOCK] withLock", {
				label: "upsert",
				waitMs: expect.any(Number),
				runMs: expect.any(Number),
			})
			expect(debugTiming).toHaveBeenCalledWith("[LOCK] withLock", {
				label: "delete",
				waitMs: expect.any(Number),
				runMs: expect.any(Number),
			})
		})
	})
})
