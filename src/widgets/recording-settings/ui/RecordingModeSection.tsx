import { LockIcon, RecordIcon } from "@hugeicons/core-free-icons";
import type { ReactNode } from "react";
import { useTranslations } from "use-intl";
import {
	DEFAULT_SETTINGS,
	SettingField,
	SettingResetButton,
	SettingSection,
} from "@/entities/setting";
import { useModeTransitionPending } from "@/features/recording-mode-transition";
import { ShortcutHint } from "@/features/shortcut-reveal";
import {
	settingsSave,
	type WakewordModelStatusPayload,
} from "@/shared/api/ipc-client";
import { listenModeSupport } from "@/shared/lib/host-platform";
import { CreatableCombobox } from "@/shared/ui/creatable-combobox";
import { PendingBadge } from "@/shared/ui/pending";
import { Slider } from "@/shared/ui/slider";
import { Switcher, type SwitcherOption } from "@/shared/ui/switcher";
import { Toggle } from "@/shared/ui/toggle";
import {
	buildWakeWordItems,
	buildRecordingModeOptions,
	isLowerAccuracyWakeWord,
	normalizeWakeWordPhrase,
	presetIdForWakePhrase,
	reconcileCustomWakeWords,
	recordingModePatch,
	SENSITIVITY_STEPS,
	sensitivityFromIndex,
	sensitivityToIndex,
	wakeWordFromItemId,
	wakeWordValueToItemId,
} from "../lib/recording-settings-helpers";
import {
	type AudioSettings,
	type AudioT,
	type GeneralSettings,
	type GeneralT,
	type UpdateAudioFn,
	type UpdateGeneralFn,
	WAKEWORD_MODEL_DISABLED_REASON,
	SILENCE_STOP_MAX_SECONDS,
	SILENCE_STOP_MIN_SECONDS,
	SILENCE_STOP_STEP_SECONDS,
	roundSilenceStopSeconds,
} from "./recording-settings-types";
import { WakewordDownloadProgress } from "./WakewordDownload";

interface ManualToggleStopControlProps {
	enabled: boolean;
	t: GeneralT;
	update: UpdateGeneralFn;
}

// "Stop only on hotkey press" — surfaces under the toggle-mode option only.
// Flips silence_endpoint_enabled and silence_timing off on the server so a
// toggle-mode session runs continuously from first press to second press,
// fixing the mid-speech cutoff users hit when their voice goes soft.
function ManualToggleStopControl({
	enabled,
	t,
	update,
}: ManualToggleStopControlProps): ReactNode {
	return (
		<SettingField
			isDefault={enabled === DEFAULT_SETTINGS.general.manualToggleStop}
			label={t("manualToggleStop")}
			labelAddon={
				<Toggle
					aria-label={t("manualToggleStop")}
					checked={enabled}
					onCheckedChange={(v) => update({ manualToggleStop: v })}
				/>
			}
			onReset={() =>
				update({ manualToggleStop: DEFAULT_SETTINGS.general.manualToggleStop })
			}
			tooltip={t("manualToggleStopTooltip")}
		/>
	);
}

interface ToggleSilenceStopControlProps {
	audio: AudioSettings | undefined;
	t: AudioT;
	update: UpdateAudioFn;
}

function ToggleSilenceStopControl({
	audio,
	t,
	update,
}: ToggleSilenceStopControlProps): ReactNode {
	const value =
		audio?.postSpeechSilenceDuration ??
		DEFAULT_SETTINGS.audio.postSpeechSilenceDuration;
	return (
		<SettingField
			isDefault={value === DEFAULT_SETTINGS.audio.postSpeechSilenceDuration}
			label={t("postSpeechSilence")}
			onReset={() =>
				update({
					postSpeechSilenceDuration:
						DEFAULT_SETTINGS.audio.postSpeechSilenceDuration,
				})
			}
			tooltip={t("postSpeechSilenceTooltip")}
		>
			<Slider
				aria-label={t("postSpeechSilence")}
				formatValue={(v) => `${v.toFixed(1)}s`}
				max={SILENCE_STOP_MAX_SECONDS}
				min={SILENCE_STOP_MIN_SECONDS}
				onChange={(v) =>
					update({ postSpeechSilenceDuration: roundSilenceStopSeconds(v) })
				}
				step={SILENCE_STOP_STEP_SECONDS}
				value={value}
			/>
		</SettingField>
	);
}

interface ListenCaptureMicrophoneControlProps {
	enabled: boolean;
	t: GeneralT;
	update: UpdateGeneralFn;
}

