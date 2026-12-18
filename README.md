# BoxMining Bot

Nhóm bot Minecraft tự động farm (boxmining) viết bằng [Node.js](https://nodejs.org) + [mineflayer](https://github.com/PrismarineJS/mineflayer). Bot tự đăng nhập, chạy flow farm theo cấu hình, tự khôi phục khi lỗi và cảnh báo qua Discord — tất cả trong **một process duy nhất**, có dashboard web điều khiển.

## Cách thức hoạt động

```
config.json ──► MiningManager ──► MiningBot #1..N (mineflayer)
                    │                    │
              Dashboard (HTTP+SSE)   Flow farm: login → warp →
                    │                move → autoclick → recovery
              start-bot*.bat
              (supervisor: tự mở lại
               process khi auto-reset)
```

- **Một process** chạy đồng thời dashboard web, các bot và Discord notifier (`node src/server.js`).
- **Flow farm**: bot join server → chạy lệnh `/boxmining` → vào warp khu farm → đi tới tọa độ mục tiêu → bật `/autoclick` → theo dõi và tự recovery khi chết/kẹt/mất tiền.
- **Tự phục hồi 3 tầng**: reconnect với probe đường truyền → cooldown leo thang khi kick-loop (AutoResetGuard) → reset process (exit 42) để supervisor bat tự mở lại, không cần can thiệp tay.
- **Dashboard realtime** qua SSE: theo dõi trạng thái từng bot, gửi lệnh Minecraft, chỉnh cấu hình từ web.

## Tính năng

- 🤖 Nhiều bot chạy song song, mỗi tài khoản có override riêng (warp, tọa độ, dung sai verify...)
- ⛏️ Flow boxmining đầy đủ: warp GUI, pathfinding, look-down, parkour, check aura (Hư Vô Luân), nhận quà daily
- 💰 Kiểm tra số dư `/bal` định kỳ — cảnh báo Discord khi tiền không tăng, tự recovery
- 🔌 Reconnect chủ động: probe TCP trước khi connect lại, delay cố định, không backoff tăng dần
- 🛡️ Auto-reset chống kick-loop: đếm chu kỳ lỗi, cooldown 2'→5'→15', reset process + supervisor tự khởi động lại
- 🔁 Fallback xoay server khi lỗi kết nối (kick **không** tính vào xoay)
- 💬 Discord webhook: alert kick/ban/abort + slash command điều khiển bot
- 🔐 Mã hóa AES-256-GCM cho mật khẩu/webhook/token trong `config.json` (key ở `.secrets/config.key`, không commit)
- 🖥️ Dashboard web: tổng quan, tài khoản, console, cấu hình, Discord
- ⌨️ CLI điều khiển từ xa: `start-bot.bat status / start 1 / stop all / config set ...`
- ✅ 119 unit test (`node --test`)

## Bắt đầu nhanh

Yêu cầu: **Node.js 22+**, **pnpm**, tài khoản Minecraft offline-mode trên server luckyvn.

```bat
:: 1. Cài dependencies
pnpm install

:: 2. Tạo config.json (xem phần Cấu hình bên dưới)

:: 3. Chạy daemon (mặc định 2 bot) + dashboard
start-bot - 3.bat

:: Dashboard: http://127.0.0.1:3000
```

Các lệnh hay dùng (mở cửa sổ khác):

```bat
start-bot.bat status            :: trạng thái bot
start-bot.bat start 1           :: start bot #1
start-bot.bat stop all          :: dừng tất cả
start-bot.bat flow 1            :: chạy lại flow
start-bot.bat config set flow.moveTimeoutMs 90000
start-bot.bat logs -f           :: theo dõi log
```

## Cấu hình

Toàn bộ nằm trong `config.json` (không commit — chứa thông tin nhạy cảm):

| Section | Ý nghĩa |
|---|---|
| `servers` | Danh sách server MC (fallback xoay vòng khi lỗi kết nối) |
| `accounts` | Tài khoản + flow override riêng (warpSlot, tọa độ, tolerance) |
| `flow` | Lệnh farm, tọa độ mặc định, delay các bước |
| `reconnect` | Bật/tắt tự kết nối lại, timeout, delay |
| `autoReset` | Ngưỡng kick-loop, cooldown leo thang, reset process |
| `balCheck` | Kiểm tra số dư `/bal` |
| `discord` | Webhook URL + slash command |

Các giá trị nhạy cảm (`password`, `webhookUrl`, `botToken`, lệnh `/login`) được **tự động mã hóa** khi ghi qua dashboard/CLI và giải mã trong RAM khi bot chạy. File key `.secrets/config.key` được tạo lần đầu — **hãy backup riêng**, mất key thì phải nhập lại các giá trị bí mật.

## Phát triển

```bash
node --test        # chạy toàn bộ test suite
```

Cấu trúc chính: `src/botManager.js` (bot + manager), `src/server.js` (dashboard API), `public/` (giao diện web), `src/autoReset.js` (circuit-breaker), `src/configCrypto.js` (mã hóa config).

## Lưu ý

- Chỉ dành cho server cho phép bot (offline-mode, whitelisted). Dùng có trách nhiệm.
- Các file `start-bot*.bat` là supervisor: chỉ tự khởi động lại khi process exit với code 42 (auto-reset), dừng bình thường các trường hợp khác.