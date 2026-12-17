import * as fs from "fs/promises"
import * as path from "path"

import type { HistoryItem } from "@roo-code/types"

const HISTORY_ITEM_FILENAME = "history_item.json"

export interface TaskSessionEntry {
	id: string
	task: string
	ts: number
	workspace?: string
	mode?: string
	status?: HistoryItem["status"]
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null
}

function extractSessionEntry(value: unknown): TaskSessionEntry | undefined {
	if (!isRecord(value)) {
		return undefined
	}

	const id = value.id
	const task = value.task
	const ts = value.ts
	const workspace = value.workspace
	const mode = value.mode
	const status = value.status

	if (typeof id !== "string" || typeof task !== "string" || typeof ts !== "number") {
		return undefined
	}

	return {
		id,
		task,
		ts,
		workspace: typeof workspace === "string" ? workspace : undefined,
		mode: typeof mode === "string" ? mode : undefined,
		status: status === "active" || status === "completed" || status === "delegated" ? status : undefined,
	}
}

async function readJsonFile(filePath: string): Promise<unknown | undefined> {
	try {
		const raw = await fs.readFile(filePath, "utf8")
		return JSON.parse(raw)
	} catch {
		return undefined
	}
}

export async function readTaskSessionsFromStoragePath(storageBasePath: string): Promise<TaskSessionEntry[]> {
	const tasksDir = path.join(storageBasePath, "tasks")
	const sessions: TaskSessionEntry[] = []

	let taskDirs: string[] = []

	try {
		const entries = await fs.readdir(tasksDir, { withFileTypes: true })
		taskDirs = entries
			.filter((entry) => entry.isDirectory() && !entry.name.startsWith("_") && !entry.name.startsWith("."))
			.map((entry) => entry.name)
	} catch {
		// No tasks directory.
	}

	for (const taskId of taskDirs) {
		const historyItem = await readJsonFile(path.join(tasksDir, taskId, HISTORY_ITEM_FILENAME))
		const session = extractSessionEntry(historyItem)

		// Same rule as the extension's TaskHistoryStore: the record must belong to its directory.
		if (session && session.id === taskId) {
			sessions.push(session)
		}
	}

	return sessions.sort((a, b) => b.ts - a.ts)
}
