import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { TestContext } from "node:test";
import type {
	AgentSessionEvent,
	RpcCommand,
	RpcExtensionUIRequest,
	RpcResponse,
} from "@earendil-works/pi-coding-agent";

type ContextCap = {
	cap?: number;
	matchPatterns?: string[];
	models?: Record<string, number>;
	notify?: boolean;
};
type TestEvent = AgentSessionEvent | RpcExtensionUIRequest | RpcResponse | { type: "extension_error" };
type ResponseData<T extends RpcCommand["type"]> =
	Extract<RpcResponse, { command: T; success: true }> extends { data: infer Data } ? Data : undefined;
type Waiter = {
	matches: (event: TestEvent) => boolean;
	resolve: (event: TestEvent) => void;
	reject: (error: Error) => void;
	timer: NodeJS.Timeout;
};
type ChatRequest = { model: string; messages: unknown };
type TestSettings = {
	contextCap?: ContextCap;
	compactionModel: { model: string };
	compaction: { enabled: boolean; reserveTokens: number; keepRecentTokens: number };
	retry?: { enabled?: boolean; maxRetries?: number; baseDelayMs?: number };
};
export interface PiSession {
	call<T extends RpcCommand>(command: T): Promise<ResponseData<T["type"]>>;
	command(message: string): Promise<void>;
	events: TestEvent[];
	prompt(message: string): Promise<TestEvent[]>;
	requests: ChatRequest[];
	saveSettings(): Promise<void>;
	settings: TestSettings;
}

const projectRoot = fileURLToPath(new URL("../../", import.meta.url));
const extension = join(projectRoot, "index.ts");
const router = join(projectRoot, "tests/fixtures/router.ts");
const piPackage = join(projectRoot, "node_modules/@earendil-works/pi-coding-agent/package.json");

