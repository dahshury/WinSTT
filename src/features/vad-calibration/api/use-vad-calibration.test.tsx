import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	act,
	type RenderHookResult,
	renderHook,
	waitFor,
} from "@testing-library/react";
import { DEFAULT_SETTINGS, useSettingsStore } from "@/entities/setting";
import { mockCommand } from "@test/native";
import { useVadCalibration } from "./use-vad-calibration";

let audioGetDevicesImpl: () => Promise<
	Array<{ index: number; name: string; isDefault: boolean }>
> = async () => [];

function installDeviceCommandFakes(): void {
	// Mount loads via `audio_list_input_devices`; hot-plug refreshes use
	// `audio_refresh_input_devices`. Serve the same per-test list from both.
	mockCommand(
		"audio_list_input_devices",
		async () => (await audioGetDevicesImpl()) as never,
	);
	mockCommand(
		"audio_refresh_input_devices",
		async () => (await audioGetDevicesImpl()) as never,
	);
}

function freshSettings() {
	return structuredClone(DEFAULT_SETTINGS);
}

beforeEach(() => {
	audioGetDevicesImpl = async () => [];
	installDeviceCommandFakes();
	useSettingsStore.setState({
		settings: freshSettings(),
	});
});

const mountedHooks: RenderHookResult<unknown, unknown>[] = [];

afterEach(() => {
	for (const handle of mountedHooks.splice(0)) {
		act(() => handle.unmount());
	}
	useSettingsStore.setState({ settings: freshSettings() });
	audioGetDevicesImpl = async () => [];
});

function renderHookWithProviders() {
	const handle = renderHook(() => useVadCalibration());
	mountedHooks.push(handle as unknown as RenderHookResult<unknown, unknown>);
	return handle;
}

describe("useVadCalibration — device-switch sync", () => {
	test("seeds live sensitivity from the per-device map when device changes", async () => {
		audioGetDevicesImpl = async () => [
			{ index: 7, name: "USB Mic", isDefault: false },
		];
		useSettingsStore.setState({
			settings: {
				...freshSettings(),
				audio: {
					...freshSettings().audio,
					inputDeviceIndex: 7,
					sileroSensitivity: 0.4,
					sileroSensitivityByDeviceName: { "USB Mic": 0.62 },
				},
			},
		});

		renderHookWithProviders();
		// Wait for the seed effect.
		await waitFor(() => {
			expect(
				useSettingsStore.getState().settings.audio?.sileroSensitivity,
			).toBe(0.62);
		});
	});

	test("does NOT seed when the per-device entry equals the current live value", async () => {
		audioGetDevicesImpl = async () => [
			{ index: 7, name: "USB Mic", isDefault: false },
		];
		useSettingsStore.setState({
			settings: {
				...freshSettings(),
				audio: {
					...freshSettings().audio,
					inputDeviceIndex: 7,
					sileroSensitivity: 0.55,
					sileroSensitivityByDeviceName: { "USB Mic": 0.55 },
				},
			},
		});

		const before =
			useSettingsStore.getState().settings.audio?.sileroSensitivity;
		renderHookWithProviders();
		await new Promise((r) => setTimeout(r, 30));
		// Unchanged
		expect(useSettingsStore.getState().settings.audio?.sileroSensitivity).toBe(
			before,
		);
	});

	test("does NOT seed when the device is not in the persisted map (uses live baseline)", async () => {
		audioGetDevicesImpl = async () => [
			{ index: 4, name: "Built-in Microphone", isDefault: true },
		];
		useSettingsStore.setState({
			settings: {
				...freshSettings(),
				audio: {
					...freshSettings().audio,
					inputDeviceIndex: 4,
					sileroSensitivity: 0.4,
					sileroSensitivityByDeviceName: { "Some Other Mic": 0.7 },
				},
			},
		});
		renderHookWithProviders();
		await new Promise((r) => setTimeout(r, 30));
		// Live baseline untouched — no per-device override applies.
		expect(useSettingsStore.getState().settings.audio?.sileroSensitivity).toBe(
			0.4,
		);
	});
});
