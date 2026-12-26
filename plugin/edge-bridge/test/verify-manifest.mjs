// Phase 0 probe — manifest / vendor / skeleton static checks. Non-Edge. Exit 1 on any failure.
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { extensionIdFromManifestKey } from '../lib/extension-id.js'
import { hostInAllowList, urlAllowedInScope } from '../lib/allowlist.js'
import { scanExtensionScripts } from './check-asi.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const ext = path.join(root, 'extension')
const read = (p) => readFileSync(path.join(root, p), 'utf8')
const manifest = JSON.parse(read('extension/manifest.json'))
const failures = []
let passCount = 0
const ok = (name, cond) => { if (cond) passCount += 1; else failures.push(name); console.log((cond ? 'PASS ' : 'FAIL ') + name) }

ok('manifest_version === 3', manifest.manifest_version === 3)
ok('minimum_chrome_version === 116', manifest.minimum_chrome_version === '116')
const perms = [...(manifest.permissions || [])].sort()
ok('permissions are exactly alarms,debugger,sidePanel,storage,tabGroups,tabs', JSON.stringify(perms) === JSON.stringify(['alarms','debugger','sidePanel','storage','tabGroups','tabs']))
ok('no cookies/webRequest/nativeMessaging/scripting permission', !['cookies','webRequest','nativeMessaging','scripting','downloads','history'].some(p => perms.includes(p)))
ok('host_permissions is empty array', Array.isArray(manifest.host_permissions) && manifest.host_permissions.length === 0)
ok('content_scripts empty or absent', !manifest.content_scripts || manifest.content_scripts.length === 0)
ok('background is a module service worker starting at background.js', manifest.background && manifest.background.service_worker === 'background.js' && manifest.background.type === 'module')
ok('side_panel.default_path === sidepanel.html', manifest.side_panel && manifest.side_panel.default_path === 'sidepanel.html')
ok('action.default_title present', !!(manifest.action && manifest.action.default_title))
ok('key is present (base64)', typeof manifest.key === 'string' && manifest.key.length > 100)

const id = extensionIdFromManifestKey(manifest.key)
ok('derived extension ID is 32 chars a-p', /^[a-p]{32}$/.test(id))
const idFile = read('extension/EXTENSION_ID.txt').trim()
ok('derived extension ID === EXTENSION_ID.txt (' + id + ')', id === idFile)
const keyMeta = JSON.parse(read('extension/manifest-key.json'))
ok('manifest key === manifest-key.json manifestKey', manifest.key === keyMeta.manifestKey)
ok('extensionId in manifest-key.json matches', keyMeta.extensionId === id)

for (const f of ['background.js', 'sidepanel.html', 'sidepanel.js', 'sidepanel.css', 'protocol.js']) ok('extension file exists: ' + f, existsSync(path.join(ext, f)))
for (const f of ['index.js', 'lib/server.js', 'lib/protocol.js', 'lib/allowlist.js', 'lib/config.js', 'lib/extension-id.js', 'vendor/ws/wrapper.mjs', 'vendor/ws/LICENSE', 'cordis.patch.yml', 'docs/DETAIL.md', 'locale/en.json', 'locale/zh.json', 'icon.svg']) ok('host file exists: ' + f, existsSync(path.join(root, f)))

const pkg = JSON.parse(read('package.json'))
ok('package name @local/dsh-edge-bridge', pkg.name === '@local/dsh-edge-bridge')
ok('package has NO dependencies (vendored ws, no pnpm install)', !pkg.dependencies || Object.keys(pkg.dependencies).length === 0)
ok('package files includes vendor', Array.isArray(pkg.files) && pkg.files.includes('vendor'))
ok('package type module + dsh.bundle.patch', pkg.type === 'module' && pkg.dsh && pkg.dsh.bundle && pkg.dsh.bundle.patch === './cordis.patch.yml')

const patch = read('cordis.patch.yml')
ok('cordis patch inserts dsh-edge-bridge', patch.includes('id: dsh-edge-bridge') && patch.includes("name: '@local/dsh-edge-bridge'"))
ok('cordis patch allowedHosts and backgroundPublicDomains = * (all public websites)', /allowedHosts:\s*\n\s*-\s*'\*'/.test(patch) && /backgroundPublicDomains:\s*\n\s*-\s*'\*'/.test(patch))
ok('cordis patch enableRestore false (restore candidate default OFF in trial)', /enableRestore:\s*false/.test(patch))

