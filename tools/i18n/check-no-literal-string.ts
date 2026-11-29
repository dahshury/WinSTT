/**
 * no-literal-string — untranslated user-visible text guard.
 *
 * Replaces the old ESLint pass (`eslint src`, whose ONLY job was
 * `i18next/no-literal-string`). Biome has no equivalent rule, so this standalone
 * scanner reproduces it — and goes further: it flags literal text that should
 * have gone through the i18n layer (`t(...)` / `<Trans>`), in a
 * heavily-localized app (20 locales).
 *
 * Scope:
 *   • checks  src/**\/*.{ts,tsx}
 *   • skips   *.{test,spec}.{ts,tsx}, *test-helpers*, *.d.ts, src/bindings.ts
 *   • flags   (1) JSX text nodes between tags;
 *             (2) literal values of user-visible JSX attributes — the
 *                 `USER_VISIBLE_ATTRS` set (aria-label, placeholder, title,
 *                 alt, label, hint, caption, …) plus any prop whose name ends
 *                 in Label/Placeholder/Title/Description/Tooltip/Hint/Caption/
 *                 Subtitle. A value counts as literal when it is a string
 *                 literal or a template literal whose static parts carry text
 *                 — including the branches of `c ? "x" : "y"`, `a ?? "x"` /
 *                 `a || "x"`, and expression-bodied render props
 *                 (`removeLabel={(v) => `Remove ${v}`}`);
 *             (3) the first argument of the toast helper (`toast(...)`,
 *                 `toast.success|error|info|warning|message|loading(...)`).
 *             Arbitrary string literals elsewhere are NOT checked.
 *   • allowed <Trans>…</Trans> children (the component owns its own i18n).
 *   • skipped strings with no letters (punctuation / digits / arrows / emoji),
 *             all-caps acronyms & hotkey tokens (PTT, LLM, GPU · CPU), and HTML
 *             entities — mirroring the plugin's `words.exclude` defaults. For
 *             attribute / toast values, single identifier-shaped tokens
 *             (`snake_case`, `kebab-case`, `camelCase`, URLs, paths) are
 *             skipped too.
 *
 * Suppression: honors the SAME comments the codebase already carries —
 *   /* eslint-disable i18next/no-literal-string *\/            (file/region)
 *   /* eslint-enable  i18next/no-literal-string *\/            (closes a region)
 *   // eslint-disable-next-line i18next/no-literal-string      (one line)
 * A bare `eslint-disable` / `eslint-disable-next-line` (no rule list) also
 * suppresses, matching ESLint semantics. Suppression is keyed on the line the
 * flagged value STARTS on (the text node / attribute value / toast argument).
 *
 * Usage:
 *   bun tools/i18n/check-no-literal-string.ts            # human report; exit 1 on any hit
 *   bun tools/i18n/check-no-literal-string.ts --json     # machine-readable
 *   bun tools/i18n/check-no-literal-string.ts --quiet    # only print on failure
 *
 * Tests: tools/i18n/check-no-literal-string.test.ts (`bun test tools/i18n`).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "@babel/parser";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.join(__dirname, "..", "..", "src");

const SKIP_FILE = /(\.d\.ts$)|(\.(test|spec)\.tsx?$)|(test-helpers)/;
const BINDINGS = path.join(SRC_DIR, "bindings.ts");

export type ViolationKind = "text" | "attribute" | "toast";

export interface Violation {
	column: number;
	file: string;
	kind: ViolationKind;
	line: number;
	text: string;
	/** Attribute / callee name for `attribute` and `toast` hits. */
	where?: string;
}

/** Exact JSX attribute names whose value is read or shown to the user. */
const USER_VISIBLE_ATTRS = new Set([
	"aria-label",
	"aria-description",
	"aria-placeholder",
	"aria-roledescription",
	"aria-valuetext",
	"placeholder",
	"title",
	"alt",
	"label",
	"tooltip",
	"description",
	"hint",
	"subtitle",
	"caption",
]);

/** Component props carrying display text: `emptyLabel`, `dialogTitle`, `fieldHint`, … */
const USER_VISIBLE_PROP_SUFFIX =
	/[a-z0-9](Label|Placeholder|Title|Description|Tooltip|Hint|Caption|Subtitle)$/;

