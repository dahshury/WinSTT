/**
 * Test-only render helpers (`@test/render`).
 *
 * Lower FSD layers must not import `@/app/*`, even in tests. Component tests
 * import the synchronous English-bundle `IntlProvider` double from here, or use
 * `render`, a drop-in for Testing Library's `render` that wraps the tree in it.
 * Every other Testing Library export is re-exported unchanged.
 */
import {
	render as rtlRender,
	type RenderOptions,
	type RenderResult,
} from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import { IntlProvider } from "./mocks/intl-provider";

export { IntlProvider };

function IntlWrapper({ children }: { children: ReactNode }) {
	return <IntlProvider>{children}</IntlProvider>;
}

/** Testing Library `render` with the intl context every component needs. */
export function render(
	ui: ReactElement,
	options?: Omit<RenderOptions, "wrapper">,
): RenderResult {
	return rtlRender(ui, { wrapper: IntlWrapper, ...options });
}

export * from "@testing-library/react";
