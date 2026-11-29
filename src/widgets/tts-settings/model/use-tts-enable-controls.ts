import {
	AiCloud01Icon,
	AiComputerIcon,
	LockIcon,
} from "@hugeicons/core-free-icons";
import { useEffect, useState } from "react";
import type { useTranslations } from "use-intl";
import { DEFAULT_SETTINGS } from "@/entities/setting";
import { useTtsModelPickerStore } from "@/features/tts-model-picker";
import { onTtsUnloadStatus, ttsInstallCancel } from "@/shared/api/ipc-client";
import type { AppSettingsOutput } from "@/shared/config/settings-schema";
import type { SwitcherOption } from "@/shared/ui/switcher";
import { cloudLockFooterText } from "../lib/cloud-gate";
import type { UseCloudTtsVoices } from "./use-cloud-tts-voices";
import { buildTtsEnablePatch } from "./use-tts-install-gate";

type TtsSettings = AppSettingsOutput["tts"];

interface TtsEnableControlsInput {
	cachedLocalModel: string | null;
	cloud: UseCloudTtsVoices;
	cloudAllowed: boolean;
	elevenVerified: boolean;
	enabled: boolean;
	goToIntegrations: (tab: string) => void;
	handleLocalEnabledToggle: (next: boolean) => void;
	hotkey: string;
	isCloud: boolean;
	markWarmupPending: () => void;
	selectedLocalModelCached: boolean;
	tIntegrations: ReturnType<typeof useTranslations<"integrations">>;
	tts: TtsSettings | undefined;
	ttsStatesLoaded: boolean;
	update: (patch: Partial<TtsSettings>) => void;
}

/**
 * The enable toggle, local/cloud source switch, install-cancel and the
 * truthful "freeing memory" lock of the TTS model section. Split out of
 * `useTtsModelSection`, which spreads the result into its flat return shape.
 */
export function useTtsEnableControls({
	cachedLocalModel,
	cloud,
	cloudAllowed,
	elevenVerified,
	enabled,
	goToIntegrations,
	handleLocalEnabledToggle,
	hotkey,
	isCloud,
	markWarmupPending,
	selectedLocalModelCached,
	tIntegrations,
	tts,
	ttsStatesLoaded,
	update,
}: TtsEnableControlsInput) {
	// Truthful "freeing memory" state: the backend emits `tts:unload-status`
	// around the actual session drop (settings disable / cloud switch), and the
	// toggle stays LOCKED until the drop confirms — instead of pretending the
	// memory was freed the instant it flipped. Safety-bounded — the drop is fast.
	const [unloadingLocalModel, setUnloadingLocalModel] = useState(false);
	useEffect(
		() =>
			onTtsUnloadStatus(({ inProgress }) => setUnloadingLocalModel(inProgress)),
		[],
	);
	useEffect(() => {
		if (!unloadingLocalModel) {
			return;
		}
		const id = window.setTimeout(() => setUnloadingLocalModel(false), 15_000);
		return () => window.clearTimeout(id);
	}, [unloadingLocalModel]);

	const handleCancelInstall = (): void => {
		ttsInstallCancel();
		update({ enabled: false });
	};

	const handleEnabledToggle = (next: boolean): void => {
		if (!next) {
			if (isCloud) {
				update({ enabled: false });
				return;
			}
			// Lock in the same click (mirror of `markWarmupPending` on the enable
			// edge): the backend's `tts:unload-status` ping only lands after an
			// IPC round-trip, and until it did the toggle sat interactive and then
			// flashed disabled for the tail of the drop — the turn-OFF flicker.
			// The `inProgress: false` ping (or the 15 s safety bound) releases it.
			// Strictly `source !== "cloud"` — the backend's unload edge keys off
			// the PERSISTED source, so a cloud-source-but-cloud-locked state
			// (frontend-effective local) emits no unload pings at all.
			if (tts?.source !== "cloud") {
				setUnloadingLocalModel(true);
			}
			handleLocalEnabledToggle(false);
			return;
		}
		if (isCloud) {
			update(buildTtsEnablePatch(hotkey, DEFAULT_SETTINGS.tts.hotkey));
			return;
		}
		if (selectedLocalModelCached || !cloudAllowed) {
			handleLocalEnabledToggle(true);
			return;
		}
		if (cachedLocalModel) {
			update({
				...buildTtsEnablePatch(hotkey, DEFAULT_SETTINGS.tts.hotkey),
				model: cachedLocalModel,
			});
			// Same immediate lock as the gate's cached-enable path: this commit
			// starts a local warm-up too, and the toggle must not sit ON and
			// interactive while the first install-status ping is in flight.
			markWarmupPending();
			return;
		}
		if (ttsStatesLoaded) {
			update({
				...buildTtsEnablePatch(hotkey, DEFAULT_SETTINGS.tts.hotkey),
				source: "cloud",
			});
			return;
		}
		handleLocalEnabledToggle(true);
	};

	const handleSourceChange = (next: "local" | "cloud"): void => {
		if (next === "cloud" || !enabled || !cloudAllowed) {
			update({ source: next });
			return;
		}
		if (selectedLocalModelCached) {
			update({ source: "local" });
			return;
		}
		if (cachedLocalModel) {
			update({ source: "local", model: cachedLocalModel });
			return;
		}
		useTtsModelPickerStore.getState().openFor(true, "local");
	};

	const cloudLockFooter = cloudLockFooterText(
		elevenVerified,
		cloud,
		tIntegrations("cloudDisabledHint"),
	);
	const sourceOpts: SwitcherOption<"local" | "cloud">[] = [
		{
			value: "local",
			label: tIntegrations("sourceLocal"),
			icon: AiComputerIcon,
		},
		{
			value: "cloud",
			label: tIntegrations("sourceCloud"),
			icon: AiCloud01Icon,
			disabled: !cloudAllowed,
			...(cloudAllowed
				? {}
				: {
						badgeIcon: LockIcon,
						badgeTooltip: tIntegrations("sourceTooltip"),
						badgeTooltipFooter: cloudLockFooter,
						onBadgeClick: () => goToIntegrations("integrations"),
					}),
		},
	];

	return {
		handleCancelInstall,
		handleEnabledToggle,
		handleSourceChange,
		sourceOpts,
		unloadingLocalModel,
	};
}