export function isUserVisibleAttribute(name: string): boolean {
	return USER_VISIBLE_ATTRS.has(name) || USER_VISIBLE_PROP_SUFFIX.test(name);
}

/** Toast calls whose first argument is the visible message. */
const TOAST_CALLEE = /^toast(\.(success|error|info|warning|message|loading))?$/;

function listSourceFiles(dir: string): string[] {
	const out: string[] = [];
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			if (entry.name === "node_modules") continue;
			out.push(...listSourceFiles(full));
		} else if (/\.tsx?$/.test(entry.name)) {
			if (SKIP_FILE.test(full)) continue;
			if (path.resolve(full) === path.resolve(BINDINGS)) continue;
			out.push(full);
		}
	}
	return out;
}

/** True when a string is user-facing text that should be translated. */
export function isTranslatable(raw: string): boolean {
	// Strip HTML entities (&nbsp; &mdash; &#8230; …) so they don't read as words.
	const t = raw.replace(/&[a-zA-Z][a-zA-Z0-9]*;|&#\d+;/g, " ").trim();
	if (!t) return false;
	// No letters at all → punctuation / digits / arrows / emoji / separators.
	if (!/\p{L}/u.test(t)) return false;
	// All-caps acronym / hotkey token with no lowercase letter, built only from
	// Latin caps, digits and separators: PTT, LLM, ONNX, "GPU · CPU", "CTRL+V".
	if (!/\p{Ll}/u.test(t) && /^[A-Z0-9 _\-+/.,:;·—–|()[\]]+$/u.test(t)) {
		return false;
	}
	return true;
}

/**
 * Attribute values are often machine tokens rather than prose (`label="stt"`
 * is still prose-shaped, but `title="stt_model"`, `label="sttModel"`, a URL or
 * a file path are not). A single word with an internal separator, a camelCase
 * hump, or a URL/path shape is treated as an identifier.
 */
function looksLikeIdentifier(raw: string): boolean {
	// A trailing ellipsis marks a token prefix (`sk-…` API-key placeholders).
	const t = raw.trim().replace(/(…|\.\.\.)$/, "");
	if (/\s/.test(t)) return false;
	if (/^[a-z][a-z0-9]*([_\-.:/][a-z0-9]*)+$/.test(t)) return true;
	if (/^[a-z]+[A-Z][A-Za-z0-9]*$/.test(t)) return true;
	if (/^(https?:|mailto:|\/|\.\/|#)/.test(t)) return true;
	return false;
}

type Comment = { value: string; loc: { start: { line: number } } };

interface AstNode {
	readonly [key: string]: unknown;
	readonly loc?: {
		readonly start: { readonly column: number; readonly line: number };
	} | null;
	readonly type: string;
}

function isAstNode(value: unknown): value is AstNode {
	return (
		typeof value === "object" &&
		value !== null &&
		"type" in value &&
		typeof value.type === "string"
	);
}

/** Build the set of line numbers where the rule is suppressed by comments. */
function disabledLines(comments: Comment[], totalLines: number): Set<number> {
	const RULE = "i18next/no-literal-string";
	// A directive targets this rule if it names it explicitly, or is a bare
	// disable (no rule list — only an optional `-- reason`).
	const targets = (body: string, kind: "disable" | "disable-next-line") => {
		const re = new RegExp(`eslint-${kind}\\b([^\\n]*)`);
		const m = body.match(re);
		if (!m) return false;
		const rest = (m[1] ?? "").split("--")[0]?.trim() ?? "";
		return rest === "" || rest.includes(RULE);
	};
	const enables = (body: string) => {
		const m = body.match(/eslint-enable\b([^\n]*)/);
		if (!m) return false;
		const rest = (m[1] ?? "").split("--")[0]?.trim() ?? "";
		return rest === "" || rest.includes(RULE);
	};

	const disabled = new Set<number>();
	let regionOpen: number | null = null;
	const sorted = [...comments].sort(
		(a, b) => a.loc.start.line - b.loc.start.line,
	);
	for (const c of sorted) {
		const line = c.loc.start.line;
		const body = c.value;
		if (targets(body, "disable-next-line")) {
			disabled.add(line + 1);
			continue;
		}
		if (enables(body) && !/eslint-disable/.test(body)) {
			if (regionOpen !== null) {
				for (let l = regionOpen; l <= line; l++) disabled.add(l);
				regionOpen = null;
			}
			continue;
		}
		if (targets(body, "disable")) {
			if (regionOpen === null) regionOpen = line;
		}
	}
	if (regionOpen !== null) {
		for (let l = regionOpen; l <= totalLines; l++) disabled.add(l);
	}
	return disabled;
}

function jsxName(value: unknown): string {
	if (!isAstNode(value)) return "";
	if (value.type === "JSXIdentifier") {
		return typeof value["name"] === "string" ? value["name"] : "";
	}
	if (value.type === "JSXMemberExpression") {
		return `${jsxName(value["object"])}.${jsxName(value["property"])}`;
	}
	if (value.type === "JSXNamespacedName") {
		return `${jsxName(value["namespace"])}:${jsxName(value["name"])}`;
	}
	return "";
}

function calleeName(value: unknown): string {
	if (!isAstNode(value)) return "";
	if (value.type === "Identifier") {
		return typeof value["name"] === "string" ? value["name"] : "";
	}
	if (value.type === "MemberExpression" && value["computed"] !== true) {
		const object = calleeName(value["object"]);
		const property = calleeName(value["property"]);
		return object && property ? `${object}.${property}` : "";
	}
	return "";
}

function templateQuasiText(value: unknown): string {
	if (!isAstNode(value)) return "";
	const chunk = value["value"];
	if (typeof chunk !== "object" || chunk === null) return "";
	const cooked = "cooked" in chunk ? chunk.cooked : undefined;
	return typeof cooked === "string" ? cooked : "";
}

/** Literal-ish expressions inside a value, paired with the node they start at. */
function literalTexts(value: unknown): Array<{ node: AstNode; text: string }> {
	if (!isAstNode(value)) return [];
	switch (value.type) {
		case "StringLiteral":
			return typeof value["value"] === "string"
				? [{ node: value, text: value["value"] }]
				: [];
		case "TemplateLiteral": {
			const quasis = value["quasis"];
			if (!Array.isArray(quasis)) return [];
			// Join the static chunks; interpolations become a neutral gap so a
			// `${n} rows deleted` template is still caught while `${a} · ${b}`
			// (no letters) is not.
			return [{ node: value, text: quasis.map(templateQuasiText).join(" ") }];
		}
		case "ConditionalExpression":
			return [
				...literalTexts(value["consequent"]),
				...literalTexts(value["alternate"]),
			];
		case "LogicalExpression":
			return [...literalTexts(value["left"]), ...literalTexts(value["right"])];
		// Render-prop labels: `removeLabel={(v) => `Remove ${v}`}`.
		case "ArrowFunctionExpression":
			return literalTexts(value["body"]);
		case "JSXExpressionContainer":
		case "TSAsExpression":
		case "TSSatisfiesExpression":
		case "ParenthesizedExpression":
			return literalTexts(value["expression"]);
		default:
			return [];
	}
}

const SKIP_KEYS = new Set([
	"loc",
	"start",
	"end",
	"range",
	"leadingComments",
	"trailingComments",
	"innerComments",
	"comments",
	"extra",
	"tokens",
]);

/** Scan one source text. Pure — exported for the checker's tests. */
export function scanSource(code: string, rel: string): Violation[] {
	let ast: ReturnType<typeof parse>;
	try {
		ast = parse(code, {
			sourceType: "module",
			plugins: ["jsx", "typescript", "decorators-legacy"],
			errorRecovery: true,
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(`parse failed: ${rel}: ${message}`);
	}
	const totalLines = code.split("\n").length;
	const comments: Comment[] = (ast.comments ?? []).flatMap((comment) =>
		comment.loc
			? [
					{
						value: comment.value,
						loc: { start: { line: comment.loc.start.line } },
					},
				]
			: [],
	);
	const disabled = disabledLines(comments, totalLines);
	const found: Violation[] = [];

	const report = (
		node: AstNode,
		kind: ViolationKind,
		text: string,
		where?: string,
	) => {
		const line = node.loc?.start?.line ?? 0;
		if (disabled.has(line)) return;
		found.push({
			file: rel,
			line,
			column: (node.loc?.start?.column ?? 0) + 1,
			kind,
			...(where ? { where } : {}),
			text: text.replace(/\s+/g, " ").trim().slice(0, 80),
		});
	};
	const reportLiterals = (
		value: unknown,
		kind: ViolationKind,
		where: string,
	) => {
		for (const { node, text } of literalTexts(value)) {
			if (!isTranslatable(text) || looksLikeIdentifier(text)) continue;
			report(node, kind, text, where);
		}
	};

	// Manual walk carrying JSX-element ancestry so <Trans> children are exempt.
	const walk = (value: unknown, insideTrans: boolean) => {
		if (!isAstNode(value)) return;
		const node = value;
		if (node.type === "JSXText") {
			if (insideTrans) return;
			const text = node["value"];
			if (typeof text !== "string" || !isTranslatable(text)) return;
			report(node, "text", text);
			return;
		}
		if (node.type === "JSXAttribute") {
			const name = jsxName(node["name"]);
			if (isUserVisibleAttribute(name)) {
				reportLiterals(node["value"], "attribute", name);
			}
		}
		if (node.type === "CallExpression") {
			const callee = calleeName(node["callee"]);
			const callArgs = node["arguments"];
			if (TOAST_CALLEE.test(callee) && Array.isArray(callArgs)) {
				reportLiterals(callArgs[0], "toast", callee);
			}
		}
		let nextTrans = insideTrans;
		if (node.type === "JSXElement") {
			const openingElement = node["openingElement"];
			const name = isAstNode(openingElement)
				? jsxName(openingElement["name"])
				: "";
			// `Trans` or any `*.Trans` (e.g. namespaced re-export).
			if (name === "Trans" || name.endsWith(".Trans")) nextTrans = true;
		}
		for (const key of Object.keys(node)) {
			if (SKIP_KEYS.has(key)) continue;
			const val = node[key];
			if (Array.isArray(val)) {
				for (const child of val) walk(child, nextTrans);
			} else {
				walk(val, nextTrans);
			}
		}
	};
	walk(ast.program, false);
	return found;
}

function main() {
	const args = new Set(process.argv.slice(2));
	const JSON_OUT = args.has("--json");
	const QUIET = args.has("--quiet");
	const files = listSourceFiles(SRC_DIR);
	const violations: Violation[] = [];
	const parseErrors: string[] = [];
	for (const file of files) {
		const rel = path
			.relative(path.join(__dirname, "..", ".."), file)
			.replace(/\\/g, "/");
		try {
			violations.push(...scanSource(fs.readFileSync(file, "utf8"), rel));
		} catch (error) {
			parseErrors.push(error instanceof Error ? error.message : String(error));
		}
	}

	if (JSON_OUT) {
		console.log(
			JSON.stringify(
				{ violations, parseErrors, scanned: files.length },
				null,
				2,
			),
		);
		process.exit(violations.length || parseErrors.length ? 1 : 0);
	}

	if (parseErrors.length) {
		console.error(`\n⚠ ${parseErrors.length} file(s) failed to parse:`);
		for (const e of parseErrors) console.error(`  ${e}`);
	}

	if (violations.length === 0) {
		if (!QUIET) {
			console.log(
				`✓ no-literal-string: ${files.length} files clean — no untranslated JSX text, attributes or toasts.`,
			);
		}
		process.exit(parseErrors.length ? 1 : 0);
	}

	console.error(
		`\n✗ no-literal-string: ${violations.length} untranslated literal(s) in ${
			new Set(violations.map((v) => v.file)).size
		} file(s).\n`,
	);
	for (const v of violations) {
		const where = v.where ? ` [${v.where}]` : "";
		console.error(`  ${v.file}:${v.line}:${v.column}${where}  "${v.text}"`);
	}
	console.error(
		`\nWrap the text in the i18n layer (t(...) / <Trans>), or suppress a` +
			` deliberate case with\n  // eslint-disable-next-line i18next/no-literal-string -- <why>\n`,
	);
	process.exit(1);
}

if (import.meta.main) main();
