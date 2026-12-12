import type { Metadata } from 'next';
import './style.css';

export const metadata: Metadata = {
  title: 'ViralLens | Document workspace',
  description: 'Search your private PDFs and verify answers against cited pages.',
};

export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-screen bg-[#fafafa] text-[#0a0a0a] selection:bg-black selection:text-white">
        {children}
      </body>
    </html>
  );
}
