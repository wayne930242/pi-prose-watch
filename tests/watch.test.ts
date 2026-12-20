import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { mkdirSync, mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AI_THRESHOLD, canonical, createProseWatch, ENTRY_TYPE, jevJudge, type Judge, type Judgement } from "../src/index.ts";

const PROSE = "After lunch I went back to the beach to look for my keys.";
const SHORT = "昨天我在河堤旁邊找到了一隻迷路的小黑狗";
const model = "jev-1.16.0";

// Registers the extension against a minimal pi; `judge` stands in for Jev and records what it was sent.
function harness(verdict: Judgement | Error | Judge, env: NodeJS.ProcessEnv = { TYPESAFE_API_KEY: "k", HOME: "/home/u" }, cwd = "/repo") {
	const sent: string[] = [];
	const entries: { type: string; customType: string; data: unknown }[] = [];
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	let tool: ToolDefinition | undefined;
	const judge: Judge = async (text, signal) => {
		sent.push(text);
		if (typeof verdict === "function") return verdict(text, signal);
		if (verdict instanceof Error) throw verdict;
		return verdict;
	};
	const pi = {
		registerTool: (definition: ToolDefinition) => {
			tool = definition;
		},
		on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(event, handler),
		appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }),
	} as unknown as ExtensionAPI;
	createProseWatch(judge, env)(pi);
	const ctx: { cwd: string; signal?: AbortSignal; sessionManager: { getBranch: () => unknown[] } } = { cwd, sessionManager: { getBranch: () => entries } };
	const watch = (params: Record<string, unknown>) =>
		(tool as unknown as { execute: (...args: unknown[]) => Promise<{ content: { text: string }[] }> }).execute("t1", params, undefined, undefined, ctx);
	const result = (toolName: string, input: Record<string, unknown>, isError = false, extra: Record<string, unknown> = {}) =>
		handlers.get("tool_result")?.({ type: "tool_result", toolName, input, isError, content: [{ type: "text", text: "ok" }], ...extra }, ctx) as Promise<
			{ content: { text: string }[] } | undefined
		>;
	const restart = () => handlers.get("session_start")?.({ type: "session_start", reason: "reload" }, ctx);
	return { sent, watch, result, handlers, entries, ctx, restart };
}

const likely: Judgement = { model, ai: AI_THRESHOLD + 0.1, tell: "filler" };
const low: Judgement = { model, ai: 0.14, tell: "none" };

test("an armed file's write is judged, and a likely-AI verdict is appended to the tool result", async () => {
	const h = harness(likely);
	await h.watch({ action: "on", paths: ["drafts/post.md"] });
	const out = await h.result("write", { path: "/repo/drafts/post.md", content: PROSE });
	assert.deepEqual(h.sent, [PROSE]);
	assert.equal(out?.content[0]?.text, "ok");
	const report = out?.content[1]?.text ?? "";
	assert.match(report, /jev-1\.16\.0/);
	assert.match(report, /write p1 .*After lunch.*0\.80.*flag.*stock transitions/i);
	assert.ok(!report.includes(PROSE));
});

test("each edit and paragraph gets its own score, including 19 Han characters and two flags", async () => {
	assert.equal(SHORT.length, 19);
	for (const gap of ["\n\n", "\r\n \t\r\n", "\n\n\n"]) {
		const h = harness(async (text) => text === SHORT ? { model, ai: 0.7, tell: "staging" } : text === PROSE ? low : { model, ai: 0.97, tell: "leap" });
		await h.watch({ action: "on", paths: ["post.md"] });
		const edits = ["", PROSE + gap + SHORT, "A second reason to leave."].map((newText, i) => ({ oldText: `old-canary-${i}`, newText }));
		const out = await h.result("edit", { path: "post.md", edits, content: "file-canary" });
		assert.deepEqual(h.sent, [PROSE, SHORT, edits[2].newText]);
		const report = out?.content[1]?.text ?? "";
		assert.match(report, /edit 1 .*skipped.*no prose/i);
		assert.match(report, /edit 2 p1 .*After lunch.*0\.14/);
		assert.match(report, /edit 2 p2 .*昨天我.*0\.70.*flag.*Invented reader reaction/i);
		assert.match(report, /edit 3 p1 .*0\.97.*flag.*Different premises/i);
		assert.doesNotMatch(report, /canary/);
	}
});

