import { defineConfig } from 'vite';

export default defineConfig({
  // Relative base so the build works from any path: GitHub Pages project sites
  // are served from /<repo>/, and an absolute "/" base would 404 every asset.
  base: './',
  build: {
    // Emit into docs/ so GitHub Pages can serve it straight from the main
    // branch ("Deploy from branch -> /docs"), which needs no CI at all.
    outDir: 'docs',
    emptyOutDir: true,
    target: 'es2020',
    // The whole game is one interactive scene; splitting it would only add
    // request round-trips before the player can start.
    chunkSizeWarningLimit: 1200,
  },
});
