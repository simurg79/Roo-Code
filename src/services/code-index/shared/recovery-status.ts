import type { IndexingState } from "../interfaces/manager"

export interface RecoveryStatusInput {
	failedCount: number
	pending: boolean
	waitingMessage?: string
}

/**
 * File-recovery status rules 5 and 6, shared by manager and orchestrator.
 * Retry state never selects the status or message.
 */
export function resolveRecoveryStatus({ failedCount, pending, waitingMessage }: RecoveryStatusInput): {
	state: Extract<IndexingState, "Indexing" | "Indexed">
	messageKey?: string
	message?: string
} {
	if (waitingMessage !== undefined) return { state: "Indexing", message: waitingMessage }
	const messageKey = failedCount > 0 ? "embeddings:orchestrator.indexingFilesFailed" : undefined
	if (pending) return { state: "Indexing", messageKey }
	return { state: "Indexed", messageKey: messageKey ?? "embeddings:orchestrator.fileWatcherStarted" }
}
