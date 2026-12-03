# Catalog completeness gaps by category (2026-12-03)

Read-only report for DOS/Rate#2428. Source: SELECT-only reads of Production (`rate.items`, `rate.master_products`, `rate.categories`, `rate.expert_citations`) on 2026-12-03. No Production writes. Counts are published Items (one row per Item, variants rolled up): 1432 Items in 34 categories.

## How each gap is counted

| Gap                        | Definition                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No image                   | `items.thumbnail` empty **and** `items.images` empty **and** no published variant (`master_products`) with a thumbnail or images.                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| No colors                  | No published variant of the Item has a non-empty `colors` array. Only meaningful for hardware; places, organizations and services never carry colors.                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 0 offers                   | `items.merchant_count = 0` and `items.listing_count = 0`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 0 reviews                  | `items.total_reviews = 0`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| No citation                | No `expert_citations` row with `status = 'published'` for the Item.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| No spec fields             | `items.specifications` has no group other than `availability`, `category_slug` and `regulatory` (that is, no display, hardware, battery, `custom_fields`, ... content).                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Missing required key specs | The category's key-spec list from `getCategorySpecTemplate` (`@repo/shared-data/rules`): smartphones, tablets, laptops `screen, chip, camera, battery, storage, ram`; smartwatches `screen, chip, battery, storage, ram`; earbuds `chip, battery`; tvs `screen, chip`; monitors `screen`. A key counts as present when the Item or any published variant has a non-empty `key_specs` value for it. Categories without a key-spec list (appliances, places, ...) show 0 here and are covered by "No spec fields". `key_specs` also holds `price_spread_audit`, which is not a spec and is ignored. |
| Traffic proxy              | `merchant_count + listing_count + total_reviews` of the Item. The top lists rank Items that miss an image, spec fields or a required key spec.                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

## Findings

1. **The biggest hardware gaps are already seeded; they await the Rate Services backfill.** All 20 smartphone, 9 tablet, 6 laptop, 5 smartwatch and 8 earbud Items in the top lists already have a fully sourced seed in `SOURCED_SEED_SETS` (listed keys with a seed: smartphones 20, tablets 9, laptops 6, smartwatches 5, earbuds 8, refrigerators 3, air-conditioners 2, washing-machines 3, air-purifiers 1). Production still shows them without images or spec fields, so the next step for them is applying the existing seeds (fill-empty-fields backfill), not writing new ones.
2. **Phones and tablets: 19 of 29 and 9 of 10 Items have no image and no spec fields.** Their colors, offers and review counts are filled.
3. **Appliances have specs for only a minority of Items:** no spec fields on 21 of 24 refrigerators, 20 of 25 air conditioners, 21 of 27 washing machines and 20 of 20 air purifiers. Their traffic is concentrated (one fridge, `lg:f50bg`, has 14,568 review plus offer points), so a handful of seeds would cover most visits.
4. **TVs lack `chip` almost everywhere (25 of 29)** and `screen` on 8. Most TVs do not publish a SoC, so the `chip` key may be better dropped or replaced for TVs than backfilled one by one; the 8 missing `screen` values are real gaps.
5. **Reviews and citations are the thinnest signals for products:** 0 reviews on 23 of 29 TVs, 24 of 29 monitors, 26 of 27 washing machines; no published expert citation on 21 of 29 phones, 9 of 10 tablets, 6 of 8 laptops, 5 of 8 smartwatches and 8 of 10 earbuds.
6. **Places, organizations and services are structurally image-, offer- and color-free** (second table). Their real gaps are no images on most places (hotels and restaurants have them), no spec fields on cafes, dental clinics, gyms, English centers and spas (the whole category), and 0 reviews everywhere. These need a different sourcing path than manufacturer pages.
7. Marketplace-only categories (cosmetics, supplements, mother-baby) have images and offers but no SKU model number, so a manufacturer-page seed does not fit; their gap is spec fields on 14 of 31, 20 of 36 and 15 of 29 Items.

## Product categories