// "Also transcribe my microphone" — surfaces under the listen-mode option
// only. Mixes the mic into the loopback stream on the backend so a meeting's
// transcript covers both the remote side and the user's own speech.
function ListenCaptureMicrophoneControl({
	enabled,
	t,
	update,
}: ListenCaptureMicrophoneControlProps): ReactNode {
	return (
		<SettingField
			isDefault={enabled === DEFAULT_SETTINGS.general.listenCaptureMicrophone}
			label={t("listenCaptureMicrophone")}
			labelAddon={
				<Toggle
					aria-label={t("listenCaptureMicrophone")}
					checked={enabled}
					onCheckedChange={(v) => update({ listenCaptureMicrophone: v })}
				/>
			}
			onReset={() =>
				update({
					listenCaptureMicrophone:
						DEFAULT_SETTINGS.general.listenCaptureMicrophone,
				})
			}
			tooltip={t("listenCaptureMicrophoneTooltip")}
		/>
	);
}

interface WakeWordControlProps {
	customWakeWords: readonly string[];
	disabled?: boolean;
	t: GeneralT;
	update: UpdateGeneralFn;
	value: string;
}

function WakeWordControl({
	customWakeWords,
	disabled = false,
	t,
	value,
	update,
}: WakeWordControlProps): ReactNode {
	const tGeneral = useTranslations("general");
	const savedCustomWakeWords = reconcileCustomWakeWords(value, customWakeWords);
	const selectedItemId = wakeWordValueToItemId(value);
	const lowerAccuracy = isLowerAccuracyWakeWord(value);
	const handleSelect = (id: string) => {
		const nextWakeWord = wakeWordFromItemId(id);
		update({
			wakeWord: nextWakeWord,
			customWakeWords: reconcileCustomWakeWords(
				nextWakeWord,
				savedCustomWakeWords,
			),
		});
	};
	const handleCreate = (raw: string) => {
		const phrase = normalizeWakeWordPhrase(raw);
		if (!phrase) {
			return;
		}
		const preset = presetIdForWakePhrase(phrase);
		if (preset) {
			update({ wakeWord: preset, customWakeWords: savedCustomWakeWords });
			return;
		}
		update({
			wakeWord: phrase,
			customWakeWords: reconcileCustomWakeWords(phrase, [
				...savedCustomWakeWords,
				phrase,
			]),
		});
	};
	const handleDelete = (id: string) => {
		const phrase = wakeWordFromItemId(id);
		const nextCustomWakeWords = savedCustomWakeWords.filter(
			(word) => word !== phrase,
		);
		update({
			customWakeWords: nextCustomWakeWords,
			...(normalizeWakeWordPhrase(value) === phrase
				? { wakeWord: DEFAULT_SETTINGS.general.wakeWord }
				: {}),
		});
	};
	const isDefault =
		value === DEFAULT_SETTINGS.general.wakeWord &&
		savedCustomWakeWords.length === 0;
	return (
		<SettingField
			isDefault={isDefault}
			label={t("wakeWord")}
			layout="row"
			onReset={() =>
				update({
					wakeWord: DEFAULT_SETTINGS.general.wakeWord,
					customWakeWords: DEFAULT_SETTINGS.general.customWakeWords,
				})
			}
			disabled={disabled}
			disabledReason={WAKEWORD_MODEL_DISABLED_REASON}
			tooltip={t("wakeWordTooltip")}
		>
			<CreatableCombobox
				className="w-full sm:w-64"
				createLabel={(phrase) => tGeneral("wakeWordCustomSave", { phrase })}
				deleteAriaLabel={tGeneral("wakeWordCustomDelete")}
				disabled={disabled}
				emptyLabel={tGeneral("wakeWordCustomEmpty")}
				items={buildWakeWordItems(savedCustomWakeWords, value)}
				onCreate={handleCreate}
				onDelete={handleDelete}
				onSelect={handleSelect}
				placeholder={tGeneral("wakeWordPlaceholder")}
				value={selectedItemId}
			/>
			{lowerAccuracy ? (
				<p className="mt-1 text-body-sm text-warning">
					{t("wakeWordCustomLowerAccuracy")}
				</p>
			) : null}
		</SettingField>
	);
}

interface WakeWordSensitivityControlProps {
	disabled?: boolean;
	t: GeneralT;
	update: UpdateGeneralFn;
	value: number;
}

