/** Collect direct prose changes locally; only off can ask Jev for a second opinion. */

import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { Draft, snapshot, type ChangedFile } from "./changes.ts";
import { MAX_REQUESTS, MAX_TEXT, MIN_CHARS, planPassages, type Target } from "./passages.ts";

export const TOOL_NAME = "prose_watch";
export const JEV_MODEL = "jev-1.16.0";
export const AI_THRESHOLD = 0.7;
const CONCURRENCY = 4;
export const ENTRY_TYPE = "prose-watch";
const TIMEOUT_MS = 10_000;

export const QUESTIONS = {
	ai: {
		type: "bool" as const,
		instructions:
			"`text` is a passage of prose. Would an experienced editor who reads a lot of chatbot output flag it as written by a language model? Ordinary argument, formal or translated vocabulary, quotations, and summaries of other authors are human too; flag only the habits a model shows when it writes on its own.",
		criteria: {
			true: "Any ONE editorial defect: writing an imagined reaction for the audience (people will probably want to..., a reader must feel...), fake dialogue, questions used to perform surprise, an unsupported leap that quietly substitutes a premise, pompous significance, generic filler, forced contrast or slogan. A single sentence can spoil an otherwise concrete technical paragraph.",
			false: "No such defect. A writer making their own judgement, offering a genuine question or a hypothetical case, or explaining a definition without attributing feelings to the reader.",
		},
	},
	tell: {
		type: "choice" as const,
		instructions: "Which AI-writing pattern is most prominent in `text`?",
		criteria: {
			none: "no clear AI-writing pattern",
			contrast: "contrasts that deny a claim nobody made (不是 X，而是 Y; not X but Y)",
			filler: "stock transitions and filler (此外、值得注意的是、總的來說; moreover, it is worth noting)",
			slogans: "forced triplets, parallel slogans, one-line punch paragraphs, quotable closers",
			figurative: "figurative verbs standing in for a relation or conclusion (接上、撐、扛、卡在)",
			inflation: "inflated significance, empty intensifiers, or stacked hedges (似乎、彷彿)",
			translated: "translated-sounding or westernised phrasing (chains of 的, 被 passives, 作為, 對於…來說)",
			framing: "previews, recaps, uplifting endings, or talk about the text instead of its subject",
			staging: "Invented reader reaction, imaginary applause or protest, question performing surprise, an unsupported attribution of desire; not merely a conditional about prior knowledge.",
			leap: "Different premises are quietly substituted during reasoning.",
		},
	},
};

export type Tell = keyof typeof QUESTIONS.tell.criteria;
export interface Judgement {
	model: typeof JEV_MODEL;
	ai: number;
	tell: Tell;
}
export type Judge = (target: Target, signal: AbortSignal) => Promise<Judgement>;

interface JevResponse {
	model?: unknown;
	answers?: { ai?: { noul?: unknown }; tell?: { choice?: unknown } };
}

// Only our own diagnostics are safe to include in tool results, never raw provider or fetch errors.
class JevError extends Error {}

// The wire protocol calls a bool question `noul` and returns its probability under that key;
// pi's classifier API maps the same way (pi-ai system-one-shared.js).
const WIRE_QUESTIONS = { ai: { ...QUESTIONS.ai, type: "noul" }, tell: QUESTIONS.tell };
const SCOPE = " `text` lists the exact changed fragments in order. Judge only those words in the sentence as written. Never score `context`, unchanged wording or the fragment boundaries.";
const FRAGMENT_QUESTIONS = {
	ai: { ...WIRE_QUESTIONS.ai, instructions: QUESTIONS.ai.instructions + SCOPE },
	tell: { ...WIRE_QUESTIONS.tell, instructions: QUESTIONS.tell.instructions + SCOPE },
};

