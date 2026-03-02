/**
 * Arunachal Pradesh Tourism Portal — Firestore NoSQL Schema
 *
 * All timestamps are Firestore `Timestamp` objects.
 * All geo-points use a flat `geohash` string (precision-7) plus a
 * `GeoPoint` for exact coordinates, enabling Geohash range queries.
 *
 * Collection hierarchy (flat-first design):
 *
 *  users/{uid}
 *  permits/{permitId}
 *  vendors/{vendorId}
 *    └── inventory/{itemId}          ← sub-collection (vendor-scoped)
 *  bookings/{bookingId}
 *  emergency_services/{serviceId}
 *  trips/{tripId}
 *  content/{contentId}
 *  notifications/{uid}/messages/{msgId}
 */

import { Timestamp, GeoPoint } from 'firebase-admin/firestore';

// ─────────────────────────────────────────────────────────────────────────────
// Shared enumerations
// ─────────────────────────────────────────────────────────────────────────────

export type UserRole =
  | 'tourist'
  | 'vendor'
  | 'government_official'
  | 'content_creator'
  | 'super_admin';

export type PermitType = 'ILP' | 'PAP';
export type PermitStatus = 'pending' | 'under_review' | 'approved' | 'rejected';

export type VendorCategory = 'hotel' | 'transport' | 'rental_bike' | 'guide';
export type InventoryType  = 'room' | 'vehicle' | 'bike' | 'tour_slot';

export type BookingStatus  = 'pending' | 'confirmed' | 'cancelled' | 'completed';
export type PaymentStatus  = 'pending' | 'paid' | 'refunded' | 'failed';

export type EmergencyServiceType = 'police' | 'hospital' | 'fire_station';
export type ModerationStatus     = 'pending' | 'approved' | 'rejected';

// ─────────────────────────────────────────────────────────────────────────────
// Collection: users/{uid}
// ─────────────────────────────────────────────────────────────────────────────

/**
 * /users/{uid}
 *
 * Created automatically on first sign-in via a Cloud Function that also sets
 * the matching Custom Claim so security rules can check `request.auth.token.role`.
 */
export interface UserDocument {
  uid: string;                    // matches the document ID
  displayName: string;
  email: string;
  photoUrl: string | null;
  role: UserRole;
  phoneNumber: string | null;

  // Tourist-specific
  nationality: string | null;     // e.g. "Indian", "Foreign"
  idProofType: string | null;     // "Aadhaar", "Passport", …
  idProofNumber: string | null;

  // Vendor-specific (populated when role === 'vendor')
  vendorId: string | null;        // reference to /vendors/{vendorId}

  createdAt: Timestamp;
  updatedAt: Timestamp;
}

// ─────────────────────────────────────────────────────────────────────────────
// Collection: permits/{permitId}
// ─────────────────────────────────────────────────────────────────────────────

/**
 * /permits/{permitId}
 *
 * Flat collection — no sub-collections needed. Document IDs are auto-generated.
 * Document references stored as strings (not Firestore references) to reduce
 * cross-collection reads and support offline access.
 */
export interface PermitDocument {
  permitId: string;               // auto-generated document ID
  touristUid: string;             // /users/{touristUid}
  touristName: string;            // denormalised for QR / email
  touristEmail: string;           // denormalised for email trigger
  touristPhone: string | null;    // denormalised for SMS trigger

  permitType: PermitType;
  status: PermitStatus;

  // Itinerary
  entryDate: Timestamp;
  exitDate: Timestamp;
  entryPoint: string;             // e.g. "Tezpur", "Dibrugarh"
  destinations: string[];         // list of districts / places

  // Uploaded document storage paths (Firebase Storage paths)
  documents: {
    type: string;                 // "passport", "aadhaar", "photo", …
    storagePath: string;          // e.g. "permits/{uid}/{permitId}/docs/aadhaar.pdf"
    uploadedAt: Timestamp;
  }[];

