import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'

export const BRANCH_READ_DENIAL = 'Memory-analysis branches may only inspect files and run simple read-only commands. Reads are limited to the project.'

/** Resolve components before .. so a symlink followed by .. cannot be normalized away.
 * Missing leaves are safe to attempt; broken links and other resolution errors fail closed.
 */
export function isProjectBranchPath(path: unknown, projectRoot: string, cwd = projectRoot): boolean {
  if (path === undefined) path = '.'
  if (typeof path !== 'string' || path.includes('\0') || path.startsWith('~')) return false
  try {
    const root = realpathSync(projectRoot)
    const inside = (value: string) => { const tail = relative(root, value); return tail !== '..' && !tail.startsWith(`..${sep}`) && !isAbsolute(tail) }
    const absolute = isAbsolute(path)
    const anchor = absolute ? parse(path).root : ''
    // Strip the drive/UNC anchor once; joining C: again would corrupt an
    // absolute Windows path. Windows accepts both separators without first
    // normalizing away a symlink followed by .. . Drive-relative paths reject.
    if (process.platform === 'win32' && !absolute && parse(path).root) return false
    let current = absolute ? anchor : realpathSync(cwd)
    if (!absolute && !inside(current)) return false
    const parts = path.slice(anchor.length).split(process.platform === 'win32' ? /[\\/]/ : sep)
    for (const part of parts) {
      if (!part || part === '.') continue
      if (part === '..') current = dirname(current)
      else {
        const next = join(current, part)
        try { current = realpathSync(next) }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false
          // realpath also reports ENOENT for a dangling symlink.
          try { if (lstatSync(next).isSymbolicLink()) return false } catch { /* missing leaf */ }
          current = next
        }
      }
      if (!absolute && !inside(current)) return false
    }
    return inside(current)
  } catch { return false }
}

/** OpenCode permission patterns can be search expressions or relative to the
 * Git worktree, so check the actual tool arguments against the selected project.
 */
export function isOpencodeBranchRead(name: string, input: Record<string, unknown>, projectRoot: string): boolean {
  if (!["read", "grep", "glob", "list"].includes(name)) return false
  if (name === "read") return typeof input.filePath === "string" && isProjectBranchPath(input.filePath, projectRoot)
  if (!isProjectBranchPath(input.path, projectRoot)) return false
  const cwd = typeof input.path === "string" ? resolve(projectRoot, input.path) : projectRoot
  if (name === "glob" && !isProjectBranchPath(input.pattern, projectRoot, cwd)) return false
  return true
}

function singleValidatedString(values: unknown[]): { ok: boolean; value?: string } {
  const present = values.filter(value => value !== undefined)
  if (!present.length) return { ok: true, value: undefined }
  if (present.some(value => typeof value !== "string" || value.length === 0)) return { ok: false }
  const first = present[0] as string
  // Ambiguous duplicate spellings fail closed; only one may execute.
  if (present.some(value => value !== first)) return { ok: false }
  return { ok: true, value: first }
}

export function isAntigravityBranchRead(name: string, input: Record<string, unknown>, projectRoot: string): boolean {
  if (name === "view_file" || name === "read_file" || name === "Read") {
    const filePath = singleValidatedString([
      input.Path, input.AbsolutePath, input.absolute_path, input.path,
      input.file_path, input.filePath, input.TargetFile, input.target_file,
    ])
    return Boolean(filePath.ok && filePath.value && isProjectBranchPath(filePath.value, projectRoot))
  }
  if (name === "grep_search" || name === "find_by_name" || name === "list_dir" || name === "Grep" || name === "Glob") {
    const dir = singleValidatedString([
      input.Path, input.DirectoryPath, input.directory_path,
      input.SearchDirectory, input.search_directory,
      input.SearchPath, input.search_path,
      input.Directory, input.directory,
      input.Root, input.root, input.path,
    ])
    if (!dir.ok) return false
    const searchPath = dir.value ?? "."
    if (!isProjectBranchPath(searchPath, projectRoot)) return false
    const cwd = isAbsolute(searchPath) ? searchPath : `${projectRoot}${sep}${searchPath}`
    const pattern = singleValidatedString([input.Pattern, input.pattern])
    if (!pattern.ok) return false
    if ((name === "find_by_name" || name === "Glob") && pattern.value && !isProjectBranchPath(pattern.value, projectRoot, cwd)) return false
    return true
  }
  if (name === "run_command" || name === "Bash") {
    const command = singleValidatedString([input.CommandLine, input.command_line, input.commandLine, input.command])
    if (!command.ok || !command.value) return false
    const requestedCwd = singleValidatedString([input.Cwd, input.cwd, input.workdir, input.workingDirectory, input.working_directory])
    if (!requestedCwd.ok) return false
    // Validate the model-supplied spelling before anchoring so ~/drive-relative
    // forms cannot masquerade as project-relative paths after concatenation.
    if (requestedCwd.value !== undefined && !isProjectBranchPath(requestedCwd.value, projectRoot)) return false
    // Preserve .. segments while anchoring a relative cwd: path resolution would
    // normalize them away before the symlink-aware project boundary check.
    const cwd = typeof requestedCwd.value === "string" && !isAbsolute(requestedCwd.value)
      ? `${projectRoot}${sep}${requestedCwd.value}`
      : requestedCwd.value ?? projectRoot
    return isReadOnlyBranchCommand(command.value, projectRoot, cwd)
  }
  return false
}