| Category         | Items | No image | No colors | 0 offers | 0 reviews | No citation | No spec fields | Missing required key specs |
| ---------------- | ----: | -------: | --------: | -------: | --------: | ----------: | -------------: | -------------------------: |
| smartphones      |    29 |       20 |         0 |        0 |         0 |          21 |             19 |                          3 |
| tablets          |    10 |        9 |         0 |        0 |         0 |           9 |              9 |                          3 |
| laptops          |     8 |        6 |         0 |        0 |         0 |           6 |              6 |                          0 |
| smartwatches     |     8 |        5 |         0 |        0 |         0 |           5 |              5 |                          4 |
| earbuds          |    10 |        8 |         0 |        0 |         0 |           8 |              8 |                          7 |
| tvs              |    29 |        0 |        26 |        4 |        23 |           7 |             14 |                         25 |
| monitors         |    29 |        0 |        29 |        0 |        24 |           4 |              5 |                          0 |
| refrigerators    |    24 |        0 |        21 |        0 |        16 |           4 |             21 |                          0 |
| air-conditioners |    25 |        0 |        25 |        0 |        23 |           5 |             20 |                          0 |
| washing-machines |    27 |        0 |        27 |        1 |        26 |           2 |             21 |                          0 |
| air-purifiers    |    20 |        0 |        19 |        1 |        11 |           0 |             20 |                          0 |
| cameras          |    19 |        0 |        19 |        0 |        14 |           0 |              1 |                          0 |
| cosmetics        |    31 |        0 |        31 |        0 |         0 |           0 |             14 |                          0 |
| supplements      |    36 |        0 |        36 |        0 |        26 |           8 |             20 |                          0 |
| mother-baby      |    29 |        0 |        29 |        0 |        18 |           0 |             15 |                          0 |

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

## Places, organizations and services

| Category                | Items | No image | No colors | 0 offers | 0 reviews | No citation | No spec fields | Missing required key specs |
| ----------------------- | ----: | -------: | --------: | -------: | --------: | ----------: | -------------: | -------------------------: |
| bank-branches           |   285 |      285 |       285 |      285 |       285 |           0 |              0 |                          0 |
| cafes                   |   102 |      102 |       102 |      102 |       102 |           1 |            102 |                          0 |
| dental-clinics          |   100 |      100 |       100 |      100 |       100 |           8 |            100 |                          0 |
| gyms-fitness            |   100 |      100 |       100 |      100 |       100 |          11 |            100 |                          0 |
| english-centers         |    98 |       98 |        98 |       98 |        98 |          12 |             98 |                          0 |
| spas-aesthetics         |    89 |       89 |        89 |       89 |        89 |           5 |             89 |                          0 |
| credit-cards            |    81 |       81 |        81 |        0 |        81 |           0 |             33 |                          0 |
| hotels                  |    61 |        0 |        61 |       61 |        61 |          10 |             61 |                          0 |
| homestays               |    47 |       39 |        47 |       47 |        47 |           1 |             11 |                          0 |
| restaurants             |    20 |        0 |        20 |       20 |        20 |           0 |             20 |                          0 |
| real-estate-projects    |    24 |       24 |        24 |       24 |        24 |           0 |              0 |                          0 |
| chains                  |    20 |       20 |        20 |       20 |        20 |           0 |              0 |                          0 |
| banks                   |    18 |       18 |        18 |       18 |        18 |           0 |              0 |                          0 |
| real-estate-developers  |    15 |       15 |        15 |       15 |        15 |           0 |              0 |                          0 |
| real-estate-contractors |    12 |       12 |        12 |       12 |        12 |           0 |              0 |                          0 |
| property-management     |    10 |       10 |        10 |       10 |        10 |           0 |              0 |                          0 |
| bank-savings            |     7 |        7 |         7 |        0 |         7 |           0 |              7 |                          0 |
| vps-hosting             |     6 |        6 |         6 |        0 |         6 |           1 |              6 |                          0 |
| internet-telecom        |     3 |        3 |         3 |        0 |         3 |           0 |              3 |                          0 |

## Top 20 per category by traffic proxy (product categories)

Items that miss an image, spec fields or a required key spec, ranked by traffic proxy. Fewer than 20 rows means that category has fewer Items with a gap. Gap codes: `img` no image, `spec` no spec fields, `key:x` missing required key spec x, `cite` no published expert citation. The `model_key` is the default variant's model key as used by the importer seeds. Cosmetics, supplements and mother-baby are left out of the lists (marketplace titles, no SKU keys); their counts are in the table above.

