# SOS Tag (Cloudflare Pages + Firebase)

Emergency tag: a sticker (QR + NFC, same link) opens the owner's emergency profile.

## Critical rules

1. **Link format: `https://YOURDOMAIN/s?code=CODE`**, for the QR and for the NFC chip. This is what `admin.html` and `stock.html` generate. Do not use `/s/CODE`: this repository has no redirect for it.
2. **Scan every printed QR and every written chip before locking it.** A locked chip cannot be corrected.
3. **Always deploy with `--project sos-tag-ph` and `--only`.** Never run `firebase deploy` alone: it also publishes `firestore.rules`, and in the wrong project it would replace that project's rules.
4. **The activation code is private**: printed on the card in the kit, never on the sticker.
5. **GitHub is the reference.** Before deploying from a computer, check that its folder is up to date: an older copy would put old functions back online.
6. **No secret in the repository**: `SEMAPHORE_API_KEY` lives in Firebase secrets, and `functions/.env*` is ignored by Git.

## How it works

1. **Scan**: the link opens `s.html`, which calls the `scan` function and shows the owner's public fields.
2. **Unclaimed tag**: the page offers activation in `app.html?code=CODE`. The owner enters the tag code and the activation code. After 5 wrong codes, the tag is locked for one hour. Tags printed before activation codes existed activate without one.
3. **Location**: the person who scans can send their position. `reportLocation` texts it to the emergency contacts and the owner (Semaphore), at most once every 2 minutes per tag.
4. **Validity**: 1 or 2 years from activation, depending on the kit. After the end date, name and contacts only for 30 days, then expired. An admin can add 1 or 2 years in `admin.html`.

## Setup

1. Create a Firebase project (the Blaze plan is required for Cloud Functions). Enable Authentication > Email/Password.
2. Set the SMS key: `firebase functions:secrets:set SEMAPHORE_API_KEY --project sos-tag-ph`. Optional: `SMS_SENDER` (default `SEMAPHORE`).
3. First deployment only: `firebase deploy --only functions,firestore:rules --project sos-tag-ph`
4. Put the URLs of `scan` and `reportLocation` in `public/s.html` (`API` and `REPORT`), and the Firebase web config in `public/app.html`, `public/admin.html` and `public/stock.html`.
5. Deploy `public/` to Cloudflare Pages.
6. Make yourself admin: create the account in the app, then in `functions/` run `node tools/make-admin.js your@email` (needs Google application default credentials). Sign out and back in.

## Deploying a change

Deploy only the functions you changed, so the others are not touched:

`firebase deploy --only functions:NAME1,functions:NAME2 --project sos-tag-ph`

| File | Functions |
|---|---|
| `functions/index.js` | `scan`, `reportLocation`, `claimSticker`, `setStickerStatus`, `deleteAccount`, `generateBatch`, `listBatch`, `addActivationCodes`, `extendTag`, `setBatchTerm` |
| `functions/stock.js` | `tagInfo`, `markWritten`, `stockOverview`, `saveRep`, `listReps`, `distributeLot`, `returnTags`, `blockLot`, `searchTag`, `lotJournal`, `recordPayment`, `deletePayment` |

After changing a page, change `CACHE` in `public/sw.js` so installed phones get the new version.

## Making tags (`admin.html`)

1. Create a batch (500 tags at most) and choose the kit duration.
2. Print the QR stickers, with the code in plain text.
3. Print the activation cards and put one in each kit.
4. Write the chips (next section).

## Stock and representatives (`stock.html`)

- **Write chips** on an Android phone in Chrome: scan the printed QR, write the same link, re-read to check, lock. The tag is then "in stock".
- **Tag journey**: not written -> in stock -> with representative -> activated (or blocked if a lot is lost).
- **Representatives**: consignment (owes the unit price for each ACTIVATED tag) or outright (owes the whole lot). Balance = owed - payments recorded.
- **Journal**: every lot has a number (LOT-2026-001) and keeps its list of tags. Each action (written, given, returned, blocked) is logged in the `journal` collection. Search any tag to see its full history; export all lots as CSV.

## Not built yet

Rate limiting (add a Cloudflare rule on the scan path), family profiles, Filipino translation, online payments.
