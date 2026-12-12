'use client';

import { Fragment, useEffect, useRef, useState } from 'react';
import type { DragEvent, FormEvent } from 'react';
import { MAX_UPLOAD_MB } from '../upload-limits.ts';

type Document = { id: string; name: string; version: string };
type Citation = Document & { page: number; quote: string; ocr?: boolean; score?: number };
type Capabilities = {
  llmConfigured: boolean;
  provider: 'gemini' | 'openai-compatible' | null;
  model: string | null;
  embeddingModel: string;
};
type UploadProgress = {
  phase: 'parsing' | 'ocr' | 'embedding' | 'saving' | 'done' | 'error';
  processedPages: number;
  totalPages: number;
  scanPages: number;
  embeddedChunks: number;
  totalChunks: number;
};
type Answer = {
  id: string;
  question: string;
  time: string;
  status: 'streaming' | 'answer' | 'evidence' | 'chat' | 'insufficient';
  phase?: 'thinking' | 'searching';
  answer: string | null;
  displayedChars: number;
  model: string | null;
  notice?: string;
  passages: Citation[];
};
type ChatReplyPayload = {
  status: 'answer' | 'evidence' | 'chat' | 'insufficient';
  answer: string | null;
  model: string | null;
  notice?: string;
  passages: Citation[];
};

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch('/api/' + path, init);
  if (response.status === 204) return undefined as T;
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new Error(body?.error || `The server couldn't complete the request (HTTP ${response.status}). Please try again.`);
  if (body === null) throw new Error('The server returned an unexpected response. Please try again.');
  return body as T;
}

const json = (body: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

const primaryButton =
  'inline-flex items-center justify-center gap-1.5 rounded-lg bg-black px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-neutral-800 active:bg-neutral-900';
const secondaryButton =
  'inline-flex items-center justify-center gap-1.5 rounded-lg border border-neutral-300 bg-white px-3 py-1.5 text-xs font-medium text-neutral-900 transition-colors hover:border-black hover:bg-neutral-50';
const inputField =
  'w-full rounded-lg border border-neutral-300 bg-white px-3.5 py-2.5 text-sm text-black placeholder:text-neutral-400 transition-colors focus:border-black focus:outline-none';

const sourceUrl = (citation: Citation) => `/api/documents/${citation.id}/file?version=${citation.version}#page=${citation.page}`;
const previewUrl = (citation: Citation) => `/api/documents/${citation.id}/pages/${citation.page}?version=${citation.version}`;
const nowLabel = () => new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

function validateAuthEmail(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return 'Enter your email address.';
  if (/[A-Z]/.test(trimmed)) return 'Email cannot contain uppercase letters.';
  if (trimmed.length > 254 || !/^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/.test(trimmed)) {
    return 'Enter a valid lowercase email address.';
  }
  return '';
}

function evaluatePasswordStrength(password: string) {
  const lengthValid = password.length >= 10 && password.length <= 128;
  const hasLower = /[a-z]/.test(password);
  const hasUpper = /[A-Z]/.test(password);
  const hasNumber = /[0-9]/.test(password);
  const hasSymbol = /[^A-Za-z0-9]/.test(password);
  const checks = [
    { label: '10–128 characters', met: lengthValid },
    { label: 'Lowercase (a–z)', met: hasLower },
    { label: 'Uppercase (A–Z)', met: hasUpper },
    { label: 'Number (0–9)', met: hasNumber },
    { label: 'Symbol (!@#$…)', met: hasSymbol },
  ];
  if (!password.length) {
    return { level: 0, label: 'Not entered', barClass: 'bg-neutral-200', textClass: 'text-neutral-500', checks };
  }
  if (!lengthValid) {
    return {
      level: 1,
      label: password.length > 128 ? 'Too long' : 'Too short',
      barClass: 'bg-red-500',
      textClass: 'text-red-700',
      checks,
    };
  }
  const variety = [hasLower, hasUpper, hasNumber, hasSymbol].filter(Boolean).length;
  const score = variety + (password.length >= 14 ? 1 : 0);
  if (score <= 2) {
    return { level: 2, label: 'Weak', barClass: 'bg-red-500', textClass: 'text-red-700', checks };
  }
  if (score === 3) {
    return { level: 2, label: 'Fair', barClass: 'bg-amber-500', textClass: 'text-amber-700', checks };
  }
  if (score === 4) {
    return { level: 3, label: 'Good', barClass: 'bg-emerald-500', textClass: 'text-emerald-700', checks };
  }
  return { level: 4, label: 'Strong', barClass: 'bg-emerald-600', textClass: 'text-emerald-800', checks };
}

function BrandMark() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" className="h-5 w-5 shrink-0" fill="none">
      <rect x="2" y="2" width="20" height="20" rx="4" fill="#000000" />
      <path d="M7.5 8h5.5M7.5 12h4M7.5 16h3" stroke="#ffffff" strokeWidth="1.6" strokeLinecap="round" />
      <circle cx="15.5" cy="14.5" r="2.75" stroke="#ffffff" strokeWidth="1.6" />
      <path d="M17.5 16.5L19 18" stroke="#ffffff" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}

function DocumentIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 20 20" className="h-4 w-4 shrink-0 text-neutral-500" fill="none">
      <path
        d="M5.5 2.75h6.25l3.75 3.75v10.75a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1V3.75a1 1 0 0 1 1-1Z"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinejoin="round"
      />
      <path d="M11.5 2.75v4h4" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
    </svg>
  );
}

function ExternalIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 16 16" className="h-3.5 w-3.5 shrink-0" fill="none">
      <path d="M6.5 3.5H3.5v9h9v-3M9.5 2.5h4v4M13.5 2.5L7 9" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function renderInline(
  text: string,
  passages: Citation[],
  onOpenCitation: (citation: Citation) => void,
) {
  const tokens = text.split(/(\*\*[^*]+\*\*|`[^`]+`|\[\d+(?:\s*,\s*\d+)*\])/g);
  return tokens.map((token, idx) => {
    if (!token) return null;
    if (token.startsWith('**') && token.endsWith('**') && token.length > 4) {
      return (
        <strong key={idx} className="font-semibold text-black">
          {token.slice(2, -2)}
        </strong>
      );
    }
    if (token.startsWith('`') && token.endsWith('`') && token.length > 2) {
      return (
        <code key={idx} className="rounded border border-neutral-200 bg-neutral-100 px-1 py-0.5 font-mono text-[12px] text-black">
          {token.slice(1, -1)}
        </code>
      );
    }
    if (/^\[\d+(?:\s*,\s*\d+)*\]$/.test(token)) {
      const nums = token.slice(1, -1).split(',').map(part => Number(part.trim()));
      return (
        <span key={idx} className="inline-flex items-center gap-1 align-baseline">
          {nums.map((num, j) => {
            const target = passages[num - 1];
            if (!target) return <span key={j}>[{num}]</span>;
            return (
              <button
                key={j}
                type="button"
                title={`${target.name} · Page ${target.page}`}
                onClick={() => onOpenCitation(target)}
                className="mx-0.5 inline-flex items-center rounded border border-neutral-300 bg-neutral-100 px-1.5 py-0 text-[11px] font-semibold tabular-nums text-black transition-colors hover:border-black hover:bg-black hover:text-white"
              >
                {num}
              </button>
            );
          })}
        </span>
      );
    }
    return <Fragment key={idx}>{token}</Fragment>;
  });
}

function FormattedAnswer({
  text,
  passages,
  streaming,
  onOpenCitation,
}: {
  text: string;
  passages: Citation[];
  streaming?: boolean;
  onOpenCitation: (citation: Citation) => void;
}) {
  const blocks = text.trimStart().split(/\n{2,}/);
  return (
    <div className="space-y-2.5 text-sm leading-relaxed text-neutral-900">
      {blocks.map((block, i) => {
        const isLast = i === blocks.length - 1;
        const lines = block.split('\n').map(line => line.trim()).filter(Boolean);
        if (lines.length && lines.every(line => /^[-*]\s+/.test(line))) {
          return (
            <ul key={i} className="list-disc space-y-1 pl-5">
              {lines.map((line, j) => (
                <li key={j}>
                  {renderInline(line.replace(/^[-*]\s+/, ''), passages, onOpenCitation)}
                  {streaming && isLast && j === lines.length - 1 && <span aria-hidden="true" className="stream-caret" />}
                </li>
              ))}
            </ul>
          );
        }
        if (lines.length && lines.every(line => /^\d+\.\s+/.test(line))) {
          return (
            <ol key={i} className="list-decimal space-y-1 pl-5">
              {lines.map((line, j) => (
                <li key={j}>
                  {renderInline(line.replace(/^\d+\.\s+/, ''), passages, onOpenCitation)}
                  {streaming && isLast && j === lines.length - 1 && <span aria-hidden="true" className="stream-caret" />}
                </li>
              ))}
            </ol>
          );
        }
        return (
          <p key={i} className="whitespace-pre-line">
            {renderInline(block, passages, onOpenCitation)}
            {streaming && isLast && <span aria-hidden="true" className="stream-caret" />}
          </p>
        );
      })}
    </div>
  );
}

function formatProgress(label: string, progress: UploadProgress | null): { text: string; percent: number | null } {
  if (!progress) return { text: label, percent: null };
  if (progress.phase === 'parsing' && progress.totalPages > 0) {
    const pct = Math.min(60, Math.round((progress.processedPages / progress.totalPages) * 60));
    return { text: `Reading pages (${progress.processedPages}/${progress.totalPages})…`, percent: pct };
  }
  if (progress.phase === 'ocr' && progress.totalPages > 0) {
    const pct = Math.min(70, Math.round((progress.processedPages / progress.totalPages) * 70));
    return {
      text: `Running OCR on page ${progress.processedPages} of ${progress.totalPages} (${progress.scanPages} scanned)…`,
      percent: pct,
    };
  }
  if (progress.phase === 'embedding' && progress.totalChunks > 0) {
    const pct = 70 + Math.round((progress.embeddedChunks / progress.totalChunks) * 25);
    return {
      text: `Creating sentence-transformer vectors (${progress.embeddedChunks}/${progress.totalChunks} chunks)…`,
      percent: pct,
    };
  }
  if (progress.phase === 'saving') return { text: 'Saving to your vector database…', percent: 97 };
  return { text: label, percent: null };
}

export default function Workspace() {
  const [documents, setDocuments] = useState<Document[] | null>(null);
  const [capabilities, setCapabilities] = useState<Capabilities | null>(null);
  const [starting, setStarting] = useState(true);
  const [mode, setMode] = useState<'signup' | 'login'>('signup');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [emailTouched, setEmailTouched] = useState(false);
  const [authSubmitted, setAuthSubmitted] = useState(false);
  const [error, setError] = useState('');
  const [errorShakeKey, setErrorShakeKey] = useState(0);
  const [pending, setPending] = useState('');
  const [chatting, setChatting] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<UploadProgress | null>(null);
  const [question, setQuestion] = useState('');
  const [selection, setSelection] = useState('');
  const [answers, setAnswers] = useState<Answer[]>([]);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [citation, setCitation] = useState<Citation | null>(null);
  const [previewFailed, setPreviewFailed] = useState(false);
  const [previewLoaded, setPreviewLoaded] = useState(false);
  const [zoomed, setZoomed] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [remove, setRemove] = useState<Document | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const replacing = useRef('');
  const chatFeed = useRef<HTMLDivElement>(null);

  useEffect(() => {
    Promise.all([api<Document[]>('documents'), api<Capabilities>('capabilities')])
      .then(([docs, caps]) => {
        setDocuments(docs);
        setCapabilities(caps);
      }, () => {})
      .finally(() => setStarting(false));
  }, []);

  // Smoothly animate buffered characters so streamed answers reveal word-by-word.
  const needsReveal = answers.some(item => item.answer !== null && item.displayedChars < item.answer.length);
  useEffect(() => {
    if (!needsReveal) return;
    const timer = window.setInterval(() => {
      setAnswers(current =>
        current.map(item => {
          if (item.answer === null || item.displayedChars >= item.answer.length) return item;
          const remaining = item.answer.length - item.displayedChars;
          const step = Math.max(2, Math.min(18, Math.ceil(remaining / 7)));
          return { ...item, displayedChars: Math.min(item.answer.length, item.displayedChars + step) };
        }),
      );
    }, 18);
    return () => window.clearInterval(timer);
  }, [needsReveal]);

  // Keep WhatsApp feed scrolled to the latest bubble while messages and streams update.
  useEffect(() => {
    const node = chatFeed.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [answers]);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== 'Escape') return;
      if (remove) setRemove(null);
      else if (citation) setCitation(null);
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [remove, citation]);

  function triggerError(message: string) {
    setError(message);
    setErrorShakeKey(current => current + 1);
  }

  async function perform(label: string, action: () => Promise<void>) {
    setError('');
    setPending(label);
    try {
      await action();
    } catch (cause) {
      triggerError(cause instanceof Error ? cause.message : 'Something went wrong.');
    } finally {
      setPending('');
    }
  }

  function signIn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setAuthSubmitted(true);
    setEmailTouched(true);
    const emailError = validateAuthEmail(email);
    if (emailError) {
      triggerError(emailError);
      return;
    }
    if (password.length < 10 || password.length > 128) {
      triggerError('Password must be between 10 and 128 characters.');
      return;
    }
    void perform('Signing in…', async () => {
      await api(mode, json({ email: email.trim(), password }));
      const [docs, caps] = await Promise.all([api<Document[]>('documents'), api<Capabilities>('capabilities')]);
      setPassword('');
      setAuthSubmitted(false);
      setEmailTouched(false);
      setDocuments(docs);
      setCapabilities(caps);
    });
  }

  function choose(id = '') {
    replacing.current = id;
    picker.current?.click();
  }

  function invalidate(id: string) {
    setAnswers(current => current.filter(answer => !answer.passages.some(passage => passage.id === id)));
    setCitation(current => (current?.id === id ? null : current));
  }

  function upload(file: File) {
    if (file.size > MAX_UPLOAD_MB * 1024 * 1024) {
      setError(`Choose a PDF up to ${MAX_UPLOAD_MB} MB.`);
      return;
    }
    const id = replacing.current;
    const progressId = typeof crypto?.randomUUID === 'function' ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const body = new FormData();
    body.append('pdf', file);
    void perform(id ? 'Indexing replacement…' : 'Indexing PDF…', async () => {
      setUploadProgress(null);
      const timer = window.setInterval(() => {
        void fetch(`/api/uploads/${progressId}`)
          .then(res => (res.ok ? res.json() : null))
          .then((data: UploadProgress | null) => {
            if (data) setUploadProgress(data);
          })
          .catch(() => {});
      }, 450);
      try {
        const endpoint = `${id ? 'documents/' + id : 'documents'}?progressId=${encodeURIComponent(progressId)}`;
        const doc = await api<Document>(endpoint, { method: id ? 'PUT' : 'POST', body });
        if (id) invalidate(id);
        setDocuments(current => (id ? (current ?? []).map(item => (item.id === id ? doc : item)) : [doc, ...(current ?? [])]));
      } finally {
        window.clearInterval(timer);
        setUploadProgress(null);
      }
    });
  }

  function handleDrop(event: DragEvent<HTMLElement>) {
    event.preventDefault();
    setDragging(false);
    if (pending) return;
    const file = event.dataTransfer.files?.[0];
    if (!file) return;
    if (file.type && file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf')) {
      setError('Choose a PDF file.');
      return;
    }
    replacing.current = '';
    upload(file);
  }

  async function submitQuestion(rawQuestion: string) {
    const asked = rawQuestion.trim();
    if (!asked || pending || chatting) return;

    const history = answers.slice(-4).flatMap(item => [
      { role: 'user' as const, content: item.question },
      {
        role: 'assistant' as const,
        content: item.answer || item.passages.map(passage => passage.quote).join('\n').slice(0, 800) || 'No matching passages found.',
      },
    ]);

    const turnId = typeof crypto?.randomUUID === 'function' ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const time = nowLabel();
    setError('');
    setQuestion('');
    setChatting(true);
    setAnswers(current => [
      ...current,
      {
        id: turnId,
        question: asked,
        time,
        status: 'streaming',
        phase: 'thinking',
        answer: null,
        displayedChars: 0,
        model: null,
        passages: [],
      },
    ]);

    try {
      const response = await fetch('/api/chat?stream=1', json({ question: asked, documentId: selection || undefined, history }));
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        throw new Error(body?.error || `The server couldn't complete the request (HTTP ${response.status}). Please try again.`);
      }
      const contentType = response.headers.get('content-type') || '';
      if (!contentType.includes('text/event-stream') || !response.body) {
        const result = (await response.json()) as ChatReplyPayload;
        setAnswers(current =>
          current.map(item => (item.id === turnId ? { ...item, ...result, displayedChars: 0 } : item)),
        );
        return;
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let currentEvent = 'message';
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.trim()) {
            currentEvent = 'message';
            continue;
          }
          if (line.startsWith('event:')) {
            currentEvent = line.slice(6).trim();
            continue;
          }
          if (!line.startsWith('data:')) continue;
          const payload = JSON.parse(line.slice(5).trim()) as Record<string, unknown>;
          if (currentEvent === 'phase') {
            const phase = payload.phase === 'searching' ? 'searching' : 'thinking';
            setAnswers(current =>
              current.map(item => (item.id === turnId ? { ...item, phase } : item)),
            );
          } else if (currentEvent === 'delta' && typeof payload.text === 'string') {
            const chunk = payload.text;
            setAnswers(current =>
              current.map(item =>
                item.id === turnId ? { ...item, answer: (item.answer ?? '') + chunk } : item,
              ),
            );
          } else if (currentEvent === 'done') {
            const finalReply = payload as unknown as ChatReplyPayload;
            setAnswers(current =>
              current.map(item =>
                item.id === turnId
                  ? {
                      ...item,
                      status: finalReply.status,
                      answer: finalReply.answer,
                      model: finalReply.model,
                      notice: finalReply.notice,
                      passages: finalReply.passages,
                    }
                  : item,
              ),
            );
          } else if (currentEvent === 'error') {
            throw new Error(typeof payload.error === 'string' ? payload.error : 'The request could not be completed.');
          }
        }
      }
    } catch (cause) {
      setAnswers(current => current.filter(item => item.id !== turnId));
      setError(cause instanceof Error ? cause.message : 'Something went wrong.');
    } finally {
      setChatting(false);
    }
  }

  function ask(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void submitQuestion(question);
  }

  function openCitation(source: Citation) {
    setPreviewFailed(false);
    setPreviewLoaded(false);
    setZoomed(false);
    setCitation(source);
  }

  function copyAnswer(item: Answer) {
    const text = item.answer || item.passages.map(source => `${source.quote} (${source.name}, p. ${source.page})`).join('\n\n');
    if (!text) return;
    void navigator.clipboard?.writeText(text).then(() => {
      setCopiedId(item.id);
      window.setTimeout(() => setCopiedId(current => (current === item.id ? null : current)), 1600);
    });
  }

  if (starting) {
    return (
      <main className="grid min-h-screen place-items-center bg-[#fafafa] p-8">
        <div className="flex items-center gap-3 text-sm font-medium text-neutral-700">
          <BrandMark />
          <span>Opening your workspace…</span>
        </div>
      </main>
    );
  }

  if (!documents) {
    const hasUppercaseEmail = /[A-Z]/.test(email);
    const inlineEmailError = hasUppercaseEmail
      ? 'Email cannot contain uppercase letters.'
      : emailTouched || authSubmitted
        ? validateAuthEmail(email)
        : '';
    const strength = evaluatePasswordStrength(password);

    return (
      <main className="mono-grid-bg grid min-h-screen place-items-center p-6">
        {error && (
          <div className="pointer-events-none fixed inset-x-0 top-5 z-50 flex justify-center px-4">
            <div
              key={errorShakeKey}
              role="alert"
              className="animate-popup-shake pointer-events-auto flex w-full max-w-md items-start justify-between gap-3 rounded-xl border border-red-600 bg-white px-4 py-3 text-sm text-neutral-900 shadow-[0_18px_40px_-16px_rgba(0,0,0,0.28)]"
            >
              <div className="flex items-start gap-2.5">
                <span aria-hidden="true" className="mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-red-600 text-[11px] font-bold text-white">
                  !
                </span>
                <span className="font-medium text-neutral-900">{error}</span>
              </div>
              <button
                type="button"
                aria-label="Dismiss error"
                className="rounded px-1.5 py-0.5 text-xs font-semibold text-neutral-500 transition-colors hover:bg-neutral-100 hover:text-black"
                onClick={() => setError('')}
              >
                ×
              </button>
            </div>
          </div>
        )}

        <section className="w-full max-w-[28rem] rounded-2xl border border-neutral-200 bg-white p-8 shadow-[0_20px_50px_-24px_rgba(0,0,0,0.18)]">
          <div className="mb-8 flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <BrandMark />
              <span className="text-sm font-semibold tracking-tight text-black">ViralLens</span>
            </div>
            <span className="rounded-full border border-neutral-200 bg-neutral-50 px-2.5 py-0.5 text-[11px] font-medium uppercase tracking-wider text-neutral-600">
              Private RAG
            </span>
          </div>

          <h1 className="text-2xl font-semibold tracking-tight text-black">
            {mode === 'signup' ? 'Create your workspace' : 'Welcome back'}
          </h1>
          <p className="mt-2 text-sm leading-relaxed text-neutral-600">
            Search your private PDFs and check the original evidence.
          </p>

          <form noValidate onSubmit={signIn} className="mt-7 space-y-4">
            <div>
              <label htmlFor="auth-email" className="block text-xs font-medium uppercase tracking-wider text-neutral-700">
                Email
              </label>
              <input
                id="auth-email"
                className={
                  inputField +
                  ' mt-1.5 font-normal normal-case tracking-normal' +
                  (inlineEmailError ? ' border-red-600 focus:border-red-600' : '')
                }
                name="email"
                type="email"
                value={email}
                maxLength={254}
                placeholder="name@company.com"
                autoComplete="email"
                autoCapitalize="none"
                spellCheck={false}
                aria-invalid={inlineEmailError ? true : undefined}
                aria-describedby={inlineEmailError ? 'auth-email-error' : undefined}
                onChange={event => setEmail(event.target.value)}
                onBlur={() => setEmailTouched(true)}
                required
              />
              {inlineEmailError && (
                <p id="auth-email-error" className="mt-1.5 text-xs font-medium text-red-600">
                  {inlineEmailError}
                </p>
              )}
            </div>

            <div>
              <label htmlFor="auth-password" className="block text-xs font-medium uppercase tracking-wider text-neutral-700">
                Password
              </label>
              <input
                id="auth-password"
                className={inputField + ' mt-1.5 font-normal normal-case tracking-normal'}
                name="password"
                type="password"
                value={password}
                placeholder="Minimum 10 characters"
                minLength={10}
                maxLength={128}
                autoComplete={mode === 'signup' ? 'new-password' : 'current-password'}
                onChange={event => setPassword(event.target.value)}
                required
              />

              <div className="mt-2.5 rounded-xl border border-neutral-200 bg-neutral-50/80 p-3">
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="font-medium text-neutral-700">Password strength</span>
                  <span className={'font-semibold ' + strength.textClass}>
                    {strength.label}
                    {password.length > 0 ? ` · ${password.length} chars` : ''}
                  </span>
                </div>
                <div className="mt-2 grid grid-cols-4 gap-1.5" aria-hidden="true">
                  {[1, 2, 3, 4].map(segment => (
                    <span
                      key={segment}
                      className={
                        'h-1.5 rounded-full transition-colors ' +
                        (strength.level >= segment ? strength.barClass : 'bg-neutral-200')
                      }
                    />
                  ))}
                </div>
                <ul className="mt-2.5 grid grid-cols-2 gap-x-3 gap-y-1 text-[11px]">
                  {strength.checks.map(item => (
                    <li
                      key={item.label}
                      className={'flex items-center gap-1.5 ' + (item.met ? 'font-medium text-emerald-700' : 'text-neutral-500')}
                    >
                      <span aria-hidden="true">{item.met ? '✓' : '○'}</span>
                      <span>{item.label}</span>
                    </li>
                  ))}
                </ul>
              </div>
            </div>

            <button disabled={!!pending} className={primaryButton + ' w-full py-2.5'}>
              {pending || (mode === 'signup' ? 'Create account' : 'Sign in')}
            </button>
          </form>

          <div className="mt-6 border-t border-neutral-200 pt-5">
            <button
              type="button"
              className="text-sm font-medium text-neutral-700 underline decoration-neutral-400 underline-offset-4 transition-colors hover:text-black hover:decoration-black"
              onClick={() => {
                setMode(mode === 'signup' ? 'login' : 'signup');
                setError('');
                setAuthSubmitted(false);
              }}
            >
              {mode === 'signup' ? 'Already registered? Sign in' : 'New here? Create an account'}
            </button>
          </div>
        </section>
      </main>
    );
  }

  const selectedDoc = documents.find(doc => doc.id === selection);
  const progressInfo = formatProgress(pending, uploadProgress);

  return (
    <div className="min-h-screen bg-[#fafafa] text-[#0a0a0a]">
      <header className="sticky top-0 z-20 border-b border-neutral-200 bg-white/95 backdrop-blur">
        <div className="mx-auto flex max-w-[1540px] items-center justify-between gap-4 px-4 py-3.5 md:px-7">
          <div className="flex items-center gap-3">
            <BrandMark />
            <div className="flex flex-wrap items-baseline gap-x-2.5">
              <span className="text-xs font-semibold uppercase tracking-widest text-neutral-500">ViralLens</span>
              <span aria-hidden="true" className="text-neutral-300">/</span>
              <h1 className="text-lg font-semibold tracking-tight text-black">Document workspace</h1>
            </div>
          </div>

          <div className="flex items-center gap-2.5">
            {capabilities && (
              <span
                title={`Vector model: ${capabilities.embeddingModel}`}
                className="hidden items-center gap-1.5 rounded-full border border-neutral-200 bg-neutral-50 px-3 py-1 text-[11px] font-medium text-neutral-700 md:inline-flex"
              >
                <span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full ${capabilities.llmConfigured ? 'bg-black' : 'bg-neutral-400'}`} />
                {capabilities.llmConfigured ? `RAG · ${capabilities.model}` : 'Vector Search · Extractive'}
              </span>
            )}
            <span className="hidden rounded-full border border-neutral-200 bg-neutral-50 px-3 py-1 text-xs font-medium tabular-nums text-neutral-700 sm:inline-flex">
              {documents.length} {documents.length === 1 ? 'document' : 'documents'}
            </span>
            <button
              type="button"
              className={secondaryButton}
              disabled={!!pending}
              onClick={() =>
                void perform('Signing out…', async () => {
                  await api('logout', { method: 'POST' });
                  setDocuments(null);
                  setCapabilities(null);
                  setEmail('');
                  setPassword('');
                  setEmailTouched(false);
                  setAuthSubmitted(false);
                  setRemove(null);
                  setAnswers([]);
                  setCitation(null);
                  setQuestion('');
                  setSelection('');
                })
              }
            >
              Sign out
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-[1540px] px-4 py-5 md:px-7">
        {error && (
          <div
            role="alert"
            className="mb-4 flex items-center justify-between gap-3 rounded-xl border border-neutral-900 bg-neutral-100 px-4 py-3 text-sm text-black"
          >
            <span>{error}</span>
            <button
              type="button"
              aria-label="Dismiss error"
              className="rounded px-1.5 py-0.5 text-xs font-semibold text-neutral-700 hover:bg-neutral-200 hover:text-black"
              onClick={() => setError('')}
            >
              ×
            </button>
          </div>
        )}

        {pending && (
          <div
            role="status"
            className="mb-4 rounded-xl border border-neutral-300 bg-white px-4 py-3 shadow-xs"
          >
            <div className="flex items-center justify-between gap-3 text-xs font-medium text-neutral-900">
              <div className="flex items-center gap-2.5">
                <span aria-hidden="true" className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-neutral-300 border-t-black" />
                <span>{progressInfo.text}</span>
              </div>
              {progressInfo.percent !== null && (
                <span className="tabular-nums text-neutral-600">{progressInfo.percent}%</span>
              )}
            </div>
            {progressInfo.percent !== null && (
              <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-neutral-200">
                <div
                  className="h-full rounded-full bg-black transition-all duration-300"
                  style={{ width: `${progressInfo.percent}%` }}
                />
              </div>
            )}
          </div>
        )}

        <div
          className={`grid items-start gap-5 lg:grid-cols-[18.5rem_minmax(0,1fr)] ${
            citation ? 'xl:grid-cols-[18.5rem_minmax(0,1fr)_minmax(25rem,0.95fr)]' : ''
          }`}
        >
          {/* Left Rail: Document Library */}
          <aside
            onDragOver={event => {
              event.preventDefault();
              if (!pending) setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={handleDrop}
            className={`rounded-xl border bg-white p-4 transition-colors ${
              dragging ? 'border-black bg-neutral-50 ring-1 ring-black' : 'border-neutral-200'
            }`}
          >
            <div className="flex items-center justify-between gap-2 border-b border-neutral-100 pb-3">
              <div>
                <h2 className="text-sm font-semibold tracking-tight text-black">Documents</h2>
                <p className="text-[11px] text-neutral-500">Private vector library</p>
              </div>
              <button type="button" className={primaryButton + ' px-3 py-1.5 text-xs'} disabled={!!pending} onClick={() => choose()}>
                Upload PDF
              </button>
            </div>

            <input
              ref={picker}
              type="file"
              accept="application/pdf,.pdf"
              hidden
              onChange={event => {
                const file = event.target.files?.[0];
                event.target.value = '';
                if (file) upload(file);
              }}
            />

            {!documents.length ? (
              <div className="mt-4 rounded-lg border border-dashed border-neutral-300 bg-neutral-50/70 p-4 text-center">
                <p className="text-xs leading-relaxed text-neutral-600">
                  Upload a PDF up to {MAX_UPLOAD_MB} MB. Scans take longer to process.
                </p>
              </div>
            ) : (
              <ul className="mt-2 divide-y divide-neutral-100">
                {documents.map(doc => {
                  const focused = selection === doc.id;
                  return (
                    <li
                      key={doc.id}
                      className={`group -mx-2 rounded-lg px-2.5 py-3 transition-colors ${
                        focused ? 'bg-neutral-100' : 'hover:bg-neutral-50'
                      }`}
                    >
                      <div className="flex items-start gap-2">
                        <span className="mt-0.5">
                          <DocumentIcon />
                        </span>
                        <div className="min-w-0 flex-1">
                          <button
                            type="button"
                            title={doc.name}
                            onClick={() => setSelection(focused ? '' : doc.id)}
                            className="block w-full truncate text-left text-sm font-medium text-neutral-950 hover:underline"
                          >
                            {doc.name}
                          </button>
                          <div className="mt-2 flex items-center gap-2">
                            <button
                              type="button"
                              className="rounded border border-neutral-200 bg-white px-2 py-0.5 text-[11px] font-medium text-neutral-800 transition-colors hover:border-black hover:text-black"
                              disabled={!!pending}
                              onClick={() => choose(doc.id)}
                            >
                              Replace
                            </button>
                            <button
                              type="button"
                              className="rounded border border-neutral-200 bg-white px-2 py-0.5 text-[11px] font-medium text-neutral-600 transition-colors hover:border-black hover:bg-black hover:text-white"
                              disabled={!!pending}
                              onClick={() => setRemove(doc)}
                            >
                              Delete
                            </button>
                            {focused && (
                              <span className="ml-auto text-[10px] font-semibold uppercase tracking-wider text-black">
                                Filtered
                              </span>
                            )}
                          </div>
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}

            <p className="mt-4 border-t border-neutral-100 pt-3 text-[11px] text-neutral-500">
              Max {MAX_UPLOAD_MB} MB · 2,000 pages · 500 scan pages
            </p>
          </aside>

          {/* Center Panel: WhatsApp-style Streaming Chat */}
          <section className="flex h-[74vh] min-h-[34rem] flex-col overflow-hidden rounded-xl border border-neutral-200 bg-white">
            {/* Chat Header */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-neutral-200 bg-white px-5 py-3">
              <div className="flex items-center gap-3">
                <div className="relative flex h-8 w-8 items-center justify-center rounded-full bg-black text-xs font-bold text-white">
                  VL
                  <span
                    aria-hidden="true"
                    className={`absolute right-0 bottom-0 h-2.5 w-2.5 rounded-full border-2 border-white ${
                      capabilities?.llmConfigured ? 'bg-black' : 'bg-neutral-400'
                    }`}
                  />
                </div>
                <div>
                  <h2 className="text-sm font-semibold tracking-tight text-black">Ask your documents</h2>
                  <p className="text-[11px] text-neutral-500">
                    {chatting
                      ? answers.at(-1)?.phase === 'searching'
                        ? 'searching documents…'
                        : 'typing…'
                      : selectedDoc
                        ? `Scope: ${selectedDoc.name}`
                        : capabilities?.llmConfigured
                          ? 'online · conversational RAG + PDF search'
                          : 'online · vector search'}
                  </p>
                </div>
              </div>
              {answers.length > 0 && (
                <button
                  type="button"
                  className="text-xs font-medium text-neutral-500 underline decoration-neutral-300 underline-offset-4 hover:text-black hover:decoration-black"
                  onClick={() => {
                    setAnswers([]);
                    setCitation(null);
                  }}
                >
                  New chat
                </button>
              )}
            </div>

            {/* Chat Wallpaper & Bubble Stream */}
            <div ref={chatFeed} className="chat-wallpaper flex-1 space-y-5 overflow-y-auto px-4 py-5 sm:px-6">
              {!answers.length && (
                <div className="mx-auto mt-10 flex max-w-md flex-col items-center rounded-2xl border border-neutral-200 bg-white/95 p-6 text-center shadow-xs">
                  <p className="text-sm font-medium text-neutral-900">
                    Ask a specific question and inspect the matching passages.
                  </p>
                  <p className="mt-2 text-xs leading-relaxed text-neutral-500">
                    {capabilities?.llmConfigured
                      ? `Chat naturally anytime—PDF search and ${capabilities.embeddingModel} vectors only run when your question relates to a document.`
                      : 'Powered by per-user vector databases and local sentence-transformer embeddings. Add GEMINI_API_KEY to .env for conversational answers.'}
                  </p>
                  {documents.length > 0 && (
                    <div className="mt-4 flex flex-wrap justify-center gap-2">
                      {['Summarize the main topic', 'What key numbers or fees are listed?', 'What rules or limits apply?'].map(suggestion => (
                        <button
                          key={suggestion}
                          type="button"
                          onClick={() => setQuestion(suggestion)}
                          className="rounded-full border border-neutral-300 bg-white px-3 py-1 text-xs font-medium text-neutral-700 transition-colors hover:border-black hover:text-black"
                        >
                          {suggestion}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {answers.map(item => {
                const isStreaming =
                  item.status === 'streaming' ||
                  (item.answer !== null && item.displayedChars < item.answer.length);
                const visibleText = item.answer !== null ? item.answer.slice(0, item.displayedChars) : '';
                const showCitations = !isStreaming && item.passages.length > 0;

                return (
                  <article key={item.id} className="space-y-2.5">
                    {/* Outgoing User Bubble (Right-aligned like WhatsApp) */}
                    <div className="animate-bubble-in flex justify-end">
                      <div className="max-w-[82%] rounded-2xl rounded-br-xs bg-black px-4 py-2.5 text-white shadow-xs">
                        <h3 className="whitespace-pre-wrap break-words text-sm leading-relaxed">{item.question}</h3>
                        <div className="mt-1 flex items-center justify-end gap-1 text-[10px] tabular-nums text-neutral-400">
                          <span>{item.time}</span>
                          <span aria-hidden="true">✓✓</span>
                        </div>
                      </div>
                    </div>

                    {/* Incoming Assistant / Evidence Bubble (Left-aligned like WhatsApp) */}
                    <div className="animate-bubble-in flex justify-start">
                      <div className="max-w-[90%] rounded-2xl rounded-bl-xs border border-neutral-200 bg-white px-4 py-3 text-neutral-950 shadow-xs sm:max-w-[85%]">
                        {item.status === 'streaming' && !visibleText ? (
                          <div className="flex items-center gap-2.5 py-1">
                            <span className="inline-flex items-center gap-1">
                              <span className="typing-dot h-1.5 w-1.5 rounded-full bg-neutral-800" />
                              <span className="typing-dot h-1.5 w-1.5 rounded-full bg-neutral-800" />
                              <span className="typing-dot h-1.5 w-1.5 rounded-full bg-neutral-800" />
                            </span>
                            <span className="text-xs text-neutral-500">
                              {item.phase === 'searching' ? 'Searching PDFs…' : 'Typing…'}
                            </span>
                          </div>
                        ) : item.answer !== null ? (
                          <div>
                            <div className="mb-2 flex items-center justify-between gap-4 border-b border-neutral-100 pb-1.5">
                              <div className="flex items-center gap-2">
                                <span className="text-[11px] font-semibold text-black">ViralLens</span>
                                {item.model && (
                                  <span className="rounded border border-neutral-200 bg-neutral-50 px-1.5 py-0 text-[10px] font-medium text-neutral-500">
                                    {item.model}
                                  </span>
                                )}
                              </div>
                              {!isStreaming && (
                                <button
                                  type="button"
                                  onClick={() => copyAnswer(item)}
                                  className="text-[11px] font-medium text-neutral-400 hover:text-black"
                                >
                                  {copiedId === item.id ? 'Copied' : 'Copy'}
                                </button>
                              )}
                            </div>

                            <FormattedAnswer
                              text={visibleText}
                              passages={showCitations ? item.passages : []}
                              streaming={isStreaming}
                              onOpenCitation={openCitation}
                            />

                            {showCitations && (
                              <div className="animate-bubble-in mt-3.5 border-t border-neutral-100 pt-3">
                                <p className="mb-2 text-[10px] font-semibold uppercase tracking-wider text-neutral-500">
                                  Sources ({item.passages.length})
                                </p>
                                <ul className="space-y-2">
                                  {item.passages.map((source, j) => {
                                    const active =
                                      citation?.id === source.id &&
                                      citation?.version === source.version &&
                                      citation?.page === source.page &&
                                      citation?.quote === source.quote;
                                    return (
                                      <li
                                        key={j}
                                        className={`rounded-lg border p-2.5 transition-colors ${
                                          active ? 'border-black bg-neutral-50' : 'border-neutral-200 bg-neutral-50/50 hover:border-neutral-400'
                                        }`}
                                      >
                                        <button
                                          type="button"
                                          className={`max-w-full truncate rounded border px-2 py-0.5 text-left text-xs font-medium tabular-nums transition-colors ${
                                            active
                                              ? 'border-black bg-black text-white'
                                              : 'border-neutral-300 bg-white text-neutral-900 hover:border-black hover:bg-black hover:text-white'
                                          }`}
                                          onClick={() => openCitation(source)}
                                        >
                                          [{j + 1}] {source.name} · Page {source.page}
                                          {source.ocr ? ' · OCR' : ''}
                                        </button>
                                        <blockquote className="mt-1.5 border-l-2 border-neutral-400 pl-2.5 whitespace-pre-line break-words text-xs leading-relaxed text-neutral-700">
                                          {source.quote}
                                        </blockquote>
                                      </li>
                                    );
                                  })}
                                </ul>
                              </div>
                            )}

                            <div className="mt-1.5 flex justify-end text-[10px] tabular-nums text-neutral-400">
                              {item.time}
                            </div>
                          </div>
                        ) : item.passages.length ? (
                          <div className="space-y-2.5">
                            {item.notice && (
                              <p className="rounded-lg border border-neutral-200 bg-neutral-50 px-3 py-2 text-xs text-neutral-600">
                                {item.notice}
                              </p>
                            )}
                            <ul className="space-y-2.5">
                              {item.passages.map((source, j) => {
                                const active =
                                  citation?.id === source.id &&
                                  citation?.version === source.version &&
                                  citation?.page === source.page &&
                                  citation?.quote === source.quote;
                                return (
                                  <li
                                    key={j}
                                    className={`rounded-lg border p-3 transition-colors ${
                                      active ? 'border-black bg-neutral-50' : 'border-neutral-200 bg-neutral-50/40 hover:border-neutral-400'
                                    }`}
                                  >
                                    <div className="border-l-2 border-black pl-3">
                                      <blockquote className="whitespace-pre-line break-words text-sm leading-relaxed text-neutral-900">
                                        {source.quote}
                                      </blockquote>
                                    </div>
                                    <div className="mt-2.5 flex items-center justify-between gap-2">
                                      <button
                                        type="button"
                                        className={`max-w-full truncate rounded-md border px-2.5 py-1 text-left text-xs font-medium tabular-nums transition-colors ${
                                          active
                                            ? 'border-black bg-black text-white'
                                            : 'border-neutral-300 bg-white text-neutral-900 hover:border-black hover:bg-black hover:text-white'
                                        }`}
                                        onClick={() => openCitation(source)}
                                      >
                                        {source.name} · Page {source.page}
                                        {source.ocr ? ' · OCR' : ''}
                                      </button>
                                      <span className="shrink-0 text-[11px] font-medium tabular-nums text-neutral-400">
                                        #{j + 1}
                                      </span>
                                    </div>
                                  </li>
                                );
                              })}
                            </ul>
                            <div className="flex justify-end text-[10px] tabular-nums text-neutral-400">
                              {item.time}
                            </div>
                          </div>
                        ) : (
                          <div>
                            <p className="text-sm text-neutral-700">
                              I couldn’t find a matching passage. Try the exact term used in your PDF or broaden the document selection.
                            </p>
                            <div className="mt-1.5 flex justify-end text-[10px] tabular-nums text-neutral-400">
                              {item.time}
                            </div>
                          </div>
                        )}
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>

            {/* Composer */}
            <form onSubmit={ask} className="space-y-2.5 border-t border-neutral-200 bg-white p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="flex items-center gap-2 text-xs font-medium text-neutral-600">
                  <span>Search in</span>
                  <select
                    className="max-w-[16rem] rounded-md border border-neutral-300 bg-white px-2.5 py-1 text-xs font-medium text-black"
                    value={selection}
                    onChange={event => setSelection(event.target.value)}
                  >
                    <option value="">All documents</option>
                    {documents.map(doc => (
                      <option key={doc.id} value={doc.id}>
                        {doc.name}
                      </option>
                    ))}
                  </select>
                </label>
                <span className="text-[11px] tabular-nums text-neutral-400">
                  {question.length}/1000
                </span>
              </div>

              <div className="flex gap-2">
                <input
                  aria-label="Your question"
                  className={inputField + ' rounded-full px-4'}
                  placeholder={capabilities?.llmConfigured ? 'Type a message or ask about your PDFs…' : 'What would you like to find?'}
                  value={question}
                  onChange={event => setQuestion(event.target.value)}
                  maxLength={1000}
                  required
                />
                <button
                  disabled={!!pending || chatting || (!documents.length && !capabilities?.llmConfigured)}
                  className={primaryButton + ' shrink-0 rounded-full px-5'}
                >
                  Ask
                </button>
              </div>
            </form>
          </section>

          {/* Right Panel: Source Page Preview */}
          {citation && (
            <aside className="rounded-xl border border-neutral-200 bg-white p-4 lg:col-span-2 xl:col-span-1 xl:sticky xl:top-20">
              <div className="flex items-start justify-between gap-3 border-b border-neutral-100 pb-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <h2 className="truncate text-sm font-semibold text-black" title={citation.name}>
                      {citation.name}
                    </h2>
                  </div>
                  <div className="mt-1 flex items-center gap-2">
                    <span className="rounded bg-black px-2 py-0.5 text-[11px] font-medium tabular-nums text-white">
                      Page {citation.page}
                    </span>
                    {citation.ocr && (
                      <span className="rounded border border-neutral-300 bg-neutral-100 px-2 py-0.5 text-[11px] font-medium text-neutral-800">
                        OCR
                      </span>
                    )}
                  </div>
                </div>
                <button type="button" className={secondaryButton} onClick={() => setCitation(null)}>
                  Close
                </button>
              </div>

              {citation.ocr && (
                <p className="mt-3 rounded-lg border border-neutral-300 bg-neutral-50 px-3 py-2 text-xs leading-relaxed text-neutral-700">
                  This excerpt was read from a scan. Check numbers and names on the original page.
                </p>
              )}

              <div className="my-3 flex flex-wrap items-center justify-between gap-2">
                <a
                  className="inline-flex items-center gap-1.5 text-xs font-medium text-black underline decoration-neutral-400 underline-offset-4 hover:decoration-black"
                  href={sourceUrl(citation)}
                  target="_blank"
                  rel="noreferrer"
                >
                  Open PDF page in a new tab
                  <ExternalIcon />
                </a>
                {!previewFailed && (
                  <button
                    type="button"
                    className="rounded border border-neutral-200 px-2 py-0.5 text-[11px] font-medium text-neutral-700 hover:border-black hover:text-black"
                    onClick={() => setZoomed(current => !current)}
                  >
                    {zoomed ? 'Fit width' : 'Zoom 150%'}
                  </button>
                )}
              </div>

              {previewFailed ? (
                <p className="rounded-lg border border-dashed border-neutral-300 bg-neutral-50 p-4 text-xs text-neutral-700" role="status">
                  Preview unavailable. Use the link above to open the original PDF.
                </p>
              ) : (
                <div className="relative max-h-[60vh] overflow-auto rounded-lg border border-neutral-200 bg-neutral-100 p-2">
                  {!previewLoaded && (
                    <div className="py-16 text-center text-xs text-neutral-500">
                      Rendering page preview…
                    </div>
                  )}
                  {/* This image comes from a private API that checks the session. */}
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    key={previewUrl(citation)}
                    className={`block rounded border border-neutral-200 bg-white shadow-xs transition-all ${
                      zoomed ? 'w-[150%] max-w-none' : 'w-full'
                    }`}
                    alt={`Source PDF, page ${citation.page}`}
                    src={previewUrl(citation)}
                    onLoad={() => setPreviewLoaded(true)}
                    onError={() => setPreviewFailed(true)}
                  />
                </div>
              )}
            </aside>
          )}
        </div>
      </main>

      {remove && (
        <div className="fixed inset-0 z-30 grid place-items-center bg-black/55 p-4 backdrop-blur-[2px]">
          <section
            role="dialog"
            aria-modal="true"
            aria-labelledby="delete-title"
            className="w-full max-w-sm rounded-2xl border border-neutral-200 bg-white p-6 shadow-2xl"
          >
            <h2 id="delete-title" className="text-base font-semibold text-black">
              Delete this document?
            </h2>
            <p className="mt-2 break-words text-sm leading-relaxed text-neutral-600">
              {remove.name} and its indexed passages will be removed.
            </p>
            <div className="mt-6 flex justify-end gap-2.5">
              <button type="button" autoFocus onClick={() => setRemove(null)} className={secondaryButton + ' px-4 py-2 text-sm'}>
                Cancel
              </button>
              <button
                type="button"
                className={primaryButton}
                onClick={() => {
                  const id = remove.id;
                  setRemove(null);
                  void perform('Deleting PDF…', async () => {
                    await api('documents/' + id, { method: 'DELETE' });
                    invalidate(id);
                    setDocuments(current => current?.filter(doc => doc.id !== id) ?? []);
                    if (selection === id) setSelection('');
                  });
                }}
              >
                Delete PDF
              </button>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
