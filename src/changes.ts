import { readFileSync, statSync } from "node:fs";
import { diff } from "node:util";

// Snapshots never go into session entries. Bound both disk reads and the quadratic worst case of diff.
const MAX_BYTES = 512 * 1024;
const MAX_TOKENS = 4096;
const words = new Intl.Segmenter("zh", { granularity: "word" });

function lf(text: string) {
	return text.replace(/\r\n?/g, "\n");
}

export function snapshot(path: string): string | undefined {
	try {
		const stat = statSync(path);
		if (!stat.isFile() || stat.size > MAX_BYTES) return;
		const bytes = readFileSync(path);
		if (bytes.length <= MAX_BYTES && !bytes.includes(0)) return lf(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
	}
	return undefined;
}

interface Span {
	start: number;
	end: number;
	text: string;
}

/** Verify the local postimage against the arguments. Never credit an arbitrary disk diff to the tool. */
function replacements(before: string, after: string, tool: string, input: Record<string, unknown>): Span[] | undefined {
	if (tool === "write") {
		if (typeof input.content !== "string" || lf(input.content).replace(/^\uFEFF/, "") !== after) return;
		return [{ start: 0, end: before.length, text: after }];
	}
	if (tool !== "edit" || !Array.isArray(input.edits)) return;
	const spans: Span[] = [];
	for (const edit of input.edits) {
		if (typeof edit?.oldText !== "string" || typeof edit.newText !== "string") return;
		const old = lf(edit.oldText);
		const start = before.indexOf(old);
		if (!old || start < 0 || before.indexOf(old, start + old.length) !== -1) return;
		spans.push({ start, end: start + old.length, text: lf(edit.newText) });
	}
	spans.sort((a, b) => a.start - b.start);
	let cursor = 0;
	let expected = "";
	for (const { start, end, text } of spans) {
		if (cursor > start) return;
		expected += before.slice(cursor, start) + text;
		cursor = end;
	}
	if (expected + before.slice(cursor) === after) return spans;
}

// Report matching UTF-16 ranges. Cut only at code point boundaries. Trim shared ends before
// running Myers; for distant edits in long files first separate the unchanged lines.
type Match = (from: number, to: number, length: number) => void;
function matches(before: string, after: string, keep: Match, direct: boolean, budget = { left: MAX_TOKENS ** 2 }): void {
	let start = 0;
	while (start < before.length && before.codePointAt(start) === after.codePointAt(start)) {
		start += before.codePointAt(start)! > 0xffff ? 2 : 1;
	}
	keep(0, 0, start);
	let a = before.length;
	let b = after.length;
	while (a > start && b > start && before[a - 1] === after[b - 1]) {
		a--;
		b--;
	}
	if (a < before.length && /[\uDC00-\uDFFF]/.test(before[a])) {
		a++;
		b++;
	}
	keep(a, b, before.length - a);
	if (a === start || b === start) return;
	const old = before.slice(start, a);
	const next = after.slice(start, b);
	const byLine = old.length + next.length > MAX_TOKENS;
	// For prose, compare words rather than matching stray letters across unrelated words.
	// External drift must instead prove exact survival, including every space.
	function units(s: string) {
		if (byLine) return s.match(/[^\n]*\n|[^\n]+/g) ?? [];
		if (!direct) return [...s];
		return Array.from(words.segment(s), ({ segment }) => segment);
	}
	const left = units(old);
	const right = units(next);
	if (left.length + right.length > MAX_TOKENS || (budget.left -= (left.length + right.length) ** 2) < 0) {
		throw new RangeError("comparison limit");
	}
	let x = start;
	let y = start;
	let lastX = x;
	let lastY = y;
	function refine() {
		if (x === lastX || y === lastY) return;
		if (byLine) {
			if (x - lastX === old.length && y - lastY === next.length) throw new RangeError("comparison limit");
			matches(before.slice(lastX, x), after.slice(lastY, y), (i, j, n) => keep(lastX + i, lastY + j, n), direct, budget);
		} else if (direct) {
			// A single token can contain an entire unchanged phrase (e.g. a long identifier).
			const oldPart = before.slice(lastX, x);
			const newPart = after.slice(lastY, y);
			if (oldPart.length >= 3 && newPart.length >= 3) {
				matches(oldPart, newPart, (i, j, n) => {
					if (n >= 3) keep(lastX + i, lastY + j, n);
				}, false, budget);
			}
		}
	}
	let runX = x;
	let runY = y;
	function flush() {
		if (lastX > runX) keep(runX, runY, lastX - runX);
	}
	for (const [op, value] of diff(left, right)) {
		if (op === 0 && (!direct || byLine || !/^[ \t]+$/.test(value))) {
			if (x !== lastX || y !== lastY) {
				flush();
				refine();
				runX = x;
				runY = y;
			}
			lastX = x + value.length;
			lastY = y + value.length;
		}
		if (op !== -1) x += value.length;
		if (op !== 1) y += value.length;
	}
	flush();
	refine();
}

/** A set bit means this code unit came from a successful direct change. External inserts start clear. */
function carry(before: string, after: string, previous: Uint8Array, direct: boolean) {
	if (before === after) return previous;
	const mask = new Uint8Array(after.length).fill(direct ? 1 : 0);
	matches(before, after, (from, to, n) => mask.set(previous.subarray(from, from + n), to), direct);
	return mask;
}

interface Version {
	text: string;
	mask: Uint8Array;
	// Number of consecutive UTF-16 units ending here from one verified newText or write.
	// Unlike the change mask this includes repeated words, for read-only context only.
	provided: Uint32Array;
}

export interface ChangedFile extends Omit<Version, "provided"> {
	path: string;
	original: string;
	provided?: Uint32Array;
}

export class Draft {
	readonly original?: string;
	version?: Version;
	gap?: string;

	constructor(path: string) {
		this.original = snapshot(path);
	}

	record(before: string | undefined, after: string | undefined, tool: string, input: Record<string, unknown>) {
		if (this.original === undefined || before === undefined || after === undefined) {
			this.gap = "snapshot unavailable or over 512 KiB";
			return;
		}
		const edits = replacements(before, after, tool, input);
		if (!edits) {
			this.gap = "unverified local change";
			return;
		}
		try {
			const prev = this.version;
			const prior = prev ? carry(prev.text, before, prev.mask, false) : new Uint8Array(before.length);
			const mask = new Uint8Array(after.length);
			const provided = new Uint32Array(after.length);
			let cursor = 0;
			let offset = 0;
			function copyUntil(end: number) {
				mask.set(prior.subarray(cursor, end), cursor + offset);
				// Drift invalidates context. Even a direct deletion breaks continuity at the join.
				if (prev && prev.text === before) {
					for (let i = cursor; i < end; i++) provided[i + offset] = Math.min(prev.provided[i], i - cursor + 1);
				}
			}
			for (const { start, end, text } of edits) {
				copyUntil(start);
				const changed = carry(before.slice(start, end), text, prior.subarray(start, end), true);
				mask.set(changed, start + offset);
				for (let i = 0; i < text.length; i++) provided[start + offset + i] = i + 1;
				offset += text.length - (end - start);
				cursor = end;
			}
			copyUntil(before.length);
			this.version = { text: after, mask, provided };
		} catch {
			this.gap = "comparison limit";
		}
	}

	finish(path: string): ChangedFile | undefined {
		const { original, version } = this;
		if (original === undefined || !version) return;
		const { text, mask } = version;
		const final = snapshot(path);
		if (final === undefined) {
			this.gap = "final snapshot unavailable";
			return;
		}
		if (!final || final === original) return;
		try {
			const surviving = carry(text, final, mask, false);
			// Reinstated original text is not an addition, even if a tool retyped it.
			matches(original, final, (_from, to, n) => surviving.fill(0, to, to + n), true);
			return { path, original, text: final, mask: surviving, provided: text === final ? version.provided : undefined };
		} catch {
			this.gap = "comparison limit";
		}
	}
}
