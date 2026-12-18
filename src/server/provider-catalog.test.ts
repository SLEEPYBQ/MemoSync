import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ModelAccessService, setModelAccessService } from "./model-access/service"
import { resolveClaudeApiModelId } from "../shared/types"
import {
  SERVER_PROVIDERS,
  applyClaudeSdkModels,
  codexServiceTierFromModelOptions,
  deployedProviders,
  normalizeClaudeModelOptions,
  normalizeCodexModelOptions,
  normalizeServerModel,
  resetServerProvidersForTests
} from "./provider-catalog"

describe("provider catalog normalization", () => {
  afterEach(() => {
    resetServerProvidersForTests()
  })

  test("maps legacy Claude effort into shared DeepSeek model options", () => {
    expect(normalizeClaudeModelOptions("opus", { claude: { ultracode: true } }).ultracode).toBe(true)
    expect(normalizeClaudeModelOptions("opus", undefined, "ultracode").ultracode).toBe(true)
    expect(normalizeClaudeModelOptions("opus")).not.toHaveProperty("ultracode")
    expect(normalizeClaudeModelOptions("deepseek-v4-pro", undefined, "max")).toEqual({
      reasoningEffort: "max",
      contextWindow: "1m",
    })
  })

  test("normalizes DeepSeek context window to the supported 1M option", () => {
    // A stored legacy "200k" (from before the catalog carried real windows)
    // coerces to the model's actual 1M window.
    expect(normalizeClaudeModelOptions("deepseek-v4-pro", {
      claude: {
        reasoningEffort: "max",
        contextWindow: "200k",
      },
    })).toEqual({
      reasoningEffort: "max",
      contextWindow: "1m",
    })

    // Preserve requested efforts here; the launch boundary constrains them to
    // the current model's capabilities, including dynamic CLI metadata.
    expect(normalizeClaudeModelOptions("deepseek-v4-flash", {
      claude: {
        reasoningEffort: "medium" as never,
        contextWindow: "1m",
      },
    })).toMatchObject({
      reasoningEffort: "medium",
    })
  })

  test("normalizes Codex model options and fast mode defaults", () => {
    expect(normalizeCodexModelOptions(undefined)).toEqual({
      reasoningEffort: "high",
      fastMode: false,
    })

    const normalized = normalizeCodexModelOptions({
      codex: {
        reasoningEffort: "xhigh",
        fastMode: true,
      },
    })

    expect(normalized).toEqual({
      reasoningEffort: "xhigh",
      fastMode: true,
    })
    expect(codexServiceTierFromModelOptions(normalized)).toBe("fast")
  })

  test("normalizes server model ids through the shared alias catalog", () => {
    // Pure catalog test: no runtime is started, and deployment env is covered below.
    const isolation = process.env.MEMOSYNC_ISOLATE_CLI
    const profile = process.env.MEMOSYNC_CLI_PROFILE_DIR
    delete process.env.MEMOSYNC_ISOLATE_CLI
    delete process.env.MEMOSYNC_CLI_PROFILE_DIR
    try {
      expect(normalizeServerModel("codex")).toBe("gpt-5.5")
      expect(normalizeServerModel("claude", "fable")).toBe("deepseek-v4-flash")
      expect(normalizeServerModel("claude", "opus")).toBe("opus")
      expect(normalizeServerModel("codex", "gpt-5-codex")).toBe("gpt-5.3-codex")
    } finally {
      if (isolation === undefined) delete process.env.MEMOSYNC_ISOLATE_CLI
      else process.env.MEMOSYNC_ISOLATE_CLI = isolation
      if (profile === undefined) delete process.env.MEMOSYNC_CLI_PROFILE_DIR
      else process.env.MEMOSYNC_CLI_PROFILE_DIR = profile
    }
  })

  test("keeps DeepSeek API model ids unchanged regardless of context window", () => {
    expect(resolveClaudeApiModelId("deepseek-v4-pro", "1m")).toBe("deepseek-v4-pro")
    expect(resolveClaudeApiModelId("deepseek-v4-flash", "1m")).toBe("deepseek-v4-flash")
  })

  test("does not replace the DeepSeek catalog with Claude SDK labels", () => {
    expect(applyClaudeSdkModels([
      { value: "claude-fable-5[1m]", displayName: "Fable from SDK", supportsEffort: true },
      { value: "claude-opus-4-7", displayName: "Opus 4.7", supportsEffort: true },
      { value: "claude-opus-4-8", displayName: "Opus from SDK", supportsEffort: true },
    ])).toBe(false)

    const claude = SERVER_PROVIDERS.find((provider) => provider.id === "claude")
    expect(claude?.label).toBe("DeepSeek")
    expect(claude?.models.map((model) => model.id)).toEqual(["deepseek-v4-flash", "deepseek-v4-flash-vision-exp", "deepseek-v4-pro", "glm-5.3-flash", "sonnet", "opus"])
  })

  test("normal deployments expose all engines, while isolated GLM exposes its configured Codex model", () => {
    expect(deployedProviders({}).map((provider) => provider.id)).toEqual(["claude", "codex", "pi", "opencode", "antigravity", "devin", "omp"])
    const codex = deployedProviders({ MEMOSYNC_ISOLATE_CLI: "1", GLM_API_KEY: "test", MEMOSYNC_CODEX_MODEL: "glm-5.3" }).find((provider) => provider.id === "codex")
    expect(codex?.defaultModel).toBe("glm-5.3")
    expect(codex?.models.map((model) => model.id)).toEqual(["glm-5.3"])
  })
})

