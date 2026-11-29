# Hướng dẫn test Realtime Telemetry bằng Mission Planner SITL

Tài liệu này hướng dẫn quy trình đầy đủ để:
1. Tạo và xuất nhiệm vụ từ **DroneOps Intelligence** ra file `.waypoints` (`QGC WPL 110`).
2. Nạp nhiệm vụ đó vào **Mission Planner** và đặt GPS Home đúng ngay vùng bay.
3. Chạy **Simulator (SITL)** trong Mission Planner và đẩy **realtime telemetry** lên **Live Monitoring** của DroneOps.

> [!IMPORTANT]
> Luồng này chạy ở chế độ **telemetry-only** (không bật `--enable-flight-control`, không force-arm, không bỏ failsafe). Nên tạo **1 UAV riêng dành cho SITL** (ví dụ `SITL-DEMO-01`) để không ảnh hưởng hardware UID của Pixhawk/drone thật.

---

## Bước 1: Chuẩn bị UAV & Nhiệm vụ trên DroneOps

1. Đăng nhập tài khoản **Operator**, đăng ký (và duyệt bằng tài khoản **Manager**) một UAV test riêng, ví dụ mã `SITL-DEMO-01`.
2. Vào **My Missions → Create Mission**, vẽ tuyến bay tại khu vực bạn muốn demo (gồm `TakeOff`, các điểm `FlyThrough`/`Hover`, kết thúc bằng `Land` hoặc `Return`), chọn UAV `SITL-DEMO-01`, lưu và duyệt nhiệm vụ sang trạng thái **`Approved`** (nếu muốn theo dõi tiến độ & hậu kiểm gắn với đúng nhiệm vụ).
3. Mở trang **Mission Detail** (hoặc chọn nhiệm vụ đó trong **Live Monitoring**):
   - Nhấn **`Export .waypoints`** để tải file `<ten-nhiem-vu>.waypoints` (định dạng chuẩn `QGC WPL 110`).
   - Nhấn **`Copy Home GPS`** để sao chép tọa độ `lat, lng` của điểm Home/WP1.

---

## Bước 2: Khởi chạy Simulator đúng vùng bay trên Mission Planner

1. Mở **Mission Planner** trên Windows.
2. Vào tab **`Plan`** (hoặc `Flight Plan`):
   - Nhấn chuột phải lên bản đồ chọn **`Set Home Here`** (hoặc dán tọa độ vừa copy từ **`Copy Home GPS`** vào ô tìm kiếm/tọa độ Home).
   - Nhấn **`Load File`** → chọn file `.waypoints` vừa tải ở Bước 1. Bạn sẽ thấy đúng toàn bộ tuyến bay của DroneOps hiện trên bản đồ Mission Planner.
3. Vào tab **`Simulation`**:
   - Nếu bản Mission Planner có ô chọn **Home Location**, chọn vị trí theo tọa độ vừa đặt ở tab `Plan` (Mission Planner tự dùng Home trên tab Plan hoặc cho phép nhập `lat,lng`).
   - Chọn loại **`Multirotor`** (ArduCopter SITL) → bấm **`Copter`** (hoặc **`Multirotor`**) để khởi động bộ giả lập và chờ Mission Planner tự kết nối (HUD hiện thông số, có `GPS 3D Fix`).
4. Quay lại tab **`Plan`** → nhấn **`Write`** (Write WPs) để nạp toàn bộ waypoint vào bộ nhớ SITL.

---

## Bước 3: Kết nối Mission Planner SITL với DroneOps Gateway

### 3.1 Lấy mã ghép đôi (Pairing Code) trên DroneOps
- **Gắn telemetry vào đúng nhiệm vụ (khuyên dùng để test đủ Live Monitoring + tiến độ waypoint)**:
  1. Vào **`Live Monitoring`**, chọn nhiệm vụ đã duyệt ở dropdown trên cùng.
  2. Nhấn **`Connect UAV to this mission`** → tạo **Pairing Code** (có hiệu lực 5 phút).
- **Hoặc kết nối độc lập theo UAV**:
  1. Vào **`Connect Drone`**, chọn UAV `SITL-DEMO-01` → tạo **Pairing Code**.

### 3.2 Chạy Gateway trỏ vào Mission Planner SITL
Mở Terminal / Command Prompt tại thư mục repository (đã cài `pip install -r gateway/requirements.txt`). Chọn **1 trong 2 cách**:

#### Cách 1 (Nhanh nhất — nối thẳng cổng phụ TCP của SITL)
ArduCopter SITL của Mission Planner mở sẵn cổng phụ `tcp:127.0.0.1:5762`. Chạy:

- **Windows**:
  ```cmd
  gateway\connect-sitl.cmd https://api.droneops.click tcp:127.0.0.1:5762
  ```
  *(Nếu nối backend local đang chạy ở port 5159, thay URL bằng `http://localhost:5159`.)*

- **macOS / Linux**:
  ```bash
  bash gateway/connect-sitl.sh https://api.droneops.click tcp:127.0.0.1:5762
  ```

#### Cách 2 (Qua MAVLink Mirror UDP — dùng cổng `14551` để tránh đụng cổng `14550` của drone thật)
Nếu cổng `5762` không mở hoặc bạn muốn forward qua UDP (tránh cổng `14550` mà QGroundControl đang dùng cho drone thực tế):
1. Trong **Mission Planner**, nhấn tổ hợp phím **`Ctrl + F`** → chọn nút **`MAVLink`**.
2. Chọn **`UDP Client`** (hoặc `UDPCI`) → chọn tốc độ bất kỳ → nhấn **`Connect`** → nhập host `127.0.0.1`, port **`14551`**.
3. Chạy:
   ```cmd
   gateway\connect-sitl.cmd https://api.droneops.click udpin:127.0.0.1:14551
   ```
   *(Trên macOS/Linux: `bash gateway/connect-sitl.sh https://api.droneops.click udpin:127.0.0.1:14551`.)*

Khi cửa sổ terminal hỏi **`One-time pairing code from the web:`**, dán **Pairing Code** ở bước 3.1 rồi nhấn Enter.
Gateway sẽ in `Detected drone hardware: UID...` và bắt đầu gửi telemetry lên hệ thống. Phiên SITL được lưu riêng tại `gateway/.sessions/sitl.private.json`, không ghi đè phiên drone thật.

*(Lần sau đổi sang UAV khác hoặc cần tạo pairing mới, thêm cờ `--new-pairing` ở cuối lệnh.)*

---

## Bước 4: Cho Simulator bay và xem Realtime trên DroneOps

1. Mở tab **`Live Monitoring`** trên trình duyệt: kiểm tra **STREAM LIVE**, trạng thái **ONLINE**, và biểu tượng drone xuất hiện đúng tọa độ Home trên bản đồ.
2. Trong **Mission Planner** (tab **`Data`** → sub-tab **`Actions`**):
   - Chọn mode **`GUIDED`** → nhấn **`Set Mode`**.
   - Nhấn **`Arm/Disarm`** để Arm drone (chờ HUD báo `ARMED`).
   - Chuyển mode sang **`AUTO`** → nhấn **`Set Mode`** (hoặc dùng `Mission Start`).
3. Quan sát **Live Monitoring** trên DroneOps:
   - Drone bắt đầu cất cánh và bay dọc theo đúng từng waypoint của nhiệm vụ.
   - Bản đồ cập nhật vị trí realtime, độ cao, tốc độ, pin, trạng thái `ARMED`, và thanh tiến độ `COMMAND x / N PLANNED WAYPOINTS`.
   - Sau khi drone hoàn tất nhiệm vụ và hạ cánh/disarm, dữ liệu chuyến bay được lưu vào hệ thống theo đúng luồng vận hành.

---

## Xử lý nhanh lỗi thường gặp

- **`No stable autopilot hardware UID received`**: Đảm bảo SITL đã khởi động xong và kết nối thành công trên Mission Planner trước khi chạy `connect-sitl`. Nếu dùng Cách 2 (`Ctrl + F → MAVLink`), đảm bảo checkbox **`Write access`** được bật để gateway có thể gửi yêu cầu `AUTOPILOT_VERSION` và `SET_MESSAGE_INTERVAL`.
- **`Connection refused` ở `tcp:127.0.0.1:5762`**: Thử cổng `tcp:127.0.0.1:5763` hoặc chuyển sang **Cách 2** (`udpin:127.0.0.1:14550`).
- **Mission Planner báo lỗi khi `Arm` (PreArm)**: Chờ 10–20 giây để SITL ổn định EKF/GPS, hoặc kiểm tra lại trong tab `Plan` đã nhấn `Write` chưa.
