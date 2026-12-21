import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const projectRoot = fileURLToPath(new URL("../../", import.meta.url));
const extension = join(projectRoot, "index.ts");
const piPackage = join(projectRoot, "node_modules/@earendil-works/pi-coding-agent/package.json");

/** Start the installed Pi CLI against an isolated, local OpenAI-compatible provider. */
export async function startPi(t, { contextCap } = {}) {
	const root = await mkdtemp(join(tmpdir(), "pi-compaction-test-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	const requests = [];
	const events = [];
	const waiters = new Set();
	let child;
	let exited;
	let server;
	let stderr = "";
	let protocolError;

	// Register cleanup before starting external resources, even if setup fails.
	t.after(async () => {
		if (child && child.exitCode === null && child.signalCode === null) {
			child.kill("SIGTERM");
			const timer = setTimeout(() => child.kill("SIGKILL"), 1000);
			timer.unref();
			await exited;
			clearTimeout(timer);
		}
		if (server?.listening) {
			server.closeAllConnections();
			await new Promise((resolve) => server.close(resolve));
		}
		await rm(root, { recursive: true, force: true });
		assert.ifError(protocolError);
		assert.deepEqual(events.filter((event) => event.type === "extension_error"), []);
	});

	await Promise.all([mkdir(agentDir), mkdir(cwd)]);
	server = createServer((request, response) => {
		let body = "";
		request.setEncoding("utf8");
		request.on("data", (chunk) => { body += chunk; });
		request.on("end", () => {
			try {
				assert.equal(request.url, "/v1/chat/completions");
				const payload = JSON.parse(body);
				requests.push(payload);
				const summary = payload.model === "summary";
				const text = summary ? "Summary from dedicated model." : "Response from active model.";
				const trigger = JSON.stringify(payload.messages).includes("TRIGGER_AUTO_COMPACTION");
				const input = !summary && trigger ? 7500 : 1200;
				response.writeHead(200, { "content-type": "text/event-stream" });
				const send = (value) => response.write(`data: ${JSON.stringify(value)}\n\n`);
				const base = { id: "test-response", object: "chat.completion.chunk", created: 1, model: payload.model };
				send({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] });
				send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: input, completion_tokens: 20, total_tokens: input + 20 } });
				response.end("data: [DONE]\n\n");
			} catch (error) {
				response.writeHead(500);
				response.end(String(error));
			}
		});
	});
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});

	await writeFile(join(agentDir, "models.json"), JSON.stringify({ providers: { local: {
		baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
		api: "openai-completions",
		apiKey: "local-test-key",
		models: [
			{ id: "active", name: "Active", contextWindow: 20000, maxTokens: 2048, input: ["text"] },
			{ id: "second", name: "Second", contextWindow: 16000, maxTokens: 2048, input: ["text"] },
			{ id: "summary", name: "Summary", contextWindow: 24000, maxTokens: 2048, input: ["text"] },
		],
	} } }));
	const settings = {
		...(contextCap === null ? {} : { contextCap: contextCap ?? {
			cap: 8000, matchPatterns: ["*"], models: { second: 6000 }, notify: false,
		} }),
		compactionModel: { model: "local/summary" },
		compaction: { enabled: true, reserveTokens: 1000, keepRecentTokens: 100 },
	};
	const saveSettings = () => writeFile(join(agentDir, "settings.json"), JSON.stringify(settings));
	await saveSettings();

	const router = join(root, "router.ts");
	await writeFile(router, `export default function (pi) {
		pi.registerVirtualModel({
			provider: "router", id: "auto", name: "Auto", contextWindow: 20000, maxTokens: 2048,
			route(_request, ctx) { return { model: ctx.modelRegistry.find("local", "active") }; }
		});
		pi.registerCommand("test-refresh", { description: "Refresh models", async handler(_args, ctx) {
			await ctx.modelRegistry.refresh({ allowNetwork: false });
		} });
		pi.registerCommand("test-reload", { description: "Reload settings", async handler(_args, ctx) {
			await ctx.reload();
		} });
	}`);
	const piManifest = JSON.parse(await readFile(piPackage, "utf8"));
	const piCli = join(dirname(piPackage), typeof piManifest.bin === "string" ? piManifest.bin : piManifest.bin.pi);
	child = spawn(process.execPath, [piCli, "--mode", "rpc", "--no-session", "--offline", "--agent-dir", agentDir,
		"--no-approve", "--no-tools", "-e", extension, "-e", router, "--provider", "local", "--model", "active"], {
		cwd,
		env: { PATH: process.env.PATH, HOME: root, USERPROFILE: root, PI_CODING_AGENT_DIR: agentDir, TERM: "dumb", NO_COLOR: "1" },
		stdio: ["pipe", "pipe", "pipe"],
	});
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk) => { stderr += chunk; });
	const failWaiters = (error) => {
		for (const waiter of waiters) {
			clearTimeout(waiter.timer);
			waiter.reject(error);
		}
		waiters.clear();
	};
	exited = new Promise((resolve) => child.once("close", (code, signal) => {
		failWaiters(new Error(`Pi exited (${code ?? signal}): ${stderr}`));
		resolve();
	}));
	child.once("error", (error) => { protocolError = error; failWaiters(error); });
	createInterface({ input: child.stdout }).on("line", (line) => {
		let event;
		try {
			event = JSON.parse(line);
		} catch {
			protocolError = new Error(`Invalid Pi RPC output: ${line}`);
			failWaiters(protocolError);
			return;
		}
		events.push(event);
		for (const waiter of waiters) {
			if (!waiter.matches(event)) continue;
			waiters.delete(waiter);
			clearTimeout(waiter.timer);
			waiter.resolve(event);
		}
	});

	function waitFor(matches, label) {
		return new Promise((resolve, reject) => {
			if (protocolError) return reject(protocolError);
			if (child.exitCode !== null || child.signalCode !== null) return reject(new Error(`Pi exited: ${stderr}`));
			const waiter = { matches, resolve, reject };
			waiter.timer = setTimeout(() => {
				waiters.delete(waiter);
				reject(new Error(`Timed out waiting for ${label}; Pi stderr: ${stderr}`));
			}, 15000);
			waiters.add(waiter);
		});
	}
	let serial = 0;
	async function call(command) {
		const id = `test-${++serial}`;
		const response = waitFor((event) => event.type === "response" && event.id === id, command.type);
		child.stdin.write(`${JSON.stringify({ id, ...command })}\n`);
		const result = await response;
		assert.equal(result.success, true, JSON.stringify(result));
		return result.data;
	}
	async function prompt(message) {
		const offset = events.length;
		const [result] = await Promise.all([
			call({ type: "prompt", message }),
			waitFor((event) => event.type === "agent_settled", "agent to settle"),
		]);
		assert.equal(result.disposition, "started");
		const current = events.slice(offset);
		const response = current.findLast((event) => event.type === "message_end" && event.message?.role === "assistant");
		assert.equal(response?.message.stopReason, "stop", JSON.stringify(response));
		return current;
	}
	async function command(message) {
		assert.equal((await call({ type: "prompt", message })).disposition, "handled");
	}
	return { call, command, events, prompt, requests, saveSettings, settings };
}

export async function prepareConversation(pi) {
	await pi.call({ type: "set_auto_compaction", enabled: false });
	for (let i = 0; i < 3; i++) await pi.prompt(`Turn ${i}: ${"content ".repeat(500)}`);
}

export const triggerMessage = `TRIGGER_AUTO_COMPACTION ${"content ".repeat(500)}`;
