import {
	AiChat02Icon,
	AiEditingIcon,
	AiVoiceGeneratorIcon,
	Books02Icon,
	ChartHistogramIcon,
	InformationCircleIcon,
	KeyboardIcon,
	Mic01Icon,
	PackageSentIcon,
	PaintBrush03Icon,
	PlugSocketIcon,
} from "@hugeicons/core-free-icons";
import { useTranslations } from "use-intl";
import { useSettingsSearchKeywords } from "../lib/settings-search";
import type { SidebarLink } from "./SettingsSidebar";

// Builds the settings sidebar rail. Each link carries per-tab search keywords
// (section headings + setting names) so the sidebar search surfaces a tab by its
// contents, not just its label/tooltip. Kept out of SettingsPage so the page
// component stays focused on window/reveal orchestration.
export function useSettingsSidebarLinks(): SidebarLink[] {
	const t = useTranslations("settings");
	const keywords = useSettingsSearchKeywords();
	return [
		{
			key: "recording",
			label: t("tabRecording"),
			icon: Mic01Icon,
			tooltip: t("tabRecordingTooltip"),
			keywords: keywords["recording"],
			groupLabel: t("navDictation"),
		},
		{
			key: "model",
			label: t("tabTranscription"),
			icon: AiChat02Icon,
			tooltip: t("tabTranscriptionTooltip"),
			keywords: keywords["model"],
		},
		{
			key: "processing",
			label: t("tabProcessing"),
			icon: AiEditingIcon,
			tooltip: t("tabProcessingTooltip"),
			keywords: keywords["processing"],
		},
		{
			key: "vocabulary",
			label: t("tabVocabulary"),
			icon: Books02Icon,
			tooltip: t("tabVocabularyTooltip"),
			keywords: keywords["vocabulary"],
		},
		{
			key: "output",
			label: t("tabDelivery"),
			icon: PackageSentIcon,
			tooltip: t("tabDeliveryTooltip"),
			keywords: keywords["output"],
		},
		{
			key: "readAloud",
			label: t("tabReadAloud"),
			icon: AiVoiceGeneratorIcon,
			tooltip: t("tabReadAloudTooltip"),
			keywords: keywords["readAloud"],
			groupEnd: true,
		},
		{
			key: "shortcuts",
			label: t("tabShortcuts"),
			icon: KeyboardIcon,
			tooltip: t("tabShortcutsTooltip"),
			keywords: keywords["shortcuts"],
			groupLabel: t("navInterface"),
		},
		{
			key: "appearance",
			label: t("tabAppearance"),
			icon: PaintBrush03Icon,
			tooltip: t("tabAppearanceTooltip"),
			keywords: keywords["appearance"],
			groupEnd: true,
		},
		{
			key: "history",
			label: t("tabHistory"),
			icon: ChartHistogramIcon,
			tooltip: t("tabHistoryTooltip"),
			keywords: keywords["history"],
			groupEnd: true,
			groupLabel: t("navActivity"),
		},
		{
			key: "integrations",
			label: t("tabIntegrations"),
			icon: PlugSocketIcon,
			tooltip: t("tabIntegrationsTooltip"),
			keywords: keywords["integrations"],
			groupLabel: t("navApplication"),
		},
		{
			key: "about",
			label: t("tabAbout"),
			icon: InformationCircleIcon,
			tooltip: t("tabAboutTooltip"),
			keywords: keywords["about"],
		},
	];
}
