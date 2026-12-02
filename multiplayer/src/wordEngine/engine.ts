// COPY of the web repo's word engine (BigWalkProject: src/features/word-engine/engine.ts).
// The server can't import from the web repo, so this file is kept in step by hand. Change
// the engine in the web repo first (its README and tests live there), then copy it here.
// Only the import below differs: Node needs the .js extension.

import type { Word } from './words.js'

// ==================================================
// Config
// ==================================================

export interface WordEngineConfig {
    bankSize: number
    targetedRatio: number   // share of targeted words in the bank
    beginnerWpm: number     // below this → suggest beginner mode
    ewmaWindow: number      // samples of memory; newest sample weight = 1 / ewmaWindow
    minSamples: number      // bigram counts toward class baselines
    minClassBigrams: number // fewer qualifying bigrams → class uses the overall baseline
    kErr: number            // error gap weight vs latency gap
    kConf: number           // confidence ramp
    latencyCapMs: number
    latencyCapMult: number  // × player median latency
    minWordLength: number   // targeted words only
    frequencyPool: number   // top-ranked words for natural sampling
    gradeSamples: number    // attempts on a bigram before its next review grade
    passRatio: number       // batch median latency <= this x class latency (and errors in line) -> pass
    failRatio: number       // batch median latency >= this x class latency -> fail
    passErrorGap: number    // pass needs smoothed error rate <= class error rate + this
    failErrorGap: number    // smoothed error rate > class error rate + this -> fail
    boxIntervals: number[]  // recorded matches between reviews, by box (box 0 = every match)
    dueFloor: number        // targeting weight of a due bigram that isn't weak, so it still gets reviewed
    maxTargetedRun: number  // most targeted words in a row before a common word breaks them up
}

export const DEFAULT_CONFIG: WordEngineConfig = {
    bankSize: 200,          // words in one match; no word repeats within it
    targetedRatio: 0.6,
    beginnerWpm: 25,
    ewmaWindow: 50,
    minSamples: 10,
    minClassBigrams: 5,
    kErr: 5,
    kConf: 10,
    latencyCapMs: 1500,
    latencyCapMult: 3,
    minWordLength: 3,
    frequencyPool: 3000,
    gradeSamples: 5,
    passRatio: 1.1,
    failRatio: 1.25,
    passErrorGap: 0.05,
    failErrorGap: 0.1,
    boxIntervals: [1, 2, 4, 8, 16],
    dueFloor: 0.02,
    maxTargetedRun: 2,
}

// ==================================================
// Types
// ==================================================

export interface ItemStats {
    ewmaLatency: number
    latencySamples: number
    ewmaErrorRate: number
    errorSamples: number
}

// Samples since a bigram's last review grade. Latencies come from correctly typed bigrams only.
// Errors are judged on the bigram's running error rate instead: one typo in a 5-attempt batch
// would be a 20% error rate and fail it by chance.
export interface PendingBatch {
    latencies: number[]
    attempts: number
}

// Where a bigram is in its review cycle. Set by its first grade.
export interface BigramSchedule {
    box: number                     // 0 to boxIntervals.length - 1
    dueIn: number                   // recorded matches until it's due; 0 = due now
    lastPromotedDay: string | null  // player's local date (YYYY-MM-DD) of its last move up a box
}

export interface BigramStats extends ItemStats {
    pending?: PendingBatch
    schedule?: BigramSchedule
}

export interface PlayerData {
    userId: string,
    netWpm: number,
    netAccuracy: number,
    bigramStats: Record<string, BigramStats>,
    keyStats: Record<string, ItemStats>,    // error stats only; used for feedback
}

export const BACKSPACE = 'Backspace'

export interface Keystroke {
    expected: string        // char from the word text
    typed: string           // char actually pressed, or BACKSPACE
    latencyMs: number       // time since previous keystroke
    wordIndex: number
    charIndex: number
}

export type BigramClass = 'alternation' | 'roll' | 'row_jump' | 'same_finger' | 'repeat'

const BIGRAM_CLASSES: BigramClass[] = ['alternation', 'roll', 'row_jump', 'same_finger', 'repeat']

export type Baselines = Record<BigramClass, { latency: number, errorRate: number }>

export type Mode = 'beginner' | 'cold_start' | 'speed'

// ==================================================
// Keyboard layout (QWERTY, same map as scripts/build-words.mjs)
// ==================================================

