/**
 * Arunachal Pradesh Tourism Portal — Frontend Firebase SDK Setup
 *
 * Offline-first strategy for emergency_services and permits collections.
 *
 * Approach:
 *  1. Enable Firestore persistent cache on app initialisation.
 *  2. Use `onSnapshot` (real-time listeners) for both collections so that
 *     every document fetched is automatically written to the local cache.
 *  3. Wrap cache-miss scenarios with `getDocsFromCache` before falling back
 *     to the network, keeping the UI functional in low/no connectivity areas.
 *  4. For emergency_services, pre-fetch the entire collection at app start so
 *     it is always available offline.
 *  5. For permits, subscribe to the current tourist's own permits so they
 *     are cached immediately after login.
 */

import {
  initializeApp,
  type FirebaseApp,
} from 'firebase/app';
import {
  getFirestore,
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
  collection,
  query,
  where,
  orderBy,
  onSnapshot,
  getDocsFromCache,
  getDocsFromServer,
  type Firestore,
  type Unsubscribe,
  type QuerySnapshot,
  type DocumentData,
} from 'firebase/firestore';

// ---------------------------------------------------------------------------
// Firebase app configuration (replace with your actual config object or
// load from environment variables via your build tool).
// ---------------------------------------------------------------------------
const firebaseConfig = {
  apiKey:            process.env['VITE_FIREBASE_API_KEY']            ?? '',
  authDomain:        process.env['VITE_FIREBASE_AUTH_DOMAIN']        ?? '',
  projectId:         process.env['VITE_FIREBASE_PROJECT_ID']         ?? '',
  storageBucket:     process.env['VITE_FIREBASE_STORAGE_BUCKET']     ?? '',
  messagingSenderId: process.env['VITE_FIREBASE_MESSAGING_SENDER_ID'] ?? '',
  appId:             process.env['VITE_FIREBASE_APP_ID']             ?? '',
};

// ---------------------------------------------------------------------------
// Initialise Firebase with persistent multi-tab cache.
// Must be called ONCE at application entry point (e.g. main.ts / App.tsx).
// ---------------------------------------------------------------------------
export function initFirebase(): { app: FirebaseApp; db: Firestore } {
  const app = initializeApp(firebaseConfig);

  // `persistentLocalCache` replaces the deprecated `enableIndexedDbPersistence`.
  // `persistentMultipleTabManager` allows the cache to be shared across tabs.
  const db = initializeFirestore(app, {
    localCache: persistentLocalCache({
      tabManager: persistentMultipleTabManager(),
    }),
  });

  return { app, db };
}

// Re-export a singleton db for use elsewhere in the app.
let _db: Firestore | null = null;

export function getDb(): Firestore {
  if (!_db) {
    const { db } = initFirebase();
    _db = db;
  }
  return _db;
}

// ===========================================================================
// EMERGENCY SERVICES — offline pre-fetch
//
// Strategy:
//  • Subscribe to the full `emergency_services` collection at app start.
//  • `onSnapshot` writes every result into the IndexedDB cache automatically.
//  • On subsequent app loads (or in aeroplane mode), `getDocsFromCache` serves
//    results instantly without a network round-trip.
//  • Geohash range queries (for "nearby" lookups) also hit the cache first
//    because the base collection was already cached.
// ===========================================================================

/**
 * Subscribe to all emergency service documents and cache them locally.
 * Call this once after the user is authenticated (or even before, since the
 * collection is publicly readable).
 *
 * Returns an `Unsubscribe` function — call it on app unmount / logout.
 */
export function subscribeEmergencyServices(
  onUpdate: (snapshot: QuerySnapshot<DocumentData>) => void,
  onError?: (error: Error) => void,
): Unsubscribe {
  const db = getDb();
  const q  = query(
    collection(db, 'emergency_services'),
    orderBy('district'),
  );

  return onSnapshot(q, { includeMetadataChanges: false }, onUpdate, onError);
}

/**
 * Fetch emergency services with a cache-first strategy.
 * Ideal for the initial page render before the real-time listener fires.
 */
export async function getEmergencyServicesOfflineFirst(): Promise<QuerySnapshot<DocumentData>> {
  const db = getDb();
  const q  = query(
    collection(db, 'emergency_services'),
    orderBy('district'),
  );

  try {
    const cached = await getDocsFromCache(q);
    if (!cached.empty) {
      return cached;
    }
  } catch {
    // Cache miss or not yet populated — fall through to network.
  }

  return getDocsFromServer(q);
}

