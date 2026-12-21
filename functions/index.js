const { onRequest, onCall, HttpsError } = require("firebase-functions/v2/https");
const { setGlobalOptions } = require("firebase-functions/v2");
const { defineSecret, defineString } = require("firebase-functions/params");
const admin = require("firebase-admin");
const crypto = require("crypto");

admin.initializeApp();
const db = admin.firestore();
const { FieldValue } = admin.firestore;
setGlobalOptions({ region: "asia-southeast1", maxInstances: 20 });

const SEMAPHORE_KEY = defineSecret("SEMAPHORE_API_KEY");
const SMS_SENDER = defineString("SMS_SENDER", { default: "SEMAPHORE" });
const THROTTLE_MS = 2 * 60 * 1000; // one location report per sticker every 2 minutes

const DAY_MS = 24 * 60 * 60 * 1000;
const TERM_MS = 365 * DAY_MS;   // one year from activation, then one year per renewal
const GRACE_MS = 30 * DAY_MS;   // after the end date: reduced profile for 30 days, then expired
// Kit duration in years: 2 for the 2-year kit, 1 for everything else (1-year kit, family kit, renewals).
const termOf = (v) => (Number(v) === 2 ? 2 : 1);

// "valid" | "grace" | "expired". Tags with no end date (created before subscriptions existed) stay valid.
const validity = (s) => {
  if (!s.validUntil) return "valid";
  const left = s.validUntil.toMillis() - Date.now();
  if (left >= 0) return "valid";
  return -left <= GRACE_MS ? "grace" : "expired";
};

const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const CODE_RE = /^[2-9A-HJKMNP-Z]{12}$/;

const randomChars = (n) => {
  let out = "";
  while (out.length < n) {
    const b = crypto.randomBytes(1)[0];
    if (b < 248) out += ALPHABET[b % 31];
  }
  return out;
};
const newCode = () => randomChars(12);

// Activation code: printed on a card in the kit (not on the sticker), asked when the tag is activated,
// so a sticker scanned on a shop shelf or at an event cannot be activated by someone else.
// 8 characters (31^8 ≈ 850 billion combinations), shown as XXXX-XXXX.
const AC_LEN = 8;
const AC_MAX_FAILS = 5;                 // wrong codes in a row before the tag is locked
const AC_LOCK_MS = 60 * 60 * 1000;      // lock duration
const newActivationCode = () => randomChars(AC_LEN);
const normAc = (v) => String(v || "").toUpperCase().replace(/[^2-9A-HJKMNP-Z]/g, "");
const sameAc = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

const needAuth = (req) => {
  if (!req.auth) throw new HttpsError("unauthenticated", "Sign in first.");
  return req.auth.uid;
};

const normPhone = (p) => String(p || "").replace(/\D/g, "");

const sendSms = async (number, message) => {
  const body = new URLSearchParams({
    apikey: SEMAPHORE_KEY.value(),
    number,
    message,
    sendername: SMS_SENDER.value(),
  });
  const r = await fetch("https://api.semaphore.co/api/v4/messages", { method: "POST", body });
  if (!r.ok) throw new Error("SMS failed: " + r.status);
};

// Public: what a first responder sees after scanning.
exports.scan = onRequest({ cors: true }, async (req, res) => {
  res.set("Cache-Control", "no-store");
  const code = String(req.query.code || "").toUpperCase();
  if (!CODE_RE.test(code)) return res.status(404).json({ status: "invalid" });
  const snap = await db.doc(`stickers/${code}`).get();
  if (!snap.exists) return res.status(404).json({ status: "invalid" });
  const s = snap.data();
  if (s.status !== "active") return res.json({ status: s.status });
  const v = validity(s);
  if (v === "expired") return res.json({ status: "expired" });
  const prof = await db.doc(`profiles/${s.profileId}`).get();
  await db.collection("scans").add({
    code,
    ownerUid: s.ownerUid,
    ts: FieldValue.serverTimestamp(),
    ua: String(req.get("user-agent") || "").slice(0, 120),
  });
  const pub = prof.exists ? prof.data().public || {} : {};
  if (v === "grace") {
    // Subscription ended: name and contacts only, for 30 days.
    return res.json({ status: "grace", profile: { name: pub.name || "", contacts: pub.contacts || [] } });
  }
  const out = { ...pub };
  if (!pub.showInsurer) { delete out.insurer; delete out.insurerNo; }
  delete out.showInsurer;
  res.json({ status: "active", profile: out });
});

