// Copia a interface do operador de ../public para www/, usada pelo app nativo.
// O gerenciamento (admin) e o service worker ficam de fora: no app eles não se aplicam.
const fs = require('fs');
const path = require('path');
const source = path.join(__dirname, '..', '..', 'public');
const target = path.join(__dirname, '..', 'www');
const skip = new Set(['admin.html', 'admin.js', 'admin.css', 'sw.js']);
fs.rmSync(target, { recursive: true, force: true });
fs.mkdirSync(target, { recursive: true });
for (const name of fs.readdirSync(source)) {
  if (skip.has(name)) continue;
  fs.copyFileSync(path.join(source, name), path.join(target, name));
}
console.log(`Interface copiada para ${path.relative(process.cwd(), target) || 'www'}`);