/** One TypeSafe System One request, called through fetch so the package needs no SDK. */
export function jevJudge(env: NodeJS.ProcessEnv = process.env): Judge {
	return async (target, signal) => {
		const apiKey = env.TYPESAFE_API_KEY;
		if (!apiKey) throw new JevError("TYPESAFE_API_KEY is not set");
		// Same form as pi's typesafe provider: the base ends at /v1/ and the endpoint is appended.
		const baseUrl = `${(env.TYPESAFE_BASE_URL ?? "https://api.typesafe.ai/v1").replace(/\/+$/, "")}/`;
		const state = typeof target === "string" ? { text: target } : target;
		const questions = typeof target === "string" ? WIRE_QUESTIONS : FRAGMENT_QUESTIONS;
		const response = await fetch(new URL("systemone", baseUrl), {
			method: "POST",
			headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", Accept: "application/json" },
			body: JSON.stringify({ state, questions, model: JEV_MODEL }),
			signal,
		});
		if (!response.ok) throw new JevError(`TypeSafe returned HTTP ${response.status}`);
		const payload = (await response.json()) as JevResponse | null;
		if (payload?.model !== JEV_MODEL) throw new JevError(`Missing or mismatched response model; expected ${JEV_MODEL}`);
		const ai = payload.answers?.ai?.noul;
		const tell = payload.answers?.tell?.choice;
		if (typeof ai !== "number" || !Number.isFinite(ai) || ai < 0 || ai > 1 || typeof tell !== "string" || !Object.hasOwn(QUESTIONS.tell.criteria, tell)) {
			throw new JevError("TypeSafe returned an answer without the expected fields");
		}
		return { model: payload.model, ai, tell: tell as Tell };
	};
}

/** pi's own path rules (a leading @ dropped, ~ expanded, resolved against cwd), then symlinks followed. */
export function canonical(cwd: string, path: string, home = process.env.HOME ?? "~"): string {
	const cleaned = path.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ").replace(/^@/, "");
	const expanded = cleaned === "~" ? home : cleaned.replace(/^~(?=\/)/, home);
	const absolute = resolve(isAbsolute(expanded) ? expanded : join(cwd, expanded));
	try {
		return realpathSync(absolute);
	} catch {
		try {
			return join(realpathSync(dirname(absolute)), basename(absolute));
		} catch {
			return absolute;
		}
	}
}

async function report(selected: Map<string, Draft>, judge: Judge, signal: AbortSignal): Promise<string> {
	const files: ChangedFile[] = [];
	const gaps = new Set<string>();
	for (const [path, draft] of selected) {
		const file = draft.finish(path);
		if (file) files.push(file);
		if (draft.gap) gaps.add(draft.gap);
	}
	const { passages, skipped, omitted } = planPassages(files);
	const results: (Judgement | string)[] = [];
	const queue = passages.entries();
	async function worker() {
		for (const [i, passage] of queue) {
			if (signal.aborted) return;
			try {
				results[i] = await judge(passage.target, signal);
			} catch (error) {
				results[i] = signal.aborted ? "timed out" : error instanceof JevError ? error.message : "request or response error";
			}
		}
	}
	await Promise.all(Array.from({ length: Math.min(CONCURRENCY, passages.length) }, worker));

	let scored = 0;
	const flags: string[] = [];
	for (const [i, { location }] of passages.entries()) {
		const result = results[i] ?? "timed out";
		if (typeof result === "string") {
			gaps.add(result);
			continue;
		}
		scored++;
		if (result.ai >= AI_THRESHOLD) {
			flags.push(`${location} (${result.tell === "none" ? "no single pattern" : result.tell}, ${result.ai.toFixed(2)})`);
		}
	}
	const model = scored ? `verified ${JEV_MODEL}` : `target ${JEV_MODEL}`;
	const lines = [`${TOOL_NAME} (${model}): ${scored}/${passages.length} scored, ${skipped} skipped, ${omitted} omitted.`];
	if (gaps.size) lines.push(`Gaps: ${[...gaps].join("; ")}.`);
	if (flags.length) {
		const more = flags.length > 3 ? ` and ${flags.length - 3} more` : "";
		lines.push(`WARN — Second thought: ${flags.slice(0, 3).join(", ")}${more}. Whether to revise is your call.`);
	}
	return lines.join("\n");
}

const PARAMS = Type.Object(
	{
		action: Type.Union([Type.Literal("on"), Type.Literal("off")], { description: "`on` starts local tracking; `off` disarms and checks the selected paths, or all when paths is omitted" }),
		paths: Type.Optional(Type.Array(Type.String(), { description: "Prose files, relative to the working directory or absolute" })),
	},
	{ additionalProperties: false },
);

interface Entry { type?: string; customType?: string; data?: { watched?: unknown } }
interface Pending {
	path: string;
	draft: Draft;
	version: Draft["version"];
	before?: string;
}

