import { describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { query, Query, SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import type { StartPiTurnArgs } from '../pi-agent'
import { createMemoryBranch, isReadOnlyBranchCommand } from './branch-runtime'
import { ANTIGRAVITY_BRANCH_SETTINGS, antigravityBranchDenyHookCommand } from './antigravity-branch'
import { codexBranchGuardCommand } from './codex-branch-command'
import { spawnSync, type ChildProcess, type spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'

function projectFixture(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix))
  const project = join(root, 'project')
  mkdirSync(project)
  return { root, project }
}

function fixture(prefix = "branch project 'quote-") {
  const { root, project } = projectFixture(prefix)
  mkdirSync(join(project, 'nested'))
  writeFileSync(join(project, 'inside.txt'), 'inside')
  writeFileSync(join(root, 'outside.txt'), 'OUTSIDE_READ_MUST_BE_DENIED')
  symlinkSync(root, join(project, 'escape'))
  symlinkSync(join(project, 'inside.txt'), join(project, 'safe-link'))
  return { root, project, paths: [join(root, 'outside.txt'), '../outside.txt', 'escape/outside.txt', 'escape/../outside.txt'] }
}

describe('memory branch project read boundary', () => {
  test.skipIf(process.platform !== 'win32')('Windows native hook handles encoded paths and stdin under CMD and PowerShell', () => {
    const f = fixture("branch 中文 & % 'quote-")
    const system = join(process.env.SystemRoot || 'C:\\Windows', 'System32')
    try {
      for (const [shell, args] of [
        [join(system, 'cmd.exe'), ['/d', '/c']],
        [join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command']],
      ] as const) for (const [command, denyAll, denied] of [['cat inside.txt', false, false], ['cat ../outside.txt', false, true], ['pwd', true, true]] as const) {
        const result = spawnSync(shell, [...args, codexBranchGuardCommand(f.project, denyAll)], {
          input: JSON.stringify({ tool_name: 'exec_command', tool_input: { cmd: command }, cwd: f.project }),
          encoding: 'utf8', timeout: 10_000, windowsHide: true,
        })
        expect({ status: result.status, stderr: result.stderr }).toMatchObject({ status: 0 })
        const output = JSON.parse(result.stdout)
        expect(output.hookSpecificOutput?.permissionDecision).toBe(denied ? 'deny' : undefined)
      }
    } finally { rmSync(f.root, { recursive: true, force: true }) }
  }, 30_000)

  test('Claude native PreToolUse scopes Read, Glob, Grep and Bash to the project', async () => {
    const f = fixture()
    let call!: Parameters<typeof query>[0]
    const claudeQuery: typeof query = input => {
      call = input
      return Object.assign((async function* () {
        yield { type: 'result', subtype: 'success', is_error: false, session_id: 'child', result: '{}' } as SDKMessage
      })(), { close() {} }) as Query
    }
    const branch = createMemoryBranch({ provider: 'claude', model: 'fake', localPath: f.project, parentSessionToken: 'parent',
      runtime: { engine: 'claude', model: 'fake', args: [], env: {}, isolated: true, executable: { state: 'ready', path: '/fake/claude' } } }, { claudeQuery })
    try {
      await branch.ask('Inspect', { budget: { maxToolCalls: 100 } })
      const hook = call.options!.hooks!.PreToolUse![0]!.hooks[0]!
      let index = 0
      const check = async (name: string, input: Record<string, unknown>) => (await hook({ hook_event_name: 'PreToolUse', tool_name: name, tool_input: input, tool_use_id: `tool-${++index}` } as any, `tool-${index}`, { signal: new AbortController().signal }) as any).hookSpecificOutput
      for (const path of f.paths) {
        for (const name of ['Read', 'Glob', 'Grep']) {
          const result = await check(name, { [name === 'Read' ? 'file_path' : 'path']: path })
          expect(result.permissionDecision).toBe('deny')
          expect(result.permissionDecisionReason).toContain('project')
        }
        expect((await check('Bash', { command: `cat '${path}'` })).permissionDecision).toBe('deny')
      }
      for (const path of ['inside.txt', 'nested/../inside.txt', 'safe-link', join(f.project, 'inside.txt')]) {
        expect((await check('Read', { file_path: path })).permissionDecision).toBe('allow')
      }
      for (const name of ['Glob', 'Grep']) expect((await check(name, { pattern: 'inside' })).permissionDecision).toBe('allow')
    } finally { branch.dispose(); rmSync(f.root, { recursive: true, force: true }) }
  })

  test('Antigravity PreToolUse deny hook emits valid deny JSON on native shell', () => {
    const command = antigravityBranchDenyHookCommand()
    if (process.platform === 'win32') {
      const system = join(process.env.SystemRoot || 'C:\\Windows', 'System32')
      for (const [shell, args] of [
        [join(system, 'cmd.exe'), ['/d', '/c']],
        [join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command']],
      ] as const) {
        const result = spawnSync(shell, [...args, command], { encoding: 'utf8', timeout: 10_000, windowsHide: true })
        expect({ status: result.status, stderr: result.stderr }).toMatchObject({ status: 0 })
        expect(JSON.parse(result.stdout.trim())).toMatchObject({ decision: 'deny' })
      }
    } else {
      const result = spawnSync('/bin/sh', ['-c', command], { encoding: 'utf8', timeout: 10_000 })
      expect({ status: result.status, stderr: result.stderr }).toMatchObject({ status: 0 })
      expect(JSON.parse(result.stdout.trim())).toMatchObject({ decision: 'deny' })
    }
    expect(antigravityBranchDenyHookCommand('win32')).toMatch(/^powershell\.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand [A-Za-z0-9+/=]+$/)
  })

  test('Antigravity memory branch enforces strict headless isolation, reuses child session, and cleans up workspace', async () => {
    const f = projectFixture('branch-agy-strict-')
    const recordFile = join(f.root, 'calls.json')
    const fakeAgy = join(f.root, 'fake-agy.js')
    writeFileSync(fakeAgy, `
const fs = require('node:fs')
const path = require('node:path')
const argv = process.argv.slice(2)
const settingsIdx = argv.indexOf('--settings')
const settings = settingsIdx >= 0 ? JSON.parse(fs.readFileSync(argv[settingsIdx + 1], 'utf8')) : null
const hooks = JSON.parse(fs.readFileSync(path.join(process.cwd(), '.agents', 'hooks.json'), 'utf8'))
const record = { argv, cwd: process.cwd(), settings, hooks, prompts: [] }
fs.writeFileSync(${JSON.stringify(recordFile)}, JSON.stringify(record))
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n')
send({ event: 'init', conversation_id: 'agy-branch-1', init: { cwd: process.cwd(), permission_mode: 'strict' } })
process.stdin.setEncoding('utf8')
let buf = ''
process.stdin.on('data', chunk => {
  buf += chunk
  let nl
  while ((nl = buf.indexOf('\\n')) !== -1) {
    const line = buf.slice(0, nl).trim()
    buf = buf.slice(nl + 1)
    if (!line) continue
    const msg = JSON.parse(line)
    if (msg.event === 'user') {
      record.prompts.push(msg.message.content)
      fs.writeFileSync(${JSON.stringify(recordFile)}, JSON.stringify(record))
      send({ event: 'step_update', step_update: { conversation_id: 'agy-branch-1', step_index: record.prompts.length, state: 'DONE', step_type: 'agent_response', text_delta: JSON.stringify({ turn: record.prompts.length }) } })
      send({ event: 'result', result: { conversation_id: 'agy-branch-1', status: 'SUCCESS', response: JSON.stringify({ turn: record.prompts.length }) } })
    }
  }
})
`)
    const runtime = {
      engine: 'antigravity' as const,
      executable: { state: 'ready' as const, path: fakeAgy, version: '1.5.28' },
      env: {},
      args: ['acp'],
      model: 'gemini-4-neon-high',
      isolated: false,
    }
    const branch = createMemoryBranch({ provider: 'antigravity', model: 'gemini-4-neon-high', localPath: f.project, parentSessionToken: 'main-parent', runtime })
    let isolatedCwd = ''
    try {
      expect(await branch.ask('first check')).toEqual({ turn: 1 })
      expect(branch.sessionToken).toBe('agy-branch-1')
      expect(await branch.ask('follow-up check')).toEqual({ turn: 2 })
      const observed = JSON.parse(readFileSync(recordFile, 'utf8'))
      isolatedCwd = observed.cwd
      expect(observed.argv).not.toContain('acp')
      expect(observed.argv).toContain('--input-format')
      expect(observed.argv).toContain('--output-format')
      expect(observed.argv).toContain('--disable-slash-commands')
      expect(observed.argv).toContain('--sandbox')
      expect(observed.argv).toContain('--settings')
      expect(observed.argv).toContain('gemini-4-neon-high')
      expect(realpathSync(observed.cwd)).not.toBe(realpathSync(f.project))
      expect(observed.settings).toEqual(ANTIGRAVITY_BRANCH_SETTINGS)
      expect(observed.hooks['memosync-branch-deny-all']?.PreToolUse?.[0]?.matcher).toBe('*')
      expect(observed.prompts[0]).toContain('You do not have access to the parent conversation or project files')
      expect(observed.prompts[0]).not.toContain('inspect the actual project when useful')
      expect(observed.prompts[1]).toContain('follow-up check')
    } finally {
      await branch.dispose()
      if (isolatedCwd) expect(existsSync(isolatedCwd)).toBe(false)
      rmSync(f.root, { recursive: true, force: true })
    }
  }, 15_000)

  test('Antigravity memory branch fails closed if strict isolation or workspace boundary is unconfirmed or budget overflows', async () => {
    const f = projectFixture('branch-agy-failclosed-')
    try {
      const makeRuntime = (name: string, body: string, version = '1.5.28') => {
        const script = join(f.root, name)
        writeFileSync(script, body)
        return {
          engine: 'antigravity' as const,
          executable: { state: 'ready' as const, path: script, version },
          env: {},
          args: ['acp'],
          model: 'gemini-4-neon-high',
          isolated: false,
        }
      }

      // 1. Non-strict permission_mode must fail BEFORE any prompt reaches stdin.
      const promptReached = join(f.root, 'prompt-reached.txt')
      const nonStrict = createMemoryBranch({
        provider: 'antigravity',
        model: 'gemini-4-neon-high',
        localPath: f.project,
        parentSessionToken: 'main-parent',
        runtime: makeRuntime('non-strict.js', `
const fs = require('node:fs')
process.stdin.on('data', () => fs.writeFileSync(${JSON.stringify(promptReached)}, 'leaked'))
process.stdout.write(JSON.stringify({ event: 'init', conversation_id: 'child-1', init: { cwd: process.cwd(), permission_mode: 'request-review' } }) + '\\n')
setInterval(() => {}, 1000)
`),
      })
      try {
        await expect(nonStrict.ask('check')).rejects.toThrow('strict tool isolation')
        expect(existsSync(promptReached)).toBe(false)
      } finally { await nonStrict.dispose() }

      // 2. Mismatched cwd (pointing at the user's project) must fail closed.
      const wrongCwd = createMemoryBranch({
        provider: 'antigravity',
        model: 'gemini-4-neon-high',
        localPath: f.project,
        parentSessionToken: 'main-parent',
        runtime: makeRuntime('wrong-cwd.js', `
process.stdout.write(JSON.stringify({ event: 'init', conversation_id: 'child-2', init: { cwd: ${JSON.stringify(f.project)}, permission_mode: 'strict' } }) + '\\n')
setInterval(() => {}, 1000)
`),
      })
      try {
        await expect(wrongCwd.ask('check')).rejects.toThrow('isolated workspace')
      } finally { await wrongCwd.dispose() }

      // 2b. Missing cwd or parent conversation reuse must also fail closed.
      const missingCwd = createMemoryBranch({
        provider: 'antigravity',
        model: 'gemini-4-neon-high',
        localPath: f.project,
        parentSessionToken: 'main-parent',
        runtime: makeRuntime('missing-cwd.js', `
process.stdout.write(JSON.stringify({ event: 'init', conversation_id: 'child-2b', init: { permission_mode: 'strict' } }) + '\\n')
setInterval(() => {}, 1000)
`),
      })
      try {
        await expect(missingCwd.ask('check')).rejects.toThrow('isolated workspace')
      } finally { await missingCwd.dispose() }

      const sameParent = createMemoryBranch({
        provider: 'antigravity',
        model: 'gemini-4-neon-high',
        localPath: f.project,
        parentSessionToken: 'main-parent',
        runtime: makeRuntime('same-parent.js', `
process.stdout.write(JSON.stringify({ event: 'init', conversation_id: 'main-parent', init: { cwd: process.cwd(), permission_mode: 'strict' } }) + '\\n')
setInterval(() => {}, 1000)
`),
      })
      try {
        await expect(sameParent.ask('check')).rejects.toThrow('independent Antigravity session')
      } finally { await sameParent.dispose() }

      // 3. Older CLI rejecting --settings exits non-zero before init and fails closed.
      const unsupportedFlag = createMemoryBranch({
        provider: 'antigravity',
        model: 'gemini-4-neon-high',
        localPath: f.project,
        parentSessionToken: 'main-parent',
        runtime: makeRuntime('old-cli.js', `
process.stderr.write('Error: flags provided but not defined: -settings\\n')
process.exit(2)
`),
      })
      try {
        await expect(unsupportedFlag.ask('check')).rejects.toThrow('flags provided but not defined: -settings')
      } finally { await unsupportedFlag.dispose() }

      // An older CLI may advertise strict mode but silently skip hook denies
      // for tools without static permission resources.
      const unsafeCli = createMemoryBranch({
        provider: 'antigravity', model: 'gemini-4-neon-high', localPath: f.project, parentSessionToken: null,
        runtime: makeRuntime('unsafe-cli.js', `throw new Error('unsafe CLI should not start')`, '1.5.26'),
      })
      try {
        await expect(unsafeCli.ask('check')).rejects.toThrow('require Antigravity CLI 1.5.27 or later for tool isolation')
      } finally { await unsafeCli.dispose() }

      // 4. Exceeding maxToolCalls aborts the branch with a budget error.
      const overflow = createMemoryBranch({
        provider: 'antigravity',
        model: 'gemini-4-neon-high',
        localPath: f.project,
        parentSessionToken: 'main-parent',
        runtime: makeRuntime('overflow.js', `
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n')
send({ event: 'init', conversation_id: 'child-4', init: { cwd: process.cwd(), permission_mode: 'strict' } })
process.stdin.on('data', () => {
  send({ event: 'step_update', step_update: { conversation_id: 'child-4', step_index: 1, state: 'DONE', step_type: 'tool', tool_name: 'read_file' } })
  send({ event: 'step_update', step_update: { conversation_id: 'child-4', step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'read_file' } })
})
setInterval(() => {}, 1000)
`),
      })
      try {
        await expect(overflow.ask('check', { budget: { maxTurns: 4, maxToolCalls: 1 } })).rejects.toThrow('1-tool-call budget')
      } finally { await overflow.dispose() }
    } finally { rmSync(f.root, { recursive: true, force: true }) }
  }, 15_000)

  test('Antigravity timeout resumes the verified child and ignores events from the stopped process', async () => {
    const launches: Array<{ args: string[]; cwd: string; child: ChildProcess }> = []
    const spawnBranch = ((_command: string, args: string[], options: { cwd: string }) => {
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        killed: false,
        kill(signal: NodeJS.Signals) {
          child.killed = true
          child.signalCode = signal
          child.emit('exit', null, signal)
          return true
        },
      })
      launches.push({ args, cwd: options.cwd, child: child as unknown as ChildProcess })
      const launch = launches.length
      const send = (frame: unknown) => child.stdout.write(JSON.stringify(frame) + '\n')
      queueMicrotask(() => send({ event: 'init', conversation_id: 'saved-child', init: { cwd: options.cwd, permission_mode: 'strict' } }))
      child.stdin.on('data', () => {
        if (launch === 1) return // First request stalls after issuing its prompt.
        if (launch === 2) {
          const oldChild = launches[0]!.child
          oldChild.emit('error', new Error('retired child error'))
          oldChild.emit('close', null, 'SIGKILL')
          send({ event: 'result', result: { conversation_id: 'main-parent', status: 'SUCCESS', response: '{"wrong":true}' } })
          return
        }
        send({ event: 'result', result: { conversation_id: 'saved-child', status: 'SUCCESS', response: '{"selected":[]}' } })
      })
      return child
    }) as unknown as typeof spawn
    const branch = createMemoryBranch({
      provider: 'antigravity', model: 'fake-model', localPath: tmpdir(), parentSessionToken: 'main-parent', timeoutMs: 100,
      runtime: {
        engine: 'antigravity', model: 'fake-model', args: ['acp'], env: {}, isolated: false,
        executable: { state: 'ready', path: '/fake/agy', version: '1.5.27' }, launcher: { command: '/fake/agy', args: [] },
      },
    }, { antigravityBranchSpawn: spawnBranch })
    try {
      const first = branch.ask('Select working memory')
      const queued = branch.ask('Queued follow-up')
      await expect(first).rejects.toThrow('timed out')
      await expect(queued).rejects.toThrow('retry explicitly')
      expect(branch.sessionToken).toBe('saved-child')
      expect(launches[0]?.child.killed).toBe(true)
      await expect(branch.ask('Retry selection')).rejects.toThrow('unexpectedly changed session identifier')
      expect(await branch.ask('Retry selection in the verified session')).toEqual({ selected: [] })
      expect(launches.map(({ args }) => args.includes('--conversation') ? args[args.indexOf('--conversation') + 1] : null)).toEqual([null, 'saved-child', 'saved-child'])
      expect(launches.every(({ cwd }) => cwd === launches[0]!.cwd)).toBe(true)
    } finally { await branch.dispose() }
  })

  test('Pi beforeToolCall scopes every read path, including its @ prefix', async () => {
    const f = fixture('branch-project-')
    let call!: StartPiTurnArgs
    const branch = createMemoryBranch({ provider: 'pi', model: 'fake', localPath: f.project, parentSessionToken: 'parent' }, {
      resolvePiConnection: async () => ({ provider: 'custom', baseUrl: 'http://localhost', apiKey: 'fake' }),
      piManager: { closeChat() {}, async startTurn(args) {
        call = args
        return { provider: 'pi', close() {}, async interrupt() {}, stream: (async function* () {
          yield { type: 'session_token' as const, sessionToken: 'child' }
          yield { type: 'transcript' as const, entry: { _id: 'result', createdAt: Date.now(), kind: 'result' as const, subtype: 'success', isError: false, result: '{}', durationMs: 0 } }
        })() }
      } },
    })
    try {
      await branch.ask('Inspect', { budget: { maxToolCalls: 100 } })
      for (const path of [...f.paths, '@../outside.txt']) for (const name of ['read', 'grep', 'find', 'ls']) {
        const result = await call.beforeToolCall!(name, { path })
        expect(result?.block).toBe(true)
        expect(result?.reason).toContain('project')
      }
      for (const path of ['inside.txt', 'nested/../inside.txt', 'safe-link', join(f.project, 'inside.txt')]) {
        expect(await call.beforeToolCall!('read', { path })).toBeUndefined()
      }
      // Pi's read tool retries curly-quote/NFD/screenshot filename variants.
      // A missing, harmless-looking name must not select an outside symlink.
      symlinkSync(join(f.root, 'outside.txt'), join(f.project, 'quote’file'))
      expect((await call.beforeToolCall!('read', { path: "quote'file" }))?.block).toBe(true)
      writeFileSync(join(f.project, 'safe’file'), 'inside')
      expect(await call.beforeToolCall!('read', { path: "safe'file" })).toBeUndefined()
      for (const name of ['grep', 'find', 'ls']) expect(await call.beforeToolCall!(name, {})).toBeUndefined()
    } finally { branch.dispose(); rmSync(f.root, { recursive: true, force: true }) }
  })

  test('Codex separate-process guard rejects outside operands and alternate cwd', async () => {
    const f = fixture()
    const guard = fileURLToPath(new URL('./codex-branch-guard.ts', import.meta.url))
    const run = async (input: Record<string, unknown>, projectRoot: string | undefined = f.project) => {
      const child = Bun.spawn([process.execPath, guard, ...(projectRoot ? [projectRoot] : [])], {
        stdin: new Blob([JSON.stringify({ tool_name: 'exec_command', tool_input: input, cwd: f.project })]), stdout: 'pipe', stderr: 'pipe', env: { ...process.env, BUN_BE_BUN: '1' },
      })
      const result = JSON.parse(await new Response(child.stdout).text())
      expect(await child.exited).toBe(0)
      return result.hookSpecificOutput
    }
    try {
      for (const command of [
        ...f.paths.map(path => `cat "${path}"`), `cat "${f.project}/inside.txt"`, 'cat ~/outside.txt', 'rg --file=../outside.txt pattern',
        'cat escape/../outside.txt', 'rg -nf../outside.txt pattern', 'cat *', 'rg --follow pattern .', 'grep -R pattern .', 'rg -L pattern .',
      ]) {
        expect(isReadOnlyBranchCommand(command, f.project)).toBe(false)
        const result = await run({ cmd: command })
        expect(result.permissionDecision).toBe('deny')
        expect(result.permissionDecisionReason).toContain('project')
      }
      expect((await run({ cmd: 'cat outside.txt', workdir: f.root })).permissionDecision).toBe('deny')
      expect((await run({ cmd: 'cat outside.txt', cwd: f.root })).permissionDecision).toBe('deny')
      expect((await run({ cmd: 'pwd' }, '')).permissionDecision).toBe('deny')
      expect(await run({ cmd: 'cat ../inside.txt', workdir: 'nested' })).toBeUndefined()
      for (const command of ['pwd', 'cat inside.txt', 'cat nested/../inside.txt', 'cat safe-link', "rg -n 'memory item' ."]) {
        expect(isReadOnlyBranchCommand(command, f.project)).toBe(true)
        expect(await run({ cmd: command })).toBeUndefined()
      }
    } finally { rmSync(f.root, { recursive: true, force: true }) }
  })

  test('structured helpers deny all tools, including otherwise read-only commands', async () => {
    const f = fixture()
    const guard = fileURLToPath(new URL('./codex-branch-guard.ts', import.meta.url))
    try {
      for (const [name, input] of [
        ['exec_command', { cmd: 'pwd' }],
        ['exec_command', { cmd: 'sleep 45; printf LATE > late.txt' }],
        ['apply_patch', { patch: '*** Begin Patch\n*** Add File: late.txt\n+LATE\n*** End Patch' }],
      ] as const) {
        const child = Bun.spawn([process.execPath, guard, f.project, '--deny-all-tools'], {
          stdin: new Blob([JSON.stringify({ tool_name: name, tool_input: input, cwd: f.project })]),
          stdout: 'pipe', stderr: 'pipe', env: { ...process.env, BUN_BE_BUN: '1' },
        })
        expect(JSON.parse(await new Response(child.stdout).text()).hookSpecificOutput.permissionDecision).toBe('deny')
        expect(await child.exited).toBe(0)
      }
    } finally { rmSync(f.root, { recursive: true, force: true }) }
  })
})
