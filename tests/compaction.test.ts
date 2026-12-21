import assert from "node:assert/strict";
import test from "node:test";
import { prepareConversation, startPi, triggerMessage } from "./helpers/pi-session.ts";

const summaryText = /Summary from dedicated model\./;

test("caps active and per-model windows after catalog refresh and model switches", async (t) => {
	const pi = await startPi(t);
	assert.equal((await pi.call({ type: "get_state" })).model?.contextWindow, 8000);
	await pi.command("/test-refresh");
	await pi.prompt("Refresh the model catalog.");
	const models = (await pi.call({ type: "get_available_models" })).models;
	assert.equal(models.find((model) => model.provider === "local" && model.id === "active")?.contextWindow, 8000);
	assert.equal(models.find((model) => model.provider === "local" && model.id === "second")?.contextWindow, 6000);
	await pi.call({ type: "set_model", provider: "local", modelId: "second" });
	assert.equal((await pi.call({ type: "get_state" })).model?.contextWindow, 6000);
	await pi.call({ type: "set_model", provider: "local", modelId: "active" });
	assert.equal((await pi.call({ type: "get_state" })).model?.contextWindow, 8000);
});

test("doctor reports healthy capabilities and the effective context window", async (t) => {
	const pi = await startPi(t);
	await pi.command("/compaction-control-doctor");
	const notices = pi.events.filter((event) => event.type === "extension_ui_request" && event.method === "notify")
		.map((event) => event.message).join("\n");
	assert.match(notices, /overall: ✓/);
	assert.match(notices, /window: 8,000/);
});

test("manual compaction uses the configured model, forwards instructions and falls back", async (t) => {
	const pi = await startPi(t);
	await prepareConversation(pi);
	const result = await pi.call({ type: "compact", customInstructions: "Preserve the integration marker." });
	assert.match(result.summary, summaryText);
	const request = pi.requests.find((item) => item.model === "summary");
	assert.ok(request, "dedicated summarizer was not called");
	assert.match(JSON.stringify(request.messages), /Preserve the integration marker/);

	await pi.command("/compaction-model local/missing");
	await prepareConversation(pi);
	const requestCount = pi.requests.length;
	const fallback = await pi.call({ type: "compact" });
	assert.match(fallback.summary, /Response from active model\./);
	assert.equal(pi.requests[requestCount].model, "active");
});

for (const routed of [false, true]) {
	test(`auto-compaction respects the cap for ${routed ? "routed physical" : "active"} models`, async (t) => {
		const pi = await startPi(t);
		await pi.command("/test-refresh");
		if (routed) await pi.call({ type: "set_model", provider: "router", modelId: "auto" });
		await prepareConversation(pi);
		await pi.call({ type: "set_auto_compaction", enabled: true });
		const events = await pi.prompt(triggerMessage);
		const compacted = events.find((event) => event.type === "compaction_end" && event.reason === "threshold");
		assert.ok(compacted?.type === "compaction_end" && compacted.result, "the capped window should trigger compaction");
		assert.match(compacted.result.summary, summaryText);
	});
}

test("reload removes old provider wrappers and uses the new routed-model threshold", async (t) => {
	const pi = await startPi(t);
	await pi.call({ type: "set_model", provider: "router", modelId: "auto" });
	await pi.prompt("Start a routed conversation before reloading.");
	const cap = pi.settings.contextCap;
	assert.ok(cap?.models);
	cap.cap = 12000;
	cap.models.second = 11000;
	await pi.saveSettings();
	await pi.command("/test-reload");
	await pi.call({ type: "set_model", provider: "local", modelId: "active" });
	assert.equal((await pi.call({ type: "get_state" })).model?.contextWindow, 12000);
	await pi.call({ type: "set_model", provider: "router", modelId: "auto" });
	await prepareConversation(pi);
	await pi.call({ type: "set_auto_compaction", enabled: true });
	const events = await pi.prompt(triggerMessage);
	assert.equal(events.some((event) => event.type === "compaction_end" && event.reason === "threshold"), false,
		"7,500 tokens must not trigger compaction with the new 12,000-token cap");
});

test("does not cap models when no context cap is configured", async (t) => {
	const pi = await startPi(t, { contextCap: null });
	assert.equal((await pi.call({ type: "get_state" })).model?.contextWindow, 20000);
	await prepareConversation(pi);
	await pi.call({ type: "set_auto_compaction", enabled: true });
	const events = await pi.prompt(triggerMessage);
	assert.equal(events.some((event) => event.type === "compaction_end" && event.reason === "threshold"), false);
});

test("a cap larger than a model's native window does not increase that window", async (t) => {
	const pi = await startPi(t, { contextCap: { cap: 30000, matchPatterns: ["*"], notify: false } });
	assert.equal((await pi.call({ type: "get_state" })).model?.contextWindow, 20000);
	await pi.call({ type: "set_model", provider: "local", modelId: "second" });
	assert.equal((await pi.call({ type: "get_state" })).model?.contextWindow, 16000);
});
