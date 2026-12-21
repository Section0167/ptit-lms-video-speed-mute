# PTIT LMS Video Speed & Mute

Extension trình duyệt **Manifest V3** (tương thích Chrome, Edge, Brave, Thorium và các trình duyệt nhân Chromium) giúp tăng tốc phát video bài giảng trên **PTIT LMS (`lms.ptit.edu.vn`)** lên tối đa **16.0x**, tắt tiếng 2 lớp hoàn toàn (0 âm thanh), tự động chọn chất lượng video thấp nhất để tải đệm nhanh hơn, tự điều chỉnh tốc độ chống ngắt quãng (`antiStutter`) và **1 bấm tự chạy hết chuỗi Video + Slide/Tài liệu xen kẽ** (tự động dừng an toàn khi gặp Quiz/SCORM/Coding).

---

## Mục lục

- [Tính năng chính](#tính-năng-chính)
- [Cấu trúc thư mục](#cấu-trúc-thư-mục)
- [Cài đặt (Load Unpacked)](#cài-đặt-load-unpacked)
- [Hướng dẫn sử dụng](#hướng-dẫn-sử-dụng)
  - [Bảng điều khiển Popup](#bảng-điều-khiển-popup)
  - [Phím tắt nhanh](#phím-tắt-nhanh)
  - [Cơ chế chạy chuỗi Video + Slide](#cơ-chế-chạy-chuỗi-video--slide)
  - [Cơ chế chống ngắt quãng (Anti-Stutter)](#cơ-chế-chống-ngắt-quãng-anti-stutter)
- [Quyền truy cập & quyền riêng tư](#quyền-truy-cập--quyền-riêng-tư)
- [Câu hỏi thường gặp & xử lý sự cố](#câu-hỏi-thường-gặp--xử-lý-sự-cố)

---

## Tính năng chính

- **Tua tốc độ lên tới 16.0x (mức trần của Chromium):** Hỗ trợ chỉnh mượt từ `0.25x` đến `16.0x` (bước nhảy `0.25x`) cùng các nút chọn nhanh `1x`, `2x`, `4x`, `8x`, `12x`, `16x Max`. Nếu codec hoặc trình duyệt từ chối tốc độ cao (`DOMException`), hàm `applyPlaybackRateSafe` tự hạ bậc an toàn theo thứ tự `target → 16 → 12 → 8 → 4 → 2 → 1`.
- **1 bấm chạy hết chuỗi Video + Slide (`▶ Chạy chuỗi Video + Slide`):**
  - Bật ngay tốc độ tối đa, tắt tiếng 2 lớp và giảm chất lượng thấp nhất.
  - Khi video phát xong, chờ PTIT LMS ghi nhận dấu tích hoàn thành và mở khóa bài tiếp theo rồi tự chuyển bài.
  - **Tự xử lý bài Slide / PDF / Tài liệu đọc xen kẽ:** Tự cuộn lần lượt từng trang PDF (kích hoạt `IntersectionObserver`) hoặc cuộn hết tài liệu HTML để hệ thống ghi nhận hoàn thành rồi chuyển tiếp sang video kế tiếp.
  - **Tự dừng an toàn** khi gặp bài trắc nghiệm (`quiz`), `scorm`, `coding`, `lti` hoặc loại bài không xác định — không bao giờ tự thao tác vào bài kiểm tra.
- **Tắt tiếng 2 lớp chống lọt âm thanh:**
  - Lớp 1 (DOM): ép `muted = true`, `defaultMuted = true`, `volume = 0`, `preservesPitch = false` trên phần tử `<video>` / `<audio>` kể cả trong `iframe`.
  - Lớp 2 (Tab): gọi `chrome.tabs.update(tabId, { muted: true })` từ Service Worker.
- **Tự chọn chất lượng thấp nhất (`lowestQuality`):** Tự phát hiện danh sách độ phân giải của Plyr/HLS.js, H5P, Video.js (bỏ qua mục `Auto`, `Speed`, mục bị vô hiệu hóa) và chọn độ phân giải thấp nhất có sẵn (`240p`, `360p`...) giúp tải buffer nhanh gấp nhiều lần khi tua ở `16x`.
- **Chống ngắt quãng thông minh (`antiStutter`):** Theo dõi vùng đệm `video.buffered`, `readyState` và sự kiện `waiting`/`stalled`. Khi mạng đệm không kịp, tự hạ tốc độ có kiểm soát để tránh đứng hình hoặc bị player giật ngược về `maxWatchedTime`, sau đó tự tăng lại `16.0x` khi đệm đầy.
- **Khóa tốc độ (`lockSettings`):** Chặn player của LMS tự reset tốc độ về `1.0x` khi chuyển bài hoặc tải lại nguồn phát.
- **Thanh điều khiển nổi (HUD) & Quét đa khung (`all_frames`):** Chạy xuyên suốt `iframe` (kể cả `about:blank` / fallback origin), đồng bộ cấu hình trực tiếp giữa Popup, Service Worker và tất cả frame đang mở.
- **Giới hạn theo tên miền:** Mặc định chỉ kích hoạt trên `lms.ptit.edu.vn` và `*.ptit.edu.vn`; có thể bật/tắt thủ công cho tên miền khác ngay trong Popup.

---

## Cấu trúc thư mục

```text
ptit-lms-video-speed-mute/
├── extension/                  # Thư mục nạp trực tiếp vào trình duyệt (Load unpacked)
│   ├── manifest.json           # Cấu hình Manifest V3 (v1.1.0)
│   ├── shared.js               # Hằng số, cấu hình mặc định, phân loại bài học, anti-stutter & quality picker
│   ├── background.js           # Service Worker quản lý storage, tab mute và điều phối thông điệp
│   ├── content.js              # Content script chạy ở mọi frame: điều khiển player, HUD, chain runner, PDF/slide scroll
│   ├── popup.html              # Giao diện popup mở từ thanh công cụ trình duyệt
│   ├── popup.css               # Kiểu giao diện popup
│   ├── popup.js                # Logic popup: telemetry trực tiếp, preset tốc độ, các công tắc & bật/tắt host
│   └── icons/
│       ├── icon16.png
│       ├── icon48.png
│       └── icon128.png
├── .gitignore
└── README.md
```

---

## Cài đặt (Load Unpacked)

### Cách 1: Tải bản đóng gói sẵn từ mục Releases
1. Vào mục **Releases** của repo, tải tệp **`PTIT-LMS-Video-Speed-Mute-v1.1.0.zip`** và giải nén ra một thư mục cố định (không xóa sau khi cài).
2. Mở trình duyệt Chromium (Chrome, Edge, Brave, Thorium) và truy cập `chrome://extensions`.
3. Bật công tắc **Developer mode** (Chế độ dành cho nhà phát triển) ở góc trên bên phải.
4. Nhấn **Load unpacked** (Tải tiện ích đã giải nén) và chọn thư mục **`PTIT-LMS-Video-Speed-Mute`** vừa giải nén.

### Cách 2: Cài trực tiếp từ mã nguồn
1. Clone hoặc tải repo về máy.
2. Vào `chrome://extensions`, bật **Developer mode**, nhấn **Load unpacked** và chọn thư mục **`extension/`**.

> **Cập nhật phiên bản mới:** Ghi đè thư mục đã giải nén, mở `chrome://extensions`, nhấn **Reload (`↻`)** trên thẻ **PTIT LMS Video Speed & Mute**, rồi tải lại tab `lms.ptit.edu.vn`.

---

## Hướng dẫn sử dụng

### Bảng điều khiển Popup

Khi mở Popup trên tab đang học, giao diện hiển thị:

1. **Thanh thông số trực tiếp (Telemetry):**
   - **Video tìm thấy:** tổng số phần tử media phát hiện được (kể cả trong `iframe`).
   - **Tốc độ · Chất lượng:** tốc độ đang áp dụng thực tế và độ phân giải hiện tại.
   - **Âm thanh:** trạng thái tắt tiếng của video và tab.
2. **Nút chạy chuỗi (`▶ Chạy chuỗi Video + Slide (16x · 0 tiếng)`):** kích hoạt hoặc dừng chế độ tự chạy liên hoàn.
3. **Các tùy chọn cấu hình (lưu cục bộ trong `chrome.storage.local` dưới khóa `lmsSpeedConfig`):**

| Khóa cấu hình | Mặc định | Mô tả |
|---|---|---|
| `enabled` | `true` | Công tắc tổng bật/tắt tua nhanh & tắt tiếng |
| `playbackRate` | `16.0` | Tốc độ phát mục tiêu (`0.25` – `16.0`) |
| `muteVideo` | `true` | Tắt tiếng phần tử `<video>` (`muted = true`, `volume = 0`) |
| `muteTab` | `true` | Tắt tiếng toàn bộ tab trình duyệt |
| `lockSettings` | `true` | Khóa tốc độ, chống player reset về `1x` |
| `autoPlay` | `true` | Tự bấm phát khi chuyển sang bài học mới |
| `autoNext` | `false` | Tự chuyển sang bài tiếp theo khi hoàn thành (tự bật khi chạy chuỗi) |
| `autoSlides` | `true` | Tự cuộn/lướt các bài Slide, PDF, Tài liệu xen giữa các video |
| `lowestQuality` | `true` | Tự chọn độ phân giải thấp nhất có sẵn trên player |
| `antiStutter` | `true` | Tự hạ/tăng tốc độ theo lượng buffer để chống đứng hình |
| `showHud` | `true` | Hiển thị thanh điều khiển nổi (HUD) trên trang bài giảng |
| `enabledHosts` | `['lms.ptit.edu.vn', '*.ptit.edu.vn']` | Danh sách tên miền được kích hoạt |
| `disabledHosts` | `[]` | Danh sách tên miền bị tắt tường minh (ưu tiên cao hơn `enabledHosts`) |

4. **Nút thao tác nhanh:**
   - **Áp dụng ngay (Quét iframe):** ép đồng bộ lại toàn bộ frame ngay lập tức.
   - **Bật / Tắt cho `<tên miền>`:** thêm hoặc gỡ tên miền hiện tại khỏi danh sách cho phép.
   - **Kiểm tra cập nhật:** đối chiếu phiên bản hiện tại với bản phát hành mới nhất trên GitHub Releases (`Section0167/ptit-lms-video-speed-mute`) và mở liên kết tải trực tiếp gói ZIP mới khi có bản cập nhật.

### Phím tắt nhanh

Hoạt động trực tiếp trên trang bài giảng khi extension đang bật cho tên miền đó:

| Phím tắt | Tác dụng |
|---|---|
| `Alt + Shift + N` | Bật / dừng chế độ **Chạy chuỗi Video + Slide** |
| `Alt + Shift + 0` | Đặt tốc độ **16.0x** |
| `Alt + Shift + 8` | Đặt tốc độ **8.0x** |
| `Alt + Shift + 2` | Đặt tốc độ **2.0x** |
| `Alt + Shift + 1` | Đặt tốc độ **1.0x** |
| `Alt + Shift + M` | Bật / tắt tiếng nhanh (Video + Tab) |
| `Alt + Shift + ArrowUp` | Tăng nấc tốc độ |
| `Alt + Shift + ArrowDown` | Giảm nấc tốc độ |

### Cơ chế chạy chuỗi Video + Slide

`shared.js` phân loại bài học trong mục lục PTIT LMS qua thuộc tính `data-lesson-type` hoặc chữ ký SVG icon thành 7 nhóm:

- **Tự chạy được:** `video`, và (khi bật `autoSlides`) nhóm tài liệu `document`, `pdf`, `reading`, `file`.
- **Tự dừng an toàn:** `quiz`, `scorm`, `coding`, `lti`, `other`.

Khi gặp bài không nằm trong danh sách tự chạy được, chuỗi tự dừng và thông báo trạng thái để người học tự làm bài kiểm tra.

### Cơ chế chống ngắt quãng (Anti-Stutter)

Khi `antiStutter = true` và tốc độ mục tiêu `> 2.0x`, hàm `computeAdaptiveRate` trong `extension/shared.js` tính tốc độ hiệu dụng dựa trên vùng đệm phía trước (`bufferAhead`), trạng thái `readyState` và sự kiện đứng hình gần nhất:

| Điều kiện | Tốc độ mục tiêu tạm thời |
|---|---|
| Đã đệm tới gần cuối video (`bufferAhead >= remainingTime - 0.5s`) | Giữ nguyên tốc độ mục tiêu (`16.0x`) |
| `readyState <= 2` | Hạ tối đa `2.0x` |
| Vừa bị `stalled` / `waiting` (trong nhịp cho phép hạ bậc) | Hạ 1 bậc không tụt sâu: `>10 → 8x`, `>6 → 6x`, `>4 → 4x`, thấp hơn `→ 2x` |
| `bufferAhead < 1.0s` | Tối đa `2.0x` |
| `1.0s <= bufferAhead < 2.5s` | Tối đa `3.5x` |
| `2.5s <= bufferAhead < 5.0s` | Tối đa `6.0x` |
| `5.0s <= bufferAhead < 9.0s` | Leo lên `10.0x` |
| `bufferAhead >= 9.0s` | Leo lên `12.0x` rồi về tốc độ mục tiêu (`16.0x`) |

---

## Quyền truy cập & quyền riêng tư

| Quyền trong `manifest.json` | Mục đích sử dụng |
|---|---|
| `storage` | Lưu và đồng bộ cấu hình `lmsSpeedConfig` trong `chrome.storage.local` |
| `tabs` | Đọc URL tab hiện tại để kiểm tra tên miền cho phép và bật/tắt tiếng ở mức Tab (`chrome.tabs.update`) |
| `scripting` | Tiêm/đồng bộ lại script khi cần thiết từ background |
| `host_permissions: ["http://*/*", "https://*/*"]` | Cho phép người dùng bật extension cho các trang e-learning ngoài `*.ptit.edu.vn` và điều khiển video nhúng trong `iframe` khác origin |

- Extension chạy **hoàn toàn cục bộ trên trình duyệt**, không gửi dữ liệu người dùng, cookie hay lịch sử học tập ra bất kỳ máy chủ bên ngoài nào.
- Content script nạp `shared.js` và `content.js` với `all_frames: true`, `match_about_blank: true`, `match_origin_as_fallback: true` tại `document_idle`.

---

## Câu hỏi thường gặp & xử lý sự cố

**Vì sao tốc độ tối đa là `16.0x` mà không cao hơn?**  
Nhân Chromium/Blink giới hạn cứng thuộc tính `HTMLMediaElement.playbackRate` trong khoảng `0.0625` đến `16.0`. Mức `16.0x` là tốc độ nhanh nhất để video vẫn chạy thật và hệ thống LMS ghi nhận tiến độ hợp lệ.

**Video bị giảm tốc độ xuống `6x`–`8x` dù đã chọn `16x`?**  
Đó là hành vi chủ đích của tính năng **Chống ngắt quãng (`antiStutter`)** khi máy chủ phát video truyền tải chậm hơn tốc độ tua. Khi buffer nạp đủ phía trước, tốc độ sẽ tự động tăng lại lên `16.0x`. Nếu mạng rất nhanh và muốn ép cứng tốc độ, bạn có thể tắt công tắc `antiStutter` trong Popup.

**Extension không hiện tác dụng trên một trang học trực tuyến khác?**  
Mặc định extension chỉ chạy trên `lms.ptit.edu.vn` và `*.ptit.edu.vn`. Hãy mở Popup khi đang ở trang đó và nhấn **Bật cho `<tên miền>`**.