type Hand = 'L' | 'R'

// [hand, finger (0 pinky … 3 index), row (0 top, 1 home, 2 bottom)]
const LAYOUT: Record<string, [Hand, number, number]> = {
    q: ['L', 0, 0], w: ['L', 1, 0], e: ['L', 2, 0], r: ['L', 3, 0], t: ['L', 3, 0],
    a: ['L', 0, 1], s: ['L', 1, 1], d: ['L', 2, 1], f: ['L', 3, 1], g: ['L', 3, 1],
    z: ['L', 0, 2], x: ['L', 1, 2], c: ['L', 2, 2], v: ['L', 3, 2], b: ['L', 3, 2],
    y: ['R', 3, 0], u: ['R', 3, 0], i: ['R', 2, 0], o: ['R', 1, 0], p: ['R', 0, 0],
    h: ['R', 3, 1], j: ['R', 3, 1], k: ['R', 2, 1], l: ['R', 1, 1],
    n: ['R', 3, 2], m: ['R', 3, 2],
}

export function classifyBigram(bigram: string): BigramClass | null {
    const a = LAYOUT[bigram[0]]
    const b = LAYOUT[bigram[1]]
    if (!a || !b) return null
    if (bigram[0] === bigram[1]) return 'repeat'
    if (a[0] !== b[0]) return 'alternation'
    if (a[1] === b[1]) return 'same_finger'
    return Math.abs(a[2] - b[2]) === 2 ? 'row_jump' : 'roll'
}

// ==================================================
// Helpers
// ==================================================

function median(values: number[]): number | null {
    if (values.length === 0) return null
    const sorted = [...values].sort((a, b) => a - b)
    const mid = Math.floor(sorted.length / 2)
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

function shuffle<T>(items: T[]): T[] {
    const result = [...items]
    for (let i = result.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1))
        ;[result[i], result[j]] = [result[j], result[i]]
    }
    return result
}

// Orders a bank so at most `maxRun` targeted words come in a row: the common words divide
// the targeted ones into short runs placed at random. With too few common words for that,
// runs are as short as the counts allow.
function interleave(targeted: Word[], natural: Word[], maxRun: number): Word[] {
    const gaps = natural.length + 1
    const limit = Math.max(1, maxRun, Math.ceil(targeted.length / gaps))
    const sizes = new Array<number>(gaps).fill(0)
    for (let i = 0; i < targeted.length; i++) {
        const open = sizes.flatMap((size, gap) => (size < limit ? [gap] : []))
        sizes[open[Math.floor(Math.random() * open.length)]]++
    }
    const t = shuffle(targeted)
    const n = shuffle(natural)
    const ordered: Word[] = []
    let next = 0
    sizes.forEach((size, gap) => {
        ordered.push(...t.slice(next, next + size))
        next += size
        if (gap < n.length) ordered.push(n[gap])
    })
    return ordered
}

// Weighted sampling without replacement (Efraimidis–Spirakis): key = u^(1/w), take the top `count`.
function weightedSample<T>(items: T[], weight: (item: T) => number, count: number): T[] {
    return items
        .map((item) => ({ item, key: Math.random() ** (1 / weight(item)) }))
        .sort((a, b) => b.key - a.key)
        .slice(0, count)
        .map((entry) => entry.item)
}

function emptyStats(): ItemStats {
    return { ewmaLatency: 0, latencySamples: 0, ewmaErrorRate: 0, errorSamples: 0 }
}

// Plain running average until `window` samples, then an EWMA with weight 1 / window.
// Avoids both a 0-biased start and one early sample dominating.
function ewma(current: number, samples: number, value: number, window: number): number {
    const alpha = 1 / Math.min(samples + 1, window)
    return alpha * value + (1 - alpha) * current
}

// ==================================================
// 0. Clean keystrokes
// ==================================================

export interface CleanedSamples {
    errors: { bigram: string, key: string, error: boolean }[]
    latencies: { bigram: string, latencyMs: number }[]
}

