/**
 * Firestore Security Rules Emulator Tests
 *
 * Runs against the live Firebase Firestore Emulator via:
 *   firebase emulators:exec --only firestore "npm --prefix functions run test:rules"
 */
const fs = require('fs');
const path = require('path');
const { describe, test, beforeAll, afterAll, beforeEach } = require('@jest/globals');
const {
    initializeTestEnvironment,
    assertFails,
    assertSucceeds
} = require('@firebase/rules-unit-testing');
const firebase = require('firebase/compat/app').default;
require('firebase/compat/firestore');

const PROJECT_ID = 'wandermint-rules-test';

describe('Firestore Security Rules (Live Emulator)', () => {
    let testEnv;

    beforeAll(async () => {
        testEnv = await initializeTestEnvironment({
            projectId: PROJECT_ID,
            firestore: {
                rules: fs.readFileSync(path.resolve(__dirname, '../../firestore.rules'), 'utf8'),
                host: '127.0.0.1',
                port: 8080
            }
        });
    });

    beforeEach(async () => {
        await testEnv.clearFirestore();
    });

    afterAll(async () => {
        if (testEnv) {
            await testEnv.cleanup();
        }
    });

    test('users collection: owner & admin allowed; other users & unauthenticated denied', async () => {
        const aliceDb = testEnv.authenticatedContext('alice').firestore();
        const bobDb = testEnv.authenticatedContext('bob').firestore();
        const anonDb = testEnv.unauthenticatedContext().firestore();
        const adminDb = testEnv.authenticatedContext('admin-1', { admin: true }).firestore();

        await assertSucceeds(aliceDb.doc('users/alice').set({ name: 'Alice' }));
        await assertSucceeds(aliceDb.doc('users/alice').get());
        await assertFails(bobDb.doc('users/alice').get());
        await assertFails(bobDb.doc('users/alice').set({ name: 'Hacked' }));
        await assertFails(anonDb.doc('users/alice').get());
        await assertSucceeds(adminDb.doc('users/alice').get());
    });

    test('trips collection: prevents status tampering, foreign reads, and active trip deletion', async () => {
        await testEnv.withSecurityRulesDisabled(async (ctx) => {
            const db = ctx.firestore();
            await db.doc('trips/active-trip').set({
                userId: 'alice',
                status: 'pending',
                endDate: firebase.firestore.Timestamp.fromDate(new Date(Date.now() + 86400000 * 30))
            });
            await db.doc('trips/completed-trip').set({
                userId: 'alice',
                status: 'completed',
                endDate: firebase.firestore.Timestamp.fromDate(new Date(Date.now() + 86400000 * 30))
            });
            await db.doc('trips/past-trip').set({
                userId: 'alice',
                status: 'pending',
                endDate: firebase.firestore.Timestamp.fromDate(new Date(Date.now() - 86400000))
            });
        });

        const aliceDb = testEnv.authenticatedContext('alice').firestore();
        const bobDb = testEnv.authenticatedContext('bob').firestore();
        const adminDb = testEnv.authenticatedContext('admin-1', { admin: true }).firestore();

        // Owner can create pending trip, cannot create pre-completed trip
        await assertSucceeds(aliceDb.doc('trips/new-trip').set({ userId: 'alice', status: 'pending' }));
        await assertFails(aliceDb.doc('trips/forged-trip').set({ userId: 'alice', status: 'completed' }));

        // Other user cannot read Alice's trip
        await assertFails(bobDb.doc('trips/active-trip').get());

        // Owner can update non-protected fields, cannot tamper with status or userId
        await assertSucceeds(aliceDb.doc('trips/active-trip').update({ notes: 'Booked hotel' }));
        await assertFails(aliceDb.doc('trips/active-trip').update({ status: 'completed' }));
        await assertFails(aliceDb.doc('trips/active-trip').update({ userId: 'bob' }));

        // Owner cannot delete future pending trip, CAN delete completed or past trip
        await assertFails(aliceDb.doc('trips/active-trip').delete());
        await assertSucceeds(aliceDb.doc('trips/completed-trip').delete());
        await assertSucceeds(aliceDb.doc('trips/past-trip').delete());

        // Admin can update status and delete any trip
        await assertSucceeds(adminDb.doc('trips/active-trip').update({ status: 'completed' }));
        await assertSucceeds(adminDb.doc('trips/active-trip').delete());
    });

    test('userSubmissions: users can read own doc but cannot reset/forge rate-limit counter', async () => {
        await testEnv.withSecurityRulesDisabled(async (ctx) => {
            await ctx.firestore().doc('userSubmissions/alice').set({ submissionCount: 10 });
        });

        const aliceDb = testEnv.authenticatedContext('alice').firestore();
        const adminDb = testEnv.authenticatedContext('admin-1', { admin: true }).firestore();

        await assertSucceeds(aliceDb.doc('userSubmissions/alice').get());
        await assertFails(aliceDb.doc('userSubmissions/alice').set({ submissionCount: 0 }));
        await assertSucceeds(adminDb.doc('userSubmissions/alice').set({ submissionCount: 0 }));
    });

    test('tripConversations & messages: prevents admin spoofing and message text tampering', async () => {
        await testEnv.withSecurityRulesDisabled(async (ctx) => {
            const db = ctx.firestore();
            await db.doc('tripConversations/conv-1').set({ userId: 'alice', tripId: 't1' });
            await db.doc('tripConversations/conv-1/messages/m1').set({
                senderType: 'admin',
                senderId: 'admin-1',
                content: 'Original reply',
                isRead: false
            });
        });

        const aliceDb = testEnv.authenticatedContext('alice').firestore();
        const bobDb = testEnv.authenticatedContext('bob').firestore();

        // Alice can send valid user message, cannot spoof admin senderType or another senderId
        await assertSucceeds(aliceDb.doc('tripConversations/conv-1/messages/m2').set({
            senderType: 'user',
            senderId: 'alice',
            content: 'Hello'
        }));
        await assertFails(aliceDb.doc('tripConversations/conv-1/messages/m3').set({
            senderType: 'admin',
            senderId: 'alice',
            content: 'Spoofed'
        }));
        await assertFails(aliceDb.doc('tripConversations/conv-1/messages/m4').set({
            senderType: 'user',
            senderId: 'bob',
            content: 'Wrong uid'
        }));

        // Alice can only mark isRead, cannot edit content or delete message
        await assertSucceeds(aliceDb.doc('tripConversations/conv-1/messages/m1').update({ isRead: true }));
        await assertFails(aliceDb.doc('tripConversations/conv-1/messages/m1').update({ content: 'Edited' }));
        await assertFails(aliceDb.doc('tripConversations/conv-1/messages/m1').delete());

        // Bob cannot read Alice's messages
        await assertFails(bobDb.doc('tripConversations/conv-1/messages/m1').get());
    });

    test('adminNotifications & admin collections: strict shape validation and admin-only access', async () => {
        const aliceDb = testEnv.authenticatedContext('alice').firestore();
        const adminDb = testEnv.authenticatedContext('admin-1', { admin: true }).firestore();

        // Valid user-created notification
        await assertSucceeds(aliceDb.doc('adminNotifications/n1').set({
            type: 'new_user_message',
            conversationId: 'conv-1',
            preview: 'Hello',
            timestamp: firebase.firestore.Timestamp.now(),
            isRead: false
        }));
        // Invalid notification (wrong type)
        await assertFails(aliceDb.doc('adminNotifications/n2').set({
            type: 'arbitrary_type',
            conversationId: 'conv-1',
            preview: 'Bad',
            timestamp: firebase.firestore.Timestamp.now(),
            isRead: false
        }));
        await assertFails(aliceDb.doc('adminNotifications/n1').get());
        await assertSucceeds(adminDb.doc('adminNotifications/n1').get());

        // admin/* strictly admin-only
        await assertFails(aliceDb.doc('admin/config').get());
        await assertSucceeds(adminDb.doc('admin/config').set({ enabled: true }));
    });
});
