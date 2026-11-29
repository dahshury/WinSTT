import {
	type RefObject,
	type TransitionEvent,
	useEffect,
	useEffectEvent,
	useRef,
	useState,
} from "react";
import { NATIVE_EVENTS as IPC } from "@/shared/api/native-events";
import { ipcOn } from "@/shared/api/ipc-client";

// Hoisted out of the reveal effect so the component body holds no raw dynamic
// `import()` expression — React Compiler can't lower one and bails out of the
// whole component when it sees it. Dynamic imports are memoized by specifier,
// so calling this repeatedly just returns the cached module.
const loadTauriWindowApi = () => import("@tauri-apps/api/window");

type SettingsWindowMotionPhase = "closed" | "resetting" | "open" | "closing";

// `transitionend` is authoritative. This small bounded fallback covers a
// renderer that drops the event (for example while WebView2 is suspended) so a
// close can never leave the transparent native window alive indefinitely.
const CLOSE_TRANSITION_FAILSAFE_BUFFER_MS = 100;

// After a backend "window shown" replay, ignore the window focus/visibility
// fallbacks for this long — they can fire a few ms later on the same show and
// would restart the enter animation mid-flight.
const SHOWN_REPLAY_SUPPRESS_MS = 500;

// If the content-ready gate hasn't opened this long after a reveal was
// requested, reveal anyway: a broken panel chunk or a hydration stall must
// degrade to "window appears with whatever is there", never "window never
// appears" (the OS window is transparent, so until the reveal the user sees
// NOTHING — there is no frame to stare at, but there must be an upper bound).
const REVEAL_FAILSAFE_MS = 1500;

// An enter animation that started less than this long ago is "in flight": the
// shown-event replay must yield to it instead of restarting it. This covers
// the FIRST open of the lazily-created window: the mount-time visibility check
// below starts the reveal (the backend's shown event fired before this
// renderer had subscribed), and a late-delivered or re-invoked shown event
// arriving on top of that fresh enter would snap the half-faded card back to
// invisible and fade it in again (a visible double animation / flicker).
// Comfortably longer than --modal-open-dur (240ms) plus the show→event
// latency, and far shorter than the gap to any real user-driven re-open.
const ENTER_ANIMATION_FRESH_MS = 600;

// Enter-animation frame-cadence gate (see `playOpen`). A frame interval at or
// under this counts as "steady": up to 3 vsyncs at 60Hz, 1.5 at 30Hz, so a
// normal display passes and a main-thread or compositor stall does not.
const ENTER_STEADY_FRAME_GAP_MS = 50;
// Consecutive steady intervals required before the transition starts.
const ENTER_STEADY_FRAMES_REQUIRED = 2;
// Upper bound on the gate, measured from its first frame. Past this, start the
// enter anyway. While the gate waits, `openFrameRef` is set, so a shown event
// that arrives mid-gate treats the enter as in flight and leaves it alone.
const ENTER_SETTLE_MAX_MS = 300;

function modalCloseDurationMs(): number {
	const reducedMotion = window.matchMedia?.(
		"(prefers-reduced-motion: reduce)",
	).matches;
	if (reducedMotion) {
		return 0;
	}
	const raw = window
		.getComputedStyle(document.documentElement)
		.getPropertyValue("--modal-close-dur")
		.trim();
	if (raw.endsWith("ms")) {
		return Number.parseFloat(raw) || 150;
	}
	if (raw.endsWith("s")) {
		return (Number.parseFloat(raw) || 0.15) * 1000;
	}
	return 150;
}

function settingsMotionClassName(phase: SettingsWindowMotionPhase): string {
	switch (phase) {
		case "open":
			return "is-open";
		case "closing":
			return "is-closing";
		case "resetting":
			return "is-resetting";
		case "closed":
			return "";
	}
}