test("files never armed and failed calls are ignored; tiny replacements are explicit skips", async () => {
	const h = harness(likely);
	await h.watch({ action: "on", paths: ["post.md"] });
	assert.equal(await h.result("write", { path: "/repo/src/index.ts", content: PROSE }), undefined);
	assert.equal(await h.result("write", { path: "/repo/post.md", content: PROSE }, true), undefined);
	const tiny = await h.result("edit", { path: "/repo/post.md", edits: [{ oldText: "a", newText: "改一個字。" }] });
	assert.match(tiny?.content[1]?.text ?? "", /edit 1 p1 .*skipped.*short/i);
	assert.equal(await h.result("bash", { path: "/repo/post.md", command: "cat" }), undefined);
	assert.deepEqual(h.sent, []);
});

test("below threshold remains visible without a flag", async () => {
	const h = harness({ model, ai: 0.69, tell: "none" });
	await h.watch({ action: "on", paths: ["post.md"] });
	const out = await h.result("write", { path: "/repo/post.md", content: PROSE });
	assert.match(out?.content[1]?.text ?? "", /write p1 .*0\.69/);
	assert.doesNotMatch(out?.content[1]?.text ?? "", /flag/i);
	assert.equal(h.sent.length, 1);
});

test("low scores with a pattern ask for a reread without flagging the passage", async () => {
	const h = harness(async (text) => text === SHORT ? low : { model, ai: 0.06, tell: "figurative" });
	await h.watch({ action: "on", paths: ["post.md"] });
	const out = await h.result("write", { path: "post.md", content: `${PROSE}\n\n${SHORT}` });
	const report = out?.content[1]?.text ?? "";
	assert.match(report, /write p1 .*0\.06 below threshold.*reread.*figurative/i);
	assert.match(report, /write p2 .*0\.14 below threshold$/);
	assert.doesNotMatch(report, /flag|figurative verbs/i);
});

test("off disarms the given paths, or every path without any", async () => {
	const h = harness(likely);
	await h.watch({ action: "on", paths: ["a.md", "b.md"] });
	const afterOne = await h.watch({ action: "off", paths: ["a.md"] });
	assert.equal(afterOne.content[0]?.text, "Watching:\n/repo/b.md");
	assert.equal(await h.result("write", { path: "/repo/a.md", content: PROSE }), undefined);
	const afterAll = await h.watch({ action: "off" });
	assert.equal(afterAll.content[0]?.text, "Watching no files.");
	assert.equal(await h.result("write", { path: "/repo/b.md", content: PROSE }), undefined);
	assert.equal(h.sent.length, 0);
});

test("reload, resume, and fork keep what the session saved; a new session's empty branch arms nothing", async () => {
	const h = harness(likely);
	await h.watch({ action: "on", paths: ["post.md"] });
	assert.deepEqual(h.entries.at(-1), { type: "custom", customType: ENTRY_TYPE, data: { watched: ["/repo/post.md"] } });
	h.restart();
	assert.ok(await h.result("write", { path: "/repo/post.md", content: PROSE }));
	h.entries.length = 0;
	h.restart();
	assert.equal(await h.result("write", { path: "/repo/post.md", content: PROSE }), undefined);
});

test("the armed path matches however pi's write spells it", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pw-"));
	const h = harness(likely, { TYPESAFE_API_KEY: "k", HOME: dir }, dir);
	await h.watch({ action: "on", paths: ["post.md"] });
	for (const spelling of ["@post.md", "./post.md", `${dir}//post.md`, "~/post.md", join(dir, "sub", "..", "post.md")]) {
		assert.ok(await h.result("write", { path: spelling, content: PROSE }), spelling);
	}
	// A symlinked directory (macOS /tmp -> /private/tmp) resolves to its target, even before the file exists.
	mkdirSync(join(dir, "real"));
	symlinkSync(join(dir, "real"), join(dir, "link"));
	assert.equal(canonical(dir, "link/a.md"), canonical(dir, "real/a.md"));
	assert.equal(canonical("/x", "~", "/no-such-root/u"), "/no-such-root/u");
});

