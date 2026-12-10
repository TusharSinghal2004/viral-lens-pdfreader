'use client';

import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';

type Document = { id: string; name: string; version: string };
type Citation = Document & { page: number; quote: string; ocr?: boolean };
type Answer = { question: string; passages: Citation[] };

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch('/api/' + path, init);
  if (response.status === 204) return undefined as T;
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || 'Request failed.');
  return body as T;
}
const json = (body: unknown): RequestInit => ({
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});
const primary = 'rounded-lg bg-[#244737] px-4 py-2.5 text-sm font-semibold text-white hover:bg-[#365a48]';
const input = 'w-full rounded-lg border border-[#c7d0c3] bg-white px-3 py-2.5 text-[#1c3028]';
const sourceUrl = (citation: Citation) => `/api/documents/${citation.id}/file?version=${citation.version}#page=${citation.page}`;
const previewUrl = (citation: Citation) => `/api/documents/${citation.id}/pages/${citation.page}?version=${citation.version}`;

export default function Workspace() {
  const [documents, setDocuments] = useState<Document[] | null>(null);
  const [starting, setStarting] = useState(true);
  const [mode, setMode] = useState('signup');
  const [error, setError] = useState('');
  const [pending, setPending] = useState('');
  const [question, setQuestion] = useState('');
  const [selection, setSelection] = useState('');
  const [answers, setAnswers] = useState<Answer[]>([]);
  const [citation, setCitation] = useState<Citation | null>(null);
  const [previewFailed, setPreviewFailed] = useState(false);
  const [remove, setRemove] = useState<Document | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const replacing = useRef('');
  const latestAnswer = useRef<HTMLDivElement>(null);

  useEffect(() => {
    api<Document[]>('documents').then(setDocuments, () => {}).finally(() => setStarting(false));
  }, []);
  useEffect(() => {
    if (answers.length) latestAnswer.current?.scrollIntoView({ block: 'nearest' });
  }, [answers]);

  async function perform(label: string, action: () => Promise<void>) {
    setError('');
    setPending(label);
    try { await action(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'Something went wrong.'); }
    finally { setPending(''); }
  }
  function signIn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(event.currentTarget));
    void perform('Signing in…', async () => {
      await api(mode, json(data));
      setDocuments(await api('documents'));
    });
  }
  function choose(id = '') {
    replacing.current = id;
    picker.current?.click();
  }
  function invalidate(id: string) {
    setAnswers(current => current.filter(answer => !answer.passages.some(passage => passage.id === id)));
    setCitation(current => current?.id === id ? null : current);
  }
  function upload(file: File) {
    const id = replacing.current;
    const body = new FormData();
    body.append('pdf', file);
    void perform(id ? 'Indexing replacement…' : 'Indexing PDF…', async () => {
      const doc = await api<Document>(id ? 'documents/' + id : 'documents', { method: id ? 'PUT' : 'POST', body });
      if (id) invalidate(id);
      setDocuments(current => id ? (current ?? []).map(item => item.id === id ? doc : item) : [doc, ...(current ?? [])]);
    });
  }
  function ask(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const asked = question.trim();
    if (!asked) return;
    void perform('Searching your PDFs…', async () => {
      const result = await api<{ passages: Citation[] }>('chat', json({ question: asked, documentId: selection || undefined }));
      setAnswers(current => [...current, { question: asked, passages: result.passages }]);
      setQuestion('');
    });
  }
  if (starting) return <main className="p-8">Opening your workspace…</main>;
  if (!documents) return <main className="grid min-h-screen place-items-center p-6">
    <section className="w-full max-w-md rounded-2xl border border-[#d6ded2] bg-white p-8 shadow-sm">
      <div className="mb-8 text-sm font-bold tracking-wide">ViralLens</div>
      <h1 className="text-3xl font-semibold">{mode === 'signup' ? 'Create your workspace' : 'Welcome back'}</h1>
      <p className="mt-2 text-sm text-[#52655a]">Search your private PDFs and check the original evidence.</p>
      <form onSubmit={signIn} className="mt-6 space-y-4">
        <label className="block text-sm font-medium">Email<input className={input + ' mt-1'} name="email" type="email" autoComplete="email" required /></label>
        <label className="block text-sm font-medium">Password<input className={input + ' mt-1'} name="password" type="password" minLength={10} maxLength={128} autoComplete={mode === 'signup' ? 'new-password' : 'current-password'} required /></label>
        {error && <p role="alert" className="text-sm text-red-800">{error}</p>}
        <button disabled={!!pending} className={primary + ' w-full'}>{pending || (mode === 'signup' ? 'Create account' : 'Sign in')}</button>
      </form>
      <button className="mt-5 text-sm underline" onClick={() => { setMode(mode === 'signup' ? 'login' : 'signup'); setError(''); }}>
        {mode === 'signup' ? 'Already registered? Sign in' : 'New here? Create an account'}
      </button>
    </section>
  </main>;

  return <main className="mx-auto min-h-screen max-w-[1500px] p-4 md:p-7">
    <header className="mb-5 flex items-center justify-between border-b border-[#c7d0c3] pb-4">
      <div><p className="text-sm font-bold">ViralLens</p><h1 className="text-2xl font-semibold">Document workspace</h1></div>
      <button className="text-sm underline" disabled={!!pending} onClick={() => void perform('Signing out…', async () => {
        await api('logout', { method: 'POST' }); setDocuments(null); setAnswers([]); setCitation(null); setQuestion(''); setSelection('');
      })}>Sign out</button>
    </header>
    {error && <p role="alert" className="mb-4 rounded-lg bg-red-50 p-3 text-red-800">{error}</p>}
    {pending && <p role="status" className="mb-4 text-sm">{pending}</p>}
    <div className={`grid items-start gap-4 md:grid-cols-[16rem_minmax(0,1fr)] ${citation ? 'xl:grid-cols-[16rem_minmax(0,1fr)_minmax(24rem,1fr)]' : ''}`}>
      <aside className="rounded-xl border border-[#d6ded2] bg-white p-4">
        <div className="flex items-center justify-between gap-2"><h2 className="font-semibold">Documents</h2><button className={primary} disabled={!!pending} onClick={() => choose()}>Upload PDF</button></div>
        <input ref={picker} type="file" accept="application/pdf,.pdf" hidden onChange={event => {
          const file = event.target.files?.[0]; event.target.value = ''; if (file) upload(file);
        }} />
        {!documents.length && <p className="mt-4 text-sm text-[#52655a]">Upload a PDF up to 15 MB. Scans take longer to process.</p>}
        <ul className="mt-3 divide-y divide-[#e3e9e0]">
          {documents.map(doc => <li key={doc.id} className="py-3"><p title={doc.name} className="truncate text-sm font-medium">{doc.name}</p>
            <div className="mt-2 flex gap-3 text-xs">
              <button className="underline" disabled={!!pending} onClick={() => choose(doc.id)}>Replace</button>
              <button className="text-red-800 underline" disabled={!!pending} onClick={() => setRemove(doc)}>Delete</button>
            </div>
          </li>)}
        </ul>
      </aside>
      <section className="flex min-h-[30rem] flex-col rounded-xl border border-[#d6ded2] bg-white p-5">
        <h2 className="text-lg font-semibold">Ask your documents</h2>
        <div className="my-4 max-h-[56vh] flex-1 space-y-5 overflow-y-auto">
          {!answers.length && <p className="text-sm text-[#52655a]">Ask a specific question and inspect the matching passages.</p>}
          {answers.map((answer, i) => <article key={i} ref={i === answers.length - 1 ? latestAnswer : undefined}>
            <h3 className="rounded-lg bg-[#edf3ea] p-3 text-sm font-semibold">{answer.question}</h3>
            {answer.passages.length ? <ul className="mt-2 space-y-3">{answer.passages.map((source, j) => <li key={j} className="border-l-2 border-[#88a393] pl-3">
              <blockquote className="whitespace-pre-line break-words text-sm leading-relaxed">{source.quote}</blockquote>
              <button className="mt-1 max-w-full truncate text-left text-xs font-semibold underline" onClick={() => { setPreviewFailed(false); setCitation(source); }}>{source.name} · Page {source.page}{source.ocr ? ' · OCR' : ''}</button>
            </li>)}</ul> : <p className="mt-3 text-sm">I couldn’t find a matching passage. Try the exact term used in your PDF or broaden the document selection.</p>}
          </article>)}
        </div>
        <form onSubmit={ask} className="space-y-2">
          <label className="flex items-center gap-2 text-sm">Search in <select className="max-w-[70%] rounded border border-[#c7d0c3] px-2 py-1" value={selection} onChange={event => setSelection(event.target.value)}>
            <option value="">All documents</option>{documents.map(doc => <option key={doc.id} value={doc.id}>{doc.name}</option>)}
          </select></label>
          <div className="flex gap-2"><input aria-label="Your question" className={input} placeholder="What would you like to find?" value={question} onChange={event => setQuestion(event.target.value)} maxLength={1000} required />
            <button disabled={!!pending || !documents.length} className={primary}>Ask</button></div>
        </form>
      </section>
      {citation && <aside className="rounded-xl border border-[#d6ded2] bg-white p-4 md:col-span-2 xl:col-span-1">
        <div className="flex items-start justify-between gap-3"><div className="min-w-0"><h2 className="truncate font-semibold">{citation.name}</h2><p className="text-sm">Page {citation.page}</p></div><button className="text-sm underline" onClick={() => setCitation(null)}>Close</button></div>
        {citation.ocr && <p className="mt-2 text-sm">This excerpt was read from a scan. Check numbers and names on the original page.</p>}
        <a className="my-3 block text-sm underline" href={sourceUrl(citation)} target="_blank" rel="noreferrer">Open PDF page in a new tab</a>
        {previewFailed ? <p className="text-sm" role="status">Preview unavailable. Use the link above to open the original PDF.</p> :
          <div className="max-h-[55vh] overflow-auto rounded border border-[#d6ded2]">
            {/* This image comes from a private API that checks the session. */}
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img key={previewUrl(citation)} className="block w-full" alt={`Source PDF, page ${citation.page}`} src={previewUrl(citation)} onError={() => setPreviewFailed(true)} />
          </div>}
      </aside>}
    </div>
    {remove && <div className="fixed inset-0 grid place-items-center bg-black/35 p-4"><section role="dialog" aria-modal="true" aria-labelledby="delete-title" className="w-full max-w-sm rounded-xl bg-white p-5">
      <h2 id="delete-title" className="font-semibold">Delete this document?</h2>
      <p className="my-3 break-words text-sm">{remove.name} and its indexed passages will be removed.</p>
      <div className="flex justify-end gap-3">
        <button autoFocus onClick={() => setRemove(null)} className="px-2 text-sm">Cancel</button>
        <button className="rounded-lg bg-red-800 px-4 py-2 text-sm text-white" onClick={() => {
          const id = remove.id; setRemove(null);
          void perform('Deleting PDF…', async () => {
            await api('documents/' + id, { method: 'DELETE' });
            invalidate(id); setDocuments(current => current?.filter(doc => doc.id !== id) ?? []);
            if (selection === id) setSelection('');
          });
        }}>Delete PDF</button>
      </div>
    </section></div>}
  </main>;
}
