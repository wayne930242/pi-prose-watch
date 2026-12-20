/** Prose watch adds an advisory report to direct writes and edits of explicitly armed files. */

import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { MAX_REQUESTS, MAX_TEXT, MIN_CHARS, planPassages } from "./passages.ts";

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
export type Judge = (text: string, signal: AbortSignal) => Promise<Judgement>;

interface JevResponse {
	model?: unknown;
	answers?: { ai?: { noul?: unknown }; tell?: { choice?: unknown } };
}

// Only our own diagnostics are safe to include in tool results, never raw provider or fetch errors.
class JevError extends Error {}

// The wire protocol calls a bool question `noul` and returns its probability under that key;
// pi's classifier API maps the same way (pi-ai system-one-shared.js).
const WIRE_QUESTIONS = { ai: { ...QUESTIONS.ai, type: "noul" }, tell: QUESTIONS.tell };

/** One TypeSafe System One request, called through fetch so the package needs no SDK. */
export function jevJudge(env: NodeJS.ProcessEnv = process.env): Judge {
	return async (text, signal) => {
		const apiKey = env.TYPESAFE_API_KEY;
		if (!apiKey) throw new JevError("TYPESAFE_API_KEY is not set");
		// Same form as pi's typesafe provider: the base ends at /v1/ and the endpoint is appended.
		const baseUrl = `${(env.TYPESAFE_BASE_URL ?? "https://api.typesafe.ai/v1").replace(/\/+$/, "")}/`;
		const response = await fetch(new URL("systemone", baseUrl), {
			method: "POST",
			headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", Accept: "application/json" },
			body: JSON.stringify({ state: { text }, questions: WIRE_QUESTIONS, model: JEV_MODEL }),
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

async function report(plan: ReturnType<typeof planPassages>, judge: Judge, signal: AbortSignal): Promise<string> {
	const { passages, skips, skipped, omitted, firstOmitted } = plan;
	const results: (Judgement | string)[] = [];
	const queue = passages.entries();
	async function worker() {
		for (const [i, passage] of queue) {
			if (signal.aborted) return;
			try {
				results[i] = await judge(passage.text, signal);
			} catch (error) {
				results[i] = signal.aborted ? "timed out" : error instanceof JevError ? error.message : "request or response error";
			}
		}
	}
	await Promise.all(Array.from({ length: Math.min(CONCURRENCY, passages.length) }, worker));

	let scored = 0;
	const explained = new Set<Tell>();
	const lines = passages.map(({ location, text }, i) => {
		const excerpt = [...text.replace(/[\s\p{Cc}]+/gu, " ")].slice(0, 20).join("");
		const prefix = `${location} 「${excerpt}」`;
		const result = results[i] ?? "timed out";
		if (typeof result === "string") return `${prefix} not judged: ${result}`;
		scored++;
		const rounded = result.ai.toFixed(2);
		if (result.ai < AI_THRESHOLD) {
			const hint = result.tell === "none" ? "" : `; reread for ${result.tell}`;
			return `${prefix} ${Number(rounded) >= AI_THRESHOLD ? result.ai : rounded} below threshold${hint}`;
		}
		const reason = explained.has(result.tell) ? "" : `: ${QUESTIONS.tell.criteria[result.tell]}`;
		explained.add(result.tell);
		return `${prefix} ${rounded} FLAG ${result.tell === "none" ? "(no single pattern)" : result.tell + reason}`;
	});
	const model = scored ? `verified ${JEV_MODEL}` : `target ${JEV_MODEL}`;
	lines.unshift(`${TOOL_NAME} (${model}, advisory): ${scored}/${passages.length + omitted} scored, ${skipped} skipped.`, ...skips);
	if (omitted) lines.push(`Truncated at ${firstOmitted}: ${omitted} passages not judged. Use smaller calls.`);
	if (explained.size) lines.push("Reread flagged passages against your AI-tone rules and revise before continuing.");
	return lines.join("\n");
}

const PARAMS = Type.Object(
	{
		action: Type.Union([Type.Literal("on"), Type.Literal("off")], { description: "`on` arms the paths; `off` disarms them, or all when paths is omitted" }),
		paths: Type.Optional(Type.Array(Type.String(), { description: "Prose files, relative to the working directory or absolute" })),
	},
	{ additionalProperties: false },
);

type Entry = { type?: string; customType?: string; data?: { watched?: unknown } };

export function createProseWatch(judge: Judge, env: NodeJS.ProcessEnv = process.env) {
	return function (pi: ExtensionAPI) {
		const watched = new Set<string>();
		const home = env.HOME ?? "~";

		// The armed set is saved in the session, so /reload, resume, and fork keep what the transcript says is armed.
		pi.on("session_start", (_event, ctx) => {
			watched.clear();
			const entries = ctx.sessionManager.getBranch() as Entry[];
			const last = entries.filter((entry) => entry.type === "custom" && entry.customType === ENTRY_TYPE).at(-1);
			const saved = last?.data?.watched;
			if (Array.isArray(saved)) for (const path of saved) if (typeof path === "string") watched.add(path);
		});

		pi.registerTool({
			name: TOOL_NAME,
			label: "Prose watch",
			description:
				`With action \`on\`, successful direct writes and edits of the given files send added prose to ${JEV_MODEL} ` +
				`by paragraph (${MIN_CHARS}+ characters; up to ${MAX_REQUESTS} requests and ${MAX_TEXT} UTF-16 units per call). ` +
				"Scores, flags and gaps appear in the tool result. `off` disarms the given paths or, without paths, all files.",
			promptSnippet: "Arm an AI-tone check (Jev) on the prose files you are drafting",
			promptGuidelines: [
				"When you start drafting or revising prose for a human reader in a file (an article, document, chapter, or note), call prose_watch with action `on` and that file's path before the first write, and `off` when the prose work ends. Code and configuration files are never armed.",
			],
			parameters: PARAMS,
			async execute(_toolCallId: string, params: Static<typeof PARAMS>, _signal: unknown, _onUpdate: unknown, ctx: { cwd: string }) {
				const paths = (params.paths ?? []).map((path) => canonical(ctx.cwd, path, home));
				if (params.action === "on") {
					if (paths.length === 0) throw new Error("prose_watch on needs at least one path");
					if (!env.TYPESAFE_API_KEY) throw new Error("TYPESAFE_API_KEY is not set, so Jev cannot judge; nothing was armed");
					for (const path of paths) watched.add(path);
				} else if (paths.length === 0) {
					watched.clear();
				} else {
					for (const path of paths) watched.delete(path);
				}
				const list = [...watched];
				pi.appendEntry(ENTRY_TYPE, { watched: list });
				return {
					content: [{ type: "text" as const, text: list.length > 0 ? `Watching:\n${list.join("\n")}` : "Watching no files." }],
					details: { watched: list },
				};
			},
		});

		pi.on("tool_result", async (event, ctx) => {
			if (!watched.size || event.parentToolCallId || event.isError || ctx.signal?.aborted) return;
			if (event.toolName !== "write" && event.toolName !== "edit") return;
			if (typeof event.input.path !== "string" || !watched.has(canonical(ctx.cwd, event.input.path, home))) return;
			const signal = AbortSignal.any([AbortSignal.timeout(TIMEOUT_MS), ...(ctx.signal ? [ctx.signal] : [])]);
			const text = await report(planPassages(event), judge, signal);
			if (ctx.signal?.aborted) return;
			return { content: [...event.content, { type: "text" as const, text }], structuredContent: event.structuredContent };
		});
	};
}

export default createProseWatch(jevJudge());
