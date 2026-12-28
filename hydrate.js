// hydrate.js - Đồng bộ localStorage với MySQL qua API /api/kv
// Phải load TRƯỚC app.js/admin.js để dữ liệu server có sẵn trong localStorage
// trước khi các đoạn code khác đọc localStorage.
//
// Phân quyền do SERVER quyết định (theo token đăng nhập): khách/user chỉ nhận được dữ liệu
// công khai (món ăn, cài đặt giao diện...), admin nhận thêm log hành động và kế hoạch.
// Danh sách tài khoản/mật khẩu KHÔNG bao giờ được gửi về trình duyệt.
(function () {
  var SYNC_KEYS = [
    'tnag_user_actions',
    'tnag_popup_settings',
    'tnag_ui_settings',
    'tnag_plan_cafes',
    'tnag_plan_movies',
    'tnag_plan_thankyou',
    'tnag_plans',
    'tnag_dishes',
    'tnag_music'
  ];

  // Các key dạng "nhật ký" mà nhiều thiết bị cùng ghi thêm (điện thoại người dùng + máy admin).
  // Không ghi đè cả mảng, mà chỉ gửi các dòng MỚI thêm lên để server nối vào.
  // Giá trị = số dòng tối đa server giữ lại; needLogin = phải đăng nhập mới được ghi.
  var APPEND_KEYS = {
    tnag_user_actions: { max: 500, needLogin: false },
    tnag_plans: { max: 500, needLogin: true }
  };

  // API_BASE trống = cùng domain (relative path). Khai báo window.TNAG_API_BASE trong
  // config.js nếu frontend và API chạy khác domain.
  var API_BASE = (window.TNAG_API_BASE || '').replace(/\/+$/, '');

  var nativeSetItem = Storage.prototype.setItem;
  var nativeRemoveItem = Storage.prototype.removeItem;

  // Bản cũ lưu cả danh sách tài khoản + mật khẩu trong trình duyệt → xóa đi
  try { nativeRemoveItem.call(window.localStorage, 'tnag_users'); } catch (e) {}

  function getSession() {
    try {
      var raw = window.sessionStorage.getItem('tnag_current_user') || window.localStorage.getItem('tnag_current_user');
      var s = raw ? JSON.parse(raw) : null;
      return s && s.token ? s : null;
    } catch (e) { return null; }
  }

  function clearSession() {
    nativeRemoveItem.call(window.sessionStorage, 'tnag_current_user');
    nativeRemoveItem.call(window.localStorage, 'tnag_current_user');
  }

  function headers(json) {
    var h = {};
    if (json) h['Content-Type'] = 'application/json';
    var s = getSession();
    if (s) h['Authorization'] = 'Bearer ' + s.token;
    return h;
  }

  function isAdmin() {
    var s = getSession();
    return !!(s && s.role === 'admin');
  }

  function canWrite(key) {
    if (APPEND_KEYS[key]) return !APPEND_KEYS[key].needLogin || !!getSession();
    return isAdmin();
  }

  // Giá trị lần cuối đã khớp với server của từng key, để tính các dòng mới cần gửi
  var lastSynced = {};

  function reportError(key, err) {
    console.warn('[hydrate] Không lưu được "' + key + '" lên server:', err);
    try { window.dispatchEvent(new CustomEvent('tnag-sync-error', { detail: { key: key } })); } catch (e) {}
  }

  function parseArray(str) {
    try { var v = JSON.parse(str || '[]'); return Array.isArray(v) ? v : []; } catch (e) { return []; }
  }

  // 1) Kéo dữ liệu mới nhất từ server về localStorage (đồng bộ, chặn tải trang
  //    một chút để đảm bảo code chạy sau đọc được dữ liệu đã đồng bộ).
  //
  //    QUAN TRỌNG: nếu bước này thất bại (server đang restart, mất mạng...), thiết bị
  //    sẽ TẮT việc đẩy dữ liệu lên server trong suốt phiên này. Nếu không, các đoạn
  //    code "nếu localStorage rỗng thì tự ghi giá trị mặc định" sẽ ghi đè dữ liệu
  //    mặc định/rỗng lên server, xóa mất dữ liệu thật.
  var syncEnabled = false;
  var serverRole = null;
  try {
    var xhr = new XMLHttpRequest();
    xhr.open('GET', API_BASE + '/api/kv', false);
    var h0 = headers(false);
    if (h0.Authorization) xhr.setRequestHeader('Authorization', h0.Authorization);
    xhr.send(null);
    if (xhr.status === 200) {
      var resp = JSON.parse(xhr.responseText);
      var data = resp.data || {};
      // Token hết hạn / tài khoản bị xóa / bị đổi mật khẩu → đăng xuất trên máy này
      if (resp.sessionInvalid) clearSession();
      serverRole = resp.role || null;
      SYNC_KEYS.forEach(function (key) {
        if (Object.prototype.hasOwnProperty.call(data, key)) {
          nativeSetItem.call(window.localStorage, key, data[key]);
          lastSynced[key] = data[key];
        } else if (APPEND_KEYS[key]) {
          if (serverRole === 'admin') {
            // Server chưa có key này: dòng cũ còn trong máy (nếu có) coi như chưa gửi
            lastSynced[key] = '[]';
          } else {
            // Không phải admin: không được xem log/kế hoạch chung → bắt đầu danh sách trống,
            // chỉ gửi các dòng mới phát sinh trên máy này
            nativeSetItem.call(window.localStorage, key, '[]');
            lastSynced[key] = '[]';
          }
        } else {
          lastSynced[key] = null;
        }
      });
      syncEnabled = true;
    } else {
      console.warn('[hydrate] Không lấy được dữ liệu từ server (status ' + xhr.status + ') — tắt đồng bộ ghi trong phiên này, chỉ dùng dữ liệu local.');
    }
  } catch (e) {
    // Server chưa sẵn sàng (vd. mở file trực tiếp không qua server, mất mạng...)
    console.warn('[hydrate] Không kết nối được server — tắt đồng bộ ghi trong phiên này, chỉ dùng dữ liệu local.');
  }

  function checkResponse(key) {
    return function (res) {
      if (res.status === 401) {
        // Phiên đăng nhập hết hạn
        try { window.dispatchEvent(new CustomEvent('tnag-session-expired', { detail: { key: key } })); } catch (e) {}
      }
      if (!res.ok) throw new Error('HTTP ' + res.status);
    };
  }

  function pushAppend(key, value) {
    // Chỉ gửi những dòng chưa có trong bản đã khớp với server
    var seen = {};
    parseArray(lastSynced[key]).forEach(function (item) { seen[JSON.stringify(item)] = true; });
    var items = parseArray(value).filter(function (item) { return !seen[JSON.stringify(item)]; });
    lastSynced[key] = value;
    if (!items.length) return;
    var body = JSON.stringify({ items: items });
    fetch(API_BASE + '/api/kv/' + encodeURIComponent(key) + '/append', {
      method: 'POST',
      headers: headers(true),
      body: body,
      // keepalive: request vẫn được gửi xong dù trang chuyển đi ngay sau đó (vd. log
      // "Admin đã đăng xuất" rồi chuyển về index.html). Trình duyệt giới hạn keepalive ~64KB.
      keepalive: body.length < 60000
    }).then(checkResponse(key)).catch(function (err) { reportError(key, err); });
  }

  function pushReplace(key, value) {
    lastSynced[key] = value;
    fetch(API_BASE + '/api/kv/' + encodeURIComponent(key), {
      method: 'PUT',
      headers: headers(true),
      body: JSON.stringify({ value: value })
    }).then(checkResponse(key)).catch(function (err) { reportError(key, err); });
  }

  // 2) Ghi đè setItem/removeItem để thay đổi được đẩy lên server — chỉ những key mà
  //    người đang đăng nhập có quyền ghi (server cũng tự kiểm tra lại).
  Storage.prototype.setItem = function (key, value) {
    nativeSetItem.apply(this, arguments);
    if (syncEnabled && this === window.localStorage && SYNC_KEYS.indexOf(key) !== -1 && canWrite(key)) {
      if (APPEND_KEYS[key]) pushAppend(key, String(value));
      else pushReplace(key, String(value));
    }
  };

  Storage.prototype.removeItem = function (key) {
    nativeRemoveItem.apply(this, arguments);
    if (syncEnabled && this === window.localStorage && SYNC_KEYS.indexOf(key) !== -1) {
      lastSynced[key] = APPEND_KEYS[key] ? '[]' : null;
      if (!isAdmin()) return;
      fetch(API_BASE + '/api/kv/' + encodeURIComponent(key), { method: 'DELETE', headers: headers(false) })
        .then(checkResponse(key))
        .catch(function (err) { reportError(key, err); });
    }
  };

  // 3) Cho trang admin kéo lại dữ liệu mới nhất (vd. bấm "Làm mới" để thấy log / kế hoạch
  //    mà điện thoại người dùng vừa gửi lên), không cần tải lại cả trang.
  window.TNAG_SYNC = {
    enabled: syncEnabled,
    role: serverRole,
    apiBase: API_BASE,
    headers: headers,
    refresh: function (keys) {
      if (!syncEnabled) return Promise.resolve(false);
      return fetch(API_BASE + '/api/kv', { headers: headers(false), cache: 'no-store' })
        .then(function (res) { if (!res.ok) throw new Error('HTTP ' + res.status); return res.json(); })
        .then(function (resp) {
          var data = resp.data || {};
          (keys || SYNC_KEYS).forEach(function (key) {
            if (Object.prototype.hasOwnProperty.call(data, key)) {
              nativeSetItem.call(window.localStorage, key, data[key]);
              lastSynced[key] = data[key];
            }
          });
          return true;
        })
        .catch(function (err) { console.warn('[hydrate] Làm mới thất bại:', err); return false; });
    }
  };
})();
