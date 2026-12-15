# DroneOps tại AITA Lab

`main` triển khai Cloudflare và OCI theo workflow hiện có. Lab chỉ lấy
`aitalab-production` qua HTTPS. Hai nhánh yêu cầu PR, cập nhật theo nhánh đích
và check `DroneOps required checks` từ GitHub Actions. Dùng `ruleset.json` để
đối chiếu cấu hình trong GitHub. Check chạy cả staging cô lập trước merge.

## Chuẩn bị trên máy Debian của lab

Chỉ vận hành dưới tài khoản triển khai riêng được phép sử dụng Docker.
Quyền quản trị Docker có thể đọc cấu hình của container. Đặt các file sau
trong `~/.config/droneops-aitalab/` ngoài repo, thư mục 0700, file 0600.

- `api.env` chứa ConnectionStrings__DefaultConnection của Supabase Pro với TLS xác minh,
  Jwt__Key, Jwt__Issuer, Jwt__Audience, IntegrationSettings__ApiKey cùng cấu hình
  Storage, Firebase, email, thời tiết và AI external của lab. Dùng quyền tối thiểu.
  Kiểm tra URL web trỏ đúng https://droneops.aitalab.net.
- `web.env` chứa AUTH_COOKIE_SECRET riêng, tối thiểu 32 ký tự ngẫu nhiên.
- `firebase.public.env` chứa các trường NEXT_PUBLIC_FIREBASE_* theo fe/.env.example
  dành cho trình duyệt. Thêm droneops.aitalab.net vào authorized domains của Firebase.

Nếu chưa có api.env thì chỉ dựng image API, chạy web và SITL. Khi có api.env,
lần đồng bộ kế tiếp bật profile standby và kiểm tra API đúng commit, monitor tắt.
Có thể chạy `python3 deploy/aitalab/public-config.py` một lần để lấy 6 biến
Firebase công khai từ trang đăng nhập Cloudflare. Script từ chối ghi đè.

Cài `reconcile.sh` đã duyệt vào `~/droneops-aitalab/reconcile.sh` với quyền 0700.
Chạy một lần, xác minh `docker compose -p droneops-aitalab ps` và
`curl -fsS http://127.0.0.1:18300/login -o /dev/null`. Sau đó thêm dòng riêng
vào crontab của tài khoản triển khai, giữ nguyên công việc có sẵn.

```
*/2 * * * * "$HOME/droneops-aitalab/reconcile.sh" >>"$HOME/droneops-aitalab/deploy.log" 2>&1
```

Mỗi lần đổi commit, máy dựng image tại chỗ, kiểm tra lại SHA và chỉ thay phiên bản
sau khi build xong. Nếu health check thất bại, script khởi động lại bộ image trước
đó nếu có. Giữ bộ image và release trước khi dọn đĩa. Chạy thêm `--refresh`
khi thay đổi cấu hình. Muốn rollback lâu dài, revert qua PR. Không chạy migration
trên Supabase. Giữ monitor và điều khiển bay tắt ở lab trong khi OCI hoạt động.

## Truy cập

Chỉ sử dụng tunnel do quản trị viên zone aitalab.net cấp riêng. Không dùng chứng chỉ mặc định của host dùng chung. Tunnel chuyển `droneops.aitalab.net` đến `http://127.0.0.1:18300`.
Cả hai FE chuyển tiếp đăng nhập, API, lệnh và SSE tới `https://api.droneops.click`.
Gateway duy trì đúng một kết nối `wss://api.droneops.click/ws/drone-gateway`
cho mỗi UAV. Backend lab chỉ kiểm tra sức khỏe nội bộ và dự phòng. Khi OCI mất
kết nối, cả hai web mất chức năng API đến khi chuyển đích chung. Không tự chuyển
riêng lẻ. Trước khi chuyển cần cô lập backend cũ, xác minh người vận hành,
phiên và tình trạng UAV, bảo đảm chỉ một monitor hoạt động. Không phát lại lệnh. Chỉ bật route public sau
khi xác minh API, đăng nhập và quyền truy cập. Không publish cổng DB hoặc MAVLink.
Đây là web dự phòng dùng dữ liệu chung, thao tác ghi vẫn thay đổi dữ liệu thật.

SITL chạy một ArduCopter 1x trong network namespace riêng, không có gateway,
không truy cập DB hoặc thiết bị thật. Health dựa trên heartbeat của mô phỏng.
Chưa có API chạy mission theo thời tiết. Khi bổ sung, cả hai BE phải kiểm tra
quyền xem mission, tách dữ liệu mô phỏng khỏi bằng chứng bay, giới hạn một job
đồng thời mỗi người dùng, giới hạn tổng hàng đợi và đặt timeout tại lab.
Không trỏ sitl.droneops.aitalab.net trực tiếp vào simulator.