// Public: the scanner's phone sends its GPS position; contacts and owner are alerted by SMS.
exports.reportLocation = onRequest({ cors: true, secrets: [SEMAPHORE_KEY] }, async (req, res) => {
  res.set("Cache-Control", "no-store");
  if (req.method !== "POST") return res.status(405).json({ status: "error" });
  const b = req.body || {};
  const code = String(b.code || "").toUpperCase();
  const lat = Number(b.lat);
  const lng = Number(b.lng);
  const acc = Math.round(Number(b.accuracy) || 0);
  if (!CODE_RE.test(code) || !Number.isFinite(lat) || !Number.isFinite(lng) ||
      Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    return res.status(400).json({ status: "invalid" });
  }

  const sref = db.doc(`stickers/${code}`);
  const snap = await sref.get();
  if (!snap.exists || snap.data().status !== "active") return res.status(404).json({ status: "invalid" });
  const s = snap.data();
  if (validity(s) === "expired") return res.json({ status: "expired" });

  const last = s.lastReportAt ? s.lastReportAt.toMillis() : 0;
  if (Date.now() - last < THROTTLE_MS) return res.json({ status: "throttled" });
  await sref.update({ lastReportAt: FieldValue.serverTimestamp() });

  const prof = await db.doc(`profiles/${s.profileId}`).get();
  const pd = prof.exists ? prof.data() : {};
  const name = (pd.public && pd.public.name) || "A person";

  await db.collection("locations").add({
    code,
    ownerUid: s.ownerUid,
    lat,
    lng,
    accuracy: acc,
    ts: FieldValue.serverTimestamp(),
    ua: String(req.get("user-agent") || "").slice(0, 120),
  });

  const numbers = new Set();
  ((pd.public && pd.public.contacts) || []).forEach((c) => numbers.add(normPhone(c.phone)));
  numbers.add(normPhone(pd.ownerPhone));
  const targets = [...numbers].filter((n) => n.length >= 10);

  const message =
    `SOS Tag: ${name} may need help. Location from the person who scanned the tag: ` +
    `https://maps.google.com/?q=${lat.toFixed(6)},${lng.toFixed(6)} (+/-${acc}m). Call 911 if urgent.`;

  const results = await Promise.allSettled(targets.map((n) => sendSms(n, message)));
  const sent = results.filter((r) => r.status === "fulfilled").length;
  return res.json({ status: "sent", sent });
});

// Owner links a sticker to their profile.
exports.claimSticker = onCall(async (req) => {
  const uid = needAuth(req);
  const code = String(req.data.code || "").toUpperCase();
  if (!CODE_RE.test(code)) throw new HttpsError("invalid-argument", "Invalid code.");
  const sref = db.doc(`stickers/${code}`);
  // A wrong activation code must be counted, and a transaction that throws saves nothing,
  // so the transaction returns the outcome and the error is thrown after it.
  const out = await db.runTransaction(async (t) => {
    const s = await t.get(sref);
    const p = await t.get(db.doc(`profiles/${uid}`));
    if (!s.exists) throw new HttpsError("not-found", "Unknown code.");
    const sd = s.data();
    if (sd.status !== "unclaimed") {
      if (sd.ownerUid === uid) return { ok: true };
      throw new HttpsError("failed-precondition", "Tag already activated.");
    }
    if (!p.exists) throw new HttpsError("failed-precondition", "Save your profile first.");

    // Tags printed before activation codes existed have none, and activate as before.
    if (sd.activationCode) {
      const lockedUntil = sd.claimLockedUntil ? sd.claimLockedUntil.toMillis() : 0;
      if (lockedUntil > Date.now()) return { locked: lockedUntil };
      const given = normAc(req.data.activationCode);
      if (!given) {
        throw new HttpsError("failed-precondition", "Enter the activation code printed on the card in your kit.", { reason: "activation_code_required" });
      }
      if (!sameAc(given, sd.activationCode)) {
        const fails = (sd.failedClaims || 0) + 1;
        const upd = { failedClaims: fails };
        if (fails >= AC_MAX_FAILS) {
          upd.failedClaims = 0;
          upd.claimLockedUntil = admin.firestore.Timestamp.fromMillis(Date.now() + AC_LOCK_MS);
        }
        t.update(sref, upd);
        return fails >= AC_MAX_FAILS ? { locked: Date.now() + AC_LOCK_MS } : { wrong: AC_MAX_FAILS - fails };
      }
    }

    const upd = {
      status: "active", ownerUid: uid, profileId: uid, claimedAt: FieldValue.serverTimestamp(),
      failedClaims: FieldValue.delete(), claimLockedUntil: FieldValue.delete(),
    };
    if (!sd.validUntil) upd.validUntil = admin.firestore.Timestamp.fromMillis(Date.now() + termOf(sd.termYears) * TERM_MS);
    t.update(sref, upd);
    return { ok: true };
  });
  if (out.locked) {
    throw new HttpsError("resource-exhausted", "Too many wrong activation codes. This tag is locked for one hour.", { reason: "locked", until: out.locked });
  }
  if (out.wrong != null) {
    throw new HttpsError("permission-denied", `Wrong activation code. ${out.wrong} attempt(s) left before the tag is locked for one hour.`, { reason: "wrong_activation_code", left: out.wrong });
  }
  return { ok: true };
});

