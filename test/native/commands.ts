/**
 * Typed fake for the generated tauri-specta command boundary.
 *
 * Production calls `commands.someCommand(a, b)` from `@/bindings`, which calls
 * `__TAURI_INTERNALS__.invoke("some_command", { a, b })`. This module owns that
 * `invoke` in tests. Fakes are keyed by the REAL snake_case command name, and
 * the name, positional arguments, and resolved value are all derived from
 * `typeof commands` — so a renamed or removed Rust command is a type error in
 * every test that fakes it.
 *
 * - Commands returning `Result<T, E>` are faked with an impl returning `T`.
 *   Use `mockCommandError(name, error)` (or reject with a non-`Error` value) to
 *   produce the binding's `{ status: "error", error }` branch.
 * - Unmocked commands resolve `undefined` (the historical default), but are
 *   still recorded, so `commandCalls(name)` works without a fake.
 * - `plugin:*` commands are not in the bindings; fake them with
 *   `mockPluginCommand`. The `plugin:event|*` family is owned by `./events`.
 */
import { type Mock, mock } from "bun:test";
import type { commands } from "@/bindings";

type Commands = typeof commands;
type CommandKey = keyof Commands & string;

/** `sttListModels` → `stt_list_models` (tail-recursive, digits unchanged). */
export type CamelToSnake<
	S extends string,
	Acc extends string = "",
> = S extends `${infer Head}${infer Tail}`
	? CamelToSnake<
			Tail,
			`${Acc}${Head extends Lowercase<Head> ? Head : `_${Lowercase<Head>}`}`
		>
	: Acc;

type SnakeToKey = { [K in CommandKey as CamelToSnake<K>]: K };

/** Every real backend command name the renderer can invoke. */
export type CommandName = keyof SnakeToKey;

type CommandFn<N extends CommandName> = Commands[SnakeToKey[N]];

/** Positional arguments of the generated binding (`commands.x(...args)`). */
export type CommandArgs<N extends CommandName> = Parameters<CommandFn<N>>;

type Settled<N extends CommandName> = Awaited<ReturnType<CommandFn<N>>>;

/** What the backend resolves with (the `T` of a `Result<T, E>` command). */
export type CommandReturn<N extends CommandName> = [Settled<N>] extends [
	{ status: "ok"; data: infer T } | { status: "error"; error: unknown },
]
	? T
	: Settled<N>;

/** The `E` of a `Result<T, E>` command (`never` for infallible commands). */
export type CommandErrorOf<N extends CommandName> = [Settled<N>] extends [
	{ status: "ok"; data: unknown } | { status: "error"; error: infer E },
]
	? E
	: never;

export type CommandImpl<N extends CommandName> = (
	...args: CommandArgs<N>
) => CommandReturn<N> | Promise<CommandReturn<N>>;

export type PluginCommandName = `plugin:${string}`;

type PluginImpl = (args: Record<string, unknown> | undefined) => unknown;

export interface InvocationRecord {
	readonly args: Record<string, unknown> | undefined;
	readonly cmd: string;
}

type AnyImpl = (...args: unknown[]) => unknown;

const commandFakes = new Map<string, AnyImpl>();
const pluginFakes = new Map<string, PluginImpl>();
const invocations: InvocationRecord[] = [];

/**
 * Fake one generated command. Returns the bun `mock()` wrapping `impl`, so
 * `expect(fake).toHaveBeenCalledWith(...)` sees the binding's positional args.
 * Re-mocking a name replaces the previous fake. Cleared after every test.
 */
export function mockCommand<N extends CommandName>(
	name: N,
	impl?: CommandImpl<N>,
): Mock<CommandImpl<N>> {
	const fake = mock(
		impl ?? ((() => undefined) as unknown as CommandImpl<N>),
	) as Mock<CommandImpl<N>>;
	commandFakes.set(name, fake as unknown as AnyImpl);
	return fake;
}

/**
 * Make a `Result<T, E>` command resolve `{ status: "error", error }`, exactly
 * as when the Rust command returns `Err(error)` (Tauri rejects with the
 * serialized error, and the binding converts that rejection).
 */
export function mockCommandError<N extends CommandName>(
	name: N,
	error: CommandErrorOf<N>,
): Mock<CommandImpl<N>> {
	return mockCommand(name, (() =>
		Promise.reject(error)) as unknown as CommandImpl<N>);
}

/** Fake a Tauri plugin command (e.g. `plugin:dialog|open`). */
export function mockPluginCommand(
	name: PluginCommandName,
	impl: PluginImpl,
): Mock<PluginImpl> {
	const fake = mock(impl);
	pluginFakes.set(name, fake);
	return fake;
}

/** Positional args of every invocation of `name` this test, in call order. */
export function commandCalls<N extends CommandName>(name: N): CommandArgs<N>[] {
	return invocations
		.filter((record) => record.cmd === name)
		.map((record) => Object.values(record.args ?? {}) as CommandArgs<N>);
}

/**
 * Raw `invoke(cmd, args)` log in call order: generated and `plugin:*` commands.
 * The `plugin:event|*` family is not recorded (see `emittedEvents` and
 * `nativeListenerCount` in `./events`).
 */
export function invocationLog(): readonly InvocationRecord[] {
	return invocations;
}

/** Names of every invoked command this test, in call order. */
export function invokedCommandNames(): string[] {
	return invocations.map((record) => record.cmd);
}

/**
 * The `__TAURI_INTERNALS__.invoke` implementation for non-event commands.
 * Generated bindings always pass `{ param1, param2 }` in parameter order, so
 * `Object.values(args)` is the binding's positional argument list (the
 * `native-harness` guard test proves that for every generated command).
 */
export function invokeCommand(
	cmd: string,
	args: Record<string, unknown> | undefined,
): Promise<unknown> {
	invocations.push({ cmd, args });
	try {
		if (cmd.startsWith("plugin:")) {
			const plugin = pluginFakes.get(cmd);
			return Promise.resolve(plugin ? plugin(args) : undefined);
		}
		const fake = commandFakes.get(cmd);
		return Promise.resolve(
			fake ? fake(...Object.values(args ?? {})) : undefined,
		);
	} catch (error) {
		return Promise.reject(error);
	}
}

export function resetCommandFakes(): void {
	commandFakes.clear();
	pluginFakes.clear();
	invocations.length = 0;
}
