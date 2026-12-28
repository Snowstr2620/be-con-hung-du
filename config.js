// config.js - Chỉ cần chỉnh khi deploy frontend lên GitHub Pages (domain khác VPS).
// Để trống ('') vì frontend + API cùng domain calaci.store (server.js phục vụ cả hai qua Node.js Project + Proxy trong aaPanel).
window.TNAG_API_BASE = '';

// Lưu ý: không đặt mật khẩu / khóa bí mật nào trong file này — ai mở trang web cũng đọc được.
// Quyền đọc/ghi dữ liệu do server kiểm tra qua tài khoản đăng nhập.
