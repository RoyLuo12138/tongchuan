// ============================================================================
// 实时同传小助手（个人自用）
// ----------------------------------------------------------------------------
// 一个文件部署到 Cloudflare Workers：
//   GET /            返回同传网页（手机浏览器打开即用）
//   GET /ws          WebSocket 中转（语对走查询参数 ?from=&to=，连上即建会话）
//   GET /live        Gemini Live 测试引擎中转（补丁 32 起，补丁 41 改单向）
//   GET /ming        百灵 Ming 测试引擎中转（补丁 42 起，整句式）
//   GET /key         门禁找回页（输 ACCESS_SECRET 原值换回主人/同事链接）
//   POST /key/verify 门禁找回页的校验接口
//   GET /mint        签发同事链接（只认主人令牌）
//   GET /lite        零密钥应急页（浏览器自带语音识别，maintainer 的单文件小工具）
//   GET /health      健康检查
//
// 引擎只有一个：Soniox 实时流式识别+翻译（双向，18 语种任意配对）。
// 2026-11-24 按 maintainer 决定清理：早期的火山 AST 主引擎与豆包 ASR + 方舟翻译
// 兜底已整段删除（只用 Soniox 已久，旧代码留着只会干扰维护）；清理前的
// 完整版本在工作区有备份，需要时可整份回滚。
//
// 需要在 Cloudflare 后台配置的密钥变量（值由部署者本人在后台填写）：
//   SONIOX_API_KEY   必填：Soniox API Key（console.soniox.com 充值后创建）。
//                    没配时 /ws 直接回错误、不开会话。
//   ACCESS_SECRET    可选，访问门禁（分享方案 A）：设了才启用。主人/同事
//                    链接的令牌都由它 HMAC 派生（见后部「访问门禁」一节）；
//                    不设 = 门禁关闭。更换它的值 = 一键作废全部已发链接。
//   GEMINI_API_KEY   可选（补丁 32）：Gemini Live 测试引擎用，与 AI Studio
//                    的 Gemini API Key 同一把。没配时只有 /live 回错误，
//                    /ws（Soniox）不受影响。
//   ANT_LING_API_KEY 可选（补丁 42）：百灵 Ming 测试引擎用，与 Muse
//                    连接器同一把百灵令牌（chat.ant-ling.com 平台创建）。
//                    没配时只有 /ming 回错误，其余路由不受影响。
// ============================================================================

// 访问门禁（分享方案 A）：同事访客令牌单次连接的时长上限。服务端在 /ws
// 处理里给访客连接挂计时器，到点发 guest-ended 并断开（见 fetch 路由）。
const GUEST_CAP_MS = 5 * 60 * 1000;

// ---- 语言表：18 个语种（键 = Soniox language 代码，name = 页面下拉用名）----
const LANGS = {
  zh: { name: '中文' },
  en: { name: '英语' },
  tr: { name: '土耳其语' },
  pt: { name: '葡萄牙语' },
  ja: { name: '日语' },
  es: { name: '西班牙语' },
  de: { name: '德语' },
  fr: { name: '法语' },
  id: { name: '印尼语' },
  el: { name: '希腊语' },
  ru: { name: '俄语' },
  it: { name: '意大利语' },
  ar: { name: '阿拉伯语' },
  fa: { name: '波斯语' },
  ko: { name: '韩语' },
  vi: { name: '越南语' },
  th: { name: '泰语' },
  kk: { name: '哈萨克语' },
};

// 把 WebSocket message 事件的 data 归一成 Uint8Array。
// fetch 来的 WebSocket 投递类型并不保证是 ArrayBuffer：也可能是 Blob 或
// DataView，对这两种直接 new Uint8Array(data) 会静默得到长度 0 的空数组
// ——好消息会被当成空包扔掉（同传联调实测踩过：火山明明回了 150/153，
// 旧转换只记下两条 len=0）。这里逐类兜底，两个会话类共用。
async function toBytes(data) {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (data && typeof data.arrayBuffer === 'function') return new Uint8Array(await data.arrayBuffer());
  return new Uint8Array(data);
}

// ---- 语对规则：页面下拉与 Worker 路由共用这一份（改语种只改这里）----
// 唯一引擎 Soniox 是双向流式：18 个语种任意两两配对（153 个无向语对），
// 不分方向。pairRoute 只回答「这个配对提不提供」：提供返回 'soniox'，
// 不提供（同一语种、未知语种）返回 null，/ws 对 null 落回默认 zh→en。
const PAIR_LANG_ORDER = ['zh', 'en', 'tr', 'pt', 'ja', 'es', 'de', 'fr', 'id', 'el', 'ru', 'it', 'ar', 'fa', 'ko', 'vi', 'th', 'kk'];
function pairRoute(from, to) {
  if (!LANGS[from] || !LANGS[to] || from === to) return null;
  return 'soniox';
}

// 页面与 App 一致的双框选语（原文框 ⇄ 译文框），两个下拉各注入一份
// 语种选项（PAIR_LANG_ORDER 顺序，页面 JS 再设默认 zh→en）
function langOptionsHtml() {
  return PAIR_LANG_ORDER.map((code) =>
    '<option value="' + code + '">' + LANGS[code].name + '</option>'
  ).join('\n      ');
}

// ---- 土耳其语新引擎会话（patch 14）：浏览器 <-> Worker <-> Soniox 实时识别+翻译 ----
// 为什么换：tr 旧链路（AsrArkSession）是「火山 ASR 等整句定版 -> 方舟串行翻译」，
// 结构性慢——断句闸门（整句说完 + 800ms 静音才定版）+ 译文排队（越聊越落后）
// + 两跳整句返回。Soniox 是单引擎流式：令牌边说边出、原文译文同步滚动，
// 延迟恒定不累积；且原生出双语文字流，正合本工具「看字幕」的用法。
// 协议（2026-11-18 按官方文档 docs.soniox.com 核对）：
//   端点 wss://stt-rt.soniox.com/transcribe-websocket；鉴权 = 连接时
//   Authorization: Bearer 头（配置帧里的 api_key 字段已弃用，2027-01-15 起拒绝）。
//   连上后第一帧发 JSON 配置；音频二进制帧直转（页面就是 PCM 16kHz 单声道）。
//   返回 JSON 文本帧：{tokens:[{text,is_final,language,translation_status,
//   source_language}], finished?, error_code?, error_message?}。
//   final 令牌只出现一次（追加），非 final 令牌每帧整体替换（重建）。
//   translation_status：original=原文令牌、translation=译文令牌（其 language
//   是译文语种、source_language 是原文语种）、none=语对外不译。
//   特殊令牌 <end>=端点检测到一句说完（总是 final）、<fin>=手动定版完成。
//   保活 {"type":"keepalive"}（官方：空闲至少每 40 秒一帧，这里 15 秒）。
//   计费按连接时长算——停录即断，不留长连接。单流上限 300 分钟。
//   收尾：发空文本帧 -> 服务端回 finished:true 后自行关连接。
// 双向（two_way）：language_a/b 就是页面选的一对语言，谁说话都识别并互译，
// 不用停下来换方向。每句仍走页面既有协议落屏：final{source, translation,
// complete:true, tLang}（complete 是 patch 14 给页面加的标记：Soniox 的
// final 恒为完整条目，译文为空时也直接落屏，不进「翻译中…」等待态；
// tLang 是这条译文的语种，页面朗读按它选嗓音）。
// 分句：以 <end> 为界。<end> 到达但译文令牌还没齐时，先把该句扣住
// （heldSeg）等 600ms 宽限：译文定版先到就提前落屏，新一句原文先到
// 也立刻落屏旧句——保证字幕顺序永远不乱。
// 补丁 25（2026-11-24）：接入 Soniox 同流重连（enable_reconnect）——
// Worker<->Soniox 断线后在空闲窗口内续接同一条流，音频与转写双向补发，
// 不再整场结束；细节见 sendCounted / beginReconnect 一节的注释。
// 补丁 26（2026-11-25，maintainer 反馈）：实时行只滚原文、译文整句落屏——
// Soniox 的译文令牌逐字流式到达且非 final 会反复修订，直通上屏就是
// 「一个字一个字蹦、还改来改去」；maintainer 要旧行为：原文边说边出，对方
// 说完一句（<end>）中文随 final 整句出现。实现只在 pushPartial：
// partial 的 translation 恒为空，译文只走 emitFinal（见该方法注释）。
// 补丁 28（2026-11-25，maintainer 要求，取代补丁 26 的显示规则）：整句落屏的
// 体感太「憋」——长句说完前实时行只有原文、中文一字不出，句末又整段
// 砸下来。改为「可修订草稿」：实时行恢复译文，当前句的中文随理解
// 深入自行修正（maintainer 的模型：当前句可改，句末定版后历史冻结、永不
// 再动）；稳定性靠扣住尾部修订区（draftRelease），今早难受的是尾部
// 逐字翻动，不是修正本身。句末仍由 emitFinal 定版整句落屏。
// 补丁 29（2026-11-25，external review 审查后 maintainer 拍板只改两条）：① 网页版断线
// （ws.onclose）与启动失败放弃时先 stopAudio 再复位界面——原来麦克风
// 轨道与 AudioContext 不停、还在采集；② /lite 日志改用 textContent
// 建 DOM 渲染——原 innerHTML 拼识别/译文文本且存 localStorage，是
// 存储型 XSS 面。串句、句尾、/key/verify 限速三条先不动。
// 补丁 40（2026-11-27，external review 第三轮后 maintainer 拍板的三件套，只动两个测试
// 引擎，Soniox 不动）：① Palabra 一路中途先断时不再静默单向续跑——
// 600ms 宽限等另一路（双断走原收尾），没等到就报错结束会话；顺带
// channelReady 加 !ended 守卫。② Gemini/Palabra 落定版只清本路的
// 实时草稿行，另一路正在显示的草稿不再被无条件清掉（Gemini 的残留
// 清理殃及活动路时仍清）。③ 两引擎 onAudio 在 await 转换后复查
// stopping，停录后迟到的音频帧不再发给已收尾的上游会话。
// 补丁 41（2026-11-27，maintainer 拍板）：Gemini 与 Palabra 去掉双路并联，
// 只留单路 from→to。双路时代的串话/换位/回声（补丁 36/38/39 的闸）
// 随之失去来源：Gemini 的 channels 只剩一个元素（找「另一路」恒
// 为空，残留清理自然不触发，38/39 的落屏校验保留防模型自身抽风）；
// Palabra 只建一路 PalabraChannel，话语权闸/换人挂起自然不触发，
// 补丁 40 的单路先断处理退役（唯一一路结束即会话结束）。Palabra
// 用量回到单向 $2.40/小时。要反向翻译，交换语种重开会话即可。
// 补丁 42（2026-12-02，maintainer 拍板）：引擎阵容改版——Palabra 退役（代码
// 整段删除），Gemini 模型换 gemini-4-live-translate，新增百灵 Ming
// 测试引擎（/ming，整句式，见后部 Ming 一节）；App 同步出 v17 改
// 引擎菜单为 Soniox / Gemini Live / 百灵 Ming。
const SONIOX_WS_URL = 'wss://stt-rt.soniox.com/transcribe-websocket';
const SONIOX_MODEL = 'stt-rt-v6';

// 行业术语 context（官方上限约 1 万字符，本表远低于）：terms 提升识别命中，
// translation_terms 钉死关键术语的译法（双向各一份）
const SONIOX_CONTEXT = {
  general: [
    { key: 'domain', value: 'Stone processing machinery and diamond tools, international trade' },
    { key: 'topic', value: 'Business negotiation between a Chinese machinery exporter (brand STONEWIN) and stone factory clients: multi-wire cutting machines, diamond wire saws, cutting performance, prices, delivery and payment terms' },
  ],
  text: 'The speakers discuss stone cutting machines and diamond tools: multi-wire machines, wire saws, gang saws, edge polishers, granite, quartzite and marble blocks and slabs, cutting speed, wire life, prices in US dollars and delivery times. 中文发言内容示例：这台多线锯配八十根金刚石串珠绳，线速度三十二米每秒，下刀速度要看石材硬度；花岗岩荒料切大板，每平方米的成本和绳子寿命都要算清楚。先报含税价，定金百分之三十，尾款见提单付清，交期四十五天，质保一年，易损件和配件清单另外发您。',
  terms: [
    'STONEWIN',
    'çok telli testere', 'elmas tel testere', 'elmas boncuk', 'katrak',
    'kenar parlatma makinesi', 'granit', 'kuvarsit', 'mermer', 'blok', 'levha',
    '多线锯', '绳锯', '串珠绳', '排锯', '磨边机', '花岗岩', '石英岩', '大理石', '荒料', '大板',
    '金刚石串珠', '金刚石绳锯', '串珠', '线速度', '下刀速度', '进给速度', '切割速度', '切割效率',
    '主电机', '导轮', '张紧', '锯条', '磨头', '抛光机', '桥切机', '矿山', '采石场', '石材厂',
    '毛板', '规格板', '工程板', '人造石', '岗石', '砂岩', '平方米', '立方米', '毫米',
    '切割报告', '寿命', '保证值', '出材率', '断绳', '报价', '单价', '总价', '含税价',
    '定金', '尾款', '提单', '交期', '装柜', '海运', '质保', '售后', '配件', '易损件',
    '美元', '欧元', '里拉', '人民币', '展会', '维罗纳',
    'multi-wire machine', 'diamond wire saw', 'gang saw', 'edge polisher',
    'granite', 'quartzite', 'marble',
  ],
  translation_terms: [
    { source: 'çok telli testere', target: '多线锯' },
    { source: 'elmas tel testere', target: '金刚石绳锯' },
    { source: 'elmas tel', target: '金刚石绳' },
    { source: 'katrak', target: '排锯' },
    { source: 'granit', target: '花岗岩' },
    { source: 'kuvarsit', target: '石英岩' },
    { source: 'mermer', target: '大理石' },
    { source: 'blok', target: '荒料' },
    { source: '多线锯', target: 'çok telli testere' },
    { source: '绳锯', target: 'elmas tel testere' },
    { source: '排锯', target: 'katrak' },
    { source: '花岗岩', target: 'granit' },
    { source: '石英岩', target: 'kuvarsit' },
    { source: '大理石', target: 'mermer' },
    { source: '荒料', target: 'blok' },
    { source: 'STONEWIN', target: 'STONEWIN' },
  ],
};

// 补丁 24（Soniox 循环幻听过滤）曾于 2026-11-21 写好，但 maintainer 于 2026-11-22
// 决定不部署（判断只是一次偶发 bug），代码已移除，不要再加回来。

class SonioxSession {
  constructor(clientWs, env) {
    this.client = clientWs;
    this.env = env;
    this.upstream = null;
    this.started = false;
    this.stopping = false;
    this.from = 'zh';
    this.to = 'en';
    // 当前句累积：定版文本（final 令牌追加）+ 最近一帧的未定版文本
    this.segOrigLang = null;   // 当前句原文语种
    this.segTransLang = null;  // 当前句译文语种
    this.segSpeaker = null;    // 当前句说话人（补丁 23：Soniox 分离标签）
    this.segOrig = '';         // 当前句已定版原文
    this.segTrans = '';        // 当前句已定版译文
    this.nfOrig = '';          // 当前句未定版原文（每帧整体替换）
    this.nfTrans = '';         // 当前句未定版译文（每帧整体替换）
    this.heldSeg = null;       // 已说完但译文未齐、被扣住等宽限的句子
    this.lastPartialKey = '';  // 上次发给页面的 partial 内容，避免重复发
    this.heldTimer = null;
    this.keepaliveTimer = null;
    this.stopTimer = null;
    // 补丁 25：Soniox 同流重连状态（一场会话一份，跨连接保持，编号不重启）
    this.connGen = 0;          // 上游连接代次：旧连接的事件一律忽略
    this.rcToken = null;       // 最新 reconnect_token（每次 reconnected 都换新）
    this.rcUrl = null;         // reconnect_url（整场不变）
    this.lastSeq = 0;          // 已收到的最大响应 seq
    this.sendCount = 0;        // 已编号发出的消息数（音频帧 / keepalive / 收尾空帧）
    this.sendBuffer = [];      // 已发出、未被 pong 确认的消息 {n, data}
    this.pendingQueue = [];    // 重连期间到达、还没编号发出的音频
    this.pingId = 0;
    this.pingSentAt = new Map(); // pingId -> {at, upto}，pong 按 upto 清缓冲
    this.pingTimer = null;
    this.rcState = 'live';     // live | reconnecting | dead
    this.rcDeadline = 0;       // 本轮重连截止（空闲窗口 20 秒内留余量）
    this.rcAttemptTimer = null;
    this.rcRetryTimer = null;
    this.streamEnded = false;  // 已收到 finished 或致命错误
  }

  sendToClient(obj) {
    try { this.client.send(JSON.stringify(obj)); } catch (e) { /* 浏览器已断开 */ }
  }
  sendError(message) {
    this.sendToClient({ type: 'error', message });
  }

  // 浏览器建连时调用（路由已把语对从查询参数读出，与其他会话同构）
  async start(from, to) {
    if (this.started) return;
    this.from = LANGS[from] ? from : 'zh';
    this.to = LANGS[to] ? to : 'en';
    const env = this.env;
    if (!env.SONIOX_API_KEY) {
      this.sendError('服务器还没配置 SONIOX_API_KEY。请到 Cloudflare 后台给这个 Worker 加上同名密钥（见部署说明），保存后刷新页面再试。');
      return;
    }
    let resp;
    try {
      // 与火山两条链路同一个规矩：Workers 的 fetch 只认 https:，wss: 直传
      // 会抛 'Fetch API cannot load'（patch 14 首测就栽在这里，patch 15 修）
      resp = await fetch(SONIOX_WS_URL.replace(/^wss:/, 'https:'), {
        headers: {
          Upgrade: 'websocket',
          Authorization: 'Bearer ' + env.SONIOX_API_KEY,
        },
      });
    } catch (e) {
      this.sendError('连不上 Soniox 服务（网络问题）：' + e.message);
      return;
    }
    if (resp.status !== 101 || !resp.webSocket) {
      let hint = '连接 Soniox 服务被拒绝（HTTP ' + resp.status + '）。';
      if (resp.status === 401 || resp.status === 403) {
        hint += '多半是 SONIOX_API_KEY 填错或已失效，请到 Cloudflare 后台核对后重新部署。';
      }
      this.sendError(hint);
      return;
    }
    this.upstream = resp.webSocket;
    this.upstream.accept();
    this.started = true;
    this.attachUpstream(this.upstream, ++this.connGen);

    // 第一帧：会话配置（双向翻译 + 行业术语 context）
    const config = {
      model: SONIOX_MODEL,
      audio_format: 'pcm_s16le',
      sample_rate: 16000,
      num_channels: 1,
      language_hints: [this.from, this.to],
      enable_language_identification: true,
      enable_speaker_diarization: true, // 补丁 23：多人说话人分离（官方含在基础价内，不另收费）
      enable_endpoint_detection: true,
      max_endpoint_delay_ms: 1000, // 补丁 27（2026-11-25）：1200->1000。maintainer 嫌整句落屏后延迟偏高；土耳其语动词在句尾，0.8 易在动词出现前切句伤译文，1.0 是延迟与连贯的平衡点
      enable_reconnect: true, // 补丁 25：同流重连（断线续接同一条流，见类后方法）
      context: SONIOX_CONTEXT,
      translation: { type: 'two_way', language_a: this.from, language_b: this.to },
      client_reference_id: 'tongchuan',
    };
    try { this.upstream.send(JSON.stringify(config)); } catch (e) { /* 忽略 */ }

    // 保活：空闲连接会被服务端按 idle 关掉；麦克风开启前这段也得撑住。
    // 补丁 25 起 keepalive 也算「已编号消息」，走 sendCounted 进缓冲，
    // 重连时按 last_request 决定要不要补发。
    this.keepaliveTimer = setInterval(() => {
      if (this.rcState === 'live' && !this.stopping) {
        this.sendCounted(JSON.stringify({ type: 'keepalive' }));
      }
    }, 15000);

    this.sendToClient({ type: 'ready' });
  }

  // 浏览器音频帧 -> 上游（二进制直转；Blob/DataView 先经 toBytes 归一，
  // 与其他会话同一个转换陷阱，见 patch 5 的定案）
  async onAudio(data) {
    if (!this.started || this.stopping || !this.upstream) return;
    let buf;
    try { buf = await toBytes(data); } catch (e) { return; }
    if (!buf || buf.byteLength === 0) return;
    this.sendCounted(buf);
  }

  // ---- 补丁 25：Soniox 同流重连（stream reconnect）----
  // 背景：2026-11-21 会议中 Worker<->Soniox 连接断过一次，旧行为是整场结束；
  // App 侧 v12 的自动重连只能开一条新流（断口音频丢、上下文与说话人重来）。
  // Soniox 2026-11 上线同流重连后，断线可以续接同一条流：服务端补发错过的
  // 转写、客户端补发服务端没收到的音频，字幕不断行、账单还是一条。
  // 协议（docs.soniox.com/stt/rt/stream-reconnect 逐条核对）：
  //   配置加 enable_reconnect:true；服务端先发 {type:'reconnect',
  //   reconnect_token, reconnect_url}；此后每条响应带 seq；客户端把发出的
  //   每条消息编号（音频/keepalive/收尾空帧都算，ping 不算）并缓冲，
  //   ping 的 pong 表示「该 ping 之前的消息服务端全收到了」，据此清缓冲；
  //   每 5 秒 ping 一次（默认空闲超时 20 秒的四分之一），pong 超时 / socket
  //   出错 / 无 finished 的关闭都判为断线；断线后 20 秒窗口内连 reconnect_url，
  //   第一帧发 {type:'reconnect', reconnect_token, last_seq}，服务端回
  //   {type:'reconnected', reconnect_token(新), last_request}，随后补发错过
  //   的响应、客户端补发编号 > last_request 的消息；旧连接不要用 1000 关
  //   （会结束整条流），被替换的旧连接会收到 connection_replaced 并被关，
  //   靠 connGen 代次一律忽略。计费按整条流时长算，含等重连的时间。

  // 给上游连接挂监听（首连与每次重连共用）。gen 是连接代次：被替换的旧
  // 连接之后的一切事件（包括它的 connection_replaced 错误帧）都忽略。
  attachUpstream(ws, gen) {
    ws.addEventListener('message', (ev) => {
      if (gen !== this.connGen) return;
      this.onUpstreamMessage(ev.data).catch((e) => this.sendError('处理识别结果出错：' + e.message));
    });
    ws.addEventListener('close', () => {
      if (gen !== this.connGen) return;
      if (this.streamEnded) return;
      if (this.rcState === 'reconnecting') { this.scheduleRcRetry(); return; }
      if (this.stopping) { this.closeClient(); return; } // 停录收尾中上游先关：与旧行为一致
      this.beginReconnect();
    });
    ws.addEventListener('error', () => {
      // 不单独处理：断线统一由 close 事件与 ping 超时检测触发重连
    });
  }

  // 编号发送一条「计数消息」。重连期间不直接发、先进待发队列（编号在真正
  // 发出时才分配，保证与服务端「已收到计数」始终对齐：TCP 顺序投递下，
  // 服务端收到的永远是已发消息的一个前缀，补发缺口不会错位）。
  sendCounted(data) {
    if (this.rcState === 'reconnecting') {
      this.pendingQueue.push(data);
      if (this.pendingQueue.length > 600) this.pendingQueue.shift(); // 兜底：超长断线丢最旧音频（未编号，丢了不乱序）
      return;
    }
    if (this.rcState !== 'live' || !this.upstream) return;
    const n = ++this.sendCount;
    this.sendBuffer.push({ n, data });
    try { this.upstream.send(data); } catch (e) { /* 发失败等同断线，交给 ping/close 检测 */ }
  }

