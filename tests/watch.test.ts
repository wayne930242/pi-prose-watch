import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
	createEditToolDefinition, createWriteToolDefinition, type ExtensionAPI, type ExtensionToolContext, type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { AI_THRESHOLD, canonical, createProseWatch, ENTRY_TYPE, jevJudge, type Judge, type Judgement } from "../src/index.ts";

const PROSE = "After lunch I went back to the beach to look for my keys.";
const SHORT = "昨天我在河堤旁邊找到了一隻迷路的小黑狗";
const OTHER = "有些句子過了一晚再讀才發現少寫了主詞";
const model = "jev-1.16.0";
const likely: Judgement = { model, ai: AI_THRESHOLD, tell: "staging" };
const low: Judgement = { model, ai: 0.14, tell: "none" };
const file = "post.md";

// Use pi's actual write/edit implementations between preflight and the registered result handler.
function harness(t: TestContext, verdict: Judgement | Judge = low, env: NodeJS.ProcessEnv = { TYPESAFE_API_KEY: "k" }) {
	const cwd = mkdtempSync(join(tmpdir(), "pw-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const sent: string[] = [];
	const entries: { type: string; customType: string; data: unknown }[] = [];
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	let tool!: ToolDefinition;
	const judge: Judge = async (text, signal) => {
		if (typeof text === "string") sent.push(text);
		else sent.push(...text.text);
		return typeof verdict === "function" ? verdict(text, signal) : verdict;
	};
	const pi = {
		registerTool: (definition: ToolDefinition) => { tool = definition; },
		on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(event, handler),
		appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }),
	} as unknown as ExtensionAPI;
	createProseWatch(judge, { ...env, HOME: cwd })(pi);
	const ctx = { cwd, sessionManager: { getBranch: () => entries } } as unknown as ExtensionToolContext;
	const emit = (type: string, event: object = {}) => handlers.get(type)?.({ type, ...event }, ctx);
	const watch = async (action: "on" | "off", paths?: string[], signal?: AbortSignal) => {
		const result = await tool.execute("watch", { action, paths }, signal, undefined, ctx);
		assert.equal(result.content.length, 1);
		return result.content.map((item) => item.type === "text" ? item.text : "").join("");
	};
	const on = (...paths: string[]) => watch("on", paths.length ? paths : [file]);
	const off = (...paths: string[]) => watch("off", paths.length ? paths : undefined);
	let id = 0;
	const before = async (toolName: string, input: object, extra: object = {}) => {
		const event = { toolCallId: String(++id), toolName, input, ...extra };
		await emit("tool_call", event);
		return event;
	};
	const finish = async (event: object, isError = false) => {
		const out = await emit("tool_result", { ...event, isError, content: [{ type: "text", text: "ok" }] });
		await emit("tool_execution_end", { ...event, isError });
		return out;
	};
	const write = async (content: string, path = file, extra: object = {}) => {
		const input = { path, content };
		const event = await before("write", input, extra);
		await createWriteToolDefinition(cwd).execute(event.toolCallId, input, undefined, undefined, ctx);
		return finish(event);
	};
	const edit = async (...edits: { oldText: string; newText: string }[]) => {
		const input = { path: file, edits };
		const event = await before("edit", input);
		await createEditToolDefinition(cwd).execute(event.toolCallId, input, undefined, undefined, ctx);
		return finish(event);
	};
	const disk = (text: string) => writeFileSync(join(cwd, file), text);
	return { sent, watch, on, off, write, edit, disk, before, finish, emit, entries, cwd, ctx, tool };
}

test("edits stay quiet; off checks only the surviving replacement, once, with no excerpts", async (t) => {
	const h = harness(t, likely);
	const intro = "This untouched opener is extremely pompous. ";
	const draft = "TEMPORARY123";
	h.disk(intro + "舊");
	await h.on();
	const interim = await h.edit({ oldText: intro + "舊", newText: intro + draft });
	await h.on("./post.md");
	const final = await h.edit({ oldText: draft, newText: SHORT });
	assert.deepEqual(h.sent, []);
	assert.equal(interim, undefined);
	assert.equal(final, undefined);
	const report = await h.off();
	assert.deepEqual(h.sent, [SHORT]);
	assert.match(report, /verified jev-1\.16\.0/);
	assert.match(report, /WARN.*second thought.*post\.md.*staging/i);
	assert.match(report, /your call|you decide|optional/i);
	assert.doesNotMatch(report, /revise before|reread|TEMPORARY|昨天|pompous/i);
	assert.doesNotMatch(JSON.stringify(h.entries), /昨天|TEMPORARY|pompous/);
	await h.edit({ oldText: SHORT, newText: OTHER });
	assert.doesNotMatch(await h.off(), /WARN/);
	assert.deepEqual(h.sent, [SHORT]);
});

