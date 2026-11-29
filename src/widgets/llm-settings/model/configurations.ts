import { z } from "zod";
import { create } from "zustand";
import { useSettingsStore } from "@/entities/setting";
import {
	createTransientNotificationStore,
	type TransientNotificationMeta,
} from "@/shared/lib/create-transient-notification-store";
import { generateId } from "@/shared/lib/generate-id";
import {
	isStringArray,
	writePersistedSelectorState,
} from "@/shared/lib/persisted-selector-state";
import { syncRuleSnapshots } from "./app-profile-rules";
import type {
	LlmConfiguration,
	SavedConfiguration,
} from "./configuration-types";
import {
	loadLegacySeededBuiltinIds,
	seedBuiltinConfigurations,
} from "./builtin-configurations";
import { cloneLlmConfiguration } from "./configuration-matching";
import {
	type ConfigurationDropPlacement,
	llmConfigurationSchema,
	mergeSavedConfigurations,
	parseConfigArray,
	parseSavedConfigurations,
	reorderSavedConfigurations,
	SAVED_CONFIGURATION_VERSION,
} from "./configuration-schema";

export {
	BUILTIN_CONFIGURATIONS,
	DEFAULT_CONFIGURATION_ID,
	seedBuiltinConfigurations,
} from "./builtin-configurations";
export {
	cloneLlmConfiguration,
	configurationsEqual,
	matchConfigurationId,
	matchFullConfigurationId,
	matchPostProcessingProfileId,
	postProcessingPatchFromConfiguration,
	withAvailableLlmProvider,
} from "./configuration-matching";
export {
	mergeSavedConfigurations,
	parseSavedConfigurations,
	reorderSavedConfigurations,
} from "./configuration-schema";

export type {
	LlmConfiguration,
	SavedConfiguration,
} from "./configuration-types";

/** Which saved-configuration mutation failed to reach localStorage. Drives the
 *  toast so a "saved"/"deleted" that never actually persisted is observable
 *  instead of a silent lie. */
export type ConfigurationPersistenceAction =
	| "save"
	| "update"
	| "delete"
	| "reorder";

export interface ConfigurationPersistenceError
	extends TransientNotificationMeta {
	action: ConfigurationPersistenceAction;
}

/**
 * Single-slot notice raised when persisting the saved-configuration list to
 * localStorage fails (quota, disabled storage, serialization). The list still
 * works in-memory for the session, but the write did NOT land — surfaced via a
 * toast so the user isn't told a config was saved when it wasn't.
 */
export const useConfigurationPersistenceErrorStore =
	createTransientNotificationStore<ConfigurationPersistenceError>();

function reportPersistenceFailure(
	action: ConfigurationPersistenceAction,
): void {
	useConfigurationPersistenceErrorStore.getState().show({ action });
}

/** The last config (and the combobox label it was seeded from) the user left
 *  the Playground on. Restored on the next open so the model/tweaks survive
 *  across sessions instead of snapping back to the live dictation config. */
export interface PlaygroundSession {
	config: LlmConfiguration;
	selection: string;
}

// Saved configurations moved from the playground-only key to a neutral one when
// they grew into a shared concept. The legacy key is still read on first load
// (then transparently re-saved under the new key) so configs created before the
// rename aren't lost.
const STORAGE_KEY = "winstt:llm-configurations";
const LEGACY_STORAGE_KEY = "winstt:llm-playground-presets";
const SESSION_KEY = "winstt:llm-playground-session";

/** The store's persisted seed: the resolved list plus the seeded-built-in
 *  bookkeeping that travels with it in ONE key. */
interface ConfigurationsSeed {
	configurations: SavedConfiguration[];
	seededBuiltinIds: string[];
}

/** Parse the primary key, tolerating BOTH the current combined
 *  `{ configurations, seededBuiltinIds }` object and the legacy top-level array
 *  (whose seeded ids lived in a separate key — `seededBuiltinIds: null` signals
 *  that migration). */
function parseStoredPrimary(raw: string | null): {
	configs: SavedConfiguration[];
	seededBuiltinIds: string[] | null;
	repaired: boolean;
} {
	if (!raw) {
		return { configs: [], seededBuiltinIds: null, repaired: false };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		console.warn(
			"[llm-configurations] dropping unparseable saved-configuration blob",
		);
		return { configs: [], seededBuiltinIds: null, repaired: true };
	}
	if (Array.isArray(parsed)) {
		const { configs, repaired } = parseConfigArray(parsed);
		return { configs, seededBuiltinIds: null, repaired };
	}
	if (parsed && typeof parsed === "object") {
		const record = parsed as Record<string, unknown>;
		const { configs, repaired } = parseConfigArray(record["configurations"]);
		const rawSeeded = record["seededBuiltinIds"];
		const seededIdsValid = isStringArray(rawSeeded);
		const seededBuiltinIds = seededIdsValid ? rawSeeded : [];
		return {
			configs,
			seededBuiltinIds,
			repaired: repaired || !seededIdsValid,
		};
	}
	return { configs: [], seededBuiltinIds: null, repaired: true };
}