  // Review
  officialRemarks: string | null;
  reviewedBy: string | null;      // /users/{officialUid}
  reviewedAt: Timestamp | null;

  // Post-approval
  qrCodeUrl: string | null;       // Firebase Storage URL of the generated QR PNG
  qrCodeData: string | null;      // JSON payload encoded in the QR

  createdAt: Timestamp;
  updatedAt: Timestamp;
}

// ─────────────────────────────────────────────────────────────────────────────
// Collection: vendors/{vendorId}
// ─────────────────────────────────────────────────────────────────────────────

/**
 * /vendors/{vendorId}
 */
export interface VendorDocument {
  vendorId: string;
  ownerUid: string;               // /users/{uid} of the vendor account

  businessName: string;
  category: VendorCategory;
  description: string;
  logoUrl: string | null;
  coverImageUrl: string | null;

  location: {
    address: string;
    district: string;
    coordinates: GeoPoint;
    geohash: string;              // precision-7 geohash
  };

  contactEmail: string;
  contactPhone: string;
  website: string | null;

  rating: number;                 // 0–5, updated by aggregation function
  reviewCount: number;

  bankDetails: {
    accountName: string;
    accountNumber: string;        // encrypted at rest via KMS / store hashed
    ifscCode: string;
    upiId: string | null;
  };

  isActive: boolean;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

// ─────────────────────────────────────────────────────────────────────────────
// Sub-collection: vendors/{vendorId}/inventory/{itemId}
// ─────────────────────────────────────────────────────────────────────────────

/**
 * /vendors/{vendorId}/inventory/{itemId}
 *
 * Each document represents a single bookable unit (a room type, a vehicle,
 * a rental bike category, or a guided tour slot).
 */
export interface InventoryDocument {
  itemId: string;
  vendorId: string;               // denormalised parent for Collection Group queries

  type: InventoryType;
  name: string;                   // "Deluxe Room", "Toyota Innova", "Royal Enfield"
  description: string;
  images: string[];               // Firebase Storage paths

  pricePerUnit: number;           // price per night / per day / per seat
  currency: 'INR';
  maxUnits: number;               // total capacity
  availableUnits: number;         // updated by Cloud Function on booking

  // Date-specific availability (for calendar-based booking)
  // Stored as a map keyed by ISO date string "YYYY-MM-DD"
  availability: Record<string, number>; // e.g. { "2024-11-01": 3 }

  amenities: string[];
  tags: string[];

  isActive: boolean;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

// ─────────────────────────────────────────────────────────────────────────────
// Collection: bookings/{bookingId}
// ─────────────────────────────────────────────────────────────────────────────

/**
 * /bookings/{bookingId}
 *
 * A single booking document supports multi-vendor cart logic by embedding an
 * array of line-items. Each line item references one inventory document and
 * one vendor, enabling per-vendor payment splitting.
 */
export interface BookingLineItem {
  vendorId: string;
  vendorName: string;             // denormalised
  itemId: string;
  itemName: string;               // denormalised
  itemType: InventoryType;

  checkIn: Timestamp;
  checkOut: Timestamp;
  units: number;                  // number of rooms / vehicles / bikes booked
  pricePerUnit: number;
  subtotal: number;

  payoutStatus: PaymentStatus;    // per-vendor payout tracking
  payoutAmount: number;           // subtotal minus platform commission
  payoutTransactionId: string | null;
}

export interface BookingDocument {
  bookingId: string;
  touristUid: string;
  touristName: string;            // denormalised
  touristEmail: string;           // denormalised

  permitId: string | null;        // linked permit (if required for the destination)

  lineItems: BookingLineItem[];

  // Denormalised vendor list enables Firestore array-contains queries.
  vendorUids: string[];

  totalAmount: number;
  platformCommissionRate: number; // e.g. 0.05 for 5 %
  platformCommission: number;

  paymentStatus: PaymentStatus;
  paymentGatewayRef: string | null;
  paymentMethod: string | null;   // "UPI", "card", "net_banking"

