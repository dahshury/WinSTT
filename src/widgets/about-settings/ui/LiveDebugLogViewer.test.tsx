import { describe, expect, test } from "bun:test";
import {
	act,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import { commandCalls, emitNativeEvent, mockCommand } from "@test/native";
import { IntlProvider } from "@test/render";
import { NATIVE_EVENTS } from "@/shared/api/native-events";
import { LiveDebugLogViewer } from "./LiveDebugLogViewer";

interface LogLinePayload {
	level: string;
	message: string;
	target: string;
	timestampMs: number;
}

/** Mirrors the component's own module constants — the cap and the batch window
 *  are not injectable, so the suite has to know them. */
const MAX_LINES = 1000;
const FLUSH_DELAY_MS = 250;

/** U+00B7, the separator inside `liveLogsStatus*`. Spelled as an escape so the
 *  expectations survive any re-encoding of this file. */
const DOT = "\u00b7";

/**
 * The viewer talks to the backend through the generated `commands.*` bindings
 * (`diag_set_log_streaming`, `diag_open_logs_folder`, `diag_save_bundle`),
 * faked per test with `mockCommand`; `diagnostics:log-line` events are driven
 * through the real native-boundary listener with `emitNativeEvent`. The
 * `@test/native` harness resets both after every test.
 */
function emitLogLine(payload: LogLinePayload): void {
	emitNativeEvent(NATIVE_EVENTS.DIAGNOSTICS_LOG_LINE, payload);
}

function installClipboard(): { restore: () => void; writes: string[] } {
	const writes: string[] = [];
	const navigatorObject = globalThis.navigator as unknown as object;
	const previous = Object.getOwnPropertyDescriptor(
		navigatorObject,
		"clipboard",
	);
	Object.defineProperty(navigatorObject, "clipboard", {
		configurable: true,
		value: {
			writeText: (text: string) => {
				writes.push(text);
				return Promise.resolve();
			},
		},
	});
	return {
		restore: () => {
			if (previous) {
				Object.defineProperty(navigatorObject, "clipboard", previous);
			} else {
				Reflect.deleteProperty(navigatorObject, "clipboard");
			}
		},
		writes,
	};
}

/** Streaming toggles resolve the enabled flag back, which is what the component
 *  treats as "the backend agreed". */
function mockStreaming(): void {
	mockCommand("diag_set_log_streaming", (enabled) => enabled);
}

function logLine(message: string, level = "info"): LogLinePayload {
	return { level, message, target: "winstt::test", timestampMs: 0 };
}

function renderViewer() {
	return render(
		<IntlProvider>
			<LiveDebugLogViewer />
		</IntlProvider>,
	);
}

function toolbarButton(name: string): HTMLElement {
	return screen.getByRole("button", { name });
}

function logRegion(): HTMLElement {
	return screen.getByRole("log", { name: "Live debug log output" });
}

/** Click a control and let the component's awaited backend round-trip settle. */
async function click(name: string): Promise<void> {
	await act(async () => {
		fireEvent.click(toolbarButton(name));
		await Promise.resolve();
		await Promise.resolve();
	});
}

/**
 * Let the pending-line batch land. The component's flush timer is armed BEFORE
 * this one and fires after FLUSH_DELAY_MS, so a single slightly longer wait is
 * deterministic — no polling, and no reliance on how many lines are queued.
 */
async function flushBatch(): Promise<void> {
	await act(async () => {
		await new Promise((resolve) => {
			setTimeout(resolve, FLUSH_DELAY_MS + 60);
		});
	});
}

function streamingToggles(): boolean[] {
	return commandCalls("diag_set_log_streaming").map(([enabled]) => enabled);
}

describe("LiveDebugLogViewer", () => {
	test("exposes one toolbar holding stream, buffer and file actions", async () => {
		mockStreaming();
		renderViewer();

		const toolbar = screen.getByRole("toolbar", { name: "Log actions" });
		expect(
			toolbar.querySelector('[data-slot="log-toolbar-separator"]'),
		).not.toBeNull();
		expect(
			Array.from(toolbar.querySelectorAll("button")).map(
				(button) => button.textContent,
			),
		).toEqual(["Start", "Copy", "Clear", "Open folder", "Save Bundle"]);
		await waitFor(() => {
			expect(screen.getByText(`Off ${DOT} 0 lines`)).toBeDefined();
		});
	});

	test("Start enables backend streaming and reports the live status", async () => {
		mockStreaming();
		renderViewer();

		await click("Start");

		expect(streamingToggles()).toEqual([true]);
		expect(screen.getByText(`Live ${DOT} 0 lines`)).toBeDefined();
		// Start is replaced by the pause/stop pair once the stream is live.
		expect(screen.queryByRole("button", { name: "Start" })).toBeNull();
		expect(toolbarButton("Pause")).toBeDefined();
		expect(toolbarButton("Stop")).toBeDefined();
	});

	test("Pause and Resume toggle the backend gate and the status label", async () => {
		mockStreaming();
		renderViewer();

		await click("Start");
		await click("Pause");

		expect(streamingToggles()).toEqual([true, false]);
		expect(screen.getByText(`Paused ${DOT} 0 lines`)).toBeDefined();
		expect(toolbarButton("Resume")).toBeDefined();

		await click("Resume");

		expect(streamingToggles()).toEqual([true, false, true]);
		expect(screen.getByText(`Live ${DOT} 0 lines`)).toBeDefined();
		expect(toolbarButton("Pause")).toBeDefined();
	});

	test("Stop disables streaming and returns the toolbar to Start", async () => {
		mockStreaming();
		renderViewer();

		await click("Start");
		await click("Stop");

		expect(streamingToggles()).toEqual([true, false]);
		expect(screen.getByText(`Off ${DOT} 0 lines`)).toBeDefined();
		expect(toolbarButton("Start")).toBeDefined();
		expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
	});

	test("renders incoming diagnostics:log-line events into the log region", async () => {
		mockStreaming();
		renderViewer();
		await click("Start");

		expect(logRegion().textContent).toContain(
			"Start streaming to see new diagnostic lines.",
		);

		act(() => {
			emitLogLine(logLine("first captured line"));
			emitLogLine(logLine("second captured line", "warn"));
		});
		await flushBatch();

		const region = logRegion();
		expect(region.textContent).toContain("first captured line");
		expect(region.textContent).toContain("second captured line");
		expect(region.textContent).toContain("[winstt::test]");
		expect(screen.getByText(`Live ${DOT} 2 lines`)).toBeDefined();
	});

	test("caps the rendered buffer at MAX_LINES across batches", async () => {
		mockStreaming();
		renderViewer();
		await click("Start");

		// Fill the buffer exactly to the cap first, so the NEXT batch is what
		// forces the eviction (this is the `appendCapped` path).
		act(() => {
			emitLogLine(logLine("OLDEST-LINE"));
			for (let index = 0; index < MAX_LINES - 1; index += 1) {
				emitLogLine(logLine(`filler-${index}`));
			}
		});
		await flushBatch();
		expect(logRegion().querySelectorAll(":scope > div")).toHaveLength(
			MAX_LINES,
		);
		expect(logRegion().textContent).toContain("OLDEST-LINE");

		act(() => {
			emitLogLine(logLine("NEWEST-LINE"));
		});
		await flushBatch();

		const region = logRegion();
		expect(region.querySelectorAll(":scope > div")).toHaveLength(MAX_LINES);
		expect(region.textContent).toContain("NEWEST-LINE");
		expect(region.textContent).not.toContain("OLDEST-LINE");
	});

	test("caps a single oversized batch at MAX_LINES", async () => {
		mockStreaming();
		renderViewer();
		await click("Start");

		// One burst larger than the cap: the pending queue trims itself before
		// it is ever committed, so the surplus never reaches the DOM.
		act(() => {
			emitLogLine(logLine("OLDEST-LINE"));
			for (let index = 0; index < MAX_LINES - 1; index += 1) {
				emitLogLine(logLine(`filler-${index}`));
			}
			emitLogLine(logLine("NEWEST-LINE"));
		});
		await flushBatch();

		const region = logRegion();
		expect(region.querySelectorAll(":scope > div")).toHaveLength(MAX_LINES);
		expect(region.textContent).toContain("NEWEST-LINE");
		expect(region.textContent).not.toContain("OLDEST-LINE");
	});

	test("Copy is inert until there are lines, then writes them to the clipboard", async () => {
		mockStreaming();
		const clipboard = installClipboard();
		try {
			renderViewer();
			await click("Start");

			expect((toolbarButton("Copy") as HTMLButtonElement).disabled).toBe(true);
			fireEvent.click(toolbarButton("Copy"));
			expect(clipboard.writes).toHaveLength(0);

			act(() => {
				emitLogLine(logLine("copy me", "error"));
			});
			await flushBatch();

			expect((toolbarButton("Copy") as HTMLButtonElement).disabled).toBe(false);
			await act(async () => {
				fireEvent.click(toolbarButton("Copy"));
				await Promise.resolve();
			});

			expect(clipboard.writes).toHaveLength(1);
			expect(clipboard.writes[0]).toContain("ERROR [winstt::test] copy me");
			expect(toolbarButton("Copied")).toBeDefined();
		} finally {
			clipboard.restore();
		}
	});

	test("Clear empties the output and then disables itself", async () => {
		mockStreaming();
		renderViewer();
		await click("Start");

		act(() => {
			emitLogLine(logLine("about to be cleared"));
		});
		await flushBatch();
		expect(logRegion().textContent).toContain("about to be cleared");

		await act(async () => {
			fireEvent.click(toolbarButton("Clear"));
		});

		const region = logRegion();
		expect(region.textContent).not.toContain("about to be cleared");
		expect(region.textContent).toContain(
			"Start streaming to see new diagnostic lines.",
		);
		expect((toolbarButton("Clear") as HTMLButtonElement).disabled).toBe(true);
		expect(screen.getByText(`Live ${DOT} 0 lines`)).toBeDefined();
	});

	test("Open folder and Save Bundle each invoke their own command", async () => {
		mockStreaming();
		mockCommand("diag_open_logs_folder", () => ({
			ok: true,
			path: "C:\\logs",
		}));
		mockCommand("diag_save_bundle", () => ({
			ok: true,
			path: "C:\\winstt-diag.zip",
		}));
		renderViewer();

		await click("Open folder");
		expect(commandCalls("diag_open_logs_folder").length > 0).toBe(true);
		expect(commandCalls("diag_save_bundle").length > 0).toBe(false);

		await click("Save Bundle");
		expect(commandCalls("diag_save_bundle").length > 0).toBe(true);

		await waitFor(() => {
			expect(screen.queryByRole("alert")).toBeNull();
		});
	});

	test("a cancelled save-bundle dialog is not an error", async () => {
		mockStreaming();
		// The user dismissed the OS save dialog: ok:false, but cancelled.
		mockCommand("diag_save_bundle", () => ({ cancelled: true, ok: false }));
		renderViewer();

		await click("Save Bundle");
		await waitFor(() => {
			expect((toolbarButton("Save Bundle") as HTMLButtonElement).disabled).toBe(
				false,
			);
		});

		expect(screen.queryByRole("alert")).toBeNull();
	});

	test("a failed file action surfaces an accessible alert", async () => {
		mockStreaming();
		mockCommand("diag_open_logs_folder", () => ({
			error: "log directory is unreachable",
			ok: false,
		}));
		renderViewer();

		await click("Open folder");

		const alert = await screen.findByRole("alert");
		expect(alert.textContent).toBe("log directory is unreachable");
		// The failing button frees itself again; its sibling was never blocked.
		expect((toolbarButton("Open folder") as HTMLButtonElement).disabled).toBe(
			false,
		);
		expect((toolbarButton("Save Bundle") as HTMLButtonElement).disabled).toBe(
			false,
		);
	});

	test("unmounting while live disables backend streaming", async () => {
		mockStreaming();
		const view = renderViewer();
		await click("Start");
		expect(streamingToggles()).toEqual([true]);

		await act(async () => {
			view.unmount();
			await Promise.resolve();
		});

		expect(streamingToggles()).toEqual([true, false]);
	});

	test("unmounting while stopped does not touch the backend gate again", async () => {
		mockStreaming();
		const view = renderViewer();
		await click("Start");
		await click("Stop");
		expect(streamingToggles()).toEqual([true, false]);

		await act(async () => {
			view.unmount();
			await Promise.resolve();
		});

		expect(streamingToggles()).toEqual([true, false]);
	});
});