  // 收到 reconnect 消息后启动：每 5 秒 ping 一次，最早一个未回的 ping
  // 超过 6 秒没 pong 就判断线（检测落在空闲窗口前半段，重连还有余量）。
  startPingLoop() {
    if (this.pingTimer) return;
    this.pingTimer = setInterval(() => {
      if (this.rcState !== 'live' || !this.upstream || this.streamEnded || this.stopping) return;
      const now = Date.now();
      for (const info of this.pingSentAt.values()) {
        if (now - info.at > 6000) { this.beginReconnect(); return; }
      }
      const id = ++this.pingId;
      this.pingSentAt.set(id, { at: now, upto: this.sendCount });
      try { this.upstream.send(JSON.stringify({ type: 'ping', id })); }
      catch (e) { this.beginReconnect(); }
    }, 5000);
  }

  // pong 到达：该 ping 之前发出的消息服务端全收到了，清掉缓冲里对应部分
  notePong(id) {
    let upto = 0;
    for (const [pid, info] of this.pingSentAt) {
      if (pid <= id) {
        if (info.upto > upto) upto = info.upto;
        this.pingSentAt.delete(pid);
      }
    }
    if (upto > 0) this.sendBuffer = this.sendBuffer.filter((m) => m.n > upto);
  }

  // 判定断线、进入重连。没有令牌（服务端没给 reconnect 消息）就回落旧行为。
  beginReconnect() {
    if (this.rcState !== 'live' || this.streamEnded || this.stopping) return;
    if (!this.rcToken || !this.rcUrl) { this.handleUpstreamDead(); return; }
    this.rcState = 'reconnecting';
    this.rcDeadline = Date.now() + 18000;
    this.pingSentAt.clear();
    this.sendToClient({ type: 'stage', text: '网络中断，正在自动重连…' });
    this.attemptReconnect();
  }

  scheduleRcRetry() {
    if (this.rcState !== 'reconnecting' || this.rcRetryTimer) return;
    this.rcRetryTimer = setTimeout(() => {
      this.rcRetryTimer = null;
      this.attemptReconnect();
    }, 800);
  }

  // 一次重连尝试：连 reconnect_url（与首连同一套 https 升级 + Bearer 头），
  // 第一帧只发 reconnect 消息；5 秒没等到 reconnected 就放弃这次、用同一
  // 令牌重试（旧令牌在新令牌成功续接前一直有效）。
  async attemptReconnect() {
    if (this.rcState !== 'reconnecting') return;
    if (Date.now() > this.rcDeadline) { this.handleUpstreamDead(); return; }
    const gen = ++this.connGen; // 先作废旧连接的事件，再开新连接
    let resp;
    try {
      resp = await fetch(this.rcUrl.replace(/^wss:/, 'https:'), {
        headers: {
          Upgrade: 'websocket',
          Authorization: 'Bearer ' + this.env.SONIOX_API_KEY,
        },
      });
    } catch (e) { this.scheduleRcRetry(); return; }
    if (this.rcState !== 'reconnecting' || gen !== this.connGen) {
      try { if (resp.webSocket) resp.webSocket.close(4000); } catch (e) { /* 忽略 */ }
      return;
    }
    if (resp.status !== 101 || !resp.webSocket) { this.scheduleRcRetry(); return; }
    const ws = resp.webSocket;
    ws.accept();
    this.upstream = ws;
    this.attachUpstream(ws, gen);
    try {
      ws.send(JSON.stringify({ type: 'reconnect', reconnect_token: this.rcToken, last_seq: this.lastSeq }));
    } catch (e) { this.scheduleRcRetry(); return; }
    if (this.rcAttemptTimer) clearTimeout(this.rcAttemptTimer);
    this.rcAttemptTimer = setTimeout(() => {
      if (this.rcState === 'reconnecting' && gen === this.connGen) {
        try { ws.close(4000); } catch (e) { /* 不能用 1000 关，会结束整条流 */ }
        this.scheduleRcRetry();
      }
    }, 5000);
  }

  // 重连彻底失败（窗口内没续上）：回落补丁 25 之前的断线行为
  handleUpstreamDead() {
    this.rcState = 'dead';
    this.clearTimers();
    this.flushSegment();
    this.sendToClient({ type: 'closed', message: '识别连接已断开' });
    this.closeAll();
  }

  async onUpstreamMessage(data) {
    if (typeof data !== 'string') return; // Soniox 只发 JSON 文本帧
    let msg;
    try { msg = JSON.parse(data); } catch (e) { return; }

    // 补丁 25：响应序号（pong 没有 seq，不受影响）
    if (typeof msg.seq === 'number' && msg.seq > this.lastSeq) this.lastSeq = msg.seq;

    // 补丁 25：重连控制消息（不带 tokens，不是转写响应）
    if (msg.type === 'reconnect') {
      if (msg.reconnect_token) this.rcToken = msg.reconnect_token;
      if (msg.reconnect_url) this.rcUrl = msg.reconnect_url;
      this.startPingLoop();
      return;
    }
    if (msg.type === 'pong') {
      if (typeof msg.id === 'number') this.notePong(msg.id);
      return;
    }
    if (msg.type === 'reconnected') {
      if (this.rcAttemptTimer) { clearTimeout(this.rcAttemptTimer); this.rcAttemptTimer = null; }
      if (msg.reconnect_token) this.rcToken = msg.reconnect_token; // 每续一次换新令牌
      const lastReq = typeof msg.last_request === 'number' ? msg.last_request : 0;
      // 先补发服务端没收到的已编号消息（保持原顺序；未确认的继续留缓冲等 pong）
      const resend = this.sendBuffer.filter((m) => m.n > lastReq);
      this.sendBuffer = resend;
      for (const m of resend) {
        try { this.upstream.send(m.data); } catch (e) { /* 忽略 */ }
      }
      // 再把重连期间积压的音频按到达顺序编号发出
      const queued = this.pendingQueue;
      this.pendingQueue = [];
      this.rcState = 'live';
      for (const d of queued) this.sendCounted(d);
      this.sendToClient({ type: 'stage', text: '已重连，继续识别' });
      return;
    }

    if (msg.error_code) {
      // 补丁 25：被替换的旧连接的收尾错误，流在新连接上继续，直接忽略
      if (msg.error_type === 'connection_replaced') return;
      // 补丁 25：服务端拒绝续接，这条流到此为止，按断线收尾（不重开新流）
      if (msg.error_type === 'reconnect_failed') {
        this.streamEnded = true;
        this.handleUpstreamDead();
        return;
      }
      this.streamEnded = true;
      this.stopping = true;
      let hint;
      if (msg.error_code === 401) hint = 'Soniox 密钥无效（401）：请检查 Cloudflare 里 SONIOX_API_KEY 是否填错。';
      else if (msg.error_code === 402) hint = 'Soniox 余额不足（402）：请到 soniox.com 控制台充值后再试。';
      else if (msg.error_code === 429) hint = 'Soniox 并发或限流（429）：请稍等几秒重新开始。';
      else hint = 'Soniox 服务返回错误（' + msg.error_code + '）' + (msg.error_message ? '：' + msg.error_message : '');
      this.sendError(hint);
      this.closeAll();
      return;
    }

    if (Array.isArray(msg.tokens) && msg.tokens.length) {
      this.onTokens(msg.tokens);
    }

    if (msg.finished) {
      this.streamEnded = true; // 补丁 25：流已正常结束，之后的 close 不触发重连
      // 服务端收尾完成：落掉手上所有句子，再按停录/断开流程收尾
      this.flushSegment();
      if (this.stopping) {
        this.finishStop();
      } else {
        this.stopping = true;
        this.sendToClient({ type: 'closed', message: '识别连接已断开' });
        this.closeAll();
      }
    }
  }

  onTokens(tokens) {
    let nfOrig = '';
    let nfTrans = '';
    for (const t of tokens) {
      if (!t || typeof t.text !== 'string' || t.text === '') continue;
      if (t.text === '<end>' || t.text === '<fin>') {
        // 一句说完：本帧未定版先并入显示，再处理分句
        this.nfOrig = nfOrig; this.nfTrans = nfTrans;
        nfOrig = ''; nfTrans = '';
        this.onUtteranceEnd();
        continue;
      }
      const isTrans = t.translation_status === 'translation';
      const lang = t.language || null;
      if (!isTrans) {
        // 新一句原文开始前，被扣住的旧句先落屏（保序）
        if (this.heldSeg) this.flushHeld();
        // 原文语种变了且当前句已有内容 -> 旧句先落屏（交替说话的兜底分句）
        if (lang && this.segOrigLang && lang !== this.segOrigLang && (this.segOrig || this.segTrans)) {
          this.flushSegment();
        }
        if (lang && !this.segOrigLang) this.segOrigLang = lang;
        // 说话人变了且当前句已有内容 -> 旧句先落屏（补丁 23：换人分句，
        // 与语种变化同一套兜底；标签取本句第一个原文令牌的说话人）
        const spk = (t.speaker != null && t.speaker !== '') ? String(t.speaker) : null;
        if (spk && this.segSpeaker && spk !== this.segSpeaker && (this.segOrig || this.segTrans)) {
          this.flushSegment();
        }
        if (spk && !this.segSpeaker) this.segSpeaker = spk;
        if (t.is_final) this.segOrig += t.text; else nfOrig += t.text;
      } else {
        if (lang && !this.segTransLang) this.segTransLang = lang;
        if (t.is_final) {
          if (this.heldSeg && !this.segOrig && !this.segTrans) {
            // 迟到的上一句译文：补进被扣住的句子，宽限缩短到 200ms
            this.heldSeg.trans += t.text;
            if (lang && !this.heldSeg.tLang) this.heldSeg.tLang = lang;
            this.armHeldTimer(200);
          } else {
            this.segTrans += t.text;
          }
        } else {
          nfTrans += t.text;
        }
      }
    }
    this.nfOrig = nfOrig;
    this.nfTrans = nfTrans;
    this.pushPartial();
  }

  // <end> 分句：原文译文都齐（或只有译文）立刻落屏；只差译文时扣住等宽限
  onUtteranceEnd() {
    if (!this.segOrig && !this.segTrans) return;
    if (this.segTrans || !this.segOrig) { this.flushSegment(); return; }
    this.heldSeg = {
      orig: this.segOrig, trans: this.segTrans,
      oLang: this.segOrigLang, tLang: this.segTransLang,
      spk: this.segSpeaker,
    };
    this.segOrig = ''; this.segTrans = '';
    this.segOrigLang = null; this.segTransLang = null;
    this.segSpeaker = null;
    this.armHeldTimer(600);
  }

  armHeldTimer(ms) {
    if (this.heldTimer) clearTimeout(this.heldTimer);
    this.heldTimer = setTimeout(() => { this.heldTimer = null; this.flushHeld(); }, ms);
  }

  flushHeld() {
    if (this.heldTimer) { clearTimeout(this.heldTimer); this.heldTimer = null; }
    const h = this.heldSeg;
    this.heldSeg = null;
    if (!h) return;
    this.emitFinal(h.orig, h.trans, h.oLang, h.tLang, h.spk);
  }

  flushSegment() {
    this.flushHeld(); // 保序：先落被扣住的旧句
    const source = this.segOrig;
    const translation = this.segTrans;
    const oLang = this.segOrigLang;
    const tLang = this.segTransLang;
    const spk = this.segSpeaker;
    this.segOrig = ''; this.segTrans = '';
    this.segOrigLang = null; this.segTransLang = null;
    this.segSpeaker = null;
    this.nfOrig = ''; this.nfTrans = '';
    if (!source.trim() && !translation.trim()) { this.pushPartial(true); return; }
    this.emitFinal(source, translation, oLang, tLang, spk);
  }

  emitFinal(source, translation, oLang, tLang, spk) {
    this.sendToClient({
      type: 'final',
      source: (source || '').trim() || '(未识别到原文)',
      translation: (translation || '').trim(),
      complete: true,
      sLang: oLang || undefined,
      tLang: tLang || undefined,
      speaker: spk || undefined, // 补丁 23：说话人标签（旧客户端忽略此字段）
    });
    this.lastPartialKey = '';
    this.sendToClient({ type: 'partial', text: '', translation: '' });
  }

  // 补丁 28：草稿译文的「可放行」部分——全文减去尾部修订区。
  // 无空格语种（中日韩泰）按字扣 6 字；空格语种只放行完整单词
  // （最后一个还没成形的词不放），避免半个词上屏又被改掉。
  draftRelease(full) {
    const lang = this.segTransLang || this.to || '';
    if (/^(zh|ja|ko|th)/.test(lang)) {
      return full.length > 6 ? full.slice(0, full.length - 6) : '';
    }
    const cut = full.lastIndexOf(' ');
    if (cut > 0) return full.slice(0, cut);
    return full.length > 24 ? full.slice(0, full.length - 10) : '';
  }

  pushPartial(force) {
    const text = (this.segOrig + this.nfOrig).trim();
    // 补丁 28（取代补丁 26 的「实时行不带译文」）：候选全文与补丁 26 前
    // 同一口径（segTrans + nfTrans）。maintainer 的模型（2026-11-25 澄清）：
    // 当前句的译文可以随理解深入自行修正，句末定版落屏后历史冻结、
    // 永不再动。所以草稿不做「只增不改」：每帧取最新可放行文本替换
    // 实时行；稳定性靠 draftRelease 扣住尾部修订区——今早难受的是
    // 尾部逐字翻动，不是有中文提前出现、也不是修正本身。句末仍由
    // emitFinal 定版整句落屏，历史条目此后没有任何机制会再改它。
    const translation = this.draftRelease(this.segTrans + this.nfTrans);
    const key = text + '|' + translation + '|' + (this.segSpeaker || '');
    if (!force && key === this.lastPartialKey) return;
    this.lastPartialKey = key;
    this.sendToClient({ type: 'partial', text, translation, speaker: this.segSpeaker || undefined });
  }

  clearTimers() {
    if (this.keepaliveTimer) { clearInterval(this.keepaliveTimer); this.keepaliveTimer = null; }
    if (this.heldTimer) { clearTimeout(this.heldTimer); this.heldTimer = null; }
    if (this.stopTimer) { clearTimeout(this.stopTimer); this.stopTimer = null; }
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
    if (this.rcAttemptTimer) { clearTimeout(this.rcAttemptTimer); this.rcAttemptTimer = null; }
    if (this.rcRetryTimer) { clearTimeout(this.rcRetryTimer); this.rcRetryTimer = null; }
  }

  // 浏览器点“停止”时调用：发空文本帧收尾，等 finished 回来后收尾
  async stop() {
    if (!this.started || this.stopping) { this.closeAll(); return; }
    this.stopping = true;
    this.rcState = 'dead'; // 补丁 25：用户主动停录，不触发同流重连
    if (this.keepaliveTimer) { clearInterval(this.keepaliveTimer); this.keepaliveTimer = null; }
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
    try { this.upstream.send(''); } catch (e) { /* 忽略 */ }
    // 最多等 3 秒收最终结果，随后强制收尾
    this.stopTimer = setTimeout(() => this.finishStop(), 3000);
  }

  finishStop() {
    if (this.stopTimer) { clearTimeout(this.stopTimer); this.stopTimer = null; }
    this.flushSegment();
    this.sendToClient({ type: 'stopped' });
    this.closeAll();
  }

  closeAll() {
    this.rcState = 'dead'; // 补丁 25：会话收尾后不再重连
    this.clearTimers();
    this.heldSeg = null;
    try { if (this.upstream) this.upstream.close(); } catch (e) { /* 忽略 */ }
    this.closeClient();
  }
  closeClient() {
    try { this.client.close(); } catch (e) { /* 忽略 */ }
  }
}

// ============================================================================
// 补丁 32/34：Gemini Live 翻译引擎（双向 + 停顿断句）
// ----------------------------------------------------------------------------
// 补丁 32（2026-11-26）：接谷歌实时翻译（gemini-3.5-live-translate-preview，
// Live API），与 SonioxSession 同构（同样的 start/onAudio/stop/closeAll
// 接口、同样的页面消息形状），由 /live 路由挂载；Soniox 的 /ws 路径
// 与 SonioxSession 一字未动。
// 补丁 34（2026-11-27，maintainer 点名：搞成双向 + 加上断句）：
//   - 双向：谷歌的规矩是一个会话只能定一个目标语种、天生单向。解法是
//     同一份麦克风音频并联喂两路会话——一路目标 = 页面「译文语言」
//     （翻 from→to），一路目标 = 页面「原文语言」（翻 to→from）。关键
//     性质：输入已是某路的目标语种时，那一路只转写、不出译文
//     （echoTargetLanguage=false），所以两路各干各的方向、互不打架。
//     裁决规则：某路攒下的话若始终没有译文，说明说的就是它那侧的
//     语言、归另一路管，静默丢弃；有译文才落屏。
//   - 断句：谷歌按「轮次」交活，连续讲话一轮到底，turnComplete 往往
//     只在流结束时才来（maintainer 首测：整段演讲只在点停止时落成一句）。
//     这里在 Worker 侧补静音断句：某路原文+译文双双静默满
//     GEMINI_SEGMENT_MS（1000，与 Soniox 现行断句档位一致），就把该路
//     已攒的整段落定版冻结、另起一行；turnComplete 到达时同样落段。
//     草稿照常实时滚动（补丁 28 同口径的尾部扣修订区），不加延迟。
//     落段细则：原文+译文双双静默满阈值才落段（只看译文静默会
//     被它成阵输出的空档切碎，实测踩过）；A 说完 B 立刻接话时 A
//     的定版会迟到 B 的停顿才落——不断句碎，比迟落更糟，取舍在此。
//     已知偶发「幻影条」：模型偶尔把刚听到的话回译一遍、冒充反
//     方向的一条落屏（本地双路实测 2 次出现 1 次）。自动剔除试验
//     过：文本相似度判据分不清幻影与真条（两边都是同内容的同语种
//     译文）、且会误删谈判里真实的复述确认句，故未上线——宁可偶
//     发一条重复，不要误删真句。真发生时表现为同内容双向各一条。
//   - 译音（模型回的音频）直接丢弃：本工具字幕优先，朗读走页面
//     自带 TTS，不消费谷歌的合成音。转写流不带说话人字段，
//     partial/final 不发 speaker，页面徽章自然不显示。
//   - 密钥：GEMINI_API_KEY（与 maintainer 的 Gemini API 同一把 AI Studio
//     Key），只在 Worker 里以 x-goog-api-key 头连谷歌，页面拿不到。
//   - 用量：双向 = 两路会话并行计费（免费层无碍；付费约 2 倍分钟价）。
// ============================================================================
const GEMINI_LIVE_WS_URL = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
const GEMINI_LIVE_MODEL = 'models/gemini-4-live-translate';
// 页面语种代码 -> BCP-47（Live 翻译的 targetLanguageCode），键与 LANGS 同集
const GEMINI_LANG = { zh: 'zh', en: 'en', tr: 'tr', pt: 'pt', ja: 'ja', es: 'es', de: 'de', fr: 'fr', id: 'id', el: 'el', ru: 'ru', it: 'it', ar: 'ar', fa: 'fa', ko: 'ko', vi: 'vi', th: 'th', kk: 'kk' };
// 静音断句阈值：某路双路转写都停了这么久，就把已攒段落定版（毫秒）
const GEMINI_SEGMENT_MS = 1000;