  bookingStatus: BookingStatus;
  cancellationReason: string | null;

  createdAt: Timestamp;
  updatedAt: Timestamp;
}

// ─────────────────────────────────────────────────────────────────────────────
// Collection: emergency_services/{serviceId}
// ─────────────────────────────────────────────────────────────────────────────

/**
 * /emergency_services/{serviceId}
 *
 * Geohash-indexed for efficient proximity queries using the geofire-common
 * library. The collection is marked as publicly readable in Firestore rules
 * and should be pre-loaded into the client's persistence layer at app start.
 */
export interface EmergencyServiceDocument {
  serviceId: string;
  type: EmergencyServiceType;
  name: string;                   // "Itanagar Capital Police Station"
  district: string;
  address: string;

  coordinates: GeoPoint;
  geohash: string;                // precision-7, e.g. "pgx6j5y"

  phone: string[];                // one or more contact numbers
  emergencyPhone: string | null;  // dedicated emergency line
  email: string | null;

  operatingHours: string;         // "24x7" or "Mon-Sat 09:00-18:00"
  is24x7: boolean;

  createdAt: Timestamp;
  updatedAt: Timestamp;
}

// ─────────────────────────────────────────────────────────────────────────────
// Collection: trips/{tripId}  (curated "Best Trips" packages)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * /trips/{tripId}
 *
 * Curated bundle packages created by admins. Each package links to vendor
 * inventory items that are booked atomically.
 */
export interface TripPackageItem {
  vendorId: string;
  itemId: string;
  itemName: string;               // denormalised
  nights: number | null;          // for hotels
  days: number | null;            // for transport / bikes
}

export interface TripDocument {
  tripId: string;
  title: string;
  slug: string;                   // URL-friendly identifier
  description: string;
  coverImageUrl: string;
  gallery: string[];              // Firebase Storage paths

  duration: number;               // total days
  destinations: string[];
  highlights: string[];

  packageItems: TripPackageItem[];

  basePrice: number;              // pre-computed bundle price
  currency: 'INR';
  maxGroupSize: number;

  tags: string[];                 // "wildlife", "trekking", "cultural", …
  rating: number;
  reviewCount: number;

  published: boolean;
  createdBy: string;              // admin uid
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

// ─────────────────────────────────────────────────────────────────────────────
// Collection: content/{contentId}  (travelogues / UGC)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * /content/{contentId}
 *
 * User-generated travelogues and images. New documents start in 'pending'
 * moderation status; admins approve or reject via the Cloud Console or a
 * moderation dashboard.
 */
export interface ContentDocument {
  contentId: string;
  creatorUid: string;
  creatorName: string;            // denormalised

  title: string;
  body: string;                   // rich-text / markdown
  images: string[];               // Firebase Storage paths (content/{uid}/{contentId}/*)

  destinations: string[];         // tagged places
  tags: string[];

  moderationStatus: ModerationStatus;
  moderatorUid: string | null;
  moderatedAt: Timestamp | null;
  moderationNote: string | null;  // rejection reason or approval note

  viewCount: number;
  likeCount: number;

  createdAt: Timestamp;
  updatedAt: Timestamp;
}

// ─────────────────────────────────────────────────────────────────────────────
// Sub-collection: notifications/{uid}/messages/{msgId}
// ─────────────────────────────────────────────────────────────────────────────

/**
 * /notifications/{uid}/messages/{msgId}
 *
 * Written exclusively by Cloud Functions (admin SDK). Clients subscribe in
 * real-time to display in-app notifications.
 */
export interface NotificationDocument {
  msgId: string;
  type: 'permit_approved' | 'permit_rejected' | 'booking_confirmed' |
        'booking_cancelled' | 'content_approved' | 'content_rejected' |
        'payment_received';
  title: string;
  body: string;
  referenceId: string;            // permitId / bookingId / contentId
  read: boolean;
  createdAt: Timestamp;
}
