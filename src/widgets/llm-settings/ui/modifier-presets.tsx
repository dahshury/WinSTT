import {
	AiBrain02Icon,
	ArrangeIcon,
	BrushIcon,
	Delete02Icon,
	LanguageSkillIcon,
	Layout01Icon,
	MagicWand01Icon,
	PencilIcon,
	PlusSignIcon,
	StickyNote01Icon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon, type IconSvgElement } from "@hugeicons/react";
import { type ReactNode, useState } from "react";
import {
	type BuiltinPresetEntry,
	type CustomModifier,
	INDEPENDENT_PRESETS,
	PRESETS_WITH_LEVELS,
	type PresetLevel,
	type StandardPresetLevel,
	type TONE_GROUP,
} from "@/entities/llm-catalog";
import {
	supportsTranslateToEnglish,
	useCatalogStore,
} from "@/entities/model-catalog";
import { useSettingsStore } from "@/entities/setting";
import { generateId } from "@/shared/lib/generate-id";
import { findLanguage, TRANSLATION_LANGUAGES } from "@/shared/lib/languages";
import { surfaceClasses, useSurface } from "@/shared/lib/surface";
import { AutoTextarea } from "@/shared/ui/auto-textarea";
import { Button } from "@/shared/ui/button";
import { CheckboxGroup, CheckboxItem } from "@/shared/ui/checkbox-group";
import {
	DialogActionButton,
	DialogBody,
	DialogFooter,
	DialogHeader,
} from "@/shared/ui/dialog";
import { ElevatedSurface } from "@/shared/ui/elevated-surface";
import { FormControl } from "@/shared/ui/form-control";
import { IconButton } from "@/shared/ui/icon-button";
import { InfoTooltip } from "@/shared/ui/info-tooltip";
import { Modal } from "@/shared/ui/modal";
import { ScrollArea } from "@/shared/ui/scroll-area";
import { SearchableSelect } from "@/shared/ui/searchable-select";
import type { SelectOption } from "@/shared/ui/select";
import { Switcher } from "@/shared/ui/switcher";
import { TextField } from "@/shared/ui/text-field";
import { Toggle } from "@/shared/ui/toggle";
import {
	DEFAULT_LEVEL,
	getLevel,
	getTargetLang,
	getToneKey,
	isIndependentEnabled,
	PRESET_LABEL_KEY,
	type PresetCarrier,
	setIndependentLevel,
	setIndependentTargetLang,
	setTone,
	toggleIndependent,
} from "../lib/llm-settings-panel-helpers";
import type { LlmSettingsPanelModel } from "../model/use-llm-settings-panel";
import type { TranslateFn } from "./types";

type IndependentKey = (typeof INDEPENDENT_PRESETS)[number];

const INDEPENDENT_PRESET_ICONS: Readonly<
	Record<IndependentKey, IconSvgElement>
> = {
	summarize: StickyNote01Icon,
	concise: BrushIcon,
	reorder: ArrangeIcon,
	restructure: Layout01Icon,
	rewordForClarity: MagicWand01Icon,
	translate: LanguageSkillIcon,
};

/** i18n keys for each built-in modifier's hover tooltip: a one-line
 *  description plus a tiny before → after example. */
const PRESET_TOOLTIP_KEYS = {
	summarize: {
		desc: "presetSummarizeDesc",
		before: "presetSummarizeExampleBefore",
		after: "presetSummarizeExampleAfter",
	},
	concise: {
		desc: "presetConciseDesc",
		before: "presetConciseExampleBefore",
		after: "presetConciseExampleAfter",
	},
	reorder: {
		desc: "presetReorderDesc",
		before: "presetReorderExampleBefore",
		after: "presetReorderExampleAfter",
	},
	restructure: {
		desc: "presetRestructureDesc",
		before: "presetRestructureExampleBefore",
		after: "presetRestructureExampleAfter",
	},
	rewordForClarity: {
		desc: "presetRewordForClarityDesc",
		before: "presetRewordForClarityExampleBefore",
		after: "presetRewordForClarityExampleAfter",
	},
	translate: {
		desc: "presetTranslateDesc",
		before: "presetTranslateExampleBefore",
		after: "presetTranslateExampleAfter",
	},
} as const satisfies Readonly<
	Record<IndependentKey, { after: string; before: string; desc: string }>
