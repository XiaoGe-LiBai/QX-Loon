/**
 * Loon http-request script: 京东主 App / 京东特价版 凭据提取 → Bncr 同步
 *
 * 基于两份实抓 HAR（167 特价版 / 169 主 App）重构：
 *   1. App 识别（按优先级）：
 *      - x-referer-package: com.jd.jdmobilelite → lite；com.360buy.jdmobile → app
 *      - jd-app: app_000043 → lite；app_000001 → app
 *      - User-Agent: JDMobileLite → lite；JD4iPhone → app；jdapp;...appBuild/N (N<50000 → lite, 否则 app)
 *      - 专属域名兜底：
 *        lite: perf-lite.m.jd.com / saturn.jd.com / uranus.jd.com / h5speed.m.jd.com /
 *              sdkfp.jd.com / dsap.jd.com / api-ai.jd.com / squnit-api-ai.jd.com
 *        app : mars.jd.com / perf.m.jd.com / un.m.jd.com / item.m.jd.com / in.m.jd.com /
 *              payfinish.m.jd.com / speedv4.m.jd.com / speedv4-nobbr.m.jd.com / speedv6.m.jd.com
 *      无法识别时直接放行，避免误判导致 wskey / jskey 混淆。
 *
 *   2. 开关控制（插件配置仅保留 3 项）：
 *      - uploadApp : 京东APP上传开关，关闭后忽略主 App 请求
 *      - uploadLite: 京东特价版上传开关，关闭后忽略特价版请求
 *      - qq        : 可选标识（如 QQ 号），透传给 BNCR 用于通知用户
 *
 *   3. 上报格式：
 *      - 主 App JD_COOKIE : pt_key=<pt_key>; pt_pin=<pt_pin>;
 *      - 主 App JD_WSCK   : pin=<pin>;wskey=<wskey>;
 *      - 特价版 jskey     : pin=<pin>;jskey=<wskey>;  （抓包字段为 wskey，上传时强制改为 jskey）
 *      注：特价版的 pt_key 请求仅用于记忆 pin（特价版 wskey 请求均不含 pin/pt_pin），不上报为主 App JD_COOKIE。
 *
 *   4. 去重与脱敏：
 *      - 同步段抢占式去重（pt_key / wskey / jskey 分开记录），上报失败按值回滚。
 *      - 过滤 unitRouterTest 等占位 pin，防止污染记忆。
 *      - 所有日志默认脱敏，不输出明文 pt_key / wskey / jskey。
 *
 * @author XiaoGe-LiBai
 * @license MIT
 */

// 冗余投递：并发上报两个域名，任一成功即算成功
const BNCR_ENDPOINTS = [
  { name: "bncr", url: "https://bncr.xiaoge.ink/api/jdck/receive" },
  { name: "bncr2", url: "https://bncr2.xiaoge.ink/api/jdck/receive" }
];
const BNCR_AUTH_TOKEN = "96358b36fc0769de2c8373d5e3582bb9";
const UPLOAD_ROUTE = "DIRECT";

const SCRIPT_VERSION = "2026-12-31.2";
// 临时测试开关：true 时关闭凭据去重，每次抓到都会上报（测试完成后改回 false）
const DISABLE_DEDUP = true;

const PIN_TTL_MS = 12 * 60 * 60 * 1000;
const PIN_REFRESH_MS = 30 * 60 * 1000;
const HIT_LOG_INTERVAL_MS = 60 * 1000;
const FAIL_NOTIFY_COOLDOWN_MS = 10 * 60 * 1000;

const STORE_PIN_APP = "jd_loon_pin_app";
const STORE_PIN_LITE = "jd_loon_pin_lite";
const STORE_PTKEY_PREFIX = "jd_loon_ptkey_";
const STORE_WSKEY_PREFIX = "jd_loon_wskey_";
const STORE_JSKEY_PREFIX = "jd_loon_jskey_";
const STORE_HIT_TS = "jd_loon_hit_ts";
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

// 插件配置默认值：只有显式关断才视为关闭，防止参数缺失导致静默停摆
const ARG_DEFAULTS = {
  uploadApp: true,
  uploadLite: true,
  qq: ""
};

