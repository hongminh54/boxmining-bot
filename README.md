# BoxMining Bot

Nhóm bot Minecraft tự động farm (boxmining) chạy trên [Node.js](https://nodejs.org) và [mineflayer](https://github.com/PrismarineJS/mineflayer). Hệ thống tự đăng nhập, thực hiện flow farm theo cấu hình, tự phục hồi khi gặp lỗi và cảnh báo qua Discord. Toàn bộ hoạt động trong một process duy nhất, kèm dashboard web để theo dõi và điều khiển.

Dự án được phát triển phục vụ mục đích **học tập và nghiên cứu** về tự động hóa protocol Minecraft, cơ chế reconnect và resilience engineering.

## Tính năng chính

- **Đa bot song song** — nhiều tài khoản chạy đồng thời; mỗi tài khoản có thể override riêng (khu warp, tọa độ, dung sai xác minh).
- **Flow farm đầy đủ** — đăng nhập, vào warp bằng GUI, pathfinding tới tọa độ mục tiêu, bật autoclick, kiểm tra aura, nhận quà daily.
- **Kiểm tra số dư** — định kỳ chạy `/bal`, phát hiện tài khoản kẹt (tiền không tăng) và tự động recovery; cảnh báo qua Discord.
- **Tự phục hồi 3 tầng** — kết nối lại có probe đường truyền; circuit-breaker chống kick-loop với cooldown leo thang; reset process có supervisor tự khởi động lại, không cần can thiệp thủ công.
- **Fallback xoay server** — tự chuyển sang server kế tiếp khi lỗi ở mức kết nối; sự kiện kick từ server không kích hoạt xoay.
- **Discord integration** — webhook cảnh báo (kick, ban, lỗi) và slash command điều khiển bot từ xa.
- **Dashboard web** — theo dõi trạng thái realtime, gửi lệnh Minecraft, chỉnh cấu hình trực tiếp trên giao diện.
- **CLI điều khiển** — xem trạng thái, start/stop bot, sửa cấu hình từ dòng lệnh.
- **Mã hóa cấu hình** — mật khẩu, webhook và token được mã hóa AES-256-GCM trong `config.json`; giải mã trong bộ nhớ khi chạy.

## Cách thức hoạt động

```
config.json ──► MiningManager ──► MiningBot #1..N (mineflayer)
                    │                    │
              Dashboard web        Flow farm: login → warp →
              (HTTP + SSE)         di chuyển → autoclick → recovery
                    │
              start-bot*.bat
              supervisor: tự khởi động lại
              process khi auto-reset (exit 42)
```

Một process (`node src/server.js`) đảm nhiệm đồng thời dashboard, các bot và Discord notifier. File bat chỉ đóng vai trò supervisor: khởi động process và tự mở lại khi process chủ động yêu cầu reset (exit code 42) — các trường hợp dừng bình thường không kích hoạt vòng lặp khởi động lại.

Chu kỳ phục hồi của mỗi bot:

1. **Reconnect** — probe TCP tới server trước khi connect lại, delay cố định, tránh spam khi đường truyền down.
2. **Auto-reset** — đếm chu kỳ kick/lỗi trong cửa sổ thời gian; đủ ngưỡng thì tạm dừng theo bậc (2 → 5 → 15 phút); lặp lại nhiều lần thì reset process.
3. **Supervisor** — bat phát hiện exit code 42 và tự khởi động lại process (tối đa 5 lần/phiên để chống crash-loop).

## Cách sử dụng

### Yêu cầu

- Node.js 22 trở lên, pnpm
- Server Minecraft cho phép kết nối bot (offline-mode hoặc đã whitelist)

### Cài đặt và khởi chạy

```bat
pnpm install
start-bot - 3.bat
```

Dashboard mặc định tại `http://127.0.0.1:3000`.

### Cấu hình

Toàn bộ cấu hình nằm trong `config.json` (không commit vào git):

| Section | Mô tả |
|---|---|
| `servers` | Danh sách server; fallback xoay vòng khi lỗi kết nối |
| `accounts` | Tài khoản và flow override riêng theo tài khoản |
| `flow` | Lệnh farm, tọa độ mặc định, độ trễ từng bước |
| `reconnect` | Tự kết nối lại, timeout, delay |
| `autoReset` | Ngưỡng kick-loop, cooldown leo thang, reset process |
| `balCheck` | Kiểm tra số dư định kỳ |
| `discord` | Webhook URL và slash command |

### Lệnh thông dụng

```bat
start-bot.bat status            :: trạng thái hệ thống
start-bot.bat start 1           :: khởi động bot số 1
start-bot.bat stop all          :: dừng tất cả
start-bot.bat flow 1            :: chạy lại flow của bot số 1
start-bot.bat config set <đường-dẫn> <giá-trị>
start-bot.bat logs -f           :: theo dõi log
```

### Kiểm thử

```bash
node --test
```

## Lưu ý khi sử dụng

- `config.json` chứa thông tin nhạy cảm và **không được commit**. Các giá trị bí mật (mật khẩu, webhook, token) được mã hóa tự động khi ghi qua dashboard hoặc CLI.
- File key `.secrets/config.key` được tạo lần đầu khi mã hóa. **Sao lưu riêng file này** — mất key sẽ không khôi phục được các giá trị đã mã hóa và phải nhập lại thủ công.
- Chỉ sử dụng trên các server cho phép bot. Việc vi phạm quy định server có thể dẫn đến khóa tài khoản.
- Khi sửa `config.json` trực tiếp, không chỉnh sửa một phần chuỗi đã mã hóa (`enc:v1:...`); hệ thống từ chối khởi động nếu giá trị không giải mã được.
- Các thay đổi sửa tay trong `config.json` có hiệu lực sau khi bấm "Đọc lại" trên dashboard hoặc chạy `config reload`.

## Giấy phép

Phát hành theo [Giấy phép MIT](LICENSE).

Dự án chỉ dành cho mục đích học tập và nghiên cứu. Tác giả không chịu trách nhiệm cho việc sử dụng sai mục đích hoặc các hậu quả phát sinh khi vi phạm quy định của máy chủ Minecraft bên thứ ba.