function WakeWordSensitivityControl({
	disabled = false,
	t,
	value,
	update,
}: WakeWordSensitivityControlProps): ReactNode {
	return (
		<SettingField
			isDefault={value === DEFAULT_SETTINGS.general.wakeWordSensitivity}
			label={t("wakeWordSensitivity")}
			onReset={() =>
				update({
					wakeWordSensitivity: DEFAULT_SETTINGS.general.wakeWordSensitivity,
				})
			}
			disabled={disabled}
			disabledReason={WAKEWORD_MODEL_DISABLED_REASON}
			tooltip={t("wakeWordSensitivityTooltip")}
		>
			<Slider
				aria-label={t("wakeWordSensitivity")}
				disabled={disabled}
				formatValue={(idx) => sensitivityFromIndex(idx).toFixed(2)}
				max={SENSITIVITY_STEPS}
				min={0}
				onChange={(idx) =>
					update({ wakeWordSensitivity: sensitivityFromIndex(idx) })
				}
				step={1}
				value={sensitivityToIndex(value)}
			/>
		</SettingField>
	);
}

interface WakeWordTimeoutControlProps {
	disabled?: boolean;
	t: GeneralT;
	update: UpdateGeneralFn;
	value: number;
}

function WakeWordTimeoutControl({
	disabled = false,
	t,
	value,
	update,
}: WakeWordTimeoutControlProps): ReactNode {
	return (
		<SettingField
			isDefault={value === DEFAULT_SETTINGS.general.wakeWordTimeout}
			label={t("wakeWordTimeout")}
			onReset={() =>
				update({ wakeWordTimeout: DEFAULT_SETTINGS.general.wakeWordTimeout })
			}
			disabled={disabled}
			disabledReason={WAKEWORD_MODEL_DISABLED_REASON}
			tooltip={t("wakeWordTimeoutTooltip")}
		>
			<Slider
				aria-label={t("wakeWordTimeout")}
				disabled={disabled}
				formatValue={(v) => `${v}s`}
				max={30}
				min={1}
				onChange={(v) => update({ wakeWordTimeout: v })}
				step={1}
				value={value}
			/>
		</SettingField>
	);
}

interface RecordingModeSectionProps {
	audio: AudioSettings | undefined;
	/**
	 * Deferred copy of the recording mode (from `useDeferredValue`). Drives the
	 * mode-CONDITIONAL sub-controls (toggle stop, wake-word controls) so their
	 * mount/unmount lands in the concurrent pass rather than blocking the live
	 * switcher. The switcher `value` and the reset button read `recordingMode`
	 * (live) so the pill and default-state flip the instant the user clicks.
	 */
	contentMode: "ptt" | "toggle" | "listen" | "wakeword";
	general: GeneralSettings | undefined;
	prepareListenMode: () => boolean;
	recordingMode: "ptt" | "toggle" | "listen" | "wakeword";
	requestWakewordDownload: () => void;
	ta: AudioT;
	t: GeneralT;
	update: UpdateGeneralFn;
	updateAudio: UpdateAudioFn;
	wakewordEnablePending: boolean;
	wakewordStatus: WakewordModelStatusPayload;
}

