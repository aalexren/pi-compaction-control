/**
 * compaction-control — single extension covering all compaction necessities.
 *
 * Reads its config from pi's own settings.json, resolved the same way pi does:
 * global `<getAgentDir()>/settings.json` (honours PI_CODING_AGENT_DIR, including
 * `~` expansion; default ~/.pi/agent/settings.json) and project
 * `<cwd>/<CONFIG_DIR_NAME>/settings.json` (stock pi: <project>/.pi/settings.json).
 * Project overrides global per top-level key. PI_CODING_AGENT_DIR does not
 * relocate the project file.
 *
 * ────────────────────────────── contextCap ──────────────────────────────
 * Granular, per-model hard cap on every model's effective contextWindow, so
 * pi's auto-compaction fires at `cap - reserveTokens` instead of the model's
 * native (often huge) window. This is the one thing settings.json's built-in
 * compaction.* fields cannot do.
 *
 *   "contextCap": {
 *     "cap": 256000,                       // optional: target contextWindow for pattern-matched models (no default)
 *     "matchPatterns": ["*"],              // optional: id-substring matchers; ["*"] = all (no default)
 *     "models": {                          // optional: per-model-id granular overrides (wins over patterns)
 *       "gpt-6-astra": 200000,
 *       "grok-4-6": 180000
 *     },
 *     "notify": true                       // model-switch toast only; startup stays quiet (default: true)
 *   }
 *
 * All fields optional. No implicit defaults: if cap/matchPatterns/models
 * are unset, the extension does nothing.
 *
 * ───────────────────────────── compactionModel ──────────────────────────
 * Choose which model runs pi's native compaction summariser. Follows pi's
 * style (`compactionModel: { model, thinkingLevel }`).
 *
 *   "compactionModel": {
 *     "model": "openai/gpt-6-astra",  // "provider/modelId", or "current"/"default"/null
 *     "thinkingLevel": "medium"              // optional: minimal|low|medium|high|xhigh|max
 *   }
 *
 * - "current" / "default" / unset → pi's default: compact with the active
 *   conversation model. The extension does nothing in session_before_compact.
 * - a specific "provider/modelId" → the extension resolves it, calls pi's own
 *   exported compact() with that model and Pi's model-registry stream function,
 *   and returns the result. Pi's native prompts, cut-point logic, file-operation
 *   tracking, provider configuration, and iterative summary updates are preserved.
 *   If the configured model can't be resolved or compaction fails, control falls
 *   back to pi (active model).
 *
 * ─────────────── built-in (still in settings.json, not here) ────────────
 *   compaction.reserveTokens    = 32768
 *   compaction.keepRecentTokens = 131072
 *   (Cannot be overridden by an extension: prepareCompaction() runs before
 *    session_before_compact and bakes them into `preparation`.)
 */

import { join } from "node:path";
import {
	compact,
	CONFIG_DIR_NAME,
	getAgentDir,
	SettingsManager,
	VERSION,
} from "@earendil-works/pi-coding-agent";
import type {
	CompactionResult,
	ExtensionAPI,
	ExtensionContext,
	SessionBeforeCompactEvent,
} from "@earendil-works/pi-coding-agent";
import type {
	Model,
	Provider,
	ThinkingLevel,
} from "@earendil-works/pi-ai";

type CompactionPreparation = SessionBeforeCompactEvent["preparation"];
type CompactionStreamFn = NonNullable<Parameters<typeof compact>[7]>;

// ─────────────────────────── defaults (fallback) ───────────────────────────
// No implicit cap: if cap/matchPatterns/models are unset in settings, the
// extension does nothing. Only `notify` defaults to true (cosmetic).
const DEFAULT_CONTEXT_CAP = {
	cap: undefined as number | undefined,
	matchPatterns: [] as string[],
	models: {} as Record<string, number>,
	notify: true,
};

// ─────────────────────────────── types ─────────────────────────────────────
interface ContextCapConfig {
	cap?: number;
	matchPatterns?: string[];
	models?: Record<string, number>;
	notify?: boolean;
}
interface CompactionModelConfig {
	/** "provider/modelId", or "current"/"default"/null/undefined for the active model. */
	model?: string;
	thinkingLevel?: ThinkingLevel;
}
interface ResolvedConfig {
	contextCap?: ContextCapConfig;
	compactionModel?: CompactionModelConfig;
}
type SettingsContext = Pick<ExtensionContext, "cwd" | "isProjectTrusted">;