### smartphones (20 listed; 20 already in a sourced seed)

| #   | model_key                            | Traffic proxy | Gaps                  | Sourced seed in repo |
| --- | ------------------------------------ | ------------: | --------------------- | -------------------- |
| 1   | `samsung:galaxy-a08:64gb`            |         29176 | img,spec,cite         | yes                  |
| 2   | `oppo:find-x9s:256gb`                |         21935 | img,spec,cite         | yes                  |
| 3   | `xiaomi:redmi-a7:64gb`               |         19725 | img,spec,cite         | yes                  |
| 4   | `apple:iphone-17-pro-max:2048gb`     |         16764 | img,spec,cite         | yes                  |
| 5   | `xiaomi:redmi-note-17-pro-max:512gb` |         14050 | img,spec,cite         | yes                  |
| 6   | `oppo:a7-pro:256gb`                  |         12413 | img,spec,key:ram,cite | yes                  |
| 7   | `apple:iphone-17:256gb`              |          5477 | img,spec,cite         | yes                  |
| 8   | `apple:iphone-duo:256gb`             |          4632 | img,spec,cite         | yes                  |
| 9   | `apple:iphone-17-pro:1024gb`         |          2547 | img,spec,cite         | yes                  |
| 10  | `samsung:galaxy-s25-ultra:256gb`     |          1828 | img,spec,cite         | yes                  |
| 11  | `samsung:galaxy-z-flip8:256gb`       |          1486 | img,spec,cite         | yes                  |
| 12  | `apple:iphone-17e:256gb`             |           882 | img,cite              | yes                  |
| 13  | `honor:600s:128gb`                   |           741 | img,spec,cite         | yes                  |
| 14  | `samsung:galaxy-a37:128gb`           |           649 | img,spec,key:ram,cite | yes                  |
| 15  | `samsung:galaxy-s26-fe:128gb`        |           406 | img,spec,cite         | yes                  |
| 16  | `samsung:galaxy-s26:256gb`           |           304 | img,spec,cite         | yes                  |
| 17  | `honor:600:256gb`                    |           254 | img,spec,key:ram,cite | yes                  |
| 18  | `samsung:galaxy-z-fold8-ultra:256gb` |           218 | img,spec,cite         | yes                  |
| 19  | `oppo:find-x10:256gb`                |            37 | img,spec,cite         | yes                  |
| 20  | `samsung:galaxy-a07s:64gb`           |            12 | img,spec,cite         | yes                  |

### tablets (9 listed; 9 already in a sourced seed)

| #   | model_key                           | Traffic proxy | Gaps                  | Sourced seed in repo |
| --- | ----------------------------------- | ------------: | --------------------- | -------------------- |
| 1   | `apple:ipad-a16:128gb`              |          7516 | img,spec,key:ram,cite | yes                  |
| 2   | `samsung:galaxy-tab-a11:64gb`       |          7194 | img,spec,cite         | yes                  |
| 3   | `apple:ipad-air-m4-11:1024gb`       |          1135 | img,spec,cite         | yes                  |
| 4   | `samsung:galaxy-tab-s10-lite:128gb` |           288 | img,spec,cite         | yes                  |
| 5   | `apple:ipad-mini-7:128gb`           |           169 | img,spec,key:ram,cite | yes                  |
| 6   | `samsung:galaxy-tab-s12-plus:256gb` |           107 | img,spec,cite         | yes                  |
| 7   | `apple:ipad-pro-m5-13:256gb`        |            73 | img,spec,cite         | yes                  |
| 8   | `apple:ipad-mini-8:128gb`           |            35 | img,spec,key:ram,cite | yes                  |
| 9   | `samsung:galaxy-tab-a11-plus:128gb` |            10 | img,spec,cite         | yes                  |

### laptops (6 listed; 6 already in a sourced seed)

