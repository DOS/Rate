# Catalog completeness gaps by category (2026-12-03)

Read-only report for DOS/Rate#2428. Source: SELECT-only reads of Production (`rate.items`, `rate.master_products`, `rate.categories`, `rate.expert_citations`) on 2026-12-03. No Production writes. Counts are published Items (one row per Item, variants rolled up): 1432 Items in 34 categories.

## How each gap is counted

| Gap                          | Definition                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No image                     | `items.thumbnail` empty **and** `items.images` empty **and** no published variant (`master_products`) with a thumbnail or images.                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| No colors                    | No published variant of the Item has a non-empty `colors` array. Only meaningful for hardware; places, organizations and services never carry colors.                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 0 offers                     | `items.merchant_count = 0` and `items.listing_count = 0`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 0 reviews                    | `items.total_reviews = 0`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| No citation                  | No `expert_citations` row with `status = 'published'` for the Item.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| No spec fields               | **Master level.** No published variant (`master_products`) of the Item has a `specifications` group other than `availability`, `category_slug` and `regulatory` (a group such as display, hardware, battery or `custom_fields` counts as content). Seeds and the importer write specs to the master, and the product page reads the master, so this is where the gap is real. The first version of this report read `items.specifications` instead (see the next row).                                                                                                                            |
| Item row empty (info only)   | `items.specifications` has no group other than the three above. The Item row copies the master's specs once, when the Item is created (the M2 backfill); later master fills do not propagate to it. It is **not** a completeness gap and no seed or backfill writes it.                                                                                                                                                                                                                                                                                                                           |
| Structured specs (info only) | The master has a group other than `availability`, `category_slug`, `regulatory` and `custom_fields`. Separates a thin `custom_fields`-only master from one with real display, hardware or battery groups.                                                                                                                                                                                                                                                                                                                                                                                         |
| Missing required key specs   | The category's key-spec list from `getCategorySpecTemplate` (`@repo/shared-data/rules`): smartphones, tablets, laptops `screen, chip, camera, battery, storage, ram`; smartwatches `screen, chip, battery, storage, ram`; earbuds `chip, battery`; tvs `screen, chip`; monitors `screen`. A key counts as present when the Item or any published variant has a non-empty `key_specs` value for it. Categories without a key-spec list (appliances, places, ...) show 0 here and are covered by "No spec fields". `key_specs` also holds `price_spread_audit`, which is not a spec and is ignored. |
| Traffic proxy                | `merchant_count + listing_count + total_reviews` of the Item. The top lists rank Items that miss an image, spec fields or a required key spec.                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

## Findings