>;

/** Beautified tooltip body for a modifier row: the description up top, then a
 *  framed example card showing the transformation (before → after). Rendered
 *  inside the tooltip popup's SurfaceProvider, so the card sits one surface
 *  step above the popup. */
function ModifierTooltipBody({
	after,
	before,
	desc,
	exampleLabel,
}: {
	after?: string;
	before?: string;
	desc: string;
	exampleLabel: string;
}) {
	const cardLevel = Math.min(useSurface() + 1, 8);
	return (
		<span className="flex w-60 flex-col gap-1.5">
			<span className="text-foreground-secondary">{desc}</span>
			{before && after ? (
				<span
					className={`flex flex-col gap-0.5 rounded-md px-2 py-1.5 ring-1 ring-divider-strong ring-inset ${surfaceClasses(cardLevel)}`}
				>
					<span className="text-[9.5px] text-foreground-muted uppercase tracking-[0.08em]">
						{exampleLabel}
					</span>
					<span className="text-foreground-muted italic" dir="auto">
						“{before}”
					</span>
					<span aria-hidden="true" className="text-accent leading-none">
						↓
					</span>
					<span className="text-foreground" dir="auto">
						“{after}”
					</span>
				</span>
			) : null}
		</span>
	);
}

/** Combobox options for the translate row. The persisted value is the English
 *  name (also the option id), so an unknown/legacy `targetLang` still round-
 *  trips. Code is the badge; native name is appended so speakers recognize
 *  their language regardless of UI locale. */
const LANGUAGE_OPTS: readonly SelectOption[] = TRANSLATION_LANGUAGES.map(
	(l) => ({
		id: l.englishName,
		label:
			l.englishName === l.nativeName
				? l.englishName
				: `${l.englishName} — ${l.nativeName}`,
		badge: l.code.toUpperCase(),
	}),
);

function languageOptsFor(value: string): readonly SelectOption[] {
	// A persisted language no longer in the catalog must still be selectable
	// (and visible) rather than silently snapping to English.
	if (value && !findLanguage(value)) {
		return [{ id: value, label: value }, ...LANGUAGE_OPTS];
	}
	return LANGUAGE_OPTS;
}

// ── Custom-modifier list mutators ─────────────────────────────────────
// Pure, immutable transforms over `dictation.customModifiers`. The id is
// client-generated and stable for the row's lifetime so React keys / patches
// stay anchored while the user edits the name.

/** A blank modifier for the "Add" dialog. Starts unchecked — a modifier
 *  must not enter the system prompt before the user has written and saved
 *  it; the checkbox is ticked deliberately afterwards. */
function makeDraftModifier(): CustomModifier {
	return {
		id: generateId(),
		name: "",
		prompt: "",
		enabled: false,
		levelsEnabled: false,
		level: "medium",
	};
}

/** Insert (new id) or replace (existing id) — the dialog Save path. */
function upsertCustomModifier(
	list: readonly CustomModifier[],
	modifier: CustomModifier,
): CustomModifier[] {
	return list.some((m) => m.id === modifier.id)
		? list.map((m) => (m.id === modifier.id ? modifier : m))
		: [...list, modifier];
}

function patchCustomModifier(
	list: readonly CustomModifier[],
	id: string,
	patch: Partial<CustomModifier>,
): CustomModifier[] {
	return list.map((m) => (m.id === id ? { ...m, ...patch } : m));
}

function removeCustomModifier(
	list: readonly CustomModifier[],
	id: string,
): CustomModifier[] {
	return list.filter((m) => m.id !== id);
}

