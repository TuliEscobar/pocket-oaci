import { GoogleGenerativeAI } from '@google/generative-ai';
import { Pinecone } from '@pinecone-database/pinecone';
import fs from 'fs';
import path from 'path';

export interface RAGSource {
    text: string;
    source: string;
    section?: string;
    chapter?: string;
    score: number;
}

export interface RAGResult {
    answer?: string;
    stream?: any; // GenerateContentStreamResult
    fallbackText?: string;
    sources: RAGSource[];
    model: string;
}

interface LocalChunk {
    id: string;
    text: string;
    source: string;
    section?: string;
    chapter?: string;
    tokens: Map<string, number>;
    length: number;
    isArg: boolean;
}

// Cached in-memory BM25 corpus for sub-10ms lexical retrieval across all 7,740+ regulatory chunks
let cachedCorpus: {
    chunks: LocalChunk[];
    df: Map<string, number>;
    avgLen: number;
} | null = null;

const STOP_WORDS = new Set([
    'el', 'la', 'los', 'las', 'un', 'una', 'unos', 'unas', 'de', 'del', 'en', 'y', 'o', 'a',
    'para', 'por', 'con', 'sin', 'sobre', 'entre', 'hasta', 'desde', 'que', 'cual', 'cuales',
    'como', 'cuando', 'donde', 'quien', 'es', 'son', 'ser', 'esta', 'estan', 'segun', 'hay',
    'the', 'of', 'and', 'to', 'in', 'for', 'with', 'is', 'are', 'what', 'which', 'how', 'when',
    'where', 'from', 'by', 'on', 'at', 'an', 'be', 'or', 'as', 'that', 'this'
]);

function normalizeToken(str: string): string {
    return str
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '');
}

function tokenize(text: string): string[] {
    return normalizeToken(text)
        .split(/[^a-z0-9]+/)
        .filter(t => t.length >= 2 && !STOP_WORDS.has(t));
}

function isArgentineDoc(source: string): boolean {
    const s = source.toLowerCase();
    return (
        s.includes('raac') ||
        s.includes('aip') ||
        s.includes('parte-') ||
        s.includes('progen') ||
        s.includes('gope') ||
        s.includes('enr ') ||
        s.includes('carta ') ||
        s.includes('sup ') ||
        s.includes('inf ')
    );
}

function loadLocalCorpus() {
    if (cachedCorpus) return cachedCorpus;

    const chunksDir = path.join(process.cwd(), 'data', 'chunks');
    const chunks: LocalChunk[] = [];
    const df = new Map<string, number>();
    let totalLen = 0;

    if (!fs.existsSync(chunksDir)) {
        cachedCorpus = { chunks: [], df, avgLen: 1 };
        return cachedCorpus;
    }

    const files = fs.readdirSync(chunksDir).filter(f => f.endsWith('.json'));
    for (const file of files) {
        try {
            const raw = fs.readFileSync(path.join(chunksDir, file), 'utf-8');
            const parsed = JSON.parse(raw);
            if (!Array.isArray(parsed)) continue;

            for (const item of parsed) {
                const text = String(item.text || '').trim();
                if (!text) continue;
                const source = String(item.metadata?.source || file.replace(/\.json$/i, ''));
                const toks = tokenize(`${source} ${text}`);
                const tf = new Map<string, number>();
                for (const tok of toks) {
                    tf.set(tok, (tf.get(tok) || 0) + 1);
                }
                for (const uniqueTok of tf.keys()) {
                    df.set(uniqueTok, (df.get(uniqueTok) || 0) + 1);
                }
                totalLen += toks.length;
                chunks.push({
                    id: String(item.id || `${source}-${chunks.length}`),
                    text,
                    source,
                    section: item.metadata?.section,
                    chapter: item.metadata?.chapter,
                    tokens: tf,
                    length: toks.length || 1,
                    isArg: isArgentineDoc(source),
                });
            }
        } catch (err) {
            console.warn(`[RAG] Could not parse chunk file ${file}:`, err);
        }
    }

    cachedCorpus = {
        chunks,
        df,
        avgLen: chunks.length > 0 ? totalLen / chunks.length : 1,
    };
    return cachedCorpus;
}

