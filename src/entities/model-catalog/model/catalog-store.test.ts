import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	commandCalls,
	mockCommand,
	simulateNoNativeRuntime,
} from "@test/native";
import { ModelFamilySchema } from "@/shared/api/schema.zod";

// The real catalog-store routes `fetchModelCatalog` → the generated
// `stt_list_models` command (the STT catalog is pulled, never pushed). Serve
// this suite's data through a fake of that command (re-installed per test — the
// harness clears fakes).
let catalogPayload: unknown[] = [];

function installCatalogCommandFake(): void {
	catalogPayload = [];
	mockCommand("stt_list_models", () => catalogPayload as never);
}

function fetchInvokeCount(): number {
	return commandCalls("stt_list_models").length;
}

const { useCatalogStore, initCatalogStore, _resetCatalogStoreInitForTests } =
	await import("./catalog-store");

const INITIAL_CATALOG_STATE = useCatalogStore.getInitialState();

const validRaw = {
	id: "tiny",
	display_name: "Tiny",
	family: "whisper",
	languages: ["en", "fr"],
	supports_language_detection: true,
	size_label: "39M",
	supports_realtime: true,
	preview_capable: true,
	native_streaming: false,
	final_reuse_safe: false,
	onnx_model_name: null,
	description: "Smallest whisper",
};

const invalidRaw = {
	id: "broken",
	displayName: "no snake case",
};

beforeEach(() => {
	_resetCatalogStoreInitForTests();
	installCatalogCommandFake();
	useCatalogStore.setState({ models: [], isLoaded: false });
});

afterEach(() => {
	_resetCatalogStoreInitForTests();
});

describe("useCatalogStore.setModels", () => {
	test("validates raw input via zod and maps snake_case to camelCase", () => {
		useCatalogStore.getState().setModels([validRaw]);
		const state = useCatalogStore.getState();
		expect(state.models).toHaveLength(1);
		expect(state.models[0]?.id).toBe("tiny");
		expect(state.models[0]?.displayName).toBe("Tiny");
		expect(state.models[0]?.supportsLanguageDetection).toBe(true);
		expect(state.models[0]?.sizeLabel).toBe("39M");
		expect(state.models[0]?.previewCapable).toBe(true);
		expect(state.models[0]?.nativeStreaming).toBe(false);
		expect(state.models[0]?.finalReuseSafe).toBe(false);
		expect(state.isLoaded).toBe(true);
	});

	test("strips native streaming latency tokens out of display names", () => {
		useCatalogStore.getState().setModels([
			{
				...validRaw,
				id: "streaming-nemotron-en-1120ms-int8",
				display_name: "Streaming Nemotron 1120ms INT8",
				native_streaming: true,
			},
		]);
		expect(useCatalogStore.getState().models[0]?.displayName).toBe(
			"Streaming Nemotron",
		);
	});

	test("falls back from split preview field to the legacy realtime flag", () => {
		const legacyRaw = {
			...validRaw,
			preview_capable: undefined,
			native_streaming: undefined,
			final_reuse_safe: undefined,
		};
		useCatalogStore.getState().setModels([legacyRaw]);
		const model = useCatalogStore.getState().models[0];
		expect(model?.previewCapable).toBe(true);
		expect(model?.nativeStreaming).toBe(false);
		expect(model?.finalReuseSafe).toBe(false);
	});

	test("silently drops items that fail zod validation", () => {
		useCatalogStore.getState().setModels([validRaw, invalidRaw]);
		const state = useCatalogStore.getState();
		expect(state.models).toHaveLength(1);
		expect(state.models[0]?.id).toBe("tiny");
	});

	test("setModels with empty array still marks isLoaded true", () => {
		useCatalogStore.getState().setModels([]);
		expect(useCatalogStore.getState().isLoaded).toBe(true);
		expect(useCatalogStore.getState().models).toEqual([]);
	});
});

describe("useCatalogStore selectors", () => {
	test("getModel returns the model with matching id, undefined otherwise", () => {
		useCatalogStore.getState().setModels([validRaw]);
		expect(useCatalogStore.getState().getModel("tiny")?.id).toBe("tiny");
		expect(useCatalogStore.getState().getModel("missing")).toBeUndefined();
	});

	test("getFamilies returns unique families", () => {
		useCatalogStore
			.getState()
			.setModels([
				validRaw,
				{ ...validRaw, id: "base", family: "whisper" },
				{ ...validRaw, id: "x", family: "nemo" },
			]);
		const families = useCatalogStore.getState().getFamilies().sort();
		expect(families).toEqual(["nemo", "whisper"].sort());
	});
});

describe("initCatalogStore", () => {
	test("calls fetchModelCatalog", async () => {
		initCatalogStore();
		// Give the async fetchModelCatalog a chance to settle
		await new Promise((r) => setTimeout(r, 0));
		expect(fetchInvokeCount()).toBeGreaterThan(0);
	});

	test("populates store when fetchModelCatalog resolves with non-empty array", async () => {
		catalogPayload = [validRaw];
		useCatalogStore.setState({ models: [], isLoaded: false });
		initCatalogStore();
		await new Promise((r) => setTimeout(r, 0));
		expect(useCatalogStore.getState().models).toHaveLength(1);
	});

	test("does not call setModels when fetchModelCatalog resolves with empty array", async () => {
		catalogPayload = [];
		useCatalogStore.setState({ models: [], isLoaded: false });
		initCatalogStore();
		await new Promise((r) => setTimeout(r, 0));
		// isLoaded remains false because setModels was not called
		expect(useCatalogStore.getState().isLoaded).toBe(false);
	});
});

describe("zod enum guards (mutation guards on enum entries)", () => {
	test.each(ModelFamilySchema.options)("family enum accepts %s", (family) => {
		useCatalogStore.setState({ models: [], isLoaded: false });
		useCatalogStore.getState().setModels([{ ...validRaw, family }]);
		expect(useCatalogStore.getState().models).toHaveLength(1);
		expect(useCatalogStore.getState().models[0]?.family).toBe(family);
	});

	test("family enum rejects unknown values", () => {
		useCatalogStore.setState({ models: [], isLoaded: false });
		useCatalogStore
			.getState()
			.setModels([{ ...validRaw, family: "unknown_family" }]);
		expect(useCatalogStore.getState().models).toHaveLength(0);
	});
});

describe("store initial state (mutation guards)", () => {
	test("initial models is exactly [] (not the Stryker placeholder)", () => {
		// L71 ArrayDeclaration mutates [] to ["Stryker was here"] — would
		// initialize models with one bogus string entry.
		expect(INITIAL_CATALOG_STATE.models).toEqual([]);
		expect(INITIAL_CATALOG_STATE.models).toHaveLength(0);
	});

	test("initial isLoaded is exactly false (not true)", () => {
		// L72 BooleanLiteral mutates `false` to `true` — would lie about load state.
		expect(INITIAL_CATALOG_STATE.isLoaded).toBe(false);
	});
});

describe("catalog-store self-init block (native runtime present)", () => {
	test("fetchModelCatalog is invoked once across repeated inits", async () => {
		initCatalogStore();
		initCatalogStore();
		await new Promise((r) => setTimeout(r, 0));
		expect(fetchInvokeCount()).toBe(1);
	});
});

describe("catalog-store without a native runtime", () => {
	test("initCatalogStore is a no-op in a browser preview", async () => {
		simulateNoNativeRuntime();
		initCatalogStore();
		await new Promise((r) => setTimeout(r, 0));
		expect(fetchInvokeCount()).toBe(0);
		expect(useCatalogStore.getState().isLoaded).toBe(false);
	});
});
