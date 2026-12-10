# AI-assisted development

Codex helped implement and verify the assignment. The main prompts used in sequence were:

- “Start implementing the assignment now. Build the signup, private PDF upload, and chat with page citations first, then add replacement and deletion. Test accuracy, privacy, and speed as you go.”
- “Continue implementing the assignment. Add hybrid search and improve PDF table extraction, then test with longer, unseen PDFs. Measure citation accuracy, privacy, and speed, and fix what the tests uncover.”
- “Continue implementing the assignment. Add OCR for scanned PDFs and improve extraction for complex tables, then test with real documents and measure citation accuracy and speed. Fix any issues you find.”
- “Finish the assignment now. Test the full app from a clean setup, fix any issues, then prepare the one-command startup, README, AI setup notes, commit history, and demo video.”

One mistake Codex made was to pass `isEvalSupported` in the PDF.js document options based on an older API. The installed release's TypeScript definitions rejected it. We removed the obsolete option and repeated the type check and integration test. The test exercises actual PDF extraction, so a successful type check alone was insufficient.

The optional answering model receives a prompt to return verbatim source spans with their passage indices and to abstain when the evidence is insufficient. A mocked provider test deliberately returns an invented dollar amount and verifies that the server discards it.

The clean browser walkthrough also caught an implementation assumption: the embedded browser PDF viewer showed a blank citation panel in Edge. The page preview now uses an authenticated server-rendered image. The browser test verifies that the image has loaded and that an unauthorized account or a stale version cannot open it.