ok('allowlist: cnki.net exact', hostInAllowList('cnki.net', ['cnki.net', '*.cnki.net']) === true)
ok('allowlist: www.cnki.net via wildcard', hostInAllowList('www.cnki.net', ['cnki.net', '*.cnki.net']) === true)
ok('allowlist: evilcnki.net rejected', hostInAllowList('evilcnki.net', ['cnki.net', '*.cnki.net']) === false)
ok('allowlist: cnki.net.evil.com rejected', hostInAllowList('cnki.net.evil.com', ['cnki.net', '*.cnki.net']) === false)
ok('allowlist: empty list rejects all', hostInAllowList('cnki.net', []) === false)
ok('allowlist: * allows public hosts only (rejects localhost/IP/private)', hostInAllowList('example.com', ['*']) === true && hostInAllowList('cnki.net', ['*']) === true && hostInAllowList('localhost', ['*']) === false && hostInAllowList('127.0.0.1', ['*']) === false && hostInAllowList('printer.local', ['*']) === false)
ok('scope: * allows public http(s) only, blocks local/IP/ports/userinfo', urlAllowedInScope('https://www.bbc.com/news', ['*']) === true && urlAllowedInScope('http://localhost:8080/x', ['*']) === false && urlAllowedInScope('http://127.0.0.1/x', ['*']) === false && urlAllowedInScope('https://foo.local/x', ['*']) === false && urlAllowedInScope('https://example.com:8080/x', ['*']) === false && urlAllowedInScope('https://user:pass@example.com/x', ['*']) === false)
ok('scope: * blocks login/account/payment-like paths and sensitive query keys', urlAllowedInScope('https://example.com/login', ['*']) === false && urlAllowedInScope('https://example.com/account/settings', ['*']) === false && urlAllowedInScope('https://example.com/payment', ['*']) === false && urlAllowedInScope('https://example.com/?token=abc', ['*']) === false && urlAllowedInScope('https://example.com/article?id=1', ['*']) === true)
ok('scope: explicit allowlist keeps historical host-only behaviour', urlAllowedInScope('https://example.com/?token=abc', ['example.com']) === true && urlAllowedInScope('https://evil.example/article', ['example.com']) === false)

const asiHazards = scanExtensionScripts(ext)
ok('ASI hazard scan over extension/*.js: no closing token followed by ( [ ` + - /', asiHazards.length === 0)
if (asiHazards.length) console.log(JSON.stringify(asiHazards))

const bg = read('extension/background.js')
ok('background uses addListener for onStartup/alarms/onDetach/onMessage', ['runtime.onStartup.addListener','alarms.onAlarm.addListener','debugger.onDetach.addListener','runtime.onMessage.addListener'].every(s => bg.includes(s)))
ok('background ensures bridge-reconnect alarm', bg.includes("'bridge-reconnect'") && bg.includes('chrome.alarms.get(') && bg.includes('chrome.alarms.create('))
ok('background uses debugger attach with { tabId } object', bg.includes('chrome.debugger.attach({ tabId }, \'1.3\')'))
ok('background sets sidePanel.setPanelBehavior openPanelOnActionClick:false (t23 workaround)', bg.includes('setPanelBehavior') && bg.includes('openPanelOnActionClick: false'))
ok('background action.onClicked opens/reuses control tab (tabs.query + tabs.create + tabs.update + windows.update)', bg.includes('chrome.action.onClicked.addListener') && bg.includes('chrome.tabs.query') && bg.includes('chrome.tabs.create') && bg.includes('chrome.tabs.update') && bg.includes('chrome.windows.update'))
ok('background sets explicit global sidePanel.setOptions path sidepanel.html', bg.includes("sidePanel.setOptions({ path: 'sidepanel.html', enabled: true })"))
ok('background has NO chrome.cookies / document.cookie', !bg.includes('chrome.cookies') && !bg.includes('document.cookie'))

if (failures.length) { console.log('PHASE0_VERIFY_FAILED ' + JSON.stringify(failures)); process.exit(1) }
console.log('PHASE0_VERIFY_OK ' + JSON.stringify({ extensionId: id, permissions: perms, checks: passCount }))
