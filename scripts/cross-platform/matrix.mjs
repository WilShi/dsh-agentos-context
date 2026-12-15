/** Canonical build matrix. No target inherits another target's payload. */
export const NODE_TOOLCHAIN = Object.freeze({
  version: '22.22.3',
  abi: '127',
  runtime: 'node',
});

// Electron 37.2.0 embeds Node 22.16.0 and uses NODE_MODULE_VERSION 136.
// Native modules must be resolved/rebuilt for this ABI independently of Node.
export const ELECTRON_TOOLCHAIN = Object.freeze({
  version: '37.2.0',
  nodeVersion: '22.16.0',
  abi: '136',
  runtime: 'electron',
});

const COMMON_NATIVE = {
  'better-sqlite3': {
    kind: 'node-addon', required: true, optional: false,
    strategy: 'target-prebuild-or-rebuild', abi: 'node-and-electron',
  },
  'onnxruntime-node': {
    kind: 'napi-native', required: false, optional: true,
    strategy: 'target-package-and-load-probe', abi: 'napi-6',
  },
  '@melandlabs/opencontext': {
    kind: 'optional-peer', required: false, optional: true,
    strategy: 'excluded-by-default', abi: 'not-applicable',
  },
};

const sqliteVec = (id, supported, packageName = null) => ({
  kind: 'sqlite-extension', required: false, optional: true,
  strategy: supported ? 'optional-platform-package' : 'disable-capability',
  abi: 'sqlite-extension', supported, packageName,
  ...(supported ? {} : { reason: 'sqlite-vec 0.1.9 publishes no optional package for ' + id }),
});

/** @typedef {'darwin-arm64'|'darwin-x64'|'win32-x64'|'win32-arm64'} TargetId */
export const TARGETS = Object.freeze({
  'darwin-arm64': Object.freeze({
    id: 'darwin-arm64', os: 'darwin', arch: 'arm64', nodeAbi: NODE_TOOLCHAIN.abi,
    electron: ELECTRON_TOOLCHAIN, executable: 'AgentOS Context', archive: 'zip',
    nativeExtensions: ['.node', '.dylib', '.so'], vendor: 'macos',
    dependencies: { ...COMMON_NATIVE, 'sqlite-vec': sqliteVec('darwin-arm64', true, 'sqlite-vec-darwin-arm64') },
  }),
  'darwin-x64': Object.freeze({
    id: 'darwin-x64', os: 'darwin', arch: 'x64', nodeAbi: NODE_TOOLCHAIN.abi,
    electron: ELECTRON_TOOLCHAIN, executable: 'AgentOS Context', archive: 'zip',
    nativeExtensions: ['.node', '.dylib', '.so'], vendor: 'macos',
    dependencies: { ...COMMON_NATIVE, 'sqlite-vec': sqliteVec('darwin-x64', true, 'sqlite-vec-darwin-x64') },
  }),
  'win32-x64': Object.freeze({
    id: 'win32-x64', os: 'win32', arch: 'x64', nodeAbi: NODE_TOOLCHAIN.abi,
    electron: ELECTRON_TOOLCHAIN, executable: 'AgentOS Context.exe', archive: 'zip',
    nativeExtensions: ['.node', '.dll', '.exe'], vendor: 'windows',
    dependencies: { ...COMMON_NATIVE, 'sqlite-vec': sqliteVec('win32-x64', true, 'sqlite-vec-windows-x64') },
  }),
  'win32-arm64': Object.freeze({
    id: 'win32-arm64', os: 'win32', arch: 'arm64', nodeAbi: NODE_TOOLCHAIN.abi,
    electron: ELECTRON_TOOLCHAIN, executable: 'AgentOS Context.exe', archive: 'zip',
    nativeExtensions: ['.node', '.dll', '.exe'], vendor: 'windows',
    dependencies: { ...COMMON_NATIVE, 'sqlite-vec': sqliteVec('win32-arm64', false) },
  }),
});

export const TARGET_IDS = Object.freeze(Object.keys(TARGETS));
export const isTargetId = value => Object.hasOwn(TARGETS, value);
export function getTarget(id) {
  if (!isTargetId(id)) throw new Error('UNKNOWN_TARGET: ' + id + '; expected ' + TARGET_IDS.join(', '));
  return TARGETS[id];
}
export const hostTargetId = (platform = process.platform, arch = process.arch) => {
  const id = platform + '-' + arch;
  if (!isTargetId(id)) throw new Error('UNSUPPORTED_BUILD_HOST: ' + id);
  return id;
};
export function targetDirectory(root, id) {
  const target = getTarget(id);
  if (typeof root !== 'string' || root.length === 0) throw new Error('OUTPUT_ROOT_REQUIRED');
  return root + '/' + target.id;
}
export function dependencyMatrix(id) {
  return Object.fromEntries(Object.entries(getTarget(id).dependencies).map(([name, value]) => [name, { ...value }]));
}

if (import.meta.url === new URL(process.argv[1] ?? '', 'file:').href) {
  console.log(JSON.stringify({ node: NODE_TOOLCHAIN, electron: ELECTRON_TOOLCHAIN, targets: TARGETS }, null, 2));
}
