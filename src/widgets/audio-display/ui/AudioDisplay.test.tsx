import {
	afterEach,
	beforeEach,
	describe,
	expect,
	mock,
	spyOn,
	test,
} from "bun:test";
import { render } from "@testing-library/react";
import { commandCalls, mockCommand } from "@test/native";
import { IntlProvider } from "@test/render";
import * as dragDrop from "@/shared/api/adapter/drag-drop";
import * as helpers from "../lib/audio-display-helpers";
import { AudioDisplay } from "./AudioDisplay";

afterEach(() => {
	mock.restore();
});

/** `getFilePath` resolves a dropped DOM File through the path map Tauri's
 *  drag-drop events populate (`fileToTauriPath`); stub that lookup. */
function resolveDroppedPathsTo(resolve: (file: File) => string): void {
	spyOn(dragDrop, "fileToTauriPath").mockImplementation(resolve);
}

function makeFile(name: string): File {
	return new File(["x"], name, { type: "application/octet-stream" });
}

describe("AudioDisplay", () => {
	test("renders without crashing", () => {
		const { container } = render(
			<IntlProvider>
				<AudioDisplay />
			</IntlProvider>,
		);
		expect(container.firstElementChild).not.toBeNull();
	});
});

describe("AudioDisplay helpers — getExtension", () => {
	const cases: [string, string][] = [
		["song.MP3", ".mp3"],
		["movie.mp4", ".mp4"],
		["noext", ""],
		[".hidden", ".hidden"],
		["a.b.c.WAV", ".wav"],
	];
	test.each(cases)("getExtension(%s) -> %s", (name, expected) => {
		expect(helpers.getExtension(name)).toBe(expected);
	});
});

describe("AudioDisplay helpers — SUPPORTED_EXTENSIONS", () => {
	test("includes common audio + video extensions", () => {
		expect(helpers.SUPPORTED_EXTENSIONS.has(".mp3")).toBe(true);
		expect(helpers.SUPPORTED_EXTENSIONS.has(".mp4")).toBe(true);
		expect(helpers.SUPPORTED_EXTENSIONS.has(".webm")).toBe(true);
	});

	test("does not include unrelated extensions", () => {
		expect(helpers.SUPPORTED_EXTENSIONS.has(".txt")).toBe(false);
		expect(helpers.SUPPORTED_EXTENSIONS.has(".pdf")).toBe(false);
	});
});

describe("AudioDisplay helpers — collectDroppedFiles", () => {
	beforeEach(() => {
		resolveDroppedPathsTo((file) => `/tmp/${file.name}`);
	});

	test("keeps only supported extensions, preserving order", () => {
		const result = helpers.collectDroppedFiles([
			makeFile("one.mp3"),
			makeFile("doc.txt"),
			makeFile("two.mp4"),
			makeFile("image.png"),
		]);
		expect(result.map((f) => f.fileName)).toEqual(["one.mp3", "two.mp4"]);
		expect(result[0]?.filePath).toBe("/tmp/one.mp3");
	});

	test("drops files whose native path can't be resolved", () => {
		resolveDroppedPathsTo(() => "");
		const result = helpers.collectDroppedFiles([makeFile("song.mp3")]);
		expect(result).toEqual([]);
	});
});

describe("AudioDisplay helpers — enqueueDroppedFiles", () => {
	beforeEach(() => {
		resolveDroppedPathsTo((file) => `/tmp/${file.name}`);
		mockCommand("file_transcribe_enqueue", () => ["fq-1"]);
	});

	test("enqueues renderer-resolved dropped file paths", async () => {
		const count = await helpers.enqueueDroppedFiles([
			makeFile("a.wav"),
			makeFile("skip.txt"),
		]);
		expect(count).toBe(1);
		expect(commandCalls("file_transcribe_enqueue")).toEqual([
			[[{ fileName: "a.wav", filePath: "/tmp/a.wav" }]],
		]);
	});

	test("returns 0 and does not enqueue when nothing is transcribable", async () => {
		const count = await helpers.enqueueDroppedFiles([makeFile("doc.txt")]);
		expect(count).toBe(0);
		expect(commandCalls("file_transcribe_enqueue")).toEqual([]);
	});
});

describe("AudioDisplay helpers — getContainerClassName", () => {
	test("omits rounded classes when the listen surface is active", () => {
		const cls = helpers.getContainerClassName(true);
		expect(cls).not.toContain("rounded-lg");
		expect(cls).not.toContain("border ");
	});

	test("includes rounded corners when the normal main surface is active", () => {
		const cls = helpers.getContainerClassName(false);
		expect(cls).toContain("rounded-lg");
	});
});