// 补丁 38（2026-11-27，maintainer 截图报障）：Gemini 双路的定版配对校验。
// 两路并联各听全部声音：闲着的一路并不会闲着——它会把另一语种
// 也转写进来（甚至先译成自家源语种再转写），于是出现原文/译文
// 换位、原样回声、两三句并成一条的脏定版。谷歌不给语种标注，
// 只能在落屏前做机械校验：原文与译文必须各自符合其语种的文字
// 体系（与 Palabra 的文字闸同口径），且长句不许原文==译文。
const GEMINI_SCRIPT = {
  zh: /[\u4e00-\u9fff]/, ja: /[\u3040-\u30ff\u4e00-\u9fff]/,
  ko: /[\uac00-\ud7af]/, ru: /[\u0400-\u04ff]/, kk: /[\u0400-\u04ff]/,
  ar: /[\u0600-\u06ff]/, fa: /[\u0600-\u06ff]/,
  el: /[\u0370-\u03ff]/, th: /[\u0e00-\u0e7f]/,
};
function gemScriptOk(text, lang) {
  const re = GEMINI_SCRIPT[lang];
  let total = 0, hit = 0;
  const famHit = {};
  for (const ch of text) {
    if (!/\p{L}/u.test(ch)) continue;
    total++;
    if (re && re.test(ch)) hit++;
    for (const k in GEMINI_SCRIPT) {
      if (GEMINI_SCRIPT[k].test(ch)) { famHit[k] = (famHit[k] || 0) + 1; break; }
    }
  }
  if (!total) return true;
  if (re) return hit / total >= 0.6;
  // 拉丁系语种彼此分不开，但可以查「非拉丁串扰」：原文里若有
  // 三成以上的字母属于同一个非拉丁文字系，那多半是另一路的
  // 声音被这一路转写了进来（真英语/土语原文不会这样）
  for (const k in famHit) if (famHit[k] / total > 0.3) return false;
  return true;
}
// 越南语探测（补丁 39）：越南语几乎每个音节都带声调/特形字母
// （đ ơ ư ă â ê ô 及组合声调符），英语原文里这类字母占比极低。
// 谷歌把中文转写成越南语时，原文是拉丁字母、文字闸看不出来，
// 只能靠这个把「挂着英语路、原文却是越南语」的定版拦下。
function gemLooksVietnamese(text) {
  // 谷歌吐的是预合成字符（ó 是一个码点），先 NFD 分解成基字母+
  // 组合声调符再数：越南语几乎每个音节都带符，英语近乎为零
  const nfd = (text || '').normalize('NFD');
  let letters = 0, viet = 0;
  for (const ch of nfd) {
    if (/[\u0300-\u036f]/.test(ch)) { viet++; continue; }
    if (/\p{L}/u.test(ch)) { letters++; if (ch === 'đ' || ch === 'Đ') viet++; }
  }
  return letters > 0 && viet / letters > 0.2;
}
function gemNorm(text) {
  return (text || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

function bytesToB64(bytes) {
  let s = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(s);
}



class GeminiLiveSession {
  constructor(clientWs, env) {
    this.client = clientWs;
    this.env = env;
    this.started = false;
    this.ready = false;
    this.stopping = false;
    this.from = 'zh';
    this.to = 'en';
    this.channels = [];      // 补丁 41 起只放一路 from→to（见类头）：{sLang,tLang,upstream,open,ready,dead,curSrc,curDst,lastActivityAt}
    this.activeCh = null;    // 当前占用实时行的一路（最近在出译文的一路）
    this.lastPartialKey = ''; // 上次发给页面的 partial 内容，避免重复发
    this.lastFinalKey = '';   // 补丁 39：上一条定版的指纹（去重用）
    this.lastFinalAt = 0;
    this.readyTimer = null;
    this.stopTimer = null;
    this.segTimer = null;
    // 补丁 33 诊断计数（两路合计）：上游到底有没有消息回来、回来多少字节
    this.upCount = 0;
    this.upBytes = 0;
    this.diagSent = false;
    this.goAwayNoted = false;

  }

  sendToClient(obj) {
    try { this.client.send(JSON.stringify(obj)); } catch (e) { /* 浏览器已断开 */ }
  }
  sendError(message) {
    this.sendToClient({ type: 'error', message });
  }

  makeChannel(sLang, tLang) {
    return {
      sLang, tLang,
      upstream: null, open: false, ready: false, dead: false,
      curSrc: '', curDst: '', lastActivityAt: 0,
    };
  }

  // 浏览器建连时调用（路由已把语对从查询参数读出，与 SonioxSession 同构）
  async start(from, to) {
    if (this.started) return;
    this.from = LANGS[from] ? from : 'zh';
    this.to = LANGS[to] ? to : 'en';
    const env = this.env;
    if (!env.GEMINI_API_KEY) {
      this.sendError('服务端还没配置 GEMINI_API_KEY 密钥，无法使用 Gemini Live 测试引擎。Soniox 不受影响，切换引擎即可继续用。');
      return;
    }
    this.started = true;
    // 补丁 41（maintainer 拍板）：去掉双路并联，只留单路 from→to。
    // 双路时代的方向归属/串话问题随之消失；channels 仍是数组只是
    // 只有一个元素，既有循环/查找代码原样工作（找「另一路」恒为空）。
    this.channels = [this.makeChannel(this.from, this.to)];
    for (const ch of this.channels) {
      const ok = await this.connectChannel(ch);
      if (!ok) return; // connectChannel 已发过错误消息并收尾
      if (this.stopping) return;
    }
    console.log('[gemini-live] channel connected:', this.from, '->', this.to);
    this.sendToClient({ type: 'stage', text: '已连上谷歌，等待就绪…' });
    // 单路回 setupComplete 即就绪；20 秒没回就报错（带上游计数便于定性）
    this.readyTimer = setTimeout(() => {
      if (!this.ready) {
        console.log('[gemini-live] ready timeout, upstream msgs:', this.upCount, 'bytes:', this.upBytes);
        this.sendError('谷歌 Live 服务迟迟没有就绪（上游消息 ' + this.upCount + ' 条 / ' + this.upBytes + ' 字节），请重试。');
        this.closeAll();
      }
    }, 20000);
    // 静音断句巡查：每 200ms 看一眼各路是否已静默满阈值
    this.segTimer = setInterval(() => this.segmentTick(), 200);
  }

  // 连一路谷歌会话：fetch 升级 -> 收 setupComplete 前只发配置帧。
  // 成功（101 且配置已发）返回 true；失败已自行报错+收尾，返回 false。
  async connectChannel(ch) {
    let resp;
    try {
      // 同 Soniox 的规矩：Workers 的 fetch 只认 https:，wss: 直传会抛错
      resp = await fetch(GEMINI_LIVE_WS_URL.replace(/^wss:/, 'https:'), {
        headers: {
          Upgrade: 'websocket',
          'x-goog-api-key': this.env.GEMINI_API_KEY,
        },
      });
    } catch (e) {
      this.sendError('连不上谷歌 Live 服务（网络问题）：' + e.message);
      this.closeAll();
      return false;
    }
    if (resp.status !== 101 || !resp.webSocket) {
      let hint = '连接谷歌 Live 服务被拒绝（HTTP ' + resp.status + '）。';
      if (resp.status === 400 || resp.status === 401 || resp.status === 403) {
        hint += '多半是 GEMINI_API_KEY 不对，或这个 Key 还没开通该模型，请到 AI Studio 核对。';
      }
      this.sendError(hint);
      this.closeAll();
      return false;
    }
    ch.upstream = resp.webSocket;
    ch.upstream.accept();
    ch.open = true;
    ch.upstream.addEventListener('message', (ev) => { this.onChannelMessage(ch, ev).catch(() => { /* 单条消息处理失败不打断会话 */ }); });
    ch.upstream.addEventListener('close', (ev) => this.onChannelClose(ch, ev));
    ch.upstream.addEventListener('error', () => { /* close 事件会跟上 */ });
    const setup = {
      setup: {
        model: GEMINI_LIVE_MODEL,
        generationConfig: {
          responseModalities: ['AUDIO'],
          translationConfig: {
            targetLanguageCode: GEMINI_LANG[ch.tLang] || ch.tLang,
            echoTargetLanguage: false,
          },
        },
        inputAudioTranscription: {},
        outputAudioTranscription: {},
      },
    };
    try { ch.upstream.send(JSON.stringify(setup)); } catch (e) { /* 忽略 */ }
    console.log('[gemini-live] setup sent, target:', GEMINI_LANG[ch.tLang] || ch.tLang);
    return true;
  }

  async onChannelMessage(ch, ev) {
    // 补丁 33：先计数；非字符串帧（二进制）解码后再解析，不再静默丢弃
    this.upCount++;
    let data = ev.data;
    if (typeof data !== 'string') {
      try {
        const bytes = await toBytes(data);
        this.upBytes += bytes.length;
        data = new TextDecoder().decode(bytes);
      } catch (e) { data = ''; }
    } else {
      this.upBytes += data.length;
    }
    if (this.upCount === 1) console.log('[gemini-live] first upstream msg:', String(data).slice(0, 200));
    let msg = null;
    try { msg = JSON.parse(data); } catch (e) {
      if (!this.diagSent) {
        this.diagSent = true;
        this.sendToClient({ type: 'stage', text: '收到谷歌消息但格式异常，已忽略' });
      }
      return;
    }
    if (!msg) return;
    if (msg.setupComplete) {
      ch.ready = true;
      if (!this.ready && this.channels.every((c) => c.ready)) {
        this.ready = true;
        if (this.readyTimer) { clearTimeout(this.readyTimer); this.readyTimer = null; }
        this.sendToClient({ type: 'ready' });
      }
      return;
    }
    if (msg.goAway) {
      // 谷歌会话有总时长上限，到期前会发 goAway 预警：提示一次即可，
      // 随后的 close 走既有「已断开」收尾，用户重开
      if (!this.goAwayNoted) {
        this.goAwayNoted = true;
        this.sendToClient({ type: 'stage', text: '谷歌会话即将到期，断开后重新开始即可' });
      }
      return;
    }
    if (msg.error) {
      this.sendError('谷歌 Live 服务报错：' + (msg.error.message || '未知错误'));
      this.closeAll();
      return;
    }
    const sc = msg.serverContent;
    if (!sc) return;
    const it = sc.inputTranscription;
    if (it && typeof it.text === 'string' && it.text.trim()) {
      ch.curSrc += it.text;
      ch.lastActivityAt = Date.now();
      if (this.activeCh === ch) this.pushPartial();
    }
    const ot = sc.outputTranscription;
    if (ot && typeof ot.text === 'string' && ot.text.trim()) {
      ch.curDst += ot.text;
      ch.lastActivityAt = Date.now();
      // 出译文的一路占用实时行；另一方向若有攒好的译文且已歇了一会，
      // 先落屏保序（语种切换时常见：前一位刚说完、下一位已开口）
      if (this.activeCh !== ch) {
        const other = this.channels.find((c) => c !== ch);
        if (other && other.curDst.trim() && Date.now() - other.lastActivityAt >= 300) {
          this.resolveChannel(other);
        }
        this.activeCh = ch;
      }
      this.pushPartial();
    }
    if (sc.turnComplete) this.resolveChannel(ch);
  }

  onChannelClose(ch, ev) {
    ch.open = false;
    ch.dead = true;
    console.log('[gemini-live] channel close', ch.sLang, '->', ch.tLang, ev && ev.code, ev && ev.reason, 'msgs:', this.upCount);
    if (this.stopping) return;
    const tail = ev && ev.code ? '（关闭码 ' + ev.code + (ev.reason ? '：' + ev.reason : '') + '）' : '';
    if (!this.ready) {
      this.sendError('谷歌在就绪前断开了连接' + tail + '，请重试。');
    } else {
      // 任一路中途断开：把两路攒着的段落都落屏，再按断线收尾
      for (const c of this.channels) this.resolveChannel(c);
      for (const c of this.channels) this.resolveChannel(c, true);
      this.sendToClient({ type: 'closed', message: '识别连接已断开' + tail });
    }
    this.closeAll();
  }

  // 静音断句巡查：某路已攒有内容、且原文译文双双静默满阈值 -> 落段。
  // 用「双双静默」不用单看译文：谷歌的译文是成阵输出的，阵与阵之间
  // 能隔出 1 秒以上的空档，只看译文静默会把一句话切成好几截（实测
  // 踩过）；原文转写是连续的，它也静默才说明这一段真的说完了。
  // 代价：A 说完 B 立刻接话时，A 的定版要等 B 也停顿才落——不断句
  // 碎，比迟落更糟，取舍在此。
  segmentTick() {
    if (!this.ready || this.stopping) return;
    const now = Date.now();
    for (const ch of this.channels) {
      if ((ch.curSrc || ch.curDst) && ch.lastActivityAt && now - ch.lastActivityAt >= GEMINI_SEGMENT_MS) {
        this.resolveChannel(ch);
      }
    }
  }

  // 一路的当前段落收尾：有译文 -> 定版落屏（历史自此冻结）；
  // 没译文 -> 说的是该路的目标语种本身（归另一路管），静默丢弃。
  // 只有译文没有原文（译文晚到、原文段已先落屏）时先攒着并进下一
  // 段，避免落出「（未识别到原文）」的孤儿条；force=true（停止/
  // 断线收尾）时不再攒，带占位原文落屏兜底。
  resolveChannel(ch, force) {
    const source = ch.curSrc;
    const translation = ch.curDst;
    if (!source.trim() && translation.trim() && !force) {
      ch.curSrc = '';
      return;
    }
    ch.curSrc = ''; ch.curDst = '';
    const wasActive = this.activeCh === ch;
    if (wasActive) this.activeCh = null;
    if (!translation.trim()) {
      if (wasActive) {
        this.lastPartialKey = '';
        this.sendToClient({ type: 'partial', text: '', translation: '' });
      }
      return;
    }
    const srcT = source.trim();
    const tgtT = translation.trim();
    // 补丁 38 落屏校验（任一不过即丢弃整条，不落屏）：
    // ① 长句原文与译文全等 = 目标语种回声，不是翻译；
    // ② 原文文字体系须符合该路源语种；③ 译文须符合目标语种。
    let dropReason = '';
    const pairKey = gemNorm(srcT) + '|' + gemNorm(tgtT);
    if (srcT && gemNorm(srcT) === gemNorm(tgtT) && srcT.length >= 8) dropReason = 'identity-echo';
    else if (srcT && pairKey === this.lastFinalKey && Date.now() - this.lastFinalAt < 30000) dropReason = 'duplicate-resend';
    else if (srcT && ch.sLang === 'en' && gemLooksVietnamese(srcT)) dropReason = 'source-vietnamese';
    else if (srcT && !gemScriptOk(srcT, ch.sLang)) dropReason = 'source-script';
    else if (!gemScriptOk(tgtT, ch.tLang)) dropReason = 'target-script';
    if (dropReason) {
      console.log('[gemini-live] final dropped (' + dropReason + ')', ch.sLang, '->', ch.tLang, ':', srcT.slice(0, 40), '||', tgtT.slice(0, 40));
    } else {
      this.sendToClient({
        type: 'final',
        source: srcT || '(未识别到原文)',
        translation: tgtT,
        complete: true,
        sLang: ch.sLang,
        tLang: ch.tLang,
      });
      if (srcT) { this.lastFinalKey = pairKey; this.lastFinalAt = Date.now(); }
    }
    // 残留清理（只在成功落屏后触发——丢弃时触发会误清另一路
    // 刚攒起的真句开头，实测过）：另一路若攒着文字体系对不上
    // 它源语种的残段（多半是刚才这句的串扰转写），就地清掉，
    // 防它越攒越长最后倒出一条跨句的大杂烩定版；对得上的不动
    // （可能是真下一句）。
    const other = dropReason ? null : this.channels.find((c) => c !== ch);
    let clearRow = wasActive;
    if (other && other.curSrc && !gemScriptOk(other.curSrc, other.sLang)) {
      console.log('[gemini-live] purged cross-talk residue on', other.sLang, '->', other.tLang, ':', other.curSrc.slice(0, 40));
      other.curSrc = ''; other.curDst = '';
      if (this.activeCh === other) { this.activeCh = null; clearRow = true; }
    }
    // 补丁 40：只清本路（或被残留清理殃及的那路）的草稿行；
    // 另一路正在显示的草稿不动，免得对方话说一半草稿被闪掉
    if (clearRow) {
      this.lastPartialKey = '';
      this.sendToClient({ type: 'partial', text: '', translation: '' });
    }
  }

  // 与补丁 28 同口径的草稿放行：扣住尾部修订区，段内可改、落屏后冻结
  draftRelease(full, lang) {
    if (/^(zh|ja|ko|th)/.test(lang || '')) {
      return full.length > 6 ? full.slice(0, full.length - 6) : '';
    }
    const cut = full.lastIndexOf(' ');
    if (cut > 0) return full.slice(0, cut);
    return full.length > 24 ? full.slice(0, full.length - 10) : '';
  }

  pushPartial(force) {
    const ch = this.activeCh;
    const text = ch ? ch.curSrc.trim() : '';
    const translation = ch ? this.draftRelease(ch.curDst, ch.tLang) : '';
    const key = (ch ? ch.sLang : '') + '|' + text + '|' + translation;
    if (!force && key === this.lastPartialKey) return;
    this.lastPartialKey = key;
    this.sendToClient({ type: 'partial', text, translation });
  }

  async onAudio(data) {
    if (!this.ready || this.stopping) return;
    const bytes = await toBytes(data);
    if (this.stopping) return; // 补丁 40：转换期间用户点了停止，迟到帧不再发给已收尾的会话
    if (!bytes.length) return;
    const frame = JSON.stringify({
      realtimeInput: {
        audio: { data: bytesToB64(bytes), mimeType: 'audio/pcm;rate=16000' },
      },
    });
    for (const ch of this.channels) {
      if (!ch.open || !ch.upstream) continue;
      try { ch.upstream.send(frame); } catch (e) { /* 该路已断，close 会处理 */ }
    }
  }

  // 浏览器点“停止”时调用：两路都发流结束标记，等最后段落落屏后收尾（最多 3 秒）
  async stop() {
    if (!this.started || this.stopping) { this.closeAll(); return; }
    this.stopping = true;
    for (const ch of this.channels) {
      if (!ch.open || !ch.upstream) continue;
      try { ch.upstream.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } })); } catch (e) { /* 忽略 */ }
    }
    this.stopTimer = setTimeout(() => this.finishStop(), 3000);
  }

  finishStop() {
    if (this.stopTimer) { clearTimeout(this.stopTimer); this.stopTimer = null; }
    for (const ch of this.channels) this.resolveChannel(ch);
    for (const ch of this.channels) this.resolveChannel(ch, true);
    this.sendToClient({ type: 'stopped' });
    this.closeAll();
  }

  closeAll() {
    if (this.readyTimer) { clearTimeout(this.readyTimer); this.readyTimer = null; }
    if (this.stopTimer) { clearTimeout(this.stopTimer); this.stopTimer = null; }
    if (this.segTimer) { clearInterval(this.segTimer); this.segTimer = null; }
    for (const ch of this.channels) {
      try { if (ch.upstream) ch.upstream.close(); } catch (e) { /* 忽略 */ }
      ch.open = false;
    }
    this.closeClient();
  }
  closeClient() {
    try { this.client.close(); } catch (e) { /* 忽略 */ }
  }
}

// ============================================================================
// 补丁 42（2026-12-02，maintainer 拍板）：引擎阵容改版——Palabra 退役，新增
// 百灵 Ming 测试引擎（/ming）。maintainer 的定版阵容：Soniox 主力保留、
// Gemini 换 4 代（补丁 41 同批的模型名更换）、百灵 Ming 加入，
// 其余不要。Palabra 的代码（PalabraChannel/PalabraSession/三道闸）
// 整段删除；需要回滚看 backups/worker.js.2026-12-02-pre-patch42。
// ----------------------------------------------------------------------------
// Ming 是蚂蚁百灵的音频大模型（Ming-3.0-audio-flash），调用方式按
// 开源客户端 Cicada 的实证形状（2026-12-02 本地实测通过）：
//   POST https://api.ant-ling.com/v1/chat/completions
//   model = Ming-3.0-audio-flash；user 内容 = [audio_url（WAV 的
//   base64 data URI）, text 指令]；system 设定为「只口译不回答」；
//   回复固定两行 ORIGINAL: / TRANSLATION:，本地解析后落屏。
// 它是整句式引擎、不是流式：Worker 侧对 PCM 做能量 VAD 切句——
// 检出语音后攒段，静音满 1 秒切一段（段长上限 15 秒），逐段排队
// 送 Ming，定版整句落屏。没有草稿行、没有说话人区分，这是模式
// 本身的边界，不是缺陷。单向 from→to（与 /live 同规矩）。
// 本地实测（2026-12-02）：44 秒土耳其语整段一次调用 8.5 秒返回、
// 转写近乎逐字，多线锯/80 线术语与全部数字都对；唯一错链是
// peşinat 一句听岔——故 tr→zh 的 system 提示里带上 maintainer 术语表
// 的核心六条（含 peşinat = 首付款）钉词。
// 密钥：ANT_LING_API_KEY（与 Muse 连接器同一把百灵令牌，maintainer 在
// Cloudflare 后台另行填一份到 Worker 机密；只在 Worker 里拼
// Authorization 头，页面拿不到）。费用：实测整段调用 usage
// cost 为 $0（百灵侧计费口径以其平台为准）。
// ============================================================================
const MING_API_URL = 'https://api.ant-ling.com/v1/chat/completions';
const MING_MODEL = 'Ming-3.0-audio-flash';

// 语种代码 → 英文名（Ming 提示词用；识别/翻译的实际语种覆盖以
// Ming 模型为准，土耳其语已实测通过，其余语种未逐一验证）
const MING_LANG_NAMES = {
  zh: 'Chinese', en: 'English', tr: 'Turkish', pt: 'Portuguese',
  ja: 'Japanese', es: 'Spanish', de: 'German', fr: 'French',
  id: 'Indonesian', el: 'Greek', ru: 'Russian', it: 'Italian',
  ar: 'Arabic', fa: 'Persian', ko: 'Korean', vi: 'Vietnamese',
  th: 'Thai', kk: 'Kazakh',
};

// VAD 切句参数（帧 = 200ms / 3200 采样 / 6400 字节，PCM s16le 16k 单声道）
const MING_SPEECH_RMS = 500;      // 帧 RMS 高于此值算有声
const MING_PREROLL_FRAMES = 3;    // 起声前保留 600ms 预滚，防吞字头
const MING_SILENCE_CUT_FRAMES = 5; // 有声后静音满 1 秒切段
const MING_MAX_SEG_FRAMES = 75;   // 段长上限 15 秒（硬切）
const MING_MIN_SPEECH_FRAMES = 3; // 段内有声不足 600ms 按噪声丢弃

// PCM 裸流 → WAV（44 字节头，s16le 16kHz 单声道）
function mingWavBytes(pcm) {
  const out = new Uint8Array(44 + pcm.length);
  const dv = new DataView(out.buffer);
  const wstr = (off, s) => { for (let i = 0; i < s.length; i++) out[off + i] = s.charCodeAt(i); };
  wstr(0, 'RIFF'); dv.setUint32(4, 36 + pcm.length, true); wstr(8, 'WAVE');
  wstr(12, 'fmt '); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true);
  dv.setUint16(22, 1, true); dv.setUint32(24, 16000, true);
  dv.setUint32(28, 32000, true); dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
  wstr(36, 'data'); dv.setUint32(40, pcm.length, true);
  out.set(pcm, 44);
  return out;
}

