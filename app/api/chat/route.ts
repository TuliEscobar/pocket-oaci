import { GoogleGenerativeAI } from "@google/generative-ai";
import { NextResponse } from "next/server";
import { queryRAG, isRAGConfigured, retrieveRAGSources, buildExtractiveFallback } from "@/lib/rag/rag-service";
import { auth, clerkClient } from "@clerk/nextjs/server";
import { supabaseAdmin } from "@/lib/supabase";

export async function POST(req: Request) {
    console.time('[API] Total Request Duration');
    try {
        const { message, locale, jurisdiction, chatId: requestedChatId } = await req.json();

        // Obtener info del usuario autenticado (opcional para consulta gratuita)
        const { userId } = await auth();
        let chatId = requestedChatId;

        // Solo aplicar rate limiting si el usuario está autenticado
        if (userId) {
            // --- RATE LIMITING LOGIC ---
            const client = await clerkClient();
            const user = await client.users.getUser(userId);
            const metadata = user.publicMetadata as { plan?: string; daily_queries?: number; last_query_date?: string };

            const today = new Date().toISOString().split('T')[0];
            const lastDate = metadata.last_query_date || '';
            let currentCount = metadata.daily_queries || 0;

            if (lastDate !== today) {
                currentCount = 0;
            }

            const isPro = metadata.plan === 'pro';
            const DAILY_LIMIT = 10;

            if (!isPro && currentCount >= DAILY_LIMIT) {
                return NextResponse.json(
                    { error: "Daily limit reached. Upgrade to Pro for unlimited queries." },
                    { status: 403 }
                );
            }

            await client.users.updateUserMetadata(userId, {
                publicMetadata: {
                    ...metadata,
                    daily_queries: currentCount + 1,
                    last_query_date: today
                }
            });

            // --- CHAT HISTORY LOGIC ---
            if (!chatId) {
                const { data: newChat, error: chatError } = await supabaseAdmin
                    .from('chats')
                    .insert({
                        user_id: userId,
                        title: message.substring(0, 50) + '...'
                    })
                    .select()
                    .single();

                if (!chatError && newChat) {
                    chatId = newChat.id;
                } else {
                    console.error("Error creating chat:", chatError);
                }
            }

            if (chatId) {
                await supabaseAdmin.from('messages').insert({
                    chat_id: chatId,
                    role: 'user',
                    content: message
                });
            }
        }

        console.log(`💬 Query [${jurisdiction || 'ICAO'}] from user ${userId || 'anonymous'}: "${message}"`);

        const apiKey = process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY || "";
        const genAI = new GoogleGenerativeAI(apiKey);

        // Enforce language based on jurisdiction (respecting explicit locale if provided)
        const enforcedLocale = jurisdiction === 'ARG' ? 'es' : (locale === 'es' ? 'es' : 'en');

        const ragConfigured = await isRAGConfigured();

        let streamResult: any = null;
        let fallbackText: string | null = null;
        let sources: any[] = [];
        let modelName = "gemini-2.5-flash";
        let sourceLabel = "AI Generated";

        if (ragConfigured) {
            console.log(`🔍 Using Hybrid RAG (Jurisdiction: ${jurisdiction || 'ICAO'}, Language: ${enforcedLocale})...`);
            try {
                const ragResult = await queryRAG(message, enforcedLocale, jurisdiction);
                streamResult = ragResult.stream || null;
                fallbackText = ragResult.fallbackText || null;
                sources = ragResult.sources.map(s => ({
                    source: s.source,
                    section: s.section,
                    score: s.score,
                    preview: s.text.substring(0, 100) + '...'
                }));
                modelName = ragResult.model;
                sourceLabel = jurisdiction === 'ARG' ? "RAG - RAAC / AIP Argentina & ICAO" : "RAG - Official ICAO Documents";
            } catch (ragError: any) {
                console.error("RAG failed, falling back:", ragError.message);
            }
        }

        if (!streamResult && !fallbackText) {
            const systemPrompt = enforcedLocale === 'es'
                ? `Eres OACI.ai, un asistente técnico especializado EXCLUSIVAMENTE en regulaciones de aviación civil internacional. Ve directo al punto, sin saludos, resaltando valores técnicos en **negritas** y usando viñetas o tablas Markdown. Responde SOLO en ESPAÑOL.`
                : `You are OACI.ai, a technical assistant specialized EXCLUSIVELY in international civil aviation regulations. Get straight to the point without greetings, highlighting technical values in **bold** and using Markdown bullets or tables. Answer ONLY in ENGLISH.`;

            if (apiKey) {
                for (const candidate of ["gemini-2.5-flash", "gemini-2.5-flash-lite"]) {
                    try {
                        const model = genAI.getGenerativeModel({ model: candidate });
                        const chat = model.startChat({
                            history: [
                                { role: "user", parts: [{ text: systemPrompt }] },
                                { role: "model", parts: [{ text: enforcedLocale === 'es' ? "Entendido. Proporcionaré información técnica precisa." : "Understood. I will provide accurate technical information." }] },
                            ],
                        });
                        streamResult = await chat.sendMessageStream(message);
                        modelName = candidate;
                        sourceLabel = "AI Generated (Verify with Official Docs)";
                        break;
                    } catch (err: any) {
                        console.warn(`Fallback model ${candidate} failed:`, err.message);
                    }
                }
            }

            if (!streamResult) {
                const rawSources = await retrieveRAGSources(message, jurisdiction);
                sources = rawSources.map(s => ({
                    source: s.source,
                    section: s.section,
                    score: s.score,
                    preview: s.text.substring(0, 100) + '...'
                }));
                fallbackText = buildExtractiveFallback(message, rawSources, enforcedLocale, jurisdiction);
                modelName = "Hybrid RAG Extractive Engine";
                sourceLabel = "RAG - Official Regulatory Excerpts";
            }
        }

        const encoder = new TextEncoder();
        let fullResponse = "";

        const stream = new ReadableStream({
            async start(controller) {
                try {
                    const metadata = {
                        type: 'metadata',
                        sources: sources,
                        source: sourceLabel,
                        model: modelName,
                        chatId: chatId
                    };
                    controller.enqueue(encoder.encode(JSON.stringify(metadata) + '\n'));

                    if (streamResult) {
                        for await (const chunk of streamResult.stream) {
                            const chunkText = chunk.text();
                            if (chunkText) {
                                fullResponse += chunkText;
                                controller.enqueue(encoder.encode(JSON.stringify({ type: 'chunk', text: chunkText }) + '\n'));
                            }
                        }
                    } else if (fallbackText) {
                        fullResponse = fallbackText;
                        controller.enqueue(encoder.encode(JSON.stringify({ type: 'chunk', text: fallbackText }) + '\n'));
                    }

                    if (userId && chatId && fullResponse) {
                        await supabaseAdmin.from('messages').insert({
                            chat_id: chatId,
                            role: 'assistant',
                            content: fullResponse
                        });
                    }

                    console.timeEnd('[API] Total Request Duration');
                    controller.close();
                } catch (error) {
                    console.error("Streaming error:", error);
                    controller.error(error);
                }
            }
        });

        return new NextResponse(stream, {
            headers: {
                'Content-Type': 'application/x-ndjson; charset=utf-8',
                'Transfer-Encoding': 'chunked'
            }
        });

    } catch (error: any) {
        console.error("API Chat Fatal Error:", error);
        console.timeEnd('[API] Total Request Duration');
        return NextResponse.json(
            { error: `AI Error: ${error.message || "Unknown error"}` },
            { status: 500 }
        );
    }
}
