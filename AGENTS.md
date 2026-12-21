# 🤖 AGENTS.md - Quy Chuẩn Bắt Buộc Cho Mọi AI Coding Agents (Rate Platform & Hệ Sinh Thái DOS)

Tài liệu này tổng hợp đầy đủ **User-Level Hard Rules (`~/AGENTS.md`, `~/.claude/CLAUDE.md`)** và **Workspace Rules** dành cho mọi AI Coding Agents (Antigravity, Claude Code, OpenAI Codex, Cursor, Windsurf, ZCode, v.v.) khi làm việc trên **Rate Platform (`rate.vn`)**.

> 📌 **Session Product Owner (PO):** nếu session là PO (tiêu đề có "Product Owner", hoặc JOY giao làm PO của Rate Core hay Rate Services), việc ĐẦU TIÊN là đọc và làm theo toàn bộ skill [`.claude/skills/product-owner/SKILL.md`](./.claude/skills/product-owner/SKILL.md), trước mọi thao tác khác. Chi tiết ở [Mục 6](#6-product-owner-po-và-session-con).

---

## 0. Hard Rules Cấp Hệ Sinh Thái (BẮT BUỘC TUÂN THỦ 100% - KHÔNG NGOẠI LỆ)

1. **CẤM TUYỆT ĐỐI chạy Migration / DDL trực tiếp lên Shared Prod Supabase (`gulptwduchsjcsbndmua`) từ BẤT KỲ repo nào:**
   - Project Supabase `dos` (prod ref: `gulptwduchsjcsbndmua`) được dùng chung bởi `DOS-Me`, `DOS-AI`, `DOSafe`, `Bexly`, `An-Nhan`, và `Rate`.
   - **CHỈ CÓ `DOS-Me/supabase/migrations/` (`~/Projects/DOS.Me`)** là sổ cái migration (migration ledger) và đường deploy CI duy nhất (qua `preview -> beta -> prod`) cho mọi schema (`public`, `dosai`, `dosafe`, `bexly`, `nhan`, `rate`).
   - **TUYỆT ĐỐI KHÔNG** chạy DDL (`CREATE`, `ALTER`, `DROP`, `GRANT`, `REVOKE`) lên `gulptwduchsjcsbndmua` qua Supabase MCP (`apply_migration`, `execute_sql`), Dashboard SQL Editor, hoặc `supabase db push` từ repo `Rate`. Chỉ được phép chạy `SELECT` (read-only) qua MCP.
   - **`rate.*` Schema Migrations theo quy trình Self-Serve PR Gatekeeper (`DOS/DOS.Me#3084`, đã chứng thực live với `DOS/DOS.Me#3100`):** Khi cần thay đổi schema `rate` (sau khi được JOY chấp thuận thay đổi cross-repo / sản phẩm), viết file migration idempotent (`CREATE ... IF NOT EXISTS`, `ADD COLUMN IF NOT EXISTS`, `DROP POLICY IF EXISTS` trước `CREATE POLICY`, `DO $$ ... $$`) và tự mở PR `rate.*` theo phạm vi sản phẩm trực tiếp vào nhánh `dev` của `DOS/DOS.Me` kèm:
     - Tracking issue đã claim đúng chuẩn trên `DOS/DOS.Me`;
     - Migration timestamp tăng dần nghiêm ngặt (`strictly monotonic > origin/dev` max trong `DOS/DOS.Me/supabase/migrations/`);
     - Pre-PR critical review theo `D-041` (`claude-review --critical` + `codex review` + fresh-context subagent review);
     - Toàn bộ `Protect dev` CI xanh và `dos[bot]` review đạt (`APPROVED`).
     - (Bản copy trong `DOS/Rate/supabase/migrations/` chỉ mang tính tham chiếu mã nguồn mở Open-Core, không dùng để push thẳng lên `gulptwduchsjcsbndmua`.)
   - **Không sửa Shared CI Workflow (`DOS/DOS.Me#3083`):** Thêm dòng header `-- replay-migration: <filename>.sql` trong `supabase/tests/database/<name>.test.sql`; script `scripts/ci/replay-autodiscovery.mjs` bên `DOS/DOS.Me` tự động phát hiện (auto-discover) migration, pgTAP test và các bài kiểm tra replay của Rate mà không cần chỉnh sửa workflow dùng chung hay manifest.
   - **Ranh giới Merge Gatekeeper Bắt Buộc (`DOS/DOS.Me#3084`):** Tác giả self-serve từ repo ngoài **TUYỆT ĐỐI KHÔNG** chạy `gh pr merge` hoặc bật `--auto` trên bất kỳ PR nào của `DOS/DOS.Me`. **`DOS.Me Product Owner`** là DB & Security Gatekeeper và người merge **DUY NHẤT** thông qua `PO acceptance` gắn theo SHA (`SHA-bound PO acceptance`). Việc promote lên Production (`dev -> main`) trên `DOS/DOS.Me` cũng thuộc quyền độc quyền của `DOS.Me Product Owner`.

2. **JOY KHÔNG CODE, KHÔNG CHẠY LỆNH, VÀ KHÔNG MERGE PR:**
   - Không bao giờ đưa lệnh terminal, shell snippet hay code bảo JOY tự chạy hoặc tự dán. Agent phải tự chạy tất cả.
   - Không bao giờ bảo JOY tự review code diff hay bấm nút Merge PR ("chờ mày merge"). Agent phải chạy code review (`superpowers:code-reviewer` / subagent fresh-context review, và chạy thêm 1 lượt `codex review -c model_reasoning_effort=xhigh` trước khi mở PR cho các PR rủi ro cao / promote `main` theo D-041 ở Mục 5), sửa hết lỗi, đợi CI xanh và **tự động merge PR** (`gh pr merge`).
   - Chỉ hỏi ý kiến JOY cho: quyết định sản phẩm/kiến trúc, thao tác rủi ro cao (xóa dữ liệu, thay đổi prod, tiêu tiền, sửa khác repo `cross-repo writes`), hoặc bước bắt buộc cần người thật (2FA, CAPTCHA, OAuth device code).
   - **PR promote `dev` -> `main` (deploy production) cũng do agent tự merge.** JOY không phải coder, không biết merge và không bấm nút Merge cho bất kỳ PR nào, kể cả PR promote. **Promote theo đợt, không hỏi JOY mỗi lần:** agent cứ làm task liên tục, không kết thúc task bằng câu hỏi "deploy lên production nhé?". Agent tự mở và merge PR promote khi gặp một trong các mốc (khi có PO thì chỉ PO Claude Code hoặc PO Antigravity khi failover quota / JOY giao mới promote, xem Mục 6): hết backlog; `dev` dồn từ 10 PR chưa promote trở lên; thay đổi cũ nhất chưa promote đã quá 24 giờ; hoặc agent kết thúc một phiên làm việc dài. Chỉ promote khi CI của `dev` head xanh và không có PR nào đang sửa dở một lỗi đã lên production. Merge bằng merge commit (`gh pr merge <N> --merge`, không squash/rebase), rồi tự kiểm tra bản live theo `Docs/Resources/RELEASE.md`. Không bao giờ viết "chờ JOY merge", "JOY duyệt merge" hay "JOY merge bằng merge commit". Vẫn phải hỏi JOY trước những việc ngoài một lần promote thông thường (migration DOS-Me, sửa dữ liệu production, đổi credential).

3. **Ngôn ngữ & Định dạng Giao tiếp:**
   - **Trả lời trực tiếp JOY (Private / Direct Chat):** Luôn dùng **Tiếng Việt có dấu đầy đủ 100%** trên bề mặt giao tiếp trực tiếp với JOY (chat, câu hỏi `ask_question`, nhãn lựa chọn). Giữ nguyên thuật ngữ kỹ thuật thông dụng bằng tiếng Anh (`API`, `commit`, `branch`, `PR`, `CI`, `build`, `deploy`, `repo`, `merge`, `push`, `workflow`, `token`, `key`, `env`, `prod`, `staging`).
   - **Toàn bộ bề mặt Public trên GitHub & trong Repo (Issues, PRs, Comments, Code, Commits, Docs) = 100% Tiếng Anh:**
     - Vì `DOS/Rate` là kho mã nguồn mở công khai (`Open-Core`) hướng tới cộng đồng quốc tế (`vi`, `en`), **BẮT BUỘC viết 100% bằng Tiếng Anh** cho: **GitHub Issues (Title, Body, Comments)**, **GitHub Pull Requests (Title, Body, Review comments)**, **Commit messages**, **Code & Code comments**, **Tests**, và các tài liệu chuẩn (`README.md`, `ROADMAP.md`, `CHANGELOG.md`, `CONTRIBUTING.md`, `SECURITY.md`, `DESIGN.md`). Không bao giờ tạo Issue, PR hoặc comment bằng tiếng Việt trên GitHub.
   - **Tài liệu đưa cho JOY đọc/review (Proposal, Plan, Report, Audit) = HTML + Dark Theme + Tiếng Việt có dấu:**
     - Mọi tài liệu cần JOY đọc để ra quyết định **BẮT BUỘC** phải xuất thành file **HTML tự chứa (self-contained)** lưu ngay trong repo (ví dụ `Docs/Proposals/<YYYY-MM-DD>-<slug>.html`), có **Dark Theme gốc** (`<meta name="color-scheme" content="dark">`, nền tối `~#0f1113`, chữ sáng, điểm nhấn đỏ `#FF2E29`), viết bằng **Tiếng Việt có dấu đầy đủ**. Không đưa file `.md` thô hoặc trang nền sáng cho JOY đọc.
   - **Cấm dùng dấu gạch ngang dài (No em-dashes):** Không bao giờ dùng `—` (`U+2014`), `–` (`U+2013`), hoặc `&mdash;`. Luôn dùng dấu gạch nối đơn `-`.

4. **Trung thực tuyệt đối (Never Lie / Evidence-Based):**
   - Chỉ khẳng định khi có bằng chứng trực tiếp (log, output lệnh, dòng code, kết quả truy vấn). Nếu suy đoán phải ghi rõ là giả thuyết kèm lý do và cách kiểm chứng.

5. **Cách ly Worktree & Bảo vệ Cross-Repo:**
   - **Không tự ý sửa repo khác** ngoài workspace hiện tại khi chưa được JOY đồng ý.
   - Khi làm việc đa nhánh/đa repo, tạo worktree riêng theo runtime (`<repo>/.claude/worktrees/<task>`, `<repo>/.codex/worktrees/<task>`, `<repo>/.gemini/worktrees/<task>`). Không bao giờ chạy `git checkout` / `git reset --hard` trên nhánh chính đang dùng chung.
   - Mọi deliverable (báo cáo HTML, proposal, script) phải lưu trong repo và commit, không vứt ở thư mục tạm (`/tmp`, scratchpad).

6. **CẤM deploy Production (`rate.vn`) từ máy local hoặc promote Preview. Production chỉ build từ nhánh `main` qua Vercel Git integration hoặc pipeline prebuilt 2 giai đoạn được bảo vệ trên GitHub Actions (`DOS/Rate#4141`):**
   - Luồng chuẩn (giống `DOS.AI` và `DOS.Me`): PR tính năng -> `dev` (**squash**); PR promote `dev` -> `main` mở từ chính nhánh `dev` và merge bằng **merge commit** (`gh pr merge --merge`), không bao giờ squash hay rebase. Hotfix: nhánh `hotfix/*` -> `main` có label `emergency-hotfix`, rồi back-merge ngay `main` -> `dev` bằng merge commit. Chi tiết: [`Docs/Resources/RELEASE.md`](./Docs/Resources/RELEASE.md).
   - **TUYỆT ĐỐI KHÔNG** chạy `vercel deploy --prod`, `vercel --prod`, `vercel build --prod` / `--prebuilt --prod` từ máy local (laptop/agent), `--skip-domain` rồi `promote`, hay promote một bản Preview của `dev` lên production, kể cả khi JOY đã cho phép "deploy". Lời cho phép deploy nghĩa là merge PR promote `dev` -> `main`, không phải deploy từ máy local.
   - **Đường build Production được phép duy nhất (theo duyệt của JOY ngày 2026-12-15, `DOS/Rate#4141`):**
     - Vercel Git integration từ `DOS/Rate@main` (vẫn giữ nguyên trong `vercel.json` cho đến khi cutover Stage 2 được kiểm chứng live).
     - Pipeline prebuilt 2 giai đoạn trong `.github/workflows/deploy-vercel-prebuilt.yml` khi bật `vars.VERCEL_PREBUILT_PROD_ENABLED == 'true'`: Stage 1 build không chứa secret từ `DOS/Rate@refs/heads/main` (`push` hoặc `workflow_dispatch`, đặt `RATE_PREBUILT_PROD_CI=1`, kiểm tra bởi `scripts/vercel-production-guard.mjs`) và đóng gói `.vercel/output` kèm SHA-256 manifest; Stage 2 chạy trên GitHub-hosted `ubuntu-24.04` trong GitHub Environment được bảo vệ `vercel-production` (giới hạn nhánh `main`), xác thực SHA-256 + manifest + commit tip của `main`, rồi chạy `vercel deploy --prebuilt --prod` bằng `VERCEL_TOKEN` giới hạn riêng cho Environment đó.
   - Chốt kỹ thuật: `scripts/vercel-production-guard.mjs` (chạy trong `buildCommand` của `vercel.json`) làm build production thất bại nếu không phải GitHub build từ `DOS/Rate@main` hoặc Stage 1 prebuilt hợp lệ trên GitHub Actions từ `DOS/Rate@refs/heads/main` (`push`/`workflow_dispatch`, có `RATE_PREBUILT_PROD_CI=1`, không nhận `pull_request` hay fork); workflow `Validate PR Base` chặn PR vào `main` không từ `dev`; workflow `Branch Divergence` báo lỗi khi `main` có commit mà `dev` không có. Không được sửa hay vô hiệu hóa các chốt này để deploy cho nhanh.
   - Ngoại lệ duy nhất: **rollback** về một bản production cũ đã build từ `main` (`vercel rollback`), vì không build lại. Sau đó sửa tiếp qua PR hotfix.
   - **Script vận hành có sẵn trong repo (`scripts/ops/`, dùng thay cho lệnh gõ tay):**
     - `node scripts/ops/merge-when-green.mjs <pr>`: chờ commit head xanh rồi merge, ghim theo SHA head. Xanh nghĩa là mọi check run và mọi commit status (Vercel) đều đạt, và các check mà ruleset bắt buộc đã báo kết quả. PR vào `main` luôn dùng merge commit, PR khác mặc định squash. `--ignore "<check>"` chỉ dùng khi một check không bắt buộc đang hỏng có lý do đã ghi trong PR.
     - `node scripts/ops/promote.mjs [--claimant <tool>:<session id>]`: mở hoặc dùng lại PR promote `dev` -> `main`, liệt kê các PR được phát hành, merge bằng merge commit khi CI xanh. Script từ chối chạy khi claimant của session (tính như `board.mjs`) không thuộc `claude:<session id>` hoặc `antigravity:<conversation id>` (#1675, #1849, xem Mục 6).
     - `node scripts/ops/verify-live.mjs --wait 900`: kiểm tra rate.vn chạy đúng commit của `main` (`/api/health` trả `commit`), database đọc được và các route chính trả 200. Script đọc lại `main` mỗi vòng chờ. Chỉ khi bản live chậm hơn `main`, nó mới in lệnh `vercel promote <deployment của main> --scope metados`; nếu bản live đi trước hoặc lệch nhánh so với `main`, nó dặn không làm gì. Không bao giờ redeploy hay promote một deployment build từ commit khác (`promote` không build lại, và bật lại tự gán domain sau một lần `vercel rollback`).
     - `node scripts/ops/board.mjs <issue> --status in-progress|in-review|ready|backlog|done --agent <Nick> [--claimant <tool>:<session id>]`: lấy, giữ hoặc nhả khóa claim `refs/claims/<n>` của session, rồi cập nhật nhãn và Project #9 (xem mục 1). Script từ chối issue đang bị session khác giữ khóa, đang mang nhãn `agent:*` của agent khác hoặc nhãn `po:*` của PO khác; `--take-over` chỉ dùng khi agent đó đã bàn giao hoặc JOY chỉ định, `--adopt` chỉ cho claim cũ (trước khóa) của chính session này. `--force-release --agent PO --reason "..."` gỡ khóa mồ côi (PO).

7. **Chủ động thực thi liên tục & đề xuất việc tiếp theo (Always-On Proactive Backlog - Skill `proactive-backlog`):**
   - **Luôn kích hoạt mặc định ở MỌI lượt hội thoại (không chỉ trong `/goal`):** Mọi Agent (Antigravity, Claude Code, Codex) phải luôn tuân theo quy trình khép kín của skill `proactive-backlog` (`~/.gemini/config/skills/proactive-backlog/SKILL.md`, `~/.claude/skills/proactive-backlog/SKILL.md`, `~/.codex/skills/proactive-backlog/SKILL.md`).
   - Ngay khi hoàn thành một task (hoặc khi được gọi dậy), tự động quét GitHub Issues (`gh issue list`) và codebase theo chuyên môn (`agent:web`, `agent:core`, `agent:crawl`, `agent:guard`, `agent:brand`), tự tạo Issue Tiếng Anh nếu cần, claim qua `node scripts/ops/board.mjs <issue> --status in-progress --agent <Nick>`, cài đặt + viết unit test, chạy fresh-context review, tự merge PR qua `node scripts/ops/merge-when-green.mjs <pr>`, đóng Issue (`--status done`), và **chuyển ngay sang task tiếp theo mà KHÔNG dừng lại hỏi `Bắt đầu chứ?` hay `Làm tiếp nhé?`**.
   - Chỉ dừng lại báo cáo tổng kết khi toàn bộ backlog khả dụng đã sạch hoàn toàn, gặp thao tác rủi ro cao bắt buộc hỏi JOY (Mục 0.1, 0.2), hoặc khi JOY chủ động yêu cầu dừng.

8. **Mọi điểm đánh giá hiển thị cho người dùng LUÔN là sao trên thang 5 sao (Ratings Are Always Stars, lệnh của JOY ngày 2026-12-01):**
   - Mọi điểm Rate hiển thị cho người dùng (đánh giá người mua, chuyên gia, lab, tiêu chí, điểm tổng hợp) phải vẽ bằng sao trên thang 5 sao, dùng `@/components/elementary/StarRating` (hoặc `ExpertStarRating` cho điểm chuyên gia, giữ nhãn "Chuyên gia" / "Expert" để phân biệt với sao của người mua). **CẤM** hiện số trần như `6.2` hay `6.2/10`, kể cả trong thẻ sản phẩm, bảng xếp hạng, so sánh, deals, ảnh OG và Markdown chia sẻ (ở chỗ chỉ có chữ thì viết `★ 3.1`).
   - Số trên thang 10 chỉ được tồn tại trong dữ liệu lưu trữ và API công khai (`expert_score_10`, `expert_rating_10`...). Khi hiển thị, quy đổi `điểm / 2` và làm tròn đúng một lần như điểm người mua (`expertScore10ToStars5` trong `apps/web/src/lib/rating-display.ts`).
   - Đổi nhãn, thêm màn hình hay thêm điểm mới đều phải theo luật này; test `apps/web/src/components/elementary/__tests__/expert-star-rating.test.ts` chặn việc in lại điểm chuyên gia thành số, test `apps/web/src/lib/__tests__/rating-stars-guard.test.ts` quét mã nguồn web, extension, importer và mọi file locale để chặn `/10`, `thang 10`, và spec Playwright `apps/web/e2e/rating-stars-only.spec.ts` kiểm tra trang sản phẩm, bảng xếp hạng, so sánh, dịch vụ và địa điểm. Quy tắc hiển thị chi tiết: [`Docs/Resources/design-system/README.md`](./Docs/Resources/design-system/README.md).

9. **Rate là trang đánh giá và danh bạ: tồn kho, số lượng ưu đãi và giá KHÔNG BAO GIỜ quyết định việc đăng hay gỡ một trang (Publish On Content, lệnh của JOY ngày 2026-12-09, quyết định trên DOS/Rate#3482, thực thi ở DOS/Rate#3487):**
   - Một master được đăng (`published`) theo nội dung: có seed đã dẫn nguồn, có ảnh, có danh mục, và có ít nhất 1 listing do crawler thu thập (`origin = 'crawl'`) làm bằng chứng sản phẩm tồn tại. Listing ở trạng thái nào cũng tính: `in_stock`, `out_of_stock`, `discontinued`, có giá hay chưa. Chỉ số chuỗi bán (chain), số ưu đãi và mức giá không chặn việc đăng.
   - Tồn kho, ưu đãi và giá chỉ đổi cách trang hiển thị (khoảng giá, deal tốt nhất, bộ lọc, sắp xếp), không bao giờ đổi `status` hay làm trang trả 404 hoặc rơi khỏi sitemap.
   - **CẤM** mọi job hạ master hoặc Item đã `published` xuống `draft` hoặc `archived` vì hết hàng, mất listing hay mất giá. Việc gỡ trang chỉ do người đặt tên từng slug (`set-master-status.ts`) hoặc do gộp trùng danh tính (`rekey-previous-slugs.ts`, archive chứ không xóa).
   - Được giữ: `wave-e-publish` chỉ archive master **đang `draft`** và không có listing nào (dọn rác, không đụng master đã đăng).
   - Điều kiện đăng nằm ở một chỗ: `apps/importer/src/shopee/publish-predicate.ts` (`evaluateElectronicsDraftPublish`) và `publish-masters --crawled` (`crawledPublishBlockers`). Test `apps/importer/src/shopee/__tests__/master-status-stock-price-guard.test.ts` chặn file importer mới ghi `status: 'draft' | 'archived'`; Rate-Services (`wave-e-publish`, `sourced-draft-publisher`, `remove-wrong-listings`, `purge-fabricated-catalog`) phải theo cùng luật này.

---

## 1. Quy Trình Quản Lý Task Đa Agent (GitHub Project #9 & Issues)

Bảng điều phối trung tâm: **[https://github.com/orgs/DOS/projects/9](https://github.com/orgs/DOS/projects/9)**  
Lộ trình chuẩn: **[`Docs/Resources/ROADMAP.md`](./Docs/Resources/ROADMAP.md)**

### Bước 1: Kiểm tra & Nhận Task (Pick / Create Issue -> `In Progress`)

Trước khi viết bất kỳ dòng code nào, Agent phải kiểm tra danh sách Issue trên cả 2 repo:

```bash
# Xem danh sách Issue đang mở
gh issue list -R DOS/Rate --state open
gh issue list -R DOS/Rate-Services --state open
```

- **Quy tắc Định danh Agent (Agent Nickname) & Tránh trùng lặp:**
  - Vì mọi Agent đều chạy dưới tài khoản GitHub của JOY (`@me`), **MỖI AGENT PHẢI TỰ ĐẶT MỘT NICKNAME NGẮN GỌN** theo chuyên môn hoặc phiên làm việc (ví dụ: `Crawl`, `Web`, `Core`, `DB`, `QA`) và gắn cả **Nhãn `agent:<nickname>`** lẫn **Cột `Agent` trên GitHub Project #9**.
  - **TUYỆT ĐỐI KHÔNG** tự ý làm các Issue đang có nhãn `status:in-progress`, `status:in-review` hoặc đã có nhãn `agent:<khác>` đang chạy (trừ khi JOY chỉ định rõ).
  - **Issue có nhãn `incident` là ưu tiên số 1**, trên mọi việc khác: chúng do `.github/workflows/incident-report.yml` tự mở khi CI đỏ trên `dev`/`main` (DOS/Rate-Services có workflow tương tự cho crawler theo lịch), hoặc do Upptime mở trong `DOS/status` khi rate.vn sập. Nhận issue, tìm thay đổi gây lỗi, sửa tiếp (fix forward). Issue tự đóng khi mọi job đã lỗi chạy xanh lại (job bị bỏ qua, `skipped`, không tính là đã hồi phục).
  - Sau đó ưu tiên chọn các Issue đang có nhãn `status:ready`.
  - Nếu yêu cầu của người dùng chưa có Issue tương ứng, **TẠO NGAY ISSUE MỚI BẰNG TIẾNG ANH** và gắn vào GitHub Project #9:
    ```bash
    # Đặt nickname riêng của Agent (vd: Crawl, Web, Core...)
    agentNick="Crawl"
    agentLabel="agent:$(printf '%s' "$agentNick" | tr '[:upper:]' '[:lower:]')"
    gh label create "$agentLabel" -R DOS/Rate --color "D93F0B" --description "Claimed by Agent: $agentNick" --force
    gh issue create -R DOS/Rate --title "<English task title>" --body "<Detailed English description>" --label "status:in-progress,$agentLabel" --assignee "@me"
    gh project item-add 9 --owner DOS --url <ISSUE_URL>
    ```
- **Chuyển trạng thái sang `In Progress` & Ghi danh Agent ngay khi bắt đầu (BẮT BUỘC đồng bộ cả Issue lẫn Board Project #9, comment bằng Tiếng Anh):**

  **Luôn claim bằng `board.mjs`**, một lệnh làm cả khóa claim, nhãn lẫn board (tự thêm issue vào Project #9 nếu chưa có, chỉ giữ một nhãn `status:*`): `node scripts/ops/board.mjs <ISSUE_NUMBER> --status in-progress --agent $agentNick`. Các trạng thái khác: `ready`, `in-review`, `done`, `backlog`. Các lệnh `gh` dưới đây chỉ đặt nhãn và board, **không lấy khóa claim**, nên chỉ để tham khảo hoặc sửa board bằng tay.

- **Khóa claim nguyên tử theo từng session (#1673):** nickname chỉ là vai trò (`Core`, `Web`), nên hai session cùng nickname vẫn có thể giẫm lên nhau. Vì vậy `board.mjs` với `--status in-progress` hoặc `in-review` lấy khóa `refs/claims/<n>`: một git ref trong repo của issue, GitHub chỉ tạo khi ref đó chưa tồn tại (HTTP 422 nếu đã có), nên hai session claim cùng lúc thì đúng một bên thắng, bên kia bị từ chối kèm tên session đang giữ. Ref này không chạy workflow nào và không vào bản clone thường. **Không tự tạo, sửa hay xóa ref `refs/claims/*` bằng tay.**
  - **Claimant** là id của một session, dạng `<tool>:<session id>`, được ghi trong khóa và trong comment `board.mjs` tự đăng lên issue. Session Claude Code tự có `claude:<session id>` (từ `CLAUDE_CODE_HOST_SESSION_ID`, cũng là id để `SendMessage` tới session đó). Qwen Code truyền `--claimant qwen:<session id>`, Antigravity truyền `--claimant antigravity:<conversation id>` (và công cụ khác truyền `--claimant <tool>:<session id>`) ở mỗi lệnh. Biến môi trường `RATE_CLAIMANT` chỉ được đặt riêng cho một session, **không bao giờ** trong shell profile hay môi trường mà session khác (kể cả session con) thừa kế; id session Claude Code luôn được ưu tiên hơn biến này. Không có claimant thì `board.mjs` từ chối.
  - Claim lại bởi chính session đang giữ khóa thì không đổi gì. `in-review` giữ khóa. `ready`, `backlog` và `done` nhả khóa; chỉ session đang giữ được nhả, trừ khi issue đã đóng (đã merge) thì ai cũng nhả được.
  - Nhả khóa không xóa ref (#1675): `board.mjs` thay khóa bằng một commit "tombstone" (`release: ...`, `Released-By: <claimant>`), cũng bằng compare-and-swap, nên một `--take-over` chen vào giữa lúc đọc và lúc nhả không bị xóa mất (lệnh nhả báo lỗi thay vì ghi đè). Tombstone tính là khóa trống: claim sau đó thay nó, check `task-claim` coi như không có khóa. Mỗi issue từng được claim giữ lại một ref.
  - Khóa cũ (#1675): khóa được lấy **trước** lần gần nhất một PR đã merge đóng issue là khóa cũ, vì việc nó giữ đã xong khi PR merge. Khi issue được mở lại, claim (`--status in-progress` hoặc `in-review`) thay khóa cũ mà không cần `--take-over` (nhãn `agent:*` đi kèm khóa cũ cũng vậy; nhãn `po:*` của PO khác vẫn cần `--take-over`), và comment khóa ghi rõ khóa cũ bị thay. Nhả khóa thì không: issue đang mở chỉ session giữ khóa được nhả, hoặc PO dùng `--force-release`. Issue đóng mà không do PR merge (not planned, đóng tay) không làm khóa thành khóa cũ. Không có workflow nào tự gỡ khóa khi issue đóng.
  - Session vẫn làm tiếp một issue sau khi issue được mở lại thì chạy lại ngay `board.mjs <n> --status in-progress --agent <Nick>` để lấy khóa mới; nếu không, khóa của nó là khóa cũ và session khác claim được.
  - `--take-over` (chỉ khi có comment bàn giao hoặc JOY giao) chuyển khóa sang session mới, và chỉ thành công nếu khóa không đổi kể từ lúc đọc.
  - Bàn giao: session cũ chạy `board.mjs <n> --status ready` (nhả khóa, `board.mjs` comment "Claim lock ... released"); session mới chỉ claim sau khi thấy comment đó.
  - `board.mjs` cũ (trước #1675) đọc tombstone thành khóa của "an unrecognised claimant" và từ chối: merge `origin/dev` vào nhánh, không dùng `--take-over` cho trường hợp này. Khi còn worktree chưa merge `origin/dev` sau #1675, `board.mjs` cũ vẫn xóa ref khi nhả khóa của issue đã đóng hoặc khi `--force-release`, nên vẫn giữ thứ tự bàn giao: session mới chỉ claim sau comment "released".
  - Khóa mồ côi (session giữ khóa đã mất), khi đủ điều kiện ở Mục 6 (JOY đồng ý): session mới claim với `--take-over` (thay khóa cũ); nếu chưa có ai nhận, PO gỡ khóa bằng `node scripts/ops/board.mjs <n> --force-release --agent PO --reason "<lời duyệt của JOY>"` (lệnh comment lý do lên issue). "Chỉ PO" là quy ước, không phải phân quyền: script chỉ kiểm tra `--agent PO`, và comment là bằng chứng.
  - Claim cũ chưa có khóa (trước #1673): issue đã `in-progress`/`in-review` mà chưa có khóa thì `board.mjs` từ chối, vì có thể là claim của session khác cùng nickname. Session đã claim nó chạy lại với `--adopt`; session khác chỉ được `--take-over` sau bàn giao hoặc khi JOY giao.
  - Worktree tạo từ `dev` trước khi #1673 merge có `board.mjs` cũ, không lấy khóa: merge `origin/dev` vào nhánh trước khi chạy `board.mjs`.

  ```bash
  # Nickname của Agent hiện tại
  agentNick="Crawl"
  agentLabel="agent:$(printf '%s' "$agentNick" | tr '[:upper:]' '[:lower:]')"
  gh label create "$agentLabel" -R DOS/Rate --color "D93F0B" --description "Claimed by Agent: $agentNick" --force

  # 1. Cập nhật nhãn Issue (status:in-progress + agent:<nick>) & comment ghi danh bằng Tiếng Anh
  gh issue edit <ISSUE_NUMBER> -R DOS/Rate --remove-label "status:ready" --add-label "status:in-progress,$agentLabel" --add-assignee "@me"
  gh issue comment <ISSUE_NUMBER> -R DOS/Rate --body "🤖 **[Agent: $agentNick]** Claimed this issue (Status: Ready -> In Progress)."

  # 2. BẮT BUỘC cập nhật cột Status VÀ trường Agent trên bảng GitHub Project #9
  # Project ID: PVT_kwDOA388Vc4Bm5Ml | Field Status: PVTSSF_lADOA388Vc4Bm5MlzhlgSt8 | Field Agent: PVTF_lADOA388Vc4Bm5MlzhlqBH8
  # Status Option IDs: Backlog=f75ad846 | Ready=e18bf179 | In progress=47fc9ee4 | In review=aba860b9 | Done=98236657
  # Tra item từ phía issue: `gh project item-list` mặc định chỉ trả 30 trong hơn 300 item của Project #9 nên không thấy issue mới (`$itemId` rỗng, cập nhật board thất bại âm thầm).
  itemId=$(gh api graphql -F n=<ISSUE_NUMBER> -f query='query($n: Int!) { repository(owner: "DOS", name: "Rate") { issue(number: $n) { projectItems(first: 10) { nodes { id project { number } } } } } }' --jq '.data.repository.issue.projectItems.nodes[] | select(.project.number == 9) | .id')
  gh project item-edit --project-id PVT_kwDOA388Vc4Bm5Ml --id "$itemId" --field-id PVTSSF_lADOA388Vc4Bm5MlzhlgSt8 --single-select-option-id 47fc9ee4
  gh project item-edit --project-id PVT_kwDOA388Vc4Bm5Ml --id "$itemId" --field-id PVTF_lADOA388Vc4Bm5MlzhlqBH8 --text "$agentNick"
  ```

- **Check bắt buộc `task-claim`:** ruleset `dev-task-claim` chặn merge PR vào `dev` cho tới khi **mỗi** issue mà PR sẽ đóng (từ khóa `Closes`/`Fixes`/`Resolves #N` hoặc liên kết thủ công) có nhãn `agent:<nick>`, `status:in-progress` hoặc `status:in-review`, **và khóa `refs/claims/<n>` do đúng claimant mà PR khai báo giữ**. PR khai báo claimant trên một dòng riêng trong mô tả: `Claimant: <tool>:<session id>` (đúng chuỗi `board.mjs` in ra). PR mở trước `2026-11-15T17:04:00Z` (hằng `LOCK_REQUIRED_SINCE`) được giữ luật cũ chỉ xét nhãn, để PR đang mở không bị chặn; nếu PR đó có khai báo claimant thì khóa (nếu có) vẫn phải khớp. PR của Dependabot được miễn; PR không đóng issue nào thì pass. Khi issue được thêm hoặc gỡ nhãn `agent:*`/`status:*`, hoặc `board.mjs` đổi khóa, check của các PR liên quan tự chạy lại; sửa mô tả PR cũng chạy lại check, hoặc chạy `gh run rerun <run-id> -R DOS/Rate`. Nguồn: `.github/workflows/task-claim.yml`, `.github/workflows/task-claim-revalidate.yml`, `scripts/task-claim-check.mjs`, `scripts/claim-lock.mjs`, `scripts/ops/lock.mjs`.

### Bước 2: Cập nhật trạng thái khi hoàn thành (`In Review` / `Done`)

Sau khi code xong, chạy pass toàn bộ bài test/build và qua bước review. Chuyển trạng thái bằng `node scripts/ops/board.mjs <ISSUE_NUMBER> --status in-review|done --agent $agentNick` để khóa claim được giữ (`in-review`) hoặc nhả (`done`) đúng; các lệnh `gh` dưới đây chỉ là phần nhãn và board tương ứng:

- **Trường hợp đang mở PR chờ CI / Reviewer tự động (`In Review`):**
  ```bash
  gh issue edit <ISSUE_NUMBER> -R DOS/Rate --remove-label "status:in-progress" --add-label "status:in-review"
  gh issue comment <ISSUE_NUMBER> -R DOS/Rate --body "🔍 **[Agent: $agentNick]** Implementation complete and tests passing. Moving status to In Review (Commit/PR: <SHA/URL>)."
  itemId=$(gh api graphql -F n=<ISSUE_NUMBER> -f query='query($n: Int!) { repository(owner: "DOS", name: "Rate") { issue(number: $n) { projectItems(first: 10) { nodes { id project { number } } } } } }' --jq '.data.repository.issue.projectItems.nodes[] | select(.project.number == 9) | .id')
  gh project item-edit --project-id PVT_kwDOA388Vc4Bm5Ml --id "$itemId" --field-id PVTSSF_lADOA388Vc4Bm5MlzhlgSt8 --single-select-option-id aba860b9
  ```
- **Trường hợp đã hoàn tất & merge xong (`Done`):**
  ```bash
  gh issue edit <ISSUE_NUMBER> -R DOS/Rate --remove-label "status:in-progress,status:in-review" --add-label "status:done"
  gh issue close <ISSUE_NUMBER> -R DOS/Rate --comment "✅ **[Agent: $agentNick]** Completed in commit <SHA> (Status -> Done)."
  itemId=$(gh api graphql -F n=<ISSUE_NUMBER> -f query='query($n: Int!) { repository(owner: "DOS", name: "Rate") { issue(number: $n) { projectItems(first: 10) { nodes { id project { number } } } } } }' --jq '.data.repository.issue.projectItems.nodes[] | select(.project.number == 9) | .id')
  gh project item-edit --project-id PVT_kwDOA388Vc4Bm5Ml --id "$itemId" --field-id PVTSSF_lADOA388Vc4Bm5MlzhlgSt8 --single-select-option-id 98236657
  ```

---

## 2. Ranh Giới Kiến Trúc Open-Core 2 Repositories (CỰC KỲ QUAN TRỌNG)

Hệ thống Rate được tách thành **2 repositories riêng biệt** (và dùng chung DB với **`DOS/DOS.Me`**):

| Repository                                                      |         Độ riêng tư         | Đường dẫn Local            | Những gì ĐƯỢC PHÉP đặt tại đây                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| :-------------------------------------------------------------- | :-------------------------: | :------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **[`DOS/Rate`](https://github.com/DOS/Rate)**                   |  🌍 **Public (Open-Core)**  | `~/Projects/Rate`          | • **`apps/web`**: Giao diện Next.js 16.3.8 (`rate.vn`), i18n (`vi`, `en`), Server Data Layer (`src/server/rate/`) & REST API v1 (`src/app/api/v1/rate/`)<br/>• **`apps/extension`**: Giao diện Browser Extension MV3 minh bạch<br/>• **`packages/shared-data`**: Zod Schema 10 nhóm thông số (`specs.schema.ts`)<br/>• **`apps/importer`**: Bộ não chuẩn hóa & chấm điểm công khai (`types.ts`, `product-normalizer.ts`, `entity-matcher.ts`, `ai-spec-enricher.ts`, `ai-review-analyzer.ts`, `shopee-to-supabase.ts`)<br/>• **`supabase/migrations`**: Bản sao tham chiếu schema `rate` cho Open-Core (**KHÔNG chạy `db push` hay MCP `apply_migration` từ đây**) |
| **[`DOS/Rate-Services`](https://github.com/DOS/Rate-Services)** | 🔒 **Private (Enterprise)** | `~/Projects/Rate-Services` | • **Anti-Detect Scrapers**: `shopee-scraper.ts`, `shopee-search-scraper.ts`, `sniff-search-api.ts`<br/>• **Bypass & Proxy**: `shopee-captcha-solver.ts` (giải Captcha), `proxy-manager.ts` (`mproxy.vn`)<br/>• **Queue Workers**: `queue-worker.ts`, `crawl-smartphones-with-proxy.ts`<br/>• **GitHub Actions Cron**: `.github/workflows/scheduled-crawler.yml`                                                                                                                                                                                                                                                                                                          |
| **[`DOS/DOS.Me`](https://github.com/DOS/DOS.Me)**               |  🔒 **Sole DB Authority**   | `~/Projects/DOS.Me`        | • **`supabase/migrations/`**: Nơi **DUY NHẤT** được phép chứa migration chính thức và chạy CI deploy (`preview -> beta -> prod`) lên Supabase `gulptwduchsjcsbndmua`.<br/>• **Self-Serve PR Gatekeeper (`DOS/DOS.Me#3084`, `#3083`):** Tác giả repo ngoài có thể mở PR `rate.*` trực tiếp vào `DOS/DOS.Me` `dev` (claimed issue, timestamp tăng dần `> origin/dev` max, `D-041` critical review, `-- replay-migration: <filename>.sql` trong `supabase/tests/database/<name>.test.sql` cho `scripts/ci/replay-autodiscovery.mjs`, 0 sửa shared workflow, xanh `Protect dev` CI + `dos[bot]`). **CẤM** `gh pr merge` / `--auto`: chỉ **`DOS.Me Product Owner`** được merge qua SHA-bound `PO acceptance` và promote `dev -> main` (Mục 0.1). |

> ⚠️ **CẤM TUYỆT ĐỐI:** Không bao giờ commit code giải Captcha, xoay Proxy, sniff API nội bộ của sàn, hoặc khoá bí mật (`SUPABASE_SECRET_KEY`, `AI_API_KEY`, `MPROXY_*`) vào `DOS/Rate`.

> 🔗 **Engine dùng chung:** `DOS/Rate-Services` lấy `@repo/crawlers` (`apps/importer`) và `@repo/shared-data` (`packages/shared-data`) từ repo này qua git submodule `vendor/rate` (pnpm workspace). Module mới cần dùng bên đó thì thêm subpath vào `exports` của `apps/importer/package.json` và vào `test:dist`.

---

## 3. Kiến Trúc Kỹ Thuật Cốt Lõi & 4-Layer Backend (Zero-Strapi 2026)

- **Bỏ hoàn toàn Strapi CMS & Splink Python:** Không sử dụng hay khởi tạo lại các thành phần Strapi cũ.
- **Chuẩn Ngôn Ngữ & Công Cụ (Ecosystem Standard 2026):**
  - **TypeScript `^7.0.2`** (`strict: true`, `ignoreBuildErrors: false`), **Node.js >= 22 (v26 LTS)**, **pnpm `10.x`**, **Turborepo `^2.10.12`**.
- **Kiến Trúc 4 Tầng Backend (4-Layer Composable Backend Architecture):**
  1. **Layer 1 - Web BFF & REST API v1 (`apps/web`):**
     - **Server Data Layer (`apps/web/src/server/rate/`):** Tầng truy vấn Server-only bọc `React.cache()` chống trùng lặp request giữa `generateMetadata()` và React Server Components (`page.tsx`).
     - **JSON REST API v1 (`apps/web/src/app/api/v1/rate/*` & `/api/reviews/[id]/vote`):** Cung cấp REST API chuẩn (`GET /api/v1/rate/products`, `GET /api/v1/rate/products/[slug]`, `POST /api/reviews/[id]/vote`) phục vụ cả Web Client islands lẫn Browser Extension Manifest V3.
  2. **Layer 2 - Open-Core Intelligence & Normalization Service (`apps/importer` + `packages/shared-data`):**
     - `packages/shared-data/src/schemas/specs.schema.ts`: Chuẩn **10 Field Groups** bằng Zod (`^3.25.76`), kết hợp cấu trúc sạch của **PhoneArena** (tách riêng `main_camera`, `second_camera`, `third_camera`, `fourth_camera`, `front_camera`) và độ sâu kỹ thuật của **GSMArena**.
     - `apps/importer/src/shopee/*`: `ProductNormalizer`, `EntityMatcher` (Dedupe 3 tầng: `model_key` -> `pg_trgm` -> LLM), `AiSpecEnricher`, `AiReviewAnalyzer`, `ShopeeToSupabasePipeline`.
     - **AI Provider-Agnostic:** Hỗ trợ chuẩn OpenAI-compatible (`dos-ai` gateway `api.dos.ai` / vLLM Qwen, `openai`, `gemini`, `deepseek`, `groq`, `openrouter`, `ollama`) qua `AI_PROVIDER`, `AI_API_KEY`, `AI_BASE_URL`, `AI_MODEL`.
  3. **Layer 3 - Private Anti-Detect Scraper & Queue Worker Service (`DOS/Rate-Services`):**
     - Playwright Stealth, xoay IP `mproxy.vn`, giải Slider Captcha, và `queue-worker.ts` xử lý hàng đợi bất đồng bộ qua cơ chế khóa nguyên tử PostgreSQL `FOR UPDATE SKIP LOCKED`.
  4. **Layer 4 - Database, Atomic Queue & In-DB Trigger Engine (`Supabase Cloud PostgreSQL 17` - `rate` schema):**
     - `rate.master_products`: Sản phẩm gốc chuẩn hóa (`model_key` duy nhất, `specifications` JSONB 10 nhóm, `key_specs`).
     - `rate.products`: Gian hàng/Listing từ các sàn liên kết qua `cluster_id`.
     - `rate.price_history`: Lịch sử giá chống trùng theo `observation_id`.
     - `rate.reviews`, `rate.review_flags`, `rate.review_votes`: Đánh giá người dùng, phân tích seeding bằng AI, bình chọn/báo cáo theo từng người dùng, và trigger `SECURITY DEFINER` tự động tính điểm.

---

## 4. Lệnh Kiểm Thử & Build Thường Dùng

```bash
# Tại ~/Projects/Rate (Monorepo dùng pnpm + TypeScript 7.0.2)
pnpm --filter @repo/shared-data build
pnpm --filter @repo/crawlers build
pnpm --filter @repo/crawlers exec tsx src/shopee/test-ai-enricher.ts
pnpm --filter @repo/crawlers exec tsx src/shopee/test-review-analyzer.ts
pnpm --filter @repo/web typecheck
pnpm --filter @repo/web build

pnpm --filter @repo/crawlers test:dist

# Tại ~/Projects/Rate-Services (pnpm workspace + submodule vendor/rate)
git submodule update --init
pnpm install
pnpm build
pnpm test:enricher
```

**Giới hạn Playwright trên máy local (DOS/Rate#2010, bắt buộc với mọi agent: Claude, Antigravity, Qwen, Codex):**

- Tối đa 2 worker: cấu hình e2e đã mặc định `workers: 2` và tắt `fullyParallel` khi không chạy trên CI. Không truyền `--workers` lớn hơn 2, không dùng `--fully-parallel`. Biến `PW_WORKERS` chỉ hạ xuống 1 được, giá trị lớn hơn 2 bị kẹp về 2.
- Chỉ một bộ Playwright chạy tại một thời điểm trên cả máy, tính chung mọi worktree. Trước khi chạy, kiểm tra `pgrep -fl "playwright|chrome-headless-shell"`; nếu worktree khác đang chạy thì chờ, không chạy song song.
- Ưu tiên CI (`E2E (Playwright)` trên PR) cho toàn bộ bộ e2e. Ở local chỉ chạy spec liên quan tới thay đổi.
- Chạy xong phải tắt `next-server` và các trình duyệt mình đã mở.

---

## 5. Review PR: Mức Độ Finding (P0-P3) & Quy Tắc Hội Tụ

Mỗi finding khi review (subagent fresh-context, bot, hoặc người) phải được gắn một mức độ:

| Mức    | Định nghĩa                                                                                                                |
| :----- | :------------------------------------------------------------------------------------------------------------------------ |
| **P0** | Gây sập dịch vụ, mất dữ liệu, xâm phạm bảo mật, hoặc dịch chuyển tiền sai trong luồng sử dụng bình thường.                |
| **P1** | Lỗi đúng/sai trên luồng bình thường, hoặc lỗi về bảo mật / phân quyền / tiền / credential / dữ liệu chưa tới mức P0.      |
| **P2** | Lỗi ở edge case, hoặc lỗi có cách né (workaround), nằm ngoài các vùng bảo mật / phân quyền / tiền / credential / dữ liệu. |
| **P3** | Câu chữ, style, đặt tên.                                                                                                  |

**Quy tắc hội tụ (nhẹ):**

- **Vòng 1:** Sửa các finding hợp lý ở mọi mức.
- **Từ vòng 2 trở đi:** Trong PR hiện tại chỉ sửa P0/P1, mọi finding về bảo mật hoặc dữ liệu, lỗi trong hành vi mà chính PR này thêm vào, và required check đang đỏ. Các P2/P3 còn lại gom vào **một** issue follow-up duy nhất; trả lời từng thread kèm link issue đó rồi resolve thread.
- Một lượt review của bot bị rate-limit, bị bỏ qua (skipped) hoặc không có nội dung **không phải là review**. Không chờ và không tính là đã review.
- Cổng review thật sự là **review bằng subagent fresh-context** (Mục 0.2). Các required check `Typecheck & Build Monorepo`, `E2E (Playwright)` và `Secret scan (gitleaks)` phải xanh trước khi merge (ruleset `dev-main-light` trên `dev` và `main`: chặn xóa nhánh và force-push, không yêu cầu approval). Riêng `main` có thêm ruleset `main-release`: bắt buộc qua PR, chỉ cho merge commit, và phải xanh thêm `PR into main comes from dev` và `main must not lead dev` (Mục 0.6).
- **Quy tắc local `codex review` (`D-041`, JOY duyệt ngày 2026-12-14):**
  - Dùng `gpt-6.3-astra` ở mức `-c model_reasoning_effort=xhigh` (giữ nguyên `subagent_effort: high` cho các in-process subagent).
  - Chỉ chạy **1 lượt duy nhất trước khi mở PR** cho: (a) PR rủi ro cao / `critical` / đường dẫn bảo vệ (bảo mật, auth, phân quyền, tiền/billing/giá/chấm điểm/ledger, schema/migration DB, cấu hình CI/deploy/release, quy tắc bắt buộc), (b) PR promote lên Production (`dev -> main`, `--base origin/main`), và (c) tài liệu thiết kế/spec/plan/ADR/runbook liên quan tới production, bảo mật, billing/giá hoặc release.
  - **Bỏ qua local `codex review`** ở PR bình thường (`standard`) và PR chỉ sửa docs thông thường (dùng subagent fresh-context + GitHub PR bots).
  - Khi cần chạy local `codex review`, khởi chạy **song song cùng lúc** với subagent fresh-context trên cùng commit diff trước khi mở PR, rồi gộp và sửa dứt điểm mọi finding đã xác minh trong 1 đợt trước khi mở PR.
  - **Không chạy lại** full-branch `codex review` ở các commit sửa lỗi sau khi đã mở PR, trừ khi phạm vi rủi ro cao thay đổi đáng kể (các vòng sửa chỉ review delta qua subagent fresh-context + GitHub PR bots). Nếu hết hạn mức tuần OpenAI Pro hoặc thiếu CLI, ghi rõ một lần trong PR và chuyển ngay sang fallback subagent fresh-context, không lặp lại retry. Giữ nguyên mọi cổng CI, `task-claim`, ruleset và yêu cầu resolve 100% review thread.

---

## 6. Product Owner (PO) Và Session Con

> ⚠️ **BẮT BUỘC: PO nạp skill `product-owner` TRƯỚC mọi thao tác khác.** Một session là PO khi tiêu đề có "Product Owner" hoặc khi JOY giao session làm PO của Rate Core hay Rate Services. Việc đầu tiên của PO là đọc và làm theo **toàn bộ** [`.claude/skills/product-owner/SKILL.md`](./.claude/skills/product-owner/SKILL.md), trước khi đọc board, mở session con hay trả lời JOY:
>
> - **Claude Code:** gọi skill `product-owner` (công cụ `Skill`).
> - **Công cụ không có bộ nạp skill (Codex, Antigravity, Cursor, ...):** đọc thẳng file đó.
> - **Đọc lại skill sau mỗi lần context bị reset, bị tóm tắt (compact) hoặc session được resume.** Brief hay trí nhớ của chính session không thay cho skill.
> - **Session con** (do PO mở) đọc Mục 6 này và các phần dành cho session con trong skill: "Starting a sub-session", "Review gate", "Coordinating", "Stop lines".
>
> Bài học 2026-10-27: session PO của Rate Core chạy nhiều giờ mà không nạp skill, chỉ biết quy tắc qua brief của chính nó, và hỏi JOY quá nhiều.

JOY có thể giao một session (Claude Desktop, Qwen Code Desktop, hoặc Antigravity) làm **Product Owner (PO)** cho một line: **Rate Core** (issue của `DOS/Rate`) hoặc **Rate Services** (issue của `DOS/Rate-Services`). PO điều phối backlog, mở session con cho từng issue, trả lời câu hỏi của chúng và chỉ mang quyết định thật sự lên JOY. Toàn bộ quy trình nằm trong skill [`.claude/skills/product-owner/SKILL.md`](./.claude/skills/product-owner/SKILL.md) (và [`docs/product-owner-config.md`](./docs/product-owner-config.md) cho plugin `cc-po`); skill dùng lại giao thức claim ở Mục 1 (`agent:<nick>`, `status:*`, khóa `refs/claims/<n>` theo claimant, `board.mjs`, check `task-claim`), không thêm giao thức claim thứ hai.

Quy tắc cho chính các PO:

- **Nhiều PO song song trên cùng repo (#1673, #1805):** JOY có thể chạy các PO song song trên cùng repo trong Claude Code (`po:claude`), Qwen Code Desktop (`po:qwen`), và Antigravity (`po:antigravity`). Nhãn `po:claude`, `po:qwen`, và `po:antigravity` cho biết PO nào điều phối issue. Mỗi PO chỉ giao issue mang nhãn của mình hoặc chưa có nhãn `po:*`, và gắn nhãn của mình khi giao (ví dụ `gh issue edit <n> -R DOS/Rate --add-label po:claude`). `board.mjs` tự thêm nhãn line theo claimant khi claim, và từ chối issue mang nhãn `po:*` của PO khác nếu không có `--take-over` (chỉ khi JOY giao). Claimant của công cụ không chạy PO (ví dụ `codex:...`) không được thêm nhãn `po:*` và không bị chặn theo line; agent đó vẫn phải tôn trọng nhãn `po:*` theo quy tắc này. Session con của PO Claude Code dùng claimant `claude:<session id>`, của PO Qwen dùng `qwen:<session id>`, của PO Antigravity dùng `antigravity:<conversation id>`.
- **Trạng thái PO tách riêng:** mỗi PO có file trạng thái và check-in riêng theo công cụ và theo line (`po-state.claude.md`, `po-state.qwen.md`, hoặc file `*-antigravity-po-checkin.md` theo từng line trong `~/.claude/po-state/` cho PO Antigravity: `dos-rate-core-antigravity-po-checkin.md` cho Rate Core, `dos-rate-services-services-antigravity-po-checkin.md` cho Rate Services), đặt **ngoài repo** (trong thư mục ghi chú hoặc `po-state` riêng của chính PO đó), không bao giờ commit, và không bao giờ ghi vào file của PO khác hay line khác.
- **Chỉ PO được phép promote:** `promote.mjs` (`dev` -> `main`) và `verify-live.mjs` sau đó do PO Claude Code chạy (hoặc PO Antigravity khi PO Claude hết quota / được JOY giao, truyền `--claimant antigravity:<conversation id>`, #1849). PO Qwen (hoặc PO Antigravity khi chưa failover và chưa được JOY giao) cần promote thì nhắn PO đang giữ quyền promote (qua JOY nếu không nhắn trực tiếp được), không tự chạy. `promote.mjs` từ chối chạy khi claimant của session không phải `claude:` hay `antigravity:`, hoặc không xác định được (#1675, #1849). Đây là rào chắn chống nhầm, không phải phân quyền: claimant có thể truyền qua `--claimant`.

Khi một session do PO mở (session con), các quy tắc sau thay đổi so với Mục 0 và Mục 1:

- **Báo cáo cho PO, không hỏi JOY:** session con chỉ làm issue trong brief (vòng lặp backlog của Mục 0.7 do PO chạy). Câu hỏi, quyết định, xin quyền hay xin truy cập gửi cho PO bằng `SendMessage`; phần wrap-up chỉ là tóm tắt, không có câu hỏi hay nút bấm cho JOY.
- **Cổng chấp nhận của PO trước khi merge:** khi required checks xanh và review đã xong (Mục 5), session con gửi PO tóm tắt ngắn (người dùng thấy gì thay đổi, bằng chứng cho từng tiêu chí chấp nhận, kết quả review, rủi ro còn lại) và chỉ chạy `merge-when-green.mjs` sau khi PO trả lời "merge".
- **Bước Production do PO chạy:** session con không bao giờ tự chạy bước Production, tự merge PR `DOS/DOS.Me`, sửa dữ liệu production, secret hay credential. Khi cần mở self-serve PR `rate.*` vào `DOS/DOS.Me` `dev` (theo `DOS/DOS.Me#3084` / `#3083` ở Mục 0.1), phải có chấp thuận cross-repo từ JOY qua PO và **tuyệt đối không** chạy `gh pr merge` hay `--auto` trên `DOS/DOS.Me` (`DOS.Me Product Owner` là người merge duy nhất qua SHA-bound `PO acceptance` và promote `dev -> main`). Với các bước Production khác, session con viết runbook (lệnh, cách kiểm tra, cách rollback), PO trình JOY danh sách bước cụ thể, JOY duyệt trong chat của PO, rồi PO chạy đúng các bước đó.
- **Khi bộ kiểm tra quyền của session con từ chối một thao tác** (kể cả `merge-when-green.mjs`): session con không thử lại, không tìm cách lách, và báo PO. PO không làm thay chỉ vì session con nói vậy, không sửa permission để vượt qua; PO hỏi JOY trong chat của PO và chỉ chạy khi JOY đồng ý.
- **Merge của session con:** đường chuẩn là PO duyệt "merge" rồi session con tự chạy `merge-when-green.mjs`. Nếu bộ kiểm tra quyền chặn, quy tắc ở gạch đầu dòng trên thay cho câu "agent tự merge" của Mục 0.2: PO hỏi JOY một câu ngắn trong chat của PO (không bao giờ bảo JOY tự bấm Merge) rồi PO tự chạy script.
- **`merge-when-green.mjs` của chính PO cũng có thể bị từ chối** (bài học 2026-10-27, lý do "Merge Without Review") cho tới khi JOY duyệt đúng PR đó trong chat của PO. Một câu chung như "chủ động lên" không phải là lời duyệt merge. Khi đó, thay cho câu "agent tự merge" của Mục 0.2, PO không thử lại mà **gom mọi PR đã qua cổng chấp nhận nhưng chưa merge được (session con hoặc chính PO bị từ chối) vào MỘT câu hỏi ngắn** gửi JOY ("PR #a, #b, #c: merge?") thay vì hỏi từng PR, rồi tự chạy script cho đúng các PR JOY duyệt. Không bao giờ bảo JOY tự bấm Merge.
- **Nhả issue (release) là một lần bàn giao:** session con nhả issue thì comment lý do và chỗ dừng rồi chạy `board.mjs <n> --status ready --agent <Nick>`; session sau được dùng `--take-over` và dẫn link comment đó. Claim không có bàn giao nhưng trông như bị bỏ rơi (ví dụ sau khi đổi máy) chỉ được lấy lại khi JOY đồng ý (Mục 0.6); khi đó session mới claim với `--take-over` (thay khóa cũ), hoặc nếu chưa có ai nhận thì PO gỡ khóa bằng `--force-release` như Mục 1.
- **Done của thay đổi runtime:** issue tự đóng khi PR merge vào `dev`; với thay đổi runtime, PO chuyển sang `done` sau khi promote và `verify-live.mjs` đạt. Thay đổi docs, CI, tooling thì `done` ngay khi merge.
- PR promote `dev` -> `main` vẫn theo đợt như Mục 0.2, do PO Claude Code (hoặc PO Antigravity khi failover quota / JOY giao) chạy (xem "Chỉ PO được phép promote" ở trên), không do session con.
- **Rate Services khác Rate Core:** `DOS/Rate-Services` không có nhánh `dev`, không có check `task-claim` và không có `scripts/ops/`; PR vào `main`, và `board.mjs`/`merge-when-green.mjs` chạy từ checkout `DOS/Rate` với `--repo DOS/Rate-Services`. Chi tiết trong skill.