test("whole rewrites and replacements exclude unchanged material even inside one sentence", async (t) => {
	for (const kind of ["write", "edit"]) {
		const h = harness(t);
		const sentence = (a: string, b: string) => `🌍 prefix ${a} unchanged canary ${b} suffix.`;
		const oldText = sentence("甲", "乙");
		const newText = sentence(SHORT, OTHER);
		h.disk(oldText);
		await h.on();
		if (kind === "edit") await h.edit({ oldText, newText });
		else await h.write(newText);
		assert.deepEqual(h.sent, []);
		const report = await h.off();
		assert.deepEqual(h.sent, [SHORT, OTHER]);
		assert.match(report, /2\/2 scored/);
		assert.doesNotMatch(report, /WARN|reread|canary/);
	}
});

test("shared letters inside different words do not shred the replacement into unscorable fragments", async (t) => {
	const cases = [
		["old text", PROSE],
		["昨天下午我去了車站。", "公車到站的時候，小文還在便利商店裡買茶。"],
		["公車到站的時候，小文還在便利商店裡買茶。", "第 2 行大概就會讓人想在旁邊打個叉。"],
	];
	for (const [before, after] of cases) {
		const h = harness(t);
		h.disk(before);
		await h.on();
		await h.edit({ oldText: before, newText: after });
		await h.off();
		assert.deepEqual(h.sent, [after.replace(/。$/, "")]);
	}
});

test("rewritten sentences get one judgement even with scattered shared words; those words are not scored", async (t) => {
	const rewrites: [string, string, string[]][] = [
		["台北的房價這十年漲了一倍，年輕人買房越來越難。", "對於年輕人來說，台北的房價早已不只是數字，而是一道難以跨越的高牆。",
			["對於年輕人來說，", "早已不只是數字", "而是一道難以跨越的高牆"]],
		["政府的這項政策在推行之初遭到不少批評，企業擔心高成本。", "這項政策真正的意義不在於短期的成本，而在於它為中小企業打開了一扇通往未來的大門。",
			["真正的意義不在於短期的", "，而在於它為中小企業打開了一扇通往未來的大門"]],
		["這個方法在實務上並不好用，因為它的設定流程太複雜，新手要花幾小時學習。", "我認為這個工具值得一試，因為它的介面簡單，新手只要十分鐘就能上手，而且社群的回應很快。",
			["我認為", "工具值得一試", "介面簡單", "只要十分鐘就能上手，而且社群的回應很快"]],
	];
	const requests: { state: unknown; questions: { ai: { instructions: string } } }[] = [];
	t.mock.method(globalThis, "fetch", async (_url: URL, init: RequestInit) => {
		requests.push(JSON.parse(String(init.body)));
		return Response.json({ model, answers: { ai: { noul: 0.9 }, tell: { choice: "contrast" } } });
	});
	for (const [oldText, newText, text] of rewrites) {
		const h = harness(t, jevJudge({ TYPESAFE_API_KEY: "test-only" }));
		h.disk(`前言。${oldText}結語。`);
		await h.on();
		await h.edit({ oldText, newText });
		const report = await h.off();
		assert.equal(requests.length, 1, newText);
		const request = requests.pop()!;
		assert.deepEqual(request.state, { text, context: newText });
		assert.match(request.questions.ai.instructions, /never score.*context/i);
		assert.match(report, /WARN/);
	}
});

