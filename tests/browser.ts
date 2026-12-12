import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright-core';
import { MAX_UPLOAD_MB } from '../upload-limits.ts';

const origin = process.env.TEST_APP_URL ?? 'http://localhost:3000';
const screenshots = process.env.DEMO_FRAMES;
if (screenshots) await mkdir(screenshots, { recursive: true });
const browser = await chromium.launch({ channel: process.env.TEST_BROWSER_CHANNEL ?? 'msedge', headless: true });

function policy(amount: number, padded = false) {
  const draw = (line: string, x: number, y: number) => `BT /F1 14 Tf ${x} ${y} Td (${line}) Tj ET`;
  const table = [
    draw('Program', 72, 675), draw('Fee USD', 280, 675),
    draw('Falcon', 72, 650), draw(String(amount), 280, 650),
    draw('Kestrel', 72, 625), draw('195', 280, 625),
    draw('Osprey', 72, 600), draw('245', 280, 600),
  ].join('\n');
  const streams = [draw('Travel policy handbook', 72, 700) + (padded ? ' '.repeat(11 * 1024 * 1024) : ''),
    draw('Program fee schedule', 72, 720) + '\n' + table];
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [4 0 R 6 0 R] /Count 2 >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    ...streams.flatMap((stream, i) => [
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`,
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    ]),
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((object, i) => {
    const offset = pdf.length;
    pdf += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return String(offset).padStart(10, '0') + ' 00000 n \n';
  });
  return Buffer.from(pdf + `xref\n0 8\n0000000000 65535 f \n${offsets.join('')}trailer\n<< /Size 8 /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`);
}

try {
  const owner = await browser.newContext({ viewport: { width: 1440, height: 810 } });
  const guest = await browser.newContext({ viewport: { width: 1440, height: 810 } });
  const page = await owner.newPage();
  const other = await guest.newPage();
  const password = 'demo-workspace-password';
  const stamp = Date.now();
  const email = `reviewer-${stamp}@example.org`;
  const capture = async (name: string) => {
    if (screenshots) await page.screenshot({ path: `${screenshots}/${name}.png` });
  };
  await page.goto(origin);
  await page.getByRole('heading', { name: 'Create your workspace' }).waitFor();
  await capture('01-signup');

  async function signUp(tab: typeof page, address: string) {
    await tab.getByLabel('Email').fill(address);
    await tab.getByLabel('Password').fill(password);
    await tab.getByRole('button', { name: 'Create account' }).click();
    await tab.getByRole('heading', { name: 'Document workspace' }).waitFor();
  }
  async function upload(button: string, amount: number) {
    const picker = page.waitForEvent('filechooser');
    const completed = page.waitForResponse(response => response.url().startsWith(origin + '/api/documents') &&
      response.request().method() === (button === 'Replace' ? 'PUT' : 'POST'));
    await page.getByRole('button', { name: button, exact: true }).click();
    await (await picker).setFiles({ name: 'travel-policy.pdf', mimeType: 'application/pdf', buffer: policy(amount, button === 'Upload PDF') });
    const response = await completed;
    assert.equal(response.status(), button === 'Replace' ? 200 : 201, await response.text());
    await page.getByRole('status').waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: 'Replace', exact: true }).waitFor();
  }
  async function ask(question: string) {
    await page.getByRole('textbox', { name: 'Your question' }).fill(question);
    await page.getByRole('button', { name: 'Ask', exact: true }).click();
  }
  await signUp(page, email);
  await upload('Upload PDF', 125);
  await ask('What is the Falcon price?');
  await page.getByText(/Program: Falcon.*Fee USD: 125/).waitFor();
  await page.getByRole('button', { name: /travel-policy.pdf · Page 2/ }).click();
  const source = page.getByRole('link', { name: 'Open PDF page in a new tab' });
  const oldSource = new URL((await source.getAttribute('href'))!, origin);
  assert.equal(oldSource.hash, '#page=2');
  const original = await owner.request.get(oldSource.href);
  assert.equal(original.status(), 200);
  assert.equal((await original.body()).subarray(0, 5).toString(), '%PDF-');
  const image = page.getByRole('img', { name: 'Source PDF, page 2' });
  await image.waitFor();
  await page.waitForFunction(() => [...document.images].some(img => img.alt === 'Source PDF, page 2' && img.naturalWidth > 0));
  const oldPreview = new URL((await image.getAttribute('src'))!, origin);
  await capture('02-citation');

  await other.goto(origin);
  await signUp(other, `second-${stamp}@example.org`);
  assert.equal((await guest.request.get(oldSource.href)).status(), 404);
  assert.equal((await guest.request.get(oldPreview.href)).status(), 404);
  const leaked = await guest.request.post(origin + '/api/chat', { data: { question: 'What is the Falcon price?' } });
  assert.equal((await leaked.json()).status, 'insufficient');

  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await ask('What is the baggage refund?');
  await page.getByText(/I couldn’t find a matching passage|do not (?:appear to )?contain|don't (?:appear to )?contain|no (?:matching|relevant|specific) (?:passage|details|information)|not mention|unable to find/i).waitFor();
  await capture('03-abstention');

  await upload('Replace', 180);
  assert.equal((await owner.request.get(oldSource.href)).status(), 404);
  assert.equal((await owner.request.get(oldPreview.href)).status(), 404);
  await ask('What is the Falcon price?');
  await page.getByText(/Program: Falcon.*Fee USD: 180/).waitFor();
  assert.equal(await page.getByText(/Fee USD: 125/).count(), 0);
  await capture('04-replacement');

  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await page.getByRole('button', { name: 'Delete PDF', exact: true }).click();
  await page.getByText(new RegExp(`Upload a PDF up to ${MAX_UPLOAD_MB} MB`)).waitFor();
  assert.equal(await page.getByText(/Fee USD: 180/).count(), 0);
  await capture('05-deletion');
  const deleted = await owner.request.post(origin + '/api/chat', { data: { question: 'What is the Falcon price?' } });
  assert.equal((await deleted.json()).status, 'insufficient');
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.getByRole('button', { name: 'Already registered? Sign in' }).click();
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('heading', { name: 'Document workspace' }).waitFor();
  console.log('Browser verification passed: signup, private upload, cited table answer, abstention, ownership, replacement, deletion, and sign-in.');
} finally {
  await browser.close();
}
