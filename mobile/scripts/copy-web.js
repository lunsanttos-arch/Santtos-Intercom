// Copia a interface do operador de ../public para www/, usada pelo app nativo.
// O gerenciamento (admin) e o service worker ficam de fora: no app eles não se aplicam.
const fs = require('fs');
const path = require('path');
const source = path.join(__dirname, '..', '..', 'public');
const target = path.join(__dirname, '..', 'www');
const skip = new Set(['admin.html', 'admin.js', 'admin.css', 'sw.js']);
fs.rmSync(target, { recursive: true, force: true });
fs.cpSync(source, target, { recursive: true, filter: file => !skip.has(path.basename(file)) });
for (const required of ['index.html', 'app.js', 'media-client.js', 'native.js', 'vendor/mediasoup-client.min.js']) {
  if (!fs.existsSync(path.join(target, required))) throw new Error(`Arquivo obrigatório ausente em www/: ${required}`);
}
console.log(`Interface copiada para ${path.relative(process.cwd(), target) || 'www'}`);
