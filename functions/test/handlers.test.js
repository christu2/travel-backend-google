const { describe, test, expect, beforeEach, afterEach } = require('@jest/globals');

// Shared mock state for Firebase Admin SDK, Nodemailer, and Cloud Functions wrappers
const mockDocGets = new Map();
const mockCollectionQueries = new Map();
const mockUpdate = jest.fn();
const mockSet = jest.fn();
const mockAdd = jest.fn();
const mockBatchDelete = jest.fn();
const mockBatchCommit = jest.fn();
const mockRunTransaction = jest.fn();
const mockVerifyIdToken = jest.fn();
const mockDeleteUser = jest.fn();
const mockSendEachForMulticast = jest.fn();
const mockSendMail = jest.fn();

function makeDocRef(path) {
    return {
        __path: path,
        get: jest.fn(async () => {
            if (mockDocGets.has(path)) return mockDocGets.get(path);
            return { exists: false, data: () => undefined };
        }),
        update: jest.fn(async (data) => mockUpdate(path, data)),
        set: jest.fn(async (data) => mockSet(path, data)),
        collection: jest.fn((sub) => makeCollectionRef(`${path}/${sub}`))
    };
}

function makeCollectionRef(colPath) {
    return {
        doc: jest.fn((id) => makeDocRef(`${colPath}/${id}`)),
        add: jest.fn(async (data) => mockAdd(colPath, data)),
        where: jest.fn((field, op, val) => ({
            get: jest.fn(async () => {
                const key = `${colPath}:${field}${op}${val}`;
                const docs = mockCollectionQueries.get(key) || [];
                return {
                    docs,
                    forEach: (cb) => docs.forEach(cb)
                };
            })
        })),
        get: jest.fn(async () => {
            const docs = mockCollectionQueries.get(colPath) || [];
            return {
                docs,
                forEach: (cb) => docs.forEach(cb)
            };
        })
    };
}

const mockDb = {
    collection: jest.fn((name) => makeCollectionRef(name)),
    runTransaction: (...args) => mockRunTransaction(...args),
    batch: jest.fn(() => ({
        delete: mockBatchDelete,
        commit: mockBatchCommit
    }))
};

jest.mock('firebase-functions/v2/https', () => ({
    onRequest: (opts, handler) => Object.assign(handler, { __opts: opts })
}));

jest.mock('firebase-functions/v2/firestore', () => ({
    onDocumentCreated: (opts, handler) => Object.assign(handler, { __opts: opts }),
    onDocumentUpdated: (opts, handler) => Object.assign(handler, { __opts: opts })
}));

jest.mock('firebase-admin/app', () => ({
    initializeApp: jest.fn()
}));

jest.mock('firebase-admin/firestore', () => ({
    getFirestore: () => mockDb,
    Timestamp: {
        fromDate: (d) => ({
            _date: d,
            toDate: () => d
        })
    },
    FieldValue: {
        serverTimestamp: () => '__SERVER_TIMESTAMP__',
        arrayRemove: (...items) => ({ __arrayRemove: items })
    }
}));

jest.mock('firebase-admin/auth', () => ({
    getAuth: () => ({
        verifyIdToken: (...args) => mockVerifyIdToken(...args),
        deleteUser: (...args) => mockDeleteUser(...args)
    })
}));

jest.mock('firebase-admin/messaging', () => ({
    getMessaging: () => ({
        sendEachForMulticast: (...args) => mockSendEachForMulticast(...args)
    })
}));

jest.mock('nodemailer', () => ({
    createTransport: jest.fn(() => ({
        sendMail: (...args) => mockSendMail(...args)
    }))
}));

const handlers = require('../index');

function createMockRes() {
    const headers = {};
    const res = {
        statusCode: 200,
        body: null,
        headers,
        set: jest.fn((k, v) => { headers[k] = v; return res; }),
        status: jest.fn((code) => { res.statusCode = code; return res; }),
        json: jest.fn((payload) => { res.body = payload; return res; }),
        send: jest.fn((payload) => { res.body = payload; return res; })
    };
    return res;
}