// ─────────────────────────── config reading ────────────────────────────────
// SettingsManager is Pi's settings loader. It honours PI_CODING_AGENT_DIR,
// tilde expansion, CONFIG_DIR_NAME, and BOM. Extension keys survive on the
// loaded objects. Trusted project settings win per top-level extension key,
// so keep this explicit merge instead of Pi's recursively merged settings view.
function createSessionSettingsManager(ctx: SettingsContext): SettingsManager {
	return SettingsManager.create(ctx.cwd, getAgentDir(), { projectTrusted: ctx.isProjectTrusted() });
}

function readSettings(ctx: SettingsContext): {
	global: ResolvedConfig;
	project: ResolvedConfig;
	config: ResolvedConfig;
	errors: string[];
} {
	try {
		const manager = createSessionSettingsManager(ctx);
		const global = manager.getGlobalSettings() as ResolvedConfig;
		const project = manager.getProjectSettings() as ResolvedConfig;
		const merged = { ...global, ...project };
		const config: ResolvedConfig = {};
		if (merged.contextCap && typeof merged.contextCap === "object") {
			config.contextCap = merged.contextCap;
		}
		if (merged.compactionModel && typeof merged.compactionModel === "object") {
			config.compactionModel = merged.compactionModel;
		}
		return {
			global,
			project,
			config,
			errors: manager.drainErrors().map((e) => `${e.scope}: ${e.error.message}`),
		};
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return { global: {}, project: {}, config: {}, errors: [message] };
	}
}

function readConfig(ctx: SettingsContext): ResolvedConfig {
	return readSettings(ctx).config;
}

// ─────────────────────────── context cap logic ─────────────────────────────
const idMatchesPatterns = (modelId: string, patterns: string[]): boolean => {
	if (patterns.includes("*")) return true;
	const id = modelId.toLowerCase();
	return patterns.some((p) => p !== "*" && id.includes(p.toLowerCase()));
};

/** Resolve the target cap for a model given granular config. Returns undefined if not applicable. */
function targetCapFor(
	model: Model<any>,
	cfg: ContextCapConfig,
): number | undefined {
	const cap = cfg.cap ?? DEFAULT_CONTEXT_CAP.cap;
	const models = cfg.models ?? DEFAULT_CONTEXT_CAP.models;
	const patterns = cfg.matchPatterns ?? DEFAULT_CONTEXT_CAP.matchPatterns;

	// Per-model granular override always wins.
	if (models[model.id] !== undefined) return models[model.id];

	// Pattern-based: only cap if a cap is explicitly set AND the model matches.
	if (cap !== undefined && idMatchesPatterns(model.id, patterns)) {
		return cap;
	}
	return undefined;
}

/** Cap a single model in place. Returns the new window if changed, else undefined. */
function capModel(
	model: Model<any>,
	cfg: ContextCapConfig,
): number | undefined {
	const target = targetCapFor(model, cfg);
	if (target === undefined) return undefined;
	if (model.contextWindow <= target) return undefined; // idempotent + respect smaller native windows
	model.contextWindow = target;
	return target;
}

/** Cap both Pi's available-model snapshot and its underlying model catalog. */
function applyCaps(
	modelRegistry: {
		getAll: () => Model<any>[];
		getAvailable: () => Model<any>[];
	},
	cfg: ContextCapConfig,
	notify?: (msg: string, level: "info" | "warning" | "error") => void,
): void {
	const shouldNotify = cfg.notify ?? DEFAULT_CONTEXT_CAP.notify;
	for (const model of modelRegistry.getAvailable()) {
		const before = model.contextWindow;
		const target = capModel(model, cfg);
		if (target !== undefined && shouldNotify && notify) {
			notify(
				`compaction-control: ${model.provider}/${model.id} ${before.toLocaleString()} -> ${target.toLocaleString()}`,
				"info",
			);
		}
	}
	for (const model of modelRegistry.getAll()) capModel(model, cfg);
}

// ─────────────────────── compaction model logic ────────────────────────────
const CURRENT_MODEL_TOKENS = new Set(["current", "default", "active", ""]);