| #   | model_key                            | Traffic proxy | Gaps          | Sourced seed in repo |
| --- | ------------------------------------ | ------------: | ------------- | -------------------- |
| 1   | `apple:macbook-air-m5-13:1024gb`     |           670 | img,spec,cite | yes                  |
| 2   | `apple:macbook-neo:256gb`            |           603 | img,spec,cite | yes                  |
| 3   | `apple:macbook-air-m5-15:1024gb`     |           156 | img,spec,cite | yes                  |
| 4   | `apple:macbook-pro-m6-14:1024gb`     |           110 | img,spec,cite | yes                  |
| 5   | `apple:macbook-pro-m5-max-16:2048gb` |            99 | img,spec,cite | yes                  |
| 6   | `apple:macbook-pro-m5-max-14:2048gb` |            12 | img,spec,cite | yes                  |

### smartwatches (5 listed; 5 already in a sourced seed)

| #   | model_key                         | Traffic proxy | Gaps                                 | Sourced seed in repo |
| --- | --------------------------------- | ------------: | ------------------------------------ | -------------------- |
| 1   | `samsung:galaxy-watch8:32gb`      |           710 | img,spec,cite                        | yes                  |
| 2   | `huawei:watch-6-pro:standard`     |           181 | img,spec,key:ram\|chip\|storage,cite | yes                  |
| 3   | `huawei:watch-fit-5-pro:standard` |           156 | img,spec,key:ram\|chip\|storage,cite | yes                  |
| 4   | `huawei:watch-6:standard`         |            53 | img,spec,key:ram\|chip\|storage,cite | yes                  |
| 5   | `apple:watch-series-12-42mm:64gb` |            28 | img,spec,key:ram,cite                | yes                  |

### earbuds (8 listed; 8 already in a sourced seed)

| #   | model_key                             | Traffic proxy | Gaps                            | Sourced seed in repo |
| --- | ------------------------------------- | ------------: | ------------------------------- | -------------------- |
| 1   | `samsung:galaxy-buds4-pro:standard`   |          3480 | img,spec,key:chip,cite          | yes                  |
| 2   | `apple:airpods-5:standard`            |           475 | img,spec,cite                   | yes                  |
| 3   | `samsung:galaxy-buds4:standard`       |           105 | img,spec,key:chip,cite          | yes                  |
| 4   | `xiaomi:redmi-buds-8-active:standard` |           101 | img,spec,key:chip,cite          | yes                  |
| 5   | `jbl:live-beam-4:standard`            |            99 | img,spec,key:chip,cite          | yes                  |
| 6   | `xiaomi:redmi-buds-8-lite:standard`   |            33 | img,spec,key:chip,cite          | yes                  |
| 7   | `oppo:enco-buds-2:standard`           |            31 | img,spec,key:chip,cite          | yes                  |
| 8   | `xiaomi:redmi-buds-8-pro:standard`    |            25 | img,spec,key:battery\|chip,cite | yes                  |

### tvs (20 listed; 0 already in a sourced seed)

| #   | model_key                       | Traffic proxy | Gaps                       | Sourced seed in repo |
| --- | ------------------------------- | ------------: | -------------------------- | -------------------- |
| 1   | `sony:k-50s25vm2:unknown`       |           182 | key:chip                   | no                   |
| 2   | `lg:75nu855bpsa:unknown`        |            16 | spec,key:screen\|chip      | no                   |
| 3   | `samsung:ua65u8500h:unknown`    |             9 | key:chip                   | no                   |
| 4   | `toshiba:32v35rp:unknown`       |             8 | key:chip                   | no                   |
| 5   | `samsung:ua65m8xha:unknown`     |             3 | spec,key:screen\|chip      | no                   |
| 6   | `coex:55ut7002xg:unknown`       |             2 | key:screen\|chip           | no                   |
| 7   | `coocaa:32z85:unknown`          |             2 | key:chip                   | no                   |
| 8   | `coocaa:55v75:unknown`          |             2 | key:chip                   | no                   |
| 9   | `lg:65qned70bsa:unknown`        |             2 | spec,key:screen\|chip      | no                   |
| 10  | `lg:65qned80bsa:unknown`        |             2 | spec,key:screen\|chip      | no                   |
| 11  | `samsung:55m77h:unknown`        |             2 | spec,key:screen\|chip,cite | no                   |
| 12  | `samsung:qa43q5fa:unknown`      |             2 | spec,key:chip,cite         | no                   |
| 13  | `samsung:qa43q5faakxxv:unknown` |             2 | key:chip                   | no                   |
| 14  | `samsung:qa65qn70h:unknown`     |             2 | spec,key:chip,cite         | no                   |
| 15  | `samsung:qa65s90h:unknown`      |             2 | spec,key:chip,cite         | no                   |
| 16  | `samsung:qa77s90h:unknown`      |             2 | spec,key:chip              | no                   |
| 17  | `samsung:ua55m1eh:unknown`      |             2 | spec,key:chip,cite         | no                   |
| 18  | `sharp:2t-c32bd1x:unknown`      |             2 | spec,key:chip,cite         | no                   |
| 19  | `sony:k-55s20vm2:unknown`       |             2 | key:chip                   | no                   |
| 20  | `tcl:43s5k:unknown`             |             2 | key:chip                   | no                   |

