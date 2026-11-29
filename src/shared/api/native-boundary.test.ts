import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, test } from "bun:test";
import { NATIVE_EVENTS } from "./native-events";
import { reshapeNativeEvent } from "./native-boundary";

const SRC = join(import.meta.dir, "..", "..");
const TEST_SUPPORT = join(SRC, "..", "test");

function walk(directory: string): string[] {
	const files: string[] = [];
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		const path = join(directory, entry.name);
		if (entry.isDirectory()) {
			files.push(...walk(path));
		} else if (/\.(?:ts|tsx)$/.test(entry.name)) {
			files.push(path);
		}
	}
	return files;
}

// Test files may not stand in for the native boundary with a process-global
// module mock (it leaks into every later file and bypasses the generated
// bindings) or by swapping the Tauri globals: `test/native` owns those.
const BOUNDARY_MODULE_MOCK =
	/mock\.module\(\s*["'](?:@\/shared\/api\/(?:ipc-client|native-boundary)|@\/bindings|@tauri-apps\/api\/(?:core|event))["']/;
const TAURI_GLOBAL_SWAP = /__TAURI_(?:EVENT_PLUGIN_)?INTERNALS__/;

function sourceFiles(directory: string): string[] {
	return walk(directory).filter((path) => !path.includes(".test."));
}

describe("native boundary", () => {
	test("production modules do not depend on the retired string command funnel", () => {
		const offenders = sourceFiles(SRC)
			.filter((path) => !path.endsWith("bindings.ts"))
			.filter((path) => {
				const source = readFileSync(path, "utf8");
				return (
					source.includes("native-bridge-adapter") ||
					source.includes("COMMAND_INVOKERS") ||
					/import\([^)]*ipc-channels|from\s+["'][^"']*ipc-channels/.test(source)
				);
			})
			.map((path) => relative(SRC, path))
			.sort();

		expect(offenders).toEqual([]);
		// The full production-tree read takes ~15s on the Windows development disk.
		// Keep the assertion intact and give this filesystem audit an explicit budget.
	}, 30_000);

	test("only shared/api calls the generated commands", () => {
		// Features, widgets and views go through the `shared/api` wrappers, which
		// unwrap every tauri-specta `Result` with `unwrapResult` (one error
		// convention). Type-only imports from `@/bindings` stay allowed.
		const sharedApi = join(SRC, "shared", "api");
		const valueImport =
			/import\s*\{([^}]*)\}\s*from\s*["'][^"']*\/bindings["']/g;
		const offenders = sourceFiles(SRC)
			.filter(
				(path) => !(path.startsWith(sharedApi) || path.endsWith("bindings.ts")),
			)
			.filter((path) => {
				const source = readFileSync(path, "utf8");
				if (/import\(\s*["'][^"']*\/bindings["']\s*\)/.test(source)) {
					return true;
				}
				return [...source.matchAll(valueImport)].some((m) =>
					(m[1] ?? "")
						.split(",")
						.some((name) => name.trim().split(/\s+/)[0] === "commands"),
				);
			})
			.map((path) => relative(SRC, path))
			.sort();

		expect(offenders).toEqual([]);
	}, 30_000);

	test("the legacy window.nativeBridge test funnel stays retired", () => {
		const self = join(import.meta.dir, "native-boundary.test.ts");
		const offenders = [...walk(SRC), ...walk(TEST_SUPPORT)]
			.filter((path) => path !== self)
			.filter((path) => {
				const source = readFileSync(path, "utf8");
				return (
					/\bnativeBridge\b|legacy-ipc|ipcClientMock|mocks\/ipc-client/.test(
						source,
					) ||
					(path.includes(".test.") && BOUNDARY_MODULE_MOCK.test(source))
				);
			})
			.map((path) => relative(SRC, path))
			.sort();

		expect(offenders).toEqual([]);
	}, 30_000);

	test("only the native test harness touches the Tauri globals in tests", () => {
		const offenders = walk(SRC)
			.filter((path) => path.includes(".test."))
			.filter((path) => TAURI_GLOBAL_SWAP.test(readFileSync(path, "utf8")))
			.map((path) => relative(SRC, path))
			.sort();

		expect(offenders).toEqual([]);
	}, 30_000);

	test("normalizes wake-word and TTS binary event payloads", () => {
		expect(
			reshapeNativeEvent(NATIVE_EVENTS.WAKEWORD_DETECTED, {
				keyword: "computer",
			}),
		).toEqual({ word: "computer" });

		const reshaped = reshapeNativeEvent(NATIVE_EVENTS.TTS_CHUNK, {
			pcm: [1, 2, 3],
		});
		expect(reshaped).toEqual({ pcm: new Uint8Array([1, 2, 3]).buffer });
	});
});
