import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, test } from "bun:test";
import { NATIVE_EVENTS } from "./native-events";

// ── Emit-coverage guard (the test that would have caught the prefix-drift bugs) ──
//
// Backend events cross the IPC boundary as raw STRINGS: Rust emits `app.emit(name,
// …)` and the renderer listens through Tauri's event API. tsc CANNOT see across
// this boundary — twice in this repo's history the renderer listened on one
// spelling (`stt:vad-sensitivity-adapted`) while the backend emitted another, and
// the event silently never arrived.
//
// The contract this test enforces:
//   1. Every backend event name is a `pub const NAME: &str = "ns:kebab"` in
//      `src-tauri/src/winstt/event_names.rs`, with NAME = the value upper-snaked.
//   2. No other Rust source spells an event name as a string literal — emit and
//      listen sites go through the consts, so a rename happens in ONE place.
//   3. `NATIVE_EVENTS` mirrors the consts key-for-key: every renderer channel is
//      a backend const (so it is emitted), and every backend const has a
//      renderer channel — or is allowlisted below as Rust-internal / unconsumed.
//   4. Every const is referenced by some Rust source (no dead names).
//   5. Renderer code never listens on a raw string literal; it goes through
//      `NATIVE_EVENTS`.

const HERE = import.meta.dir; // …/src/shared/api
const SRC = join(HERE, "..", "..");
const SRC_TAURI = join(SRC, "..", "src-tauri", "src");
const EVENT_NAMES_RS = join(SRC_TAURI, "winstt", "event_names.rs");

function filesUnder(dir: string, keep: (name: string) => boolean): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir)) {
		const full = join(dir, entry);
		if (statSync(full).isDirectory()) {
			out.push(...filesUnder(full, keep));
		} else if (keep(entry)) {
			out.push(full);
		}
	}
	return out;
}

/** Drop `//` line comments (incl. `///` / `//!` docs) so prose may name events. */
function stripRustComments(source: string): string {
	return source
		.split("\n")
		.map((line) => {
			const idx = line.indexOf("//");
			if (idx === -1) {
				return line;
			}
			// A `//` inside a string literal (URLs) is not a comment start.
			const quotesBefore = (line.slice(0, idx).match(/"/g) ?? []).length;
			return quotesBefore % 2 === 0 ? line.slice(0, idx) : line;
		})
		.join("\n");
}

const upperSnake = (value: string): string =>
	value.replace(/[:-]/g, "_").toUpperCase();

// ── Backend side ─────────────────────────────────────────────────────────────────
const eventNamesSource = readFileSync(EVENT_NAMES_RS, "utf8");
/** const NAME → event value, from the canonical names module. */
const backendConsts = new Map<string, string>(
	[
		...eventNamesSource.matchAll(
			/pub const ([A-Z0-9_]+):\s*&str\s*=\s*"([^"]+)";/g,
		),
	].map((m) => [m[1] ?? "", m[2] ?? ""]),
);
const backendValues = new Set(backendConsts.values());

const rustSources = filesUnder(SRC_TAURI, (n) => n.endsWith(".rs"))
	.filter((f) => f !== EVENT_NAMES_RS)
	.map((f) => ({
		path: relative(SRC_TAURI, f).replaceAll("\\", "/"),
		code: stripRustComments(readFileSync(f, "utf8")),
	}));

// ── Frontend side ───────────────────────────────────────────────────────────────
const nativeEntries = Object.entries(NATIVE_EVENTS);
const renderedValues = new Set<string>(Object.values(NATIVE_EVENTS));

// ── Allowlist ────────────────────────────────────────────────────────────────────
// Backend consts with no renderer channel. Each entry needs a reason.
const BACKEND_EVENTS_WITHOUT_FRONTEND_LISTENER = new Map<string, string>([
	[
		"model:state-changed",
		"consumed by a Rust listener (lib.rs) that refreshes the tray menu",
	],
	[
		"history:update",
		"Rust-internal: HistoryManager → install_history_event_bridge, which fans it out as history:* renderer events",
	],
	[
		"realtime:stabilized",
		"stabilizer output published next to realtime:update; the live-preview pane reads realtime:update only",
	],
	[
		"output:paste-error",
		"real failure signal (every paste path) with no renderer toast yet",
	],
	[
		"recording:error",
		"real failure signal (mic denied / no device) with no renderer surface yet",
	],
]);

