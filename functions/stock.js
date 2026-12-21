// SOS Tag — stock, representatives, lots and payments (admin only).
//
// Plugged into index.js with ONE line, after admin.initializeApp():
//   Object.assign(exports, require("./stock"));
//
// Tag journey (computed, the sticker "status" used by the scan page is not changed):
//   not_written -> in_stock (chip written and locked) -> distributed (given to a representative)
//   -> activated (claimed by a customer).  Lost or stolen unsold tags can be "blocked".
//
// Payment is followed per representative, not per tag:
//   consignment: the representative owes unitPrice for each ACTIVATED tag of the lot
//   outright:    the representative owes unitPrice for each tag of the lot, sold or not
//   balance = what is owed - payments recorded
//
// Journal: every lot gets a readable number (LOT-2026-001) and keeps the list of the tags it was
// created with. Each action (chip written, lot given, tags returned, lot blocked/unblocked) adds one
// entry to the "journal" collection, with the codes it touched, so any tag can be traced.

const { onCall, HttpsError } = require("firebase-functions/v2/https");
const admin = require("firebase-admin");

const db = () => admin.firestore();
const FV = () => admin.firestore.FieldValue;

const CODE_RE = /^[2-9A-HJKMNP-Z]{12}$/;
const MODES = ["consignment", "outright"];
const COUNTRIES = ["PH", "MY", "ID", "TH", "OTHER"];
const CURRENCIES = ["PHP", "MYR", "IDR", "THB", "USD"];
const SOLD_STATUSES = ["active", "grace", "expired"];

const needAdmin = (req) => {
  if (!req.auth || req.auth.token.admin !== true) throw new HttpsError("permission-denied", "Admins only.");
  return req.auth.uid;
};
const str = (v, max) => String(v == null ? "" : v).trim().slice(0, max);
const money = (v) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 1e10) throw new HttpsError("invalid-argument", "Invalid amount.");
  return Math.round(n * 100) / 100;
};
const MAX_CODES = 300; // per lot / per return, keeps every write under Firestore's limits
const cleanCodes = (list) => {
  if (!Array.isArray(list)) throw new HttpsError("invalid-argument", "A list of codes is required.");
  const set = new Set(list.map((c) => str(c, 20).toUpperCase()).filter(Boolean));
  if (set.size === 0) throw new HttpsError("invalid-argument", "No codes.");
  if (set.size > MAX_CODES) throw new HttpsError("invalid-argument", `${MAX_CODES} codes at most at a time.`);
  return [...set];
};
const ms = (ts) => (ts && typeof ts.toMillis === "function" ? ts.toMillis() : null);

// One journal entry. `w` is a transaction or a write batch.
const logEntry = (w, uid, entry) =>
  w.set(db().collection("journal").doc(), { ...entry, count: (entry.codes || []).length, by: uid, at: FV().serverTimestamp() });

// Readable lot number, one sequence per year: LOT-2026-001. Must run inside the transaction.
const nextLotNumber = async (t) => {
  const year = new Date().getUTCFullYear();
  const ref = db().doc(`counters/lots-${year}`);
  const snap = await t.get(ref);
  const n = (snap.exists ? snap.data().n : 0) + 1;
  return { ref, n, number: `LOT-${year}-${String(n).padStart(3, "0")}` };
};
const lotLabel = (id, l) => l.number || `LOT-${id.slice(0, 6)}`;

// Where a tag is in its journey.
const stageOf = (s) => {
  if (s.ownerUid || SOLD_STATUSES.includes(s.status)) return "activated";
  if (s.status === "blocked") return "blocked";
  if (s.lotId) return "distributed";
  if (s.written) return "in_stock";
  return "not_written";
};

// ---------------------------------------------------------------------------
// Chip writing
// ---------------------------------------------------------------------------

// Check a code before writing its chip.
exports.tagInfo = onCall(async (req) => {
  needAdmin(req);
  const code = str(req.data.code, 20).toUpperCase();
  if (!CODE_RE.test(code)) throw new HttpsError("invalid-argument", "Invalid code.");
  const snap = await db().doc(`stickers/${code}`).get();
  if (!snap.exists) throw new HttpsError("not-found", "This code does not exist. Create it in a batch first.");
  const s = snap.data();
  return { code, batch: s.batch || "", stage: stageOf(s), written: !!s.written, writtenAt: ms(s.writtenAt), locked: !!s.locked };
});

