import { afterEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { emitNativeEvent, nativeListenerCount } from "@test/native";
import { IntlProvider } from "@test/render";
import { useSettingsStore } from "@/entities/setting";
import { NATIVE_EVENTS } from "@/shared/api/native-events";
import {
	LiveListenSessionCard,
	LiveListenSessionCardView,
} from "./LiveListenSessionCard";

const initialSettings = useSettingsStore.getState().settings;

afterEach(() => {
	cleanup();
	useSettingsStore.setState({ settings: initialSettings });
});

const baseProps = {
	canFinalize: true,
	emptyLabel: "Waiting for speech…",
	finalizeLabel: "Save as entry",
	finalizing: false,
	livePreview: "",
	onFinalize: () => undefined,
	title: "Listening now",
};

describe("LiveListenSessionCardView", () => {
	test("renders committed lines and the in-flight preview", () => {
		const { getByText } = render(
			<LiveListenSessionCardView
				{...baseProps}
				lines={["Speaker 1: hello there", "and welcome"]}
				livePreview="the next sen"
			/>,
		);
		expect(getByText("Speaker 1: hello there")).toBeTruthy();
		expect(getByText("and welcome")).toBeTruthy();
		expect(getByText("the next sen")).toBeTruthy();
	});

	test("shows the waiting placeholder for a silent session", () => {
		const { getByText } = render(
			<LiveListenSessionCardView {...baseProps} lines={[]} />,
		);
		expect(getByText("Waiting for speech…")).toBeTruthy();
	});

	test("finalize button fires only when finalizable", () => {
		const onFinalize = mock(() => undefined);
		const { getByText, rerender } = render(
			<LiveListenSessionCardView
				{...baseProps}
				lines={["hello"]}
				onFinalize={onFinalize}
			/>,
		);
		getByText("Save as entry").closest("button")?.click();
		expect(onFinalize).toHaveBeenCalledTimes(1);

		// No committed lines yet → the button is disabled and inert.
		rerender(
			<LiveListenSessionCardView
				{...baseProps}
				canFinalize={false}
				lines={[]}
				onFinalize={onFinalize}
			/>,
		);
		const button = getByText("Save as entry").closest("button");
		expect(button?.disabled).toBe(true);
		button?.click();
		expect(onFinalize).toHaveBeenCalledTimes(1);
	});
});

describe("LiveListenSessionCard", () => {
	test("renders pushed snapshots and unsubscribes outside Listen mode", async () => {
		useSettingsStore.setState({
			settings: {
				...initialSettings,
				general: { ...initialSettings.general, recordingMode: "listen" },
			},
		});

		render(
			<IntlProvider>
				<LiveListenSessionCard />
			</IntlProvider>,
		);
		expect(nativeListenerCount(NATIVE_EVENTS.LISTEN_SESSION_CHANGED)).toBe(1);

		act(() => {
			emitNativeEvent(NATIVE_EVENTS.LISTEN_SESSION_CHANGED, {
				active: true,
				lines: ["Speaker 1: pushed line"],
				livePreview: "still speaking",
			});
		});
		expect(screen.getByText("Speaker 1: pushed line")).toBeTruthy();
		expect(screen.getByText("still speaking")).toBeTruthy();

		await act(async () => {
			useSettingsStore.setState({
				settings: {
					...initialSettings,
					general: { ...initialSettings.general, recordingMode: "ptt" },
				},
			});
			await Promise.resolve();
		});
		await waitFor(() => {
			expect(nativeListenerCount(NATIVE_EVENTS.LISTEN_SESSION_CHANGED)).toBe(0);
		});
		expect(screen.queryByText("Speaker 1: pushed line")).toBeNull();
	});
});