// Owner marks a tag lost (blocked) or active again.
exports.setStickerStatus = onCall(async (req) => {
  const uid = needAuth(req);
  const code = String(req.data.code || "").toUpperCase();
  const status = req.data.status;
  if (!CODE_RE.test(code) || !["active", "blocked"].includes(status)) {
    throw new HttpsError("invalid-argument", "Bad request.");
  }
  const ref = db.doc(`stickers/${code}`);
  const s = await ref.get();
  if (!s.exists || s.data().ownerUid !== uid) throw new HttpsError("permission-denied", "Not your tag.");
  await ref.update({ status });
  return { ok: true };
});

// Right to erasure: profile, scan history, location history and auth account.
// Stickers are unlinked (back to "unclaimed"), not deleted.
exports.deleteAccount = onCall(async (req) => {
  const uid = needAuth(req);
  const del = async (query) => {
    for (;;) {
      const snap = await query.limit(400).get();
      if (snap.empty) break;
      const b = db.batch();
      snap.docs.forEach((d) => b.delete(d.ref));
      await b.commit();
    }
  };
  const stickers = await db.collection("stickers").where("ownerUid", "==", uid).get();
  const b = db.batch();
  stickers.docs.forEach((d) =>
    b.update(d.ref, {
      status: "unclaimed",
      ownerUid: FieldValue.delete(),
      profileId: FieldValue.delete(),
      claimedAt: FieldValue.delete(),
      lastReportAt: FieldValue.delete(),
    })
  );
  await b.commit();
  await del(db.collection("scans").where("ownerUid", "==", uid));
  await del(db.collection("locations").where("ownerUid", "==", uid));
  await db.doc(`profiles/${uid}`).delete();
  await admin.auth().deleteUser(uid);
  return { ok: true };
});

// Admin only: create unclaimed codes for a print run.
exports.generateBatch = onCall(async (req) => {
  if (!req.auth || req.auth.token.admin !== true) throw new HttpsError("permission-denied", "Admins only.");
  const n = Math.min(Number(req.data.count) || 0, 500);
  const batch = String(req.data.batch || "batch").slice(0, 40);
  const termYears = termOf(req.data.termYears);
  const codes = Array.from({ length: n }, newCode);
  const wb = db.batch();
  const items = codes.map((c) => ({ code: c, activationCode: newActivationCode() }));
  items.forEach((it) =>
    wb.create(db.doc(`stickers/${it.code}`), {
      status: "unclaimed", batch, termYears, activationCode: it.activationCode, createdAt: FieldValue.serverTimestamp(),
    })
  );
  await wb.commit();
  return { codes, items, termYears };
});

