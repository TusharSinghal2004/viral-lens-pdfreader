import { createCanvas, loadImage } from '@napi-rs/canvas';
import { createRequire } from 'node:module';
import { createWorker, OEM, PSM } from 'tesseract.js';
import type { PDFPageProxy } from 'pdfjs-dist';

const require = createRequire(import.meta.url);
const english: { langPath: string; gzip: boolean } = require('@tesseract.js-data/eng');

type OcrBox = { left: number; top: number; right: number; bottom: number };
type OcrFragment = {
  str: string;
  width: number;
  transform: [number, number, number, number, number, number];
  box: OcrBox;
  lineKey: string;
};
type ColoredRegion = { x: number; y: number; w: number; h: number };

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

async function recognizeTsv(worker: Awaited<ReturnType<typeof openOcr>>, image: Buffer) {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      worker.recognize(image, {}, { text: true, tsv: true }),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error('OCR timed out')), 30_000);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

function parseTsvFragments(
  tsv: string,
  scale: number,
  pageHeight: number,
  offsetX = 0,
  offsetY = 0,
): OcrFragment[] {
  return tsv.split('\n').flatMap(line => {
    const fields = line.trimEnd().split('\t');
    if (fields[0] !== '5' || !fields[11]?.trim()) return [];
    const [rawLeft, rawTop, width, height] = fields.slice(6, 10).map(Number);
    const left = rawLeft + offsetX;
    const top = rawTop + offsetY;
    return [{
      str: /\d/.test(fields[11]) && Number(fields[10]) < 65 ? '[unclear]' : fields[11],
      width: width / scale,
      transform: [1, 0, 0, 1, left / scale, (pageHeight - top - height) / scale],
      box: { left, top, right: left + width, bottom: top + height },
      lineKey: `${fields[2]}:${fields[3]}:${fields[4]}`,
    }];
  });
}

function detectColoredBoxes(px: Uint8ClampedArray, width: number, height: number): ColoredRegion[] {
  const cell = 16;
  const gw = Math.floor(width / cell);
  const gh = Math.floor(height / cell);
  if (gw < 4 || gh < 4) return [];

  const grid: ([number, number, number] | null)[] = new Array(gw * gh).fill(null);
  const sampleAt = (x: number, y: number) => {
    const i = (y * width + x) * 4;
    return [px[i], px[i + 1], px[i + 2]] as const;
  };
  for (let gy = 0; gy < gh; gy++) {
    for (let gx = 0; gx < gw; gx++) {
      const cx = gx * cell + 8;
      const cy = gy * cell + 8;
      const [r, g, b] = sampleAt(cx, cy);
      if (Math.min(r, g, b) >= 225) continue;
      let matching = 0;
      for (const [ox, oy] of [[-4, 0], [4, 0], [0, -4], [0, 4]]) {
        const [sr, sg, sb] = sampleAt(cx + ox, cy + oy);
        if (Math.abs(sr - r) + Math.abs(sg - g) + Math.abs(sb - b) <= 35) matching++;
      }
      if (matching >= 3) grid[gy * gw + gx] = [r, g, b];
    }
  }

  const seen = new Uint8Array(gw * gh);
  const regions: ColoredRegion[] = [];
  for (let sy = 0; sy < gh; sy++) {
    for (let sx = 0; sx < gw; sx++) {
      const start = sy * gw + sx;
      const seed = grid[start];
      if (seen[start] || !seed) continue;
      seen[start] = 1;
      const queue = [[sx, sy]];
      let minX = sx;
      let maxX = sx;
      let minY = sy;
      let maxY = sy;
      let count = 0;
      while (queue.length) {
        const [x, y] = queue.pop()!;
        count++;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        for (const [nx, ny] of [[x + 1, y], [x - 1, y], [x, y + 1], [x, y - 1]]) {
          if (nx < 0 || ny < 0 || nx >= gw || ny >= gh) continue;
          const next = ny * gw + nx;
          const color = grid[next];
          if (seen[next] || !color) continue;
          if (Math.abs(color[0] - seed[0]) + Math.abs(color[1] - seed[1]) + Math.abs(color[2] - seed[2]) <= 40) {
            seen[next] = 1;
            queue.push([nx, ny]);
          }
        }
      }
      const x = minX * cell + 4;
      const y = minY * cell + 4;
      const w = (maxX - minX + 1) * cell - 8;
      const h = (maxY - minY + 1) * cell - 8;
      if (count < 30 || w < 120 || h < 80 || w * h > width * height * 0.75) continue;

      let totalSamples = 0;
      let bgSamples = 0;
      let contrastSamples = 0;
      for (let py = y + 6; py < y + h - 6; py += 4) {
        for (let pxX = x + 6; pxX < x + w - 6; pxX += 4) {
          totalSamples++;
          const [r, g, b] = sampleAt(pxX, py);
          const diff = Math.abs(r - seed[0]) + Math.abs(g - seed[1]) + Math.abs(b - seed[2]);
          if (diff <= 45) bgSamples++;
          else if (diff >= 90) contrastSamples++;
        }
      }
      if (totalSamples > 0 && bgSamples / totalSamples >= 0.45 && contrastSamples >= 12) {
        regions.push({ x, y, w, h });
      }
    }
  }
  return regions.sort((a, b) => b.w * b.h - a.w * a.h).slice(0, 6);
}