// Uint8Array → base64（分块拼字符串，防大段爆栈）
function mingB64(bytes) {
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

// 解析 Ming 的两行回复；任一行缺失时该行回空串，全缺回 null
function mingParseReply(text) {
  let source = '', translation = '';
  const lines = String(text || '').split('\n');
  for (const raw of lines) {
    const line = raw.trim();
    if (/^ORIGINAL:/i.test(line)) source = line.replace(/^ORIGINAL:/i, '').trim();
    else if (/^TRANSLATION:/i.test(line)) translation = line.replace(/^TRANSLATION:/i, '').trim();
  }
  if (!source && !translation) return null;
  return { source, translation };
}

class MingSession {
  constructor(clientWs, env) {
    this.client = clientWs;
    this.env = env;
    this.started = false;
    this.stopping = false;
    this.finished = false;
    this.keyDead = false;
    this.from = 'zh';
    this.to = 'en';
    this.byteQueue = new Uint8Array(0); // 未凑满一帧的残字节
    this.pending = [];   // 起声前的预滚帧（最近 3 帧）
    this.seg = null;     // 当前段 { frames:[], speech:0, silenceRun:0 }
    this.chain = Promise.resolve(); // 段处理队列（保序逐段送 Ming）
    this.stopTimer = null;
  }

  sendToClient(obj) {
    try { this.client.send(JSON.stringify(obj)); } catch (e) { /* 浏览器已断开 */ }
  }
  sendError(message) {
    this.sendToClient({ type: 'error', message });
  }

  async start(from, to) {
    if (this.started) return;
    this.from = LANGS[from] ? from : 'zh';
    this.to = LANGS[to] ? to : 'en';
    if (!this.env.ANT_LING_API_KEY) {
      this.sendError('服务端还没配置 ANT_LING_API_KEY 密钥，无法使用百灵测试引擎。Soniox 不受影响，切换引擎即可继续用。');
      return;
    }
    this.started = true;
    // Ming 是请求/响应式、没有上游长连接要等：立刻就绪，客户端可开麦
    this.sendToClient({ type: 'ready' });
  }

  async onAudio(data) {
    if (!this.started || this.stopping || this.finished) return;
    const bytes = await toBytes(data);
    if (this.stopping || this.finished) return; // 停录后迟到的帧不进段
    if (!bytes.length) return;
    const merged = new Uint8Array(this.byteQueue.length + bytes.length);
    merged.set(this.byteQueue, 0);
    merged.set(bytes, this.byteQueue.length);
    this.byteQueue = merged;
    const FRAME = 6400;
    while (this.byteQueue.length >= FRAME) {
      const frame = this.byteQueue.slice(0, FRAME);
      this.byteQueue = this.byteQueue.slice(FRAME);
      this.processFrame(frame);
    }
  }

  frameRms(frame) {
    const n = frame.length >> 1;
    if (!n) return 0;
    const dv = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const v = dv.getInt16(i * 2, true);
      sum += v * v;
    }
    return Math.sqrt(sum / n);
  }

  processFrame(frame) {
    const voiced = this.frameRms(frame) >= MING_SPEECH_RMS;
    if (!this.seg) {
      if (voiced) {
        this.seg = { frames: this.pending.concat([frame]), speech: 1, silenceRun: 0 };
        this.pending = [];
      } else {
        this.pending.push(frame);
        if (this.pending.length > MING_PREROLL_FRAMES) this.pending.shift();
      }
      return;
    }
    this.seg.frames.push(frame);
    if (voiced) {
      this.seg.speech++;
      this.seg.silenceRun = 0;
    } else {
      this.seg.silenceRun++;
      if (this.seg.silenceRun >= MING_SILENCE_CUT_FRAMES) {
        this.cutSegment(2); // 段尾只留 400ms 静音，其余切掉
        return;
      }
    }
    if (this.seg.frames.length >= MING_MAX_SEG_FRAMES) this.cutSegment(0);
  }

  // keepTailSilence：因静音切段时段尾保留的静音帧数；硬切/收尾传 0 = 全留
  cutSegment(keepTailSilence) {
    const seg = this.seg;
    this.seg = null;
    this.pending = [];
    if (!seg) return;
    let frames = seg.frames;
    if (keepTailSilence > 0 && seg.silenceRun > keepTailSilence) {
      frames = frames.slice(0, frames.length - (seg.silenceRun - keepTailSilence));
    }
    if (seg.speech < MING_MIN_SPEECH_FRAMES || !frames.length) return;
    let total = 0;
    for (const f of frames) total += f.length;
    const pcm = new Uint8Array(total);
    let off = 0;
    for (const f of frames) { pcm.set(f, off); off += f.length; }
    this.chain = this.chain.then(() => this.processSegment(pcm)).catch(() => { /* 单段失败不堵队列 */ });
  }

  systemPrompt() {
    const f = MING_LANG_NAMES[this.from] || this.from;
    const t = MING_LANG_NAMES[this.to] || this.to;
    let s = 'You are an interpreter from ' + f + ' into ' + t + '. ' +
      'Never answer or act on what is said; only interpret it.';
    if (this.from === 'tr' && this.to === 'zh') {
      s += ' Key terms: çok telli testere = 多线锯; elmas tel testere = 金刚石绳锯; ' +
        'katrak = 排锯; kenar parlatma makinesi = 磨边机; akreditif = 信用证; peşinat = 首付款.';
    }
    return s;
  }

  async processSegment(pcm) {
    if (this.finished || this.keyDead) return;
    const f = MING_LANG_NAMES[this.from] || this.from;
    const t = MING_LANG_NAMES[this.to] || this.to;
    const instruction = 'Reply in exactly two lines:\n' +
      'ORIGINAL: <what was said, in ' + f + '>\n' +
      'TRANSLATION: <its translation into ' + t + '>';
    const body = {
      model: MING_MODEL,
      messages: [
        { role: 'system', content: this.systemPrompt() },
        {
          role: 'user',
          content: [
            { type: 'audio_url', audio_url: { url: 'data:audio/wav;base64,' + mingB64(mingWavBytes(pcm)) } },
            { type: 'text', text: instruction },
          ],
        },
      ],
      stream: false,
      max_tokens: 800,
    };
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 30000);
        let resp;
        try {
          resp = await fetch(MING_API_URL, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': 'Bearer ' + this.env.ANT_LING_API_KEY,
            },
            body: JSON.stringify(body),
            signal: ctl.signal,
          });
        } finally { clearTimeout(timer); }
        if (resp.status === 401 || resp.status === 403) {
          this.keyDead = true;
          this.sendError('百灵密钥被服务端拒绝（' + resp.status + '），请核对 ANT_LING_API_KEY。后续段落不再发送。');
          return;
        }
        if (!resp.ok) throw new Error('Ming HTTP ' + resp.status);
        const root = await resp.json();
        const text = root && root.choices && root.choices[0] && root.choices[0].message
          ? root.choices[0].message.content : '';
        const parsed = mingParseReply(text);
        if (!parsed) { console.log('[ming] unparsed reply dropped:', String(text).slice(0, 80)); return; }
        if (this.finished) return;
        this.sendToClient({
          type: 'final',
          source: parsed.source,
          translation: parsed.translation,
          complete: true,
          sLang: this.from,
          tLang: this.to,
        });
        return;
      } catch (e) {
        lastErr = e;
        if (attempt === 0) await new Promise((r) => setTimeout(r, 1200));
      }
    }
    console.log('[ming] segment failed after retry:', lastErr && lastErr.message);
  }

  // 客户端点“停止”：把当前段收尾送出，等队列排空（最多 20 秒）再回 stopped
  async stop() {
    if (!this.started || this.stopping) { this.closeAll(); return; }
    this.stopping = true;
    if (this.seg) this.cutSegment(0);
    this.stopTimer = setTimeout(() => this.finishStop(), 20000);
    this.chain.then(() => this.finishStop());
  }

  finishStop() {
    if (this.stopTimer) { clearTimeout(this.stopTimer); this.stopTimer = null; }
    if (!this.finished) {
      this.finished = true;
      this.sendToClient({ type: 'stopped' });
    }
    this.closeAll();
  }

  closeAll() {
    if (this.stopTimer) { clearTimeout(this.stopTimer); this.stopTimer = null; }
    try { this.client.close(); } catch (e) { /* 忽略 */ }
  }
}
// ============================================================================
// 访问门禁（分享方案 A：限时分享链接）
// ----------------------------------------------------------------------------
// 只有 /ws 烧 token（上游同传/ASR/方舟全走它），所以门禁只卡 /ws：页面本身
// 照常打开，但没有有效令牌就建不了会话。令牌是无状态签名（HMAC-SHA256，
// 密钥 = 后台机密 ACCESS_SECRET，签名 hex 截前 32 个字符）：
//   主人令牌  o_<HMAC('owner')>
//   同事令牌  g_<到期秒>_<HMAC('guest:<到期秒>')>
// ACCESS_SECRET 没配置时门禁整体关闭，/ws 行为与从前逐字一致——先部署代码、
// 后在后台加机密也不会把自己锁在外面。更换 ACCESS_SECRET 的值即作废全部
// 已发出的链接（含主人链接），再用 /key 页输新值重新生成即可（杀手开关）。
// ============================================================================
async function hmacHex32(secret, data) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(data));
  return Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
}
async function ownerToken(secret) {
  return 'o_' + (await hmacHex32(secret, 'owner'));
}
async function guestToken(secret, expirySec) {
  return 'g_' + expirySec + '_' + (await hmacHex32(secret, 'guest:' + expirySec));
}
// 返回 { role:'owner' } / { role:'guest', expiresAt } / null（无效或已过期）
async function verifyAccessToken(secret, token, nowSec) {
  if (!token || typeof token !== 'string') return null;
  if (token.startsWith('o_')) {
    return token === (await ownerToken(secret)) ? { role: 'owner' } : null;
  }
  const m = /^g_(\d+)_([0-9a-f]{32})$/.exec(token);
  if (!m) return null;
  const exp = parseInt(m[1], 10);
  if (!Number.isFinite(exp) || exp <= nowSec) return null;
  return token === (await guestToken(secret, exp)) ? { role: 'guest', expiresAt: exp } : null;
}