(function main() {
  try {
    if (!$request || $request.method === "OPTIONS") {
      return $done({});
    }

    const args = parseArgument(ARG_DEFAULTS);
    const uploadApp = !isOff(args.uploadApp);
    const uploadLite = !isOff(args.uploadLite);
    const qq = normalizeQQ(args.qq);

    const headers = $request.headers || {};
    const host = hostOf($request.url);
    const appInfo = detectApp(host, headers);

    if (appInfo.app === "unknown") {
      const parsedUnknown = collectCookie(headers);
      const hasWskey = Boolean(parsedUnknown.cookie && pick(parsedUnknown.cookie, "wskey"));
      if (hasWskey) {
        const ua = getHeader(headers, "user-agent").slice(0, 120);
        const pkg = getHeader(headers, "x-referer-package");
        const jdApp = getHeader(headers, "jd-app");
        console.log(
          `⚠️ [京东凭据 v${SCRIPT_VERSION}] 发现 wskey 但未识别 App，已放行 | host=${host}` +
          ` | ua=${ua || "(空)"} | pkg=${pkg || "(空)"} | jd-app=${jdApp || "(空)"}`
        );
      } else {
        hitLog(`${host} | 未识别 App 来源，放行`);
      }
      return $done({});
    }

    // 关闭对应开关后直接忽略对应 App 的所有请求
    if (appInfo.app === "app" && !uploadApp) {
      hitLog(`${host} | [主App] 开关已关闭，忽略请求`);
      return $done({});
    }
    if (appInfo.app === "lite" && !uploadLite) {
      hitLog(`${host} | [特价版] 开关已关闭，忽略请求`);
      return $done({});
    }

    const parsed = collectCookie(headers);
    if (!parsed.cookie) {
      hitLog(`${host} | [${appInfo.label}] 无 Cookie 头，放行`);
      return $done({});
    }

    const ptKey = pick(parsed.cookie, "pt_key");
    const wskey = pick(parsed.cookie, "wskey");
    const rawPin = pick(parsed.cookie, "pt_pin") || pick(parsed.cookie, "pin") || pick(parsed.cookie, "pwdt_id");
    const decodedPin = rawPin ? decodePin(rawPin) : "";
    const validPin = isValidPin(decodedPin) ? decodedPin : "";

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
      qq: qq
    });
  } catch (err) {
    console.log(`❌ [京东凭据 v${SCRIPT_VERSION}] 脚本异常: ${(err && err.message) || err}`);
    return $done({});
  }
})();

/**
 * 组装凭据、抢占式去重并上报 BNCR
 */
