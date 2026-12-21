const admin = require("firebase-admin");

const email = process.argv[2];
if (!email) {
  console.error("Usage: node tools/make-admin.js email@exemple.com");
  process.exit(1);
}

admin.initializeApp({ credential: admin.credential.applicationDefault(), projectId: "sos-tag-ph" });

(async () => {
  const user = await admin.auth().getUserByEmail(email);
  await admin.auth().setCustomUserClaims(user.uid, { admin: true });
  console.log(`Droit admin accordé à ${email}. Déconnecte-toi puis reconnecte-toi sur admin.html.`);
  process.exit(0);
})().catch((e) => {
  console.error("Erreur :", e.message);
  process.exit(1);
});