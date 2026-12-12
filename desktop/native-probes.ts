import { execSync } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { readSdkInstallation } from "../src/server/model-access/sdk-installation"

const directory = await mkdtemp(path.join(tmpdir(), "memosync-native-probes-"))
try {
  const claude = readSdkInstallation().bundledPaths[0]
  if (!claude) throw new Error("The native Claude probe requires the SDK's optional platform binary")
  const opencodeVersion = "1.19.5"
  await writeFile(path.join(directory, "package.json"), JSON.stringify({ private: true, dependencies: { "opencode-ai": opencodeVersion }, trustedDependencies: ["opencode-ai"] }))
  const install = Bun.spawnSync([process.execPath, "install", "--cwd", directory], { stdout: "inherit", stderr: "inherit" })
  if (!install.success) throw new Error("Could not install isolated OpenCode probe")
  // A local plugin makes OpenCode wait for its plugin API install before the
  // first event. Keep registry traffic outside the native startup timeout.
  const configHome = path.join(directory, "config")
  const pluginDir = path.join(configHome, "opencode")
  await mkdir(pluginDir, { recursive: true })
  await writeFile(path.join(pluginDir, "package.json"), JSON.stringify({
    private: true, dependencies: { "@opencode-ai/plugin": opencodeVersion },
  }))
  execSync("npm install --ignore-scripts --no-fund --no-audit --package-lock=true", { cwd: pluginDir, stdio: "inherit" })
  const packageDir = path.join(directory, "node_modules", "opencode-ai")
  const metadata = JSON.parse(await readFile(path.join(packageDir, "package.json"), "utf8"))
  const opencode = path.resolve(packageDir, typeof metadata.bin === "string" ? metadata.bin : metadata.bin.opencode)
  const result = Bun.spawnSync([process.execPath, "test", "src/server/host-actions.native.test.ts"], {
    env: { ...process.env, MEMOSYNC_CLAUDE_TEST_BIN: claude, MEMOSYNC_OPENCODE_TEST_BIN: opencode, MEMOSYNC_OPENCODE_TEST_CONFIG_HOME: configHome },
    stdout: "inherit", stderr: "inherit",
  })
  if (!result.success) throw new Error("Native host-action probes failed")
} finally { await rm(directory, { recursive: true, force: true }) }
