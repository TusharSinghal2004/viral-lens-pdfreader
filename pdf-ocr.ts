import { createCanvas } from '@napi-rs/canvas';
import { createRequire } from 'node:module';
import { createWorker, OEM, PSM } from 'tesseract.js';
import type { PDFPageProxy } from 'pdfjs-dist';

const require = createRequire(import.meta.url);
const english: { langPath: string; gzip: boolean } = require('@tesseract.js-data/eng');

export async function openOcr() {
  const worker = await createWorker('eng', OEM.LSTM_ONLY, {
    ...english,
    cacheMethod: 'none',
  });
  try {
    await worker.setParameters({ tessedit_pageseg_mode: PSM.AUTO });
  } catch (error) {
    await worker.terminate();
    throw error;
  }
  return worker;
}

export async function renderPageImage(page: PDFPageProxy, maxDimension: number) {
  const original = page.getViewport({ scale: 1 });
  const scale = Math.min(2.5, maxDimension / Math.max(original.width, original.height));
  const viewport = page.getViewport({ scale });
  const surface = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
  await page.render({ viewport, canvas: null, canvasContext: surface.getContext('2d') as unknown as CanvasRenderingContext2D }).promise;
  return { image: surface.toBuffer('image/png'), scale, height: viewport.height };
}

export async function readScannedPage(page: PDFPageProxy, worker: Awaited<ReturnType<typeof openOcr>>) {
  const { image, scale, height: pageHeight } = await renderPageImage(page, 2350);
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const { data } = await Promise.race([
      worker.recognize(image, {}, { text: true, tsv: true }),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error('OCR timed out')), 30_000);
      }),
    ]);
    if (data.confidence < 55 || !data.tsv) return [];
    return data.tsv.split('\n').flatMap(line => {
      const fields = line.trimEnd().split('\t');
      if (fields[0] !== '5' || !fields[11]?.trim()) return [];
      const [left, top, width, height] = fields.slice(6, 10).map(Number);
      return [{
        str: /\d/.test(fields[11]) && Number(fields[10]) < 65 ? '[unclear]' : fields[11],
        width: width / scale,
        transform: [1, 0, 0, 1, left / scale, (pageHeight - top - height) / scale],
      }];
    });
  } finally {
    clearTimeout(timeout);
  }
}