function overlapsExisting(box: OcrBox, existing: OcrBox[]) {
  const cx = (box.left + box.right) / 2;
  const cy = (box.top + box.bottom) / 2;
  return existing.some(item => cx >= item.left - 4 && cx <= item.right + 4 && cy >= item.top - 4 && cy <= item.bottom + 4);
}

export async function recognizePageImage(
  rendered: Awaited<ReturnType<typeof renderPageImage>>,
  worker: Awaited<ReturnType<typeof openOcr>>,
) {
  const { image, scale, height: pageHeight } = rendered;
  const { data } = await recognizeTsv(worker, image);
  if (data.confidence < 55 || !data.tsv) return [];
  const fragments = parseTsvFragments(data.tsv, scale, pageHeight);

  // Tesseract's page layout pass can drop light or dark text inside solid colored cards.
  const img = await loadImage(image);
  const surface = createCanvas(img.width, img.height);
  const ctx = surface.getContext('2d');
  ctx.drawImage(img, 0, 0);
  const pixels = ctx.getImageData(0, 0, img.width, img.height).data;
  const regions = detectColoredBoxes(pixels, img.width, img.height);

  for (const region of regions) {
    const existingInside = fragments.filter(fragment => {
      const cx = (fragment.box.left + fragment.box.right) / 2;
      const cy = (fragment.box.top + fragment.box.bottom) / 2;
      return cx >= region.x && cx <= region.x + region.w && cy >= region.y && cy <= region.y + region.h;
    });
    if (existingInside.length >= 8) continue;

    const crop = createCanvas(region.w, region.h);
    crop.getContext('2d').drawImage(img, region.x, region.y, region.w, region.h, 0, 0, region.w, region.h);
    const cropResult = await recognizeTsv(worker, crop.toBuffer('image/png'));
    if (cropResult.data.confidence < 55 || !cropResult.data.tsv) continue;

    const existingBoxes = existingInside.map(item => item.box);
    for (const fragment of parseTsvFragments(cropResult.data.tsv, scale, pageHeight, region.x, region.y)) {
      if (!overlapsExisting(fragment.box, existingBoxes)) fragments.push(fragment);
    }
  }

  return fragments.map(({ str, width, transform }) => ({ str, width, transform }));
}

function groupTsvLines(fragments: OcrFragment[]): string {
  const lines = new Map<string, string[]>();
  for (const item of fragments) {
    const words = lines.get(item.lineKey) ?? [];
    words.push(item.str.trim());
    lines.set(item.lineKey, words);
  }
  return [...lines.values()]
    .map(words => words.filter(Boolean).join(' '))
    .filter(Boolean)
    .join(' | ');
}

/**
 * Extracts layout-preserving OCR lines for a scanned page, keeping text inside
 * solid colored cards grouped per card so side-by-side cards do not interleave.
 */
export async function ocrPageLines(
  rendered: Awaited<ReturnType<typeof renderPageImage>>,
  worker: Awaited<ReturnType<typeof openOcr>>,
  layoutFn: (fragments: { str: string; width: number; transform: number[] }[]) => { text: string; table: boolean }[],
): Promise<{ text: string; table: boolean }[]> {
  const { image, scale, height: pageHeight } = rendered;
  const { data } = await recognizeTsv(worker, image);
  if (data.confidence < 55 || !data.tsv) return [];
  const fullFragments = parseTsvFragments(data.tsv, scale, pageHeight);

  const img = await loadImage(image);
  const surface = createCanvas(img.width, img.height);
  const ctx = surface.getContext('2d');
  ctx.drawImage(img, 0, 0);
  const pixels = ctx.getImageData(0, 0, img.width, img.height).data;
  const regions = detectColoredBoxes(pixels, img.width, img.height).sort((a, b) => a.y - b.y || a.x - b.x);

  if (!regions.length) {
    return layoutFn(fullFragments.map(({ str, width, transform }) => ({ str, width, transform })));
  }

  const insideRegion = (box: OcrBox, region: ColoredRegion) => {
    const cx = (box.left + box.right) / 2;
    const cy = (box.top + box.bottom) / 2;
    return cx >= region.x - 4 && cx <= region.x + region.w + 4 && cy >= region.y - 4 && cy <= region.y + region.h + 4;
  };
  const outsideFragments = fullFragments.filter(item => !regions.some(region => insideRegion(item.box, region)));
  const lines = layoutFn(outsideFragments.map(({ str, width, transform }) => ({ str, width, transform })));

  for (const region of regions) {
    const crop = createCanvas(region.w, region.h);
    crop.getContext('2d').drawImage(img, region.x, region.y, region.w, region.h, 0, 0, region.w, region.h);
    const cropResult = await recognizeTsv(worker, crop.toBuffer('image/png'));
    if (cropResult.data.confidence >= 55 && cropResult.data.tsv) {
      const cardFragments = parseTsvFragments(cropResult.data.tsv, scale, pageHeight, region.x, region.y);
      const cardText = groupTsvLines(cardFragments);
      if (cardText) {
        lines.push({ text: cardText, table: false });
        continue;
      }
    }
    const fallbackInside = fullFragments.filter(item => insideRegion(item.box, region));
    const fallbackText = groupTsvLines(fallbackInside);
    if (fallbackText) lines.push({ text: fallbackText, table: false });
  }
  return lines;
}

export async function readScannedPage(page: PDFPageProxy, worker: Awaited<ReturnType<typeof openOcr>>) {
  return recognizePageImage(await renderPageImage(page, 2350), worker);
}
