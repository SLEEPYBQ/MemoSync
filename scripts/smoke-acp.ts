// Opt-in ACP v1 initialization smoke check for a trusted agent executable.
//
// Usage (POSIX):
//   bun scripts/smoke-acp.ts "$(command -v devin)"
//   bun scripts/smoke-acp.ts "$(command -v omp)"
//   bun scripts/smoke-acp.ts "$(command -v agy)"
// Usage (Windows): pass an absolute path, e.g.
//   bun scripts/smoke-acp.ts "C:\\Users\\you\\AppData\\Local\\Programs\\omp\\omp.exe"
//
// Spawns `<executable> acp` in a dedicated temporary HOME/XDG scratch directory,
// performs the ACP v1 `initialize` handshake, prints the normalized capability
// booleans, and tears the process down. This proves the binary speaks ACP v1
// over stdio and advertises an `initialize` result; it does NOT prove session
// creation, prompts, auth, memory or any product behavior work.
import { spawn } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { isAbsolute, join } from "node:path"
import { AcpConnection, terminateAcpProcess } from "../src/server/acp-client"
import { executableLauncher } from "../src/server/model-access/launcher"

export async function probeAcp(executable: string) {
  if (!isAbsolute(executable)) throw new Error("Expected an absolute executable path")
  const root = await mkdtemp(join(tmpdir(), "memosync-acp-"))
  try {
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? process.env.Path, SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR,
      HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, TMPDIR: root, TEMP: root, TMP: root,
      XDG_CONFIG_HOME: join(root, "config"), XDG_CACHE_HOME: join(root, "cache"), XDG_DATA_HOME: join(root, "data"),
      XDG_STATE_HOME: join(root, "state"), PI_CODING_AGENT_DIR: join(root, "agent"), DO_NOT_TRACK: "1", NO_COLOR: "1",
    }
    const launcher = await executableLauncher(executable, env)
    const child = spawn(launcher.command, [...launcher.args, "acp"], {
      cwd: root, env, stdio: ["pipe", "pipe", "ignore"], detached: process.platform !== "win32", windowsHide: true, shell: false,
    })
    const connection = new AcpConnection(child)
    try {
      const { protocolVersion, capabilities } = await connection.initialize()
      return { protocolVersion, capabilities }
    } finally {
      await terminateAcpProcess(connection)
    }
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 3 }) }
}

if (import.meta.main) {
  if (process.argv.length !== 3 || !isAbsolute(process.argv[2] ?? "")) {
    console.error("Usage: bun scripts/smoke-acp.ts <absolute path to a trusted ACP executable>")
    process.exitCode = 2
  } else {
    try { console.log(JSON.stringify(await probeAcp(process.argv[2]!), null, 2)) }
    catch { console.error("ACP v1 initialization failed. Check the executable path and ACP support."); process.exitCode = 1 }
  }
}
