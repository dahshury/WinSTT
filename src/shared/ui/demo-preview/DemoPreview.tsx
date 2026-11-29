import { Tooltip as TooltipPrimitive } from "@base-ui/react/tooltip";
import { type ReactElement, useState } from "react";
import { type DemoName, demoPreviewUrl } from "@/shared/config/demo-preview";
import { Z_INDEX } from "@/shared/config/z-index";
import { useTranslations } from "use-intl";

interface DemoPreviewProps {
	/**
	 * The feature's own control to wrap as the hover/focus target — e.g. a
	 * single switcher option button. The preview attaches directly to it, so the
	 * demo reveals on hovering the actual button. There is no standalone trigger
	 * or arrow: a preview always lives on the control it documents.
	 */
	children: ReactElement;
	/** Demo clip name — resolved to a remote .webm on the docs CDN. */
	demo: DemoName;
	side?: "top" | "bottom" | "left" | "right";
}

function startsOffline(): boolean {
	return typeof navigator !== "undefined" && navigator.onLine === false;
}

/**
 * Reveals a short looping demo of a feature when its own control is
 * hovered/focused. The clip is fetched on demand from the public docs site (a
 * CDN) — never bundled in the installer.
 *
 * It always wraps the feature's actual control (`children`) — never a separate
 * play button/arrow. When there's no connection (or the clip can't be fetched)
 * the preview popup is simply omitted. The trigger stays mounted so controls
 * that measure their own DOM geometry do not lose their observed element.
 */
export function DemoPreview({
	demo,
	side = "top",
	children,
}: DemoPreviewProps) {
	const t = useTranslations("common");
	// Seed from navigator.onLine so a definitely-offline session never flashes an
	// empty popup; the <video> onError covers the online-but-unreachable case.
	const [failed, setFailed] = useState(startsOffline);
	// The clip is fetched lazily, so for an online-but-unreachable CDN the popup
	// would otherwise paint its dark chrome before onError fires — a black flash.
	// Keep the popup transparent (while the video loads underneath) until the
	// first frame is decoded, so the dark surface only appears with real content.
	const [ready, setReady] = useState(false);

	return (
		<TooltipPrimitive.Root disabled={failed}>
			<TooltipPrimitive.Trigger render={children} />
			{failed ? null : (
				<TooltipPrimitive.Portal>
					<TooltipPrimitive.Positioner
						side={side}
						sideOffset={8}
						style={{ zIndex: Z_INDEX.tooltip }}
					>
						<TooltipPrimitive.Popup
							className={`origin-(--transform-origin) overflow-hidden rounded-xl transition-[transform,opacity] duration-150 data-[ending-style]:scale-95 data-[ending-style]:opacity-0 ${
								ready
									? "scale-100 border border-border bg-surface-2 opacity-100 shadow-tooltip"
									: "scale-95 border border-transparent opacity-0"
							}`}
						>
							<video
								aria-label={t("demoPreviewAria", { demo })}
								autoPlay
								className="block w-[300px]"
								loop
								muted
								onError={() => setFailed(true)}
								onLoadedData={() => setReady(true)}
								playsInline
								src={demoPreviewUrl(demo)}
								tabIndex={-1}
							>
								<track kind="captions" />
							</video>
						</TooltipPrimitive.Popup>
					</TooltipPrimitive.Positioner>
				</TooltipPrimitive.Portal>
			)}
		</TooltipPrimitive.Root>
	);
}