// Built-in independent presets + custom rows share one scrollable group;
// past this many total rows the group scrolls instead of growing the panel.
const MODIFIER_SCROLL_THRESHOLD = 7;

/** Resting height of the modifier prompt editor, in rows. Five lines reproduces
 *  the 120px floor it used to be pinned to; past that it grows with the prompt
 *  instead of clipping it behind a resize grip. */
const PROMPT_MIN_ROWS = 5;

interface IndependentPresetListProps {
	customModifiers: readonly CustomModifier[];
	levelOpts: ReadonlyArray<{ value: PresetLevel; label: string }>;
	onLevelChange: (
		key: (typeof INDEPENDENT_PRESETS)[number],
		level: PresetLevel,
	) => void;
	onModifierLevelChange: (id: string, level: StandardPresetLevel) => void;
	onModifierRemove: (id: string) => void;
	onModifierSave: (modifier: CustomModifier) => void;
	onModifierToggle: (id: string, enabled: boolean) => void;
	onTargetLangChange: (lang: string) => void;
	onToggle: (
		key: (typeof INDEPENDENT_PRESETS)[number],
		on: boolean,
		level?: PresetLevel,
		targetLang?: string,
	) => void;
	presets: readonly BuiltinPresetEntry[];
	t: TranslateFn;
	tc: TranslateFn;
	/** True when the STT decoder is already translating to English, so the
	 *  built-in "Translate" modifier is force-off and locked (the transcript
	 *  would otherwise be translated twice). Dictation-only. */
	translateLocked?: boolean;
}

interface CustomModifierRowProps {
	index: number;
	levelOpts: ReadonlyArray<{ value: StandardPresetLevel; label: string }>;
	modifier: CustomModifier;
	onEdit: (modifier: CustomModifier) => void;
	onLevelChange: (id: string, level: StandardPresetLevel) => void;
	onRemove: (id: string) => void;
	onToggle: (id: string, enabled: boolean) => void;
	t: TranslateFn;
}

/** One custom-modifier row, rendered inside the shared CheckboxGroup so it
 *  inherits the same selection/hover visuals as the built-in preset rows.
 *  The checkbox is the `enabled` state; the name/prompt/levels are edited in
 *  the modal opened by the pencil button. The Low/Medium/High switcher only
 *  appears when the modifier has levels enabled. */
function CustomModifierRow({
	index,
	levelOpts,
	modifier,
	onEdit,
	onLevelChange,
	onRemove,
	onToggle,
	t,
}: CustomModifierRowProps) {
	return (
		<CheckboxItem
			checked={modifier.enabled}
			index={index}
			label={modifier.name || t("modifierUnnamed")}
			leading={
				<HugeiconsIcon
					aria-hidden="true"
					className="shrink-0 text-foreground"
					icon={AiBrain02Icon}
					size={16}
				/>
			}
			onToggle={() => onToggle(modifier.id, !modifier.enabled)}
			tooltip={
				modifier.prompt ? (
					<ModifierTooltipBody
						desc={modifier.prompt}
						exampleLabel={t("modifierExampleLabel")}
					/>
				) : undefined
			}
			trailing={
				<div className="flex items-center gap-1">
					{modifier.levelsEnabled ? (
						// `size="sm"` keeps the L/M/H control within the row's line-box
						// (no row-height growth vs a modifier without levels); w-52
						// keeps it compact instead of stretching the row.
						<Switcher
							className="w-52"
							fullWidth
							onChange={(v) =>
								onLevelChange(modifier.id, v as StandardPresetLevel)
							}
							options={levelOpts}
							size="sm"
							value={modifier.level ?? DEFAULT_LEVEL}
						/>
					) : null}
					<IconButton
						aria-label={t("modifierEdit")}
						icon={<HugeiconsIcon icon={PencilIcon} size={15} />}
						onClick={() => onEdit(modifier)}
					/>
					<IconButton
						aria-label={t("modifierRemove")}
						icon={<HugeiconsIcon icon={Delete02Icon} size={15} />}
						onClick={() => onRemove(modifier.id)}
					/>
				</div>
			}
		/>
	);
}

