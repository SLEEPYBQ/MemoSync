// Adapted from Magpie (https://github.com/yetone/magpie), MIT License, Copyright (c) 2026 yetone
// Also adapted from DispatchDock's launcher-paths.mjs, MIT License,
// Copyright (c) 2026 LBEILC. See THIRD_PARTY_NOTICES.md.
import { readdir, readFile } from "node:fs/promises"
import { dirname, isAbsolute, join, resolve } from "node:path"
import type { EngineId } from "../../shared/model-access"

export type ExecutableEnvironment = Readonly<Record<string, string | undefined>>

const DEFAULT_SYSTEM_DIRECTORIES: readonly string[] = [
  "/opt/homebrew/bin",
  "/usr/local/bin",
  "/home/linuxbrew/.linuxbrew/bin",
  ...(process.platform === "darwin" ? ["/Applications/Antigravity.app/Contents/Resources/app/bin"] : []),
  ...(process.platform === "linux" ? [
    "/usr/share/antigravity/bin",
    "/usr/share/antigravity/resources/app/bin",
    "/opt/antigravity/bin",
    "/opt/Antigravity/bin",
  ] : []),
]

/** Bounded, one-level scans only. Never execute package managers or shell rc files. */
export async function knownInstallDirectories(
  env: ExecutableEnvironment,
  systemDirectories: readonly string[] = DEFAULT_SYSTEM_DIRECTORIES,
  runtimePath: string = process.execPath,
): Promise<string[]> {
  const dirs: string[] = []
  const add = (dir: string | undefined) => { if (dir && isAbsolute(dir)) dirs.push(resolve(dir)) }
  const npmBin = (prefix: string) => process.platform === "win32" ? prefix : join(prefix, "bin")
  add(dirname(runtimePath))
  for (const key of ["NVM_BIN", "PNPM_HOME"]) add(env[key])
  for (const key of ["NPM_CONFIG_PREFIX", "npm_config_prefix"])
    if (env[key]) add(npmBin(env[key]))
  for (const key of ["VOLTA_HOME", "BUN_INSTALL"])
    if (env[key]) add(join(env[key], "bin"))
  if (process.platform === "win32") {
    for (const key of ["NVM_HOME", "NVM_SYMLINK"]) add(env[key])
    if (env.APPDATA) add(join(env.APPDATA, "npm"))
    if (env.LOCALAPPDATA) {
      add(join(env.LOCALAPPDATA, "Microsoft", "WinGet", "Links"))
      add(join(env.LOCALAPPDATA, "Programs", "nodejs"))
      add(join(env.LOCALAPPDATA, "Programs", "Antigravity", "bin"))
      add(join(env.LOCALAPPDATA, "Programs", "Antigravity", "resources", "app", "bin"))
      add(join(env.LOCALAPPDATA, "Antigravity", "bin"))
    }
    for (const progRoot of [env.ProgramFiles, env["ProgramFiles(x86)"]]) {
      if (!progRoot) continue
      if (progRoot === env.ProgramFiles) add(join(progRoot, "nodejs"))
      add(join(progRoot, "Antigravity", "bin"))
      add(join(progRoot, "Antigravity", "resources", "app", "bin"))
    }
  }
  if (env.FNM_MULTISHELL_PATH) add(join(env.FNM_MULTISHELL_PATH, "bin"))
  const roots: [string, string][] = []
  const root = (base: string | undefined, suffix: string, bin: string) => {
    if (base && isAbsolute(base)) roots.push([join(base, suffix), bin])
  }
  root(env.NVM_DIR, "versions/node", "bin")
  root(env.XDG_CONFIG_HOME, "nvm/versions/node", "bin")
  root(env.FNM_DIR, "node-versions", process.platform === "win32" ? "installation" : "installation/bin")
  root(env.ASDF_DATA_DIR, "installs/nodejs", "bin")
  root(env.MISE_DATA_DIR, "installs/node", "bin")
  const home = env.HOME || env.USERPROFILE
  if (home && isAbsolute(home)) {
    for (const suffix of [
      ".opencode/bin", ".antigravity/bin", ".gemini/antigravity-cli/bin",
      ".local/bin", ".claude/local", ".npm-global/bin", ".npm/bin", ".bun/bin", ".volta/bin",
      ".asdf/shims", ".local/share/mise/shims", ".cargo/bin", ".deno/bin", "Library/pnpm",
      ".local/share/pnpm", ".yarn/bin", ".n/bin",
    ]) add(join(home, suffix))
    if (process.platform === "darwin") add(join(home, "Applications", "Antigravity.app", "Contents", "Resources", "app", "bin"))
    if (process.platform === "win32") add(join(home, "scoop", "shims"))
    // npmrc is installation metadata only; no agent configuration or credentials are read.
    try {
      const text = await readFile(join(home, ".npmrc"), "utf8")
      for (const line of text.split(/\r?\n/)) {
        const match = /^\s*prefix\s*=\s*(.*?)\s*$/.exec(line)
        if (!match) continue
        let prefix = match[1]!.replace(/^["']|["']$/g, "")
        prefix = prefix.replace(/\$\{([^}]+)\}/g, (_, key: string) => env[key] ?? "")
        if (prefix.startsWith("~/")) prefix = join(home, prefix.slice(2))
        if (isAbsolute(prefix)) add(npmBin(prefix))
        break
      }
    } catch { /* no npm prefix */ }
    root(home, ".nvm/versions/node", "bin")
    root(home, ".config/nvm/versions/node", "bin")
    root(home, "Library/Application Support/fnm/node-versions", "installation/bin")
    root(home, ".local/share/fnm/node-versions", "installation/bin")
    root(home, ".asdf/installs/nodejs", "bin")
    root(home, ".local/share/mise/installs/node", "bin")
  }
  const seen = new Set<string>()
  for (const [base, bin] of roots) {
    if (seen.has(base)) continue
    seen.add(base)
    try {
      const versions = await readdir(base, { withFileTypes: true })
      versions.filter(v => (v.isDirectory() || v.isSymbolicLink()) && /^v?\d+(?:\.\d+){1,2}$/.test(v.name))
        .sort((a, b) => b.name.localeCompare(a.name, "en", { numeric: true }))
        .slice(0, 32).forEach(v => add(join(base, v.name, bin)))
    } catch { /* manager not installed */ }
  }
  for (const dir of systemDirectories) add(dir)
  return [...new Set(dirs)]
}

/** App-private binaries are a last resort, and only for their own engine. */
export async function knownEngineDirectories(
  env: ExecutableEnvironment,
  engine: EngineId,
  roots: { systemDirectories?: readonly string[]; runtimePath?: string; macApplications?: string } = {},
): Promise<string[]> {
  const dirs = await knownInstallDirectories(env, roots.systemDirectories, roots.runtimePath)
  const applications = roots.macApplications ?? (process.platform === "darwin" ? "/Applications" : undefined)
  if (engine !== "codex" || !applications) return dirs

  const home = env.HOME || env.USERPROFILE
  const locations = [applications]
  if (home && isAbsolute(home)) locations.push(join(home, "Applications"))
  for (const location of locations) {
    dirs.push(join(location, "Codex.app/Contents/Resources"))
    dirs.push(join(location, "ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS"))
  }
  return dirs
}
