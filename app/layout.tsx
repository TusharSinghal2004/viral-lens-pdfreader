import type { Metadata } from 'next';
import './style.css';

export const metadata: Metadata = { title: 'ViralLens | Document workspace', description: 'Find evidence in your private PDFs.' };

export default function Layout({ children }: { children: React.ReactNode }) {
  return <html lang="en"><body>{children}</body></html>;
}