Corrected 2026-12-03 after the Rate Services backfill dry run (run 47062614194, DOS/Rate-Services#1386): 44 of the 48 already-seeded device keys had zero field changes. The first version of this report read `items.specifications` and treated the empty Item row as a spec gap; the seeds write the master, and the master already holds those specs.

1. **The 48 already-seeded device keys have no spec gap, only an image gap.** All 20 smartphone, 9 tablet, 6 laptop, 5 smartwatch and 8 earbud Items in the top lists hold full seeded spec groups on the master (display, hardware, battery, camera, connectivity, design, ...). What they lack is an image: the sourced seeds carry `images: []` (Rate holds no licensed picture), so no seed or backfill can fill it. Their images need another source.
2. **Phones and tablets: 20 of 29 and 9 of 10 Items have no image; none has a spec gap.** Colors, offers and review counts are filled. The remaining key-spec gaps are `ram` (3 of 29 phones, 3 of 10 tablets), left out of the seeds on purpose because the manufacturer page lists several RAM options per key; filling it needs a seed edit, not a backfill.
3. **Appliances still have a real master-level spec gap:** no spec fields on 15 of 24 refrigerators, 13 of 25 air conditioners, 15 of 27 washing machines and 19 of 20 air purifiers (the first version said 21, 20, 21 and 20). Of those, a refrigerator seed exists for 2, an air-conditioner seed for 3, a washing-machine seed for 3 and an air-purifier seed for 3, so applying them fills 11 Items; the rest need new seeds. A master with only `custom_fields` counts as having specs here; on a structured-group basis 21 refrigerators, 25 air conditioners, 27 washing machines and 19 air purifiers are thin.
4. **TVs: 6 of 29 have no spec fields at the master (first version: 14) and 25 of 29 lack `chip`**, `screen` on 8. Most TVs do not publish a SoC, so `chip` may be better dropped for TVs than backfilled one by one (see DOS/Rate#2436); the 8 missing `screen` values are real gaps and seed-fillable.
5. **Monitors and cameras have no spec gap at the master** (the first version listed 5 monitors and 1 camera); DOS/Rate#2436 still adds sourced values for 4 monitors, but fill-only, so most of what it writes already exists.
6. **Reviews and citations are the thinnest signals for products:** 0 reviews on 23 of 29 TVs, 24 of 29 monitors, 26 of 27 washing machines; no published expert citation on 21 of 29 phones, 9 of 10 tablets, 6 of 8 laptops, 5 of 8 smartwatches and 8 of 10 earbuds. Not seed-fillable.
7. **Places, organizations and services are structurally image-, offer- and color-free** (second table). Their real gaps are no images on most places, no spec fields on cafes, dental clinics, gyms, English centers, spas, hotels and restaurants, and 0 reviews everywhere. After the master-level recount bank-savings, credit-cards, internet-telecom and vps-hosting have no spec gap (their masters hold the specs). These need a different sourcing path than manufacturer pages.
8. Marketplace-only categories (cosmetics, supplements, mother-baby) have images and offers but no SKU model number, so a manufacturer-page seed does not fit; their master-level spec gap is 13 of 31, 9 of 36 and 12 of 29 Items.

## What a seed or backfill can and cannot fill

| Gap                                                           | Seed-fillable?     | Note                                                                                                                                                                               |
| ------------------------------------------------------------- | ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No image (48 device keys, places, ...)                        | No                 | Sourced seeds carry no images; needs a licensed image source. Production images live on the master (`master_products.images`/`thumbnail`) and the Item row; the audit counts both. |
| No spec fields, master level (appliances, 6 TVs, marketplace) | Yes                | Write a seed for the key, or apply an existing one with the fill-only backfill.                                                                                                    |
| Item row `specifications` empty                               | Not a gap          | Copied from the master once at Item creation; no seed writes it. Whether to re-sync it is a database decision (not verified which readers still use it).                           |
| Key spec `ram` on seeded phones and tablets                   | Seed edit          | Left out on purpose (several RAM options per key).                                                                                                                                 |
| Key spec `chip`, `ram`, `storage` on watches and earbuds      | Seed edit          | Only where the page prints one value.                                                                                                                                              |
| Key spec `chip` on TVs                                        | Only where printed | Samsung, LG and Sony pages print a processor; most budget brands do not.                                                                                                           |
| Offers, reviews, citations                                    | No                 | Come from listings, users and experts.                                                                                                                                             |

## Product categories

| Category         | Items | No image | No colors | 0 offers | 0 reviews | No citation | No spec fields (master) | Missing required key specs |
| ---------------- | ----: | -------: | --------: | -------: | --------: | ----------: | ----------------------: | -------------------------: |
| smartphones      |    29 |       20 |         0 |        0 |         0 |          21 |                       0 |                          3 |
| tablets          |    10 |        9 |         0 |        0 |         0 |           9 |                       0 |                          3 |
| laptops          |     8 |        6 |         0 |        0 |         0 |           6 |                       0 |                          0 |
| smartwatches     |     8 |        5 |         0 |        0 |         0 |           5 |                       0 |                          4 |
| earbuds          |    10 |        8 |         0 |        0 |         0 |           8 |                       0 |                          7 |
| tvs              |    29 |        0 |        26 |        4 |        23 |           7 |                       6 |                         25 |
| monitors         |    29 |        0 |        29 |        0 |        24 |           4 |                       0 |                          0 |
| refrigerators    |    24 |        0 |        21 |        0 |        16 |           4 |                      15 |                          0 |
| air-conditioners |    25 |        0 |        25 |        0 |        23 |           5 |                      13 |                          0 |
| washing-machines |    27 |        0 |        27 |        1 |        26 |           2 |                      15 |                          0 |
| air-purifiers    |    20 |        0 |        19 |        1 |        11 |           0 |                      19 |                          0 |
| cameras          |    19 |        0 |        19 |        0 |        14 |           0 |                       0 |                          0 |
| cosmetics        |    31 |        0 |        31 |        0 |         0 |           0 |                      13 |                          0 |
| supplements      |    36 |        0 |        36 |        0 |        26 |           8 |                       9 |                          0 |
| mother-baby      |    29 |        0 |        29 |        0 |        18 |           0 |                      12 |                          0 |

Per-key key-spec gaps (Items missing the key, of Items in the category):

| Category     | Missing keys                   |
| ------------ | ------------------------------ |
| smartphones  | ram 3/29                       |
| tablets      | ram 3/10                       |
| laptops      | none                           |
| smartwatches | chip 3/8, ram 4/8, storage 3/8 |
| earbuds      | chip 7/10, battery 1/10        |
| tvs          | chip 25/29, screen 8/29        |
| monitors     | none                           |

### Where the spec fields live (product categories)

| Category         | Items | Item row empty | Master has no spec fields | Master has no structured group |
| ---------------- | ----: | -------------: | ------------------------: | -----------------------------: |
| smartphones      |    29 |             19 |                         0 |                              0 |
| tablets          |    10 |              9 |                         0 |                              0 |
| laptops          |     8 |              6 |                         0 |                              0 |
| smartwatches     |     8 |              5 |                         0 |                              0 |
| earbuds          |    10 |              8 |                         0 |                              0 |
| tvs              |    29 |             14 |                         6 |                              8 |
| monitors         |    29 |              5 |                         0 |                              0 |
| refrigerators    |    24 |             21 |                        15 |                             21 |
| air-conditioners |    25 |             20 |                        13 |                             25 |
| washing-machines |    27 |             21 |                        15 |                             27 |
| air-purifiers    |    20 |             20 |                        19 |                             19 |
| cameras          |    19 |              1 |                         0 |                             19 |
| cosmetics        |    31 |             14 |                        13 |                             31 |
| supplements      |    36 |             20 |                         9 |                             36 |
| mother-baby      |    29 |             15 |                        12 |                             29 |

The Item row is empty where the master was seeded after the Item was created, so the 48 phone, tablet, laptop, watch and earbud keys that already hold full seeded specs on the master still show an empty Item row. Reading the Item row overstated the spec gap by 96 product Items (and 49 in the second table).

## Places, organizations and services

| Category                | Items | No image | No colors | 0 offers | 0 reviews | No citation | No spec fields (master) | Missing required key specs |
| ----------------------- | ----: | -------: | --------: | -------: | --------: | ----------: | ----------------------: | -------------------------: |
| bank-branches           |   285 |      285 |       285 |      285 |       285 |           0 |                       0 |                          0 |
| cafes                   |   102 |      102 |       102 |      102 |       102 |           1 |                     102 |                          0 |
| dental-clinics          |   100 |      100 |       100 |      100 |       100 |           8 |                     100 |                          0 |
| gyms-fitness            |   100 |      100 |       100 |      100 |       100 |          11 |                     100 |                          0 |
| english-centers         |    98 |       98 |        98 |       98 |        98 |          12 |                      98 |                          0 |
| spas-aesthetics         |    89 |       89 |        89 |       89 |        89 |           5 |                      89 |                          0 |
| credit-cards            |    81 |       81 |        81 |        0 |        81 |           0 |                       0 |                          0 |
| hotels                  |    61 |        0 |        61 |       61 |        61 |          10 |                      61 |                          0 |
| homestays               |    47 |       39 |        47 |       47 |        47 |           1 |                      11 |                          0 |
| restaurants             |    20 |        0 |        20 |       20 |        20 |           0 |                      20 |                          0 |
| real-estate-projects    |    24 |       24 |        24 |       24 |        24 |           0 |                       0 |                          0 |
| chains                  |    20 |       20 |        20 |       20 |        20 |           0 |                       0 |                          0 |
| banks                   |    18 |       18 |        18 |       18 |        18 |           0 |                       0 |                          0 |
| real-estate-developers  |    15 |       15 |        15 |       15 |        15 |           0 |                       0 |                          0 |
| real-estate-contractors |    12 |       12 |        12 |       12 |        12 |           0 |                       0 |                          0 |
| property-management     |    10 |       10 |        10 |       10 |        10 |           0 |                       0 |                          0 |
| bank-savings            |     7 |        7 |         7 |        0 |         7 |           0 |                       0 |                          0 |
| vps-hosting             |     6 |        6 |         6 |        0 |         6 |           1 |                       0 |                          0 |
| internet-telecom        |     3 |        3 |         3 |        0 |         3 |           0 |                       0 |                          0 |

## Top 20 per category by traffic proxy (product categories)

Items that miss an image, spec fields or a required key spec, ranked by traffic proxy. Fewer than 20 rows means that category has fewer Items with a gap. Gap codes: `img` no image, `spec` no spec fields, `key:x` missing required key spec x, `cite` no published expert citation. The `model_key` is the default variant's model key as used by the importer seeds. Cosmetics, supplements and mother-baby are left out of the lists (marketplace titles, no SKU keys); their counts are in the table above.

### smartphones (20 listed; 20 already in a sourced seed)

| #   | model_key                            | Traffic proxy | Gaps             | Sourced seed in repo |
| --- | ------------------------------------ | ------------: | ---------------- | -------------------- |
| 1   | `samsung:galaxy-a08:64gb`            |         29176 | img,cite         | yes                  |
| 2   | `oppo:find-x9s:256gb`                |         21935 | img,cite         | yes                  |
| 3   | `xiaomi:redmi-a7:64gb`               |         19725 | img,cite         | yes                  |
| 4   | `apple:iphone-17-pro-max:2048gb`     |         16764 | img,cite         | yes                  |
| 5   | `xiaomi:redmi-note-17-pro-max:512gb` |         14050 | img,cite         | yes                  |
| 6   | `oppo:a7-pro:256gb`                  |         12413 | img,key:ram,cite | yes                  |
| 7   | `apple:iphone-17:256gb`              |          5477 | img,cite         | yes                  |
| 8   | `apple:iphone-duo:256gb`             |          4632 | img,cite         | yes                  |
| 9   | `apple:iphone-17-pro:1024gb`         |          2547 | img,cite         | yes                  |
| 10  | `samsung:galaxy-s25-ultra:256gb`     |          1828 | img,cite         | yes                  |
| 11  | `samsung:galaxy-z-flip8:256gb`       |          1486 | img,cite         | yes                  |
| 12  | `apple:iphone-17e:256gb`             |           882 | img,cite         | yes                  |
| 13  | `honor:600s:128gb`                   |           741 | img,cite         | yes                  |
| 14  | `samsung:galaxy-a37:128gb`           |           649 | img,key:ram,cite | yes                  |
| 15  | `samsung:galaxy-s26-fe:128gb`        |           406 | img,cite         | yes                  |
| 16  | `samsung:galaxy-s26:256gb`           |           304 | img,cite         | yes                  |
| 17  | `honor:600:256gb`                    |           254 | img,key:ram,cite | yes                  |
| 18  | `samsung:galaxy-z-fold8-ultra:256gb` |           218 | img,cite         | yes                  |
| 19  | `oppo:find-x10:256gb`                |            37 | img,cite         | yes                  |
| 20  | `samsung:galaxy-a07s:64gb`           |            12 | img,cite         | yes                  |

### tablets (9 listed; 9 already in a sourced seed)

| #   | model_key                           | Traffic proxy | Gaps             | Sourced seed in repo |
| --- | ----------------------------------- | ------------: | ---------------- | -------------------- |
| 1   | `apple:ipad-a16:128gb`              |          7516 | img,key:ram,cite | yes                  |
| 2   | `samsung:galaxy-tab-a11:64gb`       |          7194 | img,cite         | yes                  |
| 3   | `apple:ipad-air-m4-11:1024gb`       |          1135 | img,cite         | yes                  |
| 4   | `samsung:galaxy-tab-s10-lite:128gb` |           288 | img,cite         | yes                  |
| 5   | `apple:ipad-mini-7:128gb`           |           169 | img,key:ram,cite | yes                  |
| 6   | `samsung:galaxy-tab-s12-plus:256gb` |           107 | img,cite         | yes                  |
| 7   | `apple:ipad-pro-m5-13:256gb`        |            73 | img,cite         | yes                  |
| 8   | `apple:ipad-mini-8:128gb`           |            35 | img,key:ram,cite | yes                  |
| 9   | `samsung:galaxy-tab-a11-plus:128gb` |            10 | img,cite         | yes                  |

### laptops (6 listed; 6 already in a sourced seed)

| #   | model_key                            | Traffic proxy | Gaps     | Sourced seed in repo |
| --- | ------------------------------------ | ------------: | -------- | -------------------- |
| 1   | `apple:macbook-air-m5-13:1024gb`     |           670 | img,cite | yes                  |
| 2   | `apple:macbook-neo:256gb`            |           603 | img,cite | yes                  |
| 3   | `apple:macbook-air-m5-15:1024gb`     |           156 | img,cite | yes                  |
| 4   | `apple:macbook-pro-m6-14:1024gb`     |           110 | img,cite | yes                  |
| 5   | `apple:macbook-pro-m5-max-16:2048gb` |            99 | img,cite | yes                  |
| 6   | `apple:macbook-pro-m5-max-14:2048gb` |            12 | img,cite | yes                  |

### smartwatches (5 listed; 5 already in a sourced seed)

| #   | model_key                         | Traffic proxy | Gaps                            | Sourced seed in repo |
| --- | --------------------------------- | ------------: | ------------------------------- | -------------------- |
| 1   | `samsung:galaxy-watch8:32gb`      |           710 | img,cite                        | yes                  |
| 2   | `huawei:watch-6-pro:standard`     |           181 | img,key:ram\|chip\|storage,cite | yes                  |
| 3   | `huawei:watch-fit-5-pro:standard` |           156 | img,key:ram\|chip\|storage,cite | yes                  |
| 4   | `huawei:watch-6:standard`         |            53 | img,key:ram\|chip\|storage,cite | yes                  |
| 5   | `apple:watch-series-12-42mm:64gb` |            28 | img,key:ram,cite                | yes                  |

### earbuds (8 listed; 8 already in a sourced seed)

| #   | model_key                             | Traffic proxy | Gaps                       | Sourced seed in repo |
| --- | ------------------------------------- | ------------: | -------------------------- | -------------------- |
| 1   | `samsung:galaxy-buds4-pro:standard`   |          3480 | img,key:chip,cite          | yes                  |
| 2   | `apple:airpods-5:standard`            |           475 | img,cite                   | yes                  |
| 3   | `samsung:galaxy-buds4:standard`       |           105 | img,key:chip,cite          | yes                  |
| 4   | `xiaomi:redmi-buds-8-active:standard` |           101 | img,key:chip,cite          | yes                  |
| 5   | `jbl:live-beam-4:standard`            |            99 | img,key:chip,cite          | yes                  |
| 6   | `xiaomi:redmi-buds-8-lite:standard`   |            33 | img,key:chip,cite          | yes                  |
| 7   | `oppo:enco-buds-2:standard`           |            31 | img,key:chip,cite          | yes                  |
| 8   | `xiaomi:redmi-buds-8-pro:standard`    |            25 | img,key:battery\|chip,cite | yes                  |

### tvs (20 listed; 0 already in a sourced seed)

| #   | model_key                       | Traffic proxy | Gaps                  | Sourced seed in repo |
| --- | ------------------------------- | ------------: | --------------------- | -------------------- |
| 1   | `sony:k-50s25vm2:unknown`       |           182 | key:chip              | no                   |
| 2   | `lg:75nu855bpsa:unknown`        |            16 | spec,key:screen\|chip | no                   |
| 3   | `samsung:ua65u8500h:unknown`    |             9 | key:chip              | no                   |
| 4   | `toshiba:32v35rp:unknown`       |             8 | key:chip              | no                   |
| 5   | `samsung:ua65m8xha:unknown`     |             3 | spec,key:screen\|chip | no                   |
| 6   | `coex:55ut7002xg:unknown`       |             2 | key:screen\|chip      | no                   |
| 7   | `coocaa:32z85:unknown`          |             2 | key:chip              | no                   |
| 8   | `coocaa:55v75:unknown`          |             2 | key:chip              | no                   |
| 9   | `lg:65qned70bsa:unknown`        |             2 | spec,key:screen\|chip | no                   |
| 10  | `lg:65qned80bsa:unknown`        |             2 | spec,key:screen\|chip | no                   |
| 11  | `samsung:55m77h:unknown`        |             2 | key:screen\|chip,cite | no                   |
| 12  | `samsung:qa43q5fa:unknown`      |             2 | key:chip,cite         | no                   |
| 13  | `samsung:qa43q5faakxxv:unknown` |             2 | key:chip              | no                   |
| 14  | `samsung:qa65qn70h:unknown`     |             2 | key:chip,cite         | no                   |
| 15  | `samsung:qa65s90h:unknown`      |             2 | key:chip,cite         | no                   |
| 16  | `samsung:qa77s90h:unknown`      |             2 | key:chip              | no                   |
| 17  | `samsung:ua55m1eh:unknown`      |             2 | key:chip,cite         | no                   |
| 18  | `sharp:2t-c32bd1x:unknown`      |             2 | key:chip,cite         | no                   |
| 19  | `sony:k-55s20vm2:unknown`       |             2 | key:chip              | no                   |
| 20  | `tcl:43s5k:unknown`             |             2 | key:chip              | no                   |

### monitors (0 listed; 0 already in a sourced seed)

No Item in this category has a seed-fillable or image gap after the master-level recount.

### refrigerators (15 listed; 2 already in a sourced seed)

| #   | model_key                             | Traffic proxy | Gaps | Sourced seed in repo |
| --- | ------------------------------------- | ------------: | ---- | -------------------- |
| 1   | `samsung:rt20har8dbu-sv:unknown`      |           485 | spec | yes                  |
| 2   | `funiki:ss8430sdg:unknown`            |           276 | spec | no                   |
| 3   | `samsung:rs57dg400em9sv:unknown`      |            21 | spec | no                   |
| 4   | `aqua:aqr-t160fabs:unknown`           |             6 | spec | no                   |
| 5   | `aqua:aqr-m570xafs:unknown`           |             6 | spec | no                   |
| 6   | `aqua:aqr-t225falb:unknown`           |             4 | spec | no                   |
| 7   | `toshiba:gr-rt236we-pmv68:unknown`    |             4 | spec | no                   |
| 8   | `aqua:aqr-t160faps:unknown`           |             2 | spec | no                   |
| 9   | `panasonic:nr-xz520cwkv:unknown`      |             2 | spec | no                   |
| 10  | `coex:rs-4007mib:unknown`             |             2 | spec | no                   |
| 11  | `samsung:rt31cb56248asv:unknown`      |             2 | spec | yes                  |
| 12  | `aqua:aqr-t160fagg:unknown`           |             2 | spec | no                   |
| 13  | `toshiba:gr-rs601we-pmv06-mg:unknown` |             2 | spec | no                   |
| 14  | `aqua:aqr-m535xawgb:unknown`          |             2 | spec | no                   |
| 15  | `aqua:aqr-d100faps:unknown`           |             2 | spec | no                   |

### air-conditioners (13 listed; 3 already in a sourced seed)

| #   | model_key                         | Traffic proxy | Gaps | Sourced seed in repo |
| --- | --------------------------------- | ------------: | ---- | -------------------- |
| 1   | `casper:qc-09iu36a:unknown`       |             6 | spec | yes                  |
| 2   | `casper:jc-09iu36:unknown`        |             4 | spec | yes                  |
| 3   | `lenson:lf-09cx1:unknown`         |             4 | spec | yes                  |
| 4   | `samsung:ar40h09d0atnsv:unknown`  |             2 | spec | no                   |
| 5   | `casper:sc-09fb36a:unknown`       |             2 | spec | no                   |
| 6   | `lg:idc09m2:unknown`              |             2 | spec | no                   |
| 7   | `livotec:dhv09j:unknown`          |             2 | spec | no                   |
| 8   | `toshiba:ras-h13z1kcvg-v:unknown` |             2 | spec | no                   |
| 9   | `sharp:ah-xp10dsw:unknown`        |             2 | spec | no                   |
| 10  | `panasonic:cs-pu9ckh-8d:unknown`  |             2 | spec | no                   |
| 11  | `coex:ca-09in35:unknown`          |             2 | spec | no                   |
| 12  | `nagakawa:nis-c09r2t62:unknown`   |             2 | spec | no                   |
| 13  | `daikin:15hp-12300btu:unknown`    |             2 | spec | no                   |

### washing-machines (15 listed; 3 already in a sourced seed)

| #   | model_key                        | Traffic proxy | Gaps | Sourced seed in repo |
| --- | -------------------------------- | ------------: | ---- | -------------------- |
| 1   | `toshiba:aw-m1100pvmk:unknown`   |            92 | spec | yes                  |
| 2   | `aqua:aqd-a852jbk:unknown`       |             4 | spec | yes                  |
| 3   | `toshiba:aw-m905bvmk:unknown`    |             4 | spec | yes                  |
| 4   | `electrolux:eww1343r7wc:unknown` |             2 | spec | no                   |
| 5   | `panasonic:na-f90s10brv:unknown` |             2 | spec | no                   |
| 6   | `toshiba:aw-dk1000fv-kk:unknown` |             2 | spec | no                   |
| 7   | `aqua:awm72-316ks:unknown`       |             2 | spec | no                   |
| 8   | `lg:t2519sx5g:unknown`           |             2 | spec | no                   |
| 9   | `casper:wt-e9ngr21:unknown`      |             2 | spec | no                   |
| 10  | `electrolux:ewf9025dqwb:unknown` |             2 | spec | no                   |
| 11  | `panasonic:na-fj90x1dv:unknown`  |             2 | spec | no                   |
| 12  | `lg:fv1409s4m1:unknown`          |             2 | spec | no                   |
| 13  | `toshiba:tw-bl115a2vss:unknown`  |             2 | spec | no                   |
| 14  | `electrolux:ewf1025dqwb:unknown` |             2 | spec | no                   |
| 15  | `lg:fb1209s5wabwpevn:unknown`    |             0 | spec | no                   |

### air-purifiers (19 listed; 3 already in a sourced seed)

| #   | model_key                        | Traffic proxy | Gaps | Sourced seed in repo |
| --- | -------------------------------- | ------------: | ---- | -------------------- |
| 1   | `sharp:fp-j30e-a:unknown`        |           174 | spec | no                   |
| 2   | `sharp:fx-s120v-h:unknown`       |           148 | spec | no                   |
| 3   | `sharp:fp-j40e-w:unknown`        |           105 | spec | no                   |
| 4   | `sharp:fp-j60e-w:unknown`        |            30 | spec | no                   |
| 5   | `philips:ac0650-10:unknown`      |            21 | spec | yes                  |
| 6   | `sharp:fp-j30e-b:unknown`        |             9 | spec | no                   |
| 7   | `lg:as60ghwg0:unknown`           |             8 | spec | yes                  |
| 8   | `sharp:fp-s40v-t:unknown`        |             7 | spec | no                   |
| 9   | `philips:ac3420-10:unknown`      |             4 | spec | yes                  |
| 10  | `sharp:dw-e16fa-w:unknown`       |             4 | spec | no                   |
| 11  | `samsung:ax34r3020ww-sv:unknown` |             3 | spec | no                   |
| 12  | `sharp:fp-j30e-a-b-p:unknown`    |             2 | spec | no                   |
| 13  | `elmich:ape9325:unknown`         |             2 | spec | no                   |
| 14  | `sharp:dw-d20a-w:unknown`        |             2 | spec | no                   |
| 15  | `elmich:ape9324:unknown`         |             2 | spec | no                   |
| 16  | `sharp:ki-n40v-h:unknown`        |             2 | spec | no                   |
| 17  | `sharp:fp-j80ev-h:unknown`       |             2 | spec | no                   |
| 18  | `elmich:ape9323:unknown`         |             2 | spec | no                   |
| 19  | `lg:as60ghwg0abae:unknown`       |             0 | spec | no                   |

### cameras (0 listed; 0 already in a sourced seed)

No Item in this category has a seed-fillable or image gap after the master-level recount.

## Keys ready for the next sourced-seed wave

Gap keys above that are seed-fillable (a `spec` or `key:` gap) and have **no** sourced seed in `SOURCED_SEED_SETS` yet, by category, highest traffic first. Image and citation gaps are not seed-fillable and are not listed here.

- **smartphones**: none to seed; the open `key:` gaps are seed edits on keys that already have a seed
- **tablets**: none to seed; the open `key:` gaps are seed edits on keys that already have a seed
- **laptops**: none to seed; the open `key:` gaps are seed edits on keys that already have a seed
- **smartwatches**: none to seed; the open `key:` gaps are seed edits on keys that already have a seed
- **earbuds**: none to seed; the open `key:` gaps are seed edits on keys that already have a seed
- **tvs** (20): `sony:k-50s25vm2:unknown`, `lg:75nu855bpsa:unknown`, `samsung:ua65u8500h:unknown`, `toshiba:32v35rp:unknown`, `samsung:ua65m8xha:unknown`, `coex:55ut7002xg:unknown`, `coocaa:32z85:unknown`, `coocaa:55v75:unknown`, `lg:65qned70bsa:unknown`, `lg:65qned80bsa:unknown`, `samsung:55m77h:unknown`, `samsung:qa43q5fa:unknown`, `samsung:qa43q5faakxxv:unknown`, `samsung:qa65qn70h:unknown`, `samsung:qa65s90h:unknown`, `samsung:qa77s90h:unknown`, `samsung:ua55m1eh:unknown`, `sharp:2t-c32bd1x:unknown`, `sony:k-55s20vm2:unknown`, `tcl:43s5k:unknown`
- **monitors**: none
- **refrigerators** (13): `funiki:ss8430sdg:unknown`, `samsung:rs57dg400em9sv:unknown`, `aqua:aqr-t160fabs:unknown`, `aqua:aqr-m570xafs:unknown`, `aqua:aqr-t225falb:unknown`, `toshiba:gr-rt236we-pmv68:unknown`, `aqua:aqr-t160faps:unknown`, `panasonic:nr-xz520cwkv:unknown`, `coex:rs-4007mib:unknown`, `aqua:aqr-t160fagg:unknown`, `toshiba:gr-rs601we-pmv06-mg:unknown`, `aqua:aqr-m535xawgb:unknown`, `aqua:aqr-d100faps:unknown`
- **air-conditioners** (10): `samsung:ar40h09d0atnsv:unknown`, `casper:sc-09fb36a:unknown`, `lg:idc09m2:unknown`, `livotec:dhv09j:unknown`, `toshiba:ras-h13z1kcvg-v:unknown`, `sharp:ah-xp10dsw:unknown`, `panasonic:cs-pu9ckh-8d:unknown`, `coex:ca-09in35:unknown`, `nagakawa:nis-c09r2t62:unknown`, `daikin:15hp-12300btu:unknown`
- **washing-machines** (12): `electrolux:eww1343r7wc:unknown`, `panasonic:na-f90s10brv:unknown`, `toshiba:aw-dk1000fv-kk:unknown`, `aqua:awm72-316ks:unknown`, `lg:t2519sx5g:unknown`, `casper:wt-e9ngr21:unknown`, `electrolux:ewf9025dqwb:unknown`, `panasonic:na-fj90x1dv:unknown`, `lg:fv1409s4m1:unknown`, `toshiba:tw-bl115a2vss:unknown`, `electrolux:ewf1025dqwb:unknown`, `lg:fb1209s5wabwpevn:unknown`
- **air-purifiers** (16): `sharp:fp-j30e-a:unknown`, `sharp:fx-s120v-h:unknown`, `sharp:fp-j40e-w:unknown`, `sharp:fp-j60e-w:unknown`, `sharp:fp-j30e-b:unknown`, `sharp:fp-s40v-t:unknown`, `sharp:dw-e16fa-w:unknown`, `samsung:ax34r3020ww-sv:unknown`, `sharp:fp-j30e-a-b-p:unknown`, `elmich:ape9325:unknown`, `sharp:dw-d20a-w:unknown`, `elmich:ape9324:unknown`, `sharp:ki-n40v-h:unknown`, `sharp:fp-j80ev-h:unknown`, `elmich:ape9323:unknown`, `lg:as60ghwg0abae:unknown`
- **cameras**: none

Keys that already have a seed need the fill-only backfill applied, not a new seed.

## Caveats

- The spec columns were corrected on 2026-12-03 to read the master (see "How each gap is counted"); every other column is unchanged from the first version. Master-level spec presence was recounted with SELECT-only reads of `rate.master_products` joined to `rate.items`.
- Counts use Item-level roll-ups (`items.merchant_count`, `listing_count`, `total_reviews`). They agree with the variant-level totals on the date of the read; a stale roll-up would shift offers and reviews counts.
- "Sourced seed in repo" reflects `origin/dev` at the time of the report; seeds that merged after it are not marked.
- The traffic proxy is a count of offers, listings and reviews, not page views.