// Lists the stickers of a batch for admins. Runs with the Admin SDK, so it does not depend on Firestore rules.
exports.listBatch = onCall(async (req) => {
  if (!req.auth || req.auth.token.admin !== true) throw new HttpsError("permission-denied", "Admins only.");
  const batch = String(req.data.batch || "").trim().slice(0, 40);
  if (!batch) throw new HttpsError("invalid-argument", "Batch name required.");
  const snap = await db.collection("stickers").where("batch", "==", batch).get();
  const counts = { active: 0, unclaimed: 0, blocked: 0 };
  const codes = snap.docs.map((d) => {
    const status = d.data().status || "unknown";
    counts[status] = (counts[status] || 0) + 1;
    const vu = d.data().validUntil;
    return {
      code: d.id, status, termYears: termOf(d.data().termYears), validUntil: vu ? vu.toMillis() : null,
      activationCode: d.data().activationCode || null,
    };
  });
  return { total: codes.length, counts, codes };
});

// Admin: add 1 or 2 years to an activated tag (after a manual payment). Counts from today if already expired.
exports.extendTag = onCall(async (req) => {
  if (!req.auth || req.auth.token.admin !== true) throw new HttpsError("permission-denied", "Admins only.");
  const code = String(req.data.code || "").toUpperCase().trim();
  if (!CODE_RE.test(code)) throw new HttpsError("invalid-argument", "Invalid code.");
  const ref = db.doc(`stickers/${code}`);
  const snap = await ref.get();
  if (!snap.exists) throw new HttpsError("not-found", "Unknown code.");
  const d = snap.data();
  if (d.status === "unclaimed") throw new HttpsError("failed-precondition", "This tag is not activated yet. Its first year starts at activation.");
  const years = termOf(req.data.years);
  const from = Math.max(Date.now(), d.validUntil ? d.validUntil.toMillis() : 0);
  const validUntil = admin.firestore.Timestamp.fromMillis(from + years * TERM_MS);
  await ref.update({ validUntil });
  return { code, years, validUntil: validUntil.toMillis() };
});

// Admin: set the kit duration (1 or 2 years) of the tags of a batch that are not activated yet.
// For batches created before the duration was stored on each tag.
exports.setBatchTerm = onCall(async (req) => {
  if (!req.auth || req.auth.token.admin !== true) throw new HttpsError("permission-denied", "Admins only.");
  const batch = String(req.data.batch || "").trim().slice(0, 40);
  if (!batch) throw new HttpsError("invalid-argument", "Batch name required.");
  const termYears = termOf(req.data.termYears);
  const snap = await db.collection("stickers").where("batch", "==", batch).get();
  const todo = snap.docs.filter((d) => d.data().status === "unclaimed" && !d.data().ownerUid && d.data().termYears !== termYears);
  for (let i = 0; i < todo.length; i += 400) {
    const wb = db.batch();
    todo.slice(i, i + 400).forEach((d) => wb.update(d.ref, { termYears }));
    await wb.commit();
  }
  return { batch, termYears, changed: todo.length, activatedUntouched: snap.docs.filter((d) => d.data().status !== "unclaimed").length };
});

// Admin: give an activation code to the tags of a batch that are not activated yet and have none
// (batches printed before activation codes existed). Print their cards afterwards.
exports.addActivationCodes = onCall(async (req) => {
  if (!req.auth || req.auth.token.admin !== true) throw new HttpsError("permission-denied", "Admins only.");
  const batch = String(req.data.batch || "").trim().slice(0, 40);
  if (!batch) throw new HttpsError("invalid-argument", "Batch name required.");
  const snap = await db.collection("stickers").where("batch", "==", batch).get();
  const todo = snap.docs.filter((d) => d.data().status === "unclaimed" && !d.data().ownerUid && !d.data().activationCode);
  const items = [];
  for (let i = 0; i < todo.length; i += 400) {
    const wb = db.batch();
    todo.slice(i, i + 400).forEach((d) => {
      const activationCode = newActivationCode();
      wb.update(d.ref, { activationCode });
      items.push({ code: d.id, activationCode });
    });
    await wb.commit();
  }
  return { batch, changed: items.length, items };
});

// Stock, representatives, lots and payments (see stock.js).
Object.assign(exports, require("./stock"));
