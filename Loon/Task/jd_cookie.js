/**
 * 京东主 App / 京东特价版 凭据提取 → BNCR 同步（兼容 Loon / FlClash(Concord)）
 *
 * 1. App 识别（按优先级）：
 *    - x-referer-package: com.jd.jdmobilelite / com.jd.jdlite → lite；com.360buy.jdmobile / com.jingdong.app.mall → app
 *    - jd-app: app_000043 → lite；app_000001 → app
 *    - URL query client: jdlite / jdltapp → lite
 *    - User-Agent: jdltapp; / JDMobileLite / JDLite → lite；JD4iPhone / JD4Android / com.jingdong.app.mall → app；
 *                  jdapp;...appBuild/N (N<50000 → lite, 否则 app)
 *    - 专属域名兜底；无法识别时放行并在含凭据时输出诊断日志，避免误判导致 wskey/jskey 混淆。
 *
 * 2. 上报策略：
 *    - 出口回退：优先走指定出口（默认 DIRECT）上报，成功立即放行原请求；仅网络错误或 HTTP 5xx 时退回默认路由重试。
 *    - 同步段抢占式去重 + 3 秒并发防抖，上报失败自动回滚。
 *
 * @author XiaoGe-LiBai
 * @license MIT
 */

const BNCR_ENDPOINTS = [
  { name: "bncr", url: "https://bncr.xiaoge.ink/api/jdck/receive" }
];
const BNCR_AUTH_TOKEN = "96358b36fc0769de2c8373d5e3582bb9";
const UPLOAD_ROUTE = "DIRECT";

const SCRIPT_VERSION = "2027-01-02.4";
// 调试开关：false 为正常去重模式（仅凭据变化时上报）；调试时可临时改为 true
const DISABLE_DEDUP = false;

const PIN_TTL_MS = 12 * 60 * 60 * 1000;
const PIN_REFRESH_MS = 30 * 60 * 1000;
const HIT_LOG_INTERVAL_MS = 60 * 1000;
const BURST_DEBOUNCE_MS = 3 * 1000;
const SUCCESS_NOTIFY_COOLDOWN_MS = 60 * 1000;
const FAIL_NOTIFY_COOLDOWN_MS = 10 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 5000;

const STORE_PIN_APP = "jd_loon_pin_app";
const STORE_PIN_LITE = "jd_loon_pin_lite";
const STORE_PTKEY_PREFIX = "jd_loon_ptkey_";
const STORE_WSKEY_PREFIX = "jd_loon_wskey_";
const STORE_JSKEY_PREFIX = "jd_loon_jskey_";
const STORE_BURST_PREFIX = "jd_loon_burst_";
const STORE_HIT_TS = "jd_loon_hit_ts";
const STORE_SUCCESS_NOTIFY_PREFIX = "jd_loon_ok_notify_";
const STORE_FAIL_NOTIFY_PREFIX = "jd_loon_fail_notify_";

const IGNORED_PINS = {
  unitroutertest: true,
  null: true,
  undefined: true
};

const LITE_EXCLUSIVE_HOSTS = {
  "perf-lite.m.jd.com": true,
  "saturn.jd.com": true,
  "uranus.jd.com": true,
  "h5speed.m.jd.com": true,
  "sdkfp.jd.com": true,
  "dsap.jd.com": true,
  "api-ai.jd.com": true,
  "squnit-api-ai.jd.com": true
};

const APP_EXCLUSIVE_HOSTS = {
  "mars.jd.com": true,
  "perf.m.jd.com": true,
  "un.m.jd.com": true,
  "item.m.jd.com": true,
  "in.m.jd.com": true,
  "payfinish.m.jd.com": true,
  "speedv4.m.jd.com": true,
  "speedv4-nobbr.m.jd.com": true,
  "speedv6.m.jd.com": true,
  "squnit-api.m.jd.com": true
};

const ARG_DEFAULTS = {
  uploadApp: true,
  uploadLite: true,
  qq: ""
};

// 预编译凭据存在性快速检测正则：非调试态下不含非空 pt_key / wskey 的请求直接 0 磁盘 I/O 放行
const FAST_CRED_RE = /(?:^|[;,])\s*(?:wskey|pt_key)=\s*[^;,\s]/;

