const fs = require('fs')
const path = require('path')

const gitDir = () => path.join(process.cwd(), '.git')

const hasPackedOriginMaster = (git) => {
  const packedRefs = path.join(git, 'packed-refs')
  if (!fs.existsSync(packedRefs)) return false
  try {
    return fs.readFileSync(packedRefs, 'utf8').includes('refs/remotes/origin/master')
  } catch {
    return false
  }
}

const hasUpstreamCheckout = () => {
  try {
    const git = gitDir()
    if (!fs.existsSync(git) || !fs.statSync(git).isDirectory()) return false
    const configPath = path.join(git, 'config')
    const config = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : ''
    if (!/\[remote\s+"origin"\]/.test(config)) return false
    return (
      fs.existsSync(path.join(git, 'refs', 'remotes', 'origin', 'master')) ||
      hasPackedOriginMaster(git)
    )
  } catch {
    return false
  }
}

const emptyLog = () => ({
  total: 0,
  all: [],
  latest: { hash: '', date: '', message: '', refs: '', author_name: '', author_email: '' },
})

const results = {
  log: () => emptyLog(),
  getRemotes: () => [],
  branch: () => ({ all: [], current: '', local: [], remote: [] }),
  branchLocal: () => ({ all: [], current: '' }),
  status: () => ({ current: null, tracking: null, ahead: 0, behind: 0, files: [], isClean: () => true }),
  diffSummary: () => ({ files: [], changed: 0, insertions: 0, deletions: 0 }),
  revparse: () => '',
  raw: () => '',
}

const settle = (args, value) => {
  const callback = args.find((arg) => typeof arg === 'function')
  if (callback) process.nextTick(() => callback(null, value))
  return Promise.resolve(value)
}

const createDisabledGit = () => {
  const target = {}
  return new Proxy(target, {
    get(target, property) {
      if (property === 'then' || property === 'catch' || property === 'finally') return undefined
      if (property === 'simpleGit') return createDisabledGit
      if (typeof property !== 'string') return undefined
      return (...args) => settle(args, results[property] ? results[property]() : {})
    },
  })
}

const installGitFallback = () => {
  if (hasUpstreamCheckout()) return false

  const simpleGitPath = require.resolve('simple-git')
  const original = require(simpleGitPath)
  const disabled = (...args) => createDisabledGit()
  Object.assign(disabled, original)
  disabled.simpleGit = (...args) => createDisabledGit()
  require.cache[simpleGitPath].exports = disabled

  process.stdout.write('[Git] No usable git checkout found - auto-update checks are disabled.\n')
  return true
}

module.exports = { installGitFallback }
