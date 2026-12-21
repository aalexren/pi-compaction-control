import assert from "node:assert/strict";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	pi.registerVirtualModel({
		provider: "router", id: "auto", name: "Auto", contextWindow: 20000, maxTokens: 2048,
		route(_request, ctx) {
			const model = ctx.modelRegistry.find("local", "active");
			assert.ok(model, "test provider must have an active model");
			return { model, thinkingLevel: "off" };
		},
	});
	pi.registerCommand("test-refresh", {
		description: "Refresh models",
		async handler(_args, ctx) {
			await ctx.modelRegistry.refresh({ allowNetwork: false });
		},
	});
	pi.registerCommand("test-reload", {
		description: "Reload settings",
		async handler(_args, ctx) {
			await ctx.reload();
		},
	});
}