### monitors (5 listed; 0 already in a sourced seed)

| #   | model_key                                        | Traffic proxy | Gaps      | Sourced seed in repo |
| --- | ------------------------------------------------ | ------------: | --------- | -------------------- |
| 1   | `lg:27u631a-batvq:unknown`                       |             3 | spec,cite | no                   |
| 2   | `hkc:mb24v39:unknown`                            |             2 | spec,cite | no                   |
| 3   | `lenovo:legion-y27qf-30-67a7gac3vn:unknown`      |             2 | spec,cite | no                   |
| 4   | `samsung:g3-g32h-ls27hg320eexxv:unknown`         |             2 | spec      | no                   |
| 5   | `samsung:odyssey-g3-g30h-ls24hg300eexxv:unknown` |             2 | spec,cite | no                   |

### refrigerators (20 listed; 3 already in a sourced seed)

| #   | model_key                          | Traffic proxy | Gaps      | Sourced seed in repo |
| --- | ---------------------------------- | ------------: | --------- | -------------------- |
| 1   | `lg:f50bg:unknown`                 |         14568 | spec      | yes                  |
| 2   | `samsung:rb27n4020s9-sv:unknown`   |          1791 | spec,cite | no                   |
| 3   | `samsung:rt20har8dbu-sv:unknown`   |           485 | spec      | no                   |
| 4   | `funiki:ss8430sdg:unknown`         |           276 | spec      | no                   |
| 5   | `samsung:rs57dg400em9sv:unknown`   |            21 | spec      | no                   |
| 6   | `lg:f40bg:unknown`                 |             8 | spec      | yes                  |
| 7   | `aqua:aqr-m570xafs:unknown`        |             6 | spec      | no                   |
| 8   | `aqua:aqr-t160fabs:unknown`        |             6 | spec      | no                   |
| 9   | `aqua:aqr-t225falb:unknown`        |             4 | spec      | no                   |
| 10  | `toshiba:gr-rt236we-pmv68:unknown` |             4 | spec      | no                   |
| 11  | `aqua:aqr-d100faps:unknown`        |             2 | spec      | no                   |
| 12  | `aqua:aqr-m535xawgb:unknown`       |             2 | spec      | no                   |
| 13  | `aqua:aqr-t160fagg:unknown`        |             2 | spec      | no                   |
| 14  | `aqua:aqr-t160faps:unknown`        |             2 | spec      | no                   |
| 15  | `coex:rs-4007mib:unknown`          |             2 | spec      | no                   |
| 16  | `panasonic:nr-xz520cwkv:unknown`   |             2 | spec      | no                   |
| 17  | `samsung:rs70f65q3tsv:unknown`     |             2 | spec,cite | no                   |
| 18  | `samsung:rt31cb56248asv:unknown`   |             2 | spec      | yes                  |
| 19  | `samsung:rt42cg6584b1sv:unknown`   |             2 | spec,cite | no                   |
| 20  | `sharp:sj-x215v-sl:unknown`        |             2 | spec,cite | no                   |

### air-conditioners (20 listed; 2 already in a sourced seed)

