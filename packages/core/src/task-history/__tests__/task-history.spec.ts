import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"

import { readTaskSessionsFromStoragePath } from "../index.js"

describe("readTaskSessionsFromStoragePath", () => {
	let tempDir: string

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "task-history-core-"))
	})

	afterEach(async () => {
		await fs.rm(tempDir, { recursive: true, force: true })
	})

	async function writeTask(taskId: string, record: unknown) {
		const taskDir = path.join(tempDir, "tasks", taskId)
		await fs.mkdir(taskDir, { recursive: true })
		await fs.writeFile(
			path.join(taskDir, "history_item.json"),
			typeof record === "string" ? record : JSON.stringify(record),
		)
	}

	it("reads sessions from per-task files and sorts by timestamp descending", async () => {
		await writeTask("a", { id: "a", task: "Task A", ts: 100, status: "completed" })
		await writeTask("b", { id: "b", task: "Task B", ts: 300, mode: "code" })
		await writeTask("c", { id: "c", task: "Task C", ts: 500, workspace: "/tmp/project" })

		const sessions = await readTaskSessionsFromStoragePath(tempDir)

		expect(sessions).toEqual([
			{ id: "c", task: "Task C", ts: 500, workspace: "/tmp/project", mode: undefined, status: undefined },
			{ id: "b", task: "Task B", ts: 300, mode: "code", workspace: undefined, status: undefined },
			{ id: "a", task: "Task A", ts: 100, mode: undefined, workspace: undefined, status: "completed" },
		])
	})

	it("ignores an outdated _index.json", async () => {
		await writeTask("live", { id: "live", task: "Live Task", ts: 100 })
		await fs.writeFile(
			path.join(tempDir, "tasks", "_index.json"),
			JSON.stringify({
				entries: [
					{ id: "stale", task: "Stale Task", ts: 999 },
					{ id: "live", task: "Old title", ts: 1 },
				],
			}),
		)

		const sessions = await readTaskSessionsFromStoragePath(tempDir)

		expect(sessions).toEqual([
			{ id: "live", task: "Live Task", ts: 100, workspace: undefined, mode: undefined, status: undefined },
		])
	})

	it("rejects a record whose id differs from its directory name", async () => {
		await writeTask("dir-name", { id: "other-id", task: "Mismatched", ts: 10 })

		await expect(readTaskSessionsFromStoragePath(tempDir)).resolves.toEqual([])
	})

	it("ignores malformed JSON and invalid history entries", async () => {
		await writeTask("good", { id: "good", task: "Good Task", ts: 10, status: "active" })
		await writeTask("bad-json", "{oops")
		await writeTask("bad-shape", { id: "bad-shape", task: 123, ts: "not-a-number" })

		const sessions = await readTaskSessionsFromStoragePath(tempDir)

		expect(sessions).toEqual([
			{ id: "good", task: "Good Task", ts: 10, workspace: undefined, mode: undefined, status: "active" },
		])
	})

	it("returns an empty list when tasks directory does not exist", async () => {
		await expect(readTaskSessionsFromStoragePath(tempDir)).resolves.toEqual([])
	})
})
