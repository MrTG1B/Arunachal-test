/**
 * Arunachal Pradesh Tourism Portal — Firebase Cloud Functions
 *
 * Functions:
 *  1. onPermitStatusChanged  – Firestore trigger: permit approved → QR code + email/SMS
 *  2. onBookingPaymentSuccess – Callable/HTTP: handle multi-vendor payment split
 *  3. onBookingCreated        – Firestore trigger: decrement vendor inventory
 *  4. setUserRole             – Callable (admin only): assign role custom claim
 */

import * as functions from 'firebase-functions';
import { defineSecret } from 'firebase-functions/params';
import * as admin from 'firebase-admin';
import * as QRCode from 'qrcode';
import * as nodemailer from 'nodemailer';
import { geohashForLocation } from 'geofire-common';
import Twilio = require('twilio');

admin.initializeApp();

const db = admin.firestore();
const storage = admin.storage();

// ---------------------------------------------------------------------------
// Secret Manager references — set via: firebase functions:secrets:set SECRET_NAME
// ---------------------------------------------------------------------------
const smtpHost      = defineSecret('SMTP_HOST');
const smtpUser      = defineSecret('SMTP_USER');
const smtpPass      = defineSecret('SMTP_PASS');
const twilioSid     = defineSecret('TWILIO_ACCOUNT_SID');
const twilioToken   = defineSecret('TWILIO_AUTH_TOKEN');
const twilioFrom    = defineSecret('TWILIO_FROM_NUMBER');

// ---------------------------------------------------------------------------
// Nodemailer transport — created lazily inside each function invocation so
// that Secret Manager values are available at call time.
// ---------------------------------------------------------------------------
function createMailTransport(): nodemailer.Transporter {
  return nodemailer.createTransport({
    host: smtpHost.value() || 'smtp.gmail.com',
    port: 587,
    secure: false,
    auth: {
      user: smtpUser.value(),
      pass: smtpPass.value(),
    },
  });
}

// ---------------------------------------------------------------------------
// Helper: send email notification
// ---------------------------------------------------------------------------
async function sendEmail(
  to: string,
  subject: string,
  html: string,
): Promise<void> {
  const mailTransport = createMailTransport();
  await mailTransport.sendMail({
    from: `"Arunachal Tourism Portal" <${smtpUser.value()}>`,
    to,
    subject,
    html,
  });
}

// ---------------------------------------------------------------------------
// Helper: send SMS via Twilio (optional – remove if Twilio is not configured)
// ---------------------------------------------------------------------------
async function sendSms(to: string | null, body: string): Promise<void> {
  if (!to) return;

  const accountSid = twilioSid.value();
  const authToken  = twilioToken.value();
  const fromNumber = twilioFrom.value();

  if (!accountSid || !authToken || !fromNumber) {
    functions.logger.warn('Twilio credentials not configured; skipping SMS.');
    return;
  }

  // Use the statically imported Twilio client.
  const client = Twilio(accountSid, authToken);
  await client.messages.create({ body, from: fromNumber, to });
}

// ---------------------------------------------------------------------------
// Helper: write an in-app notification document
// ---------------------------------------------------------------------------
async function writeNotification(
  uid: string,
  type: string,
  title: string,
  body: string,
  referenceId: string,
): Promise<void> {
  await db
    .collection('notifications')
    .doc(uid)
    .collection('messages')
    .add({
      type,
      title,
      body,
      referenceId,
      read: false,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });
}