/** Load saved configurations from localStorage. Returns an empty seed on any
 *  read/parse error — configurations are a non-critical convenience, never
 *  block the UI. Merges the legacy playground-presets key so older presets
 *  remain visible, then seeds any not-yet-seeded built-in configuration. When
 *  the stored value was corrupt/repaired or still in a legacy shape, the healed,
 *  unified blob is written straight back. */
function loadConfigurations(): ConfigurationsSeed {
	try {
		const primary = parseStoredPrimary(localStorage.getItem(STORAGE_KEY));
		const legacy = parseSavedConfigurations(
			localStorage.getItem(LEGACY_STORAGE_KEY),
		);
		const merged = mergeSavedConfigurations(primary.configs, legacy.configs);
		// Seeded ids come from the combined blob when present, else the legacy
		// separate key (one-time migration into the single-source combined key).
		const priorSeeded =
			primary.seededBuiltinIds ?? loadLegacySeededBuiltinIds();
		const seeded = seedBuiltinConfigurations(merged, new Set(priorSeeded));
		const legacyMigrated =
			legacy.configs.length > 0 && merged.length > primary.configs.length;
		// `seededBuiltinIds === null` ⇒ the primary key was still a legacy array,
		// so we rewrite it in the unified shape even if nothing else changed.
		const needsUnify = primary.seededBuiltinIds === null && merged.length > 0;
		if (
			seeded.changed ||
			legacyMigrated ||
			primary.repaired ||
			legacy.repaired ||
			needsUnify
		) {
			persistCombined(seeded.configurations, seeded.seededIds);
		}
		return {
			configurations: seeded.configurations,
			seededBuiltinIds: seeded.seededIds,
		};
	} catch {
		// localStorage unavailable / quota / parse failure — start empty.
		return { configurations: [], seededBuiltinIds: [] };
	}
}

/** Persist the list and its seeded-built-in bookkeeping together in ONE key so
 *  they can never desync: a lost/rewritten seeded set can't resurrect a deleted
 *  built-in, and clearing the list clears the bookkeeping with it (letting a
 *  genuinely empty store re-seed the built-ins). Returns whether the write
 *  landed so callers can surface a failure instead of a silent no-op. */
function persistCombined(
	configurations: readonly SavedConfiguration[],
	seededBuiltinIds: readonly string[],
): boolean {
	return writePersistedSelectorState(STORAGE_KEY, {
		version: SAVED_CONFIGURATION_VERSION,
		configurations,
		seededBuiltinIds,
	});
}

interface ConfigurationsState {
	activeConfigurationId: string | null;
	configurations: SavedConfiguration[];
	moveConfiguration: (
		id: string,
		targetId: string,
		placement: ConfigurationDropPlacement,
	) => void;
	removeConfiguration: (id: string) => void;
	/** Save `config` under `name` and return the new id. */
	saveConfiguration: (name: string, config: LlmConfiguration) => string;
	// Seeded-built-in bookkeeping, carried in state so every mutation persists it
	// atomically alongside the list (single source of truth — see persistCombined).
	seededBuiltinIds: string[];
	setActiveConfiguration: (id: string | null) => void;
	/** Overwrite an existing saved config's content in place (id + name kept) and
	 *  make it active — the "save changes to this preset" path. */
	updateConfiguration: (id: string, config: LlmConfiguration) => void;
}

const initialConfigurationsSeed = loadConfigurations();

/**
 * Single source of truth for saved configurations, shared live across every
 * Configuration combobox (both per-feature tone rows AND the Playground). The
 * list is seeded once from localStorage at store creation and every mutation
 * writes straight back through, so a config saved in one combobox appears in the
 * others immediately. Writes that fail to persist raise a toast via
 * `useConfigurationPersistenceErrorStore` and leave the config un-activated, so
 * the UI never claims a save that never landed.
 */
