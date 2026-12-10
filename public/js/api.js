/**
 * public/js/api.js — Charon frontend API client (vanilla, no build step).
 *
 * Core plumbing reused by every page: a fetch wrapper that threads the CSRF
 * token on state-changing requests, JSON parsing, uniform error handling, and a
 * 401 → /login.html redirect. Resource-specific helpers are thin wrappers over
 * api.get/post/put/del added per page.
 */
(function () {
  "use strict";

  var API_BASE = "/api/v1";

  function _readCookie(name) {
    var m = document.cookie.match(new RegExp("(?:^|; )" + name + "=([^;]*)"));
    return m ? decodeURIComponent(m[1]) : null;
  }

  function _csrfHeaders(extra) {
    var headers = extra || {};
    var csrf = _readCookie("charon_csrf");
    if (csrf) headers["X-CSRF-Token"] = csrf;
    return headers;
  }

  function request(method, path, body, opts) {
    opts = opts || {};
    var init = { method: method, headers: {}, credentials: "same-origin" };
    if (method !== "GET" && method !== "HEAD") {
      var csrf = _readCookie("charon_csrf");
      if (csrf) init.headers["X-CSRF-Token"] = csrf;
    }
    if (body !== undefined && body !== null && !(body instanceof FormData)) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    } else if (body instanceof FormData) {
      init.body = body;
    }
    return fetch(API_BASE + path, init).then(function (res) {
      if (res.status === 401 && !opts.noRedirect) {
        if (typeof window.__charonOn401 === "function") return window.__charonOn401();
        if (location.pathname !== "/login.html") location.href = "/login.html";
        return Promise.reject(new Error("Not authenticated"));
      }
      var ct = res.headers.get("content-type") || "";
      var parse = ct.indexOf("application/json") >= 0 ? res.json() : res.text();
      return parse.then(function (data) {
        if (!res.ok) {
          var msg = data && data.error ? data.error : "Request failed (" + res.status + ")";
          var err = new Error(msg);
          err.status = res.status;
          err.data = data;
          throw err;
        }
        return data;
      });
    });
  }

  window.api = {
    base: API_BASE,
    csrfHeaders: _csrfHeaders,
    get: function (p, opts) { return request("GET", p, null, opts); },
    post: function (p, body, opts) { return request("POST", p, body, opts); },
    put: function (p, body, opts) { return request("PUT", p, body, opts); },
    patch: function (p, body, opts) { return request("PATCH", p, body, opts); },
    del: function (p, body, opts) { return request("DELETE", p, body, opts); },
    me: function () { return request("GET", "/auth/me", null, { noRedirect: true }); },
    logout: function () { return request("POST", "/auth/logout"); },

    // ── Polaris-shaped namespaces (business rule 22) ─────────────────────────
    // The same names and shapes settings-api.js (polaris's api.js) carries, so
    // code shared by both client layers — app.js's alert dot and notification
    // preference, push.js, the Events page's Alerts panel — reads `api.alerts`,
    // `api.conflicts` and `api.push` whichever layer the page loaded.
    alerts: {
      // { acknowledged?, cleared?, limit?, … } → { notifications, total, … }
      list: function (params) { return request("GET", "/alerts" + _toQuery(params)); },
      get: function (id) { return request("GET", "/alerts/" + encodeURIComponent(id)); },
      // `source` is audit provenance only ("ack_page" | "web_push_action").
      acknowledge: function (ids, note, source) {
        var body = { ids: ids, note: note };
        if (source) body.source = source;
        return request("POST", "/alerts/acknowledge", body);
      },
      clear: function (ids) { return request("POST", "/alerts/clear", { ids: ids }); },
    },
    conflicts: {
      // { mine?: 1 } → { conflicts, scope }
      list: function (params) { return request("GET", "/conflicts" + _toQuery(params)); },
      // → { count, scope } — counted by the caller's stored scope.
      count: function () { return request("GET", "/conflicts/count"); },
      // "mine" | "all"
      setScope: function (scope) { return request("PUT", "/conflicts/scope", { scope: scope }); },
      // Re-queue the enforcement sync for one drift / error row (enforcement:write).
      retry: function (id) { return request("POST", "/conflicts/" + encodeURIComponent(id) + "/retry", {}); },
    },
    push: {
      key: function () { return request("GET", "/push-subscriptions/key"); },
      subscribe: function (sub) { return request("POST", "/push-subscriptions", sub); },
      unsubscribe: function (endpoint) { return request("DELETE", "/push-subscriptions", { endpoint: endpoint }); },
      // How THIS account wants to be alerted: "email" | "push" | "any".
      preference: function () { return request("GET", "/me/notification-preference"); },
      setPreference: function (preference) { return request("PUT", "/me/notification-preference", { preference: preference }); },
    },
  };

  /** { a: 1, b: undefined } → "?a=1" (undefined / null / "" dropped). */
  function _toQuery(params) {
    if (!params) return "";
    var parts = [];
    Object.keys(params).forEach(function (k) {
      var v = params[k];
      if (v === undefined || v === null || v === "") return;
      parts.push(encodeURIComponent(k) + "=" + encodeURIComponent(String(v)));
    });
    return parts.length ? "?" + parts.join("&") : "";
  }
})();
