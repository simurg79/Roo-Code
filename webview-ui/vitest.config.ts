import { defineConfig } from "vitest/config"
import react from "@vitejs/plugin-react"
import fs from "fs"
import path from "path"
import { resolveVerbosity } from "../src/utils/vitest-verbosity"

const { silent, reporters, onConsoleLog } = resolveVerbosity()

// A run started from `c:\` makes Vite resolve `react` under a lowercase path while Node realpaths
// externalized deps to `C:\`, loading two copies of React. MUST stay a chdir: `resolve.dedupe`,
// aliases and `server.deps.inline` do not fix it.
const canonicalCwd = fs.realpathSync.native(process.cwd())
if (canonicalCwd !== process.cwd()) {
	process.chdir(canonicalCwd)
}

export default defineConfig({
	plugins: [react()],
	test: {
		globals: true,
		setupFiles: ["./vitest.setup.ts"],
		watch: false,
		reporters,
		silent,
		environment: "jsdom",
		include: ["src/**/*.spec.ts", "src/**/*.spec.tsx"],
		onConsoleLog,
		coverage: {
			provider: "v8",
			reporter: ["text", "lcov"],
			exclude: [
				"**/*.test.ts",
				"**/*.test.tsx",
				"**/*.spec.ts",
				"**/*.spec.tsx",
				"**/vitest.setup.ts",
				"**/vitest.config.ts",
				"**/vite.config.ts",
				"**/__mocks__/**",
			],
		},
	},
	resolve: {
		alias: {
			"@": path.resolve(__dirname, "./src"),
			"@src": path.resolve(__dirname, "./src"),
			"@roo": path.resolve(__dirname, "../src/shared"),
			// Mock the vscode module for tests since it's not available outside
			// VS Code extension context.
			vscode: path.resolve(__dirname, "./src/__mocks__/vscode.ts"),
		},
	},
})