// ---- /key 找回页：独立小页面（不进主应用），输 ACCESS_SECRET 原值换回链接 ----
// 机密只在本页表单里输、POST 到 /key/verify 比对，服务端不记录、不回显它。
const KEY_PAGE = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>同传助手 · 链接找回</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif; background: #0c1220; color: #eef2f8; padding: 22px 16px; }
  h1 { font-size: 20px; margin-bottom: 8px; }
  p.note { color: #9fb4d8; font-size: 14px; line-height: 1.6; margin-bottom: 16px; }
  input { width: 100%; font-size: 16px; padding: 12px 10px; border-radius: 10px; background: #1a2742; color: #eef2f8; border: 1px solid #33477a; margin-bottom: 12px; }
  .row { display: flex; gap: 8px; flex-wrap: wrap; }
  button { font-size: 15px; padding: 11px 14px; border-radius: 10px; border: 1px solid #33477a; background: #2f7bff; color: #fff; border: none; cursor: pointer; }
  button.ghost { background: #1a2742; color: #eef2f8; border: 1px solid #33477a; }
  #err { color: #ff8a8a; font-size: 14px; margin-top: 12px; min-height: 20px; }
  .linkBox { display: none; margin-top: 18px; padding: 12px; border: 1px solid #22304d; border-radius: 10px; background: #0e1626; }
  .linkBox .t { color: #9fb4d8; font-size: 13px; margin-bottom: 6px; }
  .linkBox .u { word-break: break-all; color: #ffd479; font-size: 13px; margin-bottom: 8px; }
</style>
</head>
<body>
<h1>同传助手 · 链接找回</h1>
<p class="note">输入你在 Cloudflare 后台为这个 Worker 设置的 ACCESS_SECRET（只在本机输入、发送到你自己的 Worker 比对，不会被记录）。验证通过后生成你的主人链接和一条 30 分钟同事链接。</p>
<input id="sec" type="password" placeholder="ACCESS_SECRET" autocomplete="off">
<div class="row">
  <button id="ownerBtn" type="button">生成我的主人链接</button>
  <button id="guestBtn" type="button" class="ghost">生成同事链接（30 分钟）</button>
</div>
<div id="err"></div>
<div class="linkBox" id="ownerBox">
  <div class="t">我的主人链接（长期有效，勿外传；换 ACCESS_SECRET 后作废）</div>
  <div class="u" id="ownerUrl"></div>
  <button type="button" class="ghost" id="ownerCopy">复制链接</button>
</div>
<div class="linkBox" id="guestBox">
  <div class="t">同事链接（30 分钟后自动失效，单次体验上限 5 分钟）</div>
  <div class="u" id="guestUrl"></div>
  <button type="button" class="ghost" id="guestCopy">复制链接</button>
</div>
<script>
(function () {
  var errEl = document.getElementById('err');
  function fallbackCopy(text) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch (e) {}
    document.body.removeChild(ta);
  }
  function copyText(text, btn) {
    function done() {
      var old = btn.textContent;
      btn.textContent = '已复制 ✓';
      setTimeout(function () { btn.textContent = old; }, 1200);
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(function () { fallbackCopy(text); done(); });
    } else { fallbackCopy(text); done(); }
  }
  function generate() {
    errEl.textContent = '';
    var secret = document.getElementById('sec').value;
    if (!secret) { errEl.textContent = '先输入 ACCESS_SECRET。'; return; }
    fetch('/key/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret: secret }),
    }).then(function (r) {
      return r.json().then(function (j) { return { ok: r.ok, j: j }; });
    }).then(function (res) {
      if (!res.ok) { errEl.textContent = '密钥不对，请核对后重试。'; return; }
      document.getElementById('ownerUrl').textContent = res.j.ownerUrl;
      document.getElementById('guestUrl').textContent = res.j.guestUrl;
      document.getElementById('ownerBox').style.display = 'block';
      document.getElementById('guestBox').style.display = 'block';
    }).catch(function () { errEl.textContent = '网络问题，请重试。'; });
  }
  document.getElementById('ownerBtn').addEventListener('click', generate);
  document.getElementById('guestBtn').addEventListener('click', generate);
  document.getElementById('ownerCopy').addEventListener('click', function () {
    copyText(document.getElementById('ownerUrl').textContent, this);
  });
  document.getElementById('guestCopy').addEventListener('click', function () {
    copyText(document.getElementById('guestUrl').textContent, this);
  });
})();
</script>
</body>
</html>
`;

// ---- 路由 ----
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/ws') {
      if (request.headers.get('Upgrade') !== 'websocket') {
        return new Response('需要 WebSocket 连接', { status: 426 });
      }
      // 语对从查询参数取（页面建连时带上，如 /ws?from=zh&to=en）：会话就在
      // 这个 fetch 处理里建好、立刻调 start() 开上游连接——这是 CF 上做
      // WebSocket 中转的标准结构。早期版本等页面再发一条 {type:'start'}
      // 控制消息、在 server 侧 socket 的 message 回调里才开上游连接，实测
      // 上游的真实回复永远到不了这一层（定案过程见工作区的 HISTORY 记录），
      // 所以语对改为随连接带过来，会话在建连这一刻就开始。
      const fromParam = url.searchParams.get('from') || 'zh';
      const toParam = url.searchParams.get('to') || 'en';
      let from = LANGS[fromParam] ? fromParam : 'zh';
      let to = LANGS[toParam] ? toParam : 'en';
      // 不在可选语对表里的组合（页面给不出、手工构造的）一律落回默认 zh→en，
      // 保证真正开会话的语对永远与页面下拉同源（pairRoute 规则）
      if (!pairRoute(from, to)) { from = 'zh'; to = 'en'; }
      const pair = new WebSocketPair();
      const client = pair[0];
      const server = pair[1];
      server.accept();
      // 访问门禁（方案 A）：ACCESS_SECRET 配了才启用。先验令牌再建会话：
      // 无效/过期 -> 发 auth-error 关 4001，绝不开上游（不烧一分钱 token）；
      // 有效 -> 第一条消息先报 role（页面据此显示访客徽章/主人分享按钮）。
      // 没配 ACCESS_SECRET 时 access 恒为 null，行为与从前完全一致。
      let access = null;
      if (env.ACCESS_SECRET) {
        access = await verifyAccessToken(env.ACCESS_SECRET, url.searchParams.get('k'), Math.floor(Date.now() / 1000));
        if (!access) {
          try { server.send(JSON.stringify({ type: 'auth-error', message: '需要有效的访问链接或密钥。' })); } catch (e) { /* 忽略 */ }
          try { server.close(4001); } catch (e) { /* 忽略 */ }
          return new Response(null, { status: 101, webSocket: client });
        }
        if (access.role === 'owner') {
          try { server.send(JSON.stringify({ type: 'role', role: 'owner' })); } catch (e) { /* 忽略 */ }
        } else {
          try { server.send(JSON.stringify({ type: 'role', role: 'guest', capMin: GUEST_CAP_MS / 60000, expiresAt: access.expiresAt })); } catch (e) { /* 忽略 */ }
        }
      }
      // 引擎只有一个：Soniox 双向流式（2026-11-24 清理，火山 AST 与
      // ASR+方舟兜底已删除）。没配 SONIOX_API_KEY 时直接回说明错误，
      // 不开会话、不烧 token。
      if (!env.SONIOX_API_KEY) {
        try { server.send(JSON.stringify({ type: 'error', message: '服务端还没配置 SONIOX_API_KEY 密钥，无法开始识别。' })); } catch (e) { /* 忽略 */ }
        try { server.close(4000); } catch (e) { /* 忽略 */ }
        return new Response(null, { status: 101, webSocket: client });
      }
      const session = new SonioxSession(server, env);
      // 告诉页面本会话的引擎（页面据此显示双向提示）
      try { server.send(JSON.stringify({ type: 'engine', engine: 'soniox' })); } catch (e) { /* 忽略 */ }
      session.start(from, to).catch((e) => session.sendError('启动失败：' + e.message));
      // 访客单次时长上限：到点先发 guest-ended，再显式收会话（断上游）、
      // 关客户端（4002）；不依赖 close 事件回调，自行 closeAll 兜底拆除
      let guestTimer = null;
      if (access && access.role === 'guest') {
        guestTimer = setTimeout(() => {
          try { server.send(JSON.stringify({ type: 'guest-ended', message: '体验时间已结束，感谢试用。' })); } catch (e) { /* 忽略 */ }
          try { server.close(4002); } catch (e) { /* 忽略 */ }
          session.closeAll();
        }, GUEST_CAP_MS);
      }
      server.addEventListener('message', (ev) => {
        if (typeof ev.data === 'string') {
          let msg = null;
          try { msg = JSON.parse(ev.data); } catch (e) { /* 忽略坏消息 */ }
          if (!msg) return;
          if (msg.type === 'stop') session.stop();
          // 旧页面发的 {type:'start'} 不需要了：语对已随连接带过来，忽略即可
        } else {
          // onAudio 是 async（Blob 投递要先 await 归一）：即发即忘，单包
          // 失败只丢这一包，异常吞掉、不打断会话
          session.onAudio(ev.data).catch(() => { /* 音频转发失败不打断会话 */ });
        }
      });
      server.addEventListener('close', () => {
        if (guestTimer) { clearTimeout(guestTimer); guestTimer = null; }
        session.closeAll();
      });
      server.addEventListener('error', () => session.closeAll());
      return new Response(null, { status: 101, webSocket: client });
    }
    // 补丁 32：Gemini Live 测试引擎入口。结构与 /ws 逐项同构（门禁、角色
    // 消息、访客上限、消息泵），只是会话类换成 GeminiLiveSession、引擎
    // 密钥换成 GEMINI_API_KEY。Soniox 的 /ws 分支一字未动。
    if (url.pathname === '/live') {
      if (request.headers.get('Upgrade') !== 'websocket') {
        return new Response('需要 WebSocket 连接', { status: 426 });
      }
      const fromParam = url.searchParams.get('from') || 'zh';
      const toParam = url.searchParams.get('to') || 'en';
      let from = LANGS[fromParam] ? fromParam : 'zh';
      let to = LANGS[toParam] ? toParam : 'en';
      if (!pairRoute(from, to)) { from = 'zh'; to = 'en'; }
      const pair = new WebSocketPair();
      const client = pair[0];
      const server = pair[1];
      server.accept();
      let access = null;
      if (env.ACCESS_SECRET) {
        access = await verifyAccessToken(env.ACCESS_SECRET, url.searchParams.get('k'), Math.floor(Date.now() / 1000));
        if (!access) {
          try { server.send(JSON.stringify({ type: 'auth-error', message: '需要有效的访问链接或密钥。' })); } catch (e) { /* 忽略 */ }
          try { server.close(4001); } catch (e) { /* 忽略 */ }
          return new Response(null, { status: 101, webSocket: client });
        }
        if (access.role === 'owner') {
          try { server.send(JSON.stringify({ type: 'role', role: 'owner' })); } catch (e) { /* 忽略 */ }
        } else {
          try { server.send(JSON.stringify({ type: 'role', role: 'guest', capMin: GUEST_CAP_MS / 60000, expiresAt: access.expiresAt })); } catch (e) { /* 忽略 */ }
        }
      }
      if (!env.GEMINI_API_KEY) {
        try { server.send(JSON.stringify({ type: 'error', message: '服务端还没配置 GEMINI_API_KEY 密钥，无法使用 Gemini Live 测试引擎。' })); } catch (e) { /* 忽略 */ }
        try { server.close(4000); } catch (e) { /* 忽略 */ }
        return new Response(null, { status: 101, webSocket: client });
      }
      const session = new GeminiLiveSession(server, env);
      try { server.send(JSON.stringify({ type: 'engine', engine: 'gemini-live' })); } catch (e) { /* 忽略 */ }
      session.start(from, to).catch((e) => session.sendError('启动失败：' + e.message));
      let guestTimer = null;
      if (access && access.role === 'guest') {
        guestTimer = setTimeout(() => {
          try { server.send(JSON.stringify({ type: 'guest-ended', message: '体验时间已结束，感谢试用。' })); } catch (e) { /* 忽略 */ }
          try { server.close(4002); } catch (e) { /* 忽略 */ }
          session.closeAll();
        }, GUEST_CAP_MS);
      }
      server.addEventListener('message', (ev) => {
        if (typeof ev.data === 'string') {
          let msg = null;
          try { msg = JSON.parse(ev.data); } catch (e) { /* 忽略坏消息 */ }
          if (!msg) return;
          if (msg.type === 'stop') session.stop();
        } else {
          session.onAudio(ev.data).catch(() => { /* 音频转发失败不打断会话 */ });
        }
      });
      server.addEventListener('close', () => {
        if (guestTimer) { clearTimeout(guestTimer); guestTimer = null; }
        session.closeAll();
      });
      server.addEventListener('error', () => session.closeAll());
      return new Response(null, { status: 101, webSocket: client });
    }
    // 补丁 42：百灵 Ming 测试引擎入口。结构与 /live 逐项同构（门禁、
    // 角色消息、访客上限、消息泵），会话类换成 MingSession、引擎密钥
    // 换成 ANT_LING_API_KEY。Palabra 的 /palabra 路由随补丁 42 退役。
    if (url.pathname === '/ming') {
      if (request.headers.get('Upgrade') !== 'websocket') {
        return new Response('需要 WebSocket 连接', { status: 426 });
      }
      const fromParam = url.searchParams.get('from') || 'zh';
      const toParam = url.searchParams.get('to') || 'en';
      let from = LANGS[fromParam] ? fromParam : 'zh';
      let to = LANGS[toParam] ? toParam : 'en';
      if (!pairRoute(from, to)) { from = 'zh'; to = 'en'; }
      const pair = new WebSocketPair();
      const client = pair[0];
      const server = pair[1];
      server.accept();
      let access = null;
      if (env.ACCESS_SECRET) {
        access = await verifyAccessToken(env.ACCESS_SECRET, url.searchParams.get('k'), Math.floor(Date.now() / 1000));
        if (!access) {
          try { server.send(JSON.stringify({ type: 'auth-error', message: '需要有效的访问链接或密钥。' })); } catch (e) { /* 忽略 */ }
          try { server.close(4001); } catch (e) { /* 忽略 */ }
          return new Response(null, { status: 101, webSocket: client });
        }
        if (access.role === 'owner') {
          try { server.send(JSON.stringify({ type: 'role', role: 'owner' })); } catch (e) { /* 忽略 */ }
        } else {
          try { server.send(JSON.stringify({ type: 'role', role: 'guest', capMin: GUEST_CAP_MS / 60000, expiresAt: access.expiresAt })); } catch (e) { /* 忽略 */ }
        }
      }
      if (!env.ANT_LING_API_KEY) {
        try { server.send(JSON.stringify({ type: 'error', message: '服务端还没配置 ANT_LING_API_KEY 密钥，无法使用百灵测试引擎。' })); } catch (e) { /* 忽略 */ }
        try { server.close(4000); } catch (e) { /* 忽略 */ }
        return new Response(null, { status: 101, webSocket: client });
      }
      const session = new MingSession(server, env);
      try { server.send(JSON.stringify({ type: 'engine', engine: 'ming' })); } catch (e) { /* 忽略 */ }
      session.start(from, to).catch((e) => session.sendError('启动失败：' + e.message));
      let guestTimer = null;
      if (access && access.role === 'guest') {
        guestTimer = setTimeout(() => {
          try { server.send(JSON.stringify({ type: 'guest-ended', message: '体验时间已结束，感谢试用。' })); } catch (e) { /* 忽略 */ }
          try { server.close(4002); } catch (e) { /* 忽略 */ }
          session.closeAll();
        }, GUEST_CAP_MS);
      }
      server.addEventListener('message', (ev) => {
        if (typeof ev.data === 'string') {
          let msg = null;
          try { msg = JSON.parse(ev.data); } catch (e) { /* 忽略坏消息 */ }
          if (!msg) return;
          if (msg.type === 'stop') session.stop();
        } else {
          session.onAudio(ev.data).catch(() => { /* 音频转发失败不打断会话 */ });
        }
      });
      server.addEventListener('close', () => {
        if (guestTimer) { clearTimeout(guestTimer); guestTimer = null; }
        session.closeAll();
      });
      server.addEventListener('error', () => session.closeAll());
      return new Response(null, { status: 101, webSocket: client });
    }
    // 签发同事链接：只认主人令牌（x-access-token 头）。minutes 只收
    // 30/60/1440（30 分钟/1 小时/24 小时），其余一律按 60 处理。门禁未启用
    // （没配 ACCESS_SECRET）时无从签发，403。
    if (url.pathname === '/mint') {
      const secret = env.ACCESS_SECRET;
      const presented = request.headers.get('x-access-token');
      if (!secret || !presented || presented !== (await ownerToken(secret))) {
        return new Response(JSON.stringify({ error: 'forbidden' }), {
          status: 403, headers: { 'Content-Type': 'application/json' },
        });
      }
      let minutes = parseInt(url.searchParams.get('minutes') || '60', 10);
      if (minutes !== 30 && minutes !== 60 && minutes !== 1440) minutes = 60;
      const exp = Math.floor(Date.now() / 1000) + minutes * 60;
      const guest = await guestToken(secret, exp);
      return new Response(JSON.stringify({ url: url.origin + '/?k=' + guest }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }
    // /key 找回页：输 ACCESS_SECRET 原值换回主人链接 + 30 分钟同事链接
    if (url.pathname === '/key') {
      return new Response(KEY_PAGE, {
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    }
    if (url.pathname === '/key/verify') {
      if (request.method !== 'POST') return new Response('Not Found', { status: 404 });
      let body = null;
      try { body = await request.json(); } catch (e) { /* 坏 JSON 当作不对 */ }
      const secret = env.ACCESS_SECRET;
      // 机密值只在这里比对：不写日志、不回显进任何响应
      if (!secret || !body || typeof body.secret !== 'string' || body.secret !== secret) {
        return new Response(JSON.stringify({ error: '密钥不对' }), {
          status: 403, headers: { 'Content-Type': 'application/json' },
        });
      }
      const owner = await ownerToken(secret);
      const exp = Math.floor(Date.now() / 1000) + 30 * 60;
      const guest = await guestToken(secret, exp);
      return new Response(JSON.stringify({
        ownerUrl: url.origin + '/?k=' + owner,
        guestUrl: url.origin + '/?k=' + guest,
      }), { headers: { 'Content-Type': 'application/json' } });
    }
    if (url.pathname === '/' || url.pathname === '/index.html') {
      // 语种下拉由 langOptionsHtml() 按 PAIR_LANG_ORDER 生成后注入，与
      // Worker 路由同源；Soniox 是双向引擎，注入 TC_TWOWAY=true 让页面
      // 藏掉交换方向按钮
      return new Response(HTML_PAGE
        .replace(/<!--LANG_OPTIONS-->/g, langOptionsHtml())
        .replace('/*TC_TWOWAY*/false', 'true'), {
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    }
    if (url.pathname === '/lite') {
      return new Response(LITE_HTML, {
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    }
    if (url.pathname === '/health') return new Response('ok');
    return new Response('Not Found', { status: 404 });
  },
};

// ============================================================================
// 备用版同传页（/lite）：零密钥、靠浏览器自带语音识别的应急版，maintainer 本人的
// 单文件小工具（原文件 client-translator.html），内容里没有任何密钥。
// 之所以内嵌进这个 Worker，是为了给它一个能直接点开的网址：手机和电脑
// 点链接即开，不用下载文件（文件托管链接只会触发下载、不渲染页面）。
// 留作断网/无密钥时的应急兜底。
// 用 base64 内嵌是为彻底绕开模板字符串转义问题：备用页自身的 HTML/JS 里
// 可以含反引号与 ${ ，与外层代码互不干扰。
// ============================================================================
const LITE_HTML_B64 =
  'PCFET0NUWVBFIGh0bWw+CjxodG1sIGxhbmc9InpoLUNOIj4KPGhlYWQ+CjxtZXRhIGNoYXJzZXQ9IlVURi04Ij4KPG1ldGEgbmFt' +
  'ZT0idmlld3BvcnQiIGNvbnRlbnQ9IndpZHRoPWRldmljZS13aWR0aCwgaW5pdGlhbC1zY2FsZT0xLjAiPgo8dGl0bGU+U1RPTkVX' +
  'SU4g5a6i5oi35ZCM5LygIMK3IENsaWVudCBUcmFuc2xhdG9yPC90aXRsZT4KPHN0eWxlPgogICp7Ym94LXNpemluZzpib3JkZXIt' +
  'Ym94fSBib2R5e2ZvbnQtZmFtaWx5Oi1hcHBsZS1zeXN0ZW0sIlBpbmdGYW5nIFNDIiwiTWljcm9zb2Z0IFlhSGVpIixzYW5zLXNl' +
  'cmlmO21hcmdpbjowO2JhY2tncm91bmQ6IzBmMTcyYTtjb2xvcjojZTJlOGYwfQogIGhlYWRlcntwYWRkaW5nOjE2cHggMjBweDti' +
  'YWNrZ3JvdW5kOiMxZTI5M2I7Ym9yZGVyLWJvdHRvbToxcHggc29saWQgIzMzNDE1NX0KICBoZWFkZXIgaDF7bWFyZ2luOjA7Zm9u' +
  'dC1zaXplOjIwcHh9IGhlYWRlciBwe21hcmdpbjo0cHggMCAwO2NvbG9yOiM5NGEzYjg7Zm9udC1zaXplOjEzcHh9CiAgbWFpbntt' +
  'YXgtd2lkdGg6ODYwcHg7bWFyZ2luOjAgYXV0bztwYWRkaW5nOjE2cHh9CiAgLmNhcmR7YmFja2dyb3VuZDojMWUyOTNiO2JvcmRl' +
  'cjoxcHggc29saWQgIzMzNDE1NTtib3JkZXItcmFkaXVzOjEycHg7cGFkZGluZzoxNnB4O21hcmdpbi1ib3R0b206MTRweH0KICAu' +
  'cm93e2Rpc3BsYXk6ZmxleDtnYXA6OHB4O2ZsZXgtd3JhcDp3cmFwO2FsaWduLWl0ZW1zOmNlbnRlcn0KICBzZWxlY3QsdGV4dGFy' +
  'ZWEsaW5wdXRbdHlwZT10ZXh0XXtiYWNrZ3JvdW5kOiMwZjE3MmE7Y29sb3I6I2UyZThmMDtib3JkZXI6MXB4IHNvbGlkICM0NzU1' +
  'Njk7Ym9yZGVyLXJhZGl1czo4cHg7cGFkZGluZzoxMHB4O2ZvbnQtc2l6ZToxNXB4fQogIHNlbGVjdHtmbGV4OjE7bWluLXdpZHRo' +
  'OjE0MHB4fSB0ZXh0YXJlYXt3aWR0aDoxMDAlO21pbi1oZWlnaHQ6NjRweDtyZXNpemU6dmVydGljYWx9CiAgYnV0dG9ue2JhY2tn' +
  'cm91bmQ6IzI1NjNlYjtjb2xvcjojZmZmO2JvcmRlcjowO2JvcmRlci1yYWRpdXM6OHB4O3BhZGRpbmc6MTFweCAxNnB4O2ZvbnQt' +
  'c2l6ZToxNXB4O2N1cnNvcjpwb2ludGVyfQogIGJ1dHRvbi5naG9zdHtiYWNrZ3JvdW5kOiMzMzQxNTV9IGJ1dHRvbi5ncmVlbnti' +
  'YWNrZ3JvdW5kOiMwNTk2Njl9IGJ1dHRvbi5yZWR7YmFja2dyb3VuZDojZGMyNjI2fSBidXR0b246ZGlzYWJsZWR7b3BhY2l0eTou' +
  'NDU7Y3Vyc29yOm5vdC1hbGxvd2VkfQogIC5iaWd7Zm9udC1zaXplOjIycHg7bGluZS1oZWlnaHQ6MS41O21pbi1oZWlnaHQ6NjRw' +
  'eDtwYWRkaW5nOjEycHg7YmFja2dyb3VuZDojMGYxNzJhO2JvcmRlci1yYWRpdXM6OHB4O21hcmdpbjo4cHggMH0KICAuYmlnIHNt' +
  'YWxse2Rpc3BsYXk6YmxvY2s7Y29sb3I6Izk0YTNiODtmb250LXNpemU6MTNweH0KICAub3JpZ3tjb2xvcjojZmJiZjI0fS50cmFu' +
  'c3tjb2xvcjojODZlZmFjfQogICNsb2d7bWF4LWhlaWdodDozMDBweDtvdmVyZmxvdy15OmF1dG99CiAgLmVudHJ5e2JvcmRlci1i' +
  'b3R0b206MXB4IHNvbGlkICMzMzQxNTU7cGFkZGluZzoxMHB4IDB9CiAgLmVudHJ5IC50e2NvbG9yOiM5NGEzYjg7Zm9udC1zaXpl' +
  'OjEycHh9CiAgLmVudHJ5IC5ve2ZvbnQtc2l6ZToxNnB4fSAuZW50cnkgLnRye2ZvbnQtc2l6ZToxNnB4O2NvbG9yOiM4NmVmYWN9' +
  'CiAgLnBocmFzZXttYXJnaW46NHB4IDZweCA0cHggMDtiYWNrZ3JvdW5kOiMzMzQxNTV9CiAgdGFibGV7d2lkdGg6MTAwJTtib3Jk' +
  'ZXItY29sbGFwc2U6Y29sbGFwc2U7Zm9udC1zaXplOjEzcHh9IHRkLHRoe2JvcmRlci1ib3R0b206MXB4IHNvbGlkICMzMzQxNTU7' +
  'cGFkZGluZzo2cHggNHB4O3RleHQtYWxpZ246bGVmdH0KICAubm90ZXtjb2xvcjojOTRhM2I4O2ZvbnQtc2l6ZToxM3B4O2xpbmUt' +
  'aGVpZ2h0OjEuNn0KICAjc3RhdHVze2ZvbnQtc2l6ZToxM3B4O2NvbG9yOiNmYmJmMjR9CiAgbGFiZWx7Zm9udC1zaXplOjEzcHg7' +
  'Y29sb3I6Izk0YTNiOH0KPC9zdHlsZT4KPC9oZWFkPgo8Ym9keT4KPGhlYWRlcj4KICA8aDE+U1RPTkVXSU4g5a6i5oi35ZCM5Lyg' +
  'PC9oMT4KICA8cD7kuLrlpJbotLjlrqLmiLfkuqTmtYHlgZrnmoTnvZHpobXniYjvvJror7Tor53ljbPnv7vor5HvvIzlj4zor63l' +
  'rZfluZXvvIzlj6/mnJfor7vjgIHlj6/lr7zlh7rkvJrorq7orrDlvZXjgILml6DotKblj7fjgIHml6DmnI3liqHlmajvvIzorrDl' +
  'vZXlj6rlrZjlnKjmnKzmnLrmtY/op4jlmajjgII8L3A+CjwvaGVhZGVyPgo8bWFpbj4KICA8ZGl2IGNsYXNzPSJjYXJkIj4KICAg' +
  'IDxkaXYgY2xhc3M9InJvdyI+CiAgICAgIDxkaXYgc3R5bGU9ImZsZXg6MTttaW4td2lkdGg6MTUwcHgiPjxsYWJlbD7miJHor7Qg' +
  'LyBJIHNwZWFrPC9sYWJlbD48YnI+CiAgICAgICAgPHNlbGVjdCBpZD0ic3JjTGFuZyI+CiAgICAgICAgICA8b3B0aW9uIHZhbHVl' +
  'PSJ6aC1DTiI+5Lit5paHIChDaGluZXNlKTwvb3B0aW9uPgogICAgICAgICAgPG9wdGlvbiB2YWx1ZT0iZW4tVVMiPkVuZ2xpc2g8' +
  'L29wdGlvbj4KICAgICAgICAgIDxvcHRpb24gdmFsdWU9InRyLVRSIj5Uw7xya8OnZTwvb3B0aW9uPgogICAgICAgICAgPG9wdGlv' +
  'biB2YWx1ZT0icHQtQlIiPlBvcnR1Z3XDqnM8L29wdGlvbj4KICAgICAgICA8L3NlbGVjdD48L2Rpdj4KICAgICAgPGJ1dHRvbiBj' +
  'bGFzcz0iZ2hvc3QiIGlkPSJzd2FwQnRuIiB0aXRsZT0i5Lqk5o2i5pa55ZCRIj7ih4Qg5Lqk5o2iPC9idXR0b24+CiAgICAgIDxk' +
  'aXYgc3R5bGU9ImZsZXg6MTttaW4td2lkdGg6MTUwcHgiPjxsYWJlbD7nv7vor5HmiJAgLyBUcmFuc2xhdGUgdG88L2xhYmVsPjxi' +
  'cj4KICAgICAgICA8c2VsZWN0IGlkPSJ0Z3RMYW5nIj4KICAgICAgICAgIDxvcHRpb24gdmFsdWU9ImVuLVVTIj5FbmdsaXNoPC9v' +
  'cHRpb24+CiAgICAgICAgICA8b3B0aW9uIHZhbHVlPSJ6aC1DTiI+5Lit5paHIChDaGluZXNlKTwvb3B0aW9uPgogICAgICAgICAg' +
  'PG9wdGlvbiB2YWx1ZT0idHItVFIiPlTDvHJrw6dlPC9vcHRpb24+CiAgICAgICAgICA8b3B0aW9uIHZhbHVlPSJwdC1CUiI+UG9y' +
  'dHVndcOqczwvb3B0aW9uPgogICAgICAgIDwvc2VsZWN0PjwvZGl2PgogICAgPC9kaXY+CiAgICA8cCBzdHlsZT0ibWFyZ2luOjEy' +
  'cHggMCA2cHgiPjxsYWJlbD48aW5wdXQgdHlwZT0iY2hlY2tib3giIGlkPSJzcGVha0NoayIgY2hlY2tlZD4g5pyX6K+76K+R5paH' +
  '77yI55So57O757uf6K+t6Z+z77yJPC9sYWJlbD4KICAgICZuYnNwOyA8bGFiZWw+PGlucHV0IHR5cGU9ImNoZWNrYm94IiBpZD0i' +
  'Y29udENoayIgY2hlY2tlZD4g6L+e57ut5pS25ZCsPC9sYWJlbD48L3A+CiAgICA8ZGl2IGNsYXNzPSJyb3ciPgogICAgICA8YnV0' +
  'dG9uIGNsYXNzPSJncmVlbiIgaWQ9Im1pY0J0biI+8J+OpCDlvIDlp4vor7Tor508L2J1dHRvbj4KICAgICAgPGJ1dHRvbiBjbGFz' +
  'cz0icmVkIiBpZD0ic3RvcEJ0biIgZGlzYWJsZWQ+4pagIOWBnOatojwvYnV0dG9uPgogICAgPC9kaXY+CiAgICA8cCBpZD0ic3Rh' +
  'dHVzIj7lsLHnu6rjgILlu7rorq7lnKggTWFjIOS4iueUqCBDaHJvbWUg5omT5byA77yM6K+t6Z+z6K+G5Yir5pyA56iz77ybaVBo' +
  'b25lIFNhZmFyaSDkuZ/lj6/or5XvvIzmiZPlrZfmqKHlvI/kuIDlrprlj6/nlKjjgII8L3A+CiAgICA8ZGl2IGNsYXNzPSJiaWci' +
  'PjxzbWFsbD7kvaDor7TnmoTljp/mloc8L3NtYWxsPjxzcGFuIGNsYXNzPSJvcmlnIiBpZD0ib3JpZ091dCI+4oCUPC9zcGFuPjwv' +
  'ZGl2PgogICAgPGRpdiBjbGFzcz0iYmlnIj48c21hbGw+6K+R5paHIFRyYW5zbGF0aW9uPC9zbWFsbD48c3BhbiBjbGFzcz0idHJh' +
  'bnMiIGlkPSJ0cmFuc091dCI+4oCUPC9zcGFuPjwvZGl2PgogIDwvZGl2PgoKICA8ZGl2IGNsYXNzPSJjYXJkIj4KICAgIDxoMyBz' +
  'dHlsZT0ibWFyZ2luOjAgMCA4cHgiPuaJk+Wtl+e/u+ivke+8iOivremfs+S4jeeBteaXtueUqOi/meS4qu+8jOS4gOWumuiDveeU' +
  'qO+8iTwvaDM+CiAgICA8dGV4dGFyZWEgaWQ9InRleHRJbiIgcGxhY2Vob2xkZXI9Iui+k+WFpeS4gOWPpeivne+8jOS+i+Wmgu+8' +
  'mui/meWPsOWkmue6v+mUr+eahOS6pOi0p+acn+aYrzQ15aSp44CCIj48L3RleHRhcmVhPgogICAgPGRpdiBjbGFzcz0icm93IiBz' +
  'dHlsZT0ibWFyZ2luLXRvcDo4cHgiPjxidXR0b24gaWQ9InRleHRCdG4iPue/u+ivkei/meWPpTwvYnV0dG9uPgogICAgPGJ1dHRv' +
  'biBjbGFzcz0iZ2hvc3QiIGlkPSJjb3B5QnRuIj7lpI3liLbor5Hmloc8L2J1dHRvbj48L2Rpdj4KICA8L2Rpdj4KCiAgPGRpdiBj' +
  'bGFzcz0iY2FyZCI+CiAgICA8aDMgc3R5bGU9Im1hcmdpbjowIDAgOHB4Ij7luLjnlKjlj6XvvIjngrnkuIDkuIvlsLHmmL7npLro' +
  'r5HmlocgKyDmnJfor7vvvIk8L2gzPgogICAgPGRpdiBpZD0icGhyYXNlcyI+PC9kaXY+CiAgPC9kaXY+CgogIDxkaXYgY2xhc3M9' +
  'ImNhcmQiPgogICAgPGgzIHN0eWxlPSJtYXJnaW46MCAwIDhweCI+5Lya6K6u6K6w5b2VIDxzcGFuIGNsYXNzPSJub3RlIj7vvIjo' +
  'h6rliqjkv53lrZjvvIk8L3NwYW4+PC9oMz4KICAgIDxkaXYgaWQ9ImxvZyI+PC9kaXY+CiAgICA8ZGl2IGNsYXNzPSJyb3ciIHN0' +
  'eWxlPSJtYXJnaW4tdG9wOjEwcHgiPgogICAgICA8YnV0dG9uIGNsYXNzPSJnaG9zdCIgaWQ9ImV4cG9ydEJ0biI+5a+85Ye6IC50' +
  'eHQ8L2J1dHRvbj4KICAgICAgPGJ1dHRvbiBjbGFzcz0iZ2hvc3QiIGlkPSJjbGVhckJ0biI+5riF56m66K6w5b2VPC9idXR0b24+' +
  'CiAgICA8L2Rpdj4KICA8L2Rpdj4KCiAgPGRpdiBjbGFzcz0iY2FyZCI+CiAgICA8aDMgc3R5bGU9Im1hcmdpbjowIDAgOHB4Ij5T' +
  'VE9ORVdJTiDmnK/or63ooajvvIjnv7vor5HliY3lhYjmjInooajmm7/mjaLvvIzmnLrlmajkuI3kvJrmiorigJzlpJrnur/plK/i' +
  'gJ3nv7vplJnvvIk8L2gzPgogICAgPHRhYmxlIGlkPSJnbG9zc2FyeSI+PC90YWJsZT4KICAgIDxwIGNsYXNzPSJub3RlIj7mnK/o' +
  'r63ooajmmK/otbfmraXniYjvvIzlj6rmlLbkuobmiJHog73noa7orqTnmoTor43jgILpgYfliLDnv7vlvpfkuI3lr7nnmoTkuJPk' +
  'uJror43vvIzlkYror4nmiJHvvIzmiJHliqDov5vooajph4zjgII8L3A+CiAgPC9kaXY+CgogIDxkaXYgY2xhc3M9ImNhcmQiPjxw' +
  'IGNsYXNzPSJub3RlIj4KICAgIOivmuWunuivtOaYju+8mui/meS4que9kemhteeJiOeUqOeahOaYr+a1j+iniOWZqOiHquW4puiv' +
  'remfs+ivhuWIqyArIOWFjei0uee/u+ivkeaOpeWPo++8jOS4jeeUqOazqOWGjOOAgeS4jeeUqOS7mOi0ue+8jOaJgOS7peWHhueh' +
  'ruW6puavlCBTZWNUcmFucyDpgqPnsbvku5jotLnmnI3liqHkvY7kuIDmoaPvvIzlsKTlhbblnJ/ogLPlhbbor63jgIHokaHokITn' +
  'iZnor63lj6Ppn7Pph43nmoTlrqLmiLfjgIIKICAgIOWug+mAguWQiO+8muWxleS8mueOsOWcuuOAgeWuouaIt+adpeiuv+OAgein' +
  'humikeS8muiurumHjOaJk+i+heWKqe+8m+S4jemAguWQiO+8muaKiuWug+W9k+aIkOWUr+S4gOe/u+ivkeWOu+etvuWQiOWQjOKA' +
  'lOKAlOaVsOWtl+OAgeS7t+agvOOAgeS6pOacn+WKoeW/heWGjeeUqOaWh+Wtl+ehruiupOS4gOmBjeOAggogICAg6Iul5Lul5ZCO' +
  '6KaB5pu05YeG55qE54mI5pys77yM6ZyA6KaB5o6l5LuY6LS56K+t6Z+z5o6l5Y+j77yI57qmICQwLjXigJMxL+Wwj+aXtu+8ie+8' +
  'jOmCo+aXtuWGjeWNh+e6p+OAgjwvcD48L2Rpdj4KPC9tYWluPgo8c2NyaXB0Pgpjb25zdCBMQU5HID0geyd6aC1DTic6J3poJywn' +
  'ZW4tVVMnOidlbicsJ3RyLVRSJzondHInLCdwdC1CUic6J3B0J307CmNvbnN0IEdMT1NTQVJZID0gWwogIFsn5aSa57q/6ZSvJywn' +
  'bXVsdGktd2lyZSBzYXcnLCfDp29rIHRlbGxpIGtlc21lIG1ha2luZXNpJywnc2VycmEgbXVsdGlmaW8nXSwKICBbJ+e7s+mUrycs' +
  'J3dpcmUgc2F3JywndGVsIHRlc3RlcmUnLCdzZXJyYSBkZSBmaW8nXSwKICBbJ+aOkumUrycsJ2dhbmcgc2F3Jywna2F0cmFrJywn' +
  'c2VycmEgZ2FuZ3VlJ10sCiAgWyfovrnnvJjmipvlhYnmnLonLCdlZGdlIHBvbGlzaGVyJywna2VuYXIgcGFybGF0bWEgbWFraW5l' +
  'c2knLCdwb2xpZG9yYSBkZSBib3JkYXMnXSwKICBbJ+mHkeWImuefs+W3peWFtycsJ2RpYW1vbmQgdG9vbHMnLCdlbG1hcyBhbGV0' +
  'bGVyJywnZmVycmFtZW50YXMgZGlhbWFudGFkYXMnXSwKICBbJ+iKseWyl+WyqScsJ2dyYW5pdGUnLCdncmFuaXQnLCdncmFuaXRv' +
  'J10sCiAgWyflpKfnkIbnn7MnLCdtYXJibGUnLCdtZXJtZXInLCdtw6FybW9yZSddLAogIFsn55+z6Iux55+zJywncXVhcnR6aXRl' +
  'Jywna3V2YXJzaXQnLCdxdWFydHppdG8nXSwKICBbJ+aKpeS7tycsJ3F1b3RhdGlvbicsJ2ZpeWF0IHRla2xpZmknLCdjb3Rhw6fD' +
  'o28nXSwKICBbJ+S6pOi0p+acnycsJ2RlbGl2ZXJ5IHRpbWUnLCd0ZXNsaW1hdCBzw7xyZXNpJywncHJhem8gZGUgZW50cmVnYSdd' +
  'LAogIFsn5L+d5L+uJywnd2FycmFudHknLCdnYXJhbnRpJywnZ2FyYW50aWEnXSwKICBbJ+S7mOasvuadoeS7ticsJ3BheW1lbnQg' +
  'dGVybXMnLCfDtmRlbWUga2/Fn3VsbGFyxLEnLCdjb25kacOnw7VlcyBkZSBwYWdhbWVudG8nXSwKXTsKY29uc3QgUEhSQVNFUyA9' +
  'IFsKICBbJ+i/meaYr+aIkeS7rOeahOaKpeS7t+WNle+8jOivt+eci+S4gOS4i+OAgicsJ0hlcmUgaXMgb3VyIHF1b3RhdGlvbi4g' +
  'UGxlYXNlIHRha2UgYSBsb29rLicsJ0J1IGZpeWF0IHRla2xpZmltaXouIEzDvHRmZW4gaW5jZWxleWluLicsJ0FxdWkgZXN0w6Eg' +
  'YSBub3NzYSBjb3Rhw6fDo28uIFBvciBmYXZvciwgZMOqIHVtYSBvbGhhZGEuJ10sCiAgWyfov5nlj7DlpJrnur/plK/nmoTkuqTo' +
  'tKfmnJ/lpKfnuqbmmK80NeWkqeOAgicsJ1RoZSBkZWxpdmVyeSB0aW1lIGZvciB0aGlzIG11bHRpLXdpcmUgc2F3IGlzIGFib3V0' +
  'IDQ1IGRheXMuJywnQnUgw6dvayB0ZWxsaSBrZXNtZSBtYWtpbmVzaW5pbiB0ZXNsaW1hdCBzw7xyZXNpIHlha2xhxZ/EsWsgNDUg' +
  'Z8O8bmTDvHIuJywnTyBwcmF6byBkZSBlbnRyZWdhIGRlc3RhIHNlcnJhIG11bHRpZmlvIMOpIGRlIGNlcmNhIGRlIDQ1IGRpYXMu' +
  'J10sCiAgWyfmnLrlmajkv53kv67kuIDlubTvvIzphY3ku7blj6/ku6Xpmo/ml7blj5HjgIInLCdUaGUgbWFjaGluZSBoYXMgYSBv' +
  'bmUteWVhciB3YXJyYW50eSwgYW5kIHNwYXJlIHBhcnRzIGNhbiBiZSBzaGlwcGVkIGFueXRpbWUuJywnTWFraW5lIGJpciB5xLFs' +
  'IGdhcmFudGlsaWRpciwgeWVkZWsgcGFyw6dhbGFyIGhlciB6YW1hbiBnw7ZuZGVyaWxlYmlsaXIuJywnQSBtw6FxdWluYSB0ZW0g' +
  'Z2FyYW50aWEgZGUgdW0gYW5vIGUgYXMgcGXDp2FzIGRlIHJlcG9zacOnw6NvIHBvZGVtIHNlciBlbnZpYWRhcyBhIHF1YWxxdWVy' +
  'IG1vbWVudG8uJ10sCiAgWyfor7fpl67mgqjkuLvopoHliIflk6rnp43nn7PmnZDvvJ/oirHlspflsqnov5jmmK/lpKfnkIbnn7Pv' +
  'vJ8nLCdNYXkgSSBhc2sgd2hhdCBraW5kIG9mIHN0b25lIHlvdSBtYWlubHkgY3V0IOKAlCBncmFuaXRlIG9yIG1hcmJsZT8nLCdH' +
  'ZW5lbGxpa2xlIGhhbmdpIHRhxZ/EsSBrZXNpeW9yc3VudXog4oCUIGdyYW5pdCBtaSwgbWVybWVyIG1pPycsJ1Bvc3NvIHBlcmd1' +
  'bnRhciBxdWUgdGlwbyBkZSBwZWRyYSB2b2PDqiBjb3J0YSBwcmluY2lwYWxtZW50ZSDigJQgZ3Jhbml0byBvdSBtw6FybW9yZT8n' +
  'XSwKICBbJ+S7t+agvOWPr+S7peiwiO+8jOaIkeS7rOWFiOehruiupOmFjee9ruOAgicsJ1RoZSBwcmljZSBpcyBuZWdvdGlhYmxl' +
  'LiBMZXQgdXMgY29uZmlybSB0aGUgY29uZmlndXJhdGlvbiBmaXJzdC4nLCdGaXlhdCBrb251xZ91bGFiaWxpci4gw5ZuY2Uga29u' +
  'Zmlnw7xyYXN5b251IG5ldGxlxZ90aXJlbGltLicsJ08gcHJlw6dvIMOpIG5lZ29jacOhdmVsLiBWYW1vcyBwcmltZWlybyBjb25m' +
  'aXJtYXIgYSBjb25maWd1cmHDp8Ojby4nXSwKICBbJ+iwouiwou+8jOaIkeS7rOS8muWQjuaKiuS5pumdouaKpeS7t+WPkee7meaC' +
  'qOOAgicsJ1RoYW5rIHlvdS4gV2Ugd2lsbCBzZW5kIHlvdSB0aGUgd3JpdHRlbiBxdW90YXRpb24gYWZ0ZXIgdGhlIG1lZXRpbmcu' +
  'JywnVGXFn2Vra8O8cmxlci4gVG9wbGFudMSxZGFuIHNvbnJhIHNpemUgeWF6xLFsxLEgdGVrbGlmaSBnw7ZuZGVyZWNlxJ9pei4n' +
  'LCdPYnJpZ2Fkby4gRW52aWFyZW1vcyBhIGNvdGHDp8OjbyBwb3IgZXNjcml0byBhcMOzcyBhIHJldW5pw6NvLiddLApdOwpjb25z' +
  'dCAkID0gaWQgPT4gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoaWQpOwpjb25zdCBzdGF0dXNFbCA9ICQoJ3N0YXR1cycpLCBvcmln' +
  'T3V0ID0gJCgnb3JpZ091dCcpLCB0cmFuc091dCA9ICQoJ3RyYW5zT3V0Jyk7CmxldCBsb2cgPSBKU09OLnBhcnNlKGxvY2FsU3Rv' +
  'cmFnZS5nZXRJdGVtKCdzdHctbG9nJykgfHwgJ1tdJyk7CmZ1bmN0aW9uIHJlbmRlckxvZygpewogIC8vIOihpeS4gSAyOe+8iEN1' +
  'ZSDlrqHmn6UgIzHvvInvvJrml6Xlv5flhoXlrrnmnaXoh6ror4bliKvkuI7nv7vor5HjgIHlpJbnlYzlj6/lvbHlk43vvIwKICAv' +
  'LyDljp/mnaXmi7zkuLLlhpnov5vpobXpnaLlj4jlrZggbG9jYWxTdG9yYWdl77yM5piv5a2Y5YKo5Z6LIFhTUyDpnaLjgIIKICAv' +
  'LyDmlLnkuLogdGV4dENvbnRlbnQg5bu6IERPTe+8muWGheWuueawuOi/nOWPquW9k+aWh+Wtl+aYvuekuu+8jOS4jeW9k+S7o+eg' +
  'geaJp+ihjOOAggogIGNvbnN0IGJveCA9ICQoJ2xvZycpOwogIGJveC50ZXh0Q29udGVudCA9ICcnOwogIGlmKCFsb2cubGVuZ3Ro' +
  'KXsKICAgIGNvbnN0IHAgPSBkb2N1bWVudC5jcmVhdGVFbGVtZW50KCdwJyk7CiAgICBwLmNsYXNzTmFtZSA9ICdub3RlJzsKICAg' +
  'IHAudGV4dENvbnRlbnQgPSAn5pqC5peg6K6w5b2V44CCJzsKICAgIGJveC5hcHBlbmRDaGlsZChwKTsKICAgIHJldHVybjsKICB9' +
  'CiAgbG9nLmZvckVhY2goZT0+ewogICAgY29uc3QgZGl2ID0gZG9jdW1lbnQuY3JlYXRlRWxlbWVudCgnZGl2Jyk7IGRpdi5jbGFz' +
  'c05hbWUgPSAnZW50cnknOwogICAgY29uc3QgdCA9IGRvY3VtZW50LmNyZWF0ZUVsZW1lbnQoJ2RpdicpOyB0LmNsYXNzTmFtZSA9' +
  'ICd0JzsgdC50ZXh0Q29udGVudCA9IChlLnRpbWUgfHwgJycpICsgJyDCtyAnICsgKGUuZGlyIHx8ICcnKTsKICAgIGNvbnN0IG8g' +
  'PSBkb2N1bWVudC5jcmVhdGVFbGVtZW50KCdkaXYnKTsgby5jbGFzc05hbWUgPSAnbyc7IG8udGV4dENvbnRlbnQgPSBlLm8gfHwg' +
  'Jyc7CiAgICBjb25zdCB0ciA9IGRvY3VtZW50LmNyZWF0ZUVsZW1lbnQoJ2RpdicpOyB0ci5jbGFzc05hbWUgPSAndHInOyB0ci50' +
  'ZXh0Q29udGVudCA9IGUudCB8fCAnJzsKICAgIGRpdi5hcHBlbmRDaGlsZCh0KTsgZGl2LmFwcGVuZENoaWxkKG8pOyBkaXYuYXBw' +
  'ZW5kQ2hpbGQodHIpOwogICAgYm94LmFwcGVuZENoaWxkKGRpdik7CiAgfSk7Cn0KZnVuY3Rpb24gYWRkTG9nKG8sdCxkaXIpewog' +
  'IGxvZy51bnNoaWZ0KHt0aW1lOm5ldyBEYXRlKCkudG9Mb2NhbGVTdHJpbmcoKSwgZGlyLCBvLCB0fSk7CiAgbG9jYWxTdG9yYWdl' +
  'LnNldEl0ZW0oJ3N0dy1sb2cnLCBKU09OLnN0cmluZ2lmeShsb2cuc2xpY2UoMCwyMDApKSk7IHJlbmRlckxvZygpOwp9CmZ1bmN0' +
  'aW9uIHNwZWFrKHRleHQsIGxhbmcpewogIGlmKCEkKCdzcGVha0NoaycpLmNoZWNrZWQgfHwgIXRleHQpIHJldHVybjsKICB0cnl7' +
  'IGNvbnN0IHUgPSBuZXcgU3BlZWNoU3ludGhlc2lzVXR0ZXJhbmNlKHRleHQpOyB1LmxhbmcgPSBsYW5nOyBzcGVlY2hTeW50aGVz' +
  'aXMuY2FuY2VsKCk7IHNwZWVjaFN5bnRoZXNpcy5zcGVhayh1KTsgfWNhdGNoKGUpe30KfQovLyBHbG9zc2FyeTogcmVwbGFjZSBr' +
  'bm93biBDaGluZXNlIHRyYWRlIHRlcm1zIHdpdGggdGhlIHRhcmdldC1sYW5ndWFnZSB0ZXJtIGJlZm9yZS9hZnRlciBNVC4KZnVu' +
  'Y3Rpb24gYXBwbHlHbG9zc2FyeSh0ZXh0LCB0Z3QpewogIGNvbnN0IGNvbCA9IHtlbjoxLHRyOjIscHQ6M31bTEFOR1t0Z3RdXTsg' +
  'aWYoY29sPT09dW5kZWZpbmVkKSByZXR1cm4gdGV4dDsKICBsZXQgb3V0ID0gdGV4dDsKICBmb3IoY29uc3Qgcm93IG9mIEdMT1NT' +
  'QVJZKXsgaWYob3V0LmluY2x1ZGVzKHJvd1swXSkpIG91dCA9IG91dC5zcGxpdChyb3dbMF0pLmpvaW4ocm93W2NvbF0pOyB9CiAg' +
  'cmV0dXJuIG91dDsKfQphc3luYyBmdW5jdGlvbiB0cmFuc2xhdGUodGV4dCl7CiAgY29uc3Qgc3JjID0gTEFOR1skKCdzcmNMYW5n' +
  'JykudmFsdWVdLCB0Z3QgPSBMQU5HWyQoJ3RndExhbmcnKS52YWx1ZV07CiAgaWYoc3JjPT09dGd0KSByZXR1cm4gdGV4dDsKICBj' +
  'b25zdCBwcmUgPSBhcHBseUdsb3NzYXJ5KHRleHQsICQoJ3RndExhbmcnKS52YWx1ZSk7CiAgLy8gMSkgR29vZ2xlIHRyYW5zbGF0' +
  'ZSBlbmRwb2ludCAobm8ga2V5OyBuZWVkcyBuZXR3b3JrL1ZQTiBpbiBDaGluYSkKICB0cnl7CiAgICBjb25zdCByID0gYXdhaXQg' +
  'ZmV0Y2goJ2h0dHBzOi8vdHJhbnNsYXRlLmdvb2dsZWFwaXMuY29tL3RyYW5zbGF0ZV9hL3NpbmdsZT9jbGllbnQ9Z3R4JnNsPScr' +
  'c3JjKycmdGw9Jyt0Z3QrJyZkdD10JnE9JytlbmNvZGVVUklDb21wb25lbnQocHJlKSk7CiAgICBpZihyLm9rKXsgY29uc3QgaiA9' +
  'IGF3YWl0IHIuanNvbigpOyBjb25zdCBvdXQgPSBqWzBdLm1hcCh4PT54WzBdKS5qb2luKCcnKTsgaWYob3V0KSByZXR1cm4gb3V0' +
  'OyB9CiAgfWNhdGNoKGUpe30KICAvLyAyKSBNeU1lbW9yeSBmYWxsYmFjayAoZnJlZSwgbm8ga2V5KQogIHRyeXsKICAgIGNvbnN0' +
  'IHIgPSBhd2FpdCBmZXRjaCgnaHR0cHM6Ly9hcGkubXltZW1vcnkudHJhbnNsYXRlZC5uZXQvZ2V0P3E9JytlbmNvZGVVUklDb21w' +
  'b25lbnQocHJlKSsnJmxhbmdwYWlyPScrc3JjKyd8Jyt0Z3QpOwogICAgaWYoci5vayl7IGNvbnN0IGogPSBhd2FpdCByLmpzb24o' +
  'KTsgaWYoai5yZXNwb25zZURhdGEgJiYgai5yZXNwb25zZURhdGEudHJhbnNsYXRlZFRleHQpIHJldHVybiBqLnJlc3BvbnNlRGF0' +
  'YS50cmFuc2xhdGVkVGV4dDsgfQogIH1jYXRjaChlKXt9CiAgdGhyb3cgbmV3IEVycm9yKCfnv7vor5HmjqXlj6Pov57kuI3kuIrv' +
  'vIjlj6/og73pnIDopoHlvIAgVlBOL+S7o+eQhu+8ieOAguWOn+aWh+W3suS/neeVme+8jOacr+ivreihqOabv+aNouS7jeeUn+aV' +
  'iOOAgicpOwp9CmFzeW5jIGZ1bmN0aW9uIGhhbmRsZVRleHQodGV4dCl7CiAgdGV4dCA9ICh0ZXh0fHwnJykudHJpbSgpOyBpZigh' +
  'dGV4dCkgcmV0dXJuOwogIG9yaWdPdXQudGV4dENvbnRlbnQgPSB0ZXh0OyB0cmFuc091dC50ZXh0Q29udGVudCA9ICfnv7vor5Hk' +
  'uK3igKYnOwogIGNvbnN0IGRpciA9ICQoJ3NyY0xhbmcnKS5zZWxlY3RlZE9wdGlvbnNbMF0udGV4dCArICcg4oaSICcgKyAkKCd0' +
  'Z3RMYW5nJykuc2VsZWN0ZWRPcHRpb25zWzBdLnRleHQ7CiAgdHJ5ewogICAgY29uc3QgdCA9IGF3YWl0IHRyYW5zbGF0ZSh0ZXh0' +
  'KTsKICAgIHRyYW5zT3V0LnRleHRDb250ZW50ID0gdDsgc3RhdHVzRWwudGV4dENvbnRlbnQgPSAn5bey57+76K+R44CCJzsKICAg' +
  'IGFkZExvZyh0ZXh0LCB0LCBkaXIpOyBzcGVhayh0LCAkKCd0Z3RMYW5nJykudmFsdWUpOwogIH1jYXRjaChlKXsKICAgIHRyYW5z' +
  'T3V0LnRleHRDb250ZW50ID0gJ+KaoCAnICsgZS5tZXNzYWdlICsgJ++8iOWPr+WFiOeUqOS4i+mdouW4uOeUqOWPpe+8jOaIluaJ' +
  'k+Wtl+WQjuWkjeWItuWOn+aWh+e7meWuouaIt+eci++8iSc7CiAgICBzdGF0dXNFbC50ZXh0Q29udGVudCA9ICfnv7vor5HmjqXl' +
  'j6PlpLHotKXvvJonICsgZS5tZXNzYWdlOyBhZGRMb2codGV4dCwgJyjnv7vor5HlpLHotKUpICcgKyBlLm1lc3NhZ2UsIGRpcik7' +
  'CiAgfQp9Ci8vIFNwZWVjaCByZWNvZ25pdGlvbgpjb25zdCBTUiA9IHdpbmRvdy5TcGVlY2hSZWNvZ25pdGlvbiB8fCB3aW5kb3cu' +
  'd2Via2l0U3BlZWNoUmVjb2duaXRpb247CmxldCByZWMgPSBudWxsLCBsaXN0ZW5pbmcgPSBmYWxzZTsKaWYoIVNSKXsgc3RhdHVz' +
  'RWwudGV4dENvbnRlbnQgPSAn5q2k5rWP6KeI5Zmo5LiN5pSv5oyB6K+t6Z+z6K+G5Yir77yI6K+355SoIE1hYyBDaHJvbWXvvInv' +
  'vIzkvYbmiZPlrZfnv7vor5HlkozluLjnlKjlj6Xku43lj6/nlKjjgIInOyAkKCdtaWNCdG4nKS5kaXNhYmxlZCA9IHRydWU7IH0K' +
  'JCgnbWljQnRuJykub25jbGljayA9ICgpID0+IHsKICBpZighU1IpIHJldHVybjsKICByZWMgPSBuZXcgU1IoKTsgcmVjLmxhbmcg' +
  'PSAkKCdzcmNMYW5nJykudmFsdWU7IHJlYy5pbnRlcmltUmVzdWx0cyA9IHRydWU7IHJlYy5jb250aW51b3VzID0gJCgnY29udENo' +
  'aycpLmNoZWNrZWQ7CiAgcmVjLm9ucmVzdWx0ID0gZXYgPT4gewogICAgbGV0IGludGVyaW09JycsIGZpbmFsPScnOwogICAgZm9y' +
  'KGxldCBpPWV2LnJlc3VsdEluZGV4O2k8ZXYucmVzdWx0cy5sZW5ndGg7aSsrKXsgaWYoZXYucmVzdWx0c1tpXS5pc0ZpbmFsKSBm' +
  'aW5hbCs9ZXYucmVzdWx0c1tpXVswXS50cmFuc2NyaXB0OyBlbHNlIGludGVyaW0rPWV2LnJlc3VsdHNbaV1bMF0udHJhbnNjcmlw' +
  'dDsgfQogICAgaWYoaW50ZXJpbSkgb3JpZ091dC50ZXh0Q29udGVudCA9IGludGVyaW07CiAgICBpZihmaW5hbCl7IGhhbmRsZVRl' +
  'eHQoZmluYWwpOyB9CiAgfTsKICByZWMub25lcnJvciA9IGV2ID0+IHsgc3RhdHVzRWwudGV4dENvbnRlbnQgPSAn6K+G5Yir5Ye6' +
  '6ZSZ77yaJyArIGV2LmVycm9yICsgJ++8iOajgOafpem6puWFi+mjjuadg+mZkO+8m+S5n+WPr+eUqOaJk+Wtl+aooeW8j++8iSc7' +
  'IHN0b3BSZWMoKTsgfTsKICByZWMub25lbmQgPSAoKSA9PiB7IGlmKGxpc3RlbmluZyAmJiAkKCdjb250Q2hrJykuY2hlY2tlZCl7' +
  'IHRyeXtyZWMuc3RhcnQoKTt9Y2F0Y2goZSl7fSB9IGVsc2Ugc3RvcFJlYygpOyB9OwogIHRyeXsgcmVjLnN0YXJ0KCk7IGxpc3Rl' +
  'bmluZyA9IHRydWU7ICQoJ21pY0J0bicpLmRpc2FibGVkID0gdHJ1ZTsgJCgnc3RvcEJ0bicpLmRpc2FibGVkID0gZmFsc2U7IHN0' +
  'YXR1c0VsLnRleHRDb250ZW50ID0gJ+ato+WcqOaUtuWQrOKApuivt+ivtOivneOAgic7IH1jYXRjaChlKXsgc3RhdHVzRWwudGV4' +
  'dENvbnRlbnQgPSAn5ZCv5Yqo5aSx6LSl77yaJyArIGUubWVzc2FnZTsgfQp9OwpmdW5jdGlvbiBzdG9wUmVjKCl7IGxpc3Rlbmlu' +
  'Zz1mYWxzZTsgdHJ5e3JlYyYmcmVjLnN0b3AoKTt9Y2F0Y2goZSl7fSAkKCdtaWNCdG4nKS5kaXNhYmxlZD1mYWxzZTsgJCgnc3Rv' +
  'cEJ0bicpLmRpc2FibGVkPXRydWU7IHN0YXR1c0VsLnRleHRDb250ZW50PSflt7LlgZzmraLjgIInOyB9CiQoJ3N0b3BCdG4nKS5v' +
  'bmNsaWNrID0gc3RvcFJlYzsKJCgnc3dhcEJ0bicpLm9uY2xpY2sgPSAoKSA9PiB7IGNvbnN0IGE9JCgnc3JjTGFuZycpLnZhbHVl' +
  'OyAkKCdzcmNMYW5nJykudmFsdWU9JCgndGd0TGFuZycpLnZhbHVlOyAkKCd0Z3RMYW5nJykudmFsdWU9YTsgfTsKJCgndGV4dEJ0' +
  'bicpLm9uY2xpY2sgPSAoKSA9PiBoYW5kbGVUZXh0KCQoJ3RleHRJbicpLnZhbHVlKTsKJCgndGV4dEluJykuYWRkRXZlbnRMaXN0' +
  'ZW5lcigna2V5ZG93bicsIGU9PnsgaWYoZS5rZXk9PT0nRW50ZXInICYmIChlLm1ldGFLZXl8fGUuY3RybEtleSkpIGhhbmRsZVRl' +
  'eHQoJCgndGV4dEluJykudmFsdWUpOyB9KTsKJCgnY29weUJ0bicpLm9uY2xpY2sgPSBhc3luYyAoKSA9PiB7IHRyeXsgYXdhaXQg' +
  'bmF2aWdhdG9yLmNsaXBib2FyZC53cml0ZVRleHQodHJhbnNPdXQudGV4dENvbnRlbnQpOyBzdGF0dXNFbC50ZXh0Q29udGVudD0n' +
  '6K+R5paH5bey5aSN5Yi244CCJzsgfWNhdGNoKGUpeyBzdGF0dXNFbC50ZXh0Q29udGVudD0n5aSN5Yi25aSx6LSl77yM6K+35omL' +
  '5Yqo6YCJ5Lit5aSN5Yi244CCJzsgfSB9OwokKCdleHBvcnRCdG4nKS5vbmNsaWNrID0gKCkgPT4gewogIGNvbnN0IHR4dCA9IGxv' +
  'Zy5zbGljZSgpLnJldmVyc2UoKS5tYXAoZT0+YFske2UudGltZX1dICR7ZS5kaXJ9XG4ke2Uub31cbiR7ZS50fVxuYCkuam9pbign' +
  'XG4nKTsKICBjb25zdCBhID0gZG9jdW1lbnQuY3JlYXRlRWxlbWVudCgnYScpOyBhLmhyZWYgPSBVUkwuY3JlYXRlT2JqZWN0VVJM' +
  'KG5ldyBCbG9iKFt0eHR8fCfvvIjml6DorrDlvZXvvIknXSx7dHlwZTondGV4dC9wbGFpbid9KSk7IGEuZG93bmxvYWQgPSAnY2xp' +
  'ZW50LW1lZXRpbmctJytuZXcgRGF0ZSgpLnRvSVNPU3RyaW5nKCkuc2xpY2UoMCwxMCkrJy50eHQnOyBhLmNsaWNrKCk7Cn07CiQo' +
  'J2NsZWFyQnRuJykub25jbGljayA9ICgpID0+IHsgaWYoY29uZmlybSgn5riF56m65YWo6YOo5Lya6K6u6K6w5b2V77yfJykpeyBs' +
  'b2c9W107IGxvY2FsU3RvcmFnZS5yZW1vdmVJdGVtKCdzdHctbG9nJyk7IHJlbmRlckxvZygpOyB9IH07Ci8vIFBocmFzZXMgKyBn' +
  'bG9zc2FyeSByZW5kZXIKJCgncGhyYXNlcycpLmlubmVySFRNTCA9IFBIUkFTRVMubWFwKChwLGkpPT5gPGJ1dHRvbiBjbGFzcz0i' +
  'cGhyYXNlIiBkYXRhLWk9IiR7aX0iPiR7cFswXX08L2J1dHRvbj5gKS5qb2luKCcnKTsKJCgncGhyYXNlcycpLmFkZEV2ZW50TGlz' +
  'dGVuZXIoJ2NsaWNrJywgZT0+ewogIGNvbnN0IGIgPSBlLnRhcmdldC5jbG9zZXN0KCdidXR0b25bZGF0YS1pXScpOyBpZighYikg' +
  'cmV0dXJuOwogIGNvbnN0IHAgPSBQSFJBU0VTWytiLmRhdGFzZXQuaV07IGNvbnN0IHRndCA9IExBTkdbJCgndGd0TGFuZycpLnZh' +
  'bHVlXTsKICBjb25zdCBjb2wgPSB7emg6MCxlbjoxLHRyOjIscHQ6M31bdGd0XTsKICBjb25zdCB0ZXh0ID0gcFtjb2xdOyBvcmln' +
  'T3V0LnRleHRDb250ZW50ID0gcFswXTsgdHJhbnNPdXQudGV4dENvbnRlbnQgPSB0ZXh0OwogIGFkZExvZyhwWzBdLCB0ZXh0LCAn' +
  '5bi455So5Y+lIOKGkiAnICsgJCgndGd0TGFuZycpLnNlbGVjdGVkT3B0aW9uc1swXS50ZXh0KTsgc3BlYWsodGV4dCwgJCgndGd0' +
  'TGFuZycpLnZhbHVlKTsKfSk7CiQoJ2dsb3NzYXJ5JykuaW5uZXJIVE1MID0gJzx0cj48dGg+5Lit5paHPC90aD48dGg+RW5nbGlz' +
  'aDwvdGg+PHRoPlTDvHJrw6dlPC90aD48dGg+UG9ydHVndcOqczwvdGg+PC90cj4nICsgR0xPU1NBUlkubWFwKHI9PmA8dHI+JHty' +
  'Lm1hcChjPT5gPHRkPiR7Y308L3RkPmApLmpvaW4oJycpfTwvdHI+YCkuam9pbignJyk7CnJlbmRlckxvZygpOwo8L3NjcmlwdD4K' +
  'PC9ib2R5Pgo8L2h0bWw+Cg==';
const LITE_HTML = (() => {
  const bin = atob(LITE_HTML_B64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder('utf-8').decode(bytes);
})();

// ============================================================================
// 网页本体（与 Worker 同文件，部署时整份粘贴即可）
// 注意：此模板字符串内禁止出现反引号与 ${ ，内页脚本一律用单引号拼接字符串。
// ============================================================================
const HTML_PAGE = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>同传助手</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { height: 100%; }
  body {
    font-family: -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif;
    background: #0c1220; color: #eef2f8; display: flex; flex-direction: column;
    height: 100dvh;
  }
  header { padding: 10px 12px 6px; background: #111a2e; border-bottom: 1px solid #22304d; }
  .row { display: flex; gap: 8px; align-items: center; }
  /* 补丁 22：语对行与 App 一致——两个等宽框 + 中间无边框 ⇄ */
  select {
    flex: 1; height: 48px; font-size: 17px; padding: 10px 8px; border-radius: 10px;
    background: #1a2742; color: #eef2f8; border: 1px solid #33477a;
    text-align: center; text-align-last: center; min-width: 0;
  }
  #swapBtn {
    font-size: 22px; padding: 8px 6px; border: none; flex: 0 0 40px;
    background: transparent; color: #8fa5c9;
  }
  .statusRow { margin-top: 8px; }
  .tts { display: flex; align-items: center; gap: 6px; font-size: 15px; white-space: nowrap; }
  .tts input { width: 20px; height: 20px; }
  #status { flex: 1; font-size: 14px; color: #9fb4d8; min-height: 20px; }
  #status.err { color: #ff8a8a; }
  main { flex: 1; overflow-y: auto; padding: 14px 14px 6px; -webkit-overflow-scrolling: touch; }
  /* 补丁 22：字幕条目改成与 App 一致的圆角卡片 */
  .entry { background: #16213a; border-radius: 12px; padding: 12px 14px; margin-bottom: 10px; }
  .src { font-size: 18px; line-height: 1.45; color: #8fa5c9; }
  .dst { font-size: 25px; line-height: 1.4; color: #ffd479; font-weight: 600; margin-top: 3px; }
  .dst.waiting { color: #7e93b8; font-weight: 400; font-size: 17px; }
  .dst.failed { color: #ff8a8a; font-weight: 400; font-size: 16px; }
  .copyRow { margin-top: 7px; display: flex; gap: 8px; }
  .copyBtn {
    font-size: 13px; padding: 4px 10px; border-radius: 8px; cursor: pointer;
    background: transparent; color: #7e93b8; border: 1px solid #2a3a5f;
  }
  .copyBtn:active { background: #1a2742; color: #c9d6ee; }
  /* 访问门禁（方案 A）：分享按钮 / 访客徽章 / 分享与锁定面板 */
  #shareBtn {
    font-size: 15px; padding: 8px 12px; border-radius: 10px; cursor: pointer;
    border: 1px solid #33477a; background: #1a2742; color: #eef2f8; white-space: nowrap;
  }
  #guestBadge { margin-top: 6px; font-size: 13px; color: #ffd479; }
  .panel { margin-top: 8px; padding: 10px; border: 1px solid #22304d; border-radius: 10px; background: #0e1626; font-size: 14px; }
  .panelTitle { color: #9fb4d8; margin-bottom: 8px; }
  .miniBtn {
    font-size: 14px; padding: 6px 12px; border-radius: 8px; cursor: pointer;
    border: 1px solid #33477a; background: #1a2742; color: #eef2f8;
  }
  #shareLink { word-break: break-all; color: #ffd479; margin: 8px 0; font-size: 13px; }
  .panelErr { color: #ff8a8a; margin-top: 6px; }
  #lockMsg { color: #ff8a8a; margin-bottom: 8px; line-height: 1.5; }
  #keyInput {
    flex: 1; font-size: 15px; padding: 9px 8px; border-radius: 10px;
    background: #1a2742; color: #eef2f8; border: 1px solid #33477a;
  }
  #partialWrap { background: #16213a; border-radius: 12px; margin: 0 14px 10px; padding: 10px 14px; }
  /* 说话人徽章（补丁 23）：按编号分色的小药丸，背景色由 JS 按编号取 */
  .spkChip { display: inline-block; font-size: 12px; font-weight: 700; line-height: 1; padding: 4px 9px; border-radius: 999px; margin-bottom: 6px; color: #0c1220; }
  #partial { font-size: 19px; line-height: 1.45; color: #8fa5c9; font-style: italic; min-height: 26px; }
  #partialDst { font-size: 21px; line-height: 1.45; color: #ffd479; font-weight: 600; min-height: 28px; }
  footer { padding: 10px 14px calc(14px + env(safe-area-inset-bottom)); background: #111a2e; border-top: 1px solid #22304d; }
  #mainBtn {
    width: 100%; font-size: 21px; font-weight: 700; padding: 16px 0; border: none; border-radius: 14px;
    background: #2f7bff; color: #fff;
  }
  #mainBtn.running { background: #d84545; }
  #mainBtn:disabled { opacity: 0.55; }
  #btnRow { display: flex; gap: 10px; }
  #btnRow #mainBtn { flex: 1; width: auto; }
  #pipBtn {
    font-size: 17px; font-weight: 600; padding: 16px 20px; border-radius: 14px;
    background: #1a2742; color: #eef2f8; border: 1px solid #33477a;
  }
  #pipVideo { position: fixed; right: 6px; bottom: 96px; width: 120px; height: 68px; opacity: 0.02; pointer-events: none; z-index: 5; }
  .hint { text-align: center; font-size: 12px; color: #66799c; margin-top: 8px; }
</style>
</head>
<body>
<header>
  <div class="row">
    <select id="fromSel" aria-label="原文语言">
      <!--LANG_OPTIONS-->
    </select>
    <button id="swapBtn" type="button" title="交换语言">⇄</button>
    <select id="toSel" aria-label="译文语言">
      <!--LANG_OPTIONS-->
    </select>
  </div>
  <div class="row">
    <label class="tts">引擎
      <select id="engineSel" aria-label="同传引擎">
        <option value="soniox">Soniox</option>
        <option value="gemini">Gemini Live（测试）</option>
        <option value="ming">百灵 Ming（测试）</option>
      </select>
    </label>
  </div>
  <div class="row statusRow">
    <div id="status">未开始</div>
    <label class="tts"><input type="checkbox" id="ttsToggle">朗读译文</label>
    <button id="shareBtn" type="button" style="display:none">分享</button>
  </div>
  <div id="guestBadge" style="display:none"></div>
  <div id="sharePanel" class="panel" style="display:none">
    <div class="panelTitle">生成同事体验链接（到期自动失效，单次体验上限 5 分钟）：</div>
    <div class="row">
      <button type="button" class="miniBtn" id="shareM30">30 分钟</button>
      <button type="button" class="miniBtn" id="shareH1">1 小时</button>
      <button type="button" class="miniBtn" id="shareH24">24 小时</button>
    </div>
    <div id="shareResult" style="display:none">
      <div id="shareLink"></div>
      <button type="button" class="copyBtn" id="shareCopyBtn" data-label="复制链接">复制链接</button>
    </div>
    <div id="shareErr" class="panelErr"></div>
  </div>
  <div id="lockPanel" class="panel" style="display:none">
    <div id="lockMsg"></div>
    <div class="row">
      <input id="keyInput" type="text" placeholder="粘贴访问密钥或完整链接">
      <button type="button" class="miniBtn" id="keySaveBtn">保存</button>
    </div>
  </div>
</header>
<main id="subs"></main>
<div id="partialWrap"><div id="partialSpk" class="spkChip" style="display:none"></div><div id="partial"></div><div id="partialDst"></div></div>
<footer>
  <div id="btnRow">
    <button id="mainBtn" type="button">开始同传</button>
    <button id="pipBtn" type="button">小窗</button>
  </div>
  <div class="hint" id="hintEl">开始后请把手机放在说话人附近。点「小窗」可让字幕浮在其他软件上方。</div>
  <video id="pipVideo" muted playsinline></video>
</footer>

<script type="text/plain" id="workletSrc">
class PcmDownsampler extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = [];
    this.readPos = 0;
    this.ratio = sampleRate / 16000;
    this.out = [];
  }
  process(inputs) {
    var ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    for (var i = 0; i < ch.length; i++) this.buf.push(ch[i]);
    if (this.readPos > 8192) {
      var drop = Math.floor(this.readPos);
      this.buf.splice(0, drop);
      this.readPos -= drop;
    }
    while (true) {
      var idx = Math.floor(this.readPos);
      if (idx + 1 >= this.buf.length) break;
      var frac = this.readPos - idx;
      var v = this.buf[idx] * (1 - frac) + this.buf[idx + 1] * frac;
      this.out.push(v);
      this.readPos += this.ratio;
    }
    while (this.out.length >= 3200) {
      var chunk = this.out.splice(0, 3200);
      var pcm = new Int16Array(3200);
      for (var k = 0; k < 3200; k++) {
        var s = Math.max(-1, Math.min(1, chunk[k]));
        pcm[k] = s < 0 ? s * 32768 : s * 32767;
      }
      this.port.postMessage(pcm.buffer, [pcm.buffer]);
    }
    return true;
  }
}
registerProcessor('pcm16-downsampler', PcmDownsampler);
</script>

<script>
(function () {
  var TC_TWOWAY = /*TC_TWOWAY*/false; // 服务端注入：配了 Soniox = true（patch 17）
  var TTS_LANG = { zh: 'zh-CN', en: 'en-US', tr: 'tr-TR', pt: 'pt-BR', ja: 'ja-JP', es: 'es-ES', de: 'de-DE', fr: 'fr-FR', id: 'id-ID', el: 'el-GR', ru: 'ru-RU', it: 'it-IT', ar: 'ar-SA', fa: 'fa-IR', ko: 'ko-KR', vi: 'vi-VN', th: 'th-TH', kk: 'kk-KK' };
  // 补丁 22：双框选语（与 App 一致）；默认 zh→en（旧版单下拉的第一项）
  var fromSel = document.getElementById('fromSel');
  var toSel = document.getElementById('toSel');
  var swapBtn = document.getElementById('swapBtn');
  fromSel.value = 'zh';
  toSel.value = 'en';
  var ttsToggle = document.getElementById('ttsToggle');
  var statusEl = document.getElementById('status');
  var subsEl = document.getElementById('subs');
  var partialEl = document.getElementById('partial');
  var partialDstEl = document.getElementById('partialDst');
  var mainBtn = document.getElementById('mainBtn');
  var shareBtn = document.getElementById('shareBtn');
  var guestBadge = document.getElementById('guestBadge');
  var sharePanel = document.getElementById('sharePanel');
  var shareResult = document.getElementById('shareResult');
  var shareLink = document.getElementById('shareLink');
  var shareErr = document.getElementById('shareErr');
  var shareCopyBtn = document.getElementById('shareCopyBtn');
  var lockPanel = document.getElementById('lockPanel');
  var lockMsg = document.getElementById('lockMsg');
  var keyInput = document.getElementById('keyInput');
  var keySaveBtn = document.getElementById('keySaveBtn');

  // ---- 访问令牌（方案 A）：优先地址栏 ?k=，存入 localStorage 后把地址栏
  // 里的 k= 抹掉（避免截图/转发时把钥匙带出去）；之后同一台设备免密直用。
  // 主人令牌与同事令牌都走这条：有效性在 /ws 建连时由 Worker 验，页面
  // 只负责携带。没有令牌也能开页，只是开始同传时会被 Worker 锁住。----
  var accessToken = '';
  try {
    var urlK = new URLSearchParams(location.search).get('k');
    if (urlK) {
      accessToken = urlK;
      // 补丁 43：同事令牌（g_ 开头）只本次使用、不保存，避免主人
      // 设备点开同事链接后把自己的主人令牌覆盖掉
      if (urlK.indexOf('g_') !== 0) {
        try { localStorage.setItem('tongchuan_k', urlK); } catch (e) { /* 存不下就每次带链接开 */ }
      }
      try { history.replaceState(null, '', location.pathname + (location.hash || '')); } catch (e) { /* 忽略 */ }
    } else {
      try { accessToken = localStorage.getItem('tongchuan_k') || ''; } catch (e) { accessToken = ''; }
    }
  } catch (e) { accessToken = ''; }

  var ws = null;
  var running = false;
  var stopping = false;
  var audioCtx = null;
  var mediaStream = null;
  var sourceNode = null;
  var processorNode = null;
  var wakeLock = null;
  var pendingEntries = []; // 等待译文填充的字幕条目队列（与定版顺序一致）
  var stopResetTimer = null;

  function setStatus(text, isErr) {
    statusEl.textContent = text;
    statusEl.className = isErr ? 'err' : '';
  }
  function scrollToBottom() {
    subsEl.scrollTop = subsEl.scrollHeight;
  }
  // 补丁 32：引擎选择（soniox = 现有 /ws；gemini = Gemini Live 测试 /live），
  // 存 localStorage，与令牌同规矩。开关只决定开始时连哪条路，会话中切换无效。
  var engineSel = document.getElementById('engineSel');
  function engineNow() { return engineSel && (engineSel.value === 'gemini' || engineSel.value === 'ming') ? engineSel.value : 'soniox'; }
  if (engineSel) {
    try { engineSel.value = localStorage.getItem('tc_engine') || 'soniox'; } catch (e) { /* 存不下就每次默认 Soniox */ }
    engineSel.addEventListener('change', function () {
      try { localStorage.setItem('tc_engine', engineSel.value); } catch (e) { /* 忽略 */ }
    });
  }

  function currentPair() {
    return { from: fromSel.value, to: toSel.value };
  }

  swapBtn.addEventListener('click', function () {
    if (running) return;
    var t = fromSel.value;
    fromSel.value = toSel.value;
    toSel.value = t;
  });

  // AudioContext 必须趁用户点击的手势还在、同步建好并 resume：若等到
  // getUserMedia 的异步回调里才创建，iOS/Chrome 会把它停在 'suspended'，
  // 从此一个采样都不出——界面却照样显示「正在聆听」（实测踩过）。这里建
  // 好存起来，startMicrophone 直接复用；万一点击时没建成，它再兜底建。
  function ensureAudioContext() {
    var AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    if (!audioCtx) {
      try { audioCtx = new AC(); } catch (e) { return null; }
    }
    if (audioCtx.state === 'suspended' && audioCtx.resume) {
      try { audioCtx.resume(); } catch (e) { /* 唤不醒时靠下面的点击监听再试 */ }
    }
    return audioCtx;
  }

  mainBtn.addEventListener('click', function () {
    if (running) { stopSession(); return; }
    ensureAudioContext(); // 趁点击手势还在，先把音频上下文建好唤醒
    startSession();
  });

  // 会话中上下文又被挂起时（如切后台回来），用户点页面任意处即再唤醒，
  // 与状态行那条「音频被浏览器挂起」的提醒配套
  document.addEventListener('click', function () {
    if (!audioCtx || audioCtx.state !== 'suspended' || !audioCtx.resume) return;
    try {
      var p = audioCtx.resume();
      if (p && p.then) {
        p.then(function () {
          if (running && audioCtx && audioCtx.state === 'running') {
            setStatus('正在聆听，请开始说话…', false);
          }
        }).catch(function () {});
      }
    } catch (e) { /* 忽略 */ }
  });

  function startSession() {
    // 补丁 22：双框后同语可选，开始前拦下（服务器也会拒，这里给人话提示）
    var pairCheck = currentPair();
    if (pairCheck.from === pairCheck.to) {
      setStatus('请选择两种不同的语言。', true);
      return;
    }
    setStatus('连接中…', false);
    mainBtn.disabled = true;
    var proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
    try {
      var pairNow = currentPair();
      ws = new WebSocket(proto + location.host + (engineNow() === 'gemini' ? '/live?from=' : engineNow() === 'ming' ? '/ming?from=' : '/ws?from=') + pairNow.from + '&to=' + pairNow.to +
        (accessToken ? '&k=' + encodeURIComponent(accessToken) : ''));
    } catch (e) {
      setStatus('无法建立连接：' + e.message, true);
      mainBtn.disabled = false;
      return;
    }
    ws.binaryType = 'arraybuffer';
    ws.onopen = function () {
      // 语对已随连接地址带过去，Worker 在建连那一刻就开始开会话，这里不再发消息
      setStatus('正在唤醒识别服务…', false);
    };
    ws.onmessage = function (ev) {
      var msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      handleMessage(msg);
    };
    ws.onerror = function () {
      if (!stopping) setStatus('连接出错，请检查网络后重试。', true);
    };
    var sock = ws;
    sock.onclose = function () {
      // 补丁 29（external review 审查 #4）：断线时也要先停麦克风再复位界面。
      // 补丁 43：连接阶段（running 尚未 true）断开也要复位，否则
      // 「开始」按钮一直禁用、只能刷新；stopping 时是正常收尾，
      // 交给 stopped 消息/保险定时器，不在这里抢。
      if (ws !== sock || stopping) return;
      stopAudio();
      resetUi(statusEl.className === 'err' ? null : '连接已断开');
    };
  }

  function handleMessage(msg) {
    if (msg.type === 'role') {
      onRole(msg);
    } else if (msg.type === 'engine') {
      onEngine(msg);
    } else if (msg.type === 'auth-error') {
      onAuthError(msg);
    } else if (msg.type === 'guest-ended') {
      onGuestEnded(msg);
    } else if (msg.type === 'ready') {
      startMicrophone();
    } else if (msg.type === 'partial') {
      partialEl.textContent = msg.text || '';
      // 实时译文行（patch 14）：只有 Soniox 会话会带 translation，
      // 其他引擎不带 -> 恒清空，与旧行为一致
      if (partialDstEl) partialDstEl.textContent = msg.translation || '';
      setPartialSpeaker(msg.speaker); // 补丁 23：实时行说话人徽章
      scrollToBottom();
    } else if (msg.type === 'final') {
      onFinal(msg);
    } else if (msg.type === 'stage') {
      setStatus(msg.text, false);
    } else if (msg.type === 'error') {
      if (running) stopAudio();
      resetUi(null);
      setStatus(msg.message, true);
    } else if (msg.type === 'closed') {
      if (running) { stopAudio(); resetUi('已停止'); }
    } else if (msg.type === 'stopped') {
      stopAudio();
      resetUi('已停止');
    }
    if (pipStream || TC_NATIVE) pipDraw(); // 小窗跟随识别消息刷新，不靠定时器（页面后台时定时器会被系统节流）
  }

  // ---- 门禁三件套：role（第一条消息）/ auth-error / guest-ended ----
  var guestDeadline = 0;
  var guestTick = null;

  // 引擎提示（patch 16）：服务端建会话时下发本会话引擎。Soniox 全语对
  // 双向、不用停下换向；兜底引擎（AST/方舟）仍是单向会话
  function onEngine(msg) {
    var el = document.getElementById('hintEl');
    if (!el) return;
    if (msg.engine === 'soniox') {
      el.textContent = '开始后请把手机放在说话人附近；当前是 Soniox 引擎：双方各说各的即可，换方向不用停。';
    } else if (msg.engine === 'gemini-live') {
      el.textContent = '开始后请把手机放在说话人附近；当前是 Gemini Live 测试引擎：单向翻译，只翻所选方向（要反向请交换语种）；按说话停顿自动断句。';
    } else if (msg.engine === 'ming') {
      el.textContent = '开始后请把手机放在说话人附近；当前是百灵 Ming 测试引擎：单向翻译，只翻所选方向（要反向请交换语种）；说完一段、稍等片刻整句出译文。';
    } else {
      el.textContent = '开始后请把手机放在说话人附近；换方向请先停止再交换。';
    }
  }

  function onRole(msg) {
    if (msg.role === 'owner') {
      shareBtn.style.display = ''; // 只有主人看得到分享入口
    } else if (msg.role === 'guest') {
      // 访客徽章 + 倒计时（纯展示；真正的上限在服务端掐）
      var byCap = Date.now() + (msg.capMin || 5) * 60000;
      guestDeadline = msg.expiresAt ? Math.min(byCap, msg.expiresAt * 1000) : byCap;
      guestBadge.style.display = '';
      updateGuestBadge();
      if (guestTick) clearInterval(guestTick);
      guestTick = setInterval(updateGuestBadge, 1000);
    }
  }

  function updateGuestBadge() {
    var left = Math.max(0, guestDeadline - Date.now());
    var sec = Math.ceil(left / 1000);
    var mm = Math.floor(sec / 60);
    var ss = sec % 60;
    guestBadge.textContent = '访客体验 · 本次剩余约 ' + mm + ':' + (ss < 10 ? '0' : '') + ss;
    if (left <= 0 && guestTick) { clearInterval(guestTick); guestTick = null; }
  }

  function onAuthError(msg) {
    if (running) stopAudio();
    resetUi(null);
    setStatus('已锁定', true);
    lockMsg.textContent = (msg.message || '需要有效的访问链接或密钥。') +
      '把主人链接或同事链接里的密钥粘到下面保存，或者直接打开一条有效链接。';
    lockPanel.style.display = '';
    mainBtn.disabled = true;
  }

  function onGuestEnded(msg) {
    if (guestTick) { clearInterval(guestTick); guestTick = null; }
    guestBadge.style.display = 'none';
    if (running) stopAudio();
    resetUi(null);
    setStatus(msg.message || '体验时间已结束，感谢试用。', false);
  }

  // 锁定面板保存：整条链接粘进来也行，自动把 k= 抠出来；存好后刷新生效
  keySaveBtn.addEventListener('click', function () {
    var v = (keyInput.value || '').trim();
    if (!v) return;
    var m = /[?&]k=([^&\\s]+)/.exec(v);
    var tok = v;
    if (m) { try { tok = decodeURIComponent(m[1]); } catch (e) { tok = m[1]; } }
    try { localStorage.setItem('tongchuan_k', tok); } catch (e) { /* 存不下就刷新后手动再开链接 */ }
    location.reload();
  });

  // ---- 分享面板（主人）：向 /mint 换一条限时同事链接，复用条目复制按钮
  // 的同一套复制+「已复制 ✓」反馈 ----
  shareBtn.addEventListener('click', function () {
    sharePanel.style.display = sharePanel.style.display === 'none' ? '' : 'none';
  });

  function mintLink(minutes) {
    shareErr.textContent = '';
    fetch('/mint?minutes=' + minutes, { headers: { 'x-access-token': accessToken } })
      .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); })
      .then(function (res) {
        if (!res.ok || !res.j || !res.j.url) {
          shareErr.textContent = '生成失败：主人密钥无效或已更换，请用最新主人链接打开本页。';
          return;
        }
        shareLink.textContent = res.j.url;
        shareResult.style.display = '';
      })
      .catch(function () { shareErr.textContent = '生成失败：网络问题，请重试。'; });
  }
  document.getElementById('shareM30').addEventListener('click', function () { mintLink(30); });
  document.getElementById('shareH1').addEventListener('click', function () { mintLink(60); });
  document.getElementById('shareH24').addEventListener('click', function () { mintLink(1440); });
  shareCopyBtn.addEventListener('click', function () {
    copyEntryText(shareLink.textContent || '', shareCopyBtn);
  });

  // ---- 说话人徽章（补丁 23）：按编号分色，条目与实时行共用一套 ----
  var SPK_COLORS = ['#7cc7ff', '#ffb86b', '#9be29b', '#ff9db0', '#d3a6ff', '#7fe3d0', '#ffd479', '#a6c8ff'];
  function spkColor(spk) {
    var n = parseInt(spk, 10);
    if (!n || n < 1) n = 1;
    return SPK_COLORS[(n - 1) % SPK_COLORS.length];
  }
  function setEntrySpeaker(entry, spk) {
    if (!spk) return;
    if (!entry.chip) {
      entry.chip = document.createElement('div');
      entry.chip.className = 'spkChip';
      entry.wrap.insertBefore(entry.chip, entry.wrap.firstChild);
    }
    entry.chip.textContent = '说话人 ' + spk;
    entry.chip.style.background = spkColor(spk);
  }
  var partialSpkEl = document.getElementById('partialSpk');
  function setPartialSpeaker(spk) {
    if (!partialSpkEl) return;
    if (!spk) { partialSpkEl.style.display = 'none'; return; }
    partialSpkEl.style.display = '';
    partialSpkEl.textContent = '说话人 ' + spk;
    partialSpkEl.style.background = spkColor(spk);
  }

  function onFinal(msg) {
    // complete（patch 14，Soniox 专用）：final 恒为完整条目，即使译文为空
    // 也直接落屏，不进「翻译中…」等待态
    if (msg.translation || msg.error || msg.complete) {
      var entry = pendingEntries.shift();
      if (!entry) entry = appendEntry(msg.source);
      fillTranslation(entry, msg);
      setEntrySpeaker(entry, msg.speaker); // 补丁 23
      partialEl.textContent = '';
      if (partialDstEl) partialDstEl.textContent = '';
    } else {
      pendingEntries.push(appendEntry(msg.source));
      partialEl.textContent = '';
      if (partialDstEl) partialDstEl.textContent = '';
    }
    scrollToBottom();
  }

  // ---- 条目复制按钮：点时现读条目自己的 DOM 文本（兜底路线的译文是后到
  // 的更新，必须点时读才准）；实时原文行（partial）不挂按钮 ----
  function fallbackCopy(text) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch (e) { /* 复制不到不打扰用户 */ }
    document.body.removeChild(ta);
  }

  function copyEntryText(text, btn) {
    function done() {
      btn.textContent = '已复制 ✓';
      setTimeout(function () { btn.textContent = btn.getAttribute('data-label'); }, 1200);
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(function () { fallbackCopy(text); done(); });
    } else {
      fallbackCopy(text);
      done();
    }
  }

  function makeCopyBtn(label) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'copyBtn';
    b.textContent = label;
    b.setAttribute('data-label', label);
    return b;
  }

  // 原文按钮随条目一起建（条目只为定版句生成，原文此时已是定稿）
  function addSrcCopyBtn(entry) {
    var row = document.createElement('div');
    row.className = 'copyRow';
    var b = makeCopyBtn('复制原文');
    b.addEventListener('click', function () { copyEntryText(entry.src.textContent || '', b); });
    row.appendChild(b);
    entry.wrap.appendChild(row);
    entry.copyRow = row;
  }

  // 译文按钮只在译文成功落屏后补上；报错/等待中的条目没有这个按钮
  function addDstCopyBtn(entry) {
    if (!entry.copyRow || entry.dstBtn) return;
    var b = makeCopyBtn('复制译文');
    b.addEventListener('click', function () { copyEntryText(entry.dst.textContent || '', b); });
    entry.copyRow.appendChild(b);
    entry.dstBtn = b;
  }

  function appendEntry(source) {
    var wrap = document.createElement('div');
    wrap.className = 'entry';
    var src = document.createElement('div');
    src.className = 'src';
    src.textContent = source;
    var dst = document.createElement('div');
    dst.className = 'dst waiting';
    dst.textContent = '翻译中…';
    wrap.appendChild(src);
    wrap.appendChild(dst);
    subsEl.appendChild(wrap);
    var entry = { wrap: wrap, src: src, dst: dst };
    addSrcCopyBtn(entry);
    scrollToBottom();
    return entry;
  }

  function fillTranslation(entry, msg) {
    if (msg.error) {
      entry.dst.className = 'dst failed';
      entry.dst.textContent = msg.error;
      return;
    }
    entry.dst.className = 'dst';
    entry.dst.textContent = msg.translation || '(译文未返回)';
    addDstCopyBtn(entry);
    if (ttsToggle.checked && window.speechSynthesis && msg.translation) {
      try {
        var u = new SpeechSynthesisUtterance(msg.translation);
        // 双向会话（Soniox）的译文语种逐条不同，优先用消息自带的 tLang
        u.lang = (msg.tLang && TTS_LANG[msg.tLang]) || TTS_LANG[currentPair().to] || 'en-US';
        u.rate = 1.0;
        window.speechSynthesis.speak(u);
      } catch (e) { /* 朗读失败不影响看字幕 */ }
    }
  }

  // 处理节点就绪后复核上下文状态：仍被挂起时采样不流动，「正在聆听」是
  // 假象。先再 resume 一次；确认唤不醒才在状态行明示提醒（不中断会话，
  // 用户点一下页面、上面的点击监听会再唤醒并恢复状态行）。
  function warnIfCtxSuspended() {
    if (!audioCtx || audioCtx.state === 'running') return;
    var checked = false;
    function check() {
      if (checked) return;
      checked = true;
      if (running && audioCtx && audioCtx.state !== 'running') {
        setStatus('⚠️ 音频被浏览器挂起，请点一下页面任意处再说话', true);
      }
    }
    try {
      var p = audioCtx.resume();
      if (p && p.then) {
        p.then(check).catch(check);
        setTimeout(check, 600); // resume 的 Promise 万一不结算，也有个了断
        return;
      }
    } catch (e) { /* 落到同步检查 */ }
    check();
  }

  function startMicrophone() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setStatus('这个浏览器不支持麦克风录音，请用 Safari 或 Chrome 打开本页。', true);
      resetUi('无法录音');
      return;
    }
    var sock = ws;
    navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } })
      .then(function (stream) {
        // 补丁 43：等授权期间连接已断/已换会话，停掉音轨直接返回，
        // 避免显示「正在聆听」但音频无处可发
        if (!sock || ws !== sock) {
          stream.getTracks().forEach(function (t) { try { t.stop(); } catch (e) {} });
          return;
        }
        mediaStream = stream;
        // 优先复用点击手势里建好的上下文（状态已 running）；没有才兜底现建
        if (!audioCtx) ensureAudioContext();
        if (!audioCtx) {
          setStatus('这个浏览器不支持音频处理（Web Audio），请用 Safari 或 Chrome 打开本页。', true);
          if (ws) { try { ws.close(); } catch (err) {} }
          stopAudio(); // 补丁 29：流已经拿到手，放弃时先把麦克风轨道停掉
          resetUi('无法录音');
          return;
        }
        sourceNode = audioCtx.createMediaStreamSource(stream);
        setupProcessor()
          .then(function () {
            running = true;
            tcSessionStart(); // 补丁 21：通知 App 保活 + 页面无声音频保活
            stopping = false;
            fromSel.disabled = true;
            toSel.disabled = true;
            swapBtn.disabled = true;
            mainBtn.disabled = false;
            mainBtn.textContent = '停止';
            mainBtn.className = 'running';
            setStatus('正在聆听，请开始说话…', false);
            warnIfCtxSuspended(); // 上下文仍挂起的话这句「正在聆听」是假的，当场复核
            requestWakeLock();
          })
          .catch(function (e) {
            setStatus('音频处理启动失败：' + e.message, true);
            stopAudio();
            resetUi('启动失败');
          });
      })
      .catch(function (e) {
        setStatus('打不开麦克风：请允许本页使用麦克风（浏览器地址栏或系统设置里开启），然后重试。', true);
        if (ws) { try { ws.close(); } catch (err) {} }
        resetUi('麦克风不可用');
      });
  }

  function setupProcessor() {
    // 优先 AudioWorklet；不可用时退回 ScriptProcessor（逻辑相同：降采样到 16kHz 并按 200ms 打包）
    if (audioCtx.audioWorklet && window.AudioWorkletNode) {
      var src = document.getElementById('workletSrc').textContent;
      var blobUrl = URL.createObjectURL(new Blob([src], { type: 'application/javascript' }));
      return audioCtx.audioWorklet.addModule(blobUrl).then(function () {
        processorNode = new AudioWorkletNode(audioCtx, 'pcm16-downsampler');
        processorNode.port.onmessage = function (ev) { sendAudio(ev.data); };
        sourceNode.connect(processorNode);
        // 必须连到 destination 渲染图才会调用 process()；worklet 不往输出写数据，外放的是静音
        processorNode.connect(audioCtx.destination);
      });
    }
    return Promise.resolve().then(function () {
      var st = { buf: [], readPos: 0, ratio: audioCtx.sampleRate / 16000, out: [] };
      var node = audioCtx.createScriptProcessor(4096, 1, 1);
      node.onaudioprocess = function (ev) {
        var ch = ev.inputBuffer.getChannelData(0);
        var i;
        for (i = 0; i < ch.length; i++) st.buf.push(ch[i]);
        if (st.readPos > 8192) {
          var drop = Math.floor(st.readPos);
          st.buf.splice(0, drop);
          st.readPos -= drop;
        }
        while (true) {
          var idx = Math.floor(st.readPos);
          if (idx + 1 >= st.buf.length) break;
          var frac = st.readPos - idx;
          st.out.push(st.buf[idx] * (1 - frac) + st.buf[idx + 1] * frac);
          st.readPos += st.ratio;
        }
        while (st.out.length >= 3200) {
          var chunk = st.out.splice(0, 3200);
          var pcm = new Int16Array(3200);
          for (var k = 0; k < 3200; k++) {
            var s = Math.max(-1, Math.min(1, chunk[k]));
            pcm[k] = s < 0 ? s * 32768 : s * 32767;
          }
          sendAudio(pcm.buffer);
        }
      };
      sourceNode.connect(node);
      node.connect(audioCtx.destination); // ScriptProcessor 必须连上才工作；输入是麦克风，不会产生可听外放
      processorNode = node;
    });
  }

  function sendAudio(buf) {
    pipAudioTick(); // 借麦克风音频流的心跳刷新小窗：音频管线在后台不被节流
    if (ws && ws.readyState === 1 && running) {
      try { ws.send(buf); } catch (e) { /* 连接已断，忽略 */ }
    }
  }

  function requestWakeLock() {
    if (navigator.wakeLock && navigator.wakeLock.request) {
      navigator.wakeLock.request('screen').then(function (lock) { wakeLock = lock; }).catch(function () {});
    }
  }
  function releaseWakeLock() {
    if (wakeLock) { try { wakeLock.release(); } catch (e) {} wakeLock = null; }
  }

  function stopSession() {
    if (!running) return;
    stopping = true;
    setStatus('正在收尾，等最后一句…', false);
    mainBtn.disabled = true;
    stopAudio();
    if (ws && ws.readyState === 1) {
      try { ws.send(JSON.stringify({ type: 'stop' })); } catch (e) {}
    }
    // 保险：没等到 stopped 也复位界面。Ming 服务端等尾句最长 20 秒，
    // 页面须等满 25 秒，否则最后一句译文会被关连接掐掉（补丁 43）
    stopResetTimer = setTimeout(function () { resetUi('已停止'); }, engineNow() === 'ming' ? 25000 : 4000);
  }

  function stopAudio() {
    running = false;
    releaseWakeLock();
    if (processorNode) { try { processorNode.disconnect(); } catch (e) {} processorNode = null; }
    if (sourceNode) { try { sourceNode.disconnect(); } catch (e) {} sourceNode = null; }
    if (audioCtx) { try { audioCtx.close(); } catch (e) {} audioCtx = null; }
    if (mediaStream) {
      mediaStream.getTracks().forEach(function (t) { try { t.stop(); } catch (e) {} });
      mediaStream = null;
    }
    if (window.speechSynthesis) { try { window.speechSynthesis.cancel(); } catch (e) {} }
  }

  function resetUi(statusText) {
    if (stopResetTimer) { clearTimeout(stopResetTimer); stopResetTimer = null; }
    running = false;
    tcSessionStop(); // 补丁 21：会话结束，撤掉保活
    stopping = false;
    partialEl.textContent = '';
    if (partialDstEl) partialDstEl.textContent = '';
    fromSel.disabled = false;
    toSel.disabled = false;
    swapBtn.disabled = false;
    mainBtn.disabled = false;
    mainBtn.textContent = '开始同传';
    mainBtn.className = '';
    if (statusText) setStatus(statusText, false);
    if (ws) { try { ws.close(); } catch (e) {} ws = null; }
  }

  // ---- 补丁 19：画中画小窗 ----
  // 原理：把字幕实时画到 canvas 上，canvas 的视频流喂给 <video> 再进入
  // 系统画中画，字幕便以视频小窗的形式浮在其他 App 之上。切到别的 App 后
  // 识别是否继续，取决于系统是否挂起后台页面，需真机实测。
  var pipBtn = document.getElementById('pipBtn');
  var pipVideo = document.getElementById('pipVideo');
  var pipCanvas = document.createElement('canvas');
  pipCanvas.width = 680; pipCanvas.height = 420;
  var pipCtx = pipCanvas.getContext('2d');
  var pipStream = null;
  var pipTimer = null;

  // ---- 补丁 20：App 原生小窗桥 ----
  // 在同传 App 里运行时（App 在页面打开前注入 __TC_NATIVE__ 标记），网页的
  // canvas 视频小窗不再使用：WebKit 在 App 切后台后会停掉网页画面的合成，
  // 视频流拿不到新帧，Safari 和 App 里都一样（19.2 与壳 App 实测均冻住）。
  // 改为把字幕数据经 message handler 发给 App 原生层，由原生代码画进系统
  // 画中画（AVSampleBufferDisplayLayer）：帧由原生定时器产出，不依赖网页
  // 渲染；时间轴报普通录像时长，窗口上不会再出现「直播」字样。
  var TC_NATIVE = !!window.__TC_NATIVE__ ||
    !!(window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.tcNative);
  function tcPost(msg) {
    if (!TC_NATIVE) return;
    try { window.webkit.messageHandlers.tcNative.postMessage(msg); } catch (e) { /* 原生层不在就静默 */ }
  }
  function tcPostSubtitles() {
    if (!TC_NATIVE) return;
    var entries = subsEl.children;
    var last = entries.length ? entries[entries.length - 1] : null;
    var prev = entries.length > 1 ? entries[entries.length - 2] : null;
    tcPost({
      kind: 'sub',
      prev: prev ? (prev.querySelector('.dst').textContent || '') : '',
      src: last ? (last.querySelector('.src').textContent || '') : '',
      dst: last ? (last.querySelector('.dst').textContent || '') : '',
      pSrc: partialEl.textContent || '',
      pDst: partialDstEl ? (partialDstEl.textContent || '') : ''
    });
  }
  // 原生层把小窗状态回写到页面状态行（打开成功/失败原因都走这里）
  window.__tcNativeStatus = function (msg) { setStatus(String(msg || '')); };

  // ---- 补丁 21：会话保活 ----
  // App 切后台后小窗不更新，断点在「页面或 App 被系统挂起」：识别管线在
  // 网页里，网页一停，原生层就没有新字幕可画。两个保活一起上：
  // ① 页面侧：会话期间放一段无声音频（增益 0），让 WebKit 把页面归为
  //    「正在播放音频」，不在后台冻结它；
  // ② 原生侧：会话开始/结束时通知 App，App 用自己的录音引擎真实占用
  //    麦克风，让 App 进程以录音状态在后台合法运行、不被挂起。
  var tcKA = null;
  function tcSessionStart() {
    if (!TC_NATIVE) return;
    tcPost({ kind: 'start' });
    try {
      if (!tcKA) {
        var AC = window.AudioContext || window.webkitAudioContext;
        if (AC) {
          tcKA = new AC();
          var osc = tcKA.createOscillator();
          var gain = tcKA.createGain();
          gain.gain.value = 0;
          osc.connect(gain); gain.connect(tcKA.destination);
          osc.start();
        }
      }
      if (tcKA && tcKA.resume) tcKA.resume();
    } catch (e) { /* 保活失败不影响同传本身 */ }
  }
  function tcSessionStop() {
    if (!TC_NATIVE) return;
    tcPost({ kind: 'stop' });
    if (tcKA) { try { tcKA.close(); } catch (e) { /* 忽略 */ } tcKA = null; }
  }

  function pipWrap(text, font, maxW, maxLines) {
    pipCtx.font = font;
    var s = String(text || '').replace(/\\s+/g, ' ').replace(/^\\s+|\\s+$/g, '');
    var lines = [], cur = '';
    for (var i = 0; i < s.length; i++) {
      var t = cur + s[i];
      if (cur && pipCtx.measureText(t).width > maxW) { lines.push(cur); cur = s[i]; }
      else cur = t;
    }
    if (cur) lines.push(cur);
    if (lines.length > maxLines) {
      lines = lines.slice(lines.length - maxLines); // 只留尾部：最新内容最重要
      lines[0] = '…' + lines[0];
    }
    return lines;
  }

  function pipBlock(text, font, color, x, y, maxW, maxLines, lineH) {
    var lines = pipWrap(text, font, maxW, maxLines);
    pipCtx.font = font; pipCtx.fillStyle = color; pipCtx.textBaseline = 'top';
    for (var i = 0; i < lines.length; i++) { pipCtx.fillText(lines[i], x, y); y += lineH; }
    return y;
  }

  function pipDraw() {
    if (TC_NATIVE) { tcPostSubtitles(); return; } // App 里字幕交给原生层画，canvas 不再动
    var W = pipCanvas.width, H = pipCanvas.height;
    pipCtx.fillStyle = '#0d1526'; pipCtx.fillRect(0, 0, W, H);
    var entries = subsEl.children;
    var last = entries.length ? entries[entries.length - 1] : null;
    var prev = entries.length > 1 ? entries[entries.length - 2] : null;
    var y = 14;
    if (prev) {
      y = pipBlock(prev.querySelector('.dst').textContent, '28px -apple-system, "PingFang SC", sans-serif', '#7e93b8', 20, y, W - 40, 1, 34);
      y += 4;
    }
    if (last) {
      y = pipBlock(last.querySelector('.src').textContent, '26px -apple-system, "PingFang SC", sans-serif', '#8fa5c9', 20, y, W - 40, 1, 32);
      y = pipBlock(last.querySelector('.dst').textContent, '600 34px -apple-system, "PingFang SC", sans-serif', '#eef2f8', 20, y, W - 40, 2, 42);
      y += 6;
    }
    var pSrc = partialEl.textContent || '';
    var pDst = partialDstEl ? (partialDstEl.textContent || '') : '';
    if (pSrc || pDst) {
      pipCtx.fillStyle = '#22304d'; pipCtx.fillRect(0, y, W, 2); y += 10;
      if (pSrc) y = pipBlock(pSrc, 'italic 28px -apple-system, "PingFang SC", sans-serif', '#8fa5c9', 20, y, W - 40, 2, 34);
      if (pDst) y = pipBlock(pDst, '700 40px -apple-system, "PingFang SC", sans-serif', '#ffd479', 20, y, W - 40, 3, 48);
    }
    if (!last && !pSrc && !pDst) {
      pipCtx.font = '600 32px -apple-system, "PingFang SC", sans-serif';
      pipCtx.fillStyle = '#66799c'; pipCtx.textBaseline = 'middle';
      pipCtx.fillText('同传小窗 · 等待字幕…', 24, H / 2);
    }
    // 手动帧模式下每画完一帧就主动推给小窗，不等系统合成（后台时合成是停的）
    if (pipStream) {
      try { var trk = pipStream.getVideoTracks()[0]; if (trk && trk.requestFrame) trk.requestFrame(); } catch (e) { /* 自动模式流不需手动推帧 */ }
    }
  }

  var pipAudioCount = 0;
  function pipAudioTick() {
    if (!pipStream && !TC_NATIVE) return;
    pipAudioCount++;
    if (pipAudioCount % 3 === 0) pipDraw(); // 音频包约 200ms 一个，每 3 个约 600ms 刷一次
  }

  function pipEnsureStream() {
    if (pipStream) return true;
    if (!pipCanvas.captureStream) return false;
    try {
      // 优先手动帧模式（captureStream(0) + requestFrame）：自动模式靠系统
      // 合成供帧，页面切后台合成停摆，小窗就会冻住。浏览器不支持手动
      // 推帧时退回自动模式（前台可用，与旧行为一致）。
      pipStream = pipCanvas.captureStream(0);
      var t0 = pipStream.getVideoTracks()[0];
      if (!t0 || !t0.requestFrame) pipStream = pipCanvas.captureStream(6);
      pipVideo.srcObject = pipStream;
    } catch (e) { return false; }
    pipDraw();
    if (!pipTimer) pipTimer = setInterval(pipDraw, 700);
    return true;
  }

  function pipEnter() {
    // iPhone Safari 优先走 webkit 原生通道：标准接口在 iOS 上会拒绝
    // captureStream 这类无声视频流；webkit 通道是 iOS 一直以来的正路。
    var tried = false;
    if (pipVideo.webkitSetPresentationMode) {
      try { pipVideo.webkitSetPresentationMode('picture-in-picture'); tried = true; } catch (e) { /* 落到标准接口 */ }
    }
    if (!tried && pipVideo.requestPictureInPicture) {
      pipVideo.requestPictureInPicture().catch(function () { setStatus('⚠️ 小窗打开失败，再点一次试试', true); });
      tried = true;
    }
    if (!tried) setStatus('⚠️ 这个浏览器不支持小窗', true);
  }

  if (pipBtn) pipBtn.addEventListener('click', function () {
    if (TC_NATIVE) { tcPost({ kind: 'pip' }); setStatus('正在打开 App 小窗…'); return; }
    if (!pipEnsureStream()) { setStatus('⚠️ 这个浏览器不支持小窗', true); return; }
    // 视频已在播就直接进小窗，保住这次点击的手势授权；没在播先 play 再进
    if (!pipVideo.paused && pipVideo.readyState >= 2) { pipEnter(); return; }
    var p = null;
    try { p = pipVideo.play(); } catch (e) { /* 忽略，走 pipEnter 兜底 */ }
    if (p && p.then) p.then(pipEnter).catch(pipEnter); else pipEnter();
  });

  // 预热：点「开始同传」时顺带把小窗视频流建好并播起来（借这次点击的
  // 手势授权），等用户点「小窗」时视频已在播，进画中画一次成功率高得多。
  if (typeof mainBtn !== 'undefined' && mainBtn) mainBtn.addEventListener('click', function () {
    setTimeout(function () {
      if (TC_NATIVE) return; // App 里不用网页小窗，不必预热视频流
      if (pipEnsureStream()) {
        try { var pp = pipVideo.play(); if (pp && pp.catch) pp.catch(function () {}); } catch (e) { /* 预热失败不打扰 */ }
      }
    }, 300);
  });
})();
</script>
</body>
</html>
`;
