import { basename } from "node:path";
import type { ChangedFile } from "./changes.ts";

export const MIN_CHARS = 12;
export const MAX_REQUESTS = 24;
export const MAX_TEXT = 24_000;
const PART_SIZE = 6000;
const sentences = new Intl.Segmenter("zh", { granularity: "sentence" });

export type Target = string | { text: string[]; context: string };
interface Passage {
	location: string;
	target: Target;
}
interface Fragment {
	location: string;
	text: string;
	start: number;
	end: number;
}

/** Use the full local structure to exclude non-prose, even if the fences themselves didn't change. */
function* fragments({ path, original, text, mask }: ChangedFile): Generator<Fragment> {
	// Sequence alignment alone sees a move as a deletion plus an insertion.
	if (original) {
		const existing = new Set(Array.from(sentences.segment(original), ({ segment }) => segment.trim()));
		for (const { segment, index } of sentences.segment(text)) {
			if (existing.has(segment.trim())) mask.fill(0, index, index + segment.length);
		}
	}
	const front = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(text);
	if (front && /^[ \t]*(?:[^\n:]+:|[-?][ \t]|[#\[{|>])/m.test(front[1])) mask.fill(0, 0, front[0].length);
	for (const block of text.matchAll(/```[\s\S]*?(?:```|$)|<!--[\s\S]*?(?:-->|$)/g)) {
		mask.fill(0, block.index, block.index + block[0].length);
	}
	for (const tag of text.matchAll(/<\/?[A-Za-z!][^<>]*>/g)) {
		if (!/\n[^\S\n]*\n/.test(tag[0])) mask.fill(0, tag.index, tag.index + tag[0].length);
	}
	let line = 1;
	for (let start = 0; start < text.length;) {
		if (!mask[start]) {
			if (text[start++] === "\n") line++;
			continue;
		}
		let end = start;
		while (mask[end]) end++;
		const span = text.slice(start, end);
		let cursor = 0;
		for (const gap of span.matchAll(/\n(?:[^\S\n]*\n)+|$/g)) {
			const raw = span.slice(cursor, gap.index);
			const paragraph = raw.trim();
			if (paragraph) {
				const at = line + (raw.match(/^\s*/)?.[0].match(/\n/g)?.length ?? 0);
				const from = start + cursor + raw.length - raw.trimStart().length;
				yield { location: `${basename(path)}:${at}`, text: paragraph, start: from, end: from + paragraph.length };
			}
			line += (raw.match(/\n/g)?.length ?? 0) + (gap[0].match(/\n/g)?.length ?? 0);
			cursor = gap.index + gap[0].length;
		}
		start = end;
	}
}

function units(target: Target) {
	return typeof target === "string" ? target.length : target.text.reduce((sum, text) => sum + text.length, target.context.length);
}

/** A sentence may be read as context only if one direct replacement supplied it in full.
 * The judge receives separate, verbatim changed strings, not a reconstructed sentence. */
function* additions(file: ChangedFile): Generator<Passage> {
	const segments = sentences.segment(file.text);
	let group: Fragment[] = [];
	function* emit(): Generator<Passage> {
		const first = group[0];
		const last = group.at(-1);
		if (group.length > 1 && last && file.provided) {
			const sentence = segments.containing(first.start);
			if (sentence) {
				const context = sentence.segment.trim();
				const end = sentence.index + sentence.segment.trimEnd().length;
				const target = { text: group.map((part) => part.text), context };
				if (last.end <= end && file.provided[end - 1] >= context.length && !/[<>`]/.test(context) && units(target) <= PART_SIZE) {
					yield { location: first.location, target };
					return;
				}
			}
		}
		for (const { location, text } of group) yield { location, target: text.replace(/[ \t]+/g, " ") };
	}
	for (const fragment of fragments(file)) {
		const previous = group.at(-1);
		if (previous) {
			const gap = file.text.slice(previous.end, fragment.start);
			if (gap.length >= MIN_CHARS || /[\n。！？.!?<>`]/.test(gap) || /[。！？.!?]$/.test(previous.text)) {
				yield* emit();
				group = [];
			}
		}
		group.push(fragment);
	}
	yield* emit();
}

/** Never combine paragraphs. Keep surrogate pairs intact at cuts. */
function* parts({ location, target }: Passage): Generator<Passage> {
	if (typeof target !== "string") {
		yield { location, target };
		return;
	}
	const text = target;
	let part = 1;
	for (let start = 0; start < text.length; part++) {
		let end = Math.min(start + PART_SIZE, text.length);
		if ((text.codePointAt(end - 1) ?? 0) > 0xffff) end--;
		yield {
			location: text.length > PART_SIZE ? `${location} part ${part}` : location,
			target: text.slice(start, end),
		};
		start = end;
	}
}

/** One shared prefix budget for the entire off call. Only retain text we will actually send. */
export function planPassages(files: ChangedFile[]) {
	const passages: Passage[] = [];
	const seen = new Set<string>();
	let skipped = 0;
	let omitted = 0;
	let remaining = MAX_TEXT;
	for (const file of files) {
		for (const paragraph of additions(file)) {
			const { target } = paragraph;
			const changed = typeof target === "string" ? target : target.text.join("");
			if ([...changed.slice(0, MIN_CHARS * 2)].length < MIN_CHARS) {
				skipped++;
				continue;
			}
			for (const passage of parts(paragraph)) {
				const key = JSON.stringify(passage.target);
				if (seen.has(key)) continue;
				const size = units(passage.target);
				if (omitted || passages.length >= MAX_REQUESTS || size > remaining) {
					omitted++;
				} else {
					seen.add(key);
					passages.push(passage);
					remaining -= size;
				}
			}
		}
	}
	return { passages, skipped, omitted };
}
