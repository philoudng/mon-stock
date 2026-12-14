// Vault Philou — fabrique index.html (servi par GitHub Pages) à partir de src/index.html (le code lisible à modifier).
// Réduit le JavaScript (terser) et le CSS (csso) : même comportement, fichier plus léger à télécharger et à lire.
// Utilisation : npm install puis npm run build (ou : node tools/build.mjs)
import { readFile, writeFile } from 'node:fs/promises';
import { minify } from 'terser';
import { minify as cssMin } from 'csso';

const src = await readFile(new URL('../src/index.html', import.meta.url), 'utf8');
let out = src, jsIn = 0, jsOut = 0, cssIn = 0, cssOut = 0;
// Scripts en ligne (les petits scripts de <head> sont gardés tels quels : ils doivent rester lisibles et s'exécutent avant l'affichage)
const scripts = [...src.matchAll(/<script>([\s\S]*?)<\/script>/g)].filter(m => m[1].length > 20000);
for (const m of scripts) {
  const r = await minify(m[1], { ecma: 2020, compress: { passes: 2, drop_debugger: true }, mangle: true, format: { comments: false } });
  if (!r.code) throw new Error('terser : résultat vide');
  out = out.replace(m[0], () => '<script>' + r.code + '</script>');
  jsIn += m[1].length; jsOut += r.code.length;
}
for (const m of [...out.matchAll(/<style>([\s\S]*?)<\/style>/g)]) {
  const r = cssMin(m[1], { restructure: false }).css;
  out = out.replace(m[0], () => '<style>' + r + '</style>');
  cssIn += m[1].length; cssOut += r.length;
}
out = out.replace(/<!doctype html>/i, m => m + '\n<!-- Fichier fabriqué par tools/build.mjs : modifier src/index.html, puis npm run build. -->');
await writeFile(new URL('../index.html', import.meta.url), out);
console.log(`JS ${jsIn} → ${jsOut} · CSS ${cssIn} → ${cssOut} · index.html ${src.length} → ${out.length} caractères`);