/**
 * Geohash proximity query for emergency services near a given location.
 * Uses a Geohash range [lower, upper] to approximate a radius search.
 *
 * Install `geofire-common` in the frontend project to use this helper:
 *   npm install geofire-common
 */
export async function getNearbyEmergencyServices(
  latitude: number,
  longitude: number,
  radiusKm: number,
): Promise<QuerySnapshot<DocumentData>[]> {
  const { geohashQueryBounds } = await import('geofire-common');

  const db     = getDb();
  const bounds = geohashQueryBounds([latitude, longitude], radiusKm * 1000);

  const snapshots = await Promise.all(
    bounds.map(([lower, upper]: [string, string]) => {
      const q = query(
        collection(db, 'emergency_services'),
        where('geohash', '>=', lower),
        where('geohash', '<=', upper),
        orderBy('geohash'),
      );

      // Attempt cache first; fall back to server.
      return getDocsFromCache(q).catch(() => getDocsFromServer(q));
    }),
  );

  // NOTE: Geohash bounds are approximate squares. The caller should further
  // filter results using `distanceBetween([lat, lng], [doc.lat, doc.lng])`
  // from 'geofire-common' to keep only documents within the true radius.
  return snapshots;
}

// ===========================================================================
// PERMITS — offline subscription for the current tourist
//
// Strategy:
//  • Subscribe to the current tourist's permits immediately after login.
//  • Firestore SDK writes all result documents to IndexedDB automatically.
//  • If the user goes offline mid-session, `onSnapshot` continues to deliver
//    cached snapshots with `snapshot.metadata.fromCache === true`.
//  • Government officials subscribe to all 'pending' permits so they can
//    review them even in low-connectivity environments.
// ===========================================================================

/**
 * Subscribe to a tourist's permits (cache-backed real-time listener).
 * Returns an `Unsubscribe` function.
 */
export function subscribeTouristPermits(
  touristUid: string,
  onUpdate: (snapshot: QuerySnapshot<DocumentData>) => void,
  onError?: (error: Error) => void,
): Unsubscribe {
  const db = getDb();
  const q  = query(
    collection(db, 'permits'),
    where('touristUid', '==', touristUid),
    orderBy('createdAt', 'desc'),
  );

  return onSnapshot(q, { includeMetadataChanges: true }, onUpdate, onError);
}

/**
 * Subscribe to all pending permits for government officials to review.
 * Real-time listener with offline cache fallback.
 */
export function subscribePendingPermits(
  onUpdate: (snapshot: QuerySnapshot<DocumentData>) => void,
  onError?: (error: Error) => void,
): Unsubscribe {
  const db = getDb();
  const q  = query(
    collection(db, 'permits'),
    where('status', 'in', ['pending', 'under_review']),
    orderBy('createdAt', 'asc'),
  );

  return onSnapshot(q, { includeMetadataChanges: true }, onUpdate, onError);
}

/**
 * Fetch a tourist's permits with a cache-first strategy.
 * Useful when offline and no active listener has been established yet.
 */
export async function getTouristPermitsOfflineFirst(
  touristUid: string,
): Promise<QuerySnapshot<DocumentData>> {
  const db = getDb();
  const q  = query(
    collection(db, 'permits'),
    where('touristUid', '==', touristUid),
    orderBy('createdAt', 'desc'),
  );

  try {
    const cached = await getDocsFromCache(q);
    if (!cached.empty) {
      return cached;
    }
  } catch {
    // Cache miss — fall through to network.
  }

  return getDocsFromServer(q);
}

// ===========================================================================
// OFFLINE STATUS UTILITY
// ===========================================================================

/**
 * Returns true if the last Firestore operation was served from the local cache
 * (i.e. the device is offline or the network was too slow).
 */
export function isFromCache(snapshot: QuerySnapshot<DocumentData>): boolean {
  return snapshot.metadata.fromCache;
}

/**
 * Simple network-status listener that can be used to show an offline banner.
 */
export function onNetworkStatusChange(
  onOffline: () => void,
  onOnline: () => void,
): () => void {
  const handleOffline = () => onOffline();
  const handleOnline  = () => onOnline();

  window.addEventListener('offline', handleOffline);
  window.addEventListener('online',  handleOnline);

  return () => {
    window.removeEventListener('offline', handleOffline);
    window.removeEventListener('online',  handleOnline);
  };
}
