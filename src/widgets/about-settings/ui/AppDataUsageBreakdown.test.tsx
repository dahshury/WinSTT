import { describe, expect, test } from "bun:test";
import {
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import { type CommandName, commandCalls, mockCommand } from "@test/native";
import { IntlProvider } from "@test/render";
import type { AppDataUsageEntry } from "@/bindings";
import { AppDataUsageBreakdown } from "./AppDataUsageBreakdown";

const MIB = 1024 * 1024;

/**
 * The breakdown reaches the backend through the generated `commands.*` bindings
 * (`app_data_usage`, `app_data_remove_category`, `history_clear`), faked per test
 * with `mockCommand` and asserted with `commandCalls` (both reset after every
 * test by the `@test/native` harness).
 */
function wasInvoked(name: CommandName): boolean {
	return commandCalls(name).length > 0;
}

/** Deliberately unsorted, and with two empty categories, so the component's own
 *  sort + zero-filter are what the assertions observe. Sizes are exact MiB
 *  multiples so `formatBytes` output is stable to the character. */
const ENTRIES: AppDataUsageEntry[] = [
	{ bytes: 0, key: "logs" },
	{ bytes: 50 * MIB, key: "history" },
	{ bytes: 400 * MIB, key: "stt" },
	{ bytes: 100 * MIB, key: "other" },
	{ bytes: 200 * MIB, key: "tts" },
	{ bytes: 0, key: "dictionary" },
];

function renderBreakdown() {
	return render(
		<IntlProvider>
			<AppDataUsageBreakdown />
		</IntlProvider>,
	);
}

describe("AppDataUsageBreakdown", () => {
	test("lists one row per non-zero category, largest first", async () => {
		mockCommand("app_data_usage", () => ENTRIES);
		renderBreakdown();

		await screen.findByRole("group", { name: "Speech-to-Text models" });
		expect(
			screen.getAllByRole("group").map((row) => row.getAttribute("aria-label")),
		).toEqual([
			"Speech-to-Text models",
			"Text-to-Speech models",
			"Other",
			"Transcription history",
		]);

		// 400 of 750 MiB — the share is computed against the total of ALL
		// entries, including the ones filtered out of the list.
		const stt = screen.getByRole("group", {
			name: "Speech-to-Text models",
		});
		expect(stt.textContent).toContain("400 MB");
		expect(stt.textContent).toContain("53%");
	});

	test("omits categories with no bytes on disk", async () => {
		mockCommand("app_data_usage", () => ENTRIES);
		renderBreakdown();

		await screen.findByRole("group", { name: "Speech-to-Text models" });
		expect(screen.queryByRole("group", { name: "Logs" })).toBeNull();
		expect(screen.queryByRole("group", { name: "Dictionary" })).toBeNull();
	});

	test("saved voices are their own row, removable apart from the models", async () => {
		// They live under the same `tts` folder on disk but are NOT a cache: the
		// clips were recorded or picked by hand, so "remove the TTS models" must
		// not be the gesture that destroys them.
		mockCommand("app_data_usage", () => [
			...ENTRIES,
			{ bytes: 25 * MIB, key: "voices" },
		]);
		mockCommand("app_data_remove_category", () => []);
		renderBreakdown();

		const voices = await screen.findByRole("group", { name: "Voices" });
		expect(voices.textContent).toContain("25 MB");

		fireEvent.click(screen.getByRole("button", { name: "Remove Voices" }));
		expect(await screen.findByText("Remove Voices?")).toBeDefined();
		fireEvent.click(screen.getByRole("button", { name: "Remove" }));

		await waitFor(() => {
			expect(commandCalls("app_data_remove_category")[0]).toEqual(["voices"]);
		});
	});

	test("renders the total through the appDataTotalUsed key", async () => {
		mockCommand("app_data_usage", () => ENTRIES);
		renderBreakdown();

		expect(await screen.findByText("Application data on disk")).toBeDefined();
		// 400 + 200 + 100 + 50 MiB, rendered by `{size} used`.
		expect(screen.getByText("750 MB used")).toBeDefined();
	});

	test("gives the non-removable 'other' category no remove action", async () => {
		mockCommand("app_data_usage", () => ENTRIES);
		renderBreakdown();

		const other = await screen.findByRole("group", { name: "Other" });
		expect(within(other).queryAllByRole("button")).toHaveLength(0);
		// Every other row keeps its own, individually-named action.
		expect(
			screen.getByRole("button", { name: "Remove Speech-to-Text models" }),
		).toBeDefined();
	});

	test("routes a confirmed history removal to historyClear", async () => {
		mockCommand("app_data_usage", () => ENTRIES);
		renderBreakdown();

		fireEvent.click(
			await screen.findByRole("button", {
				name: "Remove Transcription history",
			}),
		);
		expect(
			await screen.findByText("Remove Transcription history?"),
		).toBeDefined();
		// The dialog's confirm is the only control whose accessible name is the
		// bare "Remove"; every row button is named "Remove {category}".
		fireEvent.click(screen.getByRole("button", { name: "Remove" }));

		await waitFor(() => {
			expect(wasInvoked("history_clear")).toBe(true);
		});
		expect(wasInvoked("app_data_remove_category")).toBe(false);
	});

	test("routes every other confirmed removal to removeAppDataCategory", async () => {
		mockCommand("app_data_usage", () => ENTRIES);
		mockCommand("app_data_remove_category", () => []);
		renderBreakdown();

		fireEvent.click(
			await screen.findByRole("button", {
				name: "Remove Speech-to-Text models",
			}),
		);
		expect(
			await screen.findByText("Remove Speech-to-Text models?"),
		).toBeDefined();
		fireEvent.click(screen.getByRole("button", { name: "Remove" }));

		await waitFor(() => {
			expect(commandCalls("app_data_remove_category")[0]).toEqual(["stt"]);
		});
		expect(wasInvoked("history_clear")).toBe(false);
		// The list refreshes itself so the freed space is reflected immediately.
		await waitFor(() => {
			expect(commandCalls("app_data_usage")).toHaveLength(2);
		});
	});

	test("dismissing the confirm dialog removes nothing", async () => {
		mockCommand("app_data_usage", () => ENTRIES);
		renderBreakdown();

		fireEvent.click(
			await screen.findByRole("button", {
				name: "Remove Text-to-Speech models",
			}),
		);
		expect(
			await screen.findByText("Remove Text-to-Speech models?"),
		).toBeDefined();
		fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

		await waitFor(() => {
			expect(screen.queryByText("Remove Text-to-Speech models?")).toBeNull();
		});
		expect(
			wasInvoked("app_data_remove_category") || wasInvoked("history_clear"),
		).toBe(false);
	});

	test("renders nothing while entries are unresolved and when nothing is on disk", async () => {
		mockCommand("app_data_usage", () => []);
		const { container } = renderBreakdown();

		// entries === null: the fetch has not resolved yet.
		expect(container.textContent).toBe("");

		// total === 0: resolved, but every category is empty.
		await waitFor(() => {
			expect(screen.queryAllByRole("group")).toHaveLength(0);
		});
		expect(container.textContent).toBe("");
	});

	test("renders nothing when every reported category is empty", async () => {
		mockCommand("app_data_usage", () => [
			{ bytes: 0, key: "stt" },
			{ bytes: 0, key: "history" },
		]);
		const { container } = renderBreakdown();

		await waitFor(() => {
			expect(screen.queryAllByRole("group")).toHaveLength(0);
		});
		expect(container.textContent).toBe("");
	});

	test("survives a failing app_data_usage read", async () => {
		mockCommand("app_data_usage", () => {
			throw new Error("usage read failed");
		});
		const { container } = renderBreakdown();

		await waitFor(() => {
			expect(container.textContent).toBe("");
		});
	});
});
