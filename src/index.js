import { handleV2 } from "./v2.js";

/**
 * sub-worker v2.3.2
 *
 * 固定订阅入口 + 多机器自动上报 + WebUI 机器/节点管理 + 客户端格式适配
 *
 * 权限（SW-01）
 *   ADMIN_TOKEN     管理：WebUI + /api/v1/* 全部管理接口（不进入任何订阅 URL）
 *   READ_TOKEN      只读：/sub/... 订阅读取
 *   每机上报密钥    POST /api/v1/report/:machine，只能在授权的那台机器上写
 *   REPORT_TOKEN    可选全局上报密钥（迁移期兼容）
 *   TOKEN           旧共享密钥，ALLOW_LEGACY_TOKEN=0 时彻底禁用
 *
 * 存储（SW-03/SW-09：自动快照与手工覆盖分开，互不覆盖）
 *   report:<machine>    { machine, content, hash, bytes, updated_at }
 *   manual:<machine>    { machine, nodes, updated_at }
 *   tokenhash:<machine> sha256(按机上报密钥)
 *   meta:machine_order  [machine...]
 *   兼容读取旧版 sub:<machine>
 *
 * 读取：GET /sub/:machine/:token  |  GET /sub/all/:token  |  GET /sub/:token
 * 格式：?format=clash|singbox|base64，或 ?clash / ?singbox / ?b64
 * WebUI：GET /ui
 */