/** Resolve "provider/modelId" to a Model via the registry. */
function resolveModel(
	modelRegistry: { find: (p: string, m: string) => Model<any> | undefined },
	spec: string,
): Model<any> | undefined {
	const slash = spec.indexOf("/");
	if (slash < 0) return undefined;
	const provider = spec.slice(0, slash);
	const modelId = spec.slice(slash + 1);
	return modelRegistry.find(provider, modelId);
}

// ─────────────────────── startup config validation ──────────────────────────
// Pi 1.10's compact() uses the summariser model's output limit; reserveTokens only
// controls the compaction trigger and no longer caps summary output.
const MIN_SUMMARY_TOKENS = 1500; // floor for a useful summary after thinking
const HIGH_THINKING_LEVELS = new Set(["high", "xhigh", "max"]);

/**
 * Validate the compaction-model config against the summary budget and warn early.
 * Returns void; emits ui.notify warnings. Best-effort — never throws.
 */
function validateCompactionConfig(
	ctx: SettingsContext & Pick<ExtensionContext, "modelRegistry" | "model" | "ui" | "hasUI">,
) {
	if (!ctx.hasUI) return;
	const cfg = effectiveCompactionModelCfg(ctx);
	const spec = cfg?.model?.trim() ?? "";
	const thinkingLevel = cfg?.thinkingLevel;
	const isCurrent = CURRENT_MODEL_TOKENS.has(spec.toLowerCase());

	// Resolve the compaction model: explicit, or the active model for "current".
	const model = isCurrent ? ctx.model : resolveModel(ctx.modelRegistry, spec);
	if (!model) return; // can't validate without a model; resolve errors handled elsewhere

	const maxOutput = model.maxTokens;
	const notify = (msg: string) =>
		ctx.ui.notify(`compaction-control: ${msg}`, "warning");

	// (0) Cap exceeds the compaction model's native context window, so it has no effect.
	const capCfg = readConfig(ctx).contextCap ?? DEFAULT_CONTEXT_CAP;
	const capTarget = targetCapFor(model, capCfg);
	if (
		capTarget !== undefined &&
		capTarget > model.contextWindow &&
		!warnedCapExceedsNative.has(`${model.provider}/${model.id}`)
	) {
		warnedCapExceedsNative.add(`${model.provider}/${model.id}`);
		notify(
			`${model.provider}/${model.id} compaction-model configured cap ${capTarget.toLocaleString()} > native ${model.contextWindow.toLocaleString()} — effective cap clamped down to ${model.contextWindow.toLocaleString()}`,
		);
	}

	// (1) Pi 1.10 caps summary output by the summariser model's maxTokens.
	if (maxOutput > 0 && maxOutput < MIN_SUMMARY_TOKENS) {
		notify(
			`${model.provider}/${model.id} maxOutput=${maxOutput} is small for a summary. Use a model with a larger output limit.`,
		);
		return;
	}

	// (2) Reasoning model + high thinking + tight output limit → likely truncation.
	if (
		model.reasoning &&
		thinkingLevel &&
		HIGH_THINKING_LEVELS.has(thinkingLevel) &&
		maxOutput > 0 &&
		maxOutput < 6000
	) {
		const bigger = (
			ctx.modelRegistry.getAvailable?.() as Model<any>[] | undefined
		)
			?.filter((m) => m.maxTokens > model.maxTokens)
			?.sort((a, b) => b.maxTokens - a.maxTokens)?.[0];
		const suggest = bigger
			? `or switch to ${bigger.provider}/${bigger.id} (maxOutput=${bigger.maxTokens.toLocaleString()})`
			: "or switch to a model with larger output";
		notify(
			`${model.provider}/${model.id} maxOutput=${maxOutput.toLocaleString()} with ${thinkingLevel} thinking may truncate the summary. Set compactionModel.thinkingLevel="minimal" ${suggest}.`,
		);
	}
}

// ─────────────────────── runtime override (session-scoped) ────────────────
// Set by the /compaction-model command; wins over settings.json until reset
// or until the session ends. `null` = use settings.json default.
let runtimeOverride: CompactionModelConfig | null = null;

// Track models warned about cap-exceeds-native to avoid spam on re-runs.
const warnedCapExceedsNative = new Set<string>();

/** Effective compaction-model config: runtime override → settings.json default. */
function effectiveCompactionModelCfg(
	ctx: SettingsContext,
): CompactionModelConfig | undefined {
	return runtimeOverride ?? readConfig(ctx).compactionModel;
}

