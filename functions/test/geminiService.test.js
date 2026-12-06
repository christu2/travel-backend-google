const { describe, test, expect, beforeEach, afterEach } = require('@jest/globals');
const {
    callGemini,
    handleCopilotChat,
    generateTripDossierAndDraft,
    formatDossierEmailHtml
} = require('../geminiService');

describe('geminiService', () => {
    const originalFetch = global.fetch;
    const originalEnvKey = process.env.GEMINI_API_KEY;

    beforeEach(() => {
        delete process.env.GEMINI_API_KEY;
        global.fetch = jest.fn();
    });

    afterEach(() => {
        global.fetch = originalFetch;
        if (originalEnvKey !== undefined) {
            process.env.GEMINI_API_KEY = originalEnvKey;
        } else {
            delete process.env.GEMINI_API_KEY;
        }
        jest.restoreAllMocks();
    });

    test('callGemini throws when no API key is configured', async () => {
        await expect(callGemini({ prompt: 'Hello' })).rejects.toThrow('GEMINI_API_KEY is not configured');
    });

    test('callGemini parses JSON mode responses and sends systemInstruction', async () => {
        global.fetch.mockResolvedValueOnce({
            ok: true,
            json: async () => ({
                candidates: [{ content: { parts: [{ text: '{"reply":"Done","actionSummary":"Added Paris"}' }] } }]
            })
        });

        const result = await callGemini({
            prompt: 'Plan Paris',
            systemInstruction: 'Be helpful',
            apiKey: 'test-key',
            jsonMode: true
        });

        expect(result).toEqual({ reply: 'Done', actionSummary: 'Added Paris' });
        expect(global.fetch).toHaveBeenCalledTimes(1);
        const [url, options] = global.fetch.mock.calls[0];
        expect(url).toContain('key=test-key');
        const body = JSON.parse(options.body);
        expect(body.generationConfig.responseMimeType).toBe('application/json');
        expect(body.systemInstruction.parts[0].text).toBe('Be helpful');
    });

    test('callGemini falls back to next model on 429/404/503 and strips thinkingConfig on lite models', async () => {
        global.fetch
            .mockResolvedValueOnce({
                ok: false,
                status: 429,
                text: async () => 'Rate limited'
            })
            .mockResolvedValueOnce({
                ok: false,
                status: 404,
                text: async () => 'Not found'
            })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({
                    candidates: [{ content: { parts: [{ text: 'Fallback succeeded' }] } }]
                })
            });

        const text = await callGemini({ prompt: 'Hello', apiKey: 'test-key', model: 'gemini-3.5-flash' });
        expect(text).toBe('Fallback succeeded');
        expect(global.fetch).toHaveBeenCalledTimes(3);

        // 3rd attempt hits gemini-3.1-flash-lite and should strip thinkingConfig
        const thirdBody = JSON.parse(global.fetch.mock.calls[2][1].body);
        expect(thirdBody.generationConfig.thinkingConfig).toBeUndefined();
    });

    test('callGemini falls back from invalid client override key to server GEMINI_API_KEY', async () => {
        process.env.GEMINI_API_KEY = 'server-key';
        global.fetch
            .mockResolvedValueOnce({
                ok: false,
                status: 403,
                text: async () => 'Invalid client key'
            })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({
                    candidates: [{ content: { parts: [{ text: 'Server key worked' }] } }]
                })
            });

        const res = await callGemini({ prompt: 'Hi', apiKey: 'bad-client-key' });
        expect(res).toBe('Server key worked');
        expect(global.fetch.mock.calls[1][0]).toContain('key=server-key');
    });

    test('callGemini throws on empty candidates or invalid JSON in jsonMode', async () => {
        global.fetch.mockResolvedValueOnce({
            ok: true,
            json: async () => ({ candidates: [] })
        });
        await expect(callGemini({ prompt: 'Hi', apiKey: 'k' })).rejects.toThrow('Empty response received from Gemini API');

        global.fetch.mockResolvedValueOnce({
            ok: true,
            json: async () => ({
                candidates: [{ content: { parts: [{ text: 'not valid json {' }] } }]
            })
        });
        await expect(callGemini({ prompt: 'Hi', apiKey: 'k', jsonMode: true })).rejects.toThrow('Invalid JSON returned from Gemini');
    });

    test('handleCopilotChat windows history to last 8 turns and returns structured payload', async () => {
        global.fetch.mockResolvedValueOnce({
            ok: true,
            json: async () => ({
                candidates: [{
                    content: {
                        parts: [{
                            text: JSON.stringify({
                                reply: 'Updated flight AF 11',
                                updatedRecommendation: { tripOverview: 'Paris trip' },
                                actionSummary: 'Added AF 11'
                            })
                        }]
                    }
                }]
            })
        });

        const longHistory = Array.from({ length: 12 }, (_, i) => ({
            role: i % 2 === 0 ? 'user' : 'assistant',
            text: `msg-${i}`
        }));

        const res = await handleCopilotChat({
            message: 'Add AF 11',
            history: longHistory,
            tripContext: { destinations: ['Paris'] },
            apiKey: 'k'
        });

        expect(res).toEqual({
            success: true,
            reply: 'Updated flight AF 11',
            updatedRecommendation: { tripOverview: 'Paris trip' },
            actionSummary: 'Added AF 11'
        });

        const body = JSON.parse(global.fetch.mock.calls[0][1].body);
        // 8 history items + 1 current message
        expect(body.contents).toHaveLength(9);
        expect(body.contents[0].parts[0].text).toBe('msg-4');
        expect(body.contents[8].parts[0].text).toBe('Add AF 11');
    });

    test('generateTripDossierAndDraft formats trip dates & loyalty balances into prompt', async () => {
        global.fetch.mockResolvedValueOnce({
            ok: true,
            json: async () => ({
                candidates: [{
                    content: {
                        parts: [{
                            text: JSON.stringify({
                                executiveDossier: { logisticsStrategy: 'Fly direct' },
                                recommendation: { tripOverview: 'Great trip' }
                            })
                        }]
                    }
                }]
            })
        });

        const res = await generateTripDossierAndDraft(
            {
                destinations: ['Tokyo', 'Kyoto'],
                startDate: { toDate: () => new Date('2026-10-01T12:00:00Z') },
                endDate: { toDate: () => new Date('2026-10-10T12:00:00Z') },
                petFriendly: true
            },
            { creditCard: { Chase: 120000 }, totalPoints: 120000 },
            'k'
        );

        expect(res.executiveDossier.logisticsStrategy).toBe('Fly direct');
        const body = JSON.parse(global.fetch.mock.calls[0][1].body);
        const promptText = body.contents[0].parts[0].text;
        expect(promptText).toContain('Tokyo, Kyoto');
        expect(promptText).toContain('2026-10-01 to 2026-10-10');
        expect(promptText).toContain('YES');
        expect(promptText).toContain('120000');
    });

    test('formatDossierEmailHtml handles empty input and escapes HTML in dossier fields', () => {
        expect(formatDossierEmailHtml(null)).toBe('');
        expect(formatDossierEmailHtml({})).toBe('');

        const html = formatDossierEmailHtml({
            executiveDossier: {
                logisticsStrategy: '<script>alert(1)</script> Fly ANA',
                destinationSplitSummary: 'Tokyo & Kyoto',
                accommodationHighlights: 'Park Hyatt "Tokyo"',
                activitiesHighlights: 'Sushi > Ramen'
            }
        });

        expect(html).not.toContain('<script>');
        expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt; Fly ANA');
        expect(html).toContain('Tokyo &amp; Kyoto');
        expect(html).toContain('Park Hyatt &quot;Tokyo&quot;');
        expect(html).toContain('Sushi &gt; Ramen');
    });
});
