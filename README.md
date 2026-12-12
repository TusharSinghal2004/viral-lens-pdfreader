# ViralLens Document Workspace

Sign up, upload private PDFs, and ask questions to find relevant excerpts with page citations. Replace a file to update its evidence or delete it to remove the original and its search index.

## Run locally

Use Node.js 24 with npm. From a fresh checkout, run:

```sh
npm run launch
```

This installs the locked dependencies, builds the frontend, and starts Next.js and Express. Open [the workspace](http://localhost:3000). No model key is needed. Use Ctrl+C to stop both processes. After the initial install and build, `npm start` starts the production app again.

Express listens on loopback port 3001 and Next.js forwards the browser's same-origin API requests. The default database is `documents.sqlite` in the working directory. Set `DB_PATH` for a persistent location. If the browser uses a different origin, set `APP_ORIGIN` to that exact origin before starting. Set `PORT` for Next.js and `API_PORT` for Express, if needed. Production use needs HTTPS and persistent storage.

Run `npm run check` for TypeScript, `npm test` for the integration test, and `npm run build` for the frontend production build. With the app running and Microsoft Edge installed, run `node tests/browser.ts` to verify signup, sign-in, private upload, citations, abstention, replacement, and deletion in the browser. Set `TEST_APP_URL` to test a different origin, or `TEST_BROWSER_CHANNEL` for a different installed Chromium channel. The tests require loopback access.

The [demo video](demo.mp4) shows the reviewer workflow and explains the main design decision. Browser footage uses a fictional travel policy and local accounts.

The submission was verified from a Git archive with no preinstalled dependencies or database. The production launcher and Edge walkthrough passed, including a visible page preview and rejection of cross-account and stale preview requests.

## How it works

- Next.js and Tailwind provide the workspace. Express controls authentication, upload, retrieval, and PDF access.
- Passwords use salted scrypt. An HTTP-only cookie identifies the session and only a hash of its random token is stored. All document routes use ownership derived from the session. Original PDFs are kept in SQLite and are served through an authorized, version-specific route.
- PDF.js extracts text page by page. Tagged tables use the PDF's logical cell structure to keep wrapped values attached to their column headers and resolve row spans, column spans, and stacked headers. For untagged tables with regular alignment, the parser looks for columns and can join short continuations in non-label cells. Indexed table excerpts repeat column labels and cite the physical PDF page.
- When a page has no selectable letters or digits, PDF.js renders it and a local Tesseract worker uses the installed English model to recognize its text. OCR citations are labeled and link to the original scan. OCR does not need a network connection at runtime. Pages below the confidence threshold contribute no passages. Digit-containing tokens below the word confidence threshold display as `[unclear]`. Check critical names and numbers against the original page.
- Hybrid retrieval combines local MiniLM embeddings and weighted keyword matching. Both channels respect account and document scope. Keyword search still works when query embeddings are unavailable.
- Replacement indexes a candidate before atomically committing the original and index. Concurrent document changes cause a conflict rather than overwriting the newer version. Deletion removes both the PDF and indexed passages in a transaction. The browser drops affected messages and the server stores no chat history.

## Trade-offs and risks

Local extractive retrieval is the default. Set GEMINI_API_KEY to enable Gemini; GEMINI_MODEL defaults to gemini-3.5-flash-lite. Alternatively, set RAG_ENDPOINT and RAG_MODEL for a trusted OpenAI-compatible endpoint, and RAG_API_KEY if required. The provider receives the question and relevant excerpts. Review provider retention before using private documents.

Gemini document answers are withheld until inline source references and numerical values pass validation. These checks cannot prove that every claim follows from its source. Open the cited page to verify material facts.

Upload is limited to one PDF of 25 MB, 2,000 total pages, and 500 scan-only pages per request, with one upload admitted at a time. This OCR path covers English printed scans. Handwriting, low-quality images, mixed pages with a partial text layer, and irregular image-only tables can miss text or lose layout. Untagged tables with merged cells, tables spanning pages, and multi-column pages can extract poorly. Use the cited page to inspect the original layout. Upload waits for indexing. Larger deployments should isolate parsing behind a durable queue and load test simultaneous uploads. Re-upload or replace older indexed PDFs to rebuild their passages.

Deletion removes live application data. Copies already opened or downloaded on a device may persist, and backups need their own retention policy. The server keeps no response cache or persistent question history. Each account has its own SQLite document database and retrieval index.

## Retrieval benchmark

`npm test` checks the upload, citation, privacy, and mutation flows, then measures top-citation accuracy and retrieval latency using standalone 72-page and 96-page generated PDFs. It checks the expected value and physical page, includes missing-answer cases, and repeats the questions as a second user to check for disclosure.

To include the 129-page public [NIST SP 800-63B-4](https://nvlpubs.nist.gov/nistpubs/SpecialPublications/NIST.SP.800-63b-4.pdf) test, download that PDF under the ignored `tmp/` directory and set `NIST_FIXTURE` to its path before running `npm test`. The public-document benchmark checks four distinct queries against its table on physical PDF page 22. Latency includes the local HTTP request and JSON response with model calls disabled. These datasets sample retrieval and table layouts. They do not constitute a general accuracy or load benchmark.

The OCR benchmark uses the public [Apollo 11 Mission Report](https://ntrs.nasa.gov/citations/19700008096). Render original physical pages 1, 3, and 14 at 180 DPI and put the images, in that order, into an image-only PDF. Set `APOLLO_SCAN_FIXTURE` to that excerpt's path. The test checks the OCR label, the expected text, and the physical page number within the uploaded excerpt. The degraded accession stamp on the cover is a separate abstention check. The benchmark measures OCR ingestion separately from retrieval.

| Dataset | Correct top citations | Indexing | Local chat p95 |
| --- | ---: | ---: | ---: |
| Generated 72- and 96-page PDFs | 18/18 | 152 ms and 125 ms | 4.1 ms |
| NIST 129-page native PDF | 4/4 | 3.0 s | 7.2 ms |
| Apollo 11 three-page image-only excerpt | 3/3 readable facts | 14.1 s | 7.9 ms |

The second account received zero passages from the first account in these checks. The OCR benchmark also verified abstention on the degraded cover identifier. The timings were measured locally without the optional model.