function searchLocalBM25(question: string, jurisdiction: 'ICAO' | 'ARG', topK: number = 8): RAGSource[] {
    const corpus = loadLocalCorpus();
    if (corpus.chunks.length === 0) return [];

    const queryTokens = Array.from(new Set(tokenize(question)));
    if (queryTokens.length === 0) return [];

    const N = corpus.chunks.length;
    const k1 = 1.5;
    const b = 0.75;

    const scored: { chunk: LocalChunk; score: number }[] = [];

    for (const chunk of corpus.chunks) {
        let score = 0;
        for (const qt of queryTokens) {
            const tf = chunk.tokens.get(qt) || 0;
            if (tf === 0) continue;
            const docFreq = corpus.df.get(qt) || 1;
            const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
            const denom = tf + k1 * (1 - b + b * (chunk.length / corpus.avgLen));
            score += idf * ((tf * (k1 + 1)) / denom);
        }

        if (score > 0) {
            // Jurisdiction alignment boost
            if (jurisdiction === 'ARG' && chunk.isArg) score *= 1.35;
            if (jurisdiction === 'ICAO' && !chunk.isArg) score *= 1.25;
            scored.push({ chunk, score });
        }
    }

    scored.sort((a, b) => b.score - a.score);
    const maxScore = scored[0]?.score || 1;

    return scored.slice(0, topK).map(({ chunk, score }) => ({
        text: chunk.text,
        source: chunk.source,
        section: chunk.section,
        chapter: chunk.chapter,
        score: Number((score / maxScore).toFixed(4)),
    }));
}

async function generate768Embedding(question: string, apiKey: string): Promise<number[] | null> {
    if (!apiKey) return null;
    try {
        const res = await fetch(
            `https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:embedContent?key=${apiKey}`,
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    model: 'models/gemini-embedding-001',
                    content: { parts: [{ text: question }] },
                    outputDimensionality: 768,
                }),
            }
        );
        if (!res.ok) return null;
        const data = await res.json();
        const vals: number[] | undefined = data?.embedding?.values;
        if (!vals || vals.length !== 768) return null;
        const norm = Math.sqrt(vals.reduce((s, v) => s + v * v, 0)) || 1;
        return vals.map(v => v / norm);
    } catch {
        return null;
    }
}

async function searchPinecone(question: string, apiKey: string, pineconeKey: string, topK: number = 6): Promise<RAGSource[]> {
    if (!pineconeKey || !apiKey) return [];
    try {
        const vec = await generate768Embedding(question, apiKey);
        if (!vec) return [];

        const pc = new Pinecone({ apiKey: pineconeKey });
        const index = pc.index('oaci-docs');
        const searchResults = await index.query({
            vector: vec,
            topK,
            includeMetadata: true,
        });

        return (searchResults.matches || [])
            .filter(m => m.metadata?.text)
            .map(match => ({
                text: String(match.metadata?.text || ''),
                source: String(match.metadata?.source || 'ICAO/RAAC Document'),
                section: match.metadata?.section as string | undefined,
                chapter: match.metadata?.chapter as string | undefined,
                score: match.score || 0,
            }));
    } catch (err) {
        console.warn('[RAG] Pinecone query skipped:', err);
        return [];
    }
}

export async function retrieveRAGSources(
    question: string,
    jurisdiction: 'ICAO' | 'ARG' = 'ICAO',
    topK: number = 8
): Promise<RAGSource[]> {
    const apiKey = process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY || '';
    const pineconeKey = process.env.PINECONE_API_KEY || '';

    const [bm25Results, pineconeResults] = await Promise.all([
        Promise.resolve(searchLocalBM25(question, jurisdiction, topK)),
        searchPinecone(question, apiKey, pineconeKey, 4),
    ]);

    // Merge deduplicating by text prefix, prioritizing high-precision BM25 + semantic matches
    const seen = new Set<string>();
    const merged: RAGSource[] = [];

    for (const src of [...bm25Results, ...pineconeResults]) {
        const key = src.text.slice(0, 120).trim();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        merged.push(src);
        if (merged.length >= topK) break;
    }

    return merged;
}

export function buildExtractiveFallback(
    question: string,
    sources: RAGSource[],
    locale: string = 'es',
    jurisdiction: 'ICAO' | 'ARG' = 'ICAO'
): string {
    if (sources.length === 0) {
        return locale === 'es'
            ? 'No se encontraron fragmentos regulatorios exactos para esta consulta. Intente especificar el documento o código aeronáutico (ej. **RAAC Parte 91**, **Doc 4444**, **AIP ENR**, **SARE**).'
            : 'No exact regulatory excerpts were found for this query. Try specifying the document or aeronautical code (e.g., **ICAO Doc 4444**, **Annex 15**, **RAAC Part 91**).';
    }

    const header =
        locale === 'es'
            ? `**Extractos normativos oficiales recuperados (${jurisdiction === 'ARG' ? 'RAAC / AIP Argentina / OACI' : 'Normativa Internacional OACI'}):**\n\n`
            : `**Official Regulatory Excerpts Retrieved (${jurisdiction === 'ARG' ? 'RAAC / AIP Argentina' : 'ICAO International Standards'}):**\n\n`;

    const bullets = sources.slice(0, 4).map(s => {
        const cleanText = s.text.replace(/\s+/g, ' ').trim();
        const excerpt = cleanText.length > 520 ? cleanText.slice(0, 520) + '…' : cleanText;
        const label = s.section ? `${s.source} (${s.section})` : s.source;
        return `* **${label}:** ${excerpt}`;
    });

    return header + bullets.join('\n\n');
}

