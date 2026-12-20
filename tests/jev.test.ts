import assert from "node:assert/strict";
import { test } from "node:test";
import { AI_THRESHOLD, jevJudge, QUESTIONS } from "../src/index.ts";

const model = "jev-1.16.0";
const answers = { ai: { noul: 0.14 }, tell: { choice: "none" } };
const signal = new AbortController().signal;
const env = { TYPESAFE_API_KEY: "test-only", TYPESAFE_BASE_URL: "https://example.test/v1///" };

test("the wire request pins Jev even when a different default is configured", async (t) => {
	const requests: unknown[] = [];
	t.mock.method(globalThis, "fetch", async (url: URL, options: RequestInit) => {
		assert.equal(url.href, "https://example.test/v1/systemone");
		assert.equal(options.method, "POST");
		assert.equal(options.signal, signal);
		requests.push(JSON.parse(String(options.body)));
		return Response.json({ model, answers });
	});
	for (const config of [env, { ...env, TYPESAFE_DEFAULT_MODEL: "jev-latest" }]) {
		const verdict = await jevJudge(config)("sample", signal);
		assert.deepEqual(requests.at(-1), {
			state: { text: "sample" }, model, questions: { ai: { ...QUESTIONS.ai, type: "noul" }, tell: QUESTIONS.tell },
		});
		assert.deepEqual(verdict, { model, ai: 0.14, tell: "none" });
	}
});

test("one defect is enough; staging and leap are distinct choices", () => {
	assert.equal(AI_THRESHOLD, 0.7);
	assert.equal(QUESTIONS.ai.criteria.true, "Any ONE editorial defect: writing an imagined reaction for the audience (people will probably want to..., a reader must feel...), fake dialogue, questions used to perform surprise, an unsupported leap that quietly substitutes a premise, pompous significance, generic filler, forced contrast or slogan. A single sentence can spoil an otherwise concrete technical paragraph.");
	assert.equal(QUESTIONS.ai.criteria.false, "No such defect. A writer making their own judgement, offering a genuine question or a hypothetical case, or explaining a definition without attributing feelings to the reader.");
	assert.equal(QUESTIONS.tell.criteria.staging, "Invented reader reaction, imaginary applause or protest, question performing surprise, an unsupported attribution of desire; not merely a conditional about prior knowledge.");
	assert.equal(QUESTIONS.tell.criteria.leap, "Different premises are quietly substituted during reasoning.");
});

for (const reported of [undefined, "jev-latest", "jev-1.16.1", "provider-canary"]) {
	test(`reject an unverified response model: ${reported}`, async (t) => {
		t.mock.method(globalThis, "fetch", async () => Response.json({ model: reported, answers }));
		await assert.rejects(jevJudge(env)("sample", signal), /^Error: .*model.*jev-1\.16\.0$/);
	});
}

test("reject invalid probabilities and unrecognised patterns", async (t) => {
	let payload: unknown;
	t.mock.method(globalThis, "fetch", async () => Response.json({ model, answers: payload }));
	for (const ai of [-1, 2, "0.8", null]) {
		payload = { ...answers, ai: { noul: ai } };
		await assert.rejects(jevJudge(env)("sample", signal), /expected fields/);
	}
	for (const choice of ["toString", "__proto__", ["none"], null]) {
		payload = { ...answers, tell: { choice } };
		await assert.rejects(jevJudge(env)("sample", signal), /expected fields/);
	}
});