// Record that the chip of a code has been written (and locked).
exports.markWritten = onCall(async (req) => {
  const uid = needAdmin(req);
  const code = str(req.data.code, 20).toUpperCase();
  if (!CODE_RE.test(code)) throw new HttpsError("invalid-argument", "Invalid code.");
  const ref = db().doc(`stickers/${code}`);
  const snap = await ref.get();
  if (!snap.exists) throw new HttpsError("not-found", "Unknown code.");
  const locked = req.data.locked === true;
  const b = db().batch();
  b.update(ref, { written: true, locked, writtenAt: FV().serverTimestamp() });
  logEntry(b, uid, { type: "written", codes: [code], batch: snap.data().batch || "", locked });
  await b.commit();
  return { code, stage: stageOf({ ...snap.data(), written: true }) };
});

// Batch overview: how many tags at each stage, and which codes still need a chip.
exports.stockOverview = onCall(async (req) => {
  needAdmin(req);
  const batch = str(req.data.batch, 40);
  if (!batch) throw new HttpsError("invalid-argument", "Batch name required.");
  const snap = await db().collection("stickers").where("batch", "==", batch).get();
  const counts = { not_written: 0, in_stock: 0, distributed: 0, activated: 0, blocked: 0 };
  const notWritten = [];
  snap.docs.forEach((d) => {
    const st = stageOf(d.data());
    counts[st]++;
    if (st === "not_written") notWritten.push(d.id);
  });
  notWritten.sort();
  return { batch, total: snap.size, counts, notWritten };
});

// ---------------------------------------------------------------------------
// Representatives
// ---------------------------------------------------------------------------

exports.saveRep = onCall(async (req) => {
  needAdmin(req);
  const d = req.data || {};
  const rep = {
    name: str(d.name, 80),
    country: COUNTRIES.includes(d.country) ? d.country : "OTHER",
    contact: str(d.contact, 120),
    defaultMode: MODES.includes(d.defaultMode) ? d.defaultMode : "consignment",
    unitPrice: money(d.unitPrice),
    currency: CURRENCIES.includes(d.currency) ? d.currency : "PHP",
    updatedAt: FV().serverTimestamp(),
  };
  if (!rep.name) throw new HttpsError("invalid-argument", "Name required.");

  if (d.id) {
    const ref = db().doc(`reps/${str(d.id, 40)}`);
    const old = await ref.get();
    if (!old.exists) throw new HttpsError("not-found", "Unknown representative.");
    if (old.data().currency !== rep.currency) {
      const lots = await db().collection("lots").where("repId", "==", ref.id).limit(1).get();
      if (!lots.empty) throw new HttpsError("failed-precondition", "The currency cannot change once lots exist.");
    }
    await ref.update(rep);
    return { id: ref.id };
  }
  const ref = await db().collection("reps").add({ ...rep, createdAt: FV().serverTimestamp() });
  return { id: ref.id };
});

// Dashboard: every representative with lots, tags, payments and balance.
exports.listReps = onCall(async (req) => {
  needAdmin(req);
  const [repsSnap, lotsSnap, paySnap, tagSnap] = await Promise.all([
    db().collection("reps").get(),
    db().collection("lots").get(),
    db().collection("payments").get(),
    db().collection("stickers").where("repId", "!=", null).get(),
  ]);

  const tagsByLot = {};
  tagSnap.docs.forEach((d) => {
    const s = d.data();
    if (!s.lotId) return;
    (tagsByLot[s.lotId] = tagsByLot[s.lotId] || []).push({ code: d.id, stage: stageOf(s) });
  });

  const reps = {};
  repsSnap.docs.forEach((d) => {
    const r = d.data();
    reps[d.id] = {
      id: d.id, name: r.name, country: r.country, contact: r.contact || "",
      defaultMode: r.defaultMode, unitPrice: r.unitPrice, currency: r.currency,
      lots: [], payments: [],
      totals: { tags: 0, inHand: 0, activated: 0, blocked: 0, due: 0, paid: 0, balance: 0 },
    };
  });

  lotsSnap.docs.forEach((d) => {
    const l = d.data();
    const rep = reps[l.repId];
    if (!rep) return;
    const tags = (tagsByLot[d.id] || []).sort((a, b) => a.code.localeCompare(b.code));
    const activated = tags.filter((t) => t.stage === "activated").length;
    const blocked = tags.filter((t) => t.stage === "blocked").length;
    const inHand = tags.filter((t) => t.stage === "distributed").length;
    const billable = l.mode === "outright" ? tags.length : activated;
    const due = Math.round(billable * l.unitPrice * 100) / 100;
    rep.lots.push({
      id: d.id, number: lotLabel(d.id, l), mode: l.mode, unitPrice: l.unitPrice, currency: l.currency, note: l.note || "",
      createdAt: ms(l.createdAt), initialCount: l.initialCount || 0,
      tags, count: tags.length, activated, blocked, inHand, due,
    });
    const t = rep.totals;
    t.tags += tags.length; t.activated += activated; t.blocked += blocked; t.inHand += inHand; t.due += due;
  });

  paySnap.docs.forEach((d) => {
    const p = d.data();
    const rep = reps[p.repId];
    if (!rep) return;
    rep.payments.push({ id: d.id, amount: p.amount, currency: p.currency, date: p.date, note: p.note || "" });
    rep.totals.paid += p.amount;
  });

  const out = Object.values(reps);
  out.forEach((r) => {
    r.lots.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    r.payments.sort((a, b) => String(b.date).localeCompare(String(a.date)));
    r.totals.due = Math.round(r.totals.due * 100) / 100;
    r.totals.paid = Math.round(r.totals.paid * 100) / 100;
    r.totals.balance = Math.round((r.totals.due - r.totals.paid) * 100) / 100;
  });
  out.sort((a, b) => a.name.localeCompare(b.name));
  return { reps: out };
});

