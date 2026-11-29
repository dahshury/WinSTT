import { describe, expect, test } from "bun:test";
import { isUserVisibleAttribute, scanSource } from "./check-no-literal-string";

const scan = (code: string) => scanSource(code, "fixture.tsx");
const texts = (code: string) => scan(code).map((v) => v.text);

describe("no-literal-string: JSX text", () => {
	test("flags literal text nodes and skips <Trans> children", () => {
		expect(texts("const a = <p>Hello there</p>;")).toEqual(["Hello there"]);
		expect(texts("const a = <Trans>Hello there</Trans>;")).toEqual([]);
	});

	test("skips punctuation, acronyms and entities", () => {
		expect(texts("const a = <p>PTT · LLM</p>;")).toEqual([]);
		expect(texts("const a = <p>&nbsp;—&nbsp;</p>;")).toEqual([]);
	});
});

describe("no-literal-string: user-visible attributes", () => {
	test("flags string-literal values of user-visible attributes", () => {
		const hits = scan(
			[
				'const a = <button aria-label="Close dialog" title="Close" />;',
				'const b = <input placeholder="Search models" />;',
				'const c = <img alt="Company logo" />;',
			].join("\n"),
		);
		expect(hits.map((v) => [v.where, v.text, v.line])).toEqual([
			["aria-label", "Close dialog", 1],
			["title", "Close", 1],
			["placeholder", "Search models", 2],
			["alt", "Company logo", 3],
		]);
		expect(hits.every((v) => v.kind === "attribute")).toBe(true);
	});

	test("flags expression-container literals, templates and branches", () => {
		expect(texts('const a = <b aria-label={"Pin entry"} />;')).toEqual([
			"Pin entry",
		]);
		expect(texts("const a = <b aria-label={`Pin entry`} />;")).toEqual([
			"Pin entry",
		]);
		expect(texts("const a = <b title={`Delete ${name}`} />;")).toEqual([
			"Delete",
		]);
		expect(texts('const a = <b title={on ? "Unpin" : "Pin"} />;')).toEqual([
			"Unpin",
			"Pin",
		]);
		expect(texts('const a = <b title={label ?? "Untitled"} />;')).toEqual([
			"Untitled",
		]);
		expect(
			texts("const a = <Chip removeLabel={(v) => `Remove ${v}`} />;"),
		).toEqual(["Remove"]);
	});

	test("flags component props ending in Label/Placeholder/Title/…", () => {
		expect(
			texts(
				'const a = <Combo emptyLabel="Nothing here" searchPlaceholder="Find…" dialogTitle="Rename" fieldDescription="Pick one" disabledTooltip="Not now" hint="Try again" />;',
			),
		).toEqual([
			"Nothing here",
			"Find…",
			"Rename",
			"Pick one",
			"Not now",
			"Try again",
		]);
		expect(isUserVisibleAttribute("ariaLabel")).toBe(true);
		expect(isUserVisibleAttribute("className")).toBe(false);
		expect(isUserVisibleAttribute("Label")).toBe(false);
	});

	test("ignores non-visible attributes and translated values", () => {
		expect(
			texts(
				[
					'const a = <div className="flex gap-2" data-testid="Main panel" role="dialog" />;',
					'const b = <b aria-label={t("close")} title={name} />;',
					"const c = <b title={`${a} · ${b}`} />;",
				].join("\n"),
			),
		).toEqual([]);
	});

	test("ignores identifier-shaped values and acronyms", () => {
		expect(
			texts(
				[
					'const a = <Field label="stt_model" />;',
					'const b = <Field label="sttModel" />;',
					'const c = <Field title="https://example.com/x" />;',
					'const d = <Field label="GPU" placeholder="sk-…" />;',
				].join("\n"),
			),
		).toEqual([]);
	});
});

describe("no-literal-string: toast calls", () => {
	test("flags literal first arguments of toast helpers", () => {
		const hits = scan(
			[
				'toast("Saved");',
				'toast.error("Failed to copy");',
				"toast.success(`${n} rows deleted`);",
				'toast.info(t("noUndo"));',
				'other.error("Not a toast");',
			].join("\n"),
		);
		expect(hits.map((v) => [v.kind, v.where, v.text])).toEqual([
			["toast", "toast", "Saved"],
			["toast", "toast.error", "Failed to copy"],
			["toast", "toast.success", "rows deleted"],
		]);
	});
});

describe("no-literal-string: suppression comments", () => {
	test("honors next-line, region and bare disables", () => {
		const code = [
			"const a = (",
			"\t<div>",
			"\t\t{/* eslint-disable-next-line i18next/no-literal-string -- brand */}",
			'\t\t<b title="WinSTT Pro" />',
			'\t\t<b title="Flagged" />',
			"\t</div>",
			");",
			"/* eslint-disable i18next/no-literal-string */",
			'toast("Region suppressed");',
			"/* eslint-enable i18next/no-literal-string */",
			"// eslint-disable-next-line -- bare disable",
			'toast("Bare suppressed");',
			'toast("Flagged too");',
		].join("\n");
		expect(texts(code)).toEqual(["Flagged", "Flagged too"]);
	});

	test("a disable naming another rule does not suppress", () => {
		const code = [
			"// eslint-disable-next-line some/other-rule",
			'const a = <b aria-label="Still flagged" />;',
		].join("\n");
		expect(texts(code)).toEqual(["Still flagged"]);
	});
});