// Recording mode is the hero control: the four-way switcher that decides how a
// hotkey starts/stops a session, plus the mode-conditional sub-controls
// (Stop-only-on-hotkey for Toggle, Loopback device for Listen, Wake word +
// Sensitivity + Follow-up timeout for Wake Word). Diarization, mute-system-audio
// and the recording-sound chime moved to Model/Output tabs respectively.
export function RecordingModeSection({
	audio,
	contentMode,
	t,
	ta,
	general,
	recordingMode,
	update,
	updateAudio,
	prepareListenMode,
	requestWakewordDownload,
	wakewordEnablePending,
	wakewordStatus,
}: RecordingModeSectionProps): ReactNode {
	// Listen mode captures speaker/system audio (WASAPI loopback / ScreenCaptureKit
	// / PipeWire monitors). Older macOS lacks the ScreenCaptureKit audio path, so
	// the backend can't feed it — reflect that as a locked, unselectable option
	// with an explanatory badge rather than a mode that silently never records.
	const listenSupport = listenModeSupport();
	const th = useTranslations("hotkey");
	// A committed mode change whose model is still loading. Every segment locks —
	// not just the one being switched to: re-picking the previous mode mid-load
	// would tear down a load the next press is about to need again, and the
	// backend is already ignoring the transcribe hotkey for the same window. The
	// spinner badge (the same primitive the post-processing preset toggles use) is
	// what says the control is briefly inert rather than broken.
	const modeTransition = useModeTransitionPending();
	const recordingModeOptions: readonly SwitcherOption<
		"ptt" | "toggle" | "listen" | "wakeword"
	>[] = buildRecordingModeOptions(t).map((opt) => {
		if (modeTransition.isPending) {
			return { ...opt, disabled: true };
		}
		return opt.value === "listen" && !listenSupport.supported
			? {
					...opt,
					disabled: true,
					badgeIcon: LockIcon,
					...(listenSupport.reason
						? { badgeTooltip: listenSupport.reason }
						: {}),
				}
			: opt;
	});
	const manualToggleStop = general?.manualToggleStop ?? false;
	const wakewordControlsLocked =
		!wakewordStatus.available &&
		(wakewordStatus.downloading || contentMode === "wakeword");
	const showWakewordDownloadProgress =
		!wakewordStatus.available &&
		(wakewordEnablePending ||
			wakewordStatus.downloading ||
			wakewordStatus.phase === "paused" ||
			!!wakewordStatus.error);
	const handleRecordingModeChange = (
		value: "ptt" | "toggle" | "listen" | "wakeword",
	) => {
		// Belt-and-braces next to the disabled options: a keyboard or programmatic
		// select must not queue a second switch behind the one still loading.
		if (modeTransition.isPending) {
			return;
		}
		if (
			value === "wakeword" &&
			!wakewordStatus.available &&
			!wakewordStatus.downloading
		) {
			requestWakewordDownload();
			return;
		}
		if (value === "listen" && !listenSupport.supported) {
			// The option is already rendered disabled; guard the value path too so
			// a keyboard/programmatic select can't slip an unsupported mode through.
			return;
		}
		if (value === "listen" && !prepareListenMode()) {
			return;
		}
		const patch = recordingModePatch(value, general?.wakeWord);
		update(patch);
		if (general) {
			void settingsSave({ general: { ...general, ...patch } });
		}
	};
	const handleRecordingModeReset = () => {
		if (modeTransition.isPending) {
			return;
		}
		const patch = recordingModePatch(
			DEFAULT_SETTINGS.general.recordingMode,
			general?.wakeWord,
		);
		update(patch);
		if (general) {
			void settingsSave({ general: { ...general, ...patch } });
		}
	};
	return (
		<SettingSection
			boxed
			divided
			headerAction={
				<SettingResetButton
					isDefault={recordingMode === DEFAULT_SETTINGS.general.recordingMode}
					onReset={handleRecordingModeReset}
				/>
			}
			icon={RecordIcon}
			title={t("recordingMode")}
			// The mode-cycle gesture is "hold the transcribe hotkey, tap Up", so
			// the hint shows that live combo; its gear opens the transcribe row
			// on the Shortcuts tab, which is the binding to change.
			titleAddon={
				<ShortcutHint
					description={th("shortcutCycleMode")}
					extraKey="ArrowUp"
					target="transcribe"
				/>
			}
			tooltip={t("recordingModeTooltip")}
		>
			{/* Hero control — sets the design template for every other
			    interactive group on the tab. Same ElevatedSurface wraps
			    them all so the tab reads as one consistent language. The
			    section header owns this control's tooltip + reset (the tab's
			    page title already says "Recording", so a second in-body
			    label row would just repeat it). */}
			<div className="py-3.5">
				<PendingBadge className="w-full" pending={modeTransition.isPending}>
					<Switcher
						fullWidth
						onChange={handleRecordingModeChange}
						options={recordingModeOptions}
						value={recordingMode}
					/>
				</PendingBadge>
			</div>
			{contentMode !== "wakeword" && showWakewordDownloadProgress ? (
				<WakewordDownloadProgress status={wakewordStatus} />
			) : null}
			{contentMode === "toggle" ? (
				<>
					<ManualToggleStopControl
						enabled={manualToggleStop}
						t={t}
						update={update}
					/>
					{manualToggleStop ? null : (
						<ToggleSilenceStopControl
							audio={audio}
							t={ta}
							update={updateAudio}
						/>
					)}
				</>
			) : null}
			{contentMode === "listen" ? (
				<ListenCaptureMicrophoneControl
					enabled={general?.listenCaptureMicrophone ?? false}
					t={t}
					update={update}
				/>
			) : null}
			{contentMode === "wakeword" ? (
				<>
					<WakeWordControl
						customWakeWords={general?.customWakeWords ?? []}
						disabled={wakewordControlsLocked}
						t={t}
						update={update}
						value={general?.wakeWord ?? ""}
					/>
					<WakewordDownloadProgress status={wakewordStatus} />
					<WakeWordSensitivityControl
						disabled={wakewordControlsLocked}
						t={t}
						update={update}
						value={general?.wakeWordSensitivity ?? 0.6}
					/>
					<WakeWordTimeoutControl
						disabled={wakewordControlsLocked}
						t={t}
						update={update}
						value={general?.wakeWordTimeout ?? 5}
					/>
				</>
			) : null}
		</SettingSection>
	);
}