// ===========================================================================
// 1. PERMIT STATUS CHANGE TRIGGER
//    Fires whenever a permit document is updated.
//    When status transitions to 'approved':
//      a) Generate a QR code PNG and upload to Storage.
//      b) Update the permit document with qrCodeUrl + qrCodeData.
//      c) Send a confirmation email and SMS.
//      d) Write an in-app notification.
//    When status transitions to 'rejected':
//      a) Send a rejection email.
//      b) Write an in-app notification.
// ===========================================================================
export const onPermitStatusChanged = functions
  .runWith({ secrets: [smtpHost, smtpUser, smtpPass, twilioSid, twilioToken, twilioFrom] })
  .firestore.document('permits/{permitId}')
  .onUpdate(async (change, context) => {
    const before = change.before.data();
    const after  = change.after.data();

    // Only act when status actually changed.
    if (before.status === after.status) return null;

    const { permitId } = context.params as { permitId: string };

    // ── APPROVED ────────────────────────────────────────────────────────────
    if (after.status === 'approved') {
      // Encode permit details into the QR payload.
      const qrPayload = JSON.stringify({
        permitId,
        touristName: after.touristName,
        permitType:  after.permitType,
        entryDate:   (after.entryDate as admin.firestore.Timestamp).toDate().toISOString(),
        exitDate:    (after.exitDate  as admin.firestore.Timestamp).toDate().toISOString(),
        destinations: after.destinations,
        approvedBy:  after.reviewedBy,
        approvedAt:  new Date().toISOString(),
      });

      // Generate QR code as PNG data URL then convert to buffer.
      const qrDataUrl = await QRCode.toDataURL(qrPayload, {
        errorCorrectionLevel: 'H',
        width: 512,
      });
      const base64Data = qrDataUrl.replace(/^data:image\/png;base64,/, '');
      const qrBuffer   = Buffer.from(base64Data, 'base64');

      // Upload QR PNG to Firebase Storage.
      const qrPath    = `permits/${after.touristUid}/${permitId}/qr/permit-qr.png`;
      const bucket    = storage.bucket();
      const qrFile    = bucket.file(qrPath);
      await qrFile.save(qrBuffer, {
        metadata: { contentType: 'image/png' },
        public: false,
      });

      // Generate a signed URL (7-year expiry for long-lived permits).
      const expiresAt = new Date();
      expiresAt.setFullYear(expiresAt.getFullYear() + 7);
      const [qrCodeUrl] = await qrFile.getSignedUrl({ action: 'read', expires: expiresAt });

      // Persist QR details back to the permit document.
      await change.after.ref.update({
        qrCodeUrl,
        qrCodeData: qrPayload,
        updatedAt:  admin.firestore.FieldValue.serverTimestamp(),
      });

      // Email
      const approvedHtml = `
        <h2>Your Inner Line Permit / PAP has been Approved!</h2>
        <p>Dear ${after.touristName},</p>
        <p>Your <strong>${after.permitType}</strong> permit
           (ID: <code>${permitId}</code>) has been <strong>approved</strong>.</p>
        <p><strong>Entry Date:</strong> ${(after.entryDate as admin.firestore.Timestamp).toDate().toDateString()}</p>
        <p><strong>Exit Date:</strong>  ${(after.exitDate  as admin.firestore.Timestamp).toDate().toDateString()}</p>
        <p><strong>Destinations:</strong> ${(after.destinations as string[]).join(', ')}</p>
        <p>Please carry your QR code at all checkpoints:</p>
        <p><a href="${qrCodeUrl}">Download QR Code</a></p>
        <p>Have a safe and wonderful trip to Arunachal Pradesh!</p>
        <p>— Arunachal Pradesh Tourism &amp; Government Portal</p>
      `;
      await sendEmail(after.touristEmail, `Permit Approved — ${after.permitType} (${permitId})`, approvedHtml);

      // SMS
      await sendSms(
        after.touristPhone ?? null,
        `Your ${after.permitType} permit (${permitId}) has been APPROVED. ` +
        `Entry: ${(after.entryDate as admin.firestore.Timestamp).toDate().toDateString()}. ` +
        `Download QR: ${qrCodeUrl}`,
      );

      // In-app notification
      await writeNotification(
        after.touristUid,
        'permit_approved',
        'Permit Approved 🎉',
        `Your ${after.permitType} permit has been approved. Download your QR code now.`,
        permitId,
      );

      functions.logger.info(`Permit ${permitId} approved; QR uploaded to ${qrPath}`);
    }

    // ── REJECTED ────────────────────────────────────────────────────────────
    if (after.status === 'rejected') {
      const rejectedHtml = `
        <h2>Permit Application Update</h2>
        <p>Dear ${after.touristName},</p>
        <p>Unfortunately, your <strong>${after.permitType}</strong> permit application
           (ID: <code>${permitId}</code>) has been <strong>rejected</strong>.</p>
        <p><strong>Reason:</strong> ${after.officialRemarks ?? 'No reason provided.'}</p>
        <p>You may submit a new application addressing the issues raised.</p>
        <p>— Arunachal Pradesh Tourism &amp; Government Portal</p>
      `;
      await sendEmail(after.touristEmail, `Permit Application Rejected — ${after.permitType}`, rejectedHtml);

      await sendSms(
        after.touristPhone ?? null,
        `Your ${after.permitType} permit application (${permitId}) was REJECTED. ` +
        `Reason: ${after.officialRemarks ?? 'See email for details.'}`,
      );

      await writeNotification(
        after.touristUid,
        'permit_rejected',
        'Permit Application Rejected',
        `Your ${after.permitType} application was rejected: ${after.officialRemarks ?? 'No reason provided.'}`,
        permitId,
      );

      functions.logger.info(`Permit ${permitId} rejected.`);
    }

    return null;
  });

