import { describe, expect, test } from "bun:test";
import { invocationLog, mockCommand, mockCommandError } from "@test/native";
import { claimDefaultShortcutBinding } from "./reset-shortcut";

describe("claimDefaultShortcutBinding", () => {
	test("claims the default through the native reset command", async () => {
		mockCommand(
			"hotkey_reset_binding",
			() => ({ success: true, binding: null, error: null }) as never,
		);

		await claimDefaultShortcutBinding("repaste", "reset failed");

		expect(invocationLog()).toEqual([
			{ cmd: "hotkey_reset_binding", args: { id: "repaste" } },
		]);
	});

	test("rejects when the native registry cannot claim the default", async () => {
		mockCommand(
			"hotkey_reset_binding",
			() =>
				({
					success: false,
					binding: null,
					error: "Default shortcut is already registered",
				}) as never,
		);

		await expect(
			claimDefaultShortcutBinding("transcribe", "reset failed"),
		).rejects.toThrow("Default shortcut is already registered");
	});

	test("rejects command-level failures", async () => {
		mockCommandError("hotkey_reset_binding", "shortcut service unavailable");

		await expect(
			claimDefaultShortcutBinding("transforms", "reset failed"),
		).rejects.toThrow("shortcut service unavailable");
	});
});
