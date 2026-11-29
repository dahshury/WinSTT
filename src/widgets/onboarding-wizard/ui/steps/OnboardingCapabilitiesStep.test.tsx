import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	fireEvent,
	render,
	screen,
	type RenderResult,
} from "@testing-library/react";
import { mockCommand } from "@test/native";
import { IntlProvider } from "@test/render";
import { DEFAULT_SETTINGS, useSettingsStore } from "@/entities/setting";
import { OnboardingCapabilitiesStep } from "./OnboardingCapabilitiesStep";

let rendered: RenderResult | null = null;

function renderStep(): void {
	rendered = render(
		<IntlProvider>
			<OnboardingCapabilitiesStep />
		</IntlProvider>,
	);
}

beforeEach(() => {
	useSettingsStore.setState({ settings: DEFAULT_SETTINGS });
	mockCommand(
		"settings_snapshot",
		() => ({ revision: 0, settings: DEFAULT_SETTINGS }) as never,
	);
	mockCommand(
		"settings_patch",
		() =>
			({
				applied: true,
				changedSections: ["general"],
				snapshot: { revision: 1, settings: DEFAULT_SETTINGS },
			}) as never,
	);
});

afterEach(() => {
	rendered?.unmount();
	rendered = null;
	useSettingsStore.setState({ settings: DEFAULT_SETTINGS });
});

describe("OnboardingCapabilitiesStep", () => {
	test("renders the dictation demo as an editable textbox", () => {
		renderStep();

		const textbox = screen.getByRole("textbox", { name: "Try it out" });
		textbox.focus();
		fireEvent.change(textbox, { target: { value: "typed here" } });

		expect(document.activeElement).toBe(textbox);
		expect((textbox as HTMLTextAreaElement).value).toBe("typed here");
	});

	test("applies the recording mode immediately while persistence runs", () => {
		renderStep();

		fireEvent.click(screen.getByRole("button", { name: "Toggle" }));

		expect(useSettingsStore.getState().settings.general.recordingMode).toBe(
			"toggle",
		);
	});
});