(function main() {
  try {
    if (!$request || $request.method === "OPTIONS") {
      return $done({});
    }

    const headers = $request.headers || {};
    const parsed = collectCookie(headers);
    if (!DISABLE_DEDUP && (!parsed.cookie || !FAST_CRED_RE.test(parsed.cookie))) {
      return $done({});
    }

    const args = parseArgument(ARG_DEFAULTS);
    const uploadApp = !isOff(args.uploadApp);
    const uploadLite = !isOff(args.uploadLite);
    const userId = normalizeUserId(args.qq);

    const url = String($request.url || "");
    const host = hostOf(url);
    const meta = extractRequestMeta(url, headers);
    const appInfo = detectApp(host, meta);

    if (appInfo.app === "unknown") {
      const hasWskey = Boolean(parsed.cookie && pick(parsed.cookie, "wskey"));
      const hasPtKey = Boolean(parsed.cookie && pick(parsed.cookie, "pt_key"));
      if (hasWskey || hasPtKey) {
        const types = [hasPtKey ? "pt_key" : "", hasWskey ? "wskey" : ""].filter(Boolean).join("+");
        console.log(
          `⚠️ [京东凭据 v${SCRIPT_VERSION}] 发现 ${types} 但未识别 App，已放行 | host=${host}` +
          ` | client=${meta.client || "(空)"} | ua=${meta.ua.slice(0, 120) || "(空)"}` +
          ` | pkg=${meta.pkg || "(空)"} | jd-app=${meta.jdApp || "(空)"}`
        );
      } else {
        hitLog(`${host} | 未识别 App 来源，放行`);
      }
      return $done({});
    }

    if (appInfo.app === "app" && !uploadApp) {
      hitLog(`${host} | [主App] 开关已关闭，忽略请求`);
      return $done({});
    }
    if (appInfo.app === "lite" && !uploadLite) {
      hitLog(`${host} | [特价版] 开关已关闭，忽略请求`);
      return $done({});
    }

    if (!parsed.cookie) {
      hitLog(`${host} | [${appInfo.label}] 无 Cookie 头，放行`);
      return $done({});
    }

    const ptKey = pick(parsed.cookie, "pt_key");
    const wskey = pick(parsed.cookie, "wskey");
    const rawPin = pick(parsed.cookie, "pt_pin") || pick(parsed.cookie, "pin") || pick(parsed.cookie, "pwdt_id");
    const decodedPin = rawPin ? decodePin(rawPin) : "";
    const jecPin = !isValidPin(decodedPin) ? extractPinFromJec(headers) : "";
    const validPin = isValidPin(decodedPin) ? decodedPin : (isValidPin(jecPin) ? jecPin : "");

    if (!ptKey && !wskey) {
      if (rawPin && !validPin) {
        hitLog(`${host} | [${appInfo.label}] 忽略占位 pin=${decodedPin}`);
      } else {
        hitLog(`${host} | [${appInfo.label}] 无 pt_key/wskey (cookie头=${parsed.count})，放行`);
      }
      return $done({});
    }

    let pin = validPin;
    let effectiveRawPin = validPin ? rawPin : "";

    if (pin) {
      rememberPin(appInfo.app, pin, effectiveRawPin);
    } else {
      const recalled = recallPin(appInfo.app);
      pin = recalled.pin;
      effectiveRawPin = recalled.raw;
    }

    if (!pin) {
      hitLog(`${host} | [${appInfo.label}] 捕获到凭据但缺少 pin，放行`);
      return $done({});
    }

    return handleCredential({
      app: appInfo.app,
      label: appInfo.label,
      reason: appInfo.reason,
      host: host,
      pin: pin,
      rawPin: effectiveRawPin,
      ptKey: ptKey,
      wskey: wskey,
      userId: userId
    });
  } catch (err) {
    console.log(`❌ [京东凭据 v${SCRIPT_VERSION}] 脚本异常: ${(err && err.message) || err}`);
    return $done({});
  }
})();

