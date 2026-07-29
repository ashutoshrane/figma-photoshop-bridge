import * as esbuild from 'esbuild';
import { readFile, writeFile, mkdir } from 'node:fs/promises';

const watch = process.argv.includes('--watch');

// 1) Main thread. Figma's plugin sandbox has no DOM and no module loader, so this must be
//    a single self-contained IIFE.
const codeCtx = await esbuild.context({
  entryPoints: ['src/code.ts'],
  outfile: 'dist/code.js',
  bundle: true,
  format: 'iife',
  target: 'es2017',
  platform: 'neutral',
  legalComments: 'none',
  logLevel: 'info',
});

// 2) UI iframe. Figma serves ui.html as a single inline document -- an external <script
//    src> would never resolve -- so the bundled JS gets injected into the HTML.
const inlineUi = {
  name: 'inline-ui',
  setup(build) {
    build.onEnd(async (result) => {
      if (result.errors.length) return;
      const js = result.outputFiles.find((f) => f.path.endsWith('.js'))?.text ?? '';
      const html = await readFile('src/ui/index.html', 'utf8');
      await mkdir('dist', { recursive: true });
      await writeFile('dist/ui.html', html.replace('//__JS__', js));
      console.log('  dist/ui.html');
    });
  },
};

const uiCtx = await esbuild.context({
  entryPoints: ['src/ui/ui.ts'],
  bundle: true,
  format: 'iife',
  target: 'es2017',
  write: false,
  outdir: 'dist',
  plugins: [inlineUi],
  logLevel: 'info',
});

if (watch) {
  await Promise.all([codeCtx.watch(), uiCtx.watch()]);
  console.log('watching…');
} else {
  await Promise.all([codeCtx.rebuild(), uiCtx.rebuild()]);
  await Promise.all([codeCtx.dispose(), uiCtx.dispose()]);
}