function handleCredential(ctx) {
  const isLite = ctx.app === "lite";
  const encodedPin = encodeURIComponent(ctx.pin);
  const ptPinForCk = ctx.rawPin || encodedPin;

  // 特价版仅上报 jskey（由抓包 wskey 改名而来）；pt_key 仅用于上面记忆 pin
  if (isLite && !ctx.wskey) {
    hitLog(`${ctx.host} | [特价版] 已记忆 pin=${maskPin(ctx.pin)}，等待 wskey`);
    return $done({});
  }

  const ptKeyStore = STORE_PTKEY_PREFIX + ctx.pin;
  const wskeyStore = STORE_WSKEY_PREFIX + ctx.pin;
  const jskeyStore = STORE_JSKEY_PREFIX + ctx.pin;

  const prevPtKey = !isLite ? ($persistentStore.read(ptKeyStore) || "") : "";
  const prevWskey = !isLite ? ($persistentStore.read(wskeyStore) || "") : "";
  const prevJskey = isLite ? ($persistentStore.read(jskeyStore) || "") : "";

  const ptKeyChanged = Boolean(!isLite && ctx.ptKey && (DISABLE_DEDUP || ctx.ptKey !== prevPtKey));
  const wskeyChanged = Boolean(!isLite && ctx.wskey && (DISABLE_DEDUP || ctx.wskey !== prevWskey));
  const jskeyChanged = Boolean(isLite && ctx.wskey && (DISABLE_DEDUP || ctx.wskey !== prevJskey));

  if (!ptKeyChanged && !wskeyChanged && !jskeyChanged) {
    hitLog(`${ctx.host} | [${ctx.label}] ${maskPin(ctx.pin)} 凭据未变，跳过`);
    return $done({});
  }

  // 抢占式写入去重状态，防止 App 并发请求导致重复上报
  if (ptKeyChanged) $persistentStore.write(ctx.ptKey, ptKeyStore);
  if (wskeyChanged) $persistentStore.write(ctx.wskey, wskeyStore);
  if (jskeyChanged) $persistentStore.write(ctx.wskey, jskeyStore);

  const payload = {
    app: ctx.app,
    app_label: ctx.label,
    pin: ctx.pin,
    qq: ctx.qq,
    source: "loon-plugin",
    script_version: SCRIPT_VERSION,
    callback_id: BNCR_AUTH_TOKEN
  };

  const changedParts = [];
  if (ptKeyChanged) {
    payload.pt_key = ctx.ptKey;
    payload.jd_cookie = `pt_key=${ctx.ptKey}; pt_pin=${ptPinForCk};`;
    changedParts.push("JD_COOKIE");
  }
  if (wskeyChanged) {
    payload.wskey = ctx.wskey;
    payload.jd_wsck = `pin=${encodedPin};wskey=${ctx.wskey};`;
    changedParts.push("JD_WSCK");
  }
  if (jskeyChanged) {
    payload.jskey = ctx.wskey;
    payload.jd_jskey = `pin=${encodedPin};jskey=${ctx.wskey};`;
    changedParts.push("jskey");
  }
  payload.full_ck = payload.jd_jskey || payload.jd_wsck || payload.jd_cookie || "";

  const changedLabel = changedParts.join(" + ");
  console.log(
    `[京东凭据 v${SCRIPT_VERSION}] [${ctx.label}/${ctx.reason}] ${ctx.host} | ` +
    `pin=${maskPin(ctx.pin)} | 变更=${changedLabel} | ` +
    `ck=${maskCredential(payload.full_ck)}${ctx.qq ? " | qq=" + maskPin(ctx.qq) : ""}`
  );

  sendUpload(UPLOAD_ROUTE, payload, function (result, usedRoute) {
    try {
      if (result.ok) {
        console.log(`✅ [京东凭据 v${SCRIPT_VERSION}] 上报成功[${usedRoute}]: ${result.msg}`);
        notifySafe(
          `🎉 京东${ctx.label}CK已同步`,
          `${maskPin(ctx.pin)} (${changedLabel})`,
          `已送达 ${result.delivered.join(" + ")}`
        );
        return;
      }

      // 失败回滚去重记录，下次请求可自然重试（按 Loon 文档，删除 key 传 undefined 而非空串）
      if (ptKeyChanged) $persistentStore.write(prevPtKey || undefined, ptKeyStore);
      if (wskeyChanged) $persistentStore.write(prevWskey || undefined, wskeyStore);
      if (jskeyChanged) $persistentStore.write(prevJskey || undefined, jskeyStore);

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

/**
 * 识别请求来源是京东主 App ("app") 还是京东特价版 ("lite")
 */
function detectApp(host, headers) {
  const hHost = String(host || "").toLowerCase();
  const pkg = getHeader(headers, "x-referer-package").toLowerCase();
  const jdApp = getHeader(headers, "jd-app").toLowerCase();
  const ua = getHeader(headers, "user-agent");
  const uaLower = ua.toLowerCase();

  if (pkg.indexOf("com.jd.jdmobilelite") !== -1 || pkg.indexOf("com.jd.jdlite") !== -1) {
    return { app: "lite", label: "特价版", reason: "x-referer-package" };
  }
  if (pkg.indexOf("com.360buy.jdmobile") !== -1 || pkg.indexOf("com.jingdong.app.mall") !== -1) {
    return { app: "app", label: "主App", reason: "x-referer-package" };
  }

  if (jdApp === "app_000043") {
    return { app: "lite", label: "特价版", reason: "jd-app" };
  }
  if (jdApp === "app_000001") {
    return { app: "app", label: "主App", reason: "jd-app" };
  }

  if (uaLower.indexOf("jdmobilelite") !== -1 || uaLower.indexOf("jdlite") !== -1) {
    return { app: "lite", label: "特价版", reason: "ua:JDMobileLite" };
  }
  if (
    uaLower.indexOf("jd4iphone") !== -1 ||
    uaLower.indexOf("jd4android") !== -1 ||
    uaLower.indexOf("com.jingdong.app.mall") !== -1
  ) {
    return { app: "app", label: "主App", reason: "ua:JDMainApp" };
  }

  if (uaLower.indexOf("jdapp;") === 0) {
    const buildMatch = ua.match(/appBuild\/(\d+)/i);
    if (buildMatch) {
      const build = Number(buildMatch[1]);
      if (build > 0 && build < 50000) {
        return { app: "lite", label: "特价版", reason: `ua:appBuild/${build}` };
      }
      if (build >= 50000) {
        return { app: "app", label: "主App", reason: `ua:appBuild/${build}` };
      }
    }
    if (uaLower.indexOf("android") !== -1) {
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
 * 带降级的并发上报：优先指定出口，失败则退回默认路由重试一轮
 */
function sendUpload(route, payload, done) {
  uploadRound(route, payload, function (first) {
    if (first.ok || !route) return done(first, route || "默认路由");
    console.log(`⚠️ [京东凭据 v${SCRIPT_VERSION}] 出口 ${route} 失败，退回默认路由重试`);
    uploadRound("", payload, function (second) {
      if (second.ok) return done(second, "默认路由");
      return done({ ok: false, detail: `${route}: ${first.detail} | 默认: ${second.detail}` }, "两轮均失败");
    });
  });
}

function uploadRound(route, payload, cb) {
  const results = [];
  let pending = BNCR_ENDPOINTS.length;

  BNCR_ENDPOINTS.forEach(function (endpoint, i) {
    tryUpload(endpoint, route, payload, function (r) {
      results[i] = r;
      pending -= 1;
      if (pending > 0) return;

      const okList = results.filter(function (x) { return x.ok; });
      if (okList.length) {
        cb({
          ok: true,
          delivered: okList.map(function (x) { return x.name; }),
          msg: okList[0].msg
        });
      } else {
        cb({
          ok: false,
          detail: results.map(function (x) { return `${x.name}: ${x.detail}`; }).join(" | ")
        });
      }
    });
  });
}

function tryUpload(endpoint, route, payload, cb) {
  const options = {
    url: endpoint.url,
    headers: {
      "Content-Type": "application/json",
      "X-Auth-Token": BNCR_AUTH_TOKEN,
      "User-Agent": resolveUserAgent()
    },
    body: JSON.stringify(payload),
    timeout: 10000
  };
  if (route) options.node = route;

  $httpClient.post(options, function (error, response, data) {
    if (error) {
      return cb({ ok: false, name: endpoint.name, detail: `网络错误: ${error}` });
    }
    const status = response ? (response.status || response.statusCode) : 0;
    let res = {};
    try {
      res = JSON.parse(data || "{}");
    } catch (e) {
      res = {};
    }
    if (status === 200 && (res.code === 0 || res.code === 200)) {
      return cb({ ok: true, name: endpoint.name, msg: res.msg || "ok" });
    }
    return cb({ ok: false, name: endpoint.name, detail: describeFailure(status, data) });
  });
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
  // 仅读取同 App 的 pin 记忆，不做跨 App 兜底，避免双开不同账号时串号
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
    if (String(name).toLowerCase().indexOf("cookie") !== 0) return;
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

function normalizeQQ(value) {
  const s = String(value == null ? "" : value).trim();
  return /^\d{5,15}$/.test(s) ? s : "";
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
  if (typeof $argument === "object" && $argument) {
    return Object.assign(out, $argument);
  }
  const text = String(typeof $argument === "string" ? $argument : "").trim();
  if (!text) return out;
  try {
    return Object.assign(out, JSON.parse(text));
  } catch (e) {
    text.split(/[,&]/).forEach(function (kv) {
      const idx = kv.indexOf("=");
      if (idx <= 0) return;
      out[kv.slice(0, idx).trim()] = decodePin(kv.slice(idx + 1).trim());
    });
    return out;
  }
}

function isOff(value) {
  if (value === false) return true;
  if (typeof value === "number") return value === 0;
  return /^(false|0|no|off)$/i.test(String(value == null ? "" : value).trim());
}

function resolveUserAgent() {
  return getHeader($request && $request.headers, "user-agent") ||
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";
}
