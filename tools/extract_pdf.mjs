import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import fs from 'node:fs/promises';

const file = process.argv[2];
const data = new Uint8Array(await fs.readFile(file));
const doc = await getDocument({ data, useSystemFonts: true }).promise;

const out = [];
for (let i = 1; i <= doc.numPages; i++) {
  const page = await doc.getPage(i);
  const tc = await page.getTextContent();
  out.push(`===== PAGE ${i} =====`);
  let line = '';
  let lastY = null;
  for (const item of tc.items) {
    if (item.str === undefined) continue;
    const y = item.transform ? Math.round(item.transform[5]) : null;
    if (lastY !== null && y !== null && Math.abs(y - lastY) > 2) {
      out.push(line);
      line = '';
    }
    line += item.str;
    if (item.hasEOL) { out.push(line); line = ''; }
    if (y !== null) lastY = y;
  }
  if (line) out.push(line);
}
process.stdout.write(out.join('\n'));
