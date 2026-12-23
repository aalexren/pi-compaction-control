# pi-compaction-control

[![npm version](https://img.shields.io/npm/v/pi-compaction-control?logo=npm)](https://www.npmjs.com/package/pi-compaction-control)
[![npm downloads](https://img.shields.io/npm/dm/pi-compaction-control)](https://www.npmjs.com/package/pi-compaction-control)
[![GitHub Actions](https://github.com/aalexren/pi-compaction-control/actions/workflows/publish.yml/badge.svg)](https://github.com/aalexren/pi-compaction-control/actions/workflows/publish.yml)
[![GitHub release](https://img.shields.io/github/v/release/aalexren/pi-compaction-control?logo=github)](https://github.com/aalexren/pi-compaction-control/releases)
[![GitHub code size](https://img.shields.io/github/languages/code-size/aalexren/pi-compaction-control?logo=github)](https://github.com/aalexren/pi-compaction-control)
[![GitHub top language](https://img.shields.io/github/languages/top/aalexren/pi-compaction-control?logo=typescript)](https://github.com/aalexren/pi-compaction-control)

A [Pi](https://github.com/earendil-works/pi) extension that limits the context window Pi uses and can select a different model for compaction summaries.

The cap changes Pi's in-memory model metadata. It does not change the provider's limit or guarantee a maximum request size. With auto-compaction enabled, Pi checks whether context usage exceeds `contextWindow - reserveTokens`.

## Install

```sh
pi install npm:pi-compaction-control
```

Restart Pi or run `/reload`. Pi Coding Agent `^1.10.0` and Node.js `>=22.19.0` are required.

## Configuration

The extension reads `<agent-dir>/settings.json` and, when Pi trusts the project, `<project>/.pi/settings.json`. The agent directory is `~/.pi/agent` by default; `PI_CODING_AGENT_DIR` changes it.

```json
{
  "contextCap": {
    "cap": 256000,
    "matchPatterns": ["*"],
    "models": {
      "gpt-6-astra": 200000
    },
    "notify": true
  },
  "compactionModel": {
    "model": "google/gemini-2.5-flash",
    "thinkingLevel": "low"
  }
}
```

### Context cap

`models` maps exact, case-sensitive model IDs to caps and takes precedence over `cap`. Otherwise, `cap` applies when an entry in `matchPatterns` is a case-insensitive substring of the model ID. The special pattern `"*"` matches all IDs. Neither form checks the provider, so the same ID receives the same cap across providers.

There is no default cap. Set both `cap` and `matchPatterns`, or add entries to `models`. A model already at or below its configured cap is left unchanged. `notify` controls model-switch notices and defaults to `true`.

A project setting replaces the entire global `contextCap` object rather than merging its fields. For example, to cap all models at 180,000 in a project, include both `cap` and `matchPatterns` in the project file:

```json
{
  "contextCap": { "cap": 180000, "matchPatterns": ["*"] }
}
```

Copy any global `models` entries you also want to keep. The same top-level replacement rule applies to `compactionModel`.

### Compaction model

Set `model` to `provider/modelId` to use that model for manual and automatic compaction. The provider must be configured in Pi. `current`, `default`, `active`, an empty string, or an omitted model selects the conversation model. If `thinkingLevel` is also omitted, Pi handles compaction normally; otherwise the extension invokes Pi's compaction with the selected level.

If the configured model cannot be resolved or its compaction fails, the extension falls back to Pi's default. It may first retry with minimal thinking after an output-limit failure. These attempts can incur additional requests and charges, and the fallback can fail too.

Use `/compaction-model` to select a model interactively, `/compaction-model provider/modelId` to set one for the session, `/compaction-model status` to inspect it, or `/compaction-model reset` to return to the file setting. Setting a model directly retains the current compaction thinking level.

## Pi's built-in settings

Pi 1.11 can override the context window of an individual provider's model in `models.json`. It also supports per-model `compaction.reserveTokens` and `compaction.keepRecentTokens` through `compaction.modelOverrides`. Those settings may be sufficient if you do not need pattern-based caps or a separate compaction model. See Pi's [model configuration](https://github.com/earendil-works/pi/blob/v1.11.0/packages/coding-agent/docs/models-configuration.md#model-overrides) and [compaction settings](https://github.com/earendil-works/pi/blob/v1.11.0/packages/coding-agent/docs/compaction.md#per-model-overrides).

## Verification

Run `/compaction-control-doctor` in Pi to inspect the active model, effective window, settings paths and compatibility probes. The command does not make a compaction request.

## Development

```sh
npm ci
npm run check
```

The integration tests run Pi against a local test provider; they do not require API credentials.

## License

[GNU Affero General Public License v3.0 only (AGPL-3.0-only)](./LICENSE). Earlier MIT grants for prior revisions remain unaffected.
