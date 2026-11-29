/**
 * Minimal searchable command list (cmdk-shaped API) styled with WinSTT surface
 * tokens. The grid only needs it for short column pickers, so it is a plain
 * React list: the input filters items by their `value`, keywords and text,
 * ArrowUp/ArrowDown move the active item and Enter selects it.
 */
import {
	type ComponentProps,
	createContext,
	isValidElement,
	type KeyboardEvent,
	type ReactNode,
	type RefObject,
	useContext,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { cn } from "@/shared/lib/cn";
import { SearchIcon } from "./icons";

interface CommandContextValue {
	active: string | null;
	listId: string;
	onSelects: Map<string, () => void>;
	rootRef: RefObject<HTMLDivElement | null>;
	search: string;
	setActive: (value: string | null) => void;
	setSearch: (value: string) => void;
}

const CommandContext = createContext<CommandContextValue | null>(null);

function useCommand(): CommandContextValue {
	const context = useContext(CommandContext);
	if (!context) {
		throw new Error("Command parts must be rendered inside <Command>");
	}
	return context;
}

const ITEM_SELECTOR = "[data-command-item]";

function nodeText(node: ReactNode): string {
	if (typeof node === "string" || typeof node === "number") {
		return String(node);
	}
	if (Array.isArray(node)) {
		return node.map(nodeText).join(" ");
	}
	if (isValidElement<{ children?: ReactNode }>(node)) {
		return nodeText(node.props.children);
	}
	return "";
}

function visibleItemValues(root: HTMLElement | null): string[] {
	if (!root) {
		return [];
	}
	return Array.from(root.querySelectorAll<HTMLElement>(ITEM_SELECTOR)).flatMap(
		(element) => {
			const value = element.dataset["value"];
			return value === undefined || element.hidden ? [] : [value];
		},
	);
}

export function Command({ className, ...props }: ComponentProps<"div">) {
	const rootRef = useRef<HTMLDivElement>(null);
	const [search, setSearch] = useState("");
	const [active, setActive] = useState<string | null>(null);
	const [onSelects] = useState(() => new Map<string, () => void>());
	const listId = useId();

	// Keep an active item like cmdk: the first visible one whenever the current
	// active item is filtered out (or none is set yet).
	useLayoutEffect(() => {
		const values = visibleItemValues(rootRef.current);
		if (active === null || !values.includes(active)) {
			const first = values[0] ?? null;
			if (first !== active) {
				setActive(first);
			}
		}
	});

	return (
		<CommandContext.Provider
			value={{
				active,
				listId,
				onSelects,
				rootRef,
				search,
				setActive,
				setSearch,
			}}
		>
			<div
				ref={rootRef}
				className={cn(
					"flex h-full w-full flex-col overflow-hidden rounded-md bg-surface-5 text-foreground",
					className,
				)}
				{...props}
			/>
		</CommandContext.Provider>
	);
}

export function CommandInput({
	className,
	onKeyDown,
	...props
}: Omit<ComponentProps<"input">, "value" | "onChange">) {
	const { active, listId, onSelects, rootRef, search, setActive, setSearch } =
		useCommand();

	const onInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
		onKeyDown?.(event);
		if (event.defaultPrevented) {
			return;
		}
		if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			event.preventDefault();
			const values = visibleItemValues(rootRef.current);
			if (values.length === 0) {
				return;
			}
			const index = active === null ? -1 : values.indexOf(active);
			const step = event.key === "ArrowDown" ? 1 : -1;
			const next = (index + step + values.length) % values.length;
			setActive(values[next] ?? null);
		} else if (event.key === "Enter" && active !== null) {
			event.preventDefault();
			onSelects.get(active)?.();
		}
	};

	return (
		<div className="flex items-center gap-2 border-divider border-b px-2.5">
			<SearchIcon className="size-4 shrink-0 text-foreground-muted" />
			<input
				aria-autocomplete="list"
				aria-controls={listId}
				aria-expanded
				autoComplete="off"
				className={cn(
					"flex h-9 w-full bg-transparent text-body text-foreground outline-none placeholder:text-foreground-muted disabled:cursor-not-allowed disabled:opacity-50",
					className,
				)}
				onChange={(event) => setSearch(event.target.value)}
				onKeyDown={onInputKeyDown}
				role="combobox"
				spellCheck={false}
				type="text"
				value={search}
				{...props}
			/>
		</div>
	);
}

export function CommandList({ className, ...props }: ComponentProps<"div">) {
	const { listId } = useCommand();
	return (
		<div
			className={cn(
				"max-h-[300px] overflow-y-auto overflow-x-hidden p-1",
				className,
			)}
			id={listId}
			role="listbox"
			{...props}
		/>
	);
}

export function CommandEmpty(props: ComponentProps<"div">) {
	const { rootRef } = useCommand();
	const [empty, setEmpty] = useState(false);
	// The visible-item count is a DOM fact (items hide themselves), so it is read
	// after every commit rather than derived during render.
	useLayoutEffect(() => {
		const next = visibleItemValues(rootRef.current).length === 0;
		if (next !== empty) {
			setEmpty(next);
		}
	});
	if (!empty) {
		return null;
	}
	return (
		<div
			className="py-4 text-center text-body text-foreground-muted"
			{...props}
		/>
	);
}

export function CommandGroup({ className, ...props }: ComponentProps<"div">) {
	return (
		<div
			className={cn("overflow-hidden p-1 text-foreground", className)}
			role="presentation"
			{...props}
		/>
	);
}

interface CommandItemProps extends Omit<ComponentProps<"div">, "onSelect"> {
	keywords?: readonly string[];
	onSelect?: (value: string) => void;
	value?: string;
}

export function CommandItem({
	className,
	children,
	keywords,
	onSelect,
	value: valueProp,
	...props
}: CommandItemProps) {
	const { active, onSelects, search, setActive } = useCommand();
	const text = nodeText(children).trim();
	const value = valueProp ?? text;
	const id = useId();

	const haystack = [value, text, ...(keywords ?? [])].join(" ").toLowerCase();
	const query = search.trim().toLowerCase();
	const hidden = query !== "" && !haystack.includes(query);
	const selected = !hidden && active === value;

	const select = () => onSelect?.(value);
	useLayoutEffect(() => {
		onSelects.set(value, select);
		return () => {
			if (onSelects.get(value) === select) {
				onSelects.delete(value);
			}
		};
	});

	return (
		<div
			aria-selected={selected}
			className={cn(
				"relative flex cursor-pointer select-none items-center gap-2 rounded-sm px-2 py-1.5 text-body text-foreground outline-none transition-colors data-[disabled=true]:pointer-events-none data-[disabled=true]:opacity-50 data-[selected=true]:bg-surface-hover [&_svg]:size-4 [&_svg]:shrink-0",
				className,
			)}
			data-command-item=""
			data-selected={selected}
			data-value={value}
			hidden={hidden}
			id={id}
			onClick={select}
			onPointerMove={() => {
				if (!selected) {
					setActive(value);
				}
			}}
			role="option"
			tabIndex={-1}
			{...props}
		>
			{children}
		</div>
	);
}
