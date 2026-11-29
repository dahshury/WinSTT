import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { IntlProvider } from "@test/render";
import {
	DEFAULT_SETTINGS,
	useSettingsStore,
	useSettingsTabStore,
} from "@/entities/setting";
import { useShortcutRevealStore } from "../model/shortcut-reveal-store";
import { ShortcutHint } from "./ShortcutHint";
import { ShortcutRevealAnchor } from "./ShortcutRevealAnchor";

const originalRaf = window.requestAnimationFrame;
const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;

beforeEach(() => {
	const settings = structuredClone(DEFAULT_SETTINGS);
	settings.hotkey.pushToTalkKey = "LCtrl+LAlt";
	useSettingsStore.setState({ settings });
	useSettingsTabStore.setState({ activeTab: "recording" });
	useShortcutRevealStore.setState({ pending: null });
	window.requestAnimationFrame = (cb: FrameRequestCallback) => {
		cb(0);
		return 0;
	};
});

afterEach(() => {
	window.requestAnimationFrame = originalRaf;
	HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
});

describe("ShortcutHint", () => {
	test("renders the live binding plus the mode-cycle arrow", () => {
		render(
			<IntlProvider>
				<ShortcutHint
					description="Cycle recording mode"
					extraKey="ArrowUp"
					target="transcribe"
				/>
			</IntlProvider>,
		);
		expect(screen.getByText("L Ctrl")).toBeDefined();
		expect(screen.getByText("L Alt")).toBeDefined();
		expect(
			screen.getByLabelText("Cycle recording mode: L Ctrl + L Alt + ↑"),
		).toBeDefined();
	});

	test("shows Not set for an unbound shortcut", () => {
		useSettingsStore.setState((s) => ({
			settings: {
				...s.settings,
				general: { ...s.settings.general, repasteHotkey: "" },
			},
		}));
		render(
			<IntlProvider>
				<ShortcutHint target="repaste" />
			</IntlProvider>,
		);
		expect(screen.getAllByText("Not set").length).toBeGreaterThan(0);
	});

	test("gear switches to the Shortcuts tab and reveals the matching row", () => {
		const scrolled: string[] = [];
		HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
			scrolled.push(this.dataset["shortcutRevealTarget"] ?? "");
		};
		render(
			<IntlProvider>
				<ShortcutHint target="transcribe" />
				<ShortcutRevealAnchor target="repaste">
					<div>repaste row</div>
				</ShortcutRevealAnchor>
				<ShortcutRevealAnchor target="transcribe">
					<div>transcribe row</div>
				</ShortcutRevealAnchor>
			</IntlProvider>,
		);

		act(() => {
			fireEvent.click(screen.getByRole("button", { name: "Change shortcut" }));
		});

		expect(useSettingsTabStore.getState().activeTab).toBe("shortcuts");
		expect(scrolled).toEqual(["transcribe"]);
		expect(useShortcutRevealStore.getState().pending).toBeNull();
		const row = document.querySelector(
			'[data-shortcut-reveal-target="transcribe"]',
		);
		expect(row?.getAttribute("data-shortcut-revealed")).toBe("true");
		expect(
			document
				.querySelector('[data-shortcut-reveal-target="repaste"]')
				?.hasAttribute("data-shortcut-revealed"),
		).toBe(false);
	});
});