| #   | model_key                           | Traffic proxy | Gaps      | Sourced seed in repo |
| --- | ----------------------------------- | ------------: | --------- | -------------------- |
| 1   | `funiki:hic09tmm-6:unknown`         |          8117 | spec,cite | no                   |
| 2   | `sunhouse:shr-aw12ic650:unknown`    |            96 | spec      | no                   |
| 3   | `casper:qc-09iu36a:unknown`         |             6 | spec      | yes                  |
| 4   | `casper:jc-09iu36:unknown`          |             4 | spec      | yes                  |
| 5   | `lenson:lf-09cx1:unknown`           |             4 | spec      | no                   |
| 6   | `panasonic:cu-cs-pu12akh-8:unknown` |             4 | spec,cite | no                   |
| 7   | `casper:sc-09fb36a:unknown`         |             2 | spec      | no                   |
| 8   | `coex:ca-09in35:unknown`            |             2 | spec      | no                   |
| 9   | `daikin:15hp-12300btu:unknown`      |             2 | spec      | no                   |
| 10  | `electrolux:esv09c6cf:unknown`      |             2 | spec      | no                   |
| 11  | `koolman:kp-128bm:unknown`          |             2 | spec,cite | no                   |
| 12  | `lg:idc09m2:unknown`                |             2 | spec      | no                   |
| 13  | `lg:ifc09m1:unknown`                |             2 | spec,cite | no                   |
| 14  | `lg:ioc09s1:unknown`                |             2 | spec,cite | no                   |
| 15  | `livotec:dhv09j:unknown`            |             2 | spec      | no                   |
| 16  | `nagakawa:nis-c09r2t62:unknown`     |             2 | spec      | no                   |
| 17  | `panasonic:cs-pu9ckh-8d:unknown`    |             2 | spec      | no                   |
| 18  | `samsung:ar40h09d0atnsv:unknown`    |             2 | spec      | no                   |
| 19  | `sharp:ah-xp10dsw:unknown`          |             2 | spec      | no                   |
| 20  | `toshiba:ras-h13z1kcvg-v:unknown`   |             2 | spec      | no                   |

### washing-machines (20 listed; 3 already in a sourced seed)

| #   | model_key                          | Traffic proxy | Gaps      | Sourced seed in repo |
| --- | ---------------------------------- | ------------: | --------- | -------------------- |
| 1   | `toshiba:aw-m1100pvmk:unknown`     |            92 | spec      | yes                  |
| 2   | `aqua:aqd-a852jbk:unknown`         |             4 | spec      | no                   |
| 3   | `toshiba:aw-dm1100pvkk:unknown`    |             4 | spec      | yes                  |
| 4   | `toshiba:aw-m905bvmk:unknown`      |             4 | spec      | yes                  |
| 5   | `aqua:awm72-316ks:unknown`         |             2 | spec      | no                   |
| 6   | `casper:wt-e9ngr21:unknown`        |             2 | spec      | no                   |
| 7   | `coex:fw-11cw1413sg:unknown`       |             2 | spec      | no                   |
| 8   | `doux:dx-1335:unknown`             |             2 | spec,cite | no                   |
| 9   | `electrolux:ewf1025dqwb:unknown`   |             2 | spec      | no                   |
| 10  | `electrolux:ewf9025dqwb:unknown`   |             2 | spec      | no                   |
| 11  | `electrolux:eww1343r7wc:unknown`   |             2 | spec      | no                   |
| 12  | `lg:fv1409s4m1:unknown`            |             2 | spec      | no                   |
| 13  | `lg:t2519sx5g:unknown`             |             2 | spec      | no                   |
| 14  | `panasonic:na-f90s10brv:unknown`   |             2 | spec      | no                   |
| 15  | `panasonic:na-fd125v4bv:unknown`   |             2 | spec      | no                   |
| 16  | `panasonic:na-fj90x1dv:unknown`    |             2 | spec      | no                   |
| 17  | `panasonic:na-v90fc1wvt:unknown`   |             2 | spec,cite | no                   |
| 18  | `toshiba:aw-dk1000fv-kk:unknown`   |             2 | spec      | no                   |
| 19  | `toshiba:tw-bl115a2vss:unknown`    |             2 | spec      | no                   |
| 20  | `toshiba:tw-t21bu140uwvmg:unknown` |             2 | spec      | no                   |