export function cleanKeystrokes(log: Keystroke[], config = DEFAULT_CONFIG): CleanedSamples {
    const isCorrect = (k: Keystroke) => k.typed !== BACKSPACE && k.typed === k.expected

    // Player median latency for this match, from correct mid-word keystrokes.
    const playerMedian = median(
        log.filter((k) => isCorrect(k) && k.charIndex > 0).map((k) => k.latencyMs),
    )
    const latencyCap = Math.min(config.latencyCapMs, config.latencyCapMult * (playerMedian ?? Infinity))

    const result: CleanedSamples = { errors: [], latencies: [] }
    const attempted = new Set<string>()

    for (let i = 1; i < log.length; i++) {
        const p = log[i - 1]
        const k = log[i]
        if (k.typed === BACKSPACE) continue

        const position = `${k.wordIndex}:${k.charIndex}`
        const isRetype = attempted.has(position)
        attempted.add(position)

        if (isRetype || k.charIndex === 0) continue
        if (p.expected === ' ' || k.expected === ' ') continue

        const bigram = p.expected + k.expected
        const pWasError = p.typed !== BACKSPACE && !isCorrect(p)

        if (!pWasError) {
            result.errors.push({ bigram, key: k.expected, error: !isCorrect(k) })
        }
        if (isCorrect(p) && isCorrect(k) && k.latencyMs <= latencyCap) {
            result.latencies.push({ bigram, latencyMs: k.latencyMs })
        }
    }
    return result
}

// ==================================================
// 1. Update item stats
// ==================================================

// Call once per recorded match: it also counts every scheduled bigram one match closer to due.
// `now` decides the player's local day for the once-per-day promotion limit.
export function updateStats(
    player: PlayerData,
    samples: CleanedSamples,
    config = DEFAULT_CONFIG,
    now = new Date(),
): PlayerData {
    const bigramStats = { ...player.bigramStats }
    const keyStats = { ...player.keyStats }
    const window = config.ewmaWindow
    const pendingOf = (s: BigramStats): PendingBatch => s.pending ?? { latencies: [], attempts: 0 }

    for (const { bigram, key, error } of samples.errors) {
        const value = error ? 1 : 0
        for (const [stats, id] of [[bigramStats, bigram], [keyStats, key]] as const) {
            const s = { ...(stats[id] ?? emptyStats()) }
            s.ewmaErrorRate = ewma(s.ewmaErrorRate, s.errorSamples, value, window)
            s.errorSamples++
            stats[id] = s
        }
        if (classifyBigram(bigram)) {
            const pending = pendingOf(bigramStats[bigram])
            bigramStats[bigram].pending = { ...pending, attempts: pending.attempts + 1 }
        }
    }
    for (const { bigram, latencyMs } of samples.latencies) {
        const s: BigramStats = { ...(bigramStats[bigram] ?? emptyStats()) }
        s.ewmaLatency = ewma(s.ewmaLatency, s.latencySamples, latencyMs, window)
        s.latencySamples++
        if (classifyBigram(bigram)) {
            const pending = pendingOf(s)
            s.pending = { ...pending, latencies: [...pending.latencies, latencyMs] }
        }
        bigramStats[bigram] = s
    }
    return scheduleReviews({ ...player, bigramStats, keyStats }, config, now)
}

// ==================================================
// 1b. Review schedule (spaced repetition per bigram)
// ==================================================

type Grade = 'pass' | 'stay' | 'fail'

// Where a bigram's first grade starts from: neutral, so it lands in a struggling box only by failing.
const START_BOX = 2

// Pass and fail lines are relative to the bigram's class, with a gap between them so a
// bigram near a line doesn't flip boxes on noise. `latencyMs` is null when unknown.
function grade(
    latencyMs: number | null,
    errorRate: number,
    base: { latency: number, errorRate: number },
    config: WordEngineConfig,
): Grade {
    if (errorRate > base.errorRate + config.failErrorGap) return 'fail'
    if (latencyMs !== null && latencyMs >= base.latency * config.failRatio) return 'fail'
    if (latencyMs !== null && latencyMs <= base.latency * config.passRatio
        && errorRate <= base.errorRate + config.passErrorGap) return 'pass'
    return 'stay'
}

// The bigram's error rate pulled toward its class rate by kConf samples, so a few early
// attempts can't fail it on one typo (1 error in 8 attempts reads as 5.6%, not 12.5%).
function smoothedErrorRate(s: ItemStats, classRate: number, config: WordEngineConfig): number {
    const n = Math.min(s.errorSamples, config.ewmaWindow)
    return (s.ewmaErrorRate * n + classRate * config.kConf) / (n + config.kConf)
}

