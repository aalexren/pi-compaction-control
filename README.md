# pi-compaction-control

[![npm version](https://img.shields.io/npm/v/pi-compaction-control?logo=npm)](https://www.npmjs.com/package/pi-compaction-control)
[![npm downloads](https://img.shields.io/npm/dm/pi-compaction-control)](https://www.npmjs.com/package/pi-compaction-control)
[![GitHub Actions](https://github.com/aalexren/pi-compaction-control/actions/workflows/publish.yml/badge.svg)](https://github.com/aalexren/pi-compaction-control/actions/workflows/publish.yml)
[![GitHub release](https://img.shields.io/github/v/release/aalexren/pi-compaction-control?logo=github)](https://github.com/aalexren/pi-compaction-control/releases)
[![GitHub code size](https://img.shields.io/github/languages/code-size/aalexren/pi-compaction-control?logo=github)](https://github.com/aalexren/pi-compaction-control)
[![GitHub top language](https://img.shields.io/github/languages/top/aalexren/pi-compaction-control?logo=typescript)](https://github.com/aalexren/pi-compaction-control)

A single [Pi Coding Agent](https://github.com/earendil-works/pi) extension that gives you full control over conversation compaction: a **granular per-model hard cap** on context windows, and a **configurable compaction model**. Both read from Pi's own `settings.json`, so everything lives in one place — no extra config files, no separate package install.

**Zero token overhead.** The extension never makes LLM calls of its own: `contextCap` is a pure in-memory mutation of `model.contextWindow`, and `compactionModel` only re-routes the summariser that Pi runs anyway. No extra prompts, no extra requests, no hidden API calls.

What you get:

- Caps oversized context windows so auto-compaction fires earlier — at `cap − reserveTokens` instead of the model's native (often huge) window.
- Optionally picks a cheaper/faster model to run the compaction summary.
- Context caps are opt-in: set `contextCap` explicitly for the models you want to limit.

---

## 🤔 Why

Bigger context windows are not better. Even 2026 frontier models degrade sharply past ~200K tokens: RULER and MRCR v2 benchmarks show them losing **30–60 percentage points** of multi-fact retrieval accuracy between 32K and 500K, on models that *advertise* a 1M-token window.

Pi's built-in compaction settings (`compaction.reserveTokens`, `compaction.keepRecentTokens`) control *how much* to keep and *how much room to leave*, but they can't cap the model's context window itself. On long-context models (1M-token Claude, 500K Grok, etc.) compaction only fires at `contextWindow - reserveTokens`, which is rarely what you want for day-to-day work.

This extension adds the missing piece: a client-side cap on `model.contextWindow`. It also lets you pick which model runs the compaction summariser, all configurable per-model.

| What it does | Without extension | With extension | Config |
| --- | --- | --- | --- |
| Reserve tokens for the reply | ✅ | ✅ | `compaction.reserveTokens` |
| Keep recent tokens verbatim | ✅ | ✅ | `compaction.keepRecentTokens` |
| Cap the context window | ⚠️ | ✅ | `contextCap` |
| Pick the summariser model | ❌ | ✅ | `compactionModel` |

> **Note:** `reserveTokens` and `keepRecentTokens` cannot be overridden by an extension: Pi's `prepareCompaction()` runs *before* the `session_before_compact` event and bakes them into the preparation. They must stay in `settings.json`.

---

## ⬇️ Install

### Option A — via your agent (recommended)

Paste this into your Pi agent — it runs the install for you:

```
install npm:pi-compaction-control
```

### Option B — from npm (manual)

```bash
pi install npm:pi-compaction-control
```

### Option C — global (manual)

Copy the package directory into Pi's global extensions directory. That directory follows `PI_CODING_AGENT_DIR` when set (Pi expands a leading `~`; the shell does not, so use an absolute path in the variable for this copy):

```bash
cp -r pi-compaction-control "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/extensions/"
```

Pi auto-discovers `<agent-dir>/extensions/*/index.ts`. No `pi install` needed.

### Option D — from this repo as a pi package

```bash
pi install git:github.com/aalexren/pi-compaction-control
```

### Option E — project-local

```bash
cp -r pi-compaction-control .pi/extensions/
```

Project-local extensions load after project trust is granted.

After installing, **restart Pi** (or run `/reload`).

---

## ⚙️ Configure

All config lives in Pi's own settings files. Global is `<agent-dir>/settings.json`, where `<agent-dir>` is `$PI_CODING_AGENT_DIR` if set (including `~/...`) and `~/.pi/agent` otherwise. Project is `<project>/.pi/settings.json`; Pi deep-merges built-in settings, while extension settings such as `contextCap` and `compactionModel` override globally configured values per top-level key. `PI_CODING_AGENT_DIR` does not move the project file.

### 1. Built-in compaction (Pi core)

```json
{
  "compaction": {
    "enabled": true,
    "reserveTokens": 32768,
    "keepRecentTokens": 30000
  }
}
```

### 2. `contextCap` — granular per-model hard cap

Caps every matching model's effective `contextWindow` so auto-compaction fires at `cap - reserveTokens` instead of the model's native window.

**No implicit defaults** — if `cap`, `matchPatterns`, and `models` are all unset, the extension does nothing. You must explicitly configure at least one to cap anything. Only `notify` defaults to `true` (cosmetic).

```jsonc
{
  "contextCap": {
    "cap": 256000,                       // optional: target contextWindow for pattern-matched models (no default)
    "matchPatterns": ["*"],              // optional: id-substring matchers (case-insensitive); ["*"] = all (no default)
    "models": {                          // optional: per-model-id granular overrides (wins over patterns)
      "gpt-6-astra": 200000,
      "grok-4-6": 180000
    },
    "notify": true                       // model-switch toast only; startup stays quiet (default: true)
  }
}
```

| Field | Default | Description |
| --- | --- | --- |
| `cap` | *(unset)* | Target `contextWindow` for pattern-matched models. Unset = no pattern-based cap |
| `matchPatterns` | `[]` | id-substring matchers; `"*"` matches all. Empty = no pattern matching |
| `models` | `{}` | Per-model-id granular caps. Always wins over pattern matching |
| `notify` | `true` | On model switch, show the chosen model, its window, and `contextCap`. Startup stays quiet |

**How matching works** (per model):

1. If `models[model.id]` is set → cap to that value (always wins).
2. Else if `cap` is set AND `model.id` matches any `matchPatterns` → cap to `cap`.
3. Else → leave unchanged.

Models already at or below their target are skipped (idempotent). If the configured cap exceeds the model's native window, the effective cap is clamped down to native — see [Cap clamped to native window](#cap-clamped-to-native-window) below.

Pi may refresh its model catalog after startup, so model listings can briefly show native windows. Caps are reapplied before a run and when switching models.

**Examples**

Cap everything at 256k:

```json
{ "contextCap": { "cap": 256000, "matchPatterns": ["*"] } }
```

Only cap Anthropic models, leave others alone:

```json
{
  "contextCap": {
    "cap": 200000,
    "matchPatterns": ["anthropic", "claude"]
  }
}
```

Cap one specific model, leave everything else:

```json
{
  "contextCap": {
    "models": { "gpt-6-astra": 200000 }
  }
}
```

### 3. `compactionModel` — which model runs the summariser

Follows Pi's `{ model, thinkingLevel }` convention.

```jsonc
{
  "compactionModel": {
    "model": "current",                  // "current"/"default"/unset → active conversation model
    "thinkingLevel": "low"               // optional: minimal|low|medium|high|xhigh|max
  }
}
```

| Value | Behavior |
| --- | --- |
| `"current"`, `"default"`, `"active"`, `""`, or unset | Pi's default — compact with the active conversation model. Extension only logs visibility. |
| `"provider/modelId"` | Resolve that model and run Pi's **native `compact()`** with it. Pi's own prompts, cut-point logic, file-operation tracking, and iterative summary updates are all preserved. |

When a specific model is configured, the extension:

1. Resolves it via `modelRegistry.find(provider, modelId)`.
2. Calls Pi's exported `compact()` with Pi's `modelRegistry.streamSimple()` provider-aware stream and optional `thinkingLevel`.
3. Returns the `CompactionResult` from `session_before_compact`.

On any failure (model not found, auth error, `compact()` throws), control falls back to Pi's default (active model) — compaction never breaks.

**Example — use a cheaper/faster model for summaries:**

```json
{
  "compactionModel": {
    "model": "google/gemini-2.5-flash",
    "thinkingLevel": "low"
  }
}
```

---

## 📦 Built-in context settings (out of the box)

Pi already ships context/compaction controls in `settings.json` — you may not need this extension at all if these are enough. They work with zero install:

```jsonc
{
  "compaction": {
    "enabled": true,            // default: true — enable auto-compaction
    "reserveTokens": 32768,    // default: 16384 — tokens reserved for the LLM response
    "keepRecentTokens": 30000  // default: 20000 — recent tokens kept (not summarized)
  }
}
```

| Built-in key | Default | What it does |
| --- | --- | --- |
| `compaction.enabled` | `true` | Enable auto-compaction (disable with `false`; `/compact` still works manually) |
| `compaction.reserveTokens` | `16384` | Tokens to reserve for the LLM response — auto-compaction fires when `contextTokens > contextWindow - reserveTokens` |
| `compaction.keepRecentTokens` | `20000` | Recent tokens to keep verbatim (not summarized) |
| `compaction.modelOverrides["provider/modelId"]` | *(unset)* | Per-model `reserveTokens` and `keepRecentTokens` overrides |

Auto-compaction trigger (Pi core):

```text
contextTokens > contextWindow - reserveTokens
```

**What the built-in keys *cannot* do** (and why this extension exists):

- ❌ Cap the model's `contextWindow` itself — Pi uses the model's native window (e.g. 1,000,000 for long-context Claude), so compaction only fires near that native limit.
- ❌ Choose a different model for the compaction summariser — Pi always uses the active conversation model.

This extension adds exactly those two missing pieces. The built-in `compaction.*` keys continue to work alongside it (and are required — the extension can't override `reserveTokens`/`keepRecentTokens`).

---

## 🧮 How compaction now behaves

Pi 1.10 uses the context window, effective reserve, and `keepRecentTokens` to decide when compaction fires and what it keeps:

```text
trigger           = contextWindow − reserveTokens  ← when compaction fires
keepRecent        = keepRecentTokens                ← recent context kept verbatim
summary maxOutput = summariser model.maxTokens      ← output limit in Pi 1.10

after compaction: context ≈ summary + keepRecent
```

`reserveTokens` controls the trigger only; Pi 1.10 no longer uses it to cap summary output. The output limit comes from the selected summariser model's `maxTokens` (subject to provider limits). `compaction.modelOverrides["provider/modelId"]` can set `reserveTokens` and `keepRecentTokens` for an individual conversation model.

To avoid immediately triggering another compaction, the resulting summary plus the kept context should remain below the trigger:

```text
summary + keepRecentTokens < contextWindow − reserveTokens
```

As a conservative estimate, use the summariser model's `maxTokens` in place of `summary`; actual summaries are often shorter. If the estimate is too close, choose a summariser with a smaller output limit, reduce `keepRecentTokens`, or increase the context cap (up to the model's native window). Raising `reserveTokens` moves the trigger earlier but does not reduce the summary output limit.

### Choosing values

| Goal | Tune | Effect |
| --- | --- | --- |
| Fire sooner (compact more often) | Lower `cap` or raise `reserve` | Less working context between compactions |
| Keep more recent context | Raise `keepRecent` | More verbatim turns preserved |
| Later compaction (more working room) | Raise `cap` | More context before summarising |

### Cap clamped to native window

If a configured cap exceeds the **compaction model's** native context window, the effective cap is **silently clamped down** to that native window (the model cannot use room it does not have). The extension warns you when this happens so you know the effective cap is the native window, not your configured value:

```
compaction-control: provider/model compaction-model configured cap 256,000 > native 200,000 — effective cap clamped down to 200,000
```

This is informational — the clamp is the correct behavior (the model was already running at native). The warning just makes the effective cap visible so you can lower the configured cap to match, or accept that the model runs at native.

The warning fires **only for the compaction model** (the model that will actually summarise your context), not for every model in the registry. It fires on session start, on model switch, and when you set a compaction model via `/compaction-model` — once per model per session (no spam on `/reload`).

## 🔧 What it does (mechanism)

| Event | Action |
| --- | --- |
| `session_start` | Read config and cap matching models. No cap toast — use `/compaction-control-doctor` |
| `resources_discover` | Re-cap (covers `/reload` and late model loads) |
| `before_agent_start`, `agent_settled` | Reapply caps around runs after catalog refreshes |
| `model_select` | Cap the newly selected model + re-sweep the registry |
| `message_end` | Reapply the cap to the provider of each assistant response before Pi checks its compaction threshold |
| `session_before_compact` | If a specific `compactionModel.model` is set, run Pi's native `compact()` with it through the provider-aware model registry; otherwise defer to Pi's built-in behavior |

The cap works by adjusting `model.contextWindow` in Pi's in-memory models. Pi 1.10 can create fresh catalog objects when resolving a routed model, so the extension also wraps matching providers' model lookups while it is loaded; it restores them on shutdown or reload. The extension uses Pi's native `compact()` and registered model stream for configured summariser models; otherwise Pi's built-in compaction behavior remains in control.

---

## ✅ Verify it works

Run Pi in non-interactive print mode — if the extension loads cleanly, it exits 0:

```bash
pi --no-tools --print "reply with exactly: OK"
# → OK
```

Startup does not announce the cap. A healthy start is silent; a broken pi capability still warns. With `notify: true` (the default), switching models shows the chosen model, its window, and `contextCap`, even when startup already applied that cap.

Run `/compaction-control-doctor` to see the settings paths, the active model, both `window` and `contextCap`, and where each key was read from (`from global` or `from project`). That is the check for a custom `PI_CODING_AGENT_DIR`: the global path in the report must be `$PI_CODING_AGENT_DIR/settings.json`, not `~/.pi/agent/settings.json`.

Check the effective window at any time:

```bash
pi --list-models | grep -i context
```

---

## 🌐 Project-local overrides

Drop a `<project>/.pi/settings.json` with only the keys you want to override:

```json
{
  "contextCap": { "cap": 180000 }
}
```

Project settings override global extension keys per top-level key, so you can tighten the cap for a specific repo without touching the global file. Pi deep-merges its built-in settings, including per-model compaction overrides.

---

## 📋 Requirements

- Pi Coding Agent `^1.10.0` (uses `compact()`, `session_before_compact`, assistant response model metadata, and `modelRegistry.streamSimple()`)
- Node.js `>= 22.19.0` (required by Pi 1.10)

---

## Development

```bash
npm ci
npm run check
```

The regression tests start the installed Pi CLI with an isolated local model provider. They cover model caps, catalog refreshes, routed models, reloads, and manual and automatic compaction without external network access or API credentials.

---

## License

[GNU Affero General Public License v3.0 only (AGPL-3.0-only)](./LICENSE)

Earlier MIT grants for prior revisions remain unaffected; this change does not revoke them.