// ===========================================================================
// 2. MULTI-VENDOR PAYMENT SPLIT
//    Called by the payment gateway webhook (via HTTPS callable or HTTP trigger)
//    after a successful payment.
//
//    Logic:
//      a) Mark booking paymentStatus = 'paid'.
//      b) For each line item, compute the vendor payout (subtotal minus
//         platform commission) and update payoutStatus.
//      c) Decrement inventory availability for each line item.
//      d) Send booking confirmation email and in-app notification.
//
//    NOTE: In production, use Firestore transactions + a dedicated payments
//    microservice / Stripe Connect / Razorpay Marketplace for actual money
//    movement. This function handles the *bookkeeping* layer in Firestore.
// ===========================================================================
export const onBookingPaymentSuccess = functions
  .runWith({ secrets: [smtpHost, smtpUser, smtpPass] })
  .https.onCall(async (data: { bookingId: string; paymentGatewayRef: string }, context) => {
    if (!context.auth) {
      throw new functions.https.HttpsError('unauthenticated', 'Request must be authenticated.');
    }

    const { bookingId, paymentGatewayRef } = data;
    if (!bookingId || !paymentGatewayRef) {
      throw new functions.https.HttpsError('invalid-argument', 'bookingId and paymentGatewayRef are required.');
    }

    const bookingRef = db.collection('bookings').doc(bookingId);

    await db.runTransaction(async (tx) => {
      const bookingSnap = await tx.get(bookingRef);
      if (!bookingSnap.exists) {
        throw new functions.https.HttpsError('not-found', `Booking ${bookingId} not found.`);
      }

      const booking = bookingSnap.data()!;

      // Idempotency guard — do not process an already-paid booking.
      if (booking.paymentStatus === 'paid') {
        functions.logger.warn(`Booking ${bookingId} already paid; skipping.`);
        return;
      }

      const commissionRate: number = booking.platformCommissionRate ?? 0.05;

      // Update each line item's payout details.
      const updatedLineItems = (booking.lineItems as {
        vendorId: string;
        subtotal: number;
        payoutStatus: string;
        payoutAmount: number;
        payoutTransactionId: string | null;
        [key: string]: unknown;
      }[]).map((item) => ({
        ...item,
        payoutAmount: parseFloat((item.subtotal * (1 - commissionRate)).toFixed(2)),
        payoutStatus: 'paid' as const,
        payoutTransactionId: `split_${paymentGatewayRef}_${item.vendorId}`,
      }));

      // Update booking document.
      tx.update(bookingRef, {
        paymentStatus:     'paid',
        bookingStatus:     'confirmed',
        paymentGatewayRef,
        lineItems:         updatedLineItems,
        platformCommission: parseFloat((booking.totalAmount * commissionRate).toFixed(2)),
        updatedAt:         admin.firestore.FieldValue.serverTimestamp(),
      });
    });

    // Re-read booking for notification purposes (outside transaction).
    const confirmedBooking = (await bookingRef.get()).data()!;

    // Send confirmation email.
    const lineItemRows = (confirmedBooking.lineItems as {
      vendorName: string; itemName: string; checkIn: admin.firestore.Timestamp;
      checkOut: admin.firestore.Timestamp; units: number; subtotal: number;
    }[])
      .map((li) =>
        `<tr>
          <td>${li.vendorName}</td>
          <td>${li.itemName}</td>
          <td>${li.checkIn.toDate().toDateString()}</td>
          <td>${li.checkOut.toDate().toDateString()}</td>
          <td>${li.units}</td>
          <td>₹${li.subtotal.toFixed(2)}</td>
        </tr>`,
      )
      .join('');

    const confirmHtml = `
      <h2>Booking Confirmed!</h2>
      <p>Dear ${confirmedBooking.touristName},</p>
      <p>Your booking <strong>${bookingId}</strong> has been confirmed.</p>
      <table border="1" cellpadding="4" cellspacing="0">
        <tr><th>Vendor</th><th>Item</th><th>Check-in</th><th>Check-out</th><th>Units</th><th>Subtotal</th></tr>
        ${lineItemRows}
      </table>
      <p><strong>Total: ₹${(confirmedBooking.totalAmount as number).toFixed(2)}</strong></p>
      <p>Payment Reference: ${paymentGatewayRef}</p>
      <p>— Arunachal Pradesh Tourism Portal</p>
    `;
    await sendEmail(
      confirmedBooking.touristEmail,
      `Booking Confirmed — ${bookingId}`,
      confirmHtml,
    );

    await writeNotification(
      confirmedBooking.touristUid,
      'booking_confirmed',
      'Booking Confirmed 🏨',
      `Your booking (${bookingId}) is confirmed. Total: ₹${(confirmedBooking.totalAmount as number).toFixed(2)}.`,
      bookingId,
    );

    functions.logger.info(`Booking ${bookingId} payment processed; ref: ${paymentGatewayRef}`);
    return { success: true, bookingId };
  });