describe("account model fallback", () => {
  test("a remembered connection model never launches on the signed-in account", async () => {
    const home = mkdtempSync(join(tmpdir(), "memosync-account-model-"))
    const service = await new ModelAccessService({
      dataDir: join(home, "data"), env: { HOME: home, DEEPSEEK_API_KEY: "synthetic" }, readLegacyPi: async () => null,
      resolveExecutable: async () => ({ state: "missing" }),
    }).initialize()
    await service.setEngine("claude", { access: { mode: "account" } })
    setModelAccessService(service)
    try {
      const catalog = deployedProviders().find(provider => provider.id === "claude")!
      expect(catalog.models.some(model => model.id === "deepseek-v4-flash")).toBe(true)
      expect(normalizeServerModel("claude", "deepseek-v4-flash")).toBe(catalog.defaultModel)
      expect(normalizeServerModel("claude", "opus")).toBe("opus")
    } finally {
      setModelAccessService(undefined)
      rmSync(home, { recursive: true, force: true })
    }
  })

  test("Antigravity falls back to the live account default when a remembered model is no longer listed", async () => {
    const home = mkdtempSync(join(tmpdir(), "memosync-agy-model-"))
    const fakeAgy = join(home, "agy.js")
    writeFileSync(fakeAgy, `console.log("gemini-4-neon-high\\tGemini 4 Neon (High)\\nclaude-sonnet-5-5-medium\\tClaude Sonnet 5.5 (Medium)")\n`)
    chmodSync(fakeAgy, 0o755)
    const service = await new ModelAccessService({
      dataDir: join(home, "data"), env: { HOME: home }, readLegacyPi: async () => null,
      resolveExecutable: async engine => engine === "antigravity"
        ? { state: "ready", path: fakeAgy, version: "1.5.28", source: "path" }
        : { state: "missing" },
    }).initialize()
    setModelAccessService(service)
    try {
      expect(normalizeServerModel("antigravity", "gemini-3.8-flash-medium")).toBe("gemini-4-neon-high")
      expect(normalizeServerModel("antigravity", "claude-sonnet-5-5-medium")).toBe("claude-sonnet-5-5-medium")
      expect(normalizeServerModel("antigravity", "")).toBe("gemini-4-neon-high")
    } finally {
      setModelAccessService(undefined)
      rmSync(home, { recursive: true, force: true })
    }
  })
})