export const useLlmConfigurationsStore = create<ConfigurationsState>()(
	(set, get) => ({
		activeConfigurationId: null,
		configurations: initialConfigurationsSeed.configurations,
		seededBuiltinIds: initialConfigurationsSeed.seededBuiltinIds,
		saveConfiguration: (name, config) => {
			const id = generateId();
			const entry: SavedConfiguration = {
				id,
				name,
				config: cloneLlmConfiguration(config),
				version: SAVED_CONFIGURATION_VERSION,
			};
			const next = [...get().configurations, entry];
			const ok = persistCombined(next, get().seededBuiltinIds);
			// The entry stays in the in-memory list (usable this session), but it is
			// only marked active/selected when the write actually landed — otherwise
			// the UI would present a "saved & active" preset that vanishes on restart.
			set({
				configurations: next,
				...(ok ? { activeConfigurationId: id } : {}),
			});
			if (!ok) {
				reportPersistenceFailure("save");
			}
			return id;
		},
		setActiveConfiguration: (id) => set({ activeConfigurationId: id }),
		moveConfiguration: (id, targetId, placement) => {
			const next = reorderSavedConfigurations(
				get().configurations,
				id,
				targetId,
				placement,
			);
			const ok = persistCombined(next, get().seededBuiltinIds);
			set({ configurations: next });
			if (!ok) {
				reportPersistenceFailure("reorder");
			}
		},
		removeConfiguration: (id) => {
			const next = get().configurations.filter((c) => c.id !== id);
			const ok = persistCombined(next, get().seededBuiltinIds);
			set({
				configurations: next,
				activeConfigurationId:
					get().activeConfigurationId === id
						? null
						: get().activeConfigurationId,
			});
			if (!ok) {
				reportPersistenceFailure("delete");
			}
			const settings = useSettingsStore.getState();
			const synced = syncRuleSnapshots(
				settings.settings.llm.appProfiles.rules,
				next,
			);
			if (synced.changed) {
				settings.updateLlmAppProfiles(synced.rules);
			}
		},
		updateConfiguration: (id, config) => {
			const next = get().configurations.map((c) =>
				c.id === id
					? {
							...c,
							config: cloneLlmConfiguration(config),
							version: SAVED_CONFIGURATION_VERSION,
						}
					: c,
			);
			const ok = persistCombined(next, get().seededBuiltinIds);
			set({
				configurations: next,
				...(ok ? { activeConfigurationId: id } : {}),
			});
			if (!ok) {
				reportPersistenceFailure("update");
			}
			const settings = useSettingsStore.getState();
			const synced = syncRuleSnapshots(
				settings.settings.llm.appProfiles.rules,
				next,
			);
			if (synced.changed) {
				settings.updateLlmAppProfiles(synced.rules);
			}
		},
	}),
);

/**
 * Reconcile an external localStorage write into this webview's cache. Repairs
 * malformed entries, re-seeds only genuinely unseeded built-ins, invalidates a
 * now-missing active id, and refreshes app-profile snapshots that reference an
 * edited/renamed saved configuration.
 */
export function syncConfigurationsFromStorage(raw: string | null): void {
	const current = useLlmConfigurationsStore.getState();
	const primary =
		raw === null
			? {
					configs: [] as SavedConfiguration[],
					repaired: false,
					seededBuiltinIds: [] as string[],
				}
			: parseStoredPrimary(raw);
	const priorSeeded = primary.seededBuiltinIds ?? current.seededBuiltinIds;
	const seeded = seedBuiltinConfigurations(
		primary.configs,
		new Set(priorSeeded),
	);
	const ids = new Set(seeded.configurations.map((entry) => entry.id));
	useLlmConfigurationsStore.setState({
		activeConfigurationId:
			current.activeConfigurationId && ids.has(current.activeConfigurationId)
				? current.activeConfigurationId
				: null,
		configurations: seeded.configurations,
		seededBuiltinIds: seeded.seededIds,
	});

	if (
		raw === null ||
		primary.repaired ||
		primary.seededBuiltinIds === null ||
		seeded.changed
	) {
		persistCombined(seeded.configurations, seeded.seededIds);
	}

	const settings = useSettingsStore.getState();
	const synced = syncRuleSnapshots(
		settings.settings.llm.appProfiles.rules,
		seeded.configurations,
	);
	if (synced.changed) {
		settings.updateLlmAppProfiles(synced.rules);
	}
}

// Cross-window live sync: the saved-configuration list is shared by every
// WinSTT window (same origin ⇒ same localStorage). When another window
// saves/edits/deletes/reorders, mirror the freshly-written value here so open
// comboboxes reflect it live — the same storage-event hand-off the Settings
// deep-link uses. The event fires only in OTHER windows, and the handler never
// re-persists, so there's no write loop.
if (typeof window !== "undefined") {
	window.addEventListener("storage", (event) => {
		if (event.key !== STORAGE_KEY) {
			return;
		}
		syncConfigurationsFromStorage(event.newValue);
	});
}

// The persisted session must carry a runnable config, so unlike the loose
// configuration guard we assert the fields the playground actually reads back
// (provider/model plus the two array slots `cloneLlmConfiguration` maps over).
// A partial/corrupt blob fails the parse and falls back to the live seed.
const playgroundSessionSchema = z.object({
	selection: z.string(),
	config: llmConfigurationSchema,
});

/** Load the last Playground session, or null if none/invalid. */
export function loadPlaygroundSession(): PlaygroundSession | null {
	try {
		const raw = localStorage.getItem(SESSION_KEY);
		if (!raw) {
			return null;
		}
		const parsed = playgroundSessionSchema.safeParse(JSON.parse(raw));
		if (!parsed.success) {
			return null;
		}
		return {
			selection: parsed.data.selection,
			config: parsed.data.config,
		};
	} catch {
		return null;
	}
}

export function savePlaygroundSession(session: PlaygroundSession): void {
	// Non-fatal — the current open still works, only cross-open memory is lost.
	writePersistedSelectorState(SESSION_KEY, session);
}