interface ModifierDialogProps {
	isEdit: boolean;
	isOpen: boolean;
	modifier: CustomModifier | null;
	onClose: () => void;
	onSave: (modifier: CustomModifier) => void;
	t: TranslateFn;
	tc: TranslateFn;
}

/** Add / edit dialog for a custom modifier: a name, the prompt body, and a
 *  toggle that enables the Low/Medium/High intensity tier. The tier *value*
 *  is chosen on the row's switcher, not here — this toggle only decides
 *  whether the tier exists. `modifier` is a fresh draft (Add) or a copy of an
 *  existing row (Edit); `id` and the persisted `enabled`/`level` flow
 *  straight back through on Save. */
function ModifierDialog({
	isEdit,
	isOpen,
	modifier,
	onClose,
	onSave,
	t,
	tc,
}: ModifierDialogProps) {
	// Seeded once from the initial modifier prop; the parent remounts the
	// dialog with a fresh key when switching rows (Add vs Edit), so re-syncing
	// state from props inside a useEffect would be both redundant and a
	// no-derived-state / cascading-set-state pattern react-doctor flags.
	const [name, setName] = useState(modifier?.name ?? "");
	const [prompt, setPrompt] = useState(modifier?.prompt ?? "");
	const [levelsEnabled, setLevelsEnabled] = useState(
		modifier?.levelsEnabled ?? false,
	);
	// Lift the prompt textarea one step above the popup surface — the same
	// elevation the shared TextField uses — so it reads as an input on the modal
	// rather than a dark inset well (the old hardcoded `bg-surface-1`).
	const inputLevel = Math.min(useSurface() + 1, 8);

	// A modifier needs both a name (its row label) and a prompt body before
	// it can be saved.
	const canSave = name.trim().length > 0 && prompt.trim().length > 0;
	const submit = () => {
		if (!(modifier && canSave)) {
			return;
		}
		// `level` is intentionally preserved from `modifier` (the spread) — the
		// L/M/H value is owned by the row switcher, never set in this dialog.
		onSave({
			...modifier,
			name: name.trim(),
			prompt: prompt.trim(),
			levelsEnabled,
		});
	};

	return (
		<Modal isOpen={isOpen} onClose={onClose}>
			<div className="flex w-[30rem] max-w-[90vw] flex-col">
				<DialogHeader
					closeLabel={tc("close")}
					icon={<HugeiconsIcon icon={MagicWand01Icon} size={15} />}
					onClose={onClose}
					rail
					title={isEdit ? t("modifierEditTitle") : t("modifierAddTitle")}
				/>
				{/* Same hairline-divided, self-padded row column the settings panels
				    use — text inputs stacked, the compact toggle as a one-liner row. */}
				<DialogBody className="flex flex-col divide-y divide-divider">
					<FormControl label={t("modifierName")}>
						<TextField
							id="modifier-name-input"
							onChange={(e) => setName(e.target.value)}
							placeholder={t("modifierNamePlaceholder")}
							value={name}
						/>
					</FormControl>
					<FormControl label={t("modifierPrompt")}>
						<AutoTextarea
							aria-label={t("modifierPrompt")}
							id="modifier-prompt-input"
							minRows={PROMPT_MIN_ROWS}
							onChange={(e) => setPrompt(e.target.value)}
							placeholder={t("modifierPromptPlaceholder")}
							// The dialog body is built OUTSIDE the popup's SurfaceProvider, so
							// the level resolved here is the one to paint with.
							surfaceLevel={inputLevel}
							value={prompt}
						/>
					</FormControl>
					<FormControl
						caption={t("modifierLevelsCaption")}
						label={t("modifierLevels")}
						layout="row"
					>
						<Toggle
							aria-label={t("modifierLevels")}
							checked={levelsEnabled}
							onCheckedChange={setLevelsEnabled}
						/>
					</FormControl>
				</DialogBody>
				<DialogFooter bar>
					<DialogActionButton onClick={onClose} variant="neutral">
						{tc("cancel")}
					</DialogActionButton>
					<DialogActionButton
						disabled={!canSave}
						onClick={submit}
						variant="accent"
					>
						{t("modifierSave")}
					</DialogActionButton>
				</DialogFooter>
			</div>
		</Modal>
	);
}