function handleCredential(ctx) {
  const isLite = ctx.app === "lite";
  const encodedPin = encodeURIComponent(ctx.pin);
  const ptPinForCk = ctx.rawPin && /^[\x20-\x7E]+$/.test(ctx.rawPin) ? ctx.rawPin : encodedPin;

  if (isLite && !ctx.wskey) {
    hitLog(`${ctx.host} | [特价版] 已记忆 pin=${maskPin(ctx.pin)}，等待 wskey`);
    return $done({});
  }

  let ptKeyStore = "";
  let wskeyStore = "";
  let jskeyStore = "";
  let prevPtKey = "";
  let prevWskey = "";
  let prevJskey = "";
  let ptKeyChanged = false;
  let wskeyChanged = false;
  let jskeyChanged = false;

  if (isLite) {
    jskeyStore = STORE_JSKEY_PREFIX + ctx.pin;
    prevJskey = ctx.wskey ? ($persistentStore.read(jskeyStore) || "") : "";
    jskeyChanged = Boolean(ctx.wskey && (DISABLE_DEDUP || ctx.wskey !== prevJskey));
  } else {
    ptKeyStore = STORE_PTKEY_PREFIX + ctx.pin;
    wskeyStore = STORE_WSKEY_PREFIX + ctx.pin;
    prevPtKey = ctx.ptKey ? ($persistentStore.read(ptKeyStore) || "") : "";
    prevWskey = ctx.wskey ? ($persistentStore.read(wskeyStore) || "") : "";
    ptKeyChanged = Boolean(ctx.ptKey && (DISABLE_DEDUP || ctx.ptKey !== prevPtKey));
    wskeyChanged = Boolean(ctx.wskey && (DISABLE_DEDUP || ctx.wskey !== prevWskey));
  }

  if (!ptKeyChanged && !wskeyChanged && !jskeyChanged) {
    hitLog(`${ctx.host} | [${ctx.label}] ${maskPin(ctx.pin)} 凭据未变，跳过`);
    return $done({});
  }

  const changedParts = [];
  if (ptKeyChanged) changedParts.push("JD_COOKIE");
  if (wskeyChanged) changedParts.push("JD_WSCK");
  if (jskeyChanged) changedParts.push("jskey");

  // 测试态（DISABLE_DEDUP=true）仍保留 3 秒并发防抖，避免单次打开页面瞬间并发轰炸
  const burstKey = `${STORE_BURST_PREFIX}${ctx.app}_${ctx.pin}_${changedParts.join("_")}`;
  if (DISABLE_DEDUP) {
    const now = Date.now();
    const lastBurst = Number($persistentStore.read(burstKey) || 0);
    if (now - lastBurst < BURST_DEBOUNCE_MS) {
      return $done({});
    }
    $persistentStore.write(String(now), burstKey);
  }

  if (ptKeyChanged) $persistentStore.write(ctx.ptKey, ptKeyStore);
  if (wskeyChanged) $persistentStore.write(ctx.wskey, wskeyStore);
  if (jskeyChanged) $persistentStore.write(ctx.wskey, jskeyStore);

  const payload = {
    app: ctx.app,
    app_label: ctx.label,
    pin: ctx.pin,
    qq: ctx.userId,
    source: detectClientSource(),
    script_version: SCRIPT_VERSION
  };

  if (ptKeyChanged) {
    payload.pt_key = ctx.ptKey;
    payload.jd_cookie = `pt_key=${ctx.ptKey}; pt_pin=${ptPinForCk};`;
  }
  if (wskeyChanged) {
    payload.wskey = ctx.wskey;
    payload.jd_wsck = `pin=${encodedPin};wskey=${ctx.wskey};`;
  }
  if (jskeyChanged) {
    payload.jskey = ctx.wskey;
    payload.jd_jskey = `pin=${encodedPin};jskey=${ctx.wskey};`;
  }
  payload.full_ck = payload.jd_jskey || payload.jd_wsck || payload.jd_cookie || "";

  const changedLabel = changedParts.join(" + ");
  console.log(
    `[京东凭据 v${SCRIPT_VERSION}] [${ctx.label}/${ctx.reason}] ${ctx.host} | ` +
    `pin=${maskPin(ctx.pin)} | 变更=${changedLabel} | ` +
    `ck=${maskCredential(payload.full_ck)}${ctx.userId ? " | id=" + maskPin(ctx.userId) : ""}`
  );

  sendUpload(UPLOAD_ROUTE, payload, function (result) {
    try {
      if (result.ok) {
        console.log(`✅ [京东凭据 v${SCRIPT_VERSION}] 上报成功[${result.endpoint}/${result.route}]: ${result.msg}`);
        notifySuccessThrottled(
          ctx.app,
          ctx.pin,
          changedParts.join("_"),
          `🎉 京东${ctx.label}CK已同步`,
          `${maskPin(ctx.pin)} (${changedLabel})`,
          `${result.msg} · 通道 ${result.endpoint}(${result.route})`
        );
        return;
      }

      if (ptKeyChanged) $persistentStore.write(prevPtKey || undefined, ptKeyStore);
      if (wskeyChanged) $persistentStore.write(prevWskey || undefined, wskeyStore);
      if (jskeyChanged) $persistentStore.write(prevJskey || undefined, jskeyStore);
      if (DISABLE_DEDUP) $persistentStore.write(undefined, burstKey);

      console.log(`❌ [京东凭据 v${SCRIPT_VERSION}] 上报失败: ${result.detail}（已回滚去重）`);
      notifyFailureThrottled(
        ctx.app,
        ctx.pin,
        `⚠️ 京东${ctx.label}CK同步失败`,
        `${maskPin(ctx.pin)} (${changedLabel})`,
        result.detail.slice(0, 120)
      );
    } catch (cbErr) {
      console.log(`❌ [京东凭据 v${SCRIPT_VERSION}] 回调异常: ${(cbErr && cbErr.message) || cbErr}`);
    } finally {
      $done({});
    }
  });
}