function localDay(date: Date): string {
    const pad = (n: number) => String(n).padStart(2, '0')
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

// Counts scheduled bigrams down to due, then grades every bigram with a full batch, on the
// batch's median latency and the bigram's smoothed running error rate:
// pass -> up a box (at most once per local day), fail -> down a box, otherwise stay.
// A first grade starts from the neutral START_BOX. Needs class baselines.
function scheduleReviews(player: PlayerData, config: WordEngineConfig, now: Date): PlayerData {
    const baselines = computeBaselines(player, config)
    const today = localDay(now)
    const topBox = config.boxIntervals.length - 1
    const bigramStats = { ...player.bigramStats }

    for (const [bigram, s] of Object.entries(bigramStats)) {
        let schedule = s.schedule && { ...s.schedule, dueIn: Math.max(0, s.schedule.dueIn - 1) }
        let pending = s.pending
        const cls = classifyBigram(bigram)

        if (baselines && cls && pending && pending.attempts >= config.gradeSamples) {
            const base = baselines[cls]
            const result = grade(median(pending.latencies), smoothedErrorRate(s, base.errorRate, config), base, config)
            const box = schedule?.box ?? START_BOX
            const promote = result === 'pass' && box < topBox && schedule?.lastPromotedDay !== today
            const next = promote ? box + 1 : result === 'fail' ? Math.max(0, box - 1) : box
            schedule = {
                box: next,
                dueIn: config.boxIntervals[next] - 1,
                lastPromotedDay: promote ? today : schedule?.lastPromotedDay ?? null,
            }
            pending = { latencies: [], attempts: 0 }
        }
        if (schedule !== s.schedule || pending !== s.pending) bigramStats[bigram] = { ...s, schedule, pending }
    }
    return { ...player, bigramStats }
}

// ==================================================
// 2. Class baselines
// ==================================================

// Returns null when no bigram has enough samples yet (cold start).
export function computeBaselines(player: PlayerData, config = DEFAULT_CONFIG): Baselines | null {
    const qualifying = Object.entries(player.bigramStats)
        .filter(([, s]) => s.latencySamples >= config.minSamples)
        .map(([bigram, s]) => ({ cls: classifyBigram(bigram), s }))
        .filter((q) => q.cls !== null)

    const overallLatency = median(qualifying.map((q) => q.s.ewmaLatency))
    const overallError = median(qualifying.map((q) => q.s.ewmaErrorRate))
    if (overallLatency === null || overallError === null) return null

    const baselines = {} as Baselines
    for (const cls of BIGRAM_CLASSES) {
        const inClass = qualifying.filter((q) => q.cls === cls)
        const enough = inClass.length >= config.minClassBigrams
        baselines[cls] = {
            latency: enough ? median(inClass.map((q) => q.s.ewmaLatency))! : overallLatency,
            errorRate: enough ? median(inClass.map((q) => q.s.ewmaErrorRate))! : overallError,
        }
    }
    return baselines
}

// ==================================================
// 3. Weakness
// ==================================================

export function bigramWeakness(
    bigram: string,
    player: PlayerData,
    baselines: Baselines,
    config = DEFAULT_CONFIG,
): number {
    const s = player.bigramStats[bigram]
    const cls = classifyBigram(bigram)
    if (!s || !cls) return 0

    const base = baselines[cls]
    const latencyGap = s.latencySamples > 0 ? Math.max(0, s.ewmaLatency / base.latency - 1) : 0
    const errorGap = Math.max(0, s.ewmaErrorRate - base.errorRate)
    const latencyConfidence = s.latencySamples / (s.latencySamples + config.kConf)
    const errorConfidence = s.errorSamples / (s.errorSamples + config.kConf)

    return latencyGap * latencyConfidence + config.kErr * errorGap * errorConfidence
}

// Boxes at or below this are still being practised; above it a due bigram is only reviewed.
const STRUGGLING_BOX = 1

// How strongly a bigram pulls words into the targeted share of the next bank.
// Graded bigrams pull only when due. Struggling ones (box 0-1) pull dueFloor plus their
// weakness, so the weakest win the most slots; passing ones pull just dueFloor, enough to
// get reviewed without crowding out practice. Ungraded bigrams pull only if their saved
// stats already fail the review lines, which avoids drilling pairs that are slow by chance.
export function targetWeight(
    bigram: string,
    player: PlayerData,
    baselines: Baselines,
    config = DEFAULT_CONFIG,
): number {
    const s = player.bigramStats[bigram]
    const cls = classifyBigram(bigram)
    if (!s || !cls) return 0

    const weakness = bigramWeakness(bigram, player, baselines, config)
    if (s.schedule) {
        if (s.schedule.dueIn > 0) return 0
        return config.dueFloor + (s.schedule.box <= STRUGGLING_BOX ? weakness : 0)
    }

    const base = baselines[cls]
    const latency = s.latencySamples >= config.gradeSamples ? s.ewmaLatency : null
    return grade(latency, smoothedErrorRate(s, base.errorRate, config), base, config) === 'fail' ? weakness : 0
}

// ==================================================
// 4. Score words
// ==================================================

export function scoreWord(word: Word, weakness: (bigram: string) => number): number {
    if (word.bigrams.length === 0) return 0
    const total = word.bigrams.reduce((sum, b) => sum + weakness(b), 0)
    return total / word.bigrams.length
}

// ==================================================
// 5. Pick mode
// ==================================================

export function pickMode(player: PlayerData | null, baselines: Baselines | null, config = DEFAULT_CONFIG): Mode {
    if (player && player.netWpm < config.beginnerWpm) return 'beginner'
    if (!baselines) return 'cold_start'
    return 'speed'
}

// ==================================================
// Output: word bank
// ==================================================

export interface FocusedBigram {
    bigram: string
    cls: BigramClass
    weakness: number
    latencyMs: number
    classLatencyMs: number
    errorRate: number
    classErrorRate: number
    latencySamples: number
    errorSamples: number
    words: string[]     // targeted words containing this bigram
}

export interface BuiltWordBank {
    words: Word[]       // the bank in play order: targeted words in runs of at most maxTargetedRun
    targeted: Word[]    // picked by weakness
    natural: Word[]     // picked at random from the most frequent words
    mode: Mode
    netWpm: number | null
    focusedBigrams: FocusedBigram[] // weak bigrams in the targeted words, weakest first
}

function findFocusedBigrams(
    targeted: Word[],
    player: PlayerData,
    baselines: Baselines,
    config: WordEngineConfig,
): FocusedBigram[] {
    const wordsByBigram = new Map<string, Set<string>>()
    for (const word of targeted) {
        for (const bigram of word.bigrams) {
            if (targetWeight(bigram, player, baselines, config) <= 0) continue
            if (!wordsByBigram.has(bigram)) wordsByBigram.set(bigram, new Set())
            wordsByBigram.get(bigram)!.add(word.word)
        }
    }
    return [...wordsByBigram].map(([bigram, words]) => {
        const s = player.bigramStats[bigram]
        const cls = classifyBigram(bigram)!
        return {
            bigram,
            cls,
            weakness: bigramWeakness(bigram, player, baselines, config),
            latencyMs: s.ewmaLatency,
            classLatencyMs: baselines[cls].latency,
            errorRate: s.ewmaErrorRate,
            classErrorRate: baselines[cls].errorRate,
            latencySamples: s.latencySamples,
            errorSamples: s.errorSamples,
            words: [...words],
        }
    }).sort((a, b) => b.weakness - a.weakness)
}

// `words` must be sorted by rank. `recentWords` = words from the last few banks: targeted
// words are picked from outside it first, then topped up from it if too few others are left.
// Beginner mode is not defined yet, so it falls back to frequency sampling like cold start.
export function buildWordBank(
    words: Word[],
    count: number,
    player: PlayerData | null = null,
    recentWords: ReadonlySet<string> = new Set(),
    config = DEFAULT_CONFIG,
): BuiltWordBank {
    const baselines = player ? computeBaselines(player, config) : null
    const mode = pickMode(player, baselines, config)
    const weight = mode === 'speed' && player && baselines
        ? (b: string) => targetWeight(b, player, baselines, config)
        : null
    const { words: bank, targeted, natural } = assembleBank(words, count, weight, recentWords, config)

    return {
        words: bank,
        targeted,
        natural,
        mode,
        netWpm: player?.netWpm ?? null,
        focusedBigrams: player && baselines ? findFocusedBigrams(targeted, player, baselines, config) : [],
    }
}

export interface SharedWordBank {
    words: Word[]       // the bank in play order, the same for every player
    targeted: Word[]    // picked by the players' average target weight
    natural: Word[]     // picked at random from the most frequent words
}

// One bank for a versus match, targeting the bigrams the players miss most on average.
// Each player's target weights are relative to their own class baselines, so players of
// different speeds average fairly. A bigram every player misses outweighs one only one
// player misses. A player who would get common words only in a solo bank (null for a
// guest, cold start or beginner) adds a weight of 0. If nobody adds weight, the bank is
// common words only.
export function buildSharedWordBank(
    words: Word[],
    count: number,
    players: readonly (PlayerData | null)[],
    recentWords: ReadonlySet<string> = new Set(),
    config = DEFAULT_CONFIG,
): SharedWordBank {
    const weights = players.flatMap((player) => {
        if (!player) return []
        const baselines = computeBaselines(player, config)
        if (pickMode(player, baselines, config) !== 'speed' || !baselines) return []
        return [(b: string) => targetWeight(b, player, baselines, config)]
    })
    const weight = weights.length > 0
        ? (b: string) => weights.reduce((sum, w) => sum + w(b), 0) / players.length
        : null
    return assembleBank(words, count, weight, recentWords, config)
}

// Picks the targeted share by `weight` (null = common words only), fills the rest from the
// most frequent words and puts the bank in play order.
function assembleBank(
    words: Word[],
    count: number,
    weight: ((bigram: string) => number) | null,
    recentWords: ReadonlySet<string>,
    config: WordEngineConfig,
): SharedWordBank {
    let targeted: Word[] = []
    if (weight) {
        const candidates = words
            .filter((w) => w.length >= config.minWordLength)
            .map((w) => ({ w, score: scoreWord(w, weight) }))
            .filter((c) => c.score > 0)
        const targetedCount = Math.round(count * config.targetedRatio)
        const fresh = candidates.filter((c) => !recentWords.has(c.w.word))
        const recent = candidates.filter((c) => recentWords.has(c.w.word))
        const picked = weightedSample(fresh, (c) => c.score, targetedCount)
        picked.push(...weightedSample(recent, (c) => c.score, targetedCount - picked.length))
        targeted = picked.map((c) => c.w)
    }

    // Fill the rest uniformly from the most frequent words.
    const chosen = new Set(targeted.map((w) => w.word))
    const pool = words.slice(0, config.frequencyPool).filter((w) => !chosen.has(w.word))
    const natural = shuffle(pool).slice(0, count - targeted.length)

    return { words: interleave(targeted, natural, config.maxTargetedRun), targeted, natural }
}

export function getWordBank(
    words: Word[],
    count: number,
    player: PlayerData | null = null,
    recentWords: ReadonlySet<string> = new Set(),
    config = DEFAULT_CONFIG,
): Word[] {
    return buildWordBank(words, count, player, recentWords, config).words
}

// ==================================================
// Output: player feedback
// ==================================================

export interface PlayerFeedback {
    weakestBigrams: { bigram: string, weakness: number }[]
    classSummary: { cls: BigramClass, latencyMs: number, vsAlternationMs: number }[]
    handSummary: { left: number | null, right: number | null }   // accuracy 0–1
}

export function getFeedback(player: PlayerData, config = DEFAULT_CONFIG): PlayerFeedback {
    const baselines = computeBaselines(player, config)

    const weakestBigrams = baselines
        ? Object.keys(player.bigramStats)
            .map((bigram) => ({ bigram, weakness: bigramWeakness(bigram, player, baselines, config) }))
            .filter((b) => b.weakness > 0)
            .sort((a, b) => b.weakness - a.weakness)
            .slice(0, 5)
        : []

    const classSummary = baselines
        ? BIGRAM_CLASSES.map((cls) => ({
            cls,
            latencyMs: baselines[cls].latency,
            vsAlternationMs: baselines[cls].latency - baselines.alternation.latency,
        }))
        : []

    // Sample-weighted accuracy per hand.
    const hands = { L: { errors: 0, samples: 0 }, R: { errors: 0, samples: 0 } }
    for (const [key, s] of Object.entries(player.keyStats)) {
        const pos = LAYOUT[key]
        if (!pos) continue
        hands[pos[0]].errors += s.ewmaErrorRate * s.errorSamples
        hands[pos[0]].samples += s.errorSamples
    }
    const accuracy = (h: { errors: number, samples: number }) =>
        h.samples > 0 ? 1 - h.errors / h.samples : null

    return {
        weakestBigrams,
        classSummary,
        handSummary: { left: accuracy(hands.L), right: accuracy(hands.R) },
    }
}