export function createProseWatch(judge: Judge, env: NodeJS.ProcessEnv = process.env) {
	return function (pi: ExtensionAPI) {
		const watched = new Map<string, Draft>();
		const pending = new Map<string, Pending>();
		const home = env.HOME ?? "~";
		let session = new AbortController();

		function reset() {
			session.abort();
			watched.clear();
			pending.clear();
		}
		function restore(entries: Entry[]) {
			reset();
			session = new AbortController();
			const saved = entries.findLast((entry) => entry.type === "custom" && entry.customType === ENTRY_TYPE)?.data?.watched;
			if (!Array.isArray(saved)) return;
			for (const path of saved) {
				if (typeof path !== "string") continue;
				const draft = new Draft(path);
				draft.gap = "tracking reset; earlier changes unavailable";
				watched.set(path, draft);
			}
		}
		pi.on("session_start", (_event, ctx) => restore(ctx.sessionManager.getBranch() as Entry[]));
		pi.on("session_tree", (_event, ctx) => restore(ctx.sessionManager.getBranch() as Entry[]));
		pi.on("session_shutdown", reset);

		pi.registerTool({
			name: TOOL_NAME,
			label: "Prose watch",
			executionMode: "sequential",
			description:
				"`on` tracks direct writes and edits locally. `off` disarms selected files (default: all) and checks only surviving changes " +
				`with ${JEV_MODEL} (${MIN_CHARS}+ characters; up to ${MAX_REQUESTS} requests and ${MAX_TEXT} UTF-16 units across files). ` +
				"Only `off` reports gaps and at most one optional tone warning.",
			promptSnippet: "Track prose locally and check the round's changes once at the end",
			promptGuidelines: [
				"When drafting or revising prose for a human reader, call prose_watch `on` with the file paths before writing. Call `off` once after the last edit, before your final reply. A warning is a second thought only: decide whether to revise without re-arming prose_watch. Never arm code or configuration files.",
			],
			parameters: PARAMS,
			async execute(_toolCallId: string, params: Static<typeof PARAMS>, signal: AbortSignal | undefined, _onUpdate: unknown, ctx: { cwd: string; signal?: AbortSignal }) {
				const paths = (params.paths ?? []).map((path) => canonical(ctx.cwd, path, home));
				const selected = new Map<string, Draft>();
				if (params.action === "on") {
					if (paths.length === 0) throw new Error("prose_watch on needs at least one path");
					if (!env.TYPESAFE_API_KEY) throw new Error("TYPESAFE_API_KEY is not set, so Jev cannot judge; nothing was armed");
					for (const path of paths) if (!watched.has(path)) watched.set(path, new Draft(path));
				} else {
					for (const path of paths.length ? paths : watched.keys()) {
						const draft = watched.get(path);
						if (draft) selected.set(path, draft);
						watched.delete(path);
					}
					for (const [id, call] of pending) if (selected.has(call.path)) pending.delete(id);
				}
				// Close the round even if Jev fails or the user cancels during the request.
				const list = [...watched.keys()];
				pi.appendEntry(ENTRY_TYPE, { watched: list });
				let text = list.length > 0 ? `Watching:\n${list.join("\n")}` : "Watching no files.";
				if (selected.size) {
					const signals = [session.signal, AbortSignal.timeout(TIMEOUT_MS)];
					if (signal) signals.push(signal);
					if (ctx.signal) signals.push(ctx.signal);
					text += `\n${await report(selected, judge, AbortSignal.any(signals))}`;
				}
				return {
					content: [{ type: "text" as const, text }],
					details: { watched: list },
				};
			},
		});

		pi.on("tool_call", (event, ctx) => {
			if (!watched.size || event.parentToolCallId || ctx.signal?.aborted) return;
			if (event.toolName !== "write" && event.toolName !== "edit") return;
			if (typeof event.input.path !== "string") return;
			const path = canonical(ctx.cwd, event.input.path, home);
			const draft = watched.get(path);
			if (draft) pending.set(event.toolCallId, { path, draft, version: draft.version, before: snapshot(path) });
		});
		pi.on("tool_result", (event, ctx) => {
			const call = pending.get(event.toolCallId);
			pending.delete(event.toolCallId);
			if (!call || event.parentToolCallId || event.isError || ctx.signal?.aborted) return;
			if (event.toolName !== "write" && event.toolName !== "edit") return;
			if (typeof event.input.path !== "string" || canonical(ctx.cwd, event.input.path, home) !== call.path) return;
			// Parallel siblings can preflight together before pi's per-file mutation queue runs.
			const before = call.version === call.draft.version ? call.before : call.draft.version?.text;
			call.draft.record(before, snapshot(call.path), event.toolName, event.input);
		});
		pi.on("tool_execution_end", (event) => { pending.delete(event.toolCallId); });
	};
}

export default createProseWatch(jevJudge());