describe('Cloud Functions Runtime Handler Tests', () => {
    const originalFetch = global.fetch;

    beforeEach(() => {
        jest.clearAllMocks();
        mockDocGets.clear();
        mockCollectionQueries.clear();
        global.fetch = jest.fn();
        process.env.GMAIL_APP_PASSWORD = 'test-gmail-password';
        process.env.GOOGLE_PLACES_API_KEY = 'secret-places-key';
        process.env.GEMINI_API_KEY = 'secret-gemini-key';
        mockSendMail.mockResolvedValue({ messageId: 'msg-1' });
        mockBatchCommit.mockResolvedValue(undefined);
        mockAdd.mockResolvedValue({ id: 'trip-created-123' });
        mockUpdate.mockResolvedValue(undefined);
    });

    afterEach(() => {
        global.fetch = originalFetch;
        delete process.env.GMAIL_APP_PASSWORD;
        delete process.env.GOOGLE_PLACES_API_KEY;
        delete process.env.GEMINI_API_KEY;
    });

    describe('CORS & Auth Enforcement', () => {
        test('OPTIONS preflight echoes allowlisted origin and omits untrusted origins', async () => {
            const allowedRes = createMockRes();
            await handlers.submitTrip(
                { method: 'OPTIONS', headers: { origin: 'https://travel-consulting-app-1.web.app' } },
                allowedRes
            );
            expect(allowedRes.statusCode).toBe(200);
            expect(allowedRes.headers['Access-Control-Allow-Origin']).toBe('https://travel-consulting-app-1.web.app');
            expect(allowedRes.headers['Vary']).toBe('Origin');

            const blockedRes = createMockRes();
            await handlers.submitTrip(
                { method: 'OPTIONS', headers: { origin: 'https://evil.example.com' } },
                blockedRes
            );
            expect(blockedRes.statusCode).toBe(200);
            expect(blockedRes.headers['Access-Control-Allow-Origin']).toBeUndefined();
        });

        test('submitTrip rejects non-POST with 405 and missing/revoked token with 401', async () => {
            const methodRes = createMockRes();
            await handlers.submitTrip({ method: 'GET', headers: {} }, methodRes);
            expect(methodRes.statusCode).toBe(405);

            const noAuthRes = createMockRes();
            await handlers.submitTrip({ method: 'POST', headers: {}, body: {} }, noAuthRes);
            expect(noAuthRes.statusCode).toBe(401);

            mockVerifyIdToken.mockRejectedValueOnce(Object.assign(new Error('revoked'), { code: 'auth/id-token-revoked' }));
            const revokedRes = createMockRes();
            await handlers.submitTrip(
                { method: 'POST', headers: { authorization: 'Bearer stale-token' }, body: {} },
                revokedRes
            );
            expect(mockVerifyIdToken).toHaveBeenCalledWith('stale-token', true);
            expect(revokedRes.statusCode).toBe(401);
        });

        test('admin endpoints reject non-admin callers with 403', async () => {
            mockVerifyIdToken.mockResolvedValue({ uid: 'user-1', admin: false });

            for (const fn of [
                handlers.updateTripRecommendation,
                handlers.googlePlacesProxy,
                handlers.copilotChat,
                handlers.generateTripRecommendation
            ]) {
                const res = createMockRes();
                await fn(
                    { method: 'POST', headers: { authorization: 'Bearer user-token' }, body: {}, query: {} },
                    res
                );
                expect(res.statusCode).toBe(403);
            }
        });
    });

    describe('submitTrip', () => {
        const validBody = {
            destinations: ['Paris, France', 'Lyon, France'],
            departureLocation: 'Chicago (ORD)',
            startDate: '2026-09-10',
            endDate: '2026-09-18',
            budget: 'Luxury',
            travelStyle: 'Adventure',
            groupSize: 2,
            petFriendly: true,
            specialRequests: 'Boutique hotels <script>bad</script>'
        };

        test('rejects invalid schema payloads with 400 (including budget="$1500")', async () => {
            mockVerifyIdToken.mockResolvedValue({ uid: 'user-1' });
            const res = createMockRes();
            await handlers.submitTrip(
                {
                    method: 'POST',
                    headers: { authorization: 'Bearer tok' },
                    body: { ...validBody, budget: '$1500' }
                },
                res
            );
            expect(res.statusCode).toBe(400);
            expect(res.body.error).toBe('Validation failed');
            expect(mockAdd).not.toHaveBeenCalled();
        });

        test('enforces daily transactional rate limit (10/day -> 429)', async () => {
            mockVerifyIdToken.mockResolvedValue({ uid: 'user-1' });
            mockRunTransaction.mockImplementationOnce(async (cb) => {
                const tx = {
                    get: async () => ({
                        exists: true,
                        data: () => ({
                            lastSubmissionDate: { toDate: () => new Date() },
                            submissionCount: 10
                        })
                    }),
                    set: jest.fn()
                };
                return cb(tx);
            });

            const res = createMockRes();
            await handlers.submitTrip(
                { method: 'POST', headers: { authorization: 'Bearer tok' }, body: validBody },
                res
            );
            expect(res.statusCode).toBe(429);
            expect(mockAdd).not.toHaveBeenCalled();
        });

        test('persists sanitized trip with UTC-noon dates on valid submission', async () => {
            mockVerifyIdToken.mockResolvedValue({ uid: 'user-1' });
            const txSet = jest.fn();
            mockRunTransaction.mockImplementationOnce(async (cb) => {
                const tx = {
                    get: async () => ({ exists: false }),
                    set: txSet
                };
                return cb(tx);
            });

            const res = createMockRes();
            await handlers.submitTrip(
                { method: 'POST', headers: { authorization: 'Bearer tok' }, body: validBody },
                res
            );

            expect(res.statusCode).toBe(200);
            expect(res.body).toEqual({ tripId: 'trip-created-123', success: true });
            expect(txSet).toHaveBeenCalledWith(
                expect.objectContaining({ __path: 'userSubmissions/user-1' }),
                expect.objectContaining({ submissionCount: 1 })
            );
            expect(mockAdd).toHaveBeenCalledWith(
                'trips',
                expect.objectContaining({
                    userId: 'user-1',
                    destination: 'Paris, France',
                    destinations: ['Paris, France', 'Lyon, France'],
                    status: 'pending',
                    petFriendly: true,
                    specialRequests: 'Boutique hotels scriptbad/script'
                })
            );
            const savedTrip = mockAdd.mock.calls[0][1];
            expect(savedTrip.startDate.toDate().toISOString()).toBe('2026-09-10T12:00:00.000Z');
            expect(savedTrip.endDate.toDate().toISOString()).toBe('2026-09-18T12:00:00.000Z');
        });
    });

    describe('updateTripRecommendation', () => {
        const validRecommendation = {
            id: 'rec_1',
            tripOverview: 'Luxury Paris escape',
            destinations: [
                {
                    id: 'dest_1',
                    cityName: 'Paris',
                    arrivalDate: '2026-09-10',
                    departureDate: '2026-09-14',
                    numberOfNights: 4,
                    accommodationOptions: [],
                    recommendedActivities: [],
                    recommendedRestaurants: []
                }
            ],
            logistics: { transportSegments: [] },
            totalCost: {
                totalEstimate: 1200,
                flights: 400,
                accommodation: 500,
                activities: 150,
                food: 150,
                localTransport: 0,
                miscellaneous: 0,
                currency: 'USD'
            }
        };

        test('rejects invalid recommendation schema with 400', async () => {
            mockVerifyIdToken.mockResolvedValue({ uid: 'admin-1', admin: true });
            const res = createMockRes();
            await handlers.updateTripRecommendation(
                {
                    method: 'POST',
                    headers: { authorization: 'Bearer admin-tok' },
                    body: { tripId: 'trip-1', recommendation: { tripOverview: 'Incomplete' } }
                },
                res
            );
            expect(res.statusCode).toBe(400);
            expect(mockUpdate).not.toHaveBeenCalled();
        });

        test('marks trip completed with valid admin recommendation', async () => {
            mockVerifyIdToken.mockResolvedValue({ uid: 'admin-1', admin: true });
            const res = createMockRes();
            await handlers.updateTripRecommendation(
                {
                    method: 'POST',
                    headers: { authorization: 'Bearer admin-tok' },
                    body: { tripId: 'trip-1', recommendation: validRecommendation }
                },
                res
            );
            expect(res.statusCode).toBe(200);
            expect(res.body).toEqual({ success: true });
            expect(mockUpdate).toHaveBeenCalledWith(
                'trips/trip-1',
                expect.objectContaining({
                    status: 'completed',
                    completedBy: 'admin-1',
                    recommendation: validRecommendation
                })
            );
        });
    });

    describe('googlePlacesProxy', () => {
        test('rejects malformed placeId (SSRF/path traversal protection) with 400', async () => {
            mockVerifyIdToken.mockResolvedValue({ uid: 'admin-1', admin: true });
            const res = createMockRes();
            await handlers.googlePlacesProxy(
                {
                    method: 'GET',
                    headers: { authorization: 'Bearer admin-tok' },
                    query: { placeId: '../../secrets?foo=bar' }
                },
                res
            );
            expect(res.statusCode).toBe(400);
            expect(global.fetch).not.toHaveBeenCalled();
        });

        test('resolves public keyless photoUrl and never exposes GOOGLE_PLACES_API_KEY', async () => {
            mockVerifyIdToken.mockResolvedValue({ uid: 'admin-1', admin: true });
            global.fetch
                .mockResolvedValueOnce({
                    ok: true,
                    json: async () => ({
                        id: 'ChIJN1t_tDeuEmsRUsoyG83frY4',
                        displayName: { text: 'Park Hyatt Paris' },
                        formattedAddress: '5 Rue de la Paix, Paris',
                        rating: 4.9,
                        userRatingCount: 800,
                        photos: [{ name: 'places/ChIJN1t_tDeuEmsRUsoyG83frY4/photos/AbCdEf123456' }]
                    })
                })
                .mockResolvedValueOnce({
                    ok: true,
                    json: async () => ({ photoUri: 'https://lh3.googleusercontent.com/places/public-photo-123' })
                });

            const res = createMockRes();
            await handlers.googlePlacesProxy(
                {
                    method: 'GET',
                    headers: { authorization: 'Bearer admin-tok' },
                    query: { placeId: 'ChIJN1t_tDeuEmsRUsoyG83frY4' }
                },
                res
            );

            expect(res.statusCode).toBe(200);
            expect(res.body.success).toBe(true);
            expect(res.body.place.photoUrl).toBe('https://lh3.googleusercontent.com/places/public-photo-123');
            expect(JSON.stringify(res.body)).not.toContain('secret-places-key');
            expect(global.fetch.mock.calls[1][0]).toContain('skipHttpRedirect=true');
        });

        test('handles text query search and caps results', async () => {
            mockVerifyIdToken.mockResolvedValue({ uid: 'admin-1', admin: true });
            global.fetch.mockResolvedValueOnce({
                ok: true,
                json: async () => ({
                    places: [
                        { id: 'place_1234567890', displayName: { text: 'Hotel Lutetia' }, formattedAddress: 'Paris', rating: 4.7 }
                    ]
                })
            });

            const res = createMockRes();
            await handlers.googlePlacesProxy(
                {
                    method: 'GET',
                    headers: { authorization: 'Bearer admin-tok' },
                    query: { query: 'Hotel Lutetia Paris' }
                },
                res
            );

            expect(res.statusCode).toBe(200);
            expect(res.body.results).toHaveLength(1);
            expect(res.body.results[0].name).toBe('Hotel Lutetia');
        });
    });

    describe('copilotChat & generateTripRecommendation', () => {
        test('copilotChat validates message and returns AI response', async () => {
            mockVerifyIdToken.mockResolvedValue({ uid: 'admin-1', admin: true });

            const badRes = createMockRes();
            await handlers.copilotChat(
                { method: 'POST', headers: { authorization: 'Bearer admin-tok' }, body: {} },
                badRes
            );
            expect(badRes.statusCode).toBe(400);

            global.fetch.mockResolvedValueOnce({
                ok: true,
                json: async () => ({
                    candidates: [{ content: { parts: [{ text: JSON.stringify({ reply: 'Added Park Hyatt' }) }] } }]
                })
            });

            const okRes = createMockRes();
            await handlers.copilotChat(
                { method: 'POST', headers: { authorization: 'Bearer admin-tok' }, body: { message: 'Add Park Hyatt' } },
                okRes
            );
            expect(okRes.statusCode).toBe(200);
            expect(okRes.body.reply).toBe('Added Park Hyatt');
        });

        test('generateTripRecommendation fetches trip + userPoints and saves AI draft', async () => {
            mockVerifyIdToken.mockResolvedValue({ uid: 'admin-1', admin: true });
            mockDocGets.set('trips/trip-42', {
                exists: true,
                data: () => ({ userId: 'user-42', destinations: ['Rome'] })
            });
            mockDocGets.set('userPoints/user-42', {
                exists: true,
                data: () => ({ creditCardPoints: { Chase: 100000 } })
            });
            global.fetch.mockResolvedValueOnce({
                ok: true,
                json: async () => ({
                    candidates: [{
                        content: {
                            parts: [{
                                text: JSON.stringify({
                                    executiveDossier: { logisticsStrategy: 'Direct flight' },
                                    recommendation: { tripOverview: 'Rome draft' }
                                })
                            }]
                        }
                    }]
                })
            });

            const res = createMockRes();
            await handlers.generateTripRecommendation(
                { method: 'POST', headers: { authorization: 'Bearer admin-tok' }, body: { tripId: 'trip-42' } },
                res
            );
            expect(res.statusCode).toBe(200);
            expect(res.body.success).toBe(true);
            expect(mockUpdate).toHaveBeenCalledWith(
                'trips/trip-42',
                expect.objectContaining({ isAiDraft: true })
            );
        });
    });

    describe('deleteUserAccount', () => {
        test('deletes all user Firestore docs, trips, conversations/messages, and Firebase Auth user', async () => {
            mockVerifyIdToken.mockResolvedValue({ uid: 'user-del' });
            mockDeleteUser.mockResolvedValue(undefined);

            const tripRef = makeDocRef('trips/t1');
            const convRef = makeDocRef('tripConversations/c1');
            const msgRef = makeDocRef('tripConversations/c1/messages/m1');
            mockCollectionQueries.set('trips:userId==user-del', [{ ref: tripRef }]);
            mockCollectionQueries.set('tripConversations:userId==user-del', [{ ref: convRef }]);
            mockCollectionQueries.set('tripConversations/c1/messages', [{ ref: msgRef }]);

            const res = createMockRes();
            await handlers.deleteUserAccount(
                { method: 'DELETE', headers: { authorization: 'Bearer user-tok' } },
                res
            );

            expect(res.statusCode).toBe(200);
            expect(res.body).toEqual({ success: true });
            expect(mockBatchDelete).toHaveBeenCalledTimes(6); // users, userPoints, userSubmissions, trip, msg, conv
            expect(mockBatchCommit).toHaveBeenCalledTimes(1);
            expect(mockDeleteUser).toHaveBeenCalledWith('user-del');
        });
    });

    describe('Firestore Triggers (processNewTrip, onTripStatusUpdate, sendConversationNotification)', () => {
        test('processNewTrip escapes XSS payloads in admin email', async () => {
            mockDocGets.set('users/u1', {
                exists: true,
                data: () => ({ name: '<img src=x onerror=alert(1)>', email: 'traveler@example.com' })
            });
            mockDocGets.set('userPoints/u1', {
                exists: true,
                data: () => ({ creditCardPoints: { Chase: 50000 } })
            });

            await handlers.processNewTrip({
                params: { tripId: 'trip-xss' },
                data: {
                    data: () => ({
                        userId: 'u1',
                        destinations: ['Tokyo'],
                        specialRequests: '<script>evil()</script>'
                    })
                }
            });

            expect(mockUpdate).toHaveBeenCalledWith('trips/trip-xss', expect.objectContaining({ status: 'pending' }));
            expect(mockSendMail).toHaveBeenCalledTimes(1);
            const html = mockSendMail.mock.calls[0][0].html;
            expect(html).not.toContain('<script>');
            expect(html).not.toContain('<img src=x');
            expect(html).toContain('&lt;script&gt;evil()&lt;/script&gt;');
        });

        test('onTripStatusUpdate sends FCM push, prunes stale tokens, blocks javascript: URLs, and sends email', async () => {
            mockDocGets.set('users/u1', {
                exists: true,
                data: () => ({
                    name: 'Alice',
                    email: 'alice@example.com',
                    pushNotificationsEnabled: true,
                    fcmTokens: ['good-token', 'stale-token']
                })
            });
            mockSendEachForMulticast.mockResolvedValueOnce({
                successCount: 1,
                responses: [
                    { success: true },
                    { success: false, error: { code: 'messaging/registration-token-not-registered' } }
                ]
            });

            await handlers.onTripStatusUpdate({
                params: { tripId: 'trip-done' },
                data: {
                    before: { data: () => ({ status: 'pending', userId: 'u1' }) },
                    after: {
                        data: () => ({
                            status: 'completed',
                            userId: 'u1',
                            destinations: ['Paris'],
                            optInEmailNotifications: true,
                            destinationRecommendation: {
                                tripOverview: 'Bon voyage <b>Paris</b>',
                                destinations: [{
                                    cityName: 'Paris',
                                    numberOfNights: 3,
                                    accommodationOptions: [{
                                        hotel: {
                                            name: 'Park Hyatt',
                                            bookingUrl: 'javascript:alert(1)',
                                            tripadvisorUrl: 'https://tripadvisor.com/hotel'
                                        }
                                    }]
                                }]
                            }
                        })
                    }
                }
            });

            expect(mockSendEachForMulticast).toHaveBeenCalledTimes(1);
            expect(mockUpdate).toHaveBeenCalledWith('users/u1', {
                fcmTokens: { __arrayRemove: ['stale-token'] }
            });
            expect(mockSendMail).toHaveBeenCalledTimes(1);
            const html = mockSendMail.mock.calls[0][0].html;
            expect(html).not.toContain('javascript:alert');
            expect(html).toContain('https://tripadvisor.com/hotel');
            expect(html).toContain('&lt;b&gt;Paris&lt;/b&gt;');
        });

        test('onTripStatusUpdate respects pushNotificationsEnabled=false and optInEmailNotifications=false', async () => {
            mockDocGets.set('users/u2', {
                exists: true,
                data: () => ({ pushNotificationsEnabled: false, fcmTokens: ['tok-1'] })
            });

            await handlers.onTripStatusUpdate({
                params: { tripId: 'trip-quiet' },
                data: {
                    before: { data: () => ({ status: 'pending', userId: 'u2' }) },
                    after: {
                        data: () => ({
                            status: 'completed',
                            userId: 'u2',
                            optInEmailNotifications: false,
                            recommendation: { overview: 'Done' }
                        })
                    }
                }
            });

            expect(mockSendEachForMulticast).not.toHaveBeenCalled();
            expect(mockSendMail).not.toHaveBeenCalled();
        });

        test('sendConversationNotification pushes to traveler on admin reply and emails admin on user message', async () => {
            mockDocGets.set('tripConversations/conv-1', {
                exists: true,
                data: () => ({ userId: 'u1', tripId: 'trip-1' })
            });
            mockDocGets.set('trips/trip-1', {
                exists: true,
                data: () => ({ userId: 'u1', destinations: ['Lisbon'] })
            });
            mockDocGets.set('users/u1', {
                exists: true,
                data: () => ({ name: 'Bob', fcmTokens: ['tok-bob'] })
            });
            mockSendEachForMulticast.mockResolvedValueOnce({ successCount: 1, responses: [{ success: true }] });

            // Admin reply -> push
            await handlers.sendConversationNotification({
                params: { conversationId: 'conv-1', messageId: 'm1' },
                data: { data: () => ({ senderType: 'admin', content: 'Updated your hotel!' }) }
            });
            expect(mockSendEachForMulticast).toHaveBeenCalledTimes(1);
            expect(mockSendMail).not.toHaveBeenCalled();

            // User message -> HTML-escaped email
            await handlers.sendConversationNotification({
                params: { conversationId: 'conv-1', messageId: 'm2' },
                data: { data: () => ({ senderType: 'user', content: 'Can we add <script>1</script>?', metadata: { urgency: 'high' } }) }
            });
            expect(mockSendMail).toHaveBeenCalledTimes(1);
            expect(mockSendMail.mock.calls[0][0].subject).toContain('URGENT');
            expect(mockSendMail.mock.calls[0][0].html).toContain('&lt;script&gt;1&lt;/script&gt;');
        });
    });
});
