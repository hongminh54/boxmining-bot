# BoxMining Bot

Minecraft bot tự động đào ore (cày khoáng) với Mineflayer, hỗ trợ multi-account, heal/aura, warp GUI, automine và recovery tự động.

## Mục lục

- [Tổng quan](#tổng-quan)
- [Cài đặt](#cài-đặt)
- [Cấu hình](#cấu-h%C3%B6ng)
- [Flow hoạt động](#flow-hoạt-dộng)
- [Các lệnh chính](#các-lệnh-chính)
- [Dashboard Discord](#dashboard-discord)
- [Cấu hình chi tiết](#cấu-hình-chi-tiết)
- [Troubleshooting](#troubleshooting)

## Tổng quan

BoxMining Bot là một bot Minecraft tự động hóa quy trình đào khoáng với luồng hoạt động được cấu hình:

1. **Khởi động** - Tạo kết nối đến server Minecraft
2. **Vào server** - Gửi lệnh `/login` rồi `/boxmining`
3. **Teleport** - Đợi bot teleport đến khu đào
4. **Bật Hư Vô Luân** - Gửi `/aura`, click ô 13 (ender_eye)
5. **Chuẩn bị** - Chọn tool (kiếm/shovel netherite) trong hotbar
6. **Vào warp** - Mở GUI `/warps` và click ô warp
7. **Đi đến ô đào** - Sử dụng pathfinder di chuyển đến vị trí target
8. **Look down** - Coi xuống để autoclick hoạt động
9. **Automine** - Bật `/autoclick` hoặc `/automine`
10. **Daily** - Nhận daily (chỉ khi đang automine)

Bot có hệ thống recovery tự động: reconnect, reset flow, xử lý death và monitoring position.

## Cài đặt

Yêu cầu Node.js 24 LTS hoặc 26 LTS và pnpm 12.15.0. Không dùng Node.js 25
cho môi trường chạy vì nhánh này đã hết hỗ trợ.

```bash
# Cài dependencies
pnpm install

# Chạy daemon + auto-start bot (khuyến nghị, điều khiển được bằng lệnh)
start-bot.bat

# Hoặc headless kiểu cũ, không có API điều khiển
node src/index.js
```

## Cấu hình

File `config.json` chứa toàn bộ cấu hình:

```json
{
  "servers": [
    {"host": "luckyvn.com", "port": 25565},
    {"host": "global.luckyvn.com", "port": 25565},
    {"host": "grassmine.vn", "port": 25565}
  ],
  "accounts": [...],
  "flow": {...},
  "recovery": {...},
  "daily": {...},
  "discord": {...}
}
```

Xem file `config.json` đầy đủ để biết các field và giá trị mặc định.

## Flow hoạt động

**Các giai đoạn chính:**

| Giai đoạn | Mô tả |
|---|---|
| **Boot** | Bắt đầu bot từ CLI hoặc dashboard |
| **Connect + Spawn** | Kết nối server, đợi spawn character |
| **Login + Vào map** | Gửi `/login` rồi `/boxmining`, chờ teleport |
| **Aura** | Bật Hư Vô Luân (/aura), click ender_eye tại slot 13. Account không có aura đặt `flow.autoCheckAura: false` (riêng) để bỏ qua bước này |
| **Chuẩn bị đào** | Chọn tool đúng (netherite_shovel/axe), mở GUI warps |
| **Farm** | Di chuyển đến ô target, start automine |
| **Daily** | Nhận daily (chỉ khi automine đang chạy) |
| **Monitoring & Recovery** | Theo dõi position, reconnect lỗi, reset flow |

**Xử lý lỗi:**
- Mỗi lỗi bước → `resetFlowConnection`: tăng flowGeneration, ngắt bot, chạy lại từ login
- Reconnect có lũy tiến 15s→300s + jitter, sau 5 lần lỗi liên tục đổi server
- Chết khi farm: đếm 3 lần/10 phút → nghỉ tối thiểu 2 phút trước khi rejoin
- Monitor 5s: lệch ô → reset, pitch lệch > 0.6 → reset

## Các lệnh chính

### Trong source code:

| Lệnh | Mô tả |
|---|---|
| `start` | Khởi động bot (một hoặc nhiều account) |
| `stop` | Dừng bot |
| `status` | Xem trạng thái bot (online, mining, pos, error) |
| `flow` | Chạy lại flow boxmining |
| `daily` | Nhận daily (chỉ khi đang automine) |
| `recalibrate` | Lấy vị trí hiện tại làm target |
| `send` | Gửi lệnh chat cho bot và chờ kết quả |

### Trên Discord (nếu bật Discord control bot):

| Lệnh | Mô tả |
|---|---|
| `/start [số bot]` | Start bot |
| `/stop [số bot]` | Stop bot |
| `/status [số bot]` | Xem trạng thái |
| `/daily [số bot]` | Nhận daily |
| `/flow [số bot]` | Chạy lại flow |
| `/send <lệnh>` | Gửi lệnh chat |

### File tùy chọn:

- `start-bot.bat` - Start daemon (và auto-start bot), hoặc gửi lệnh điều khiển
- `start-dashboard.bat` - Start daemon/dashboard (không auto-start bot)
- `stop-dashboard.bat` - Dừng daemon êm (graceful), `--force` nếu cần kill cứng

## Điều khiển bằng lệnh (CLI)

Không cần mở web. Chạy một lần `start-bot.bat` để mở **daemon** (process luôn chạy,
vừa giữ bot vừa mở API nội bộ `127.0.0.1:3000`). Sau đó mở CMD/PowerShell khác và
gõ lệnh:

```bat
start-bot.bat status
start-bot.bat start 1
start-bot.bat daily OnyxWard
start-bot.bat send OnyxWard /bal
start-bot.bat logs -f
start-bot.bat shutdown
```

`start-bot.bat` không tham số vẫn giữ hành vi cũ: start daemon + 2 bot từ account 1.

| Lệnh | Tác dụng |
|---|---|
| `status [bot\|all]` | Xem trạng thái, vị trí, target, lỗi |
| `start <bot\|all\|1-3>` | Start bot |
| `stop <bot\|all\|1-3>` | Stop bot |
| `start-range <count> [from]` | Start nhiều bot, cách nhau 2s |
| `flow <bot\|all>` | Chạy lại flow boxmining |
| `daily <bot\|all>` | Nhận daily |
| `recalibrate <bot>` | Lấy vị trí hiện tại làm target |
| `target <bot\|all> <x> <y> <z>` | Đổi target (`all` = target global) |
| `target <bot> here` | Giống recalibrate |
| `send <bot> <lệnh...>` | Chat cho 1 bot |
| `send-all <lệnh...>` | Chat cho tất cả bot |
| `velocity on\|off` | Bật/tắt velocity lock |
| `config get [path]` | Xem config (password/token đã mask) |
| `config set <path> <value>` | Sửa config + reload bot đang chạy |
| `config reload` | Nạp lại config từ đĩa |
| `logs [bot\|all] [-n N] [-f]` | Xem log, `-f` theo dõi liên tục |
| `chat <bot> [-n N]` | Xem chat gần đây |
| `ping` | Kiểm tra daemon còn chạy |
| `shutdown` | Dừng daemon + toàn bộ bot |

Bot selector nhận số thứ tự (`1`), username (`OnyxWard`, không phân biệt hoa thường),
khoảng (`1-3`) hoặc `all`.

Ví dụ config:

```bat
start-bot.bat config set flow.moveTimeoutMs 90000
start-bot.bat config set flow.moveStuckMs 8000
start-bot.bat config set accounts.OnyxWard.flow.warpSlot 22
start-bot.bat config set accounts.OnyxWard.flow.targetRadius 0.5
```

`config set` validate trước khi ghi, reload daemon ngay, và tự rollback nếu reload lỗi.
Password/webhook/token không bao giờ được in ra console.

Đổi port: `start-bot.bat --port 3001` (khi start daemon) và
`start-bot.bat status --port 3001` (khi gửi lệnh). Hoặc đặt biến môi trường
`BOXMINING_PORT=3001`.

Tương thích cũ vẫn giữ nguyên:

```bat
start-bot.bat 1      # 1 bot, từ account 1
start-bot.bat 1 2    # 1 bot, từ account 2 (OnyxWard)
```

## Dashboard

Bot có thể kết nối Discord webhook để nhận thông báo lỗi, chat và trạng thái.

Cấu hình Discord trong `config.json`:
- `discord.enabled: true`
- `discord.webhookUrl`: Webhook URL Discord
- `discord.notifyChat: true` - Forward tin nhắn chat vào Discord
- `discord.notifyLevel`: 'all' | 'error' | 'warn'

Chạy dashboard:
```bash
node src/server.js
```
Hoặc qua `start-dashboard.bat`.

## Cấu hình chi tiết

### Cấu hình flow

```json
{
  "loginCommands": ["/login abc"],
  "serverCommand": "/boxmining",
  "hotbarSlot": 0,
  "warpCommand": "/warps",
  "warpSlot": 16,
  "targetPosition": {"x": 27, "y": 66, "z": 20},
  "targetRadius": 1.5,
  "lookDownPitch": -1.56,
  "requiredTool": "netherite_shovel",
  "allowParkour": true,
  "autoCheckAura": true,
  "moveTimeoutMs": 60000,
  "moveStuckMs": 6000,
  "autoMineCommand": "/autoclick",
  "autoMineAltCommand": "/automine",
  "commandDelayMs": 2500,
  "guiOpenDelayMs": 1500,
  "clickDelayMs": 600,
  "settleDelayMs": 3000
}
```

### Cấu hình recovery

```json
{
  "enabled": true,
  "checkIntervalMs": 5000,
  "maxRecoveryAttempts": 10,
  "recoveryCooldownMs": 3000
}
```

### Cấu hình daily

```json
{
  "enabled": true,
  "command": "/daily",
  "altCommand": "/nhanqua",
  "slot": 4,
  "guiTimeoutMs": 3000
}
```

## Troubleshooting

| Vấn đề | Nguyên nhân | Giải pháp |
|---|---|---|
| Bot không vào server | Sai host/port | Kiểm tra config.json servers |
| Lỗi timeout kết nối | Server đầy hoặc IP bị chặn | Thử server khác, tăng connectTimeoutMs |
| Không bật được aura | Slot 13 không phải ender_eye | Kiểm tra inventory, config lookDownPitch. Account không có aura: tắt Auto aura (flow.autoCheckAura=false) |
| Move thất bại (sai ô) | Bot lệch vị trí | Điều chỉnh targetRadius, kiểm tra tool trong hand |
| Mining không confirm | Server không phản hồi | Kiểm tra autoMineCommand, thử alt command |
| Daily không mở GUI | Không ở giữa automine | Chạy daily khi miningActive = true |
| Bot crash / restart | Uncaught exception | Kiểm tra packet parse error, view logs/ |

Xem thư mục `logs/` cho log chi tiết để xem luồng xử lý lỗi.

## Kết luận

BoxMining Bot cung cấp một giải pháp tự động hóa đào ore hoàn chỉnh cho Minecraft, với cấu hình linh hoạt, hệ thống recovery tự động và hỗ trợ đa-account. Đảm bảo tuân thủ điều khoản server và sử dụng hợp lý để tránh bị bắt anti-cheat.

---
*Project: boxmining-bot | Ngôn ngữ: Node.js + Mineflayer | Minecraft version: 1.21.11*