/** Run Pi's native compact() with Pi's configured model registry stream. */
async function runCompact(
	preparation: CompactionPreparation,
	resolved: Model<any>,
	customInstructions: string | undefined,
	signal: AbortSignal,
	thinkingLevel: ThinkingLevel | undefined,
	streamFn: CompactionStreamFn,
	retry: Parameters<typeof compact>[9],
): Promise<CompactionResult> {
	// Defensive wrapper: pi's compact() has 12 positional params and no stable
	// contract. If the signature changes on a pi update, throw a clear error the
	// caller catches and reports — never an uncaught crash that breaks pi.
	if (typeof compact !== "function") {
		throw new Error("pi compact() export is missing or not a function");
	}
	return compact(
		preparation,
		resolved,
		undefined,
		undefined,
		customInstructions,
		signal,
		thinkingLevel,
		streamFn,
		undefined,
		retry,
	);
}

// ─────────────────── capability probes (serviceability) ───────────────────
// Probe the actual pi behaviors this extension relies on. These are
// implementation details, not a stable API contract — a pi update could
// change them. Detect breakage at startup and warn loudly + degrade safely.
interface CapabilityReport {
	piVersion: string;
	activeModelMutable: boolean; // mutating ctx.model.contextWindow persists (cap-trigger fix)
	registryModelsMutable: boolean; // mutating registry model objects persists (sweep)
	compactExported: boolean; // compact() is importable and callable
	registryStreamAvailable: boolean; // modelRegistry.streamSimple() routes configured providers
	preparationShapeOk: boolean; // event.preparation has firstKeptEntryId/tokensBefore
}

/** Probe pi capabilities against the live session context. Best-effort, never throws. */
async function probeCapabilities(ctx: {
	model?: Model<any>;
	modelRegistry: any;
	ui: any;
	hasUI: boolean;
}): Promise<CapabilityReport> {
	const report: CapabilityReport = {
		piVersion: VERSION ?? "unknown",
		activeModelMutable: false,
		registryModelsMutable: false,
		compactExported: typeof compact === "function",
		registryStreamAvailable: false,
		preparationShapeOk: false,
	};

	// Probe 1: does mutating ctx.model.contextWindow persist?
	try {
		const m = ctx.model;
		if (m && typeof m.contextWindow === "number") {
			const orig = m.contextWindow;
			m.contextWindow = orig + 1;
			report.activeModelMutable = m.contextWindow === orig + 1;
			m.contextWindow = orig; // restore
		}
	} catch {
		/* read-only or frozen */
	}

	// Probe 2: are registry model objects mutable?
	try {
		const models = ctx.modelRegistry.getAvailable?.() ?? [];
		const m = models[0];
		if (m && typeof m.contextWindow === "number") {
			const orig = m.contextWindow;
			m.contextWindow = orig + 1;
			report.registryModelsMutable = m.contextWindow === orig + 1;
			m.contextWindow = orig;
		}
	} catch {
		/* frozen */
	}

	// Probe 3: custom/provider-aware model streaming is available.
	report.registryStreamAvailable =
		typeof ctx.modelRegistry.streamSimple === "function";

	// Probe 4: preparation shape — can't fully probe without a compaction event,
	// but we can check the type exists via a lightweight structural hint. Mark
	// ok if the CompactionPreparation type is exported (heuristic: compact is).
	report.preparationShapeOk = report.compactExported; // conservative heuristic

	return report;
}

type SettingSource = "global" | "project" | "unset";

function settingSource(
	loaded: { config: ResolvedConfig; project: ResolvedConfig },
	key: "contextCap" | "compactionModel",
): SettingSource {
	if (!loaded.config[key]) return "unset";
	return loaded.project[key] ? "project" : "global";
}

function fromSource(source: SettingSource): string {
	return source === "unset" ? "" : ` (from ${source})`;
}