### air-purifiers (20 listed; 1 already in a sourced seed)

| #   | model_key                        | Traffic proxy | Gaps | Sourced seed in repo |
| --- | -------------------------------- | ------------: | ---- | -------------------- |
| 1   | `philips:ac2220:unknown`         |          1022 | spec | yes                  |
| 2   | `sharp:fp-j30e-a:unknown`        |           174 | spec | no                   |
| 3   | `sharp:fx-s120v-h:unknown`       |           148 | spec | no                   |
| 4   | `sharp:fp-j40e-w:unknown`        |           105 | spec | no                   |
| 5   | `sharp:fp-j60e-w:unknown`        |            30 | spec | no                   |
| 6   | `philips:ac0650-10:unknown`      |            21 | spec | no                   |
| 7   | `sharp:fp-j30e-b:unknown`        |             9 | spec | no                   |
| 8   | `lg:as60ghwg0:unknown`           |             8 | spec | no                   |
| 9   | `sharp:fp-s40v-t:unknown`        |             7 | spec | no                   |
| 10  | `philips:ac3420-10:unknown`      |             4 | spec | no                   |
| 11  | `sharp:dw-e16fa-w:unknown`       |             4 | spec | no                   |
| 12  | `samsung:ax34r3020ww-sv:unknown` |             3 | spec | no                   |
| 13  | `elmich:ape9323:unknown`         |             2 | spec | no                   |
| 14  | `elmich:ape9324:unknown`         |             2 | spec | no                   |
| 15  | `elmich:ape9325:unknown`         |             2 | spec | no                   |
| 16  | `sharp:dw-d20a-w:unknown`        |             2 | spec | no                   |
| 17  | `sharp:fp-j30e-a-b-p:unknown`    |             2 | spec | no                   |
| 18  | `sharp:fp-j80ev-h:unknown`       |             2 | spec | no                   |
| 19  | `sharp:ki-n40v-h:unknown`        |             2 | spec | no                   |
| 20  | `lg:as60ghwg0abae:unknown`       |             0 | spec | no                   |

### cameras (1 listed; 0 already in a sourced seed)

| #   | model_key                                       | Traffic proxy | Gaps | Sourced seed in repo |
| --- | ----------------------------------------------- | ------------: | ---- | -------------------- |
| 1   | `dji:osmo-pocket-4p-standard-combo-den:unknown` |             2 | spec | no                   |

## Keys ready for the next sourced-seed wave

Gap keys above that have **no** sourced seed in `SOURCED_SEED_SETS` yet, by category, highest traffic first:

- **smartphones**: none, every listed key already has a sourced seed
- **tablets**: none, every listed key already has a sourced seed
- **laptops**: none, every listed key already has a sourced seed
- **smartwatches**: none, every listed key already has a sourced seed
- **earbuds**: none, every listed key already has a sourced seed
- **tvs** (20): `sony:k-50s25vm2:unknown`, `lg:75nu855bpsa:unknown`, `samsung:ua65u8500h:unknown`, `toshiba:32v35rp:unknown`, `samsung:ua65m8xha:unknown`, `coex:55ut7002xg:unknown`, `coocaa:32z85:unknown`, `coocaa:55v75:unknown`, `lg:65qned70bsa:unknown`, `lg:65qned80bsa:unknown`, `samsung:55m77h:unknown`, `samsung:qa43q5fa:unknown`, `samsung:qa43q5faakxxv:unknown`, `samsung:qa65qn70h:unknown`, `samsung:qa65s90h:unknown`, `samsung:qa77s90h:unknown`, `samsung:ua55m1eh:unknown`, `sharp:2t-c32bd1x:unknown`, `sony:k-55s20vm2:unknown`, `tcl:43s5k:unknown`
- **monitors** (5): `lg:27u631a-batvq:unknown`, `hkc:mb24v39:unknown`, `lenovo:legion-y27qf-30-67a7gac3vn:unknown`, `samsung:g3-g32h-ls27hg320eexxv:unknown`, `samsung:odyssey-g3-g30h-ls24hg300eexxv:unknown`
- **refrigerators** (17): `samsung:rb27n4020s9-sv:unknown`, `samsung:rt20har8dbu-sv:unknown`, `funiki:ss8430sdg:unknown`, `samsung:rs57dg400em9sv:unknown`, `aqua:aqr-m570xafs:unknown`, `aqua:aqr-t160fabs:unknown`, `aqua:aqr-t225falb:unknown`, `toshiba:gr-rt236we-pmv68:unknown`, `aqua:aqr-d100faps:unknown`, `aqua:aqr-m535xawgb:unknown`, `aqua:aqr-t160fagg:unknown`, `aqua:aqr-t160faps:unknown`, `coex:rs-4007mib:unknown`, `panasonic:nr-xz520cwkv:unknown`, `samsung:rs70f65q3tsv:unknown`, `samsung:rt42cg6584b1sv:unknown`, `sharp:sj-x215v-sl:unknown`
- **air-conditioners** (18): `funiki:hic09tmm-6:unknown`, `sunhouse:shr-aw12ic650:unknown`, `lenson:lf-09cx1:unknown`, `panasonic:cu-cs-pu12akh-8:unknown`, `casper:sc-09fb36a:unknown`, `coex:ca-09in35:unknown`, `daikin:15hp-12300btu:unknown`, `electrolux:esv09c6cf:unknown`, `koolman:kp-128bm:unknown`, `lg:idc09m2:unknown`, `lg:ifc09m1:unknown`, `lg:ioc09s1:unknown`, `livotec:dhv09j:unknown`, `nagakawa:nis-c09r2t62:unknown`, `panasonic:cs-pu9ckh-8d:unknown`, `samsung:ar40h09d0atnsv:unknown`, `sharp:ah-xp10dsw:unknown`, `toshiba:ras-h13z1kcvg-v:unknown`
- **washing-machines** (17): `aqua:aqd-a852jbk:unknown`, `aqua:awm72-316ks:unknown`, `casper:wt-e9ngr21:unknown`, `coex:fw-11cw1413sg:unknown`, `doux:dx-1335:unknown`, `electrolux:ewf1025dqwb:unknown`, `electrolux:ewf9025dqwb:unknown`, `electrolux:eww1343r7wc:unknown`, `lg:fv1409s4m1:unknown`, `lg:t2519sx5g:unknown`, `panasonic:na-f90s10brv:unknown`, `panasonic:na-fd125v4bv:unknown`, `panasonic:na-fj90x1dv:unknown`, `panasonic:na-v90fc1wvt:unknown`, `toshiba:aw-dk1000fv-kk:unknown`, `toshiba:tw-bl115a2vss:unknown`, `toshiba:tw-t21bu140uwvmg:unknown`
- **air-purifiers** (19): `sharp:fp-j30e-a:unknown`, `sharp:fx-s120v-h:unknown`, `sharp:fp-j40e-w:unknown`, `sharp:fp-j60e-w:unknown`, `philips:ac0650-10:unknown`, `sharp:fp-j30e-b:unknown`, `lg:as60ghwg0:unknown`, `sharp:fp-s40v-t:unknown`, `philips:ac3420-10:unknown`, `sharp:dw-e16fa-w:unknown`, `samsung:ax34r3020ww-sv:unknown`, `elmich:ape9323:unknown`, `elmich:ape9324:unknown`, `elmich:ape9325:unknown`, `sharp:dw-d20a-w:unknown`, `sharp:fp-j30e-a-b-p:unknown`, `sharp:fp-j80ev-h:unknown`, `sharp:ki-n40v-h:unknown`, `lg:as60ghwg0abae:unknown`
- **cameras** (1): `dji:osmo-pocket-4p-standard-combo-den:unknown`

Keys that already have a seed (the rest of the lists above) need the backfill applied, not a new seed.

## Caveats

- Counts use Item-level roll-ups (`items.merchant_count`, `listing_count`, `total_reviews`). They agree with the variant-level totals on the date of the read; a stale roll-up would shift offers and reviews counts.
- "Sourced seed in repo" reflects `origin/dev` at the time of the report; seeds that merged after it are not marked.
- The traffic proxy is a count of offers, listings and reviews, not page views.