const VERSION = "2.3.2";
const MAX_BODY = 512 * 1024;
const MAX_NODES = 500;
const MAX_LINK = 8192;
const MACHINE_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();
const B64_CHUNK = 0x6000; // 24576 bytes: multiple of 3 & stack-safe for apply()
const LINK_PARSE_CACHE = new Map();
const LINK_PARSE_CACHE_MAX = 2048;
const LINK_PARSE_CACHE_CHARS_MAX = 512 * 1024;
let linkParseCacheChars = 0;
const HAS_OWN = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const OTTER_LINK_RE = /^otter:\/\//i;
const VMESS_LINK_RE = /^vmess:\/\//i;
const URI_LINK_RE = /^[a-z][a-z0-9+.-]*:\/\//i;
const LINK_CONTROL_RE = /[\x00-\x1f\x7f\u0085\u{2028}\u{2029}]/u;
const SNELL_CONTROL_RE = /[\x00-\x08\x0a-\x1f\x7f\u0085\u{2028}\u{2029}]/u;
// Match complete UA product tokens, never substrings such as bottom/risotto/ottobar.
const OTTO_UA_RE = /(?:^|[\s(;])otto(?:[ _-]+x)?(?=\/|[\s();]|$)/i;

function cacheParsedLink(key, parsed) {
  // All parser fields are scalars. Freeze once so no request can alter another
  // request's cached transport, credentials or display label.
  if (parsed) Object.freeze(parsed);
  if (key.length > MAX_LINK) return parsed;
  const hit = LINK_PARSE_CACHE.get(key);
  if (hit !== undefined) return hit;
  while (LINK_PARSE_CACHE.size >= LINK_PARSE_CACHE_MAX || linkParseCacheChars + key.length > LINK_PARSE_CACHE_CHARS_MAX) {
    const first = LINK_PARSE_CACHE.keys().next().value;
    if (first === undefined) break;
    LINK_PARSE_CACHE.delete(first);
    linkParseCacheChars -= first.length;
  }
  LINK_PARSE_CACHE.set(key, parsed);
  linkParseCacheChars += key.length;
  return parsed;
}

function cachedParseLink(link) {
  const key = String(link || "");
  const hit = LINK_PARSE_CACHE.get(key);
  if (hit === undefined) return cacheParsedLink(key, parseLink(key));
  // Map insertion order supplies bounded O(1) LRU eviction, not FIFO churn.
  LINK_PARSE_CACHE.delete(key);
  LINK_PARSE_CACHE.set(key, hit);
  return hit;
}

// Renaming changes only a display label. Seed aliases only when a fresh parse
// would have exactly the same fields (not an empty-name parser fallback).
function namedLink(link, name, parsed = cachedParseLink(link)) {
  name = String(name).toWellFormed();
  let next;
  if (VMESS_LINK_RE.test(link)) {
    if (!parsed) throw new Error("invalid_vmess_link");
    if (parsed.name === name) return link;
    const config = vmessConfig(link);
    config.ps = name;
    next = "vmess://" + encodeBase64(JSON.stringify(config));
  } else if (!URI_LINK_RE.test(link)) {
    if (parsed?.kind !== "snell" || !name.trim() || /[=\x00-\x1f\x7f\u0085\u{2028}\u{2029}]/u.test(name)) throw new Error("invalid_node_name");
    name = name.trim();
    next = name + link.slice(link.indexOf("="));
  } else {
    const hash = link.indexOf("#");
    next = (hash < 0 ? link : link.slice(0, hash)) + "#" + encodeURIComponent(name);
  }
  if (parsed && name) cacheParsedLink(next, { ...parsed, name, ...(parsed.kind === "otter" ? { link: next } : {}) });
  return next;
}

const UI_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>sub-worker · 节点管理</title>
<style>
:root{
  --bg:#f4f5f7;--panel:#fff;--panel-2:#f8f9fb;--line:#e3e6ec;--line-2:#eef0f4;
  --ink:#0f172a;--ink-2:#334155;--sub:#64748b;--sub-2:#94a3b8;
  --acc:#4f46e5;--acc-text:#4338ca;--acc-soft:#eef2ff;--acc-line:rgba(79,70,229,.28);--on-acc:#fff;
  --ok:#059669;--ok-soft:#ecfdf5;--warn:#b45309;--warn-soft:#fffbeb;--err:#dc2626;--err-soft:#fef2f2;
  --ring:rgba(79,70,229,.16);
  --shadow:0 1px 2px rgba(16,24,40,.06),0 1px 3px rgba(16,24,40,.04);
  --shadow-lg:0 18px 44px rgba(16,24,40,.16),0 2px 8px rgba(16,24,40,.06);
  --r:14px;
  --mono:ui-monospace,SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace;
  --sans:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;
  color-scheme:light;
}
html[data-theme="dark"]{
  --bg:#0b0e13;--panel:#11141a;--panel-2:#161a21;--line:#232936;--line-2:#1a1f28;
  --ink:#e8ebf0;--ink-2:#c2c8d3;--sub:#8a93a3;--sub-2:#5c6577;
  --acc:#6366f1;--acc-text:#a5b4fc;--acc-soft:rgba(99,102,241,.15);--acc-line:rgba(129,140,248,.35);--on-acc:#fff;
  --ok:#34d399;--ok-soft:rgba(16,185,129,.13);--warn:#fbbf24;--warn-soft:rgba(251,191,36,.13);
  --err:#f87171;--err-soft:rgba(248,113,113,.13);
  --ring:rgba(99,102,241,.28);
  --shadow:0 1px 2px rgba(0,0,0,.35);
  --shadow-lg:0 18px 44px rgba(0,0,0,.55);
  color-scheme:dark;
}
@media (prefers-color-scheme:dark){
  :root:not([data-theme="light"]){
    --bg:#0b0e13;--panel:#11141a;--panel-2:#161a21;--line:#232936;--line-2:#1a1f28;
    --ink:#e8ebf0;--ink-2:#c2c8d3;--sub:#8a93a3;--sub-2:#5c6577;
    --acc:#6366f1;--acc-text:#a5b4fc;--acc-soft:rgba(99,102,241,.15);--acc-line:rgba(129,140,248,.35);--on-acc:#fff;
    --ok:#34d399;--ok-soft:rgba(16,185,129,.13);--warn:#fbbf24;--warn-soft:rgba(251,191,36,.13);
    --err:#f87171;--err-soft:rgba(248,113,113,.13);
    --ring:rgba(99,102,241,.28);
    --shadow:0 1px 2px rgba(0,0,0,.35);
    --shadow-lg:0 18px 44px rgba(0,0,0,.55);
    color-scheme:dark;
  }
}
*,*::before,*::after{box-sizing:border-box}
html,body{height:100%}
body{margin:0;background:var(--bg);color:var(--ink);font-family:var(--sans);font-size:14px;line-height:1.5;
  -webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale;overflow-wrap:break-word}
h1,h2,h3,p{margin:0}
code{font-family:var(--mono)}
.hidden{display:none!important}
.grow{flex:1}
.i{width:16px;height:16px;flex:none;display:block;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
.i.sm{width:13px;height:13px}

/* ---------- topbar ---------- */
.topbar{position:sticky;top:0;z-index:30;background:var(--panel);border-bottom:1px solid var(--line)}
.tb-inner{max-width:1320px;margin:0 auto;padding:0 20px;height:60px;display:flex;align-items:center;gap:14px}
.brand{display:flex;align-items:center;gap:9px;min-width:0}
.logo{width:30px;height:30px;border-radius:9px;display:grid;place-items:center;color:#fff;
  background:linear-gradient(145deg,#6366f1,#4338ca);box-shadow:0 2px 8px rgba(79,70,229,.35);flex:none}
.logo .i{width:17px;height:17px;stroke-width:2.2}
.btitle{font-size:15px;font-weight:650;letter-spacing:-.015em;white-space:nowrap}
.ver{font:11px/1 var(--mono);color:var(--sub);border:1px solid var(--line);background:var(--panel-2);
  padding:4px 7px;border-radius:7px;white-space:nowrap;font-variant-numeric:tabular-nums}
.stats{display:flex;align-items:center;gap:7px}
.pill{display:inline-flex;align-items:center;gap:5px;font-size:12px;color:var(--sub);background:var(--panel-2);
  border:1px solid var(--line);padding:4px 9px;border-radius:999px;white-space:nowrap;font-variant-numeric:tabular-nums}
.pill b{color:var(--ink-2);font-weight:650}
.tb-actions{display:flex;align-items:center;gap:7px;margin-left:auto}

/* ---------- buttons ---------- */
.btn{appearance:none;border:1px solid var(--line);background:var(--panel);color:var(--ink);font:inherit;font-size:13px;
  font-weight:500;padding:7px 12px;border-radius:9px;cursor:pointer;display:inline-flex;align-items:center;gap:6px;
  white-space:nowrap;transition:background .12s,border-color .12s,transform .06s;text-decoration:none}
.btn:hover{background:var(--panel-2);border-color:var(--sub-2)}
.btn:active{transform:translateY(1px)}
.btn:focus-visible{outline:none;box-shadow:0 0 0 3px var(--ring);border-color:var(--acc)}
.btn.primary{background:var(--acc);border-color:var(--acc);color:var(--on-acc);box-shadow:0 1px 2px rgba(79,70,229,.28)}
.btn.primary:hover{filter:brightness(1.07);background:var(--acc);border-color:var(--acc)}
.btn.danger{color:var(--err);border-color:var(--line)}
.btn.danger:hover{background:var(--err-soft);border-color:var(--err)}
.btn.danger-solid{background:var(--err);border-color:var(--err);color:#fff}
.btn.danger-solid:hover{filter:brightness(1.06);background:var(--err)}
.btn.icon{width:32px;height:32px;padding:0;justify-content:center}
.btn.icon.sm{width:27px;height:27px;border-radius:8px}
.btn.icon.sm .i{width:13px;height:13px}
.btn:disabled{opacity:.38;cursor:not-allowed;transform:none}
.btn.primary.has-dirty::after{content:"";width:6px;height:6px;border-radius:50%;background:currentColor;animation:pulse 1.5s infinite}
@keyframes pulse{0%,100%{opacity:1}50%{opacity:.3}}
.btn.ghost{background:transparent;border-color:transparent;color:var(--sub)}
.btn.ghost:hover{background:var(--panel-2);border-color:var(--line);color:var(--ink)}

/* ---------- inputs ---------- */
input[type="text"],input[type="password"],textarea{
  width:100%;font:inherit;font-size:13px;color:var(--ink);background:var(--panel-2);border:1px solid var(--line);
  border-radius:9px;padding:8px 10px;outline:none;transition:border-color .12s,box-shadow .12s,background .12s}
input[type="text"]:focus,input[type="password"]:focus,textarea:focus{
  border-color:var(--acc);box-shadow:0 0 0 3px var(--ring);background:var(--panel)}
textarea{font:12px/1.65 var(--mono);min-height:118px;resize:vertical}
::placeholder{color:var(--sub-2);opacity:1}

/* ---------- layout ---------- */
.layout{max-width:1320px;margin:0 auto;padding:20px;display:grid;grid-template-columns:314px minmax(0,1fr);gap:18px;align-items:start}
.card{background:var(--panel);border:1px solid var(--line);border-radius:var(--r);box-shadow:var(--shadow)}
.stack{display:flex;flex-direction:column;gap:16px;min-width:0}

/* ---------- sidebar ---------- */
.side{position:sticky;top:76px;max-height:calc(100vh - 92px);display:flex;flex-direction:column;padding:12px;min-height:0}
.side-head{display:flex;align-items:center;gap:8px}
.search{position:relative;display:flex;align-items:center;flex:1;min-width:0}
.search .i{position:absolute;left:9px;color:var(--sub-2);pointer-events:none;width:14px;height:14px}
.search input{padding-left:29px;background:var(--panel-2)}
.search.small{flex:0 1 220px}
.orderbar{display:flex;align-items:center;gap:6px;margin-top:9px;padding:7px 9px;border-radius:9px;
  background:var(--warn-soft);border:1px solid rgba(180,83,9,.25);color:var(--warn);font-size:12px;font-weight:600}
.orderbar .btn{padding:3px 9px;font-size:12px;background:var(--panel);color:var(--ink);border-color:var(--line)}
.mlist{flex:1;min-height:0;overflow:auto;display:flex;flex-direction:column;gap:3px;margin-top:9px;padding-right:2px}
.mrow{display:flex;align-items:center;gap:6px;padding:8px 8px 8px 10px;border-radius:10px;border:1px solid transparent;
  cursor:pointer;transition:background .1s,border-color .1s}
.mrow:hover{background:var(--panel-2)}
.mrow.active{background:var(--acc-soft);border-color:var(--acc-line)}
.minfo{flex:1;min-width:0}
.mline{display:flex;align-items:center;gap:6px;min-width:0}
.mname{font-size:13.5px;font-weight:600;letter-spacing:-.005em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.mmeta{display:flex;align-items:center;gap:6px;margin-top:2px;font-size:11.5px;color:var(--sub);font-variant-numeric:tabular-nums;white-space:nowrap}
.msep{color:var(--sub-2)}
.macts{display:flex;gap:1px;opacity:0;transition:opacity .12s}
.mrow:hover .macts,.mrow.active .macts{opacity:1}
.mbtn{width:23px;height:23px;border-radius:6px;border:1px solid transparent;background:transparent;color:var(--sub);
  display:grid;place-items:center;padding:0;cursor:pointer;transition:background .1s,color .1s,border-color .1s}
.mbtn:hover{background:var(--panel);color:var(--ink);border-color:var(--line)}
.mbtn.danger:hover{background:var(--err-soft);color:var(--err);border-color:var(--err)}
.mbtn .i{width:13px;height:13px}
.empty{padding:26px 12px;text-align:center;color:var(--sub);font-size:13px}
.badge{font-size:10.5px;font-weight:650;line-height:1.6;padding:0 6px;border-radius:999px;border:1px solid transparent;
  letter-spacing:.02em;white-space:nowrap}
.badge.warn{color:var(--warn);background:var(--warn-soft);border-color:rgba(180,83,9,.25)}
.badge.ok{color:var(--ok);background:var(--ok-soft);border-color:rgba(5,150,105,.25)}
.dot{width:6px;height:6px;border-radius:50%;background:var(--sub-2);display:inline-block;flex:none}
.dot.ok{background:var(--ok);box-shadow:0 0 0 3px var(--ok-soft)}

/* ---------- machine head ---------- */
.mh{display:flex;align-items:flex-start;justify-content:space-between;gap:14px;padding:16px 18px;flex-wrap:wrap}
.mh-main{min-width:0;flex:1}
.mh h2{font-size:18px;font-weight:680;letter-spacing:-.02em;word-break:break-all}
.mh-meta{display:flex;align-items:center;gap:7px;flex-wrap:wrap;margin-top:6px;font-size:12px;color:var(--sub);
  font-variant-numeric:tabular-nums}
.mh-meta .msep{color:var(--sub-2)}
.mh-btns{display:flex;align-items:center;gap:6px;flex-wrap:wrap}

/* ---------- node panel ---------- */
.ntool{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:11px 14px;border-bottom:1px solid var(--line)}
.nlist{display:flex;flex-direction:column;gap:5px;padding:10px 12px}
.node{display:grid;grid-template-columns:26px 60px minmax(0,1fr) 128px 82px;gap:7px;align-items:center;
  padding:6px 7px;border:1px solid var(--line-2);border-radius:10px;background:var(--panel);transition:border-color .12s}
.node:hover{border-color:var(--line)}
.node:focus-within{border-color:var(--acc-line)}
.node.hide{display:none}
.n-idx{font:11.5px var(--mono);color:var(--sub-2);text-align:center;font-variant-numeric:tabular-nums}
.proto{font:10px/1.7 var(--mono);font-weight:700;letter-spacing:.03em;text-align:center;border-radius:6px;
  background:var(--acc-soft);color:var(--acc-text);padding:0 2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.proto.muted{background:var(--panel-2);color:var(--sub-2)}
.proto[data-p="REALITY"],.proto[data-p="TUIC"],.proto[data-p="HY2"],.proto[data-p="ANYTLS"],.proto[data-p="OTTER"]{
  background:rgba(139,92,246,.14);color:#8b5cf6}
html[data-theme="dark"] .proto[data-p="REALITY"],
html[data-theme="dark"] .proto[data-p="TUIC"],
html[data-theme="dark"] .proto[data-p="HY2"],
html[data-theme="dark"] .proto[data-p="ANYTLS"],
html[data-theme="dark"] .proto[data-p="OTTER"]{color:#c4b5fd}
.node input{width:100%;min-width:0;border:1px solid transparent;background:transparent;border-radius:7px;
  padding:5px 7px;font:12px var(--mono);color:var(--ink);outline:none;transition:background .1s,border-color .1s}
.node input.n-name{font:12.5px var(--sans)}
.node input:hover{background:var(--panel-2);border-color:var(--line-2)}
.node input:focus{background:var(--panel-2);border-color:var(--acc);box-shadow:0 0 0 3px var(--ring)}
.nacts{display:flex;gap:1px;justify-content:flex-end}

/* ---------- modal ---------- */
.overlay{position:fixed;inset:0;z-index:150;display:none;align-items:center;justify-content:center;padding:18px;
  background:rgba(15,23,42,.46);-webkit-backdrop-filter:blur(3px);backdrop-filter:blur(3px)}
.overlay.show{display:flex}
#login{z-index:220;background:rgba(15,23,42,.58)}
.modal{background:var(--panel);border:1px solid var(--line);border-radius:16px;box-shadow:var(--shadow-lg);
  width:100%;max-width:520px;max-height:88vh;overflow:auto;animation:pop .16s ease-out}
.modal.narrow{max-width:400px}
@keyframes pop{from{opacity:0;transform:translateY(8px) scale(.985)}to{opacity:1;transform:none}}
.mdl-head{display:flex;align-items:center;gap:10px;padding:16px 18px 0}
.mdl-head h3{font-size:15px;font-weight:680;letter-spacing:-.01em;flex:1;min-width:0}
.mdl-head .sub{font-size:11.5px;color:var(--sub);margin-top:1px}
.mdl-body{padding:14px 18px}
.mdl-foot{display:flex;align-items:center;gap:8px;justify-content:flex-end;flex-wrap:wrap;padding:0 18px 16px}
.lbl{display:block;font-size:12px;font-weight:650;color:var(--ink-2);margin:14px 0 6px;letter-spacing:.01em}
.lbl:first-child{margin-top:0}
.hint{font-size:12px;color:var(--sub);line-height:1.7;margin-top:8px}
.errline{font-size:12px;color:var(--err);margin-top:8px;min-height:16px}
.sec-title{display:flex;align-items:center;gap:6px;font-size:11px;font-weight:700;letter-spacing:.06em;
  text-transform:uppercase;color:var(--sub-2);margin:16px 0 8px}
.sec-title:first-child{margin-top:0}
.sec-title b{color:var(--ink-2);text-transform:none;letter-spacing:0;font-size:12px}
.subrow{display:flex;align-items:center;gap:8px;margin-bottom:6px}
.sublabel{font-size:11.5px;color:var(--sub);width:88px;flex:none}
.suburl{flex:1;min-width:0;font-size:11.5px;color:var(--acc-text);background:var(--panel-2);
  border:1px solid var(--line-2);border-radius:8px;padding:6px 9px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.kv{display:flex;align-items:center;gap:8px;background:var(--panel-2);border:1px solid var(--line);
  border-radius:10px;padding:8px 10px;margin-top:10px}
.kv code{flex:1;min-width:0;font-size:12px;color:var(--acc-text);word-break:break-all}
.cf-msg{font-size:13px;color:var(--ink-2);line-height:1.7}
.login-logo{width:38px;height:38px;border-radius:11px}

/* ---------- toasts ---------- */
#toasts{position:fixed;right:16px;bottom:16px;z-index:320;display:flex;flex-direction:column;gap:8px;
  align-items:flex-end;pointer-events:none}
.toast{pointer-events:auto;background:var(--panel);border:1px solid var(--line);border-left:3px solid var(--acc);
  border-radius:10px;padding:9px 14px;font-size:13px;box-shadow:var(--shadow-lg);max-width:min(340px,80vw);
  animation:slidein .18s ease-out}
.toast.ok{border-left-color:var(--ok)}
.toast.err{border-left-color:var(--err)}
@keyframes slidein{from{opacity:0;transform:translateX(14px)}to{opacity:1;transform:none}}

/* ---------- responsive ---------- */
@media (max-width:960px){
  .layout{grid-template-columns:minmax(0,1fr);padding:14px;gap:14px}
  .side{position:static;max-height:none}
  .mlist{max-height:44vh}
}
@media (max-width:760px){
  .tb-inner{height:auto;padding:10px 14px;flex-wrap:wrap;gap:8px}
  .stats{display:none}
  .lbl-hide{display:none}
  .mh{padding:14px}
  .mh-btns .btn{flex:1;justify-content:center}
  .node{grid-template-columns:22px 50px minmax(0,1fr) 76px;grid-template-rows:auto auto;row-gap:3px}
  .node .n-idx{grid-column:1;grid-row:1}
  .node .proto{grid-column:2;grid-row:1}
  .node .n-link{grid-column:3;grid-row:1}
  .node .nacts{grid-column:4;grid-row:1}
  .node .n-name{grid-column:2/4;grid-row:2}
  .search.small{flex:1 1 auto}
  .mdl-foot .btn{flex:1;justify-content:center}
}
@media (prefers-reduced-motion:reduce){*{animation-duration:.01ms!important;transition-duration:.01ms!important}}
</style>
</head>
<body>

<header class="topbar">
  <div class="tb-inner">
    <div class="brand">
      <span class="logo"><svg class="i" viewBox="0 0 24 24"><circle cx="12" cy="5" r="2.2"/><circle cx="5" cy="19" r="2.2"/><circle cx="19" cy="19" r="2.2"/><path d="M12 7.2v4.2M10.3 13.1l-3.5 3.5M13.7 13.1l3.5 3.5"/></svg></span>
      <span class="btitle">sub-worker</span>
      <span class="ver" id="version">v2.3.2</span>
    </div>
    <div class="stats">
      <span class="pill"><b id="stat-machines">0</b> 机器</span>
      <span class="pill"><b id="stat-nodes">0</b> 节点</span>
    </div>
    <div class="tb-actions">
      <button class="btn" id="btn-subs" type="button" title="订阅链接">
        <svg class="i" viewBox="0 0 24 24"><path d="M10 13a5 5 0 0 0 7 0l2-2a5 5 0 0 0-7-7l-1 1"/><path d="M14 11a5 5 0 0 0-7 0l-2 2a5 5 0 0 0 7 7l1-1"/></svg>
        <span class="lbl-hide">订阅链接</span>
      </button>
      <button class="btn primary" id="btn-new" type="button" title="新增机器">
        <svg class="i" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>
        <span class="lbl-hide">新增机器</span>
      </button>
      <button class="btn icon" id="btn-theme" type="button" title="切换主题"></button>
      <button class="btn icon" id="btn-logout" type="button" title="退出登录">
        <svg class="i" viewBox="0 0 24 24"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="M16 17l5-5-5-5M21 12H9"/></svg>
      </button>
    </div>
  </div>
</header>

<main class="layout">
  <aside class="side card">
    <div class="side-head">
      <div class="search">
        <svg class="i" viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>
        <input id="m-search" type="text" placeholder="搜索机器…" autocomplete="off" spellcheck="false">
      </div>
      <button class="btn icon" id="btn-reload-all" type="button" title="刷新全部机器"><svg class="i" viewBox="0 0 24 24"><path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/></svg></button>
    </div>
    <div class="orderbar hidden" id="orderbar">
      <span class="grow">顺序已修改</span>
      <button class="btn" id="order-save" type="button">保存</button>
      <button class="btn" id="order-undo" type="button">撤销</button>
    </div>
    <div class="mlist" id="machine-list"></div>
    <div class="empty hidden" id="machine-empty">还没有机器</div>
  </aside>

  <section class="stack">
    <div class="card">
      <div class="mh">
        <div class="mh-main">
          <h2 id="cur-name">未选择机器</h2>
          <div class="mh-meta" id="cur-meta"></div>
        </div>
        <div class="mh-btns">
          <button class="btn" id="btn-copy-sub" type="button" disabled title="复制当前机器的订阅链接">
            <svg class="i" viewBox="0 0 24 24"><rect x="9" y="9" width="11" height="11" rx="2.5"/><path d="M5 15V5.5A2.5 2.5 0 0 1 7.5 3H15"/></svg>
            <span class="lbl-hide">复制订阅</span>
          </button>
          <button class="btn" id="btn-refresh" type="button" disabled>
            <svg class="i" viewBox="0 0 24 24"><path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/></svg>
            <span class="lbl-hide">刷新</span>
          </button>
          <button class="btn" id="btn-token" type="button" disabled>
            <svg class="i" viewBox="0 0 24 24"><circle cx="8" cy="16" r="4"/><path d="M11.2 12.8L20 4M16.5 7.5l2.5 2.5"/></svg>
            <span class="lbl-hide">密钥</span>
          </button>
          <button class="btn danger" id="btn-reset" type="button" disabled>
            <svg class="i" viewBox="0 0 24 24"><path d="M3 12a9 9 0 1 0 3-6.7"/><path d="M3 4v5h5"/></svg>
            <span class="lbl-hide">恢复自动上报</span>
          </button>
        </div>
      </div>
    </div>

    <div class="card">
      <div class="ntool">
        <div class="search small">
          <svg class="i" viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>
          <input id="n-search" type="text" placeholder="筛选节点…" autocomplete="off" spellcheck="false">
        </div>
        <span class="pill" id="n-count">0 节点</span>
        <div class="grow"></div>
        <button class="btn" id="btn-add-node" type="button" disabled>
          <svg class="i" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>
          添加节点
        </button>
        <button class="btn" id="btn-import" type="button" disabled>
          <svg class="i" viewBox="0 0 24 24"><path d="M12 3v12M7 10l5 5 5-5"/><path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/></svg>
          批量导入
        </button>
        <button class="btn primary" id="btn-save" type="button" disabled><span id="save-lbl">保存配置</span></button>
      </div>
      <div class="nlist" id="nodes"></div>
      <div class="empty hidden" id="nodes-empty">暂无节点，点“添加节点”或“批量导入”</div>
    </div>
  </section>
</main>

<template id="tpl-machine">
  <div class="mrow" data-m="" data-i="0">
    <div class="minfo">
      <div class="mline">
        <span class="mname"></span>
        <span class="badge warn m-manual hidden">手动</span>
      </div>
      <div class="mmeta">
        <span class="dot ok tok-dot hidden" title="已启用上报密钥"></span>
        <span class="m-count">0 节点</span>
        <span class="msep">·</span>
        <span class="m-time">未上报</span>
      </div>
    </div>
    <div class="macts">
      <button class="mbtn" data-act="up" type="button" title="上移"><svg class="i" viewBox="0 0 24 24"><path d="M12 19V5M5 12l7-7 7 7"/></svg></button>
      <button class="mbtn" data-act="down" type="button" title="下移"><svg class="i" viewBox="0 0 24 24"><path d="M12 5v14M19 12l-7 7-7-7"/></svg></button>
      <button class="mbtn" data-act="token" type="button" title="上报密钥"><svg class="i" viewBox="0 0 24 24"><circle cx="8" cy="16" r="4"/><path d="M11.2 12.8L20 4M16.5 7.5l2.5 2.5"/></svg></button>
      <button class="mbtn danger" data-act="del" type="button" title="删除机器"><svg class="i" viewBox="0 0 24 24"><path d="M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13"/></svg></button>
    </div>
  </div>
</template>

<template id="tpl-node">
  <div class="node" data-i="0">
    <span class="n-idx">1</span>
    <span class="proto muted">—</span>
    <input class="n-link" type="text" spellcheck="false" autocomplete="off" placeholder="vless://… / tuic://… / anytls://…">
    <input class="n-name" type="text" spellcheck="false" autocomplete="off" placeholder="名称（可选）">
    <span class="nacts">
      <button class="mbtn" data-act="up" type="button" title="上移"><svg class="i sm" viewBox="0 0 24 24"><path d="M12 19V5M5 12l7-7 7 7"/></svg></button>
      <button class="mbtn" data-act="down" type="button" title="下移"><svg class="i sm" viewBox="0 0 24 24"><path d="M12 5v14M19 12l-7 7-7-7"/></svg></button>
      <button class="mbtn danger" data-act="del" type="button" title="删除"><svg class="i sm" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
    </span>
  </div>
</template>

<div class="overlay" id="login">
  <div class="modal narrow">
    <div class="mdl-head">
      <span class="logo login-logo"><svg class="i" viewBox="0 0 24 24"><circle cx="12" cy="5" r="2.2"/><circle cx="5" cy="19" r="2.2"/><circle cx="19" cy="19" r="2.2"/><path d="M12 7.2v4.2M10.3 13.1l-3.5 3.5M13.7 13.1l3.5 3.5"/></svg></span>
      <div><h3>sub-worker 管理登录</h3><div class="sub">节点管理 · 多机订阅合并</div></div>
    </div>
    <div class="mdl-body">
      <label class="lbl" for="login-token">访问密钥（ADMIN_TOKEN）</label>
      <input id="login-token" type="password" autocomplete="current-password" spellcheck="false" placeholder="输入访问密钥…">
      <div class="hint">密钥仅保存在本浏览器的 sessionStorage，不会出现在 URL 中；支持管理密钥（ADMIN_TOKEN）或兼容期旧密钥。</div>
      <div class="errline" id="login-err"></div>
    </div>
    <div class="mdl-foot">
      <button class="btn primary" id="login-go" type="button" style="width:100%;justify-content:center">登录</button>
    </div>
  </div>
</div>

<div class="overlay" id="m-create">
  <div class="modal">
    <div class="mdl-head">
      <h3>新增机器</h3>
      <button class="btn icon ghost" data-close type="button" title="关闭"><svg class="i" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
    </div>
    <div class="mdl-body">
      <label class="lbl" for="new-machine">机器名</label>
      <input id="new-machine" type="text" autocomplete="off" spellcheck="false" placeholder="例如 hk-opt-01">
      <div class="hint">只允许小写字母、数字、连字符和下划线，需以字母或数字开头，最长 64 个字符。</div>
      <label class="lbl" for="new-links">初始节点链接（可选，每行一个）</label>
      <textarea id="new-links" spellcheck="false" placeholder="vless://…&#10;hysteria2://…&#10;ss://…"></textarea>
    </div>
    <div class="mdl-foot">
      <button class="btn" data-close type="button">取消</button>
      <button class="btn primary" id="create-go" type="button">创建机器</button>
    </div>
  </div>
</div>

<div class="overlay" id="m-import">
  <div class="modal">
    <div class="mdl-head">
      <h3>批量导入节点</h3>
      <button class="btn icon ghost" data-close type="button" title="关闭"><svg class="i" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
    </div>
    <div class="mdl-body">
      <div class="hint" id="import-target" style="margin-top:0"></div>
      <label class="lbl" for="import-links">节点链接（每行一个）</label>
      <textarea id="import-links" spellcheck="false" placeholder="vless://…&#10;hysteria2://…&#10;trojan://…"></textarea>
      <div class="hint">导入后需要点“保存配置”才会写入服务器。</div>
    </div>
    <div class="mdl-foot">
      <button class="btn" data-close type="button">取消</button>
      <button class="btn" id="import-append" type="button">追加导入</button>
      <button class="btn primary" id="import-replace" type="button">覆盖导入</button>
    </div>
  </div>
</div>

<div class="overlay" id="m-token">
  <div class="modal">
    <div class="mdl-head">
      <h3>上报密钥</h3>
      <button class="btn icon ghost" data-close type="button" title="关闭"><svg class="i" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
    </div>
    <div class="mdl-body">
      <div class="hint" style="margin-top:0">机器 <b id="tok-machine"></b> 的独立上报密钥，用于该机器自动上报节点。</div>
      <div class="kv">
        <code id="tok-value">尚未生成</code>
        <button class="btn icon sm" id="tok-copy" type="button" title="复制密钥"></button>
      </div>
      <div class="hint" id="tok-hint"></div>
    </div>
    <div class="mdl-foot">
      <button class="btn danger" id="tok-revoke" type="button">吊销密钥</button>
      <button class="btn primary" id="tok-rotate" type="button">生成密钥</button>
    </div>
  </div>
</div>

<div class="overlay" id="m-subs">
  <div class="modal">
    <div class="mdl-head">
      <h3>订阅链接</h3>
      <button class="btn icon ghost" data-close type="button" title="关闭"><svg class="i" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
    </div>
    <div class="mdl-body">
      <div class="sec-title">合并订阅 · 全部机器</div>
      <div id="subs-global"></div>
      <div class="sec-title">当前机器 <b id="subs-cur"></b></div>
      <div id="subs-local"></div>
      <div class="hint">客户端会按 User-Agent 自动选择格式，也可用 <code>?format=clash|singbox|base64|links</code> 显式指定。Otter 仅支持 OTTO X；其他客户端默认隐藏。手动导出可加 <code>&amp;otter=1</code>，强制隐藏可加 <code>&amp;otter=0</code>；sing-box 始终不输出 Otter。</div>
    </div>
    <div class="mdl-foot">
      <button class="btn" data-close type="button">关闭</button>
    </div>
  </div>
</div>

<div class="overlay" id="m-confirm">
  <div class="modal narrow">
    <div class="mdl-head"><h3 id="cf-title">确认操作</h3></div>
    <div class="mdl-body"><div class="cf-msg" id="cf-msg"></div></div>
    <div class="mdl-foot">
      <button class="btn" id="cf-no" data-close type="button">取消</button>
      <button class="btn primary" id="cf-yes" type="button">确定</button>
    </div>
  </div>
</div>

<div id="toasts"></div>

<script>
(function () {
  "use strict";

  var STORE = "sw_admin_token";
  var THEME_KEY = "sw_theme";
  var $ = function (id) { return document.getElementById(id); };

  var ICON_SUN = '<svg class="i" viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>';
  var ICON_MOON = '<svg class="i" viewBox="0 0 24 24"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>';
  var ICON_AUTO = '<svg class="i" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 0 0 18z" fill="currentColor" stroke="none"/></svg>';
  var ICON_COPY = '<svg class="i" viewBox="0 0 24 24"><rect x="9" y="9" width="11" height="11" rx="2.5"/><path d="M5 15V5.5A2.5 2.5 0 0 1 7.5 3H15"/></svg>';

  /* ---------------- state ---------------- */
  var state = {
    settings: {},
    machines: [],
    current: "",
    nodes: [],
    manual: false,
    updatedAt: "",
    hasReport: false,
    dirty: false,
    orderSnapshot: "",
    machineFilter: "",
    nodeFilter: ""
  };
  var cache = new Map();
  var reqSeq = 0;
  var confirmResolve = null;
  var tokenName = "";
  var tokenValue = "";
  var theme = "auto";

  /* ---------------- utils ---------------- */
  function enc(s) { return encodeURIComponent(s); }
  function tok() { try { return sessionStorage.getItem(STORE) || ""; } catch (e) { return ""; } }

  function api(path, opts) {
    opts = opts || {};
    var headers = {};
    var t = tok();
    if (t) headers["Authorization"] = "Bearer " + t;
    if (opts.body != null) headers["Content-Type"] = "application/json";
    if (opts.headers) { for (var k in opts.headers) headers[k] = opts.headers[k]; }
    return fetch("/api/v1" + path, {
      method: opts.method || "GET",
      headers: headers,
      body: opts.body == null ? undefined : opts.body,
      cache: "no-store",
      credentials: "same-origin"
    }).then(function (r) {
      return r.text().then(function (text) {
        var data = {};
        if (text) {
          try { data = JSON.parse(text); } catch (e) { data = { ok: false, error: text }; }
        }
        if (r.status === 401) {
          var e1 = new Error(data.error || "访问密钥无效或已过期");
          e1.status = 401;
          throw e1;
        }
        if (!r.ok || data.ok === false) {
          var e2 = new Error(data.error || ("HTTP " + r.status));
          e2.status = r.status;
          e2.data = data;
          throw e2;
        }
        return data;
      });
    });
  }

  function toast(msg, kind) {
    var box = $("toasts");
    if (!box) return;
    var el = document.createElement("div");
    el.className = "toast" + (kind ? " " + kind : "");
    el.textContent = msg;
    box.appendChild(el);
    setTimeout(function () {
      el.style.transition = "opacity .22s,transform .22s";
      el.style.opacity = "0";
      el.style.transform = "translateX(12px)";
      setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el); }, 240);
    }, 2300);
  }

  function fallbackCopy(text) {
    var ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.top = "-1000px";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand("copy"); } catch (e) {}
    document.body.removeChild(ta);
  }

  function copyText(text) {
    var done = function () { toast("已复制到剪贴板", "ok"); };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, function () { fallbackCopy(text); done(); });
    } else {
      fallbackCopy(text);
      done();
    }
  }

  function toMs(v) {
    if (v == null || v === "") return 0;
    if (typeof v === "number") return v < 1e11 ? v * 1000 : v;
    var s = String(v);
    if (/^[0-9]+$/.test(s)) { var n = Number(s); return n < 1e11 ? n * 1000 : n; }
    var t = Date.parse(s);
    if (isNaN(t)) t = Date.parse(s.replace(" ", "T"));
    return isNaN(t) ? 0 : t;
  }

  function fmtTime(v) {
    var t = toMs(v);
    if (!t) return "";
    try { return new Date(t).toLocaleString(); } catch (e) { return ""; }
  }

  function relTime(v) {
    var t = toMs(v);
    if (!t) return "未上报";
    var d = Date.now() - t;
    if (d < 0) d = 0;
    if (d < 45000) return "刚刚";
    if (d < 3600000) return Math.round(d / 60000) + " 分钟前";
    if (d < 86400000) return Math.round(d / 3600000) + " 小时前";
    if (d < 2592000000) return Math.round(d / 86400000) + " 天前";
    return Math.round(d / 2592000000) + " 个月前";
  }

  function protoOf(link) {
    var s = String(link || "").trim().toLowerCase();
    if (!s) return "";
    if (s.indexOf("vless:") === 0) return /reality/.test(s) ? "REALITY" : "VLESS";
    if (s.indexOf("vmess:") === 0) return "VMESS";
    if (s.indexOf("trojan:") === 0) return "TROJAN";
    if (s.indexOf("anytls:") === 0) return "ANYTLS";
    if (s.indexOf("tuic:") === 0) return "TUIC";
    if (s.indexOf("hysteria2:") === 0 || s.indexOf("hy2:") === 0) return "HY2";
    if (s.indexOf("hysteria:") === 0) return "HY";
    if (s.indexOf("snell:") === 0 || /=\\s*snell\\s*,/.test(s)) return "SNELL";
    if (s.indexOf("otter:") === 0) return "OTTER";
    if (s.indexOf("ssr:") === 0) return "SSR";
    if (s.indexOf("ss:") === 0 || s.indexOf("shadowsocks:") === 0) return "SS";
    if (s.indexOf("socks5:") === 0 || s.indexOf("socks:") === 0) return "SOCKS";
    if (s.indexOf("http") === 0) return "HTTP";
    return "OTHER";
  }

  function mkSpan(cls, text) {
    var s = document.createElement("span");
    if (cls) s.className = cls;
    s.textContent = text;
    return s;
  }

  /* ---------------- theme ---------------- */
  function readTheme() {
    try {
      var v = localStorage.getItem(THEME_KEY);
      if (v === "light" || v === "dark") return v;
    } catch (e) {}
    return "auto";
  }

  function paintTheme(v) {
    theme = v;
    var root = document.documentElement;
    if (v === "light" || v === "dark") root.setAttribute("data-theme", v);
    else root.removeAttribute("data-theme");
    var b = $("btn-theme");
    if (b) {
      b.innerHTML = v === "light" ? ICON_SUN : (v === "dark" ? ICON_MOON : ICON_AUTO);
      b.title = "主题：" + (v === "light" ? "浅色" : (v === "dark" ? "深色" : "跟随系统"));
    }
  }

  function setTheme(v) {
    try {
      if (v === "auto") localStorage.removeItem(THEME_KEY);
      else localStorage.setItem(THEME_KEY, v);
    } catch (e) {}
    paintTheme(v);
  }

  /* ---------------- dialogs ---------------- */
  function openModal(id) { $(id).classList.add("show"); }
  function closeModal(id) { $(id).classList.remove("show"); }

  function ask(opts) {
    opts = opts || {};
    $("cf-title").textContent = opts.title || "确认操作";
    $("cf-msg").textContent = opts.msg || "";
    $("cf-yes").textContent = opts.ok || "确定";
    $("cf-yes").className = "btn " + (opts.danger ? "danger-solid" : "primary");
    $("cf-no").textContent = opts.cancel || "取消";
    openModal("m-confirm");
    return new Promise(function (resolve) { confirmResolve = resolve; });
  }

  function resolveConfirm(v) {
    var cb = confirmResolve;
    confirmResolve = null;
    if (cb) cb(v);
  }

  function showLogin(show) {
    $("login").classList.toggle("show", !!show);
    if (show) {
      setTimeout(function () {
        var el = $("login-token");
        if (el) el.focus();
      }, 40);
    }
  }

  /* ---------------- machine helpers ---------------- */
  function findMachine(name) {
    for (var i = 0; i < state.machines.length; i++) {
      if (state.machines[i].machine === name) return state.machines[i];
    }
    return null;
  }

  function findMachineRow(name) {
    var list = $("machine-list");
    for (var i = 0; i < list.children.length; i++) {
      if (list.children[i].dataset.m === name) return list.children[i];
    }
    return null;
  }

  function orderKey() {
    var a = [];
    for (var i = 0; i < state.machines.length; i++) a.push(state.machines[i].machine);
    return a.join("|");
  }

  function syncOrderBar() {
    var dirty = orderKey() !== state.orderSnapshot;
    $("orderbar").classList.toggle("hidden", !dirty);
    return dirty;
  }

  function updateStats() {
    var total = 0;
    for (var i = 0; i < state.machines.length; i++) total += (state.machines[i].nodes || 0);
    $("stat-machines").textContent = state.machines.length;
    $("stat-nodes").textContent = total;
  }

  function updateMachineRow(name) {
    var row = findMachineRow(name);
    var m = findMachine(name);
    if (!row || !m) return;
    row.querySelector(".m-manual").classList.toggle("hidden", !m.manual);
    row.querySelector(".tok-dot").classList.toggle("hidden", !m.has_token);
    row.querySelector(".m-count").textContent = (m.nodes || 0) + " 节点";
    var tm = row.querySelector(".m-time");
    tm.textContent = relTime(m.updated_at);
    tm.title = m.updated_at ? fmtTime(m.updated_at) : "";
  }

  function highlightActive() {
    var list = $("machine-list");
    for (var i = 0; i < list.children.length; i++) {
      var el = list.children[i];
      el.classList.toggle("active", el.dataset.m === state.current);
    }
  }

  /* ---------------- renders ---------------- */
  function renderMachines() {
    var list = $("machine-list");
    var tpl = $("tpl-machine");
    var frag = document.createDocumentFragment();
    var q = state.machineFilter.trim().toLowerCase();
    var shown = 0;

    for (var i = 0; i < state.machines.length; i++) {
      var m = state.machines[i];
      if (q && m.machine.toLowerCase().indexOf(q) < 0) continue;
      var row = tpl.content.firstElementChild.cloneNode(true);
      row.dataset.m = m.machine;
      row.dataset.i = i;
      var nameEl = row.querySelector(".mname");
      nameEl.textContent = m.machine;
      nameEl.title = m.machine;
      if (m.manual) row.querySelector(".m-manual").classList.remove("hidden");
      if (m.has_token) row.querySelector(".tok-dot").classList.remove("hidden");
      row.querySelector(".m-count").textContent = (m.nodes || 0) + " 节点";
      var tm = row.querySelector(".m-time");
      tm.textContent = relTime(m.updated_at);
      if (m.updated_at) tm.title = fmtTime(m.updated_at);
      if (m.machine === state.current) row.classList.add("active");
      frag.appendChild(row);
      shown++;
    }

    list.textContent = "";
    if (shown) list.appendChild(frag);

    var em = $("machine-empty");
    if (!state.machines.length) {
      em.textContent = "还没有机器，点“新增机器”创建一个";
      em.classList.remove("hidden");
    } else if (!shown) {
      em.textContent = "没有匹配的机器";
      em.classList.remove("hidden");
    } else {
      em.classList.add("hidden");
    }
    updateStats();
  }

  function setProto(row, link) {
    var b = row.querySelector(".proto");
    var p = protoOf(link);
    if (p) {
      b.textContent = p;
      b.dataset.p = p;
      b.classList.remove("muted");
    } else {
      b.textContent = "—";
      delete b.dataset.p;
      b.classList.add("muted");
    }
  }

  function renderNodes() {
    var list = $("nodes");
    var tpl = $("tpl-node");
    var frag = document.createDocumentFragment();
    var q = state.nodeFilter.trim().toLowerCase();
    var shown = 0;

    for (var i = 0; i < state.nodes.length; i++) {
      var n = state.nodes[i];
      var row = tpl.content.firstElementChild.cloneNode(true);
      row.dataset.i = i;
      row.querySelector(".n-idx").textContent = i + 1;
      row.querySelector(".n-link").value = n.link || "";
      row.querySelector(".n-name").value = n.name || "";
      setProto(row, n.link);
      if (q) {
        var hit = String(n.link || "").toLowerCase().indexOf(q) >= 0 ||
                  String(n.name || "").toLowerCase().indexOf(q) >= 0;
        if (!hit) row.classList.add("hide");
        else shown++;
      } else {
        shown++;
      }
      frag.appendChild(row);
    }

    list.textContent = "";
    if (state.nodes.length) list.appendChild(frag);

    $("nodes-empty").classList.toggle("hidden", state.nodes.length > 0);
    $("n-count").textContent = state.nodes.length + " 节点" + (q ? "（" + shown + " 匹配）" : "");
  }

  function renderHead() {
    var has = !!state.current;
    var m = has ? findMachine(state.current) : null;

    $("cur-name").textContent = has ? state.current : "未选择机器";

    var meta = $("cur-meta");
    meta.textContent = "";
    if (!has) {
      meta.appendChild(mkSpan("", "从左侧选择一台机器，或点右上角“新增机器”创建一个"));
    } else {
      var st = document.createElement("span");
      st.className = "badge " + (state.manual ? "warn" : "ok");
      st.textContent = state.manual ? "手动配置" : "自动上报";
      meta.appendChild(st);
      meta.appendChild(mkSpan("msep", "·"));
      meta.appendChild(mkSpan("", state.nodes.length + " 节点"));
      meta.appendChild(mkSpan("msep", "·"));
      meta.appendChild(mkSpan("", "更新于 " + relTime(state.updatedAt)));
      if (m && m.has_token) {
        meta.appendChild(mkSpan("msep", "·"));
        var tk = document.createElement("span");
        tk.className = "badge ok";
        tk.textContent = "密钥已启用";
        meta.appendChild(tk);
      }
      if (state.dirty) {
        meta.appendChild(mkSpan("msep", "·"));
        var dd = document.createElement("span");
        dd.className = "badge warn";
        dd.textContent = "未保存";
        meta.appendChild(dd);
      }
    }

    var ids = ["btn-copy-sub", "btn-refresh", "btn-token", "btn-reset", "btn-add-node", "btn-import", "btn-save"];
    for (var i = 0; i < ids.length; i++) $(ids[i]).disabled = !has;
  }

  function updateSaveBtn() {
    var b = $("btn-save");
    b.classList.toggle("has-dirty", state.dirty);
    $("save-lbl").textContent = "保存配置";
  }

  function markDirty() {
    if (state.dirty) return;
    state.dirty = true;
    var c = cache.get(state.current);
    if (c) c.dirty = true;
    renderHead();
    updateSaveBtn();
  }

  function renderAll() {
    renderNodes();
    renderHead();
    updateSaveBtn();
    highlightActive();
  }

  function applyEntry(c) {
    state.nodes = c.nodes;
    state.manual = !!c.manual;
    state.updatedAt = c.updated_at || "";
    state.hasReport = !!c.has_report;
    state.dirty = !!c.dirty;
  }

  /* ---------------- data ---------------- */
  function loadNodes(name) {
    var seq = ++reqSeq;
    return api("/nodes/" + enc(name)).then(function (d) {
      if (seq !== reqSeq || state.current !== name) return;
      var entry = {
        nodes: (d.nodes || []).map(function (x) { return { link: x.link || "", name: x.name || "" }; }),
        manual: !!d.manual,
        updated_at: d.updated_at || "",
        has_report: !!d.has_report,
        dirty: false
      };
      cache.set(name, entry);
      var m = findMachine(name);
      if (m) {
        m.nodes = entry.nodes.length;
        m.manual = entry.manual;
        m.updated_at = entry.updated_at;
      }
      applyEntry(entry);
      renderAll();
      updateMachineRow(name);
    }).catch(function (e) {
      if (seq !== reqSeq) return;
      fail(e, "读取节点失败");
    });
  }

  function selectMachine(name) {
    if (!name) return;
    state.current = name;
    var c = cache.get(name);
    if (c) {
      applyEntry(c);
      renderAll();
    } else {
      state.nodes = [];
      state.manual = false;
      state.updatedAt = "";
      state.hasReport = false;
      state.dirty = false;
      renderAll();
      loadNodes(name);
    }
    highlightActive();
  }

  function fail(e, prefix) {
    if (e && e.status === 401) {
      try { sessionStorage.removeItem(STORE); } catch (x) {}
      showLogin(true);
      return;
    }
    toast(prefix + "：" + (e && e.message ? e.message : "未知错误"), "err");
  }

  function applyMachines(d) {
    var list = (d && d.machines) || [];
    var order = (d && d.machine_order) || [];
    if (order && order.length) {
      var byName = {};
      for (var i = 0; i < list.length; i++) byName[list[i].machine] = list[i];
      var sorted = [];
      for (var j = 0; j < order.length; j++) {
        if (byName[order[j]]) { sorted.push(byName[order[j]]); delete byName[order[j]]; }
      }
      for (var k = 0; k < list.length; k++) {
        if (byName[list[k].machine]) sorted.push(list[k]);
      }
      list = sorted;
    }
    state.machines = list;
    state.orderSnapshot = orderKey();

    if (state.current && !findMachine(state.current)) {
      state.current = "";
      state.nodes = [];
      state.dirty = false;
    }

    renderMachines();
    syncOrderBar();

    if (!state.current && state.machines.length) {
      selectMachine(state.machines[0].machine);
    } else if (state.current) {
      var c = cache.get(state.current);
      if (c) { applyEntry(c); renderNodes(); }
      renderHead();
      updateSaveBtn();
      highlightActive();
    } else {
      state.nodes = [];
      renderNodes();
      renderHead();
      updateSaveBtn();
    }
    updateStats();
  }

  function boot() {
    cache.clear();
    return Promise.all([
      api("/settings").catch(function () { return null; }),
      api("/machines")
    ]).then(function (res) {
      var s = res[0];
      var d = res[1];
      if (s) {
        state.settings = s;
        if (s.version) {
          var v = String(s.version);
          $("version").textContent = /^v/i.test(v) ? v : "v" + v;
        }
      }
      applyMachines(d);
      showLogin(false);
    });
  }

  /* ---------------- node list actions ---------------- */
  function moveNode(i, dir) {
    var j = i + dir;
    if (j < 0 || j >= state.nodes.length) return;
    var t = state.nodes[i];
    state.nodes[i] = state.nodes[j];
    state.nodes[j] = t;

    var list = $("nodes");
    var a = list.children[i];
    var b = list.children[j];
    if (a && b) {
      if (dir < 0) list.insertBefore(a, b);
      else list.insertBefore(b, a);
      a.dataset.i = j;
      b.dataset.i = i;
      var ai = a.querySelector(".n-idx");
      var bi = b.querySelector(".n-idx");
      if (ai) ai.textContent = j + 1;
      if (bi) bi.textContent = i + 1;
    } else {
      renderNodes();
    }
    markDirty();
  }

  function saveNodes(force) {
    if (!state.current) return;
    var name = state.current;
    var payload = [];
    for (var i = 0; i < state.nodes.length; i++) {
      var link = String(state.nodes[i].link || "").trim();
      if (!link) continue;
      payload.push({ link: link, name: String(state.nodes[i].name || "").trim() });
    }
    var headers = {};
    if (!force && state.updatedAt) headers["If-Match"] = String(state.updatedAt);
    var btn = $("btn-save");
    btn.disabled = true;

    api("/nodes/" + enc(name), { method: "PUT", headers: headers, body: JSON.stringify({ nodes: payload }) })
      .then(function (d) {
        btn.disabled = false;
        var entry = {
          nodes: (d.nodes || []).map(function (x) { return { link: x.link || "", name: x.name || "" }; }),
          manual: !!d.manual,
          updated_at: d.updated_at || "",
          has_report: d.has_report != null ? !!d.has_report : state.hasReport,
          dirty: false
        };
        cache.set(name, entry);
        var m = findMachine(name);
        if (m) {
          m.nodes = entry.nodes.length;
          m.manual = entry.manual;
          m.updated_at = entry.updated_at;
        }
        if (state.current === name) {
          applyEntry(entry);
          renderNodes();
          renderHead();
          updateSaveBtn();
        }
        updateMachineRow(name);
        updateStats();
        toast("已保存 " + entry.nodes.length + " 个节点", "ok");
      })
      .catch(function (e) {
        btn.disabled = false;
        if (e && e.status === 409) {
          ask({
            title: "配置冲突",
            msg: "服务器上的节点已被更新（可能来自自动上报）。是否用当前编辑的内容覆盖？",
            ok: "覆盖保存",
            danger: true
          }).then(function (yes) {
            if (yes) saveNodes(true);
            else toast("已取消，可点“刷新”载入最新配置", "err");
          });
          return;
        }
        fail(e, "保存失败");
      });
  }

  /* ---------------- subscriptions ---------------- */
  function subUrl(machine, fmt) {
    var base = location.origin;
    var rt = state.settings.read_token || "";
    var u = machine
      ? base + "/sub/" + enc(machine) + "/" + enc(rt)
      : base + "/sub/" + enc(rt);
    if (fmt) u += "?format=" + fmt;
    return u;
  }

  function subRow(label, url) {
    var row = document.createElement("div");
    row.className = "subrow";
    var lb = document.createElement("span");
    lb.className = "sublabel";
    lb.textContent = label;
    var code = document.createElement("code");
    code.className = "suburl";
    code.textContent = url;
    code.title = url;
    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn icon sm";
    btn.title = "复制";
    btn.innerHTML = ICON_COPY;
    btn.onclick = function () { copyText(url); };
    row.appendChild(lb);
    row.appendChild(code);
    row.appendChild(btn);
    return row;
  }

  function openSubs() {
    var fmts = [
      ["通用 Base64", ""],
      ["Clash / Mihomo", "clash"],
      ["sing-box", "singbox"],
      ["原始链接", "links"]
    ];
    var g = $("subs-global");
    var l = $("subs-local");
    g.textContent = "";
    l.textContent = "";
    for (var i = 0; i < fmts.length; i++) g.appendChild(subRow(fmts[i][0], subUrl("", fmts[i][1])));
    if (state.current) {
      $("subs-cur").textContent = state.current;
      for (var j = 0; j < fmts.length; j++) l.appendChild(subRow(fmts[j][0], subUrl(state.current, fmts[j][1])));
    } else {
      $("subs-cur").textContent = "（未选择）";
      l.appendChild(mkSpan("hint", "先选择一台机器，即可看到它的独立订阅链接。"));
    }
    openModal("m-subs");
  }

  /* ---------------- token modal ---------------- */
  function setTokenUI(hasToken, value) {
    tokenValue = value || "";
    $("tok-value").textContent = value || (hasToken ? "••••••••••••（已生成，不可再次查看）" : "尚未生成");
    $("tok-copy").classList.toggle("hidden", !value);
    $("tok-revoke").classList.toggle("hidden", !hasToken);
    $("tok-rotate").textContent = hasToken ? "重新生成" : "生成密钥";
    $("tok-hint").textContent = hasToken
      ? "密钥仅用于该机器上报，重新生成后旧密钥立即失效。"
      : "生成后请立即保存，之后无法再次查看明文。";
  }

  function openToken(name) {
    var m = findMachine(name);
    if (!m) return;
    tokenName = name;
    $("tok-machine").textContent = name;
    setTokenUI(!!m.has_token, "");
    openModal("m-token");
  }

  function mintToken() {
    var name = tokenName;
    if (!name) return;
    api("/machines/" + enc(name) + "/token", { method: "POST", body: "{}" })
      .then(function (d) {
        setTokenUI(true, d.token || "");
        var m = findMachine(name);
        if (m) m.has_token = true;
        updateMachineRow(name);
        if (state.current === name) renderHead();
        toast("已生成新的上报密钥", "ok");
      })
      .catch(function (e) { fail(e, "生成密钥失败"); });
  }

  function revokeToken() {
    var name = tokenName;
    if (!name) return;
    ask({ title: "吊销密钥", msg: "吊销后该机器将无法再上报节点，确定继续？", ok: "吊销", danger: true })
      .then(function (yes) {
        if (!yes) return;
        api("/machines/" + enc(name) + "/token", { method: "DELETE" })
          .then(function () {
            setTokenUI(false, "");
            var m = findMachine(name);
            if (m) m.has_token = false;
            updateMachineRow(name);
            if (state.current === name) renderHead();
            toast("已吊销上报密钥", "ok");
          })
          .catch(function (e) { fail(e, "吊销失败"); });
      });
  }

  /* ---------------- create / delete ---------------- */
  function doCreate() {
    var name = ($("new-machine").value || "").trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(name)) {
      toast("机器名只能用小写字母、数字、连字符和下划线，并以字母或数字开头", "err");
      return;
    }
    if (findMachine(name)) { toast("机器 " + name + " 已存在", "err"); return; }

    var links = ($("new-links").value || "").split(/\\r?\\n/).map(function (s) { return s.trim(); }).filter(Boolean);
    var btn = $("create-go");
    btn.disabled = true;

    api("/machines/" + enc(name), { method: "POST", body: "{}" })
      .then(function () {
        if (!links.length) return null;
        return api("/nodes/" + enc(name), {
          method: "PUT",
          body: JSON.stringify({ nodes: links.map(function (l) { return { link: l }; }) })
        });
      })
      .then(function (d) {
        btn.disabled = false;
        closeModal("m-create");
        var arr = d && d.nodes ? d.nodes.map(function (x) { return { link: x.link || "", name: x.name || "" }; }) : [];
        var entry = {
          nodes: arr,
          manual: !!(d && d.manual),
          updated_at: (d && d.updated_at) || "",
          has_report: !!(d && d.has_report),
          dirty: false
        };
        cache.set(name, entry);
        state.machines.push({
          machine: name,
          nodes: arr.length,
          updated_at: entry.updated_at,
          manual: entry.manual,
          has_token: false,
          bytes: 0,
          hash: ""
        });
        state.orderSnapshot = orderKey();
        renderMachines();
        syncOrderBar();
        selectMachine(name);
        toast("已创建机器 " + name, "ok");
      })
      .catch(function (e) {
        btn.disabled = false;
        fail(e, "创建失败");
      });
  }

  function doDelete(name) {
    ask({
      title: "删除机器",
      msg: "将删除机器 " + name + " 及其全部节点与上报密钥，此操作无法撤销。",
      ok: "删除",
      danger: true
    }).then(function (yes) {
      if (!yes) return;
      api("/machines/" + enc(name), { method: "DELETE" })
        .then(function () {
          var next = null;
          for (var i = 0; i < state.machines.length; i++) {
            if (state.machines[i].machine !== name) { next = state.machines[i].machine; break; }
          }
          state.machines = state.machines.filter(function (m) { return m.machine !== name; });
          cache.delete(name);
          state.orderSnapshot = orderKey();
          if (state.current === name) {
            state.current = "";
            state.nodes = [];
            state.manual = false;
            state.dirty = false;
            renderMachines();
            syncOrderBar();
            if (next) selectMachine(next);
            else { renderNodes(); renderHead(); updateSaveBtn(); }
          } else {
            renderMachines();
            syncOrderBar();
            highlightActive();
          }
          updateStats();
          toast("已删除机器 " + name, "ok");
        })
        .catch(function (e) { fail(e, "删除失败"); });
    });
  }

  /* ---------------- events ---------------- */
  $("btn-theme").onclick = function () {
    setTheme(theme === "auto" ? "light" : (theme === "light" ? "dark" : "auto"));
  };

  $("btn-subs").onclick = openSubs;

  $("btn-new").onclick = function () {
    $("new-machine").value = "";
    $("new-links").value = "";
    openModal("m-create");
    setTimeout(function () { $("new-machine").focus(); }, 40);
  };

  $("create-go").onclick = doCreate;
  $("new-machine").onkeydown = function (ev) { if (ev.key === "Enter") doCreate(); };

  $("btn-logout").onclick = function () {
    ask({ title: "退出登录", msg: "将从本浏览器移除访问密钥，并清空当前页面数据。", ok: "退出" })
      .then(function (yes) {
        if (!yes) return;
        try { sessionStorage.removeItem(STORE); } catch (e) {}
        cache.clear();
        state.machines = [];
        state.current = "";
        state.nodes = [];
        state.settings = {};
        state.orderSnapshot = "";
        state.machineFilter = "";
        state.nodeFilter = "";
        $("m-search").value = "";
        $("n-search").value = "";
        renderMachines();
        renderNodes();
        renderHead();
        updateSaveBtn();
        syncOrderBar();
        showLogin(true);
      });
  };

  $("login-go").onclick = function () {
    var t = ($("login-token").value || "").trim();
    var err = $("login-err");
    err.textContent = "";
    if (!t) { err.textContent = "请输入访问密钥"; return; }
    try { sessionStorage.setItem(STORE, t); } catch (e) {}
    var btn = $("login-go");
    btn.disabled = true;
    btn.textContent = "验证中…";
    boot().then(function () {
      btn.disabled = false;
      btn.textContent = "登录";
      $("login-token").value = "";
      toast("已登录", "ok");
    }).catch(function (e) {
      btn.disabled = false;
      btn.textContent = "登录";
      try { sessionStorage.removeItem(STORE); } catch (x) {}
      err.textContent = e && e.status === 401 ? "访问密钥无效" : ("登录失败：" + (e && e.message ? e.message : "未知错误"));
      showLogin(true);
    });
  };

  $("login-token").onkeydown = function (ev) {
    if (ev.key === "Enter") $("login-go").click();
  };

  /* machine list delegation */
  $("machine-list").addEventListener("click", function (ev) {
    var t = ev.target;
    if (!t || !t.closest) return;
    var row = t.closest(".mrow");
    if (!row) return;
    var actEl = t.closest("[data-act]");
    var name = row.dataset.m;
    var act = actEl ? actEl.dataset.act : "select";

    if (act === "up" || act === "down") {
      ev.stopPropagation();
      var i = Number(row.dataset.i);
      var j = i + (act === "up" ? -1 : 1);
      if (j < 0 || j >= state.machines.length) return;
      var tmp = state.machines[i];
      state.machines[i] = state.machines[j];
      state.machines[j] = tmp;
      var other = null;
      var kids = $("machine-list").children;
      for (var k = 0; k < kids.length; k++) {
        if (Number(kids[k].dataset.i) === j) { other = kids[k]; break; }
      }
      if (other) {
        var list = $("machine-list");
        if (act === "up") list.insertBefore(row, other);
        else list.insertBefore(other, row);
        row.dataset.i = j;
        other.dataset.i = i;
      } else {
        renderMachines();
      }
      syncOrderBar();
      return;
    }
    if (act === "token") { ev.stopPropagation(); openToken(name); return; }
    if (act === "del") { ev.stopPropagation(); doDelete(name); return; }
    selectMachine(name);
  });

  $("m-search").addEventListener("input", function () {
    state.machineFilter = this.value;
    renderMachines();
  });

  $("order-save").onclick = function () {
    var names = state.machines.map(function (m) { return m.machine; });
    var key = names.join("|");
    api("/machines/order", { method: "PUT", body: JSON.stringify({ machines: names }) })
      .then(function () {
        state.orderSnapshot = key;
        syncOrderBar();
        toast("机器顺序已保存", "ok");
      })
      .catch(function (e) { fail(e, "保存顺序失败"); });
  };

  $("order-undo").onclick = function () {
    var snap = state.orderSnapshot.split("|").filter(Boolean);
    var byName = {};
    var i;
    for (i = 0; i < state.machines.length; i++) byName[state.machines[i].machine] = state.machines[i];
    var arr = [];
    for (i = 0; i < snap.length; i++) {
      if (byName[snap[i]]) { arr.push(byName[snap[i]]); delete byName[snap[i]]; }
    }
    for (i = 0; i < state.machines.length; i++) {
      if (byName[state.machines[i].machine]) arr.push(state.machines[i]);
    }
    state.machines = arr;
    renderMachines();
    syncOrderBar();
    highlightActive();
  };

  /* node list delegation */
  $("nodes").addEventListener("input", function (ev) {
    var t = ev.target;
    if (!t || !t.closest) return;
    var row = t.closest(".node");
    if (!row) return;
    var i = Number(row.dataset.i);
    var n = state.nodes[i];
    if (!n) return;
    if (t.classList.contains("n-link")) {
      n.link = t.value;
      setProto(row, t.value);
    } else if (t.classList.contains("n-name")) {
      n.name = t.value;
    } else {
      return;
    }
    markDirty();
  });

  $("nodes").addEventListener("click", function (ev) {
    var t = ev.target;
    if (!t || !t.closest) return;
    var btn = t.closest("[data-act]");
    if (!btn) return;
    var row = btn.closest(".node");
    if (!row) return;
    var i = Number(row.dataset.i);
    var act = btn.dataset.act;
    if (act === "up") moveNode(i, -1);
    else if (act === "down") moveNode(i, 1);
    else if (act === "del") {
      if (i < 0 || i >= state.nodes.length) return;
      state.nodes.splice(i, 1);
      renderNodes();
      markDirty();
    }
  });

  $("n-search").addEventListener("input", function () {
    state.nodeFilter = this.value;
    var q = state.nodeFilter.trim().toLowerCase();
    var list = $("nodes");
    var shown = 0;
    for (var i = 0; i < list.children.length; i++) {
      var row = list.children[i];
      var n = state.nodes[Number(row.dataset.i)];
      if (!n) continue;
      var hit = !q ||
        String(n.link || "").toLowerCase().indexOf(q) >= 0 ||
        String(n.name || "").toLowerCase().indexOf(q) >= 0;
      row.classList.toggle("hide", !hit);
      if (hit) shown++;
    }
    $("n-count").textContent = state.nodes.length + " 节点" + (q ? "（" + shown + " 匹配）" : "");
  });

  $("btn-add-node").onclick = function () {
    if (!state.current) return;
    if (state.nodeFilter) {
      state.nodeFilter = "";
      $("n-search").value = "";
    }
    state.nodes.push({ link: "", name: "" });
    renderNodes();
    markDirty();
    var list = $("nodes");
    var last = list.lastElementChild;
    if (last) {
      var inp = last.querySelector(".n-link");
      if (inp) inp.focus();
      if (last.scrollIntoView) {
        try { last.scrollIntoView({ block: "nearest" }); } catch (e) { last.scrollIntoView(false); }
      }
    }
  };

  $("btn-save").onclick = function () { saveNodes(false); };

  $("btn-refresh").onclick = function () {
    if (state.current) loadNodes(state.current);
  };

  $("btn-import").onclick = function () {
    if (!state.current) return;
    $("import-target").textContent = "目标机器：" + state.current;
    $("import-links").value = "";
    openModal("m-import");
    setTimeout(function () { $("import-links").focus(); }, 40);
  };

  function doImport(replace) {
    if (!state.current) return;
    var lines = ($("import-links").value || "").split(/\\r?\\n/).map(function (s) { return s.trim(); }).filter(Boolean);
    if (!lines.length) { toast("请输入至少一个节点链接", "err"); return; }
    if (replace) state.nodes = [];
    for (var i = 0; i < lines.length; i++) state.nodes.push({ link: lines[i], name: "" });
    if (state.nodeFilter) {
      state.nodeFilter = "";
      $("n-search").value = "";
    }
    closeModal("m-import");
    renderNodes();
    markDirty();
    toast("已导入 " + lines.length + " 个节点，记得保存", "ok");
  }

  $("import-append").onclick = function () { doImport(false); };
  $("import-replace").onclick = function () { doImport(true); };

  $("btn-copy-sub").onclick = function () {
    if (!state.current) return;
    copyText(subUrl(state.current, ""));
  };

  $("btn-token").onclick = function () {
    if (state.current) openToken(state.current);
  };

  $("btn-reset").onclick = function () {
    if (!state.current) return;
    var name = state.current;
    ask({
      title: "恢复自动上报",
      msg: "将清除机器 " + name + " 的手动配置，改用最近一次自动上报的节点。",
      ok: "恢复",
      danger: true
    }).then(function (yes) {
      if (!yes) return;
      api("/machines/" + enc(name) + "/reset", { method: "POST", body: "{}" })
        .then(function (d) {
          var arr = (d.nodes || []).map(function (x) { return { link: x.link || "", name: x.name || "" }; });
          var entry = {
            nodes: arr,
            manual: !!d.manual,
            updated_at: d.updated_at != null ? d.updated_at : (d.has_report ? state.updatedAt : ""),
            has_report: !!d.has_report,
            dirty: false
          };
          cache.set(name, entry);
          var m = findMachine(name);
          if (m) {
            m.nodes = arr.length;
            m.manual = entry.manual;
            m.updated_at = entry.updated_at;
          }
          if (state.current === name) {
            applyEntry(entry);
            renderNodes();
            renderHead();
            updateSaveBtn();
          }
          updateMachineRow(name);
          updateStats();
          toast(entry.has_report ? "已恢复为自动上报" : "已清除手动配置（该机器暂无自动上报）", "ok");
        })
        .catch(function (e) { fail(e, "恢复失败"); });
    });
  };

  $("tok-copy").innerHTML = ICON_COPY;
  $("tok-copy").onclick = function () { if (tokenValue) copyText(tokenValue); };
  $("tok-rotate").onclick = function () {
    var m = findMachine(tokenName);
    if (m && m.has_token) {
      ask({ title: "重新生成密钥", msg: "重新生成后旧密钥立即失效，需要同步更新上报端配置。", ok: "重新生成", danger: true })
        .then(function (yes) { if (yes) mintToken(); });
    } else {
      mintToken();
    }
  };
  $("tok-revoke").onclick = revokeToken;

  $("cf-yes").onclick = function () {
    closeModal("m-confirm");
    resolveConfirm(true);
  };

  document.addEventListener("click", function (ev) {
    var t = ev.target;
    if (!t || !t.closest) return;
    var closer = t.closest("[data-close]");
    if (closer) {
      var ov = closer.closest(".overlay");
      if (ov) {
        ov.classList.remove("show");
        if (ov.id === "m-confirm") resolveConfirm(false);
      }
      return;
    }
    if (t.classList && t.classList.contains("overlay") && t.id !== "login" && t.id !== "m-confirm") {
      t.classList.remove("show");
    }
  });

  $("btn-reload-all").onclick = function () {
    var btn = $("btn-reload-all");
    btn.disabled = true;
    boot().then(function () {
      btn.disabled = false;
      toast("已刷新机器列表", "ok");
    }).catch(function (e) {
      btn.disabled = false;
      fail(e, "刷新失败");
    });
  };

  document.addEventListener("keydown", function (ev) {
    if ((ev.ctrlKey || ev.metaKey) && String(ev.key || "").toLowerCase() === "s") {
      if (state.current && !document.querySelector(".overlay.show")) {
        ev.preventDefault();
        saveNodes(false);
      }
      return;
    }
    if (ev.key !== "Escape") return;
    var opens = document.querySelectorAll(".overlay.show");
    var open = opens.length ? opens[opens.length - 1] : null;
    if (!open || open.id === "login") return;
    open.classList.remove("show");
    if (open.id === "m-confirm") resolveConfirm(false);
  });

  /* ---------------- init ---------------- */
  paintTheme(readTheme());
  showLogin(!tok());
  if (tok()) {
    boot().catch(function (e) {
      if (e && e.status === 401) {
        try { sessionStorage.removeItem(STORE); } catch (x) {}
        showLogin(true);
      } else {
        toast("加载失败：" + (e && e.message ? e.message : "未知错误"), "err");
      }
    });
  }
  renderHead();
  updateSaveBtn();
})();
</script>
</body>
</html>`;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    try { decodeURIComponent(path); }
    catch { return json({ ok: false, error: "invalid path encoding" }, 400); }

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders() });
    if (path.startsWith("/api/v2/")) {
      return handleV2(request, env, {
        version: VERSION,
        bearerOf,
        checkToken,
        readLimitedText,
        normalizeNodes,
        machineNodes: (env, machine) => nodesOf(env, machine, { repairEmpty: false, includeIds: false }),
        sha256Hex,
        namedLink,
        subResponse,
      });
    }
    if (request.method === "GET" && path === "/health") {
      return json({
        ok: true,
        version: VERSION,
        roles: {
          admin: Boolean(adminTokens(env).length),
          read: Boolean(readTokens(env).length),
          per_machine_report: true,
          legacy_token: legacyAllowed(env),
        },
        time: new Date().toISOString(),
      });
    }

    if (request.method === "GET" && path === "/") {
      return json({
        name: "sub-worker",
        version: VERSION,
        subscription_base: baseUrl(request),
        formats: ["base64", "clash", "singbox", "links"],
        ui: "/ui",
        roles: ["admin", "read", "report(per-machine)"],
        endpoints: [
          "POST /api/v1/report/:machine",
          "DELETE /api/v1/report/:machine",
          "GET /api/v1/capabilities",
          "GET /sub/:machine/:token",
          "GET /sub/all/:token",
          "GET /sub/:token",
          "GET/POST /api/v1/machines/:machine",
          "DELETE /api/v1/machines/:machine",
          "POST /api/v1/machines/:machine/reset",
          "POST/DELETE /api/v1/machines/:machine/token",
          "GET/PUT /api/v1/nodes/:machine",
          "GET/PUT /api/v1/machines/order",
          "GET /api/v1/machines",
          "GET /api/v1/settings",
          "GET /ui",
          "GET /health",
        ],
      });
    }

    // 管理 UI：不再把凭据放进 URL（SW-05）；旧的 /ui/:token 仍兼容，但要求是管理密钥。
    if (request.method === "GET" && (path === "/ui" || /^\/ui\/[^/]+$/.test(path))) {
      const m = path.match(/^\/ui\/([^/]+)$/);
      if (m && !anyTokenMatch(decodeURIComponent(m[1]), adminTokens(env))) return unauthorized();
      if (!adminTokens(env).length) return missingConfig("ADMIN_TOKEN");
      return html(UI_HTML);
    }

    if (path === "/api/v1/capabilities") {
      if (request.method !== "GET") return methodNotAllowed("GET");
      return json({
        ok: true, version: VERSION, report_contract: "v1",
        machine_pattern: MACHINE_RE.source,
        formats: ["base64", "links", "clash", "singbox"],
        limits: { body_bytes: MAX_BODY, nodes: MAX_NODES, link_characters: MAX_LINK },
        permissions: { read_scope: "all-machines", report_scope: "per-machine-or-global", separate_read_token: true },
        report: { encoding: "base64", hash: "sha256-of-base64-without-whitespace", duplicate_nodes: "omitted", manual_true: "saved-but-manual-override-active", clear_method: "DELETE" },
        conversion: { xhttp: "raw-or-base64", certificate_pin: { clash: true, singbox: false }, snell: "client-capability-gated", otter: "otto-ua-or-explicit-opt-in", otter_formats: { clash: "x-otter", base64: "uri", links: "uri", singbox: false } },
      });
    }

    let m = path.match(/^\/api\/v1\/report\/([^/]+)$/);
    if (m) {
      if (request.method === "DELETE") return clearReport(request, env, decodeURIComponent(m[1]));
      if (request.method !== "POST") return methodNotAllowed("POST, DELETE");
      return report(request, env, decodeURIComponent(m[1]));
    }

    // 以下全部是管理接口：只接受管理员凭据。
    if (path.startsWith("/api/v1/")) {
      if (!adminTokens(env).length) return missingConfig("ADMIN_TOKEN");
      if (!isAdmin(request, env)) return unauthorized();

      m = path.match(/^\/api\/v1\/settings$/);
      if (m) {
        if (request.method !== "GET") return methodNotAllowed("GET");
        return json({ ok: true, version: VERSION, read_token: readTokens(env)[0] || "", legacy_token: legacyAllowed(env) });
      }

      m = path.match(/^\/api\/v1\/nodes\/([^/]+)$/);
      if (m) {
        const machine = decodeURIComponent(m[1]);
        if (!MACHINE_RE.test(machine)) return json({ ok: false, error: "invalid machine name" }, 400);
        if (request.method === "GET") return getNodeConfig(env, machine);
        if (request.method === "PUT") return putNodeConfig(request, env, machine);
        return methodNotAllowed("GET, PUT");
      }

      m = path.match(/^\/api\/v1\/machines\/order$/);
      if (m) {
        if (request.method === "GET") return json({ ok: true, machine_order: await getMachineOrder(env) });
        if (request.method !== "PUT") return methodNotAllowed("GET, PUT");
        return putMachineOrder(request, env);
      }

      m = path.match(/^\/api\/v1\/machines\/([^/]+)\/reset$/);
      if (m) {
        if (request.method !== "POST") return methodNotAllowed("POST");
        return resetMachine(env, decodeURIComponent(m[1]));
      }

      m = path.match(/^\/api\/v1\/machines\/([^/]+)\/token$/);
      if (m) {
        const machine = decodeURIComponent(m[1]);
        if (!MACHINE_RE.test(machine)) return json({ ok: false, error: "invalid machine name" }, 400);
        if (request.method === "POST") return mintMachineToken(env, machine);
        if (request.method === "GET") return getMachineToken(env, machine);
        if (request.method === "DELETE") return revokeMachineToken(env, machine);
        return methodNotAllowed("POST, GET, DELETE");
      }

      m = path.match(/^\/api\/v1\/machines(?:\/([^/]+))?$/);
      if (m) {
        if (!m[1]) {
          if (request.method !== "GET") return methodNotAllowed("GET");
          return listMachines(env);
        }
        const machine = decodeURIComponent(m[1]);
        if (!MACHINE_RE.test(machine)) return json({ ok: false, error: "invalid machine name" }, 400);
        if (request.method === "POST") return createMachine(env, machine);
        if (request.method === "DELETE") return deleteMachine(env, machine);
        return methodNotAllowed("POST, DELETE");
      }

      return json({ ok: false, error: "not found" }, 404);
    }

    m = path.match(/^\/sub\/all\/([^/]+)$/);
    if (m) {
      if (request.method !== "GET") return methodNotAllowed("GET");
      return getAll(env, decodeURIComponent(m[1]), request);
    }

    m = path.match(/^\/sub\/([^/]+)\/([^/]+)$/);
    if (m) {
      if (request.method !== "GET") return methodNotAllowed("GET");
      return getOne(env, decodeURIComponent(m[1]), decodeURIComponent(m[2]), request);
    }

    m = path.match(/^\/sub\/([^/]+)$/);
    if (m) {
      if (request.method !== "GET") return methodNotAllowed("GET");
      return getAll(env, decodeURIComponent(m[1]), request);
    }

    return json({ ok: false, error: "not found" }, 404);
  },
};

/* ---------------- 权限 ---------------- */

function legacyAllowed(env) { return String((env && env.ALLOW_LEGACY_TOKEN) || "1") !== "0"; }
function adminTokens(env) {
  const out = [];
  if (env && env.ADMIN_TOKEN) out.push(env.ADMIN_TOKEN);
  if (legacyAllowed(env) && env && env.TOKEN) out.push(env.TOKEN);
  return out;
}
function readTokens(env) {
  const out = [];
  if (env && env.READ_TOKEN) out.push(env.READ_TOKEN);
  if (legacyAllowed(env) && env && env.TOKEN) out.push(env.TOKEN);
  return out;
}
function bearerOf(request) {
  const header = request.headers.get("authorization") || "";
  const m = header.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : "";
}
function isAdmin(request, env) { return anyTokenMatch(bearerOf(request), adminTokens(env)); }
function isReaderToken(token, env) { return anyTokenMatch(token, readTokens(env)); }
async function reportAllowed(env, request, machine) {
  const token = bearerOf(request);
  if (!token) return false;
  // 管理员是读取/上报权限的超集，便于 WebUI 与运维直接补报。
  if (isAdmin(request, env)) return true;
  // 静态全局/旧密钥无需查 KV，先比对可省下无谓的 KV 读取。
  if (env.REPORT_TOKEN && checkToken(token, env.REPORT_TOKEN)) return true;
  if (legacyAllowed(env) && env.TOKEN && checkToken(token, env.TOKEN)) return true;
  const hash = await env.SUBS.get(`tokenhash:${machine}`);
  if (hash && checkToken(await sha256Hex(token), hash)) return true;
  return false;
}

/* ---------------- KV helpers (SW-08 分页 + 单次索引 + 限流并发) ---------------- */

async function listAllKeys(env, prefix = "") {
  const out = [];
  let cursor = undefined;
  for (let page = 0; page < 100; page += 1) {
    const opts = {};
    if (prefix) opts.prefix = prefix;
    if (cursor) opts.cursor = cursor;
    const res = await env.SUBS.list(opts);
    for (const key of res.keys) out.push(key.name);
    if (res.list_complete) return out;
    if (!res.cursor) return null;
    cursor = res.cursor;
  }
  return null;
}

async function mapLimit(items, limit, fn) {
  const length = items.length;
  if (!length) return [];
  const out = new Array(length);
  let next = 0;
  const workers = Math.min(limit > 0 ? limit : 8, length);
  async function run() {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= length) return;
      out[index] = await fn(items[index], index);
    }
  }
  const tasks = [];
  for (let i = 0; i < workers; i += 1) tasks.push(run());
  await Promise.all(tasks);
  return out;
}

async function loadMachineIndex(env, options = {}) {
  const withToken = Boolean(options.tokenhash);
  // 单次全量 list（1 次 KV list 即可覆盖 1000 个 key），替代原来 3~4 次按前缀 list，大幅降低 CF 免费版 list 额度消耗。
  const [order, allKeys] = await Promise.all([
    getMachineOrder(env),
    listAllKeys(env, ""),
  ]);
  if (!allKeys) return null;
  const names = new Set();
  const report = new Set();
  const manual = new Set();
  const sub = new Set();
  const token = withToken ? new Set() : null;
  for (const name of order) {
    if (MACHINE_RE.test(name)) names.add(name);
  }
  for (const key of allKeys) {
    if (key.startsWith("report:")) {
      const name = key.slice(7);
      if (MACHINE_RE.test(name)) { names.add(name); report.add(name); }
    } else if (key.startsWith("manual:")) {
      const name = key.slice(7);
      if (MACHINE_RE.test(name)) { names.add(name); manual.add(name); }
    } else if (key.startsWith("sub:")) {
      const name = key.slice(4);
      if (MACHINE_RE.test(name)) { names.add(name); sub.add(name); }
    } else if (withToken && key.startsWith("tokenhash:")) {
      const name = key.slice(10);
      if (MACHINE_RE.test(name)) token.add(name);
    }
  }
  return { order, names: [...names], report, manual, sub, token };
}

function legacyFromSub(machine, legacy) {
  if (!legacy) return null;
  return {
    machine,
    content: legacy.content || "",
    hash: legacy.hash || "",
    bytes: legacy.bytes || 0,
    updated_at: legacy.updated_at || "",
    legacy_manual: Boolean(legacy.manual),
    legacy_nodes: Array.isArray(legacy.nodes) ? legacy.nodes : [],
  };
}

function legacyManualOf(rep, machine) {
  if (!rep || !rep.legacy_manual) return null;
  const nodes = (rep.legacy_nodes || []).slice();
  if (nodes.length === 0) return null;
  return { machine, nodes, updated_at: rep.updated_at };
}

async function loadReport(env, machine, preloaded) {
  const pre = preloaded || {};
  const rec = HAS_OWN(pre, "report") ? pre.report : await env.SUBS.get(`report:${machine}`, { type: "json" });
  if (rec) return rec;
  const legacy = HAS_OWN(pre, "sub") ? pre.sub : await env.SUBS.get(`sub:${machine}`, { type: "json" });
  return legacyFromSub(machine, legacy);
}

async function loadReportWithIndex(env, machine, index) {
  let rec = null;
  if (index.report.has(machine)) {
    rec = await env.SUBS.get(`report:${machine}`, { type: "json" });
  }
  if (rec) return rec;
  if (index.sub.has(machine)) {
    const legacy = await env.SUBS.get(`sub:${machine}`, { type: "json" });
    return legacyFromSub(machine, legacy);
  }
  return null;
}

async function loadManual(env, machine, { repairEmpty = true, preloaded } = {}) {
  const pre = preloaded || {};
  const rec = HAS_OWN(pre, "manual") ? pre.manual : await env.SUBS.get(`manual:${machine}`, { type: "json" });
  if (rec && Array.isArray(rec.nodes)) {
    // 空的手工覆盖没有任何内容，却会挡住自动上报（manual 优先），直接清掉让它回到上报数据。
    if (rec.nodes.length === 0) {
      if (repairEmpty) await env.SUBS.delete(`manual:${machine}`);
      return null;
    }
    return rec;
  }
  const legacy = await loadReport(env, machine, pre);
  return legacyManualOf(legacy, machine);
}

function nodesFromManualRecord(manual) {
  const nodes = manual.nodes.slice();
  nodes.sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
  const out = new Array(nodes.length);
  for (let i = 0; i < nodes.length; i += 1) out[i] = { ...nodes[i], _sort: i };
  return out;
}

function normalizeLinksNoIds(links) {
  const out = [];
  const seen = new Set();
  for (const raw of links) {
    const link = String(raw || "").trim();
    if (!link || seen.has(link)) continue;
    const parsed = cachedParseLink(link);
    if (!parsed) continue;
    seen.add(link);
    out.push({ name: parsed.name, link, protocol: parsed.kind, order: out.length });
  }
  return out;
}

function sortReportNodes(nodes) {
  const length = nodes.length;
  if (!length) return nodes;
  const ranks = new Array(length);
  for (let i = 0; i < length; i += 1) {
    ranks[i] = protocolRankParsed(cachedParseLink(nodes[i].link), nodes[i]);
  }
  const indexes = new Array(length);
  for (let i = 0; i < length; i += 1) indexes[i] = i;
  indexes.sort((ia, ib) => ranks[ia] - ranks[ib]
    || (Number(nodes[ia].order) || 0) - (Number(nodes[ib].order) || 0)
    || String(nodes[ia].name).localeCompare(String(nodes[ib].name)));
  const out = new Array(length);
  for (let i = 0; i < length; i += 1) out[i] = { ...nodes[indexes[i]], _sort: i };
  return out;
}

function nameOtterNodesForMachine(nodes, machine) {
  const machineName = String(machine || "").toUpperCase();
  if (!machineName) return nodes;
  return nodes.map((node) => {
    if (!OTTER_LINK_RE.test(node.link)) return node;
    const parsed = cachedParseLink(node.link);
    if (!parsed) return node;

    const parsedName = String(parsed.name || "").trim();
    const currentName = String(node.name || "").trim();
    const serverName = String(parsed.sni || "").trim();
    const usesServerNameAsLabel = serverName && parsedName.toLowerCase() === serverName.toLowerCase();
    const looksLikeHostnameLabel = parsedName.includes(".") && /^[\p{L}\p{M}\p{N}.-]+$/u.test(parsedName);
    const fallbackName = parsed.server ? "OTTER-" + parsed.server.replace(/[:\[\]]/g, "_") : "OTTER";
    const generatedLabel = usesServerNameAsLabel || looksLikeHostnameLabel || /^otter$/i.test(parsedName)
      || parsedName === fallbackName || /^otter-\d+-otter$/i.test(parsedName);
    const hasGeneratedMachinePrefix = generatedLabel && currentName.toLowerCase() === (machineName + "-" + parsedName).toLowerCase();
    const hasMachineLabel = currentName.toLowerCase() === (machineName + "-otter").toLowerCase();
    const hasGeneratedOtterName = !currentName || (currentName === parsedName && generatedLabel)
      || hasGeneratedMachinePrefix || hasMachineLabel;
    const name = hasGeneratedOtterName ? machineName + "-otter" : currentName;
    const link = namedLink(String(node.link || ""), name, parsed);
    return node.name === name && node.link === link ? node : { ...node, name, link };
  });
}

function nodesFromReportRecord(rep) {
  if (!rep) return [];
  return sortReportNodes(normalizeLinksNoIds(splitLinks(decodeSafe(rep.content))));
}

async function nodesFromReportRecordWithIds(rep) {
  if (!rep) return [];
  const nodes = await normalizeNodes(splitLinks(decodeSafe(rep.content)), [], undefined, { includeIds: true });
  return sortReportNodes(nodes);
}

function countValidUniqueLinks(links) {
  const seen = new Set();
  let count = 0;
  for (const raw of links) {
    const link = String(raw || "").trim();
    if (!link || seen.has(link)) continue;
    if (!cachedParseLink(link)) continue;
    seen.add(link);
    count += 1;
  }
  return count;
}

function countReportNodes(rep) {
  if (!rep) return 0;
  return countValidUniqueLinks(splitLinks(decodeSafe(rep.content)));
}

async function nodesOf(env, machine, options = {}) {
  const pre = options.preloaded || {};
  const rawManual = HAS_OWN(options, "manualRecord") ? options.manualRecord
    : HAS_OWN(pre, "manual") ? pre.manual : await env.SUBS.get(`manual:${machine}`, { type: "json" });
  if (rawManual && Array.isArray(rawManual.nodes)) {
    if (rawManual.nodes.length) return nameOtterNodesForMachine(nodesFromManualRecord(rawManual), machine);
    if (options.repairEmpty !== false) await env.SUBS.delete(`manual:${machine}`);
  }
  // Fetch the automatic/legacy snapshot only once, including legacy manual fallback.
  const rep = HAS_OWN(options, "reportRecord") ? options.reportRecord : await loadReport(env, machine, pre);
  const manual = legacyManualOf(rep, machine);
  const nodes = manual ? nodesFromManualRecord(manual)
    : options.includeIds === false ? nodesFromReportRecord(rep) : await nodesFromReportRecordWithIds(rep);
  return nameOtterNodesForMachine(nodes, machine);
}

/* ---------------- 订阅 ---------------- */

async function report(request, env, machine) {
  if (!MACHINE_RE.test(machine)) return json({ ok: false, error: "invalid machine name" }, 400);
  if (!(await reportAllowed(env, request, machine))) return unauthorized();

  const limited = await readLimitedText(request, MAX_BODY);
  if (limited.tooLarge) return json({ ok: false, error: "subscription too large" }, 413);
  const body = limited.text;
  const content = body.replace(/\s+/g, "");
  if (!content || content.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(content)) return json({ ok: false, error: "body must be base64 text" }, 400);
  let decoded;
  try { decoded = decodeBase64(content); } catch { return json({ ok: false, error: "invalid base64" }, 400); }
  if (decoded.length > MAX_BODY) return json({ ok: false, error: "decoded content too large" }, 413);
  const links = splitLinks(decoded);
  if (links.length > MAX_NODES) return json({ ok: false, error: "too many nodes" }, 413);
  if (links.some((l) => l.length > MAX_LINK)) return json({ ok: false, error: "node link too long" }, 413);

  const [hash, old, rawManual] = await Promise.all([
    sha256Hex(content),
    env.SUBS.get(`report:${machine}`, { type: "json" }),
    env.SUBS.get(`manual:${machine}`, { type: "json" }),
  ]);

  let manual = null;
  if (rawManual && Array.isArray(rawManual.nodes)) {
    if (rawManual.nodes.length === 0) {
      await env.SUBS.delete(`manual:${machine}`);
    } else {
      manual = rawManual;
    }
  } else if (!old) {
    const sub = await env.SUBS.get(`sub:${machine}`, { type: "json" });
    manual = legacyManualOf(legacyFromSub(machine, sub), machine);
    // Publishing the first report suppresses sub:* fallback. Preserve a legacy
    // manual override first, just as explicit clear does, so it is not lost.
    if (manual) await env.SUBS.put(`manual:${machine}`, JSON.stringify(manual));
  }

  if (old && old.hash === hash) {
    return json({ ok: true, changed: false, machine, bytes: content.length, hash, manual: Boolean(manual), updated_at: old.updated_at });
  }
  const updatedAt = new Date().toISOString();
  // 自动快照单独存 report:<machine>；手工覆盖在 manual:<machine>，互不覆盖（SW-03/SW-09）。
  await env.SUBS.put(`report:${machine}`, JSON.stringify({ machine, content, hash, bytes: content.length, updated_at: updatedAt }));
  const derivedCount = countValidUniqueLinks(links);
  return json({ ok: true, changed: true, machine, bytes: content.length, hash, nodes: derivedCount, manual: Boolean(manual), updated_at: updatedAt });
}

async function clearReport(request, env, machine) {
  if (!MACHINE_RE.test(machine)) return json({ ok: false, error: "invalid machine name" }, 400);
  if (!(await reportAllowed(env, request, machine))) return unauthorized();
  const [old, rawManual] = await Promise.all([
    env.SUBS.get("report:" + machine, { type: "json" }),
    env.SUBS.get("manual:" + machine, { type: "json" }),
  ]);
  let manual = rawManual && Array.isArray(rawManual.nodes) ? (rawManual.nodes.length ? rawManual : null) : null;
  // Preserve legacy manual content before publishing an empty automatic snapshot.
  if (!old && !(rawManual && Array.isArray(rawManual.nodes))) {
    const legacy = await env.SUBS.get("sub:" + machine, { type: "json" });
    manual = legacyManualOf(legacyFromSub(machine, legacy), machine);
    if (manual) await env.SUBS.put("manual:" + machine, JSON.stringify(manual));
  }
  const changed = !old || old.content !== "";
  const hash = await sha256Hex("");
  const updatedAt = changed ? new Date().toISOString() : old.updated_at;
  if (changed) {
    // A tombstone prevents fallback to old sub:<machine> data. No token/manual/order is deleted.
    await env.SUBS.put("report:" + machine, JSON.stringify({ machine, content: "", hash, bytes: 0, updated_at: updatedAt }));
  }
  return json({ ok: true, saved: true, cleared: true, changed, machine, hash, manual: Boolean(manual), effective: manual ? "manual" : "report", updated_at: updatedAt });
}

async function getOne(env, machine, token, request) {
  if (!readTokens(env).length) return missingConfig("READ_TOKEN");
  if (!isReaderToken(token, env)) return unauthorized();
  if (!MACHINE_RE.test(machine)) return json({ ok: false, error: "invalid machine name" }, 400);

  const manualKey = `manual:${machine}`;
  const rawManual = await env.SUBS.get(manualKey, { type: "json" });
  let firstManual = null;
  let manualEmpty = false;
  if (rawManual && Array.isArray(rawManual.nodes)) {
    if (rawManual.nodes.length === 0) {
      manualEmpty = true;
      await env.SUBS.delete(manualKey);
    } else {
      firstManual = rawManual;
    }
  }

  let rep = null;
  if (!firstManual) {
    rep = await loadReport(env, machine);
    if (!manualEmpty && !(rawManual && Array.isArray(rawManual.nodes))) {
      firstManual = legacyManualOf(rep, machine);
    }
  }
  if (!rep && !firstManual) return json({ ok: false, error: "subscription not found" }, 404);

  let nodesManual = firstManual;
  if (!nodesManual && manualEmpty) nodesManual = legacyManualOf(rep, machine);
  const nodes = nameOtterNodesForMachine(
    nodesManual ? nodesFromManualRecord(nodesManual) : nodesFromReportRecord(rep),
    machine,
  );
  return subResponse(nodes, request, { "x-machine": machine, "x-updated-at": (firstManual && firstManual.updated_at) || (rep && rep.updated_at) || "" });
}


// 不同机器上的同名节点（mm 生成的 snell-24443-Snell 就是这种）在合并订阅里会被
// Clash 当成重复项，只能靠 "(2)" 后缀区分，用户根本看不出是哪台机。这里对撞名的
// 节点统一加机器前缀：URI 改 #fragment，Surge 风格行改 "NAME = " 左侧。
function renameNodeForMachine(node, machine) {
  const tag = String(machine || "").toUpperCase();
  const base = String(node.name || "").trim();
  if (!base || !tag) return node;
  const label = base.toUpperCase();
  if (label === tag || label.startsWith(tag + "-") || label.startsWith(tag + "_") || label.startsWith(tag + " ")) return node;
  // mm 生成的 tag 形如 snell-24443-Snell，前缀后变成 KR-DANDAN-snell-24443-Snell，太啰嗦。
  const cleaned = base.replace(/^snell-\d+-snell$/i, "Snell").replace(/^otter-\d+-otter$/i, "Otter");
  const name = `${tag}-${cleaned}`;
  const link = String(node.link || "");
  let next = link;
  try {
    next = namedLink(link, name);
  } catch {
    // Legacy/manual KV may contain a malformed VMess payload. Keep raw exports
    // available; structured formatters count it as unsupported instead of 500.
    return node;
  }
  return { ...node, name, link: next };
}

function disambiguateNodes(nodes) {
  const owners = new Map();
  nodes.forEach((n) => {
    const key = String(n.name || "").trim().toLowerCase();
    if (!key) return;
    if (!owners.has(key)) owners.set(key, new Set());
    owners.get(key).add(String(n.machine || ""));
  });
  return nodes.map((n) => {
    const key = String(n.name || "").trim().toLowerCase();
    const set = owners.get(key);
    // 只有“跨机器”撞名才加前缀；同一台机器自己的同名节点保持原样。
    return set && set.size > 1 ? renameNodeForMachine(n, n.machine) : n;
  });
}

async function getAll(env, token, request) {
  if (!readTokens(env).length) return missingConfig("READ_TOKEN");
  if (!isReaderToken(token, env)) return unauthorized();
  const index = await loadMachineIndex(env);
  if (!index) return json({ ok: false, error: "machine index pagination incomplete" }, 503);
  const order = index.order;
  const rank = new Map(order.map((m, i) => [m, i]));
  for (const machine of index.names) if (!rank.has(machine)) rank.set(machine, order.length + defaultMachineRank(machine));

  const rows = await mapLimit(index.names, 8, async (machine) => {
    const manualKey = `manual:${machine}`;
    const rawManual = index.manual.has(machine) ? await env.SUBS.get(manualKey, { type: "json" }) : null;
    let firstManual = null;
    let manualEmpty = false;
    if (rawManual && Array.isArray(rawManual.nodes)) {
      if (rawManual.nodes.length === 0) {
        manualEmpty = true;
        await env.SUBS.delete(manualKey);
      } else {
        firstManual = rawManual;
      }
    }
    let rep = null;
    if (!firstManual) {
      rep = await loadReportWithIndex(env, machine, index);
      if (!manualEmpty && !(rawManual && Array.isArray(rawManual.nodes))) {
        firstManual = legacyManualOf(rep, machine);
      }
    }
    let nodesManual = firstManual;
    if (!nodesManual && manualEmpty) nodesManual = legacyManualOf(rep, machine);
    const nodes = nameOtterNodesForMachine(
      nodesManual ? nodesFromManualRecord(nodesManual) : nodesFromReportRecord(rep),
      machine,
    );
    return { machine, manual: Boolean(firstManual), nodes };
  });

  let manual = 0;
  const all = [];
  for (const row of rows) {
    if (row.manual) manual += 1;
    for (const n of row.nodes) all.push({ ...n, machine: row.machine });
  }
  const renamed = disambiguateNodes(all);
  renamed.sort((a, b) => {
    const ar = rank.get(a.machine);
    const br = rank.get(b.machine);
    return ar - br || (Number(a._sort) || 0) - (Number(b._sort) || 0) || String(a.machine).localeCompare(String(b.machine)) || String(a.name).localeCompare(String(b.name));
  });
  return subResponse(renamed, request, { "x-machines": String(index.names.length), "x-nodes": String(renamed.length), "x-manual-machines": String(manual), "x-machine-order": order.join(",") });
}

/* ---------------- 管理 API ---------------- */

async function getNodeConfig(env, machine) {
  const [rawManual, rep] = await Promise.all([
    env.SUBS.get(`manual:${machine}`, { type: "json" }),
    loadReport(env, machine),
  ]);
  let firstManual = null;
  let manualEmpty = false;
  if (rawManual && Array.isArray(rawManual.nodes)) {
    if (rawManual.nodes.length === 0) {
      manualEmpty = true;
      await env.SUBS.delete(`manual:${machine}`);
    } else {
      firstManual = rawManual;
    }
  } else {
    firstManual = legacyManualOf(rep, machine);
  }
  let nodesManual = firstManual;
  if (!nodesManual && manualEmpty) nodesManual = legacyManualOf(rep, machine);
  const nodes = nameOtterNodesForMachine(
    nodesManual ? nodesFromManualRecord(nodesManual) : await nodesFromReportRecordWithIds(rep),
    machine,
  );
  return json({
    ok: true,
    machine,
    manual: Boolean(firstManual),
    updated_at: (firstManual && firstManual.updated_at) || (rep && rep.updated_at) || "",
    has_report: Boolean(rep),
    nodes,
  });
}

async function putNodeConfig(request, env, machine) {
  const limited = await readLimitedText(request, MAX_BODY);
  if (limited.tooLarge) return json({ ok: false, error: "config too large" }, 413);
  let data;
  try { data = JSON.parse(limited.text); } catch { return json({ ok: false, error: "invalid json" }, 400); }
  if (!data || !Array.isArray(data.nodes)) return json({ ok: false, error: "nodes must be an array" }, 400);
  if (data.nodes.length > MAX_NODES) return json({ ok: false, error: "too many nodes" }, 400);

  // SW-03：可选的乐观并发检查（If-Match: <updated_at>）。未传 If-Match 时免查 KV。
  const ifMatch = request.headers.get("if-match") || "";
  if (ifMatch) {
    const prevManual = await loadManual(env, machine);
    if (prevManual && prevManual.updated_at && ifMatch !== prevManual.updated_at) {
      return json({ ok: false, error: "version conflict", expected: prevManual.updated_at }, 409);
    }
  }

  const inputs = [];
  const links = [];
  for (const item of data.nodes) {
    if (!item || typeof item.link !== "string") return json({ ok: false, error: "each node needs link" }, 400);
    const link = item.link.trim();
    if (!link || link.length > MAX_LINK || !cachedParseLink(link)) return json({ ok: false, error: "invalid node link: " + link.slice(0, 60) }, 400);
    links.push(link);
    const name = typeof item.name === "string" ? item.name.trim() : "";
    if (!name.isWellFormed() || LINK_CONTROL_RE.test(name)) return json({ ok: false, error: "invalid node name" }, 400);
    // Do not split an astral code point at the legacy 160 UTF-16-unit limit.
    inputs.push({ link, name: name.slice(0, 160).replace(/[\uD800-\uDBFF]$/, "") });
  }
  const nodes = nameOtterNodesForMachine(await normalizeNodes(links, [], inputs, { includeIds: true }), machine);
  // 保存空列表等于撤销手工覆盖：删掉覆盖键，让节点回到自动上报，而不是留一个空壳挡住上报。
  if (nodes.length === 0) {
    const [, rep] = await Promise.all([
      env.SUBS.delete(`manual:${machine}`),
      loadReport(env, machine),
    ]);
    const fallbackManual = legacyManualOf(rep, machine);
    const fallback = nameOtterNodesForMachine(
      fallbackManual ? nodesFromManualRecord(fallbackManual) : await nodesFromReportRecordWithIds(rep),
      machine,
    );
    return json({
      ok: true,
      machine,
      manual: false,
      cleared: true,
      has_report: Boolean(rep),
      nodes: fallback,
      updated_at: (rep && rep.updated_at) || "",
    });
  }
  const updatedAt = new Date().toISOString();
  await env.SUBS.put(`manual:${machine}`, JSON.stringify({ machine, nodes, updated_at: updatedAt }));
  return json({ ok: true, machine, manual: true, nodes, updated_at: updatedAt });
}

async function createMachine(env, machine) {
  if (!MACHINE_RE.test(machine)) return json({ ok: false, error: "invalid machine name" }, 400);
  const [rep, rawManual, order] = await Promise.all([
    loadReport(env, machine),
    env.SUBS.get(`manual:${machine}`, { type: "json" }),
    getMachineOrder(env),
  ]);
  let firstManual = null;
  let manualEmpty = false;
  if (rawManual && Array.isArray(rawManual.nodes)) {
    if (rawManual.nodes.length === 0) {
      manualEmpty = true;
      await env.SUBS.delete(`manual:${machine}`);
    } else {
      firstManual = rawManual;
    }
  } else {
    firstManual = legacyManualOf(rep, machine);
  }
  // 只登记机器，不写空 manual：空 manual 会遮蔽后续上报（nodesOf 手工优先）。
  if (!order.includes(machine)) {
    order.push(machine);
    await env.SUBS.put("meta:machine_order", JSON.stringify(order));
  }
  let nodesManual = firstManual;
  if (!nodesManual && manualEmpty) nodesManual = legacyManualOf(rep, machine);
  const nodeCount = nodesManual ? nodesManual.nodes.length : countReportNodes(rep);
  return json({
    ok: true,
    machine,
    created: !rep && !firstManual,
    manual: Boolean(firstManual),
    has_report: Boolean(rep),
    nodes: nodeCount,
    machine_order: order,
  });
}

async function resetMachine(env, machine) {
  if (!MACHINE_RE.test(machine)) return json({ ok: false, error: "invalid machine name" }, 400);
  const [, , rep] = await Promise.all([
    env.SUBS.delete(`manual:${machine}`),
    env.SUBS.delete(`sub:${machine}`),
    env.SUBS.get(`report:${machine}`, { type: "json" }),
  ]);
  const fallbackManual = legacyManualOf(rep, machine);
  const nodes = nameOtterNodesForMachine(
    fallbackManual ? nodesFromManualRecord(fallbackManual) : await nodesFromReportRecordWithIds(rep),
    machine,
  );
  return json({ ok: true, machine, manual: false, has_report: Boolean(rep), nodes });
}

async function mintMachineToken(env, machine) {
  const raw = randomHex(32);
  const hash = await sha256Hex(raw);
  await Promise.all([
    env.SUBS.put(`tokenhash:${machine}`, hash),
    env.SUBS.put(`tokenmeta:${machine}`, JSON.stringify({ machine, created_at: new Date().toISOString() })),
  ]);
  return json({ ok: true, machine, token: raw });
}

async function getMachineToken(env, machine) {
  const [meta, hash] = await Promise.all([
    env.SUBS.get(`tokenmeta:${machine}`, { type: "json" }),
    env.SUBS.get(`tokenhash:${machine}`),
  ]);
  return json({ ok: true, machine, has_token: Boolean(hash), created_at: (meta && meta.created_at) || "" });
}

async function revokeMachineToken(env, machine) {
  await Promise.all([
    env.SUBS.delete(`tokenhash:${machine}`),
    env.SUBS.delete(`tokenmeta:${machine}`),
  ]);
  return json({ ok: true, machine, revoked: true });
}

async function listMachines(env) {
  const index = await loadMachineIndex(env, { tokenhash: true });
  if (!index) return json({ ok: false, error: "machine index pagination incomplete" }, 503);
  const order = index.order;
  const rank = new Map(order.map((m, i) => [m, i]));
  for (const machine of index.names) if (!rank.has(machine)) rank.set(machine, order.length + defaultMachineRank(machine));

  const machines = await mapLimit(index.names, 8, async (machine) => {
    const manualPromise = index.manual.has(machine)
      ? env.SUBS.get(`manual:${machine}`, { type: "json" })
      : Promise.resolve(null);
    let reportPromise;
    if (index.report.has(machine)) {
      reportPromise = env.SUBS.get(`report:${machine}`, { type: "json" });
    } else if (index.sub.has(machine)) {
      reportPromise = env.SUBS.get(`sub:${machine}`, { type: "json" });
    } else {
      reportPromise = Promise.resolve(null);
    }
    const [rawManual, reportRaw] = await Promise.all([manualPromise, reportPromise]);

    let rep = null;
    if (reportRaw) {
      rep = index.report.has(machine) ? reportRaw : legacyFromSub(machine, reportRaw);
    } else if (index.report.has(machine) && index.sub.has(machine)) {
      const subRaw = await env.SUBS.get(`sub:${machine}`, { type: "json" });
      rep = legacyFromSub(machine, subRaw);
    }

    let firstManual = null;
    let manualEmpty = false;
    if (rawManual && Array.isArray(rawManual.nodes)) {
      if (rawManual.nodes.length === 0) {
        manualEmpty = true;
        await env.SUBS.delete(`manual:${machine}`);
      } else {
        firstManual = rawManual;
      }
    } else {
      firstManual = legacyManualOf(rep, machine);
    }

    let nodesManual = firstManual;
    if (!nodesManual && manualEmpty) nodesManual = legacyManualOf(rep, machine);
    const nodeCount = nodesManual ? nodesManual.nodes.length : countReportNodes(rep);

    return {
      machine,
      bytes: (rep && rep.bytes) || 0,
      updated_at: (firstManual && firstManual.updated_at) || (rep && rep.updated_at) || "",
      hash: (rep && rep.hash) || "",
      manual: Boolean(firstManual),
      has_token: Boolean(index.token && index.token.has(machine)),
      nodes: nodeCount,
    };
  });

  machines.sort((a, b) => {
    const ar = rank.get(a.machine);
    const br = rank.get(b.machine);
    return ar - br || a.machine.localeCompare(b.machine);
  });
  return json({ ok: true, count: machines.length, machines, machine_order: order });
}

async function deleteMachine(env, machine) {
  if (!MACHINE_RE.test(machine)) return json({ ok: false, error: "invalid machine name" }, 400);
  const [, order] = await Promise.all([
    Promise.all([
      env.SUBS.delete(`report:${machine}`),
      env.SUBS.delete(`manual:${machine}`),
      env.SUBS.delete(`sub:${machine}`),
      env.SUBS.delete(`tokenhash:${machine}`),
      env.SUBS.delete(`tokenmeta:${machine}`),
    ]),
    getMachineOrder(env),
  ]);
  if (order.includes(machine)) await env.SUBS.put("meta:machine_order", JSON.stringify(order.filter((m) => m !== machine)));
  return json({ ok: true, deleted: machine });
}

async function getMachineOrder(env) {
  const raw = await env.SUBS.get("meta:machine_order", { type: "json" });
  return Array.isArray(raw) ? [...new Set(raw.filter((x) => typeof x === "string" && MACHINE_RE.test(x)))] : [];
}

async function putMachineOrder(request, env) {
  const limited = await readLimitedText(request, 65536);
  if (limited.tooLarge) return json({ ok: false, error: "order too large" }, 413);
  let data;
  try { data = JSON.parse(limited.text); } catch { return json({ ok: false, error: "invalid json" }, 400); }
  if (!data || !Array.isArray(data.machines)) return json({ ok: false, error: "machines must be an array" }, 400);
  const unique = [];
  const seen = new Set();
  for (const item of data.machines) {
    if (typeof item !== "string" || !MACHINE_RE.test(item)) return json({ ok: false, error: "invalid machine name" }, 400);
    if (!seen.has(item)) { seen.add(item); unique.push(item); }
  }
  const raw = await env.SUBS.get("meta:machine_order", { type: "json" });
  if (Array.isArray(raw) && raw.length === unique.length && raw.every((item, i) => item === unique[i])) {
    return json({ ok: true, machine_order: unique });
  }
  await env.SUBS.put("meta:machine_order", JSON.stringify(unique));
  return json({ ok: true, machine_order: unique });
}

const COUNTRY_GROUPS = {
  ASIA: "AE AF AM AZ BD BH BN BT CN GE HK ID IL IN IQ IR JO JP KG KH KP KR KW KZ LA LB LK MM MN MO MV MY NP OM PH PK PS QA SA SG SY TH TJ TL TM TR TW UZ VN YE",
  EUROPE: "AD AL AT AX BA BE BG BY CH CY CZ DE DK EE ES FI FO FR GB GG GI GR HR HU IE IM IS IT JE LI LT LU LV MC MD ME MK MT NL NO PL PT RO RS RU SE SI SJ SK SM UA VA XK",
  AMERICAS: "AG AI AR AW BB BL BM BO BQ BR BS BZ CA CL CO CR CU CW DM DO EC FK GD GF GL GP GT GY HN HT JM KN KY LC MF MQ MS MX NI PA PE PM PR PY SR SV SX TC TT US UY VC VE VG VI UM",
  AFRICA: "AO BF BI BJ BW CD CF CG CI CM CV DJ DZ EG EH ER ET GA GH GM GN GQ GW KE KM LR LS LY MA MG ML MR MU MW MZ NA NE NG RE RW SC SD SH SL SN SO SS ST SZ TD TG TN TZ UG YT ZA ZM ZW",
  OCEANIA: "AS AU CC CK CX FJ FM GU HM KI MH MP NC NF NR NU NZ PF PG PN PW SB TK TO TV VU WF WS",
  OTHER: "AQ BV GS IO TF",
};
const COUNTRY_REGION = (() => {
  const out = {};
  for (const [region, list] of Object.entries(COUNTRY_GROUPS)) {
    for (const code of list.split(/\s+/)) out[code] = region;
  }
  return out;
})();
const ISO3_TO_ALPHA2 = {
  AFG:"AF", ALB:"AL", DZA:"DZ", ASM:"AS", AND:"AD", AGO:"AO", AIA:"AI", ATA:"AQ", ATG:"AG", ARG:"AR", ARM:"AM", ABW:"AW", AUS:"AU", AUT:"AT", AZE:"AZ",
  BHS:"BS", BHR:"BH", BGD:"BD", BRB:"BB", BLR:"BY", BEL:"BE", BLZ:"BZ", BEN:"BJ", BMU:"BM", BTN:"BT", BOL:"BO", BES:"BQ", BIH:"BA", BWA:"BW", BVT:"BV",
  BRA:"BR", IOT:"IO", BRN:"BN", BGR:"BG", BFA:"BF", BDI:"BI", CPV:"CV", KHM:"KH", CMR:"CM", CAN:"CA", CYM:"KY", CAF:"CF", TCD:"TD", CHL:"CL", CHN:"CN",
  CXR:"CX", CCK:"CC", COL:"CO", COM:"KM", COG:"CG", COD:"CD", COK:"CK", CRI:"CR", CIV:"CI", HRV:"HR", CUB:"CU", CUW:"CW", CYP:"CY", CZE:"CZ", DNK:"DK",
  DJI:"DJ", DMA:"DM", DOM:"DO", ECU:"EC", EGY:"EG", SLV:"SV", GNQ:"GQ", ERI:"ER", EST:"EE", SWZ:"SZ", ETH:"ET", FLK:"FK", FRO:"FO", FJI:"FJ", FIN:"FI",
  FRA:"FR", GUF:"GF", PYF:"PF", ATF:"TF", GAB:"GA", GMB:"GM", GEO:"GE", DEU:"DE", GHA:"GH", GIB:"GI", GRC:"GR", GRL:"GL", GRD:"GD", GLP:"GP", GUM:"GU",
  GTM:"GT", GGY:"GG", GIN:"GN", GNB:"GW", GUY:"GY", HTI:"HT", HMD:"HM", VAT:"VA", HND:"HN", HKG:"HK", HUN:"HU", ISL:"IS", IND:"IN", IDN:"ID", IRN:"IR",
  IRQ:"IQ", IRL:"IE", IMN:"IM", ISR:"IL", ITA:"IT", JAM:"JM", JPN:"JP", JEY:"JE", JOR:"JO", KAZ:"KZ", KEN:"KE", KIR:"KI", PRK:"KP", KOR:"KR", KWT:"KW",
  KGZ:"KG", LAO:"LA", LVA:"LV", LBN:"LB", LSO:"LS", LBR:"LR", LBY:"LY", LIE:"LI", LTU:"LT", LUX:"LU", MAC:"MO", MDG:"MG", MWI:"MW", MYS:"MY", MDV:"MV",
  MLI:"ML", MLT:"MT", MHL:"MH", MTQ:"MQ", MRT:"MR", MUS:"MU", MYT:"YT", MEX:"MX", FSM:"FM", MDA:"MD", MCO:"MC", MNG:"MN", MNE:"ME", MSR:"MS", MAR:"MA",
  MOZ:"MZ", MMR:"MM", NAM:"NA", NRU:"NR", NPL:"NP", NLD:"NL", NCL:"NC", NZL:"NZ", NIC:"NI", NER:"NE", NGA:"NG", NIU:"NU", NFK:"NF", MKD:"MK", MNP:"MP",
  NOR:"NO", OMN:"OM", PAK:"PK", PLW:"PW", PSE:"PS", PAN:"PA", PNG:"PG", PRY:"PY", PER:"PE", PHL:"PH", PCN:"PN", POL:"PL", PRT:"PT", PRI:"PR", QAT:"QA",
  REU:"RE", ROU:"RO", RUS:"RU", RWA:"RW", BLM:"BL", SHN:"SH", KNA:"KN", LCA:"LC", MAF:"MF", SPM:"PM", VCT:"VC", WSM:"WS", SMR:"SM", STP:"ST", SAU:"SA",
  SEN:"SN", SRB:"RS", SYC:"SC", SLE:"SL", SGP:"SG", SXM:"SX", SVK:"SK", SVN:"SI", SLB:"SB", SOM:"SO", ZAF:"ZA", SGS:"GS", SSD:"SS", ESP:"ES", LKA:"LK",
  SDN:"SD", SUR:"SR", SJM:"SJ", SWE:"SE", CHE:"CH", SYR:"SY", TWN:"TW", TJK:"TJ", TZA:"TZ", THA:"TH", TLS:"TL", TGO:"TG", TKL:"TK", TON:"TO", TTO:"TT",
  TUN:"TN", TUR:"TR", TKM:"TM", TCA:"TC", TUV:"TV", UGA:"UG", UKR:"UA", ARE:"AE", GBR:"GB", USA:"US", UMI:"UM", URY:"UY", UZB:"UZ", VUT:"VU", VEN:"VE",
  VNM:"VN", VGB:"VG", VIR:"VI", WLF:"WF", ESH:"EH", YEM:"YE", ZMB:"ZM", ZWE:"ZW",
};
const MACHINE_ALIASES = { PHX: "US", FRA: "FR", DXB: "AE", AMS: "NL", TKY: "JP", OSA: "JP", SIN: "SG", HKG: "HK", SFO: "US", SJC: "US", LAX: "US", NYC: "US" };

function countryCodeOf(machine) {
  const first = String(machine || "").toLowerCase().split(/[-_]/)[0].toUpperCase();
  if (!first) return "";
  if (first === "UK") return "GB";
  if (first === "EL") return "GR";
  if (MACHINE_ALIASES[first]) return MACHINE_ALIASES[first];
  if (first.length === 2) return first;
  if (first.length === 3) return ISO3_TO_ALPHA2[first] || "";
  return "";
}

function defaultMachineRank(machine) {
  const code = countryCodeOf(machine);
  if (code === "HK") return 10;
  if (code === "KR") return 20;
  if (code === "JP") return 30;
  if (code === "SG") return 40;
  if (code === "US") return 60;
  if (code === "DE") return 70;
  const region = COUNTRY_REGION[code] || "OTHER";
  if (region === "ASIA") return 50;
  if (region === "EUROPE") return 80;
  if (region === "AMERICAS") return 90;
  return 100;
}

/* ---------------- 节点规范化 ---------------- */

function protocolRankParsed(p, node) {
  if (!p) return 90;
  if (p.kind === "vless" && p.reality) return 10;
  if (p.kind === "anytls") return 20;
  if (p.kind === "vless" && p.network === "ws") {
    const text = `${node.name || ""} ${node.link || ""}`.toLowerCase();
    return text.includes("argo") || text.includes("trycloudflare") ? 30 : 40;
  }
  if (p.kind === "hy2") return 50;
  if (p.kind === "tuic") return 60;
  if (p.kind === "snell") return 80;
  if (p.kind === "socks5" || p.kind === "socks") return 70;
  if (p.kind === "trojan") return 75;
  return 90;
}

async function normalizeNodes(links, previous, inputs, options = {}) {
  const includeIds = options.includeIds !== false;
  const prev = new Map((previous || []).map((n) => [n.link, n]));
  const inputMap = new Map((inputs || []).map((n) => [n.link, n]));
  const out = [];
  const seen = new Set();
  for (const raw of links) {
    const link = String(raw || "").trim();
    if (!link || seen.has(link)) continue;
    const parsed = cachedParseLink(link);
    if (!parsed) continue;
    seen.add(link);
    const old = prev.get(link) || {};
    const input = inputMap.get(link) || {};
    const name = input.name || old.name || parsed.name;
    out.push({ name, link, protocol: parsed.kind, order: out.length });
  }
  if (includeIds) {
    // Bound concurrent WebCrypto work; serial awaits dominated 500-node saves.
    await mapLimit(out, 8, async (node) => { node.id = (await sha256Hex(node.link)).slice(0, 16); });
  }
  return out;
}

function splitLinks(text) {
  return String(text || "").split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
}

function decodeSafe(text) {
  try { return decodeBase64(String(text || "").replace(/\s+/g, "")); } catch { return ""; }
}

/* ---------------- 链接解析 ---------------- */

// Snell 没有通用分享 URI：Surge/Loon 用 "[Proxy] NAME = snell, HOST, PORT, psk=..., version=N"，
// sbm/xm 等管理器也是这样输出 Snell 节点。这里把这一行解析成与 URI 节点同构的对象，
// 让 Clash/Mihomo 订阅也能带上 Snell（v2ray 系没有 Snell，仍然只能跳过）。
function parseSnellLine(line) {
  const m = /^\s*([^=]+?)\s*=\s*snell\s*,\s*([^,\s]+)\s*,\s*(\d{1,5})\s*(?:,(.*))?$/i.exec(String(line || ""));
  if (!m) return null;
  const server = addressHost(m[2]);
  const port = Number(m[3]);
  if (!server || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  const opts = {};
  for (const part of String(m[4] || "").split(",")) {
    const kv = /^\s*([a-z0-9_-]+)\s*=\s*(.*?)\s*$/i.exec(part);
    if (kv) opts[kv[1].toLowerCase()] = kv[2];
  }
  const psk = String(opts.psk || "");
  if (!psk) return null;
  const version = Number(opts.version || 5);
  if (!Number.isInteger(version) || version < 1 || version > 6) return null;
  const name = m[1].trim();
  return { kind: "snell", server, port, psk, version, name: name || `Snell-${server}:${port}`, insecure: false, pin: "", unsupportedOptions: Boolean(opts.obfs && opts.obfs !== "none") };
}

function safeDecode(value) {
  try { return decodeURIComponent(value || ""); } catch { return value || ""; }
}

function addressHost(host) {
  if (typeof host !== "string" || !host || /[\s/?#@\\\x00-\x1f\x7f]/.test(host)) return "";
  if (host.startsWith("[") && host.endsWith("]")) return new URL("http://" + host).hostname.slice(1, -1);
  if (host.includes(":")) return new URL("http://[" + host + "]").hostname.slice(1, -1);
  // Custom-scheme WHATWG URLs percent-encode IDNs instead of applying IDNA.
  return /[^\x00-\x7f]|%/.test(host) ? new URL("http://" + host).hostname : host;
}

function transportName(value) {
  const name = (value || "tcp").toLowerCase();
  return name === "raw" ? "tcp" : name;
}

function uriPassword(url) {
  return safeDecode(url.username) + (url.password ? ":" + safeDecode(url.password) : "");
}

function uriTransport(params) {
  return {
    network: transportName(params.get("type")), path: params.get("path") || "",
    host: params.get("host") || "", serviceName: params.get("serviceName") || "",
  };
}

// pcs and pinSHA256 both mean certificate SHA-256, never SPKI/public-key SHA-256.
// Keep invalid pins visible to converters; raw/base64 must retain the original link.
function certificatePin(params) {
  const values = ["pcs", "pinSHA256"].flatMap((key) => params.getAll(key));
  if (!values.length) return { pin: "", invalidPin: false };
  const normalized = values.map((value) => value.replace(/:/g, "").toLowerCase());
  if (normalized.some((value) => !/^[0-9a-f]{64}$/.test(value)) || new Set(normalized).size !== 1) {
    return { pin: "", invalidPin: true };
  }
  return { pin: normalized[0], invalidPin: false };
}

// otter:// carries a UTF-8 base64url invitation, understood only by OTTO X.
// Keep opaque invitations intact for OTTO X/manual exports, never native proxies.
function parseOtterLink(link) {
  const raw = String(link || "").trim();
  const hash = raw.indexOf("#");
  const body = raw.slice("otter://".length, hash >= 0 ? hash : undefined).replace(/\/+$/, "");
  if (!body) return null;
  let invite = null;
  try {
    const b64 = body.replace(/-/g, "+").replace(/_/g, "/");
    const pad = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    invite = JSON.parse(decodeBase64(pad));
  } catch { invite = null; }
  const fragment = hash >= 0 ? safeDecode(raw.slice(hash + 1)) : "";
  const server = invite && typeof invite.server === "string" ? invite.server : "";
  const name = fragment || (server ? `OTTER-${server.replace(/[:\[\]]/g, "_")}` : "OTTER");
  return { kind: "otter", server, port: 0, name, link: raw, tls: true, sni: invite && invite.server_name ? String(invite.server_name) : "" };
}

function parseLink(link) {
  try {
    // Tabs are structural in Surge lines, never in URI invitations. Unicode
    // YAML line separators are unsafe even when JavaScript does not split them.
    if (!URI_LINK_RE.test(link)) return SNELL_CONTROL_RE.test(link) ? null : parseSnellLine(link);
    if (LINK_CONTROL_RE.test(link)) return null;
    if (VMESS_LINK_RE.test(link)) return parseVmess(link);
    if (OTTER_LINK_RE.test(link)) return parseOtterLink(link);
    // Legacy Shadowsocks encodes the entire authority, unlike SIP002's userinfo.
    const legacySS = /^ss:\/\/([^?#]+)([?#].*)?$/i.exec(link);
    if (legacySS && !legacySS[1].includes("@")) {
      const decoded = decodeBase64(legacySS[1].replace(/-/g, "+").replace(/_/g, "/"));
      const at = decoded.lastIndexOf("@"), colon = decoded.indexOf(":");
      if (colon < 1 || at <= colon) return null;
      link = "ss://" + encodeURIComponent(decoded.slice(0, colon)) + ":" + encodeURIComponent(decoded.slice(colon + 1, at)) + "@" + decoded.slice(at + 1) + (legacySS[2] || "");
    }
    const u = new URL(link);
    const kind = u.protocol.replace(/:$/, "").toLowerCase();
    const q = u.searchParams;
    const port = Number(u.port || 443);
    const server = addressHost(u.hostname);
    if (!server || !Number.isInteger(port) || port < 1 || port > 65535) return null;
    const fragment = safeDecode(u.hash.slice(1));
    const base = {
      kind, server, port,
      name: fragment || `${kind.toUpperCase()}-${server}`,
      insecure: hasInsecureFlag(q),
      alpn: q.get("alpn") || "",
      ...certificatePin(q),
    };
    if (kind === "vless") {
      const security = (q.get("security") || "").toLowerCase();
      return {
        ...base,
        unsupportedOptions: !["", "none", "tls", "reality"].includes(security) || !["", "none"].includes(q.get("encryption") || ""),
        uuid: safeDecode(u.username),
        tls: security === "tls" || security === "reality",
        reality: security === "reality",
        sni: q.get("sni") || q.get("serverName") || "",
        flow: q.get("flow") || "",
        ...uriTransport(q),
        mode: q.get("mode") || "",
        pbk: q.get("pbk") || "",
        sid: q.get("sid") || "",
        fp: q.get("fp") || "chrome",
        packetEncoding: q.get("packetEncoding") || "",
      };
    }
    if (kind === "anytls") return { ...base, password: uriPassword(u), tls: true, sni: q.get("sni") || "" };
    if (kind === "hysteria2" || kind === "hy2") {
      return {
        ...base, kind: "hy2",
        password: uriPassword(u),
        tls: true,
        sni: q.get("sni") || "",
        obfs: q.get("obfs") || "",
        obfsPassword: q.get("obfs-password") || "",
      };
    }
    if (kind === "tuic") {
      // 兼容把 "uuid:password" 整体百分号编码进 username 的生成器：
      // tuic://uuid%3Apassword@host:port（Clash 会把它当成 uuid，password 为空）。
      let tuicUuid = safeDecode(u.username);
      let tuicPassword = safeDecode(u.password);
      const sep = tuicUuid.indexOf(":");
      if (!tuicPassword && sep > 0) {
        tuicPassword = tuicUuid.slice(sep + 1);
        tuicUuid = tuicUuid.slice(0, sep);
      }
      if (!tuicUuid || !tuicPassword) return null;
      return { ...base, uuid: tuicUuid, password: tuicPassword, tls: true, sni: q.get("sni") || "", congestion: q.get("congestion_control") || "bbr", relay: q.get("udp_relay_mode") || "native" };
    }
    if (kind === "trojan") return { ...base, ...uriTransport(q), password: uriPassword(u), tls: true, sni: q.get("sni") || "" };
    if (kind === "socks5" || kind === "socks") return { ...base, kind: "socks5", username: safeDecode(u.username), password: safeDecode(u.password), tls: false, sni: "" };
    if (kind === "ss") {
      let user = safeDecode(u.username);
      if (u.password) user = `${user}:${safeDecode(u.password)}`;
      if (!user.includes(":")) user = decodeBase64(user.replace(/-/g, "+").replace(/_/g, "/"));
      const idx = user.indexOf(":");
      if (idx < 1) return null;
      return { ...base, method: user.slice(0, idx), password: user.slice(idx + 1), tls: false, sni: "", unsupportedOptions: Boolean(q.get("plugin")) };
    }
    return null;
  } catch { return null; }
}

function vmessConfig(link) {
  const hash = link.indexOf("#");
  return JSON.parse(decodeBase64(link.slice(8, hash < 0 ? undefined : hash).replace(/-/g, "+").replace(/_/g, "/")));
}

function parseVmess(link) {
  try {
    const j = vmessConfig(link);
    if (!j || typeof j !== "object" || Array.isArray(j)) return null;
    for (const field of ["ps", "add", "id", "scy", "tls", "sni", "host", "net", "path", "alpn", "fp", "type"]) {
      if (j[field] !== undefined && typeof j[field] !== "string") return null;
    }
    for (const field of ["port", "aid"]) {
      if (j[field] !== undefined && typeof j[field] !== "string" && typeof j[field] !== "number") return null;
    }
    const port = Number(j.port ?? 443);
    const alterId = Number(j.aid ?? 0);
    const server = addressHost(j.add);
    if (!server || !j.id || !Number.isInteger(port) || port < 1 || port > 65535 ||
        !Number.isInteger(alterId) || alterId < 0 || alterId > 65535) return null;
    return {
      kind: "vmess", server, port,
      name: j.ps || `VMess-${j.add}`,
      uuid: j.id, alterId, cipher: j.scy || "auto",
      tls: String(j.tls || "").toLowerCase() === "tls", sni: j.sni || j.host || "",
      network: transportName(j.net), path: j.path || "", host: j.host || "",
      serviceName: j.path || "", mode: "", alpn: j.alpn || "", fp: j.fp || "",
      unsupportedOptions: Boolean(j.type && j.type !== "none"),
      insecure: hasInsecureFlag(new URLSearchParams(j)), pin: "",
    };
  } catch { return null; }
}

function hasInsecureFlag(q) {
  const v = (q.get("allow_insecure") || q.get("allowInsecure") || q.get("insecure") || "").toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

/* ---------------- 订阅格式 ---------------- */

function isOttoUserAgent(ua) {
  return OTTO_UA_RE.test(ua || "");
}

function shouldIncludeOtter(request, url) {
  const opt = (url.searchParams.get("otter") || "").trim().toLowerCase();
  if (opt === "0" || opt === "off" || opt === "false" || opt === "none") return false;
  if (opt === "1" || opt === "on" || opt === "embed" || opt === "true") return true;
  return isOttoUserAgent(request.headers.get("User-Agent"));
}

function formatOf(request, url) {
  const u = url || new URL(request.url);
  const raw = (u.searchParams.get("format") || "").toLowerCase();
  if (raw === "clash" || raw === "mihomo" || raw === "yaml") return "clash";
  if (raw === "singbox" || raw === "sing-box" || raw === "json") return "singbox";
  if (raw === "base64" || raw === "b64" || raw === "uri" || raw === "v2rayn") return "base64";
  // links：纯文本逐行原始链接（Surge 的 snell 行 + otter:// + 标准 URI），供手动导入
  if (raw === "links" || raw === "text" || raw === "raw") return "links";
  if (u.searchParams.has("clash")) return "clash";
  if (u.searchParams.has("singbox") || u.searchParams.has("sing-box")) return "singbox";
  if (u.searchParams.has("b64") || u.searchParams.has("base64")) return "base64";
  const ua = (request.headers.get("User-Agent") || "").toLowerCase();
  // OTTO X uses Clash YAML plus its own embedded invitation block.
  if (isOttoUserAgent(ua)) return "clash";
  if (ua.includes("clash") || ua.includes("mihomo") || ua.includes("meta")) return "clash";
  if (ua.includes("sing-box") || ua.includes("singbox")) return "singbox";
  return "base64";
}

function versionAtLeast(actual, minimum) {
  if (!actual) return false;
  const a = String(actual).split(".").map((x) => Number(x) || 0);
  const b = String(minimum).split(".").map((x) => Number(x) || 0);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const x = a[i] || 0;
    const y = b[i] || 0;
    if (x !== y) return x > y;
  }
  return true;
}

// Snell 的客户端支持窗口不一致，写错版本会让整份订阅失效，所以按 UA 判断能力：
//   Mihomo < 1.19.34 不认识 version 6；
//   sing-box 需要 1.14+ 才有 snell 出站。
// 判断不出来就保守低配，客户端可用 ?snell=all / ?snell=6 / ?snell=5 / ?snell=off 显式覆盖。
function snellCaps(request, url) {
  const u = url || new URL(request.url);
  const opt = (u.searchParams.get("snell") || "").toLowerCase();
  if (opt === "off" || opt === "0" || opt === "none") return { clashSnellMax: 0, singboxSnellMax: 0 };
  const ua = (request.headers.get("User-Agent") || "").toLowerCase();
  const grab = (re) => { const m = re.exec(ua); return m ? m[1] : ""; };
  const singbox = grab(/sing-?box\/v?([0-9][0-9.]*)/);
  const mihomo = grab(/mihomo\/v?([0-9][0-9.]*)/);
  // Only a core version identifies v6 support; frontend versions are not core versions.
  // Unknown/older clients retain the v5 ceiling unless explicitly opted in.
  let clashSnellMax = versionAtLeast(mihomo, "1.19.34") ? 6 : 5;
  let singboxSnellMax = singbox ? (versionAtLeast(singbox, "1.14.0") ? 6 : 0) : 0;
  if (opt === "5") {
    clashSnellMax = 5;
    if (singboxSnellMax) singboxSnellMax = 5;
  } else if (opt === "6" || opt === "all" || opt === "1" || opt === "on") {
    clashSnellMax = 6;
    singboxSnellMax = 6;
  }
  return { clashSnellMax, singboxSnellMax };
}

function subResponse(nodes, request, extraHeaders) {
  const url = new URL(request.url);
  const format = formatOf(request, url);
  // Even explicit formats depend on UA capabilities (Otter and Snell).
  const headers = { ...corsHeaders(), "cache-control": "no-store, max-age=0", "profile-update-interval": "6", ...(extraHeaders || {}), vary: "User-Agent" };
  if (format === "singbox") {
    // No UA or query override can create a sing-box Otter outbound.
    const built = toSingbox(nodes, snellCaps(request, url));
    return builtFormatResponse(format, built, headers, "application/json; charset=utf-8", nodes.length);
  }
  const includeOtter = shouldIncludeOtter(request, url);
  if (format === "clash") {
    const built = toClash(nodes, snellCaps(request, url), { embedOtter: includeOtter });
    return builtFormatResponse(format, built, headers, "text/yaml; charset=utf-8", nodes.length);
  }
  // Raw links can carry Surge Snell lines; base64 is a URI-only subscription.
  // Apply the same Otter policy in a single pass without parsing any URIs.
  const lines = [];
  let omitted = 0;
  const snellOpt = (url.searchParams.get("snell") || "").toLowerCase();
  const uriOnly = format === "base64" || snellOpt === "off" || snellOpt === "0" || snellOpt === "none";
  for (const node of nodes) {
    const link = String(node.link || "").trim();
    if (!link) continue;
    if ((URI_LINK_RE.test(link) ? LINK_CONTROL_RE : SNELL_CONTROL_RE).test(link) || (!includeOtter && OTTER_LINK_RE.test(link)) || (uriOnly && !URI_LINK_RE.test(link))) {
      omitted += 1;
      continue;
    }
    lines.push(link);
  }
  if (omitted) headers["x-unsupported-nodes"] = String(omitted);
  const text = lines.join("\n");
  const body = format === "links" ? text + (lines.length ? "\n" : "") : encodeBase64(text);
  return new Response(body, { headers: { ...headers, "content-type": "text/plain; charset=utf-8" } });
}

// Conversion failures remain explicit if nothing is representable. Deliberate
// UA-policy omissions alone, like a genuinely empty machine, are a valid empty sub.
function builtFormatResponse(format, built, headers, contentType, total) {
  const omitted = built.omittedCount || 0;
  const unsupported = built.unsupported.length + omitted;
  const out = { ...headers, "content-type": contentType };
  if (unsupported) out["x-unsupported-nodes"] = String(unsupported);
  if (!(built.count + (built.embeddedCount || 0)) && total > omitted) return unsupportedResponse(format, built.unsupported, out);
  return new Response(built.text, { headers: out });
}

function unsupportedResponse(format, nodes, headers) {
  // SW-04/SW-07: do not silently weaken TLS or turn unknown transports into TCP.
  return new Response(JSON.stringify(
    { ok: false, error: "format cannot represent node", format, nodes: nodes.slice(0, 20), hint: "使用 ?format=base64 保留原始链接；Otter 仅支持 OTTO X，手动导出可加 &otter=1" },
  ), { status: 501, headers: { ...headers, "content-type": "application/json; charset=utf-8" } });
}

function yamlString(value) {
  // YAML treats literal NEL/LS/PS as line breaks, even in JSON-style quotes.
  return JSON.stringify(String(value == null ? "" : value)).replace(/[\u007f-\u009f\u{2028}\u{2029}￾￿]/gu,
    (char) => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"));
}

// Clash/Mihomo 与 sing-box 都要求代理名唯一，重复名会让整份配置校验失败
// （mihomo: "proxy X is the duplicate name"），订阅于是完全无法识别。
function displayNodeName(node, proxy) {
  const raw = String(node.name == null ? proxy.name == null ? "" : proxy.name : node.name).trim();
  if (raw) return raw;
  const kind = proxy.kind ? String(proxy.kind) : "node";
  return `${kind}-${proxy.server}:${proxy.port}`;
}

function uniqueNodeName(value, used) {
  const base = String(value).trim() || "node";
  let name = base;
  let suffix = used.get(base) || 2;
  while (used.has(name)) name = `${base} (${suffix++})`;
  used.set(base, suffix);
  used.set(name, 2);
  return name;
}

function unsupportedTransport(proxy) {
  return ["vless", "vmess", "trojan"].includes(proxy.kind) && !["tcp", "ws", "grpc"].includes(proxy.network);
}

function invalidSnellPsk(proxy) {
  if (proxy.kind !== "snell" || proxy.version !== 6) return false;
  const bytes = TEXT_ENCODER.encode(proxy.psk).byteLength;
  return bytes < 12 || bytes > 255;
}

function unsupportedSettings(proxy) {
  if (proxy.unsupportedOptions || invalidSnellPsk(proxy)) return true;
  if (["vless", "vmess", "tuic"].includes(proxy.kind) && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(proxy.uuid)) return true;
  if (["trojan", "anytls", "hy2"].includes(proxy.kind) && !proxy.password) return true;
  if (proxy.reality && (!/^[a-z0-9_-]{43}$/i.test(proxy.pbk) || !/^(?:[0-9a-f]{2}){0,8}$/i.test(proxy.sid))) return true;
  if (proxy.kind === "hy2" && proxy.obfs && (proxy.obfs !== "salamander" || !proxy.obfsPassword)) return true;
  if (proxy.kind === "tuic" && (!["cubic", "bbr", "new_reno"].includes(proxy.congestion) || !["native", "quic"].includes(proxy.relay))) return true;
  return proxy.kind === "vmess" && !["auto", "none", "zero", "aes-128-gcm", "chacha20-poly1305"].includes(proxy.cipher);
}

function alpnValues(proxy) {
  return String(proxy.alpn || "").split(/[,\s]+/).filter(Boolean);
}

function toClash(nodes, caps, opts) {
  const lines = ["mode: rule", "proxies:"];
  const embedOtter = Boolean(opts && opts.embedOtter);
  const otterLinks = [];
  const names = [];
  const unsupported = [];
  // Proxy and group names share a namespace, including the core's built-ins.
  const usedNames = new Map(["PROXY", "自动选择", "DIRECT", "REJECT", "GLOBAL"].map((name) => [name, 2]));
  let count = 0;
  let omittedCount = 0;
  for (const node of nodes) {
    const p = cachedParseLink(node.link);
    if (!p) { unsupported.push(String(node.name || "invalid node")); continue; }
    const displayName = displayNodeName(node, p);
    if (p.kind === "otter") {
      if (embedOtter) otterLinks.push(String(node.link || "").trim());
      else omittedCount += 1;
      continue;
    }
    if (p.invalidPin || (p.pin && (!p.tls || !["vless", "anytls", "hy2", "tuic", "trojan"].includes(p.kind))) ||
        (p.packetEncoding && !["xudp", "packetaddr", "packet"].includes(p.packetEncoding))) {
      unsupported.push(displayName);
      continue;
    }
    if (unsupportedTransport(p) || unsupportedSettings(p)) {
      unsupported.push(displayName);
      continue;
    }
    if (p.reality && p.pin) {
      // reality 与证书指纹互斥；同时出现说明链接本身异常，明确拒绝。
      unsupported.push(displayName);
      continue;
    }
    // Mihomo 1.19.34 之前不认识 Snell version 6，写进配置会让整份校验失败；
    // 因此按客户端能力上限裁掉更高版本，而不是让整个订阅不可用。
    if (p.kind === "snell" && p.version > (caps && caps.clashSnellMax != null ? caps.clashSnellMax : 5)) {
      unsupported.push(displayName);
      continue;
    }
    const name = uniqueNodeName(displayName, usedNames);
    names.push(name);
    count += 1;
    lines.push(`  - name: ${yamlString(name)}`);
    lines.push(`    type: ${p.kind === "hy2" ? "hysteria2" : p.kind}`);
    lines.push(`    server: ${yamlString(p.server)}`);
    lines.push(`    port: ${p.port}`);
    lines.push("    udp: true");
    if (p.kind === "snell") {
      lines.push(`    psk: ${yamlString(p.psk)}`);
      lines.push(`    version: ${p.version}`);
    } else if (p.kind === "vless") {
      lines.push(`    uuid: ${yamlString(p.uuid)}`);
      if (p.packetEncoding) lines.push(`    packet-encoding: ${yamlString(p.packetEncoding === "packet" ? "packetaddr" : p.packetEncoding)}`);
      if (p.flow) lines.push(`    flow: ${yamlString(p.flow)}`);
      lines.push(`    tls: ${p.tls ? "true" : "false"}`);
      if (p.sni) lines.push(`    servername: ${yamlString(p.sni)}`);
      if (p.insecure) lines.push("    skip-cert-verify: true");
      if (p.network === "ws") {
        lines.push("    network: ws");
        lines.push("    ws-opts:");
        lines.push(`      path: ${yamlString(p.path || "/")}`);
        if (p.host) { lines.push("      headers:"); lines.push(`        Host: ${yamlString(p.host)}`); }
      } else if (p.network === "grpc") {
        lines.push("    network: grpc");
        lines.push("    grpc-opts:");
        lines.push(`      grpc-service-name: ${yamlString(p.serviceName || p.path || "")}`);
      }
      if (p.reality && p.pbk) {
        lines.push("    reality-opts:");
        lines.push(`      public-key: ${yamlString(p.pbk)}`);
        if (p.sid) lines.push(`      short-id: ${yamlString(p.sid)}`);
        lines.push(`    client-fingerprint: ${yamlString(p.fp || "chrome")}`);
      }
      if (p.pin) lines.push(`    fingerprint: ${yamlString(p.pin)}`);
    } else if (p.kind === "anytls") {
      lines.push(`    password: ${yamlString(p.password)}`);
      if (p.sni) lines.push(`    sni: ${yamlString(p.sni)}`);
      if (p.pin) lines.push(`    fingerprint: ${yamlString(p.pin)}`);
      if (p.insecure) lines.push("    skip-cert-verify: true");
    } else if (p.kind === "hy2") {
      lines.push(`    password: ${yamlString(p.password)}`);
      if (p.sni) lines.push(`    sni: ${yamlString(p.sni)}`);
      const alpn = alpnValues(p);
      lines.push("    alpn:");
      for (const value of alpn.length ? alpn : ["h3"]) lines.push(`      - ${yamlString(value)}`);
      if (p.obfs) { lines.push(`    obfs: ${yamlString(p.obfs)}`); if (p.obfsPassword) lines.push(`    obfs-password: ${yamlString(p.obfsPassword)}`); }
      if (p.pin) lines.push(`    fingerprint: ${yamlString(p.pin)}`);
      if (p.insecure) lines.push("    skip-cert-verify: true");
    } else if (p.kind === "tuic") {
      lines.push(`    uuid: ${yamlString(p.uuid)}`);
      lines.push(`    password: ${yamlString(p.password)}`);
      if (p.sni) lines.push(`    sni: ${yamlString(p.sni)}`);
      const alpn = alpnValues(p);
      lines.push("    alpn:");
      for (const value of alpn.length ? alpn : ["h3"]) lines.push(`      - ${yamlString(value)}`);
      lines.push(`    congestion-controller: ${yamlString(p.congestion || "bbr")}`);
      lines.push(`    udp-relay-mode: ${yamlString(p.relay || "native")}`);
      if (p.pin) lines.push(`    fingerprint: ${yamlString(p.pin)}`);
      if (p.insecure) lines.push("    skip-cert-verify: true");
    } else if (p.kind === "trojan") {
      lines.push(`    password: ${yamlString(p.password)}`);
      if (p.sni) lines.push(`    sni: ${yamlString(p.sni)}`);
      if (p.pin) lines.push(`    fingerprint: ${yamlString(p.pin)}`);
      if (p.insecure) lines.push("    skip-cert-verify: true");
      if (p.network === "ws") {
        lines.push("    network: ws", "    ws-opts:", `      path: ${yamlString(p.path || "/")}`);
        if (p.host) lines.push("      headers:", `        Host: ${yamlString(p.host)}`);
      } else if (p.network === "grpc") {
        lines.push("    network: grpc", "    grpc-opts:", `      grpc-service-name: ${yamlString(p.serviceName || p.path || "")}`);
      }
    } else if (p.kind === "ss") {
      lines.push(`    cipher: ${yamlString(p.method)}`);
      lines.push(`    password: ${yamlString(p.password)}`);
    } else if (p.kind === "socks5") {
      if (p.username) lines.push(`    username: ${yamlString(p.username)}`);
      if (p.password) lines.push(`    password: ${yamlString(p.password)}`);
    } else if (p.kind === "vmess") {
      lines.push(`    uuid: ${yamlString(p.uuid)}`);
      lines.push(`    alterId: ${p.alterId || 0}`);
      lines.push(`    cipher: ${yamlString(p.cipher || "auto")}`);
      lines.push(`    tls: ${p.tls ? "true" : "false"}`);
      if (p.sni) lines.push(`    servername: ${yamlString(p.sni)}`);
      if (p.insecure) lines.push("    skip-cert-verify: true");
      if (p.network === "ws") {
        lines.push("    network: ws");
        lines.push("    ws-opts:");
        lines.push(`      path: ${yamlString(p.path || "/")}`);
        if (p.host) { lines.push("      headers:"); lines.push(`        Host: ${yamlString(p.host)}`); }
      } else if (p.network === "grpc") {
        lines.push("    network: grpc");
        lines.push("    grpc-opts:");
        lines.push(`      grpc-service-name: ${yamlString(p.serviceName || p.path || "")}`);
      }
    }
    if (p.tls && !["hy2", "tuic"].includes(p.kind) && p.alpn) {
      lines.push("    alpn:");
      for (const value of alpnValues(p)) lines.push(`      - ${yamlString(value)}`);
    }
    if (p.tls && p.fp && !p.reality) lines.push(`    client-fingerprint: ${yamlString(p.fp)}`);
  }
  if (!count) {
    // 空订阅也要给出合法配置，否则客户端会整份加载失败。
    const emptyLines = ["mode: direct", "proxies: []", "rules:", "  - MATCH,DIRECT"];
    if (embedOtter && otterLinks.length) {
      emptyLines.push("x-otter: |");
      for (const link of otterLinks) emptyLines.push(`  ${link}`);
    }
    return { text: emptyLines.join("\n") + "\n", unsupported, count, omittedCount, embeddedCount: otterLinks.length };
  }
  // Clash Verge / Mihomo 的"代理"页只展示 proxy-groups，没有组就显示"未获取到代理信息"。
  lines.push("proxy-groups:");
  lines.push("  - name: PROXY");
  lines.push("    type: select");
  lines.push("    proxies:");
  for (const name of names) lines.push(`      - ${yamlString(name)}`);
  lines.push("  - name: 自动选择");
  lines.push("    type: url-test");
  lines.push("    url: https://www.gstatic.com/generate_204");
  lines.push("    interval: 300");
  lines.push("    tolerance: 50");
  lines.push("    proxies:");
  for (const name of names) lines.push(`      - ${yamlString(name)}`);
  lines.push("rules:");
  lines.push("  - MATCH,PROXY");
  if (embedOtter && otterLinks.length) {
    // 用块标量把 otter 链接逐行放进 YAML：整份仍是合法 YAML（serde_yaml 可解析），
    // 而 OTTO 的 extract_uris 是按行 trim 后取含 "://" 的行，能原样拿到 otter://。
    // 普通 mihomo 忽略未知顶层键，不影响 proxies 生效。
    lines.push("x-otter: |");
    for (const link of otterLinks) lines.push(`  ${link}`);
  }
  return { text: lines.join("\n") + "\n", unsupported, count, omittedCount, embeddedCount: otterLinks.length };
}

function toSingbox(nodes, caps) {
  const outbounds = [];
  const unsupported = [];
  const usedNames = new Map();
  for (const node of nodes) {
    const p = cachedParseLink(node.link);
    if (!p) { unsupported.push(String(node.name || "invalid node")); continue; }
    const displayName = displayNodeName(node, p);
    if (p.kind === "otter") { unsupported.push(displayName); continue; }
    // Snell：sing-box 的 snell 出站只接受 version 4/6（v5 服务端按 4 发出），
    // 且需要 sing-box 1.14+；能力不足时跳过该节点，不降级也不整份报错。
    if (p.kind === "snell") {
      const maxVersion = caps && caps.singboxSnellMax != null ? caps.singboxSnellMax : 0;
      if (!maxVersion || p.version < 4 || p.version > maxVersion || invalidSnellPsk(p) || p.unsupportedOptions) { unsupported.push(displayName); continue; }
      outbounds.push({
        type: "snell",
        tag: uniqueNodeName(displayName, usedNames),
        server: p.server,
        server_port: p.port,
        psk: p.psk,
        version: p.version === 6 ? 6 : 4,
      });
      continue;
    }
    // Baseline sing-box 1.14 has only SPKI pinning, which is not a certificate hash.
    // Do not emit the 1.15+ certificate_sha256 field to unversioned/1.14 clients.
    if (p.pin || p.invalidPin || (p.packetEncoding && !["xudp", "packetaddr", "packet"].includes(p.packetEncoding))) { unsupported.push(displayName); continue; }
    // Unknown transports and incomplete Reality must never silently become TCP/TLS.
    if (unsupportedTransport(p) || unsupportedSettings(p)) { unsupported.push(displayName); continue; }
    const tag = uniqueNodeName(displayName, usedNames);
    const tls = { enabled: true };
    if (p.sni) tls.server_name = p.sni;
    if (p.insecure) tls.insecure = true;
    if (p.alpn) tls.alpn = alpnValues(p);
    if (p.fp) tls.utls = { enabled: true, fingerprint: p.fp };
    if (p.reality && p.pbk) {
      tls.utls = { enabled: true, fingerprint: p.fp || "chrome" };
      tls.reality = { enabled: true, public_key: p.pbk, short_id: p.sid || "" };
    }
    if (p.kind === "vless") {
      const o = { type: "vless", tag, server: p.server, server_port: p.port, uuid: p.uuid };
      if (p.packetEncoding) o.packet_encoding = p.packetEncoding === "packet" ? "packetaddr" : p.packetEncoding;
      if (p.flow) o.flow = p.flow;
      if (p.tls) o.tls = tls;
      if (p.network === "ws") {
        o.transport = { type: "ws", path: p.path || "/" };
        if (p.host) o.transport.headers = { Host: p.host };
      } else if (p.network === "grpc") {
        o.transport = { type: "grpc", service_name: p.serviceName || p.path || "" };
      }
      outbounds.push(o);
    } else if (p.kind === "anytls") {
      outbounds.push({ type: "anytls", tag, server: p.server, server_port: p.port, password: p.password, tls });
    } else if (p.kind === "hy2") {
      const o = { type: "hysteria2", tag, server: p.server, server_port: p.port, password: p.password, tls };
      if (p.obfs) o.obfs = { type: p.obfs, password: p.obfsPassword || "" };
      outbounds.push(o);
    } else if (p.kind === "tuic") {
      outbounds.push({ type: "tuic", tag, server: p.server, server_port: p.port, uuid: p.uuid, password: p.password, congestion_control: p.congestion || "bbr", udp_relay_mode: p.relay || "native", tls });
    } else if (p.kind === "trojan") {
      const o = { type: "trojan", tag, server: p.server, server_port: p.port, password: p.password, tls };
      if (p.network === "ws") {
        o.transport = { type: "ws", path: p.path || "/" };
        if (p.host) o.transport.headers = { Host: p.host };
      } else if (p.network === "grpc") {
        o.transport = { type: "grpc", service_name: p.serviceName || p.path || "" };
      }
      outbounds.push(o);
    } else if (p.kind === "ss") {
      outbounds.push({ type: "shadowsocks", tag, server: p.server, server_port: p.port, method: p.method, password: p.password });
    } else if (p.kind === "socks5") {
      const o = { type: "socks", tag, server: p.server, server_port: p.port };
      if (p.username) o.username = p.username;
      if (p.password) o.password = p.password;
      outbounds.push(o);
    } else if (p.kind === "vmess") {
      const o = { type: "vmess", tag, server: p.server, server_port: p.port, uuid: p.uuid, security: p.cipher || "auto", alter_id: p.alterId || 0 };
      if (p.tls) o.tls = tls;
      if (p.network === "ws") {
        o.transport = { type: "ws", path: p.path || "/" };
        if (p.host) o.transport.headers = { Host: p.host };
      } else if (p.network === "grpc") {
        o.transport = { type: "grpc", service_name: p.serviceName || p.path || "" };
      }
      outbounds.push(o);
    }
  }
  return { text: JSON.stringify({ outbounds }, null, 2), unsupported, count: outbounds.length };
}

/* ---------------- 请求/编码/响应工具 ---------------- */

async function readLimitedText(request, limit, signal) {
  const cancelBody = () => { request.body?.cancel().catch(() => {}); };
  const declared = Number(request.headers.get("content-length") || "");
  if (Number.isFinite(declared) && declared > limit) {
    cancelBody();
    return { text: "", tooLarge: true };
  }
  if (!request.body) return { text: "", tooLarge: false };
  if (signal?.aborted) {
    cancelBody();
    throw new Error("body_read_aborted");
  }
  const reader = request.body.getReader();
  // Do not await cancellation: an upstream cancel hook may itself never settle.
  const cancel = () => { reader.cancel().catch(() => {}); };
  signal?.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (signal?.aborted) throw new Error("body_read_aborted");
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        cancel();
        return { text: "", tooLarge: true };
      }
      // Decode incrementally rather than retaining every binary chunk as well.
      text += decoder.decode(value, { stream: true });
    }
    return { text: text + decoder.decode(), tooLarge: false };
  } catch (error) {
    cancel();
    throw error;
  } finally {
    signal?.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

function checkToken(actual, expected) {
  if (!expected || typeof actual !== "string" || actual.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < actual.length; i++) diff |= actual.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}
function anyTokenMatch(actual, list) { return Array.isArray(list) && list.some((t) => checkToken(actual, t)); }
function bytesToHex(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) out += bytes[i].toString(16).padStart(2, "0");
  return out;
}
function randomHex(bytes) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return bytesToHex(buf);
}
async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", TEXT_ENCODER.encode(text));
  return bytesToHex(new Uint8Array(digest));
}
function decodeBase64(text) {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return TEXT_DECODER.decode(bytes);
}
function encodeBase64(text) {
  if (!text) return "";
  const bytes = TEXT_ENCODER.encode(text);
  let out = "";
  for (let i = 0; i < bytes.length; i += B64_CHUNK) {
    const end = Math.min(i + B64_CHUNK, bytes.length);
    out += btoa(String.fromCharCode.apply(null, bytes.subarray(i, end)));
  }
  return out;
}
function baseUrl(request) { return new URL(request.url).origin; }
function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { ...corsHeaders(), "content-type": "application/json; charset=utf-8" } });
}
function html(text) {
  return new Response(text, { headers: { ...corsHeaders(), "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff", "x-frame-options": "DENY" } });
}
function unauthorized() { return json({ ok: false, error: "unauthorized" }, 401); }
function missingConfig(name) { return json({ ok: false, error: `${name} is not configured` }, 500); }
function methodNotAllowed(allow) {
  return new Response(JSON.stringify({ ok: false, error: "method not allowed" }), { status: 405, headers: { ...corsHeaders(), "content-type": "application/json; charset=utf-8", allow } });
}
function corsHeaders() {
  return { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, POST, PUT, DELETE, OPTIONS", "access-control-allow-headers": "Authorization, Content-Type, If-Match", "x-content-type-options": "nosniff" };
}
