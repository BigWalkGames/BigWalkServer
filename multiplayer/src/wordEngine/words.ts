// The word engine's `Word`: one row of the Supabase `words` table, with camelCase field names.
// COPY of the type in the web repo (BigWalkProject: src/features/word-engine/words.ts). The web
// copy also bundles the word list; the server loads it from Supabase instead (supabaseWordBank.ts).
export interface Word {
  rank: number
  word: string
  length: number
  letters: string
  letterMask: number
  hand: 'left' | 'right' | 'both'
  bigrams: string[]
  alternationCount: number
  rollCount: number
  rowJumpCount: number
  sameFingerCount: number
  repeatCount: number
}