/** Match Pi's path normalization and read-tool filename fallbacks before checking
 * realpath. Otherwise a missing ASCII name could select an outside curly/NFD link.
 */
export function isPiBranchPath(path: unknown, projectRoot: string, readFallbacks: boolean): boolean {
  if (typeof path !== 'string') return isProjectBranchPath(path, projectRoot)
  const normalized = path.replace(/^@/, '').replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, ' ')
  if (!isProjectBranchPath(normalized, projectRoot)) return false
  if (!readFallbacks) return true
  const full = resolve(projectRoot, normalized)
  const nfd = full.normalize('NFD')
  const variants = [full, full.replace(/ (AM|PM)\./gi, '\u202F$1.'), nfd, full.replace(/'/g, '’'), nfd.replace(/'/g, '’')]
  return isProjectBranchPath(variants.find(candidate => existsSync(candidate)) ?? full, projectRoot)
}

/** Conservative shell subset; no composition, expansion, executable helpers or
 * recursive symlink following. Check every operand, including option values.
 */
export function isReadOnlyBranchCommand(command: string, projectRoot = process.cwd(), cwd = projectRoot): boolean {
  if (!command.trim() || /[\n\r;&|<>`$\\(){}]/.test(command) || !isProjectBranchPath(cwd, projectRoot)) return false
  const tokens = command.match(/"[^"\n]*"|'[^'\n]*'|[^\s"']+/g)
  if (!tokens || tokens.join(' ').replace(/\s+/g, ' ') !== command.trim().replace(/\s+/g, ' ')) return false
  const words = tokens.map(token => token.replace(/^(['"])(.*)\1$/, '$2'))
  const executable = words[0]
  if (!['pwd', 'ls', 'cat', 'head', 'tail', 'wc', 'rg', 'grep'].includes(executable)) return false
  for (let index = 1; index < words.length; index++) {
    const word = words[index]!
    // Unquoted globbing can expand to an outside-project symlink at execution.
    if (!/^['"]/.test(tokens[index]!) && /[*?\[]/.test(word)) return false
    if (/^--(?:pre(?:-glob)?|hostname-bin|files0-from|follow|dereference(?:-recursive)?)(?:=|$)/.test(word)) return false
    if ((executable === 'rg' && /^-[^-]*L/.test(word))
      || (executable === 'grep' && /^-[^-]*[rR]/.test(word))
      || (executable === 'ls' && (/^-[^-]*[HL]/.test(word) || /^--dereference/.test(word)))) return false
    // -fFILE (also bundled as -nfFILE) reads a pattern file.
    const shortFile = ['rg', 'grep'].includes(executable) ? word.match(/^-[^-]*?f(.*)$/) : null
    const value = word.includes('=') && word.startsWith('-') ? word.slice(word.indexOf('=') + 1)
      : shortFile ? shortFile[1]! : word
    if (isAbsolute(value) || value.startsWith('~') || !isProjectBranchPath(value, projectRoot, cwd)) return false
  }
  return true
}