// ===========================================================================
// 3. BOOKING CREATED TRIGGER — Decrement vendor inventory
//    Fires when a new booking document is created (status = 'pending').
//    Decrements availableUnits and updates the date-specific availability map
//    for each inventory item referenced in the booking's line items.
//    Uses a Firestore transaction to prevent race conditions.
// ===========================================================================
export const onBookingCreated = functions.firestore
  .document('bookings/{bookingId}')
  .onCreate(async (snap, context) => {
    const booking = snap.data();
    const { bookingId } = context.params as { bookingId: string };

    if (!booking.lineItems || !Array.isArray(booking.lineItems)) {
      functions.logger.error(`Booking ${bookingId} has no lineItems.`);
      return null;
    }

    const lineItems = booking.lineItems as {
      vendorId: string;
      itemId: string;
      checkIn: admin.firestore.Timestamp;
      checkOut: admin.firestore.Timestamp;
      units: number;
    }[];

    // Collect all unique inventory document references.
    const inventoryRefs = lineItems.map((li) =>
      db.collection('vendors').doc(li.vendorId).collection('inventory').doc(li.itemId),
    );

    await db.runTransaction(async (tx) => {
      const inventorySnaps = await Promise.all(inventoryRefs.map((ref) => tx.get(ref)));

      inventorySnaps.forEach((inventorySnap, idx) => {
        if (!inventorySnap.exists) {
          throw new functions.https.HttpsError(
            'not-found',
            `Inventory item ${lineItems[idx].itemId} not found for vendor ${lineItems[idx].vendorId}.`,
          );
        }

        const item     = inventorySnap.data()!;
        const li       = lineItems[idx];
        const newAvail = (item.availableUnits as number) - li.units;

        if (newAvail < 0) {
          throw new functions.https.HttpsError(
            'resource-exhausted',
            `Insufficient availability for item ${li.itemId}.`,
          );
        }

        // Build date-range keys from checkIn to checkOut (exclusive).
        const dateKeys = getDateRange(li.checkIn.toDate(), li.checkOut.toDate());
        const availabilityUpdate: Record<string, number> = {};
        for (const dateKey of dateKeys) {
          const current = (item.availability as Record<string, number>)[dateKey] ?? item.maxUnits;
          availabilityUpdate[`availability.${dateKey}`] = current - li.units;
        }

        tx.update(inventorySnap.ref, {
          availableUnits: newAvail,
          ...availabilityUpdate,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
      });
    });

    functions.logger.info(`Inventory decremented for booking ${bookingId}.`);
    return null;
  });

// ---------------------------------------------------------------------------
// Helper: generate ISO date strings for each day in [start, end) range.
// ---------------------------------------------------------------------------
function getDateRange(start: Date, end: Date): string[] {
  const dates: string[] = [];
  const current = new Date(start);
  current.setHours(0, 0, 0, 0);
  const endDay = new Date(end);
  endDay.setHours(0, 0, 0, 0);

  while (current < endDay) {
    dates.push(current.toISOString().split('T')[0]);
    current.setDate(current.getDate() + 1);
  }
  return dates;
}

// ===========================================================================
// 4. SET USER ROLE (Admin-only callable function)
//    Assigns a Firebase Auth custom claim 'role' to the target user and
//    mirrors the change in the /users/{uid} Firestore document.
//    Only callable by users whose current role claim is 'super_admin'.
// ===========================================================================
export const setUserRole = functions.https.onCall(
  async (data: { targetUid: string; role: string }, context) => {
    // Enforce caller is a super_admin.
    if (!context.auth || context.auth.token['role'] !== 'super_admin') {
      throw new functions.https.HttpsError(
        'permission-denied',
        'Only super_admins can assign roles.',
      );
    }

    const allowedRoles = [
      'tourist', 'vendor', 'government_official', 'content_creator', 'super_admin',
    ];
    if (!allowedRoles.includes(data.role)) {
      throw new functions.https.HttpsError('invalid-argument', `Unknown role: ${data.role}`);
    }

    await admin.auth().setCustomUserClaims(data.targetUid, { role: data.role });
    await db.collection('users').doc(data.targetUid).update({
      role:      data.role,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    functions.logger.info(`Role '${data.role}' assigned to user ${data.targetUid} by ${context.auth.uid}.`);
    return { success: true };
  },
);

// ===========================================================================
// 5. NEW USER CREATION TRIGGER
//    Sets the default 'tourist' custom claim and creates the /users/{uid}
//    Firestore document when a new Firebase Auth user is created.
// ===========================================================================
export const onUserCreated = functions.auth.user().onCreate(async (user) => {
  const defaultRole = 'tourist';
  await admin.auth().setCustomUserClaims(user.uid, { role: defaultRole });

  await db.collection('users').doc(user.uid).set({
    uid:         user.uid,
    displayName: user.displayName ?? '',
    email:       user.email ?? '',
    photoUrl:    user.photoURL ?? null,
    role:        defaultRole,
    phoneNumber: user.phoneNumber ?? null,
    nationality: null,
    idProofType: null,
    idProofNumber: null,
    vendorId:    null,
    createdAt:   admin.firestore.FieldValue.serverTimestamp(),
    updatedAt:   admin.firestore.FieldValue.serverTimestamp(),
  });

  functions.logger.info(`New user ${user.uid} created with role '${defaultRole}'.`);
});

// ===========================================================================
// 6. GEOHASH UTILITY — exported for testing / seeding
//    Wraps geofire-common so callers don't need to import it directly.
// ===========================================================================
export function computeGeohash(latitude: number, longitude: number): string {
  return geohashForLocation([latitude, longitude], 7);
}