// ---------------------------------------------------------------------------
// Lots
// ---------------------------------------------------------------------------

// Give tags to a representative. Only written tags that are in stock are accepted.
exports.distributeLot = onCall(async (req) => {
  const uid = needAdmin(req);
  const d = req.data || {};
  const codes = cleanCodes(d.codes);
  const repRef = db().doc(`reps/${str(d.repId, 40)}`);
  const lotRef = db().collection("lots").doc();

  return db().runTransaction(async (t) => {
    // All reads first (Firestore rule for transactions).
    const repSnap = await t.get(repRef);
    if (!repSnap.exists) throw new HttpsError("not-found", "Unknown representative.");
    const refs = codes.map((c) => db().doc(`stickers/${c}`));
    const snaps = await t.getAll(...refs);
    const counter = await nextLotNumber(t);

    const rep = repSnap.data();
    const mode = MODES.includes(d.mode) ? d.mode : rep.defaultMode;
    const unitPrice = d.unitPrice == null || d.unitPrice === "" ? rep.unitPrice : money(d.unitPrice);
    const accepted = [];
    const refused = [];
    snaps.forEach((s, i) => {
      const code = codes[i];
      if (!CODE_RE.test(code) || !s.exists) return refused.push({ code, reason: "unknown code" });
      const st = stageOf(s.data());
      if (st === "in_stock") return accepted.push(refs[i]);
      const reason = {
        not_written: "chip not written yet",
        distributed: "already given to a representative",
        activated: "already activated",
        blocked: "blocked",
      }[st];
      refused.push({ code, reason });
    });
    if (!accepted.length) return { lotId: null, number: null, accepted: [], refused };

    const acceptedCodes = accepted.map((r) => r.id);
    const note = str(d.note, 200);
    t.set(counter.ref, { n: counter.n }, { merge: true });
    t.set(lotRef, {
      number: counter.number, repId: repRef.id, repName: rep.name, country: rep.country,
      mode, unitPrice, currency: rep.currency, note,
      codes: acceptedCodes, initialCount: accepted.length, createdAt: FV().serverTimestamp(),
    });
    accepted.forEach((ref) =>
      t.update(ref, { repId: repRef.id, lotId: lotRef.id, distributedAt: FV().serverTimestamp() })
    );
    logEntry(t, uid, {
      type: "distributed", codes: acceptedCodes, lotId: lotRef.id, lotNumber: counter.number,
      repId: repRef.id, repName: rep.name, mode, unitPrice, currency: rep.currency, note,
    });
    return { lotId: lotRef.id, number: counter.number, accepted: acceptedCodes, refused };
  });
});

