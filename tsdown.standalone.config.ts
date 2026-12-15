import { defineConfig } from 'tsdown'
import { cssModulesInline } from './tsdown.config.ts'

export default defineConfig({
  name: '@wilshi/dsh-agentos-context/standalone',
  entry: { standalone: 'src-client/standalone.tsx' },
  outDir: 'desktop/renderer',
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  fixedExtension: false,
  dts: false,
  clean: false,
  sourcemap: false,
  plugins: [cssModulesInline],
  noExternal: () => true,
  define: {
    'process.env.NODE_ENV': JSON.stringify('production'),
    'import.meta.env.MODE': JSON.stringify('production'),
    'import.meta.env': JSON.stringify({ MODE: 'production' }),
  },
  outputOptions: { entryFileNames: 'standalone.js', inlineDynamicImports: true },
})
