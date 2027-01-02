import type { Metadata } from 'next';
import { LinerNotes } from '@/components/liner-notes/LinerNotes';

export const metadata: Metadata = {
  title: 'Liner notes — Aftertone',
  description:
    "Find where a song's meaning has been talked about, in interviews, on lyric sites and by critics, with a link for every point.",
};

export default function LinerNotesPage() {
  return <LinerNotes />;
}
