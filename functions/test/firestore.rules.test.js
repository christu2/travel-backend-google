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
const { doc, getDoc, setDoc, updateDoc, deleteDoc, Timestamp } = require('firebase/firestore');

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

        await assertSucceeds(setDoc(doc(aliceDb, 'users/alice'), { name: 'Alice' }));
        await assertSucceeds(getDoc(doc(aliceDb, 'users/alice')));
        await assertFails(getDoc(doc(bobDb, 'users/alice')));
        await assertFails(setDoc(doc(bobDb, 'users/alice'), { name: 'Hacked' }));
        await assertFails(getDoc(doc(anonDb, 'users/alice')));
        await assertSucceeds(getDoc(doc(adminDb, 'users/alice')));
    });

    test('trips collection: prevents status tampering, foreign reads, and active trip deletion', async () => {
        await testEnv.withSecurityRulesDisabled(async (ctx) => {
            const db = ctx.firestore();
            await setDoc(doc(db, 'trips/active-trip'), {
                userId: 'alice',
                status: 'pending',
                endDate: Timestamp.fromDate(new Date(Date.now() + 86400000 * 30))
            });
            await setDoc(doc(db, 'trips/completed-trip'), {
                userId: 'alice',
                status: 'completed',
                endDate: Timestamp.fromDate(new Date(Date.now() + 86400000 * 30))
            });
            await setDoc(doc(db, 'trips/past-trip'), {
                userId: 'alice',
                status: 'pending',
                endDate: Timestamp.fromDate(new Date(Date.now() - 86400000))
            });
        });

        const aliceDb = testEnv.authenticatedContext('alice').firestore();
        const bobDb = testEnv.authenticatedContext('bob').firestore();
        const adminDb = testEnv.authenticatedContext('admin-1', { admin: true }).firestore();

        // Owner can create pending trip, cannot create pre-completed trip
        await assertSucceeds(setDoc(doc(aliceDb, 'trips/new-trip'), { userId: 'alice', status: 'pending' }));
        await assertFails(setDoc(doc(aliceDb, 'trips/forged-trip'), { userId: 'alice', status: 'completed' }));

        // Other user cannot read Alice's trip
        await assertFails(getDoc(doc(bobDb, 'trips/active-trip')));

        // Owner can update non-protected fields, cannot tamper with status or userId
        await assertSucceeds(updateDoc(doc(aliceDb, 'trips/active-trip'), { notes: 'Booked hotel' }));
        await assertFails(updateDoc(doc(aliceDb, 'trips/active-trip'), { status: 'completed' }));
        await assertFails(updateDoc(doc(aliceDb, 'trips/active-trip'), { userId: 'bob' }));

        // Owner cannot delete future pending trip, CAN delete completed or past trip
        await assertFails(deleteDoc(doc(aliceDb, 'trips/active-trip')));
        await assertSucceeds(deleteDoc(doc(aliceDb, 'trips/completed-trip')));
        await assertSucceeds(deleteDoc(doc(aliceDb, 'trips/past-trip')));

        // Admin can update status and delete any trip
        await assertSucceeds(updateDoc(doc(adminDb, 'trips/active-trip'), { status: 'completed' }));
        await assertSucceeds(deleteDoc(doc(adminDb, 'trips/active-trip')));
    });

    test('userSubmissions: users can read own doc but cannot reset/forge rate-limit counter', async () => {
        await testEnv.withSecurityRulesDisabled(async (ctx) => {
            await setDoc(doc(ctx.firestore(), 'userSubmissions/alice'), { submissionCount: 10 });
        });

        const aliceDb = testEnv.authenticatedContext('alice').firestore();
        const adminDb = testEnv.authenticatedContext('admin-1', { admin: true }).firestore();

        await assertSucceeds(getDoc(doc(aliceDb, 'userSubmissions/alice')));
        await assertFails(setDoc(doc(aliceDb, 'userSubmissions/alice'), { submissionCount: 0 }));
        await assertSucceeds(setDoc(doc(adminDb, 'userSubmissions/alice'), { submissionCount: 0 }));
    });

    test('tripConversations & messages: prevents admin spoofing and message text tampering', async () => {
        await testEnv.withSecurityRulesDisabled(async (ctx) => {
            const db = ctx.firestore();
            await setDoc(doc(db, 'tripConversations/conv-1'), { userId: 'alice', tripId: 't1' });
            await setDoc(doc(db, 'tripConversations/conv-1/messages/m1'), {
                senderType: 'admin',
                senderId: 'admin-1',
                content: 'Original reply',
                isRead: false
            });
        });

        const aliceDb = testEnv.authenticatedContext('alice').firestore();
        const bobDb = testEnv.authenticatedContext('bob').firestore();

        // Alice can send valid user message, cannot spoof admin senderType or another senderId
        await assertSucceeds(setDoc(doc(aliceDb, 'tripConversations/conv-1/messages/m2'), {
            senderType: 'user',
            senderId: 'alice',
            content: 'Hello'
        }));
        await assertFails(setDoc(doc(aliceDb, 'tripConversations/conv-1/messages/m3'), {
            senderType: 'admin',
            senderId: 'alice',
            content: 'Spoofed'
        }));
        await assertFails(setDoc(doc(aliceDb, 'tripConversations/conv-1/messages/m4'), {
            senderType: 'user',
            senderId: 'bob',
            content: 'Wrong uid'
        }));

        // Alice can only mark isRead, cannot edit content or delete message
        await assertSucceeds(updateDoc(doc(aliceDb, 'tripConversations/conv-1/messages/m1'), { isRead: true }));
        await assertFails(updateDoc(doc(aliceDb, 'tripConversations/conv-1/messages/m1'), { content: 'Edited' }));
        await assertFails(deleteDoc(doc(aliceDb, 'tripConversations/conv-1/messages/m1')));

        // Bob cannot read Alice's messages
        await assertFails(getDoc(doc(bobDb, 'tripConversations/conv-1/messages/m1')));
    });

    test('adminNotifications & admin collections: strict shape validation and admin-only access', async () => {
        const aliceDb = testEnv.authenticatedContext('alice').firestore();
        const adminDb = testEnv.authenticatedContext('admin-1', { admin: true }).firestore();

        // Valid user-created notification
        await assertSucceeds(setDoc(doc(aliceDb, 'adminNotifications/n1'), {
            type: 'new_user_message',
            conversationId: 'conv-1',
            preview: 'Hello',
            timestamp: Timestamp.now(),
            isRead: false
        }));
        // Invalid notification (extra field or wrong type)
        await assertFails(setDoc(doc(aliceDb, 'adminNotifications/n2'), {
            type: 'arbitrary_type',
            conversationId: 'conv-1',
            preview: 'Bad',
            timestamp: Timestamp.now(),
            isRead: false
        }));
        await assertFails(getDoc(doc(aliceDb, 'adminNotifications/n1')));
        await assertSucceeds(getDoc(doc(adminDb, 'adminNotifications/n1')));

        // admin/* strictly admin-only
        await assertFails(getDoc(doc(aliceDb, 'admin/config')));
        await assertSucceeds(setDoc(doc(adminDb, 'admin/config'), { enabled: true }));
    });
});