type IndependentKeyT = (typeof INDEPENDENT_PRESETS)[number];

/** Index persisted presets by key once so per-key level lookups are O(1)
 *  instead of an O(n*m) `.find()` inside the preset loop. */
function indexPresetLevels(
	presets: readonly BuiltinPresetEntry[],
): Map<string, PresetLevel | undefined> {
	const byKey = new Map<string, PresetLevel | undefined>();
	for (const p of presets) {
		byKey.set(p.key, p.level);
	}
	return byKey;
}

/** Seed the local "last-known level" cache from whatever's persisted. */
function seedLevelCache(
	presets: readonly BuiltinPresetEntry[],
): Record<IndependentKeyT, PresetLevel> {
	const levelByKey = indexPresetLevels(presets);
	const cache: Record<string, PresetLevel> = {};
	for (const key of INDEPENDENT_PRESETS) {
		cache[key] = levelByKey.get(key) ?? DEFAULT_LEVEL;
	}
	return cache as Record<IndependentKeyT, PresetLevel>;
}

function IndependentPresetList({
	customModifiers,
	levelOpts,
	onLevelChange,
	onModifierLevelChange,
	onModifierRemove,
	onModifierSave,
	onModifierToggle,
	onTargetLangChange,
	onToggle,
	presets,
	t,
	tc,
	translateLocked,
}: IndependentPresetListProps) {
	// `null` ⇒ dialog closed. A draft (id not in the list) ⇒ Add mode; a copy
	// of an existing row ⇒ Edit mode. The instance is reused; the dialog
	// reseeds its form off `modifier` whenever it (re)opens.
	const [dialogModifier, setDialogModifier] = useState<CustomModifier | null>(
		null,
	);
	const isEditingExisting =
		dialogModifier !== null &&
		customModifiers.some((m) => m.id === dialogModifier.id);

	const closeDialog = () => setDialogModifier(null);
	const handleSave = (modifier: CustomModifier) => {
		onModifierSave(modifier);
		setDialogModifier(null);
	};
	// Remember each preset's last-known level locally so toggling off then on
	// restores the user's previous choice instead of snapping back to medium.
	// Seeded once from whatever's persisted; updated via the row's switcher
	// event handler. We intentionally don't re-sync from `presets` in an
	// effect: every legitimate update flows through `handleLevel` below
	// (which writes both the cache AND the persisted store), so a separate
	// effect that mirrors `presets → cache` would just round-trip the same
	// value and trips no-derived-state / cascading-set-state.
	const [levelCache, setLevelCache] = useState<
		Record<IndependentKeyT, PresetLevel>
	>(() => seedLevelCache(presets));

	// Same toggle-off-then-on memory as `levelCache`, but for the translate
	// row's target language (a single value — only one translate entry can
	// exist). Seeded once; updated via `handleLang` below.
	const [langCache, setLangCache] = useState<string>(() =>
		getTargetLang(presets),
	);

	// Translate must never run "to nothing": enabling it requires a target
	// language. Ticking Translate with no language chosen does NOT commit the
	// enable — it flips into this "pending language" state, which opens the
	// otherwise-disabled picker and shows a hint. Choosing a language then commits
	// the enable; clicking the row again cancels the prompt.
	const [translatePendingLang, setTranslatePendingLang] = useState(false);

	const builtinCount = INDEPENDENT_PRESETS.length;
	const checkedIndices = new Set<number>();
	INDEPENDENT_PRESETS.forEach((key, i) => {
		if (
			isIndependentEnabled(presets, key) &&
			!(key === "translate" && translateLocked)
		) {
			checkedIndices.add(i);
		}
	});
	customModifiers.forEach((m, i) => {
		if (m.enabled) {
			checkedIndices.add(builtinCount + i);
		}
	});

	const standardLevelOpts = levelOpts.filter(
		(option): option is { value: StandardPresetLevel; label: string } =>
			option.value !== "caveman",
	);
	const disabledLevelOpts = levelOpts.map((opt) => ({
		...opt,
		disabled: true,
	}));
	const disabledStandardLevelOpts = standardLevelOpts.map((opt) => ({
		...opt,
		disabled: true,
	}));
	const totalRows = builtinCount + customModifiers.length;
	const scrollable = totalRows > MODIFIER_SCROLL_THRESHOLD;

	const group = (
		<CheckboxGroup checkedIndices={checkedIndices} className="w-full">
			{INDEPENDENT_PRESETS.map((key, i) => {
				const checked = isIndependentEnabled(presets, key);
				const isTranslate = key === "translate";
				// STT-side translate-to-English already covers this transcript, so
				// the built-in Translate modifier is force-off and the row locked.
				const rowLocked = isTranslate && Boolean(translateLocked);
				const hasLevel = (PRESETS_WITH_LEVELS as readonly string[]).includes(
					key,
				);
				const displayedLevel = checked
					? getLevel(presets, key)
					: levelCache[key];
				const handleLevel = (lvl: PresetLevel) => {
					setLevelCache((prev) =>
						prev[key] === lvl ? prev : { ...prev, [key]: lvl },
					);
					if (checked) {
						onLevelChange(key, lvl);
					}
				};
				const displayedLang = checked ? getTargetLang(presets) : langCache;
				const handleLang = (lang: string) => {
					setLangCache((prev) => (prev === lang ? prev : lang));
					if (checked) {
						onTargetLangChange(lang);
					} else if (isTranslate && translatePendingLang && lang) {
						// A language was chosen for a pending Translate enable — commit the
						// toggle now that the target is known (never enable "to nothing").
						setTranslatePendingLang(false);
						onToggle("translate", true, undefined, lang);
					}
				};
				// Gate the Translate toggle behind a chosen language; every other row
				// toggles straight through.
				const handleRowToggle = () => {
					if (isTranslate) {
						if (checked) {
							setTranslatePendingLang(false);
						} else if (!langCache) {
							// Turning on with no language: prompt instead of committing (a
							// second click cancels the prompt).
							setTranslatePendingLang((pending) => !pending);
							return;
						}
					}
					onToggle(
						key,
						!checked,
						levelCache[key],
						isTranslate ? langCache : undefined,
					);
				};
				// Translate carries the target language in the same trailing
				// slot the leveled presets use for the L/M/H switcher — a
				// searchable combobox over the full language catalog. When the
				// row is unchecked the picker is disabled (parity with the
				// greyed-out `disabledLevelOpts` switcher) but still shows the
				// remembered language so re-enabling restores the choice.
				let trailing: ReactNode = null;
				if (isTranslate) {
					trailing = rowLocked ? (
						<InfoTooltip content={t("translateLockedBySttTooltip")} />
					) : (
						// Bare + `size="sm"`: the picker self-elevates (no wrapping
						// ElevatedSurface) and its 18px-tall trigger matches the
						// leveled rows' `size="sm"` switcher, so the Translate row
						// stays exactly as tall as the others. When a language is still
						// required (pending enable) the picker is enabled and a hint icon
						// explains why it must be chosen first.
						<div className="flex items-center gap-1">
							{translatePendingLang ? (
								<InfoTooltip content={t("translateLanguageRequired")} />
							) : null}
							<SearchableSelect
								className="w-44"
								disabled={!(checked || translatePendingLang)}
								onChange={handleLang}
								options={languageOptsFor(displayedLang)}
								placeholder={
									translatePendingLang
										? t("translateLanguageRequired")
										: t("translateLanguagePlaceholder")
								}
								size="sm"
								value={displayedLang}
							/>
						</div>
					);
				} else if (hasLevel) {
					const rowLevelOpts =
						key === "concise" ? levelOpts : standardLevelOpts;
					const rowDisabledLevelOpts =
						key === "concise" ? disabledLevelOpts : disabledStandardLevelOpts;
					trailing = (
						<Switcher
							className={key === "concise" ? "w-[21rem]" : "w-52"}
							fullWidth
							onChange={(v) => handleLevel(v as PresetLevel)}
							options={checked ? rowLevelOpts : rowDisabledLevelOpts}
							// Concise carries a 4th level ("Caveman") so its switcher is
							// wider (w-[21rem] above), but every leveled row keeps the SAME
							// segment size — "xs" here made Concise's Low/Medium/High labels
							// visibly smaller than Summarize's. `size="sm"` unifies them.
							size="sm"
							value={displayedLevel}
						/>
					);
				}
				return (
					<CheckboxItem
						checked={checked && !rowLocked}
						disabled={rowLocked}
						index={i}
						key={key}
						label={t(PRESET_LABEL_KEY[key])}
						leading={
							<HugeiconsIcon
								aria-hidden="true"
								className="shrink-0 text-foreground"
								icon={INDEPENDENT_PRESET_ICONS[key]}
								size={16}
							/>
						}
						onToggle={handleRowToggle}
						tooltip={
							<ModifierTooltipBody
								after={t(PRESET_TOOLTIP_KEYS[key].after)}
								before={t(PRESET_TOOLTIP_KEYS[key].before)}
								desc={t(PRESET_TOOLTIP_KEYS[key].desc)}
								exampleLabel={t("modifierExampleLabel")}
							/>
						}
						trailing={trailing}
					/>
				);
			})}
			{customModifiers.map((m, i) => (
				<CustomModifierRow
					index={builtinCount + i}
					key={m.id}
					levelOpts={standardLevelOpts}
					modifier={m}
					onEdit={setDialogModifier}
					onLevelChange={onModifierLevelChange}
					onRemove={onModifierRemove}
					onToggle={onModifierToggle}
					t={t}
				/>
			))}
		</CheckboxGroup>
	);

	return (
		<div className="flex w-full flex-col gap-1.5 pb-1.5">
			{scrollable ? (
				<ScrollArea viewportClassName="max-h-[19rem]">{group}</ScrollArea>
			) : (
				group
			)}
			<Button
				className="ml-3 inline-flex shrink-0 items-center gap-1.5 self-start rounded-md bg-foreground/[0.06] px-2.5 py-1.5 font-medium text-body-sm text-foreground transition-colors duration-150 hover:bg-foreground/10 active:scale-[0.98]"
				onClick={() => setDialogModifier(makeDraftModifier())}
			>
				<HugeiconsIcon icon={PlusSignIcon} size={12} />
				{t("modifierAdd")}
			</Button>
			<ModifierDialog
				isEdit={isEditingExisting}
				isOpen={dialogModifier !== null}
				key={dialogModifier?.id ?? "closed"}
				modifier={dialogModifier}
				onClose={closeDialog}
				onSave={handleSave}
				t={t}
				tc={tc}
			/>
		</div>
	);
}

