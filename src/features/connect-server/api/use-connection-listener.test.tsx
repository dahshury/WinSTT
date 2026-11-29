import { beforeEach, describe, expect, test } from "bun:test";
import { renderHook, waitFor } from "@testing-library/react";
import {
	emitNativeEvent,
	nativeListenerCount,
	simulateNoNativeRuntime,
} from "@test/native";
import { useConnectionStore } from "@/entities/connection";
import { NATIVE_EVENTS } from "@/shared/api/native-events";
import { useConnectionListener } from "./use-connection-listener";

beforeEach(() => {
	useConnectionStore.setState({
		connectionStatus: "disconnected",
		gpuInfo: [],
		serverStatus: "idle",
	});
});

describe("useConnectionListener", () => {
	test("subscribes to connection-change and server-status events", () => {
		renderHook(() => useConnectionListener());
		expect(nativeListenerCount(NATIVE_EVENTS.STT_CONNECTION_CHANGE)).toBe(1);
		expect(nativeListenerCount(NATIVE_EVENTS.STT_SERVER_STATUS)).toBe(1);
	});

	test("seeds connected + running state on mount inside the native runtime", async () => {
		renderHook(() => useConnectionListener());
		await waitFor(() => {
			expect(useConnectionStore.getState().connectionStatus).toBe("connected");
			expect(useConnectionStore.getState().serverStatus).toBe("running");
		});
	});

	test("stays disconnected in a browser preview without the native runtime", async () => {
		simulateNoNativeRuntime();
		renderHook(() => useConnectionListener());
		await Promise.resolve();
		await Promise.resolve();
		expect(useConnectionStore.getState().connectionStatus).toBe("disconnected");
		expect(useConnectionStore.getState().serverStatus).toBe("idle");
	});

	test("connection-change events update the store status", async () => {
		renderHook(() => useConnectionListener());
		// Let the mount-time connection seed settle before driving events.
		await waitFor(() => {
			expect(useConnectionStore.getState().connectionStatus).toBe("connected");
		});
		emitNativeEvent(NATIVE_EVENTS.STT_CONNECTION_CHANGE, { connected: false });
		expect(useConnectionStore.getState().connectionStatus).toBe("disconnected");
		// disconnect also resets serverStatus to idle
		expect(useConnectionStore.getState().serverStatus).toBe("idle");
		emitNativeEvent(NATIVE_EVENTS.STT_CONNECTION_CHANGE, { connected: true });
		expect(useConnectionStore.getState().connectionStatus).toBe("connected");
	});

	test("server-status events update the store serverStatus", () => {
		renderHook(() => useConnectionListener());
		emitNativeEvent(NATIVE_EVENTS.STT_SERVER_STATUS, { status: "running" });
		expect(useConnectionStore.getState().serverStatus).toBe("running");
	});

	test("unmount unsubscribes all listeners", async () => {
		const { unmount } = renderHook(() => useConnectionListener());
		unmount();
		await waitFor(() => {
			expect(nativeListenerCount(NATIVE_EVENTS.STT_CONNECTION_CHANGE)).toBe(0);
			expect(nativeListenerCount(NATIVE_EVENTS.STT_SERVER_STATUS)).toBe(0);
		});
	});
});