export async function queryRAG(
    question: string,
    locale: string = 'es',
    jurisdiction: 'ICAO' | 'ARG' = 'ICAO'
): Promise<RAGResult> {
    const startTime = Date.now();
    const apiKey = process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY || '';
    const genAI = new GoogleGenerativeAI(apiKey);

    // 1. Hybrid Retrieval (BM25 + Pinecone 768d)
    const sources = await retrieveRAGSources(question, jurisdiction, 8);

    const context = sources
        .map((s, i) => `[Fragmento ${i + 1} - ${s.source}${s.section ? `, Sección ${s.section}` : ''}]\n${s.text}`)
        .join('\n\n---\n\n');

    const systemPrompt =
        locale === 'es'
            ? `Eres OACI.ai, un asistente técnico especializado EXCLUSIVAMENTE en regulaciones de aviación civil internacional y argentina.

CONTEXTO DE DOCUMENTOS (${jurisdiction === 'ARG' ? 'PRIORIDAD: REGULACIONES ARGENTINAS (RAAC / AIP)' : 'NORMATIVA OACI'}):
${context}

INSTRUCCIONES CRÍTICAS:
- Ve directo al punto, sin saludos ni frases de relleno.
- Extrae y presenta datos específicos en **negritas**: velocidades, altitudes, mínimos meteorológicos, niveles de vuelo, tiempos y referencias normativas.
- Si la jurisdicción es ARG, prioriza RAAC y AIP Argentina; si es ICAO, prioriza Doc 4444 y Anexos OACI.
- Usa viñetas o tablas Markdown claras. No agregues sección de "Fuentes" al final (la UI ya las muestra).
- Responde SOLO en ESPAÑOL.`
            : `You are OACI.ai, a technical assistant specialized EXCLUSIVELY in international and regional civil aviation regulations.

DOCUMENT CONTEXT (${jurisdiction === 'ARG' ? 'PRIORITY: ARGENTINE REGULATIONS (RAAC / AIP)' : 'ICAO STANDARDS'}):
${context}

CRITICAL INSTRUCTIONS:
- Get straight to the point without greetings or filler phrases.
- Extract and highlight concrete technical values in **bold**: speeds, altitudes, weather minima, flight levels, times, and regulatory references.
- Use clear Markdown bullet points or tables. Do not append a "Sources" list at the end (the UI renders source badges automatically).
- Answer ONLY in ENGLISH.`;

    if (!apiKey) {
        return {
            fallbackText: buildExtractiveFallback(question, sources, locale, jurisdiction),
            sources,
            model: 'Hybrid RAG Extractive Engine',
        };
    }

    for (const candidateModel of ['gemini-2.5-flash', 'gemini-2.5-flash-lite']) {
        try {
            const model = genAI.getGenerativeModel({ model: candidateModel });
            const chat = model.startChat({
                history: [
                    { role: 'user', parts: [{ text: systemPrompt }] },
                    {
                        role: 'model',
                        parts: [
                            {
                                text:
                                    locale === 'es'
                                        ? 'Entendido. Proporcionaré información técnica precisa basada en la normativa.'
                                        : 'Understood. I will provide accurate technical regulatory information.',
                            },
                        ],
                    },
                ],
            });

            const result = await chat.sendMessageStream(question);
            console.log(`[RAG] Completed setup with ${candidateModel} in ${Date.now() - startTime}ms`);
            return {
                stream: result,
                sources,
                model: `${candidateModel} + Hybrid RAG`,
            };
        } catch (err: any) {
            console.warn(`[RAG] Model ${candidateModel} unavailable:`, err.message);
        }
    }

    // Resilient extractive RAG fallback so live demos never throw HTTP 500
    return {
        fallbackText: buildExtractiveFallback(question, sources, locale, jurisdiction),
        sources,
        model: 'Hybrid RAG Extractive Engine',
    };
}

export async function isRAGConfigured(): Promise<boolean> {
    try {
        const corpus = loadLocalCorpus();
        if (corpus.chunks.length > 0) return true;

        if (!process.env.PINECONE_API_KEY) return false;
        const pc = new Pinecone({ apiKey: process.env.PINECONE_API_KEY });
        const existingIndexes = await pc.listIndexes();
        return existingIndexes.indexes?.some(idx => idx.name === 'oaci-docs') || false;
    } catch {
        return false;
    }
}