// Mutable variants of the carrier fields — the helpers below return mutable
// arrays and the underlying updateLlmDictation / updateLlmTransforms expect
// the same. Read-side `PresetCarrier` keeps `readonly` so consumers don't
// accidentally mutate store state in place.
export type PresetUpdate = Partial<{
	customModifiers: CustomModifier[];
	presets: BuiltinPresetEntry[];
}>;

export function FeaturePresetControls({
	configControl,
	feature,
	model,
	snapshot,
	translateLockedOverride,
	update,
}: {
	/** Configuration combobox rendered on the trailing edge of the Tone row — the
	 *  head of the tone + modifiers group, which is exactly what applying a
	 *  configuration affects (provider/model above the divider are untouched). The
	 *  settings panel passes one; the Playground omits it (it has its own config
	 *  selector). */
	configControl?: ReactNode;
	/** `"configuration"` = the shared editor, which is feature-agnostic: it cannot
	 *  derive the translate lock itself (a configuration does not know who it is
	 *  assigned to), so its caller passes {@link translateLockedOverride}. */
	feature: "configuration" | "dictation" | "readAloud" | "transforms";
	model: Pick<LlmSettingsPanelModel, "t" | "tc" | "toneOpts" | "levelOpts">;
	snapshot: PresetCarrier;
	/** Forces the translate lock on regardless of `feature`. The configuration
	 *  editor passes `true` when the stack it is editing is assigned to dictation
	 *  AND the STT model already translates — the editor knows the assignment,
	 *  this component cannot. */
	translateLockedOverride?: boolean;
	update: (patch: PresetUpdate) => void;
}) {
	const { t, tc, toneOpts, levelOpts } = model;
	const activeTone = getToneKey(snapshot.presets);
	// When the active STT model natively translates to a target language, the
	// built-in "Translate" modifier would translate the transcript a second time
	// — lock it off for the dictation pass. Transforms and read-aloud operate on
	// already-selected text, so the STT toggle has no bearing there.
	const sttTranslateOn = useSettingsStore(
		(s) => (s.settings.model?.translateTargetLanguage ?? "") !== "",
	);
	const activeSttModelId = useSettingsStore(
		(s) => s.settings.model?.model ?? "",
	);
	const activeSttModel = useCatalogStore((s) => s.getModel(activeSttModelId));
	const translateLocked =
		translateLockedOverride ??
		(feature === "dictation" &&
			sttTranslateOn &&
			activeSttModel !== undefined &&
			supportsTranslateToEnglish(activeSttModel));
	return (
		<div className="flex flex-col divide-y divide-divider">
			<div>
				<FormControl
					label={t("tone")}
					labelTrailing={configControl}
					tooltip={t("toneTooltip")}
				>
					<Switcher
						fullWidth
						onChange={(v) =>
							update({
								presets: setTone(
									snapshot.presets,
									v as (typeof TONE_GROUP)[number],
								),
							})
						}
						options={toneOpts}
						value={activeTone}
					/>
				</FormControl>
			</div>
			<div>
				<FormControl
					label={t("modifiers")}
					tooltip={`${t("modifiersTooltip")} ${t("modifiersCaption")}`}
				>
					<ElevatedSurface>
						<IndependentPresetList
							customModifiers={snapshot.customModifiers}
							levelOpts={levelOpts}
							onLevelChange={(key, lvl) =>
								update({
									presets: setIndependentLevel(snapshot.presets, key, lvl),
								})
							}
							onModifierLevelChange={(id, level) =>
								update({
									customModifiers: patchCustomModifier(
										snapshot.customModifiers,
										id,
										{ level },
									),
								})
							}
							onModifierRemove={(id) =>
								update({
									customModifiers: removeCustomModifier(
										snapshot.customModifiers,
										id,
									),
								})
							}
							onModifierSave={(modifier) =>
								update({
									customModifiers: upsertCustomModifier(
										snapshot.customModifiers,
										modifier,
									),
								})
							}
							onModifierToggle={(id, enabled) =>
								update({
									customModifiers: patchCustomModifier(
										snapshot.customModifiers,
										id,
										{
											enabled,
										},
									),
								})
							}
							onTargetLangChange={(lang) =>
								update({
									presets: setIndependentTargetLang(snapshot.presets, lang),
								})
							}
							onToggle={(key, on, level, targetLang) =>
								update({
									presets: toggleIndependent(
										snapshot.presets,
										key,
										on,
										level,
										targetLang,
									),
								})
							}
							presets={snapshot.presets}
							t={t}
							tc={tc}
							translateLocked={translateLocked}
						/>
					</ElevatedSurface>
				</FormControl>
			</div>
		</div>
	);
}
