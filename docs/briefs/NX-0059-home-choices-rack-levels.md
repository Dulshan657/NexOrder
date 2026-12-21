# NX-0059 — "Give it a home" offers rack levels, and a same-brand shared home

```json brief
{
  "id": "NX-0059-home-choices-rack-levels",
  "base": "58795c02c99cf5b547d1d2fa66235139de787d74",
  "approved": "2026-12-21 owner: \"approved\"",
  "acceptance": [
    { "id": "A1", "check": "The latest migration that defines wie_home_bin_candidate_facts reads every storage location of the warehouse, kind BIN or SHELF (a rack level), and never a RACK, ZONE, AISLE, BAY, STAGING or WAREHOUSE row." },
    { "id": "A2", "check": "homeChoiceRefusal allows a location that is another product's home when every product homed there has the same non-blank brand as this product (the NX-0049 sharing rule); it still refuses, naming the other SKU, when any of them has a different or blank brand." },
    { "id": "A3", "check": "On a database with the migration applied, wie_home_bin_candidate_facts(warehouse, product) returns a row for an active pick-level SHELF under a RACK, judged by the same facts as a BIN, and returns the brands of the other products homed there; called with that shelf's id as p_bin_id it returns that one row.", "manual": "npm run test:integration -- homeChoicesRackLevels on dev (made-up warehouse, rack and products, rolled back)" },
    { "id": "A4", "check": "Existing candidate-facts behaviour is unchanged: the putawayStraightToWalk 'live RPCs' tests pass on dev.", "manual": "npm run test:integration -- putawayStraightToWalk -t \"live RPCs\" on dev" },
    { "id": "A6", "check": "wie_complete_putaway_many_tx with p_make_home saves the home before the home rule and the location rule run, in the same transaction, so a product can be put away into, and homed at, a location that is home to products of its own non-blank brand that already hold stock there. With p_make_home onto a location that is home to a product of another or a blank brand it is refused with '{BIN} is the home location of {SKU}; choose another location.' and nothing is written. A refused move leaves no home behind. Without p_make_home nothing changes.", "manual": "npm run test:integration -- homeChoicesRackLevels on dev (rolled back)" },
    { "id": "A5", "check": "End to end on dev with made-up data: a product with no home is received and put on the Walk; Give it a home lists an empty pick-level rack location and a rack location already home to a same-brand product; choosing either and completing the stop makes it the product's home; the next receipt of the product is suggested that location.", "manual": "deploy:dev, then a browser walk on dev as Admin, screenshots kept" }
  ],
  "failFirst": [
    { "file": "__tests__/homeChoicesRackLevels.migration.test.ts", "test": "wie_home_bin_candidate_facts latest definition > reads rack levels (kind SHELF) as well as bins", "proves": ["A1"] },
    { "file": "__tests__/homeChoiceRefusal.sameBrand.test.ts", "test": "homeChoiceRefusal > allows another product's home when all products homed there share this product's brand", "proves": ["A2"] }
  ],
  "allow": []
}
```

## Goal

On the Walk, a Manager or Admin can give a product with no home a home ("Give it a home", NX-0033). On a warehouse
built with racks, this fails in two ways:

1. **The list holds only floor bins.** Every rack level is missing, even an empty pick level that putaway has just
   suggested for the same line. Typing the rack level's code is refused with "… can't be this product's home".
   complete-putaway's `make_home` runs the same check, so the refusal holds there too.
2. **A location that is already another product's home is always refused,** even when both products are the same
   brand. NX-0049 lets products of one brand share a home at putaway, so a warehouse that homes a whole brand on
   one rack level can't add the brand's next product to it from the Walk.

Seen on a tenant: a product with no home was suggested an empty pick level on a rack, and Give it a home offered
only the floor pallets.

**Causes:**
- `wie_home_bin_candidate_facts` (00143, redefined in 00144) joins `public.locations b ON b.kind = 'BIN'`. Rack
  levels are created as kind **SHELF** by the rack-level conversion (00072, 00081, 00085). Putaway's own candidates
  (`wie_putaway_candidates`, 00142) use `l.kind <> 'RACK'`, so the two disagree. Home health (`wie_home_bin_facts`)
  starts from the home rows, so it already judges shelf homes correctly.
- `homeChoiceRefusal` (`_shared/wie/homeBinHealth.ts`) refuses whenever `otherHomeSkus` is non-empty, without the
  same-brand test that `locationMix.ts` (`sameBrand`) applies at putaway.

## Approach

- **New migration `00153_home_candidates_rack_levels.sql`:** `CREATE OR REPLACE`
  `wie_home_bin_candidate_facts(INT,INT,INT,BIGINT[])` with the 00144 body except for two changes:
  - the location join becomes `b.kind IN ('BIN','SHELF')`;
  - one added output column, `other_home_brands TEXT[]`, holding the brands of the other products homed at the
    bin, in the same order as `other_home_skus`.

  It also redefines `wie_complete_putaway_many_tx` (00142 body). The one change is to `p_make_home`. Before the home-rule pass, it refuses a location that is the primary home of another product whose brand differs from this product's or is blank. Otherwise it inserts the home first, so the existing rules see the location as this product's own home. A failed move rolls the home back. The column change needs `DROP` then `CREATE`. The migration has one overload, restates the service_role-only
  grants, and ends with the verify and rollback footer that 00144 has.
