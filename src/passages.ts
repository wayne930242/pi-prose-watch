import type { ToolResultEvent } from "@earendil-works/pi-coding-agent";

export const MIN_CHARS = 12;
export const MAX_REQUESTS = 24;
export const MAX_TEXT = 24_000;
const PART_SIZE = 6000;

interface Passage {
	location: string;
	text: string;
}

/** Only the current tool input is available here. Never reconstruct surrounding text from disk. */
function* additions(event: Pick<ToolResultEvent, "toolName" | "input">): Generator<Passage> {
	const { toolName, input } = event;
	if (toolName === "write" && typeof input.content === "string") {
		yield { location: "write", text: input.content };
	} else if (toolName === "edit" && Array.isArray(input.edits)) {
		for (const [i, edit] of input.edits.entries()) {
			yield { location: `edit ${i + 1}`, text: typeof edit?.newText === "string" ? edit.newText : "" };
		}
	}
}

function paragraphs(text: string, isEdit: boolean): string[] {
	return text
		.replace(/\r\n?/g, "\n")
		.replace(/^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/, (_block, body: string) => {
			// An edit may start mid-document. Keep prose between rules unless it looks like YAML.
			const metadata = /^[ \t]*(?:[^\n:]+:|[-?][ \t]|[#\[{|>])/m.test(body);
			return isEdit && !metadata ? `${body}\n\n` : "";
		})
		.replace(/```[\s\S]*?(?:```|$)/g, "\n\n")
		.replace(/<!--[\s\S]*?(?:-->|$)/g, " ")
		.split(/\n(?:[^\S\n]*\n)+/)
		.map((paragraph) => paragraph.replace(/<\/?[A-Za-z!][^<>]*>/g, " ").replace(/[ \t]+/g, " ").trim())
		.filter(Boolean);
}

/** Never combine paragraphs, even when one is short. Keep surrogate pairs intact at cuts. */
function* parts(location: string, paragraph: string): Generator<Passage> {
	let part = 1;
	for (let start = 0; start < paragraph.length; part++) {
		let end = Math.min(start + PART_SIZE, paragraph.length);
		if ((paragraph.codePointAt(end - 1) ?? 0) > 0xffff) end--;
		yield {
			location: paragraph.length > PART_SIZE ? `${location} part ${part}` : location,
			text: paragraph.slice(start, end),
		};
		start = end;
	}
}

/** Keep a bounded prefix of eligible passages. Skips never consume the request budget. */
export function planPassages(event: Pick<ToolResultEvent, "toolName" | "input">) {
	const passages: Passage[] = [];
	const skips: string[] = [];
	let skipped = 0;
	let omitted = 0;
	let firstOmitted = "";
	let remaining = MAX_TEXT;
	function skip(location: string, reason: string) {
		if (++skipped <= 4) skips.push(`${location} skipped: ${reason}`);
	}
	for (const addition of additions(event)) {
		const prose = paragraphs(addition.text, event.toolName === "edit");
		if (!prose.length) skip(addition.location, "no prose");
		for (const [i, paragraph] of prose.entries()) {
			const location = `${addition.location} p${i + 1}`;
			if ([...paragraph.slice(0, MIN_CHARS * 2)].length < MIN_CHARS) {
				skip(location, `too short (<${MIN_CHARS})`);
				continue;
			}
			for (const passage of parts(location, paragraph)) {
				if (omitted || passages.length >= MAX_REQUESTS || passage.text.length > remaining) {
					firstOmitted ||= passage.location;
					omitted++;
				} else {
					passages.push(passage);
					remaining -= passage.text.length;
				}
			}
		}
	}
	return { passages, skips, skipped, omitted, firstOmitted };
}