test("long paragraphs split without losing Unicode and the total text budget is explicit", async () => {
	const paragraph = "甲".repeat(5999) + "🌍" + "乙".repeat(6000);
	const h = harness(low);
	await h.watch({ action: "on", paths: ["post.md"] });
	const out = await h.result("write", { path: "post.md", content: `${paragraph}\n\n${paragraph}\n\n${PROSE}` });
	assert.ok(h.sent.every((text) => text.length <= 6000 && text.isWellFormed()));
	assert.equal(h.sent.slice(0, 3).join(""), paragraph);
	assert.ok(h.sent.join("").length <= 24000);
	assert.match(out?.content[1]?.text ?? "", /write p1 part 3/);
	assert.match(out?.content[1]?.text ?? "", /truncated.*not judged/i);
});

test("a nested call is skipped, and an aborted turn adds nothing", async () => {
	const h = harness(likely);
	await h.watch({ action: "on", paths: ["post.md"] });
	assert.equal(await h.result("write", { path: "/repo/post.md", content: PROSE }, false, { parentToolCallId: "p1" }), undefined);
	assert.equal(h.sent.length, 0);
	const aborted = harness(new Error("aborted"));
	await aborted.watch({ action: "on", paths: ["post.md"] });
	aborted.ctx.signal = AbortSignal.abort();
	assert.equal(await aborted.result("write", { path: "/repo/post.md", content: PROSE }), undefined);
	assert.deepEqual(aborted.sent, []);
});

test("arming without a TypeSafe key fails instead of watching silently", async () => {
	const h = harness(likely, {});
	await assert.rejects(h.watch({ action: "on", paths: ["post.md"] }), /TYPESAFE_API_KEY is not set/);
	await assert.rejects(harness(likely).watch({ action: "on" }), /needs at least one path/);
});

test("failed passages never hide good scores or echo provider content", async (t) => {
	const answers = { ai: { noul: 0.14 }, tell: { choice: "none" } };
	const responses = [Response.json({ model, answers }), Response.json({ model: "provider-canary", answers }),
		new Response("provider-canary", { status: 503 }), new Response("provider-canary"), Response.json({ answers })];
	t.mock.method(globalThis, "fetch", async () => responses.shift());
	const h = harness(jevJudge({ TYPESAFE_API_KEY: "test-only" }));
	await h.watch({ action: "on", paths: ["post.md"] });
	const out = await h.result("write", { path: "post.md", content: Array(5).fill(PROSE).join("\n\n") });
	const report = out?.content[1]?.text ?? "";
	assert.match(report, /1\/5 scored/);
	assert.match(report, /write p1 .*0\.14/);
	assert.match(report, /write p2 .*not judged.*model/i);
	assert.match(report, /write p3 .*not judged.*HTTP 503/);
	assert.match(report, /write p4 .*not judged/);
	assert.match(report, /write p5 .*not judged.*model/i);
	assert.doesNotMatch(report, /canary/);
});

test("each replacement filters its own front matter, code fences and tags", async () => {
	const h = harness(low);
	await h.watch({ action: "on", paths: ["post.md"] });
	const edits = ["```ts\ncode-canary\n```", `---\r\ntitle: title-canary\r\n---\r\n${PROSE}\n<img src=tag-canary>`, "```unterminated", SHORT];
	const out = await h.result("edit", { path: "post.md", edits: edits.map((newText) => ({ oldText: "old-canary", newText })) });
	assert.deepEqual(h.sent, [PROSE, SHORT]);
	assert.doesNotMatch(JSON.stringify(out), /canary/);
});

test("comparison signs cannot eat a neighbouring paragraph", async () => {
	const h = harness(low);
	await h.watch({ action: "on", paths: ["post.md"] });
	const paragraphs = ["If x < 5, the first condition holds.", SHORT, "If y > 7, the second condition holds."];
	await h.result("write", { path: "post.md", content: paragraphs.join("\n\n") });
	assert.deepEqual(h.sent, paragraphs);
});

