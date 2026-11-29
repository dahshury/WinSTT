import { beforeEach, describe, expect, test } from "bun:test";
import {
	act,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import { emitNativeEvent, mockCommand, mockPluginCommand } from "@test/native";
import { IntlProvider } from "@test/render";
import { NATIVE_EVENTS } from "@/shared/api/native-events";
import {
	DEFAULT_SETTINGS,
	useSettingsHydrationStore,
	useSettingsStore,
	useSettingsTabStore,
} from "@/entities/setting";
import { SettingsPage } from "./SettingsPage";

// Resolve the lazy chunks this suite renders before any test timeout or
// animation clock starts. Under the full views suite Bun may otherwise compile
// these modules while a waitFor/rAF assertion is already running.
await Promise.all([
	import("@/widgets/about-settings"),
	import("@/widgets/recording-settings"),
	import("@/widgets/tts-settings"),
]);

function renderSettingsPage() {
	return render(
		<IntlProvider>
			<SettingsPage />
		</IntlProvider>,
	);
}

function settingsShell(): HTMLElement {
	const shell = document.querySelector<HTMLElement>(".settings-window-shell");
	if (!shell) {
		throw new Error("settings shell did not render");
	}
	return shell;
}

async function nextAnimationFrame(): Promise<void> {
	await act(async () => {
		await new Promise((resolve) => requestAnimationFrame(resolve));
	});
}

/** The enter replay commits the closed start state, flushes it, then waits for
 *  a steady frame cadence before flipping to open. Step frames until it opens,
 *  bounded so a replay that never comes still fails the following assertion. */
async function settleOpenAnimation(): Promise<void> {
	for (let frame = 0; frame < 60; frame += 1) {
		await nextAnimationFrame();
		if (settingsShell().className.includes("is-open")) {
			return;
		}
	}
}

/** The initial reveal is gated on the lazy tab panel mounting, so the first
 *  open is only observable once the chunk resolves — poll for it. */
async function waitForOpen(): Promise<void> {
	// Generous timeout: the reveal is gated on a lazy panel mount, and under the
	// full views suite on a loaded CI runner the default 1s can be exceeded while
	// the chunk is still committing. It still resolves the instant it opens.
	await waitFor(
		() => {
			expect(settingsShell().className).toContain("is-open");
		},
		{ timeout: 5000 },
	);
}

/** Fake the self-close command (there is no Tauri runtime in this test) and
 *  return its mock so a test can count close requests. */
function mockCloseSelfWindow() {
	return mockCommand("window_close_self", () => null);
}

describe("SettingsPage", () => {
	beforeEach(() => {
		useSettingsStore.setState({ settings: DEFAULT_SETTINGS, isLoaded: false });
		useSettingsHydrationStore.getState().reset();
		useSettingsTabStore.setState({ activeTab: "recording" });
		// The page reveals on mount only when the native window reports visible.
		mockPluginCommand("plugin:window|is_visible", () => true);
	});

	test("renders without crashing", () => {
		const { container } = renderSettingsPage();
		expect(container).not.toBeNull();
	});

	test("keeps the settings shell visible while backend settings hydrate", () => {
		useSettingsHydrationStore.setState({ error: null, status: "loading" });

		renderSettingsPage();

		expect(screen.getByRole("tab", { name: /recording/i })).toBeDefined();
		expect(
			screen
				.getAllByRole("status")
				.some((status) => status.textContent?.includes("Loading")),
		).toBe(true);
		expect(screen.queryByText("Recording Mode")).toBeNull();
	});

	test("renders settings content when backend settings are unavailable in browser mode", async () => {
		useSettingsStore.setState({ settings: DEFAULT_SETTINGS, isLoaded: true });
		useSettingsHydrationStore.setState({ error: null, status: "unavailable" });

		renderSettingsPage();

		// Same lazy-panel budget as `waitForOpen`: the default 1s is exceeded
		// under the full views suite on a loaded machine.
		expect(
			await screen.findByText("Recording Mode", undefined, { timeout: 5000 }),
		).toBeDefined();
	});

	test("renders settings transfer controls in the About tab", async () => {
		useSettingsStore.setState({ settings: DEFAULT_SETTINGS, isLoaded: true });
		useSettingsHydrationStore.setState({ error: null, status: "unavailable" });
		renderSettingsPage();

		expect(screen.queryByTestId("settings-export-button")).toBeNull();
		expect(screen.queryByTestId("settings-import-button")).toBeNull();
		fireEvent.click(screen.getByRole("tab", { name: /about/i }));

		expect(
			await screen.findByRole(
				"button",
				{ name: "Export settings" },
				{ timeout: 5000 },
			),
		).toBeDefined();
		expect(
			await screen.findByRole(
				"button",
				{ name: "Import settings" },
				{ timeout: 5000 },
			),
		).toBeDefined();
		expect(screen.queryByTestId("settings-update-button")).toBeNull();
	});

	test("requires confirmation before importing settings", async () => {
		useSettingsStore.setState({ settings: DEFAULT_SETTINGS, isLoaded: true });
		useSettingsHydrationStore.setState({ error: null, status: "unavailable" });
		renderSettingsPage();

		fireEvent.click(screen.getByRole("tab", { name: /about/i }));
		fireEvent.click(
			await screen.findByRole("button", { name: "Import settings" }),
		);

		expect(screen.getByText("Restore settings?")).toBeDefined();
		expect(screen.getByText("Restore")).toBeDefined();
	});

	test("surfaces backend hydration errors instead of mounting default-backed panels", () => {
		useSettingsHydrationStore.setState({
			error: "settings backend failed",
			status: "error",
		});

		renderSettingsPage();

		expect(screen.getByRole("alert").textContent).toContain(
			"settings backend failed",
		);
		expect(screen.queryByText("Recording Mode")).toBeNull();
	});

	test("replays the modal open animation after the kept-alive window closes", async () => {
		useSettingsStore.setState({ settings: DEFAULT_SETTINGS, isLoaded: true });
		useSettingsHydrationStore.setState({ error: null, status: "unavailable" });
		document.documentElement.style.setProperty("--modal-close-dur", "1ms");

		try {
			renderSettingsPage();
			await waitForOpen();

			expect(settingsShell().className).toContain("t-modal");
			expect(settingsShell().className).toContain("is-open");

			fireEvent.click(screen.getByRole("button", { name: "Close" }));

			expect(settingsShell().className).toContain("is-closing");

			fireEvent.transitionEnd(settingsShell(), { propertyName: "opacity" });

			expect(settingsShell().className).not.toContain("is-open");
			expect(settingsShell().className).not.toContain("is-closing");

			act(() => {
				window.dispatchEvent(new FocusEvent("focus"));
			});
			await settleOpenAnimation();

			expect(settingsShell().className).toContain("is-open");
		} finally {
			document.documentElement.style.removeProperty("--modal-close-dur");
		}
	});

	test("replays the enter animation on the backend shown event even when the renderer never saw the close", async () => {
		useSettingsStore.setState({ settings: DEFAULT_SETTINGS, isLoaded: true });
		useSettingsHydrationStore.setState({ error: null, status: "unavailable" });
		mockCloseSelfWindow();

		renderSettingsPage();
		await waitForOpen();
		expect(settingsShell().className).toContain("is-open");

		// Age the enter past the freshness window — this models a genuinely
		// STALE `is-open` (a native-only Alt+F4 close the renderer never saw,
		// reopened later), not an enter that just played at show time.
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 650));
		});

		// The backend shown event on the next open must snap back to the
		// start state...
		act(() => {
			emitNativeEvent(NATIVE_EVENTS.SETTINGS_WINDOW_SHOWN);
		});
		expect(settingsShell().className).not.toContain("is-open");

		// ...and then replay the enter transition.
		await settleOpenAnimation();
		expect(settingsShell().className).toContain("is-open");
	});

	test("holds the enter transition through a post-show frame stall, bounded by the settle cap", async () => {
		useSettingsStore.setState({ settings: DEFAULT_SETTINGS, isLoaded: true });
		useSettingsHydrationStore.setState({ error: null, status: "unavailable" });
		mockCloseSelfWindow();
		const realRaf = window.requestAnimationFrame;
		let queued: FrameRequestCallback[] = [];
		// One simulated frame: run everything queued, at the given timestamp.
		const frame = (now: number) =>
			act(() => {
				const callbacks = queued;
				queued = [];
				for (const callback of callbacks) {
					callback(now);
				}
			});
		const replayShown = async () => {
			// Age the previous enter past the freshness window so the shown event
			// replays it (a real reopen after the window was hidden).
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 650));
			});
			act(() => {
				emitNativeEvent(NATIVE_EVENTS.SETTINGS_WINDOW_SHOWN, false);
			});
		};

		try {
			renderSettingsPage();
			await waitForOpen();
			window.requestAnimationFrame = (callback) => {
				queued.push(callback);
				return queued.length;
			};

			// First show after launch: one slow frame, then a steady cadence.
			await replayShown();
			frame(1000); // flushes the start state
			frame(1200); // 200ms stall: the gate must not start the enter here
			frame(1216);
			expect(settingsShell().className).not.toContain("is-open");
			frame(1232); // second consecutive steady interval: start now
			expect(settingsShell().className).toContain("is-open");

			// A cadence that never settles still opens once the cap elapses.
			await replayShown();
			frame(5000);
			frame(5100);
			frame(5200);
			expect(settingsShell().className).not.toContain("is-open");
			frame(5300);
			expect(settingsShell().className).toContain("is-open");
		} finally {
			window.requestAnimationFrame = realRaf;
		}
	});

	test("does not double-play the enter animation when the shown event lands right after the enter started (first open)", async () => {
		useSettingsStore.setState({ settings: DEFAULT_SETTINGS, isLoaded: true });
		useSettingsHydrationStore.setState({ error: null, status: "unavailable" });
		mockCloseSelfWindow();

		renderSettingsPage();
		// The mount-time cold-open reveal just played (in the real app the
		// window is already visible when the lazily-created renderer mounts).
		// The shown event arrives a few ms later — it must YIELD to the
		// in-flight/fresh enter instead of restarting it, or the half-faded
		// card snaps invisible and fades in again (the first-open
		// double-animation flicker).
		await waitForOpen();
		act(() => {
			emitNativeEvent(NATIVE_EVENTS.SETTINGS_WINDOW_SHOWN, false);
		});
		// No restart: the class never leaves "is-open", not even for a frame.
		expect(settingsShell().className).toContain("is-open");
		await settleOpenAnimation();
		expect(settingsShell().className).toContain("is-open");
	});

	test("does not restart the animation when open is re-invoked on an already-open window", async () => {
		useSettingsStore.setState({ settings: DEFAULT_SETTINGS, isLoaded: true });
		useSettingsHydrationStore.setState({ error: null, status: "unavailable" });
		mockCloseSelfWindow();

		renderSettingsPage();
		await waitForOpen();
		expect(settingsShell().className).toContain("is-open");

		// wasVisible=true + steady open (tray click while open) → no replay:
		// the class must never leave "is-open", not even for a frame.
		act(() => {
			emitNativeEvent(NATIVE_EVENTS.SETTINGS_WINDOW_SHOWN, true);
		});
		expect(settingsShell().className).toContain("is-open");
		await settleOpenAnimation();
		expect(settingsShell().className).toContain("is-open");
	});

	test("re-opening mid-close-fade cancels the pending hide and repairs to open", async () => {
		useSettingsStore.setState({ settings: DEFAULT_SETTINGS, isLoaded: true });
		useSettingsHydrationStore.setState({ error: null, status: "unavailable" });
		document.documentElement.style.setProperty("--modal-close-dur", "100ms");
		const closeSelf = mockCloseSelfWindow();

		try {
			renderSettingsPage();
			await waitForOpen();

			fireEvent.click(screen.getByRole("button", { name: "Close" }));
			expect(settingsShell().className).toContain("is-closing");

			// The user re-opens while the fade is running: Rust re-shows the
			// still-visible window and emits wasVisible=true. The pending hide
			// timer MUST be cancelled — otherwise it fires right after and hides
			// the window the user just asked for.
			act(() => {
				emitNativeEvent(NATIVE_EVENTS.SETTINGS_WINDOW_SHOWN, true);
			});
			await settleOpenAnimation();
			expect(settingsShell().className).toContain("is-open");

			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 120));
			});
			expect(closeSelf.mock.calls.length).toBe(0);
			expect(settingsShell().className).toContain("is-open");
		} finally {
			document.documentElement.style.removeProperty("--modal-close-dur");
		}
	});

	test("requests the native hide when the close opacity transition completes", async () => {
		useSettingsStore.setState({ settings: DEFAULT_SETTINGS, isLoaded: true });
		useSettingsHydrationStore.setState({ error: null, status: "unavailable" });
		document.documentElement.style.setProperty("--modal-close-dur", "100ms");
		const closeSelf = mockCloseSelfWindow();

		try {
			renderSettingsPage();
			await waitForOpen();

			fireEvent.click(screen.getByRole("button", { name: "Close" }));
			expect(settingsShell().className).toContain("is-closing");
			expect(closeSelf.mock.calls.length).toBe(0);

			fireEvent.transitionEnd(settingsShell(), { propertyName: "opacity" });
			expect(closeSelf.mock.calls.length).toBe(1);
			expect(settingsShell().className).not.toContain("is-closing");

			// Transform completion and duplicate browser events are harmless.
			fireEvent.transitionEnd(settingsShell(), { propertyName: "transform" });
			fireEvent.transitionEnd(settingsShell(), { propertyName: "opacity" });
			expect(closeSelf.mock.calls.length).toBe(1);
		} finally {
			document.documentElement.style.removeProperty("--modal-close-dur");
		}
	});

	test("falls back to a bounded close when WebView2 drops transitionend", async () => {
		useSettingsStore.setState({ settings: DEFAULT_SETTINGS, isLoaded: true });
		useSettingsHydrationStore.setState({ error: null, status: "unavailable" });
		document.documentElement.style.setProperty("--modal-close-dur", "1ms");
		const closeSelf = mockCloseSelfWindow();

		try {
			renderSettingsPage();
			await waitForOpen();
			fireEvent.click(screen.getByRole("button", { name: "Close" }));

			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 120));
			});
			expect(closeSelf.mock.calls.length).toBe(1);
			expect(settingsShell().className).not.toContain("is-closing");
		} finally {
			document.documentElement.style.removeProperty("--modal-close-dur");
		}
	});

	test("holds the reveal until settings content is ready, then plays the enter animation", async () => {
		// Backend still hydrating: the shown event arrives but the (transparent)
		// window must NOT reveal an empty shell.
		useSettingsStore.setState({ settings: DEFAULT_SETTINGS, isLoaded: false });
		useSettingsHydrationStore.setState({ error: null, status: "loading" });
		mockCloseSelfWindow();

		renderSettingsPage();
		act(() => {
			emitNativeEvent(NATIVE_EVENTS.SETTINGS_WINDOW_SHOWN);
		});
		for (let frame = 0; frame < 6; frame += 1) {
			await nextAnimationFrame();
		}
		expect(settingsShell().className).not.toContain("is-open");

		// Content becomes ready (settings loaded + panel chunk mounts) → the
		// deferred reveal fires on its own, no further event needed.
		act(() => {
			useSettingsStore.setState({
				settings: DEFAULT_SETTINGS,
				isLoaded: true,
			});
			useSettingsHydrationStore.setState({
				error: null,
				status: "unavailable",
			});
		});
		await waitForOpen();
	});
});
