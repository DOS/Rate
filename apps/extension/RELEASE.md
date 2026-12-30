# Chrome Web Store release: checklist and changelog

Release-readiness check of the extension built from `dev` at `fc9b820d` on 2026-10-30, with the TikTok content-script row updated on 2026-11-04 (#1601). The check was read-only: nothing was published, and the live API was used with a few GET requests.

## 1. Readiness check (2026-10-30)

| Check                                          | Result                    | Evidence                                                                                                                                                                                                                                                                                                                                         |
| :--------------------------------------------- | :------------------------ | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Build (`pnpm --filter @repo/extension build`)  | Pass                      | `dist/` holds 11 files, 936 KB. The manifest is MV3, version `2.0.0`.                                                                                                                                                                                                                                                                            |
| Extension tests, typecheck, lint               | Pass                      | `test-extension-pipeline.ts` passes, including #1302, #1304 and #1326; `eslint --max-warnings 0` is clean.                                                                                                                                                                                                                                       |
| Manifest permissions match `CHROMEWEBSTORE.md` | Pass                      | `storage` and `sidePanel`; 36 store host patterns across 22 stores (TikTok on two hosts, 13 retail chains on bare + subdomain patterns) plus `rate.vn` and `www.rate.vn`. The content-script matches cover the same origins; on `www.tiktok.com` they are limited to product page paths (#1601). The pipeline test enforces this (#1231, #1850). |
| `review_risk_score: null` shown as no data     | Pass                      | The live lookup returns `null` for a seller with no analysed review, and the side panel shows `reviewRiskNoData` (#1266).                                                                                                                                                                                                                        |
| `dosafe_risk_score: null`                      | Fixed in #1465 (PR #1476) | A seller with no DOSafe score answers null from the API and reads "chưa đủ dữ liệu" in the side panel, never "0".                                                                                                                                                                                                                                |
| Verdict `messageKey` and the locale catalogue  | Pass                      | All 10 server keys (`apps/web/src/server/rate/extension.ts`) map in `VERDICT_MESSAGES`. Every label and explanation exists in vi, en and cs with the right placeholder count. The live lookup returns `genuine_deal` and `fair_market` with their params.                                                                                        |
| Lookup ranking (#1379)                         | Pass                      | Live lookup of "Apple iPhone 16 128GB" matches `apple-iphone-16-128gb`, not the 16e.                                                                                                                                                                                                                                                             |
| 429 handling                                   | Fixed in #1466            | After a 429 the extension sends no lookup until `Retry-After` (default 60 s, cap 600 s), the panel says how many seconds to wait, and the pill looks the product up again once the wait is over.                                                                                                                                                 |
| No locale sent                                 | Pass                      | The lookup sends platform, URL, title, mode, ids, variant and prices, but no locale. The verdict is rendered from `messageKey` in the extension's language.                                                                                                                                                                                      |
| Version header                                 | Fixed in #1466            | `X-Rate-Extension-Version` reads `chrome.runtime.getManifest().version`.                                                                                                                                                                                                                                                                         |

## 2. Release checklist (JOY publishes)

1. Ship with #1465 (PR #1476) and #1466 merged: both are user-visible fixes the changelog below assumes.
2. Set the version. If `2.0.0` was ever uploaded to the store, raise it, for example to `2.1.0`, in `manifest.json` and `package.json`; the API header follows the manifest.
3. Build and package from a clean checkout of the release commit with `pnpm install --frozen-lockfile` then `pnpm --filter @repo/extension run package:zip`. This validates `apps/extension/dist/` (MV3 manifest, real PNG icons, locales, zero forbidden dev files) and writes `apps/extension/release/rate-extension-v<version>.zip` with `manifest.json` at the top of the zip.
4. Test the unpacked build in Chrome (`chrome://extensions`, Developer mode, Load unpacked `dist/`):
   - **Product pages:** on one product page each of Shopee, Tiki and CellphoneS, the pill appears and the side panel opens.
   - **Language:** set Chrome to English. The panel and the verdict follow the browser language, and en never shows the Vietnamese review summary (#1385).
   - **Opt-in:** the crowd opt-in is off by default, and its label names the fields it sends (#1230, #1241).
   - **Contribution erasure:** with the observation routes on, opt in, open a product page, then turn the opt-in off: the server holds no observation for the install's id afterwards, and with the network off the erasure is retried at the next start (#1606).
   - **Consent page:** a fresh install opens the consent page once, with "No" focused. Closing it leaves the opt-in off; "Yes" turns on the side panel toggle; reloading or updating the extension does not open it again (#1603).
   - **Host-permission upgrade & re-enable:** install the previous packaged release first, then update in place without uninstalling. Confirm Chrome shows the new host-permission prompt when additional store patterns are introduced; in the release notes and support copy, tell existing users whose install Chrome pauses for new permissions to click the puzzle-piece Extensions menu (or open `chrome://extensions`), select Rate.vn, and click "Accept permissions" / re-enable the toggle so store lookup resumes.
5. Update the store listing:
   - Description and screenshots match the panel as it is now (the price list and the states from #1319).
   - The changelog below.
   - Privacy fields and the permission justifications are copied from `CHROMEWEBSTORE.md` sections 2 and 3, with https://rate.vn/privacy as the privacy policy.
   - Optional: add the en listing text, since the extension ships vi and en.
6. Upload and submit for review. Watch for reviewer questions about the host permissions; section 2 of `CHROMEWEBSTORE.md` has the answers.

## 3. Store listing changelog

### Tiếng Việt

**Có gì mới (bản 2.1.3, 30/12/2026)**

- Đại tu giao diện sang nền sáng (Light Theme) mặc định đồng bộ với rate.vn, kèm nút chuyển đổi Sáng / Tối tùy chọn ngay trên thanh công cụ Side Panel (lưu lại lựa chọn của bạn, không tự đổi tối theo hệ điều hành).
- Rút gọn thẻ nổi Trust Pill thành 2 dòng kính mờ gọn gàng trên trang sản phẩm; phần phân tích chi tiết vẫn nằm đầy đủ trong Side Panel.
- Thu gọn mục Quyền riêng tư & Cài đặt thành ngăn mở rộng mặc định đóng (đường dẫn máy chủ nằm trong mục Nâng cao), vẫn giữ đầy đủ thông tin minh bạch về dữ liệu khi bật đóng góp.
- Làm gọn danh sách uy tín gian hàng: ẩn các chỉ số rủi ro chưa có dữ liệu và gom thông tin phụ trên một dòng dễ đọc hơn, đồng thời chuyển cảnh báo thanh toán (Checkout Guard) và màn hình chào mừng 4 bước sang nền sáng đồng nhất.
- Không xin thêm bất kỳ quyền trình duyệt nào.

**Có gì mới (bản 2.1.2, 26/12/2026)**

- Giữ nguyên trạng thái đang tải hoặc lỗi tìm kiếm nhanh (kèm nút Thử lại) khi đổi ngôn ngữ VI / EN, đồng thời áp dụng ngôn ngữ đã lưu cho màn hình trống và lỗi ngay khi mở lại Side Panel.
- Cải thiện khả năng tiếp cận (WCAG AA): tách riêng màu chữ và màu nút nhấn đỏ ở cả giao diện sáng và tối, chuyển tiêu điểm bàn phím vào tiêu đề bước mới và thêm thông báo bước `aria-live`.
- Khóa phiên bản dữ liệu khi đổi ngôn ngữ cho Trust Pill và cảnh báo giỏ hàng để không hiện lại kết quả cũ, đồng thời làm rõ câu chữ ưu tiên gian hàng còn hàng thật.
- Không xin thêm bất kỳ quyền trình duyệt nào.

**Có gì mới (bản 2.1.1, 26/12/2026)**

- Thiết kế lại màn hình chào mừng thành 4 bước ngắn gọn giới thiệu các tính năng nổi bật (so sánh giá 90 ngày trên 22 sàn và chuỗi bán lẻ Việt Nam, chống giảm giá ảo và lọc đánh giá ảo bằng AI, hướng dẫn dùng nhanh trong 5 giây, và mời tham gia đóng góp ẩn danh ở bước cuối với phần chi tiết kỹ thuật thu gọn).
- Mặc định giao diện Tiếng Việt cho tất cả người dùng (kể cả khi Chrome dùng tiếng Anh), kèm nút chuyển đổi nhanh VI / EN ở Onboarding và Side Panel.
- Không xin thêm bất kỳ quyền trình duyệt nào.

**Có gì mới (bản 2.1.0, 25/12/2026)**

- Nâng cấp bộ trích xuất TikTok Shop: đọc dữ liệu sản phẩm từ dữ liệu trang (rehydration JSON) và DOM trên trang sản phẩm TikTok Shop (tên máy, giá bán VND, giá gốc, mã gian hàng, số sao, lượt đánh giá, tồn kho, SKU và phân loại đang chọn).
- Thêm bảng "Thông tin nhanh trên trang" ngay trong thanh bên khi sản phẩm chưa có dữ liệu trên Rate: hiển thị nhanh giá đang bán, giá gốc, mức giảm, số sao đánh giá, phân loại và tình trạng tồn kho trực tiếp từ trang đang mở.
- Không xin thêm bất kỳ quyền trình duyệt nào.

**Có gì mới (bản 2.0.1, 11/12/2026)**

- Thêm nút "Gửi link đánh giá cộng đồng" ngay trong thanh bên: bạn có thể dán đường dẫn công khai từ video đánh giá, Tinh Tế, Voz, Reddit hoặc bài viết công khai để AI chấm điểm và tổng hợp vào điểm sản phẩm trên Rate.vn (chỉ gửi khi bạn chủ động bấm gửi, không xin thêm quyền trình duyệt nào).
- Bổ sung báo cáo tin đăng giá ảo (nhắn hỏi thì báo hết hàng hoặc báo giá cao hơn) giúp cộng đồng nhận diện gian hàng đăng giá mồi SEO.
- Cập nhật đường dẫn Chính sách quyền riêng tư gọn gàng sang `https://rate.vn/privacy` và chuẩn hóa quy trình đóng gói bản phát hành Chrome Web Store.

**Có gì mới (từ bản 2.0.0, 14/10/2026)**

- Giao diện có tiếng Việt, tiếng Anh và tiếng Séc, theo ngôn ngữ của trình duyệt. Nhận định về giá cũng hiện theo ngôn ngữ này.
- Bảng giá các nơi bán rõ hơn, có trạng thái trống và trạng thái lỗi. Khi tra cứu bị giới hạn hoặc lỗi mạng, bạn bấm "Thử lại" để tra lại.
- Biểu tượng trên thanh công cụ cho biết nhanh giá đang xem có tốt không. Tin bán đã hết hàng không còn được tính vào giá so sánh.
- Nhận diện sản phẩm chính xác hơn: tra "iPhone 16" không còn ra iPhone 16e. Trang danh mục và trang thương hiệu không bị nhầm là trang sản phẩm.
- Gian hàng chưa có đánh giá được phân tích sẽ ghi "Chưa có dữ liệu", không hiện con số rủi ro.
- Lựa chọn "Đóng góp phát hiện sản phẩm mới" ghi rõ những gì được gửi đi và vẫn tắt mặc định. Lần cài đầu tiên, tiện ích hỏi bạn một lần. Khi bật, tiện ích gửi một quan sát gọn (giá, tồn kho, SKU) thay cho số sao và lượt đánh giá; tắt là xóa mọi thứ đã gửi. TikTok chỉ còn chạy trên trang sản phẩm.

### English

**What's new (version 2.1.3, 2026-12-30)**

- Overhauled the extension UI to a crisp Light Theme by default matching rate.vn, with an optional persisted Light / Dark toggle in the Side Panel top bar (never auto-darkens from OS preference).
- Streamlined the floating Trust Pill into a compact 2-row frosted badge on product pages; the full breakdown stays inside the Side Panel.
- Collapsed the Privacy & Settings drawer by default (with the server endpoint nested under Advanced settings) while preserving full Chrome Web Store opt-in field disclosures.
- Decluttered Merchant Trust Directory rows by omitting null risk sub-metrics and using compact middle-dot metadata lines, and updated Checkout Guard and the 4-step install onboarding to the matching Light Theme.
- Zero new browser permissions requested.

**What's new (version 2.1.2, 2026-12-26)**

- Preserved quick-query loading/error views and Retry actions across live `VI / EN` toggles, and applied saved hydrated locale to empty and error views when reopening the Side Panel or racing onboarding consent hydration.
- Improved accessibility: WCAG AA contrast tokens for dark and light modes, focus movement to the active step heading on step transitions, and `aria-live="polite"` announcements on the step counter.
- Guarded Trust Pill and checkout warning locale replays by generation so stale results cannot reappear, and clarified copy around offer prioritization vs warning labels.
- Zero new browser permissions requested.

**What's new (version 2.1.1, 2026-12-26)**

- Redesigned install onboarding into a friendly 4-step feature walkthrough (90-day price history and 22-store comparison, fake-discount radar and AI review filter, 5-second quick start, and an anonymous community contribution step with technical details tucked in a collapsible disclosure).
- Defaulted extension UI to Vietnamese (`vi`) regardless of browser locale, with a live `VI / EN` switcher synced across onboarding, Side Panel, and the floating Trust Pill.
- Zero new browser permissions requested.

**What's new (version 2.1.0, 2026-12-25)**

- Upgraded TikTok Shop product extraction: reads product details from page rehydration JSON and DOM selectors on TikTok Shop product pages (title, VND price, original price, shop ID, star rating, review count, stock status, SKU, and selected variant).
- Added an instant "On-page quick snapshot" section in the Side Panel when a product is not yet indexed on Rate, showing the current on-page price, original price, claimed discount, star rating, selected variant, and availability.
- Zero new browser permissions requested.

**What's new (version 2.0.1, 2026-12-11)**

- Added "Submit community review link" directly in the Side Panel so signed-in users can share public review links (YouTube, Reddit, forums, public posts) for AI scoring and blending into Rate.vn product ratings (strictly user-initiated, zero new browser permissions).
- Added community bait-price reporting for suspicious listings that claim out-of-stock or quote a higher price when contacted.
- Updated the canonical Privacy Policy URL to `https://rate.vn/privacy` and added deterministic Chrome Web Store ZIP packaging.

**What's new (since 2.0.0, 2026-10-14)**

- Vietnamese and English, following your browser language. The price verdict is shown in that language too.
- A clearer list of where to buy, with empty and error states. When a lookup is rate-limited or the network fails, press "Retry" to look it up again.
- The toolbar badge shows at a glance whether the price you see is a good one. Sold-out listings no longer count towards the price comparison.
- More accurate product matching: "iPhone 16" no longer matches the iPhone 16e. Category and brand pages are no longer mistaken for product pages.
- Sellers with no analysed reviews show "No data yet" instead of a risk number.
- The "Help find new products" option names exactly what it sends and is still off by default. On first install, the extension asks you once. When on, it sends a minimal observation (price, stock, SKU) instead of ratings; turning it off deletes everything it sent. On TikTok, the extension runs only on product pages.