/** Start the installed Pi CLI against an isolated, local OpenAI-compatible provider. */
export async function startPi(t: TestContext, {
	contextCap, projectSettings, projectTrusted = false, retry, failSummaries = 0,
}: {
	contextCap?: ContextCap | null;
	projectSettings?: Partial<TestSettings>;
	projectTrusted?: boolean | null;
	retry?: TestSettings["retry"];
	failSummaries?: number;
} = {}): Promise<PiSession> {
	const root = await mkdtemp(join(tmpdir(), "pi-compaction-test-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	const requests: ChatRequest[] = [];
	const events: TestEvent[] = [];
	const waiters = new Set<Waiter>();
	let child!: ChildProcessWithoutNullStreams;
	let exited!: Promise<void>;
	let server!: Server;
	let stderr = "";
	let protocolError: Error | undefined;
	let summaryFailures = failSummaries;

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
			const closed = Promise.withResolvers<void>();
			server.close(() => closed.resolve());
			await closed.promise;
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
				const payload = JSON.parse(body) as ChatRequest;
				requests.push(payload);
				const summary = payload.model === "summary";
				if (summary && summaryFailures > 0) {
					summaryFailures--;
					response.writeHead(503, { "content-type": "application/json" });
					response.end(JSON.stringify({ error: { message: "temporary server error", type: "server_error" } }));
					return;
				}
				const text = summary ? "Summary from dedicated model." : "Response from active model.";
				const trigger = JSON.stringify(payload.messages).includes("TRIGGER_AUTO_COMPACTION");
				const input = !summary && trigger ? 7500 : 1200;
				response.writeHead(200, { "content-type": "text/event-stream" });
				const send = (value: unknown) => response.write(`data: ${JSON.stringify(value)}\n\n`);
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
	const listening = Promise.withResolvers<void>();
	server.once("error", listening.reject);
	server.listen(0, "127.0.0.1", listening.resolve);
	await listening.promise;
	const address = server.address();
	assert.ok(address && typeof address !== "string");

	await writeFile(join(agentDir, "models.json"), JSON.stringify({ providers: { local: {
		baseUrl: `http://127.0.0.1:${address.port}/v1`,
		api: "openai-completions",
		apiKey: "local-test-key",
		models: [
			{ id: "active", name: "Active", contextWindow: 20000, maxTokens: 2048, input: ["text"] },
			{ id: "second", name: "Second", contextWindow: 16000, maxTokens: 2048, input: ["text"] },
			{ id: "summary", name: "Summary", contextWindow: 24000, maxTokens: 2048, input: ["text"] },
		],
	} } }));
	const settings: TestSettings = {
		...(contextCap === null ? {} : { contextCap: contextCap ?? {
			cap: 8000, matchPatterns: ["*"], models: { second: 6000 }, notify: false,
		} }),
		compactionModel: { model: "local/summary" },
		compaction: { enabled: true, reserveTokens: 1000, keepRecentTokens: 100 },
		...(retry ? { retry } : {}),
	};
	const saveSettings = () => writeFile(join(agentDir, "settings.json"), JSON.stringify(settings));
	await saveSettings();
	if (projectSettings) {
		const projectDir = join(cwd, ".pi");
		await mkdir(projectDir);
		await writeFile(join(projectDir, "settings.json"), JSON.stringify(projectSettings));
	}

	const piManifest = JSON.parse(await readFile(piPackage, "utf8")) as { bin: string | { pi: string } };
	const piCli = join(dirname(piPackage), typeof piManifest.bin === "string" ? piManifest.bin : piManifest.bin.pi);
	child = spawn(process.execPath, [piCli, "--mode", "rpc", "--no-session", "--offline", "--agent-dir", agentDir,
		...(projectTrusted === null ? [] : [projectTrusted ? "--approve" : "--no-approve"]),
		"--no-tools", "-e", extension, "-e", router, "--provider", "local", "--model", "active"], {
		cwd,
		env: { PATH: process.env.PATH, HOME: root, USERPROFILE: root, PI_CODING_AGENT_DIR: agentDir, TERM: "dumb", NO_COLOR: "1" },
		stdio: ["pipe", "pipe", "pipe"],
	});
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk) => { stderr += chunk; });
	const failWaiters = (error: Error) => {
		for (const waiter of waiters) {
			clearTimeout(waiter.timer);
			waiter.reject(error);
		}
		waiters.clear();
	};
	const childExit = Promise.withResolvers<void>();
	child.once("close", (code, signal) => {
		failWaiters(new Error(`Pi exited (${code ?? signal}): ${stderr}`));
		childExit.resolve();
	});
	exited = childExit.promise;
	child.once("error", (error) => { protocolError = error; failWaiters(error); });
	createInterface({ input: child.stdout }).on("line", (line) => {
		let event: TestEvent;
		try {
			event = JSON.parse(line) as TestEvent;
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

	function waitFor(matches: (event: TestEvent) => boolean, label: string): Promise<TestEvent> {
		const { promise, resolve, reject } = Promise.withResolvers<TestEvent>();
		if (protocolError) {
			reject(protocolError);
			return promise;
		}
		if (child.exitCode !== null || child.signalCode !== null) {
			reject(new Error(`Pi exited: ${stderr}`));
			return promise;
		}
		const waiter: Waiter = {
			matches, resolve, reject,
			timer: setTimeout(() => {
				waiters.delete(waiter);
				reject(new Error(`Timed out waiting for ${label}; Pi stderr: ${stderr}`));
			}, 15000),
		};
		waiters.add(waiter);
		return promise;
	}
	let serial = 0;
	async function call<T extends RpcCommand>(command: T): Promise<ResponseData<T["type"]>> {
		const id = `test-${++serial}`;
		const response = waitFor((event) => event.type === "response" && event.id === id, command.type);
		child.stdin.write(`${JSON.stringify({ id, ...command })}\n`);
		const result = await response;
		assert.ok(result.type === "response" && result.success, JSON.stringify(result));
		assert.equal(result.command, command.type);
		return ("data" in result ? result.data : undefined) as ResponseData<T["type"]>;
	}
	async function prompt(message: string) {
		const offset = events.length;
		const [result] = await Promise.all([
			call({ type: "prompt", message }),
			waitFor((event) => event.type === "agent_settled", "agent to settle"),
		]);
		assert.equal(result.disposition, "started");
		const current = events.slice(offset);
		const response = current.findLast((event) => event.type === "message_end" && event.message?.role === "assistant");
		assert.ok(response?.type === "message_end" && response.message.role === "assistant", JSON.stringify(response));
		assert.equal(response.message.stopReason, "stop", JSON.stringify(response));
		return current;
	}
	async function command(message: string) {
		assert.equal((await call({ type: "prompt", message })).disposition, "handled");
	}
	return { call, command, events, prompt, requests, saveSettings, settings };
}

export async function prepareConversation(pi: PiSession) {
	await pi.call({ type: "set_auto_compaction", enabled: false });
	for (let i = 0; i < 3; i++) await pi.prompt(`Turn ${i}: ${"content ".repeat(500)}`);
}

export const triggerMessage = `TRIGGER_AUTO_COMPACTION ${"content ".repeat(500)}`;