/** Doctor lines: always name the model and show both window and contextCap. */
function doctorModelLines(
	ctx: { model?: Model<any> },
	loaded: { config: ResolvedConfig; project: ResolvedConfig },
): string[] {
	const model = ctx.model;
	const modelName = model ? `${model.provider}/${model.id}` : "(none)";
	const window =
		model && typeof model.contextWindow === "number"
			? model.contextWindow.toLocaleString()
			: "(none)";
	const capSource = settingSource(loaded, "contextCap");
	const capCfg = loaded.config.contextCap;
	const applied = model && capCfg ? targetCapFor(model, capCfg) : undefined;
	const capText = applied !== undefined ? applied.toLocaleString() : "unset";
	const cmSource = settingSource(loaded, "compactionModel");
	let cmText: string;
	if (runtimeOverride) {
		const spec = runtimeOverride.model?.trim() || "current";
		const lvl = runtimeOverride.thinkingLevel
			? ` @${runtimeOverride.thinkingLevel}`
			: "";
		cmText = `${spec}${lvl} (runtime override)`;
	} else if (cmSource === "unset") {
		cmText = "unset";
	} else {
		const cm = loaded.config.compactionModel;
		const spec = cm?.model?.trim() || "current";
		const lvl = cm?.thinkingLevel ? ` @${cm.thinkingLevel}` : "";
		cmText = `${spec}${lvl}${fromSource(cmSource)}`;
	}
	return [
		`model: ${modelName}`,
		`window: ${window}`,
		`contextCap: ${capText}${fromSource(capSource)}`,
		`compactionModel: ${cmText}`,
	];
}

function switchNotice(model: Model<any>, cfg: ContextCapConfig): string {
	const cap = targetCapFor(model, cfg);
	const window = model.contextWindow.toLocaleString();
	const capText = cap !== undefined ? cap.toLocaleString() : "unset";
	return `${model.provider}/${model.id} window ${window}, contextCap ${capText}`;
}

/** Warn the user about any broken capabilities. Returns true if all critical probes passed. */
function reportCapabilities(
	report: CapabilityReport,
	ui: any,
	hasUI: boolean,
	brief = "",
	silentOnOk = false,
): boolean {
	if (!hasUI)
		return (
			report.activeModelMutable &&
			report.registryModelsMutable &&
			report.compactExported &&
			report.registryStreamAvailable
		);
	const failures: string[] = [];
	if (!report.compactExported)
		failures.push("compact() export missing — compaction-model path disabled");
	if (!report.activeModelMutable)
		failures.push(
			"ctx.model.contextWindow is read-only — contextCap will NOT trigger compaction earlier (cap fix broken)",
		);
	if (!report.registryModelsMutable)
		failures.push(
			"registry models are frozen — contextCap sweep is display-only",
		);
	if (!report.registryStreamAvailable)
		failures.push(
			"modelRegistry.streamSimple() unavailable — compaction-model path disabled",
		);
	const suffix = brief ? ` — ${brief}` : "";
	if (failures.length === 0) {
		// Stay silent on startup when everything is OK — only surface a message
		// when something is wrong. The /compaction-control-doctor command passes
		// silentOnOk=false so an on-demand check still prints the OK line.
		if (!silentOnOk) {
			ui.notify(
				`compaction-control: OK on pi ${report.piVersion}${suffix} (all capability probes passed)`,
				"info",
			);
		}
		return true;
	}
	ui.notify(
		`compaction-control: ⚠ pi ${report.piVersion}${suffix} — ${failures.length} capability issue(s): ${failures.join("; ")}. Run /compaction-control-doctor for details.`,
		"warning",
	);
	return false;
}