function extractRequestMeta(url, headers) {
  const ua = getHeader(headers, "user-agent");
  const clientMatch = String(url).match(/[?&]client=([^&#]+)/i);
  return {
    pkg: getHeader(headers, "x-referer-package").toLowerCase(),
    jdApp: getHeader(headers, "jd-app").toLowerCase(),
    ua: ua,
    uaLower: ua.toLowerCase(),
    client: clientMatch ? decodePin(clientMatch[1]).toLowerCase() : ""
  };
}

function detectApp(host, meta) {
  const hHost = String(host || "").toLowerCase();

  if (meta.pkg.indexOf("com.jd.jdmobilelite") !== -1 || meta.pkg.indexOf("com.jd.jdlite") !== -1) {
    return { app: "lite", label: "特价版", reason: "x-referer-package" };
  }
  if (meta.pkg.indexOf("com.360buy.jdmobile") !== -1 || meta.pkg.indexOf("com.jingdong.app.mall") !== -1) {
    return { app: "app", label: "主App", reason: "x-referer-package" };
  }

  if (meta.jdApp === "app_000043") {
    return { app: "lite", label: "特价版", reason: "jd-app" };
  }
  if (meta.jdApp === "app_000001") {
    return { app: "app", label: "主App", reason: "jd-app" };
  }

  if (meta.client === "jdlite" || meta.client === "jdltapp") {
    return { app: "lite", label: "特价版", reason: `client:${meta.client}` };
  }

  if (
    meta.uaLower.indexOf("jdltapp;") === 0 ||
    meta.uaLower.indexOf("jdmobilelite") !== -1 ||
    meta.uaLower.indexOf("jdlite") !== -1
  ) {
    return { app: "lite", label: "特价版", reason: "ua:JDLite" };
  }
  if (
    meta.uaLower.indexOf("jd4iphone") !== -1 ||
    meta.uaLower.indexOf("jd4android") !== -1 ||
    meta.uaLower.indexOf("com.jingdong.app.mall") !== -1
  ) {
    return { app: "app", label: "主App", reason: "ua:JDMainApp" };
  }

  if (meta.uaLower.indexOf("jdapp;") === 0) {
    const buildMatch = meta.ua.match(/appBuild\/(\d+)/i);
    if (buildMatch) {
      const build = Number(buildMatch[1]);
      if (build > 0 && build < 50000) {
        return { app: "lite", label: "特价版", reason: `ua:appBuild/${build}` };
      }
      if (build >= 50000) {
        return { app: "app", label: "主App", reason: `ua:appBuild/${build}` };
      }
    }
    if (meta.uaLower.indexOf("android") !== -1 && meta.uaLower.indexOf("lite") === -1) {
      return { app: "app", label: "主App", reason: "ua:jdapp-android" };
    }
  }

  if (LITE_EXCLUSIVE_HOSTS[hHost]) {
    return { app: "lite", label: "特价版", reason: "host" };
  }
  if (APP_EXCLUSIVE_HOSTS[hHost]) {
    return { app: "app", label: "主App", reason: "host" };
  }

  return { app: "unknown", label: "未知", reason: "none" };
}

/**
 * 优先走指定出口（默认 DIRECT）做主备 Failover；
 * 仅在整轮均因网络错误或 5xx 失败时，退回「默认路由」再试一轮。
 */
function sendUpload(primaryRoute, payload, done) {
  uploadWithFailover(primaryRoute, payload, 0, [], function (first) {
    if (first.ok || first.stopFallback || !primaryRoute) {
      return done(first);
    }
    console.log(`⚠️ [京东凭据 v${SCRIPT_VERSION}] 出口 ${primaryRoute} 失败（${first.detail}），退回默认路由重试`);
    uploadWithFailover("", payload, 0, [], function (second) {
      if (second.ok) return done(second);
      return done({
        ok: false,
        detail: `${primaryRoute}: ${first.detail} | 默认路由: ${second.detail}`
      });
    });
  });
}

/**
 * 主备 Failover 上报：先打主域名，成功立刻放行原请求；仅网络异常或 5xx 时切换备用域名
 */
function uploadWithFailover(route, payload, index, errors, done) {
  const routeLabel = route || "默认路由";
  if (index >= BNCR_ENDPOINTS.length) {
    return done({ ok: false, detail: errors.join(" | ") });
  }
  const endpoint = BNCR_ENDPOINTS[index];
  tryUpload(endpoint, route, payload, function (r) {
    if (r.ok) {
      return done({ ok: true, endpoint: endpoint.name, route: routeLabel, msg: r.msg });
    }
    errors.push(`${endpoint.name}: ${r.detail}`);
    // 4xx 属于鉴权或业务错误，换域名或换出口均无意义，直接终止
    if (r.status >= 400 && r.status < 500) {
      return done({ ok: false, stopFallback: true, detail: errors.join(" | ") });
    }
    uploadWithFailover(route, payload, index + 1, errors, done);
  });
}

function tryUpload(endpoint, route, payload, cb) {
  const options = {
    url: endpoint.url,
    headers: {
      "Content-Type": "application/json",
      "X-Auth-Token": BNCR_AUTH_TOKEN,
      "User-Agent": `JD-CK-Sync/${SCRIPT_VERSION}`
    },
    body: JSON.stringify(payload),
    timeout: REQUEST_TIMEOUT_MS
  };
  if (route) options.node = route;

  $httpClient.post(options, function (error, response, data) {
    if (error) {
      return cb({ ok: false, status: 0, detail: `网络错误: ${error}` });
    }
    const status = response ? (response.status || response.statusCode || 0) : 0;
    let res = {};
    try {
      res = JSON.parse(data || "{}");
    } catch (e) {
      res = {};
    }
    if (status === 200 && (res.code === 0 || res.code === 200)) {
      return cb({ ok: true, status: status, msg: res.msg || "ok" });
    }
    return cb({ ok: false, status: status, detail: describeFailure(status, data) });
  });
}

function detectClientSource() {
  if (typeof $loon !== "undefined") return "loon-plugin";
  if (typeof $environment !== "undefined" && $environment && $environment.system) {
    return "flclash-sgmodule";
  }
  return "proxy-script";
}

function describeFailure(status, body) {
  const snippet = String(body || "").replace(/\s+/g, " ").trim().slice(0, 90);
  if (/<html|<!doctype|nginx|not found/i.test(snippet)) {
    return `HTTP ${status}（返回HTML而非JSON）: ${snippet}`;
  }
  return `HTTP ${status}: ${snippet || "空响应"}`;
}

function notifySafe(title, subtitle, body) {
  try {
    $notification.post(title, subtitle, body);
  } catch (e) {
    // 忽略通知异常
  }
}

function notifySuccessThrottled(app, pin, kind, title, subtitle, body) {
  const key = STORE_SUCCESS_NOTIFY_PREFIX + app + "_" + pin + "_" + kind;
  const now = Date.now();
  const lastTs = Number($persistentStore.read(key) || 0);
  if (now - lastTs < SUCCESS_NOTIFY_COOLDOWN_MS) return;
  $persistentStore.write(String(now), key);
  notifySafe(title, subtitle, body);
}

function notifyFailureThrottled(app, pin, title, subtitle, body) {
  const key = STORE_FAIL_NOTIFY_PREFIX + app + "_" + pin;
  const now = Date.now();
  const lastTs = Number($persistentStore.read(key) || 0);
  if (now - lastTs < FAIL_NOTIFY_COOLDOWN_MS) return;
  $persistentStore.write(String(now), key);
  notifySafe(title, subtitle, body);
}

function hitLog(message) {
  const now = Date.now();
  if (now - Number($persistentStore.read(STORE_HIT_TS) || 0) < HIT_LOG_INTERVAL_MS) return;
  $persistentStore.write(String(now), STORE_HIT_TS);
  console.log(`[京东凭据 v${SCRIPT_VERSION}] ${message}`);
}

function rememberPin(app, pin, rawPin) {
  const key = app === "lite" ? STORE_PIN_LITE : STORE_PIN_APP;
  const prev = readPinStore(key);
  if (prev.pin === pin && Date.now() - prev.ts < PIN_REFRESH_MS) return;
  $persistentStore.write(JSON.stringify({ pin: pin, raw: rawPin, ts: Date.now() }), key);
}

function recallPin(app) {
  const key = app === "lite" ? STORE_PIN_LITE : STORE_PIN_APP;
  return readPinStore(key);
}

function readPinStore(key) {
  const raw = $persistentStore.read(key);
  if (!raw) return { pin: "", raw: "", ts: 0 };
  try {
    const data = JSON.parse(raw);
    const ts = Number(data.ts || 0);
    if (Date.now() - ts > PIN_TTL_MS) return { pin: "", raw: "", ts: 0 };
    const pin = String(data.pin || "");
    if (!isValidPin(pin)) return { pin: "", raw: "", ts: 0 };
    return { pin: pin, raw: String(data.raw || ""), ts: ts };
  } catch (e) {
    return { pin: "", raw: "", ts: 0 };
  }
}

function isValidPin(pin) {
  const s = String(pin || "").trim();
  if (!s || s.length < 2) return false;
  return !IGNORED_PINS[s.toLowerCase()];
}

function collectCookie(headers) {
  const raw = [];
  let count = 0;
  Object.keys(headers || {}).forEach(function (name) {
    if (!/^cookie(?:[#_]?\d+)?$/i.test(String(name))) return;
    count++;
    const value = headers[name];
    if (Array.isArray(value)) {
      value.forEach(function (v) { if (v) raw.push(String(v)); });
    } else if (value) {
      raw.push(String(value));
    }
  });
  return { cookie: raw.join("; ").replace(/[\r\n]+/g, "; ").trim(), count: count };
}

function pick(cookie, name) {
  const re = new RegExp("(?:^|[;,])\\s*" + name + "=([^;,]+)");
  const m = String(cookie).match(re);
  return m ? m[1].trim() : "";
}

function getHeader(headers, targetName) {
  const lower = String(targetName).toLowerCase();
  const keys = Object.keys(headers || {});
  for (let i = 0; i < keys.length; i++) {
    if (String(keys[i]).toLowerCase() === lower) {
      const val = headers[keys[i]];
      if (Array.isArray(val)) return String(val[0] || "").trim();
      return String(val == null ? "" : val).trim();
    }
  }
  return "";
}

function hostOf(url) {
  const m = String(url || "").match(/^https?:\/\/([^\/:?#]+)/i);
  return m ? m[1].toLowerCase() : "(未知)";
}

function decodePin(value) {
  try {
    return decodeURIComponent(value);
  } catch (e) {
    return value;
  }
}

/**
 * 从请求头 j-e-c（ciphertype=5 自定义 Base64 字母表）中解出明文 pin。
 * 背景：Loon 3.5.5(1037) 在 HTTP/2 多同名 cookie 头场景下只向脚本暴露最后一条 cookie 头，
 * 导致 saturn.jd.com / h5speed.m.jd.com 等请求丢失 pt_pin；而 api.m.jd.com 的 wskey 请求
 * 虽然不含 Cookie pin，但请求头 j-e-c 中自带可还原的 cipher.pin。
 */
function extractPinFromJec(headers) {
  const raw = getHeader(headers, "j-e-c");
  if (!raw) return "";
  try {
    const obj = JSON.parse(decodePin(raw));
    if (!obj || Number(obj.ciphertype) !== 5 || !obj.cipher || !obj.cipher.pin) return "";
    const decoded = decodeJdCipher5(String(obj.cipher.pin));
    return decoded ? decodePin(decoded).trim() : "";
  } catch (e) {
    return "";
  }
}

function decodeJdCipher5(str) {
  const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let mapped = "";
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === "=") {
      mapped += "=";
      continue;
    }
    let idx = B64.indexOf(ch);
    if (idx === -1) return "";
    if (idx >= 0 && idx < 10) idx += 10;
    else if (idx >= 10 && idx < 20) idx -= 10;
    else if (idx >= 30 && idx < 40) idx += 10;
    else if (idx >= 40 && idx < 50) idx -= 10;
    mapped += B64[idx];
  }
  return base64DecodeUtf8(mapped);
}

function base64DecodeUtf8(b64) {
  const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const clean = String(b64 || "").replace(/=+$/, "");
  const bytes = [];
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < clean.length; i++) {
    const v = B64.indexOf(clean[i]);
    if (v === -1) return "";
    buffer = (buffer << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 0xff);
    }
  }
  try {
    let pct = "";
    for (let i = 0; i < bytes.length; i++) {
      pct += "%" + ("0" + bytes[i].toString(16)).slice(-2);
    }
    return decodeURIComponent(pct);
  } catch (e) {
    return "";
  }
}

function normalizeUserId(value) {
  const s = String(value == null ? "" : value).trim();
  if (!s || s.length < 2 || s.length > 80) return "";
  if (/[\r\n\t\x00-\x1F\x7F]/.test(s)) return "";
  // 拦截未被代理引擎替换的模板占位符（如 {{{qq}}} / {qq}）
  if (/^\{\{?\{?[A-Za-z0-9_]+\}?\}?\}$/.test(s)) return "";
  return s;
}

function maskPin(pin) {
  const s = String(pin || "");
  if (s.length <= 4) return s ? s[0] + "***" : "";
  return s.slice(0, 3) + "***" + s.slice(-3);
}

function maskSecret(val) {
  const s = String(val || "");
  if (!s) return "";
  if (s.length <= 12) return s.slice(0, 2) + "***";
  return s.slice(0, 8) + "..." + s.slice(-4);
}

function maskCredential(ck) {
  return String(ck || "")
    .replace(/((?:pt_key|wskey|jskey)=)([^;\s]+)/gi, function (_, k, v) {
      return k + maskSecret(v);
    })
    .replace(/((?:pt_pin|pin)=)([^;\s]+)/gi, function (_, k, v) {
      return k + maskPin(decodePin(v));
    });
}

function parseArgument(defaults) {
  const out = Object.assign({}, defaults);
  if (typeof $argument === "undefined" || $argument === null) return out;

  if (Array.isArray($argument)) {
    const keys = Object.keys(defaults);
    keys.forEach(function (k, i) {
      if (i < $argument.length && $argument[i] !== undefined) out[k] = $argument[i];
    });
    return out;
  }
  if (typeof $argument === "object") {
    return Object.assign(out, $argument);
  }

  const text = String($argument).trim();
  if (!text) return out;
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) {
      const keys = Object.keys(defaults);
      keys.forEach(function (k, i) {
        if (i < parsed.length && parsed[i] !== undefined) out[k] = parsed[i];
      });
      return out;
    }
    if (parsed && typeof parsed === "object") {
      return Object.assign(out, parsed);
    }
  } catch (e) {
    // 非 JSON，按 key=value 列表解析
  }

  text.split(/[,&]/).forEach(function (kv) {
    const idx = kv.indexOf("=");
    if (idx <= 0) return;
    out[kv.slice(0, idx).trim()] = decodePin(kv.slice(idx + 1).trim());
  });
  return out;
}

function isOff(value) {
  if (value === false) return true;
  if (typeof value === "number") return value === 0;
  return /^(false|0|no|off)$/i.test(String(value == null ? "" : value).trim());
}