- **`_shared/wie/homeBinHealth.ts`:**
  - `HomeBinCandidateFacts` gains `brand` and `otherHomeBrands`;
  - `homeBinCandidateFactsFromRow` maps them;
  - `homeChoiceRefusal` uses `sameBrand` from `locationMix.ts`, so a bin whose other homes all share this product's
    brand is not refused for that reason; every other problem still applies.
- **Tests:**
  - `__tests__/homeChoicesRackLevels.migration.test.ts` (fail-first, A1): reads the highest-numbered migration that
    creates the function and checks its location join, in the style of `__tests__/inventoryMigration.test.ts`;
  - `__tests__/homeChoiceRefusal.sameBrand.test.ts` (fail-first, A2): pure function cases, covering same brand,
    a different brand, a blank brand, and mixed brands;
  - `__tests__/homeChoicesRackLevels.integration.test.ts` (A3, A6), on dev and rolled back.
- **Two earlier checks would still refuse a same-brand home** (found in review). Both ask `wie_home_block`
  before the home is saved, so they read the location as another product's home:
  - `complete-putaway` asks it before deciding. When a home is being made for a product with none, it no
    longer asks then (`homeBlockAskedEarly` in `_shared/putawayHomeBlock.ts`), because
    `loadHomeChoiceRefusal` and the transaction judge that request. It asks afterwards if no home ends up
    being made.
  - the Walk card's location check at the scan (`PutawayStopCard`) is skipped for the home the manager just
    chose. The card already refuses any other location while a home is chosen.
- **`loadCandidates` reads the candidates in pages of 1000.** With rack levels included, a large racked site
  can exceed the hosted API's row cap, and the locations whose codes sort last would silently drop out.

## Out of scope

- Brand-to-rack slotting rules, setting brands on products, and moving existing homes. These are tenant data,
  done in the app after release.
- Releasing to a tenant. That is a separate step on the owner's word, recorded outside this brief.
- Hiding reserve and bulk levels from the list. The judge already refuses a level that isn't a pick zone.

## FINAL

| Acceptance | Status | Evidence | Note |
|---|---|---|---|
| A1 | claimed | `wie_home_bin_candidate_facts latest definition > reads rack levels (kind SHELF) as well as bins` proven (fails on base, passes on tip) | |
| A2 | claimed | `homeChoiceRefusal > allows another product's home when all products homed there share this product's brand` proven; other brand, mixed brands, blank brand and missing brands refused (fails closed) | |
| A3 | claimed | `npm run test:integration -- homeChoicesRackLevels` on dev with 00153 applied: 7/7. A pick-level SHELF under a RACK is returned with the other homes' brands, the RACK is not, and `p_bin_id` narrows the result to one row. Without the migration, the three tests of new behaviour fail | |
| A4 | claimed | On dev, 00153 applied: `putawayStraightToWalk` live RPCs and at once 26/26, live HTTP 16/16; `homeBinEnforced` 44/44; `locationMix` 13/13 | The candidate-facts column test was updated to name the two new columns and check their values |
| A5 | not-claimed | Not walked in a browser | The dev web app redeploys only from main. The owner chose to walk on Amadiya after release, with real products, as part of the client-demo scenario re-shoots |
| A6 | claimed | homeChoicesRackLevels integration: `make_home` onto a same-brand home places the stock and sets the home; onto another or a blank brand's home it is refused with the home rule's words and writes nothing; without `make_home` nothing changes | |

Review fixes, made after the independent review of the whole branch and recorded in brief revision 2:
- **C1:** two earlier checks still refused a same-brand home before it was saved: `complete-putaway`'s early `wie_home_block`, and the Walk card's scan check. Pinned by `homeBlockAskedEarly > …` and `putaway walk card — a product with no home > scanning the chosen home skips the location check …`.
- **I1:** candidates are read in pages of 1000. Pinned by `loadHomeBinChoices > reads every page of candidates …`.
- **M1:** the rollback note in 00153 was corrected.

Deployed to dev: migration 00153 (`npm run migrate:dev`), and the functions complete-putaway, decide-putaway, explain-product-location, home-bin-choices, home-bin-health and receive-stock. The web app was not redeployed.

### Not claimed

- **A browser walk (A5).** It moves to the Amadiya walk after release.
- **The Walk card's scan check for a chosen home is skipped, not rewritten.** A location the chooser offered that also holds stray stock of another brand (stock without a home there) is refused at Confirm ("… already holds …"), not at the scan. This gap already existed for floor bins.
- **Two products with no home, of different brands, can still race** to make the same empty location their home. Different product ids do not conflict, and the old order had the same race.
- **Brand-to-rack slotting rules, product brands and moving homes are tenant data.** They are set in the app after release, not by this change.