test("a gap introduced on disk cannot become context or connect fragments", async (t) => {
	const states: unknown[] = [];
	t.mock.method(globalThis, "fetch", async (_url: URL, init: RequestInit) => {
		states.push(JSON.parse(String(init.body)).state);
		return Response.json({ model, answers: { ai: { noul: 0.1 }, tell: { choice: "none" } } });
	});
	const h = harness(t, jevJudge({ TYPESAFE_API_KEY: "test-only" }));
	await h.on();
	await h.write(SHORT + OTHER);
	h.disk(SHORT + "外部文字" + OTHER);
	await h.off();
	assert.deepEqual(states, [{ text: SHORT }, { text: OTHER }]);
});

test("a one-character change never borrows enough surrounding prose to reach the minimum", async (t) => {
	const h = harness(t, likely);
	h.disk(PROSE + "A" + SHORT);
	await h.on();
	await h.write(PROSE + "B" + SHORT);
	assert.match(await h.off(), /1 skipped/);
	assert.deepEqual(h.sent, []);
});

test("deletions, no-ops, full and partial reverts are not judged", async (t) => {
	const h = harness(t, likely);
	h.disk(PROSE + "\n\n舊");
	await h.on();
	await h.write(PROSE + "\n\n舊");
	await h.edit({ oldText: PROSE, newText: SHORT });
	await h.write(PROSE + "\n\n舊");
	await h.edit({ oldText: PROSE, newText: "" });
	assert.doesNotMatch(await h.off(), /WARN/);
	assert.deepEqual(h.sent, []);
	await h.on();
	await h.write(SHORT + "\n\n舊");
	await h.write("\n\n舊" + OTHER);
	await h.off();
	assert.deepEqual(h.sent, [OTHER]);
});

test("a reordered paragraph is still old prose, even with an unrelated addition", async (t) => {
	const h = harness(t);
	h.disk(`${PROSE}\n\n${SHORT}`);
	await h.on();
	await h.write(`${SHORT}\n\n${PROSE}\n\n${OTHER}`);
	await h.off();
	assert.deepEqual(h.sent, [OTHER]);
});

test("moving a sentence within a paragraph does not expose it alongside a new sentence", async (t) => {
	const h = harness(t);
	h.disk(`${PROSE} ${SHORT}。`);
	await h.on();
	await h.write(`${SHORT}。${PROSE} ${OTHER}。`);
	await h.off();
	assert.equal(h.sent.length, 1);
	assert.ok(h.sent[0].includes(OTHER));
	assert.doesNotMatch(h.sent[0], /After lunch|昨天我/);
});

test("restoring the armed version after an external change is not new prose", async (t) => {
	const h = harness(t);
	h.disk(PROSE);
	await h.on();
	h.disk(SHORT);
	await h.write(PROSE);
	await h.off();
	assert.deepEqual(h.sent, []);
});

test("one optional warning across files and patterns; duplicate passages cost one request", async (t) => {
	const h = harness(t, async (text) => text === SHORT ? likely : { model, ai: 0.91, tell: "leap" });
	await h.on("a.md", "b.md", "c.md");
	await h.write(SHORT, "a.md");
	await h.write(`${SHORT}\n\n${PROSE}`, "b.md");
	await h.write(OTHER, "c.md");
	const report = await h.off("a.md", "b.md", "./b.md");
	assert.deepEqual(h.sent, [SHORT, PROSE]);
	assert.equal(report.match(/\bWARN\b/g)?.length, 1);
	assert.match(report, /staging/);
	assert.match(report, /leap/);
	assert.match(report, /c\.md/);
	await h.write(PROSE, "a.md");
	await h.off();
	assert.deepEqual(h.sent, [SHORT, PROSE, OTHER]);
});

test("a below-threshold pattern produces no nudge, even if the score rounds to 0.70", async (t) => {
	const h = harness(t, { model, ai: 0.699, tell: "staging" });
	await h.on();
	await h.write(PROSE);
	assert.doesNotMatch(await h.off(), /WARN|reread|staging|0\.70|FLAG/);
	assert.deepEqual(h.sent, [PROSE]);
});

test("external additions before, between and after edits are never scored or echoed", async (t) => {
	const h = harness(t);
	await h.on();
	h.disk("canary one external\n\n甲\n\n乙");
	await h.edit({ oldText: "甲", newText: SHORT });
	h.disk(`canary two external\n\n${SHORT}\n\n乙`);
	await h.edit({ oldText: "乙", newText: OTHER });
	h.disk(`canary two external\n\n${SHORT}\n\n${OTHER}\n\ncanary three external`);
	const report = await h.off();
	assert.deepEqual(h.sent, [SHORT, OTHER]);
	assert.doesNotMatch(report, /canary/);
	assert.equal(readFileSync(join(h.cwd, file), "utf8").endsWith("canary three external"), true);
});

