import { Button as BaseButton } from "@base-ui/react/button";
import { Tabs } from "@base-ui/react/tabs";
import { ArrowUp01Icon, Cancel01Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { Suspense, useDeferredValue, useEffect, useRef, useState } from "react";
import { useTranslations } from "use-intl";
import {
	subscribePendingSettingsSection,
	takePendingSettingsSection,
	useSettingsHydrationStore,
	useSettingsStore,
	useSettingsTabStore,
} from "@/entities/setting";
import { useLlmModelPickerStore } from "@/features/llm-model-picker";
import { useModelAssistanceAutoEnable } from "@/features/model-assistance";
import { useCloudKeyAutoRevert } from "@/features/revert-cloud-on-key-removal";
import { windowCloseSelf } from "@/shared/api/ipc-client";
import { cn } from "@/shared/lib/cn";
import { Elevated, SurfaceProvider } from "@/shared/lib/surface";
import { useTouchActivation } from "@/shared/lib/use-touch-activation";
import {
	useEscapeToClose,
	useTransparentBody,
} from "@/shared/lib/window-effects";
import { ScrollArea } from "@/shared/ui/scroll-area";
import { SettingsSidebar } from "./SettingsSidebar";
import { useSettingsWindowMotion } from "../model/use-settings-window-motion";
import {
	prefetchAllSettingsPanels,
	prefetchSettingsTab,
	TtsModelPickerHost,
} from "./settings-panel-loaders";
import {
	LlmModelPickerHost,
	PanelMountBeacon,
	SettingsHydrationPanel,
	SettingsPanelContent,
	SettingsPanelFallback,
} from "./SettingsPanelContent";
import { useSettingsSidebarLinks } from "./use-settings-sidebar-links";

export function SettingsPage() {
	const isLoaded = useSettingsStore((s) => s.isLoaded);
	const hydrationStatus = useSettingsHydrationStore((s) => s.status);
	const hydrationError = useSettingsHydrationStore((s) => s.error);
	const canRenderSettings =
		isLoaded &&
		(hydrationStatus === "ready" || hydrationStatus === "unavailable");
	// Auto-revert any cloud surface (STT model / LLM provider / cloud TTS) to a
	// local engine when its API key is removed. Mounted HERE (not the main
	// window) because keys are edited in this window and the OpenRouter key
	// shares the `llm` section with the LLM provider/enabled flags — a revert
	// from another window loses the cross-window user-dirty merge.
	useCloudKeyAutoRevert(undefined, hydrationStatus === "ready");
	const openLlmModelPicker = useLlmModelPickerStore((s) => s.openFor);
	const openDictationCleanupPicker = () => {
		openLlmModelPicker("dictation", true);
	};
	useModelAssistanceAutoEnable({
		enabled: canRenderSettings,
		onOpenOllamaPicker: openDictationCleanupPicker,
	});
	const t = useTranslations("settings");
	// Controlled tab state so siblings (e.g. the Cloud-disabled badge in
	// ModelSettingsPanel) can navigate the sidebar by calling setActiveTab.
	const activeTab = useSettingsTabStore((s) => s.activeTab);
	const setActiveTab = useSettingsTabStore((s) => s.setActiveTab);
	// Drive the panel content from a deferred copy of the active tab. When a tab
	// is clicked, the deferred value lags by a render, so React keeps the current
	// panel on screen while the next one's (prefetched, microtask-fast) chunk
	// resolves — no blank fallback flash on the swap.
	const contentTab = useDeferredValue(activeTab);
	// The content ScrollArea is a SINGLE persistent instance reused across every
	// tab (only the panel children swap), so its scroll offset would otherwise
	// carry over from the previous tab. Reset to the top on each switch — key on
	// the immediate activeTab (not the deferred contentTab) so the reset lands as
	// the new tab becomes active. Mirrors the onboarding wizard's step reset.
	const contentViewportRef = useRef<HTMLDivElement>(null);
	const [isContentScrolled, setIsContentScrolled] = useState(false);
	useEffect(() => {
		contentViewportRef.current?.scrollTo({ top: 0, behavior: "instant" });
		setIsContentScrolled(false);
	}, [activeTab]);
	const scrollToTopActivation = useTouchActivation(() => {
		const reducedMotion = window.matchMedia?.(
			"(prefers-reduced-motion: reduce)",
		).matches;
		contentViewportRef.current?.scrollTo({
			top: 0,
			behavior: reducedMotion ? "instant" : "smooth",
		});
	});
	// The OS window is fully transparent — html/body must be too, or WebView2
	// paints an opaque page background behind the rounded card.
	useTransparentBody();
	// Reveal gate: the window (= the CSS card) must never become visible before
	// real tab content is in the DOM. Sticky — panels are kept alive after the
	// first mount, so later opens are ready by construction.
	const [panelMounted, setPanelMounted] = useState(false);
	const markPanelMounted = () => setPanelMounted(true);
	const contentReady =
		(canRenderSettings && panelMounted) || hydrationStatus === "error";
	const { motionClassName, onMotionTransitionEnd, requestClose, shellRef } =
		useSettingsWindowMotion(windowCloseSelf, contentReady);
	const closeActivation = useTouchActivation(requestClose);
	useEscapeToClose(requestClose);

	// Once the window can render, warm every panel chunk in the background so the
	// first click on any tab is instant. Deferred to idle so it never competes
	// with the initial paint of the default tab.
	useEffect(() => {
		if (!canRenderSettings) {
			return;
		}
		const ric = window.requestIdleCallback;
		if (typeof ric === "function") {
			const handle = ric(() => prefetchAllSettingsPanels(), { timeout: 2000 });
			return () => window.cancelIdleCallback?.(handle);
		}
		const handle = window.setTimeout(prefetchAllSettingsPanels, 200);
		return () => window.clearTimeout(handle);
	}, [canRenderSettings]);

	// Honor a cross-window deep-link request (e.g. an onboarding "configure this"
	// link). A freshly-opened window picks up the pending section on mount; an
	// already-open window navigates live via the `storage` event.
	useEffect(() => {
		const pending = takePendingSettingsSection();
		if (pending) {
			setActiveTab(pending);
		}
		return subscribePendingSettingsSection(setActiveTab);
	}, [setActiveTab]);

	const links = useSettingsSidebarLinks();

	// Drives the content-side page header. Keyed off the DEFERRED tab so the
	// title swaps in the same render as the panel body — never a frame ahead of
	// it during a tab switch.
	const contentLink = links.find((l) => l.key === contentTab) ?? links[0];

	return (
		<SurfaceProvider value={1}>
			{/* Transparent viewport: the OS window is an invisible rect; the p-5
			    gutter reserves room for the card's shadow. The shell card below IS
			    the visible "window" — frame and content animate as one unit, so
			    the window can never appear before (or outlive) its content. */}
			<div className="flex h-dvh min-h-dvh p-5">
				<div
					className={cn(
						"t-modal noise-overlay settings-window-shell relative flex min-w-0 flex-1 overflow-hidden rounded-[1.35rem] shadow-settings-window ring-1 ring-divider-strong",
						motionClassName,
					)}
					onTransitionEnd={onMotionTransitionEnd}
					ref={shellRef}
				>
					{/* Keep the settings shell visible while backend settings hydrate. */}
					<Tabs.Root
						className="flex flex-1 overflow-hidden"
						onValueChange={(v) => setActiveTab(String(v))}
						orientation="vertical"
						value={activeTab}
					>
						<SettingsSidebar links={links} onPrefetch={prefetchSettingsTab} />
						{/* Content card — rounded, bordered, and elevated above the shared
						    settings background. */}
						<div className="settings-content-frame relative min-w-0 flex-1 py-2 pe-2">
							{/* Drag strip — the thin surface-1 margin above the content card. The
							    window is frameless, so this gives the right (content) side a grab
							    handle that lines up with the sidebar's own top drag strip, making
							    the whole top edge draggable. */}
							<div
								aria-hidden="true"
								className="titlebar-drag absolute inset-x-0 top-0 z-titlebar h-1.5"
							/>
							<Elevated
								className="settings-content-card relative flex h-full flex-col overflow-hidden rounded-[1.35rem] ring-1 ring-divider-strong"
								offset={2}
								shadowLevel={5}
							>
								{/* Corner buttons float over the tab content. There's no full-width header
								    BAND reserving an empty strip above the content anymore: the
								    scroll area fills the card to the top and gets a normal symmetric
								    inset (matching the px/pb below). Scrolled content dissolves at the
									    card edges instead of hard-clipping: `settings-scroll-edge-fade`
									    masks the viewport with fade distances equal to its pt/pb
									    paddings (keep them in sync), so nothing fades at rest but text
									    melts into the edge while scrolling. The button rides its own plain
								    client pixels — never inside a `drag` region — so it stays
								    clickable incl. touch (Tauri #4746). Window-move is handled by the
								    sidebar wordmark grab handle and the thin surface-1 drag strip
								    above the card; no title text — the active tab's name lives in the
								    sidebar rail. Every tab's first section leads with a left-aligned
								    title, so the corner button never sits over a section's controls. */}
								{isContentScrolled ? (
									<BaseButton
										aria-label={t("backToTop")}
										className="titlebar-no-drag absolute end-10 top-1.5 z-titlebar flex size-7 shrink-0 items-center justify-center rounded-full bg-surface-4 text-foreground-muted outline-none transition-colors duration-150 hover:bg-surface-5 hover:text-foreground focus-visible:ring-2 focus-visible:ring-accent"
										title={t("backToTop")}
										type="button"
										{...scrollToTopActivation}
									>
										<HugeiconsIcon icon={ArrowUp01Icon} size={15} />
									</BaseButton>
								) : null}
								<BaseButton
									aria-label={t("close")}
									className="titlebar-no-drag group absolute end-1.5 top-1.5 z-titlebar flex size-7 shrink-0 items-center justify-center rounded-full bg-surface-4 text-foreground-muted outline-none transition-colors duration-150 hover:bg-error/85 hover:text-on-error focus-visible:ring-2 focus-visible:ring-accent"
									type="button"
									{...closeActivation}
								>
									<HugeiconsIcon
										className="transition-transform duration-150 ease-out group-hover:scale-110"
										icon={Cancel01Icon}
										size={15}
									/>
								</BaseButton>
								<ScrollArea
									className="min-h-0 flex-1"
									onScrollCapture={(event) => {
										const viewport = contentViewportRef.current;
										// Nested lists must not toggle the page's back-to-top control.
										if (viewport && event.target === viewport) {
											setIsContentScrolled(viewport.scrollTop > 1);
										}
									}}
									revealScrollbarOnHover={false}
									rubberBandOnTouch
									verticalOnly
									verticalScrollbarClassName="mb-3 me-1"
									viewportClassName="settings-scroll-edge-fade px-7 pt-6 pb-5"
									viewportRef={contentViewportRef}
								>
									{/* Page header — the active tab's name + one-line summary lead
									    the content column, giving each page a clear top-level title
									    above its section headings (the sidebar rail alone is easy to
									    lose track of). The title keeps clear of the floating close
									    button via pe-10. */}
									{canRenderSettings && contentLink ? (
										/* Pull the drag region up through the viewport's top
										   padding (`pt-6`) so the whole empty band above the title —
										   not just the title text — is grabbable for moving the
										   frameless window. `-mt-6 pt-6` cancels then restores the
										   inset, keeping the title's visual position unchanged. */
										<header className="titlebar-drag -mt-6 flex flex-col gap-1.5 pt-6 pb-0">
											<h2 className="min-w-0 pe-10 font-semibold text-[22px] text-foreground leading-tight tracking-[-0.02em]">
												{contentLink.label}
											</h2>
											{contentLink.tooltip ? (
												<p className="max-w-xl text-body-sm text-foreground-muted">
													{contentLink.tooltip}
												</p>
											) : null}
										</header>
									) : null}
									{/* The panel is focusable (tabIndex 0) for a11y; its content is
									    individually focusable, so suppress the UA focus ring that would
									    otherwise draw a bright rectangle around the whole tab. */}
									<Tabs.Panel className="outline-none" value={activeTab}>
										{canRenderSettings ? (
											<Suspense fallback={<SettingsPanelFallback />}>
												<SettingsPanelContent tab={contentTab} />
												<PanelMountBeacon onMounted={markPanelMounted} />
											</Suspense>
										) : (
											<SettingsHydrationPanel
												error={hydrationError}
												status={hydrationStatus}
											/>
										)}
									</Tabs.Panel>
								</ScrollArea>
							</Elevated>
						</div>
					</Tabs.Root>
					{canRenderSettings ? <LlmModelPickerHost /> : null}
					{canRenderSettings ? (
						<Suspense fallback={null}>
							<TtsModelPickerHost />
						</Suspense>
					) : null}
				</div>
			</div>
		</SurfaceProvider>
	);
}
