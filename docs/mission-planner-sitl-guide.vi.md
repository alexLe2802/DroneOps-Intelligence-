# Hướng dẫn kết nối Mission Planner SITL với DroneOps (Production)

Kết nối **ArduCopter SITL** trên Mission Planner với hệ thống production (**https://droneops.click** / **https://api.droneops.click**) chỉ bằng **1 câu lệnh** có sẵn cấu hình **UDP `127.0.0.1:14551`** và **`--enable-flight-control`**.

> [!NOTE]
> Nên tạo **1 UAV riêng dành cho SITL** (ví dụ `SITL-DEMO-01`) để không làm ảnh hưởng hardware UID của Pixhawk/drone thật. Script tự tạo môi trường Python `.venv`, cài thư viện cần thiết và lưu phiên riêng tại `gateway/.sessions/sitl.private.json`.

---

## Bước 1: Chạy SITL và mở cổng UDP trong Mission Planner

1. Mở **Mission Planner** → tab **`Simulation`** → chọn **`Multirotor`** (ArduCopter) để khởi động SITL và chờ có `GPS 3D Fix`.
   - *(Tuỳ chọn đặt Home theo mission)*: trên DroneOps mở **Mission Detail** → bấm **`Copy Home GPS`**, dán tọa độ Home vào tab **`Plan`** (**Set Home Here**) trước khi bật Simulator.
2. Trong **Mission Planner**, nhấn **`Ctrl + F`** → chọn **`MAVLink`**:
   - Chọn **`UDP Client`** (hoặc `UDPCI`) → bật ô **`Write access`** → nhấn **`Connect`** → nhập host **`127.0.0.1`**, port **`14551`**.

---

## Bước 2: Lấy Pairing Code trên DroneOps

1. Đăng nhập **https://droneops.click** bằng tài khoản **Operator**.
2. Chọn 1 trong 2 nơi để lấy mã ghép đôi (hiệu lực 5 phút):
   - **Gắn với nhiệm vụ cụ thể (khuyên dùng)**: vào **`Live Monitoring`** → chọn nhiệm vụ đã `Approved` → bấm **`Connect UAV to this mission`**.
   - **Hoặc kết nối độc lập theo UAV**: vào **`Connect Drone`** → chọn UAV `SITL-DEMO-01` → bấm **`Create Pairing Code`**.

---

## Bước 3: Chạy 1 câu lệnh kết nối SITL

Copy & paste đúng **1 câu lệnh** sau tại thư mục gốc repository (hoặc thư mục giải nén `droneops-gateway`):

- **Windows (Command Prompt / PowerShell):**
  ```cmd
  gateway\connect-sitl.cmd
  ```
  *(Nếu giải nén từ `droneops-gateway.zip`, chạy `connect-sitl.cmd` hoặc nhấp đúp trực tiếp.)*

- **macOS / Linux:**
  ```bash
  bash gateway/connect-sitl.sh
  ```
  *(Nếu giải nén từ `droneops-gateway.zip`, chạy `bash connect-sitl.sh`.)*

Khi terminal hỏi **`One-time pairing code from the web:`**, dán **Pairing Code** ở Bước 2 rồi nhấn **Enter**.
Gateway sẽ tự kết nối `https://api.droneops.click` qua `udpin:127.0.0.1:14551` với `--enable-flight-control`.

*(Lần sau muốn đổi UAV hoặc ghép lại từ đầu, thêm `--new-pairing`: `gateway\connect-sitl.cmd --new-pairing` hoặc `bash gateway/connect-sitl.sh --new-pairing`.)*

---

## Bước 4: Nạp mission và bay thử

- **Cách A — Nạp thẳng từ DroneOps (khi mission bật Automatic flight và backend bật `FlightExecution:Enabled`):**
  1. Mở **`Live Monitoring`**, kiểm tra trạng thái **STREAM LIVE / ONLINE**.
  2. Trong khung **Flight Preparation / Controls**, chọn firmware **`ArduPilot`**, lưu cấu hình và bấm **`Upload`** để nạp waypoint trực tiếp vào SITL (có xác minh read-back hash).
- **Cách B — Nạp thủ công bằng file `.waypoints`:**
  1. Trên **Mission Detail** (hoặc **Live Monitoring**), bấm **`Export .waypoints`**.
  2. Trong **Mission Planner** → tab **`Plan`** → **`Load File`** → **`Write`** (Write WPs).
  3. Vào tab **`Data` → `Actions`**: chọn mode **`GUIDED`** → **`Set Mode`** → **`Arm/Disarm`** → chuyển mode **`AUTO`** để bay và quan sát realtime trên **Live Monitoring**.

---

## Xử lý nhanh lỗi thường gặp

- **Không nhận được UID (`No stable autopilot hardware UID received`)**: kiểm tra lại trong `Ctrl + F → MAVLink` đã tick **`Write access`** và đúng cổng **`14551`** chưa, đồng thời đảm bảo SITL đã kết nối xong trên Mission Planner.
- **Đổi sang backend local để dev**: truyền URL ngay sau lệnh, ví dụ `bash gateway/connect-sitl.sh http://localhost:5159` (vẫn giữ mặc định `udpin:127.0.0.1:14551`).
- **Đổi cổng kết nối khác**: truyền thêm tham số thứ 2, ví dụ `bash gateway/connect-sitl.sh https://api.droneops.click tcp:127.0.0.1:5762`.