// ─────────────────────────────── extension ─────────────────────────────────
export default function (pi: ExtensionAPI) {
	// Pi's composed providers may construct fresh model objects on each lookup.
	// Wrap their catalog reads so routed physical models retain the configured cap.
	const providers = new Map<string, {
		provider: Provider;
		original: Provider["getModels"];
		wrapped: Provider["getModels"];
	}>();
	let activeCapConfig: ContextCapConfig = DEFAULT_CONTEXT_CAP;
	let active = true;

	const wrapProvider = (
		registry: { getProvider: (id: string) => Provider | undefined },
		id: string,
	) => {
		const provider = registry.getProvider(id);
		const previous = providers.get(id);
		if (!provider || (previous?.provider === provider && provider.getModels === previous.wrapped)) return;
		if (previous && previous.provider.getModels === previous.wrapped) {
			previous.provider.getModels = previous.original;
		}
		const original = provider.getModels;
		const wrapped: Provider["getModels"] = function (this: Provider) {
			const models = original.call(this);
			if (active) for (const model of models) capModel(model, activeCapConfig);
			return models;
		};
		provider.getModels = wrapped;
		providers.set(id, { provider, original, wrapped });
	};

	const wrapMatchingProviders = (
		registry: {
			getAll: () => Model<any>[];
			getProvider: (id: string) => Provider | undefined;
		},
		cfg: ContextCapConfig,
	) => {
		activeCapConfig = cfg;
		const ids = new Set<string>();
		for (const model of registry.getAll()) {
			if (targetCapFor(model, cfg) !== undefined) ids.add(model.provider);
		}
		for (const id of ids) wrapProvider(registry, id);
	};

	pi.on("session_shutdown", () => {
		active = false;
		for (const { provider, original, wrapped } of providers.values()) {
			if (provider.getModels === wrapped) provider.getModels = original;
		}
		providers.clear();
	});

	// Cap on session start + resource discovery (covers initial load + /reload).
	// IMPORTANT: must cap ctx.model (the active model = agent's this.model) directly,
	// not just sweep modelRegistry.getAvailable() — the agent's shouldCompact() reads
	// this.model.contextWindow, which is a DIFFERENT object from the registry display
	// models. Sweeping the registry alone does not trigger compaction earlier.
	const applyOnStart = (
		ctx: SettingsContext & Pick<ExtensionContext, "modelRegistry" | "model" | "ui" | "hasUI">,
	) => {
		const cfg = readConfig(ctx).contextCap ?? DEFAULT_CONTEXT_CAP;
		wrapMatchingProviders(ctx.modelRegistry, cfg);
		// Cap silently. Startup toasts used to print the active window, which
		// looked like a configured cap even when settings.json was never found.
		// Discovery and the effective cap are on /compaction-control-doctor.
		// `notify` still applies when the active model changes (model_select).
		if (ctx.model) capModel(ctx.model, cfg);
		// Sweep the registry so /context, --list-models-in-session, and any
		// registry reads see the capped windows. No per-model startup toasts.
		applyCaps(ctx.modelRegistry, cfg);
		// Validate compaction-model config against the summary budget.
		validateCompactionConfig(ctx);
		// Probe pi capabilities (serviceability) — detect breakage from pi updates.
		// No config brief here: a failed probe must not also print a window as a cap.
		probeCapabilities(ctx)
			.then((report) => {
				// silentOnOk=true: no "all probes passed" chime on a healthy startup —
				// only warn if a capability probe fails.
				reportCapabilities(report, ctx.ui, ctx.hasUI, "", true);
			})
			.catch(() => {
				/* best-effort, never throw on startup */
			});
	};

	pi.on("session_start", (_event, ctx) => applyOnStart(ctx));
	pi.on("resources_discover", (_event, ctx) => applyOnStart(ctx));

	// Pi can replace catalog models while online refreshes or runs are in progress.
	const reapplyCaps = (ctx: SettingsContext & Pick<ExtensionContext, "modelRegistry" | "model">) => {
		const cfg = readConfig(ctx).contextCap ?? DEFAULT_CONTEXT_CAP;
		wrapMatchingProviders(ctx.modelRegistry, cfg);
		if (ctx.model) capModel(ctx.model, cfg);
		applyCaps(ctx.modelRegistry, cfg);
	};
	pi.on("before_agent_start", (_event, ctx) => reapplyCaps(ctx));
	pi.on("agent_settled", (_event, ctx) => reapplyCaps(ctx));

	pi.on("message_end", (event, ctx) => {
		const message = event.message;
		if (message.role !== "assistant") return;
		// Pi checks the physical response model, which may be a newly created copy.
		const cfg = readConfig(ctx).contextCap ?? DEFAULT_CONTEXT_CAP;
		activeCapConfig = cfg;
		const model = ctx.modelRegistry.find(message.provider, message.model);
		if (!model) return;
		if (targetCapFor(model, cfg) !== undefined) wrapProvider(ctx.modelRegistry, message.provider);
		capModel(model, cfg);
	});

	// Re-cap when the active model changes (new model may have a fresh native window).
	pi.on("model_select", (event, ctx) => {
		const cfg = readConfig(ctx).contextCap ?? DEFAULT_CONTEXT_CAP;
		const model = event.model;
		// Startup already capped the registry, so a switch often changes nothing.
		// Still report the chosen model and configured cap; do not require a mutation.
		capModel(model, cfg);
		if (
			targetCapFor(model, cfg) !== undefined &&
			(cfg.notify ?? DEFAULT_CONTEXT_CAP.notify) &&
			ctx.hasUI
		) {
			ctx.ui.notify(`compaction-control: ${switchNotice(model, cfg)}`, "info");
		}
		// Re-sweep in case switching providers surfaced new models.
		wrapMatchingProviders(ctx.modelRegistry, cfg);
		applyCaps(ctx.modelRegistry, cfg, ctx.hasUI ? ctx.ui.notify : undefined);
		// Re-validate: a model switch can change maxTokens/thinking and break compaction.
		validateCompactionConfig(ctx);
	});

	// Compaction model: effective config = runtime override → settings.json.
	// - "current"/unset + no thinkingLevel → defer to pi default (active model).
	// - "current" + thinkingLevel → resolve active model, run compact() with that level.
	// - "provider/modelId" → resolve + run compact() with optional thinkingLevel.
	pi.on("session_before_compact", async (event, ctx) => {
		const cfg = effectiveCompactionModelCfg(ctx);
		const spec = cfg?.model?.trim() ?? "";
		const thinkingLevel = cfg?.thinkingLevel;
		const isCurrent = CURRENT_MODEL_TOKENS.has(spec.toLowerCase());

		// Pure default: "current" with no thinking-level override → let pi handle it.
		if (isCurrent && thinkingLevel === undefined) {
			const m = ctx.model;
			if (ctx.hasUI && m) {
				ctx.ui.notify(
					`compaction-control: compacting with current model ${m.provider}/${m.id} (window ${m.contextWindow.toLocaleString()})`,
					"info",
				);
			}
			return; // no compaction result → pi proceeds with active model
		}

		// Resolve the model: explicit "provider/modelId", or the active model for "current".
		const resolved = isCurrent
			? ctx.model
			: resolveModel(ctx.modelRegistry, spec);
		if (!resolved) {
			if (ctx.hasUI) {
				ctx.ui.notify(
					`compaction-control: model "${spec}" not found — falling back to active model`,
					"warning",
				);
			}
			return; // fallback to pi default
		}

		const { preparation, customInstructions, signal } = event;
		if (ctx.hasUI) {
			const lvl = thinkingLevel ? ` @ ${thinkingLevel}` : "";
			ctx.ui.notify(
				`compaction-control: compacting with ${resolved.provider}/${resolved.id}${lvl} (window ${resolved.contextWindow.toLocaleString()})`,
				"info",
			);
		}

		const streamFn: CompactionStreamFn =
			ctx.modelRegistry.streamSimple.bind(ctx.modelRegistry);
		const retry = createSessionSettingsManager(ctx).getRetrySettings();
		const tryCompact = async (level: ThinkingLevel | undefined) =>
			runCompact(
				preparation as CompactionPreparation,
				resolved,
				customInstructions,
				signal,
				level,
				streamFn,
				retry,
			);

		try {
			// Try with the configured thinking level first.
			const result = await tryCompact(thinkingLevel);
			return { compaction: result };
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			const hitTokenLimit = /token limit|incomplete|hit the token/i.test(msg);
			// Bypass: if the configured thinking level blew the output budget,
			// retry with minimal thinking so compaction still succeeds.
			if (hitTokenLimit && thinkingLevel && thinkingLevel !== "minimal") {
				if (ctx.hasUI) {
					ctx.ui.notify(
						`compaction-control: ${thinkingLevel} thinking hit output limit — retrying with minimal`,
						"warning",
					);
				}
				try {
					const result = await tryCompact("minimal");
					return { compaction: result };
				} catch (err2) {
					const msg2 = err2 instanceof Error ? err2.message : String(err2);
					if (ctx.hasUI) {
						ctx.ui.notify(
							`compaction-control: minimal-thinking retry also failed (${msg2}) — falling back`,
							"warning",
						);
					}
					return; // fallback to pi default
				}
			}
			if (ctx.hasUI) {
				ctx.ui.notify(
					`compaction-control: compact() failed (${msg}) — falling back`,
					"warning",
				);
			}
			return; // fallback to pi default
		}
	});

	// ───────────── /compaction-model command (runtime override) ─────────────
	// Usage:
	//   /compaction-model                  → pick model + thinking level interactively
	//   /compaction-model <provider/model> → set model directly (keeps current level)
	//   /compaction-model current          → use the active conversation model
	//   /compaction-model reset            → clear override, revert to settings.json default
	//   /compaction-model status           → show effective config
	pi.registerCommand("compaction-model", {
		description:
			"Set the compaction summariser model for this session (overrides settings.json)",
		handler: async (args, ctx) => {
			const arg = (args ?? "").trim();

			// status
			if (arg === "status") {
				const eff = effectiveCompactionModelCfg(ctx);
				const src = runtimeOverride ? "runtime override" : "settings.json default";
				ctx.ui.notify(
					`compaction-control: ${src} → model=${eff?.model ?? "current"}, thinkingLevel=${eff?.thinkingLevel ?? "(unset)"}`,
					"info",
				);
				return;
			}

			// reset
			if (arg === "reset" || arg === "default") {
				runtimeOverride = null;
				ctx.ui.notify(
					"compaction-control: runtime override cleared — using settings.json default",
					"info",
				);
				return;
			}

			// direct set: /compaction-model <provider/model> | current
			if (arg) {
				const prev = effectiveCompactionModelCfg(ctx);
				runtimeOverride = { model: arg, thinkingLevel: prev?.thinkingLevel };
				ctx.ui.notify(
					`compaction-control: compaction model set to ${arg}${prev?.thinkingLevel ? ` @ ${prev.thinkingLevel}` : ""} (runtime override)`,
					"info",
				);
				validateCompactionConfig(ctx);
				return;
			}

			// interactive: pick model, then thinking level
			if (!ctx.hasUI) {
				ctx.ui.notify(
					"compaction-control: interactive picker needs a TUI; use /compaction-model <provider/model>",
					"warning",
				);
				return;
			}
			const models = ctx.modelRegistry.getAvailable() as Model<any>[];
			const modelOptions = [
				"current (active model)",
				...models.map((m) => `${m.provider}/${m.id}`),
			];
			const picked = await ctx.ui.select("Compaction model:", modelOptions);
			if (!picked) return;
			const modelSpec = picked.startsWith("current") ? "current" : picked;

			const levelOptions = [
				"default (unset)",
				"minimal",
				"low",
				"medium",
				"high",
				"xhigh",
				"max",
			];
			const pickedLevel = await ctx.ui.select(
				"Thinking level for compaction:",
				levelOptions,
			);
			const thinkingLevel =
				!pickedLevel || pickedLevel.startsWith("default")
					? undefined
					: (pickedLevel as ThinkingLevel);

			runtimeOverride = { model: modelSpec, thinkingLevel };
			ctx.ui.notify(
				`compaction-control: compaction model set to ${modelSpec}${thinkingLevel ? ` @ ${thinkingLevel}` : ""} (runtime override)`,
				"info",
			);
			validateCompactionConfig(ctx);
		},
	});

	// ───────────── /compaction-control-doctor (serviceability) ─────────────
	// Runs capability probes on demand and reports pi-compatibility status.
	// Use after a pi update to verify the extension still works.
	pi.registerCommand("compaction-control-doctor", {
		description:
			"Show the active model, window, contextCap, and pi compatibility",
		handler: async (_args, ctx) => {
			const loaded = readSettings(ctx);
			const discoveryLines = [
				`global ${join(getAgentDir(), "settings.json")}`,
				`project ${join(ctx.cwd, CONFIG_DIR_NAME, "settings.json")}`,
				...doctorModelLines(ctx, loaded),
				...loaded.errors,
			];
			let report: CapabilityReport | null = null;
			try {
				report = await probeCapabilities(ctx);
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				ctx.ui.notify(
					`compaction-control doctor:\n${discoveryLines.join("\n")}\nprobes: crashed (${msg})`,
					"error",
				);
				return;
			}
			if (!report) return;
			const ok = reportCapabilities(report, ctx.ui, ctx.hasUI, "");
			const lines = [
				`pi version: ${report.piVersion}`,
				...discoveryLines,
				`compact() exported: ${report.compactExported ? "✓" : "✗"}`,
				`ctx.model mutable (cap trigger): ${report.activeModelMutable ? "✓" : "✗"}`,
				`registry models mutable (sweep): ${report.registryModelsMutable ? "✓" : "✗"}`,
				`registry streamSimple(): ${report.registryStreamAvailable ? "✓" : "✗"}`,
				`preparation shape: ${report.preparationShapeOk ? "✓" : "? (heuristic)"}`,
				ok
					? "overall: ✓ all critical probes passed"
					: "overall: ⚠ see failures above",
			];
			ctx.ui.notify(
				`compaction-control doctor:\n${lines.join("\n")}`,
				ok && loaded.errors.length === 0 ? "info" : "warning",
			);
		},
	});
}
