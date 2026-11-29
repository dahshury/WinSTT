import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { type CommandArgs, mockCommand } from "@test/native";
import { IntlProvider } from "@test/render";
import { DEFAULT_SETTINGS, useSettingsStore } from "@/entities/setting";
import {
	useLlmCatalogStore,
	useOllamaLibraryStore,
} from "@/entities/llm-catalog";
import { useModelStateStore } from "@/entities/model-catalog";
import { OnboardingLlmSetupStep } from "./OnboardingLlmSetupStep";

type MockOllamaScanResult = {
	error?: string;
	models: Array<{ modifiedAt?: string; name: string; size?: number }>;
	reachable: boolean;
};

let detectOllamaResult = { installed: false };
let fetchOllamaModelsResult: MockOllamaScanResult = {
	models: [],
	reachable: false,
	error: "IPC unavailable",
};

const LLM_CATALOG_INITIAL = useLlmCatalogStore.getInitialState();
const OLLAMA_LIBRARY_INITIAL = useOllamaLibraryStore.getInitialState();
const MODEL_STATE_INITIAL = useModelStateStore.getInitialState();
const openWindowMock = mock(
	(..._args: CommandArgs<"window_open">): null => null,
);

function freshSettings() {
	return structuredClone(DEFAULT_SETTINGS);
}

function renderStep() {
	return render(
		<IntlProvider>
			<OnboardingLlmSetupStep />
		</IntlProvider>,
	);
}

beforeEach(() => {
	detectOllamaResult = { installed: true };
	fetchOllamaModelsResult = { models: [], reachable: true };
	openWindowMock.mockClear();
	mockCommand("ollama_detect", () => detectOllamaResult as never);
	mockCommand("ollama_refresh_models", () => fetchOllamaModelsResult as never);
	mockCommand("window_open", openWindowMock);
	useSettingsStore.setState({ settings: freshSettings(), isLoaded: true });
	useLlmCatalogStore.setState(LLM_CATALOG_INITIAL, true);
	useOllamaLibraryStore.setState(OLLAMA_LIBRARY_INITIAL, true);
	useModelStateStore.setState(MODEL_STATE_INITIAL, true);
});

afterEach(() => {
	detectOllamaResult = { installed: false };
	fetchOllamaModelsResult = {
		models: [],
		reachable: false,
		error: "IPC unavailable",
	};
	useSettingsStore.setState({ settings: freshSettings(), isLoaded: true });
	useLlmCatalogStore.setState(LLM_CATALOG_INITIAL, true);
	useOllamaLibraryStore.setState(OLLAMA_LIBRARY_INITIAL, true);
	useModelStateStore.setState(MODEL_STATE_INITIAL, true);
});

describe("OnboardingLlmSetupStep", () => {
	test("keeps rendering when Ollama detection resolves as installed", async () => {
		renderStep();

		expect(screen.getByText(/Looking for Ollama/)).toBeDefined();

		await waitFor(() => {
			expect(screen.getByText("Ollama is running locally.")).toBeDefined();
		});
		expect(screen.getByText("Clean up dictation")).toBeDefined();
		expect(
			screen.getByText(
				"You can finish setup without it and enable LLM cleanup later from Settings.",
			),
		).toBeDefined();
	});

	test("opens the shared detached Ollama picker outside the onboarding window", async () => {
		renderStep();

		await waitFor(() => {
			expect(screen.getByText("Clean up dictation")).toBeDefined();
		});
		fireEvent.click(screen.getByRole("switch", { name: "Clean up dictation" }));

		const trigger = document.querySelector(
			'[data-slot="ollama-model-selector-trigger"]',
		);
		expect(trigger).not.toBeNull();
		if (trigger === null) {
			throw new Error("Expected onboarding Ollama selector trigger");
		}
		fireEvent.click(trigger);

		expect(openWindowMock).toHaveBeenCalledTimes(1);
		expect(openWindowMock.mock.calls[0]).toEqual([
			"model-picker",
			expect.any(Number),
			expect.any(Number),
			expect.any(Number),
			expect.any(Number),
			"llm-ollama",
			"dictation",
			"enable-on-install",
		]);
		expect(screen.queryByRole("listbox")).toBeNull();
	});
});