export function useSettingsWindowMotion(
	onClosed: () => void,
	contentReady: boolean,
): {
	motionClassName: string;
	onMotionTransitionEnd: (event: TransitionEvent<HTMLDivElement>) => void;
	requestClose: () => void;
	shellRef: RefObject<HTMLDivElement | null>;
} {
	const shellRef = useRef<HTMLDivElement | null>(null);
	const [phase, setPhase] = useState<SettingsWindowMotionPhase>("closed");
	const phaseRef = useRef<SettingsWindowMotionPhase>("closed");
	const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const openFrameRef = useRef<number | null>(null);
	const waitingForReopenRef = useRef(false);
	const lastShownReplayRef = useRef(Number.NEGATIVE_INFINITY);
	const enterStartedAtRef = useRef(Number.NEGATIVE_INFINITY);
	const contentReadyRef = useRef(contentReady);
	const pendingRevealRef = useRef(false);
	const failsafeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

	const setMotionPhase = useEffectEvent((next: SettingsWindowMotionPhase) => {
		phaseRef.current = next;
		setPhase(next);
	});

	const clearCloseTimer = useEffectEvent(() => {
		if (closeTimerRef.current !== null) {
			clearTimeout(closeTimerRef.current);
			closeTimerRef.current = null;
		}
	});

	const clearOpenFrame = useEffectEvent(() => {
		if (openFrameRef.current !== null) {
			cancelAnimationFrame(openFrameRef.current);
			openFrameRef.current = null;
		}
	});

	const playOpen = useEffectEvent(() => {
		clearCloseTimer();
		clearOpenFrame();
		// "resetting" (not "closed") commits the start state with transitions
		// DISABLED: replaying from a visually-open shell must snap to opacity 0,
		// not start a reverse fade that the `is-open` re-add would catch mid-dip.
		setMotionPhase("resetting");
		// Frame-cadence gate. The transition must not start until frames are
		// actually reaching the screen. On the FIRST show after launch, the frames
		// right after `show()` are slow. The window moves onto the pill's monitor
		// and the newly visible card is laid out and rastered for the first time,
		// while the main thread is still busy with the startup work that the show
		// kicked off. A fixed double-rAF started the 240ms ease-out (most of the
		// motion lands in the first ~80ms) inside that stall, so the first frame
		// actually painted was already near the end state and the card popped in.
		// Waiting for two consecutive short frame intervals is cheap: only a few
		// rAF callbacks, and one frame longer than before on a warm reopen. The
		// cap keeps a machine that is busy for a long time from delaying the
		// reveal indefinitely.
		let firstFrameAt: number | null = null;
		let lastFrameAt = 0;
		let steadyFrames = 0;
		const tick = (now: number) => {
			if (firstFrameAt === null) {
				// Force a style flush of the committed start state. A webview that
				// was suspended while hidden otherwise coalesces the resetting→open
				// class flip into a single recalc after it resumes, sees no style
				// change, and SKIPS the transition — the content pops in unanimated.
				shellRef.current?.getBoundingClientRect();
				firstFrameAt = now;
				lastFrameAt = now;
				openFrameRef.current = requestAnimationFrame(tick);
				return;
			}
			steadyFrames =
				now - lastFrameAt <= ENTER_STEADY_FRAME_GAP_MS ? steadyFrames + 1 : 0;
			lastFrameAt = now;
			if (
				steadyFrames < ENTER_STEADY_FRAMES_REQUIRED &&
				now - firstFrameAt < ENTER_SETTLE_MAX_MS
			) {
				openFrameRef.current = requestAnimationFrame(tick);
				return;
			}
			openFrameRef.current = null;
			// Stamped at rAF EXECUTION time: if the chain was frozen while the
			// window was hidden, this reads as "just now" at show — exactly the
			// signal the shown-event handler needs to leave it alone.
			enterStartedAtRef.current = performance.now();
			setMotionPhase("open");
		};
		openFrameRef.current = requestAnimationFrame(tick);
	});

	const clearRevealFailsafe = useEffectEvent(() => {
		if (failsafeTimerRef.current !== null) {
			clearTimeout(failsafeTimerRef.current);
			failsafeTimerRef.current = null;
		}
	});

	// Content-ready gate in front of playOpen. The OS window is TRANSPARENT, so
	// nothing is visible until the enter animation runs — deferring the reveal
	// until the active tab's panel has actually mounted guarantees the window
	// never appears without its content. The failsafe bounds the wait.
	const requestReveal = useEffectEvent(() => {
		if (contentReadyRef.current) {
			pendingRevealRef.current = false;
			clearRevealFailsafe();
			playOpen();
			return;
		}
		pendingRevealRef.current = true;
		if (failsafeTimerRef.current === null) {
			failsafeTimerRef.current = setTimeout(() => {
				failsafeTimerRef.current = null;
				if (pendingRevealRef.current) {
					pendingRevealRef.current = false;
					playOpen();
				}
			}, REVEAL_FAILSAFE_MS);
		}
	});

	useEffect(() => {
		contentReadyRef.current = contentReady;
		if (contentReady && pendingRevealRef.current) {
			pendingRevealRef.current = false;
			clearRevealFailsafe();
			playOpen();
		}
	}, [contentReady]);

	useEffect(() => {
		// Reveal on mount ONLY if the OS window is already on screen. That is the
		// COLD-OPEN case (the user opened Settings before the startup warmup
		// pre-created it): Rust builds the webview inside window_open and
		// show()+emit(SETTINGS_WINDOW_SHOWN) fire before this renderer has mounted
		// and subscribed, so the event is missed and the mount-time reveal plays it.
		//
		// Normally the window is HIDDEN at mount — the startup warmup pre-creates
		// it off-screen, or the open was dismissed again before the page finished
		// loading (the keep-alive close hides the native window while the renderer
		// is still booting). A webview hidden
		// that way still reports document.visibilityState="visible" and its rAFs
		// are NOT frozen — so an unconditional reveal here would play the ENTIRE
		// enter animation into the void: the shell finishes at opacity 1 while
		// the OS window is still hidden, the next real show paints that
		// fully-opaque card, and the SHOWN handler (seeing a now-stale enter)
		// snaps it back to 0 and re-animates — a first-open flicker. So while
		// hidden we do nothing and let SETTINGS_WINDOW_SHOWN (which fires on
		// every real open) drive the reveal from a clean opacity-0 shell.
		let cancelled = false;
		void loadTauriWindowApi()
			.then(({ getCurrentWindow }) => getCurrentWindow().isVisible())
			.then((visible) => {
				if (!cancelled && visible) {
					requestReveal();
				}
			})
			.catch(() => {
				// Visibility unknown (non-Tauri/test env) — reveal so the window can
				// never get stuck invisible.
				if (!cancelled) {
					requestReveal();
				}
			});
		return () => {
			cancelled = true;
			clearCloseTimer();
			clearOpenFrame();
			clearRevealFailsafe();
		};
		// Effect events (clearCloseTimer/clearOpenFrame/clearRevealFailsafe/
		// requestReveal) are stable and intentionally omitted from deps.
	}, []);

	// The AUTHORITATIVE replay trigger: Rust emits SETTINGS_WINDOW_SHOWN on
	// every settings `window_open`, right after show. It fires on every open
	// path (including ones the renderer never saw close, e.g. a native Alt+F4
	// hide), so the enter animation replays on every open — the focus/visibility
	// listeners below are only a fallback for environments without the event.
	// Payload = whether the window was ALREADY visible when open was invoked:
	//  - already open and steady → nothing to do (never restart the animation
	//    over live content);
	//  - already visible but mid-close-fade → playOpen cancels the pending
	//    close timer (the hide would otherwise land right after the re-open and
	//    vanish the window the user just asked for) and repairs to open;
	//  - was hidden → full enter replay.
	useEffect(
		() =>
			ipcOn(IPC.SETTINGS_WINDOW_SHOWN, (wasVisible) => {
				lastShownReplayRef.current = performance.now();
				waitingForReopenRef.current = false;
				if (wasVisible === true && phaseRef.current === "open") {
					return;
				}
				// An enter animation is already pending or just started — leave it
				// alone. On the FIRST open the mount-time visibility check already
				// started the reveal (the shown event that accompanied the show was
				// emitted before this renderer subscribed); a shown event landing on
				// top of that fresh enter would restart the fade mid-flight (a
				// visible double-animation flicker). A completed enter older than
				// the freshness window (e.g. a stale `is-open` after a native-only
				// close) still replays.
				const enterInFlight =
					openFrameRef.current !== null ||
					(phaseRef.current === "open" &&
						performance.now() - enterStartedAtRef.current <
							ENTER_ANIMATION_FRESH_MS);
				if (enterInFlight) {
					return;
				}
				requestReveal();
			}),
		// `requestReveal` is a stable effect event; the IPC subscription is mount-only.
		[],
	);

	useEffect(() => {
		const markClosed = () => {
			waitingForReopenRef.current = true;
			pendingRevealRef.current = false;
			clearRevealFailsafe();
			clearCloseTimer();
			clearOpenFrame();
			setMotionPhase("closed");
		};
		const maybeReplayOpen = () => {
			// The backend shown-event already (re)started the animation for this
			// show; a trailing focus/visibility echo must not restart it.
			if (
				performance.now() - lastShownReplayRef.current <
				SHOWN_REPLAY_SUPPRESS_MS
			) {
				return;
			}
			if (waitingForReopenRef.current || phaseRef.current === "closed") {
				waitingForReopenRef.current = false;
				requestReveal();
			}
		};
		const handleVisibilityChange = () => {
			if (document.visibilityState === "hidden") {
				markClosed();
				return;
			}
			maybeReplayOpen();
		};
		document.addEventListener("visibilitychange", handleVisibilityChange);
		window.addEventListener("focus", maybeReplayOpen);
		return () => {
			document.removeEventListener("visibilitychange", handleVisibilityChange);
			window.removeEventListener("focus", maybeReplayOpen);
		};
		// All helpers used here are stable effect events; listeners are mount-only.
	}, []);

	// Plain function (NOT an effect event): it is returned from the hook and
	// invoked by the parent's close handler, so it must be safe to pass around.
	// It only touches refs + the stable `setPhase` setter, so it needs no
	// memoization. The ref-clearing / phase-setting logic is inlined here rather
	// than reusing the effect-event helpers, because effect events can only be
	// called from Effects (or other effect events) in the same component.
	const completeClose = () => {
		if (phaseRef.current !== "closing") {
			return;
		}
		if (closeTimerRef.current !== null) {
			clearTimeout(closeTimerRef.current);
			closeTimerRef.current = null;
		}
		phaseRef.current = "closed";
		setPhase("closed");
		waitingForReopenRef.current = true;
		onClosed();
	};

	const onMotionTransitionEnd = (event: TransitionEvent<HTMLDivElement>) => {
		// The shell's transform and opacity share one close duration. Either native
		// transition completion is authoritative; ignore bubbled child transitions.
		if (event.target === event.currentTarget) {
			completeClose();
		}
	};

	const requestClose = () => {
		if (phaseRef.current === "closing" || phaseRef.current === "closed") {
			return;
		}
		pendingRevealRef.current = false;
		if (failsafeTimerRef.current !== null) {
			clearTimeout(failsafeTimerRef.current);
			failsafeTimerRef.current = null;
		}
		if (openFrameRef.current !== null) {
			cancelAnimationFrame(openFrameRef.current);
			openFrameRef.current = null;
		}
		phaseRef.current = "closing";
		setPhase("closing");
		const closeDuration = modalCloseDurationMs();
		if (closeDuration === 0) {
			completeClose();
			return;
		}
		closeTimerRef.current = setTimeout(
			completeClose,
			closeDuration + CLOSE_TRANSITION_FAILSAFE_BUFFER_MS,
		);
	};

	return {
		motionClassName: settingsMotionClassName(phase),
		onMotionTransitionEnd,
		requestClose,
		shellRef,
	};
}