test("external overwrite, deleted file, failed, unarmed, nested, blocked and aborted tools do not qualify", async (t) => {
	const h = harness(t);
	await h.write(PROSE);
	await h.on();
	await h.write(SHORT, file, { parentToolCallId: "parent" });
	await h.write(SHORT, "unwatched.md");
	await h.finish(await h.before("write", { path: file, content: PROSE }), true);
	await h.emit("tool_execution_end", await h.before("write", { path: file, content: PROSE }));
	await h.finish(await h.before("bash", { path: file, command: "true" }));
	await h.off();
	assert.deepEqual(h.sent, []);
	await h.on();
	await h.write(PROSE);
	h.disk("external overwrite");
	await h.off();
	await h.on();
	await h.write(OTHER);
	rmSync(join(h.cwd, file));
	await h.off();
	await h.on();
	Object.assign(h.ctx, { signal: AbortSignal.abort() });
	await h.write(SHORT);
	Object.assign(h.ctx, { signal: undefined });
	await h.off();
	assert.deepEqual(h.sent, []);
});

test("a successful result inconsistent with the local operation is a gap, not permission to send disk text", async (t) => {
	const h = harness(t);
	await h.on();
	const event = await h.before("write", { path: file, content: PROSE });
	h.disk("unrelated disk canary");
	await h.finish(event);
	const report = await h.off();
	assert.match(report, /gap|not judged/i);
	assert.doesNotMatch(report, /canary|WARN/);
	assert.deepEqual(h.sent, []);
});

test("reload and tree restore paths, not pending text; a new branch starts empty", async (t) => {
	const h = harness(t);
	await h.on();
	assert.deepEqual(h.entries.at(-1), { type: "custom", customType: ENTRY_TYPE, data: { watched: [canonical(h.cwd, file)] } });
	await h.write(PROSE);
	await h.emit("session_shutdown");
	await h.emit("session_start", { reason: "reload" });
	await h.edit({ oldText: PROSE, newText: SHORT });
	assert.match(await h.off(), /gap|reset/i);
	assert.deepEqual(h.sent, [SHORT]);
	await h.on();
	await h.write(OTHER);
	h.entries.length = 0;
	await h.emit("session_tree");
	await h.write(PROSE);
	await h.off();
	assert.deepEqual(h.sent, [SHORT]);
});

test("aliases, symlinked directories, CRLF and BOM use the same round", async (t) => {
	const h = harness(t);
	mkdirSync(join(h.cwd, "real"));
	symlinkSync(join(h.cwd, "real"), join(h.cwd, "link"));
	assert.equal(canonical(h.cwd, "link/a.md"), canonical(h.cwd, "real/a.md"));
	assert.equal(canonical(h.cwd, "~/post.md", h.cwd), canonical(h.cwd, file));
	h.disk("\ufeffheader\r\n甲\r\n");
	await h.on("@post.md", "link/a.md");
	await h.edit({ oldText: "header\n甲", newText: "header\n" + SHORT });
	await h.write(PROSE, "real/a.md");
	await h.off("./post.md", "link/a.md");
	assert.deepEqual(h.sent, [SHORT, PROSE]);
});

test("missing key and missing paths fail; guidance closes before final and keeps revisions disarmed", async (t) => {
	await assert.rejects(harness(t, low, {}).on(), /TYPESAFE_API_KEY is not set/);
	const h = harness(t);
	await assert.rejects(h.watch("on"), /needs at least one path/);
	assert.equal(h.tool.executionMode, "sequential");
	assert.match(h.tool.promptGuidelines?.join(" ") ?? "", /off.*before.*final.*without re-arming/i);
});