test("unspaced comparisons across blank lines preserve all three paragraphs and still filter multiline tags", async () => {
	const h = harness(low);
	await h.watch({ action: "on", paths: ["post.md"] });
	const first = "When n<k the first condition holds.";
	const last = "When m>j the second condition holds.";
	const content = `${first}\n \n${SHORT}\n\n${last}\n<img\n src=tag-canary>`;
	const out = await h.result("write", { path: "post.md", content });
	assert.deepEqual(h.sent, [first, SHORT, last]);
	assert.match(out?.content[1]?.text ?? "", /3\/3 scored/);
	assert.doesNotMatch(JSON.stringify(out), /canary/);
});

test("an edit can start with a thematic break without losing prose or sending YAML", async () => {
	const h = harness(low);
	await h.watch({ action: "on", paths: ["post.md"] });
	const edits = [
		`---\n\n${PROSE}\n\n---\n\n${SHORT}`,
		`---\r\n\r\n# comment\r\ntitle: title-canary\r\ntags:\r\n  - tag-canary\r\n---\r\n${PROSE}`,
		`---\n${SHORT}\n---`,
	].map((newText) => ({ oldText: "old-canary", newText }));
	const out = await h.result("edit", { path: "post.md", edits });
	assert.deepEqual(h.sent, [PROSE, SHORT, PROSE, SHORT]);
	assert.match(out?.content[1]?.text ?? "", /4\/4 scored/);
	assert.doesNotMatch(JSON.stringify(out), /canary/);
});

test("a score just below the cutoff is never printed as 0.70", async () => {
	const h = harness({ model, ai: 0.699, tell: "none" });
	await h.watch({ action: "on", paths: ["post.md"] });
	const out = await h.result("write", { path: "post.md", content: SHORT });
	assert.match(out?.content[1]?.text ?? "", /0\.699 below threshold/);
});

test("seven edits totalling 1,129 characters get separate scores with at most four concurrent requests", async () => {
	let active = 0;
	let peak = 0;
	const signals = new Set<AbortSignal>();
	const h = harness(async (_text, signal) => {
		signals.add(signal);
		peak = Math.max(peak, ++active);
		await Promise.resolve();
		active--;
		return low;
	});
	await h.watch({ action: "on", paths: ["post.md"] });
	const edits = Array.from({ length: 7 }, (_, i) => ({ oldText: `old${i}`, newText: `${i}`.padEnd(i ? 161 : 163, "文") }));
	const out = await h.result("edit", { path: "post.md", edits });
	assert.deepEqual(h.sent, edits.map((edit) => edit.newText));
	assert.equal(h.sent.join("").length, 1129);
	assert.ok(peak <= 4);
	assert.equal(signals.size, 1);
	assert.match(out?.content[1]?.text ?? "", /7\/7 scored/);
	assert.match(out?.content[1]?.text ?? "", /edit 7 p1 .*0\.14/);
});

test("a shared deadline stops queued work and reports unfinished passages", async (t) => {
	const deadline = new AbortController();
	t.mock.method(AbortSignal, "timeout", (ms: number) => {
		assert.equal(ms, 10_000);
		return deadline.signal;
	});
	const h = harness(async (_text, signal) => {
		await Promise.resolve();
		deadline.abort();
		signal.throwIfAborted();
		return low;
	});
	await h.watch({ action: "on", paths: ["post.md"] });
	const out = await h.result("write", { path: "post.md", content: Array(7).fill(PROSE).join("\n\n") });
	assert.equal(h.sent.length, 4);
	assert.match(out?.content[1]?.text ?? "", /0\/7 scored/);
	assert.match(out?.content[1]?.text ?? "", /write p7 .*not judged.*timed out/);
});

test("the request cap and skipped output stay bounded and visible", async () => {
	const h = harness(low);
	await h.watch({ action: "on", paths: ["post.md"] });
	const out = await h.result("write", { path: "post.md", content: [...Array(500).fill("x"), ...Array(100).fill(PROSE)].join("\n\n") });
	assert.equal(h.sent.length, 24);
	const report = out?.content[1]?.text ?? "";
	assert.match(report, /500 skipped/);
	assert.match(report, /truncated.*76 .*not judged/i);
	assert.match(report, /write p525/);
	assert.ok(report.length < 4000);
});