describe("native event coverage (renderer listeners ↔ backend emits)", () => {
	test("the extractors find a non-trivial set (guards against a broken regex / moved file)", () => {
		expect(backendConsts.size).toBeGreaterThan(50);
		expect(nativeEntries.length).toBeGreaterThan(50);
		expect(rustSources.length).toBeGreaterThan(100);
	});

	test("every backend const is named after its value (NAME = value upper-snaked)", () => {
		const misnamed = [...backendConsts]
			.filter(([name, value]) => name !== upperSnake(value))
			.map(([name, value]) => `${name} = "${value}"`);
		expect(misnamed).toEqual([]);
	});

	test("no Rust source spells an event name as a literal outside event_names.rs", () => {
		const offenders: string[] = [];
		for (const { path, code } of rustSources) {
			for (const m of code.matchAll(/"([a-z][a-z0-9-]*:[a-z0-9-]+)"/g)) {
				if (m[1] !== undefined && backendValues.has(m[1])) {
					offenders.push(`${path}: "${m[1]}"`);
				}
			}
			// A brand-new event spelled inline at the emit/listen site.
			for (const m of code.matchAll(
				/\.(?:emit|listen|listen_any|once)\(\s*"([a-z][a-z0-9-]*:[a-z0-9-]+)"|\.emit_to\(\s*[^,]+,\s*"([a-z][a-z0-9-]*:[a-z0-9-]+)"/g,
			)) {
				offenders.push(`${path}: inline event "${m[1] ?? m[2]}"`);
			}
		}
		// Use (or add) a const in winstt/event_names.rs instead.
		expect(offenders).toEqual([]);
	});

	test("every backend const is referenced by some Rust source", () => {
		const unused = [...backendConsts.keys()].filter(
			(name) =>
				!rustSources.some(({ code }) => new RegExp(`\\b${name}\\b`).test(code)),
		);
		expect(unused).toEqual([]);
	});

	test("every renderer channel is a backend const with the same key", () => {
		const drift = nativeEntries
			.filter(([key, value]) => backendConsts.get(key) !== value)
			.map(([key, value]) => `${key}: "${value}"`);
		// Non-empty = the renderer listens on a name the backend never emits (the
		// historical prefix-drift bug) or the key diverged from the Rust const.
		expect(drift).toEqual([]);
	});

	test("every backend const has a renderer channel (or is allowlisted)", () => {
		const orphaned = [...backendValues]
			.filter(
				(ev) =>
					!(
						renderedValues.has(ev) ||
						BACKEND_EVENTS_WITHOUT_FRONTEND_LISTENER.has(ev)
					),
			)
			.sort();
		expect(orphaned).toEqual([]);
	});

	test("the allowlist is not stale (every entry is a const without a renderer channel)", () => {
		const stale = [...BACKEND_EVENTS_WITHOUT_FRONTEND_LISTENER.keys()].filter(
			(ev) => !backendValues.has(ev) || renderedValues.has(ev),
		);
		expect(stale).toEqual([]);
	});

	test("renderer code never listens on a raw event-name literal", () => {
		const offenders = filesUnder(SRC, (n) => /\.tsx?$/.test(n))
			.filter((f) => !(/\.test\.tsx?$/.test(f) || f.endsWith("bindings.ts")))
			.filter((f) =>
				/\blisten(?:<[^>]+>)?\(\s*["'`]/.test(readFileSync(f, "utf8")),
			)
			.map((f) => relative(SRC, f).replaceAll("\\", "/"));
		expect(offenders).toEqual([]);
	});
});