test("a shared budget and deadline cover all selected files, including queued work", async (t) => {
	const deadline = new AbortController();
	t.mock.method(AbortSignal, "timeout", (ms: number) => {
		assert.equal(ms, 10_000);
		return deadline.signal;
	});
	const signals = new Set<AbortSignal>();
	const h = harness(t, async (_text, signal) => {
		signals.add(signal);
		await Promise.resolve();
		deadline.abort();
		signal.throwIfAborted();
		return low;
	});
	await h.on(file, "b.md");
	await h.write([1, 2, 3].map((n) => n + PROSE).join("\n\n"));
	await h.write([4, 5, 6, 7].map((n) => n + PROSE).join("\n\n"), "b.md");
	const report = await h.off();
	assert.equal(h.sent.length, 4);
	assert.equal(signals.size, 1);
	assert.match(report, /0\/7 scored/);
	assert.match(report, /timed out/);
	assert.doesNotMatch(await h.off(), /timed out/);
});

test("request failure, HTTP and model errors are reported once without losing a valid warning or echoing a response", async (t) => {
	const answers = { ai: { noul: 0.9 }, tell: { choice: "leap" } };
	const responses = [Response.json({ model, answers }), Response.json({ model: "provider-canary", answers }),
		new Response("provider-canary", { status: 503 }), new Response("provider-canary"), Response.json({ answers })];
	t.mock.method(globalThis, "fetch", async () => responses.shift());
	const h = harness(t, jevJudge({ TYPESAFE_API_KEY: "test-only" }));
	await h.on();
	await h.write(Array.from({ length: 5 }, (_, i) => i + PROSE).join("\n\n"));
	const report = await h.off();
	assert.match(report, /1\/5 scored/);
	assert.match(report, /WARN.*leap/);
	assert.match(report, /model/);
	assert.match(report, /HTTP 503/);
	assert.doesNotMatch(report, /canary/);
});

test("long paragraphs split without breaking Unicode; all files share the text limit", async (t) => {
	const paragraph = "甲".repeat(5999) + "🌍" + "乙".repeat(6000);
	const h = harness(t);
	await h.on(file, "b.md");
	await h.write(paragraph);
	await h.write("丙".repeat(6000) + "丁".repeat(6000) + "\n\n" + PROSE, "b.md");
	const report = await h.off();
	assert.ok(h.sent.every((text) => text.length <= 6000 && text.isWellFormed()));
	assert.equal(h.sent.slice(0, 3).join(""), paragraph);
	assert.ok(h.sent.join("").length <= 24000);
	assert.match(report, /omitted|truncated/i);
});

test("the request cap and skipped output stay bounded and visible", async (t) => {
	const h = harness(t);
	await h.on();
	await h.write([...Array(500).fill("x"), ...Array.from({ length: 100 }, (_, i) => i + PROSE)].join("\n\n"));
	const report = await h.off();
	assert.equal(h.sent.length, 24);
	assert.match(report, /500 skipped/);
	assert.match(report, /76 omitted/);
	assert.ok(report.length < 500);
});

test("front matter, code, comments and tags are not prose; comparisons and blank lines survive", async (t) => {
	const h = harness(t);
	const first = "When n<k the first condition holds.";
	const last = "When m>j the second condition holds.";
	await h.on();
	await h.write(`---\r\ntitle: title-canary\r\n---\r\n${first}\n \n${SHORT}\n\n${last}\n<img\n src=tag-canary>\n\n<!--comment-canary-->\n\n\`\`\`ts\ncode-canary\n\`\`\``);
	const report = await h.off();
	assert.deepEqual(h.sent, [first, SHORT, last]);
	assert.doesNotMatch(report, /canary/);
});

test("editing metadata and tag attributes does not turn them into prose", async (t) => {
	const h = harness(t);
	h.disk('---\ntitle: 甲\n---\n<img\n src="乙">');
	await h.on();
	await h.edit({ oldText: "乙", newText: "attribute text canary" }, { oldText: "甲", newText: "metadata text canary" });
	await h.off();
	assert.deepEqual(h.sent, []);
});

test("thematic breaks preserve prose; unchanged fences still protect edited code", async (t) => {
	const h = harness(t);
	h.disk("```ts\n甲\n```\n\n乙");
	await h.on();
	await h.edit({ oldText: "乙", newText: `---\n\n${PROSE}\n\n---\n\n${SHORT}` }, { oldText: "甲", newText: "private code canary" });
	await h.off();
	assert.deepEqual(h.sent, [PROSE, SHORT]);
});