// Unsold tags brought back by a representative go back to stock.
exports.returnTags = onCall(async (req) => {
  const uid = needAdmin(req);
  const codes = cleanCodes(req.data.codes);
  return db().runTransaction(async (t) => {
    const refs = codes.map((c) => db().doc(`stickers/${c}`));
    const snaps = await t.getAll(...refs);
    const byLot = {};
    const refused = [];
    snaps.forEach((s, i) => {
      const code = codes[i];
      if (!s.exists) return refused.push({ code, reason: "unknown code" });
      const st = stageOf(s.data());
      if (st !== "distributed") {
        return refused.push({ code, reason: st === "activated" ? "already activated" : st === "blocked" ? "blocked" : "not with a representative" });
      }
      const lotId = s.data().lotId;
      (byLot[lotId] = byLot[lotId] || { repId: s.data().repId, refs: [] }).refs.push(refs[i]);
    });
    const lotIds = Object.keys(byLot);
    const lotSnaps = lotIds.length ? await t.getAll(...lotIds.map((id) => db().doc(`lots/${id}`))) : [];

    const returned = [];
    lotSnaps.forEach((ls, i) => {
      const g = byLot[lotIds[i]];
      const l = ls.exists ? ls.data() : {};
      g.refs.forEach((ref) => {
        t.update(ref, { repId: FV().delete(), lotId: FV().delete(), distributedAt: FV().delete() });
        returned.push(ref.id);
      });
      logEntry(t, uid, {
        type: "returned", codes: g.refs.map((r) => r.id), lotId: lotIds[i], lotNumber: lotLabel(lotIds[i], l),
        repId: g.repId || "", repName: l.repName || "",
      });
    });
    return { returned, refused };
  });
});

// Lost or stolen lot: block every tag of the lot that has not been activated.
// blocked = false unblocks them (only tags blocked here, never a customer's tag).
exports.blockLot = onCall(async (req) => {
  const uid = needAdmin(req);
  const lotId = str(req.data.lotId, 40);
  const block = req.data.blocked !== false;
  if (!lotId) throw new HttpsError("invalid-argument", "Lot required.");
  const [lotSnap, snap] = await Promise.all([
    db().doc(`lots/${lotId}`).get(),
    db().collection("stickers").where("lotId", "==", lotId).get(),
  ]);
  const b = db().batch();
  const changed = [];
  snap.docs.forEach((d) => {
    const s = d.data();
    if (s.ownerUid) return;
    if (block && s.status === "unclaimed") {
      b.update(d.ref, { status: "blocked", blockedByAdmin: true });
      changed.push(d.id);
    } else if (!block && s.status === "blocked" && s.blockedByAdmin) {
      b.update(d.ref, { status: "unclaimed", blockedByAdmin: FV().delete() });
      changed.push(d.id);
    }
  });
  if (changed.length) {
    const l = lotSnap.exists ? lotSnap.data() : {};
    logEntry(b, uid, {
      type: block ? "blocked" : "unblocked", codes: changed, lotId, lotNumber: lotLabel(lotId, l),
      repId: l.repId || "", repName: l.repName || "",
    });
    await b.commit();
  }
  return { changed: changed.length };
});

// ---------------------------------------------------------------------------
// Journal
// ---------------------------------------------------------------------------

// Everything known about one tag: where it is now, and its history.
exports.searchTag = onCall(async (req) => {
  needAdmin(req);
  const code = str(req.data.code, 20).toUpperCase();
  if (!CODE_RE.test(code)) throw new HttpsError("invalid-argument", "Invalid code.");
  const [snap, logSnap, lotSnap] = await Promise.all([
    db().doc(`stickers/${code}`).get(),
    db().collection("journal").where("codes", "array-contains", code).get(),
    db().collection("lots").where("codes", "array-contains", code).get(),
  ]);
  if (!snap.exists) throw new HttpsError("not-found", "This code does not exist.");
  const s = snap.data();

  const events = logSnap.docs.map((d) => {
    const e = d.data();
    return { type: e.type, at: ms(e.at), lotId: e.lotId || null, lotNumber: e.lotNumber || null, repName: e.repName || "", note: e.note || "", count: e.count || 0 };
  });
  // Activation is done by the customer (claimSticker), so it is read from the tag itself.
  if (s.claimedAt) events.push({ type: "activated", at: ms(s.claimedAt) });
  events.sort((a, b) => (a.at || 0) - (b.at || 0));

  let current = null;
  if (s.lotId) {
    const l = await db().doc(`lots/${s.lotId}`).get();
    const ld = l.exists ? l.data() : {};
    current = { lotId: s.lotId, lotNumber: lotLabel(s.lotId, ld), repId: s.repId || ld.repId || "", repName: ld.repName || "" };
    if (!current.repName && current.repId) {
      const r = await db().doc(`reps/${current.repId}`).get();
      current.repName = r.exists ? r.data().name : "";
    }
  }

  return {
    code, batch: s.batch || "", stage: stageOf(s), status: s.status,
    writtenAt: ms(s.writtenAt), locked: !!s.locked, claimedAt: ms(s.claimedAt), validUntil: ms(s.validUntil),
    current,
    lots: lotSnap.docs.map((d) => ({ id: d.id, number: lotLabel(d.id, d.data()), repName: d.data().repName || "", createdAt: ms(d.data().createdAt) }))
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0)),
    events,
  };
});

// Every lot ever created, newest first, with where each of its tags is now.
exports.lotJournal = onCall(async (req) => {
  needAdmin(req);
  const [lotsSnap, repsSnap, tagSnap] = await Promise.all([
    db().collection("lots").get(),
    db().collection("reps").get(),
    db().collection("stickers").where("repId", "!=", null).get(),
  ]);
  const repName = {};
  repsSnap.docs.forEach((d) => (repName[d.id] = d.data().name));
  const now = {};      // code -> current stage, for tags still with a representative
  const inLot = {};    // lotId -> codes currently in it
  tagSnap.docs.forEach((d) => {
    const s = d.data();
    now[d.id] = { stage: stageOf(s), lotId: s.lotId };
    if (s.lotId) (inLot[s.lotId] = inLot[s.lotId] || []).push(d.id);
  });

  // Tags that left their lot (returned, or given again in another lot) need their own state.
  const missing = new Set();
  lotsSnap.docs.forEach((d) => (d.data().codes || []).forEach((c) => { if (!now[c]) missing.add(c); }));
  const missingList = [...missing];
  for (let i = 0; i < missingList.length; i += 300) {
    const part = missingList.slice(i, i + 300);
    const snaps = await db().getAll(...part.map((c) => db().doc(`stickers/${c}`)));
    snaps.forEach((s) => { if (s.exists) now[s.id] = { stage: stageOf(s.data()), lotId: s.data().lotId || null }; });
  }

  const lots = lotsSnap.docs.map((d) => {
    const l = d.data();
    // Lots made before the journal existed have no code list: use the tags still in them.
    const codes = l.codes && l.codes.length ? l.codes : (inLot[d.id] || []);
    // A tag keeps its lotId when a customer activates it, so "here" covers sold tags too.
    // A tag that is no longer in this lot was returned to stock, or returned then given in another lot.
    const tags = codes.map((c) => {
      const n = now[c] || { stage: "unknown", lotId: null };
      const here = n.lotId === d.id;
      return { code: c, stage: here ? n.stage : n.lotId ? "moved" : "returned", here };
    }).sort((a, b) => a.code.localeCompare(b.code));
    const count = (k) => tags.filter((t) => t.stage === k).length;
    return {
      id: d.id, number: lotLabel(d.id, l), createdAt: ms(l.createdAt),
      repId: l.repId, repName: l.repName || repName[l.repId] || "", country: l.country || "",
      mode: l.mode, unitPrice: l.unitPrice, currency: l.currency, note: l.note || "",
      initialCount: l.initialCount || codes.length,
      inHand: count("distributed"), activated: count("activated"), blocked: count("blocked"),
      returned: count("returned") + count("moved"),
      tags,
    };
  });
  lots.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return { lots };
});

// ---------------------------------------------------------------------------
// Payments
// ---------------------------------------------------------------------------

exports.recordPayment = onCall(async (req) => {
  needAdmin(req);
  const d = req.data || {};
  const repSnap = await db().doc(`reps/${str(d.repId, 40)}`).get();
  if (!repSnap.exists) throw new HttpsError("not-found", "Unknown representative.");
  const amount = money(d.amount);
  if (amount <= 0) throw new HttpsError("invalid-argument", "The amount must be above zero.");
  const date = /^\d{4}-\d{2}-\d{2}$/.test(d.date || "") ? d.date : new Date().toISOString().slice(0, 10);
  const ref = await db().collection("payments").add({
    repId: repSnap.id, amount, currency: repSnap.data().currency, date,
    note: str(d.note, 200), createdAt: FV().serverTimestamp(),
  });
  return { id: ref.id };
});

exports.deletePayment = onCall(async (req) => {
  needAdmin(req);
  const id = str(req.data.id, 40);
  if (!id) throw new HttpsError("invalid-argument", "Payment required.");
  await db().doc(`payments/${id}`).delete();
  return { ok: true };
});
