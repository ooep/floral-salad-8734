
/* ================================================================== *
 *  Mini JapanRail｜全日本列车实时运行可视化地图(单文件版)
 *  数据:本地时刻表(trains_*.json + tmaps.json)+ 轨道几何(segments3d/stations3d)
 *  渲染:MapLibre GL JS v6(Globe 投影)+ projectTile 注入自定义 WebGL 列车层
 *  时钟:JST 每帧推算全部在途列车位置,运行时零数据请求
 * ================================================================== */
import * as maplibregl from 'https://jr-static.suki.ing/vendor/maplibre/maplibre-gl.mjs';
/* 供 index.html 启动看门狗判定:模块已执行(静态 import 失败时本行不会运行) */
window.__appJsLoaded = true;
window.__appVer = 'c3-stopslot'; /* 重叠修复轮 canary:停站轨位+槽位 */

/* ---------------- 常量 ---------------- */
const JST = 9 * 3600 * 1000;
const TRAIN_FILES = { 1: 'https://jr-static.suki.ing/data/trains_wd.json', 2: 'https://jr-static.suki.ing/data/trains_sa.json', 4: 'https://jr-static.suki.ing/data/trains_su.json' };
/* 周更烘焙产出的 30 分钟活跃窗口分片（additive，旧端点保留作为兜底）。
   manifest 只描述分片，不改变任何既有 API；分片缺失时 loadTimetable 自动回退 monolith。 */
const TT_MANIFEST_URL = 'https://jr-static.suki.ing/data/tt/manifest.json';
const TT_BUCKET_MIN = 30, TT_BUCKETS = 48;
const TT_DAY_KEY = { 1: 'wd', 2: 'sa', 4: 'su' };
const DAY_LABEL = { 1: { zh:'平日', ja:'平日', en:'Weekday' }, 2: { zh:'周六', ja:'土曜', en:'Saturday' }, 4: { zh:'周日・假', ja:'日曜・祝', en:'Sun/Holiday' } };
const KINDS = ['鉄道','路面電車','モノレール','案内軌条式','鋼索鉄道','浮上式','無軌条電車'];
const KIND_I18N = {
  '鉄道':       { zh:'铁路',   ja:'鉄道',     en:'Railway' },
  '路面電車':   { zh:'路面电车', ja:'路面電車', en:'Tram' },
  'モノレール': { zh:'单轨',   ja:'モノレール', en:'Monorail' },
  '案内軌条式': { zh:'新交通', ja:'案内軌条式', en:'AGT' },
  '鋼索鉄道':   { zh:'索道铁轨', ja:'鋼索鉄道', en:'Cable' },
  '浮上式':     { zh:'磁浮',   ja:'浮上式',   en:'Maglev' },
  '無軌条電車': { zh:'无轨电车', ja:'無軌条電車', en:'Trolleybus' },
};
const TYPE_COLOR = [
  [/^(Hayabusa|Komachi|Yamabiko|Tsubasa|Kagayaki|Toki|Hakutaka|Asama|Nasuno|Tanigawa|Nozomi|Hikari|Kodama|Hayate|Yamato|Sakura|Mizuho|Tsubame|Kamome|Sonic|Mizuho$)/, '#2ecc71'],
  [/^特/, '#ff5a5a'], [/^(快|急|通特|特快)/, '#ffb340'], [/^(準|区|通|回|ライナー|Liner)/, '#9aa5b5'],
  [/^(各|普|ワンマン)/, '#4f8ef7'],
];
function typeColor(ic) {
  if (!ic) return '#8fd0ff';
  for (const [re, c] of TYPE_COLOR) if (re.test(ic)) return c;
  return '#8fd0ff';
}
/* ---- 特急爱称识别（tokkyu.json：按「起点>终点|途经线路」签名映射，普适于时刻表变化） ---- */
let TOKKYU = null; // {sh: icon->日语名, nm: 签名->爱称, nmI: 签名|icon->爱称}
const TOKKYU_ICONS = new Set(['特','関','紀','中','丹','寝','京','ミ','フ','富','九','川','Ｔ','Ｓ','Ｎ','ホ','拝','ラ','ア','エ','空']);
/* ── 列车等级(供「性能改善」分层显示使用;仅由班次的 icon 字段决定,与线路/位置无关)──
   G0 新干线(sh 图标带英文名:Nozomi/Hayabusa…)        平日约 1.6k 班次
   G1 特急・ライナー(TOKKYU_ICONS + 臨)                平日约 5.1k 班次
   G2 快速・急行(快/急/準/区/通/直/新快速/青梅特快…)   平日约 11.5k 班次
   G3 普通・各停(普/各,含地下鉄・路面電車・モノレール) 平日约 76.7k 班次(占 81%)
   低倍率下只渲染 G0+G1(≈6.7k),即把每帧遍历量从 9.5 万降到 1/14。 */
const GRADE_SH = new Set(['Hayabusa','Komachi','Yamabiko','Tsubasa','Kagayaki','Toki','Hakutaka','Asama','Nasuno','Tanigawa','Nozomi','Hikari','Kodama','Hayate','Yamato','Sakura','Mizuho','Tsubame','Kamome','Sonic','Tsurugi']);
const GRADE_EX = new Set(['特','中','丹','寝','京','ミ','フ','富','九','川','Ｔ','Ｓ','Ｎ','ホ','拝','ラ','ア','エ','臨']);
const GRADE_RP = new Set(['快','急','準','区','通','直','新','青','大','み','関','紀','空']);
function gradeOf(ic) {
  if (GRADE_SH.has(ic)) return 0;
  if (GRADE_EX.has(ic)) return 1;
  if (GRADE_RP.has(ic)) return 2;
  return 3;
}
/* 特殊 icon 的兜底名（签名表未命中时使用；签名命中优先） */
const ICON_NAME = {
  '関':'関空快速','紀':'紀州路快速','丹':'こうのとり','ミ':'ミュースカイ','フ':'フジサン特急','富':'フジサン特急',
  '九':'九州横断特急','京':'京王特急','川':'川越特急','Ｔ':'東武特急','Ｓ':'直通特急','Ｎ':'西鉄特急',
  'ホ':'ホームライナー','拝':'拝島ライナー','ア':'アクセス特急','エ':'アクセス特急',
  /* '空'=空港快速(東京モノレール羽田空港線 浜松町↔羽田空港第2, 恢复旧值;
     関空快速由 '関' 承担——'空' 在源数据里不含 JR関空快速, 误指会让东京单轨贴 225系 JR车头) */
  '空':'空港快速',
  '寝':'寝台特急','中':'中央線特急','ラ':'ライナー'
};
function tripSig(N, jas, linesN) {
  const o = normName(jas[0]), d = normName(jas[N - 1]);
  return o + '>' + d + '|' + (linesN || []).map(normName).sort().join('|');
}
function tripName(ic, N, jas, linesN) {
  if (!TOKKYU) return null;
  if (TOKKYU.sh[ic]) return TOKKYU.sh[ic];            // 新干线：icon 自带英文名 → 日语名
  if (!TOKKYU_ICONS.has(ic)) return null;             // 非特急级不参与
  const sig = tripSig(N, jas, linesN);
  return TOKKYU.nmI[sig + '|' + ic] || TOKKYU.nm[sig] || ICON_NAME[ic] || null;
}
/* ---- 併结/分割列车：构建期 scripts/couplings.py 把联网核实过的服务目录(EVENTS)与
   时刻对齐结果固化在班次 c 字段，页面不做任何启发式扫描——时刻表刷新后不会因站序/
   记录形状变化而错配或漏配。这里只解析挂载：
   c = {p:伙伴train_id, k:'s'|'j', sp:併结/分割站, t0/t1:窗口, nm:伙伴爱称}
     k='s' 共享前缀（同起点，列车在 sp 分割）；k='j' 共享后缀（异起点，列车在 sp 併结）。
   伙伴不在当日数据(另一日型才有)时静默跳过。 */
function applyCouplings(trips) {
  const byTid = new Map();
  for (let i = 0; i < trips.length; i++) byTid.set(trips[i].tid, trips[i]);
  let linked = 0, aligned = 0;
  for (let i = 0; i < trips.length; i++) {
    const A = trips[i];
    const cs = A.c || [];
    for (let ci = 0; ci < cs.length; ci++) {
      const c = cs[ci];
      const B = byTid.get(c.p);
      if (!B || B === A) continue;
      (A.cpl = A.cpl || []).push({
        p: B, t0: c.t0, t1: c.t1, split: c.sp, name: c.nm || '',
        join: c.k === 'j' ? 1 : 0,
      });
      linked++;
      /* 连挂站发车差 1 分钟：给后发车那趟加时钟补偿，让两车在地图上贴合。
         差≥2 分钟不处理（数据源噪声，保守起见不动）。 */
      const ia = A.jasN.indexOf(c.sp), ib = B.jasN.indexOf(c.sp);
      if (ia >= 0 && ib >= 0) {
        const od = A.dep[ia] - B.dep[ib];
        if (Math.abs(od) === 1) {
          const late = od > 0 ? A : B;
          late._coupleOff = 1;
          late._coupleT0 = c.t0;
          late._coupleT1 = c.t1;
          aligned++;
        }
      }
    }
  }
  if (window.__dbgOn) console.log('[couple] ' + linked + ' links, ' + aligned + ' offset-aligned');
  return trips;
}
/* 日本节假日 2024–2030(固定日 + 春分/秋分),振替休日与国民の休日按规则推导 */
const HOLIDAY_BASE = {
  /* 基表只列法定假日(含落在周日的假日与国民の休日);振替休日一律由下方算法推导,
     不得手工重复列入,否则会与算法重复生成(如 2026-05-07 假振替)。 */
  2024: [[1,1],[1,8],[2,11],[2,23],[3,20],[4,29],[5,3],[5,4],[5,5],[7,15],[8,11],[9,16],[9,22],[10,14],[11,3],[11,23]],
  2025: [[1,1],[1,13],[2,11],[2,23],[3,20],[4,29],[5,3],[5,4],[5,5],[7,21],[8,11],[9,15],[9,23],[10,13],[11,3],[11,23]],
  2026: [[1,1],[1,12],[2,11],[2,23],[3,20],[4,29],[5,3],[5,4],[5,5],[7,20],[8,11],[9,21],[9,22],[9,23],[10,12],[11,3],[11,23]],
  2027: [[1,1],[1,11],[2,11],[2,23],[3,21],[4,29],[5,3],[5,4],[5,5],[7,19],[8,11],[9,20],[9,23],[10,11],[11,3],[11,23]],
  2028: [[1,1],[1,10],[2,11],[2,23],[3,20],[4,29],[5,3],[5,4],[5,5],[7,17],[8,11],[9,18],[9,22],[10,9],[11,3],[11,23]],
  2029: [[1,1],[1,8],[2,11],[2,23],[3,20],[4,29],[5,3],[5,4],[5,5],[7,16],[8,11],[9,17],[9,23],[10,8],[11,3],[11,23]],
  2030: [[1,1],[1,14],[2,11],[2,23],[3,20],[4,29],[5,3],[5,4],[5,5],[7,15],[8,11],[9,16],[9,23],[10,14],[11,3],[11,23]],
};
const HOLIDAYS = (() => {
  const set = new Set();
  for (const y in HOLIDAY_BASE) {
    for (const [m, d] of HOLIDAY_BASE[y]) set.add(`${y}-${String(m).padStart(2,'0')}-${String(d).padStart(2,'0')}`);
    // 振替休日:基日若为周日,顺延至下一个非节假日平日;国民の休日:夹在两节假日间的平日
    const days = HOLIDAY_BASE[y].map(([m, d]) => new Date(Date.UTC(y, m-1, d)));
    for (const dt of days) {
      if (dt.getUTCDay() === 0) { const nx = new Date(dt); do { nx.setUTCDate(nx.getUTCDate()+1); } while (set.has(keyOf(nx)) || nx.getUTCDay() === 0); set.add(keyOf(nx)); }
    }
    for (let t = 0; t < 370; t++) {
      const dt = new Date(Date.UTC(y, 0, 1+t));
      const t0 = dt.getTime(), k = keyOf(dt), kp = keyOf(new Date(t0-86400000)), kn = keyOf(new Date(t0+86400000));
      const wd = dt.getUTCDay();
      if (wd >= 1 && wd <= 5 && set.has(kp) && set.has(kn) && !set.has(k)) set.add(k);
    }
  }
  function keyOf(d) { return d.toISOString().slice(0,10); }
  return set;
})();

/* ---------------- i18n ---------------- */
const I18N = {
  zh: {
    title:'Mini JapanRail', sub:'全日本列车实时运行可视化地图', loading:'准备中…', live:'实时', follow:'跟随中', followStop:'取消跟随',
    searchT:'搜索', searchPh:'车站 / 线路(日·中·EN)…', routeT:'路线搜索', routeFrom:'起点站', routeTo:'终点站',
    tabRoute:'路线', aSearchPh:'搜索车站 / 线路…', badgeLive:'在途', badgeToday:'今日', noMatch:'无匹配结果',
    filterT:'线路类型', legendT:'图例', dayT:'运行日', dayAuto:'自动', setT:'设置', dataT:'数据', helpT:'帮助', aboutT:'关于',
    about1:'Mini JapanRail — 全日本列车实时运行可视化地图（列車走行位置・運行情報）。基于本地时刻表在浏览器端实时推算新干线・特急・在来线・地铁・路面电车约 4,000 列列车的走行位置，支持 3D 地球投影、时钟回放与路线搜索。', about2:'收录全国 600+ 条铁路线路、8,900+ 个车站。列车数据源为日本全国铁路计划时刻表，每周自动刷新；底图来自 OpenFreeMap / 国土地理院等公开地图服务。', about3:'本站为个人爱好项目，数据仅供学习参考。', about4:'隐私政策',
    about5:'主要功能：实时列车位置・走行位置动画 / 3D 地球投影与 2D/3D 视角切换（矢量底图 3D 建筑）/ 时钟回放（0.5–32×）/ 起终点路线搜索 / 车站查询与途经线路 / 运行日切换 / 线路类型过滤 / 日・中・英三语。', about6:'浏览静态页面：',
    about7:'车站配线图：ooep/jr-track（源自 配線略図.net 配线图），许可 CC BY 4.0。',
    sw1:'车站标签', sw2:'轨道光晕', sw3:'车站点', sw4:'底图瓦片', sw5:'列车光晕', sw6:'复制异常车辆', sw7:'列车悬浮提示', sw8:'车站轮廓', sw9:'出入口', sw10:'详细股道', sw12:'车站徽章', sw13:'3D 列车模型', sw14:'实时列车延误', t3dNoGl:'当前浏览器不支持 WebGL2,3D 列车模型不可用', t3dNoDev:'设备性能不足,3D 列车模型已停用(可在设置中查看开关)', t3dDegraded:'3D 列车模型本次启动失败,已回退 2D 图标;可在设置中重新打开 3D 开关重试', t3dModelFail:'部分 3D 模型加载失败,相关列车暂以 2D 图标显示', dlyAgo:'来自互联网 · 数据 {0} 分钟前', dlyLate:'晚点', cfoTitle:'车内状况', cfoLow:'宽松', cfoMid:'略挤', cfoHigh:'拥挤', cfoAvg:'5日均', cfoGreen:'绿色车厢', cfoTemp:'车内温度', cfoAccess:'无障碍', cfoWheel:'轮椅', cfoStroller:'婴儿车', cfoWifi:'Wi-Fi', cfoToilet:'厕所', cfoLuggage:'行李架', cfoWifiNote8000:'JR四国官方：8000/8600系车设有免费Wi-Fi，8000系仅部分车厢（非实时信息）', cfoWifiNote2700:'JR四国官方：2700/2600系车设有免费Wi-Fi（非实时信息）', cfoWifiNoteML:'JR四国官方：快速マリンライナー仅绿色车厢・指定席设有免费Wi-Fi（非实时信息）', cfoCarsHint:'点按展开每车厢拥挤度', cfoCarTip:'{0}号车 {1}%',
    m3dRowL:'模型', m3dBtn:'查看 3D 模型', m3dHint:'拖动旋转 · 滚轮/双指缩放 · 选视点自动回中', m3dLoadT:'正在加载模型…', m3dNone:'该车型暂无 3D 模型', m3dVpL:'视点', m3dMdL:'编组', m3dVp:['斜视','侧面','正面','俯视'], m3dMdAll:'全编组', m3dMdHead:'先头车', m3dMdAuto:'自动旋转', m3dDOp:'运营商', m3dDCars:'编组', m3dDLen:'编组长', m3dDDim:'车体', m3dDUnit:'辆', m3dSaved:'已保存截图',
    sw11:'性能改善', sw11Note:'只渲染新干线・特急，放大后逐级加入其他列车',
    modeT:'列车显示', mode3d:'3D', modeIcon:'图标', modeCute:'可爱',
    iconSetT:'图标集', iSetDefault:'默认', iSetVector:'矢量', iconSetNote:'仅"图标"模式生效',
    baseT:'底图源', bOfm:'矢量', bPale:'淡色', bStd:'标准', bSat:'卫星',
    vTilt:'立体 3D',
    d1:'在途列车', d2:'今日班次', d3:'运行日', d4:'线路 / 车站', d5:'时刻表构建', d6:'帧率',
    now:'回到现在', station:'车站', line:'线路', stops:'站', transfers:'换乘', routeMile:'里程', routeNone:'未找到连通路径(请检查站名)',
    routeSame:'起终点相同', badStation:'找不到车站', h1:'拖动平移 · 滚轮缩放 · 右键旋转/倾斜', h2:'点击列车 = 详情 + 相机跟随 · 点空白取消',
    h3:'点击车站 = 途经线路', h4:'底部时钟:暂停 / 拖动时间 / 0.5–32× 倍速回放', h5:'搜索站名:日文 / 中文(东京·涩谷)/ 英文(Tokyo, Shinjuku)',
    h6:'基于计划时刻表,可在设置中开启实时延误', next:'下一站', eta:'约', min:'分', dep:'发车', arr:'到达', status:'状态',
    stopsTitle:'停靠站', stopsCount:'站', colStop:'站', colArr:'到', colDep:'发', colPlat:'站台', vnToggle:'切换站间间隔显示', platRefTitle:'各线路站台参考',
    running:'运行中', dwelling:'停車中', speed:'速度', kmh:'km/h', estTag:'推定', estWhy:'该区间时刻紧于加减速物理极限,速度为推定值,位置按时刻表插值', firstLast:'全程', track:'轨道 = 官方线路色', legendNote:'列车颜色 = 所属线路色',
    followBtn:'跟随此列车', locateBtn:'定位', stopFollowBtn:'停止跟随', tripId:'班次', viaLines:'途经线路',
    cplLabel:'併结', cplSplit:'与 {0} 併结，于 {1} 分割', cplJoin:'与 {0} 于 {1} 併结', cplView:'查看 {0}',
    wikiLabel:'列车百科', wikiEmpty:'暂无百科数据', wikiLoading:'百科数据加载中…', wikiFail:'百科数据加载失败',
    wikiRetry:'重试', wikiSrc:'数据来源：ressha-wiki', wikiFull:'查看维基百科词条 ↗', wikiOther:'其他车型',
    wikiNoLocal:'暂无中文词条，以下为日文原文', wikiOper:'运营',
    loadingSeg:'轨道网络', loadingSta:'车站', loadingTm:'班次映射', loadingTr:'时刻表', loaded:'完成', goLive:'数据就绪 — 点击右上实时开始',
    dayFileNote:'时刻表', paused:'暂停', liveMode:'实时', playMode:'回放', fps:'FPS',
    retry:'重试', loadingIdx:'构建索引', loadingPr:'解析时刻表', adapt:'性能模式:帧率低,已自动关闭列车光晕', cacheOn:'离线缓存已启用', failMsg:'加载失败，请检查网络后重试', smapSkip:'网络较慢，官方补缺线路本次跳过',
    tabGuide:'指南', gdLoading:'指南数据加载中…', gdEmpty:'本站暂无设施信息',
    muT:'发车铃声', muBack:'返回时刻表', muNone:'该站暂无已收录的发车铃声', muNoAudio:'音频未收录', muLoad:'铃声数据加载中…', muFail:'铃声数据加载失败，请稍后重试', muRetry:'重试', muOther:'其他', muAll:'全部', muCount:'{0} 首', muCountOne:'1 首', muAuto:'连播', muPrev:'上一首', muNext:'下一首', muSeek:'拖动试听进度', muPlayFail:'音频播放失败，请重试', muPause:'暂停', muResume:'播放',
    gdBasic:'基本信息', gdWheelchair:'无障碍通行', gdToilets:'卫生间', gdPlatform:'站台与屏蔽门',
    gdFloorPlan:'站内图', gdLinks:'相关链接', gdAddress:'地址', gdTel:'电话', gdOpened:'开业',
    gdTrackDiagram:'配线图',
    gdInside:'闸内', gdOutside:'闸外', gdSeeFp:'查看官方站内图 ↗', gdEcomo:'ecomo 车站信息',
    gdOperator:'运营商官网', gdDataSrc:'数据：ecomo-rakuraku（交通生态·移动财团）',
    tour:{ welcomeT:'欢迎来到 Mini JapanRail', welcomeB:'全日本列车的实时运行，尽在这一张 3D 地图上。点击列车即可跟随，点击车站查看时刻表。花 1 分钟了解主要功能吧。',
      clockT:'时钟与回放', clockB:'播放 / 暂停，或拖动时间轴回到一天中任意时刻；还能 0.5–32× 倍速回放，随时"回到现在"恢复实时。',
      searchT:'搜索', searchB:'按名称查找车站或线路（日文 / 中文 / 英文均可），选中后地图立即飞往对应位置。',
      tapT:'列车与车站', tapB:'点击任意列车：查看车种、下一站与速度，镜头会持续跟随；点击车站：查看时刻表与途经线路。',
      panelT:'侧栏面板', panelB:'路线搜索（输入起终点自动规划换乘方案）、图例，以及丰富的显示设置（语言 / 主题 / 底图 / 列车样式）。',
      hudT:'实时数据', hudB:'顶部实时显示当前在途列车数与今日总班次；点击站名区域可回到全国视图。',
      doneT:'准备完毕！', doneB:'现在就出发，去追一列正在飞驰的新干线吧。本引导随时可以在设置页最底部重播。',
      next:'下一步', back:'上一步', skip:'跳过引导', start:'开始探索', replay:'重播欢迎引导', doneToast:'引导完成！随时可在设置页底部重播' },
  },
  ja: {
    title:'ミニ日本鉄道', sub:'全国鉄道リアルタイムマップ', loading:'準備中…', live:'リアルタイム', follow:'追跡中', followStop:'追跡解除',
    searchT:'検索', searchPh:'駅 / 路線(日·中·EN)…', routeT:'経路検索', routeFrom:'出発駅', routeTo:'到着駅',
    tabRoute:'路線', aSearchPh:'駅 / 路線を検索…', badgeLive:'走行中', badgeToday:'本日', noMatch:'該当なし',
    filterT:'路線種別', legendT:'凡例', dayT:'運行日', dayAuto:'自動', setT:'設定', dataT:'データ', helpT:'ヘルプ', aboutT:'このサイトについて',
    about1:'ミニ日本鉄道 — 全国鉄道リアルタイム3Dマップ（列車走行位置・運行情報）。ローカル時刻表から新幹線・特急・在来線・地下鉄・路面電車 約 4,000 列の走行位置をブラウザ上でリアルタイムに再現。3D 地球投影・時刻表再生・経路検索に対応。', about2:'全国 600 以上の路線・8,900 以上の駅を収録。列車データは全国鉄道の計画時刻表で毎週自動更新。ベースマップは OpenFreeMap / 国土地理院などの公開地図サービスを利用しています。', about3:'個人の趣味プロジェクトです。データは学習・参考用です。', about4:'プライバシーポリシー',
    about5:'主な機能：リアルタイム列車位置・走行位置アニメーション / 3D 地球投影と 2D/3D 視点切替（ベクター地図の 3D 建物）/ 時刻表再生（0.5〜32倍速）/ 経路検索 / 駅検索と経由路線 / 運行日切替 / 路線種別フィルタ / 日・中・英 3 言語。', about6:'静的ページを見る：',
    about7:'駅配線図：ooep/jr-track（配線略図.net の配線図由来）、ライセンス CC BY 4.0。',
    sw1:'駅ラベル', sw2:'軌道グロー', sw3:'駅ドット', sw4:'背景タイル', sw5:'列車グロー', sw6:'異常列車コピー', sw7:'列車ホバーチップ', sw8:'駅舎ポリゴン', sw9:'出入口', sw10:'詳細軌道', sw12:'駅バッジ', sw13:'3D 列車モデル', sw14:'リアルタイム列車遅延', t3dNoGl:'このブラウザは WebGL2 非対応のため 3D 列車モデルは利用できません', t3dNoDev:'端末性能が不足のため 3D 列車モデルを無効化しました(設定でスイッチ確認可)', t3dDegraded:'3D 列車モデルの起動に失敗したため 2D アイコンへ戻しました。設定の 3D スイッチで再試行できます', t3dModelFail:'一部の 3D モデルの読み込みに失敗したため、該当列車は 2D アイコンで表示中です', dlyAgo:'インターネットから · データ {0} 分前', dlyLate:'遅延', cfoTitle:'車内状況', cfoLow:'空いている', cfoMid:'やや混雑', cfoHigh:'混雑', cfoAvg:'5日平均', cfoGreen:'グリーン車', cfoTemp:'車内温度', cfoAccess:'バリアフリー', cfoWheel:'車いす', cfoStroller:'ベビーカー', cfoWifi:'Wi-Fi', cfoToilet:'トイレ', cfoLuggage:'荷物置き', cfoWifiNote8000:'JR四国公式：8000系・8600系車両で無料Wi-Fiあり。8000系は一部車両のみ（リアルタイム情報ではありません）', cfoWifiNote2700:'JR四国公式：2700系・2600系車両で無料Wi-Fiあり（リアルタイム情報ではありません）', cfoWifiNoteML:'JR四国公式：快速マリンライナーはグリーン席・指定席のみ無料Wi-Fiあり（リアルタイム情報ではありません）', cfoCarsHint:'車両別の混雑度を表示', cfoCarTip:'{0}号車 {1}%',
    m3dRowL:'モデル', m3dBtn:'3Dモデルを見る', m3dHint:'ドラッグで回転・ホイール/2本指でズーム · 視点を選ぶと中央に戻ります', m3dLoadT:'モデルを読み込み中…', m3dNone:'この車種の3Dモデルはありません', m3dVpL:'視点', m3dMdL:'編成', m3dVp:['斜め','側面','正面','上面'], m3dMdAll:'全編成', m3dMdHead:'先頭車', m3dMdAuto:'自動回転', m3dDOp:'事業者', m3dDCars:'編成', m3dDLen:'編成長', m3dDDim:'車体', m3dDUnit:'両', m3dSaved:'スクリーンショットを保存しました',
    sw11:'パフォーマンス改善', sw11Note:'低ズームでは新幹線・特急のみ描画し、拡大するにつれ他の列車を段階的に追加',
    modeT:'列車表示', mode3d:'3D', modeIcon:'アイコン', modeCute:'かわいい',
    iconSetT:'アイコンセット', iSetDefault:'標準', iSetVector:'ベクター', iconSetNote:'「アイコン」モードのみ有効',
    baseT:'ベースマップ', bOfm:'ベクター', bPale:'淡色', bStd:'標準', bSat:'衛星',
    vTilt:'立体 3D',
    d1:'運行中列車', d2:'本日列車', d3:'運行日', d4:'路線 / 駅', d5:'時刻表構築', d6:'フレーム率',
    now:'現在に戻る', station:'駅', line:'路線', stops:'駅', transfers:'乗換', routeMile:'距離', routeNone:'連絡経路なし(駅名確認)',
    routeSame:'同一点', badStation:'駅が見つかりません', h1:'ドラッグ移動 · ホイール拡縮 · 右回転/傾き', h2:'列車クリック = 詳細 + 追跡 · 空白で解除',
    h3:'駅クリック = 経由路線', h4:'下部時計:一時停止 / 時間操作 / 0.5–32× 再生', h5:'駅名検索:日本語 / 中国語 / 英語(Tokyo, Shinjuku)',
    h6:'計画時刻表ベース(設定でリアルタイム遅延に対応)', next:'次駅', eta:'約', min:'分', dep:'発', arr:'着', status:'状態',
    stopsTitle:'停車駅', stopsCount:'駅', colStop:'駅', colArr:'着', colDep:'発', colPlat:'番線', vnToggle:'駅間隔表示を切替', platRefTitle:'路線別の番線参考',
    running:'運行中', dwelling:'停車中', speed:'速度', kmh:'km/h', estTag:'推定', estWhy:'この区間の所要時間が加減速の物理限界を下回るため、速度は推定値・位置は時刻表補間です', firstLast:'全区間', track:'路線 = 公式路線色', legendNote:'列車色 = 所属路線色',
    followBtn:'列車を追跡', locateBtn:'位置', stopFollowBtn:'追跡停止', tripId:'列車', viaLines:'経由路線',
    cplLabel:'併結', cplSplit:'{0}と併結、{1}で分割', cplJoin:'{1}で{0}と併結', cplView:'{0}を表示',
    wikiLabel:'列車百科', wikiEmpty:'百科データなし', wikiLoading:'百科データ読込中…', wikiFail:'百科データの読込に失敗しました',
    wikiRetry:'再試行', wikiSrc:'データ：ressha-wiki', wikiFull:'Wikipedia 記事を見る ↗', wikiOther:'他の車種',
    wikiNoLocal:'日本語版記事がないため他言語版を表示', wikiOper:'運行事業者',
    loadingSeg:'軌道網', loadingSta:'駅', loadingTm:'列車マップ', loadingTr:'時刻表', loaded:'完了', goLive:'準備完了 — 右上 リアルタイム で開始',
    dayFileNote:'時刻表', paused:'一時停止', liveMode:'リアルタイム', playMode:'再生', fps:'FPS',
    retry:'再試行', loadingIdx:'索引構築', loadingPr:'時刻表解析', adapt:'省電力モード:低FPSのため列車グローをOFF', cacheOn:'オフラインキャッシュ有効', failMsg:'読み込みに失敗しました。ネットワークを確認してもう一度お試しください', smapSkip:'回線が遅いため、公式補完路線は今回はスキップ',
    tabGuide:'ガイド', gdLoading:'ガイド読込中…', gdEmpty:'この駅の設備情報はまだありません',
    muT:'発車メロディ', muBack:'時刻表に戻る', muNone:'この駅に収録された発車メロディはありません', muNoAudio:'音源未収録', muLoad:'メロディデータ読込中…', muFail:'メロディデータの取得に失敗しました', muRetry:'再試行', muOther:'その他', muAll:'すべて', muCount:'{0}曲', muCountOne:'1曲', muAuto:'連続', muPrev:'前のメロディ', muNext:'次のメロディ', muSeek:'再生位置を調整', muPlayFail:'音声の再生に失敗しました', muPause:'一時停止', muResume:'再生',
    gdBasic:'基本情報', gdWheelchair:'車椅子での移動', gdToilets:'トイレ', gdPlatform:'ホーム・ドア',
    gdFloorPlan:'構内図', gdLinks:'リンク', gdAddress:'所在地', gdTel:'連絡先', gdOpened:'開業',
    gdTrackDiagram:'配線図',
    gdInside:'改札内', gdOutside:'改札外', gdSeeFp:'公式構内図を見る ↗', gdEcomo:'ecomo 駅情報',
    gdOperator:'事業者サイト', gdDataSrc:'データ：ecomo-rakuraku（交通エコロジー・モビリティ財団）',
    tour:{ welcomeT:'ミニ日本鉄道へようこそ', welcomeB:'日本全国の列車の動きを、3D マップでリアルタイムに再現。列車をタップすると追いかけ、駅をタップすると時刻表が見られます。主な機能を 1 分ほどでご案内します。',
      clockT:'時計と再生', clockB:'再生 / 一時停止、時間バーをドラッグすれば好きな時刻へ。0.5〜32 倍速の再生や「現在に戻る」にも対応しています。',
      searchT:'検索', searchB:'駅や路線を名前で探せます（日本語 / 中文 / English）。選ぶと地図がその場所へすぐ移動します。',
      tapT:'列車と駅', tapB:'列車をクリック：種別・次駅・速度を表示してカメラが追跡します。駅をクリック：時刻表と経由路線を表示します。',
      panelT:'サイドパネル', panelB:'経路検索（出発・到着駅で乗換案内）、凡例、そして豊富な表示設定（言語 / テーマ / 背景 / 列車スタイル）。',
      hudT:'リアルタイムデータ', hudB:'上部には現在の走行列車数と本日の便数を表示。ブランド部分をクリックすると全国表示に戻ります。',
      doneT:'準備完了！', doneB:'さあ、走り抜ける新幹線を追いかけてみましょう。このツアーは設定ページの最下部からいつでも再生できます。',
      next:'次へ', back:'戻る', skip:'スキップ', start:'はじめる', replay:'ウェルカムツアーを再生', doneToast:'ツアー完了！設定ページの最下部からいつでも再生できます' },
  },
  en: {
    title:'Mini JapanRail', sub:'Japan Train Live Map', loading:'Preparing…', live:'Live', follow:'Following', followStop:'Stop follow',
    searchT:'Search', searchPh:'Station / Line (JA·ZH·EN)…', routeT:'Route search', routeFrom:'From', routeTo:'To',
    tabRoute:'Route', aSearchPh:'Search station / line…', badgeLive:'Live', badgeToday:'Today', noMatch:'No matches',
    filterT:'Line types', legendT:'Legend', dayT:'Service day', dayAuto:'Auto', setT:'Settings', dataT:'Data', helpT:'Help', aboutT:'About',
    about1:'Mini JapanRail — a real-time 3D map of all Japan railways (train live positions). Driven by local timetables, it animates the positions of ~4,000 Shinkansen, limited express, local, subway and tram trains, with 3D globe projection, timetable replay and route search.', about2:'Covers 600+ railway lines and 8,900+ stations. Train data comes from scheduled timetables for all Japan railways, auto-refreshed weekly; basemaps are served by public map services such as OpenFreeMap and GSI Japan.', about3:'A personal hobby project — data provided for reference only.', about4:'Privacy Policy',
    about5:'Key features: live train positions / 3D globe projection with 2D/3D view toggle (extruded buildings on the vector basemap) / timetable replay (0.5–32×) / route search / station lookup and its lines / service-day switch / line-type filter / Japanese, Chinese and English UI.', about6:'Browse static pages:',
    about7:'Station track diagrams: ooep/jr-track (derived from haisenryakuzu.net diagrams), license CC BY 4.0.',
    sw1:'Station labels', sw2:'Track glow', sw3:'Station dots', sw4:'Basemap tiles', sw5:'Train glow', sw6:'Copy off-rail trains', sw7:'Train hover tooltip', sw8:'Station footprint', sw9:'Station exits', sw10:'Detailed tracks', sw12:'Station badges', sw13:'3D train models', sw14:'Live train delays', t3dNoGl:'WebGL2 is not supported in this browser, so 3D train models are unavailable', t3dNoDev:'3D train models are disabled on this device due to limited performance (see the switch in Settings)', t3dDegraded:'3D trains failed to start this time; falling back to 2D icons. Re-enable the 3D switch in Settings to retry.', t3dModelFail:'Some 3D models failed to load; those trains are shown as 2D icons for now', dlyAgo:'from web · data {0} min ago', dlyLate:'delayed', cfoTitle:'Onboard conditions', cfoLow:'Roomy', cfoMid:'Busy', cfoHigh:'Crowded', cfoAvg:'5-day avg', cfoGreen:'Green car', cfoTemp:'Car temp', cfoAccess:'Accessible', cfoWheel:'wheelchair', cfoStroller:'stroller', cfoWifi:'Wi-Fi', cfoToilet:'toilet', cfoLuggage:'luggage', cfoWifiNote8000:'JR Shikoku: free Wi-Fi on 8000/8600 series trains; some 8000-series cars only (not live data)', cfoWifiNote2700:'JR Shikoku: free Wi-Fi on 2700/2600 series trains (not live data)', cfoWifiNoteML:'JR Shikoku: Marine Liner offers free Wi-Fi in green cars and reserved seats only (not live data)', cfoCarsHint:'Tap for per-car crowding', cfoCarTip:'Car {0}: {1}%',
    m3dRowL:'Model', m3dBtn:'View 3D model', m3dHint:'Drag to rotate · Scroll/pinch to zoom · Picking a view re-centers', m3dLoadT:'Loading model…', m3dNone:'No 3D model for this type', m3dVpL:'View', m3dMdL:'Consist', m3dVp:['Diagonal','Side','Front','Top'], m3dMdAll:'Full', m3dMdHead:'Head car', m3dMdAuto:'Auto-rotate', m3dDOp:'Operator', m3dDCars:'Cars', m3dDLen:'Length', m3dDDim:'Car', m3dDUnit:' cars', m3dSaved:'Screenshot saved',
    sw11:'Performance boost', sw11Note:'Only Shinkansen and limited express are drawn at low zoom; other trains are added progressively as you zoom in',
    modeT:'Train display', mode3d:'3D', modeIcon:'Icon', modeCute:'Cute',
    iconSetT:'Icon set', iSetDefault:'Default', iSetVector:'Vector', iconSetNote:'Applies to "Icon" mode only',
    baseT:'Basemap', bOfm:'Vector', bPale:'Pale', bStd:'Standard', bSat:'Satellite',
    vTilt:'3D',
    d1:'Active trains', d2:'Trips today', d3:'Service day', d4:'Lines / Stations', d5:'Timetable built', d6:'FPS',
    now:'Now', station:'Station', line:'Line', stops:'stops', transfers:'transfers', routeMile:'Distance', routeNone:'No connected route (check names)',
    routeSame:'Same stations', badStation:'Station not found', h1:'Drag to pan · Scroll to zoom · Right-drag rotate/tilt', h2:'Click train = detail + follow · Blank = cancel',
    h3:'Click station = its lines', h4:'Bottom clock: pause / scrub / 0.5–32× replay', h5:'Search stations: Japanese / Chinese / English (Tokyo, Shinjuku)',
    h6:'Scheduled timetables, optional live delays', next:'Next', eta:'~', min:'min', dep:'dep', arr:'arr', status:'Status',
    stopsTitle:'Stops', stopsCount:'stops', colStop:'Station', colArr:'Arr', colDep:'Dep', colPlat:'Platform', vnToggle:'Toggle segment intervals', platRefTitle:'Platforms by line',
    running:'Running', dwelling:'At station', speed:'Speed', kmh:'km/h', estTag:'est.', estWhy:'Segment time is below the physical accel/braking limit; speed is estimated and position follows the timetable', firstLast:'Route', track:'Track = official line color', legendNote:'Train color = line color',
    followBtn:'Follow train', locateBtn:'Locate', stopFollowBtn:'Stop follow', tripId:'Trip', viaLines:'Lines',
    cplLabel:'Coupled', cplSplit:'Coupled w/ {0}, splits at {1}', cplJoin:'Couples w/ {0} at {1}', cplView:'View {0}',
    wikiLabel:'Train encyclopedia', wikiEmpty:'No encyclopedia data', wikiLoading:'Loading encyclopedia…', wikiFail:'Failed to load encyclopedia',
    wikiRetry:'Retry', wikiSrc:'Data: ressha-wiki', wikiFull:'View Wikipedia article ↗', wikiOther:'Other models',
    wikiNoLocal:'No Japanese article — showing another language', wikiOper:'Operator',
    loadingSeg:'Track network', loadingSta:'Stations', loadingTm:'Trip map', loadingTr:'Timetable', loaded:'done', goLive:'Ready — tap Live top-right',
    dayFileNote:'Timetable', paused:'Paused', liveMode:'Live', playMode:'Replay', fps:'FPS',
    retry:'Retry', loadingIdx:'Building index', loadingPr:'Parsing timetable', adapt:'Performance mode: low FPS, train glow off', cacheOn:'Offline cache enabled', failMsg:'Failed to load. Check your network and retry.', smapSkip:'Slow network: official extra lines skipped this time',
    tabGuide:'Guide', gdLoading:'Loading guide…', gdEmpty:'No facility info for this station yet',
    muT:'Departure melody', muBack:'Back to timetable', muNone:'No departure melody recorded for this station', muNoAudio:'No audio', muLoad:'Loading melody data…', muFail:'Failed to load melody data', muRetry:'Retry', muOther:'Others', muAll:'All', muCount:'{0} tracks', muCountOne:'1 track', muAuto:'Auto', muPrev:'Previous melody', muNext:'Next melody', muSeek:'Seek playback position', muPlayFail:'Playback failed, please retry', muPause:'Pause', muResume:'Play',
    gdBasic:'Basic info', gdWheelchair:'Barrier-free access', gdToilets:'Toilets', gdPlatform:'Platform / doors',
    gdFloorPlan:'Station map', gdLinks:'Links', gdAddress:'Address', gdTel:'Phone', gdOpened:'Opened',
    gdTrackDiagram:'Track diagram',
    gdInside:'Inside gates', gdOutside:'Outside gates', gdSeeFp:'Official station map ↗', gdEcomo:'ecomo station info',
    gdOperator:'Operator site', gdDataSrc:'Data: ecomo-rakuraku (Japan Traffic Ecology & Mobility Foundation)',
    tour:{ welcomeT:'Welcome to Mini JapanRail', welcomeB:'Every train across Japan, live on one 3D map. Tap a train to follow it, tap a station for its timetable. A quick 1-minute tour of the main features.',
      clockT:'Clock & replay', clockB:'Play / pause, or drag the timeline to any moment of the day. Replay at 0.5–32× and jump back to live anytime.',
      searchT:'Search', searchB:'Find any station or line by name — Japanese, Chinese or English. Pick one and the map flies right there.',
      tapT:'Trains & stations', tapB:'Click a train for its type, next stop and speed — the camera follows along. Click a station for timetables and its lines.',
      panelT:'Side panel', panelB:'Route search (origin & destination with transfer plans), the legend, and rich display settings (language / theme / basemap / train style).',
      hudT:'Live stats', hudB:"Trains currently running and today's total trips, shown up top. Click the brand to return to the nationwide view.",
      doneT:"You're all set!", doneB:'Go chase a Shinkansen. You can replay this tour anytime from the bottom of the Settings page.',
      next:'Next', back:'Back', skip:'Skip tour', start:"Let's go", replay:'Replay welcome tour', doneToast:'Tour done! Replay it anytime from the bottom of Settings' },
  },
};
let lang = localStorage.getItem('mjr3d_lang') || (['ja','en'].includes(navigator.language?.slice(0,2)) ? navigator.language.slice(0,2) : 'zh');
if (!I18N[lang]) lang = 'zh';
const T = () => I18N[lang];

/* ---------------- DOM ---------------- */
const $ = id => document.getElementById(id);
const tipEl = $('tip'), sideEl = $('side'), clockEl = $('clock'), detailEl = $('detail'), trPickEl = $('trPick');
const searchEl = $('search'), sugEl = $('sug'), sliderEl = $('cSlider'), cTimeEl = $('cTime'), cDayEl = $('cDay');
const trTagEl = $('trTag');
const toastEl = $('toast');
function toast(s, ms = 2400) { toastEl.textContent = s; toastEl.classList.add('show'); clearTimeout(toast._t); toast._t = setTimeout(() => { toastEl.classList.remove('show'); }, ms); }
function setStatus(s) { /* 状态提示条已移除,保留空函数兼容调用 */ }
const pad = n => String(n).padStart(2, '0');
/* 防抖/节流工具 */
function debounce(fn, ms) { let t; return function(...a) { clearTimeout(t); t = setTimeout(() => fn.apply(this, a), ms); }; }
function throttle(fn, ms) { let last = 0, timer; return function(...a) { const now = performance.now(); if (now - last >= ms) { last = now; fn.apply(this, a); } else { clearTimeout(timer); timer = setTimeout(() => { last = performance.now(); fn.apply(this, a); }, ms - (now - last)); } }; }

/* ---------------- SVG 图标常量（线性风格） ---------------- */
const ICO = {
  play: '<svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor"><path d="M7 5.5v13a.8.8 0 0 0 1.22.68l10.6-6.5a.8.8 0 0 0 0-1.36L8.22 4.82A.8.8 0 0 0 7 5.5z"/></svg>',
  pause: '<svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor"><path d="M7.5 5h3a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1h-3a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1zm6 0h3a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1h-3a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z"/></svg>',
  menu: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 7h16M4 12h16M4 17h10"/></svg>',
  close: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>',
  loc: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3"/></svg>',
  follow: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8.5"/><path d="M12 3.5a8.5 8.5 0 0 1 8.5 8.5c-3.6 0-6.5 1.2-6.5 3.5 0 1.5 1 2.6 2.5 3.3A8.5 8.5 0 1 1 12 3.5z"/></svg>',
  stop: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><rect x="4.5" y="4.5" width="15" height="15" rx="2"/></svg>',
  retry: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M20 12a8 8 0 1 1-2.34-5.66M20 4v4h-4"/></svg>',
  arrow: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12h14M13 6l6 6-6 6"/></svg>',
  train: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 15h16M5 15l1.5-6A2 2 0 0 1 8.4 7.5h7.2a2 2 0 0 1 1.9 1.5L19 15M7 18.5h.01M17 18.5h.01"/><circle cx="8" cy="18.5" r="1"/><circle cx="16" cy="18.5" r="1"/></svg>',
  /* 舒适度 chip 小图标:线性取自 Lucide(ISC),婴儿车/轮椅 Lucide 没有,
     用 MDI(Apache-2.0)的填充版补齐。尺寸由 CSS 统一压到 13px */
  cfoTemp: '<svg class="ci" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M14 4v10.54a4 4 0 1 1-4 0V4a2 2 0 0 1 4 0Z"/></svg>',
  cfoToilet: '<svg class="ci" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M7 12h13a1 1 0 0 1 1 1 5 5 0 0 1-5 5h-.598a.5.5 0 0 0-.424.765l1.544 2.47a.5.5 0 0 1-.424.765H5.402a.5.5 0 0 1-.424-.765L7 18"/><path d="M8 18a5 5 0 0 1-5-5V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v8"/></svg>',
  cfoWifi: '<svg class="ci" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h.01"/><path d="M2 8.82a15 15 0 0 1 20 0"/><path d="M5 12.859a10 10 0 0 1 14 0"/><path d="M8.5 16.429a5 5 0 0 1 7 0"/></svg>',
  cfoLuggage: '<svg class="ci" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M6 20a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2"/><path d="M8 18V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v14"/><path d="M10 20h4"/><circle cx="16" cy="20" r="2"/><circle cx="8" cy="20" r="2"/></svg>',
  cfoStroller: '<svg class="ci" viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M13,2V10H21A8,8 0 0,0 13,2M19.32,15.89C20.37,14.54 21,12.84 21,11H6.44L5.5,9H2V11H4.22C4.22,11 6.11,15.07 6.34,15.42C5.24,16 4.5,17.17 4.5,18.5A3.5,3.5 0 0,0 8,22C9.76,22 11.22,20.7 11.46,19H13.54C13.78,20.7 15.24,22 17,22A3.5,3.5 0 0,0 20.5,18.5C20.5,17.46 20.04,16.53 19.32,15.89M8,20A1.5,1.5 0 0,1 6.5,18.5A1.5,1.5 0 0,1 8,17A1.5,1.5 0 0,1 9.5,18.5A1.5,1.5 0 0,1 8,20M17,20A1.5,1.5 0 0,1 15.5,18.5A1.5,1.5 0 0,1 17,17A1.5,1.5 0 0,1 18.5,18.5A1.5,1.5 0 0,1 17,20Z"/></svg>',
  cfoWheel: '<svg class="ci" viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M8.5 4A2 2 0 0 1 6.5 6A2 2 0 0 1 4.5 4A2 2 0 0 1 6.5 2A2 2 0 0 1 8.5 4M5 7C3.89 7 3 7.89 3 9V15H5V22H8.61A7 7 0 0 1 6.5 17A7 7 0 0 1 10 10.95V9C10 7.89 9.11 7 8 7M13 8V16H18.5L21.2 19.6L22.8 18.4L19.5 14H15V8M12 12.23A5 5 0 0 0 8.5 17A5 5 0 0 0 13.5 22A5 5 0 0 0 18.5 17H16.5A3 3 0 0 1 13.5 20A3 3 0 0 1 10.5 17A3 3 0 0 1 12 14.41Z"/></svg>',
};

/* ---------------- 全局状态 ---------------- */
/* 老旧设备降载开关(由 <head> 内联脚本判定;false 时仅保留对全设备无害的全局优化,行为与旧版一致) */
const PERF_LOW = !!window.__PERF_LOW;
/* 移动端判定:高分屏手机 DPR 3,原先按原生 DPR 渲染,像素数是 DPR2 的 2.25 倍 ——
   填充率/带宽/发热的首要来源。仅用于移动端专属降载(分辨率钳 2×、预取减半),
   桌面行为不变。低端移动设备已在 <head> 内联脚本判为 PERF_LOW,走更激进档。 */
const IS_MOBILE = /Mobi|Android|iPhone|iPad|iPod/i.test(navigator.userAgent || '');
let segFC = null, staFC = null, tmaps = null, PLATMAP = null;
/* 官方权威站坐标/区间折线映射 (station_map.json v2, 官方几何构建):
   tmap_stops[t] = 每车次每站 [lng,lat](与 tmaps[t].s_jas 等长等序),
   tmap_lids[t] = 每区间官方线段 ID(符号=方向), segments[id] = 官方折线坐标 */
let stationMap = null;
let stationMapPromise = null; /* boot 期并行发起、不阻塞首帧的 station_map 加载承诺 */
let segIndex = null, edgeInfo = null, adj = null, stationCoord = null, stationCoordLine = null;
/* 按线站台停点表(2026-11-07):仅「几何末端越过站台」的修剪类,tmap|到站站序 -> [lng,lat]。
   由 scripts/build_stop_platforms.py 生成;数据周更后需重建(tmap id 会变)。 */
let STOP_PLAT = null;
/* 2026-11-07 按线站台锚点(東京/両国):line|station -> [lng,lat];只覆盖平台数据可靠的线,
   东日本大站上层层(JR东海道/东北/新干线)平台数据缺失,不在此表。 */
let STOP_LINE = null;
let LINES_MAP = {};
let lineColor = new Map(), lineKind = new Map(), stationLines = new Map();
let tripList = [], activeList = [], visibleCount = 0, totalTripsToday = 0;
let tripsByStation = new Map();
/* 时刻表分片状态：mode='shards' 时 tripList 只含当前/下一 30 分钟窗口的班次；
   mode='full' 为旧的全日模式（manifest 缺失、分片加载/解析失败时的兜底）。 */
let ttState = null, ttLoading = false, ttFullLoading = null, ttDayReq = null;
/* 断网/连续失败退避：tick 每帧都会尝试切窗口与预取；失败若不留退避，
   会以 60fps 反复打分片 + 全日兜底（实测断网 5s 891 次请求）。 */
const TT_RETRY_MS = 15000;
let ttRetryAt = 0, ttRetryBucket = -1, ttPrefetchRetryAt = 0;
/* 分片模式下车站时刻表按需取数：下载一次当日原始压缩班次（与旧端点是同一文件），
   只解析「途经该站」的班次，避免为了开一个站牌把 9 万班次全部构建几何/索引。
   解析结果按站缓存（LRU 8 站），换日时整体失效。 */
let ttRaw = null, ttRawBit = 0, ttRawP = null, ttStopNames = null;
let stationTripsCache = new Map(), stationTripsMiss = new Set();
/* 渐进式站牌：整包到达前，先用当前窗口已解析的 tripList 把「当前时段」画出来，
   整包解析完成后再换成全日数据。只存当前打开的这一站，换站/完成后即清空。 */
const stationPartialCache = new Map();
const STATION_TRIPS_MAX = 8;
/* 极端晚点定向补片状态（见 ttRescueDelayed）：按延误 feed 的 generation 复用，
   换日/回退全量时清空。 */
const TT_RESCUE_MAX_SHARDS = 6;   /* 每次 feed 最多补几个分片，防止大面积晚点狂拉 */
let ttRescueBusy = false, ttRescueGen = '', ttRescueFetches = 0;
let ttRescueIndexing = false;  /* 补片后重建日索引期间，防止 delayOnDayRebuild 再次进入补片 */
const ttRescueTried = new Set();
function ttClearStationCache() {
  stationTripsCache.clear(); stationTripsMiss.clear();
  stationPartialCache.clear();
  ttRaw = null; ttRawBit = 0; ttRawP = null; ttStopNames = null;
  ttRescueTried.clear(); ttRescueGen = ''; ttRescueFetches = 0;
}
function ttStopNameSets() {
  if (ttStopNames) return ttStopNames;
  const m = new Map();
  for (const k in tmaps) {
    const tm = tmaps[k], s = new Set(), arr = tm.s_jas || [];
    for (let i = 0; i < arr.length; i++) s.add(normName(arr[i]));
    m.set(+k, s);
  }
  ttStopNames = m;
  return m;
}
function ttRawForDay() {
  const bit = dayBit;
  if (ttRaw && ttRawBit === bit) return Promise.resolve(ttRaw);
  if (ttRawP && ttRawP.bit === bit) return ttRawP.p;
  const p = (async () => {
    const json = await fetchJSONWithCache(trainFileUrl(bit), 'loadingTr', 7);
    if (dayBit !== bit) return null;
    ttRaw = json; ttRawBit = bit; ttStopNames = null;
    return json;
  })();
  const rec = { bit, p };
  ttRawP = rec;
  p.catch(() => {}).then(() => { if (ttRawP === rec) ttRawP = null; });
  return p;
}
/* 解析某站全日班次。返回实际使用的站名 key（可能经 STATION_ALIAS 兜底）。 */
async function ttLoadStationTrips(station) {
  const nk0 = normName(station);
  if (stationTripsCache.has(nk0) || stationTripsMiss.has(nk0)) return nk0;
  const bit = dayBit;
  const json = await ttRawForDay();
  if (!json || dayBit !== bit) return null;
  const sets = ttStopNameSets();
  const hasAny = k => {
    const T = json.T || [];
    for (let i = 0; i < T.length; i++) {
      const s = sets.get(T[i].t);
      if (s && s.has(k)) return true;
    }
    return false;
  };
  let nk = nk0;
  if (!hasAny(nk) && STATION_ALIAS[nk]) nk = STATION_ALIAS[nk];
  const list = [], live = new Map();
  if (tripList) for (const t of tripList) if (t.tid) live.set(t.tid, t);
  const T = json.T || [];
  for (let i = 0; i < T.length; i++) {
    const rec = T[i], s = sets.get(rec.t);
    if (!s || !s.has(nk)) continue;
    const t = parseTrip(rec);
    if (!t) continue;
    const lt = live.get(t.tid);
    if (lt && lt.dly) t.dly = lt.dly; /* 站牌延误徽标：沿用当前在线班次已同步的晚点 */
    list.push(t);
  }
  if (dayBit !== bit) return null;
  if (list.length) {
    stationTripsCache.set(nk, list);
    while (stationTripsCache.size > STATION_TRIPS_MAX) {
      stationTripsCache.delete(stationTripsCache.keys().next().value);
    }
  } else {
    stationTripsMiss.add(nk);
  }
  return nk;
}
/* 渐进式站牌用：直接从当前窗口的 tripList（已解析，带几何/站序）挑出途经本站的班次。
   分片模式下 tripList 只覆盖当前+下一窗口，所以这里拿到的是「当前时段」而非全日。
   站名兜底与 ttLoadStationTrips 一致：先按原名找，找不到再试 STATION_ALIAS。 */
function stationWindowTrips(station) {
  const nk0 = normName(station);
  const pick = k => {
    const out = [];
    for (let i = 0; i < tripList.length; i++) {
      const t = tripList[i];
      if (!t || !t.N || t.bad) continue;
      const jn = t.jasN;
      for (let j = 0; j < jn.length; j++) if (jn[j] === k) { out.push(t); break; }
    }
    return out;
  };
  let nk = nk0, list = pick(nk);
  if (!list.length && STATION_ALIAS[nk0]) {
    const a = STATION_ALIAS[nk0], la = pick(a);
    if (la.length) { nk = a; list = la; }
  }
  return { nk, list };
}
let searchIndex = [], lineIndex = [];
let NAME_I18N = null;
let map = null, trainsLayer = null, dataReady = false, liveOn = false, booting = false;
let clockMode = 'live', paused = false, speed = 1, simEpoch = 0, wallT0 = 0;
let dayMode = 'auto', dayBit = 1, dayBitAuto = 1;
let followTrip = null, selKind = Object.fromEntries(KINDS.map(k => [k, true]));
let fps = 0, lastFrameT = 0, rafId = 0, frameC = 0; /* frameC:列车顶点隔帧重建的帧计数 */
let glowAutoOff = false, lowFpsN = 0, frameSkip = false, adaptToastDone = false, followNullT = 0;
let lastRenderM = -1, lastRenderList = null, lastRenderDay = null; /* 上次重建时的时刻/数据档:暂停拖时间轴或分片切窗后都必须重绘 */
const hasWebgl2 = (() => { try { return !!document.createElement('canvas').getContext('webgl2'); } catch { return false; } })();

/* ---------------- 诊断错误环:安全入环 ----------------
   环体为 window.__errs(index.html 定义,FIFO 上限 300),诊断面板经 __dbg()/__m3dState() 读取,
   此处不改变面板 UI,只收敛入环方式。两个已实测的故障:
   1) MAP 瓦片错误不去重:故障期 4.1 条/秒,约 73 秒填满 300 条,把 CTX 等关键错误挤出;
   2) __pushErr 定义在 index.html、模块之前,一旦缺失/抛异常,会沿 webgl 自愈的 catch 传播,
      把 setTimeout(readd,400/800/2400) 重试链整体抛掉,3D 列车永久不恢复。
   因此所有错误记录都走下面的安全入口:记录失败只静默降级,绝不影响业务与自愈。 */
const ERR_RING_MAX = 300;      /* 与 index.html __pushErr 的上限一致 */
const ERR_MAP_CAP = 120;       /* MAP 类在环内最多占用条数,为 CTX/REJ/CERR 保留名额 */
const ERR_MAP_WINDOW = 10000;  /* 同一 MAP 错误(URL)的去重窗口 ms */
const errMapState = new Map(); /* key -> { t0:窗口起点ms, n:窗口内出现次数 } */
function errRingPush(entry) {
  try {
    const arr = window.__errs;
    if (!Array.isArray(arr)) return;
    arr.push(entry);
    if (arr.length > ERR_RING_MAX) {
      /* 裁剪优先淘汰最旧 MAP 条,避免盲目 shift 把 CTX 等关键错误挤掉 */
      let idx = -1;
      for (let i = 0; i < arr.length; i++) { if (typeof arr[i] === 'string' && arr[i].slice(0, 4) === 'MAP ') { idx = i; break; } }
      if (idx >= 0) arr.splice(idx, 1); else arr.shift();
    }
  } catch (e) { /* 静默降级 */ }
}
function pushMapErr(msg) {
  try {
    const now = Date.now();
    const key = String(msg).slice(0, 200);
    const st = errMapState.get(key);
    if (st && now - st.t0 < ERR_MAP_WINDOW) { st.n++; return; } /* 窗口内同一 URL 只入环一条 */
    const prevN = st ? st.n : 0; /* 上一窗口累计次数,以 ×N 聚合计数带入新条目 */
    errMapState.set(key, { t0: now, n: 1 });
    if (errMapState.size > 400) { for (const [k, v] of errMapState) if (now - v.t0 > 60000) errMapState.delete(k); }
    const arr = window.__errs;
    if (Array.isArray(arr)) {
      let mapN = 0, firstMap = -1;
      for (let i = 0; i < arr.length; i++) if (typeof arr[i] === 'string' && arr[i].slice(0, 4) === 'MAP ') { if (firstMap < 0) firstMap = i; mapN++; }
      if (mapN >= ERR_MAP_CAP && firstMap >= 0) arr.splice(firstMap, 1); /* 超配额先淘汰最旧 MAP,不挤 CTX */
    }
    errRingPush('MAP ' + (prevN > 1 ? '\u00d7' + prevN + ' ' : '') + key);
  } catch (e) { /* 静默降级 */ }
}
function pushCtxErr(msg) { errRingPush('CTX ' + String(msg).slice(0, 160)); }
function pushErrSafe(s) {
  try {
    const str = String(s == null ? '' : s).slice(0, 500);
    if (typeof window.__pushErr === 'function') {
      try { window.__pushErr(str); return; } catch (e) { /* 异常则改走本地等价入环 */ }
    }
    errRingPush(str); /* __pushErr 缺失时的兜底:同规格 FIFO 300 */
  } catch (e) { /* 静默降级 */ }
}

/* ---------------- 时间 ---------------- */
function jstDateParts(ms) { const d = new Date(ms + JST); return { y: d.getUTCFullYear(), m: d.getUTCMonth()+1, d: d.getUTCDate(), wd: d.getUTCDay(), key: d.toISOString().slice(0,10) }; }
function bitOfDate(ms) {
  const p = jstDateParts(ms);
  if (HOLIDAYS.has(p.key)) return 4;
  return (p.wd >= 1 && p.wd <= 5) ? 1 : (p.wd === 6 ? 2 : 4);
}
/* ---- 服务日口径(04:00 切日) ----
   铁路惯例:04:00 前的凌晨段属于「前一天」的运营日。数据生成器已按此口径烘焙
   (「日期按始发站发车日判定,跨零点的凌晨段属于前一天」),站点渲染层选日型文件
   时也必须用服务日而非日历日,否则 00:00–04:00 窗口内:
     ① 前一日跨零点班次(如周六 00:02 仍在开的平日车)被按新日历日错杀 → 消失;
     ② 新日历日的班次被提前 24h 显示 → 幽灵车。
   口径纪律(两套口径并存,比较必须同口径,不可直接互比):
     feed.date / jstDateParts(ms).key = 日历日 —— 实时数据源按「今天」配对;
     dayBit / serviceBitOf(ms) / serviceKeyOf(ms) = 服务日 —— 日型文件选择/时钟 chip/站牌。
   延误/舒适度门禁:日期子句以日历日对日历日(feed.date ↔ jstDateParts(Date.now()).key);
   日型子句左右两侧都必须是服务日 —— dayBit 已是服务日,故与 serviceBitOf(simNow()) 比,
   不可与 bitOfDate(日历日) 比,否则窗口内恒 FAIL(见 delayApplyData)。 */
const SVC_DAY_OFF = 14400000; /* 04:00 = 4h */
function serviceBitOf(ms) { return bitOfDate(ms - SVC_DAY_OFF); }
function serviceKeyOf(ms) { return jstDateParts(ms - SVC_DAY_OFF).key; }
/* ---- 运転日(具体日期)互斥 ----
   源数据把同一列车拆成基本/延伸两条且 rday 都是 7 时(サンライズ瀬戸 東京→高松 /
   →琴平)，仅靠 r 位掩码无法区分。构建期按 data/service_calendar.json 烘焙：
     d = 仅这些日期开行(延伸)  x = 除这些日期外开行(基本)
   日期按「始发站发车日」判定，跨零点的凌晨段属于前一天。 */
function tripRunsOn(t, key) { return (!t.rd || t.rd.has(key)) && !(t.rx && t.rx.has(key)); }
function svcKeyBack(baseMs, back) { return jstDateParts(baseMs - back * 86400000).key; }
/* 日级视图(日索引/车站牌)：本日或前一日跨零点尾部任一开行即纳入，帧内再精判 */
function tripRunsForDate(t, baseMs) {
  if (!t.rd && !t.rx) return true;
  return tripRunsOn(t, svcKeyBack(baseMs, 0)) ||
    (t.w1 > 1440 && tripRunsOn(t, svcKeyBack(baseMs, 1)));
}
/* 帧内精判：M2 是 windowShift 后的班次分钟(>=1440 即前一服务日发车的跨零点实例) */
function tripRunsAtM(t, M2, baseMs) {
  if (!t.rd && !t.rx) return true;
  const ms = baseMs === undefined ? simNow() : baseMs;
  /* 跨零点尾段：M2>=1440 一定属前一日；有延误时 M2 会被折算到 1440 以下，
     改用墙上时钟(仍早于发车时刻)判定，否则午夜后延误班次会按当日 d/x 误杀 */
  const prev = M2 >= 1440 || (t.w1 > 1440 && minOfDay(ms) < t.w0);
  return tripRunsOn(t, svcKeyBack(ms, prev ? 1 : 0));
}
function minOfDay(ms) { return (((ms + JST) % 86400000) / 60000); }
function simNow() {
  if (clockMode === 'live') return Date.now() + 0; // 返回 UTC epoch;JST 由 minOfDay 处理
  return paused ? simEpoch : simEpoch + (Date.now() - wallT0) * speed;
}
function curMin() { return minOfDay(simNow()); }
function fmtHMS(min) { min = ((min % 1440) + 1440) % 1440; const h = Math.floor(min / 60), m = Math.floor(min % 60), s = Math.floor((min * 60) % 60); return pad(h) + ':' + pad(m) + ':' + pad(s); }
function fmtHm(min) { min = ((Math.round(min) % 1440) + 1440) % 1440; return pad(Math.floor(min / 60)) + ':' + pad(min % 60 | 0); }
function doPlay() { if (clockMode === 'live') { enterManual(curMin()); } paused = false; $('btnPlay').innerHTML = ICO.play; syncSim(); syncLiveDot(); }
function doPause() {
  if (clockMode === 'live') enterManual(curMin());
  /* 必须先在 paused=false 时取 simNow(),否则 simNow() 走 paused 分支直接返回旧 simEpoch,
     导致倍速播放后暂停→继续,时间跳回手动拖条的旧位置 */
  const now = simNow();
  paused = true;
  simEpoch = now;
  $('btnPlay').innerHTML = ICO.play;
  syncLiveDot();
}
function doResume() { paused = false; wallT0 = Date.now(); $('btnPlay').innerHTML = ICO.pause; syncLiveDot(); }
function enterManual(min) { clockMode = 'manual'; simEpoch = simDateBase() + min * 60000; wallT0 = Date.now(); }
function simDateBase() { const p = jstDateParts(simNow()); return Date.UTC(p.y, p.m - 1, p.d) - JST; }
function doNow() { clockMode = 'live'; paused = false; $('btnPlay').innerHTML = ICO.pause; syncLiveDot(); }
function syncSim() { if (clockMode === 'manual' && !paused) { simEpoch = simNow(); wallT0 = Date.now(); } }

/* ---------------- 数据加载(带进度 + IndexedDB 缓存) ---------------- */
const loaderMsg = $('lMsg'), lPctEl = $('lPct');

/* ---- 加载动画:2×2 列车车头马赛克拼图(启动即显示) ----
   4 格固定显示原图的四个角:0左上 1右上 2左下 3右下;
   素材用 train_icons_atlas 里的像素列车车头,图集就绪后填充,
   加载期间每隔 700ms 随机把 4 格中的一格换成另一列车的同一角。 */
const lgi = $('lgi'), lmos = $('lmosaic');
const LMQ = lmos ? [0, 1, 2, 3].map(i => lmos.children[i]) : [];
let lmTim = null, lmCur = [-1, -1, -1, -1], lmPool = null;
function lmQuadrant(cellIdx, corner, S) {
  const D = ATLAS_SETS.default.json; /* 加载拼图固定用默认图集(马赛克视觉统一) */
  if (!D) return '';
  const cw = D.cell[0], ch = D.cell[1], cols = D.cols;
  const sx = (cellIdx % cols) * cw + (corner & 1) * (cw / 2);
  const sy = ((cellIdx / cols) | 0) * ch + ((corner >> 1) & 1) * (ch / 2);
  const size = S || 64, cv = document.createElement('canvas');
  cv.width = cv.height = size;
  const g = cv.getContext('2d');
  g.imageSmoothingEnabled = false;                       /* 像素风保持锐利 */
  const k = size / (cw / 2);                             /* 按宽 cover:高度方向居中裁掉多余 */
  const dw = (cw / 2) * k, dh = (ch / 2) * k;
  g.drawImage(ATLAS_SETS.default.img, sx, sy, cw / 2, ch / 2, (size - dw) / 2, (size - dh) / 2, dw, dh);
  return cv.toDataURL();
}
function lmPick() {
  if (!lmPool) {
    const D = ATLAS_SETS.default.json;
    if (!D) return 0;
    const s = new Set();
    for (const k in D.line) s.add(D.line[k]);
    for (const k in D.tokkyu) s.add(D.tokkyu[k]);
    lmPool = [...s];
  }
  return lmPool[(Math.random() * lmPool.length) | 0];
}
function lmSet(i, cellIdx) {
  lmCur[i] = cellIdx;
  LMQ[i].style.backgroundImage = 'url(' + lmQuadrant(cellIdx, i) + ')';
  LMQ[i].classList.remove('swap'); void LMQ[i].offsetWidth; LMQ[i].classList.add('swap');
}
function lmStart() {
  const D = ATLAS_SETS.default;
  if (!(D.json && D.img) || !lgi) return;
  lmStarted = true;
  if (lmTim) return;
  for (let i = 0; i < 4; i++) lmSet(i, lmPick());
  lmTim = setInterval(() => {
    if ($('loader').classList.contains('hide')) { clearInterval(lmTim); lmTim = null; return; }
    const i = (Math.random() * 4) | 0;
    let n; do { n = lmPick(); } while (n === lmCur[i]);
    lmSet(i, n);
  }, 700);
}
/* 进度条阶段:文件下载解析 0→55%,索引构建 55→78%,时刻表解析 78→97%,完成 100% */
const FILES_PCT = 55, IDX_PCT = 78, PRS_PCT = 97;
/* 数据版本号:segments/stations/station_map 等静态数据每次变更时必须递增,
   否则 IndexedDB 缓存可能让旧数据(如已修的幽灵直线)继续生效 */
const DATA_VERSION = '2026-11-15a';   // 静态数据变更必须递增(refresh.yml 已自动递增)——不递增会让老访客 IDB 旧索引×新时刻表错配「乱飞」(2026-10-25 事故,见 PERF.md)。本次递增:plat_track_index.json 扩覆(総武/横須賀族+同名站消歧+门 300m)
/* 时刻表整包同样按版本取数。/data/*.json 是 5 分钟边缘缓存，周更后「同 URL 仍命中旧副本」
   最长 5 分钟 —— 新索引/新站点坐标配旧时刻表正是 2026-10-25 乱飞事故的形态。
   整包内容当周必然变化（没变则 DATA_VERSION 不递增、URL 不变，缓存照常命中），
   所以加 ?v= 不会带来额外下载，只把「同一 URL 两代内容」这条路径彻底关掉。 */
const trainFileUrl = bit => TRAIN_FILES[bit] + '?v=' + DATA_VERSION;
// 2026-10-30c: register() 单侧已知站的反向段定向(成田線 久住/大戸 不在站表)→ 索引构建逻辑变更,须重建
// 2026-10-15a: tokkyu.json 修正——関空快速/紀州路快速 的签名不再误标为 はるか/くろしお
//   （二者为快速级 225系通勤电车，只在阪和線・関西空港線内运行；はるか/くろしお 必経東海道本線）
//   修正后 t.nm 取到 関空快速/紀州路快速，命中 ATLAS.tokkyu 的通勤电车图标(215)，不再误用特急车头。
const loadSizes = { 'https://jr-static.suki.ing/data/segments3d.geojson': 11347006, 'https://jr-static.suki.ing/data/stations3d.geojson': 1881446, 'https://jr-static.suki.ing/data/tmaps.json': 3158412, 'https://jr-static.suki.ing/data/station_map.json': 12090306, 'https://jr-static.suki.ing/data/tokkyu.json': 62335, 'https://jr-static.suki.ing/data/names_i18n.json': 482556, 'https://jr-static.suki.ing/data/trains_wd.json': 13494947, 'https://jr-static.suki.ing/data/trains_sa.json': 12228166, 'https://jr-static.suki.ing/data/trains_su.json': 12284312, 'https://jr-static.suki.ing/data/station_overall_footprints.geojson': 6902234, 'https://jr-static.suki.ing/data/station_entrances.geojson': 2787587, 'https://jr-static.suki.ing/data/station_platforms.geojson': 4254264 };
let _fileTotal = 8, _fileIdx = 0;
function nextFileIdx() { return _fileIdx++; }
function setPct(p) { window.__bootTick = Date.now(); const pc = Math.min(100, p); lPctEl.textContent = Math.round(pc) + '%';
  const tr = $('ltrain'); if (tr) tr.style.setProperty('--p', pc); } /* 方盒列车随进度行驶:0%左端并线路左端,100%右端并线路右端 */
function setLoadMsg(s) { window.__bootTick = Date.now(); loaderMsg.textContent = s; }
function setPhase(lo, hi, f) { setPct(lo + (hi - lo) * Math.max(0, Math.min(1, f))); }
function updateBar(fileIdx, got, size) {
  const per = FILES_PCT / _fileTotal;
  const frac = Math.min(1, size ? got / size : 0);
  /* 切运行日等启动后的增量下载不带 fileIdx(沿用 _fileIdx 已达总数),会算出 >FILES_PCT 被 clamp 到 100,
     造成"数据还在下进度条却已满格"的假象——钳制到文件下载阶段上限 */
  const idx = Math.min(fileIdx, _fileTotal - 1);
  setPct(idx * per + frac * per);
}
let idb = null;
function openIDB() {
  return new Promise((res, rej) => {
    try {
      const r = indexedDB.open('mjr3d-cache', 1);
      r.onupgradeneeded = () => { try { r.result.createObjectStore('files'); } catch (e) {} };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    } catch (e) { rej(e); }
  });
}
function idbGet(key) {
  return new Promise(res => {
    if (!idb) return res(null);
    try {
      const tx = idb.transaction('files', 'readonly');
      const req = tx.objectStore('files').get(key);
      req.onsuccess = () => res(req.result || null);
      req.onerror = () => res(null);
    } catch (e) { res(null); }
  });
}
function idbPut(key, val) {
  return new Promise(res => {
    if (!idb) return res();
    try {
      const tx = idb.transaction('files', 'readwrite');
      tx.objectStore('files').put(val, key);
      tx.oncomplete = () => res();
      tx.onerror = () => res();
    } catch (e) { res(); }
  });
}
/* 旧 DATA_VERSION 的条目永远不会再被读取（缓存键含版本）。分片模式一次会话会写入
   几十个 1–2 MB 分片、必要时再写一份 12 MB 整包，周更版本若不清理会持续堆积，
   最终把 IDB 配额占满、之后所有写入静默失败（每次都重新下载，性能反而更差）。
   启动后空闲时清一次：只删「日期版本|url」与旧索引键，当前版本与其他键保留。 */
let idbPruneP = null;
function idbPruneOldVersions() {
  if (idbPruneP || !idb) return;
  idbPruneP = new Promise(res => {
    try {
      const tx = idb.transaction('files', 'readwrite');
      const store = tx.objectStore('files');
      const req = store.getAllKeys();
      req.onsuccess = () => {
        const keys = req.result || [];
        for (let i = 0; i < keys.length; i++) {
          const k = keys[i];
          if (typeof k !== 'string') continue;
          if (k.startsWith(DATA_VERSION + '|') || k === 'idx|' + DATA_VERSION) continue;
          if (/^\d{4}-\d{2}-\d{2}[a-z]?\|/.test(k) || /^idx\|\d{4}-\d{2}-\d{2}/.test(k)) {
            try { store.delete(k); } catch (e) {}
          }
        }
      };
      tx.oncomplete = () => res();
      tx.onerror = () => res();
      tx.onabort = () => res();
    } catch (e) { res(); }
  });
}
/* 带缓存读取:首次下载解析并写入 IDB;之后若服务端 Last-Modified 未变(304)直接用缓存(秒开),
   变化则下载新数据并回写;服务端无 Last-Modified 时以 DATA_VERSION 为准。
   5 分钟新鲜度(与服务端 max-age=300 缓存头对齐):窗口内直接用 IDB 数据,零网络零解析;
   否则若无窗口(旧条目)走 HEAD 校验头比对,有变化则全量解析并回写。 */
const IDB_FRESH_MS = 300000;
/* 抓取闲置超时:两段制 ——
   ① 首字节等待 FETCH_HEAD_MS:从 fetch() 调用起算,覆盖连接池排队 + 服务端 TTFB。
      排队期间若本页其它请求近期(FETCH_ALIVE_MS 内)仍有字节流入(连接池饱和、网络活着),
      说明"无流入"只是排队而非挂起 → 延展等待,直到 FETCH_QUEUE_CAP_MS 硬上限(旧版从
      fetch() 起算 20s 且不延展,连接池满时排队的小请求零字节就被中止——它们排上连接
      几秒就能完成);真挂起时全网无字节,新鲜度过期,仍按本阈值量级判死。
   ② 段间闲置 FETCH_IDLE_MS:首字节(响应头)到达后,该请求连续这么久无字节流入才 abort;
      全网仍有新鲜字节(本请求只是被调度饥饿)时同样延展至硬上限。
   相比"总时长超时"不会误杀 3G 等慢速但持续有数据的下载(11MB 整包在 50KB/s 下
   约需 4 分钟,只要字节在流就不触发);请求真挂起时 abort 使 boot() 的 catch 能显示重试,
   而不是 Promise.all 永不 settle、加载器永久停在 0%。 */
const FETCH_HEAD_MS = 20000;
const FETCH_IDLE_MS = 20000;
const FETCH_QUEUE_CAP_MS = 300000;
const FETCH_ALIVE_MS = 30000; /* "网络活着"的新鲜度阈值(须 > 最坏块间隔 19s 与 TTFB 期静默) */
let lastNetByte = Date.now(); /* 最近一次"任意请求"有字节流入:排队延展的存活证据 */
function netBeat() { lastNetByte = Date.now(); window.__bootTick = Date.now(); }
function idleCtl(headMs, idleMs, strict) {
  if (typeof AbortController === 'undefined') return null; /* 极老浏览器退化为原行为 */
  const ctl = new AbortController();
  let first = false, t = null, lastOwn = Date.now();
  const arm = () => {
    clearTimeout(t);
    t = setTimeout(() => {
      /* 本请求暂无字节,但页面其它请求近期仍有字节流入 → 网络活着,无流入只是排队/调度
         饥饿,不是挂起 → 延展。真挂起场景没有任何字节在流,新鲜度立刻过期,不会误延展。
         但本请求连续 FETCH_QUEUE_CAP_MS 无任何进度时仍判死(网络活着也不无限等单请求)。
         strict(HEAD 校验)永不延展 */
      if (!strict && Date.now() - lastNetByte < FETCH_ALIVE_MS && Date.now() - lastOwn < FETCH_QUEUE_CAP_MS) { arm(); return; }
      ctl.abort();
    }, first ? idleMs : headMs);
  };
  arm();
  ctl.first = () => { if (!first) { first = true; lastOwn = Date.now(); arm(); } }; /* 响应头到达:切入较短的段间闲置 */
  ctl.kick = () => { lastOwn = Date.now(); arm(); };
  ctl.disarm = () => clearTimeout(t);
  return ctl;
}
/* 流式读取 JSON 主体:每读一块重置闲置计时;onChunk 用于进度条。无 res.body 的极老环境
   退化为 res.json()(无中途进度,头部等待仍受闲置计时保护由调用方保证)。 */
async function readJsonIdle(res, ctl, onChunk) {
  const reader = res.body.getReader(), chunks = [];
  let got = 0;
  if (ctl) ctl.first(); /* 响应头已到达 = 首字节阶段结束,此后按段间闲置计时 */
  try {
    for (;;) {
      if (ctl) ctl.kick();
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value); got += value.length;
      netBeat(); /* 静默(silent)下载也喂看门狗,并作为"网络活着"的排队延展证据 */
      if (onChunk) onChunk(got);
    }
  } finally {
    if (ctl) ctl.disarm(); /* 异常路径(闲置中止等)同样解除定时器,不留空转计时 */
  }
  return JSON.parse(new TextDecoder().decode(await new Blob(chunks).arrayBuffer()));
}
async function fetchJSONWithCache(url, phaseKey, fileIdx, silent, outCtl) {
  const key = DATA_VERSION + '|' + url;
  const fIdx = fileIdx != null ? fileIdx : nextFileIdx();
  try {
    if (!idb) idb = await openIDB();
    idbPruneOldVersions();
    const cached = await idbGet(key);
    if (cached && cached.v === DATA_VERSION && cached.j != null) {
      if (cached.t0 && Date.now() - cached.t0 < IDB_FRESH_MS) { if (!silent) updateBar(fIdx, 1, 1); return cached.j; }
      const lm = cached.lm, etag = cached.etag;
      if (lm || etag) {
        /* 用 HEAD 比对校验头,而不是带 If-None-Match 的 GET:自定义请求头会触发 CORS 预检,
           而 jr-static 的静态托管对 OPTIONS 返回 405,控制台报错且白白多跑一次请求。
           HEAD 属 CORS 安全方法不预检,ETag/Last-Modified 已在 expose-headers 里可直接读;
           命中则续用 IDB,未命中再整取 */
        let same = false, headDone = false;
        try {
          const hctl = idleCtl(10000, 10000, true); /* HEAD 无主体,头部等待即全部等待,10s 足够 */
          const head = await fetch(url, { method: 'HEAD', cache: 'no-cache', signal: hctl ? hctl.signal : undefined });
          if (hctl) hctl.disarm();
          headDone = true;
          const hETag = head.headers.get('ETag'), hLM = head.headers.get('Last-Modified');
          same = head.ok && ((!!etag && hETag === etag) || (!etag && !!lm && hLM === lm));
        } catch (e) {}
        if (same) { if (!silent) updateBar(fIdx, 1, 1); cached.t0 = Date.now(); try { if (idb) await idbPut(key, cached); } catch (e) {} return cached.j; }
        if (!headDone) {
          /* HEAD 超时/网络错误:校验请求不该阻塞启动 —— 直接用旧缓存并续期,后台再校验。
             (旧行为落到下方整取:整取再挂起/再中止 → 启动硬失败) */
          if (!silent) updateBar(fIdx, 1, 1);
          cached.t0 = Date.now();
          try { if (idb) await idbPut(key, cached); } catch (e) {}
          setTimeout(() => bgRevalidate(url, key, lm, etag), 8000);
          return cached.j;
        }
        try {
          const ctl = idleCtl(FETCH_HEAD_MS, FETCH_IDLE_MS);
          if (outCtl) outCtl.ctl = ctl;
          const res = await fetch(url, ctl ? { signal: ctl.signal } : undefined);
          if (res.ok) {
            const j = res.body ? await readJsonIdle(res, ctl) : ((ctl && ctl.disarm()), await res.json());
            if (!silent) updateBar(fIdx, 1, 1);
            await idbPut(key, { v: DATA_VERSION, j, lm: res.headers.get('Last-Modified') || lm, etag: res.headers.get('ETag') || etag, t0: Date.now() });
            return j;
          }
          if (ctl) ctl.disarm();
        } catch (e) {
          /* 整取被中止(闲置/排队超时)或网络错误:续用旧缓存并续期,不再落到最终整取 ——
             旧行为会再打一次整取、再被中止,级联 50s+ 硬失败 */
          if (!silent) updateBar(fIdx, 1, 1);
          cached.t0 = Date.now();
          try { if (idb) await idbPut(key, cached); } catch (e2) {}
          return cached.j;
        }
      } else {
        /* 无校验头(ETag/Last-Modified 皆无)的条目:原先永不重验证 —— 数据已更新仍钉死旧版,
           是 2026-10-25 乱飞事故的帮凶之一(部分文件曾以无校验头状态被缓存)。
           改为 24h 后强制重取;离线/失败回退旧缓存并再续 24h(保住离线可用性,不逐次重试) */
        if (!cached.t0 || Date.now() - cached.t0 < 86400000) { if (!silent) updateBar(fIdx, 1, 1); return cached.j; }
        try {
          const ctl2 = idleCtl(FETCH_HEAD_MS, FETCH_IDLE_MS);
          if (outCtl) outCtl.ctl = ctl2;
          const res2 = await fetch(url, ctl2 ? { signal: ctl2.signal } : undefined);
          if (res2.ok) {
            const j2 = res2.body ? await readJsonIdle(res2, ctl2) : ((ctl2 && ctl2.disarm()), await res2.json());
            if (!silent) updateBar(fIdx, 1, 1);
            await idbPut(key, { v: DATA_VERSION, j: j2, lm: res2.headers.get('Last-Modified') || '', etag: res2.headers.get('ETag') || '', t0: Date.now() });
            return j2;
          }
          if (ctl2) ctl2.disarm();
        } catch (e) {} /* 含闲置超时中止:回退旧缓存(下方),保住离线可用 */
        if (!silent) updateBar(fIdx, 1, 1);
        cached.t0 = Date.now();
        try { if (idb) await idbPut(key, cached); } catch (e) {}
        return cached.j;
      }
    }
  } catch (e) { console.warn('[cache]', e); }
  const ctl3 = idleCtl(FETCH_HEAD_MS, FETCH_IDLE_MS);
  if (outCtl) outCtl.ctl = ctl3;
  const res = await fetch(url, ctl3 ? { signal: ctl3.signal } : undefined);
  if (!res.ok) { if (ctl3) ctl3.disarm(); throw new Error(url + ' HTTP ' + res.status); }
  const est = loadSizes[url] || 0;
  const total = +res.headers.get('content-length') || est;
  let j;
  if (!res.body) { j = await res.json(); if (ctl3) ctl3.disarm(); if (!silent) updateBar(fIdx, 1, 1); }
  else {
    j = await readJsonIdle(res, ctl3, got => {
      if (!silent) updateBar(fIdx, got, total);
      if (phaseKey && T()[phaseKey]) setLoadMsg(T().loading + ' ' + T()[phaseKey] + ' — ' + (got / 1048576).toFixed(1) + ' MB');
    });
    if (!silent) updateBar(fIdx, 1, 1);
  }
  try { if (idb) await idbPut(key, { v: DATA_VERSION, j, lm: res.headers.get('Last-Modified') || '', etag: res.headers.get('ETag') || '', t0: Date.now() }); } catch (e) {}
  return j;
}
/* 后台再校验:HEAD 校验超时/失败时已先用旧缓存续期,启动后静默把新版本取回写入 IDB。
   失败不打扰(缓存已续期,下次访问会再试);绝不阻塞启动路径。 */
function bgRevalidate(url, key, lm, etag) {
  try {
    const ctl = idleCtl(FETCH_HEAD_MS, FETCH_IDLE_MS);
    fetch(url, ctl ? { signal: ctl.signal } : undefined).then(async res => {
      if (!res.ok) { if (ctl) ctl.disarm(); return; }
      const j = res.body ? await readJsonIdle(res, ctl) : ((ctl && ctl.disarm()), await res.json());
      try { if (idb) await idbPut(key, { v: DATA_VERSION, j, lm: res.headers.get('Last-Modified') || lm || '', etag: res.headers.get('ETag') || etag || '', t0: Date.now() }); } catch (e) {}
    }).catch(() => {});
  } catch (e) {}
}

/* ---------------- 时刻表分片（周更烘焙 / 纯静态） ----------------
   烘焙产物: data/tt/manifest.json + data/tt/<wd|sa|su>/<00..47>.json
   每个分片 = 该 30 分钟窗口内「任意分钟被 updateTrains 视为在途」的全部班次。
   页面在任意时刻只下载当前窗口 + 下一窗口；窗口切换时复用已预取分片。
   任何一步失败（manifest/分片 404、旧部署、离线）都会回退到原 trains_*.json，
   因此既有端点与旧客户端完全不受影响。 */
function ttBucketOf(M) {
  const m = ((M % 1440) + 1440) % 1440;
  return Math.max(0, Math.min(TT_BUCKETS - 1, Math.floor(m / TT_BUCKET_MIN)));
}
function ttShardUrl(key, i) {
  /* 版本绑定：分片 URL 带 DATA_VERSION（周更提交时自动递增）。manifest 与分片都是
     静态文件、路径每周不变，只有靠版本参数才能保证「新时刻表绝不读上一周的窗口」，
     任何一层缓存（IDB / 边缘 / 浏览器）都按新 URL 重新取；同一次烘焙内 URL 固定，照常命中。 */
  return 'https://jr-static.suki.ing/data/tt/' + key + '/' + String(i).padStart(2, '0') + '.json?v=' + DATA_VERSION;
}
async function ttManifest() {
  try { return await fetchJSONWithCache(TT_MANIFEST_URL, '', 7, true); } catch (e) { return null; }
}
async function ttLoadShard(key, day, i, phase, silent) {
  const url = ttShardUrl(key, i);
  const meta = day && day.shards && day.shards[i];
  if (meta && meta.bytes) loadSizes[url] = meta.bytes;
  try {
    const j = await fetchJSONWithCache(url, phase || '', 7, !!silent);
    if (!j || !Array.isArray(j.T)) return null;
    /* 混版本护栏：分片自带烘焙 id（b = 该份 trains_*.json 的生成时间），必须与 manifest
       同源。不一致说明 manifest 与分片来自不同代部署（部分上传/边缘滞后/手工替换），
       宁可回退一次整包，也不能把两代时刻表拼在一起。 */
    const want = day && day.b;
    if (want && j.b && j.b !== want) { console.warn('[tt] shard bake mismatch', key, i, j.b, want); return null; }
    return j;
  } catch (e) { return null; }
}
function ttMerge(parts, dayMeta) {
  const seen = new Set(), T = [];
  for (let p = 0; p < parts.length; p++) {
    const arr = (parts[p] && parts[p].T) || [];
    for (let i = 0; i < arr.length; i++) {
      const rec = arr[i];
      const k = rec._ != null ? String(rec._) : (rec.t + '|' + rec.w + '|' + rec.s);
      if (seen.has(k)) continue;
      seen.add(k); T.push(rec);
    }
  }
  return { b: (dayMeta && dayMeta.b) || '', n: (dayMeta && dayMeta.n) || T.length, T };
}
async function ttLoadWindow(bit, M) {
  const man = await ttManifest();
  const key = TT_DAY_KEY[bit];
  const day = man && man.v === 1 && man.days && man.days[key];
  if (!day || !Array.isArray(day.shards) || day.shards.length < TT_BUCKETS) return null;
  const b = ttBucketOf(M), nb = (b + 1) % TT_BUCKETS;
  const [p0, p1] = await Promise.all([
    ttLoadShard(key, day, b, 'loadingTr'),
    ttLoadShard(key, day, nb, 'loadingTr'),
  ]);
  if (!p0) return null;
  const loaded = new Map();
  loaded.set(b, p0);
  if (p1) loaded.set(nb, p1);
  return { mode: 'shards', bit, key, day, bucket: b, loaded, prefetching: new Set(),
    json: ttMerge([p0, p1], day) };
}
/* 启动/换日：优先分片；manifest 缺失或当前窗口分片不可用时回退原 monolith */
async function fetchTimetableBoot(bit) {
  const w = await ttLoadWindow(bit, curMin());
  if (w) return { json: w.json, state: w };
  const json = await fetchJSONWithCache(trainFileUrl(bit), 'loadingTr', 7);
  return { json, state: { mode: 'full', bit, key: TT_DAY_KEY[bit] } };
}
/* 分片不可用（窗口缺失/解析异常）时的整日兜底：回到旧行为，解析全日 tripsByStation，
   所有班次/延误/併结逻辑与改造前完全一致。车站时刻表不再走这里（见 ttLoadStationTrips）。 */
function ttFallbackFull() {
  if (ttFullLoading) return ttFullLoading;
  if (ttDayReq) return Promise.resolve(null); /* 换日加载中：由 ensureDayFile 自己决定取数方式 */
  const bit = dayBit;
  ttFullLoading = (async () => {
    const json = await fetchJSONWithCache(trainFileUrl(bit), 'loadingTr', 7);
    if (dayBit !== bit) return null;
    const list = await parseTripsAsync(json);
    if (dayBit !== bit) return null;
    applyCouplings(list);
    tripList = list;
    totalTripsToday = json.n || list.length;
    ttState = { mode: 'full', bit, key: TT_DAY_KEY[bit] };
    rebindLiveTrips(list);
    ttClearStationCache(); /* 已升级为全日索引，站牌部分缓存无用，释放内存 */
    $('dBuild').textContent = json.b || '-';
    $('bCount').textContent = totalTripsToday.toLocaleString();
    setStatus('✓ ' + T().loaded);
    return list;
  })().finally(() => { ttFullLoading = null; });
  return ttFullLoading;
}
/* 晚点尾巴结转：计划窗已结束、但按实际延误（或连挂补偿）仍在途的班次。
   分片只含「计划结束 + 烘焙晚点尾巴」内的班次；delay_min 最大可达 1440 分钟，
   超过尾巴的极端晚点在用户已经看过它之后不能因为切窗口而凭空消失。
   上一窗口的已解析对象自带几何/耦合/延误，直接沿用；新窗口也有的以新对象为准。
   判定与 updateTrains 完全一致（windowShift 内部先扣 dly 再折 ±1440）。 */
function ttCarryOver(prev, list, M) {
  if (!prev || !prev.length) return list;
  const have = new Set();
  for (let i = 0; i < list.length; i++) {
    const t = list[i];
    have.add(t.tid || (t.t + '|' + t.w0 + '|' + t.w1));
  }
  let carried = 0;
  for (let i = 0; i < prev.length; i++) {
    const t = prev[i];
    if (!t || !t.N) continue;
    const k = t.tid || (t.t + '|' + t.w0 + '|' + t.w1);
    if (have.has(k)) continue;
    const M2 = windowShift(t, M);
    if (M2 < t.w0 || M2 > t.w1) continue;
    if (!tripRunsAtM(t, M2)) continue;
    /* applyCouplings 对已挂接对象会重复 push；清空后按合并列表重建一次 */
    t.cpl = null; t._coupleOff = 0;
    list.push(t); have.add(k); carried++;
  }
  if (carried && window.__dbgOn) console.log('[tt] carry over ' + carried + ' trip(s) past scheduled window');
  return list;
}
/* 切窗/降级全量后 tripList 是一批全新对象：跟随/详情仍指旧对象时会与新实例
   同时进入渲染（同一列车画两辆），晚点 feed 也只更新新实例。按 tid 重绑。 */
function rebindLiveTrips(list) {
  const pick = t => {
    if (!t || !t.tid) return t;
    for (let i = 0; i < list.length; i++) if (list[i].tid === t.tid) return list[i];
    return t;
  };
  if (followTrip) followTrip = pick(followTrip);
  if (liveDetailTrip) liveDetailTrip = pick(liveDetailTrip);
}
/* 时间跨入下一个 30 分钟窗口：加载当前窗口（通常已预取），合并下一窗口，重建 tripList。
   分片是按窗口复制的，当前窗口一定包含该分钟全部在途班次，无需回看历史窗口。 */
async function ttEnsureBucket(M) {
  const st = ttState;
  if (!st || st.mode !== 'shards' || ttLoading) return;
  const b = ttBucketOf(M);
  if (b === st.bucket) return;
  ttLoading = true;
  try {
    let p = st.loaded.get(b);
    if (!p) p = await ttLoadShard(st.key, st.day, b, 'loadingTr');
    if (ttDayReq || ttState !== st) return;
    if (!p) { await ttFallbackFull(); return; }
    /* 拖动/连续跨窗时，等分片回来用户可能已经停在别的窗口：不要再花 1-2s 解析旧窗口，
       交给下一帧按当前时刻重新取（已下载的旧片不驻留，避免拖一次时间轴把内存撑大）。 */
    if (ttBucketOf(curMin()) !== b) return;
    st.loaded.set(b, p);
    const pn = st.loaded.get((b + 1) % TT_BUCKETS) || null;
    const json = ttMerge([p, pn], st.day);
    const prev = tripList;
    const list = await parseTripsAsync(json, undefined, true); /* 同一日型切窗口：复用 tmap 级几何缓存 */
    if (ttDayReq || ttState !== st) return;
    ttCarryOver(prev, list, M);
    applyCouplings(list);
    tripList = list;
    rebindLiveTrips(list);
    st.bucket = b;
    st.json = json;
    totalTripsToday = st.day.n || json.n || list.length;
    $('bCount').textContent = totalTripsToday.toLocaleString();
    $('dBuild').textContent = st.day.b || json.b || '-';
    setStatus('✓ ' + T().loaded);
    /* 只保留当前/下一窗口，防止用户拖时间轴扫过全日时把 111MB 分片全留在内存 */
    for (const k of st.loaded.keys()) {
      if (k !== b && k !== (b + 1) % TT_BUCKETS) st.loaded.delete(k);
    }
  } catch (e) {
    console.warn('[tt]', e);
    /* 分片解析/合并异常：升级原全日数据，避免每帧重试同一坏窗口 */
    try { await ttFallbackFull(); } catch (e2) {
      console.warn('[tt] full', e2);
      ttRetryBucket = b; ttRetryAt = Date.now() + TT_RETRY_MS;  /* 失败退避：同桶 15s 后再试 */
    }
  } finally {
    /* 分片失败会升级为 full（ttState 被替换），这里也必须复位，否则 tick 会永久跳过渲染 */
    ttLoading = false;
  }
}
/* 空闲/临近边界预取：直播提前 1 个窗口；高速回放提前 3 个，避免 32× 跨窗口时卡顿 */
function ttPrefetch(M) {
  const st = ttState;
  if (!st || st.mode !== 'shards') return;
  if (Date.now() < ttPrefetchRetryAt) return;  /* 预取失败退避：断网时不要每帧重打 */
  const b = ttBucketOf(M);
  const ahead = (clockMode !== 'live' && speed >= 8) ? 3 : 1;
  for (let i = 1; i <= ahead; i++) {
    const j = (b + i) % TT_BUCKETS;
    if (st.loaded.has(j) || st.prefetching.has(j)) continue;
    st.prefetching.add(j);
    ttLoadShard(st.key, st.day, j, '', true).then(p => {
      if (p) { if (ttState === st) st.loaded.set(j, p); ttPrefetchRetryAt = 0; }
      else ttPrefetchRetryAt = Date.now() + TT_RETRY_MS;
      st.prefetching.delete(j);
    });
  }
}
/* 网络恢复立即解除退避，不必等 15s 定时；断网期间保持最大 15s 一次的轻量重试 */
addEventListener('online', () => { ttRetryAt = 0; ttRetryBucket = -1; ttPrefetchRetryAt = 0; });
function yieldToUI() { return new Promise(r => setTimeout(r, 0)); }
/* 索引缓存:静态数据(segments/stations/tmaps/station_map)未变时,二次访问直接从 IDB 恢复,
   跳过 ~8s 的索引构建(segment 网格/焊接/寻路图/搜索索引等) */
const IDX_CACHE_KEY = 'idx|' + DATA_VERSION;
function idxFingerprint() {
  /* 索引输入指纹:静态输入的内容签名。与 DATA_VERSION 双保险 —— 版本号靠纪律,
     指纹靠内容:数据换了而版本没递增时(如自动刷新遗漏),指纹不匹配 → 自动重建,
     杜绝「旧索引 × 新数据」错配(2026-10-25 乱飞事故的根治层)。
     seg/sta/tmaps 为冻结数据取要素数;周更的 station_map 取生成时刻+补缺数 */
  try {
    return [segFC ? segFC.features.length : -1, staFC ? staFC.features.length : -1,
      tmaps ? Object.keys(tmaps).length : -1,
      stationMap ? (stationMap.generated_at || '') + '/' +
        (Array.isArray(stationMap.extra_stations) ? stationMap.extra_stations.length : -1) : 'none',
      stationMap && Array.isArray(stationMap.extra_segments) ? stationMap.extra_segments.length : -1].join('|');
  } catch (e) { return ''; }
}
function saveIndexes() {
  try { if (idb) idbPut(IDX_CACHE_KEY, { v: DATA_VERSION, fp: idxFingerprint(), stationCoord, stationCoordLine, stationLines, endCoord, nameOf, segIndex, adj, stationCands, segGrid, weldInfo, seqCoordsCache, seqIdx, routeNodes, routeGraph, stationLinesAt, searchIndex, lineIndex, lineColor, lineKind }); } catch (e) { console.warn('[idx-cache]', e); }
}
function restoreIndexes(c) {
  stationCoord = c.stationCoord; stationCoordLine = c.stationCoordLine; stationLines = c.stationLines;
  endCoord = c.endCoord; nameOf = c.nameOf; segIndex = c.segIndex; adj = c.adj;
  stationCands.clear(); if (c.stationCands) for (const [k, v] of c.stationCands) stationCands.set(k, v);
  segGrid = c.segGrid; weldInfo = c.weldInfo; seqCoordsCache = c.seqCoordsCache; seqIdx = c.seqIdx;
  routeNodes = c.routeNodes; routeGraph = c.routeGraph; stationLinesAt = c.stationLinesAt;
  searchIndex = c.searchIndex; lineIndex = c.lineIndex; lineColor = c.lineColor; lineKind = c.lineKind;
  /* 缓存恢复路径也要刷新线路/车站统计(否则数据面板保持 '-') */
  if (lineIndex && searchIndex && document.getElementById('dNet')) {
    $('dNet').textContent = lineIndex.length.toLocaleString() + ' / ' + searchIndex.length.toLocaleString();
  }
  applyLoaderLineColor();
}

/* ---- 加载页线路色:每次加载从所有线路色中随机挑一条 ----
   轨道与方盒列车都取该色(顶面亮/侧面暗由 color-mix 派生,层次不变);
   亮度适配双向:太浅(黄/白)加深、太暗(黑/深蓝)提亮,亮度钳制到 [70,190],
   保证深色背景上清晰可辨。只设一次。 */
let __lrailSet = false;
function applyLoaderLineColor() {
  if (__lrailSet || !lineColor || lineColor.size === 0) return;
  __lrailSet = true;
  const colors = [...new Set(lineColor.values())].filter(c => typeof c === 'string' && /^#[0-9a-fA-F]{6}$/.test(c));
  if (!colors.length) { __lrailSet = false; return; }
  const c = colors[(Math.random() * colors.length) | 0];
  const n = parseInt(c.slice(1), 16);
  const r = n >> 16 & 255, g = n >> 8 & 255, b = n & 255;
  const luma = 0.299 * r + 0.587 * g + 0.114 * b;
  const target = luma > 190 ? 190 : (luma < 70 ? 70 : luma);
  const out = target === luma ? c
    : '#' + [r, g, b].map(v => Math.round(Math.min(255, v * (target / luma))).toString(16).padStart(2, '0')).join('');
  document.documentElement.style.setProperty('--lrail', out);
}

const TRANSFER_KM = 1.6;
/* ---------------- 索引构建 ---------------- */
/* 站名归一化:去掉括号注记(如「栄町(千葉県)」→「栄町」),tmaps 与几何数据的命名差异主要在此 */
function normName(n) { return String(n).replace(/\([^)]*\)/g, '').replace(/[ケヶ]/g, 'ヶ').replace(/駅$/, '').trim(); }
/* 站名别名:地图站点库名(短名/注记名/异体字) → RailAround 时刻表站名。
   抽屉查询时先归一,否则 tripsByStation 查不到 → 显示"この駅の時刻データがありません"。
   生成方式:全库扫描 299 个时刻表缺站,两轮筛出 29 站:
   ① 子串匹配+坐标≤0.15km+目标有班次(20站); ② 异体字/符号归一+坐标+班次复核(9站,含難波→なんば、広電西広島（己斐）→広電西広島・己斐、ディズニーリゾートライン半角·站名等);
   value 为 tmaps 站名经 normName 后的索引 key。 */
const STATION_ALIAS = {
  '高松': '高松(香川県)',
  '松山': '松山(愛媛県)',
  '伝馬町': '熱田神宮伝馬町',
  '神宮西': '熱田神宮西',
  '大手町駅前': '大手町',
  'モノレール浜松町': '浜松町',
  '西鉄福岡（天神）': '西鉄福岡',
  '市立体育館前（県庁通）': '市立体育館前',
  '西大寺町': '西大寺町・岡山芸術創造劇場ハレノワ前',
  '中町（西町北）': '西町',
  'トヨタモビリティ富山Gスクエア五福前（五福末広町）': 'トヨタモビリティ富山Gスクエア五福前',
  '諫早（雲仙・島原口）': '諫早',
  'ＪＲ松山駅前': '松山',
  '粟島（大阪屋ショップ前）': '粟島',
  '龍谷富山高校前（永楽町）': '龍谷富山高校前',
  '蓮町（馬場記念公園前）': '蓮町',
  '神代（鍋島邸前）': '神代',
  '虹': '虹の',
  '本諫早（諫早市役所前）': '本諫早',
  '十国峠': '十国峠山頂',
  '吾妻（雲仙市役所前）': '吾妻',
  '阿蘇下田城ふれあい温泉': '阿蘇下田城',
  '難波': 'なんば',
  '広電西広島（己斐）': '広電西広島・己斐',
  '神田（交通局前）': '神田',
  '笹塚': '笹塚',
  '下祗園': '下祇園',
  'リゾートゲートウェイ･ステーション': 'リゾートゲートウェイ・ステーション',
  '東京ディズニーシー･ステーション': '東京ディズニーシー・ステーション',
  '東京ディズニーランド･ステーション': '東京ディズニーランド・ステーション',
  'ベイサイド･ステーション': 'ベイサイド・ステーション',
};
/* 日文新字体 → 简体中文 转换(搜索中英兼容: 东京/涩谷/横滨 等命中日文站名) */
const JP2CN = { '東':'东','渋':'涩','浜':'滨','広':'广','岡':'冈','長':'长','島':'岛','駅':'站','鉄':'铁','線':'线','関':'关','豊':'丰','沢':'泽','辺':'边','経':'经','緑':'绿','気':'气','塩':'盐','県':'县','図':'图','団':'团','円':'圆','児':'儿','帯':'带','帰':'归','庁':'厅','当':'当','徳':'德','応':'应','戸':'户','実':'实','対':'对','専':'专','従':'从','暦':'历','伝':'传','価':'价','処':'处','勝':'胜','区':'区','協':'协','単':'单','双':'双','営':'营','場':'场','売':'卖','奥':'奥','婦':'妇','姫':'姬','学':'学','宮':'宫','将':'将','導':'导','崎':'崎','岩':'岩','巣':'巢','張':'张','強':'强','戦':'战','抜':'拔','拝':'拜','挙':'举','挿':'插','捨':'舍','掛':'挂','揚':'扬','摂':'摄','撃':'击','斎':'斋','斉':'齐','時':'时','晩':'晚','暁':'晓','曇':'昙','書':'书','曽':'曾','栄':'荣','桜':'樱','桟':'栈','検':'检','業':'业','極':'极','楽':'乐','様':'样','樅':'枞','標':'标','権':'权','橋':'桥','機':'机','櫛':'栉','櫟':'栎','歩':'步','歳':'岁','氷':'冰','沖':'冲','浄':'净','浅':'浅','涙':'泪','淵':'渊','渓':'溪','湯':'汤','湿':'湿','満':'满','溝':'沟','滝':'泷','漢':'汉','濃':'浓','瀬':'濑','灘':'滩','為':'为','無':'无','焼':'烧','熱':'热','爺':'爷','状':'状','狭':'狭','獨':'独','現':'现','環':'环','産':'产','療':'疗','発':'发','盤':'盘','砲':'炮','磯':'矶','禄':'禄','禅':'禅','稜':'棱','種':'种','稲':'稻','穂':'穗','積':'积','窪':'洼','竈':'灶','竜':'龙','競':'竞','節':'节','築':'筑','篭':'笼','籠':'笼','糸':'丝','紀':'纪','紋':'纹','納':'纳','純':'纯','紙':'纸','細':'细','終':'终','組':'组','結':'结','給':'给','絵':'绘','絹':'绢','続':'续','綱':'纲','網':'网','綾':'绫','綿':'绵','緋':'绯','総':'总','緒':'绪','練':'练','縄':'绳','縫':'缝','縮':'缩','繋':'系','織':'织','義':'义','習':'习','聖':'圣','聞':'闻','脇':'胁','臓':'脏','臨':'临','興':'兴','舎':'舍','華':'华','葉':'叶','蓮':'莲','蔵':'藏','薊':'蓟','薩':'萨','薬':'药','藍':'蓝','藪':'薮','蘇':'苏','蘭':'兰','蛍':'萤','螢':'萤','術':'术','衛':'卫','覇':'霸','見':'见','覚':'觉','親':'亲','観':'观','計':'计','討':'讨','記':'记','訪':'访','試':'试','詫':'诧','詰':'诘','誕':'诞','読':'读','調':'调','談':'谈','諏':'诹','諫':'谏','諸':'诸','謝':'谢','議':'议','護':'护','讃':'赞','貝':'贝','貞':'贞','財':'财','貫':'贯','貴':'贵','貿':'贸','賀':'贺','資':'资','賢':'贤','贄':'贽','跡':'迹','蹟':'迹','車':'车','軍':'军','軒':'轩','軽':'轻','輝':'辉','輪':'轮','轟':'轰','農':'农','迎':'迎','連':'连','進':'进','遊':'游','運':'运','過':'过','達':'达','遠':'远','邇':'迩','郷':'乡','郵':'邮','針':'针','釣':'钓','釧':'钏','鈴':'铃','鉢':'钵','銀':'银','銅':'铜','銚':'铫','銭':'钱','錦':'锦','鍋':'锅','鍼':'针','鎌':'镰','鎚':'锤','鎧':'铠','鏡':'镜','鐘':'钟','門':'门','開':'开','閑':'闲','間':'间','陣':'阵','陰':'阴','陸':'陆','陽':'阳','隊':'队','階':'阶','際':'际','雑':'杂','難':'难','雲':'云','電':'电','霊':'灵','霧':'雾','韓':'韩','頂':'顶','頃':'顷','須':'须','領':'领','頭':'头','頴':'颖','頸':'颈','額':'额','顔':'颜','願':'愿','風':'风','飛':'飞','飯':'饭','飼':'饲','飾':'饰','餅':'饼','餉':'饷','養':'养','餘':'余','館':'馆','馬':'马','馳':'驰','駄':'驮','駒':'驹','駿':'骏','騎':'骑','騒':'骚','験':'验','騨':'驒','騰':'腾','髪':'发','魚':'鱼','鮎':'鲇','鮫':'鲛','鯖':'鲭','鯰':'鲶','鰍':'鳅','鰐':'鳄','鰭':'鳍','鰺':'鲹','鱒':'鳟','鳥':'鸟','鳩':'鸠','鳳':'凤','鳴':'鸣','鴨':'鸭','鴬':'莺','鴻':'鸿','鵜':'鹈','鵠':'鹄','鵡':'鹉','鵯':'鹎','鶏':'鸡','鶯':'莺','鶴':'鹤','鷲':'鹫','鷹':'鹰','鷺':'鹭','麗':'丽','黒':'黑','龍':'龙','厳':'严','亀':'龟','両':'两','渕':'渊','潟':'潟','塚':'冢','嶋':'岛','嶽':'岳','巌':'岩','峠':'峠','辻':'辻','込':'込','桝':'桝','榎':'榎','榊':'榊','樋':'樋','籐':'藤','籏':'旗','畠':'畠','祢':'祢','祗':'祗','笹':'笹','蒔':'蒔','蓑':'蓑','蘂':'蕊','藁':'稿','衍':'衍','羨':'羡','腺':'腺','繰':'缲','繍':'绣','繖':'伞','藤':'藤','倉':'仓','後':'后','別':'别','呉':'吴','岳':'岳','嶋':'岛','嶽':'岳','巌':'岩','備':'备','幹':'干','ノ':'之' };
/* 中文转写:日式汉字→简体;「ノ」按中文惯例转「之」(江ノ島→江之岛), 但外来语「モノレール」保留 */
/* 假名站名整词特例(高频知名站): つくば→筑波 等 */
const KANA2ZH = { 'さいたま新都心':'埼玉新都心', 'つくば':'筑波', 'さっぽろ':'札幌', 'すすきの':'薄野', 'みなとみらい':'港未来' };
function toZh(s) {
  s = String(s);
  for (const k of Object.keys(KANA2ZH)) s = s.split(k).join(KANA2ZH[k]);
  const mono = [];
  s = s.replace(/モノレール/g, m => { mono.push(m); return '\uE000'; });
  let out = s.split('').map(ch => JP2CN[ch] || ch).join('');
  for (const m of mono) out = out.replace('\uE000', m);
  return out;
}
let endCoord = null, nameOf = null;
/* ================= 修复:同名站消歧(跨城错配根因) ================= */
const stationCands = new Map();
function addCand(nk, op, line, coords) {
  if (!nk || !coords) return;
  if (!stationCands.has(nk)) stationCands.set(nk, []);
  const arr = stationCands.get(nk);
  if (!arr.some(c => Math.abs(c.coords[0] - coords[0]) < 1e-9 && Math.abs(c.coords[1] - coords[1]) < 1e-9)) {
    arr.push({ op: op || '', line: line || '', coords });
  }
}
const _stripRe = /[ヶケ]/g, _stripRe2 = /号線|線|本線|快速線|新線|支線/g;
function normLineName(s) {
  s = s || '';
  return s.replace(_stripRe, 'ヶ').replace(_stripRe2, '');
}
/* norm 缓存:matchLine/lineMatches 在 distToLineSet/projToTrack 里对每段每帧调用,
   norm 是正则字符串处理(单次 ~0.3µs), 无缓存时密段区 2700 段 × 多次 = 6ms/次 是卡顿元凶;
   线路名总数有限(几百条), 缓存后 O(1) */
const normCache = new Map();
function normCached(s) {
  let v = normCache.get(s);
  if (v === undefined) { v = normLineName(s); normCache.set(s, v); }
  return v;
}
function matchLine(a, b) {
  a = a || ''; b = b || '';
  if (!a || !b) return 0;
  if (a === b) return 3;
  /* 线路映射表:函館本線→千歳・室蘭線/室蘭線、信越本線→しなの鉄道線、東北本線→東北線 等 */
  if (LINES_MAP[a] && LINES_MAP[a].includes(b)) return 3;
  if (LINES_MAP[b] && LINES_MAP[b].includes(a)) return 3;
  if (a.includes(b) || b.includes(a)) return 2;
  const an = normCached(a), bn = normCached(b);
  if (an && bn) {
    /* norm 后完全相同(日豊本線/日豊線 → 日豊/日豊):同一条线的不同叫法,应等价于 === */
    if (an === bn) return 3;
    if (an.includes(bn) || bn.includes(an)) {
      /* 新幹線 vs 在来線:norm 前缀包含(東海道新幹 vs 東海道)会让新干线列车误用在来线段
         (豊橋→熱海 直线段 159km 跳跃), 禁止弱匹配 */
      if ((an.includes('新幹') && !bn.includes('新幹')) || (bn.includes('新幹') && !an.includes('新幹'))) return 0;
      return 1;
    }
  }
  return 0;
}
/* 快速线路匹配: 规范化集合命中走 Set(O(1)), 否则慢路径 matchLine ——
   渲染热路径(distToLineSet/projToTrack/pickSeg)每帧大量调用,避免逐段跑正则 */
const matchCache = new Map();
function matchLineCached(a, b) {
  const k = a + '\u0001' + b;
  let v = matchCache.get(k);
  if (v === undefined) { v = matchLine(a, b); matchCache.set(k, v); if (matchCache.size > 200000) matchCache.clear(); }
  return v;
}
function lineMatches(lineSet, line) {
  if (!lineSet || !lineSet.size || !line) return false;
  /* 同一线路集合(同 tmap 的所有班次、以及线路组成相同的不同 tmap)会反复问同一批
     「集合里有没有这条线」:按 line 记住结果。旧实现每次都跑 normCached + matchLineCached,
     切窗口首帧数千 tmap 的 pickSeg 反复命中时是最大热点。 */
  let lm = lineSet._lm;
  if (!lm) lm = lineSet._lm = new Map();
  let hit = lm.get(line);
  if (hit !== undefined) return hit;
  let ns = lineSet._n;
  if (!ns) {
    ns = new Set();
    for (const ln of lineSet) ns.add(normLineName(ln));
    lineSet._n = ns;
  }
  let r = false;
  if (ns.has(line)) r = true;
  else {
    const sn = normCached(line);
    if (ns.has(sn)) r = true;
    else for (const ln of lineSet) if (matchLineCached(ln, line) > 0) { r = true; break; }
  }
  if (lm.size >= 64) lm.clear();
  lm.set(line, r);
  return r;
}
/* 解析站坐标:优先括号注记/线路集合消歧,多候选无信号时返回 null(不再取第一个 -> 杜绝跨城错配) */
function resolveCoord(rawName, lineSet, prevCoord) {
  const bracket = (String(rawName).match(/\(([^)]*)\)/) || [])[1] || '';
  const base = normName(rawName);
  const cands = stationCands.get(base);
  if (!cands || !cands.length) return null;
  if (cands.length === 1) {
    const c = cands[0];
    /* 单候选也要校验括号注记:候选线路与班次线路无交集 → 站表缺该站(三川(新潟県)→室蘭線 北海道)
       而非无条件取回,否则错配坐标会拉跨整段站序折线 */
    if (bracket && lineSet && c.line && !lineMatches(lineSet, c.line)) return null;
    return c.coords;
  }
  /* 近距候选合并:多候选(站表 + 段端点双登记)彼此 <3km 视为同一站,直接返回最近 */
  {
    let allNear = true, any = null;
    for (const c of cands) {
      for (const d of cands) {
        if (c !== d && geoKm(c.coords, d.coords) > 3) { allNear = false; break; }
      }
      if (!allNear) break;
    }
    if (allNear) return cands[0].coords;
  }
  let best = null, bestScore = -1, bracketMatched = false;
  /* 括号注记为都道府県(江北(佐賀県))而候选站登记了别的都道府県(東京都) → 直接排除该候选。
     佐賀 江北 不在站表,候选只剩东京同名站与段端点反哺坐标,靠线名强匹配(長崎本線=3)选对;
     注意运营者名('西武鉄道''九州旅客鉄道')也以「道」结尾,不是行政区划 —— 只认 都/府/県/北海道 */
  const prefBr = /[都府県]$/.test(bracket) || bracket === '北海道';
  let pool = cands;
  if (prefBr) {
    const p2 = bracket.slice(0, 2);
    const filtered = cands.filter(c => !(/(都|府|県)$/.test(c.op || '') || c.op === '北海道') || (c.op || '').slice(0, 2) === p2);
    if (filtered.length) pool = filtered;
  }
  for (const c of pool) {
    let score = 0, brScore = 0;
    if (bracket) {
      if (c.op && (c.op.includes(bracket.slice(0, 2)) || bracket.slice(0, 2).includes(c.op.slice(0, 2)))) { brScore += 4; }
      if (bracket === '地下鉄' && /地下鉄|高速電気軌道|交通局|市営/.test(c.op)) { brScore += 4; }
      if (c.line && c.line.includes(bracket.slice(0, 2))) { brScore += 3; }
      score += brScore;
      if (brScore > 0) bracketMatched = true;
    }
    if (c.line) {
      for (const ln of lineSet || []) { const s = matchLine(ln, c.line); if (s > 0) { score += s; break; } }
    }
    if (score > bestScore) { bestScore = score; best = c; }
  }
  /* 括号注记(县名后缀)未被任何候选佐证时,只信「强线名匹配」(3: 完全相同/规范化相等/映射表):
     包含式弱匹配(2)会串到 id 相近的其他线(別府(大分県)↔山陽電鉄「本線」);
     强匹配则要求线名规范化后等价,跨城同名线几乎不存在。原阈值 4 连强匹配一起挡掉,
     站表缺站时(小川(熊本県)/荒尾(熊本県) 只剩外地同名候选)整站坐标丢失 */
  const scoreThreshold = (bracket && !bracketMatched) ? 3 : 2;
  if (bestScore >= scoreThreshold && best) return best.coords;
  if (prevCoord) {
    let bd = 1e18, bc = null;
    for (const c of pool) {
      const dx = (c.coords[0] - prevCoord[0]) * Math.cos((c.coords[1] + prevCoord[1]) * Math.PI / 180);
      const dy = c.coords[1] - prevCoord[1];
      const d = dx * dx + dy * dy;
      if (d < bd) { bd = d; bc = c; }
    }
    /* 地理连续性只认可信距离:相邻站间 >60km 的「最近候选」是另一座城市的同名站
       (白沢(秋田県) 只剩 名鉄河和線/指宿枕崎線, 最近也有 300km),宁缺勿错 */
    if (bc && Math.sqrt(bd) * 111.32 <= 60) return bc.coords;
  }
  return null;
}
/* ================= 修复:轨道投影(几何段存在但缺中间站节点,如青函隧道) ================= */
let segGrid = new Map(), weldInfo = new Map();
const GRID = 0.08;
function distToSegmentProj(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const t = ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy || 1e-12);
  const t2 = Math.max(0, Math.min(1, t));
  return { d: Math.hypot(px - (ax + dx * t2), py - (ay + dy * t2)), t: t2 };
}
/* 站坐标 -> 最近几何段投影点
   sName(可选): 站名锚定——投影点若落在段端点(t<0.05 或 >0.95), 要求该端点站名与 sName 匹配,
   否则跳过(防止站坐标吸附到相邻段的粗化端点, 如 宇都宮 被 間々田|小山 尾端点 139.89878 截胡) */
function projToTrack(c, lineSet, sName) {
  if (!c) return null;
  const gx = Math.floor(c[0] / GRID), gy = Math.floor(c[1] / GRID);
  const lat0 = c[1] * Math.PI / 180;
  let best = null, bestD = 1e18;
  for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
    const segs = segGrid.get((gx + dx) * 100000 + (gy + dy));
    if (!segs) continue;
    for (const [a, b, k, ei] of segs) {
      if (lineSet && lineSet.size) {
        const e0 = segIndex.get(k) ? segIndex.get(k)[ei] : null;
        if (!e0 || !lineMatches(lineSet, e0.line)) continue;
      }
      const ax = (a[0] - c[0]) * Math.cos(lat0) * 111.32, ay = (a[1] - c[1]) * 110.57;
      const bx = (b[0] - c[0]) * Math.cos(lat0) * 111.32, by = (b[1] - c[1]) * 110.57;
      const r = distToSegmentProj(0, 0, ax, ay, bx, by);
      if (sName && r.d < 2) {
        /* 站名锚定:仅当投影点实际离"整段首/末端点" <2km 时, 要求该端点站名与当前站匹配,
           否则跳过(宇都宮 与 間々田|小山 尾端点相距仅 13m, 防吸附相邻段粗化端点;
           段中间折线段端点不参与, 防误伤) */
        const coAll = segIndex.get(k)[ei].coords;
        const dHead = geoKm(coAll[0], c), dTail = geoKm(coAll[coAll.length - 1], c);
        if (dHead < 2 || dTail < 2) {
          const sk = k.split('|');
          const endName = dHead < dTail ? normName(sk[0]) : normName(sk[1]);
          if (endName !== sName) continue;
        }
      }
      if (r.d < bestD) { bestD = r.d; best = { segKey: k, ei, a, b, t: r.t }; }
    }
  }
  if (!best || bestD > 10) return null;
  const entry = segIndex.get(best.segKey)[best.ei];
  const co = entry.coords;
  const P = [best.a[0] + (best.b[0] - best.a[0]) * best.t, best.a[1] + (best.b[1] - best.a[1]) * best.t];
  /* 索引定位:在「投影点落在段内(t∈[0,1])」的候选里取离 P 最近的段。
     旧实现取第一个 t∈[0,1] 命中 —— 折线密集时几乎与该点方向垂直的远段也满足 t∈[0,1],
     首命中可能是 20km 外的段(日豊本線 小倉|中津: 行橋 的投影被判到小倉西侧第 21 点,
     截取因此越过站 19.9km, 被端点校验否决 → ソニック 退回站间弦线, 偏离本线 2.5km)。
     允许投影点与段端点重合(>= 0):否则 P 恰好落在段端点时循环一路走到段尾 */
  let i = -1, iBestD = 1e18;
  for (let j = 1; j < co.length; j++) {
    const a = co[j - 1], b = co[j];
    if ((b[0] - a[0]) * (P[0] - a[0]) + (b[1] - a[1]) * (P[1] - a[1]) >= -1e-9 &&
        (a[0] - b[0]) * (P[0] - b[0]) + (a[1] - b[1]) * (P[1] - b[1]) >= -1e-9) {
      const d = distToSegmentProj(P[0], P[1], a[0], a[1], b[0], b[1]).d;
      if (d < iBestD) { iBestD = d; i = j; if (d < 1e-4) break; } /* 度数 1e-4 ≈ 11m,精确命中即停 */
    }
  }
  if (i < 0) i = co.length - 1;
  let sub = 0;
  for (let j = 1; j < i; j++) sub += geoKm(co[j - 1], co[j]);
  sub += geoKm(co[i - 1], P);
  return { segKey: best.segKey, ei: best.ei, entry, co, i, P, lenTo0: sub, lenToN: entry.len - sub, na: best.segKey.split('|')[0], nb: best.segKey.split('|')[1] };
}
const segSubCache = new Map();
/* 位置到途经线路的最近距离(网格近邻 + 线路匹配; >8km 视为线路外)。
   本格命中(≈轨道上)即早退, 避免 3×3 全扫 —— 路径中点大多在线, 9 倍提速 */
function distToLineSet(lng, lat, lineSet) {
  if (!lineSet || !lineSet.size) return 0;
  const gx = Math.floor(lng / GRID), gy = Math.floor(lat / GRID);
  const lat0 = lat * Math.PI / 180;
  let best = 1e9;
  const scan = (segs) => {
    if (!segs) return;
    for (const [a, b, k, ei] of segs) {
      const e0 = segIndex.get(k) ? segIndex.get(k)[ei] : null;
      if (!e0 || !lineMatches(lineSet, e0.line)) continue;
      const ax = (a[0] - lng) * Math.cos(lat0) * 111.32, ay = (a[1] - lat) * 110.57;
      const bx = (b[0] - lng) * Math.cos(lat0) * 111.32, by = (b[1] - lat) * 110.57;
      const dx2 = bx - ax, dy2 = by - ay;
      const t = ((-ax) * dx2 + (-ay) * dy2) / (dx2 * dx2 + dy2 * dy2 || 1e-12);
      const t2 = Math.max(0, Math.min(1, t));
      const d = Math.hypot(0 - (ax + dx2 * t2), 0 - (ay + dy2 * t2));
      if (d < best) best = d;
    }
  };
  scan(segGrid.get(gx * 100000 + gy));
  if (best < 0.05) return best; /* 已在线(50m), 无需扫邻格 */
  for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
    if (dx === 0 && dy === 0) continue;
    scan(segGrid.get((gx + dx) * 100000 + (gy + dy)));
  }
  return best;
}
/* 同段截取:A/B 投影落在同一几何段时,沿段截取 A→B 子路径(覆盖几何段存在但缺中间站节点) */
function segSubPath(A, B, ca, cb, lineSet) {
  const key = A + '|' + B + (lineSet ? '|' + [...lineSet].sort().join(',') : '');
  if (segSubCache.has(key)) return segSubCache.get(key);
  if (!ca || !cb) { segSubCache.set(key, null); return null; }
  const pa = projToTrack(ca, lineSet, normName(A)), pb = projToTrack(cb, lineSet, normName(B));
  let out = null;
  if (pa && pb) {
    const ka = pa.segKey, kb = pb.segKey;
    const revA = ka.split('|')[1] + '|' + ka.split('|')[0];
    if (ka === kb || revA === kb) {
      const sameEntry = pa.entry === pb.entry;
      /* 同几何正反注册(黒磯|宇都宮 vs 宇都宮|黒磯):len 近似相等 + 端点互换 */
      const sameGeo = !sameEntry && Math.abs(pa.entry.len - pb.entry.len) < 0.01 &&
        geoKm(pa.co[0], pb.co[pb.co.length - 1]) < 0.1 && geoKm(pa.co[pa.co.length - 1], pb.co[0]) < 0.1;
      if (sameEntry || sameGeo) {
        const co = pa.co;
        const ia = pa.i;
        let ib = ia, bd = 1e18;
        if (sameEntry) ib = pb.i;
        else {
          /* pb 投影点映射到 pa 折线(同几何反向注册时定位一致索引) */
          for (let j = 1; j < co.length; j++) {
            const d = distToSegmentProj(pb.P[0], pb.P[1], co[j-1][0], co[j-1][1], co[j][0], co[j][1]).d;
            if (d < bd) { bd = d; ib = j; }
          }
        }
        if (ia !== ib) {
          /* 截取方向只由折线索引决定, 与段的正反注册无关。旧逻辑用 stationCoord.get(段首站名)
             判 dirRev —— 同名站(中津: 大阪/大分)会解析错站, 把 杵築→別府 的截取整体反转,
             再被端点校验拒绝, 该区间只能退回骨架弦线 */
          const sub = ia < ib ? co.slice(ia, ib + 1) : co.slice(ib, ia + 1).slice().reverse();
          if (sub.length >= 2) out = withLen(sub);
        } else if (geoKm(pa.P, pb.P) > 0.1) {
          /* 同折线段:两点投影点间直接连线(站距 < 段点密度时也能定位) */
          out = withLen([pa.P, pb.P]);
        }
      }
    } else {
      /* 边界站: A/B 落在不同 key 的几何上, 但 B 恰是 pa 的端点站(別府→大分: 大分 是 中津|大分
         的尾点, 只因同名站在佐伯|大分 上也注册了一次), 截取 pa 的剩余部分 */
      const BND = 0.5, co = pa.co, ia = pa.i, cn = co.length - 1;
      let sub = null;
      if (geoKm(cb, co[cn]) <= BND) sub = co.slice(ia);
      else if (geoKm(cb, co[0]) <= BND) sub = co.slice(0, ia + 1).slice().reverse();
      else if (geoKm(ca, pb.co[0]) <= BND) sub = pb.co.slice(0, pb.i + 1);
      else if (geoKm(ca, pb.co[pb.co.length - 1]) <= BND) sub = pb.co.slice(pb.i).slice().reverse();
      if (sub && sub.length >= 2) out = withLen(sub);
    }
  }
  /* 端点校验(修复鹿児島本線等粗粒度长段折线在区间内打结/乱序导致的截取错位):
     截取子路径端点必须与 A/B 站坐标匹配, 偏差 >1.5km 视为截取失败 —— 返回 null,
     让 officialPath(每区间官方短折线, 干净) 接管, 避免列车沿错误长段一路乱跑。
     二十二轮:3km→1.5km —— 銚子電気鉄道線 笠上黒生→本銚子 的 cb 被投影到 2.0km 外的
     邻段长段上,反向截取后列车沿区间逆向折返;收紧后此类失配交给 officialPath 正向接管 */
  if (out && out.coords.length >= 2) {
    const c0 = out.coords[0], cN = out.coords[out.coords.length - 1];
    if (geoKm(c0, ca) > 1.5 || geoKm(cN, cb) > 1.5) out = null;
  }
  if (segSubCache.size > 40000) segSubCache.clear();
  segSubCache.set(key, out);
  return out;
}
/* ================= 修复:站序重建折线库(几何缺失区间用时刻表停站序列重建轨道走向) ================= */
let seqCoordsCache = [], seqIdx = new Map();
const routeCache = new Map(), routeCoreCache = new Map();
function routeCore(A, B, lineSet, mode) {
  const ckey = A + '|' + B + '|' + (mode === 'max' ? 'x' : 'n');
  const cc = routeCoreCache.get(ckey);
  if (cc !== undefined) return cc;
  const la = seqIdx.get(A), lb = seqIdx.get(B);
  if (!la || !lb) { routeCoreCache.set(ckey, null); return null; }
  let best = null, bestScore = mode === 'max' ? -1 : 1e18;
  for (const [ea, ia] of la) {
    for (const [eb, ib] of lb) {
      if (ea !== eb || ia >= ib) continue;
      const ent = seqCoordsCache[ea];
      const span = ib - ia;
      if (span > 40) continue;
      const coords = ent.C.slice(ia, ib + 1);
      if (coords.length < 2) continue;
      const ca0 = coords[0], cb0 = coords[coords.length - 1];
      const straight = geoKm(ca0, cb0);
      let L = 0;
      for (let k = 1; k < coords.length; k++) L += geoKm(coords[k - 1], coords[k]);
      if (straight > 0.1 && L > straight * 2.6 + 8) continue;
      const match = lineSet && ent.ls && [...lineSet].some(l => ent.ls.has(l));
      const score = mode === 'max' ? span + (match ? 0.5 : 0) : span - (match ? 0.5 : 0);
      if ((mode === 'max' && score > bestScore) || (mode !== 'max' && score < bestScore)) {
        bestScore = score; best = { S: ent.S.slice(ia, ib + 1), C: coords };
      }
    }
  }
  if (routeCoreCache.size > 60000) routeCoreCache.clear();
  routeCoreCache.set(ckey, best);
  return best;
}
function refinePath(base, lineSet, depth) {
  const S = base.S, C = base.C;
  if (depth <= 0 || S.length < 3) return base;
  const newS = [S[0]], newC = [C[0]];
  for (let k = 1; k < S.length; k++) {
    const sub = routeCore(S[k - 1], S[k], lineSet, 'max');
    if (sub && sub.S.length > 2 && sub.C.length > 2) {
      const r = refinePath(sub, lineSet, depth - 1);
      newS.push(...r.S.slice(1)); newC.push(...r.C.slice(1));
    } else {
      newS.push(S[k]); newC.push(C[k]);
    }
  }
  return { S: newS, C: newC };
}
function routeByStops(A, B, lineSet) {
  const key = A + '|' + B;
  const cached = routeCache.get(key);
  if (cached !== undefined) return cached;
  let base = routeCore(A, B, lineSet, 'min');
  if (!base || base.C.length <= 2) {
    const alt = routeCore(A, B, lineSet, 'max');
    if (alt && (!base || alt.C.length > base.C.length)) base = alt;
  }
  const out = base ? withLen(refinePath(base, lineSet, 3).C) : null;
  if (routeCache.size > 40000) routeCache.clear();
  routeCache.set(key, out);
  return out;
}
/* 折线 + 累计长封装(避免 trainPosition 每帧重算) */
function withLen(path) {
  const cum = new Float64Array(path.length);
  let L = 0;
  for (let k = 1; k < path.length; k++) {
    const dx = (path[k][0] - path[k-1][0]) * Math.cos((path[k][1] + path[k-1][1]) / 2 * Math.PI / 180) * 111.32;
    const dy = (path[k][1] - path[k-1][1]) * 110.57;
    L += Math.hypot(dx, dy); cum[k] = L;
  }
  return { coords: path, cum, len: L };
}
/* ================= 索引构建(分片化:每 64 次迭代让出主线程,避免长阻塞白屏) ================= */
async function buildStaticIndexAsync(onPhase) {
  const report = f => { if (onPhase) onPhase(f); };
  /* 基于时间的分片:连续工作 >16ms 才让出一次主线程(界面不卡,开销≈0) */
  let lastYieldT = performance.now();
  let lastHbT = 0;
  /* 心跳:0→0.4 全量扫描阶段低端 CPU 可达 50s+,期间没有 setPct ——
     按 500ms 节流喂一次看门狗,防止"正在构建"被误判为"卡死" */
  const hb = () => { const n = performance.now(); if (n - lastHbT > 500) { lastHbT = n; window.__bootTick = Date.now(); } return n; };
  const ck = async () => {
    const n = hb();
    if (n - lastYieldT > 16) { lastYieldT = n; await yieldToUI(); }
  };
  /* 热循环版:同步心跳,仅在需要让出时返回 Promise —— 调用处 `const _y = ckHot(); if (_y) await _y;`,
     常态零微任务开销(逐要素循环上百万次,async 包装会累积可感知的 1-2s) */
  const ckHot = () => {
    const n = hb();
    if (n - lastYieldT > 16) { lastYieldT = n; return yieldToUI(); }
  };
  stationCoord = new Map(); stationCoordLine = new Map(); stationLines = new Map();
  endCoord = new Map(); nameOf = new Map();
  staFC.features.forEach(f => {
    const p = f.properties, c = f.geometry.coordinates;
    const nk = normName(p.station);
    if (!nameOf.has(nk)) nameOf.set(nk, p.station);
    if (!stationCoord.has(nk)) stationCoord.set(nk, c);
    if (p.line) {
      stationCoordLine.set(normName(p.line) + '|' + nk, c);
      if (!stationLines.has(nk)) stationLines.set(nk, new Set());
      stationLines.get(nk).add(p.line);
    }
  });
  segIndex = new Map(); adj = new Map();
  const polyCache = new Map();
  /* 同名站跨城坐标防护:站表按名去重只留首个同名站(江北 = 東京 舎人ライナー),该坐标若离
     本段两端点都 >30km 就是同名异城站,不能拿来定向 —— 否则 佐賀→江北 段被判反向,
     江北 候选被反登记成佐賀 坐标,列车停站后跨城瞬移 911km */
  function staCoordNearSeg(c, coords) {
    if (!c) return null;
    return (geoKm(c, coords[0]) < 30 || geoKm(c, coords[coords.length - 1]) < 30) ? c : null;
  }
  /* 2026-11-07 源几何纯尖刺清洗(逐条白名单):
     成田線 成田|下総松崎、池袋線 飯能|東飯能、名古屋・三重線 久居|桃園(≥2 中间点);
     宝塚南口|宝塚、伊万里|東山代(单段 A→B→A,minSpan=1)。
     只删整段重复往返(前后点距≤0.8m),首末点与其余几何不动。 */
  const SPIKE_FIX = new Map([
    ['成田線|成田|下総松崎', 2],
    ['池袋線・西武秩父線|飯能|東飯能', 2],
    ['名古屋・三重線|久居|桃園', 2],
    ['神戸線・宝塚線・伊丹線|宝塚南口|宝塚', 1],
    ['西九州線|伊万里|東山代', 1],
  ]);
  function stripRetrace(coords, minSpan) {
    const n = coords.length;
    if (n < 3) return coords;
    const out = [coords[0]];
    let i = 1;
    while (i < n) {
      let j = i + 1;
      while (j < n && geoKm(coords[j], out[out.length-1]) * 1000 > 0.8) j++;
      if (j < n && j - i >= minSpan) {
        let ok = true;
        for (let k = 0; k <= (j - i - 1) / 2; k++) {
          if (geoKm(coords[i+k], coords[j-1-k]) * 1000 > 0.8) { ok = false; break; }
        }
        if (ok) { i = j + 1; continue; }
      }
      out.push(coords[i]); i++;
    }
    return out;
  }
  /* 尖刺根部:回程终点与出发端重合,根部顶点与相邻两点近共线(>170°)。
     只查首端(这两处尖刺都在 feature 起点),不碰尾部几何。 */
  function stripStartBase(coords) {
    if (coords.length < 3) return coords;
    const a = coords[0], b = coords[1], c = coords[2];
    const cosf = Math.cos(b[1] * Math.PI / 180);
    const ax = (b[0]-a[0]) * cosf * 111.32, ay = (b[1]-a[1]) * 110.57;
    const bx = (c[0]-b[0]) * cosf * 111.32, by = (c[1]-b[1]) * 110.57;
    const la = Math.hypot(ax, ay), lb = Math.hypot(bx, by);
    if (la < 0.02 || lb < 0.02) return coords;
    return (ax*bx + ay*by) / la / lb < -0.985 ? [a].concat(coords.slice(2)) : coords;
  }
  function register(a, b, coords, line, color, kind) {
    /* 方向修复:源数据部分段 from/to 与坐标方向相反(如上越新幹線「大宮|熊谷」coords 实为熊谷→大宮),
       导致路径从错误端开始。用站表权威坐标判断:coords[0] 应接近 key 前站 */
    if (coords.length >= 2) {
      const ca = staCoordNearSeg(stationCoord.get(normName(a)), coords);
      const cb = staCoordNearSeg(stationCoord.get(normName(b)), coords);
      if (ca && cb && geoKm(ca, cb) > 0.5 && geoKm(coords[0], cb) + geoKm(coords[coords.length - 1], ca) <
                       geoKm(coords[0], ca) + geoKm(coords[coords.length - 1], cb)) {
        coords = coords.slice().reverse();
      } else if ((ca || cb) && !(ca && cb)) {
        /* 单侧已知:对端站不在站表(成田線 久住/大戸),双端判定失效 —— 只要求已知站落在
           对应端。该段反向注册曾把成田/久住 停站坐标互换、佐原取到大戸坐标,列车在
           下総神崎→大戸 整区间折返。异端须明显更近(差 >0.25km)且 <2.5km 才翻转,
           防跨城同名站坐标(叡山本線 八幡前 ~108km)误判 */
        const k = ca || cb, isA = !!ca;
        const d0 = geoKm(coords[0], k), d1 = geoKm(coords[coords.length - 1], k);
        const want = isA ? d0 : d1, other = isA ? d1 : d0;
        if (other + 0.25 < want && other < 2.5) coords = coords.slice().reverse();
      }
    }
    let pc = polyCache.get(coords);
    if (!pc) {
      const cum = new Float64Array(coords.length); let L = 0;
      for (let i = 1; i < coords.length; i++) {
        const dx = (coords[i][0]-coords[i-1][0]) * Math.cos((coords[i][1]+coords[i-1][1])/2 * Math.PI/180) * 111.32;
        const dy = (coords[i][1]-coords[i-1][1]) * 110.57;
        L += Math.hypot(dx, dy); cum[i] = L;
      }
      pc = { cum, len: L }; polyCache.set(coords, pc);
    }
    const na = normName(a), nb = normName(b);
    const k = na + '|' + nb;
    if (!segIndex.has(k)) segIndex.set(k, []);
    segIndex.get(k).push({ coords, cum: pc.cum, len: pc.len, line: line || '', color: color || '', kind: kind || '鉄道' });
    if (!adj.has(na)) adj.set(na, new Set());
    if (!adj.has(nb)) adj.set(nb, new Set());
    adj.get(na).add(nb); adj.get(nb).add(na);
    if (line) {
      const lk = normName(line);
      if (!endCoord.has(lk + '|' + na)) endCoord.set(lk + '|' + na, coords[0]);
      if (!endCoord.has(lk + '|' + nb)) endCoord.set(lk + '|' + nb, coords[coords.length - 1]);
      if (!lineColor.has(line)) lineColor.set(line, color || '#4f8ef7');
      if (!lineKind.has(line)) lineKind.set(line, kind || '鉄道');
      if (!stationLines.has(na)) stationLines.set(na, new Set());
      if (!stationLines.has(nb)) stationLines.set(nb, new Set());
      stationLines.get(na).add(line); stationLines.get(nb).add(line);
    }
  }
  for (const f of segFC.features) {
    const p = f.properties, g = f.geometry;
    const parts = g.type === 'MultiLineString' ? g.coordinates : [g.coordinates];
    for (let pi = 0; pi < parts.length; pi++) {
      let co = parts[pi];
      if (co.length < 2) continue;
      /* 纯尖刺清洗只动白名单源折线;结果回写 segFC,渲染层也同步干净 */
      const minSpan = SPIKE_FIX.get(p.line + '|' + p.from + '|' + p.to);
      if (minSpan) {
        co = stripStartBase(stripRetrace(co, minSpan));
        parts[pi] = co;
        if (g.type !== 'MultiLineString') g.coordinates = co;
      }
      register(p.from, p.to, co, p.line, p.color, p.kind);
      const rev = co.slice().reverse();
      register(p.to, p.from, rev, p.line, p.color, p.kind);
    }
    const _y = ckHot(); if (_y) await _y;
  }
  /* ===== 修复:同名站候选表(站表 line/op + 几何段端点反哺) ===== */
  stationCands.clear();
  for (const f of staFC.features) {
    const p = f.properties, c = f.geometry.coordinates;
    addCand(normName(p.station), p.op, p.line, c);
  }
  for (const f of segFC.features) {
    const p = f.properties, g = f.geometry;
    const parts = g.type === 'MultiLineString' ? g.coordinates : [g.coordinates];
    const lnk = normName(p.line);
    for (const co of parts) {
      if (co.length < 2) continue;
      const fm = normName(p.from), to = normName(p.to);
      /* 线语境坐标优先(同名站按线消歧),否则用距本段端点 <30km 的站表坐标 */
      const cfa = stationCoordLine.get(lnk + '|' + fm) || staCoordNearSeg(stationCoord.get(fm), co);
      const cta = stationCoordLine.get(lnk + '|' + to) || staCoordNearSeg(stationCoord.get(to), co);
      let c0 = co[0], cN = co[co.length - 1];
      /* 方向修复:原始段可能 from/to 与坐标方向相反(如 宇都宮|黒磯 段 co 实为黒磯→宇都宮),
         登记端点必须与站名对应,否则把相邻站坐标混入候选(近距合并被 16km 噪声破坏) */
      if (cfa && cta && geoKm(c0, cta) + geoKm(cN, cfa) < geoKm(c0, cfa) + geoKm(cN, cta)) {
        c0 = co[co.length - 1]; cN = co[0];
      }
      /* 单段要素且已知站坐标离对应端点 >2.5km → 该端点不是这个站(残段/错标),不入候选 */
      const okA = parts.length === 1 ? (!cfa || geoKm(c0, cfa) <= 2.5) : true;
      const okN = parts.length === 1 ? (!cta || geoKm(cN, cta) <= 2.5) : true;
      if (okA) addCand(fm, '', p.line, c0);
      if (okN) addCand(to, '', p.line, cN);
    }
    const _y2 = ckHot(); if (_y2) await _y2;
  }
  /* ===== 修复:轨道段网格索引(投影接入) ===== */
  segGrid = new Map();
  for (const [k, arr] of segIndex) {
    for (let ei = 0; ei < arr.length; ei++) {
      const e = arr[ei];
      const co = e.coords;
      for (let i = 1; i < co.length; i++) {
        const a = co[i - 1], b = co[i];
        const gx0 = Math.floor(Math.min(a[0], b[0]) / GRID), gx1 = Math.floor(Math.max(a[0], b[0]) / GRID);
        const gy0 = Math.floor(Math.min(a[1], b[1]) / GRID), gy1 = Math.floor(Math.max(a[1], b[1]) / GRID);
        for (let gx = gx0; gx <= gx1; gx++) for (let gy = gy0; gy <= gy1; gy++) {
          const gk = gx * 100000 + gy;
          if (!segGrid.has(gk)) segGrid.set(gk, []);
          segGrid.get(gk).push([a, b, k, ei]);
        }
      }
      await ck();
    }
  }
  /* ===== 修复:段中间点焊接(几何段在某中间点与另一段端点交汇时分割注册,使图连通) ===== */
  weldInfo = new Map();
  await (async function weldSegments() {
    const epGrid = new Map(), EPS = 0.08, WELD_KM = 0.18;
    const addEp = (c, nm) => {
      const gx = Math.floor(c[0] / EPS), gy = Math.floor(c[1] / EPS);
      const gk = gx * 100000 + gy;
      if (!epGrid.has(gk)) epGrid.set(gk, []);
      epGrid.get(gk).push([c[0], c[1], nm]);
    };
    for (const [k, arr] of segIndex) {
      const [na, nb] = k.split('|');
      for (const e of arr) {
        addEp(e.coords[0], na); addEp(e.coords[e.coords.length - 1], nb);
      }
    }
    const snap = [...segIndex.entries()];
    for (const [k, arr] of snap) {
      const [na, nb] = k.split('|');
      for (let ei = 0; ei < arr.length; ei++) {
        const e = arr[ei];
        const co = e.coords;
        if (co.length < 4) continue;
        for (let i = 1; i < co.length - 1; i += 1) {
          const gx = Math.floor(co[i][0] / EPS), gy = Math.floor(co[i][1] / EPS);
          let hit = null, hitD = 1e18;
          for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
            const cell = epGrid.get((gx + dx) * 100000 + (gy + dy));
            if (!cell) continue;
            for (const [ex, ey, nm] of cell) {
              if (nm === na || nm === nb) continue;
              const d = geoKm([ex, ey], co[i]);
              if (d < hitD) { hitD = d; hit = nm; }
            }
          }
          if (hit && hitD <= WELD_KM) {
            register(na, hit, co.slice(0, i + 1), e.line, e.color, e.kind);
            register(hit, nb, co.slice(i), e.line, e.color, e.kind);
            const wk = k + '#' + ei;
            if (!weldInfo.has(wk)) weldInfo.set(wk, []);
            weldInfo.get(wk).push({ idx: i, node: hit });
            break;
          }
        }
        await ck();
      }
    }
  })();
  report(0.4); await yieldToUI();
  /* ===== 修复:站序折线库(几何缺失区间用时刻表停站序列重建轨道走向) ===== */
  seqCoordsCache = []; seqIdx = new Map();
  await (async function buildSeqCoords() {
    const seen = new Set();
    for (const tid in tmaps) {
      const v = tmaps[tid];
      if (!v || !v.s_jas || v.s_jas.length < 2) continue;
      const raw = v.s_jas;
      const lsSet = new Set((v.lines || []).map(normName));
      const S = raw.map(normName);
      const skey = S.join('|');
      if (seen.has(skey)) continue;
      seen.add(skey);
      const C = [];
      const keepIdx = [];
      for (let i = 0; i < raw.length; i++) {
        const c = resolveCoord(raw[i], lsSet) || stationCoord.get(S[i]);
        if (c) { C.push([c[0], c[1]]); keepIdx.push(i); }
      }
      const S2 = [], C2 = [];
      for (let k = 0; k < keepIdx.length; k++) {
        const idx = keepIdx[k];
        if (k > 0) {
          const d = geoKm(C[k - 1], C[k]);
          if (d > 250) continue;
        }
        S2.push(S[idx]); C2.push(C[k]);
      }
      if (C2.length >= 2) seqCoordsCache.push({ S: S2, C: C2, ls: lsSet });
      await ck();
    }
    for (let ei = 0; ei < seqCoordsCache.length; ei++) {
      const S = seqCoordsCache[ei].S;
      for (let i = 0; i < S.length; i++) {
        if (!seqIdx.has(S[i])) seqIdx.set(S[i], []);
        seqIdx.get(S[i]).push([ei, i]);
      }
    }
  })();
  report(0.6); await yieldToUI();
  // 路线搜索图 v2:节点 = (站,线),乘车边沿段,换乘边需同站坐标 < 800m(防异地同名站焊接)
  routeNodes = new Map(); routeGraph = new Map(); stationLinesAt = new Map();
  function nodeKey(st, ln) { return st + '|' + ln; }
  function pushEdge(from, to, km, line) {
    if (!routeGraph.has(from)) routeGraph.set(from, []);
    routeGraph.get(from).push({ to, km, line });
  }
  for (const [k, arr] of segIndex) {
    const [a, b] = k.split('|');
    for (const e of arr) {
      const ln = normName(e.line) || e.line;
      const na = nodeKey(a, ln), nb = nodeKey(b, ln);
      if (na === nb) continue;
      if (!routeNodes.has(na)) routeNodes.set(na, { st: a, ln, x: e.coords[0][0], y: e.coords[0][1] });
      if (!routeNodes.has(nb)) routeNodes.set(nb, { st: b, ln, x: e.coords[e.coords.length-1][0], y: e.coords[e.coords.length-1][1] });
      pushEdge(na, nb, e.len, e.line);
    }
  }
  // 用时刻表乘车对补全路线图(覆盖无几何区间——路线搜索真正跟随时刻表网络)。
  // 坐标只允许线语境解析(严格防同名站跨城市焊接);线路取该区段所有乘车线路中两端都可解析的第一条
  const pairLines = new Map();
  for (const tid in tmaps) {
    const v = tmaps[tid], s = v.s_jas, L = (v.lines || []).map(normName).filter(Boolean);
    if (!L.length) continue;
    for (let i = 0; i < s.length - 1; i++) {
      const a = normName(s[i]), b = normName(s[i+1]);
      if (a === b) continue;
      const k = a < b ? a + '|' + b : b + '|' + a;
      let set = pairLines.get(k);
      if (!set) { set = new Set(); pairLines.set(k, set); }
      for (const ln of L) if (set.size < 6) set.add(ln);
    }
  }
  for (const [k, lineSet] of pairLines) {
    const [a, b] = k.split('|');
    let chosen = null;
    for (const lnN of lineSet) {
      const ca = endCoord.get(lnN + '|' + a) || stationCoordLine.get(lnN + '|' + a);
      const cb = endCoord.get(lnN + '|' + b) || stationCoordLine.get(lnN + '|' + b);
      if (ca && cb) { chosen = { ln: lnN, ca, cb }; break; }
    }
    if (!chosen) continue;
    const { ln: lnN, ca, cb } = chosen;
    const na = nodeKey(a, lnN), nb = nodeKey(b, lnN);
    if (na === nb) continue;
    if (!routeNodes.has(na)) routeNodes.set(na, { st: a, ln: lnN, x: ca[0], y: ca[1] });
    if (!routeNodes.has(nb)) routeNodes.set(nb, { st: b, ln: lnN, x: cb[0], y: cb[1] });
    if ((routeGraph.get(na) || []).some(e => e.to === nb)) continue; // 已有几何边
    const km = Math.hypot((cb[0]-ca[0]) * 111.32 * Math.cos((ca[1]+cb[1])/2 * Math.PI/180), (cb[1]-ca[1]) * 110.57);
    pushEdge(na, nb, km, lnN);
    pushEdge(nb, na, km, lnN);
    await ck();
  }
  for (const [nk, info] of routeNodes) {
    if (!stationLinesAt.has(info.st)) stationLinesAt.set(info.st, []);
    stationLinesAt.get(info.st).push(nk);
  }
  for (const [st, nodes] of stationLinesAt) {
    for (let i = 0; i < nodes.length; i++) for (let j = i + 1; j < nodes.length; j++) {
      const A = routeNodes.get(nodes[i]), B = routeNodes.get(nodes[j]);
      const dx = (A.x - B.x) * 111.32 * Math.cos((A.y + B.y) / 2 * Math.PI / 180);
      const dy = (A.y - B.y) * 110.57;
      if (Math.hypot(dx, dy) < 0.8) { pushEdge(nodes[i], nodes[j], TRANSFER_KM, ''); pushEdge(nodes[j], nodes[i], TRANSFER_KM, ''); }
    }
    await ck();
  }
  report(0.9); await yieldToUI();
  // 搜索索引(显示名 + 多语别名: zh 简体中文 / en 罗马音 / kana 假名, Set 去重 O(n) 替代原 some 全扫)
  searchIndex = []; lineIndex = Array.from(lineColor.keys());
  const seenSt = new Set();
  staFC.features.forEach(f => {
    const n = f.properties.station; if (seenSt.has(n)) return; seenSt.add(n);
    const alt = NAME_I18N && NAME_I18N.stations ? NAME_I18N.stations[n] : null;
    searchIndex.push({ n, c: f.geometry.coordinates, zh: toZh(n), en: alt ? alt.en || '' : '', kana: alt ? alt.kana || '' : '' });
  });
  searchIndex.sort((a, b) => a.n.length - b.n.length);
  lineIndex = lineIndex.map(l => ({ n: l, zh: toZh(l), en: (NAME_I18N && NAME_I18N.lines ? NAME_I18N.lines[l] : '') || '' })).sort((a, b) => a.n.length - b.n.length);
  report(1);
  $('dNet').textContent = lineIndex.length.toLocaleString() + ' / ' + searchIndex.length.toLocaleString();
}
let routeGraph = null, routeNodes = null, stationLinesAt = null;

/* tmap 级几何共享:jasN/linesN/lineSet/stopC/sk 系列/包围盒只由 t.t 决定(2026-10-29 全量普查:
   95,030 班次 / 9,512 个 tmap,同组内停站坐标/骨架/线路集合零分歧),旧实现 9.5 万班次各复制
   一份 = 移动端数百 MB 堆峰。班次对象只保留时刻(dep/arr/sStart/sRun)与引用。
   400km/h 错配剔除用组内首班次的时间窗判定;普查零分歧,未来若出现组内分歧,影响仅是该组
   共用首班次的剔除结果(与既有 per-trip 判定同为启发式)。 */
const tripGeoCache = new Map();
/* 线路集合按内容驻留:同一条运行线(线路组成相同)的不同 tmap 共享同一个 Set,
   lineMatches 的规范化集合与按线名结果缓存也随之共享。 */
const lineSetPool = new Map();
function pooledLineSet(linesN) {
  const key = linesN.join('\u0001');
  let s = lineSetPool.get(key);
  if (!s) {
    s = new Set(linesN);
    if (lineSetPool.size > 30000) lineSetPool.clear();
    lineSetPool.set(key, s);
  }
  return s;
}
/* 班次解析(分片化):s 首项=首站发车分钟,之后为相对前一站事件的差值(arr, dep 交替,终点只有 arr) */
async function parseTripsAsync(json, onPhase, keepGeo) {
  if (!keepGeo) tripGeoCache.clear(); /* 换日/换数据档:几何缓存随新 tmaps 重建；同一天切窗口时复用 */
  const trips = [];
  const T0 = json.T || [];
  const n0 = T0.length;
  tripsByStation = new Map(); // 站→班次索引:车站时刻表抽屉秒开(替代每次全表扫描)
  /* 基于时间分片:连续解析 >16ms 让出一次主线程,进度平滑、界面不卡 */
  let lastYieldT = performance.now();
  for (let idx = 0; idx < n0; idx++) {
    const t = parseTrip(T0[idx]);
    if (!t) continue;
    trips.push(t);
    for (let i = 0; i < t.N; i++) {
      const nk = t.jasN[i];
      if (!tripsByStation.has(nk)) tripsByStation.set(nk, []);
      tripsByStation.get(nk).push(t);
    }
    const n = performance.now();
    if (n - lastYieldT > 16) {
      lastYieldT = n;
      if (onPhase) onPhase(idx / n0);
      await yieldToUI();
    }
  }
  if (onPhase) onPhase(1);
  return trips;
}
function parseTrip(t) {
  const tm = tmaps[t.t];
  if (!tm || !tm.s_jas || tm.s_jas.length < 2) return null;
  const sArr = t.s.split(',');
  const N = tm.s_jas.length;
  if (sArr.length !== 2 * N - 2) return null;
  const s = new Float64Array(sArr.length);
  for (let i = 0; i < sArr.length; i++) s[i] = +sArr[i];
  const dep = new Float64Array(N), arr = new Float64Array(N);
  dep[0] = s[0];
  for (let i = 1; i < N; i++) {
    arr[i] = dep[i-1] + s[2*i - 1];
    dep[i] = (i < N - 1) ? arr[i] + s[2*i] : arr[i];
  }
  const [w0, w1] = t.w.split(',').map(Number);
  /* 零运行时长区间平滑(时刻表分钟取整致 run=0: 旧逻辑整区间卡起点站、到点瞬移, 路面电车扎堆抽搐):
     给零区间分配 0.5min 平滑窗, 优先"借用本站停车末段"(车在停车最后 0.5min 滑向下一站),
     本站无停车可借时, 窗口落在到达时刻前 0.25min(与前区间尾段微量重叠, 幅度仅几十米) */
  const sStart = new Float64Array(Math.max(0, N - 1)), sRun = new Float64Array(Math.max(0, N - 1));
  for (let i = 0; i < N - 1; i++) {
    const run = arr[i+1] - dep[i];
    if (run > 0) { sStart[i] = dep[i]; sRun[i] = run; }
    else {
      const dwell = dep[i] - arr[i];           // 本站停车时长
      const borrow = Math.min(0.25, Math.max(0, dwell));
      if (borrow > 0.05) {
        sRun[i] = borrow;
        sStart[i] = arr[i+1] - borrow;         // 有停站:借用停站时间,提前 ≤15s
      } else {
        /* dwell=0:不停站、不借时间。窗口推到 dep 之后 0.25min,列车到站即按
           通过速度离开:视觉停站 0、发车不提前;到下一站晚 ≤15s,仍在时刻表
           1min 量化内。位置从本站连续滑到下一站,不插停站保持。 */
        sRun[i] = 0.25;
        sStart[i] = dep[i];
      }
    }
  }
  const lines = tm.lines || [];
  const jas = tm.s_jas;
  let geo = tripGeoCache.get(t.t);
  if (!geo) { geo = buildTripGeo(t.t, N, jas, lines, arr, dep); tripGeoCache.set(t.t, geo); }
  /* g: 列车等级(性能改善分层用,见 GRADE_SH/EX/RP);后 7 个字段为渲染期的 LOD/淡入淡出状态,
     在此一并声明以固定对象形状(9.5 万个班次,避免运行时反复触发隐藏类迁移)。
     _k: 上次成功解算得到的线路类型(KINDS 之一),用于让「类型过滤」也走淡入淡出
     _seen: 空间网格查询的帧戳(班次跨多格时去重,避免重复入 eligible) */
  return { t: t.t, r: t.r, i: t.i || '', rd: t.d ? new Set(t.d) : null, rx: t.x ? new Set(t.x) : null, g: gradeOf(t.i || ''), _f: 0, _M2: 0, _ok: 0, _fm: 0, _k: null, _seen: 0, _prof: null, nm: tripName(t.i || '', N, jas, geo.linesN), w0, w1, dep, arr, N, jas, jasN: geo.jasN, stopC: geo.stopC, lines, linesN: geo.linesN, lineSet: geo.lineSet, sStart, sRun, skX: geo.skX, skY: geo.skY, skStop: geo.skStop, skCum: geo.skCum, skLen: geo.skLen, bad: geo.bad, skUp: geo.skUp, skDn: geo.skDn, _g: geo, color: typeColor(t.i), mx0: geo.mx0, mx1: geo.mx1, my0: geo.my0, my1: geo.my1, tid: t._ || '', c: t.c || [] };
}

/* 每站坐标: ① 官方权威映射(按车次+站序由官方区间折线端点拼出, 跨城同名天然消歧)
   ② 相邻轨道段端点(几何对齐) ③ 站表线语境 ④ 全局匹配 */
function buildTripGeo(tid, N, jas, lines, arr, dep) {
  const linesN = lines.map(normName);
  const jasN = jas.map(normName);
  const lineSet = pooledLineSet(linesN);
  const smStops = officialStopsFor(tid, N);
  function stopCoordAt(i) {
    /* 站台停点表优先(仅 2026-11-07 批准的修剪类:末端越过站台,如 中央線 金山→名古屋 43m)。
       命中即用站台投影点;未命中走原有站坐标/几何端点链路。 */
    const sp = STOP_PLAT && STOP_PLAT[tid + '|' + i];
    if (sp) return [sp[0], sp[1]];
    /* 按线站台锚点:同一线的所有 tmap 共用该线站台点(東京/両国 B 类) */
    if (STOP_LINE) {
      for (const ln of linesN) {
        const a = STOP_LINE[ln + '|' + jasN[i]];
        if (a) return [a[0], a[1]];
      }
    }
    /* 两侧相邻轨道段在本站的端点若重合(同一几何流水线,差 <0.1km)= 轨道给出的站址。
       三河知立 2024 迁址:station_map 官方站坐标(旧站) 与 segments3d 轨道(新站)
       差 0.88km,官方坐标优先会让列车在旧站位置停、发车瞬移上新线。两端自洽时
       以轨道端点为准(0.3km 内视为正常偏差不折腾,>2km 视为错段不动) */
    let segJoint = null;
    if (i - 1 >= 0 && i + 1 < N) {
      const ep = segIndex.get(jasN[i-1] + '|' + jasN[i]), en = segIndex.get(jasN[i] + '|' + jasN[i+1]);
      if (ep && en) {
        const p1 = ep[0].coords[ep[0].coords.length - 1], p2 = en[0].coords[0];
        if (geoKm(p1, p2) < 0.1) segJoint = p1;
      }
    }
    if (smStops && smStops[i]) {
      const sm = smStops[i];
      if (segJoint && geoKm(sm, segJoint) > 0.3 && geoKm(sm, segJoint) < 2) return segJoint;
      return sm;
    }
    /* 站址候选选择:同一站对可能登记多条线/上下行/反向几何(三河島 常磐線 vs 東北本線
       相距 852m)。旧实现固定取 e[0],stopC 可能落到别线站台;改为取「端点离官方站坐标
       最近」的那条,停站落在本线站台上。 */
    let ref0 = null;
    for (const ln of linesN) { const r0 = stationCoordLine.get(ln + '|' + jasN[i]); if (r0) { ref0 = r0; break; } }
    if (!ref0) ref0 = stationCoord.get(jasN[i]);
    let c = null, cSeg = null;
    const pickEnd = (arr, tail) => {
      let best = null, bd = Infinity;
      for (const e of arr) {
        if (!e.coords || e.coords.length < 2) continue;
        const p = tail ? e.coords[e.coords.length - 1] : e.coords[0];
        const d = ref0 ? geoKm(p, ref0) : 0;
        if (d < bd) { bd = d; best = e; }
      }
      if (!best) return;
      c = tail ? best.coords[best.coords.length - 1] : best.coords[0];
      cSeg = best.coords;
    };
    if (i - 1 >= 0) { const e = segIndex.get(jasN[i-1] + '|' + jasN[i]); if (e) pickEnd(e, true); }
    if (!c && i + 1 < N) { const e = segIndex.get(jasN[i] + '|' + jasN[i+1]); if (e) pickEnd(e, false); }
    /* 2026-11-07 停站位置修正:段端点冒充站址时,若官方站坐标就在这段轨道旁(最近点≤50m)
       且沿轨偏移 >30m,改用「官方站坐标在该段折线上的最近点投影」——不是直接把站坐标
       补到折线末端(那会横向拉出 10–50m 短弦,车停在轨道旁)。
       stopC 因此落在轨道上:停站图标贴线、legSegEntry 裁到尾端投影、无横向 jog。
       数据:无官方 lids 的 597 条区间里 584 条属此类(30-100m 444、100-500m 160,最大 438m
       中央線 新守山→大曽根);离线迁址(三河知立 官方坐标离轨道 0.88km >50m)保持豁免。 */
    if (c && cSeg) {
      const ref = ref0;
      if (ref && geoKm(c, ref) > 0.03) {
        const pj = nearPt(ref, cSeg);
        if (pj && geoKm(ref, pj) <= 0.05) c = pj;
        /* 反向残段(几何在站外截断,官方坐标离折线 >50m):若末段方向的延长线上有站
           (横向≤50m、沿轨 30–300m),停点取延长线落点 —— 与末段共线,不产生横向折角,
           车不再停在站台前方 100–270m。数据:faithful pickSeg 口径下 48 个物理段。 */
        else {
          const te = tailExtend(cSeg, ref);
          if (te) c = te;
        }
      }
    }
    /* 段端点与已有停靠点重合而站名不同 = 官方残段退化(成田線 久住/大戸 不在站表,
       两段共用同一端点):骨架出现零长弦,该区间整段冻结在站上。视为无坐标,交给
       站表线语境/跨站路径/骨架兜底 */
    const dup = p => {
      if (!p) return false;
      for (let j = 0; j < i; j++) {
        const q = stopC[j];
        if (q && jasN[j] !== jasN[i] && Math.abs(p[0] - q[0]) + Math.abs(p[1] - q[1]) < 2e-3) return true;
      }
      return false;
    };
    if (c && dup(c)) c = null;
    /* 段端点冒充站坐标:南千住|三河島 871m 残段的尾端在 南千住 站心 2.35km 外(邻线岔口),
       直接采用会让列车停错位置、发车瞬移 2.35km。站表有本站线语境坐标时以它为准校验 */
    if (c) {
      let ref = null;
      for (const ln of linesN) { const r0 = stationCoordLine.get(ln + '|' + jasN[i]); if (r0) { ref = r0; break; } }
      if (ref && geoKm(c, ref) > 1.2) c = null;
    }
    if (!c) for (const ln of linesN) { const c2 = stationCoordLine.get(ln + '|' + jasN[i]); if (c2 && !dup(c2)) { c = c2; break; } }
    if (c) return c;
    /* 地理消歧锚点取「最近的前一个已知停靠点」而不是 i-1:i-1 可能是 バルーンさが 这类
       无坐标临时站,锚点一丢,江北 就按全局站表取到东京的同名站(日暮里・舎人ライナー),
       到站瞬间瞬移 911km */
    let prev = null;
    for (let j = i - 1; j >= 0; j--) if (stopC[j]) { prev = stopC[j]; break; }
    const c3 = resolveCoord(jas[i], linesN, prev);
    if (c3 && !dup(c3)) return c3;
    /* 多候选同名站且线路/邻站信号都没选中 → 宁缺勿错:全局回退会跨城(江北 佐賀/東京) */
    const cands = stationCands.get(jasN[i]);
    if (cands && cands.length > 1) return null;
    const g = stationCoord.get(jasN[i]);
    if (g && !dup(g)) {
      /* 单候选也查线名:站表缺本站时,唯一候选可能是外地同名站(小川 西武拝島線 vs 鹿児島本線) */
      const c0 = cands && cands[0];
      if (c0 && c0.line && lineSet.size && !lineMatches(lineSet, c0.line)) return null;
      return g;
    }
    return null; /* 不做全局同名回退:跨城同名站会把骨架拉到另一座城市(列车乱飞的根因) */
  }
  const stopC = new Array(N);
  for (let i = 0; i < N; i++) stopC[i] = stopCoordAt(i);
  /* 同名站跨城污染清洗:站表缺站时(白沢(秋田県)/小川(熊本県))只剩外地同名候选,停站坐标
     可能远在另一座城市,列车发车瞬间跨城瞬移 600-880km。相邻站隐含 >500km/h 本已不可能,
     超速对由「离全班次站点中位数更远」的一方认领污染(真站不会和邻站构成超速对) */
  {
    const known = [];
    for (let i = 0; i < N; i++) if (stopC[i]) known.push(i);
    if (known.length >= 2) {
      const lngs = known.map(i => stopC[i][0]).sort((a, b) => a - b);
      const lats = known.map(i => stopC[i][1]).sort((a, b) => a - b);
      const cLng = lngs[lngs.length >> 1], cLat = lats[lats.length >> 1];
      const cosC = Math.cos(cLat * Math.PI / 180);
      const far = p => Math.hypot((p[0] - cLng) * cosC, p[1] - cLat);
      const kmh = (a, b) => {
        const h = Math.max(0.01, (arr[b] - dep[a]) / 60);
        const dx = (stopC[b][0] - stopC[a][0]) * cosC * 111.32;
        const dy = (stopC[b][1] - stopC[a][1]) * 110.57;
        return Math.hypot(dx, dy) / h;
      };
      const kill = new Set();
      for (let k = 1; k < known.length; k++) {
        const a = known[k - 1], b = known[k];
        if (kill.has(a) || kill.has(b) || kmh(a, b) <= 500) continue;
        kill.add(far(stopC[a]) >= far(stopC[b]) ? a : b);
      }
      for (const i of kill) stopC[i] = null;
    }
  }
  // 坐标骨架:相邻已知站间隐含时速 > 400km 的坐标视为错配,剔除
  const skX = [], skY = [], skStop = [];
  let lastGood = null;
  for (let i = 0; i < N; i++) {
    if (!stopC[i]) continue;
    if (lastGood !== null) {
      const li = skStop[skStop.length - 1];
      const hours = Math.max(0.01, (arr[i] - dep[li]) / 60);
      const km = Math.hypot((stopC[i][0]-stopC[li][0]) * 111.32 * Math.cos((stopC[i][1]+stopC[li][1])/2 * Math.PI/180), (stopC[i][1]-stopC[li][1]) * 110.57);
      if (km / hours > 400) continue; // 跨城错配坐标,丢弃该点
    }
    skX.push(stopC[i][0]); skY.push(stopC[i][1]); skStop.push(i);
    lastGood = i;
  }
  let skCum = null, skLen = 0;
  if (skX.length >= 2) {
    skCum = new Float64Array(skX.length);
    for (let i = 1; i < skX.length; i++) {
      const dx = (skX[i]-skX[i-1]) * Math.cos((skY[i]+skY[i-1])/2 * Math.PI/180) * 111.32;
      const dy = (skY[i]-skY[i-1]) * 110.57;
      skLen += Math.hypot(dx, dy); skCum[i] = skLen;
    }
  }
  const bad = skX.length < 2 || skLen < 0.5;
  /* 已知站索引:区间站无坐标时,用上下游最近已知站对重建轨道路径(如磐越西線咲花/日出谷/三川) */
  const skUp = new Int16Array(N), skDn = new Int16Array(N);
  let lastK = -1;
  for (let i = 0; i < N; i++) { skUp[i] = lastK; if (stopC[i]) lastK = i; }
  lastK = -1;
  for (let i = N - 1; i >= 0; i--) { skDn[i] = lastK; if (stopC[i]) lastK = i; }
  /* 视口裁剪包围盒(mercator,含缓冲):渲染帧跳过视野外班次,城市级缩放可省 90%+ 计算 */
  let mx0 = 9, mx1 = -9, my0 = 9, my1 = -9;
  for (let i = 0; i < N; i++) {
    const c = stopC[i]; if (!c) continue;
    const mx = (c[0] + 180) / 360;
    const my = (1 - Math.log(Math.tan(Math.PI/4 + c[1] * Math.PI/360)) / Math.PI) / 2;
    if (mx < mx0) mx0 = mx; if (mx > mx1) mx1 = mx;
    if (my < my0) my0 = my; if (my > my1) my1 = my;
  }
  if (mx0 > mx1) { mx0 = 0; mx1 = 1; my0 = 0; my1 = 1; }
  /* 班次包围盒 = 停站坐标包络(列车插值/骨架均在站间,边距仅防浮点与贴边,~16km) */
  return { jasN, linesN, lineSet, stopC, skX, skY, skStop, skCum, skLen, bad, skUp, skDn,
    mx0: mx0 - 0.0005, mx1: mx1 + 0.0005, my0: my0 - 0.0007, my1: my1 + 0.0007 };
}

/* ---------------- 位置引擎 ---------------- */
function windowShift(t, M) {
  /* 实时延误(二十三轮):t.dly>0 时把实时分钟折回时刻表分钟 —— 位置/活跃窗/跟随/ETA
     全部经由本函数,折算集中在此,非延误班次逐位不变 */
  if (t.dly) M -= t.dly;
  if (M < t.w0 && M + 1440 <= t.w1) return M + 1440;
  if (M > t.w1 && M - 1440 >= t.w0) return M - 1440;
  /* 连挂 1 分钟偏移补偿：后发车的那趟在连挂窗口内时钟往前拨，视觉与前车贴合 */
  if (t._coupleOff && M >= t._coupleT0 && M <= t._coupleT1) return M + t._coupleOff;
  return M;
}
/* 无直接轨道段时,仅限本班次自身线路集合内 BFS;失败则交给骨架线(不跨线兜底,避免窜线) */const bfsMemo = new Map();
function findPathOnLines(A, B, lineSet, rawA, rawB) {
  const lsKey = lineSet ? [...lineSet].sort().join(',') : '';
  const key = A + '|' + B + '|' + lsKey;
  if (bfsMemo.has(key)) return bfsMemo.get(key);
  const result = bfsRaw(A, B, (line) => line ? lineMatches(lineSet, line) : false);
  let out = null;
  if (result) {
    const ca = resolveCoord(rawA || A, lineSet) || stationCoord.get(A);
    const cb = resolveCoord(rawB || B, lineSet) || stationCoord.get(B);
    /* 轨道/直线比:平原 1.3-1.6,山区间 2.5+;1.6 会把真实路径(大宮→高崎 上越段 77km vs 直线 30km)误拒。
       2.5+3 仍能拦住跨线绕路(秩父本線 108km vs 直线 30km → 78km cap) */
    const cap = (ca && cb && geoKm(ca, cb) > 0.1) ? geoKm(ca, cb) * 2.5 + 3 : 1e9;
    const L = withLen(result).len;
    if (L <= cap) out = withLen(result);
  }
  if (bfsMemo.size > 30000) bfsMemo.clear();
  bfsMemo.set(key, out);
  return out;
}
function bfsRaw(A, B, lineFilter) {
  if (!adj.has(A) || !adj.has(B)) return null;
  const prev = new Map([[A, null]]), q = [A];
  while (q.length && !prev.has(B)) {
    const cur = q.shift(), nbs = adj.get(cur);
    for (const nb of nbs) {
      if (prev.has(nb)) continue;
      if (lineFilter) {
        const e = segIndex.get(cur + '|' + nb);
        if (!e || !e.some(x => lineFilter(x.line))) continue;
        /* 防跳跃边:段端点须与两端站坐标衔接(异常段如「熱海|豊橋」coords 实为熱海 3 点,
           BFS 会把它当 159km 邻接边, 列车沿直线飞越伊豆半岛) */
        const cc = stationCoord.get(cur), cn = stationCoord.get(nb);
        if (cc && cn) {
          const ok = e.some(x => geoKm(x.coords[0], cc) < 6 && geoKm(x.coords[x.coords.length - 1], cn) < 6);
          if (!ok) continue;
        }
      }
      prev.set(nb, cur); q.push(nb);
    }
  }
  if (!prev.has(B)) return null;
  const stops = [B]; let c = B;
  while (c !== A) { c = prev.get(c); stops.push(c); }
  stops.reverse();
  const coords = [];
  for (let j = 0; j < stops.length - 1; j++) {
    const e = segIndex.get(stops[j] + '|' + stops[j+1]);
    if (!e) return null;
    // 取匹配线路的 entry(防同名站对混入其它线路段,如 大宮|熊谷 的秩父本線 0.9km 噪声段)
    let en = e[0];
    if (lineFilter) { const m = e.find(x => lineFilter(x.line)); if (m) en = m; }
    const co = en.coords;
    if (j === 0) coords.push(...co); else coords.push(...co.slice(1));
  }
  return coords;
}
/* 全网搭桥:本线集合 BFS 失败后的 A* 兜底——在全部真实轨道邻接上找一条
   路程 ≤ 直线距离 1.6 倍 + 3km 的连续路径(填充几何数据洞,
   如東海道新幹線静岡区间沿平行的東海道本線走,不再直线飞越伊豆半岛) */
const bridgeMemo = new Map();
function geoKm(a, b) {
  return Math.hypot((b[0]-a[0]) * Math.cos((a[1]+b[1])/2 * Math.PI/180) * 111.32, (b[1]-a[1]) * 110.57);
}
/* 点到折线的最近点(km 口径,返回投影点):停站坐标落轨用(2026-11-07) */
function nearPt(p, coords) {
  let bd = Infinity, bp = null;
  for (let k = 1; k < coords.length; k++) {
    const a = coords[k-1], b = coords[k];
    const cosf = Math.cos((a[1] + b[1]) / 2 * Math.PI / 180);
    const ax = (b[0]-a[0]) * cosf * 111.32, ay = (b[1]-a[1]) * 110.57;
    const l2 = ax*ax + ay*ay;
    const f = l2 > 1e-12 ? Math.max(0, Math.min(1, (((p[0]-a[0]) * cosf * 111.32) * ax + ((p[1]-a[1]) * 110.57) * ay) / l2)) : 0;
    const d = Math.hypot((p[0]-a[0]) * cosf * 111.32 - ax*f, (p[1]-a[1]) * 110.57 - ay*f);
    if (d < bd) { bd = d; bp = [a[0] + (b[0]-a[0]) * f, a[1] + (b[1]-a[1]) * f]; }
  }
  return bp;
}
/* 2026-11-07 目标里程统一约束(快径/慢径共用):
   ① 同区间只许前进;② 反向(目标在车后)钳住不倒车;
   ③ 正向跳变(延误变短)限速追赶:每帧 ≤ max(1.2×当前速度, 30m/s);
   ④ 追赶期间速度按 2.5m/s² 连续爬升,并用 sqrt(2*a*剩余) 保证到站前减速到 0,
      不会因追赶冲过站台。 */
function limitTarget(t, li, target, len, kmh) {
  const nowW = Date.now();
  const dt = (t._lt != null && nowW - t._lt < 400) ? Math.min(0.1, Math.max(0.008, (nowW - t._lt) / 1000)) : 0.016;
  t._lt = nowW;
  if (!(len > 0)) return { target: target, kmh: kmh };
  if (t._mxI !== li) { t._mxI = li; t._mxS = target; t._vMs = kmh / 3.6; return { target: target, kmh: kmh }; }
  if (target < t._mxS) return { target: t._mxS, kmh: Math.min(kmh, (t._vMs || 0) * 3.6) };  /* 只停不退 */
  const step = Math.max(1.2 * (t._vMs || 0), 30) * dt;
  if (target - t._mxS > step + 1e-9) {
    const out = t._mxS + step;
    const remain = Math.max(0, len - out);
    const vStop = Math.sqrt(2 * 2.0 * remain);
    const vShow = Math.max(0, Math.min(Math.max(1.2 * (t._vMs || 0), 30), (t._vMs || 0) + 2.5 * dt, vStop));
    t._mxS = out;
    t._vMs = vShow;
    return { target: out, kmh: Math.min(kmh, vShow * 3.6) };
  }
  t._mxS = Math.max(t._mxS, target);
  t._vMs = Math.max(0, Math.min(kmh / 3.6, (t._vMs || 0) + 2.5 * dt));
  return { target: target, kmh: Math.min(kmh, t._vMs * 3.6 + 1e-6) };
}
/* 反向残段补齐:几何在站外截断时,把站投影到末段方向的延长线上。
   基线取末 40m(短基线=接点折角 ≤5.5°,250m 长基线会到 40°);
   返回延长线落点(与末段共线);横向 >50m、沿轨 <30m 或 >300m 时返回 null。 */
function tailExtend(coords, ref) {
  const n = coords.length;
  if (n < 2) return null;
  const p1 = coords[n-1];
  let p0 = coords[n-2], acc = 0;
  for (let k = n - 1; k >= 1; k--) {
    acc += geoKm(coords[k-1], coords[k]) * 1000;
    if (acc >= 40 || k === 1) { p0 = coords[k-1]; break; }
  }
  const cosf = Math.cos((p0[1] + p1[1]) / 2 * Math.PI / 180);
  let dx = (p1[0]-p0[0]) * cosf * 111.32 * 1000, dy = (p1[1]-p0[1]) * 110.57 * 1000;
  const L = Math.hypot(dx, dy);
  if (L < 1e-9) return null;
  dx /= L; dy /= L;
  const rx = (ref[0]-p1[0]) * cosf * 111.32 * 1000, ry = (ref[1]-p1[1]) * 110.57 * 1000;
  const along = rx*dx + ry*dy, lat = Math.abs(rx*dy - ry*dx);
  if (along < 30 || along > 300 || lat > 50) return null;
  return [p1[0] + dx * along / (cosf * 111.32 * 1000),
          p1[1] + dy * along / (110.57 * 1000)];
}
/* 最近点 + 所在子段/比例(裁站投影用,与 nearPt 同省道) */
function nearAt(p, coords) {
  let bd = Infinity, bk = 1, bf = 0;
  for (let k = 1; k < coords.length; k++) {
    const a = coords[k-1], b = coords[k];
    const cosf = Math.cos((a[1] + b[1]) / 2 * Math.PI / 180);
    const ax = (b[0]-a[0]) * cosf * 111.32, ay = (b[1]-a[1]) * 110.57;
    const l2 = ax*ax + ay*ay;
    const f = l2 > 1e-12 ? Math.max(0, Math.min(1, (((p[0]-a[0]) * cosf * 111.32) * ax + ((p[1]-a[1]) * 110.57) * ay) / l2)) : 0;
    const d = Math.hypot((p[0]-a[0]) * cosf * 111.32 - ax*f, (p[1]-a[1]) * 110.57 - ay*f);
    if (d < bd) { bd = d; bk = k; bf = f; }
  }
  return { d: bd, k: bk, f: bf };
}
/* 反向弦护栏的替代:不补反向弦,也不让车停在站外 —— 把折线裁到站坐标在轨道上的
   投影点(停点在轨道上,且是几何离站最近处)。裁完仍是原子路径,不会新增折角。
   站坐标离本轨道 >150m(错配/他线站)时不裁,退回「只拦弦」。 */
function trimToStops(coords, pA, pB) {
  const n = coords.length;
  let ka = 0, fa = 0, kb = n - 1, fb = 1;
  if (pA) {
    const na = nearAt(pA, coords);
    if (na.d > 0.15) return null;
    ka = na.k; fa = na.f;
    if (fa >= 0.999) { ka++; fa = 0; }
  }
  if (pB) {
    const nb = nearAt(pB, coords);
    if (nb.d > 0.15) return null;
    kb = nb.k; fb = nb.f;
    if (fb <= 0.001) { kb--; fb = 1; }
  }
  if (ka > kb || (ka === kb && fa >= fb)) return null;
  /* 只有「投影落到轨道首点/末点、裁完不足一段」才放弃;落在首/末子段内仍可裁 */
  if (pA && ka >= n) return null;
  if (pB && kb <= 0) return null;
  const pts = [];
  if (pA) pts.push([pA[0], pA[1]]);
  /* pB 落在子段内,该子段末端顶点不能再收(否则 pB 会沿同段回走,形成假折角) */
  const stop = pB ? kb - 1 : n - 1;
  for (let j = Math.max(ka, 0); j <= Math.min(stop, n - 1); j++) {
    if (!pts.length || geoKm(pts[pts.length-1], coords[j]) * 1000 > 0.2) pts.push([coords[j][0], coords[j][1]]);
  }
  if (pB && (!pts.length || geoKm(pts[pts.length-1], pB) * 1000 > 0.2)) pts.push([pB[0], pB[1]]);
  if (pts.length < 2) return null;
  let L = 0;
  for (let k = 1; k < pts.length; k++) L += geoKm(pts[k-1], pts[k]);
  return L * 1000 >= 30 ? pts : null;
}
/* 反向弦判据:在 b 处,入向 a→b 与出向 b→c 夹角 >150° 且弦 >20m = 补了会折返 */
function revChord(a, b, c) {
  const cosf = Math.cos(b[1] * Math.PI / 180);
  const ax = (b[0]-a[0]) * cosf * 111.32, ay = (b[1]-a[1]) * 110.57;
  const bx = (c[0]-b[0]) * cosf * 111.32, by = (c[1]-b[1]) * 110.57;
  const la = Math.hypot(ax, ay), lb = Math.hypot(bx, by);
  if (la < 0.02 || lb < 0.02) return false;
  return (ax*bx + ay*by) / la / lb < -0.866;
}
function bridgePath(A, B, lineSet, rawA, rawB) {
  const lsKey = lineSet ? [...lineSet].sort().join(',') : '';
  const key = A + '|' + B + '|' + lsKey;
  if (bridgeMemo.has(key)) return bridgeMemo.get(key);
  /* 两段式:先只在本班次线路上搭桥(与 projToTrack/位置判边同机制,不依赖 stationCoord
     的同名站消歧——'原'/'菊川' 等重名站会让站距校验失真);失败才放开全网。
     否则本线列车会顺着平行的新幹線/私铁几何跑(サンライズ瀬戸 高松编成 横浜→熱海 等) */
  let r = lineSet && lineSet.size ? bridgePathRaw(A, B, lineSet, rawA, rawB, true) : null;
  if (!r) r = bridgePathRaw(A, B, lineSet, rawA, rawB, false);
  const out = r ? withLen(r) : null;
  if (bridgeMemo.size > 20000) bridgeMemo.clear();
  bridgeMemo.set(key, out);
  return out;
}
function bridgePathRaw(A, B, lineSet, rawA, rawB, ownLineOnly) {
  /* 二十三桥 A*:全网搭桥，优先过滤线集失败则退到无限制 (填充几何洞，如東海道新幹線静岡区间沿本線走);
     lineSet 同线路优先(ownLineOnly)版由此函数参数控制, 失败由 bridgePath 再跑全网版 */
  const ca = resolveCoord(rawA || A, lineSet) || stationCoord.get(A);
  const cb = resolveCoord(rawB || B, lineSet) || stationCoord.get(B);
  if (!ca || !cb) return null;
  const straight = geoKm(ca, cb);
  if (straight < 0.1) return null;
  const cap = straight * 2.5 + 3;
  const VIR = '\u0001P:';
  const projInfo = new Map();
  let sNode = A, sPos = ca, tNode = B, tPos = cb;
  if (!adj.has(A)) {
    const p = projToTrack(ca, ownLineOnly ? lineSet : null);
    if (!p) return null;
    sNode = VIR + A; sPos = p.P; projInfo.set(sNode, p);
  }
  if (!adj.has(B)) {
    const p = projToTrack(cb, ownLineOnly ? lineSet : null);
    if (!p) return null;
    tNode = VIR + B; tPos = p.P; projInfo.set(tNode, p);
  }
  if (geoKm(sPos, tPos) < 0.05) return null;
  const h = n => { const c = stationCoord.get(n); return c ? geoKm(c, cb) : 0; };
  const best = new Map([[sNode, { g: 0, pos: sPos }]]);
  const prev = new Map();
  const pq = new Heap();
  pq.push([h(sNode), 0, sNode, sPos]);
  let pops = 0;
  while (pq.size) {
    const [, g, cur, pos] = pq.pop();
    const bs = best.get(cur);
    if (bs && (g > bs.g + 1e-9)) continue;
    if (cur === tNode) {
      const stops = [tNode]; let c = tNode;
      while (c !== sNode) { const pc = prev.get(c); if (!pc) return null; stops.push(pc[0]); c = pc[0]; }
      stops.reverse();
      const coords = [];
      for (let j = 0; j < stops.length - 1; j++) {
        const sub = prev.get(stops[j + 1])[2];
        if (!sub) return null;
        if (j === 0) coords.push(...sub); else coords.push(...sub.slice(1));
      }
      return coords;
    }
    if (++pops > 4000) return null;
    const pj = projInfo.get(cur);
    if (pj) {
      const pairs = [[pj.na, pj.lenTo0, pj.co.slice(0, pj.i).slice().reverse(), pj.co[0]],
                     [pj.nb, pj.lenToN, pj.co.slice(pj.i), pj.co[pj.co.length - 1]]];
      const wl = weldInfo.get(pj.segKey + '#' + pj.ei) || [];
      for (const w of wl) {
        if (w.idx === pj.i) continue;
        if (w.idx < pj.i) {
          pairs.push([w.node, pj.lenTo0 - pj.entry.cum[w.idx], pj.co.slice(w.idx, pj.i).slice().reverse(), pj.co[w.idx]]);
        } else {
          pairs.push([w.node, pj.lenToN - (pj.entry.len - pj.entry.cum[w.idx]), pj.co.slice(pj.i, w.idx + 1), pj.co[w.idx]]);
        }
      }
      for (const [nb, subLen, subCo, nbPos] of pairs) {
        if (!adj.has(nb)) continue;
        const ng = g + subLen;
        if (ng > cap) continue;
        const nbBest = best.get(nb);
        if (!nbBest || ng < nbBest.g - 1e-9) {
          const sc = [pj.P].concat(subCo);
          best.set(nb, { g: ng, pos: nbPos }); prev.set(nb, [cur, nbPos, sc]);
          pq.push([ng + h(nb), ng, nb, nbPos]);
        }
      }
      continue;
    }
    const tProj = projInfo.get(tNode);
    for (const nb of adj.get(cur)) {
      if (nb === cur) continue;
      if (tProj && (nb === tProj.na || nb === tProj.nb)) {
        const tArr = segIndex.get(tProj.segKey);
        if (tArr && tArr.some(x => x === tProj.entry) && (!ownLineOnly || lineMatches(lineSet, tProj.entry.line))) {
          const e0 = tProj.entry;
          let sub2, ng2;
          if (nb === tProj.na) { sub2 = e0.coords.slice(0, tProj.i).concat([tProj.P]); ng2 = g + tProj.lenTo0; }
          else { sub2 = [tProj.P].concat(e0.coords.slice(tProj.i).slice().reverse()); ng2 = g + tProj.lenToN; }
          if (ng2 <= cap) {
            const tb = best.get(tNode);
            if (!tb || ng2 < tb.g - 1e-9) {
              best.set(tNode, { g: ng2, pos: tProj.P }); prev.set(tNode, [cur, tProj.P, sub2]);
              pq.push([ng2, ng2, tNode, tProj.P]);
            }
          }
        }
      }
      const arr = segIndex.get(cur + '|' + nb);
      if (!arr) continue;
      let bestE = null, bestD = 1e18, bestEpos = null;
      for (const e of arr) {
        if (ownLineOnly && !lineMatches(lineSet, e.line)) continue;
        const c0 = e.coords[0], cN = e.coords[e.coords.length - 1];
        const d0 = geoKm(c0, pos), dN = geoKm(cN, pos);
        if (d0 < bestD) { bestD = d0; bestE = e; bestEpos = cN; }
        if (dN < bestD) { bestD = dN; bestE = e; bestEpos = c0; }
      }
      if (!bestE) continue;
      if (bestD > 10) continue;
      const ng = g + (bestE.len || 0.1);
      if (ng > cap) continue;
      const nbBest = best.get(nb);
      if (!nbBest || ng < nbBest.g - 1e-9) {
        best.set(nb, { g: ng, pos: bestEpos }); prev.set(nb, [cur, bestEpos, bestE.coords]);
        pq.push([ng + h(nb), ng, nb, bestEpos]);
      }
    }
  }
  return null;
}
/* 增量区间定位:帧间 M 单调推进(或拖动回退),缓存上次区间索引,
   避免每辆活跃车每帧从头 while(dep/arr 最长 30+ 站的班次 × 数千辆是卡顿元凶) */
/* 官方区间折线兜底: station_map.segments 按 tmap_lids 取该区间官方轨道几何(与本站几何同源),
   自有 segments3d 截不出子路径时使用 —— 保证列车始终沿轨道, 绝不跨城直线/乱飞。
   区间 id 支持复合段 '1068@3896'(多段首尾相接), 每段符号独立定向。 */
function officialPathByLid(lid) {
  if (!stationMap || !stationMap.segments) return null;
  const parts = String(lid).split('@');
  let out = null;
  for (const p of parts) {
    const L = p | 0;
    let pts = stationMap.segments[String(Math.abs(L))];
    if (!pts || pts.length < 2) return null;
    if (L < 0) pts = pts.slice().reverse();
    if (!out) out = pts.slice();
    else if (geoKm(out[out.length-1], pts[0]) < 0.3) out.push(...pts.slice(1));
    else out.push(...pts);
  }
  return out && out.length >= 2 ? out : null;
}
function officialPath(t, i) {
  if (!stationMap || !stationMap.tmap_lids) return null;
  const lids = stationMap.tmap_lids[String(t.t)];
  if (!lids || lids[i] == null) return null;
  const out = officialPathByLid(lids[i]);
  return out ? withLen(out) : null;
}
/* 按车次拼每站官方坐标(区间折线端点相接), 与 tmaps[t].s_jas 等长等序; 同 tmap 缓存 */
function officialStopsFor(tid, N) {
  if (!stationMap || !stationMap.tmap_lids) return null;
  const cache = stationMap._stopsCache || (stationMap._stopsCache = new Map());
  const ck = String(tid) + ':' + N;
  if (cache.has(ck)) return cache.get(ck);
  const lids = stationMap.tmap_lids[String(tid)];
  let stops = null;
  if (lids && lids.length >= N - 1) {
    stops = new Array(N).fill(null);
    for (let i = 1; i < N; i++) {
      const path = officialPathByLid(lids[i-1]);
      if (!path) continue;
      stops[i-1] = path[0]; stops[i] = path[path.length-1];
    }
    if (stops.every(c => !c)) stops = null;
  }
  cache.set(ck, stops);
  return stops;
}
function locateSeg(t, M2) {
  const { arr, N } = t;
  let i = t._i;
  /* 归零时连同时间锚一起清掉:越界调用(M=arr[N-1]+ε)会把 _i 推到 N-1,下一次小 M
     调用归零后若仍保留越界的 _iM,M2 < _iM 会走回退分支而 i 已是 0 → 始终返回区间 0,
     列车瞬移回起点(2026-10-30 审计:末区间停站采样点跳到首站) */
  if (i === undefined || i >= N - 1) { i = 0; t._iM = undefined; }
  if (M2 >= (t._iM === undefined ? -1e9 : t._iM)) {
    while (i < N - 1 && M2 > arr[i + 1]) i++;
  } else {
    while (i > 0 && M2 <= arr[i]) i--;
  }
  t._i = i; t._iM = M2;
  return i;
}
/* 主入口:返回 [lng, lat, heading(rad), lineName, kind, kmh, 速度是否为推定值] 或 null */
const _pos = [0, 0, 0, '', '', 0, 0];
/* 速度梯形物理模型(DokoRail 迁移):真实列车起停非线性加减速 —— 先以 TRAPEZ_A 加速,
   再匀速巡航,最后对称制动;位置与速度同源,替代旧「段内匀速」线性插值。
   时刻紧于物理极限时退化为三角形(无巡航段),仍按时刻表走完。 */
const TRAPEZ_A = 0.9;   /* m/s²,默认加速度 */
function trapezProfile(t, i) {
  const cache = t._prof || (t._prof = []);
  let pf = cache[i];
  if (pf !== undefined) return pf;   /* null = 距离异常区间,已判定走线性 */
  const D = pairKm(t, i) * 1000;            /* m */
  const T = (t.arr[i+1] - t.dep[i]) * 60;   /* s */
  if (!(D > 0) || !isFinite(D) || !(T > 0)) { cache[i] = null; return null; }
  const vmax = t.g === 0 ? 300 / 3.6 : 130 / 3.6;
  let o = TRAPEZ_A, disc = T * T - 4 * D / o, c;
  if (disc < 0) { o = 4 * D / (T * T); c = o * T / 2; }   /* 三角形:时刻极紧,等效加速度 */
  else c = o * (T - Math.sqrt(disc)) / 2;
  if (c > vmax && D < vmax * T) { c = vmax; o = c * c / (c * T - D); } /* 富余时刻钳顶棚 */
  const minT = D <= vmax * vmax / TRAPEZ_A ? 2 * Math.sqrt(D / TRAPEZ_A) : D / vmax + vmax / TRAPEZ_A;
  pf = { D, T, o, c, l: c / o, unrel: T + 1e-6 < minT ? 1 : 0 };
  cache[i] = pf;
  return pf;
}
function trapezAt(pf, tau) {
  if (tau <= 0) return [0, 0];
  if (tau >= pf.T) return [pf.D, 0];
  if (tau < pf.l) return [0.5 * pf.o * tau * tau, pf.o * tau];
  const dc = 0.5 * pf.c * pf.l;
  if (tau <= pf.T - pf.l) return [dc + pf.c * (tau - pf.l), pf.c];
  const r = pf.T - tau;
  return [pf.D - 0.5 * pf.o * r * r, pf.o * r];
}
/* 链式通过(D=几何里程,T=时刻表总运行秒,grade=0 新干线):与 trapezProfile 同式,
   但不依赖单 leg 的 arr/dep,用于 dwell=0 连续通过链。 */
function chainProfile(D, T, grade) {
  if (!(D > 0) || !isFinite(D) || !(T > 0)) return null;
  const vmax = grade === 0 ? 300 / 3.6 : 130 / 3.6;
  let o = TRAPEZ_A, disc = T * T - 4 * D / o, c;
  if (disc < 0) { o = 4 * D / (T * T); c = o * T / 2; }
  else c = o * (T - Math.sqrt(disc)) / 2;
  if (c > vmax && D < vmax * T) { c = vmax; o = c * c / (c * T - D); }
  return { D, T, o, c, l: c / o };
}
/* 二十三轮「整区间反向行驶」修复:segIndex 存在键为 A|B 但坐标实为 B→A 的反向注册段
   (宝殿|曽根、香取|佐原 等,列车整区间倒行、终点停在出发站)。主路径 pickSeg 后按
   stopC[i] 定向:尾端更近本站 → 换用惰性反向孪生(cum 反演 newCum[j]=len-oldCum[N-j],
   零拷贝共享 coords 原始条目不改动)。与 fallback 路径的「方向对齐」同一口径。 */
function revSegEntry(e) {
  let r = e._rev;
  if (!r) {
    const co = e.coords.slice().reverse();
    const L = e.cum[e.cum.length - 1];
    const cum = new Array(e.cum.length);
    for (let j = 0; j < cum.length; j++) cum[j] = L - e.cum[e.cum.length - 1 - j];
    r = e._rev = { coords: co, cum, len: e.len, line: e.line, kind: e.kind };
  }
  return r;
}
function orientSeg(t, i, e) {
  if (!e) return e;
  const a = t.stopC && t.stopC[i], b = t.stopC && t.stopC[i+1];
  if (!a || !b) return e;
  const co = e.coords;
  /* 双端校验:正确条目的首尾就是 A/B 站(允许反向注册)。任一端距两站都 >1.5km
     → 键名与几何不符的错段(氷川台|平和台 实为千川→池袋段、鴫野|放出 实为北向段),
     整段弃用,主路径落空后由 officialPath 官方几何接管 */
  const dH = Math.min(geoKm(a, co[0]), geoKm(b, co[0]));
  const dT = Math.min(geoKm(a, co[co.length - 1]), geoKm(b, co[co.length - 1]));
  if (dH > 1.5 || dT > 1.5) return null;
  if (geoKm(a, co[co.length - 1]) + 0.05 < geoKm(a, co[0])) return revSegEntry(e);
  return e;
}
/* 路径在里程 target 处的朝向:与行车分支同一算法(30m 前瞻,近重复点退化回子段弦)。
   停站朝向取「出发首帧位置」的朝向 —— 停车朝向与发车方向必然一致,不再按站心最近端
   猜读数方向(柏→新柏 环形兜底路径上会读反 180°,停站图标朝西、发车瞬间朝东)。 */
function pathBrgAt(co, cum, target, len) {
  const n = co.length;
  if (n < 2) return undefined;
  const tgt = Math.max(0, Math.min(target, len));
  let lo = 1, hi = n - 1;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (cum[mid] < tgt) lo = mid + 1; else hi = mid; }
  const k = lo, c0 = co[k - 1], c1 = co[k];
  const segLen = cum[k] - cum[k - 1];
  const f = segLen <= 0 ? 0 : (tgt - cum[k - 1]) / segLen;
  const x = c0[0] + (c1[0] - c0[0]) * f, y = c0[1] + (c1[1] - c0[1]) * f;
  const la = Math.min(len, tgt + Math.min(0.03, len * 0.25));
  let j = k;
  while (j < n - 1 && cum[j] < la) j++;
  const pj = co[j];
  if (Math.abs(pj[0] - x) + Math.abs(pj[1] - y) > 2e-5) return Math.atan2(pj[0] - x, pj[1] - y);
  return Math.atan2(c1[0] - c0[0], c1[1] - c0[1]);
}
/* 站 i 的坐标(停站分支专用):班次站坐标 → 线语境解析 → 全局站表。
   缺站坐标的临时站(偕楽園/バルーンさが 等)不能借用下一站坐标 —— 否则整个停站期间
   列车显示在几公里外的下一站(佐賀 dwell 时跳到バルーンさが位置、往返跳变)。 */
function stopPoint(t, i) {
  const c = t.stopC && t.stopC[i];
  if (c) return c;
  const cache = t._spc || (t._spc = []);
  if (cache[i] !== undefined) return cache[i];
  const lsT = t.lineSet || (t.lineSet = new Set(t.lines));
  let prevC = null;
  for (let j = i - 1; j >= 0; j--) { const q = t.stopC && t.stopC[j]; if (q) { prevC = q; break; } }
  let r = resolveCoord(t.jas[i], lsT, prevC);
  if (!r) {
    /* 同名站在别的城市(江北 佐賀/東京):多候选无信号时不要全局兜底,否则停站跳到 900km 外 */
    const cands = stationCands.get(t.jasN[i]);
    if (!(cands && cands.length > 1)) r = stationCoord.get(t.jasN[i]) || null;
  }
  /* 站表缺本站时唯一候选可能是别的线路的同名站(石川(奥羽本線) 只剩 弘南鉄道大鰐線 石川,
     距真实站 1.2km):与 stopCoordAt 同规则做线名核对,不匹配则视为无坐标 */
  if (r) {
    const c0 = (stationCands.get(t.jasN[i]) || [])[0];
    if (c0 && c0.line && lsT.size && !lineMatches(lsT, c0.line)) r = null;
  }
  /* 重解析会把 buildTripGeo 已按 >500km/h 清掉的跨城同名站复活:田沢湖線 神代(秋田県)
     不在站表,重解析只剩 神代(山口県,山陽線) → 停站图标画到 978km 外。用同一阈值
     与相邻已知停站复核,超速即视为错配,宁可无坐标(退回区间几何起点) */
  if (r) {
    const tooFast = (a, b, ta, tb) => {
      const h = (tb - ta) / 60;
      return h > 0 && geoKm(a, b) / h > 500;
    };
    let pj = i - 1; while (pj >= 0 && !t.stopC[pj]) pj--;
    if (pj >= 0 && tooFast(t.stopC[pj], r, t.dep[pj], t.arr[i])) r = null;
    let nj = i + 1; while (nj < t.N && !t.stopC[nj]) nj++;
    if (r && nj < t.N && tooFast(r, t.stopC[nj], t.dep[i], t.arr[nj])) r = null;
  }
  cache[i] = r;
  return r;
}
/* ── 详细股道身份:回退记账(不静默) ──
   腿几何匹配与身份(四元组)解析的失败在此累计:计数 + 原因分类 + 前 50 条
   「线路/站」缺失清单 —— 后续补 platform_map/股道几何的输入。
   结构类原因(渲染路径计一次/同 tmap 组×腿):fallback-path=无注册段但兜底有几何
   (新干线等设计内,不进清单)、orient-reject=注册段与站对不符被弃、no-geo=兜底也无
   几何(后两者进清单);
   身份类原因(__t3dTrackFbScan 按视口在显班次计):id:* 四类。回退率报数见 __t3dTrackFb。 */
const _tidFb = { n: 0, fb: 0, byReason: Object.create(null), missing: [], _mk: new Set() };
/* list=false:只计数/分类,不进缺失清单(如新干线走 officialPath 的设计内回退) */
function tidFbNote(reason, line, stA, stB, list) {
  _tidFb.n++; _tidFb.fb++;
  _tidFb.byReason[reason] = (_tidFb.byReason[reason] || 0) + 1;
  if (list === false) return;
  const key = reason + '\u0001' + (line || '') + '\u0001' + (stA || '') + '\u0001' + (stB || '');
  if (_tidFb.missing.length < 50 && !_tidFb._mk.has(key)) {
    _tidFb._mk.add(key);
    _tidFb.missing.push({ reason, line: line || '', from: stA || '', to: stB || '' });
  }
}
function tidFbOk() { _tidFb.n++; }
/* 腿缓存 epoch:详细股道开/关切换几何源时 +1,各级缓存(班次/同 tmap 组)惰性失效重算,
   无需遍历全量班次;稳态下只是一次整数比较 */
let _legEpoch = 0;
window.__t3dLegInvalidate = () => ++_legEpoch;
window.__t3dLegEpoch = () => _legEpoch;
/* byRid 线路键解析:PLATMAP 键是真实运营线名(已消歧),与渲染侧线路名做分级匹配。
   唯一键时直接采用(单线班次);多键无匹配 → null(记 noLineMatch) */
function _platRidFor(pm, line, N) {
  if (!pm) return null;
  /* 重复车次号(同 tid 双对象)防线:pm[rid] 按 tmaps[tid].s_jas 索引,长度须等于本对象 N */
  const ok = rid => !N || (pm[rid] && pm[rid].length === N);
  if (line && pm[line] && ok(line)) return line;
  if (line) {
    const nl = normCached(line);
    for (const rid in pm) if (normCached(rid) === nl && ok(rid)) return rid;
    for (const rid in pm) if (matchLineCached(rid, line) >= 2 && ok(rid)) return rid;
  }
  const keys = Object.keys(pm);
  const okKeys = keys.filter(ok);
  if (okKeys.length === 1) return okKeys[0];
  /* 长度无匹配(重复车次号副本 N 异):线级单键采纳仍可用,站级番线已由 dupTid 守卫禁用 */
  if (keys.length === 1) return keys[0];
  return null;
}
/* 站内番线反查:站名带括号时做区域校验(与 buildPlatIndex 同口径,防同名站串线)。
   返回 {plat, rid, st} 或 {plat:null, reason} */
function jasHash(jas) { const n = jas.length; return n + '|' + jas[0] + '|' + jas[n >> 1] + '|' + jas[n - 1]; }
function platForStop(t, k, line) {
  const pm = PLATMAP && PLATMAP.t ? PLATMAP.t[t.t] : null;
  if (!pm) return { plat: null, reason: 'noPlatmap' };
  const rid = _platRidFor(pm, line, t.N);
  if (!rid) return { plat: null, reason: 'noLineMatch' };
  /* 重复车次号(同 tid 双对象):线级 rid 仍可用(经 line 匹配/单键采纳),站级番线禁用 */
  const tmj = tmaps && tmaps[t.t];
  if (tmj && tmj.s_jas && jasHash(tmj.s_jas) !== jasHash(t.jas)) return { plat: null, reason: 'dupTid', rid };
  const pws = pm[rid];
  const pw = k < pws.length ? pws[k] : null;
  if (!pw) return { plat: null, reason: 'noPlatAtStation', rid };
  if (!platOk(t.jas[k], rid)) return { plat: null, reason: 'platRegionReject', rid };
  return { plat: String(pw), rid, st: t.jas[k] };
}
/* 班次×腿 身份四元组(运营商/线/方向/番线),按腿缓存(与时刻无关):
   line 与渲染同源(lineOfPair,即该股实际走行线);
   dir 用 orientSeg 口径 —— 本班次行进向相对 segIndex 注册向('fwd' 同向 / 'rev' 反向孪生);
   番线取本腿出发侧站(i)的 PLATMAP 反查,站外/无条目退化为 (运营商,线,方向),绝不猜股。
   身份解析失败只记身份类原因;几何结构缺失已在 legSegEntry/fallbackSeg 记过,不重复计。 */
function trackIdentity(t, i) {
  const c4 = t._tid4 || (t._tid4 = []);
  if (c4[i]) return c4[i];
  const line = lineOfPair(t, i) || '';
  /* lineOp 在 buildBoard 内懒建;诊断四元组按需建表(幂等,单次 O(段数) 遍历) */
  if (line && !lineOp && segFC && segFC.features) { try { buildLineOp(); } catch (e) {} }
  let op = '';
  if (line) { try { op = opForLine(line); } catch (e) { op = ''; } }  /* lineOp 异步建表前不炸 */
  let dir = 'na';
  const used = legSegEntry(t, i);
  const raw = used ? pickSeg(t, t.jasN[i], t.jasN[i + 1], t.stopC && t.stopC[i], i) : null;
  if (raw && used && used.coords && used.coords.length >= 2 && raw.coords && raw.coords.length >= 2) {
    const rh = raw.coords[0], uh = used.coords[0], ut = used.coords[used.coords.length - 1];
    dir = geoKm(rh, uh) <= geoKm(rh, ut) ? 'fwd' : 'rev';
  }
  const pr = platForStop(t, i, line);
  const r = { op, line, dir, plat: pr.plat || null, platRid: pr.rid || null, platAt: pr.plat ? t.jas[i] : null };
  c4[i] = r;
  if (!pr.plat && pr.reason) tidFbNote('id:' + pr.reason, line, t.jasN[i], t.jasN[i + 1]);
  return r;
}
/* 几何源 A 案:身份约束腿源 —— 站内影响区换 (站, 身份线) 的 ORM 股道中心线。
   候选集 = 索引中该站该身份线的 ORM 折线(不跨线最近邻吸附,错股率 0 的结构性保证);
   约束三重:停站锚横向距离 ≤45m(站心到通过轨可达 30-40m,候选限身份线不跨线) +
   最近点切线与腿端行进向共线(|cos|≥0.5) + span 自站伸入区间 ≥100m。
   拼接:站 A 股道段(外端→站) + 原腿中段(离两站 >min(250m, 站距/3)) + 站 B 股道段(站→外端)。 */
function _ovlPick(cands, anchor, brgOut, thr, stat) {
  const cf = Math.cos(anchor[1] * Math.PI / 180);
  let best = null, bd = thr || 45;
  for (const co0 of cands) {
    let m = 1e18, mk = 0;
    for (let k = 0; k + 1 < co0.length; k++) {
      const a = co0[k], b = co0[k + 1];
      const ax = (a[0] - anchor[0]) * cf * 111320, ay = (a[1] - anchor[1]) * 110540;
      const dx = (b[0] - a[0]) * cf * 111320, dy = (b[1] - a[1]) * 110540;
      const L2 = dx * dx + dy * dy;
      const f = L2 > 1e-12 ? Math.min(1, Math.max(0, -(ax * dx + ay * dy) / L2)) : 0;
      const d = Math.hypot(ax + dx * f, ay + dy * f);
      if (d < m) { m = d; mk = k; }
    }
    if (m > (thr || 45)) { if (stat) stat.dist++; continue; }
    const a = co0[mk], b = co0[mk + 1];
    const tb = Math.atan2((b[0] - a[0]) * cf, b[1] - a[1]);
    let dd = Math.abs(tb - brgOut); if (dd > Math.PI) dd = 2 * Math.PI - dd;
    if (Math.abs(Math.cos(dd)) < 0.5) { if (stat) stat.tan++; continue; }
    const far = Math.max(geoKm(co0[0], anchor), geoKm(co0[co0.length - 1], anchor));
    if (far < 0.1) continue;
    if (m < bd || !best) { best = { co: co0, m }; bd = m; }
  }
  if (!best) return null;
  return { co: best.co, m: best.m }; /* 定向交由 overlayStationTracks 按 A/B 侧处理 */
}
function overlayStationTracks(t, i, e) {
  if (!PLATTRACK || !ormEnabled || !e || !e.coords || e.coords.length < 2) return null;
  const cA = t.stopC && t.stopC[i], cB = t.stopC && t.stopC[i + 1];
  if (!cA && !cB) return null;
  /* 不经过 trackIdentity/legSegEntry(避免递归):身份线 = PLATMAP 运营线键优先,其次腿线 */
  const line0 = e.line || lineOfPair(t, i) || '';
  const pr = platForStop(t, i, line0);
  /* rid 信任规则:番线已解算(强身份)或 rid 与腿线同族/强匹配时才进候选;
     单键采纳的 rid 与腿线冲突且无番线时弃用(防 総武線车切総武快速線轨 的引入型错股) */
  const ridTrusted = pr.rid && (pr.plat || matchLineCached(pr.rid, line0) >= 2 || normCached(pr.rid) === normCached(line0)) ? pr.rid : null;
  const want = [ridTrusted, line0].filter(Boolean);
  /* 线名族归一:运营前缀/地铁番号/本線→線,使 東海道線↔東海道本線、三田線↔6号線三田線 同族 */
  const normFam = s => normCached(s).replace(/^(JR|東京メトロ|東京都交通局|都営)/, '').replace(/^\d+号線/, '').replace(/本線$/, '線');
  const candsFor = (stN, c) => {
    const per = PLATTRACK.st[normName(stN)];
    if (!per) return null;
    for (const w of want) {
      const nw = normCached(w), fw = normFam(w);
      for (const k in per) if (normCached(k) === nw) return per[k];
      for (const k in per) if (normFam(k) === fw) return per[k];
      for (const k in per) if (matchLineCached(k, w) === 3) return per[k];
      const a = LINES_MAP && LINES_MAP[w];
      if (a) for (const k in per) if (a.includes(k) || normFam(k) === normFam(a[0])) return per[k];
      /* 族级包含(千葉・総武 等复合族名);want 序=身份线优先,防「東海道線压山手線」 */
      for (const k in per) { const fk = normFam(k); if (fk.includes(fw) || fw.includes(fk)) return per[k]; }
    }
    return null;
  };
  const n = e.coords.length;
  const brgA = Math.atan2((e.coords[1][0] - e.coords[0][0]) * Math.cos(cA ? cA[1] : e.coords[0][1] * Math.PI / 180), e.coords[1][1] - e.coords[0][1]);
  const brgB = Math.atan2((e.coords[n - 1][0] - e.coords[n - 2][0]) * Math.cos(cB ? cB[1] : e.coords[n - 1][1] * Math.PI / 180), e.coords[n - 1][1] - e.coords[n - 2][1]);
  const stat = { dist: 0, tan: 0 };
  /* 门限 220m:深埋地下线(東京総武/横須賀喉 153–165m)站坐标在地面,轨道水平投影远;
     候选已按 (站,身份线族) 限定,最近者胜。相邻腿外延端点错位由 __t3dArc 重叠投影接入消化。 */
  const coAp = cA ? _ovlPick(candsFor(t.jas[i], cA) || [], cA, brgA, 220, stat) : null;
  const coBp = cB ? _ovlPick(candsFor(t.jas[i + 1], cB) || [], cB, brgB, 220, stat) : null;
  const ovlR = (coAp || coBp) ? 'ok'
    : (!PLATTRACK.st[normName(t.jas[i])] && !PLATTRACK.st[normName(t.jas[i + 1])] ? 'noIndex'
      : (stat.dist ? 'dist' : (stat.tan ? 'tangent' : 'noCand')));
  (t._ovlR = t._ovlR || [])[i] = ovlR;
  if (!coAp && !coBp) { tidFbNote('ovl:' + ovlR, e.line, t.jasN[i], t.jasN[i + 1], false); return null; }
  const chord = geoKm(cA || e.coords[0], cB || e.coords[n - 1]);
  /* 拆分拼接(防回折=过站折返):coA 只取「站后」半段+cA,coB 取 cB+「站外」半段,
     中段用原腿全部 —— 邻腿在站外 600m 共享点严格相接(seam≈0),尾/头车越界被站外 span 覆盖 */
  const kstar = (co, c) => { let k = 0, m = 1e18; for (let q = 0; q < co.length; q++) { const d = geoKm(co[q], c); if (d < m) { m = d; k = q; } } return k; };
  let coA = null, coB = null;
  if (coAp && cA) {
    let co = coAp.co;
    if (cB && geoKm(co[0], cB) < geoKm(co[co.length - 1], cB)) co = co.slice().reverse(); /* co[0]=站后侧 */
    const ks = kstar(co, cA);
    coA = co.slice(0, ks).concat([cA]);
    if (coA.length < 2) coA = null;
  }
  if (coBp && cB) {
    let co = coBp.co;
    if (cA && geoKm(co[co.length - 1], cA) < geoKm(co[0], cA)) co = co.slice().reverse(); /* co[last]=站外侧 */
    const ks = kstar(co, cB);
    coB = [cB].concat(co.slice(ks + 1));
    if (coB.length < 2) coB = null;
  }
  if (!coA && !coB) { (t._ovlR = t._ovlR || [])[i] = 'split'; return null; }
  const mid = e.coords;
  let co = [];
  if (coA) co = co.concat(coA);
  co = co.concat(mid);
  if (coB) co = co.concat(coB);
  if (co.length < 4) return null;
  const ded = [co[0]];
  for (let k = 1; k < co.length; k++) if (geoKm(co[k], ded[ded.length - 1]) > 0.004) ded.push(co[k]);
  if (ded.length < 4) return null;
  const w = withLen(ded);
  /* 回折守卫:拼接出错/定向反置会产生「过站折返」型回折几何(端点弦远小于总长),弃用降级 */
  if (geoKm(ded[0], ded[ded.length - 1]) < w.len * 0.45) { (t._ovlR = t._ovlR || [])[i] = 'fold'; tidFbNote('ovl:fold', e.line, t.jasN[i], t.jasN[i + 1], false); return null; }
  /* 健全性:总长不得相对原腿畸变(拼接错会暴涨/暴跌) */
  if (!(w.len > e.len * 0.6 && w.len < e.len * 1.6 + 1.4)) { (t._ovlR = t._ovlR || [])[i] = 'sanity'; tidFbNote('ovl:sanity', e.line, t.jasN[i], t.jasN[i + 1], false); return null; }
  (t._ovlR = t._ovlR || [])[i] = 'ok';
  return { coords: w.coords, cum: w.cum, len: w.len, line: e.line, kind: e.kind, _ovl: 1 };
}
/* 本段主几何(按 班次×区间 缓存):pickSeg → 定向 → 站端吸附。停站朝向与行车共用同一对象,
   吸附必须在这里做 —— stopBearing 先于 trainPosition 缓存时也拿到吸附后的几何 */
function legSegEntry(t, i) {
  if (t._seg && t._segEp && t._segEp[i] === _legEpoch) return t._seg[i];
  /* 区间几何只由 tmap(停站序列/坐标/线路集合)决定,与班次的时刻无关:
     同 tmap 的数千班次共享一份结果。旧实现按「班次×区间」缓存,首帧切窗口时
     4k 列车各自重跑 pickSeg/lineMatches/orientSeg/snapToStops,是卡顿主因。 */
  const g = t._g;
  let e;
  if (g) {
    const sc = g.segI || (g.segI = []);
    if (sc[i] && sc[i][1] === _legEpoch) e = sc[i][0];
    else {
      const raw = pickSeg(t, t.jasN[i], t.jasN[i + 1], t.stopC && t.stopC[i], i) || null;
      e = orientSeg(t, i, raw);
      /* 结构记账:有注册几何=ok;无则由 fallbackSeg 按最终结果分类记账(避免新干线
         设计内 officialPath 回退灌满缺失清单) */
      if (e) tidFbOk();
      if (e) {
        const sn = snapToStops(t, i, e.coords);
        if (sn) e = { coords: sn.coords, cum: sn.cum, len: sn.len, line: e.line, kind: e.kind };
      }
      sc[i] = [e, _legEpoch];
    }
  } else {
    const raw = pickSeg(t, t.jasN[i], t.jasN[i + 1], t.stopC && t.stopC[i], i) || null;
    e = orientSeg(t, i, raw);
    if (e) tidFbOk();
    if (e) {
      const sn = snapToStops(t, i, e.coords);
      if (sn) e = { coords: sn.coords, cum: sn.cum, len: sn.len, line: e.line, kind: e.kind };
    }
  }
  /* 几何源 A 案:站内影响区换身份线 ORM 股道中心线(计算路径统一 overlay 后入缓存) */
  if (e && PLATTRACK && ormEnabled) { const ov = overlayStationTracks(t, i, e); if (ov) e = ov; }
  (t._seg = t._seg || [])[i] = e;
  (t._segEp = t._segEp || [])[i] = _legEpoch;
  return e;
}
/* 停站朝向:_pos 为全列车共享数组,分支必须自己赋值 —— 否则图标朝向沿用上一辆车的方位,
   站内每帧随机转(快速みえ 伊勢市 2026-10-30)。几何与行车路径同源:
   站对分段 → 兜底路径(内含 officialPath,带端点覆盖校验)→ 站间向量;按 班次×站 缓存。
   朝向取行车在 dep[i] 时刻的起点朝向(跨站兜底路径用「到站时刻」锚点),与出发首帧一致。 */
function stopBearing(t, i, c) {
  const cache = t._sbrg || (t._sbrg = []);
  let b = cache[i];
  if (b !== undefined) return b;
  let e = legSegEntry(t, i);
  /* 有主区间几何时朝向只由几何决定(同 tmap 共享);走兜底路径时 f0 依赖
     本班次到站时刻与兜底时间窗,不能跨班次共享。 */
  const g = t._g;
  const shareB = !!(g && e);
  if (shareB) {
    const bc = g.brgI || (g.brgI = []);
    if (bc[i] !== undefined) { cache[i] = bc[i]; return bc[i]; }
  }
  let co = null, cum = null, glen = 0, f0 = 0;
  if (e) { co = e.coords; cum = e.cum; glen = e.len; }
  if (!co) {
    const fb = fallbackSeg(t, i);
    if (fb && fb.coords) {
      co = fb.coords; cum = fb.cum; glen = fb.len;
      if (fb.m1 > fb.m0) f0 = Math.min(1, Math.max(0, (t.arr[i] - fb.m0) / (fb.m1 - fb.m0)));
    }
  }
  if (co && cum && co.length >= 2) b = pathBrgAt(co, cum, f0 * glen, glen);
  if (b === undefined || !isFinite(b)) {
    /* 骨架线兜底(缺站坐标/缺几何的班次):取站 i 在骨架上的已知停靠点,朝向沿骨架 ——
       松原 曾因该分支缺失落到「站间向量=0」,停站图标朝北、发车瞬间跳 170° */
    if (t.skCum && t.skLen > 0) {
      let k0 = -1, k1 = -1;
      for (let k = 0; k < t.skStop.length; k++) { if (t.skStop[k] <= i) k0 = k; if (k1 < 0 && t.skStop[k] >= i + 1) { k1 = k; break; } }
      if (k0 < 0) k0 = 0;
      if (k1 < 0) k1 = t.skStop.length - 1;
      /* 骨架是「站坐标折线」,换线站(つばさ 福島:東北本線进站 → 奥羽本線去米沢)在站内
         形成 76° 折角。与运动分支同式解出「dep 时刻落点所在子段」的朝向:发车首帧即该
         朝向,取到站弦会让图标在发车瞬间原地翻转 */
      const kA = Math.max(k0, 0), kB = Math.max(kA, Math.min(k1, t.skStop.length - 1));
      const tgt = t.skCum[kA] + 1e-9 * (t.skCum[kB] - t.skCum[kA]);
      let lo = 1, hi = t.skCum.length - 1;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (t.skCum[mid] < tgt) lo = mid + 1; else hi = mid; }
      const k = lo;
      if (t.skCum[k] > t.skCum[k - 1]) b = Math.atan2(t.skX[k] - t.skX[k - 1], t.skY[k] - t.skY[k - 1]);
    }
  }
  if (b === undefined || !isFinite(b)) {
    const a = c || stopPoint(t, i), d = stopPoint(t, i + 1);
    b = a && d && Math.abs(a[0] - d[0]) + Math.abs(a[1] - d[1]) > 1e-9
      ? Math.atan2(d[0] - a[0], d[1] - a[1]) : 0;
  }
  cache[i] = b;
  if (shareB) (g.brgI || (g.brgI = []))[i] = b;
  return b;
}
/* 兜底路径必须真正连接 A→B:两端分别落在两站附近。bridgePath 等残段可能首尾都在
   同一站(二見浦→伊勢市 曾取到 5.6km 发夹,列车来回摆动),此类候选剔除换下一条 */
function pathCovers(p, cA, cB) {
  if (!p || !p.coords || p.coords.length < 2) return false;
  const h = p.coords[0], tl = p.coords[p.coords.length - 1];
  return Math.min(geoKm(cA, h) + geoKm(cB, tl), geoKm(cB, h) + geoKm(cA, tl)) <= 5;
}
/* 路径真正连接两站:首尾必须「各自」贴近对应的站(成对校验),且长度不能显著短于站距。
   pathCovers 的 5km 总量容差会把残段放进来 —— 桃園|伊勢中川 3.1km 区间取到 626m 残段
   (首端离桃園 2.6km),列车整段以 12km/h 蠕行,发车瞬间先平移 2.6km */
function pathAnchors(p, cA, cB) {
  if (!p || !p.coords || p.coords.length < 2) return false;
  const h = p.coords[0], tl = p.coords[p.coords.length - 1];
  const chord = geoKm(cA, cB);
  const tol = Math.min(2.5, Math.max(0.6, chord * 0.4));
  const fwd = geoKm(cA, h) <= tol && geoKm(cB, tl) <= tol;
  const rev = geoKm(cB, h) <= tol && geoKm(cA, tl) <= tol;
  if (!fwd && !rev) return false;
  if (p.len < chord * 0.3) return false;
  return true;
}
/* 站端吸附:行车几何首/尾离站坐标有可见距离(残段端点、股道偏移、线间距)时,用直弦把
   站坐标接上 —— 停站画在站坐标、行车画在几何端点,切换瞬间平移 0.3-2km 的「发车瞬移」。
   弦长上限 = 区间站距的一半(超过说明选错路径,不遮丑,交给 pathAnchors 弃用) */
function snapToStops(t, i, coords) {
  const cA = t.stopC && t.stopC[i], cB = t.stopC && t.stopC[i + 1];
  if (!cA && !cB) return null;
  const chord = cA && cB ? geoKm(cA, cB) : 0;
  const lim = Math.max(0.5, chord * 0.5);
  const gH = cA ? geoKm(cA, coords[0]) : 0, gT = cB ? geoKm(cB, coords[coords.length - 1]) : 0;
  /* 吸附阈 4m(原 30m):邻腿各自端点「都在站坐标 30m 内」但互差可达 30m(東京総武喉
     实测 25.5m 缝),旧阈值视为已吸附不处理 → 详细股道关闭时尾车跨缝被 chain 重铺。
     收紧到 4m:只要端点离站坐标 >4m 就直弦接上,邻腿共享同一站坐标 → 缝恒≈0。 */
  if (gH <= 0.004 && gT <= 0.004) return null;
  if (gH > lim || gT > lim) return null;
  /* 2026-11-07 折返清洗:补站坐标弦之前先判方向 —— 弦与末段/首段夹角 >150° 时
     不补(补了就是「过站又折回」,列车沿弧长倒着走)。改用「裁到站投影」:
     把折线裁到站坐标在轨道上的最近点,停点仍在轨道离站最近处,不会停在站台外。 */
  const revH = gH > 0.004 && coords.length >= 2 && revChord(coords[1], coords[0], cA);
  const revT = gT > 0.004 && coords.length >= 2 && revChord(coords[coords.length-2], coords[coords.length-1], cB);
  let base = coords;
  if (revH || revT) {
    const tb = trimToStops(coords, revH ? cA : null, revT ? cB : null);
    if (tb) base = tb;
  }
  const path = [];
  if (gH > 0.004 && !revH) path.push([cA[0], cA[1]]);
  for (const p of base) path.push(p);
  if (gT > 0.004 && !revT) path.push([cB[0], cB[1]]);
  return withLen(path);
}
/* per-trip 区间路径兜底(站坐标消歧/同段截取/站序折线/骨架):
   对同一班次是固定结果 —— 按 班次×区间 缓存,行车路径与停站朝向共用,
   渲染帧不再重复 resolveCoord/segSubPath/bfs/route */
function fallbackSeg(t, i) {
  const fc = t._fp || (t._fp = []);
  let fb = (t._fpEp && t._fpEp[i] === _legEpoch) ? fc[i] : undefined;
  if (fb) return fb;
  const A = t.jasN[i], B = t.jasN[i + 1];
  /* 同 tmap 共享兜底几何:cA/cB 都来自 t.stopC 时,路径/钳制/吸附只由
     停站序列与线路集合决定(与班次时刻无关)。只共享几何,时间窗 m0/m1 仍按班次算。
     cA/cB 缺失时 stopPoint 会做 500km/h 时刻复核(依赖本班次运行时分),保持逐班次计算。 */
  const g = t._g, cAs = t.stopC && t.stopC[i], cBs = t.stopC && t.stopC[i + 1];
  const share = !!(g && cAs && cBs && geoKm(cAs, cBs) <= 300);
  if (share) {
    const gc = g.fbI || (g.fbI = []);
    const slot = gc[i];
    if (slot && slot.ep === _legEpoch) {
      fb = { coords: slot.coords, cum: slot.cum, len: slot.len, line: '', kind: '', m0: t.dep[i], m1: Math.max(t.arr[i + 1], t.dep[i] + 1), single: slot.single, clamp: slot.clamp };
      fc[i] = fb;
      (t._fpEp = t._fpEp || [])[i] = _legEpoch;
      return fb;
    }
  }
  let path = null;
  const lsT = t.lineSet || (t.lineSet = new Set(t.lines));
  /* 站坐标必须走 stopPoint 的线名校验 + 500km/h 相邻停站复核,不能裸用 stationCoord:
     水戸線 大和(茨城県) 缺站表坐标,同名全局兜底命中 大和(神奈川県) → 新治|大和 兜底路径
     长 145.9km(经常磐線→東海道→横浜線),列车 4 分钟"飞"过東京往返(2026-10-30 t=11867) */
  let cA = stopPoint(t, i);
  let cB = stopPoint(t, i + 1);
  /* 防跨城同名错配:站距 >300km 视为站表错配(岡本/野崎等跨城同名),放弃该坐标走上下游骨架 */
  if (cA && cB && geoKm(cA, cB) > 300) cB = null;
  let a2 = -1, b2 = -1, m0 = 0, m1 = 1, single = false;
  if (cA && cB) {
    single = true;
    /* 二十三轮链序对调:officialPath(逐区间官方折线,端点=时刻表站对,方向带负lid反转)权威优先;
       segSubPath 邻段投影截取退居其次 —— 市区短站距下错误邻段端点可同时落入端点容差
       (七隈線 六本松→桜坂 被 別所|六本松 段截反),官方几何在场时不应被其遮蔽 */
    let first = null;
    /* 惰性求值:旧写法把五个候选一次性算完再循环,即使第一条 officialPath 就合格,
       后面四次(含 routeByStops 的 BFS/路径精修)仍会白跑 —— 切窗口首帧的主要卡顿。
       这里保持相同顺序与判定,命中即停。 */
    for (let ci = 0; ci < 5; ci++) {
      const cd = ci === 0 ? officialPath(t, i)
        : ci === 1 ? segSubPath(A, B, cA, cB, lsT)
        : ci === 2 ? findPathOnLines(A, B, lsT, t.jas[i], t.jas[i+1])
        : ci === 3 ? bridgePath(A, B, lsT, t.jas[i], t.jas[i+1])
        : routeByStops(A, B, lsT);
      if (!cd) continue;
      if (!first) first = cd;
      if (pathCovers(cd, cA, cB) && pathAnchors(cd, cA, cB)) { path = cd; break; }
    }
    /* 全部不合格(残段/错端) → 不保留「第一条」将就:宁可交给骨架线直线插值,
       也不让列车沿错误几何蠕行并在发车瞬间平移数百米 */
    if (!path && first && pathAnchors(first, cA, cB)) path = first;
    m0 = t.dep[i]; m1 = Math.max(t.arr[i+1], m0 + 1);
  } else {
    /* 区间站无坐标:用上下游最近已知站对重建轨道路径(磐越西線五泉→津川 真实几何),时间映射到该站对 */
    a2 = t.stopC[i] ? i : t.skUp[i];
    b2 = t.stopC[i+1] ? i+1 : t.skDn[i+1];
    if (a2 >= 0 && b2 > a2) {
      path = segSubPath(t.jasN[a2], t.jasN[b2], t.stopC[a2], t.stopC[b2], lsT) || findPathOnLines(t.jasN[a2], t.jasN[b2], lsT, t.jas[a2], t.jas[b2]) || (t.stopC[a2] && t.stopC[b2] ? segSubPath(t.stopC[a2], t.stopC[b2]) : null) || bridgePath(t.jasN[a2], t.jasN[b2], lsT, t.jas[a2], t.jas[b2]) || routeByStops(t.jasN[a2], t.jasN[b2], lsT);
    }
    m0 = a2 >= 0 ? t.dep[a2] : t.dep[i];
    m1 = b2 > a2 ? Math.max(t.arr[b2], m0 + 1) : Math.max(t.arr[i+1], m0 + 1);
  }
  /* 方向对齐:路径必须从本段出发侧走向到达侧。跨站兜底(i/i+1 缺坐标)时用重建路径
     两端 a2/b2 的站坐标对齐 —— 否则 佐賀→バルーンさが→江北 的 15km 兜底路径反向,
     列车从江北起步(出发瞬间瞬移 13.6km) */
  const sA = t.stopC[i] || (a2 >= 0 && t.stopC[a2] ? t.stopC[a2] : null);
  if (path && sA) {
    const c0 = path.coords[0], c1 = path.coords[path.coords.length - 1];
    if (geoKm(sA, c1) < geoKm(sA, c0)) path = withLen(path.coords.slice().reverse());
  }
  /* 站端吸附(见 snapToStops):小间距的端点偏移直接补弦,消除发车瞬间平移 */
  if (path) { const sn = snapToStops(t, i, path.coords); if (sn) path = sn; }
  fb = { coords: path ? path.coords : null, cum: path ? path.cum : null, len: path ? path.len : 0, line: '', kind: '', m0, m1, single, clamp: false };
  /* 站锚定判定(二十三轮):officialPath/segSubPath 的路径首尾即站坐标(≤2.5km)。
     直通运行的班次名义线路 ≠ 实际走行线(相鉄直通 海老名→大和 名义東海道本線),
     锚定路径若再按名义 lineSet 钳制,会被整段拽到名义线路上 = 串线。锚定 → 信任路径跳过钳制。 */
  let anchored = false;
  if (fb.coords && cA && cB) anchored = pathAnchors(fb, cA, cB);
  /* 钳制预检(生成时一次):路径中点若偏离途经线路 >8km → 直接把路径替换为
     投影段的几何(保证全程在线), 渲染帧零钳制开销 —— 避免每帧 distToLineSet+projToTrack
     网格全扫(大阪等密段区单次 ~10ms, 是卡顿元凶) */
  if (!anchored && fb.coords && fb.coords.length > 1 && lsT.size) {
    const mid = fb.coords[fb.coords.length >> 1];
    if (distToLineSet(mid[0], mid[1], lsT) > 8) {
      const pp = projToTrack(mid, lsT);
      if (pp) {
        const co = pp.co;
        const dHeadA = geoKm(co[0], cA || co[0]), dTailA = geoKm(co[co.length - 1], cA || co[0]);
        const use = dHeadA <= dTailA ? co : co.slice().reverse();
        const w = withLen(use);
        fb.coords = w.coords; fb.cum = w.cum; fb.len = w.len;
      } else fb.clamp = true; /* 投影失败(离线>10km 无段): 保持原路径, 渲染帧不再尝试钳制 */
    }
  }
  /* 终点校验(成对,见 pathAnchors):同名站错配/残段路径弃用,末段落回骨架线插值 */
  if (fb.coords && cA && cB && !pathAnchors(fb, cA, cB)) { fb.coords = null; fb.cum = null; fb.len = 0; }
  /* 回退记账(按最终结果分严重度):
     no-geo=兜底也无几何(落骨架插值),真缺失,进清单;
     orient-reject=注册段存在但几何与站对不符被弃,数据异常,进清单;
     fallback-path=无注册段但 officialPath 等兜底有几何(新干线等设计内路径),只计数不进清单 */
  if (!fb.coords) tidFbNote('no-geo', lineOfPair(t, i), A, B);
  else {
    const rawX = pickSeg(t, A, B, t.stopC && t.stopC[i], i);
    tidFbNote(rawX ? 'orient-reject' : 'fallback-path', lineOfPair(t, i), A, B, !rawX ? false : true);
  }
  fc[i] = fb;
  (t._fpEp = t._fpEp || [])[i] = _legEpoch;
  if (share) (g.fbI || (g.fbI = []))[i] = { coords: fb.coords, cum: fb.cum, len: fb.len, single: fb.single, clamp: fb.clamp, ep: _legEpoch };
  return fb;
}
let _stopReg = [], _stopRegFrame = -1; /* 帧内停站位置簇登记:20m 内归一簇 */
let _stopLastS = 0;                    /* 最近一次 stopSlotAt 分到的槽号(调用方写 _pos[8]) */
/* 同簇多车槽位:20m 内第 s 车横向错开 s*4.2m(≈邻线轨距);>20m 独立成簇保持真位。
   不依赖站名/分支,停站、发车锚点、退化钉点统一入簇。返回错开后 [lng,lat] */
function stopSlotAt(cb, lng, lat) {
  if (_stopRegFrame !== frameC) { _stopRegFrame = frameC; _stopReg = []; }
  const mx = 111320 * Math.cos(lat * Math.PI / 180);
  let ent = null;
  for (const e of _stopReg) { const dx = (e.lng - lng) * mx, dy = (e.lat - lat) * 110540; if (dx * dx + dy * dy < 400) { ent = e; break; } }
  if (!ent) { ent = { lng, lat, s: 0 }; _stopReg.push(ent); }
  _stopLastS = ent.s++;
  if (_stopLastS <= 0) return [lng, lat];
  const dm = _stopLastS * 4.2, clat = Math.cos(lat * Math.PI / 180);
  return [lng + Math.cos(cb) * dm / (111320 * clat), lat - Math.sin(cb) * dm / 110540];
}
/* 复线左侧行车:运行轨中心相对线路中心线左偏 2.1m(真实平行轨距的一半),
   消除共用 way 反会车/同线双轨的互相穿插;单线区段无会车时偏移不可察 */
function leftTrackOff(cb, lng, lat) {
  const lx = -Math.cos(cb), ly = Math.sin(cb), clat = Math.cos(lat * Math.PI / 180);
  return [lng + lx * 2.1 / (111320 * clat), lat + ly * 2.1 / 110540];
}
/* dwell=0 连续通过链:从第一个 dwell=0 站开始,合并到下一个有停站的站(或终点),
   整段几何 + 时刻表总运行时间做一条梯形剖面;中间 dwell=0 站不停留。 */
function chainsFor(t) {
  if (t._chains !== undefined) return t._chains;
  const N = t.N, dep = t.dep, arr = t.arr;
  const out = [];
  let i = 0;
  while (i < N - 1) {
    /* 链首:本站 dwell=0 且本 leg 零运行时长 */
    if (!(dep[i] <= arr[i] + 1e-9 && arr[i+1] <= dep[i] + 1e-9)) { i++; continue; }
    let j = i;
    while (j < N - 1 && dep[j] <= arr[j] + 1e-9 && arr[j+1] <= dep[j] + 1e-9) j++;
    /* j = 零运行序列后的第一个站:链覆盖 legs i..j-1,站 i..j */
    let e = j - 1, m = j, mode = 'dwell', dwellEnd = 0, runT = 0;
    if (j < N - 1) {
      const nd = dep[j] - arr[j], nr = arr[j+1] - dep[j];
      if (nd > 1e-9) { mode = 'dwell'; dwellEnd = nd; }   /* 链尾站有停站 */
      else if (nr > 1e-9) { mode = 'run'; runT = nr; e = j; m = j + 1; } /* 并入正运行 leg */
    } else {
      mode = 'term';                                      /* 零运行链直达终点 */
    }
    {
      const coords = []; let line = '', kind = '';
      for (let l = i; l <= e; l++) {
        /* 主几何缺失(土佐電/临时站等 1,526 段恰好是 fallback 类)时用兜底路径,
           否则链在这些段完全不生效。 */
        const leg = legSegEntry(t, l) || fallbackSeg(t, l);
        if (!leg || !leg.coords || leg.coords.length < 2) { coords.length = 0; break; }
        if (!line) { line = leg.line; kind = leg.kind; }
        for (const p of leg.coords) {
          if (!coords.length || geoKm(coords[coords.length - 1], p) * 1000 > 0.5) coords.push(p);
        }
      }
      /* 主几何/兜底几何都缺(バルーンさが 等临时站,无站坐标):用骨架几何。
         骨架只含已知站,链首临时站按前后已知站的站序比例插值。 */
      if (coords.length < 2 && t.skStop && t.skX && t.skY) {
        let p = -1, q = -1;
        for (let k = 0; k < t.skStop.length; k++) {
          if (t.skStop[k] <= i) p = k;
          if (q < 0 && t.skStop[k] >= m) { q = k; break; }
        }
        if (p >= 0 && q >= 0 && q > p) {
          const f = (i - t.skStop[p]) / Math.max(1e-9, t.skStop[q] - t.skStop[p]);
          coords.length = 0;
          coords.push([t.skX[p] + (t.skX[q] - t.skX[p]) * f,
                       t.skY[p] + (t.skY[q] - t.skY[p]) * f]);
          for (let k = p + 1; k <= q; k++) coords.push([t.skX[k], t.skY[k]]);
          line = (t.lines && t.lines[0]) || ''; kind = '';
        }
      }
      if (coords.length >= 2) {
        const w = withLen(coords);
        const vmax = t.g === 0 ? 300 : 130;              /* km/h */
        const T = mode === 'run' ? runT
          : (mode === 'dwell'
              ? Math.min(Math.max(0.05, dwellEnd - 0.1), Math.max(0.25, (w.len / vmax) * 60))
              : Math.max(0.25, (w.len / vmax) * 60));
        const pf = chainProfile(w.len * 1000, T * 60, t.g);
        if (pf) out.push({ i, m, t0: dep[i], dur: T, coords: w.coords, cum: w.cum, len: w.len, pf, line, kind });
      }
    }
    i = Math.max(i + 1, e + 1);
  }
  t._chains = out;
  return out;
}
function chainPosition(t, ch, M) {
  const d = trapezAt(ch.pf, (M - ch.t0) * 60);
  const frac = Math.min(1, d[0] / ch.pf.D);
  const target = frac * ch.len;
  const co = ch.coords, cum = ch.cum;
  let lo = 1, hi = cum.length - 1;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (cum[mid] < target) lo = mid + 1; else hi = mid; }
  const k = lo, c0 = co[k - 1], c1 = co[k];
  const segLen = cum[k] - cum[k - 1];
  const f = segLen <= 0 ? 0 : (target - cum[k - 1]) / segLen;
  _pos[0] = c0[0] + (c1[0] - c0[0]) * f;
  _pos[1] = c0[1] + (c1[1] - c0[1]) * f;
  _pos[2] = pathBrgAt(co, cum, target, ch.len);
  _pos[3] = ch.line; _pos[4] = ch.kind; _pos[5] = d[1] * 3.6;
  _pos[6] = 0; _pos[7] = -1; _pos[8] = 0;
  const q = leftTrackOff(_pos[2], _pos[0], _pos[1]);
  _pos[0] = q[0]; _pos[1] = q[1];
  return _pos;
}
function trainPosition(t, M) {
  const { dep, arr, N, jas } = t;
  _pos[6] = 0;   /* 共享数组:每次调用先清零,防上一班次的 unrel 标记残留 */
  _pos[7] = -1;  /* 停站索引标记(__appCollide 诊断用):-1=在途,≥0=停在 jas[i] */
  _pos[8] = 0;   /* 槽位标记:0=未加槽位偏移(参与同点去重),≥1=已错开到邻轨 */
  /* dwell=0 连续通过链:优先于快径/leg 解算,整段一条梯形剖面,中间站不停留。
     联挂/联挂偏移班次跳过,保持原逐 leg 行为。 */
  if (!t.cpl && !t._coupleOff) {
    const cs = chainsFor(t);
    if (cs && cs.length) {
      for (let ci = 0; ci < cs.length; ci++) {
        const ch = cs[ci];
        if (M >= ch.t0 && M <= ch.t0 + ch.dur + 1e-6) return chainPosition(t, ch, M);
      }
    }
  }
  /* 段内快径(十九轮,二十四轮并入梯形剖面):缓存上次解算的(时间窗 m0/m1、折线子段 kLo/kSpan、
     子段起点/方向/方位角、线路/种类)。M 仍落在同一时间窗与同一折线子段内时,直接复用子段几何;
     frac 与速度改由梯形剖面按加减速非线性推进(与全量解算同一算法),免去 locateSeg 与 skCum
     两次二分及 atan2。越界/停车/联挂/骨架/fallback 一律回退下方全量路径。 */
  const fk = t._fk;
  if (fk && !t.cpl && M >= fk.m0 && M <= fk.m1 + 1e-6) {
    const pf = trapezProfile(t, fk.i);
    let frac, kmh = fk.kmh, unrel = 0;
    if (pf) {
      const d = trapezAt(pf, (M - fk.m0) * 60);
      frac = Math.min(1, d[0] / pf.D);
      kmh = d[1] * 3.6;
      unrel = pf.unrel;
    } else frac = (M - fk.m0) / fk.runRaw;   /* 距离异常区间:回退旧线性 */
    let target = frac * fk.len;
    { const ltd = limitTarget(t, fk.i, target, fk.len, kmh); target = ltd.target; kmh = ltd.kmh; }
    /* ★ 子段有效域检查(21a 轮修复「线路外乱飞/抽搐」):十九轮的守卫只验时间窗 [m0,m1],
       漏验了 target 是否仍在缓存子段 [kLo, kLo+kSpan] 内 —— M 在同一区间内跨过子段边界后,
       位置沿旧子段的弦线性外推(f 越出 [0,1]),弯道多的线(日豊本線/仙山線/奥羽線 等)
       外推点偏离轨道数公里,直到下一站区间重建 _fk 才跳回 = 用户看到的乱飞+抽搐。
       倍速播放/拖动时间滑块(ΔM 大)时尤甚。越界 → 回退全量路径重解并刷新 _fk。 */
    if (target >= fk.kLo && target <= fk.kLo + fk.kSpan) {
      const f = (target - fk.kLo) / fk.kSpan;
      _pos[0] = fk.c0x + fk.dx * f;
      _pos[1] = fk.c0y + fk.dy * f;
      _pos[2] = fk.brg;
      _pos[8] = 0;
      /* 与全量路径同口径:发车瞬间锚点/距站≤40m 的 kmh=0 钉点 → 槽位(簇名取近端站 i 或 i+1);再复线左偏 */
      if (kmh === 0) {
        let stN = null;
        for (let k = fk.i; k <= fk.i + 1 && k < t.N; k++) { const cK = stopPoint(t, k); if (cK && geoKm(cK, [_pos[0], _pos[1]]) <= 0.04) { stN = 1; break; } }
        if (!stN && frac === 0 && fk.kLo === 0) stN = 1;
        if (stN) { const q = stopSlotAt(fk.brg, _pos[0], _pos[1]); _pos[0] = q[0]; _pos[1] = q[1]; _pos[8] = _stopLastS; }
      }
      const q2 = leftTrackOff(fk.brg, _pos[0], _pos[1]); _pos[0] = q2[0]; _pos[1] = q2[1];
      _pos[3] = fk.line; _pos[4] = fk.kind; _pos[5] = kmh;
      _pos[6] = unrel; _pos[7] = -1;
      return _pos;
    }
  }
  if (M < dep[0] - 1e-6 || M > arr[N-1] + 1e-6) { t._fk = null; return null; }
  let i = locateSeg(t, M);
  /* 越过末班到站时刻的那 1e-6 容差窗口:locateSeg 会返回 N-1(不存在的区间),
     下方按 arr[i+1]=undefined 解算得到兜底残段(曾把列车画到起点站)。钳回末区间,
     frac 由 trapez 饱和到 1 = 停在终点站 */
  if (i > N - 2) i = N - 2;
  let shifted = false, isMain = false;
  let ckLo = 0, ckSpan = 0, cc0x = 0, cc0y = 0, cdx = 0, cdy = 0, cbrg = 0;
  /* 零时长区间前瞻: 下一区间 run=0 且其平滑窗已开始(本站无停车可借时窗口提前到
     当前区间末端), 提前进入该区间渲染滑动 —— 消除连发零区间的到站瞬间冲刺 */
  if (i < N - 2 && arr[i+1] - dep[i] > 0 && arr[i+2] - dep[i+1] <= 0 &&
      M >= t.sStart[i+1] && M <= arr[i+2] + 1e-6) { i += 1; shifted = true; }
  const runRaw = arr[i+1] - dep[i];
  const running = M <= arr[i+1] + 1e-6;
  let frac = -1, kmh = 0;
  if (running) {
    if (runRaw > 0) {
      if (M >= dep[i] - 1e-9) {
        /* 梯形剖面:位置/速度同源(起停加减速),详注见 trapezProfile */
        const pf = trapezProfile(t, i);
        if (pf) {
          const d = trapezAt(pf, (M - dep[i]) * 60);
          frac = Math.min(1, d[0] / pf.D);
          kmh = d[1] * 3.6;
          _pos[6] = pf.unrel;
        } else frac = (M - dep[i]) / runRaw;   /* 距离异常(缺几何/同坐标站):回退旧线性 */
      } else frac = (M - dep[i]) / runRaw; /* 停站等待期:负 frac → 走停車分支 */
    } else {
      /* 零运行时长(分钟取整): 在平滑窗 sStart..arr[i+1] 内沿区间滑动, 窗外停起点站 */
      const r0 = (t.sRun && t.sRun[i]) || 0.25;
      const t0 = (t.sStart && t.sStart[i] != null) ? t.sStart[i] : arr[i+1] - r0;
      if (M >= t0) { frac = Math.min(1, (M - t0) / r0); kmh = Math.min(pairKm(t, i) / (r0 / 60), 120); }
      else frac = 0;
    }
  }
  /* 零运行时长区间在平滑窗之前同样处于「本站停车」状态:此时 frac=0 并非行车,
     位置应取站坐标而非区间几何起点(世田谷代田→下北沢 曾偏移 117m) */
  if (!shifted && frac <= 0 && M < dep[i] - 1e-9) frac = -1;
  const A = t.jasN[i], B = t.jasN[i+1];
  if (frac < 0) {
    // 停車中:站位置(预计算,几何对齐)+ 朝向 = 本区间轨道方向
    /* M ∈ (arr[i], dep[i]) 时列车停在"区间起点站 i"(如 静岡 470-478 停站期),
       只取站 i 自己的坐标 —— 缺坐标时退到几何起点,绝不借用 stopC[i+1]:
       临时站(偕楽園 等)无站表坐标,旧逻辑会把停站列车画在下一站再缩回。 */
    const c = stopPoint(t, i);
    if (c) {
      _pos[2] = stopBearing(t, i, c);
      const e = t._seg[i];
      /* C 类修复:停站位置取本线区间几何的站端轨点(站内真实平行轨位,snapToStops 未吸附时
         几何端点距站 ≤30m),不同线路停站车各落各自轨道,不再共享站中心一点;
         几何站端点距站 >40m(已吸附/缺几何)才回退站中心。
         A 类修复:同锚点(同几何端点或同回退点)同时刻停多车时按帧内序分配横向槽位
         (4.2m≈邻线轨距),绝不两车画同一处;槽序=fadeList 稳定序。 */
      /* 2026-11-07 arrival 跳变:C 类原先只看下一区间起点(发车侧),到站帧在上一区间末端、
         停站帧却切到 30m 外的下一区间起点 → arrival 单帧跳 20–30m。
         与 C 类对称:上一区间末端距 stopC ≤40m 时优先用它,先把到站帧与停站帧对齐。 */
      let sp = c;
      const ePrev = i > 0 ? (t._seg[i-1] || legSegEntry(t, i-1)) : null;
      if (ePrev && ePrev.coords && ePrev.coords.length &&
          geoKm(c, ePrev.coords[ePrev.coords.length-1]) <= 0.04) {
        sp = ePrev.coords[ePrev.coords.length-1];
      } else if (e && e.coords && e.coords.length && geoKm(c, e.coords[0]) <= 0.04) {
        sp = e.coords[0];
      }
      sp = stopSlotAt(_pos[2], sp[0], sp[1]);
      _pos[8] = _stopLastS;
      sp = leftTrackOff(_pos[2], sp[0], sp[1]);
      _pos[0] = sp[0]; _pos[1] = sp[1]; _pos[3] = e ? e.line : lineOfPair(t, i); _pos[4] = kindOfPair(t, i); _pos[5] = 0; _pos[7] = i;
      return _pos;
    }
    /* 无坐标站停车(磐越西線咲花/日出谷/偕楽園等):frac 归零,由下方区间几何
       定位到出发股道起点(列车不消失、也不跑到下一站) */
    frac = 0;
  }
  let segEntry = legSegEntry(t, i);
  let coords = null, cum = null, len = 0, line = '', kind = '';
  let fPos = frac;
  if (segEntry) { coords = segEntry.coords; cum = segEntry.cum; len = segEntry.len; line = segEntry.line; kind = segEntry.kind; isMain = true; }
  if (!coords) {
    const fb = fallbackSeg(t, i);
    if (fb.coords) {
      coords = fb.coords; cum = fb.cum; len = fb.len; line = fb.line; kind = fb.kind;
      /* single = 兜底路径就是本区间(两端站坐标齐全)。零运行时长区间的 m1 被抬到
         dep+1 防除零,旧条件 fb.m1===arr[i+1] 不成立 → f0/f1 双 0 → 整段映射成起点站:
         土佐電 1 分钟区间在发车瞬间从上一站瞬移 0.4km。single 时直接沿用平滑 frac */
      if (fb.single && fb.m0 === dep[i]) fPos = frac;
      else if (fb.m1 > fb.m0) {
        /* 跨站兜底路径的时间窗覆盖多站(缺坐标临时站):以「本段到站时刻」对应的里程为
           停站锚点,出发后按本段自身时刻 0→1 推进。旧全局线性映射把停车时段也算成行进,
           停站图标一边显示 0km/h 一边缓慢滑动、发车瞬间再跳数百米(偕楽園/バルーンさが) */
        const f0 = Math.min(1, Math.max(0, (arr[i] - fb.m0) / (fb.m1 - fb.m0)));
        const f1 = Math.min(1, Math.max(0, (arr[i+1] - fb.m0) / (fb.m1 - fb.m0)));
        fPos = f0 + (f1 - f0) * Math.min(1, Math.max(0, frac));
      } else fPos = 0;
    }
  }
  if (coords) {
    let anchor = 0;
    if (len <= 0) {
      _pos[0] = coords[0][0]; _pos[1] = coords[0][1];
      _pos[2] = pathBrgAt(coords, cum, 0, len);
      anchor = 1;
    }
    else {
      /* 2026-11-07 目标里程统一约束:同区间只许前进;反向钳住不倒车;
         正向跳变限速追赶(≤max(1.2v,30m/s)),速度连续且到站前减速,不越站。 */
      const ltd = limitTarget(t, i, fPos * len, len, kmh);
      let target = ltd.target;
      kmh = ltd.kmh;
      let lo = 1, hi = cum.length - 1;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (cum[mid] < target) lo = mid + 1; else hi = mid; }
      const k = lo, c0 = coords[k-1], c1 = coords[k];
      const segLen = cum[k] - cum[k-1];
      const f = segLen <= 0 ? 0 : (target - cum[k-1]) / segLen;
      _pos[0] = c0[0] + (c1[0]-c0[0]) * f;
      _pos[1] = c0[1] + (c1[1]-c0[1]) * f;
      const dxm = (c1[0]-c0[0]), dym = (c1[1]-c0[1]);
      /* 前瞻方位角(二十二轮「停站图标原地自转」修复):截取/焊接折线含 2-4m 近重复点,
         子段弦长与坐标量化(1e-5°≈1.1m)同量级 → 逐帧方位角成噪声(±90° 鞭打)。
         沿 cum 前瞻取点定向:跨过噪声子段,方位角平滑且与真实行进方向一致。
         窗口 30m(km 单位 0.03):len 是 km, 旧值 Math.min(30, len*0.25) 实为整段 1/4,
         曲线段图标会指向几公里外的弦线方向(2026-10-30 快速みえ 发车瞬间朝向跳变) */
      let la = Math.min(len, target + Math.min(0.03, len * 0.25));
      let j = k;
      while (j < coords.length - 1 && cum[j] < la) j++;
      const pj = coords[j];
      if (Math.abs(pj[0]-_pos[0]) + Math.abs(pj[1]-_pos[1]) > 2e-5)
        _pos[2] = Math.atan2(pj[0]-_pos[0], pj[1]-_pos[1]); // 以北为 0、东为 90° 的方位角
      else _pos[2] = Math.atan2(dxm, dym); // 端部退化:回退子段弦
      /* 暂存本子段几何(快径用):kLo/kSpan 定义 M→距离 的线性映射的有效域 */
      ckLo = cum[k-1]; ckSpan = segLen; cc0x = c0[0]; cc0y = c0[1];
      cdx = c1[0] - c0[0]; cdy = c1[1] - c0[1]; cbrg = _pos[2];
      if (kmh === 0 && fPos === 0) anchor = 1;   /* 发车瞬间锚在站端点:同点槽位防多车堆叠 */
    }
    /* 退化零几何/滑窗钉点(kmh=0)视同停站锚点:簇名取距位置 ≤40m 的站(i 或 i+1,
       钉点常在区间另一端),保证同站不同分支的车共享同一槽位簇 */
    let anchorSt = null;
    if (kmh === 0) {
      for (let k = i; k <= i + 1 && k < N; k++) { const cK = stopPoint(t, k); if (cK && geoKm(cK, [_pos[0], _pos[1]]) <= 0.04) { anchorSt = t.jasN[k]; break; } }
      if (!anchorSt && anchor) anchorSt = t.jasN[i];
    }
    if (anchor || anchorSt) {
      const q = stopSlotAt(_pos[2], _pos[0], _pos[1]);
      _pos[0] = q[0]; _pos[1] = q[1]; _pos[8] = _stopLastS;
    }
    /* 复线左侧行车偏移(与快径同口径) */
    const q2 = leftTrackOff(_pos[2], _pos[0], _pos[1]); _pos[0] = q2[0]; _pos[1] = q2[1];
    if (!line) line = lineOfPair(t, i);
    if (!kind) kind = lineKind.get(line) || '鉄道';
    /* 线路约束(MC 核心):列车只能出现在途经线路上 —— fallback 路径生成时已做
       整体钳制(替换为投影段或保持原样), 渲染帧零钳制开销(避免 distToLineSet 每帧网格全扫) */
    _pos[3] = line; _pos[4] = kind; _pos[5] = kmh;
    /* 写快径缓存(主路径专用:segEntry 几何 + 正常运行 + 非前瞻位移 + 子段有效) */
    if (isMain && !shifted && running && frac >= 0 && runRaw > 0 && ckSpan > 0) {
      t._fk = { i, m0: dep[i], m1: arr[i+1], runRaw, len, coords, cum,
        kLo: ckLo, kSpan: ckSpan, c0x: cc0x, c0y: cc0y, dx: cdx, dy: cdy,
        brg: cbrg, line: _pos[3], kind: _pos[4], kmh };
    } else t._fk = null;
    return _pos;
  }
  // 兜底:骨架线(按时间在最近已知站之间插值)
  if (t.skCum && t.skLen > 0) {
    const { skStop, skCum } = t;
    // 找最近的已知停靠索引
    let k0 = -1, k1 = -1;
    for (let k = 0; k < skStop.length; k++) { if (skStop[k] <= i) k0 = k; if (k1 < 0 && skStop[k] >= i + 1) { k1 = k; break; } }
    if (k0 < 0) k0 = 0;
    if (k1 < 0) k1 = skStop.length - 1;
    /* 骨架里程必须从本区间起点 k0 起算:target 若用 f*skLen(全程),每个落到骨架兜底的区间
       都会在整条线路上扫一遍 —— ソニック 別府→大分 等缺段区间可见「列车跨城乱飘」 */
    const kA = Math.max(k0, 0), kB = Math.max(kA, Math.min(k1, skStop.length - 1));
    const s0 = skStop[kA], s1 = skStop[kB];
    let f;
    if (s1 === s0) f = 0;
    else {
      const m0 = dep[s0], m1 = arr[s1] > dep[s0] ? arr[s1] : dep[s0] + 1;
      f = Math.min(1, Math.max(0, (M - m0) / (m1 - m0)));
    }
    const target = skCum[kA] + f * (skCum[kB] - skCum[kA]);
    let lo = 1, hi = skCum.length - 1;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (skCum[mid] < target) lo = mid + 1; else hi = mid; }
    const k = lo;
    const segLen = skCum[k] - skCum[k-1];
    const ff = segLen <= 0 ? 0 : (target - skCum[k-1]) / segLen;
    _pos[0] = t.skX[k-1] + (t.skX[k]-t.skX[k-1]) * ff;
    _pos[1] = t.skY[k-1] + (t.skY[k]-t.skY[k-1]) * ff;
    _pos[2] = Math.atan2(t.skX[k]-t.skX[k-1], t.skY[k]-t.skY[k-1]);
    _pos[3] = lineOfPair(t, i); _pos[4] = kindOfPair(t, i); _pos[5] = kmh;
    return _pos;
  }
  if (frac <= 0 || frac >= 1) {
    const atEnd = frac >= 1;
    const c = stopPoint(t, atEnd ? i + 1 : i);
    if (c) {
      _pos[0] = c[0]; _pos[1] = c[1];
      _pos[2] = stopBearing(t, atEnd ? Math.min(i + 1, N - 2) : i, c);
      _pos[3] = lineOfPair(t, i); _pos[4] = kindOfPair(t, i); _pos[5] = 0;
      return _pos;
    }
  }
  return null;
}
/* 站对几何有效性(2026-10-30 とき 新潟→東京 瞬移事故):源数据存在与站对不符的残段 ——
   高崎|熊谷 只登记了 26m 的北陸新幹線/上越線碎片(真实上越新幹線几何按 本庄早稲田 拆分登记),
   挑中后整段长度≈0,列车在高崎停 13 分钟后瞬移到熊谷。真实几何应端点在两站上、长度不短于
   两站直线距离;不合格候选一律剔除,全部不合格则返回 null 交给 officialPath/segSubPath 按坐标解析 */
function segUsable(e, A, B, cA0, cB0) {
  if (!e.coords || e.coords.length < 2) return true;
  /* 班次自身的停站坐标(含官方映射)优先:站表缺该站(夢洲)时也要能校验残段 */
  const ca = cA0 || stationCoord.get(normName(A)), cb = cB0 || stationCoord.get(normName(B));
  if (!ca || !cb) return true;
  const chord = geoKm(ca, cb);
  const co = e.coords;
  const h = co[0], tl = co[co.length - 1];
  /* 短站距也要验长度:源数据存在只登记了「终点站侧一小段」的残段(片町線 大阪城北詰|京橋
     141m / 東北線 南千住|三河島 871m / 副都心線 氷川台|小竹向原 213m),旧逻辑 chord<3
     直接放行 → 列车在站上停着,发车瞬间跳到几百米~2km 外的残段起点。真实轨道长度必
     ≥ 两站直线距离(站坐标与轨道的偏移算 0.5km 容差) */
  if (e.len + 0.5 < chord) return false;
  if (chord < 3) {
    /* 短站距没有长度余量判别残段/旧站址几何,直接验两端分别落在两站附近(允许条目反向存放)。
       容差 0.45km 起、随站距放宽 —— 東唐津 1.30km 旧站址段(两端离两站都 >1.3km)、
       下今市 0.78km 旧段 在此剔除,改选正确几何;三河知立 只有一条(站已搬迁)时
       由 pickSeg 的「无合格候选才保留线名匹配」分支放行并靠站端吸附收口 */
    const lim = Math.max(0.45, chord * 0.6);
    const fwd = geoKm(h, ca) <= lim && geoKm(tl, cb) <= lim;
    const rev = geoKm(h, cb) <= lim && geoKm(tl, ca) <= lim;
    return fwd || rev;
  }
  if (geoKm(h, ca) + geoKm(tl, cb) > 2 + chord * 0.5) return false;
  if (e.len < chord * 0.3) return false;
  return true;
}
/* 同一站对可能有多条平行段(不同线/上下行/异地同名站):
   优先本班次所乘线路,再按与前一停靠点的地理连续性消歧 */
function pickSeg(t, A, B, prev, i) {
  const raw = segIndex.get(A + '|' + B);
  if (!raw || !raw.length) return null;
  /* 用本班次的停站坐标做锚点(站表可能缺站/过时),剔除残段与旧站址几何 */
  const cA0 = (i != null && t.stopC) ? t.stopC[i] : null;
  const cB0 = (i != null && t.stopC) ? t.stopC[i + 1] : null;
  let arr = raw.filter(e => segUsable(e, A, B, cA0, cB0));
  /* 全部候选都过不了站端校验 = 该站对只登记了残段(高崎|熊谷 146m 上越新幹線碎片、
     彦根|米原 220m 東海道線碎片、雀宮|宇都宮 294m 日光線碎片等)。不得回退到 raw:
     残段起点在几公里外的另一站,列车停站时还正常、发车瞬间瞬移(とき 熊谷→高崎 39.4km、
     雀宮→宇都宮 7.6km)。返回 null 交给 officialPath/segSubPath 按站坐标解析真实几何 */
  if (!arr.length) return null;
  if (t.lineSet && t.lineSet.size) {
    for (const e of arr) if (lineMatches(t.lineSet, e.line)) return e;
    /* 纯新干线车被塞到并行在来线段(西九州新干线諫早→長崎 vs 長崎本线、九州新干线小倉→博多 vs 鹿児島本线):
       本班次全是新干线(不含在来线名,排除秋田/山形新干线直行在来线改轨),但候选段全是在来线 → 走官方 lid 几何 */
    let tripShink = false, tripZairaishu = false, segShink = false;
    for (const ln of t.lineSet) { if (!ln) continue;
      if (ln.includes('新幹')) tripShink = true; else tripZairaishu = true; }
    for (const e of arr) if (e.line && e.line.includes('新幹')) { segShink = true; break; }
    if (tripShink && !tripZairaishu && !segShink) return null;
    /* 反向对称(2026-10-30 串线事故):在来線班次的站对上只有并行新幹線分段时不得借用。
       山陽本線在 姫路|岡山 / 西明石|姫路 等站对没有分段,唯一候选是山陽新幹線 ——
       サンライズ瀬戸/出雲 因此显示成在山陽新幹線轨道上跑;成田エクスプレス 品川|東京
       同理落到東海道新幹線。返回 null → 交给 officialPath/segSubPath 按坐标解析本线几何 */
    if (!tripShink && tripZairaishu && segShink) return null;
    /* 纯新干线班次的混合候选里剔除并行在来线段,只在真正的新干线几何中就近选 */
    if (tripShink && !tripZairaishu) arr = arr.filter(e => e.line && e.line.includes('新幹'));
    if (arr.length === 1) return arr[0];
  } else if (arr.length === 1) return arr[0];
  if (prev) {
    let best = arr[0], bd = 1e18;
    for (const e of arr) {
      const c0 = e.coords[0];
      const dx = (c0[0]-prev[0]) * Math.cos((c0[1]+prev[1])/2 * Math.PI/180), dy = c0[1]-prev[1];
      const d = dx*dx + dy*dy; // 平方欧氏距离(旧式 dx 漏平方,经向权重失真)
      if (d < bd) { bd = d; best = e; }
    }
    return best;
  }
  return arr[0];
}
function lineOfPair(t, i) {
  if (t._lof && t._lof[i] !== undefined) return t._lof[i];
  const e = pickSeg(t, t.jasN[i], t.jasN[i+1], t.stopC[i], i);
  let r = e ? e.line : '';
  if (!r && t.lines && t.lines.length) {
    /* 该站对无本班次段(官方几何兜底):不能直接取 t.lines[0] —— とき 高崎→熊谷
       会显示成東北新幹線、サンライズ 姫路→岡山 显示成東海道本線。优先两条站名都
       在站表里登记过的线路,都没有再退回旧规则(多线路跳过山手線)。 */
    const sa = stationLines.get(normName(t.jasN[i])), sb = stationLines.get(normName(t.jasN[i+1]));
    if (sa && sb) for (const ln of t.lines) {
      if (ln === '山手線' && t.lines.length > 1) continue;
      if (sa.has(ln) && sb.has(ln)) { r = ln; break; }
    }
    if (!r) for (const ln of t.lines) { if (t.lines.length > 1 && ln === '山手線') continue; r = ln; break; }
  }
  (t._lof = t._lof || [])[i] = r;
  return r;
}
function kindOfPair(t, i) {
  const l = lineOfPair(t, i);
  return (l && lineKind.get(l)) || '鉄道';
}
const pairLenCache = new Map();
function pairKm(t, i) {
  const A = t.jasN[i], B = t.jasN[i+1];
  const e = segIndex.get(A + '|' + B);
  if (e) {
    /* pickSeg 对纯新干线车(无并行在来线段候选)返回 null → 不能直接取 .len,走官方 lid 几何或坐标兜底 */
    const pe = pickSeg(t, A, B, t.stopC && t.stopC[i], i);
    if (pe) {
      /* 同站对可能存在多条并行线且长度不同(如 姪浜|福岡空港:箱崎線 5.0km vs 空港線 13.2km),
         缓存键必须带线路名,否则后访问的线路会命中先到者缓存,时速显示错误 */
      const k = A + '|' + B + '|' + (pe.line || '');
      let v = pairLenCache.get(k);
      if (v === undefined) {
        v = pe.len;
        if (pairLenCache.size > 60000) pairLenCache.clear();
        pairLenCache.set(k, v);
      }
      return v;
    }
    const op = officialPath(t, i);
    if (op) return op.len;
  }
  const ca = t.stopC[i], cb = t.stopC[i+1];
  return (ca && cb) ? Math.hypot((cb[0]-ca[0]) * Math.cos((ca[1]+cb[1])/2 * Math.PI/180) * 111.32, (cb[1]-ca[1]) * 110.57) : 3;
}

/* ---------------- 地图与自定义列车层 ---------------- */
/* 顶点模板全部用扁平 TypedArray(而非 [[x,y],…] 嵌套数组):
   阶段 3 每帧要对数千列车 × 最多 42 顶点做下标访问,嵌套数组会触发大量属性查找与
   边界检查;扁平化后是一次 float32 读取。四角顺序与 a_corner 语义一致(-1/1 单位方框)。 */
const QUADX = new Float32Array([-1, 1, 1, -1, 1, -1]);
const QUADY = new Float32Array([-1, -1, 1, -1, 1, 1]);
/* 立体盒 4 个侧墙的端点(与底面四角同构):a→b 逆时针;WALL_QI=[0,1,2,0,2,3] 把每面拆成两个三角形 */
const WALL_AX = new Float32Array([-1, -1, -1, 1]);
const WALL_AY = new Float32Array([-1, 1, -1, -1]);
const WALL_BX = new Float32Array([1, 1, -1, 1]);
const WALL_BY = new Float32Array([-1, 1, 1, 1]);
const WALL_QI = new Int8Array([0, 1, 2, 0, 2, 3]);
const MAXT = 9000, STRIDE = 13; /* 12 + a_uv(图集索引 float,-1=无纹理) */
/* 顶点缓冲按需扩容(见 updateTrains):倾斜视角最坏每车 42 顶点(底6+顶6+4侧24+光晕6)。
   固定 MAXT 容量 = CPU 19.7MB + GPU 19.7MB;城市级实际只需 1-3MB,全国级才逼近上限。 */
const BUF_T_MIN = 512, BUF_MAX = MAXT * 42 * STRIDE;
let vbo = null, vao = null, uni = new Map(), glRef = null, bufArr = new Float32Array(BUF_T_MIN * 42 * STRIDE);
let __renderCount = 0, __glErr = 0, __lastDraw = 0, __lastArgs = null, __glSample = 0;
/* 高 zoom 抖动修复(MC):mercator 变体下,世界→裁剪矩阵的平移列 ≈ ±5.96e4,
   float32 舍入在相机跟随/平移时每帧 ±1-2px(≈ULP/帧)量化步进 → 列车与镜头肉眼抖动。
   解法(三层全部高精度):
   ① 顶点改为「相对参考中心 c 的墨卡托偏移」(小数值,float32 精度高);
   ② 矩阵平移列清零(12,13,14),仅保留线性+透视部分 —— 大数项不再进入计算;
   ③ 参考中心在屏幕上的位置由 map.project(双精度)求得,经 u_centerNdc 在 shader 加回:
      clip = M_lin·(p−c) + centerNdc·w ≡ M·p 严格成立,且所有中间量均为小值/双精度。
   globe 变体走球面坐标(O(1)量级)无此问题,保持绝对坐标原逻辑(u_centerNdc=(0,0))。 */
let __frameMerc = true; /* 上帧 custom layer 变体是否为 mercator(渲染循环内每帧刷新,供 updateTrains 使用) */
let __relCx = 0, __relCy = 0, __relLng = 0, __relLat = 0; /* 本帧顶点参考中心(updateTrains 写入,render 复用) */
const __localM = new Float32Array(16); /* 复用的局部矩阵,避免每帧分配 */
function mercYOf(lat) { return (1 - Math.log(Math.tan(Math.PI / 4 + lat * Math.PI / 360)) / Math.PI) / 2; }
/* 构建局部矩阵:拷贝当前相机矩阵 M,平移列(12,13,14)清零(中心位置由 u_centerNdc 双精度加回),
   w 列(15)补为参考中心处的真实 w(列主序行3取 [3,7]) */
function localMatrixFrom(mainM, cx, cy) {
  for (let i = 0; i < 16; i++) __localM[i] = mainM[i];
  __localM[12] = 0; __localM[13] = 0; __localM[14] = 0;
  __localM[15] = mainM[15] + mainM[3] * cx + mainM[7] * cy;
  return __localM;
}
const trainShaderLayer = {
  id: 'trains-gl', type: 'custom', renderingMode: '2d', shaderMap: new Map(),
  getShader(gl, sd) {
    if (this.shaderMap.has(sd.variantName)) return this.shaderMap.get(sd.variantName);
    const vs = `#version 300 es
${sd.vertexShaderPrelude}
${sd.define}
in vec2 a_pos; in vec2 a_dir; in vec2 a_corner; in vec4 a_color; in float a_glow; in float a_h; in float a_uv;
uniform vec2 u_ndcScale;
uniform vec2 u_centerNdc; /* mercator 局部帧:参考中心在屏幕 NDC(双精度 map.project 求得);globe=(0,0) */
out vec2 v_uv; flat out vec2 v_h; out vec4 v_color; out float v_glow; out float v_uvIdx;
void main() {
  vec4 c = projectTile(a_pos);
  vec4 d = projectTile(a_pos + a_dir);
  /* 加回参考中心的裁剪坐标(centerNdc×w):M_lin·(p−c) + centerNdc·w ≡ M·p,投影精确 */
  c.xy += u_centerNdc * c.w;
  d.xy += u_centerNdc * d.w;
  vec2 c2 = c.xy / c.w;
  vec2 ax = d.xy / d.w - c2;
  ax = length(ax) < 1e-10 ? vec2(1.0,0.0) : normalize(ax);
  vec2 pp = vec2(-ax.y, ax.x);
  // 伪3D立体盒:底面沿屏幕平面;顶面/侧面沿屏幕向上偏移 a_h 像素(CSS px→NDC 用 u_ndcScale.y)。
  // 俯视时只画底面(平面矩形),倾斜时画 底+顶+4侧 → 四角尖尖的长条立方体
  vec2 off = (a_corner.x * ax + a_corner.y * pp) * u_ndcScale + vec2(0.0, a_h * u_ndcScale.y);
  // z 固定 0:projectTile 的 z 在 mercator 变体下超出视景体会被 GPU 图元裁剪整段剪掉
  gl_Position = vec4((c2 + off) * c.w, 0.0, c.w);
  v_uv = a_corner;
  v_h = abs(a_corner) * (a_glow > 0.5 ? 1.0 / 2.6 : 1.0); // 光晕 quad 是车体的 2.6 倍,v_h 恢复为车体半宽
  v_color = a_color; v_glow = a_glow;
  v_uvIdx = a_uv; // 图标模式:图集索引;-1 = 颜色方盒
}`;
    const fs = `#version 300 es
precision mediump float;
in vec2 v_uv; flat in vec2 v_h; in vec4 v_color; in float v_glow; in float v_uvIdx;
uniform sampler2D u_atlas; uniform vec2 u_atlasSize; uniform vec2 u_cell; uniform vec2 u_img; uniform float u_cols;
uniform vec2 u_quadSize; /* 方块屏幕尺寸(L,W):a_corner 存的是尺寸值,UV 需除回归一化 [-1,1] */
out vec4 fragColor;
float sdBox(vec2 p, vec2 b) { vec2 q = abs(p) - b; return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0); }
void main() {
  if (v_glow > 2.5) {
    // 延误描边环(二十三轮.e):沿图标 alpha 轮廓 / 车体矩形边缘的一圈橙色细描边
    // (取代旧大面积软光晕)。环宽 ~2.2 屏幕像素,随车淡入淡出;图标/方盒/3D 通用。
    float a = 0.0;
    if (v_uvIdx >= -0.5) {
      // 图标模式:中心透明、邻域(±2.2px 换算到图集纹素)有像素 → 轮廓描边。
      // 采样钳制在图集 cell 内(cell 有 2px padding,邻域采样不越格)
      float col = mod(v_uvIdx, u_cols);
      float row = floor(v_uvIdx / u_cols);
      vec2 uv01 = vec2((v_uv.y / u_quadSize.y) * 0.5 + 0.5, (v_uv.x / u_quadSize.x) * 0.5 + 0.5);
      vec2 cb = vec2(col, row) * u_cell;
      vec2 tc = clamp((cb + uv01 * u_img + 2.0) / u_atlasSize, (cb + 0.6) / u_atlasSize, (cb + u_cell - 0.6) / u_atlasSize);
      float ac = texture(u_atlas, tc).a;
      /* 环宽:屏幕 ~2.2px(uv01 偏移 1.1/轴尺寸),但下限 ~0.9 图集纹素 ——
         低倍率图标很小时(1 纹素≈3px)采样若落在同纹素内 s≈ac 环会消失,取两者较大 */
      vec2 to = max(vec2(1.1) / u_quadSize, vec2(0.9) / u_img) * (u_img / u_atlasSize);
      /* 每个邻域采样点都钳回 cell 内:低倍率下采样半径(≥8 纹素)远超 cell 的
         2px padding,不钳会采到相邻格的图标 alpha → 整圈实心方块(串色方块根因) */
      vec2 cbMin = (cb + 0.5) / u_atlasSize, cbMax = (cb + u_cell - 0.5) / u_atlasSize;
      float s = 0.0;
      s = max(s, texture(u_atlas, clamp(tc + vec2( to.x, 0.0), cbMin, cbMax)).a);
      s = max(s, texture(u_atlas, clamp(tc - vec2( to.x, 0.0), cbMin, cbMax)).a);
      s = max(s, texture(u_atlas, clamp(tc + vec2(0.0,  to.y), cbMin, cbMax)).a);
      s = max(s, texture(u_atlas, clamp(tc - vec2(0.0,  to.y), cbMin, cbMax)).a);
      s = max(s, texture(u_atlas, clamp(tc + to, cbMin, cbMax)).a);
      s = max(s, texture(u_atlas, clamp(tc + vec2( to.x, -to.y), cbMin, cbMax)).a);
      s = max(s, texture(u_atlas, clamp(tc + vec2(-to.x,  to.y), cbMin, cbMax)).a);
      s = max(s, texture(u_atlas, clamp(tc - to, cbMin, cbMax)).a);
      float ring = smoothstep(0.25, 0.6, s) * (1.0 - smoothstep(0.25, 0.6, ac));
      /* 边缘渐变:离图标矩形边(sdBox,屏幕像素)越远越淡,到 quad 边(±5px)归零 ——
         高倍率=贴边亮线+微弱裙边;低倍率=柔和光晕而非方块 */
      float dOut = max(sdBox(v_uv, u_quadSize), 0.0);
      a = 0.95 * v_color.a * ring * (1.0 - smoothstep(0.5, 5.2, dOut));
    } else {
      // 方盒模式:车体矩形外 ~2.2px 描边带(d∈[0, 3])
      float d = sdBox(v_uv, u_quadSize);
      a = 0.95 * v_color.a * smoothstep(-0.4, 0.9, d) * (1.0 - smoothstep(2.2, 3.2, d));
    }
    if (a < 0.004) discard;
    fragColor = vec4(v_color.rgb * a, a);
    return;
  }
  if (v_uvIdx >= -0.5) {
    // 图标模式:车头小贴图(图集格子内 40×48,2px padding 防 bleed)
    float col = mod(v_uvIdx, u_cols);
    float row = floor(v_uvIdx / u_cols);
    vec2 uv01 = vec2((v_uv.y / u_quadSize.y) * 0.5 + 0.5, (v_uv.x / u_quadSize.x) * 0.5 + 0.5); // a_corner 带尺寸,除 L,W 回归一化;转置让图高48沿行驶方向、图宽40沿横向,比例不变
    vec2 tc = (vec2(col, row) * u_cell + uv01 * u_img + 2.0) / u_atlasSize;
    vec4 tex = texture(u_atlas, tc);
    if (tex.a < 0.004) discard;
    /* v_color.a = 该列车的淡入淡出 alpha(性能改善:等级切换/进出视野时渐变,不硬跳) */
    float ia = tex.a * v_color.a;
    if (ia < 0.004) discard;
    fragColor = vec4(tex.rgb * ia, ia);
    return;
  }
  float a;
  if (v_glow > 1.5) {
    // 侧面墙:四边形本身即墙面(sdBox 会把它判成盒轮廓边缘 → alpha 仅 0.1 近透明),
    // 直出暗色,构成立体盒侧壁(随车体一起淡入淡出)
    a = v_color.a;
  } else {
    float d = sdBox(v_uv, v_h); // 尖角矩形(四角尖尖的长条盒)
    if (v_glow > 0.5) {
      // 光晕:只在车体轮廓外,向外淡出
      float outer = max(v_h.x, v_h.y) * 1.5;
      a = 0.30 * v_color.a * smoothstep(0.0, 2.0, d) * (1.0 - smoothstep(outer * 0.55, outer, d));
    } else {
      a = v_color.a * (1.0 - smoothstep(-0.8, 0.2, d));
    }
  }
  if (a < 0.004) discard;
  fragColor = vec4(v_color.rgb * a, a);
}`;
    const mk = (t, s) => { const o = gl.createShader(t); gl.shaderSource(o, s); gl.compileShader(o);
      if (!gl.getShaderParameter(o, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(o)); return o; };
    const p = gl.createProgram();
    gl.attachShader(p, mk(gl.VERTEX_SHADER, vs)); gl.attachShader(p, mk(gl.FRAGMENT_SHADER, fs));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    uni.set(p, {
      u_ndcScale: gl.getUniformLocation(p, 'u_ndcScale'),
      u_centerNdc: gl.getUniformLocation(p, 'u_centerNdc'),
      u_fb: gl.getUniformLocation(p,'u_projection_fallback_matrix'),
      u_m: gl.getUniformLocation(p,'u_projection_matrix'),
      u_tmc: gl.getUniformLocation(p,'u_projection_tile_mercator_coords'),
      u_cp: gl.getUniformLocation(p,'u_projection_clipping_plane'),
      u_tr: gl.getUniformLocation(p,'u_projection_transition'),
      a_pos: gl.getAttribLocation(p,'a_pos'), a_dir: gl.getAttribLocation(p,'a_dir'),
      a_corner: gl.getAttribLocation(p,'a_corner'), a_color: gl.getAttribLocation(p,'a_color'),
      a_glow: gl.getAttribLocation(p,'a_glow'), a_h: gl.getAttribLocation(p,'a_h'),
      a_uv: gl.getAttribLocation(p,'a_uv'),
      u_atlas: gl.getUniformLocation(p,'u_atlas'), u_atlasSize: gl.getUniformLocation(p,'u_atlasSize'),
      u_cell: gl.getUniformLocation(p,'u_cell'), u_img: gl.getUniformLocation(p,'u_img'),
      u_cols: gl.getUniformLocation(p,'u_cols'), u_quadSize: gl.getUniformLocation(p,'u_quadSize'),
    });
    this.shaderMap.set(sd.variantName, p);
    return p;
  },
  onAdd(map, gl) {
    glRef = gl;
    vao = gl.createVertexArray();
    vbo = gl.createBuffer();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, bufArr.byteLength, gl.DYNAMIC_DRAW);
    gl.bindVertexArray(null);
  },
  render(gl, args) {
    if (!visibleCount) return;
    __renderCount++;
    // 始终复用第一个已编译程序(globe prelude 内含 mercator 过渡逻辑,tr=0 时等价),
    // 规避 mercator 变体程序在部分状态下的渲染异常
    let program = this.shaderMap.get('globe');
    if (!program) program = this.getShader(gl, args.shaderData);
    const U = uni.get(program);
    if (!U) return;
    gl.useProgram(program);
    // MapLibre 画完瓦片后可能残留裁剪状态,会把自定义层整帧剪掉
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.STENCIL_TEST);
    const D = args.defaultProjectionData;
    __lastArgs = { variant: args.shaderData && args.shaderData.variantName };
    __frameMerc = args.shaderData && args.shaderData.variantName === 'mercator';
    gl.uniformMatrix4fv(U.u_fb, false, D.fallbackMatrix);
    /* ★ 2026-10 混合路径停用:mercator 变体统一绝对坐标+完整矩阵(与 globe 同路径)——
       相对中心+局部矩阵+centerNdc 混合路径在部分设备上高 zoom 整层消失(见 updateTrains) */
    gl.uniformMatrix4fv(U.u_m, false, D.mainMatrix);
    if (U.u_centerNdc) gl.uniform2f(U.u_centerNdc, 0, 0);
    gl.uniform4f(U.u_tmc, D.tileMercatorCoords[0], D.tileMercatorCoords[1], D.tileMercatorCoords[2], D.tileMercatorCoords[3]);
    gl.uniform4f(U.u_cp, D.clippingPlane[0], D.clippingPlane[1], D.clippingPlane[2], D.clippingPlane[3]);
    gl.uniform1f(U.u_tr, D.projectionTransition);
    // dpr 补偿:u_ndcScale 以 CSS 显示尺寸为基准(而非 drawingBuffer buffer 像素),
    // 高分屏 dpr>1 时 buffer 翻倍会让方盒实际缩小一半——按 用户既定规范 用显示尺寸计算
    const cw = map.getCanvas().clientWidth || gl.drawingBufferWidth;
    const dpr = cw > 0 ? gl.drawingBufferWidth / cw : 1;
    gl.uniform2f(U.u_ndcScale, 2 * dpr / gl.drawingBufferWidth, 2 * dpr / gl.drawingBufferHeight);
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.enableVertexAttribArray(U.a_pos);    gl.vertexAttribPointer(U.a_pos, 2, gl.FLOAT, false, STRIDE*4, 0);
    gl.enableVertexAttribArray(U.a_dir);    gl.vertexAttribPointer(U.a_dir, 2, gl.FLOAT, false, STRIDE*4, 8);
    gl.enableVertexAttribArray(U.a_corner); gl.vertexAttribPointer(U.a_corner, 2, gl.FLOAT, false, STRIDE*4, 16);
    gl.enableVertexAttribArray(U.a_color);  gl.vertexAttribPointer(U.a_color, 4, gl.FLOAT, false, STRIDE*4, 24);
    gl.enableVertexAttribArray(U.a_glow);   gl.vertexAttribPointer(U.a_glow, 1, gl.FLOAT, false, STRIDE*4, 40);
    gl.enableVertexAttribArray(U.a_h);      gl.vertexAttribPointer(U.a_h, 1, gl.FLOAT, false, STRIDE*4, 44);
    gl.enableVertexAttribArray(U.a_uv);     gl.vertexAttribPointer(U.a_uv, 1, gl.FLOAT, false, STRIDE*4, 48);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.disable(gl.DEPTH_TEST);
    gl.depthMask(false);
    // 图标模式:首次就绪时上传当前图集纹理;每帧绑定 + 设置 atlas uniforms
    if (ATLAS && !ATLAS.tex && ATLAS_IMG) {
      ATLAS.tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, ATLAS.tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, ATLAS_IMG);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.bindTexture(gl.TEXTURE_2D, null);
    }
    if (ATLAS && ATLAS.tex) {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, ATLAS.tex);
      gl.uniform1i(U.u_atlas, 0);
      gl.uniform2f(U.u_atlasSize, ATLAS.size[0], ATLAS.size[1]);
      gl.uniform2f(U.u_cell, ATLAS.cell[0], ATLAS.cell[1]);
      gl.uniform2f(U.u_img, ATLAS.img[0], ATLAS.img[1]);
      gl.uniform1f(U.u_cols, ATLAS.cols);
      gl.uniform2f(U.u_quadSize, lastQuad[0], lastQuad[1]);
    }
    gl.drawArrays(gl.TRIANGLES, 0, visibleCount); // visibleCount 为总顶点数
    /* gl.getError 诊断采样:每帧调用会在部分驱动上强制管线同步(flush),是逐帧渲染的
       经典性能陷阱;改为每 600 帧采样一次(诊断用途足够,~10-20s 一个样) */
    if (( __glSample = (__glSample || 0) + 1) % 600 === 0) { const e = gl.getError(); if (e) __glErr = e; }
    __lastDraw = visibleCount;
    gl.bindVertexArray(null);
    gl.enable(gl.DEPTH_TEST);
    gl.depthMask(true);
  },
};

function hexToRgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16 & 255) / 255, (n >> 8 & 255) / 255, (n & 255) / 255];
}
let trainSizeMul = 1;
/* ---- 列车显示模式(3D 立体盒 / 图标贴图) ---- */
let trainMode = localStorage.getItem('mjr3d_trainmode') || 'icon'; /* '3d' | 'icon' | 'cute' — 默认图标模式 */
/* EXP train3d 主开关(设置面板 swT3d):默认开;关闭时不 import train3d/three/模型(零请求),
   已加载模块经 __t3dOff 淡出并恢复 base maxZoom;持久化 mjr3d_t3d('0'=关) */
let t3dMasterOn = localStorage.getItem('mjr3d_t3d') !== '0';
let iconSet = localStorage.getItem('mjr3d_iconset') || 'default'; /* 图标模式图集: 'default' | 'vector' */
/* 图集表: default=现有多用途图集 / vector=AI矢量重绘(黑描边) / cute=可爱风(kasu,未覆盖键回退默认图) */
const ATLAS_SETS = {
  default: { file: 'https://jr-static.suki.ing/data/train_icons_atlas.json?v=10', png: 'https://jr-static.suki.ing/data/train_icons_atlas.png?v=10', json: null, img: null, ready: false },
  vector:  { file: 'https://jr-static.suki.ing/data/train_icons_atlas_vec.json?v=5', png: 'https://jr-static.suki.ing/data/train_icons_atlas_vec.png?v=5', json: null, img: null, ready: false },
  cute:    { file: 'https://jr-static.suki.ing/data/train_icons_atlas_cute.json?v=5', png: 'https://jr-static.suki.ing/data/train_icons_atlas_cute.png?v=5', json: null, img: null, ready: false },
};
let ATLAS = null, ATLAS_IMG = null, ATLAS_READY = false; /* 当前生效图集(引用 ATLAS_SETS 内 json 对象) */
let ATLAS_KEY = 'default'; /* 当前图集 key(iconStyle 详情图标取对应 png) */
function activeAtlasKey() { return trainMode === 'cute' ? 'cute' : (trainMode === 'icon' ? (ATLAS_SETS[iconSet] ? iconSet : 'default') : 'default'); }
function switchAtlas(key) {
  const s = ATLAS_SETS[key] || ATLAS_SETS.default;
  /* 目标图集未就绪时降级到默认图集(至少能贴图标,不闪 3D 盒);就绪后由加载回调自动切回 */
  if (!s.json) { ATLAS_KEY = key; ATLAS = ATLAS_SETS.default.json; ATLAS_IMG = ATLAS_SETS.default.img; ATLAS_READY = false; return; }
  ATLAS_KEY = key; ATLAS = s.json; ATLAS_IMG = s.img; ATLAS_READY = s.ready;
}
let lmStarted = false;
function loadTrainAtlas() {
  /* 默认图集启动即载(加载遮罩马赛克 + 默认模式都要用);vector/cute 改为首次切换时
     ensureAtlas 懒加载 —— 省启动 ~3.3MB PNG 下载/解码与 ~10MB 解码位图内存。
     未就绪时 switchAtlas 原有降级机制生效(先显示默认图集,就绪回调自动切回)。
     回访用户 localStorage 记忆为 cute/vector 的,启动同样补拉其目标图集 */
  ensureAtlas('default');
  ensureAtlas(activeAtlasKey());
}
function ensureAtlas(key) {
  const s = ATLAS_SETS[key];
  if (!s || s.json || s.fetching) return;
  s.fetching = true;
  let tryN = 0;
  const attempt = () => {
    fetch(s.file).then(r => r.ok ? r.json() : null).then(j => {
      if (!j) { retry(); return; }
      const im = new Image();
      im.crossOrigin = 'anonymous';   /* 图集跨域(jr-static)：不设则 canvas 被污染,toDataURL/texImage2D 抛 SecurityError */
      im.onload = () => {
        s.json = j; s.img = im; s.ready = true;
        if (key === activeAtlasKey()) switchAtlas(key);
        if (key === 'default' && !lmStarted) lmStart(); /* 加载拼图用默认图集 */
      };
      im.onerror = retry;
      im.src = s.png;
    }).catch(retry);
  };
  const retry = () => {
    if (tryN < 3) { tryN++; setTimeout(attempt, 1500 * tryN); }
    else { s.fetching = false; if (key === 'default' && !lmStarted) lmStart(); /* 默认图集最终失败也启动拼图(纯 SVG 兜底) */ }
  };
  attempt();
}
const visibleTrips = [], visibleXY = new Float32Array(MAXT * 2);
let lastQuad = [1, 1]; /* 图标模式方块屏幕尺寸(L,W),shader UV 归一化用 */
/* 光晕 pass 暂存:每列车 8 个 float(mx,my,dxm,dym,r,g,b,al)。原先用数组的数组 +
   每帧 push 上千个小数组,是低倍率下又一 GC 源;改预分配扁平缓冲 + 计数,零分配。 */
const glowBuf = new Float32Array(MAXT * 8);
let glowN = 0;
/* 併结车判定用的「已绘制」集合:每帧复用(clear)而非 new Set(),避免每帧一次 Set 分配 */
const drawnCouple = new Set();
let gridUsed = false; /* 本帧阶段 1 是否走了空间网格(诊断用,__lod() 暴露) */
/* ══════════════ 性能改善(perfLod):分层显示 + 淡入淡出 ══════════════
   问题:平日全量 9.5 万班次,旧逻辑每帧都要整表扫描一遍(包围盒裁剪仍要遍历全部),
        全国视图(z<5,不做视口裁剪)更是 9.5 万次 windowShift + 位置解算,是主要负载来源。
   方案:按等级静态分桶(dayGrade[4])—— 等级是班次的静态属性(r/i/g 不变),
        桶只在换运行日 / 换数据档时重建一次,帧内零分配:
     ① 低倍率只开 G0+G1 → 每帧遍历量 9.5 万 ⇒ 6.7 千(1/14),直接绕开占 81% 的普通列车;
        全国视图(z<5 不做视口裁剪)原本要对全部 9.5 万班次做位置解算,这一档收益最大。
     ② 等级开关带 0.6 级迟滞(进入阈值 > 退出阈值),停在阈值附近不会来回抖动。
     ③ 淡入淡出:每个班次的显示状态是 0..1 的 alpha(而非布尔),按真实帧间隔向目标值
        逼近(FADE_MS≈260ms)。离开视野/等级关闭/班次结束 → 淡出后才真正移出,
        新进入 → 从 0 起淡入,所以缩放时列车是"浮出来/沉下去",不会啪一下闪现。
     ④ 类型过滤(selKind:铁路/路面电车/单轨…)也并入目标 alpha —— 关闭某类型是渐隐、
        重开是渐显,不再整批瞬移。用班次上缓存的 _k(上次解算得到的线路类型)判断,
        避免为了判定类型而在阶段 1 就做位置解算(那会抵消分流的收益)。
     ⑤ 跟随/详情中的列车强制通过等级门:否则缩到低倍率时相机会跟着一辆看不见的车。
     ⑥ 换运行日 / 换数据档时清空 fadeList:tripList 已换成新对象,旧条目是孤儿,
        不清会在随后 ~260ms 内用上一档数据继续解算并绘制。
     ⑦ 自适应空间网格(仅高倍率启用):z≥9 时四个等级桶全开,阶段 1 每帧要扫 9.5 万条
        (实测 ≈3ms/帧,是放大到城市级时的主要负载)。为此按 mercator 铺一层均匀网格
        (dayGrid),视口只取覆盖的格子。★ 网格并非无脑启用 —— 低/中倍率下视口几乎覆盖
        全国,要访问的格子数×格内班次数反而超过线性扫描(实测 z8.5 以下净亏),
        因此每帧先估算「网格访问量 vs 线性扫描量」,只有网格明显更省(估算 < 线性的 60%)
        才走网格,否则回退线性扫描。这样既拿到城市级的收益,又不在低倍率上倒亏。
        (注:网格对「班次包围盒跨度大」不敏感 —— 跨度大的班次会跨多格,但视口只取少数格,
         代价是构建时多写几次,查询时用 _seen 帧戳去重。实测 z9.5 扫描量 9.5 万 ⇒ 1.4 万。)
   ★ 顶点构建同样做了减负(见 updateTrains 阶段 3):立体盒的 4 个侧墙原先每列车 new 出
     约 25 个临时数组,倾斜模式下每秒十几万次分配触发 GC 停顿,已改为模块级扁平常量。 */
let perfLod = localStorage.getItem('mjr3d_perflod') === '1'; /* 默认关闭:仅用户主动开启才做低倍率分层 */
/* pureline 模式:URL ?pureline=山手線 时,只显示经过该线路的列车,并打开线路百科抽屉 */
let pureLine = null;
const TIER_ENTER = [0, 0, 6.8, 9.0];  /* 各等级"开始显示"的缩放级;0 = 始终显示 */
const TIER_EXIT  = [0, 0, 6.2, 8.4];  /* 各等级"停止显示"的缩放级(与 enter 构成迟滞带) */
const TIER_ALL = [true, true, true, true];
const tierOn = [true, true, false, false];
/* 空间网格分辨率:GRID_N × GRID_N 覆盖整个 mercator 单位正方形 → 单格约 280km(GRID_N=128)。
   ★ 分辨率是实测选出来的,不是越细越好:细网格(1024,单格 32km)会让长班次(新干线等
     全程包围盒跨几十格)在网格里重复登记,条目数从 12 万膨胀到 91 万,查询时视口虽小、
     但每格都被大量长班次穿透,反而比线性扫描更慢(z9.5:5.0ms vs 3.0ms)。
     粗网格(128)条目少、城市级视口只落 1~2 格,实测 z≥10.5 阶段 1 由 3.0ms 降到 1.0~1.25ms。 */
const GRID_N = 128;
const GRID_USE_RATIO = 0.6;  /* 估算网格访问量低于线性扫描量的这个比例才启用网格 */
function updateTierGate(z) {
  for (let g = 0; g < 4; g++) {
    if (!TIER_ENTER[g]) { tierOn[g] = true; continue; }
    tierOn[g] = tierOn[g] ? (z > TIER_EXIT[g]) : (z > TIER_ENTER[g]);
  }
}
const FADE_MS = 260;      /* 单程淡入/淡出时长 */
let fadeStamp = 0;        /* 帧戳:避免每帧新建 Set 做存活判定 */
const fadeList = [];      /* 正在显示或正在淡出的班次(携带 alpha) */
const drawnPosSeen = new Set(); /* 帧内同线同点同向去重(A 类数据层重复班次只留一个) */
const drawnPosBest = new Map(); /* EXP 去重优选:dkey → 胜出班次(有 3D 映射者优先,防未映射重复对象占位) */
const eligible = [];      /* 本帧通过廉价筛选的班次(复用数组,不重建) */

/* 按日预过滤:r 掩码不随帧变化,一次过滤后每帧只遍历当日班次(省 57049×N 次 & 分支)。
   同时按等级分桶(dayGrade);等级是静态属性,故只在换日或换数据档时重建一次。 */
let dayList = null, dayListBit = -1, dayListSrc = null, dayListDate = '', dayGrade = null, dayActiveMin = null;
let dayGrid = null, dayGridOcc = null; /* [g]=Map<cellKey,trip[]>(仅高倍率启用) / [g]=占用的格数 */
/* 把分钟区间 [a,b] 各 +1(裁剪到 [0,1439]);差分数组用 */
function addMinInterval(diff, a, b) {
  if (b < 0 || a > 1439) return;
  if (a < 0) a = 0;
  if (b > 1439) b = 1439;
  diff[a]++; diff[b + 1]--;
}
/* 当前分钟「全国此时此刻在途列车数」。与 LOD/等级门/视口裁剪完全无关 —— 徽标要的是事实数量。
   由 windowShift 的语义可推出活跃分钟集合(对 M ∈ [0,1440))=
     [w0, w1] ∩ [0,1440)                        ← 当日运行时段
     ∪ [max(0, w0-1440), min(w0-1, w1-1440)]    ← 跨零点:次日凌晨 M+1440 仍落在 [w0,w1] 内
   第二段左端必须是 w0-1440(而非 0):例如 w0=1442 的班次(24:02 发车)在 00:00/00:01 尚未开始。
   两段互不相交(第二段右端 ≤ w0-1),故不会重复计数。 */
function activeCountAt(M) {
  if (!dayActiveMin) return 0;
  let m = M | 0;
  if (m < 0) m = 0; else if (m > 1439) m = 1439;
  return dayActiveMin[m];
}
function buildDayIndex(keepFade) {
  dayList = [];
  dayGrade = [[], [], [], []];
  dayGrid = [new Map(), new Map(), new Map(), new Map()];
  dayGridOcc = [0, 0, 0, 0];
  /* 换运行日 / 换数据档后 tripList 是全新对象,旧 fadeList 里全是「上一档」的孤儿班次,
     不清空会在随后 ~260ms 内用旧数据继续解算并绘制(幽灵车)。直接清空,下一帧重建。
     补片后原地重建(keepFade)不换数据档,保留淡入状态避免全图闪一下。 */
  if (!keepFade) fadeList.length = 0;
  /* 顺带用差分数组预计算每分钟的在途数:O(班次数) 建一次,O(1) 查询,帧内零成本 */
  const diff = new Int32Array(1441);
  const dayBms = simNow();
  for (let k = 0; k < tripList.length; k++) {
    const t = tripList[k];
    if (!(t.r & dayBit)) continue;
    /* 运転日互斥：同型跨日期(周日→祝日)时也按具体日期过滤，含前一日跨零点尾部 */
    if (!tripRunsForDate(t, dayBms)) continue;
    dayList.push(t);
    dayGrade[t.g].push(t);
    if (!t.bad) {
      /* 铺空间网格:把班次包围盒覆盖的格子全部登记(长班次跨多格,查询时用 _seen 去重)。
         只在高倍率查询时才会用到;低倍率由阶段 1 的估算条件自动回退线性扫描。
         bad 班次(骨架退化,永远不会被绘制)不登记,省条目。 */
      const gm = dayGrid[t.g];
      const gc0 = Math.max(0, Math.floor(t.mx0 * GRID_N)), gc1 = Math.min(GRID_N - 1, Math.floor(t.mx1 * GRID_N));
      const gr0 = Math.max(0, Math.floor(t.my0 * GRID_N)), gr1 = Math.min(GRID_N - 1, Math.floor(t.my1 * GRID_N));
      for (let cx = gc0; cx <= gc1; cx++) {
        const base = cx * GRID_N;
        for (let cy = gr0; cy <= gr1; cy++) {
          const key = base + cy;
          let a = gm.get(key);
          if (a === undefined) gm.set(key, a = []);
          a.push(t);
        }
      }
      addMinInterval(diff, t.w0, t.w1);
      const lo = Math.max(0, t.w0 - 1440), hi = Math.min(t.w0 - 1, t.w1 - 1440);
      if (hi >= lo) addMinInterval(diff, lo, hi);
    }
  }
  for (let g = 0; g < 4; g++) dayGridOcc[g] = dayGrid[g].size;
  let acc = 0;
  for (let m = 0; m < 1440; m++) { acc += diff[m]; diff[m] = acc; }
  dayActiveMin = diff;
  dayListBit = dayBit; dayListSrc = tripList; dayListDate = jstDateParts(dayBms).key;
  try { delayOnDayRebuild(); } catch (e) {}
  try { comfortOnDayRebuild(); } catch (e) {}
}
/* ---------------- 实时延误(jr-delay / github ooep/delay) ----------------
   消费 delays.json 完整版:trains[].suki[0].key = 主站 tmap 段 ID(t.t)。
   tmap 当天多班次共享 → 班次级决胜:tmap + 发车分钟(精确;无解才 ±1 且须唯一)
   + 始发站一致 + 「报告所在站 ∈ 停靠序列」复核;任何不唯一/不符 → 整条弃用。
   时效:5 分钟重拉;数据龄 >45min 清空(源 02:00–05:00 停更自然回落为无延误)。 */
const DELAY_URLS = [
  'https://jr-delay.suki.ing/delays.json',
];
const DELAY_FETCH_MS = 5 * 60 * 1000, DELAY_MAX_AGE_MS = 45 * 60 * 1000, DELAY_STALE_MS = 20 * 60 * 1000;
let delayOn = (() => { const v = localStorage.getItem('mjr3d_delay'); return v === null ? true : v === '1'; })();
const delayedSet = new Set(), delaySynced = new Set();
/* 最近一次成功拉取的延误 feed 原文：分片模式下切窗口/重建 dayList 时先同步重匹配，
   避免每 30 分钟窗口切换出现几秒「晚点全部消失」；也供极端晚点补片使用。 */
let delayFeed = null;
let delayTmapIdx = null, delayLastFetch = 0, delayTimer = null, delayGenMs = 0, delayBusy = false, delayPending = false, delaySyncMin = -1;
function delayClear() {
  delaySyncMin = -1;
  for (const t of delayedSet) { t.dly = 0; t._fk = null; t._dlyOwn = 0; }
  for (const t of delaySynced) { t.dly = 0; t._fk = null; }
  delayedSet.clear(); delaySynced.clear();
  if (dayList) for (let i = 0; i < dayList.length; i++) { const t = dayList[i]; if (t._dlyOwn) t._dlyOwn = 0; if (t.dly) { t.dly = 0; t._fk = null; } }
}
function delayParseGen(iso) {
  if (typeof iso !== 'string') return 0;
  const ts = Date.parse(iso);
  return isNaN(ts) ? 0 : ts;
}
function delayHm(s) {  /* "20:23"/"24:02" → 分钟,可 >1439,与 w0/dep[0] 同基准 */
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || '').trim());
  return m ? (+m[1]) * 60 + (+m[2]) : null;
}
/* 凌晨窗(00:00–04:00)候选在途判定:此时载入的是「前一服务日」数据集,feed 的
   (tmap+depMin) 会在其中命中前一天的同名班次 —— 如 dep=05:00 指今天尚未发车的车,
   前一天文件里同 tmap 的 05:00 班次早已终到。depMin 阈值无法判别:跨零点仍在途的
   班次发车分钟可以 <1440(如サンライズ瀬戸 dep=1286,03:00 仍在跑),阈值会错杀。
   故以「候选此刻确实在途」判定:windowShift 折回后落在 [w0,w1],再过与引擎帧内同口径的
   tripRunsAtM(含 d/x 运転日互斥,防止基本/延伸孪生记录互串);窗口外恒真,零变化。
   供 delayApplyData/comfortApplyData/delayBoardMatch 使用;
   ttRescueDelayed 在并入前已有等价在途检查,不重复。 */
function realtimeCandOk(t, ms) {
  if (minOfDay(ms) >= 240) return true;
  const m = minOfDay(ms);
  const M2 = windowShift(t, m);
  if (M2 < t.w0 || M2 > t.w1) return false;
  return tripRunsAtM(t, M2, ms);
}
function delayApplyData(d, genMs) {
  if (!d || !(genMs > 0) || Date.now() - genMs > DELAY_MAX_AGE_MS) { delayFeed = null; delayClear(); return 0; }
  /* 日型/日期双门(二十三轮.d):延误是「今天」的实时数据 —— 仅当 feed.date == 今日(JST,日历日)
     且当前载入的数据集日型 == 当前服务日日型时才应用。第二子句两侧同口径:dayBit 对
     serviceBitOf(simNow()) —— 与 ensureDayFile/30s 定时器的驱动口径逐字对齐(回放/手动时钟
     下也一致;323dfcfa 起 dayBit 是服务日,与 bitOfDate 日历日直接比会在 00:00–04:00 恒 FAIL)。
     手动切平日/土/休、回放跨日、午夜换日期间自动清空,防止今天的延误错配到其他日型的
     班次上(同模式同分发车的周六班次会被误标)。午夜后至 feed 滚日的 ~10 分钟空窗是
     可接受代价,宁可短暂无延误也不错日应用。 */
  if (d.date !== jstDateParts(Date.now()).key || dayBit !== serviceBitOf(simNow())) { delayClear(); return 0; }
  const list = Array.isArray(d.trains) ? d.trains : null;
  if (!list || list.length > 3000) { delayClear(); return 0; }
  const bit = dayBit, next = new Set();
  for (const e of list) {
    const n = Math.round(+e.delay_min);
    /* 上限放宽到 1440 分:JR 北海道实测 3h54m(官网核实)乃至 5h13m 的真实晚点,旧 180 分会整条误丢;超过一天的按脏数据处理 */
    if (!(n >= 1 && n <= 1440)) continue;
    const key = (e && e.suki && e.suki[0] && e.suki[0].key != null) ? String(e.suki[0].key) : null;
    const depMin = delayHm(e && e.scheduled && e.scheduled.dep);
    if (key === null || depMin === null || !delayTmapIdx) continue;
    let cands = delayTmapIdx.get(key);
    if (!cands || !cands.length) continue;
    cands = cands.filter(t => (t.r & bit) && !t.bad && t.dep[0] === depMin && tripRunsForDate(t, Date.now()) && realtimeCandOk(t, simNow()));
    if (!cands.length)  /* 同源时刻表理应精确一致;±1 仅供边界兜底,须唯一 */
      cands = delayTmapIdx.get(key).filter(t => (t.r & bit) && !t.bad && Math.abs(t.dep[0] - depMin) <= 1 && tripRunsForDate(t, Date.now()) && realtimeCandOk(t, simNow()));
    if (!cands.length) continue;
    const origin = (e.scheduled && e.scheduled.origin) || '';
    if (origin) {
      const byOrig = cands.filter(t => normName(t.jas[0]) === normName(origin) || t.jas[0].includes(origin) || origin.includes(t.jas[0]));
      if (byOrig.length) cands = byOrig; else continue;  /* 始发站对不上 → tmap 映射可疑,弃 */
    }
    const fromN = normName(e.from || '');
    if (fromN) {
      const byFrom = cands.filter(t => t.jasN && t.jasN.indexOf(fromN) >= 0);
      if (byFrom.length) cands = byFrom; else continue;  /* 报告所在站不在停靠序列 → 弃 */
    }
    if (cands.length !== 1) continue;                    /* 仍有歧义 → 宁漏报不误报 */
    const t = cands[0];
    if (next.has(t)) continue;
    next.add(t);
    t._dlyOwn = n;
  }
  for (const t of delayedSet) if (!next.has(t)) { t._dlyOwn = 0; if (t.dly) { t.dly = 0; t._fk = null; } }
  delayedSet.clear(); for (const t of next) delayedSet.add(t);
  delaySyncCouples();
  return next.size;
}
/* 併结/分割窗口内的晚点共享:t0～t1 两车是同一列物理编成,任一侧晚点即整体晚点,
   显示值取双方自身延误的最大值;窗口外(尚未连挂 / 已分割)各用数据源给的单车值。
   窗口按分钟迭代重算;尾部按延误延长(实际分割发生在 t1+延误),其后恢复各算各的。 */
function delaySyncCouples(M) {
  for (const t of delaySynced) { t.dly = t._dlyOwn || 0; t._fk = null; }
  delaySynced.clear();
  for (const t of delayedSet) if (t.dly !== (t._dlyOwn || 0)) { t.dly = t._dlyOwn || 0; t._fk = null; }
  if (!dayList) return;
  if (M === undefined) M = curMin();
  /* 窗口尾部按编成延误 v 延长(M 或 M-v 命中窗口即共享):实际分割发生在 t1+v,
     不延长会在仍物理连挂时提前「各算各的」。起点仍用名义 t0 —— 延误也可能是连挂
     中途才出现,把起点向后推反而会漏掉本该共享的时段;此处只增不减,是旧行为的超集。 */
  const inWin = (t0, t1, sh) => {
    const m = M - (sh || 0);
    return (m >= t0 && m <= t1) ||
      (m + 1440 >= t0 && m + 1440 <= t1) || (m - 1440 >= t0 && m - 1440 <= t1);
  };
  for (let i = 0; i < dayList.length; i++) {
    const t = dayList[i], cs = t.cpl;
    if (!cs) continue;
    for (let j = 0; j < cs.length; j++) {
      const c = cs[j], B = c.p;
      if (!B) continue;
      const v = Math.max(t._dlyOwn || 0, B._dlyOwn || 0);
      if (!v || (!inWin(c.t0, c.t1, 0) && !inWin(c.t0, c.t1, v))) continue;
      if (t.dly !== v) { t.dly = v; t._fk = null; delaySynced.add(t); }
      if (B.dly !== v) { B.dly = v; B._fk = null; delaySynced.add(B); }
    }
  }
}
async function delayFetchOnce() {
  if (delayBusy) { delayPending = true; return; } delayBusy = true;
  try {
    let best = null, bestGen = 0;
    for (let i = 0; i < DELAY_URLS.length; i++) {
      try {
        const ctl = new AbortController(), to = setTimeout(() => ctl.abort(), 10000);
        const res = await fetch(DELAY_URLS[i] + '?t=' + Date.now(), { cache: 'no-store', signal: ctl.signal });
        clearTimeout(to);
        if (!res.ok) continue;
        const d = await res.json();
        if (d && (d.version === undefined || d.version === 1)) {
          const g = delayParseGen(d.generated_at);
          if (g > bestGen) { best = d; bestGen = g; }
          if (g > 0 && Date.now() - g <= DELAY_STALE_MS) break;  /* 主源新鲜即止;陈旧再试备用源 */
        }
      } catch (e) { /* 单源失败继续下一源 */ }
    }
    if (best) {
      delayFeed = best;
      delayGenMs = bestGen;
      delayApplyData(best, bestGen);
      try { ttRescueDelayed(best, bestGen); } catch (e) {}
    }  /* 全源失败:保留现状,由 45min 过期兜底清空 */
    delayLastFetch = Date.now();
    delayUiNote();  /* 数据龄随每次拉取刷新(定时/回前台补拉路径同样更新,不依赖开关/语言切换) */
  } finally { delayBusy = false; if (delayPending) { delayPending = false; delayFetchOnce(); } }
}
function delayUiNote() {
  const el = $('tSw14Note');
  if (!el) return;
  const age = (delayOn && delayGenMs) ? Math.max(0, Math.round((Date.now() - delayGenMs) / 60000)) : null;
  if (age === null) { el.style.display = 'none'; el.textContent = ''; return; }
  el.style.display = '';
  el.textContent = T().dlyAgo.replace('{0}', String(age));
}
function delayStart() {
  if (delayTimer || !delayOn) return;
  delayTimer = setInterval(() => {
    if (document.hidden) return;
    if (Date.now() - delayGenMs > DELAY_MAX_AGE_MS) delayClear();
    delayFetchOnce();
  }, DELAY_FETCH_MS);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && delayOn && Date.now() - delayLastFetch > DELAY_FETCH_MS) delayFetchOnce();
  });
  delayFetchOnce();
  /* 冷加载首拉易被 10s 超时掐断(页面并发拉资源):30s 后仍无数据补试一次 */
  setTimeout(() => { if (delayOn && !delayGenMs) delayFetchOnce(); }, 30000);
}
function delayOnDayRebuild() {  /* 数据加载/换日/切分片窗口重建:按当日 dayList 重建索引并重匹配 */
  delayTmapIdx = new Map();
  for (const t of dayList) {
    const k = String(t.t);
    let a = delayTmapIdx.get(k);
    if (!a) delayTmapIdx.set(k, a = []);
    a.push(t);
  }
  delayClear();
  if (delayOn) {
    /* 先用最近一次 feed 同步重匹配：分片模式每 30 分钟切窗口都会走到这里，
       若等网络回来再标，晚点标记会短暂全部消失；极端晚点班次也可能因
       当前窗口没有它而一直无 dly，被当成已到站。 */
    if (delayFeed && delayGenMs) { try { delayApplyData(delayFeed, delayGenMs); } catch (e) {} }
    if (!delayTimer) delayStart();  /* 定时器已在跑时不额外发请求；5 分钟轮询自会刷新 */
    try { ttRescueDelayed(delayFeed, delayGenMs); } catch (e) {}
  }
}
/* 极端晚点定向补片（仅分片模式）：delay feed 里存在一个班次，其 (tmap, 计划发车)
   在当前 tripList 里完全匹配不到，且计划发车所属窗口早于当前窗口 —— 说明晚点
   时长超过了烘焙尾巴（默认 60 分钟）。此时按计划发车定位到对应分片，只解析该
   (tmap, 发车分钟) 命中的极少数记录，确认「延误后此刻仍在途」后并入 tripList；
   下一次 buildDayIndex 会用 feed 重新打上 dly。最多补 TT_RESCUE_MAX_SHARDS 片，
   大面积晚点（如台风）时也不会把半日分片全部拉下来。 */
async function ttRescueDelayed(feed, genMs) {
  if (!delayOn || ttRescueBusy || ttRescueIndexing || !feed || !genMs) return;
  const st = ttState;
  if (!st || st.mode !== 'shards' || ttDayReq || ttLoading || !tripList || !tripList.length) return;
  if (Date.now() - genMs > DELAY_MAX_AGE_MS) return;
  if (feed.date !== jstDateParts(Date.now()).key || dayBit !== serviceBitOf(simNow())) return;
  const list = Array.isArray(feed.trains) ? feed.trains : [];
  if (!list.length || list.length > 3000) return;
  const genKey = String(feed.generated_at || genMs) + '|' + dayBit;
  if (ttRescueGen !== genKey) { ttRescueGen = genKey; ttRescueFetches = 0; ttRescueTried.clear(); }
  if (ttRescueFetches >= TT_RESCUE_MAX_SHARDS) return;
  /* 当前列表已有的匹配键（与 delayApplyData 相同：tmap + 计划发车分钟） */
  const have = new Set();
  for (let i = 0; i < tripList.length; i++) {
    const t = tripList[i];
    have.add(String(t.t) + '|' + Math.round(t.dep[0]));
  }
  const groups = new Map();
  for (let i = 0; i < list.length; i++) {
    const e = list[i];
    const n = Math.round(+e.delay_min);
    if (!(n >= 1 && n <= 1440)) continue;
    const key = (e && e.suki && e.suki[0] && e.suki[0].key != null) ? String(e.suki[0].key) : null;
    const depMin = delayHm(e && e.scheduled && e.scheduled.dep);
    if (key === null || depMin === null) continue;
    const fp = key + '|' + depMin;
    if (ttRescueTried.has(fp)) continue;
    if (have.has(fp) || have.has(key + '|' + (depMin - 1)) || have.has(key + '|' + (depMin + 1))) continue;
    const b = ttBucketOf(depMin);
    /* 计划发车就在当前/下一窗口却仍不在列表：不是「旧窗口尾巴」，没有可补的片 */
    if (b === st.bucket || b === (st.bucket + 1) % TT_BUCKETS) continue;
    let a = groups.get(b);
    if (!a) groups.set(b, a = []);
    a.push({ e, n, key, depMin, fp });
  }
  if (!groups.size) return;
  const base = tripList;
  let added = 0;
  ttRescueBusy = true;
  try {
    for (const [b, entries] of groups) {
      if (ttRescueFetches >= TT_RESCUE_MAX_SHARDS) break;
      let p = st.loaded.get(b);
      if (!p) {
        ttRescueFetches++;
        p = await ttLoadShard(st.key, st.day, b, '', true);
      }
      if (!p) continue;
      if (ttState !== st || ttDayReq || tripList !== base || dayBit !== serviceBitOf(simNow())) return;
      for (const x of entries) {
        if (ttRescueTried.has(x.fp)) continue;
        ttRescueTried.add(x.fp);  /* 同一 feed 内只尝试一次，失败等下一轮刷新 */
        const t = ttRescueFind(p.T || [], x);
        if (!t) continue;
        const kt = String(t.t) + '|' + Math.round(t.dep[0]);
        if (have.has(kt)) continue;
        t.dly = x.n; t._dlyOwn = x.n;
        const M2 = windowShift(t, curMin());
        if (M2 < t.w0 || M2 > t.w1) continue; /* 晚点后仍不在途（已到站/尚未开行）→ 不并入 */
        if (!tripRunsAtM(t, M2)) continue;
        base.push(t); have.add(kt); added++;
        if (added >= 400) break;
      }
      if (added >= 400) break;
    }
  } finally { ttRescueBusy = false; }
  if (added && ttState === st && !ttDayReq && tripList === base) {
    /* 补片只 push 了 tripList：数组引用没变，updateTrains 的
       dayListSrc !== tripList 失效检测不会触发，补回的列车就永远进不了
       dayList/dayGrade/dayGrid（画不出来，也不计入在途数）。这里原地重建；
       keepFade 保留淡入状态，避免全图闪一下。重建期间 delayOnDayRebuild
       会再调本函数，用 ttRescueIndexing 挡住重入。 */
    ttRescueIndexing = true;
    try { buildDayIndex(true); } finally { ttRescueIndexing = false; }
  }
  if (added && ttState === st && !ttDayReq && tripList === base && window.__dbgOn) {
    console.log('[tt] delay rescue +' + added + ' trip(s) from ' + ttRescueFetches + ' shard(s)');
  }
}
/* 在分片原始记录里按延误源键找唯一班次：先精确 (tmap, 发车分钟)，无解才 ±1；
   始发站/报告站复核与 delayApplyData 同口径，多解即放弃（宁漏不误）。 */
function ttRescueFind(T, x) {
  const origin = (x.e.scheduled && x.e.scheduled.origin) || '';
  const fromN = normName(x.e.from || '');
  const scan = (exact) => {
    const out = [];
    for (let i = 0; i < T.length; i++) {
      const rec = T[i];
      if (String(rec.t) !== x.key) continue;
      const w0 = +String(rec.w || '').split(',')[0];
      if (exact ? w0 !== x.depMin : Math.abs(w0 - x.depMin) > 1) continue;
      const t = parseTrip(rec);
      if (!t || t.bad || !(t.r & dayBit) || !tripRunsForDate(t, Date.now())) continue;
      if (origin) {
        const o = normName(t.jas[0]);
        if (!(o === normName(origin) || t.jas[0].includes(origin) || origin.includes(t.jas[0]))) continue;
      }
      if (fromN && !(t.jasN && t.jasN.indexOf(fromN) >= 0)) continue;
      out.push(t);
      if (out.length > 1) return out;
    }
    return out;
  };
  let c = scan(true);
  if (!c.length) c = scan(false);
  return c.length === 1 ? c[0] : null;
}
/* ---------------- 车内混雑度(jr-comfortable / github ooep/jr-comfortable) ----------------
   消费 comfort.json:trains[].suki[0].key + scheduled.dep。这两项已由 baker 用主站
   时刻表本身锚定(与 delays.json 同一套 match_direct + resolve_direct_by_time),
   所以浏览器这侧不需要再做站序/始发站消歧:只要 (key, 始发发车分钟) 在当日唯一命中
   一趟,就是那趟车;命中 0 或 >1 趟一律放弃(宁漏不误报)。
   时效:5 分钟重拉,与 delay 轮询错开半个周期(150s 相位差),避免同一时刻
   双请求 jr-delay.suki.ing 的高峰;数据龄 >45min 清空,日型/日期不符同样清空(同延误的双门)。 */
const COMFORT_URLS = [
  // own-domain mirror, refreshed every bake run (<5 min lag); jsDelivr@main
  // and GitHub Pages can trail behind by hours, so they stay as fallbacks
  'https://jr-delay.suki.ing/comfort.json',
  'https://cdn.jsdelivr.net/gh/ooep/jr-comfortable@main/data/comfort.json',
  'https://ooep.github.io/jr-comfortable/data/comfort.json',
  'https://raw.githubusercontent.com/ooep/jr-comfortable/main/data/comfort.json',
];
const COMFORT_FETCH_MS = 5 * 60 * 1000, COMFORT_MAX_AGE_MS = 45 * 60 * 1000;
let comfortLastFetch = 0, comfortTimer = null, comfortGenMs = 0, comfortBusy = false, comfortPending = false;
/* 逐车柱图 ⇄ 编组图 的展开态。存在模块变量里:换车、5 分钟一次的
   comfortApplyData 强制重建抽屉时都保持用户选的那一档 */
let comfortCarsOpen = false, comfortWrapTimer = 0, comfortSettleTimer = 0, comfortOpenTimer = 0;
const comfortSet = new Set();
function comfortClear() {
  if (!comfortSet.size) return;
  for (const t of comfortSet) t.cfo = null;
  comfortSet.clear();
}
function comfortApplyData(d, genMs) {
  if (!d || !(genMs > 0) || Date.now() - genMs > COMFORT_MAX_AGE_MS) { comfortClear(); return 0; }
  if (d.date !== jstDateParts(Date.now()).key || dayBit !== serviceBitOf(simNow())) { comfortClear(); return 0; }
  const list = Array.isArray(d.trains) ? d.trains : null;
  if (!list || !dayList || list.length > 8000) { comfortClear(); return 0; }
  const idx = new Map();
  for (const t of dayList) {
    const k = String(t.t);
    let a = idx.get(k);
    if (!a) idx.set(k, a = []);
    a.push(t);
  }
  const bit = dayBit, next = new Set();
  for (const e of list) {
    const key = (e && e.suki && e.suki[0] && e.suki[0].key != null) ? String(e.suki[0].key) : null;
    const depMin = delayHm(e && e.scheduled && e.scheduled.dep);
    if (key === null || depMin === null || !e.comfort) continue;
    const cands = (idx.get(key) || []).filter(t => (t.r & bit) && !t.bad && t.dep[0] === depMin && realtimeCandOk(t, simNow()));
    if (cands.length !== 1) continue;
    const t = cands[0];
    if (next.has(t)) continue;
    next.add(t);
    t.cfo = e.comfort;
  }
  for (const t of comfortSet) if (!next.has(t) && t.cfo) t.cfo = null;
  comfortSet.clear(); for (const t of next) comfortSet.add(t);
  /* 面板已经打开且正显示这趟车 → 强制下一帧重建,让新行立刻出现 */
  if (liveDetailTrip && next.has(liveDetailTrip) && detailEl.dataset.tid) detailEl.dataset.tid = '';
  return next.size;
}
async function comfortFetchOnce() {
  if (comfortBusy) { comfortPending = true; return; } comfortBusy = true;
  try {
    let best = null, bestGen = 0;
    for (let i = 0; i < COMFORT_URLS.length; i++) {
      try {
        const ctl = new AbortController(), to = setTimeout(() => ctl.abort(), 10000);
        const res = await fetch(COMFORT_URLS[i] + '?t=' + Date.now(), { cache: 'no-store', signal: ctl.signal });
        clearTimeout(to);
        if (!res.ok) continue;
        const d = await res.json();
        if (d && d.version === 1) {
          const g = delayParseGen(d.generated_at);
          if (g > bestGen) { best = d; bestGen = g; }
          if (g > 0 && Date.now() - g <= COMFORT_MAX_AGE_MS) break;  /* 新鲜即止,陈旧再试备用源 */
        }
      } catch (e) { /* 单源失败继续下一源 */ }
    }
    if (best) { comfortGenMs = bestGen; comfortApplyData(best, bestGen); }
    comfortLastFetch = Date.now();
  } finally { comfortBusy = false; if (comfortPending) { comfortPending = false; comfortFetchOnce(); } }
}
function comfortStart() {
  if (comfortTimer) return;
  /* 5 分钟轮询与 delay 错开半个周期(150s):两者在同一 boot/换日重建周期内启动,
     固定相位差保证 comfort 与 delay 永不同时请求 jr-delay.suki.ing 的
     delays.json + comfort.json(避免同一时刻双请求高峰)。
     setTimeout 链与 setInterval 等效,但首 tick 可自由相位偏移,其后保持 5min 节奏。 */
  const comfortTick = () => {
    if (document.hidden) return;
    if (Date.now() - comfortGenMs > COMFORT_MAX_AGE_MS) comfortClear();
    comfortFetchOnce();
    comfortTimer = setTimeout(comfortTick, COMFORT_FETCH_MS);
  };
  comfortTimer = setTimeout(comfortTick, COMFORT_FETCH_MS / 2);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && Date.now() - comfortLastFetch > COMFORT_FETCH_MS) comfortFetchOnce();
  });
  comfortFetchOnce();
  setTimeout(() => { if (!comfortGenMs) comfortFetchOnce(); }, 30000);
}
function comfortOnDayRebuild() {
  comfortClear();
  if (comfortTimer) { if (comfortGenMs) comfortFetchOnce(); } else comfortStart();
}
function comfortHtml(c) {
  let h = '';
  if (c.congestion && c.congestion.rate != null) {
    const cls = Math.max(1, Math.min(3, +c.congestion.class || 1));
    const lbl = cls >= 3 ? T().cfoHigh : (cls === 2 ? T().cfoMid : T().cfoLow);
    h += '<span class="cfo-chip c' + cls + '">' + lbl + ' ' + Math.round(+c.congestion.rate) + '%</span>';
  }
  /* 東京メトロ混雑页只发布 1-6 的混雑レベル(%,温度は無い)。level が
     実測(本日)か 5日平均かは basis=est で区別し、平均は別チップで明示する */
  else if (c.congestion && c.congestion.level != null) {
    const lv = Math.max(1, Math.min(6, +c.congestion.level));
    const cls = Math.max(1, Math.min(3, +c.congestion.class || (lv <= 2 ? 1 : (lv <= 4 ? 2 : 3))));
    const lbl = cls >= 3 ? T().cfoHigh : (cls === 2 ? T().cfoMid : T().cfoLow);
    h += '<span class="cfo-chip c' + cls + '">' + lbl + ' Lv.' + lv + '</span>';
    if (c.congestion.est) h += '<span class="cfo-chip avg">' + T().cfoAvg + '</span>';
  }
  if (c.green_car && c.green_car.rate != null) h += '<span class="cfo-chip g">' + T().cfoGreen + ' ' + Math.round(+c.green_car.rate) + '%</span>';
  else if (c.green_car_present) h += '<span class="cfo-chip g">' + T().cfoGreen + '</span>';
  /* 逐车厢读数(大阪メトロ / JR西日本):数组下标 0 = 1号車,升序。
     西日本按 carNo 排序,メトロ的 trainCarCongestionList 顺序由官方 SPA 的
     trainCarDetail.json(InteriorListA/B 都是 car_number_1..N)确认。
     柱高按相对最大值画(全车都空时也能看出高低);展开后每格填的是该车
     自己的拥挤率绝对值。温度取有效车厢的 min~max(0 是缺失哨兵,烘焙端已置 null) */
  if (c.congestion_cars && c.congestion_cars.length) {
    let bars = '', mxv = 1;
    for (let i = 0; i < c.congestion_cars.length; i++) if (c.congestion_cars[i] > mxv) mxv = c.congestion_cars[i];
    const tp = c.temperature_cars || [];
    for (let i = 0; i < c.congestion_cars.length; i++) {
      const v = c.congestion_cars[i];
      const k = (v == null) ? 0 : (v <= 50 ? 1 : (v <= 100 ? 2 : 3));
      const bh = (v == null) ? 2 : Math.max(3, Math.round(3 + 11 * v / mxv));
      const tip = (v == null) ? '' : ' title="' + T().cfoCarTip.replace('{0}', i + 1).replace('{1}', Math.round(v)) +
        (tp[i] ? ' · ' + Math.round(tp[i]) + '℃' : '') + '"';
      bars += '<i' + (k ? ' class="b' + k + '"' : '') + ' style="--h:' + bh + 'px;--pf:' +
        (v == null ? 0 : Math.min(1, v / 100).toFixed(3)) + ';--i:' + i + '"' + tip + '><u></u><b>' + (i + 1) + '</b></i>';
    }
    h += '<span class="cfo-cars' + (comfortCarsOpen ? ' open wrap' : '') + '" style="--n:' + c.congestion_cars.length + '" role="button" tabindex="0" aria-expanded="' +
      (comfortCarsOpen ? 'true' : 'false') + '" title="' + T().cfoCarsHint + '"><span class="tr">' + bars + '</span></span>';
  }
  if (c.temperature_cars && c.temperature_cars.length) {
    let mn = null, mx = null;
    for (let i = 0; i < c.temperature_cars.length; i++) {
      const v = c.temperature_cars[i];
      if (v == null) continue;
      if (mn === null || v < mn) mn = v;
      if (mx === null || v > mx) mx = v;
    }
    if (mn !== null) h += '<span class="cfo-chip t ic" title="' + T().cfoTemp + '">' + ICO.cfoTemp + Math.round(mn * 10) / 10 + (mx !== mn ? '~' + Math.round(mx * 10) / 10 : '') + '℃</span>';
  }
  /* 车両設備(JR西日本官方列车情报 API):轮椅/婴儿车/Wi-Fi/厕所/行李架。
     图标代替文字省一行宽度;每个图标各自带 title,整个 chip 的 aria-label
     保留完整文字,读屏和悬停都拿得到原文 */
  if (c.facilities && c.facilities.length) {
    const fm = {
      wheelchair: [T().cfoWheel, ICO.cfoWheel], stroller: [T().cfoStroller, ICO.cfoStroller],
      wifi: [T().cfoWifi, ICO.cfoWifi], restroom: [T().cfoToilet, ICO.cfoToilet], luggage: [T().cfoLuggage, ICO.cfoLuggage],
    };
    let icons = '', words = [];
    for (let i = 0; i < c.facilities.length; i++) {
      const f = fm[c.facilities[i]];
      if (!f) continue;
      words.push(f[0]);
      icons += '<span class="cf" title="' + f[0] + '">' + f[1] + '</span>';
    }
    if (words.length) h += '<span class="cfo-chip a ic" role="img" aria-label="' + T().cfoAccess + ' ' + words.join('·') + '">' + icons + '</span>';
  }
  return h;
}
/* JR 四国の無料 Wi-Fi は車両形式ごとの公式静的情報で、列車単位のリアルタイム値ではない
   (https://www.jr-shikoku.co.jp/02_information/wifi/index.html)。しおかぜ/いしづち=
   8000/8600系、南風/うずしお/しまんと/あしずり=2700/2600系、快速マリンライナーは
   グリーン席・指定席のみ。宇和海(2000系)と剣山(キハ185系)は対象外なので出さない */
const SHIKOKU_WIFI_BY_NAME = {
  'しおかぜ': 'n8000', 'いしづち': 'n8000',
  '南風': 'n2700', 'うずしお': 'n2700', 'しまんと': 'n2700', 'あしずり': 'n2700',
};
function shikokuWifiKind(t) {
  if (!t) return '';
  if (t.nm && SHIKOKU_WIFI_BY_NAME[t.nm]) return SHIKOKU_WIFI_BY_NAME[t.nm];
  /* マリンライナーは快速なので愛称表に載らない。本四備讃線の高松-岡山快速は
     すべてマリンライナー(快速サンライズ等の別系統なし) */
  if (t.i === '快' && t.lines && t.lines.indexOf('本四備讃線') >= 0) {
    const a = normName(t.jas[0]), b = normName(t.jas[t.jas.length - 1]);
    if ((a === '高松' && b === '岡山') || (a === '岡山' && b === '高松')) return 'ml';
  }
  return '';
}
function shikokuWifiHtml(t) {
  const k = shikokuWifiKind(t);
  if (!k) return '';
  const note = k === 'n8000' ? T().cfoWifiNote8000 : (k === 'n2700' ? T().cfoWifiNote2700 : T().cfoWifiNoteML);
  return '<span class="cfo-chip a ic" role="img" aria-label="' + T().cfoWifi + ' · ' + note + '"><span class="cf" title="' + note + '">' +
    ICO.cfoWifi + '</span></span>';
}
function comfortRowHtml(t) {
  const live = t && t.cfo ? comfortHtml(t.cfo) : '';
  const st = shikokuWifiHtml(t);
  if (!live && !st) return '';
  return '<div class="mrow crow' + (comfortCarsOpen && t.cfo && t.cfo.congestion_cars && t.cfo.congestion_cars.length ? ' carsopen' : '') +
    '"><span class="lb">' + T().cfoTitle + '</span><span class="mv">' + live + st + '</span></div>';
}
/* 逐车柱图 ⇄ 编组图。抽屉每次重建都会换掉这批节点,所以监听挂在 #detail 上
   做事件委托;切换时直接改 class 而不是重建,CSS 才有中间态可动画。 */
/* 归位/入位动画结束:清掉 FLIP 的内联高度与位移,恢复自然布局 */
function comfortCarsEndSettle() {
  const rows = detailEl.querySelectorAll('.crow.carsettling, .crow.carsopening');
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i], mv = row.querySelector('.mv');
    row.classList.remove('carsettling');
    row.classList.remove('carsopening');
    row.style.height = '';
    row.style.transition = '';
    row.style.overflow = '';
    if (!mv) continue;
    mv.style.overflow = '';
    const kids = mv.children;
    for (let j = 0; j < kids.length; j++) {
      kids[j].style.transition = '';
      kids[j].style.transform = '';
    }
    const trs = row.querySelectorAll('.cfo-cars .tr');
    for (let j = 0; j < trs.length; j++) {
      trs[j].style.transition = '';
      trs[j].style.width = '';
      trs[j].style.height = '';
      trs[j].style.padding = '';
    }
  }
}
/* 柱图缩回后,把柱图和温度/设施 chip 一起平移回同一行(FLIP):
   先量展开态位置 → 撤 wrap/open 让行内排版生效 → 反向位移 → 过渡回 0。
   行高同时从 h0 收到 h1,抽屉高度跟着连续变化,不再整卡跳一下 */
function comfortCarsSettle() {
  if (comfortCarsOpen) return;
  const cs = detailEl.querySelectorAll('.cfo-cars.wrap:not(.open)');
  if (!cs.length) return;
  const rows = [];
  for (let i = 0; i < cs.length; i++) {
    const row = cs[i].closest('.crow');
    if (row && rows.indexOf(row) < 0) rows.push(row);
  }
  const reduce = !!(window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches);
  if (reduce) {
    for (let i = 0; i < cs.length; i++) cs[i].classList.remove('wrap');
    for (let i = 0; i < rows.length; i++) rows[i].classList.remove('carsopen');
    return;
  }
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i], mv = row.querySelector('.mv');
    const kids = mv ? Array.from(mv.children) : [];
    /* 180ms 就接管布局时柱子还没缩完。宽度过渡的起点记的是 min(173px,100%),
       一撤 wrap,100% 的基准就从整行宽变成柱子自身,过渡值会塌到十几像素;
       先把尺寸类过渡直接收尾(残余不到 4px,看不出来),再换布局 */
    const szs = row.querySelectorAll('.cfo-cars .tr, .cfo-cars .tr i');
    for (let k = 0; k < szs.length; k++) {
      const ans = szs[k].getAnimations();
      for (let m = 0; m < ans.length; m++) {
        const p = ans[m].transitionProperty;
        if (p && p !== 'transform' && p !== 'opacity' && p !== 'background-color' && p !== 'box-shadow') ans[m].finish();
      }
    }
    /* .cfo-cars 独占行时容器是整行宽、柱子居中,位移锚点要取里面的 .tr,
       否则收起后柱子会先跳到容器左边再滑回行内 */
    const anchors = kids.map(k => k.classList.contains('cfo-cars') ? (k.querySelector('.tr') || k) : k);
    const before = [];
    for (let j = 0; j < anchors.length; j++) before.push(anchors[j].getBoundingClientRect());
    const h0 = row.getBoundingClientRect().height;
    row.style.overflow = 'visible';
    row.style.height = h0 + 'px';
    if (mv) mv.style.overflow = 'visible';
    /* 先关掉各自过渡再撤 wrap:margin-right 从 0 回 6px 若还在过渡,
       量到的落点会比最终位置偏 6px,柱子起手就会横跳一下 */
    for (let j = 0; j < kids.length; j++) kids[j].style.transition = 'none';
    row.classList.remove('carsopen');
    const rc = row.querySelectorAll('.cfo-cars.wrap');
    for (let j = 0; j < rc.length; j++) rc[j].classList.remove('wrap');
    void row.offsetHeight;
    /* 量出行内态的自然高度后立刻钉回 h0:反向位移必须以抽屉原位为基准,
       否则抽屉先因高度收缩下移,再叠加位移就会抖 */
    row.style.height = 'auto';
    const h1 = row.getBoundingClientRect().height;
    row.style.height = h0 + 'px';
    void row.offsetHeight;
    for (let j = 0; j < kids.length; j++) {
      const r = anchors[j].getBoundingClientRect();
      kids[j].style.transform = 'translate(' + (before[j].left - r.left).toFixed(1) + 'px,' + (before[j].top - r.top).toFixed(1) + 'px)';
    }
    void row.offsetHeight;
    row.classList.add('carsettling');
    row.style.transition = 'height var(--morph-in) var(--spring-in)';
    row.style.height = h1 + 'px';
    for (let j = 0; j < kids.length; j++) {
      kids[j].style.transition = 'transform var(--morph-in) var(--spring-in)' +
        (kids[j].classList.contains('cfo-cars') ? '' : ' calc(var(--morph-in) * .09)');
      kids[j].style.transform = '';
    }
  }
  clearTimeout(comfortSettleTimer);
  comfortSettleTimer = setTimeout(() => {
    comfortSettleTimer = 0;
    comfortCarsEndSettle();
  }, 380);
}
/* 展开是收起归位的逆向:先量行内位置,再切到展开布局做反向位移。
   柱子盒要冻住尺寸才量得到展开态的落点,量完放回柱状尺寸让它照常长大;
   chip 的落点也按展开态量,行高 h0→h1 与位移同一条弹簧一起过渡 */
function comfortCarsOpenMorph(list) {
  const rows = [];
  for (let i = 0; i < list.length; i++) {
    const row = list[i].closest('.crow');
    if (row && rows.indexOf(row) < 0) rows.push(row);
  }
  const apply = () => {
    for (let i = 0; i < list.length; i++) {
      const c = list[i];
      c.classList.add('wrap');
      c.classList.add('open');
      c.setAttribute('aria-expanded', 'true');
      const row = c.closest('.crow');
      if (row) row.classList.add('carsopen');
    }
  };
  const reduce = !!(window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches);
  if (reduce || !rows.length) { apply(); return; }
  const states = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i], mv = row.querySelector('.mv');
    const kids = mv ? Array.from(mv.children) : [];
    const anchors = kids.map(k => k.classList.contains('cfo-cars') ? (k.querySelector('.tr') || k) : k);
    const before = [];
    for (let j = 0; j < anchors.length; j++) before.push(anchors[j].getBoundingClientRect());
    let tr = null, tw = 0, th = 0;
    for (let j = 0; j < kids.length; j++) {
      if (kids[j].classList.contains('cfo-cars')) { tr = anchors[j]; tw = before[j].width; th = before[j].height; break; }
    }
    /* 加类会立刻起跑尺寸过渡,先冻住 .tr 才量得到 49px 高的展开态 */
    if (tr) tr.style.transition = 'none';
    const h0 = row.getBoundingClientRect().height;
    row.style.overflow = 'visible';
    row.style.height = h0 + 'px';
    if (mv) mv.style.overflow = 'visible';
    states.push({ row, kids, anchors, before, h0, tr, tw, th });
  }
  apply();
  for (let i = 0; i < states.length; i++) {
    const st = states[i];
    void st.row.offsetHeight;
    /* 先关过渡再量展开态:margin 还会从 0 长到 4px/1px,不冻住量到的行高
       会少 5px,收尾清内联高度时整卡会再跳一下 */
    for (let j = 0; j < st.kids.length; j++) st.kids[j].style.transition = 'none';
    void st.row.offsetHeight;
    st.row.style.height = 'auto';
    const h1 = st.row.getBoundingClientRect().height;
    st.row.style.height = st.h0 + 'px';
    /* 放回柱状尺寸再位移:柱子高度从 14 长到 49 时下面的 chip 会跟着下移,
       位移与行高用同一条弹簧,合成后正好是干净的直线插值 */
    if (st.tr) {
      st.tr.style.width = st.tw + 'px';
      st.tr.style.height = st.th + 'px';
      st.tr.style.padding = '0';
    }
    void st.row.offsetHeight;
    for (let j = 0; j < st.kids.length; j++) {
      const r = st.anchors[j].getBoundingClientRect();
      st.kids[j].style.transform = 'translate(' + (st.before[j].left - r.left).toFixed(1) + 'px,' + (st.before[j].top - r.top).toFixed(1) + 'px)';
    }
    void st.row.offsetHeight;
    st.row.classList.add('carsopening');
    st.row.style.transition = 'height var(--morph-out) var(--spring-out)';
    st.row.style.height = h1 + 'px';
    if (st.tr) {
      st.tr.style.transition = '';
      st.tr.style.width = '';
      st.tr.style.height = '';
      st.tr.style.padding = '';
    }
    for (let j = 0; j < st.kids.length; j++) {
      st.kids[j].style.transition = 'transform var(--morph-out) var(--spring-out)' +
        (st.kids[j].classList.contains('cfo-cars') ? '' : ' calc(var(--morph-out) * .09)');
      st.kids[j].style.transform = '';
    }
  }
  clearTimeout(comfortOpenTimer);
  comfortOpenTimer = setTimeout(() => {
    comfortOpenTimer = 0;
    comfortCarsEndSettle();
  }, 500);
}
function comfortCarsToggle(el) {
  comfortCarsOpen = !comfortCarsOpen;
  clearTimeout(comfortWrapTimer);
  comfortWrapTimer = 0;
  clearTimeout(comfortSettleTimer);
  comfortSettleTimer = 0;
  clearTimeout(comfortOpenTimer);
  comfortOpenTimer = 0;
  comfortCarsEndSettle();
  const list = detailEl.querySelectorAll('.cfo-cars');
  if (comfortCarsOpen) {
    comfortCarsOpenMorph(list);
  } else {
    for (let i = 0; i < list.length; i++) {
      const c = list[i];
      c.classList.add('wrap');
      c.classList.remove('open');
      c.setAttribute('aria-expanded', 'false');
      const row = c.closest('.crow');
      if (row) row.classList.add('carsopen');
    }
    /* 收起时先让编组在独占行里缩回柱状,再解除 wrap;
       否则 flex 行立刻重排,正在过渡的 .tr 会被挤窄。
       spring-in 前段很快,180ms 时柱子只剩 3~4px 的余量,不用等满 340ms 才归位 */
    comfortWrapTimer = setTimeout(() => {
      comfortWrapTimer = 0;
      comfortCarsSettle();
    }, 180);
  }
  if (el) el.blur();
}
detailEl.addEventListener('click', e => {
  const w = e.target && e.target.closest ? e.target.closest('.cfo-cars') : null;
  if (w) comfortCarsToggle(w);
});
detailEl.addEventListener('keydown', e => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const w = e.target && e.target.closest ? e.target.closest('.cfo-cars') : null;
  if (!w) return;
  e.preventDefault();
  comfortCarsToggle(w);
});
/* ---------- 徽章开关:站徽倾斜 → 站间运行分钟(2026-11-04,应用户要求第三版) ----------
   点停靠站模块里的车站徽标(.stop-badge/.dst-ic/.dot 本体,命中外扩 12px 便于点中 10px 圆点):
   徽标绕自身中心轴平面内旋转 50deg(不绕竖轴侧翻、不整块翻面),站名/右侧列(.vnm/.vmeta)淡出,
   两站之间的运行分钟数(gapn)淡入、居中排在两站之间的竖线轴线上;再点反向转回。
   仅 transform+opacity 动画(240ms cubic-bezier(.4,0,.2,1),取 3636c60 基线原参数),
   行高/列宽全部保留,无重排、无尺寸跳变。监听委托在常驻的 detailEl 上:
   closeSheet/closeDetail 清空行 DOM 时行内无任何残留监听。
   状态记忆键:localStorage 'mjr3d_vncmp'('1'=收起态),重开抽屉沿用。 */
let vnCompact = false;
try { vnCompact = localStorage.getItem('mjr3d_vncmp') === '1'; } catch (e) {}
function applyVnCompact() {
  detailEl.classList.toggle('vn-compact', vnCompact);
  detailEl.querySelectorAll('.vn .stop-badge, .vn .dst-ic, .vn .dot').forEach(b => {
    b.setAttribute('aria-pressed', vnCompact ? 'true' : 'false');
  });
  placeGapns();
}
/* 分钟数位置(第九版):正对本行徽标坑位——CSS top:50% 即徽标中心(与站名同一水平线),
   无需 JS 覆写;placeGapns 只负责在竖线上同位置留缺口:"线在缺口中间"——
   本行 .vln.up 止于数字上缘-2px、.vln.dn 起于数字下缘+2px,任何视口下数字 bbox
   与线段 bbox 相交面积=0;展开态清除内联恢复连续线。重建/切换/resize 后刷新。 */
function placeGapns() {
  const rows = detailEl.querySelectorAll('.dstop');
  for (let k = 0; k < rows.length; k++) {
    const g = rows[k].querySelector('.gapn');
    if (!g) continue;
    const b = rows[k].querySelector('.vn .stop-badge, .vn .dst-ic, .vn .dot');
    const vn = rows[k].querySelector('.vn');
    const up = rows[k].querySelector('.vln.up');
    const dn = rows[k].querySelector('.vln.dn');
    if (!b || !vn || (!up && !dn)) continue;
    const r = b.getBoundingClientRect(), v = vn.getBoundingClientRect();
    const hh = g.getBoundingClientRect().height / 2, clr = 2;
    const c = r.top + r.height / 2;
    if (vnCompact) {
      if (up) up.style.height = Math.max(0, (c - hh - clr) - v.top) + 'px';
      if (dn) { dn.style.top = (c + hh + clr - v.top) + 'px'; dn.style.bottom = '0'; dn.style.height = 'auto'; }
    } else {
      if (up) up.style.height = '';
      if (dn) { dn.style.top = ''; dn.style.bottom = ''; dn.style.height = ''; }
    }
  }
}
window.addEventListener('resize', placeGapns);
function toggleVnCompact() {
  vnCompact = !vnCompact;
  try { localStorage.setItem('mjr3d_vncmp', vnCompact ? '1' : '0'); } catch (e) {}
  applyVnCompact();
}
function vnBadgeAt(e) {
  const vn = e.target && e.target.closest ? e.target.closest('.vn') : null;
  if (!vn || !detailEl.contains(vn)) return null;
  const b = vn.querySelector('.stop-badge, .dst-ic, .dot');
  if (!b) return null;
  const r = b.getBoundingClientRect(), pad = 12;
  return (e.clientX >= r.left - pad && e.clientX <= r.right + pad && e.clientY >= r.top - pad && e.clientY <= r.bottom + pad) ? b : null;
}
detailEl.addEventListener('click', e => {
  if (vnBadgeAt(e)) toggleVnCompact();
});
detailEl.addEventListener('keydown', e => {
  if (e.key !== 'Enter' && e.key !== ' ' && e.key !== 'Spacebar') return;
  const b = e.target && e.target.closest ? e.target.closest('.vn .stop-badge, .vn .dst-ic, .vn .dot') : null;
  if (!b || !detailEl.contains(b)) return;
  e.preventDefault();
  toggleVnCompact();
});
function growVtxBuf(targetFloats) {
  if (targetFloats <= bufArr.length) return true;
  if (bufArr.length >= BUF_MAX) return false;
  let cap = bufArr.length;
  while (cap < targetFloats && cap < BUF_MAX) cap = Math.min(BUF_MAX, cap * 2);
  if (cap < targetFloats) return false;
  const nb = new Float32Array(cap);
  nb.set(bufArr);
  bufArr = nb;
  if (glRef && vbo) {
    glRef.bindBuffer(glRef.ARRAY_BUFFER, vbo);
    glRef.bufferData(glRef.ARRAY_BUFFER, bufArr.byteLength, glRef.DYNAMIC_DRAW);
  }
  return true;
}
function updateTrains(M, dtms) {
  if (dayList === null || dayListSrc !== tripList || dayListBit !== dayBit) buildDayIndex();
  let n = 0, vtx = 0; // vtx:总顶点数(俯视 6/列车,倾斜 36/列车 + 光晕 6/个)
  visibleTrips.length = 0;
  const z = map.getZoom();
  /* 高 zoom 精度:mercator 变体顶点改为相对地图中心的偏移(render 同步上传零平移列局部矩阵);
     globe 变体保持绝对坐标(球面 O(1) 精度足够)。
     ★ 2026-10 停用相对中心优化:该「相对顶点+局部矩阵+centerNdc」混合路径在部分设备
       (手机 WebGL/驱动)上高 zoom 整层消失 —— 统一回退绝对坐标+完整矩阵(与 globe 同路径,
       低 zoom 已被验证正常)。绝对坐标在 z≤16 float32 精度足够(±0.5px),更高 zoom 偶发
       亚像素漂移,远优于整层不可见 */
  let cxo = 0, cyo = 0;
  if (false && __frameMerc) {
    const pc0 = map.getCenter();
    cxo = __relCx = (pc0.lng + 180) / 360;
    cyo = __relCy = mercYOf(pc0.lat);
    __relLng = pc0.lng; __relLat = pc0.lat;
  }
  /* 视口裁剪:z≥5 时跳过班次包围盒(mercator)与视野不相交的列车 ——
     城市级缩放(首都圈/大阪)时视野外列车占 90%+,裁剪后 CPU 计算与 GPU 上传大幅下降 */
  let vp = null;
  if (z >= 5) {
    /* 视口缓冲随缩放递减:z=7 时 ±0.03(≈1000km),z=10 ±0.0038(≈130km),z=13 ±0.0005(≈16km);
       下限 0.0007(≈78km) 与班次包围盒固定缓冲同量级:高 zoom(z≥14)时缓冲若过小,
       列车实际几何相对停站包络的偏差会把整班次"裁"出视野(放大到具体位置线路上没车) */
    const vm = Math.max(0.0007, Math.min(0.03, 0.03 * Math.pow(2, 7 - z)));
    const b = map.getBounds();
    const w = b.getWest(), e = b.getEast(), s = b.getSouth(), n = b.getNorth();
    /* 注意 mercator Y 随纬度增大而减小:北边界 my 更小,南边界 my 更大 */
    const myN = (1 - Math.log(Math.tan(Math.PI/4 + n * Math.PI/360)) / Math.PI) / 2;
    const myS = (1 - Math.log(Math.tan(Math.PI/4 + s * Math.PI/360)) / Math.PI) / 2;
    const mx0 = (w + 180) / 360 - vm, mx1 = (e + 180) / 360 + vm;
    const my0 = Math.max(0, myN - vm * 1.35);
    const my1 = Math.min(1, myS + vm * 1.35);
    vp = { mx0, mx1, my0, my1 };
    /* 十四轮:写矩形(2D 视口外免写)= 当前视锥 + 64px 车身/光晕余量,远小于
       扫描缓冲 vm(高 zoom 下 ~14km)。写出只关心「本帧在不在屏内」,屏缘出现
       即可见、无淡入突变;扫描仍用大缓冲保证 bbox 命中,两层矩形各司其职 */
    const wPx = 64 / (512 * Math.pow(2, z));
    wRect = { lng0: w - wPx * 360, lng1: e + wPx * 360,
      lat0: Math.atan(Math.sinh(Math.PI * (1 - 2 * Math.min(1, myS + wPx)))) * 180 / Math.PI,
      lat1: Math.atan(Math.sinh(Math.PI * (1 - 2 * Math.max(0, myN - wPx)))) * 180 / Math.PI };
    /* 3D keep 矩形:视锥 + max(64px, 1/4 屏宽, 200m)。3D 实例按推送点(车头)裁切,
       余量须覆盖整列长度量级,否则车头刚出屏(车体大半仍在视内)即停推、1.5s 后
       原地淡出(用户所见"自己消失")。仅用于 3D 续命,不影响 2D 免写性能。 */
    const mppHere = 40075016.686 * Math.cos(((n + s) / 2) * Math.PI / 180) / (512 * Math.pow(2, z));
    const cssW = (map.getCanvas() || {}).clientWidth || 1024;
    const kPx = Math.max(64, cssW / 4, 200 / mppHere) / (512 * Math.pow(2, z));
    kpRect = { lng0: w - kPx * 360, lng1: e + kPx * 360,
      lat0: Math.atan(Math.sinh(Math.PI * (1 - 2 * Math.min(1, myS + kPx)))) * 180 / Math.PI,
      lat1: Math.atan(Math.sinh(Math.PI * (1 - 2 * Math.max(0, myN - kPx)))) * 180 / Math.PI };
  } else {
    wRect = null; /* 全国视图(z<5):所有在途班次都可能入屏,不裁切 */
    kpRect = null;
  }
  let L, W;
  // 尺寸曲线(以 CSS 像素计,配合 dpr 补偿):国家/区域视图(低 zoom)小巧不遮挡,
  // 城市级(高 zoom)逐级放大;倾斜模式盒子高度另算
  if (z < 3.5) { L = 1.8 + (z - 1) * 0.4; W = Math.max(1.2, L * 0.5); }
  else if (z < 8) { const f = (z - 3.5) / 4.5; L = 3.6 + f * 5; W = 1.8 + f * 1.8; }
  else if (z < 12) { const f = (z - 8) / 4; L = 11.6 + f * 9; W = 4.8 + f * 3; }
  else { const f = Math.min(1, (z - 12) / 3); L = 20.6 + f * 22; W = 7.8 + f * 7; }
  L *= trainSizeMul; W *= trainSizeMul;
  const iconMode = trainMode !== '3d' && !!ATLAS && !!ATLAS_IMG; /* 'icon'/'cute' 贴图模式;目标图集未就绪时 ATLAS 降级默认图集,保证始终有图可贴 */
  if (iconMode) W = L * (ATLAS.img[0] / ATLAS.img[1]); // 图标模式:贴图纵横比 40:48(行驶方向=L 对应图高向),不做立体盒
  lastQuad[0] = L; lastQuad[1] = W; /* 供 shader 把带尺寸的 a_corner 除回归一化 UV */
  const glowOn = $('swTrail').classList.contains('on') && !glowAutoOff;
  // 倾斜(3D)模式:画立体盒(底+顶+4侧),俯视只画平面矩形;图标模式始终平面贴图
  /* 程序化 2D→3D 俯仰动画期间(viewAnimUntil)保持平面矩形:倾斜盒顶点量为 7 倍(6→42/列车),
     与 easeTo 的每帧强制重建叠加是移动端切换掉帧主因;相机落定后再一次性切立体盒(见 setView3d) */
  const pitchOn = map.getPitch() > 0.5 && !iconMode && Date.now() >= viewAnimUntil;
  const Hpx = Math.max(3, Math.min(30, W * 0.9)); // 盒高(屏幕 px,≈宽的 0.9 → 长条立方)
  // 方向向量在屏幕上的长度保持 ~8px:固定 1.2e-4 在低 zoom(全国视图)被投影浮点误差吞掉 → 方盒朝向乱;
  // 高 zoom 若用大偏移则跨经度产生曲率误差 → 按 mercator 像素换算自适应(clamp 1.5e-6~2.5e-3)
  const eps = Math.max(1.5e-6, Math.min(2.5e-3, 8 / (512 * Math.pow(2, z))));
  const drawGlow = glowOn && z < 9 && !iconMode;
  glowN = 0;                 /* 光晕暂存计数归零(缓冲与 Set 均为模块级复用,不每帧分配) */
  drawnCouple.clear();

  /* ── 阶段 1:廉价筛选(带缓存,七轮/十二轮)──
     eligible 集合只取决于 [整数分钟, 等级门, 视口矩形(z≥5), 纯线模式, 数据档]。
     全国视图缩放时每帧重建只改顶点尺寸,扫描结果不变 —— 实测全量扫描 8.2ms/帧
     (86,085 班次),缓存后缩放/空闲帧免扫;5s TTL 兜底班次起终点分钟边界的及时性。
     十二轮:扫描加 33ms 速率上限(30Hz)—— 城市拖动/缩放时视口逐帧变化,缓存原本
     每帧失效全量重扫(网格 3.4ms);eligible 33ms 的陈旧被 14km 视口缓冲与 260ms
     淡入完全掩盖,交互期扫描成本减半,零可见差异。
     ★ 只遍历「本帧开放的等级桶」,未开放的等级连包围盒比较都不做。 */
  if (perfLod) updateTierGate(z);
  const gatesKey = (tierOn[0] ? 1 : 0) | (tierOn[1] ? 2 : 0) | (tierOn[2] ? 4 : 0) | (tierOn[3] ? 8 : 0);
  const minuteKey = Math.floor(M);
  const nowMs = performance.now();
  /* 十九轮.b:容忍式视口键 —— 放大(视口缩小)时冻结集合是后续帧的超集,不必重扫:
     当前视口仍被扫描时矩形包含且面积未缩至 1/16(≈2 级)→ 视为未变化。
     放大出界/平移出界/面积增长(缩小视口)→ 重扫(有界:每次重扫后重新冻结)。
     实测:正午放大 z5→8 的逐帧扫描 6-10ms → 手势期间免除,写矩形兜底屏外剔除 */
  let vpChanged = !!vp !== scanHasVp;
  if (!vpChanged && vp && scanHasVp) {
    if (!(vp.mx0 >= scanVp0 && vp.mx1 <= scanVp1 && vp.my0 >= scanVp2 && vp.my1 <= scanVp3)) vpChanged = true;
    else {
      const areaNow = (vp.mx1 - vp.mx0) * (vp.my1 - vp.my0);
      const areaScan = Math.max(1e-12, (scanVp1 - scanVp0) * (scanVp3 - scanVp2));
      if (areaNow < areaScan * 0.0625) vpChanged = true; /* 深度放大(面积 1/16)刷新一次 */
    }
  }
  /* 数据换档(切分片/补片重建日索引)必须立即重扫，不能等 5s TTL；
     dayListSrc 在 buildDayIndex 里已同步成新 tripList，故用独立的 scanList/scanDay。 */
  const dataNew = scanList !== tripList || scanDay !== dayList;
  const inputChanged = minuteKey !== scanMinute || gatesKey !== scanGates ||
    (pureLine || null) !== scanPure || dataNew || dayListBit !== dayBit || vpChanged;
  let needScan = dataNew || scanStamp === 0 || nowMs - scanT0 > 5000 ||
    (inputChanged && nowMs - scanT0 >= 33);   /* 扫描 30Hz 上限 */
  const stamp = needScan ? ++fadeStamp : scanStamp;
  const gate = perfLod ? tierOn : TIER_ALL;
  const scanBaseMs = simNow();   /* 运転日过滤的日期基准(扫描缓存 ≤5s，跨零点误差可忽略) */
  if (needScan) {
  eligible.length = 0;
  /* 先估算「网格访问量 vs 线性扫描量」:网格访问量 ≈ 视口覆盖格数 × 每格平均班次数。
     只有明显更省(估算 < 线性量 × GRID_USE_RATIO)才走网格 —— 低/中倍率视口覆盖全国,
     要访问的格子数会爆炸,此时线性扫描更快,自动回退。 */
  let gridPath = false;
  if (vp) {
    let lin = 0, occ = 0;
    for (let g = 0; g < 4; g++) if (gate[g]) { lin += dayGrade[g].length; occ += dayGridOcc[g]; }
    const gc0 = Math.max(0, Math.floor(vp.mx0 * GRID_N)), gc1 = Math.min(GRID_N - 1, Math.floor(vp.mx1 * GRID_N));
    const gr0 = Math.max(0, Math.floor(vp.my0 * GRID_N)), gr1 = Math.min(GRID_N - 1, Math.floor(vp.my1 * GRID_N));
    const ncells = (gc1 - gc0 + 1) * (gr1 - gr0 + 1);
    gridPath = ncells > 0 && ncells * (occ > 0 ? lin / occ : 1) < lin * GRID_USE_RATIO;
  }
  gridUsed = gridPath;
  if (gridPath) {
    /* 网格路径:只取视口覆盖的格子;同一班次跨多格用 _seen 帧戳去重(不重复入 eligible) */
    const gc0 = Math.max(0, Math.floor(vp.mx0 * GRID_N)), gc1 = Math.min(GRID_N - 1, Math.floor(vp.mx1 * GRID_N));
    const gr0 = Math.max(0, Math.floor(vp.my0 * GRID_N)), gr1 = Math.min(GRID_N - 1, Math.floor(vp.my1 * GRID_N));
    for (let g = 0; g < 4 && eligible.length < MAXT; g++) {
      if (!gate[g]) continue;
      const gm = dayGrid[g];
      for (let cx = gc0; cx <= gc1 && eligible.length < MAXT; cx++) {
        const base = cx * GRID_N;
        for (let cy = gr0; cy <= gr1; cy++) {
          const cell = gm.get(base + cy);
          if (cell === undefined) continue;
          for (let i = 0; i < cell.length; i++) {
            const t = cell[i];
            if (t._seen === stamp) continue;   /* 同一班次跨多格 → 只处理一次 */
            t._seen = stamp;
            if (t.bad) continue;
            if (t.mx1 < vp.mx0 || t.mx0 > vp.mx1 || t.my1 < vp.my0 || t.my0 > vp.my1) continue;
            const M2 = windowShift(t, M);
            if (M2 < t.w0 || M2 > t.w1) continue;
            if (!tripRunsAtM(t, M2, scanBaseMs)) continue;
            if (pureLine && !t.lines.some(l => matchLineCached(l, pureLine) >= 1)) continue;
            t._M2 = M2; t._ok = stamp;
            eligible.push(t);
            if (eligible.length >= MAXT) break;
          }
        }
      }
    }
  } else {
  /* 线性路径(原逻辑):低/中倍率视口覆盖全国,或 z<5 不做视口裁剪时走这里 */
  for (let g = 0; g < 4; g++) {
    if (!gate[g]) continue;
    const arr = dayGrade[g];
    for (let i = 0; i < arr.length; i++) {
      const t = arr[i];
      if (t.bad) continue;
      /* 视口裁剪:班次包围盒(含缓冲)与视野不相交 → 跳过(位置计算 + 顶点构建全省) */
      if (vp && (t.mx1 < vp.mx0 || t.mx0 > vp.mx1 || t.my1 < vp.my0 || t.my0 > vp.my1)) continue;
      const M2 = windowShift(t, M);
      if (M2 < t.w0 || M2 > t.w1) continue;
      if (!tripRunsAtM(t, M2, scanBaseMs)) continue;
      if (pureLine && !t.lines.some(l => matchLineCached(l, pureLine) >= 1)) continue;
      t._M2 = M2; t._ok = stamp;
      eligible.push(t);
      if (eligible.length >= MAXT) break;   /* 顶点缓冲上限:先到先得(低等级在后,自然被截) */
    }
    if (eligible.length >= MAXT) break;
  }
  }
  scanStamp = stamp; scanMinute = minuteKey; scanGates = gatesKey; scanPure = pureLine || null;
  scanList = tripList; scanDay = dayList;
  scanHasVp = !!vp;
  if (vp) { scanVp0 = vp.mx0; scanVp1 = vp.mx1; scanVp2 = vp.my0; scanVp3 = vp.my1; }
  scanT0 = nowMs;
  }
  /* 跟随 / 详情中的列车强制通过等级门(每帧执行,≤2 辆):否则缩到低倍率时相机仍跟着
     一辆「被 LOD 隐藏」的车,画面里空无一物、详情面板位置却还在动;缓存帧也要补挂。 */
  if (followTrip || liveDetailTrip) {
    for (const ft of [followTrip, liveDetailTrip]) {
      if (!ft || ft.bad || ft._ok === stamp) continue;
      if (vp && (ft.mx1 < vp.mx0 || ft.mx0 > vp.mx1 || ft.my1 < vp.my0 || ft.my0 > vp.my1)) continue;
      const M2 = windowShift(ft, M);
      if (M2 < ft.w0 || M2 > ft.w1) continue;
      if (!tripRunsAtM(ft, M2)) continue;
      ft._M2 = M2; ft._ok = stamp; ft._seen = stamp; eligible.push(ft);
    }
  }

  /* ── 阶段 2:与上一帧的显示集合求并,推进 alpha ──
     新进入的班次从 0 起步(下一帧开始淡入),离开的班次衰减到 0 后才真正移出 fadeList,
     因此缩放/平移时列车是渐显渐隐,不会突然出现或消失。 */
  const step = (dtms > 0 ? dtms : 16.7) / FADE_MS;
  let w = 0, fadingNow = false;
  for (let i = 0; i < fadeList.length; i++) {
    const t = fadeList[i];
    /* 目标 alpha = 本帧应显示(_ok) 且 未被类型过滤(_k 为上次解算得到的线路类型)。
       把 selKind 也纳入目标值,是为了让「切换铁路/路面电车/单轨等类型」同样渐隐渐显,
       而不是整批瞬间消失 —— 阶段 3 仍照常绘制(alpha 递减),从而看得到淡出过程。 */
    const tgt = (t._ok === stamp && (t._k === null || selKind[t._k])) ? 1 : 0;
    t._fm = stamp;
    if (t._f < tgt) t._f = Math.min(tgt, t._f + step);
    else if (t._f > tgt) t._f = Math.max(tgt, t._f - step);
    /* 渐变未到目标(含刚起步的 0):标记本轮有淡入淡出,tick 升帧保平滑 */
    if (t._f < 0.985) fadingNow = true;
    if (tgt === 0 && t._f <= 0.005) continue;   /* 淡出完毕 → 移出集合 */
    fadeList[w++] = t;
  }
  fadeList.length = w;
  for (let i = 0; i < eligible.length; i++) {
    const t = eligible[i];
    if (t._fm === stamp) continue;
    t._fm = stamp;
    /* 类型被过滤的班次不加入淡入集合(避免每帧反复进出);重新打开时会从 0 淡入 */
    if (t._k !== null && !selKind[t._k]) continue;
    t._f = 0;                                   /* 新进入:从全透明起淡入 */
    fadeList.push(t);
    fadingNow = true;
  }
  anyFading = fadingNow;

  /* 顶点缓冲按实际写出的顶点扩容(见写循环内的容量检查):fadeList 只代表「本时段在运」,
     其长度在城市视图可含数千班车,而视口内真正写出顶点的只有几十班 —— 按它估容量会
     多分配 10 倍以上。改为写出前按需扩容,容量只跟屏幕上真实车数走。
     扩容时同步重分配 GPU 存储(VAO 属性指针绑定的是 buffer 对象,偏移不变)。 */

  /* 写矩形(wRect,十四轮)→ 经纬度(阶段 3「视口外免写」判定用):
     当前视锥 + 64px 余量,远小于扫描缓冲 vm —— 写出只关心本帧在不在屏内 */
  let vpLng0 = 0, vpLng1 = 0, vpLat0 = 0, vpLat1 = 0;
  if (wRect) {
    vpLng0 = wRect.lng0; vpLng1 = wRect.lng1;
    vpLat0 = wRect.lat0; vpLat1 = wRect.lat1;
  }
  /* 3D keep 矩形(kpRect)→ 经纬度:3D 激活时裁切门用宽余量(整列长度量级),
     避免车头刚出屏即停推导致实例 1.5s 后原地淡出;3D 关闭时退回紧写矩形保性能 */
  let kpLng0 = 0, kpLng1 = 0, kpLat0 = 0, kpLat1 = 0;
  if (kpRect) {
    kpLng0 = kpRect.lng0; kpLng1 = kpRect.lng1;
    kpLat0 = kpRect.lat0; kpLat1 = kpRect.lat1;
  }

  /* ── 阶段 3:位置解算 + 顶点构建(只对 alpha>0 的班次,即真正画到屏幕上的那一批) ── */
  /* EXP train3d(exp/train3d-20261105):z≥14.2 且模块就绪时收集 3D 候选;
     命中模型的班次按 3D 连续可见度 V 互补降 2D alpha(图标×(1−V)),V=1 时 2D 完全让位(见写循环内让位 v2) */
  /* 门限相对 baseMaxZoom(3D 动态放宽上限前的基准):放宽后 getMaxZoom() 上移,
     若仍用它做门限会把在屏列车挡在推送门外(3D 淡入却无推送→inst 淡出) */
  const T3DH = (t3dMasterOn && z >= ((window.__T3D && window.__T3D.baseMaxZoom) || map.getMaxZoom()) - 1.8 && window.__T3D && window.__T3D.f > 0.01) ? window.__T3D : null;
  if (T3DH) T3DH.begin();
  /* EXP 模型加载失败不再静默:有映射候选但 M3D 失败表非空 → 每会话一次 toast 说明已回退 2D */
  if (T3DH && !t3dFailToastDone && (frameC % 240 === 0) && window.M3D && window.M3D.__dbg) {
    try { if ((window.M3D.__dbg().failed || []).length) { t3dFailToastDone = true; toast(T().t3dModelFail, 4000); } } catch (e) {}
  }
  let stopped = -1;
  drawnPosSeen.clear();
  /* EXP 去重优选预判:用上一帧缓存位置/航向/槽位预投 dkey,有 3D 映射者胜出 ——
     实测京浜東北 11180 与未映射重复对象 11016 同格同线同向,旧序未映射者先占位,
     映射班次被整条跳过(永远 2D)。首帧无缓存退回旧行为,次帧起生效。 */
  drawnPosBest.clear();
  if (T3DH) {
    for (let i = 0; i < fadeList.length; i++) {
      const q = fadeList[i];
      if (q._f < 0.02 || q._lpx === undefined || q._brg2 === undefined) continue;
      if ((q._slot | 0) !== 0) continue;
      if (wRect && (q._lpx < vpLng0 - 0.06 || q._lpx > vpLng1 + 0.06 || q._lpy < vpLat0 - 0.06 || q._lpy > vpLat1 + 0.06)) continue;
      const mapped = !!(q._t3du && (!T3DH.modelOk || T3DH.modelOk(q._t3du)));
      const dkey = (q._line || '') + '|' + q._lpx.toFixed(4) + ',' + q._lpy.toFixed(4) + '|' + Math.round(q._brg2 * 10);
      const cur = drawnPosBest.get(dkey);
      if (!cur || (mapped && !cur.m)) drawnPosBest.set(dkey, { t: q, m: mapped });
    }
  }
  for (let i = 0; i < fadeList.length; i++) {
    const t = fadeList[i];
    let al = t._f;
    if (al < 0.02) continue;                    /* 尚未起步 / 已淡完:不占顶点、不上传 */
    if (n >= MAXT - 1) { stopped = i; break; }
    if (!growVtxBuf(vtx * STRIDE + (t.dly > 0 ? 42 : 36) * STRIDE)) { stopped = i; break; }
    /* 二十轮:屏外远车跳过解算 —— 上次解算位置在写矩形外 ~6.7km 且非本帧强制刷新
       (每班次每 8 个重建帧强制解算一次,防位置永久陈旧)时,本帧不解算不写出。
       M 跳变 >1.5 分钟(拖动时间轴/暂停恢复/倍速)自动全量解算;屏内/近界列车
       每帧照常解算(走十九轮快径),可见运动零影响。 */
    const forceSolve = (frameC + t.t) % 8 === 0 || t === followTrip || t === liveDetailTrip ||
      (t._lpxM !== undefined && Math.abs(M - t._lpxM) >= 1.5);
    if (!forceSolve && wRect && t._lpx !== undefined &&
        (t._lpx < vpLng0 - 0.06 || t._lpx > vpLng1 + 0.06 || t._lpy < vpLat0 - 0.06 || t._lpy > vpLat1 + 0.06)) continue;
    /* M2 每帧重算(阶段 1 缓存后 t._M2 可能是 ≤5s 前的扫描值,不能用于位置插值) */
    const M2 = windowShift(t, M);
    const p = trainPosition(t, M2);
    /* 定位失败(罕见的数据/插值异常):本帧不画,并把 alpha 归零 —— 若只置 _ok=0,
       阶段 1 下一帧会重新标记 _ok,阶段 2 的 alpha 反而继续涨到 1,等定位恢复就"啪"地冒出。
       归零后定位恢复时会从 0 淡入。 */
    if (!p) { t._ok = 0; t._f = 0; continue; }
    t._lpx = p[0]; t._lpy = p[1]; t._lpxM = M2; /* 位置缓存(屏外远车跳过判定用) */
    t._brg2 = p[2]; t._slot = p[8] | 0; /* EXP 去重优选预判缓存(下一帧 dkey 预投用) */
    /* 视口外免写(十轮/十四轮):bbox 级 eligible 含大量「线路穿过视口但车在远处」的班次。
       解算位置在裁切矩形外 → 本帧不写顶点:GL 本来就会裁掉,视觉零差异;
       顶点流/GPU 处理量与颜色/图标解算同省。班次仍在 fadeList(alpha 保持),
       驶入视锥即恢复写出(屏缘出现,无淡入突变)。z<5 全国无裁切。
       ★ 3D 激活时裁切门改用宽 keep 矩形(视锥+max(200m,1/4屏)):3D 实例按车头推送点
       续命,余量不足会让车头刚出屏(车体大半仍在视内)即停推、1.5s 后原地淡出。
       3D 关闭(T3DH null)时退回紧写矩形,保住 mid-zoom 的免写性能。 */
    if (T3DH
      ? (kpRect && (p[0] < kpLng0 || p[0] > kpLng1 || p[1] < kpLat0 || p[1] > kpLat1))
      : (wRect && (p[0] < vpLng0 || p[0] > vpLng1 || p[1] < vpLat0 || p[1] > vpLat1))) continue;
    /* 记录本帧线路类型,供下一帧阶段 2 判断是否被类型过滤(被过滤时目标 alpha=0,渐隐) */
    t._k = p[4];
    let color = t.color;
    if (p[3]) { const lc = lineColor.get(p[3]); if (lc) color = lc; }
    const [r, g, b] = t._rgb && t._line === p[3] ? t._rgb : (t._rgb = hexToRgb(color), t._rgb);
    t._line = p[3];
    // 图标模式:爱称命中 → tokkyu 图;否则当前/途经线路名 → line 图;都未命中回退颜色方盒
    let uvIdx = -1;
    if (iconMode) {
      if (t.nm) { const tv = ATLAS.tokkyu[t.nm]; if (tv !== undefined) uvIdx = tv; }
      if (uvIdx < 0) uvIdx = lineIconFor(t);
      if (uvIdx < 0) { const pv = ATLAS.line[p[3]]; if (pv !== undefined) uvIdx = pv; }
      // 未知线路/爱称(如时刻表更新新增)→ 用通用兜底图,不回退方盒
      if (uvIdx < 0) uvIdx = ATLAS.fallback !== undefined ? ATLAS.fallback : -1;
    }
    let lng = p[0], lat = p[1];
    /* 併结运行:伙伴已绘制且当前在併结窗口内 → 沿车尾方向错开一个车长,两图标一前一后紧贴(符合连挂实际) */
    if (t.cpl) {
      for (let ci = 0; ci < t.cpl.length; ci++) {
        const c = t.cpl[ci];
        if (M2 >= c.t0 && M2 <= c.t1 && drawnCouple.has(c.p)) {
          /* 偏移一个车长,但保证 ≥16px 屏幕距离:低/中缩放也能分辨和点选(拾取半径14),高缩放保持紧贴 */
          const offD = eps * (Math.max(L, 16) / 8);
          lng -= Math.sin(p[2]) * offD;
          lat -= Math.cos(p[2]) * offD;
          break;
        }
      }
    }
    /* A 类数据层重复班次去重:同线、同点(~10m 格)、同向被画两次(重复时刻表/重复对象)→ 只留一个,
       绝不两个都画在同一处;已加槽位偏移(邻轨)的车不参与;正常追踪间隔不受影响 */
    if ((p[8] | 0) === 0) {
      const dkey = (p[3] || '') + '|' + p[0].toFixed(4) + ',' + p[1].toFixed(4) + '|' + Math.round(p[2] * 10);
      const best = drawnPosBest.get(dkey);
      if (best && best.t !== t) continue; /* 预投胜出者不是本班次 → 让位(映射优先) */
      if (!best && drawnPosSeen.has(dkey)) continue; /* 无预判(首帧/缓存格漂移)退回旧去重 */
      drawnPosSeen.add(dkey);
    }
    if (T3DH) {
      /* 模型映射按班次缓存(modelMap 加载后不变);M3D.ready 前不缓存,加载完成后自然命中 */
      if (t._t3du === undefined && M3D.ready) t._t3du = M3D.pathOf(t) || '';
      /* v3:无单节资产/轴向不可校正的模型回退 2D(modelOk 由 train3d 维护) */
      if (t._t3du && (!T3DH.modelOk || T3DH.modelOk(t._t3du))) {
        t._t3dpF = frameC; /* EXP 诊断:本帧已推送 3D 的帧戳(__appVisTrips 归因 2D/3D 用) */
        T3DH.push(t, lng, lat, p[2], t._t3du, M2, p[5], color);
        /* EXP 让位 v2(图标压车体修):让位门禁改 trainVisAmt 连续可见度 V(rootF∥rootS,
           含 stand LOD/双根交叉淡化;旧门禁仅判 rootF 且 a>0.5:stand LOD(中低倍短编组)
           与实例淡入/淡出瞬态(各高倍到达/离场)判 false → 2D 图标含延误环全 alpha 压在
           半透明车体上,即「一列车+一个图标」。图标 alpha ×= (1−V):与 3D 实际可见度
           严格互补 —— V=1(完全接管)图标隐藏并跳过 2D 顶点;V 下降(实例淡出/出屏/降级/
           模型未就绪/未映射)图标同步回补,连续变化无闪断、任何时刻无「车没了」空窗。
           防抖由连续性天然保证:V 源自 240ms 缓动的 a/f 与阈值滞回(Z_HYST/LOD 滞回),
           缩放来回推拉只产生平滑交叉淡化,不产生二值闪;接管全程图标+3D≡1,无叠影窗口 */
        const V = T3DH.trainVisAmt ? T3DH.trainVisAmt(t.t) : 0;
        if (V >= 0.985) {
          /* 3D 完全接管:仍进拾取集(点击详情/跟随不失效),只跳过 2D 顶点 */
          visibleTrips.push(t); visibleXY[n * 2] = lng; visibleXY[n * 2 + 1] = lat;
          drawnCouple.add(t); n++;
          continue;
        }
        al *= (1 - V);
      }
    }
    const mx = (lng + 180) / 360 - cxo;
    const my = ((1 - Math.log(Math.tan(Math.PI/4 + lat * Math.PI/360)) / Math.PI) / 2) - cyo;
    let dxm = Math.sin(p[2]) * eps, dym = -Math.cos(p[2]) * eps; // mercator y 向南为正,北上取负
    if (p[5] === 0 && p[2] === 0) { dxm = eps; dym = 0; }
    /* 延误描边环:晚点列车沿图标/车体边缘的橙色一圈(先画,车体覆盖其内侧) */
    if (t.dly > 0) {
      let ho = vtx * STRIDE;
      for (let q = 0; q < 6; q++) {
        bufArr[ho++] = mx; bufArr[ho++] = my;
        bufArr[ho++] = dxm; bufArr[ho++] = dym;
        bufArr[ho++] = QUADX[q] * (L + 5); bufArr[ho++] = QUADY[q] * (W + 5);
        bufArr[ho++] = 1.0; bufArr[ho++] = 0.573; bufArr[ho++] = 0.235; bufArr[ho++] = al; // 橙 #ff923c
        bufArr[ho++] = 3; bufArr[ho++] = 0; // glow=3 延误描边环 + h=0
        bufArr[ho++] = uvIdx; // 图标模式带图集索引(沿贴图轮廓描边);方盒为 -1
      }
      vtx += 6;
    }
    // 底面(俯视/倾斜都画,平面矩形)
    let o = vtx * STRIDE;
    for (let q = 0; q < 6; q++) {
      bufArr[o++] = mx; bufArr[o++] = my;
      bufArr[o++] = dxm; bufArr[o++] = dym;
      bufArr[o++] = QUADX[q] * L; bufArr[o++] = QUADY[q] * W;
      bufArr[o++] = r; bufArr[o++] = g; bufArr[o++] = b; bufArr[o++] = al; // a = 淡入淡出 alpha
      bufArr[o++] = 0; bufArr[o++] = 0; // glow + h
      bufArr[o++] = uvIdx; // 图标模式贴图索引;-1 = 颜色方盒
    }
    vtx += 6;
    if (pitchOn) {
      // 顶面:同底面矩形,屏幕向上偏移 Hpx(亮)
      o = vtx * STRIDE;
      for (let q = 0; q < 6; q++) {
        bufArr[o++] = mx; bufArr[o++] = my;
        bufArr[o++] = dxm; bufArr[o++] = dym;
        bufArr[o++] = QUADX[q] * L; bufArr[o++] = QUADY[q] * W;
        bufArr[o++] = r; bufArr[o++] = g; bufArr[o++] = b; bufArr[o++] = al;
        bufArr[o++] = 0; bufArr[o++] = Hpx;
        bufArr[o++] = -1;
      }
      vtx += 6;
      /* 4 个侧面(墙):暗色 ×0.72,构成四角尖尖的立方盒。
         ★ 优化:原实现每列车 new 出 WALLS + 4×pts + 4×索引数组(≈25 个数组/车),
           倾斜模式 2000+ 车/帧 → 每秒十几万次分配,GC 停顿正是「放大时卡顿」的来源之一。
           现改为模块级扁平常量 + 展开,循环体内零分配。 */
      const r72 = r * 0.72, g72 = g * 0.72, b72 = b * 0.72;
      for (let wi = 0; wi < 4; wi++) {
        const ax = WALL_AX[wi], ay = WALL_AY[wi], bx = WALL_BX[wi], by = WALL_BY[wi];
        o = vtx * STRIDE; vtx += 6;
        for (let k = 0; k < 6; k++) {
          const qi = WALL_QI[k];
          const cx = qi >= 2 ? bx : ax, cy = qi >= 2 ? by : ay;
          const h = (qi === 1 || qi === 2) ? Hpx : 0;
          bufArr[o++] = mx; bufArr[o++] = my;
          bufArr[o++] = dxm; bufArr[o++] = dym;
          bufArr[o++] = cx * L; bufArr[o++] = cy * W;
          bufArr[o++] = r72; bufArr[o++] = g72; bufArr[o++] = b72; bufArr[o++] = al;
          bufArr[o++] = 2; bufArr[o++] = h; // glow=2 标记侧面(直出暗色)
          bufArr[o++] = -1;
        }
      }
    }
    visibleTrips.push(t); visibleXY[n * 2] = lng; visibleXY[n * 2 + 1] = lat;
    drawnCouple.add(t); /* 已绘制,后续併结伙伴可据此错开 */
    n++;
    if (drawGlow) { let go = glowN * 8; glowBuf[go++] = mx; glowBuf[go++] = my; glowBuf[go++] = dxm; glowBuf[go++] = dym; glowBuf[go++] = r; glowBuf[go++] = g; glowBuf[go++] = b; glowBuf[go++] = al; glowN++; }
  }
  if (T3DH) T3DH.end();
  /* 触顶(MAXT/缓冲上限)时,未画出的班次直接把 alpha 归零:否则阶段 2 每帧仍在 +step,
     与本处相抵会让 alpha 冻结在 1,一旦上限松动就整批以全不透明"啪"地冒出来 ——
     归零后重新淡入,观感一致。 */
  if (stopped >= 0) {
    for (let j = stopped; j < fadeList.length; j++) fadeList[j]._f = 0;
  }
  // 光晕 pass(与车体同一缓冲,第二遍绘制,始终在地面层)
  if (drawGlow) {
    const GL = L * 2.6, GW = W * 2.6;
    for (let gi = 0; gi < glowN; gi++) {
      if (n >= MAXT - 1) break;
      if (!growVtxBuf(vtx * STRIDE + 6 * STRIDE)) break;
      let o = vtx * STRIDE;
      const gb = gi * 8;
      const mx = glowBuf[gb], my = glowBuf[gb + 1], dxm = glowBuf[gb + 2], dym = glowBuf[gb + 3];
      const r = glowBuf[gb + 4], g = glowBuf[gb + 5], b = glowBuf[gb + 6], al = glowBuf[gb + 7];
      for (let q = 0; q < 6; q++) {
        bufArr[o++] = mx; bufArr[o++] = my;
        bufArr[o++] = dxm; bufArr[o++] = dym;
        bufArr[o++] = QUADX[q] * GL; bufArr[o++] = QUADY[q] * GW;
        bufArr[o++] = r; bufArr[o++] = g; bufArr[o++] = b; bufArr[o++] = al;
        bufArr[o++] = 1; bufArr[o++] = 0; // glow + h
        bufArr[o++] = -1;
      }
      vtx += 6;
    }
  }
  visibleCount = vtx; // 顶点总数(俯视 6/列车,倾斜 36/列车 + 光晕 6/个)
  // 上传
  if (glRef && visibleCount > 0) {
    glRef.bindBuffer(glRef.ARRAY_BUFFER, vbo);
    glRef.bufferSubData(glRef.ARRAY_BUFFER, 0, bufArr, 0, visibleCount * STRIDE);
  }
  return n;
}

/* ---------------- 地图初始化 ---------------- */
/* 底图:默认 OpenFreeMap 矢量深色(道路/水域/建筑随缩放细化,z14+ 支持 3D 建筑挤出),
   栅格源保留作备用(矢量源不可达、弱网或想看图面时切换)。
   dim=1 时应用压暗去饱和蒙版(突出轨道/列车);卫星(dim=0)保持原色高清。 */
const OFM_STYLE_URL = 'https://tiles.openfreemap.org/styles/dark';
/* 浅色主题:positron(低饱和浅灰,与车站/轨道高亮配色不打架)。两套样式共用同一
   openmaptiles 源、sprite 与字形,启动时合并成一个 style,主题切换只切图层可见性,
   不 setStyle,自定义图层与瓦片缓存都不重建。 */
const OFM_LIGHT_STYLE_URL = 'https://tiles.openfreemap.org/styles/positron';
function resolvedTheme() { return document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark'; }
const BASEMAPS = {
  ofm:  { vec: 1, attr: '© OpenFreeMap · © OpenStreetMap contributors' },
  pale: { tiles: ['https://cyberjapandata.gsi.go.jp/xyz/pale/{z}/{x}/{y}.png'], attr: '© 国土地理院', dim: 1, sat: -0.85, bmax: 0.34, bmin: 0.02, ctr: 0.12, op: 0.96 },
  std:  { tiles: ['https://cyberjapandata.gsi.go.jp/xyz/std/{z}/{x}/{y}.png'], attr: '© 国土地理院', dim: 1, sat: -0.8,  bmax: 0.42, bmin: 0.05, ctr: 0.1,  op: 0.95 },
  sat:  { tiles: ['https://cyberjapandata.gsi.go.jp/xyz/seamlessphoto/{z}/{x}/{y}.jpg'], attr: '© 国土地理院 空中写真', dim: 0 },
};
let baseKey = localStorage.getItem('mjr3d_base') || 'ofm';
if (baseKey === 'dark') baseKey = 'ofm'; /* 旧「深色(Esri 栅格)」并入矢量深色 */
if (!BASEMAPS[baseKey]) baseKey = 'ofm';
/* 矢量底图运行态:样式是否可用 / 原样式图层 id 与原始可见性(切栅格时整组隐藏) */
let ofmOK = false, ofmLayerIds = [], ofmLayerVis = {}, ofmThemeOf = {}, ofmHasLight = false;
/* 地图视角:2D 俯视 / 3D 倾斜 + 建筑挤出;默认 2D(与原俯视行为一致) */
let view3d = localStorage.getItem('mjr3d_view') === '3d';
function rasterPaintOf(bm) {
  return bm.dim
    ? { 'raster-saturation': bm.sat, 'raster-brightness-max': bm.bmax, 'raster-brightness-min': bm.bmin, 'raster-contrast': bm.ctr, 'raster-opacity': bm.op, 'raster-fade-duration': 0 }
    : { 'raster-saturation': 0, 'raster-brightness-max': 1.0, 'raster-brightness-min': 0.0, 'raster-contrast': 0.12, 'raster-opacity': 1.0, 'raster-fade-duration': 0 };
}
function setOfmVisible(on) {
  if (!map) return;
  const lightOn = resolvedTheme() === 'light';
  for (const id of ofmLayerIds) {
    if (!map.getLayer(id)) continue;
    const orig = ofmLayerVis[id] || 'visible';
    const themeOK = !ofmHasLight || (ofmThemeOf[id] === 'light') === lightOn;
    const vis = on && themeOK && orig !== 'none' ? 'visible' : 'none';
    try { map.setLayoutProperty(id, 'visibility', vis); } catch (e) {}
  }
}
function applyBuildings() {
  if (!map || !map.getLayer('bld-3d')) return;
  const on = view3d && baseKey === 'ofm' && !PERF_LOW && $('swBase').classList.contains('on');
  try { map.setLayoutProperty('bld-3d', 'visibility', on ? 'visible' : 'none'); } catch (e) {}
  applyBld3dPaint();
}
/* 底图整组显隐(swBase 开关 + 矢量/栅格互斥):矢量与栅格两套底图常驻同一 style,
   切换只切 visibility,不 setStyle —— 轨道/车站/列车等自定义图层永不被重建 */
function applyBaseVisibility() {
  const vis = $('swBase').classList.contains('on');
  const vec = baseKey === 'ofm';
  setOfmVisible(vis && vec);
  if (map && map.getLayer('basemap')) { try { map.setLayoutProperty('basemap', 'visibility', vis && !vec ? 'visible' : 'none'); } catch (e) {} }
  applyBuildings();
}
function setBasemap(key) {
  if (key === 'dark') key = 'ofm';
  if (key === 'ofm' && !ofmOK) key = 'pale'; /* 矢量样式本次会话不可用时退回栅格 */
  const bm = BASEMAPS[key]; if (!bm) return;
  baseKey = key;
  localStorage.setItem('mjr3d_base', key);
  if (!bm.vec && map && map.getSource('basemap')) {
    try { map.getSource('basemap').setTiles(bm.tiles); } catch (e) {}
    const paint = rasterPaintOf(bm);
    for (const k in paint) { try { map.setPaintProperty('basemap', k, paint[k]); } catch (e) {} }
  }
  applyBaseVisibility();
  document.querySelectorAll('#baseSrcRow .chip').forEach(c => c.classList.toggle('on', c.dataset.base === key));
  updateFootNote();
  stateHash();
}
function updateFootNote() {
  const bm = BASEMAPS[baseKey] || BASEMAPS.pale;
  $('footNote').textContent = bm.attr;
}
function baseStyle() {
  return {
    version: 8,
    glyphs: 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
    sources: {
      basemap: {
        type: 'raster',
        tiles: ['https://cyberjapandata.gsi.go.jp/xyz/pale/{z}/{x}/{y}.png'],
        tileSize: 256, minzoom: 2, maxzoom: 17,
        attribution: '© 国土地理院 · OpenStreetMap contributors',
      },
    },
    layers: [
      { id: 'bg', type: 'background', paint: { 'background-color': resolvedTheme() === 'light' ? '#e9ece9' : '#07090f' } },
      { id: 'basemap', type: 'raster', source: 'basemap', paint: {
        'raster-saturation': -0.85, 'raster-brightness-max': 0.34, 'raster-brightness-min': 0.02,
        'raster-contrast': 0.12, 'raster-opacity': 0.96,
        /* 瓦片交叉淡出关断(默认 300ms):缩放时新旧瓦片双重采样,与全局 fadeDuration:0
           的「切换干脆」口径一致;瓦片就位即显,无半透明过渡期 */
        'raster-fade-duration': 0 } },
    ],
  };
}
/* OpenFreeMap 样式预取:直接以对象交给 MapLibre(省一次重复请求)。
   深色/浅色并行拉取,4s 内不可达(弱网/被墙)则本次会话回退栅格底图,首屏不至于空白;
   设置里仍可切到其它栅格源,矢量源可用时也可随时切回。浅色样式缺失时深色样式兜底。 */
async function fetchOfmStyle(url) {
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 4000);
    const r = await fetch(url, { signal: ctl.signal, cache: 'force-cache' });
    clearTimeout(timer);
    if (!r.ok) return null;
    const st = await r.json();
    return (st && st.version === 8 && Array.isArray(st.layers) && st.sources && st.sources.openmaptiles) ? st : null;
  } catch (e) { return null; }
}
async function loadOfmStyle() {
  const [dark, light] = await Promise.all([fetchOfmStyle(OFM_STYLE_URL), fetchOfmStyle(OFM_LIGHT_STYLE_URL)]);
  if (!dark) return null;
  /* 两套样式共用 openmaptiles 源/sprite/字形才合并;浅色层统一加 lt- 前缀,
     与深色层同 id 空间隔离,主题切换只切 visibility */
  if (light) {
    const srcOK = Object.keys(light.sources || {}).every(k => dark.sources[k]);
    if (srcOK && light.sprite === dark.sprite && light.glyphs === dark.glyphs)
      dark.layers = dark.layers.concat(light.layers.map(l => ({ ...l, id: 'lt-' + l.id })));
  }
  return dark;
}
/* 3D 建筑:两套 OFM 样式都不带 3D,克隆 liberty 的 building-3d(z14+ 逐栋挤出),
   按楼高做明度分级;深色配石板蓝、浅色配暖灰(与 positron 的浅底图协调) */
const BLD3D_COLORS = {
  dark: ['interpolate', ['linear'], ['coalesce', ['get', 'render_height'], 12],
    0, '#1d2635', 30, '#243144', 90, '#31425c', 200, '#445d80'],
  light: ['interpolate', ['linear'], ['coalesce', ['get', 'render_height'], 12],
    0, '#e2ddd5', 30, '#d8d2c9', 90, '#c9c1b6', 200, '#b3a99c'],
};
const BLD3D_LAYER = {
  id: 'bld-3d', type: 'fill-extrusion', source: 'openmaptiles', 'source-layer': 'building',
  minzoom: 14, filter: ['!', ['has', 'hide_3d']],
  layout: { visibility: 'none' },
  paint: {
    'fill-extrusion-base': ['coalesce', ['get', 'render_min_height'], 0],
    'fill-extrusion-height': ['coalesce', ['get', 'render_height'], 12],
    'fill-extrusion-color': BLD3D_COLORS.dark,
    'fill-extrusion-opacity': 0.93,
  },
};
function applyBld3dPaint() {
  if (!map || !map.getLayer('bld-3d')) return;
  const mode = ofmHasLight ? resolvedTheme() : 'dark';
  try { map.setPaintProperty('bld-3d', 'fill-extrusion-color', BLD3D_COLORS[mode] || BLD3D_COLORS.dark); } catch (e) {}
}
/* 低端设备:隐藏次要标注层(市辖区/水域名/普通道路名)—— 符号碰撞检测是缩放期最贵的 CPU 项 */
const OFM_LOW_HIDE = {
  dark: ['place_suburb', 'water_name', 'highway_name_other'],
  light: ['water_name_point_label', 'water_name_line_label', 'highway-name-path', 'highway-name-minor'],
};
function decorateBaseStyle(st) {
  const lightOn = resolvedTheme() === 'light';
  ofmLayerIds = st.layers.map(l => l.id);
  ofmLayerVis = {}; ofmThemeOf = {};
  ofmHasLight = st.layers.some(l => l.id.startsWith('lt-'));
  for (const l of st.layers) {
    ofmThemeOf[l.id] = l.id.startsWith('lt-') ? 'light' : 'dark';
    if (l.id === 'background') { l.paint = l.paint || {}; l.paint['background-color'] = '#07090f'; }
    if (l.layout && l.layout.visibility) ofmLayerVis[l.id] = l.layout.visibility;
    if (l.type === 'raster') { l.paint = l.paint || {}; l.paint['raster-fade-duration'] = 0; }
  }
  if (PERF_LOW) for (const id of OFM_LOW_HIDE.dark.concat(OFM_LOW_HIDE.light)) {
    const l = st.layers.find(x => x.id === id);
    if (l) { l.layout = l.layout || {}; l.layout.visibility = 'none'; }
    ofmLayerVis[id] = 'none';
  }
  /* 省级标签(中俄朝等)与普通城市名在国别视图会铺满整屏、把日本列岛淹掉:
     分别推迟到 z6 / z5 出现,低倍率只留国名与首都/大城市;
     顺带少掉低倍率下最贵的一批符号碰撞计算 */
  for (const id of ['place_state', 'lt-label_state']) { const l = st.layers.find(x => x.id === id); if (l) l.minzoom = 6; }
  for (const id of ['place_city', 'lt-label_city']) { const l = st.layers.find(x => x.id === id); if (l) l.minzoom = 5; }
  /* 主题互斥:深浅两套底图常驻同一 style,只让当前主题那一套参与渲染;
     浅色样式本轮不可用时 ofmHasLight=false,深色样式继续服务两种主题 */
  if (ofmHasLight) for (const l of st.layers) {
    const th = ofmThemeOf[l.id];
    if (!th) continue;
    const orig = ofmLayerVis[l.id] || 'visible';
    l.layout = l.layout || {};
    l.layout.visibility = ((th === 'light') === lightOn && orig !== 'none') ? 'visible' : 'none';
  }
  const bm = BASEMAPS[baseKey] && !BASEMAPS[baseKey].vec ? BASEMAPS[baseKey] : BASEMAPS.pale;
  st.sources.basemap = { type: 'raster', tiles: bm.tiles, tileSize: 256, minzoom: 2, maxzoom: 17, attribution: bm.attr };
  if (baseKey !== 'ofm') {
    /* URL/记忆选的是栅格源:矢量层整组隐藏,避免半透明栅格下透出两套底图;
       background 保留当前主题那一层,栅格未覆盖区域不至于黑边 */
    for (const l of st.layers) if (l.type !== 'background') { l.layout = l.layout || {}; l.layout.visibility = 'none'; }
  }
  if (IS_MOBILE) BLD3D_LAYER.minzoom = 15; /* 手机端推迟一级:低倍率挤出建筑收益小、填充率开销大 */
  st.layers.push(BLD3D_LAYER);
  st.layers.push({ id: 'basemap', type: 'raster', source: 'basemap',
    layout: { visibility: baseKey === 'ofm' ? 'none' : 'visible' }, paint: rasterPaintOf(bm) });
  return st;
}
/* 2D/3D 视角切换:只改俯仰角 + 建筑层可见性(投影保持 Globe,2D 时地球在低倍率仍是球面;
   高倍率下与平面无差别)。切换不 setStyle,自定义图层零重建。 */
function syncViewUi() {
  const qb = $('btnView3d');
  if (qb) { qb.classList.toggle('on', view3d); qb.setAttribute('aria-pressed', view3d ? 'true' : 'false'); }
}
/* 手势进入/退出的状态切换:只同步状态、建筑与按钮,不改相机(俯仰角由手势本身决定) */
function setView3dFromGesture(on) {
  if (!!on === view3d) return;
  view3d = !!on;
  localStorage.setItem('mjr3d_view', view3d ? '3d' : '2d');
  syncViewUi();
  applyBuildings();
  stateHash();
}
function setView3d(on, animate) {
  view3d = !!on;
  localStorage.setItem('mjr3d_view', view3d ? '3d' : '2d');
  viewPitchLock = Date.now() + 900; /* 程序化俯仰期间忽略 pitch 事件,避免动画中途反复切状态 */
  syncViewUi();
  if (map) {
    const pitch = view3d ? 55 : 0;
    if (on && animate) {
      /* ★ 3D 过渡分级(移动端切换掉帧修复):动画期间只做最轻的渲染,重活挪到动画前后一次性完成。
         实测(无头 Chrome 移动端模拟 z15+4×CPU 节流,原始 vs 本改动):
         动画后 0.8-1.6s 窗口帧率 33→44fps、最长帧间隙 100-133→67-83ms、长任务总量 87-235→80-86ms。
         1) 顶点缓冲预扩到倾斜最坏量(约 7×),避免动画帧内 growVtxBuf 倍增再分配 + GPU 缓冲重建;
         2) easeTo 期间列车保持平面矩形(viewAnimUntil 门控,见 updateTrains 的 pitchOn),
            相机落定 ~350ms 后再一次性切立体盒 —— 动画期顶点量/上传量降约 7 倍
            (俯视 6 顶点/列车 → 倾斜 42 顶点/列车);
         3) 动画期顶点重建降半速率(见 tick 的 frameStride 分支):
            相机矩阵承载画面变化,30fps 重建位置漂移 <1px;
         4) 建筑层(bld-3d)维持点击时显示(与原版视觉一致):其首用开销(桶构建+首次渲染)
            是点击帧 ~200ms 长任务的主要成分之一,如需进一步压平见后续优化建议(预热/常驻桶)。 */
      viewAnimUntil = Date.now() + 1050;
      try { growVtxBuf(Math.min(BUF_MAX, Math.max(visibleCount * 7 * STRIDE, 524288))); } catch (e) {}
      try { map.easeTo({ pitch, duration: 700 }); } catch (e) {}
      applyBuildings();
    } else {
      viewAnimUntil = 0;
      try { if (animate) map.easeTo({ pitch, duration: 700 }); else map.jumpTo({ pitch }); } catch (e) {}
      applyBuildings();
    }
  } else {
    applyBuildings();
  }
  stateHash();
}
let viewPitchLock = 0;
let viewAnimUntil = 0; /* 程序化 2D→3D 俯仰动画结束时刻(ms):此前列车按平面矩形绘制、重建半速 */
let mapCreatedResolve; const mapCreated = new Promise(r => { mapCreatedResolve = r; });
async function initMap() {
  /* URL 深链里的底图源优先于 localStorage(决定初始 style 里栅格层是否可见) */
  if (urlState && urlState.s) { const k = urlState.s === 'dark' ? 'ofm' : urlState.s; if (BASEMAPS[k]) baseKey = k; }
  const ofmStyle = await loadOfmStyle();
  ofmOK = !!ofmStyle;
  if (ofmOK) decorateBaseStyle(ofmStyle);
  else if (baseKey === 'ofm') baseKey = 'pale'; /* 矢量样式本次不可达:回退栅格,避免首屏空白 */
  map = new maplibregl.Map({
    container: 'map', style: ofmStyle || baseStyle(),
    center: [137.2, 36.8], zoom: 3.4, pitch: 0, bearing: 0,
    minZoom: 1.2, maxZoom: 16, maxPitch: 70, touchPitch: true,
    /* 抗锯齿:新设备保留(线条更平滑);老旧设备关闭(减少 GPU 过绘制,明显提帧) */
    canvasContextAttributes: { antialias: !PERF_LOW, preserveDrawingBuffer: false },
    attributionControl: false,
    /* 全局优化(所有设备,不改变功能/体验):
       1) fadeDuration:0 → 图层无淡入淡出,缩放/切换底图时画面更干脆(与主站根页一致);
       2) 新设备 prefetchZoomDelta:2 → 预取相邻 2 级瓦片,缩放不空等灰块
          (老旧设备网络/显存紧张不预取,保持默认 1 级;中端档同样 1 级——
           多预取一级的瓦片解码/显存是持续发热源) */
    fadeDuration: 0,
    ...(!PERF_LOW ? { prefetchZoomDelta: (window.__PERF_MID || IS_MOBILE) ? 1 : 2 } : {}),
    /* 老旧设备降载(仅 PERF_LOW 生效;新设备不传这些项,行为与旧版完全一致):
       1) pixelRatio 上限 1.25× → 高分屏渲染像素数降约 60%,GPU 压力大减;
       2) crossSourceCollisions:false → 跳过跨源标签碰撞检测(缩放时最耗 CPU 之一),
          站名/出入口在极高 zoom 下微观重叠可接受;
       3) zoomAnimation:false → 缩放直跳目标级别,消除中间帧重绘压力 */
    ...(PERF_LOW ? {
      pixelRatio: Math.min(window.devicePixelRatio || 1, 1.25),
      crossSourceCollisions: false,
      zoomAnimation: false,
    } : (IS_MOBILE ? {
      /* 高分屏手机(DPR 3):渲染分辨率钳 2× —— 像素数降 56%,填充率/发热大降。
         DPR2 仍为视网膜级;跨源碰撞同理关闭(与低端/中端档一致)。 */
      pixelRatio: Math.min(window.devicePixelRatio || 1, 2),
      crossSourceCollisions: false,
    } : (window.__PERF_MID ? {
      /* 中端档(桌面 3-4 核):渲染分辨率钳 1.5× + 跳过跨源碰撞,其余体验项不动 */
      pixelRatio: Math.min(window.devicePixelRatio || 1, 1.5),
      crossSourceCollisions: false,
    } : {
      /* 高端档(十二轮):跨源碰撞同样关闭 —— 全站符号源仅 站名标签(stas) 与
         出入口图标(ent,z16+),同源碰撞仍生效;跨源重叠仅出现在 z16+ 出入口
         与站名之间,低端机一直如此,实测观感无差异;碰撞检测是缩放期最贵的
         CPU 项之一(每帧重排全部可见符号) */
      crossSourceCollisions: false,
    }))),
    /* 瓦片请求治理(修复底图同 URL 反复请求):
       1) refreshExpiredTiles:false → 栅格瓦片改走 <img> 加载(默认 true 走 fetch 读取缓存头,
          但 GSI 不返回 Cache-Control/Expires,反而让同 URL 的重复请求每次都真实走网络);
       2) transformRequest 对 GSI 瓦片强制 cache:'force-cache' → 同 URL 的重复请求命中浏览器缓存,不再重复下载 */
    refreshExpiredTiles: false,
    transformRequest: (url, resourceType) =>
      (resourceType === 'Tile' && url.includes('gsi.go.jp')) ? { url, cache: 'force-cache' } : { url },
  });
  window.__map = map; /* EXP 调试暴露(仅实验分支) */
  /* EXP train3d:实验旋钮 ?t3dmax=17.5 —— 抬升 base maxZoom 以便近距观察真实比例 3D 列车
     (默认 16 时车宽仅 ~4px;3D 淡入阈值固定 Z_ON=16/Z_FULL=17.5,不随本旋钮移动) */
  try {
    const tmx = +new URLSearchParams(location.search).get('t3dmax');
    if (tmx >= 16 && tmx <= 18.5) map.setMaxZoom(tmx);
  } catch (e) {}
  /* 液态玻璃改版:移除左下角缩放/指南针 NavigationControl 与比例尺(原比例尺容器被隐藏从未显示),缩放改由滚轮/双指手势完成,底部四角留给 Dock */
  let stateSaveT = 0;
  map.on('moveend', () => { clearTimeout(stateSaveT); stateSaveT = setTimeout(stateHash, 700); });
  map.on('move', () => { viewDirty = true; }); /* 相机变化标记:暂停时也要据此重建列车顶点(见 startLoop 的 tick) */
  /* 双指推屏(俯仰手势)直接进入 3D:超过 12° 开建筑,压回 6° 以下回 2D。
     滞回区间避免在阈值附近抖动;按钮/深链的程序化俯仰期间由 viewPitchLock 屏蔽。 */
  map.on('pitch', () => {
    if (Date.now() < viewPitchLock) return;
    const p = map.getPitch();
    if (!view3d && p > 12) setView3dFromGesture(true);
    else if (view3d && p < 6) setView3dFromGesture(false);
  });
  map.on('style.load', () => { try { map.setProjection({ type: 'globe' }); } catch (e) { console.warn('globe unavailable', e); } });
  map.on('error', e => { const m = e && e.error && (e.error.message || String(e.error)) || String(e || ''); pushMapErr(m); });
  /* GPU 上下文丢失(手机切后台/显存紧张被系统回收是常态):MapLibre 会销毁并重建整个
     style,自定义 GL 层不在其序列化范围内 —— 不处理则恢复后底图正常、列车却永远消失。
     丢失时丢弃全部 GL 句柄与已编译程序(旧上下文的 program/buffer 均已失效);
     恢复后按原图层顺序重新挂载,下一帧 updateTrains 重新解算并上传顶点。 */
  map.on('webglcontextlost', () => {
    glRef = null; vbo = null; vao = null;
    uni.clear();
    trainShaderLayer.shaderMap.clear();
    /* 图集纹理对象属于旧上下文,恢复后必须重新 createTexture+texImage2D;
       否则 ATLAS.tex 仍为真值,render 会继续绑定失效纹理(画面变成整片白色方块) */
    for (const k in ATLAS_SETS) { const s = ATLAS_SETS[k]; if (s && s.json && s.json.tex) s.json.tex = null; }
    visibleCount = 0;
  });
  map.on('webglcontextrestored', () => {
    glRef = null; vbo = null; vao = null;
    /* setStyle 后的样式装载是异步的:addLayer 可能因 style 未就绪抛错,定时重试 + style.load 兜底 */
    const readd = () => {
      if (map.getLayer('trains-gl')) return;
      const before = map.getLayer('stas-badge') ? 'stas-badge' : (map.getLayer('stas-label') ? 'stas-label' : undefined);
      try {
        map.addLayer(trainShaderLayer, before);
      } catch (e) {
        /* 记错与自愈解耦:即使记录通道(__pushErr/__errs)缺失或抛异常,重试也必须排上 ——
           放 finally 保证自愈链不被记错异常打断(历史故障:attempts=1, restored=false) */
        try {
          const m = String(e && e.message || e);
          /* 样式重装是异步的,首次 addLayer 报 "Style is not done loading." 属预期,重试即可 */
          if (!/Style is not done loading/.test(m)) pushCtxErr(m);
        } catch (e2) { /* 静默降级 */ }
        finally { setTimeout(readd, 400); }
        return;
      }
      try { map.triggerRepaint(); } catch (e) {}
    };
    /* 首次 readd() 若意外抛出,也不得连累 800/2400ms 兜底重试的排程 */
    try { readd(); } catch (e) {}
    setTimeout(readd, 800);
    setTimeout(readd, 2400);
  });
  map.on('dragstart', () => { if (followTrip) stopFollow(true); });
  map.on('movestart', () => { if (trPickEl) trPickEl.classList.remove('show'); });
  map.getCanvas().addEventListener('mousemove', onMouseMove);
  map.getCanvas().addEventListener('click', onMapClick);
  if (PERF_LOW) {
    /* 老旧设备降载:缩放期间临时隐藏文字/图标标签层 —— 符号碰撞检测是缩放时最耗
       CPU 的操作,隐藏后缩放帧率大幅提升;zoomend 恢复,最终画面与旧版一致。
       (标签层在 boot 的 addMapLayers 中创建,这里仅注册事件,层未建时自动跳过) */
    const SYM = ['stas-label', 'ent'];
    let savedVis = {};
    map.on('zoomstart', () => {
      for (const id of SYM) {
        if (!map.getLayer(id)) continue;
        try { savedVis[id] = map.getLayoutProperty(id, 'visibility'); map.setLayoutProperty(id, 'visibility', 'none'); } catch (e) {}
      }
    });
    map.on('zoomend', () => {
      for (const id of SYM) {
        if (!map.getLayer(id) || savedVis[id] === undefined) continue;
        try { map.setLayoutProperty(id, 'visibility', savedVis[id]); } catch (e) {}
      }
      savedVis = {};
    });
  }
  /* 矢量源不可用(样式 4s 内不可达)时隐藏「矢量」chip,避免点了无反应 */
  if (!ofmOK) { const oc = document.querySelector('#baseSrcRow [data-base="ofm"]'); if (oc) oc.style.display = 'none'; }
  syncViewUi();
  mapCreatedResolve();
}
async function mapReadyPromise() {
  await mapCreated;
  return new Promise(res => {
    if (map.loaded()) return res(); /* 地图早已就绪时直接放行,避免白等 */
    let done = false;
    const fin = () => { if (!done) { done = true; res(); } };
    /* style.load:样式 JSON 解析完成(addSource/addLayer 合法化的最小条件,内联样式秒到);
       load:首帧完整渲染(可能被慢瓦片 CDN 拖到很久)。
       旧实现只有 load+9s 盲兜底:后台标签页打开(rAF 挂起 → load 永不触发)或瓦片长时间
       阻塞时,兜底放行后 addMapLayers 在样式未就绪上调 addSource 直接抛
       「Style is not done loading」→ 整个启动失败。现在 style.load 先到先放行,兜底仅作末路。 */
    map.once('style.load', fin);
    map.once('load', fin);
    setTimeout(fin, 15000); // 瓦片 CDN 病理阻塞时兜底
  });
}
/* 样式真正就绪才继续:mapReadyPromise 放行不保证 style.load 已触发(兜底路径),
   addSource 前再守一道,杜绝启动期竞态崩溃。
   注意 MapLibre 的 loadJSON 内部要 await 一个 rAF 帧才真正解析样式 —— 后台标签页
   打开(rAF 挂起)时样式会一直不就绪,这里轮询等待而不是超时硬放行,标签页回到
   前台(样式就绪)的瞬间自然继续启动 */
function styleReadyPromise() {
  return mapCreated.then(() => new Promise(res => {
    let done = false, iv = null;
    const fin = () => { if (!done) { done = true; if (iv) clearInterval(iv); res(); } };
    try { if (map.isStyleLoaded()) return res(); } catch (e) { return res(); }
    map.once('style.load', fin);
    iv = setInterval(() => {
      let ok = false;
      try { ok = map.isStyleLoaded(); } catch (e) { ok = true; }
      if (ok) fin();
    }, 1500);
  }));
}
/* ---------------- URL 状态持久化(刷新/分享保留视角、投影、语言、主题、实时) ---------------- */
let urlState = null, lastWrittenHash = '';
function parseHashState() {
  try {
    const m = location.hash.match(/mjr3d=([^&]+)/);
    if (!m) return null;
    return JSON.parse(decodeURIComponent(escape(atob(m[1]))));
  } catch (e) { return null; }
}
function stateHash() {
  try {
    const c = map.getCenter();
    const h = { c: [+c.lng.toFixed(4), +c.lat.toFixed(4)], z: +map.getZoom().toFixed(2), p: +map.getPitch().toFixed(1), b: +map.getBearing().toFixed(1), j: map.getProjection().type, l: lang, m: localStorage.getItem('mjr3d_theme') || 'auto', v: liveOn ? 1 : 0, s: baseKey, d: view3d ? 1 : 0 };
    /* replaceState 而非 location.hash 赋值:后者每次值变化压一条浏览器历史 —— 平移几分钟后
       返回键要连按几十次才能离开页面。replaceState 原地替换当前条目:URL 照常可分享/刷新,
       不触发 hashchange(本页自写本就不该触发);外部粘贴深链仍走 hashchange 正常生效 */
    const h2 = '#mjr3d=' + btoa(unescape(encodeURIComponent(JSON.stringify(h))));
    history.replaceState(null, '', h2);
    lastWrittenHash = h2;
  } catch (e) {}
}
function applyUrlState() {
  const h = urlState; if (!h) return;
  if (h.l && I18N[h.l]) { lang = h.l; localStorage.setItem('mjr3d_lang', lang); }
  if (h.m) { localStorage.setItem('mjr3d_theme', h.m); applyThemeMode(); }
  if (h.c && h.z && map) { try { map.jumpTo({ center: [h.c[0], h.c[1]], zoom: h.z, pitch: h.p || 0, bearing: h.b || 0 }); } catch (e) {} }
  if (h.j && map) { try { map.setProjection({ type: h.j }); } catch (e) {} }
  if (h.s && BASEMAPS[h.s]) baseKey = h.s;
  else if (h.s === 'dark') baseKey = 'ofm';
  /* 视角:新链接带 d(1=立体),旧链接只有俯仰角 p —— >25° 视为当时的立体视角 */
  if (h.d === 1) view3d = true;
  else if (h.d === 0) view3d = false;
  else if (h.p !== undefined) view3d = h.p > 25;
  if (h.v && dataReady) setLive(true);
  /* SEO 静态页深链：t='line' 选中线路 / t='station' 选中车站（旧链接无 t/q，行为不变） */
  if (h.t === 'line' && h.q) { try { highlightLineByCanon(h.q); } catch (e) {} }
  else if (h.t === 'station' && h.q) { try { focusStationByKey(h.q); } catch (e) {} }
}
async function boot() {
  if (booting) return;
  booting = true;
  window.__booting = true; /* 供 index.html 看门狗:重试点击时判断 boot 是否仍卡在途(在途则整页刷新) */
  ttState = null;
  const retryBtn = $('lRetry');
  if (retryBtn) retryBtn.style.display = 'none';
  loadTrainAtlas(); /* 提前预载图标图集(默认/矢量/可爱 3 套,异步不阻塞主流程;加载遮罩马赛克拼图要用默认图集) */
  try {
    _fileTotal = 8; _fileIdx = 0;
    /* 当日时刻表与静态核心数据并行下载(tokkyu 特急爱称表、names_i18n 多语站名表等)。
       站房轮廓/出入口/站台三件(共 14MB,z12+ 才有视觉意义的层)不进关键路径 ——
       由 bindLazyHeavyData 在首次放大(z≥11.5)或开关打开时按需拉取,启动少下 14MB */
    dayBitAuto = serviceBitOf(Date.now());
    dayBit = dayMode === 'auto' ? dayBitAuto : dayMode;
    /* station_map.json(2.7MB gz)移出首帧关键路径:它只用于官方坐标补缺/股道底图/徽章限定键,
       首帧(轨道/车站渲染)不依赖。并行发起但不 await;归位时设 8s 限期(自发起时起算,见下),
       保证补缺几何与索引指纹(idxFingerprint 含 generated_at/补缺数)和现状完全一致 */
    const smapCtl = {}; /* 归位超时时用于中止在途请求,释放连接 */
    stationMapPromise = fetchJSONWithCache('https://jr-static.suki.ing/data/station_map.json', 'loadingTm', 4, false, smapCtl)
      .then(sm => (stationMap = sm && sm.version === 2 ? sm : null))
      .catch(() => null);
    /* 8s 限期自发起时起算(不是等到归位 await 才开始),弱网下进度条停留在文件阶段的
       总时长被压在限期之内 */
    const SMAP_TIMEOUT = {};
    let smapTimer;
    const smapDeadline = new Promise(r => { smapTimer = setTimeout(() => r(SMAP_TIMEOUT), 8000); });
    let smapSkipped = false;
    const [s, st, tm, lm, tk, ni, tt, sp, la] = await Promise.all([
      fetchJSONWithCache('https://jr-static.suki.ing/data/segments3d.geojson', 'loadingSeg', 0),
      fetchJSONWithCache('https://jr-static.suki.ing/data/stations3d.geojson', 'loadingSta', 1),
      fetchJSONWithCache('https://jr-static.suki.ing/data/tmaps.json', 'loadingTm', 2),
      fetchJSONWithCache('https://jr-static.suki.ing/data/lines_map.json', '', 3).catch(() => ({})),
      fetchJSONWithCache('https://jr-static.suki.ing/data/tokkyu.json', '', 5).catch(() => null),
      fetchJSONWithCache('https://jr-static.suki.ing/data/names_i18n.json', '', 6).catch(() => null),
      fetchTimetableBoot(dayBit),
      fetchJSONWithCache('https://jr-static.suki.ing/data/stop_platforms.json', '', 7).catch(() => null),
      fetchJSONWithCache('https://jr-static.suki.ing/data/line_anchors.json', '', 8).catch(() => null),
    ]);
    segFC = s; staFC = st; tmaps = tm; LINES_MAP = lm || {}; TOKKYU = tk;
    STOP_PLAT = (sp && sp.p) || null;
    STOP_LINE = la || null;
    /* 新干线图标表以数据为准(时刻表新增列车名时自动纳入 G0 等级) */
    if (tk && tk.sh) for (const k in tk.sh) GRADE_SH.add(k);
    NAME_I18N = ni;
    /* 地图先行:轨道/车站网络先渲染(仅需原始 GeoJSON),索引与时刻表随后分片构建 */
    await mapReadyPromise();
    await styleReadyPromise();
    addMapLayers();
    /* 车站徽章(DokoRail 迁移):异步加载映射,绑定视野更新;不阻塞主流程 */
    loadBadgesMap().then(() => { badgesBindView(); updateBadgeIcons(); });
    bindLazyHeavyData(); /* ORM 44MB + 站房/站台/出入口 14MB + platform_map 3.3MB:全部延后到启动空闲期(见函数注释) */
    /* station_map 归位(8s 限期,自发起时起算):首帧已过,索引构建前合并官方补缺轨道/车站
       (地图遗漏的新开线/私铁,如西鉄甘木線/北大阪急行延伸/夢洲)——合并进同一 GeoJSON,
       渲染/索引/寻路自动一致;不改任何既有几何。已建的 source 用 setData 增量更新,徽章属性随之重写。
       限期理由:它是补缺几何、不是必需品 —— 旧行为在弱网下 `await` 无限等它,
       进度条 28%↔55% 振荡最长 ~37 分钟且无任何提示。超时则中止在途请求、释放连接,
       明确走"无补缺几何"路径并给一句提示(索引构建期间保留该提示,不被覆盖);
       8s 内到达则合并流程不变。 */
    const sm = await Promise.race([stationMapPromise, smapDeadline]);
    clearTimeout(smapTimer);
    if (sm === SMAP_TIMEOUT) {
      smapSkipped = true;
      stationMap = null;
      if (smapCtl.ctl) { try { smapCtl.ctl.abort(); } catch (e) {} }
      console.warn('[station_map] not ready within 8s: proceeding without official extra geometry');
      setLoadMsg('⚠ ' + T().smapSkip);
    } else {
      stationMap = sm && sm.version === 2 ? sm : null;
      if (stationMap && Array.isArray(stationMap.extra_segments)) {
        for (const e of stationMap.extra_segments) {
          segFC.features.push({ type: 'Feature',
            properties: { from: e.from, to: e.to, line: e.line, color: e.color, kind: e.kind || 'rail', op: '', official: 1 },
            geometry: { type: 'LineString', coordinates: e.coords } });
        }
        for (const z of (stationMap.extra_stations || [])) {
          staFC.features.push({ type: 'Feature',
            properties: { station: z.name, op: '', line: z.line, official: 1 },
            geometry: { type: 'Point', coordinates: z.coord } });
        }
        try {
          if (map && map.getSource('segs')) map.getSource('segs').setData(segFC);
          if (map && map.getSource('stas')) map.getSource('stas').setData(staFC);
        } catch (e) {}
        console.log('[station_map] official extra (deferred): +' + stationMap.extra_segments.length + ' segs +' +
          (stationMap.extra_stations || []).length + ' stations');
      }
    }
    /* 索引构建/恢复:进度 55→78%(fp 指纹不匹配 = 输入数据变了但版本没递增 → 重建) */
    setPhase(FILES_PCT, IDX_PCT, 0);
    const idxCache = await idbGet(IDX_CACHE_KEY);
    if (idxCache && idxCache.v === DATA_VERSION && idxCache.segIndex && idxCache.fp === idxFingerprint()) {
      restoreIndexes(idxCache); /* 二次访问:直接恢复索引,秒过 */
      setPhase(FILES_PCT, IDX_PCT, 1);
    } else {
      if (!smapSkipped) setLoadMsg(T().loading + ' ' + T().loadingIdx + ' …'); /* 跳过补缺时保留提示文案 */
      await buildStaticIndexAsync(f => setPhase(FILES_PCT, IDX_PCT, f));
      saveIndexes();
      applyLoaderLineColor();
    }
    /* 时刻表解析:分片让出主线程,进度 78→97% */
    setPhase(IDX_PCT, PRS_PCT, 0);
    setLoadMsg(T().loading + ' ' + T().loadingPr + ' …');
    tripList = await parseTripsAsync(tt.json, f => setPhase(IDX_PCT, PRS_PCT, f));
    ttState = tt.state;
    applyCouplings(tripList); /* 併结/分割:消费构建期预计算元数据 */
    totalTripsToday = tt.json.n || tripList.length;
    dataReady = true;
    $('dBuild').textContent = tt.json.b || '-';
    $('bCount').textContent = totalTripsToday.toLocaleString();
    setPct(100);
    setLoadMsg('✓ ' + T().loaded);
    /* 启动成功:清掉看门狗失败标记与会话重试计次 —— 避免上一轮失败残留的
       __wdFail/重试按钮状态干扰本轮,并让后续失败仍有完整的 2 次刷新额度 */
    window.__wdFail = false;
    if (window.__wdClear) { try { window.__wdClear(); } catch (e) {} }
    setTimeout(() => { $('loader').classList.add('hide'); }, 350);
    setTimeout(() => { if (window.__tourApi) window.__tourApi.maybeStart(); }, 1500);   /* 首次访问:数据就绪后弹出欢迎引导 */
    applyUrlState();
    initPurelineMode();
    setBasemap(baseKey); /* 应用 URL / localStorage 记忆的底图源(含蒙版开关) */
    setView3d(view3d, false); /* 应用 2D/3D 视角(俯仰角 + 3D 建筑) */
    setStatus(T().goLive);
    if (!liveOn) setTimeout(() => { if (!liveOn) { setLive(true); } }, 600);
    startLoop();
    /* 统计脚本延后注入(见 head 注释);手机端停用:会话录制按 DOM 变更量整份留档,
       开站/方向网格展开会持续累积(实测同序列 10 次开站 +20MB/次不收敛);
       同意门禁:仅当用户在提示中明确同意(mjr3d_consent='1')才注入,见 index.html head */
    if (!IS_MOBILE) setTimeout(() => { if (window.__clarityGate) window.__clarityGate(); }, 4000);
  } catch (err) {
    console.error(err);
    setLoadMsg('⚠ ' + T().failMsg);
    setStatus('ERR ' + (err.message || err));
    if (retryBtn) retryBtn.style.display = 'flex';
  } finally { booting = false; window.__booting = false; }
}
$('lRetry').addEventListener('click', () => { boot(); });

/* ---------------- 车站徽章模块(DokoRail 迁移 + 多线站并排 + 全站兜底) ----------------
   三级体系:① 专属徽章(lines.json 每站每线 / map.json 单枚兜底) → ② 线路符号(routes 数据
   仅 705 条,暂并入专属映射) → ③ 线路色圆兜底(stas-fb-dot 层:无专属徽章的站以该站首条
   线路官方色画圆+白描边,JR 四社约 30% 覆盖外的 ~3,500 站由此获得线路色标记)。
   数据: data/badges/map.json  — 站名 -> {code, url, crop}(单徽章兜底,4,669 站)
         data/badges/lines.json — 站名 -> [[线路名, 站码, 图集idx|svg路径, crop|null], …]
         (每站每线一枚,按线路重要性降序;多线站地图上最多并排 BADGE_MAX_ONMAP 枚,
          完整列表在车站抽屉顶部横排展示 —— 对齐 DokoRail 多线站行为)
   资产: jr-static /data/badges/atlas/sha256/*.webp + /data/badges/official/*.svg
   缩放: z13 起显示(minzoom),与 DokoRail zooms.body=13 一致;按视野按需注册 icon。 */
let badgesMap = null, badgesIcons = new Set(), badgesSheets = new Map(), badgesFetching = new Map(), badgesBusy = new Set(), badgesSvgs = new Map();
const BADGES_MIN_ZOOM = 13, BADGES_DATA_URL = 'https://jr-static.suki.ing/data/badges/map.json';
const BADGES_LINES_URL = 'https://jr-static.suki.ing/data/badges/lines.json';
const BADGES_BASE = 'https://jr-static.suki.ing/data/badges';
const BADGE_FETCH_MAX = 4; /* 图集并发下载上限:避免网络风暴拖垮底图瓦片与页面帧率 */
const BADGE_MAX_ONMAP = 3; /* 多线站地图上最多并排徽章数(其余进抽屉完整列表) */
let badgeInFlight = 0, badgesLines = null;
/* ── Round4:cap 硬上限 + 分层保护淘汰 + 异步回读 ─────────────────────────────
   cap 是硬上限不是建议:任何时刻(含空闲期)注册数 ≤ BADGE_ICON_CAP ——
   淘汰收敛在 ① updateBadgeIcons 末尾 ② badgeEnsureIcon 异步完成回调
   ③ map idle 三处触发(节流 + 尾随补一次,见 badgeEnforceCap)。
   保护分层:① 锚点投影落在画布内 ② queryRenderedFeatures 实际渲染集
   (软保护,pitch/bearing 下准确);候选 = 两者都不在,按 LRU 最久未访问先删。
   注册口径同步从 ±400px 外扩收紧为画布内(0 外扩,见 updateBadgeIcons):
   旧口径 pitch 58° 单视野注册 677 枚(实际渲染 33),是 cap 失效 10 倍的主因。 */
const BADGE_ICON_CAP = 320;      /* 注册图标数硬上限(单视野密集实测 ≤~200) */
const BADGE_LRU_KEEP = 16;       /* 最近淘汰图标 LRU bitmap 缓存槽数:回访免重建、免 1s 级空白 */
const badgeIconPos = new Map();  /* key -> [lon,lat] 锚点坐标(注册时记录,淘汰前投影判在屏保护) */
const badgeIconLastUse = new Map(); /* key -> performance.now() 最近访问(注册/在屏命中刷新) */
const badgeBitmaps = new Map();  /* key -> 已注册图标持有的 ImageBitmap|ImageData(淘汰时移入 LRU) */
const badgeBitmapLRU = new Map(); /* key -> 最近淘汰图标位图(插入序 = LRU 序,回访直接复用) */
let badgeIconBytes = 0;          /* 注册图标 RGBA 总字节(内存探针) */
const _badgeStats = { evicted: 0, rebuilds: 0, cacheHits: 0, missing: 0, peak: 0, tl: [] };
/* 只读探针(不刷 DOM):window.__badgeStats →
   registered/cap/evicted/rebuilds/cacheHits/hitRate/bytes/peak/missing/timeline
   hitRate = LRU 命中 / (命中 + 重建);timeline = [performance.now()ms, registered] 环形 512 点 */
window.__badgeStats = Object.freeze({
  get registered() { return badgesIcons.size; },
  get cap() { return BADGE_ICON_CAP; },
  get evicted() { return _badgeStats.evicted; },
  get rebuilds() { return _badgeStats.rebuilds; },
  get cacheHits() { return _badgeStats.cacheHits; },
  get hitRate() { const n = _badgeStats.cacheHits + _badgeStats.rebuilds; return n ? _badgeStats.cacheHits / n : 0; },
  get bytes() { return badgeIconBytes; },
  get peak() { return _badgeStats.peak; },
  get missing() { return _badgeStats.missing; },
  get timeline() { return _badgeStats.tl.slice(); },
});
function _badgeMarkRegistered() {
  const n = badgesIcons.size;
  if (n > _badgeStats.peak) _badgeStats.peak = n;
  const tl = _badgeStats.tl;
  const last = tl[tl.length - 1];
  if (!last || last[1] !== n) { tl.push([Math.round(performance.now()), n]); if (tl.length > 512) tl.splice(0, tl.length - 512); }
}
/* LRU 位图缓存:淘汰图标入池,回访直接 addImage 复用(免 canvas 合成与图集重读);
   超槽数从最旧开始释放(ImageBitmap.close();ImageData 无 close,靠 GC) */
function _badgeLRUPut(k, img) {
  if (!img) return;
  if (badgeBitmapLRU.has(k)) badgeBitmapLRU.delete(k);
  badgeBitmapLRU.set(k, img);
  while (badgeBitmapLRU.size > BADGE_LRU_KEEP) {
    const oldest = badgeBitmapLRU.keys().next();
    if (oldest.done) break;
    const oi = badgeBitmapLRU.get(oldest.value);
    badgeBitmapLRU.delete(oldest.value);
    if (oi && typeof oi.close === 'function') { try { oi.close(); } catch (e) {} }
  }
}
function _badgeLRUTake(k) {
  const img = badgeBitmapLRU.get(k);
  if (!img) return null;
  badgeBitmapLRU.delete(k);
  return img;
}
/* cap 强制(硬上限):每次注册完成/扫描结束/idle 都立即收敛,不做时间节流 ——
   收敛成本 = ≤320 次投影 + 一次 queryRenderedFeatures(实测 ~2–3ms),
   风暴期注册速率 ~20/s,强制成本 ≤5% CPU,换来「任何时刻 ≤ cap」:
   旧节流窗口内的 +30 过冲(实测峰值 351/353)被压到 +1(同一同步块内 add 后即收敛)。 */
function badgeEnforceCap() {
  if (badgesIcons.size > BADGE_ICON_CAP) badgeEvictNow();
}
/* 立即淘汰收敛:保护 = ① 锚点在画布内 ∪ ② 实际渲染集;
   第一遍删「不在画布且不在渲染集」的 LRU 尾部;极端密集视野下第一遍删空仍超限,
   第二遍放宽画布保护,但绝不删渲染集(正在被 icon-optional 引用且在屏的图标)。 */
function badgeEvictNow() {
  if (!map || badgesIcons.size <= BADGE_ICON_CAP) return;
  let cw = 1280, chh = 800;
  try { const cv = map.getCanvas(); if (cv && cv.clientWidth) { cw = cv.clientWidth; chh = cv.clientHeight || chh; } } catch (e) {}
  const protCanvas = new Set(), protRendered = new Set();
  for (const k of badgesIcons) {
    const g = badgeIconPos.get(k);
    if (!g) continue;
    let pt = null;
    try { pt = map.project(g); } catch (e) {}
    if (pt && pt.x >= 0 && pt.x <= cw && pt.y >= 0 && pt.y <= chh) protCanvas.add(k);
  }
  try {
    if (map.getLayer && map.getLayer('stas-badge')) {
      const rf = map.queryRenderedFeatures([[0, 0], [cw, chh]], { layers: ['stas-badge'] });
      if (rf) for (const f of rf) { const bi = f.properties && f.properties.badgeIcon; if (bi) protRendered.add(bi); }
    }
  } catch (e) {}
  const evictOne = (k) => {
    if (map.hasImage(k)) { try { map.removeImage(k); } catch (e) {} } /* hasImage 守卫保留 */
    badgesIcons.delete(k);
    badgeIconPos.delete(k);
    badgeIconLastUse.delete(k);
    const img = badgeBitmaps.get(k);
    badgeBitmaps.delete(k);
    if (img) { badgeIconBytes -= img.width * img.height * 4; _badgeLRUPut(k, img); }
    _badgeStats.evicted++;
  };
  let cands = [];
  for (const k of badgesIcons) if (!protCanvas.has(k) && !protRendered.has(k)) cands.push(k);
  cands.sort((a, b) => (badgeIconLastUse.get(a) || 0) - (badgeIconLastUse.get(b) || 0));
  for (const k of cands) { if (badgesIcons.size <= BADGE_ICON_CAP) break; evictOne(k); }
  if (badgesIcons.size > BADGE_ICON_CAP) {
    cands = [];
    for (const k of badgesIcons) if (!protRendered.has(k)) cands.push(k);
    cands.sort((a, b) => (badgeIconLastUse.get(a) || 0) - (badgeIconLastUse.get(b) || 0));
    for (const k of cands) { if (badgesIcons.size <= BADGE_ICON_CAP) break; evictOne(k); }
  }
  _badgeMarkRegistered();
}

async function loadBadgesMap() {
  if (badgesMap) return badgesMap;
  try {
    const all = await Promise.all([
      fetchJSONWithCache(BADGES_DATA_URL, '', 12),
      fetchJSONWithCache(BADGES_LINES_URL, '', 12).catch(() => null), /* 新文件缺失/未部署时静默降级单徽章 */
    ]);
    const r = all[0], l = all[1];
    if (r && typeof r === 'object') { badgesMap = r; console.log('[badges] map loaded:', Object.keys(r).length, 'stations'); }
    if (l && l.stations && Array.isArray(l.sheets)) {
      badgesLines = l;
      console.log('[badges] lines loaded:', Object.keys(l.stations).length, 'stations,', l.sheets.length, 'sheets');
    }
  } catch (e) { console.warn('[badges]', e); }
  return badgesMap;
}
/* 站名 -> 徽章条目数组 [[线路名, 站码, 图集url, crop|null], …](已按重要性降序);
   lines.json 有则用(每站每线),否则回退 map.json 单枚。无徽章返回 null。 */
function badgeEntriesOf(name) {
  if (badgesLines && badgesLines.stations) {
    const lst = badgesLines.stations[name];
    if (lst && lst.length) {
      return lst.map(e => {
        const sh = typeof e[2] === 'number' ? badgesLines.sheets[e[2]] : e[2];
        return [e[0], e[1], sh, e[3]];
      });
    }
  }
  const bd = badgesMap && badgesMap[name];
  if (bd) return [['', bd.code, bd.url, bd.crop]];
  return null;
}
/* ── 站徽章「城市/线路」消歧(神戸市営地下鉄山手線徽章错配修复) ────────────
   徽章数据的历史合并把跨城同名站(大倉山/県庁前/長田…)的条目拍平到同一键,
   导致神戸大倉山显示东京東横線 TY15。这里用 station_map 限定键(每键带
   都道府県与线路列表,是逐城权威数据)定位要素城市:站级展示限定键条目徽章;
   无法定位/单义站保持全部条目(零回归)。列车抽屉停靠站本就按分段线路匹配,
   不受影响。 */
const BADGE_NORM = [['電気鉄道',''],['旅客鉄道',''],['都市モノレール','モノレール'],['高速電気軌道',''],['モノレール','MR'],['新交通','NT'],['本線','線'],['地方鉄道',''],['市内','']];
const BADGE_PREFIX = ['名鉄','JR','近畿日本鉄道'];
function badgeNorm(s) {
  if (!s) return '';
  s = (s + '').replace(/\s*\([^)]*\)/g, '');
  for (let i = 0; i < BADGE_NORM.length; i++) s = s.replace(BADGE_NORM[i][0], BADGE_NORM[i][1]);
  s = s.trim();
  for (let i = 0; i < BADGE_PREFIX.length; i++) { if (s.indexOf(BADGE_PREFIX[i]) === 0) { s = s.slice(BADGE_PREFIX[i].length); break; } }
  return s;
}
function badgeNormParts(s) {
  if (!s) return [];
  s = (s + '').replace(/\s*\([^)]*\)/g, '');
  return s.split(/[・/、]/).map(badgeNorm).filter(Boolean);
}
/* 条目线路 与 某线路 是否同族(命名变体归一后相等/互含/前缀;原始互含针对
   「4号線(中央線)」这类括号内带线路名的要素线路) */
function badgeFamilyHit(entryLine, line) {
  if (!entryLine || !line) return false;
  const rw = entryLine + '', rl = line + '';
  /* 原始互含(不剥括号):「4号線(中央線)」⊃「中央線」、「沖縄都市モノレール線 (…)」⊃「沖縄都市モノレール線」 */
  if (rl.length >= 3 && (rw.indexOf(rl) >= 0 || rl.indexOf(rw) >= 0)) return true;
  const ae = badgeNorm(entryLine), bl = badgeNorm(line);
  if (!ae || !bl) return false;
  if (ae === bl) return true;
  const parts = badgeNormParts(entryLine);
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (p === bl) return true;
    if (p.length >= 3 && (bl.indexOf(p) >= 0 || p.indexOf(bl) >= 0)) return true;
    if (p.length >= 2 && bl.indexOf(p) === 0) return true;
  }
  return false;
}
let stationKeyIdx = null;
function ensureStationKeyIdx() {
  if (stationKeyIdx || !stationMap || !stationMap.stations) return;
  stationKeyIdx = new Map();
  const stm = stationMap.stations;
  for (const k in stm) {
    const n = stm[k].name;
    if (n) { const a = stationKeyIdx.get(n); if (a) a.push(k); else stationKeyIdx.set(n, [k]); }
  }
}
/* 同名站中,要素线路/运营者命中的限定键(单义站或无法判定 → null) */
function badgeKeyOfFeature(name, featLine, featOp) {
  ensureStationKeyIdx();
  if (!stationKeyIdx) return null;
  const ks = stationKeyIdx.get(name);
  if (!ks || ks.length < 2) return null;
  if (featLine) {
    for (let i = 0; i < ks.length; i++) {
      const lines = stationMap.stations[ks[i]].lines;
      if (lines && lines.some(L => badgeFamilyHit(featLine, L))) return ks[i];
    }
  }
  if (featOp) {
    for (let i = 0; i < ks.length; i++) {
      const lines = stationMap.stations[ks[i]].lines;
      if (lines && lines.some(L => L && L.indexOf(featOp) === 0)) return ks[i];
    }
  }
  return null;
}
/* 站级徽章:限定键条目优先(重排后数据逐城正确);限定键无条目 → 无徽章(线路色圆点);
   单义站/无法定位 → 归一化条目(现状) */
function badgeEntriesOfStation(name, featLine, featOp) {
  const key = badgeKeyOfFeature(name, featLine, featOp);
  if (!key || key === name) return badgeEntriesOf(name);
  const ent = badgeEntriesOf(key);
  return ent && ent.length ? ent : null;
}
/* 列车抽屉停靠站徽章:图集 webp 是大 sprite,按 crop 裁出单站标 → dataURL 填入 .stop-badge 容器。
   Image/crop 结果按 sheet+crop 双重缓存(与地图徽章并行,浏览器 HTTP 层复用)。 */
const _stopBadgeImgCache = new Map();   // sheetUrl -> HTMLImageElement(未加载完也在)
const _stopBadgeUrlCache = new Map();   // sheetUrl|cx|cy -> dataURL
async function refreshStopBadges(root) {
  if (!root) return;
  const els = root.querySelectorAll('.stop-badge');
  if (!els || !els.length) return;
  const todo = [];
  for (const el of els) {
    const key = el.dataset.sheet + '|' + el.dataset.cx + '|' + el.dataset.cy;
    const cached = _stopBadgeUrlCache.get(key);
    if (cached) { el.innerHTML = '<img src="' + cached + '" alt="">'; continue; }
    todo.push(el);
  }
  if (!todo.length) return;
  const bySheet = {};
  for (const el of todo) (bySheet[el.dataset.sheet] = bySheet[el.dataset.sheet] || []).push(el);
  for (const sheet in bySheet) {
    let entry = _stopBadgeImgCache.get(sheet);
    if (!entry) {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      const p = new Promise(res => { img.onload = res; img.onerror = res; });
      img.src = BADGES_BASE + sheet;
      entry = { img, p };
      _stopBadgeImgCache.set(sheet, entry);
    }
    await entry.p;   /* 同一 sheet 所有站共享同一个 in-flight promise,加载完后后续 el 直接 resolve */
    if (!entry.img.width) continue;
    for (const el of bySheet[sheet]) {
      const cx = +el.dataset.cx, cy = +el.dataset.cy, cw = +el.dataset.cw, ch = +el.dataset.ch;
      const key = sheet + '|' + cx + '|' + cy;
      let url = _stopBadgeUrlCache.get(key);
      if (!url) {
        const c = document.createElement('canvas');
        const S_H = 48;                                  /* 输出高度固定,宽度按 crop 比例(圆标160×160 / JR矩形193×232 不拉伸) */
        const S_W = Math.max(1, Math.round(S_H * cw / ch));
        c.width = S_W; c.height = S_H;
        c.getContext('2d').drawImage(entry.img, cx, cy, cw, ch, 0, 0, S_W, S_H);
        url = c.toDataURL('image/png');
        _stopBadgeUrlCache.set(key, url);
      }
      el.innerHTML = '<img src="' + url + '" alt="">';
    }
  }
}
/* 站徽章枚数(供 badgeN 属性,免为数组分配) */
function badgeCountOf(name) {
  if (badgesLines && badgesLines.stations) {
    const l = badgesLines.stations[name];
    if (l && l.length) return l.length;
  }
  return (badgesMap && badgesMap[name]) ? 1 : 0;
}
/* 加载单个图集(缓存+in-flight 去重+并发限流),失败返回 null */
async function badgeSheetOf(url) {
  let sheet = badgesSheets.get(url);
  if (sheet) return sheet === 'bad' ? null : sheet;
  while (badgeInFlight >= BADGE_FETCH_MAX) await new Promise(r => setTimeout(r, 120));
  badgeInFlight++;
  try {
    let p = badgesFetching.get(url);
    if (!p) {
      p = map.loadImage(BADGES_BASE + url) /* MapLibre: 返回 {data: ImageBitmap} */
        .then(img => (img && img.data) ? img.data : 'bad')
        .catch(() => 'bad');
      badgesFetching.set(url, p);
    }
    sheet = await p;
  } finally { badgeInFlight--; }
  badgesSheets.set(url, sheet);
  return sheet === 'bad' ? null : sheet;
}
/* 加载官方 SVG 徽章(Image 光栅化,缓存),失败返回 null */
function badgeSvgOf(url) {
  let p = badgesSvgs.get(url);
  if (p) return p;
  p = new Promise(res => {
    const im = new Image();
    im.crossOrigin = 'anonymous';
    im.onload = () => res(im);
    im.onerror = () => res(null);
    im.src = BADGES_BASE + url;
  });
  badgesSvgs.set(url, p);
  return p;
}
/* 单枚徽章 → 裁剪画布(保持 crop 原始宽高比,如 193×232 的 JR 线路徽章;
   SVG 等比缩放至最长边 160 居中),失败返回 null */
async function badgeCanvas(e) {
  const c = document.createElement('canvas');
  const ctx = c.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  if (e[3]) { /* 图集裁剪 */
    const sheet = await badgeSheetOf(e[2]);
    if (!sheet) return null;
    const [cx, cy, cw, ch] = e[3];
    c.width = cw; c.height = ch;
    ctx.drawImage(sheet, cx, cy, cw, ch, 0, 0, cw, ch);
    return c;
  }
  if (typeof e[2] === 'string' && e[2].endsWith('.svg')) {
    const im = await badgeSvgOf(e[2]);
    if (!im) return null;
    const s = 160 / Math.max(im.naturalWidth, im.naturalHeight);
    const w = Math.max(1, Math.round(im.naturalWidth * s)), h = Math.max(1, Math.round(im.naturalHeight * s));
    c.width = w; c.height = h;
    ctx.drawImage(im, 0, 0, w, h);
    return c;
  }
  return null;
}
/* 站徽章 icon 注册:取前 BADGE_MAX_ONMAP 枚并排合成一张 canvas(间 6px,垂直居中)→ addImage。
   各枚保持原始宽高比;单枚站输出与旧版一致(直接裁剪尺寸)。
   Round4:① 回访快路径 —— 最近被淘汰的图标位图留在 LRU 缓存,直接 addImage 复用,
   免 canvas 重合成、免图集重读(消除回访 0.59–2.01s 的迟到空白);
   ② 回读改 createImageBitmap 异步路径(消除同步 getImageData 的主线程阻塞),
   MapLibre 不接受裸 canvas/OffscreenCanvas,ImageBitmap 可直接 addImage;
   createImageBitmap 不可用/失败(老 WebKit)时 try/catch 回退原 getImageData 路径;
   ③ 完成回调里做一次 cap 收敛 —— 快速平移停下后异步注册继续到达时,
   cap 仍被强制执行(旧版只在 updateBadgeIcons 淘汰,空闲时注册数悬在 cap 之上)。 */
async function badgeEnsureIcon(name, featLine, featOp, key, coords) {
  const k = key || 'bd_' + name;
  if (badgesIcons.has(k) || badgesBusy.has(k) || !map || !badgesMap) return;
  const entries = badgeEntriesOfStation(name, featLine, featOp);
  if (!entries) return;
  if (coords) badgeIconPos.set(k, coords);
  const cached = _badgeLRUTake(k);
  if (cached) { /* 回访快路径:位图仍在 LRU,直接重新注册 */
    try { if (!map.hasImage(k)) map.addImage(k, cached); } catch (e) { badgeEnforceCap(); return; }
    badgesIcons.add(k);
    badgeBitmaps.set(k, cached);
    badgeIconBytes += cached.width * cached.height * 4;
    badgeIconLastUse.set(k, performance.now());
    _badgeStats.cacheHits++;
    _badgeMarkRegistered();
    badgeEnforceCap();
    return;
  }
  badgesBusy.add(k);
  try {
    const picks = entries.slice(0, BADGE_MAX_ONMAP);
    const cs = (await Promise.all(picks.map(badgeCanvas))).filter(Boolean);
    if (!cs.length) return;
    const GAP = cs.length > 1 ? 6 : 0;
    const c = document.createElement('canvas');
    c.width = cs.reduce((a, one) => a + one.width, 0) + GAP * (cs.length - 1);
    c.height = Math.max(...cs.map(one => one.height));
    const ctx = c.getContext('2d');
    let x = 0;
    for (const one of cs) { ctx.drawImage(one, x, (c.height - one.height) / 2); x += one.width + GAP; }
    /* 异步回读:优先 createImageBitmap(canvas) → ImageBitmap;
       不可用/失败(老 WebKit/污染画布)回退同步 ImageData,功能不退化 */
    let img = null;
    if (typeof createImageBitmap === 'function') {
      try { img = await createImageBitmap(c); } catch (e) { img = null; }
    }
    if (!img) img = ctx.getImageData(0, 0, c.width, c.height);
    if (!map.hasImage(k)) map.addImage(k, img);
    badgesIcons.add(k);
    badgeBitmaps.set(k, img);
    badgeIconBytes += c.width * c.height * 4;
    badgeIconLastUse.set(k, performance.now());
    _badgeStats.rebuilds++;
    _badgeMarkRegistered();
  } catch (e) { /* 单个徽章失败不影响整体 */ }
  finally { badgesBusy.delete(k); badgeEnforceCap(); }
}
/* 把「视野内」站的 badgeIcon 写回 GeoJSON 并确保 icon 注册(懒加载:仅放大后按视野补,
   避免全量 4,669 站一次 addImage + 图集风暴拖垮帧率与底图加载)。
   注意:badgeIcon 属性可能已由 addMapLayers 预写(全量),但 icon 未注册 —— 因此
   badgeEnsureIcon 对「属性已有但 image 缺失」的站也必须调用(in-flight 去重保证同一
   图集只下载一次)。移出视野的站不补注册,再移回时 moveend/idle 自动补。 */
function updateBadgeIcons() {
  if (!badgesMap || !map || !map.getSource('stas') || map.getZoom() < BADGES_MIN_ZOOM - 0.5) return;
  const data = staFC;
  if (!data || !data.features) return;
  const b = map.getBounds();
  if (!b) return;
  /* globe 模式下 getBounds 会退化为全世界,导致全量 4,669 站排队注册(限流后东京
     先注册、远处排队到死) —— 改用 viewport 投影(project)过滤:站投影落点
     在画布内才补注册,globe/2D 均准确 */
  const cw = map.getCanvas() ? map.getCanvas().clientWidth : 1280;
  const ch = map.getCanvas() ? map.getCanvas().clientHeight : 800;
  /* Round4:注册口径从「画布外扩 400px」收紧为画布内(0 外扩)——
     ±400px 在 pitch 58° 覆盖 677 站而实际渲染仅 33,单视野即可注册 677 枚,
     是注册数冲到 3,339 / cap 失效 10 倍的主因;画布口径 + 淘汰侧渲染集保护
     使注册集 ≈ 渲染集。边缘刚出画布的站随下一帧 moveend(200ms 防抖)补注册。 */
  let changed = false;
  const seen = new Set(); /* 同站多 feature:仅第一个挂 icon(预写/历史 setData 可能漏挂或多挂) */
  const nowT = performance.now();
  for (const f of data.features) {
    const p = f.properties || {};
    const nm = p.station;
    if (!nm) continue;
    const key = badgeKeyOfFeature(nm, p.line, p.op);
    const dk = (key && key !== nm) ? key : nm;   /* 同名跨城站:按限定键区分 icon 与去重 */
    const ent = badgeEntriesOfStation(nm, p.line, p.op);
    if (!ent || !ent.length) {
      if (p.badgeIcon || p.fbBadge) { delete p.badgeIcon; delete p.badgeN; delete p.fbBadge; changed = true; }
      continue;
    }
    if (seen.has(dk)) { /* 同站后续 feature:清掉可能残留的 icon 属性(旧版数据/热更新) */
      if (p.badgeIcon || p.fbBadge) { delete p.badgeIcon; delete p.badgeN; delete p.fbBadge; changed = true; }
      continue;
    }
    seen.add(dk);
    /* 稳态快速通道:属性已写且 icon 已注册 → 刷新 LRU 访问时间后跳过。
       此前 project 在最前,z13+ 驻留时每 200ms 对 ~4k 站全量投影(常驻 ~2% CPU),
       现在稳态只剩属性字符串比较,零投影 */
    if (p.badgeIcon && badgesIcons.has(p.badgeIcon)) { badgeIconLastUse.set(p.badgeIcon, nowT); continue; }
    const g = f.geometry && f.geometry.coordinates;
    if (!g) continue;
    let pt = null;
    try { pt = map.project(g); } catch (e) {}
    if (!pt || pt.x < 0 || pt.x > cw || pt.y < 0 || pt.y > ch) continue;
    if (!p.badgeIcon) {
      p.badgeIcon = 'bd_' + dk; p.badgeN = ent.length;
      delete p.fbBadge; /* 从兜底色圆升级为专属徽章(addMapLayers 预写时 map 未就绪的场景) */
      changed = true;
    }
    badgeEnsureIcon(nm, p.line, p.op, p.badgeIcon, g); /* 属性已有但 image 未注册时同样补注册(内部去重,不重复下载);coords 供淘汰在屏判定 */
  }
  if (changed) map.getSource('stas').setData(data);
  badgeEnforceCap(); /* 注册侧收敛:cap 是硬上限(异步回调完成时还会再收敛一次) */
}
function badgesBindView() {
  if (!map) return;
  /* 防抖 200ms:平移/缩放连发 moveend+zoomend+idle,每次都全量扫 staFC(8.5k 站 project 投影)
     并可能整源 setData 重切片 —— 连续拖动时合并为停下后一次 */
  let t = 0;
  const run = () => { clearTimeout(t); t = setTimeout(updateBadgeIcons, 200); };
  map.on('moveend', run);
  map.on('zoomend', run);
  map.on('idle', () => { if (map.getZoom() >= BADGES_MIN_ZOOM) run(); badgeEnforceCap(); /* 空闲收敛:空闲期也强制 cap */ });
  /* 探针:统计徽章键缺图事件(回归口径:不应异常增长;正常压力下的瞬时缺图见 REPORT) */
  map.on('styleimagemissing', (e) => { if (e && typeof e.id === 'string' && e.id.indexOf('bd_') === 0) _badgeStats.missing++; });
}
/* 徽章开关(设置面板 swBadge):默认开;关闭时隐藏徽章层与兜底色圆层,仅保留白心环点 */
function applyBadgeVisible(v) {
  if (!map) return;
  if (map.getLayer('stas-badge')) map.setLayoutProperty('stas-badge', 'visibility', v ? 'visible' : 'none');
  if (map.getLayer('stas-fb-dot')) map.setLayoutProperty('stas-fb-dot', 'visibility', v ? 'visible' : 'none');
}
/* 车站抽屉顶部徽章条:该站全部线路徽章完整排列(不限地图上的 3 枚上限),
   每枚 title=「线路名 站码」;无徽章数据时整条隐藏。数据未就绪时等加载完再渲染。 */
async function renderStationBadges(name, featLine, featOp) {
  const box = $('shBadges');
  if (!box) return;
  if (!badgesMap) {
    loadBadgesMap().then(() => { if (sheetStation === name && $('sheet').classList.contains('open')) renderStationBadges(name, sheetLine, sheetOp); });
    return;
  }
  const entries = badgeEntriesOfStation(name, featLine, featOp);
  if (!entries || !entries.length) { box.hidden = true; box.innerHTML = ''; return; }
  box.hidden = false;
  box.innerHTML = '';
  const pairs = (await Promise.all(entries.map(async e => {
    try { const c = await badgeCanvas(e); return c ? [e, c] : null; } catch (_) { return null; }
  }))).filter(Boolean);
  /* await 期间抽屉可能已关闭或切到别的站:双条件校验,过期渲染直接丢弃 */
  if (sheetStation !== name || !$('sheet').classList.contains('open')) return;
  if (!pairs.length) { box.hidden = true; return; }
  box.innerHTML = pairs.map(([e, c]) => {
    const tip = (e[0] ? e[0] + ' ' : '') + (e[1] || '');
    return '<img alt="' + esc(tip) + '" title="' + esc(tip) + '" draggable="false" src="' + c.toDataURL() + '">';
  }).join('');
  /* 切站重置横滚;徽章超宽时挂 has-more 显示右缘渐隐(滑到底自动收起) */
  box.scrollLeft = 0;
  const more = () => box.classList.toggle('has-more', box.scrollWidth > box.clientWidth + 4 && box.scrollLeft + box.clientWidth < box.scrollWidth - 4);
  box.onscroll = more;
  requestAnimationFrame(more);
}

/* 站房三件套以 URL 交给 MapLibre:GeoJSON 的下载/JSON.parse/瓦片化都在 worker 完成,
   主线程不再保留 14MB 原始 FeatureCollection(旧实现解析后常驻,是城市级堆峰来源之一)。
   detailWanted:只有真正需要(放大到 z≥11.5 或用户打开开关)才建源,保持懒加载语义。 */
const DETAIL_URLS = {
  pl: 'https://jr-static.suki.ing/data/station_platforms.geojson',
  fp: 'https://jr-static.suki.ing/data/station_overall_footprints.geojson',
  ent: 'https://jr-static.suki.ing/data/station_entrances.geojson',
};
let detailWanted = false;
/* 详情三源是 URL 交给 MapLibre worker 拉的:中转/弱网偶发单源失败时图层整层空白,
   按「源 URL 命中错误 → 退避重加源与图层」自愈,每源最多 3 次,成功加载后清零。 */
const detailRetry = {}, detailRetryTimer = {}, detailErrAt = {};
let detailErrBound = false;
function detailSrcOfUrl(url) {
  if (!url) return '';
  for (const id in DETAIL_URLS) if (url.indexOf(DETAIL_URLS[id]) >= 0) return id;
  return '';
}
function bindDetailErrorRetry() {
  if (detailErrBound || !map) return;
  detailErrBound = true;
  map.on('error', function (e) {
    const id = detailSrcOfUrl(e && e.error && e.error.url);
    if (!id || !detailWanted) return;
    const now = Date.now();
    if (now - (detailErrAt[id] || 0) < 800) return;   /* 同一次失败的多条 error 只算一次 */
    detailErrAt[id] = now;
    if (detailRetryTimer[id]) return;
    const n = (detailRetry[id] || 0) + 1;
    detailRetry[id] = n;
    if (n > 3) return;
    detailRetryTimer[id] = setTimeout(function () {
      detailRetryTimer[id] = 0;
      reAddDetailSource(id);
    }, 1000 * Math.pow(2, n - 1));
  });
  /* 不再用 sourcedata 复位计数:失败源同样报 isSourceLoaded,复位会让重试不封顶
     (404 实测每轮失败后计数回到 0,反复重下)。每源每会话最多 3 次,成功与否都到此为止。 */
}
function reAddDetailSource(id) {
  if (!map || !detailWanted || !map.getSource(id)) return;
  const layers = { pl: ['pl-fill', 'pl-line'], fp: ['fp-fill', 'fp-line'], ent: ['ent'] }[id] || [];
  for (const l of layers) if (map.getLayer(l)) map.removeLayer(l);
  map.removeSource(id);
  addDetailLayers();
}
function addDetailLayers() {
  if (!map || !detailWanted) return;
  if (!map.isStyleLoaded()) { setTimeout(addDetailLayers, 600); return; }
  /* ── 站台层(platform):OSM railway=platform 站台面/线,黄色;地铁站无地面站房时的范围表示 ── */
  if (!map.getSource('pl')) {
    map.addSource('pl', { type: 'geojson', data: DETAIL_URLS.pl });
    map.addLayer({ id: 'pl-fill', type: 'fill', source: 'pl', paint: {
      'fill-color': '#f2c200', 'fill-opacity': 0.32 } });
    map.addLayer({ id: 'pl-line', type: 'line', source: 'pl', paint: {
      'line-color': '#f2c200', 'line-width': 0.9, 'line-opacity': 0.85 } });
    /* 站台面/线共约 1.1 万要素,低 zoom 无视觉意义(不足 1px)却每帧参与填充;
       列车层连续重绘意味着全图层每帧都重画,限定 z13 起渲染对全部设备都是纯收益(原仅 PERF_LOW) */
    try { map.setLayerZoomRange('pl-fill', 13, 22); map.setLayerZoomRange('pl-line', 13, 22); } catch (e) {}
  }
  /* ── 车站整体轮廓层(footprint):站房轮廓+站台面按站合并(unary_union),按线路代表色渲染 ── */
  if (!map.getSource('fp')) {
    map.addSource('fp', { type: 'geojson', data: DETAIL_URLS.fp });
    map.addLayer({ id: 'fp-fill', type: 'fill', source: 'fp', paint: {
      'fill-color': ['get', 'color'], 'fill-opacity': 0.4 } });
    map.addLayer({ id: 'fp-line', type: 'line', source: 'fp', paint: {
      'line-color': ['get', 'color'], 'line-width': 1.1, 'line-opacity': 0.85 } });
    /* 6,795 个站房轮廓面同理,低 zoom 不可辨,限定 z12 起渲染(原仅 PERF_LOW) */
    try { map.setLayerZoomRange('fp-fill', 12, 22); map.setLayerZoomRange('fp-line', 12, 22); } catch (e) {}
    if (typeof fpVisible === 'function') fpVisible(fpEnabled);
  }
  /* ── 出入口层:重绘的橙色方框箭头图标(原创), zoom>=16(画面只剩车站)才显示 ──
     1.9 万要素在 z<16 完全不可见,却会和 pl/fp 一起在 worker 里解析:移动端首次建源实测
     堆锋 757MB。改为到达 z15.5 再建源,低倍率浏览不给堆峰添一份。 */
  if (!map.getSource('ent') && map.getZoom() >= 15.5) addEntSource();
  bindEntZoom();
  bindDetailErrorRetry();
}

let entZoomBound = false;
function bindEntZoom() {
  if (entZoomBound || !map) return;
  entZoomBound = true;
  map.on('zoomend', function () {
    if (detailWanted && map.getZoom() >= 15.5) addEntSource();
  });
}

function addEntSource() {
  if (!map || !detailWanted || map.getSource('ent')) return;
  map.addSource('ent', { type: 'geojson', data: DETAIL_URLS.ent });
  const addEntLayer = function () {
    if (map.getLayer('ent')) return;
    map.addLayer({ id: 'ent', type: 'symbol', source: 'ent', minzoom: 16, layout: {
      'icon-image': 'exit-sign', 'icon-size': 0.32, 'icon-allow-overlap': false, 'icon-anchor': 'center' } });
    if (typeof entVisible === 'function') entVisible(entEnabled);
  };
  if (map.hasImage('exit-sign')) { addEntLayer(); }
  else {
    const im = new Image();
    im.onload = function () { if (!map.hasImage('exit-sign')) map.addImage('exit-sign', im); addEntLayer(); };
    im.onerror = function () {};
    im.src = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAGAAAABgCAYAAADimHc4AAAFLUlEQVR4nO2dz08bRxTH3yLXpsovRaHtJYf20N+pUlW2E0iiGLdV/4f0EAwhiXrJL6LkAm3JhSSQH01/kKYh7aGVqv5W7wapCQS85Neh5/4BaQOEYFCB6aH2MjOeWXbt2Z018z7SSOwufm/8fftmnndXOxb5/T1A9BEjhOjug9HEQHEAkkf+6FVqMILYl/f0qLJlLf/2bs1GTBBdRq3BsJZ/faeqDyaP3jRWdBn2pd2+g1FVANzEty/t7vZtsM5IHr15RnbMbxCs5V/e9u742C2h8PbFXWtedBnJY7eEwbAv7vIUCGvJYwBSAvELBgvPkxIEouAhCNbSz9nVjR8fZcQvXGhB4SWkjo8ygShcaHENQoMHgyi+D3h9eP14rKWfWqUHUyfGWPEHmlF8j6ROjLGZMNAszARr6ceM2EDXbVb8/p0ovk9SXbfZIPTvrAjCqkNQ6YMofhV40c1a/GFvxc70yXHn7J84vwPFr5H0yXEnEybO72CyoCIDaPER9fD6NgAhwDSKiXPp7orj2Hy3iXNpdhShjnmaA5DgsBa/3+NspE8VVsb+sykc+xWTPlVYmQvOpnoAPFZBSHDIb8jgnbJgKenbQACAAED6tO0MP+N9ye7yfmzq2nhf0hnW06ftXgKyDMCzPxwIwQBoBctQ/WjLgNi+Uefvxe9aAvcXSXRlAC2+aNskhA9mBfmw1lPvj4k7sm8U/v22OTC/UYTgHKCfaFVBplVfmAH6wQzQCWaAfkKvgtww7VF5ErlLEYYFwOghKL6/oLsLAEDfE6YJ8h6pG2Heq4VSEMK+R8x9X2MzoEy8zdbq3+gMKBNvszEDdBPPTUI8Nxm6XyxDOeK5SVgYeisUX3gxTkKi/U5ovnAOkJBov4NzgG4SHXcD91GXv4QTB+4F2w/aV8ddWPjqzWCMkzq7FJHovB9SRzi/B+7BwrXt6g0TAjHRV9ZVi+ivgeSUgz+vMBAE6mgSbtR09vM0dt7HSVg3jQcfKLNVNxkQNRoPPsAM0Mn81TeU2KmrKigqzA9uU2OIkJXH05n9ATbX/ri0oqovXSPFwW3Kvj8BzADPFL94Xb3RevshVvz8NQAAePqDP8PoTYVf5RACsWAsB4sKQbwGMTDxS9RVBoRN8bNXg3WAZaicwMUvgRkgoPjpK+E4wotxlcyFJT5gGcowd+Xl8J3iHPA/WsQvYXwGzH3yUug+HUzPAK3ilzA2A+YuvxiaLymE4INZOsEHsyKAsUNQJMAM0A9mgE4wA/SDVZBGtFRBswMv+Nq/1tEyB8z2Pw/ru/5ito1E5y1JY0XniFYVZBqReyrCNLAM1Y8107fV2cgMPnRe3jpyuAnfHa2YzOBD593RI4eb8N3RUQDfHa2Lkr5MBowc2uIsr5G5+rd0uT7EP7SetM7uy9liFgQDpavrHJD58h/MAgW46dhACAG6DXduZlb54Y9j899ohjs399DHhBlAB6H12iPMghqg9eNPbgDRKkrlxhuR/R82aas4eQX/Y02feU4evevTzJpXwx2b8MeZR1qvTzPiD3dsEq4l6ToJ8x/ijSJivIoPAGBN9z67usGhGTYT2jdiJkhoHZphxW/f6LqesDXlIQAAAFkuCAAAeQyEQ5YTHgAgv4r4AADW1MfPeHdy47Fwncl8boOxgcjeeCwclvO5Dd7WlPcTAMqpdMFPE4IhEx3Au/BlrKmPmqrrxNezuOoqR75tvS/xAWoIAI3JwahGdBpr6sMtqvoCAADZb56s+WDk96+rSXQa5QFA/PEfOjCukRTL4vIAAAAASUVORK5CYII=';
  }
}

/* 站点圆点线路色(白心+线路色环):环色取 feature 的 dotColor(站首条线路官方色,
   writeBadgeProps 一次写全);深色底图用提亮变体 dotColorDk(向白混合 30%),主题切换时
   applyStationDotTheme 整层换表达式。表达式 data-driven:渲染期 GPU 直读属性,零逐点 JS */
function stationDotRingExpr() {
  return resolvedTheme() === 'light'
    ? ['coalesce', ['get', 'dotColor'], '#5b6572']
    : ['coalesce', ['get', 'dotColorDk'], '#8a93a3'];
}
function applyStationDotTheme() {
  if (!map) return;
  try {
    if (map.getLayer('stas')) map.setPaintProperty('stas', 'circle-stroke-color', stationDotRingExpr());
    if (map.getLayer('stas-fb-dot')) map.setPaintProperty('stas-fb-dot', 'circle-stroke-color', stationDotRingExpr());
  } catch (e) {}
}
/* hex 色提亮:向白色混合比例 k(深色底图站点圆环保持可辨) */
function lightenHex(hex, k) {
  const m = /^#?([0-9a-fA-F]{6})$/.exec(hex || '');
  if (!m) return '#8a93a3';
  const n = parseInt(m[1], 16);
  const r = Math.round(((n >> 16) & 255) * (1 - k) + 255 * k);
  const g = Math.round(((n >> 8) & 255) * (1 - k) + 255 * k);
  const b = Math.round((n & 255) * (1 - k) + 255 * k);
  return '#' + ((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1);
}
function addMapLayers() {
  addDetailLayers(); /* 站台/站房/出入口层:数据未到位时内部守卫自动跳过,懒加载到位后可再调 */
  map.addSource('segs', { type: 'geojson', data: segFC });
  map.addLayer({ id: 'segs-glow', type: 'line', source: 'segs', paint: {
    'line-color': ['get', 'color'], 'line-width': ['interpolate', ['exponential', 1.6], ['zoom'], 2, 2.2, 9, 5, 14, 9],
    'line-opacity': 0.16, 'line-blur': 2.5 } });
  if (PERF_LOW) { /* 老旧设备降载:轨道光晕高斯模糊收窄(4729 段的模糊是静态帧 GPU 填充大头),保留微光但成本大降 */
    try { map.setPaintProperty('segs-glow', 'line-blur', 0.8); } catch (e) {}
  }
  map.addLayer({ id: 'segs', type: 'line', source: 'segs', paint: {
    'line-color': ['get', 'color'], 'line-width': ['interpolate', ['exponential', 1.6], ['zoom'], 2, 0.7, 9, 1.7, 14, 3.6],
    'line-opacity': 0.92 } });
  if (!map.getSource('stas')) {
    /* 站徽章属性注入 + 无徽章站线路色标记(一次写全,静态属性):
       ① 有专属徽章的站(map.json/lines.json):第一个 feature 写 badgeIcon(图标键)+badgeN(枚数,
          供层的 icon-size/淡入分级表达式);同站多 feature(stations3d 每站每线一个点)只写第一个,
          其余不挂 icon —— 否则同一合成图在同名坐标重复渲染 N 次,符号碰撞白算;
          badgesMap 未就绪时等 loadBadgesMap 完成再写(避免整站误判为无徽章)。
       ② 无专属徽章的站(约 3,500 站,JR 地方线等):第一个 feature 写 fbBadge=1+fbColor(该站
          首条线路官方色)——stas-fb-dot 层据此画「白心+线路色环」,与专属徽章同 z13 淡入,
          全站皆有线路色标记(对齐 DokoRail 全站徽章观感);updateBadgeIcons 补写时同步清 fbBadge
       ③ 全站(含①②)写 dotColor/dotColorDk(站首条线路色;多线路共用站取首条线路,与 fbColor
          同口径)——stas/stas-fb-dot 圆层据此画「白心+线路色环」;一次写全的静态属性,
          渲染期零逐点 JS */
    const writeBadgeProps = () => {
      if (!staFC || !staFC.features) return;
      const lineColorQ = new Map();
      /* 站名 → 所接轨道段 [[段线路名, 段色, official], …](含 station_map 官方补缺段;
         补缺段后 push=后绘制=视觉在上,其线路名带括号变体如「中央線（快速）」) */
      const segEndList = new Map();
      if (segFC && segFC.features) for (const g of segFC.features) {
        const p = g.properties;
        if (p && p.line && p.color) {
          if (!lineColorQ.has(p.line)) lineColorQ.set(p.line, p.color);
          for (let i = 0; i < 2; i++) {
            const nm2 = i ? p.to : p.from;
            if (!nm2) continue;
            let a = segEndList.get(nm2);
            if (!a) { a = []; segEndList.set(nm2, a); }
            a.push([p.line, p.color, p.official === 1]);
          }
        }
      }
      /* 本站所接段色:线路族匹配(同名多色段消歧);优先 official 补缺段,同级取线路名
         更短者(「中央線（快速）」比「中央線・総武線（各駅停車）」更贴合要素线路名) */
      const segColorAt = (nm, L) => {
        const a = segEndList.get(nm);
        if (!a) return null;
        let cand = null;
        for (let i = a.length - 1; i >= 0; i--) {
          const sl = a[i][0];
          if (!sl || !badgeFamilyHit(sl, L)) continue;
          if (!cand) { cand = a[i]; continue; }
          if ((a[i][2] && !cand[2]) || (a[i][2] === cand[2] && sl.length < cand[0].length)) cand = a[i];
        }
        return cand && cand[1];
      };
      const seen = new Set();
      const dotOf = new Map(); /* 站级点色:站首条线路色(与 fbColor 同口径;多线路共用站取首条) */
      for (const f of staFC.features) {
        const p = f.properties || {};
        const nm = p.station;
        if (!nm) continue;
        const key = badgeKeyOfFeature(nm, p.line, p.op);
        const dk = (key && key !== nm) ? key : nm;   /* 同名跨城站按限定键区分(神戸大倉山与東京大倉山不同图标) */
        if (seen.has(dk)) continue;
        seen.add(dk);
        dotOf.set(dk, segColorAt(nm, p.line) || lineColorQ.get(p.line) || '#5b6572');
        const ent = badgeEntriesOfStation(nm, p.line, p.op);
        if (ent && ent.length) {
          p.badgeIcon = 'bd_' + dk;
          p.badgeN = ent.length;
        } else if (!p.badgeIcon) {
          p.fbBadge = 1;
          p.fbColor = lineColorQ.get(p.line) || '#5b6572';
        }
      }
      /* 站点圆点线路色属性(③):一次写全;同站后续 feature 也写同色(重叠点防顶层露杂色)。
         属性静态写入后由图层表达式直读,渲染期无逐点 JS 开销 */
      for (const f of staFC.features) {
        const p = f.properties || {};
        const nm = p.station;
        if (!nm) continue;
        const key = badgeKeyOfFeature(nm, p.line, p.op);
        const dk = (key && key !== nm) ? key : nm;
        const c = dotOf.get(dk) || segColorAt(nm, p.line) || lineColorQ.get(p.line) || '#5b6572';
        p.dotColor = c;
        p.dotColorDk = lightenHex(c, 0.3);
      }
      if (map.getSource('stas')) map.getSource('stas').setData(staFC);
    };
    /* 徽章属性写入等 badges 与 station_map 双就绪:限定键(同名跨城站消歧,如神戸大倉山/東京大倉山)
       依赖 stationMap.stations;station_map 延后加载后,未就绪时写入会退化为按普通站名匹配 */
    const badgesWait = (badgesMap || badgesLines) ? Promise.resolve() : loadBadgesMap();
    Promise.all([badgesWait, stationMapPromise || Promise.resolve()])
      .then(() => writeBadgeProps()).catch(() => writeBadgeProps());
    map.addSource('stas', { type: 'geojson', data: staFC });
    /* 站点圆点 = 白心 + 线路色环(dotColor 由 writeBadgeProps 静态写全;深色底图自动用
       提亮变体 dotColorDk,见 stationDotRingExpr/applyStationDotTheme)。半径不变;
       不透明度 0.55→0.8 使线路色可辨;描边 0.4 黑→线路色环随半径同比放大 */
    map.addLayer({ id: 'stas', type: 'circle', source: 'stas', minzoom: 7, paint: {
      'circle-radius': ['interpolate', ['exponential', 1.5], ['zoom'], 3, 1, 9, 1.8, 13, 3.2],
      'circle-color': '#f5f7fa', 'circle-opacity': 0.8,
      'circle-stroke-color': stationDotRingExpr(),
      'circle-stroke-width': ['interpolate', ['exponential', 1.5], ['zoom'], 3, 0.5, 9, 0.9, 13, 1.5] } });
    map.addLayer({ id: 'stas-label', type: 'symbol', source: 'stas', minzoom: 9.5, layout: {
      'text-field': ['get', 'station'], 'text-size': ['interpolate', ['linear'], ['zoom'], 9.5, 9.5, 14, 13],
      'text-font': ['Noto Sans Regular'], 'text-offset': [0, 0.85], 'text-anchor': 'top', 'text-allow-overlap': false, 'text-optional': true },
      paint: { 'text-color': '#a7b4ca', 'text-halo-color': 'rgba(6,8,14,0.9)', 'text-halo-width': 1.3 } });
    map.addLayer(trainShaderLayer, 'stas-label');
    /* ── 车站徽章层(DokoRail 迁移):放大到 z13 才显示,三级兜底 ──
       专属徽章(图集裁剪注册为 MapLibre icon) → 线路符号 → 文字徽章(站名+线路色)。
       徽章数据 data/badges/map.json 按站名映射 {code,url,crop},图集从 jr-static 拉取;
       z13 以下只显示白心线路色点(stas 层),放大后徽章淡入 —— 与 DokoRail zooms.body=13 一致。 */
    map.addLayer({ id: 'stas-badge', type: 'symbol', source: 'stas', minzoom: 13, layout: {
      'icon-image': ['get', 'badgeIcon'],
      /* 自适应尺寸:z13 刚出徽章时小小一个(能看一条线几站)→ 随放大渐大 → z19 聚焦车站相对最大。
         多枚并排站按枚数微缩(2 枚 ×0.92 / 3 枚 ×0.85 / ≥4 枚 ×0.78)——合成图宽度随枚数倍增,
         不微缩的话密集城区(新宿/東京一屏数枚)糊成一片;单枚站保持原值不变。
         ★ 表达式限制:MapLibre 每个表达式只允许一个 zoom 驱动的 interpolate/step ——
         match 各分支嵌 interpolate 的写法整条被拒(徽章全部回退默认尺寸 1,大如路牌)。
         改为「单一 zoom interpolate × 各档 stop 输出 match 系数」,视觉等价:
         z13: 1/0.92/0.85/0.78 × 0.12,z15 × 0.20,z17 × 0.34,z19 × 0.50 */
      'icon-size': ['interpolate', ['linear'], ['zoom'],
        13, ['*', 0.12, ['match', ['coalesce', ['get', 'badgeN'], 1], 1, 1, 2, 0.92, 3, 0.85, 0.78]],
        15, ['*', 0.20, ['match', ['coalesce', ['get', 'badgeN'], 1], 1, 1, 2, 0.92, 3, 0.85, 0.78]],
        17, ['*', 0.34, ['match', ['coalesce', ['get', 'badgeN'], 1], 1, 1, 2, 0.92, 3, 0.85, 0.78]],
        19, ['*', 0.50, ['match', ['coalesce', ['get', 'badgeN'], 1], 1, 1, 2, 0.92, 3, 0.85, 0.78]]],
      'icon-allow-overlap': true, 'icon-ignore-placement': true, 'icon-anchor': 'center', 'icon-optional': true },
      /* 密度分级(对齐 DokoRail zooms.lines4=13/lines7=15 的思路):≥4 枚的大站推迟到 z14 才淡入,
         z13 全景时大城市中心几十个多线站不糊屏;1–3 枚保持 z13 淡入。
         同上单一 interpolate 限制:stop 输出用 case 系数(非 zoom 表达式,合法) */
      paint: { 'icon-opacity': ['interpolate', ['linear'], ['zoom'],
        13, 0,
        13.6, ['case', ['>=', ['coalesce', ['get', 'badgeN'], 1], 4], 0, 1],
        14, ['case', ['>=', ['coalesce', ['get', 'badgeN'], 1], 4], 0, 1],
        14.6, 1] } });
    if (!map.getLayer('trains-gl')) map.addLayer(trainShaderLayer, 'stas-badge'); /* 同一 GL 层只加一次:重复 addLayer 会抛 already exists 错误事件 */
    /* ── 无专属徽章站兜底:白心+线路色环(该站首条线路官方色,属性 fbBadge/dotColor 由
       writeBadgeProps 静态写入)。DokoRail 徽章数据对 JR 四社仅覆盖约 30%(都市圈),其余
       约 3,500 站在原站走文字徽章兜底;我们以线路色环对齐「全站皆有徽章」的观感,
       与专属徽章同 z13 淡入、比例同步放大,零 ImageData/零网络(矢量圆)。半径不变,
       环宽≈半径 28%(原白描边反转为线路色环) ── */
    map.addLayer({ id: 'stas-fb-dot', type: 'circle', source: 'stas', minzoom: 13,
      filter: ['==', ['get', 'fbBadge'], 1], paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 13, 6, 15, 9, 17, 14, 19, 22],
        'circle-color': '#f5f7fa',
        'circle-stroke-color': stationDotRingExpr(),
        'circle-stroke-width': ['interpolate', ['linear'], ['zoom'], 13, 1.7, 15, 2.5, 17, 3.9, 19, 6.2],
        'circle-opacity': ['interpolate', ['linear'], ['zoom'], 13, 0, 13.6, 0.96] } });
  }
  // 高亮层(仅首次创建,避免每帧重复 addSource/addLayer)
  if (!map.getSource('hl')) {
    map.addSource('hl', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    map.addLayer({ id: 'hl-line', type: 'line', source: 'hl', layout: { 'line-cap': 'round' }, paint: {
      'line-color': ['get', 'color'], 'line-width': ['interpolate', ['exponential', 1.6], ['zoom'], 2, 2, 9, 4.5, 14, 8],
      'line-opacity': 0.28, 'line-blur': 1.5 } });
    map.addLayer({ id: 'hl-core', type: 'line', source: 'hl', layout: { 'line-cap': 'round' }, paint: {
      'line-color': ['get', 'color'], 'line-width': ['interpolate', ['exponential', 1.6], ['zoom'], 2, 1, 9, 2.2, 14, 4],
      'line-opacity': 0.98 } });
  }
  if (!map.getSource('hl-sta')) {
    map.addSource('hl-sta', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    map.addLayer({ id: 'hl-sta', type: 'circle', source: 'hl-sta', paint: {
      'circle-radius': ['interpolate', ['exponential', 1.5], ['zoom'], 3, 7, 10, 10, 14, 14],
      'circle-color': '#ffffff', 'circle-opacity': 0.25, 'circle-stroke-color': '#6ee7f7', 'circle-stroke-width': 2 } });
  }
}

/* ---------------- ORM 线位图层(OpenRailwayMap 风格全量轨道线位) ----------------
   数据: data/orm_tracks.geojson — OSM railway=* 轨道折线(干线/支线/侧线/货运/私铁/路面电车/单轨/缆索等),
   properties={color, line, kind, op}; 颜色 = OSM 线路关系色 ∪ 官方线路色表 ∪ 轨道类型兜底。
   异步加载(启动后与索引构建并行),不参与进度条、不阻塞 dataReady;图层插在官方轨道层(segs)之下。
   与官方简易轨道层互斥:swOrm(详细股道)开启时隐藏 segs/segs-glow 并显示本图层,关闭时恢复。 */
let ormLoaded = false, ormFetching = false;
/* ORM 44MB 拆两片(CF Pages 单文件上限)。数据以 URL 交给 MapLibre:下载/JSON.parse/
   geojson-vt 瓦片化全部在 worker,主线程不再保留 44MB 原始 FeatureCollection
   (旧实现 = 城市级 900MB 堆峰的最大来源)。两片各建同款图层,绘制顺序相邻。 */
const ORM_URLS = [
  'https://jr-static.suki.ing/data/orm_tracks.0.geojson',
  'https://jr-static.suki.ing/data/orm_tracks.1.geojson',
];
function addOrmLayer() {
  if (!map || map.getLayer('orm0')) return;
  const before = map.getLayer('segs-glow') ? 'segs-glow' : undefined;
  ORM_URLS.forEach((url, i) => {
    const id = 'orm' + i;
    if (!map.getSource(id)) {
      map.addSource(id, { type: 'geojson', data: url });
      map.addLayer({ id, type: 'line', source: id, layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: {
        'line-color': ['get', 'color'],
        'line-width': ['interpolate', ['exponential', 1.6], ['zoom'], 2, 0.32, 9, 0.85, 14, 1.9],
        'line-opacity': 0.8 } }, before);
    }
    try { map.setLayoutProperty(id, 'visibility', 'none'); } catch (e) {}
  });
  /* 两片瓦片就位后再切走简易轨道 —— 否则下载/解析期间轨道层被隐藏 = 轨道短暂消失 */
  const got = new Set();
  const onSrc = e => {
    if ((e.sourceId === 'orm0' || e.sourceId === 'orm1') && e.isSourceLoaded) {
      got.add(e.sourceId);
      /* 两片都真正就位才隐藏简易轨道;若 ORM 加载失败则保持 segs,避免轨道整层消失 */
      if (got.size >= 2) { map.off('sourcedata', onSrc); ormLoaded = true; ormFetching = false; applyTrackMode(); }
    }
  };
  map.on('sourcedata', onSrc);
}
function fetchOrmTracks() {
  if (ormLoaded || ormFetching) return;
  ormFetching = true;
  addOrmLayer();
  fetchPlatTrackIndex(); /* 几何源 A 案小索引(~1MB)随 ORM 按需拉 */
}

/* ---------------- 重数据懒加载(性能优化,2026-10-24/25) ----------------
   ORM 全量股道(44MB)、站房三件套(轮廓/出入口/站台,14MB)与站台编号表(platform_map,
   3.3MB)不再在启动时无条件下载:
   - 数据每次刷新(ETag 变)后,老用户也要全量重下 —— 启动即 ~90MB 下载 + 连续大 JSON.parse
     主线程冻结 + IDB 重写,是「启动后一段时间卡死」的主因;
   - platform_map 只服务列车详情 Plat. 徽章与车站信息站台参考,为 null 本就优雅降级,
     改为打开列车详情/车站指南时才拉,启动与全国浏览全程不下载;
   - ORM/站房只在两种情况下拉:① 首次放大到城市级视野(z≥11.5,此缩放以下简易轨道层足够)
     —— 且延后 3s 并复验缩放,让 ~100ms 级的 JSON.parse/IDB 写避开缩放刚结束的交互窗口;
     ② 用户打开对应开关。开关打开但数据未到时显示简易轨道,数据到位后无缝切换。
   全国俯瞰用户(多数访问)从此不再下载这 58MB。 */
let lazyHeavyBound = false, stationDetailFetched = false, platmapP = null;
/* platform_map(3.3MB)按需拉:只有列车详情/车站指南真正要用站台号时才取,
   复位索引并在数据到达后回填已打开的详情行与指南页;失败不锁死,下次再试。 */
function fetchPlatmap() {
  if (PLATMAP) return Promise.resolve(PLATMAP);
  if (platmapP) return platmapP;
  platmapP = fetchJSONWithCache('https://jr-static.suki.ing/data/platform_map.json', '', 11)
    .then(j => { PLATMAP = (j && j.t) ? j : null; })
    .catch(() => { PLATMAP = null; })
    .then(() => {
      if (!PLATMAP) { platmapP = null; return null; }
      _platIdx = null; _platIdxP = null;
      refreshPlatConsumers();
      return PLATMAP;
    });
  return platmapP;
}
function fetchStationDetailData() {
  if (stationDetailFetched) return;
  stationDetailFetched = true;
  detailWanted = true;
  addDetailLayers(); /* 建源即返回;数据由 MapLibre worker 拉取/解析,不占主线程 */
}
/* 几何源 A 案:(站,线路)→站内股道中心线小索引(~1MB,离线自 ORM 推导,见
   .cdp/build_plat_track_index.js)。随 ORM 按需拉;缺失/未到时身份约束腿源优雅降级
   为现有简化腿,不影响主路径。到达后 bump epoch 让腿缓存惰性重算。 */
let PLATTRACK = null, platTrackP = null;
function fetchPlatTrackIndex() {
  if (PLATTRACK) return Promise.resolve(PLATTRACK);
  if (platTrackP) return platTrackP;
  platTrackP = fetchJSONWithCache('https://jr-static.suki.ing/data/plat_track_index.json', '', 11)
    .then(j => {
      PLATTRACK = (j && j.st) ? j : null;
      if (PLATTRACK) window.__t3dLegInvalidate();
      return PLATTRACK;
    })
    .catch(() => { PLATTRACK = null; })
    .then(() => { if (!PLATTRACK) platTrackP = null; return PLATTRACK; });
  return platTrackP;
}
function bindLazyHeavyData() {
  if (lazyHeavyBound || !map) return;
  lazyHeavyBound = true;
  /* 延迟执行体:启动未完成则自续 2s 重试(深链场景),完成后校验缩放再拉重数据 */
  const deferredFetch = () => {
    if (!dataReady) { setTimeout(deferredFetch, 2000); return; }
    if (map.getZoom() < 11.5) return;
    if (ormEnabled && !ormLoaded) fetchOrmTracks();
    fetchStationDetailData();
  };
  const maybeFetch = () => {
    if (map.getZoom() < 11.5) return;
    /* 缩放刚结束时用户往往继续交互:延后 3s(并复验)再触发 44MB+14MB 的
       下载/解析(各 ~100ms 主线程),把冻结挪出交互窗口;多条链幂等无害 */
    setTimeout(deferredFetch, 3000);
  };
  map.on('zoomend', maybeFetch);
  /* 深链直达高倍率(jumpTo 不一定触发 zoomend 语义):启动后立即检查一次 */
  setTimeout(maybeFetch, 800);
}

/* ---------------- 渲染循环 ---------------- */
let lastActiveN = -1, lastFpsSec = -1;
/* 相机(缩放/平移/旋转)自上次顶点重建后是否变化过。暂停态下位置虽不变,但视野/zoom 会变,
   必须据此重建列车顶点 —— 否则图元停留在旧视口与旧 zoom:缩小后只剩旧区域附近几辆车、
   图标按旧 zoom 被放大,直到再次交互时间轴才恢复。 */
let viewDirty = false;
/* 本轮 updateTrains 是否有淡入淡出进行中(alpha 未到目标):tick 据此临时提高重建率,
   保证 260ms 渐变在低空闲帧率下依然平滑(见 tick 的自适应步长) */
let anyFading = false;
/* 上次重建列车顶点时的 zoom:tick 判定「纯平移」用(zoom 未变的 viewDirty 无需重建) */
let lastBuildZoom = -1;
/* 阶段 1 扫描缓存(七轮):eligible 集合只取决于 [整数分钟, 等级门, 视口矩形(z≥5),
   纯线模式, 数据档]。全国视图缩放时每帧重建只改顶点尺寸,扫描结果不变 —— 实测全量
   扫描 8.2ms/帧(86,085 班次),缓存后缩放/空闲帧免扫;5s TTL 兜底起终点分钟边界的
   及时性(班次出现/消失最多迟 5s,与停站展示节奏一致) */
let scanStamp = 0, scanMinute = -1, scanGates = -1, scanPure = null, scanHasVp = false,
    scanVp0 = 0, scanVp1 = 0, scanVp2 = 0, scanVp3 = 0, scanT0 = 0;
/* 上次扫描所用的数据档：dayListSrc 会在 buildDayIndex 内立刻指向新 tripList，
   不能再用它判断「数据换过」；否则新分片会被 5s 扫描缓存挡在屏幕外。 */
let scanList = null, scanDay = null;
/* 写矩形(z≥5 时按当前视锥+64px 余量填充;z<5 为 null 不裁切) */
let wRect = null;
let kpRect = null; /* 3D keep 矩形(视锥+max(64px,1/4屏,200m)),仅 3D 激活时作裁切门 */
/* ── EXP train3d(exp/train3d-20261105):高缩放 3D 列车,模块懒加载 ──
   能力门 v2:WebGL2 唯一硬门槛,其余「先尝试、失败再降级」(见 t3dAttempt);
   主开关关时零请求(不 import train3d/three/模型)。 */
let t3dModP = null;
let lastT3dPushT = 0; /* EXP train3d:静态帧补推送节流戳 */
/* EXP 能力门 v2(2026-11-07 策略改):WebGL2 为唯一硬门槛;核数/内存/软件渲染(PERF_LOW)
   不再硬拒 3D,改「先尝试、失败再降级」:模块加载或首帧渲染失败 → 回 2D 并给一次可见
   提示(含原因与可重试);设置手动开启=强制尝试(绕过能力门与安全阀);本会话连续失败
   T3D_FAIL_MAX 次后不再「自动」尝试(安全阀,防低端机反复卡死),手动仍可强制。
   PERF_LOW 仍用于它处渲染降载,只是不再拦 3D。 */
const T3D_FAIL_MAX = 2;
let t3dFailCount = 0;     /* 本会话连续失败计数(安全阀) */
let t3dDegraded = false;  /* 已降级 2D(模块或已加载但 __t3dOff=true) */
let t3dHintDone = false;  /* 降级提示每次降级给一次 */
let t3dFirstFrameTimer = 0;
let t3dAttemptN = 0;      /* 尝试 nonce(破 dynamic-import 失败缓存) */
let t3dDegradeReason = ''; /* 最近一次降级原因(nogl/load/firstframe),供诊断 */
let t3dCapToastDone = false, t3dFailToastDone = false;
function t3dHint(key) {
  if (t3dHintDone) return;
  t3dHintDone = true;
  try { toast(T()[key] || '', 6000); } catch (e) {}
}
function t3dDegrade(reason) {
  t3dFailCount++;
  t3dDegraded = true;
  t3dDegradeReason = reason;
  window.__t3dOff = true;   /* 回 2D:train3d 见 __t3dOff 淡出并恢复 base maxZoom */
  try { if (window.__T3D) window.__T3D.wake(); } catch (e) {}
  t3dHintDone = false;      /* 每次降级都给一次新提示 */
  t3dHint(reason === 'nogl' ? 't3dNoGl' : 't3dDegraded');
  pushErrSafe('t3d degrade ' + reason);
}
function t3dAttempt(force) {
  if (!hasWebgl2) {          /* 唯一硬门槛:无 WebGL2 不尝试,提示原因 */
    if (force || t3dMasterOn) t3dDegrade('nogl');
    return;
  }
  if (t3dModP) {             /* 已加载/在途:强制且曾降级 → 重新启用(=重试) */
    if (force && t3dDegraded) {
      t3dDegraded = false; window.__t3dOff = false;
      try { if (window.__T3D) window.__T3D.wake(); } catch (e) {}
    }
    return;
  }
  if (!force && t3dFailCount >= T3D_FAIL_MAX) return;   /* 安全阀:连续失败后不自动尝试 */
  window.__t3dOff = false;
  /* 重试 nonce:ES 模块对失败的 dynamic import 会按 specifier 缓存拒绝,重试(含手动强制)
     必须换 URL 才会真正重新发请求;Worker 按路径服务、忽略查询串,内容不变 */
  const nonce = ++t3dAttemptN;
  t3dModP = import('https://jr-static.suki.ing/app/train3d.js?v=t3d16&r=' + nonce)
    .then(m => {
      m.init(map);
      /* 首帧渲染看门狗:init 后 8s 仍无渲染帧 → 视为失败(软件渲染/驱动挂等)降级;
         有帧 → 成功,清零连续失败计数。
         ★ 判定前先 wake() 强制一次重绘再读 frame:低缩放/地图空闲时 custom layer 的
         render() 不被调用、frame 恒 0,不 wake 会把「尚未到 3D 缩放」误判成首帧失败
         (iOS/手动低缩放开启场景)。wake 后仍无帧才是真失败。 */
      clearTimeout(t3dFirstFrameTimer);
      t3dFirstFrameTimer = setTimeout(() => {
        try { if (window.__T3D) window.__T3D.wake(); } catch (e) {}
        setTimeout(() => {
          let fr = 0; try { fr = window.__t3dStats ? window.__t3dStats().frame : 0; } catch (e) {}
          if (!fr) { t3dModP = null; t3dDegrade('firstframe'); }
          else { t3dFailCount = 0; t3dDegraded = false; t3dDegradeReason = ''; }
        }, 600);
      }, 8000);
    })
    .catch(e => { t3dModP = null; t3dDegrade('load'); pushErrSafe('t3d ' + (e && e.message || e)); });
}
function t3dEnsure() { if (t3dMasterOn) t3dAttempt(false); }   /* 自动路径(受安全阀约束) */
window.__t3dForce = () => { t3dAttempt(true); return !!window.__T3D; };
/* ── 3D 自查诊断(轻量):设置面板状态行 + ?t3ddiag=1 角标浮层,真机一眼看判定 ──
   只读已有标量(WebGL2/核/内存/软渲染/门结果/降级原因/失败次数),不建开发者工具级重物 */
window.__t3dDiag = () => {
  let frame = 0; try { frame = window.__t3dStats ? window.__t3dStats().frame : 0; } catch (e) {}
  return {
    webgl2: hasWebgl2,
    cores: navigator.hardwareConcurrency || 0,
    mem: (navigator.deviceMemory == null ? null : navigator.deviceMemory),
    soft: !!window.__perfSoft,
    renderer: String(window.__perfRenderer || '').slice(0, 32),
    gate: hasWebgl2 ? 'allow-attempt' : 'hard-nogl',
    degraded: t3dDegraded, reason: t3dDegradeReason || '',
    failCount: t3dFailCount, off: !!window.__t3dOff, loaded: !!window.__T3D, frame,
  };
};
function t3dDiagText() {
  const d = window.__t3dDiag();
  const st = d.degraded ? ('降级:' + (d.reason || '?')) : (d.loaded ? ('已加载 frame=' + d.frame) : '待尝试');
  return '3D诊断 WebGL2:' + (d.webgl2 ? 'yes' : 'no') + ' 核:' + d.cores + ' 内存:' + (d.mem == null ? 'n/a' : d.mem + 'GB')
    + ' 软渲染:' + (d.soft ? 'yes' : 'no') + ' 门:' + d.gate + ' 状态:' + st + ' 失败:' + d.failCount
    + (d.soft && d.renderer ? ' [' + d.renderer + ']' : '');
}
setInterval(() => {
  try {
    const el = document.getElementById('t3dDiag'); if (el) el.textContent = t3dDiagText();
    const ov = document.getElementById('t3dDiagOv'); if (ov) ov.textContent = t3dDiagText();
  } catch (e) {}
}, 2000);
if (new URLSearchParams(location.search).has('t3ddiag')) {
  const ov = document.createElement('div');
  ov.id = 't3dDiagOv';
  ov.style.cssText = 'position:fixed;left:6px;bottom:6px;z-index:9999;background:rgba(0,0,0,.75);color:#fff;font:11px/1.5 ui-monospace,monospace;padding:6px 8px;border-radius:6px;max-width:92vw;white-space:pre-wrap;pointer-events:none';
  document.documentElement.appendChild(ov);
  ov.textContent = t3dDiagText();
}
/* EXP train3d:逐车厢铰接需要沿程采样位置(车头回溯 di/速度),暴露只读解算 */
window.__t3dSolve = (t, M) => { const p = trainPosition(t, windowShift(t, M)); return p ? [p[0], p[1], p[2], p[5], p[7] | 0] : null; };
/* 按班次号解算(诊断用):返回 [lng,lat,brg,kmh,stopI] */
window.__t3dSolveById = (tid, M) => { let t = null; for (const q of fadeList) if (q.t === tid) { t = q; break; } if (!t) return null; const p = trainPosition(t, windowShift(t, M)); return p ? [+p[0].toFixed(6), +p[1].toFixed(6), +(p[2] * 57.29578).toFixed(1), +p[5].toFixed(0), p[7] | 0, t.jasN[p[7] | 0] || ''] : null; };
/* 重叠诊断(数据层,不依赖 3D 模型):同一时刻当前视口全部在显班次解算位置,
   两两距离+中心线夹角普查。分类:A=同线占位冲突;B=异线平行贴近(夹角≤10°);C=异线共点(<5m,停站共享站坐标);
   crossing=夹角>10°且<30m。连挂伙伴(cpl)按设计紧贴,排除。供改前/改后对比与回归断言。 */
/* EXP 诊断(仅实验分支):当前视口在显班次的 2D/3D 归因表 —— 逐班次给出
   pushed(本帧是否已推送 3D)/t3du(模型映射路径,空=无映射回退 2D)/停站与速度,
   用于「交付截图里哪些车是 2D 图标、为什么」的取证。 */
window.__appVisTrips = (M) => {
  const MM = (M == null) ? +((document.getElementById('cSlider') || {}).value || 0) : M;
  let b0 = null;
  try { const b = window.__map && window.__map.getBounds(); if (b) b0 = [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()]; } catch (e) {}
  const out = [];
  for (const t of fadeList) {
    if (t._f < 0.02) continue;
    const ms = windowShift(t, MM);
    const p = trainPosition(t, ms);
    if (!p) continue;
    if (b0 && (p[0] < b0[0] - 0.01 || p[0] > b0[2] + 0.01 || p[1] < b0[1] - 0.01 || p[1] > b0[3] + 0.01)) continue;
    const si = p[7] | 0;
    out.push({ t: t.t, nm: t.nm || '', line: p[3] || '', lines: t.lines || [], stopN: si >= 0 ? (t.jasN[si] || '') : '',
      kmh: +(+p[5]).toFixed(0), pushed: t._t3dpF === frameC, v: (window.__T3D && window.__T3D.trainVisAmt) ? +window.__T3D.trainVisAmt(t.t).toFixed(2) : 0, t3du: t._t3du === undefined ? 'undef' : (t._t3du || ''),
      lng: +p[0].toFixed(5), lat: +p[1].toFixed(5) });
    if (out.length >= 40) break;
  }
  return { M: MM, frameC, n: out.length, rows: out };
};
/* EXP 编组普查(性能收口 2026-11-07):全国在运班次按 3D 映射路径计数(降序),
   供 stand-in 补齐优先级排序;''=未映射。只读 fadeList + 映射查表,不触发位置解算 */
window.__t3dPathCensus = () => {
  const m = new Map();
  const M3D = window.M3D;
  for (const t of fadeList) {
    if (t._f < 0.02) continue;
    let u = t._t3du;
    if (u === undefined) u = (M3D && M3D.ready) ? (M3D.pathOf(t) || '') : '';
    m.set(u, (m.get(u) || 0) + 1);
  }
  return [...m.entries()].sort((a, b) => b[1] - a[1]);
};
window.__uidC = 0;
/* fadeList 内同 t.t 重复对象普查(数据层重复班次诊断) */
window.__appDupIds = () => { const seen = new Map(), dup = []; for (const q of fadeList) { const n = (seen.get(q.t) || 0) + 1; seen.set(q.t, n); if (n === 2) dup.push(q.t); if (dup.length >= 12) break; } return dup; };
window.__appSolveUid = (uid, M) => { let t = null; for (const q of fadeList) if (q.__uid === uid) { t = q; break; } if (!t) return null; const ms = windowShift(t, M); const p = trainPosition(t, ms); return p ? [+p[0].toFixed(6), +p[1].toFixed(6), +(p[2] * 57.29578).toFixed(1), +p[5].toFixed(0), p[7] | 0, ms - M, t.t, t.nm || ''] : null; };
window.__appCollide = (M) => {
  const MM = (M == null) ? +((document.getElementById('cSlider') || {}).value || 0) : M;
  const K = Math.PI / 180;
  /* fadeList 非视口过滤(全国在显),按当前地图 bounds+1km  margin 取本视口子集 */
  let b0 = null;
  try { const b = window.__map && window.__map.getBounds(); if (b) b0 = [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()]; } catch (e) {}
  const R = [];
  const Rseen = new Set(); /* 与渲染同口径去重:数据层重复班次只计一个 */
  for (const t of fadeList) {
    if (t._f < 0.02) continue;
    const ms = windowShift(t, MM);
    const p = trainPosition(t, ms);
    if (!p) continue;
    if (b0 && (p[0] < b0[0] - 0.01 || p[0] > b0[2] + 0.01 || p[1] < b0[1] - 0.01 || p[1] > b0[3] + 0.01)) continue;
    if ((p[8] | 0) === 0) {
      const dkey = (p[3] || '') + '|' + p[0].toFixed(4) + ',' + p[1].toFixed(4) + '|' + Math.round(p[2] * 10);
      if (Rseen.has(dkey)) continue;
      Rseen.add(dkey);
    }
    const si = p[7] | 0;
    if (!t.__uid) t.__uid = ++window.__uidC;
    R.push({ trip: t.t, uid: t.__uid, ws: Math.abs(ms - MM) > 720 ? (ms > MM ? 1 : -1) : 0, line: p[3] || '', lng: p[0], lat: p[1], brg: p[2], kmh: +(+p[5]).toFixed(0), stopN: si >= 0 ? (t.jasN[si] || '') : '', cpl: (t.cpl || []).map(c => c.p && c.p.t) });
  }
  const pairs = [];
  for (let i = 0; i < R.length; i++) for (let j = i + 1; j < R.length; j++) {
    const a = R[i], b = R[j];
    const dx = (b.lng - a.lng) * Math.cos((a.lat + b.lat) / 2 * K) * 111320;
    const dy = (b.lat - a.lat) * 110540;
    const d = Math.hypot(dx, dy);
    if (d >= 50) continue;
    let ang = Math.abs((((a.brg - b.brg) % (2 * Math.PI)) + 3 * Math.PI) % (2 * Math.PI) - Math.PI) / K; if (ang > 90) ang = 180 - ang;
    const cpl = (a.cpl.indexOf(b.trip) >= 0) || (b.cpl.indexOf(a.trip) >= 0);
    pairs.push({ a: a.trip, b: b.trip, ua: a.uid, ub: b.uid, wa: a.ws, wb: b.ws, ka: a.kmh, kb: b.kmh, la: a.line, lb: b.line, d: +d.toFixed(1), ang: +ang.toFixed(1), sameLine: a.line === b.line, cpl: !!cpl, sa: a.stopN, sb: b.stopN });
  }
  pairs.sort((x, y) => x.d - y.d);
  const real = pairs.filter(p => !p.cpl);
  const under15 = real.filter(p => p.d < 15);
  const crossing = real.filter(p => p.d < 30 && p.ang > 10);
  /* 分类阈 3.5m:槽位/复线偏移后的邻轨间距 ≥4.2m 属正常平行轨,不计冲突 */
  const clsA = real.filter(p => p.sameLine && p.d < 3.5);
  const clsC = real.filter(p => !p.sameLine && p.d < 3.5);
  const clsB = real.filter(p => !p.sameLine && p.d < 15 && p.ang <= 10);
  return { M: MM, n: R.length, minPairDist: real.length ? real[0].d : null, pairsUnder15m: under15.length, crossingPairs: crossing.length, nA: clsA.length, nB: clsB.length, nC: clsC.length, pairsUnder50: real.slice(0, 60), crossing: crossing.slice(0, 60) };
};
/* 几何净化(模块级,供 __t3dArc 采样与 __t3dLegSan 走廊断言共用):
   站喉 snapToStops 短桩/错向残段(单点回折)从折线中剔除并重算 cum ——
   否则采样点落在回折段上,位置折叠(总长误差 1–2%)、切线尖峰(178° 伪转折)。结果按腿缓存。 */
function sanitizeLeg(ee, cosf) {
  if (!ee || !ee.coords || !ee.cum) return ee;
  if (ee._t3dsan) return ee._t3dsan;
  let co = ee.coords; const cum0 = ee.cum;
  if (co.length < 3) { ee._t3dsan = ee; return ee; }
  /* 局部尖峰判定:前后子段方位差 >60° 且邻域 <1.2km = 单点回折(短桩/道岔残段)。
     真实弯道/S 弯方位渐变(每子段 <15°),不以全局弦为基准(误删 S 弯真曲率)。
     EXP 迭代至稳定:剔除顶点后新弦与后段子段可能再次构成 >60° 折角
     (实测东横线咽喉 13.6°→167.4°→174.7°:删中点后新折角 155°,单遍漏判
     → 净化线自身折返,邻节采样重叠 dd2≈5m 触发 chain 级联),故循环重检。 */
  let cum = cum0, changed = false;
  for (let pass = 0; pass < 8 && co.length >= 3; pass++) {
    const brgOf = k => Math.atan2((co[k][0] - co[k - 1][0]) * cosf, co[k][1] - co[k - 1][1]);
    const keep = [0];
    for (let k = 1; k < co.length - 1; k++) {
      let dd = Math.abs(brgOf(k + 1) - brgOf(k)); if (dd > Math.PI) dd = 2 * Math.PI - dd;
      if (!(dd > 1.05 && (cum[k + 1] - cum[k - 1]) < 1.2)) keep.push(k);
    }
    keep.push(co.length - 1);
    if (keep.length === co.length) break;
    changed = true;
    co = keep.map(k => co[k]);
    cum = keep.map(k => cum[k]);
  }
  if (!changed) { ee._t3dsan = ee; return ee; }
  const ncum = new Array(co.length); ncum[0] = 0;
  for (let j = 1; j < co.length; j++) {
    const dLng = (co[j][0] - co[j - 1][0]) * cosf, dLat = co[j][1] - co[j - 1][1];
    /* 单位 km(111.32 km/°),与 segIndex/withLen 口径一致 —— 曾误留度数致
       净化腿 cum 缩约 1/110,跨腿弧长采样塌到腿中段 → chain 守卫误触发整列直铺 */
    ncum[j] = ncum[j - 1] + Math.hypot(dLng, dLat) * 111.32;
  }
  const san = { coords: co, cum: ncum, len: ncum[ncum.length - 1], line: ee.line, kind: ee.kind };
  ee._t3dsan = san;
  return san;
}
/* EXP train3d v3:弧长采样器 —— 不重跑运动学,复用 updateTrains 同一套解算
   (locateSeg/legSegEntry/梯形剖面同源):车头锚定推送点投影到腿折线的弧长,
   逐节按 dBack 回退弧长取点+切线。同一解算状态,两种画法。 */
window.__t3dArc = (t, M, hlng, hlat, hbrg) => {
  try {
    let i = locateSeg(t, M); if (i > t.N - 2) i = t.N - 2;
    const entry = idx => legSegEntry(t, idx) || fallbackSeg(t, idx);
    const cosf = Math.cos(hlat * Math.PI / 180);
    const sanitize = ee => sanitizeLeg(ee, cosf);
    /* 车头投影取误差最小的腿(区间边界/无几何腿兜底);投影在净化后几何上做 */
    let best = null, blng = 0, blat = 0;
    for (const cand of [i, i - 1, i + 1]) {
      if (cand < 0 || cand > t.N - 2) continue;
      let ee = sanitize(entry(cand));
      if (!ee || !ee.coords || !ee.cum || ee.coords.length < 2) continue;
      const co = ee.coords, cum = ee.cum;
      let bk = 0, bf = 0, bd = 1e18, bs = 0;
      for (let k = 0; k + 1 < co.length; k++) {
        const x0 = co[k][0], y0 = co[k][1], x1 = co[k + 1][0], y1 = co[k + 1][1];
        const ax = (x1 - x0) * cosf, ay = y1 - y0;
        const px = (hlng - x0) * cosf, py = hlat - y0;
        const L2 = ax * ax + ay * ay;
        const f = L2 > 1e-18 ? Math.min(1, Math.max(0, (px * ax + py * ay) / L2)) : 0;
        const dx = px - ax * f, dy = py - ay * f;
        const d2 = dx * dx + dy * dy;
        if (d2 < bd) { bd = d2; bk = k; bf = f; bs = cum[k] + f * (cum[k + 1] - cum[k]); blng = x0 + (x1 - x0) * f; blat = y0 + (y1 - y0) * f; }
      }
      if (!best || bd < best.bd) best = { idx: cand, e: ee, bd, bs, bk, bf, plng: blng, plat: blat };
    }
    if (!best) return null;
    /* EXP 腿选取兜底:locateSeg 的时刻→腿映射在窗口边缘/携带班次/重复对象上可能错腿,
       投影误差 >150m 时全腿重扫取最小投影,避免整列采样到 35km 外的错腿再被 chain 直铺。 */
    if (best.bd > 2.0e-6) {
      /* EXP 全腿重扫不排除 ±1:三元组窗口选错腿时(时刻定位超前/滞后 1–2 腿),
         真腿常恰在 best.idx±1 内(实测 10060:三元组选腿13 投影 473m,真腿12 仅 5m 却被排除)
         → 整列被采到错腿上,头车留在原轨 = 「每节吸附不同轨道」根因之一 */
      for (let k = 0; k <= t.N - 2; k++) {
        let ee = sanitize(entry(k));
        if (!ee || !ee.coords || !ee.cum || ee.coords.length < 2) continue;
        const co = ee.coords, cum = ee.cum;
        let bk = 0, bf = 0, bd = 1e18, bs = 0;
        for (let q = 0; q + 1 < co.length; q++) {
          const x0 = co[q][0], y0 = co[q][1], x1 = co[q + 1][0], y1 = co[q + 1][1];
          const ax = (x1 - x0) * cosf, ay = y1 - y0;
          const px = (hlng - x0) * cosf, py = hlat - y0;
          const L2 = ax * ax + ay * ay;
          const f = L2 > 1e-18 ? Math.min(1, Math.max(0, (px * ax + py * ay) / L2)) : 0;
          const dx = px - ax * f, dy = py - ay * f;
          const d2 = dx * dx + dy * dy;
          if (d2 < bd) { bd = d2; bk = q; bf = f; bs = cum[q] + f * (cum[q + 1] - cum[q]); blng = x0 + (x1 - x0) * f; blat = y0 + (y1 - y0) * f; }
        }
        if (bd < best.bd) best = { idx: k, e: ee, bd, bs, bk, bf, plng: blng, plat: blat };
      }
    }
    i = best.idx; const e = best.e; const bs0 = best.bs;
    const bproj = [best.plng, best.plat];
    const segAt = (ee, s, win) => {
      const co = ee.coords, cum = ee.cum;
      let k = 0; while (k < cum.length - 2 && cum[k + 1] < s) k++;
      const L = Math.max(1e-9, cum[k + 1] - cum[k]);
      const f = Math.min(1, Math.max(0, (s - cum[k]) / L));
      const x0 = co[k][0], y0 = co[k][1], x1 = co[k + 1][0], y1 = co[k + 1][1];
      const lng = x0 + (x1 - x0) * f, lat = y0 + (y1 - y0) * f;
      /* 窗口弦切线:在 [s−win, s+win] 取折线上两点求方位,跨短桩尖峰仍稳。
         EXP win 参数化:默认 T3D_WIN;逐节可传转向架弦窗(carLen/2−2.2)m。 */
      const wk = win || T3D_WIN;
      const Ltot = cum[cum.length - 1];
      const ptAtS = ss => {
        let j = 0; while (j < cum.length - 2 && cum[j + 1] < ss) j++;
        const Lj = Math.max(1e-9, cum[j + 1] - cum[j]);
        const fj = Math.min(1, Math.max(0, (ss - cum[j]) / Lj));
        return [co[j][0] + (co[j + 1][0] - co[j][0]) * fj, co[j][1] + (co[j + 1][1] - co[j][1]) * fj];
      };
      const A = ptAtS(Math.max(0, s - wk)), B = ptAtS(Math.min(Ltot, s + wk));
      const dxw = (B[0] - A[0]) * cosf, dyw = B[1] - A[1];
      const brg = (dxw * dxw + dyw * dyw > 1e-18) ? Math.atan2(dxw, dyw) : Math.atan2((x1 - x0) * cosf, (y1 - y0));
      return [lng, lat, brg, k, f];
    };
    const bs = bs0, bd = best.bd;
    /* 切线取 ±T3D_WIN 窗口弦(转向架弦):站喉 snapToStops 短桩(数十米反向子段)会被平滑,
       真实弯道上即车辆物理姿态(车体弦切线);瞬时单段切线会把短桩尖峰当弯道(178° 伪转折根因) */
    const T3D_WIN = 0.015;
    const chord = idx => {
      /* 无几何腿：相邻站坐标弦（与 fallbackSeg 同口径），保证逐节弧长连续。
         ★ 单位与 segIndex/withLen 一致为 km（111.32 km/°）——曾误用米致跨腿回退失控 */
      const a = stopPoint(t, idx), b = stopPoint(t, idx + 1);
      if (!a || !b) return null;
      const L = geoKm(a, b);
      return { coords: [a, b], cum: [0, L], len: L };
    };
    /* 腿几何 cum/len 一律 km（segIndex/withLen 口径）；外部 carD 为米，at() 内换算 */
    const cumLen = ee => { const cl = ee.cum[ee.cum.length - 1]; return (isFinite(cl) && cl > 0) ? cl : (ee.len || 0); };
    const ptAt = (ee, k) => ee.coords[k];
    const geoD = (a, b) => { const dx = (a[0] - b[0]) * Math.cos(hlat * Math.PI / 180), dy = a[1] - b[1]; return Math.hypot(dx, dy); };
    /* ── 行进向归一：腿几何 coords 朝向可能与本班次行进向相反（segIndex 存在反向注册段），
         统一换算到「行进弧长」坐标 a（0=本腿行进起点），跨腿回退时按端点匹配定向前腿 ── */
    const tH = segAt(e, Math.min(bs, cumLen(e)))[2];
    const hb = (hbrg == null ? tH : hbrg);
    const dotH = Math.sin(tH) * Math.sin(hb) + Math.cos(tH) * Math.cos(hb);
    let orient = dotH >= 0 ? 1 : -1;
    const L0 = cumLen(e);
    /* EXP 推进点端点钳位外推:时刻表推进点落在腿端点之外(站坐标/腿几何注册偏移,
       实测銀座線边界 310m)且滞后于本腿行进起点时,把弧长原点沿路径外推 distPush ——
       尾车采样自推进点真实位置起算,不再从腿端点起算致整列前置数百米触发 chain。
       仅处理滞后向(行进起点之后)钳位;超前向(已入下一腿)保持原行为。限 600m 防错腿放大。 */
    let bsPush = bs, pushClamp = false, pushOffM = 0;
    {
      const coN = best.e.coords.length;
      const distM = Math.sqrt(best.bd) * 111319;
      const atStart = best.bf <= 0 && best.bk === 0;
      const atEnd = best.bf >= 1 && best.bk === coN - 2;
      const lag = (orient > 0 && atStart) || (orient < 0 && atEnd);
      if (lag && distM <= 600) { pushClamp = true; pushOffM = distM; bsPush = orient > 0 ? bs - distM / 1000 : bs + distM / 1000; } /* m→km */
    }
    const aHead0 = orient > 0 ? bsPush : L0 - bsPush;
    /* 详细股道开/关切换帧(epoch 变化):弧长比例映射 r=s/L_old → s'=r·L_new,不重投影 ——
       保持整列相对位置、消除切换帧 devM 突增(父裁决口径);稳态帧仍走头车投影 */
    let aHead = aHead0;
    const prevArc = t._arcPrev;
    if (prevArc && prevArc.epoch !== _legEpoch && prevArc.L0 > 0 && L0 > 0) {
      const r = Math.min(1, Math.max(0, prevArc.aHead / prevArc.L0));
      const mapped = r * L0;
      /* 比例映射只在腿长变化温和时保相对位;腿长剧变(総武喉 overlay 站外 span 伸缩)
         时映射点远离推送投影,头车跳出 2D 位置 → 切换帧 devM 突增(实测 11081 57m)。
         此时回退头车投影(物理位置连续)。阈值 50m ≈ 两节车长。 */
      aHead = Math.abs(mapped - aHead0) < 0.05 ? mapped : aHead0;
    }
    t._arcPrev = { epoch: _legEpoch, aHead, L0 };
    const rigid = d => {
      const brg = segAt(e, Math.min(bs, L0))[2];
      const dlat = Math.cos(brg) * d / 110540, dlng = Math.sin(brg) * d / (111319 * Math.cos(hlat * Math.PI / 180));
      return [hlng - dlng, hlat - dlat, brg, -1, 0];
    };
    /* EXP 整列单源:本列采样过的腿索引集(走廊断言用);回退只在本链上,不许切到别的轨 */
    const chainLegs = new Set([i]);
    const at = (d, win) => {
      /* d 为米（carD），腿弧长坐标为 km —— 统一换算，曾混用致 a 恒巨负、回退走穿全程 */
      let a = aHead - d / 1000;
      let idx = i, ee = e, or = orient, L = L0;
      /* EXP oob 口径:头车后方已连通的可用弧长(km),随接纳腿累加;k=-2 返回时随样点给出(p[7]),
         审计「真越界(d>arcToHead) vs 外推误判(d≤arcToHead)」 */
      let consumedKm = Math.max(0, aHead);
      /* EXP 腿缝不连续累计(米):站喉 snap 短桩/平行轨变体使邻腿端点不共点,
         弧长跨腿时记录断口量随采样返回(p[5]),守卫按「期望间距=step+断口增量」判定,
         不再把数据断口误判为几何尖峰而整列直铺。 */
      let gapM = 0;
      /* EXP walk-back 取证(开关 __t3dArcWBOn):记录跨腿走过的每条腿与退出态,
         定位 cum 起点附近尾车塌陷根因;开关关闭时 wb=null,零开销 */
      const wb = window.__t3dArcWBOn ? [] : null;
      const wbFlush = (exit, extra) => {
        if (!wb) return;
        const WB = window.__t3dArcWB || (window.__t3dArcWB = []);
        if (WB.length < 240) WB.push(Object.assign({ tid: t.t, d: +d.toFixed(1), aHead: +aHead.toFixed(4), bs: +bs.toFixed(4), i, orient, L0: +L0.toFixed(4), steps: wb, exit, a: +a.toFixed(4) }, extra || {}));
      };
      const trc = window.__t3dArcTrace === t.t ? (window.__t3dArcTraceLog = window.__t3dArcTraceLog || [], window.__t3dArcTraceLog) : null;
      if (trc) trc.push({ d: +d.toFixed(1), a0: +a.toFixed(4), idx, orient: or, L: +L.toFixed(4) });
      /* 当前腿行进起点（= 前一腿的行进终点连接点） */
      let conn = or > 0 ? ptAt(ee, 0) : ptAt(ee, ee.coords.length - 1);
      /* 沿当前腿行进起点的切线反向延伸(越界/断口/折返桩超调统一走这里 —— 保持本线同源,
         间距恒定;替代旧版「跨腿续接/沿前节航向直铺」的跨线来源。返回 k=-2 */
      const extrapConn = (backM, tag, extra) => {
        const p0 = segAt(ee, or > 0 ? 0 : cumLen(ee));
        const cf2 = Math.cos(hlat * Math.PI / 180);
        const arcM = +(consumedKm * 1000).toFixed(1);
        wbFlush(tag, Object.assign({ backM: +backM.toFixed(1), gapM: +gapM.toFixed(1), dir, arcToHeadM: arcM }, extra || {}));
        return [p0[0] - Math.sin(p0[2]) * backM / (111319 * cf2), p0[1] - Math.cos(p0[2]) * backM / 110540, p0[2], -2, 0, gapM, arcM];
      };
      /* EXP walk-back 方向: -1=索引减小侧(常规注册); 镜像注册(站序与腿索引序相反,
         反注册段常见)在首次端点失配后翻转为 +1(真前驱腿在索引增大侧)。 */
      let dir = -1, mirrorTried = false;
      const tryCand = ci => {
        let e2 = sanitize(entry(ci));
        if (!e2 || !e2.coords || !e2.cum) e2 = chord(ci);
        if (!e2 || !e2.coords) return null;
        const L2 = cumLen(e2);
        if (!(L2 > 0)) return null;
        /* EXP 折返短桩腿跳过:首尾共点(站喉 snap 折返)的短腿不进采样 —— 弧长照耗、
           位置/切线不取它,避免采样点回折致切线尖峰+漂移守卫重铺连锁 chain。 */
        const fe2 = geoD(ptAt(e2, 0), ptAt(e2, e2.coords.length - 1));
        if (L2 < 0.45 && fe2 < 0.35 * L2) return { e2, L2, stub: 1, fe2 };
        /* 端点匹配定向：前一腿行进终点必须等于 conn */
        const dEnd = geoD(ptAt(e2, e2.coords.length - 1), conn), dSt = geoD(ptAt(e2, 0), conn);
        const mDeg = Math.min(dEnd, dSt);
        if (mDeg * 111319 > 60) {
          /* EXP 重叠投影接入:overlay 站喉外延把邻腿端点挪走(到腿外延与发腿外延在站的两侧,
             端点缝恒 >100m),但邻腿折线仍穿过 conn 附近(外延与本腿走廊重叠)→ 投影接入,
             从投影点弧长起回退,取代切线直延(chain-oob 整列 30–70m 偏差的来源)。 */
          const co2 = e2.coords, cum2 = e2.cum, cf2 = Math.cos(hlat * Math.PI / 180);
          let bk = 0, bf = 0, bd = 1e18, bs2 = 0;
          for (let q = 0; q + 1 < co2.length; q++) {
            const x0 = co2[q][0], y0 = co2[q][1], x1 = co2[q + 1][0], y1 = co2[q + 1][1];
            const ax = (x1 - x0) * cf2, ay = y1 - y0;
            const px = (conn[0] - x0) * cf2, py = conn[1] - y0;
            const Lv = ax * ax + ay * ay;
            const f = Lv > 1e-18 ? Math.min(1, Math.max(0, (px * ax + py * ay) / Lv)) : 0;
            const dx = px - ax * f, dy = py - ay * f;
            const d2 = dx * dx + dy * dy;
            if (d2 < bd) { bd = d2; bk = q; bf = f; bs2 = cum2[q] + f * (cum2[q + 1] - cum2[q]); }
          }
          if (Math.sqrt(bd) * 111319 <= 50) {
            const p0 = segAt(ee, or > 0 ? 0 : cumLen(ee));
            const travel = or > 0 ? p0[2] : wrapPiBrg(p0[2] + Math.PI);
            const backward = wrapPiBrg(travel + Math.PI);
            const a2 = co2[bk], b2 = co2[bk + 1];
            const tb = Math.atan2((b2[0] - a2[0]) * cf2, b2[1] - a2[1]);
            const along = Math.cos(wrapPiBrg(tb - backward)) > 0; /* 邻腿折线增向≈回退向 */
            const or2 = along ? -1 : 1;
            const entryKm = along ? L2 - bs2 : bs2;
            return { e2, L2, or2, m: Math.sqrt(bd) * 111319, entryKm };
          }
          return { e2, L2, seamM: +(mDeg * 111319).toFixed(1), end: dEnd <= dSt ? 'e' : 's' };
        }
        return { e2, L2, or2: dEnd <= dSt ? 1 : -1, m: mDeg * 111319 };
      };
      while (a < 0) {
        if (dir < 0 ? idx <= 0 : idx >= t.N - 2) {
          if (trc) trc[trc.length - 1].oob = true;
          /* 端点夹持:越过 path 末端的车厢不再线性外推(会把车甩出站场),夹到 path 末端
             按末端切线压缩(记 __t3dArcClampN);站台 span 已延伸覆盖整列时不会走到这里 */
          window.__t3dArcClampN = (window.__t3dArcClampN || 0) + 1;
          const p0 = segAt(ee, or > 0 ? 0 : cumLen(ee));
          return [p0[0], p0[1], p0[2], -2, 0, gapM, +(consumedKm * 1000).toFixed(1)];
        }
        let cand = idx + dir;
        let r = tryCand(cand);
        if (!r) { wbFlush('rigid'); return rigid(d); }
        /* EXP 镜像注册探测(仅首次失配尝试一次): 前驱腿(idx-1)断口 >60m 而 idx+1 侧端点
           连续 → 反注册段, 真前驱腿在索引增大侧, walk-back 翻 +1 向。实测案例:
           东横/半藏门/丸之内线御茶ノ水段, idx+1 腿与 conn 0m 连续、idx-1 腿 654–1219m 假断口。 */
        if (r.seamM !== undefined && dir < 0 && !mirrorTried) {
          mirrorTried = true;
          if (idx + 1 <= t.N - 2) {
            const r2 = tryCand(idx + 1);
            if (r2 && r2.or2 !== undefined) { dir = 1; cand = idx + 1; r = r2; }
          }
        }
        idx = cand;
        if (r.stub) {
          a += r.L2;
          if (wb) wb.push({ idx, L2: +r.L2.toFixed(4), stub: 1, fe2: +(r.fe2 * 111319).toFixed(1) });
          if (trc) trc.push({ idx, L2: +r.L2.toFixed(1), skipStub: 1 });
          /* 采样点落在折返桩区间内 → 不采桩几何,沿 conn 切线按超调量反延(单源同线、间距保持) */
          if (a >= 0) return extrapConn(a * 1000, 'stub-extrap');
          continue;
        }
        if (r.seamM !== undefined) {
          /* EXP 整列单源硬约束:前驱腿端点断口 >60m(平行轨变体/错注册段)→ 禁止跨腿续接
             (旧版把 conn 移到错腿远端,后车随之进入别的轨道 = 「每节吸附不同轨道」根因之一),
             也不消耗不可信腿的弧长;直接沿当前腿 conn 切线反延剩余距离(k=-2,与 oob 同口径)。
             小断口(≤60m,站喉 snap)仍按 or2 接纳并计入 gapM,由守卫按期望间距吸收。 */
          if (wb) wb.push({ idx, L2: +r.L2.toFixed(4), seam: r.seamM, end: r.end, extrap: +(-a * 1000).toFixed(1) });
          if (trc) trc.push({ idx, L2: +r.L2.toFixed(1), seamExtrap: +(-a * 1000).toFixed(1) });
          return extrapConn(-a * 1000, 'seam-extrap', { seamM: r.seamM });
        }
        const or2 = r.or2;
        gapM += r.m;
        /* 重叠投影接入只消耗「入口点→回退端」的弧长(entryKm),外延重叠段不重复消耗 */
        const takeKm = r.entryKm != null ? r.entryKm : r.L2;
        a += takeKm;
        consumedKm += takeKm;
        if (wb) wb.push({ idx, L2: +r.L2.toFixed(4), m: +r.m.toFixed(1), or2, dir, entryKm: r.entryKm != null ? +r.entryKm.toFixed(4) : null });
        if (trc) trc.push({ idx, L2: +r.L2.toFixed(1), a: +a.toFixed(1), or2, n: r.e2.coords.length, gapM: +gapM.toFixed(1), dir });
        ee = r.e2; or = or2; L = r.L2;
        chainLegs.add(idx);
        conn = or > 0 ? ptAt(ee, 0) : ptAt(ee, ee.coords.length - 1);
      }
      if (a > L) a = L;
      const s = or > 0 ? a : L - a;
      const p = segAt(ee, s, win);
      if (wb && wb.length) wbFlush('ok', { s: +s.toFixed(4), k: p[3], f: +p[4].toFixed(3), gapM: +gapM.toFixed(1) });
      if (or < 0) p[2] = wrapPiBrg(p[2] + Math.PI);
      p[5] = gapM;
      return p;
    };
    /* 头腿行进起点切线(单源回退基准):train3d 守卫触发时沿此方向共线重铺,不再沿前节航向直铺 */
    const conn0 = orient > 0 ? ptAt(e, 0) : ptAt(e, e.coords.length - 1);
    let connBrg0 = segAt(e, orient > 0 ? 0 : L0)[2];
    if (orient < 0) connBrg0 = wrapPiBrg(connBrg0 + Math.PI);
    /* chainLegs 返回 Set 本体(非快照):随后续 at() 回退增长,走廊断言读取时才完整 */
    return { at, leg: i, sHead: bs, projErrM: Math.sqrt(bd) * 111319, orient, proj: bproj, L0, pushClamp, pushOffM: +pushOffM.toFixed(1), chainLegs, conn0, connBrg0 };
  } catch (err) { window.__t3dArcErr = String(err && err.message || err); return null; }
};
function wrapPiBrg(a) { while (a > Math.PI) a -= 2 * Math.PI; while (a < -Math.PI) a += 2 * Math.PI; return a; }
/* EXP train3d 诊断:按班次 id 透视 __t3dArc 的腿选取与邻腿几何(弯道闭环排查用)。
   可选第三参 [hlng,hlat,hbrg] 直接用 inst 存储的头车状态(不依赖 trainPosition 重解)。 */
window.__t3dArcDbg = (tid, M2, headOverride) => {
  const t = tripList.find(x => x.t === tid);
  if (!t) return { err: 'no trip ' + tid };
  if (M2 == null) return { err: 'need M2', N: t.N };
  let hlng, hlat, hbrg;
  if (headOverride) { [hlng, hlat, hbrg] = headOverride; }
  else {
    /* inst 存的 M2 已是 windowShift 后的值,不能再 shift 第二次(双重偏移会越界返回 null) */
    const p = trainPosition(t, M2);
    if (!p) return { err: 'no pos' };
    hlng = p[0]; hlat = p[1]; hbrg = p[2];
  }
  let i = locateSeg(t, M2); if (i > t.N - 2) i = t.N - 2;
  const entry = idx => legSegEntry(t, idx) || fallbackSeg(t, idx);
  const info = { tid, N: t.N, locI: i, hlng: +hlng.toFixed(5), hlat: +hlat.toFixed(5), hbrgDeg: +(hbrg * 180 / Math.PI).toFixed(1), legs: [] };
  for (let k = Math.max(0, i - 4); k <= Math.min(t.N - 2, i + 1); k++) {
    const e = entry(k);
    const a = stopPoint(t, k), b = stopPoint(t, k + 1);
    if (!e || !e.coords || !e.cum) { info.legs.push({ k, none: true, hasChord: !!(a && b), jas: t.jasN[k] + '|' + t.jasN[k + 1] }); continue; }
    const row = { k, n: e.coords.length, cumL: +e.cum[e.cum.length - 1].toFixed(4), len: e.len != null ? +e.len.toFixed(4) : null, line: e.line || '', c0: e.coords[0].map(v => +v.toFixed(5)), c1: e.coords[e.coords.length - 1].map(v => +v.toFixed(5)) };
    if (k === i) {
      /* 头腿折线细节:逐子段长度+方位,定位尖峰/回折 */
      const subs = [];
      for (let s = 1; s < e.coords.length; s++) {
        const dLng = (e.coords[s][0] - e.coords[s - 1][0]) * Math.cos(hlat * Math.PI / 180), dLat = e.coords[s][1] - e.coords[s - 1][1];
        subs.push([+(e.cum[s] - e.cum[s - 1]).toFixed(4), +(Math.atan2(dLng, dLat) * 180 / Math.PI).toFixed(1)]);
      }
      row.subs = subs;
    }
    info.legs.push(row);
  }
  return info;
};
/* EXP 服帖诊断(仅实验分支):返回指定班次当前腿附近的原始腿折线(未 sanitize,即地图所绘轨道线),
   供 train3d.js __t3dFit 逐节量垂直偏差。coords 单位=度;腿索引 k 与 locateSeg 同口径。
   首参可直接传渲染侧 trip 对象(与 __t3dArc 同源,避免 tripList 副本时刻基准不一致)。 */
window.__t3dLegRaw = (tid, M2, legOverride) => {
  try {
    const t = (tid && typeof tid === 'object' && tid.jasN) ? tid : tripList.find(x => x.t === tid);
    if (!t) return null;
    let i = legOverride != null ? legOverride : locateSeg(t, M2); if (i > t.N - 2) i = t.N - 2; if (i < 0) i = 0;
    const entry = idx => legSegEntry(t, idx) || fallbackSeg(t, idx);
    const legs = [];
    for (let k = Math.max(0, i - 5); k <= Math.min(t.N - 2, i + 2); k++) {
      const e = entry(k);
      if (!e || !e.coords || e.coords.length < 2) { legs.push({ k, none: true }); continue; }
      legs.push({ k, line: e.line || '', coords: e.coords, cum: e.cum || null, len: e.len != null ? +e.len.toFixed(4) : null });
    }
    return { tid, locI: i, legs };
  } catch (err) { return { err: String(err && err.message || err) }; }
};
/* EXP 净化腿折线(与 __t3dArc 采样同一几何):走廊断言量「车在自己采样线上」用,
   原始绘制折线在回折尖峰处与采样线相差数米,不是跨线。 */
window.__t3dLegSan = (tid, M2, legOverride) => {
  try {
    const t = (tid && typeof tid === 'object' && tid.jasN) ? tid : tripList.find(x => x.t === tid);
    if (!t) return null;
    let i = legOverride != null ? legOverride : locateSeg(t, M2); if (i > t.N - 2) i = t.N - 2; if (i < 0) i = 0;
    const entry = idx => legSegEntry(t, idx) || fallbackSeg(t, idx);
    const legs = [];
    for (let k = Math.max(0, i - 5); k <= Math.min(t.N - 2, i + 2); k++) {
      const e0 = entry(k);
      if (!e0 || !e0.coords || e0.coords.length < 2) { legs.push({ k, none: true }); continue; }
      const cf = Math.cos(e0.coords[0][1] * Math.PI / 180);
      const e = sanitizeLeg(e0, cf);
      legs.push({ k, line: e.line || '', coords: e.coords, cum: e.cum || null });
    }
    return { tid, locI: i, legs };
  } catch (err) { return { err: String(err && err.message || err) }; }
};
/* ── 详细股道身份:可解释钩子(调试开关) ──
   __t3dTrackId()      无参 = 视口在显班次身份一览(抽查用,≤60 行);
   __t3dTrackId(tid,M) 有参 = 该班次当前身份四元组(运营商/线/方向/番线) + 所用腿
                         (来源 seg/fallback/none、线路、端点、长度) + 下一站番线。
   回归定位:身份与几何逐字段可见,配合 __t3dTrackFb 的缺失清单即可复现任一回退。 */
window.__t3dTrackId = (tid, M) => {
  const MM = (M == null) ? +((document.getElementById('cSlider') || {}).value || 0) : M;
  if (tid == null) {
    let b0 = null;
    try { const b = window.__map && window.__map.getBounds(); if (b) b0 = [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()]; } catch (e) {}
    const rows = [];
    for (const t of fadeList) {
      if (t._f < 0.02) continue;
      const ms = windowShift(t, MM);
      const p = trainPosition(t, ms);
      if (!p) continue;
      if (b0 && (p[0] < b0[0] - 0.01 || p[0] > b0[2] + 0.01 || p[1] < b0[1] - 0.01 || p[1] > b0[3] + 0.01)) continue;
      let i = locateSeg(t, ms); if (i > t.N - 2) i = t.N - 2;
      const id = trackIdentity(t, i);
      const e = legSegEntry(t, i);
      rows.push({ t: t.t, nm: t.nm || '', op: id.op, line: id.line, dir: id.dir, plat: id.plat,
        legI: i, src: e ? 'seg' : 'none', stopN: (p[7] | 0) >= 0 ? (t.jasN[p[7] | 0] || '') : '' });
      if (rows.length >= 60) break;
    }
    return { M: MM, frameC, n: rows.length, rows };
  }
  const t = (typeof tid === 'object' && tid.jasN) ? tid : fadeList.find(q => q.t === tid) || tripList.find(q => q.t === tid);
  if (!t) return { err: 'no trip ' + tid };
  const ms = windowShift(t, MM);
  const p = trainPosition(t, ms);
  let i = locateSeg(t, ms); if (i > t.N - 2) i = t.N - 2;
  const id = trackIdentity(t, i);
  const e = legSegEntry(t, i);
  const fb = e ? null : fallbackSeg(t, i);
  const stopI = p ? (p[7] | 0) : -1;
  const pn = platForStop(t, Math.min(i + 1, t.N - 1), id.line);
  return {
    tid: t.t, nm: t.nm || '', M: MM, stopI, stopN: stopI >= 0 ? (t.jasN[stopI] || '') : '',
    pos: p ? [+p[0].toFixed(6), +p[1].toFixed(6), +(p[2] * 57.29578).toFixed(1), +p[5].toFixed(0)] : null,
    id: { op: id.op, line: id.line, dir: id.dir, plat: id.plat, platAt: id.platAt, platRid: id.platRid },
    leg: {
      i, from: t.jasN[i], to: t.jasN[i + 1], src: e ? 'seg' : (fb && fb.coords ? 'fallback' : 'none'),
      ovl: (t._ovlR && t._ovlR[i]) || null,
      line: e ? (e.line || '') : '', kind: e ? (e.kind || '') : '',
      n: e && e.coords ? e.coords.length : (fb && fb.coords ? fb.coords.length : 0),
      lenKm: e ? +((e.cum ? e.cum[e.cum.length - 1] : e.len) || 0).toFixed(3) : (fb ? +fb.len.toFixed(3) : 0),
      c0: e && e.coords ? e.coords[0].map(v => +v.toFixed(5)) : (fb && fb.coords ? fb.coords[0].map(v => +v.toFixed(5)) : null),
      c1: e && e.coords ? e.coords[e.coords.length - 1].map(v => +v.toFixed(5)) : (fb && fb.coords ? fb.coords[fb.coords.length - 1].map(v => +v.toFixed(5)) : null)
    },
    platNext: pn.plat ? { st: t.jas[Math.min(i + 1, t.N - 1)], plat: pn.plat } : null
  };
};
/* 回退记账读数:结构类(渲染路径累计)+身份类(最近一次 scan)合并报数。
   rate = 回退占比;missing = 前 50 条缺失(线/站/原因)—— 补 platform_map 的输入 */
window.__t3dTrackFb = () => ({
  n: _tidFb.n, fb: _tidFb.fb, rate: _tidFb.n ? +(_tidFb.fb / _tidFb.n).toFixed(4) : null,
  byReason: Object.assign({}, _tidFb.byReason), missing: _tidFb.missing.slice()
});
window.__t3dTrackFbReset = () => {
  _tidFb.n = 0; _tidFb.fb = 0;
  for (const k in _tidFb.byReason) delete _tidFb.byReason[k];
  _tidFb.missing.length = 0; _tidFb._mk.clear();
  return true;
};
/* 视口在显班次身份普查:逐班解析当前腿四元组,身份不全即记回退(缺哪档记哪档)。
   与 __t3dTrackFb 的累计账本合并;返回值即本次扫描的回退率报数。 */
window.__t3dTrackFbScan = (M) => {
  const MM = (M == null) ? +((document.getElementById('cSlider') || {}).value || 0) : M;
  let b0 = null;
  try { const b = window.__map && window.__map.getBounds(); if (b) b0 = [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()]; } catch (e) {}
  let n = 0, fb = 0; const byReason = Object.create(null); const rows = [];
  for (const t of fadeList) {
    if (t._f < 0.02) continue;
    const ms = windowShift(t, MM);
    const p = trainPosition(t, ms);
    if (!p) continue;
    if (b0 && (p[0] < b0[0] - 0.01 || p[0] > b0[2] + 0.01 || p[1] < b0[1] - 0.01 || p[1] > b0[3] + 0.01)) continue;
    let i = locateSeg(t, ms); if (i > t.N - 2) i = t.N - 2;
    n++;
    const e = legSegEntry(t, i);
    const fbe = e ? null : fallbackSeg(t, i);
    let reason = null;
    if (!e && !(fbe && fbe.coords)) reason = 'noGeo';
    else {
      const pr = platForStop(t, i, lineOfPair(t, i) || '');
      if (!pr.plat) reason = pr.reason;
    }
    if (reason) {
      fb++;
      byReason[reason] = (byReason[reason] || 0) + 1;
      tidFbNote('id:' + reason, lineOfPair(t, i), t.jasN[i], t.jasN[i + 1]);
      if (rows.length < 30) rows.push({ t: t.t, nm: t.nm || '', line: lineOfPair(t, i) || '', reason, from: t.jasN[i], to: t.jasN[i + 1] });
    } else tidFbOk();
  }
  return { M: MM, n, fb, rate: n ? +(fb / n).toFixed(4) : null, byReason: Object.assign({}, byReason), rows };
};
/* EXP 覆盖率统计(仅实验分支):全量平日班次 × 真实 pathOf 映射,按等级/线路聚合 */
window.__t3dCoverage = async () => {
  await M3D.init();
  const r = await fetch('https://jr-static.suki.ing/data/trains_wd.json');
  const jj = await r.json();
  const tot = { n: 0, hit: 0 }, byGrade = [{}, {}, {}, {}];
  const missLines = new Map(), hitLines = new Map(), missTmap = new Set(), hitTmap = new Set();
  for (const T of jj.T) {
    const tm = tmaps[T.t];
    if (!tm || !tm.s_jas || tm.s_jas.length < 2) continue;
    const lines = tm.lines || [], jas = tm.s_jas;
    const nm = tripName(T.i || '', jas.length, jas, lines.map(normName));
    const p = M3D.pathOf({ nm, lines, jas });
    const g = gradeOf(T.i || '');
    tot.n++; byGrade[g].n = (byGrade[g].n || 0) + 1;
    if (p) {
      tot.hit++; byGrade[g].hit = (byGrade[g].hit || 0) + 1;
      hitTmap.add(T.t);
      for (const l of lines) hitLines.set(l, (hitLines.get(l) || 0) + 1);
    } else {
      missTmap.add(T.t);
      for (const l of lines) missLines.set(l, (missLines.get(l) || 0) + 1);
    }
  }
  const top = m => [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12);
  return {
    trips: tot, byGrade,
    tmaps: { hit: hitTmap.size, miss: missTmap.size },
    topHitLines: top(hitLines), topMissLines: top(missLines),
  };
};
function startLoop() {
  function tickFollow(M, dt) {
    if (performance.now() - followStartT <= 950) return;
    const p = trainPosition(followTrip, windowShift(followTrip, M));
    if (p) {
      followNullT = 0;
      /* 跟随相机(MC v2):「精确锁定 + 大跳变缓动」——
         矩阵 float32 量化已修复(投影误差 0),正常行驶时列车每帧屏幕位移 ≤1.4px(z16 上限,
         新干线 300km/h),直接 jumpTo 对准列车 → 列车锁死在屏幕中心,无缓动滞后漂移 = 无抖动;
         仅当列车位置出现偶发大跳变(数据刷新/到站 snap,屏幕位移 >6px)时走指数缓动平滑过渡,
         避免镜头突跳。 */
      const sp = map.project([p[0], p[1]]);
      const cwpx = map.getCanvas().clientWidth || 1, chpx = map.getCanvas().clientHeight || 1;
      const ddx = sp.x - cwpx / 2, ddy = sp.y - chpx / 2;
      if (ddx * ddx + ddy * ddy <= 4) return; /* 已锁定在中心 ±2px:跳过 jumpTo —— 避免每帧 move 事件驱动瓦片管线空转,
                                                 视口边缘瓦片反复进出覆盖集合并被 abort/重下(同 URL 刷请求的根源) */
      if (ddx * ddx + ddy * ddy <= 36) { /* ≤6px 屏幕:正常行驶范围,直接对准 */
        map.jumpTo({ center: [p[0], p[1]] });
      } else { /* 偶发大跳变:指数缓动平滑过渡(时间常数 τ≈0.12s) */
        const a = 1 - Math.exp(-dt / 0.12);
        const c = map.getCenter();
        map.jumpTo({ center: [c.lng + (p[0] - c.lng) * a, c.lat + (p[1] - c.lat) * a] });
      }
    }
    else if (++followNullT > 180) stopFollow(true); /* 到终点约 3s 后自动停止跟随 */
  }
  const tick = () => {
    rafId = requestAnimationFrame(tick);
    const now = performance.now();
    if (lastFrameT) { const f = 1000 / (now - lastFrameT); fps = fps ? fps * 0.9 + f * 0.1 : f; }
    const dt = lastFrameT ? Math.min(0.25, Math.max(0.004, (now - lastFrameT) / 1000)) : 0.0167; /* 跟随相机缓动的真实帧间隔(秒) */
    lastFrameT = now;
    if (!dataReady) return;
    const M = curMin();
    refreshClockUI(M);
    /* 分片模式：窗口边界先切数据再渲染。下一窗口通常已由 ttPrefetch 预取，
       切换只做一次 parse+建索引（数千班次）；未就绪时保持上一帧，避免用缺失数据算出幽灵车。
       换日加载期间（ttDayReq 非空）冻结旧日分片状态，防止旧窗口回填覆盖新日数据。 */
    if (dataReady && !ttDayReq && ttState && ttState.mode === 'shards') {
      const tb = ttBucketOf(M);
      if (tb !== ttState.bucket) {
        /* 已预取的窗口不需要网络，断网也应立即切；只有需要新请求的窗口才受退避限制。
           同一桶失败(如缓存数据解析异常)则连缓存也等到期，避免每帧重试。 */
        const cached = !!(ttState.loaded && ttState.loaded.has(tb));
        const settled = !sliderDragging && Date.now() >= sliderSettleAt;
        if (settled && !ttLoading && ((cached && tb !== ttRetryBucket) || Date.now() >= ttRetryAt)) ttEnsureBucket(M);
        if (followTrip) tickFollow(M, dt);
        return;
      }
      ttPrefetch(M);
    }
    /* 併结窗口按分钟推进:到点併合/分割时不用等下一次延误拉取,立刻切换共享/独立 */
    const Mn = Math.floor(M);
    if (Mn !== delaySyncMin) { delaySyncMin = Mn; delaySyncCouples(Mn); }
    /* 自适应降载:持续低帧率 → 自动关列车光晕 → 仍不足则隔帧更新(保交互优先于动画流畅) */
    if (fps < 22) lowFpsN++; else if (fps > 30) lowFpsN = Math.max(0, lowFpsN - 2);
    if (lowFpsN > 300) {
      glowAutoOff = true;
      if (!adaptToastDone) { adaptToastDone = true; toast(T().adapt, 3200); }
    }
    if (lowFpsN > 900) frameSkip = !frameSkip; else frameSkip = false;
    /* 暂停且无跟随/详情、或页面隐藏:位置不变,跳过顶点重建与重绘(省 CPU/GPU/电量)。
       但相机若仍变化(缩放/平移/旋转),列车顶点必须重建 —— 否则列车图元停留在旧视口与旧 zoom:
       缩小到国家级后只剩旧城市附近几辆车、图标按旧 zoom 被放大,直到再次交互时间轴才恢复。 */
    /* 暂停 ≠ 静止:拖动时间轴后 simEpoch 变了但 paused 仍为 true,若只看 paused 会跳过
       重建,分片数据加载完成也不上屏(旧窗口列车一直停在画面上)。时间变了、
       分片 tripList/日索引换了,都必须重绘 —— 尤其是「暂停后再拖」时旧数据先按新时刻
       画过一帧,单看 timeMoved 会漏掉随后到达的新窗口。 */
    const timeMoved = lastRenderM < 0 || Math.abs(M - lastRenderM) >= 0.02;
    const dataChanged = lastRenderList !== tripList || lastRenderDay !== dayList;
    const staticFrame = (paused && !timeMoved && !dataChanged && !anyFading && !followTrip && !liveDetailTrip && !sliderDragging) || document.hidden;
    const viewChanged = viewDirty && !document.hidden;
    if ((staticFrame && !viewChanged) || frameSkip) {
      /* EXP train3d:暂停静态帧 updateTrains 被节流 → 3D 推送停摆(门在两次重建之间打开时
         inst 永不创建/淡入,断言采样全空)。3D 门开期间以 2Hz 补推送,代价远低于全帧重建。 */
      if (!frameSkip && window.__T3D && window.__T3D.f > 0.01 && window.M3D && window.M3D.ready &&
          now - lastT3dPushT > 500) {
        lastT3dPushT = now;
        updateTrains(M, dt * 1000);
        lastRenderM = M; lastRenderList = tripList; lastRenderDay = dayList;
      }
      if (followTrip) tickFollow(M, dt);
      return;
    }
    /* ★ 渲染管线优化(2026-10 二轮,降帧耗/发热):
       1) 顶点重建隔帧:实时列车屏幕位移低 zoom 远小于 1px/帧、高 zoom 也仅 ~1.4px
          (60fps 下),z<8 隔 2 帧(20fps)、z≥8 隔 1 帧(30fps)重建——同速直线运动
          肉眼无差,淡入淡出 alpha 用真实 dt 推进渐变速率不变;
       2) z≥13 不再例外全帧:街景级是 GPU 最贵档(瓦片最多/填充最大/MSAA 全开),
          30fps 下新干线位移 2.8px/帧,视觉等效,GPU 时间直接减半;
       3) 详情面板不再强制全帧:面板 DOM 有变化守卫、每 tick 独立更新,单列车顶点
          无需 60Hz 重建(相机不锁定;跟随模式仍全帧);
       4) 整幅渲染随重建节流:跳过帧的渲染输出与上一帧逐像素相同(缓冲/相机未变),
          原先仍全量重绘栅瓦片+线层+标签+列车 GL,纯发热。现在仅重建帧调度重绘,
          交互(viewDirty)/跟随/瓦片加载帧 MapLibre 自行渲染,跟手性不变;
          玻璃面板 backdrop-filter 的重模糊频率随地图重绘同步下降。 */
    /* ★ 重建率按「画面内容变化速度」自适应(四轮,降发热):
       实时列车屏幕位移极慢 —— z<5 每秒 <0.1px(全国视图 0.01px/s 量级),z≥8 也仅
       ~1px/帧(30fps)—— 静态时重建/重绘频率只需跟上人眼可感知的变化:
       z<5 4fps、z5-8 10fps、z≥8 30fps;淡入淡出进行中(anyFading)临时升 15fps
       保 260ms 渐变平滑;交互(viewDirty)/跟随/拖动时间轴仍全帧,跟手性不变。
       全国视图(默认落地视野)常驻渲染从 20fps 降到 4fps,GPU/发热约 -80%。 */
    const zz = map.getZoom();
    /* EXP train3d:接近阈值前一级懒加载模块并保持 3D 层唤醒(阈值=maxZoom-1.5) */
    if (zz >= map.getMaxZoom() - 2) { t3dEnsure(); if (window.__T3D) window.__T3D.wake(); }
    /* ★ 纯平移/旋转免重建(六轮,z<5):列车顶点是世界坐标 + 屏幕尺寸按 zoom 烘焙,
       平移/旋转只由相机矩阵变换,顶点数据不变;时刻推进的位置误差全国视图 <0.01px/秒。
       此前全国视图拖动时每帧重建(阶段 1 线性扫描 8.6 万班次 ≈8.5ms/帧,60fps 下占满
       半个核心 —— 实测数据),现在复用顶点、仅按 4fps 步长补帧,拖动 CPU 降 ~90%。
       zoom 变化(尺寸/门控依赖 zoom)、渐变中、跟随、拖动时间轴仍逐帧重建。 */
    const zoomMoved = Math.abs(zz - lastBuildZoom) > 0.005;
    const panOnly = viewDirty && !zoomMoved && zz < 5 && !anyFading && !followTrip && !sliderDragging;
    let needTrains;
    if (panOnly) {
      needTrains = frameC++ % 15 === 0;
      viewDirty = false;
    } else {
      let frameStride;
      if (viewDirty && Date.now() < viewAnimUntil) frameStride = 2; /* 程序化俯仰动画:半速重建(30fps)——相机矩阵承载大部分画面变化,位置漂移 <1px */
      else if (viewDirty || followTrip || sliderDragging || timeMoved || dataChanged) frameStride = 1;
      else if (anyFading) frameStride = 4;
      else frameStride = zz < 5 ? 15 : (zz < 8 ? 6 : 2);
      needTrains = frameC++ % frameStride === 0;
      viewDirty = false; /* 相机已稳定:本帧重建后清除,恢复暂停态省电 */
      if (needTrains) lastBuildZoom = zz;
    }
    if (needTrains) { updateTrains(M, dt * 1000); lastRenderM = M; lastRenderList = tripList; lastRenderDay = dayList; } /* dt 传给淡入淡出:按真实帧间隔推进 alpha,掉帧时时长不变 */
    /* 徽标「在途」= 全国此时此刻在途列车数:与 LOD/等级门/视口裁剪无关,
       缩放、开关「性能改善」都不会改变这个数字(它描述事实,不是描述屏幕上画了多少) */
    const act = activeCountAt(M);
    if (act !== lastActiveN) { lastActiveN = act; $('bLive').textContent = act.toLocaleString(); pulseStat($('bLive')); }
    if (Math.floor(now / 1000) !== lastFpsSec) { $('dFps').textContent = Math.round(fps); lastFpsSec = Math.floor(now / 1000); }
    if (followTrip) { tickFollow(M, dt); updateDetailLive(followTrip, null, M); }
    else if (liveDetailTrip) {
      const p = trainPosition(liveDetailTrip, windowShift(liveDetailTrip, M));
      updateDetailLive(liveDetailTrip, p, M);
    }
    /* 跟随列车名称标签已按 MC 要求停用(名牌贴在图标上难看)——保持隐藏,不再显示 */
    trTagEl.style.display = 'none';
    /* ★ 仅在重建帧调度整幅重绘(渲染节流,见上方管线优化注释)。
       交互帧 MapLibre 因相机变化自行渲染;瓦片到达也自行触发,不受此影响 */
    if (needTrains) map.triggerRepaint();
  };
  rafId = requestAnimationFrame(tick);
  /* 页面隐藏时彻底停渲染循环省电,可见时恢复 */
  let hiddenStop = false;
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { cancelAnimationFrame(rafId); hiddenStop = true; }
    else if (hiddenStop) { hiddenStop = false; rafId = requestAnimationFrame(tick); }
  });
}

/* ---------------- 时钟 UI ---------------- */
let sliderDragging = false, sliderSettleAt = 0;
let lastClockStr = '', lastSliderVal = -1, lastDayStr = '';
function refreshClockUI(M) {
  /* 分片模式下目标窗口还没到时，时间后面加省略号：拖动时间轴后旧画面会短暂保留，
     没有这个提示用户会以为「拖了没反应」。窗口就绪后自动消失。 */
  const waiting = !!(dataReady && ttState && ttState.mode === 'shards' && !ttDayReq && ttState.bucket !== ttBucketOf(M));
  const cs = fmtHMS(M) + (waiting ? ' …' : '');
  if (cs !== lastClockStr) { cTimeEl.textContent = cs; lastClockStr = cs; }
  const p = jstDateParts(simNow() - SVC_DAY_OFF);
  const effBit = dayMode === 'auto' ? serviceBitOf(simNow()) : dayMode;
  const label = DAY_LABEL[effBit];
  const ds = (clockMode === 'live' ? '● ' : '⏵ ') + (label ? label[lang] : '') + ' ' + pad(p.m) + '/' + pad(p.d);
  if (ds !== lastDayStr) { cDayEl.textContent = ds; cDayEl.title = (label ? label[lang] : '') + ' · ' + T().dayT; lastDayStr = ds; }
  const sv = Math.floor(M);
  if (!sliderDragging && clockMode === 'live' && sv !== lastSliderVal) {
    sliderEl.value = sv; lastSliderVal = sv;
    const frac = Math.min(1, Math.max(0, sv / 1439));
    sliderEl.style.background = 'linear-gradient(to right, var(--acc) ' + (frac * 100) + '%, rgba(120,140,180,.28) ' + (frac * 100) + '%)';
  }
}
function bubSync() { const b = $('cBub'); b.textContent = fmtHMS(parseFloat(sliderEl.value)); b.style.left = Math.min(96, Math.max(4, sliderEl.value / 1439 * 100)) + '%'; const f = Math.min(1, Math.max(0, parseFloat(sliderEl.value) / 1439)); sliderEl.style.background = 'linear-gradient(to right, var(--acc) ' + (f * 100) + '%, rgba(120,140,180,.28) ' + (f * 100) + '%)'; }
sliderEl.addEventListener('pointerdown', () => { sliderDragging = true; bubSync(); $('cBub').classList.add('show'); });
sliderEl.addEventListener('pointerup', () => { sliderDragging = false; sliderSettleAt = Date.now() + 160; setTimeout(() => $('cBub').classList.remove('show'), 350); });
sliderEl.addEventListener('pointercancel', () => { sliderDragging = false; sliderSettleAt = Date.now() + 160; $('cBub').classList.remove('show'); });
sliderEl.addEventListener('input', () => {
  if (clockMode === 'live') enterManual(parseFloat(sliderEl.value));
  else { if (!paused) doPause(); simEpoch = simDateBase() + parseFloat(sliderEl.value) * 60000; }
  cTimeEl.textContent = fmtHMS(parseFloat(sliderEl.value));
  sliderSettleAt = Date.now() + 160; /* 拖动过程中不切分片：等手指停下再只加载最终窗口，避免逐格追逐 */
  bubSync();
});
$('cNow').addEventListener('click', () => { doNow(); toast(T().liveMode);
  /* 收起胶囊要走同一套弹簧收壳,不能硬摘 class(会瞬间跳回药丸) */
  if (window.innerWidth <= 640 && clockEl.classList.contains('expanded')) {
    if (window.__capCollapse) window.__capCollapse(); else clockEl.classList.remove('expanded');
  } });
$('btnPlay').addEventListener('click', () => { if (paused) doResume(); else doPause(); });
function setLive(on) {
  if (on && !dataReady) { toast(T().loading); return; }
  liveOn = on;
  if ($('btnLive')) $('btnLive').classList.toggle('on', on);
  clockEl.style.display = on ? 'block' : 'none';
  setStatus(on ? '' : (dataReady ? T().goLive : ''));
  if (on) { doNow(); refreshClockUI(curMin()); }
  else { stopFollow(); }
  stateHash();
}
function syncLiveDot() { const el = $('cDot'); if (el) el.classList.toggle('on', clockMode === 'live' && !paused); }
function pulseStat(el) { el.classList.remove('pulse'); void el.offsetWidth; el.classList.add('pulse'); }
/* 倍速:单按钮循环 0.5→1→2→4→8→16→32 */
const SPDS = [0.5, 1, 2, 4, 8, 16, 32];
let spIdx = 1;
function setSpeed(i) {
  spIdx = ((i % SPDS.length) + SPDS.length) % SPDS.length;
  speed = SPDS[spIdx];
  const b = $('spMain'); if (b) b.textContent = speed + '×';
  if (clockMode === 'live') enterManual(curMin());
  if (!paused) { simEpoch = simNow(); wallT0 = Date.now(); }
}
$('spMain').addEventListener('click', () => setSpeed(spIdx + 1));
/* 移动端:点击时间文字展开/收起时间滑块(液态玻璃 morph)
   ── 为什么原来"生硬" ──
   ① 只 FLIP 了 width,height 是瞬间跳变的(折叠单行 → 展开双行);
   ② .r2/.sp-main/.daychip 走 display:none→flex 硬切,倍速与运行日没有入场;
   ③ 收起时内容先消失、壳再瘪,时序倒置;
   ④ 两侧圆按钮 position:absolute 瞬间脱离布局,dockCenter 一帧内突变;
   ⑤ width/radius/padding 三条不同时长与曲线,收尾不同步;
   ⑥ 过冲只作用在宽度上 → 横向抽搐,不是整体果冻感。
   ── 现在的做法 ──
   一条弹簧时间轴同时驱动 width+height+borderRadius+padding;
   内容分层 stagger 入场,收起时先淡出内容(130ms)再收壳;
   圆按钮在布局内连续收缩。 */
(function () {
  const ct = document.querySelector('#clock .ct');
  if (!ct) return;
  const RM = window.matchMedia('(prefers-reduced-motion: reduce)');
  /* 与 CSS 变量保持一致:展开 ζ=0.72 / 收起 ζ=0.92 */
  const SPRING_OUT = 'linear(0,.0598,.1976,.3654,.5321,.68,.8007,.8924,.9573,.9996,1.0241,1.0356,1.0384,1.0358,1.0304,1.0239,1.0175,1.0119,1.0074,1.0039,1.0015,.9999,.999,.9986,.9985,.9986,.9989,.9991,.9993,.9996,1)';
  const SPRING_IN  = 'linear(0,.0368,.1232,.2323,.3473,.458,.5586,.6466,.7215,.7836,.8341,.8746,.9065,.9313,.9503,.9646,.9753,.9831,.9888,.9929,.9957,.9976,.9989,.9997,1.0002,1.0005,1.0006,1.0006,1.0006,1.0005,1)';
  const BEZ_OUT = 'cubic-bezier(.22,1.12,.36,1)', BEZ_IN = 'cubic-bezier(.32,.94,.44,1)';
  const DUR_OUT = 460, DUR_IN = 340, LEAVE_MS = 130;
  let morph = null, leaveT = 0;
  const supportsLinear = !!(window.CSS && CSS.supports && CSS.supports('transition-timing-function', 'linear(0,1)'));

  /* 几何快照,两个要点:
     ① border-radius 必须取「有效值」:999px 在 49px 高的药丸上被浏览器钳制成 h/2 ≈ 24.5px,
        若直接把 999 写进关键帧,插值前 95% 都落在钳制区,圆角会在动画末尾才突然变化("最后咔一下");
     ② 依赖 #clock.expanded 的 flex:none 与 #dockCenter 的 justify-content:center
        (见 CSS 注释),否则量到的宽度会被尚未收缩完的圆按钮挤小,动画结束回落时会跳。 */
  function snap() {
    const r = clockEl.getBoundingClientRect();
    const spec = parseFloat(getComputedStyle(clockEl).borderTopLeftRadius) || 0;
    return { w: r.width, h: r.height, r: Math.min(spec, r.height / 2) };
  }

  function runMorph(a, b, expanding) {
    const pad = getComputedStyle(clockEl);
    clockEl.classList.add('morphing');
    morph = clockEl.animate([
      { width: a.w + 'px', height: a.h + 'px', borderRadius: a.r + 'px', offset: 0 },
      { width: b.w + 'px', height: b.h + 'px', borderRadius: b.r + 'px',
        paddingTop: pad.paddingTop, paddingBottom: pad.paddingBottom, offset: 1 },
    ], { duration: expanding ? DUR_OUT : DUR_IN,
         easing: (expanding ? (supportsLinear ? SPRING_OUT : BEZ_OUT)
                            : (supportsLinear ? SPRING_IN : BEZ_IN)) });
    const done = () => { clockEl.classList.remove('morphing'); morph = null; };
    morph.onfinish = done; morph.oncancel = done;
  }

  /* 收起动作抽出来,供「回到现在」等外部入口复用,保证只有一条收壳路径 */
  function collapse() {
    if (!clockEl.classList.contains('expanded')) return;
    ct.click();
  }
  window.__capCollapse = collapse;

  ct.addEventListener('click', () => {
    if (window.innerWidth > 640) return;
    clearTimeout(leaveT);
    if (morph) { try { morph.cancel(); } catch (e) {} morph = null; }   /* 连点:打断而非排队 */
    const reduce = RM.matches || PERF_LOW; /* 系统减动效 或 老旧设备:跳过弹簧 morph,直接切换(省合成开销) */
    const expanding = !clockEl.classList.contains('expanded');

    if (expanding) {
      const a = snap();
      clockEl.classList.remove('leaving');
      clockEl.classList.add('expanded');
      if (reduce || !clockEl.animate) return;
      runMorph(a, snap(), true);
      return;
    }
    /* 收起:内容先淡出,壳再收 */
    clockEl.classList.add('leaving');
    if (reduce || !clockEl.animate) { clockEl.classList.remove('expanded', 'leaving'); return; }
    const a = snap();
    leaveT = setTimeout(() => {
      clockEl.classList.remove('expanded');
      const b = snap();
      clockEl.classList.remove('leaving');
      runMorph(a, b, false);
    }, LEAVE_MS);
  });
})();
document.querySelectorAll('#dayRow .chip').forEach(c => c.addEventListener('click', async () => {
  document.querySelectorAll('#dayRow .chip').forEach(x => x.classList.toggle('on', x === c));
  dayMode = c.dataset.day === 'auto' ? 'auto' : +c.dataset.day;
  await ensureDayFile();
  stateHash();
}));
async function ensureDayFile() {
  const want = dayMode === 'auto' ? serviceBitOf(simNow()) : dayMode;
  if (dayBit === want && tripList.length) return;
  dayBit = want;
  if (!TRAIN_FILES[want]) return;
  ttClearStationCache(); /* 新一天开始加载即失效旧日站牌缓存，避免 dayBit 已切换但站牌仍用旧数据 */
  const req = { want };
  ttDayReq = req;
  setStatus(T()[DAY_LABEL[want] ? 'dayFileNote' : ''] + ' …');
  try {
    const tt = await fetchTimetableBoot(want);
    /* 连续点日历/跨日自动切换：旧请求晚到不得覆盖新一天的数据 */
    if (ttDayReq !== req || dayBit !== want) return;
    const list = await parseTripsAsync(tt.json);
    if (ttDayReq !== req || dayBit !== want) return;
    tripList = list;
    ttState = tt.state;
    ttClearStationCache(); /* 站牌按站缓存绑定当日数据，换日必须整体失效 */
    applyCouplings(tripList); /* 併结/分割(跨日重算) */
    totalTripsToday = tt.json.n || tripList.length;
    $('dBuild').textContent = tt.json.b || '-';
    $('bCount').textContent = totalTripsToday.toLocaleString();
    followTrip = null; liveDetailTrip = null; closeDetail(); trTagEl.classList.remove('show');
    setStatus('✓ ' + T().loaded);
  } catch (e) { if (ttDayReq === req) setStatus('ERR ' + e.message); }
  finally { if (ttDayReq === req) ttDayReq = null; }
}
setInterval(() => { // 跨日自动切换(长回放/挂机)；同日型跨日期(周日→祝日)时运転日过滤也要重建
  if (!dataReady) return;
  const want = dayMode === 'auto' ? serviceBitOf(simNow()) : dayMode;
  if (want !== dayBit) ensureDayFile();
  else if (dayListDate !== jstDateParts(simNow()).key) buildDayIndex();
}, 30000);

/* ---------------- 拾取 ---------------- */
let liveDetailTrip = null;
let lastPickT = 0;
function onMouseMove(e) {
  if (!dataReady || !liveOn) return;
  const now = performance.now();
  if (now - lastPickT < 60) return;
  lastPickT = now;
  let hit = pickTrain(e.offsetX, e.offsetY, 10);
  /* EXP train3d:高缩放 3D 拾取优先(射线-定向盒),悬停同步高亮 */
  if (window.__T3D && window.__T3D.f > 0.3) {
    const h3 = window.__T3D.pickAt(e.offsetX, e.offsetY);
    if (h3) hit = h3;
    window.__T3D.hover(h3 ? h3.t : null);
  }
  map.getCanvas().style.cursor = hit ? 'pointer' : '';
  if (hit && tipEnabled) {
    const M = curMin(), p = trainPosition(hit, windowShift(hit, M));
    const col = p && p[3] ? (lineColor.get(p[3]) || hit.color) : hit.color;
    tipEl.style.left = (e.offsetX + 14) + 'px'; tipEl.style.top = (e.offsetY + 14) + 'px';
    tipEl.classList.add('show');
    tipEl.innerHTML = '<div class="ln" style="color:' + col + '">' + (hit.nm ? hit.nm + ' · ' : (hit.i ? hit.i + ' ' : '')) + (p && p[3] ? p[3] : '') + '</div>' +
      '<div class="sg">' + (p ? (p[5] > 0 ? Math.round(p[5]) + ' km/h' : T().dwelling) : '') + '</div>' +
      (hit.dly > 0 ? '<div class="sg dly-t">' + T().dlyLate + ' +' + Math.round(hit.dly) + ' ' + T().min + '</div>' : '');
  } else tipEl.classList.remove('show');
}
/* 屏幕→经纬度的局部雅可比:光标附近投影近似线性(mercator 处处线性,globe 局部近线性),
   一次拾取只需 4 次投影变换(unproject + 光标/东移/北移 3 次 project),其余列车用
   经纬度差 × 雅可比系数得到屏幕偏移 —— 免去每车一次 map.project
   (全国视图 ~9000 车/次拾取,悬停/拖动期间是与渲染争抢主线程的 CPU 大头之一) */
function pickJacobian(px, py) {
  const ll = map.unproject([px, py]);
  const lng0 = ll.lng, lat0 = Math.max(-84, Math.min(84, ll.lat));
  const p0 = map.project([lng0, lat0]);
  const dLng = Math.max(1e-6, 2 / (512 * Math.pow(2, map.getZoom()))); /* ≈2px 屏幕对应经度量 */
  const p1 = map.project([lng0 + dLng, lat0]);
  const p2 = map.project([lng0, Math.max(-84, Math.min(84, lat0 + dLng))]);
  let kx = (p1.x - p0.x) / dLng, ky = (p2.y - p0.y) / dLng;
  if (!isFinite(kx) || Math.abs(kx) < 1e-9) kx = 1e-9;
  if (!isFinite(ky) || Math.abs(ky) < 1e-9) ky = 1e-9;
  return { lng0, lat0, kx, ky };
}
function pickTrain(px, py, radius) {
  let best = null, bd = radius * radius;
  const J = pickJacobian(px, py);
  for (let n = 0; n < visibleTrips.length; n++) {
    const sx = (visibleXY[n * 2] - J.lng0) * J.kx;
    const sy = (visibleXY[n * 2 + 1] - J.lat0) * J.ky;
    const d = sx * sx + sy * sy;
    if (d < bd) { bd = d; best = visibleTrips[n]; }
  }
  return best;
}
// 收集点击半径内全部列车（按屏幕距离升序），用于叠加弹窗
function collectTrains(px, py, radius) {
  const out = [], bd = radius * radius;
  const J = pickJacobian(px, py);
  for (let n = 0; n < visibleTrips.length; n++) {
    const sx = (visibleXY[n * 2] - J.lng0) * J.kx;
    const sy = (visibleXY[n * 2 + 1] - J.lat0) * J.ky;
    const d = sx * sx + sy * sy;
    if (d <= bd) out.push({ trip: visibleTrips[n], d2: d });
  }
  out.sort((a, b) => a.d2 - b.d2);
  return out;
}
// 多辆叠加：在点击处弹紧凑选择小窗（液态玻璃卡片，样式对齐车辆详情卡，自动贴边）
function showTrPick(list, px, py) {
  if (!list.length) { trPickEl.classList.remove('show'); return; }
  const rows = list.map((o, i) => {
    const t = o.trip;
    const ln = (t.lines || [])[0];
    const col = lineColor.get(ln) || t.color || '#4f8ef7';
    const ic = trainIconIdx(t, ln);
    const icHtml = ic >= 0
      ? '<span class="tp-ic" style="' + iconStyle(ic) + '"></span>'
      : '<span class="tp-ic tp-ic-fb" style="color:' + col + ';background:' + col + '22">' + ICO.train + '</span>';
    const title = t.nm || ln || t.i || '#' + t.t;
    const sub = (t.jas ? t.jas[0] + ' → ' + t.jas[t.jas.length - 1] : '') + ' · ' + fmtHm(t.dep[0]) + '–' + fmtHm(t.arr[t.arr.length - 1]);
    return '<div class="tp-it" data-i="' + i + '">' + icHtml + '<span class="tp-tx"><div class="tp-t">' + esc(title) + (t.dly > 0 ? '<span class="sbdly">+' + Math.round(t.dly) + '</span>' : '') + '</div><div class="tp-s">' + esc(sub) + '</div></span></div>';
  }).join('');
  trPickEl.innerHTML = '<div class="tp-hd"><span class="tp-q">您想查看的是哪一辆？</span><button class="tp-x" title="关闭">×</button></div>' + rows;
  trPickEl.classList.add('show');
  trPickEl.style.left = px + 'px'; trPickEl.style.top = py + 'px';
  const box = trPickEl.getBoundingClientRect(), mc = map.getContainer().getBoundingClientRect();
  let l = px, tp = py;
  if (l + box.width > mc.right - 6) l = px - box.width - 8;
  if (tp + box.height > mc.bottom - 6) tp = py - box.height - 8;
  trPickEl.style.left = Math.max(4, l) + 'px'; trPickEl.style.top = Math.max(4, tp) + 'px';
  // 以点击点为锚绽开：按贴边后浮窗相对点击点的位置，把 transform-origin 落到靠近点击点的一角
  const ox = (l < px - box.width / 2) ? 'right' : 'left';
  const oy = (tp < py - box.height / 2) ? 'bottom' : 'top';
  trPickEl.style.transformOrigin = ox + ' ' + oy;
  trPickEl.querySelector('.tp-x').onclick = (ev) => { ev.stopPropagation(); trPickEl.classList.remove('show'); };
  trPickEl.querySelectorAll('.tp-it').forEach(it => it.onclick = (ev) => {
    ev.stopPropagation();
    trPickEl.classList.remove('show');
    showTrainDetail(list[parseInt(it.dataset.i, 10)].trip);
  });
}
function onMapClick(e) {
  if (!dataReady || !liveOn) return;
  const px = (e.offsetX !== undefined ? e.offsetX : e.point && e.point.x);
  const py = (e.offsetY !== undefined ? e.offsetY : e.point && e.point.y);
  /* EXP train3d:3D 命中直接出车次卡并阻断穿透(不再落到车站/2D 拾取) */
  if (window.__T3D && window.__T3D.f > 0.3) {
    const h3 = window.__T3D.pickAt(px, py);
    if (h3) { showTrainDetail(h3); return; }
  }
  const hits = collectTrains(px, py, 14);
  const lowZ = map.getZoom() < 10; // 低 zoom（国家/城市级）抑制列车点击，避免密集区误触弹窗/详情
  if (!lowZ) {
    if (hits.length === 1) { showTrainDetail(hits[0].trip); return; }
    if (hits.length > 1) { showTrPick(hits, px, py); return; }
  }
  trPickEl.classList.remove('show');
  // 站点：查询圆点层 stas + 站名标签层 stas-label；加触控感知容差（bbox）；多命中取屏幕最近者
  // 容差随 zoom 自适应：低 zoom（国家/城市级、站密）收窄，避免误触乱飞；高 zoom（区内）保持「一点就到」
  const pt = (e.offsetX !== undefined) ? [px, py] : e.point;
  const oe = e.originalEvent || {};
  const touch = (oe.pointerType === 'touch' || oe.pointerType === 'pen');
  const r = touch ? (lowZ ? 12 : 22) : (lowZ ? 6 : 12);
  const box = [[pt[0] - r, pt[1] - r], [pt[0] + r, pt[1] + r]];
  const feats = map.queryRenderedFeatures(box, { layers: ['stas', 'stas-label'] });
  if (feats.length) {
    let best = feats[0], bd = Infinity;
    for (const f of feats) {
      const c = f.geometry && f.geometry.coordinates; if (!c) continue;
      const pr = map.project(c);
      const dx = pr.x - pt[0], dy = pr.y - pt[1], d = dx * dx + dy * dy;
      if (d < bd) { bd = d; best = f; }
    }
    showStationDetail(best.properties.station, best.geometry.coordinates, best.properties.line, best.properties.op);
    return;
  }
  // 空白
  stopFollow();
  liveDetailTrip = null;
  closeDetail();
  clearHighlight();
  $('routeRes').style.display = 'none';
}

/* ---------------- 详情卡 ---------------- */
let detailTimer = 0, stopFocusTimer = 0;
function openDetail() {
  clearTimeout(detailTimer);
  if (window.innerWidth <= 640) $('dock').classList.add('hide');
  detailEl.classList.add('show');
}
function closeDetail() {
  clearTimeout(detailTimer);
  detailEl.classList.remove('show');
  if (window.innerWidth <= 640) $('dock').classList.remove('hide');
}
/* ---- 移动端详情卡:头部行即把手,上下拖拽三档吸附(折叠/中/全),轻点头部在折叠↔展开间切换,档位记忆 ----
   桌面端(>640px)不启用:空间充足,卡片保持内容自适应高度 */
(function () {
  const el = document.getElementById('detail');
  if (!el) return;
  const MQ = window.matchMedia ? matchMedia('(max-width:640px)') : null;
  const KEY = 'mjr3d_dh';
  /* 动态视口(跟随地址栏收展/刘海),与 CSS dvh 一致,防止拖拽上限按大视口算导致顶部顶出 */
  const vh = () => Math.max(320, (window.visualViewport ? window.visualViewport.height : window.innerHeight) || 640);
  const hOf = m => m === 'fold' ? 68 : m === 'medium' ? Math.round(vh() * .62) : Math.round(vh() * .92);
  /* 默认中档:打开即有状态/按钮/时间线,又给地图留空间;fold 仅通过向下拖拽达成(最小化) */
  let mode = localStorage.getItem(KEY) === 'full' || localStorage.getItem(KEY) === 'medium' || localStorage.getItem(KEY) === 'fold' ? localStorage.getItem(KEY) : 'medium';
  function apply(m) {
    mode = m;
    el.classList.toggle('fold', m === 'fold');
    el.classList.toggle('medium', m === 'medium');
    el.classList.toggle('full', m === 'full');
    el.style.height = '';
    localStorage.setItem(KEY, m);
  }
  /* 档位切换动画:用 Web Animations API 驱动高度平滑过渡(带轻微弹簧 overshoot),
     比 CSS transition 更可靠(部分环境 backdrop-filter 组合下 CSS transition 不触发) */
  let anim = null;
  function snapTo(m) {
    if (anim) { anim.cancel(); anim = null; }
    const from = el.offsetHeight;
    el.classList.remove('dragging');
    apply(m);
    const to = el.offsetHeight;
    if (Math.abs(from - to) < 2) return;
    /* 第十版:严禁回弹——基线 240ms cubic-bezier(.4,0,.2,1)(旧 .34,1.45,.44,1 有 overshoot);
       减弱动效直接落位,不产生动画 */
    if (window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    el.style.height = from + 'px';
    anim = el.animate(
      [{ height: from + 'px' }, { height: to + 'px' }],
      { duration: 240, easing: 'cubic-bezier(.4,0,.2,1)', fill: 'both' }
    );
    anim.onfinish = () => { anim.cancel(); anim = null; el.style.height = ''; };
  }
  apply(mode);
  /* 保险:真实触摸在 pointerup 后浏览器会合成 click 并向上冒泡,
     在冒泡阶段拦截窗口内的 click(按钮等目标监听器已先触发),
     防止冒泡到地图/全局空白点击逻辑误关闭窗口 */
  el.addEventListener('click', e => { e.stopPropagation(); });
  let drag = null;
  el.addEventListener('pointerdown', e => {
    if (MQ && !MQ.matches) return;
    if (!el.classList.contains('show')) return;
    if (e.target.closest('button')) return;
    if (!e.target.closest('.d-h')) return;
    if (anim) { anim.cancel(); anim = null; el.style.height = ''; }
    drag = { y: e.clientY, h: el.offsetHeight, moved: false };
    try { el.setPointerCapture(e.pointerId); } catch (_) {}
  });
  el.addEventListener('pointermove', e => {
    if (!drag) return;
    if (e.cancelable) e.preventDefault();   /* 配合 touch-action:none,拖拽期间禁止页面随手指滚动 */
    const dy = e.clientY - drag.y;
    if (Math.abs(dy) > 8) drag.moved = true;
    if (!drag.moved) return;
    el.classList.add('dragging');
    document.body.style.overflow = 'hidden';
    el.style.height = Math.max(68, Math.min(Math.round(vh() * .92), drag.h - dy)) + 'px';
  });
  function endDrag() {
    if (!drag) return;
    const wasDrag = drag.moved;
    const h = el.offsetHeight;
    drag = null;
    el.classList.remove('dragging');
    document.body.style.overflow = '';
    /* 点击头部:只向更展开的档位递进(fold→medium→full),绝不收起、绝不关闭——
       收起只靠向下拖拽;杜绝"点一下窗口缩成胶囊,再点同一位置落在窗口外误触地图关闭" */
    if (!wasDrag) {
      if (mode === 'fold') snapTo('medium');
      else if (mode === 'medium') snapTo('full');
      return;
    }
    const targets = [['fold', 68], ['medium', Math.round(vh() * .62)], ['full', Math.round(vh() * .92)]];
    let best = targets[0];
    for (const t of targets) if (Math.abs(h - t[1]) < Math.abs(h - best[1])) best = t;
    snapTo(best[0]);
  }
  el.addEventListener('pointerup', endDrag);
  el.addEventListener('pointercancel', endDrag);
})();
function showTrainDetail(t) {
  liveDetailTrip = t;
  fetchPlatmap(); /* 站台号数据按需拉:到达后 refreshPlatConsumers 回填本卡各行 */
  /* 打开详情卡时自动收起菜单:走 __sideSet 才有两阶段收拢动画,硬摘 class 会瞬间消失 */
  if (window.__sideSet) window.__sideSet(false);
  else if (!sideEl.classList.contains('collapsed')) { sideEl.classList.add('collapsed'); syncSideBtn(); }
  openDetail();
  updateDetailLive(t, null, curMin(), true);
  /* 列车恰好已终到/未进入运行窗时 updateDetailLive 提前返回,详情壳未重建(#dClose 等不存在),
     直接绑定事件会抛 TypeError 中断点击链路——此时关闭详情卡并退出 */
  if (!$('dClose')) { closeDetail(); liveDetailTrip = null; return; }
  $('dClose').onclick = () => { closeDetail(); liveDetailTrip = null; if (followTrip) stopFollow(); };
  $('dFollow').onclick = () => { if (followTrip === t) stopFollow(); else startFollow(t); };
  $('dLoc').onclick = () => {
    const p = trainPosition(t, windowShift(t, curMin()));
    if (p) map.flyTo({ center: [p[0], p[1]], zoom: Math.max(map.getZoom(), 12), pitch: 55, duration: 1200 });
  };
  /* 併结切换:点击按钮切到伙伴列车的详情/跟随视角 */
  detailEl.querySelectorAll('.d-cpl .cplbtn').forEach(btn => {
    const ci = parseInt(btn.dataset.ci, 10);
    btn.onclick = () => {
      const c = (t.cpl || [])[ci];
      if (!c || !c.p) return;
      if (followTrip === t) { stopFollow(true); startFollow(c.p); }
      else showTrainDetail(c.p);
    };
  });
}
/* ===== 车头图标线路选择 =====
 * 京滨东北线(JK)列车在时刻表数据中线路标注为 ['東海道本線','東北本線',(,'根岸線')],
 * 此前匹配取第一个命中线路'東海道本線' → 图集143(JR西日本W223,银灰车身+黄绿带),
 * 缩略图视觉与山手线E235(109,亮绿)混淆, 被误报为"用了山手线图标"。
 * 修复: JK列车优先命中'根岸線'条目(=300, E233系京滨东北线天蓝车头);
 * 多线路直通列车跳过共享干道(山手線/東海道本線/東北本線)取第一个有图集的具体线路。 */
const ICON_SKIP_LINES = new Set(['山手線', '東海道本線', '東北本線']);
/* 山手环 30 站（normName 归一化后形态）：山手線本线列车=运行段起终点均在此环上。
   山手线不给其他列车行驶；共享轨道段的直通（上野東京線/湘南新宿/相鉄直通等）走并行干道，
   起终点在环外 → 不会被误判为本线车 */
const YAMANOTE_RING = new Set(['東京','神田','秋葉原','御徒町','上野','鶯谷','日暮里','西日暮里','田端','駒込','巣鴨','大塚','池袋','目白','高田馬場','新大久保','新宿','代々木','原宿','渋谷','恵比寿','目黒','五反田','大崎','品川','高輪ゲートウェイ','田町','浜松町','新橋','有楽町']);
/* 直通列车车体所属系统线路: 武藏野线直通(京葉線/中央本線/横須賀線方向)列车车体均为E231武藏野线涂装,
 * 优先用武藏野線图标而非直通对方线路 */
const ICON_PRIORITY_LINES = new Set(['武蔵野線']);
/* JK 专属停站(上野東京線/宇都宮線/高崎線等直通列车不停靠, 京滨东北线普通列车停靠):
 * 用于识别线路仅标[東海道本線,東北本線]的 JK 列车(大宮→蒲田 等, 不经根岸線) */
const JK_ONLY_STA = new Set(['与野', '北浦和', '南浦和', '蕨', '西川口', '川口', '東十条', '王子', '上中里', '大井町', '大森', '蒲田', '桜木町', '関内', '石川町', '山手', '根岸', '磯子', '新子安', '新杉田', '洋光台', '港南台', '本郷台']);
function isKeihinTohokuTrip(t) {
  if (!t || !t.lines || !t.lines.length) return false;
  if (t._jk !== undefined) return t._jk;
  let jk = false;
  if (t.lines.includes('根岸線') || t.lines.includes('京浜東北線')) jk = true;
  else if (t.lines.length === 2 && t.lines.includes('東海道本線') && t.lines.includes('東北本線')) {
    for (let i = 0; i < t.N && !jk; i++) if (JK_ONLY_STA.has(normName(t.jas[i]))) jk = true;
  }
  t._jk = jk;
  return jk;
}
/* 大阪地铁中央线(Osaka Metro Chuo Line)专用消歧:
 * 时刻表源(tmaps)把该线记为裸名「中央線」,与图集中 JR东日本/东海中央线的键「中央線」
 * (=22, E233系)碰撞,导致中央线列车误配 JR 东日本车头。JR 东日本/东海在 tmaps 中均用
 * 「中央本線」命名,裸「中央線」仅大阪地铁使用;再用中央线独占站名二次确认,杜绝误伤
 * (JR 中央本線列车停靠东京/新宿/高尾等,不在此集合)。几何段名「4号線(中央線)」的路径
 * 由图集新增的同名键直接解析。 */
const OSAKA_METRO_CHUO_STATIONS = new Set(['夢洲', 'コスモスクエア', '大阪港', '朝潮橋', '弁天町', '九条', '阿波座', '本町', '堺筋本町', '谷町四丁目', '森ノ宮', '緑橋', '深江橋', '高井田', '長田', '荒本', '吉田', '新石切', '生駒']);
function isOsakaMetroChuoTrip(t) {
  if (!t || !t.lines || !t.lines.length) return false;
  if (t._omc !== undefined) return t._omc;
  let omc = false;
  if (t.lines.includes('中央線')) {
    const jas = t.jasN || [];
    for (let i = 0; i < jas.length; i++) if (OSAKA_METRO_CHUO_STATIONS.has(jas[i])) { omc = true; break; }
  }
  t._omc = omc;
  return omc;
}
/* 南阿蘇鉄道直通(MT-4000形 高森線↔JR豊肥本線 肥後大津)专用消歧:
 * 2023-07-15 起南阿蘇鉄道 MT-4000形 1 日 2 往复直通 JR 豊肥本線至肥後大津,
 * tmaps 中此类班次 lines = ['豊肥本線','高森線'],此前按行首命中豊肥本線
 * (=318, JR九州 815系)显示 JR 车头;改为命中高森線(南阿蘇鉄道 MT-4000形)。
 * 豊肥本線本线的 JR 班次(lines 不含高森線)不受影响。 */
function isMinamiasoThroughTrip(t) {
  if (!t || !t.lines || !t.lines.length) return false;
  if (t._mas !== undefined) return t._mas;
  const mas = t.lines.indexOf('豊肥本線') >= 0 && t.lines.indexOf('高森線') >= 0;
  t._mas = mas;
  return mas;
}
/* ===== 同名异司消歧(round1b, 2026-11-03) =====
 * 图集键按几何命名空间建键(山陽線=JR西 / 山陽本線=JR九 / 東海道線=JR西 / 東北線=JR東…),
 * 图标查找却按时刻表命名空间(tmaps lines)精确查单键平表,同名异司键必有一方错配
 * (错配规模与证据见 icon-audit 2026-11-03: 三日型合计约 9.7k 班次)。
 * 此处做「事后重定向」: 仅当旧逻辑命中的键恰为 5 个错配键(山陽本線/東海道本線/東北本線/
 * 中央本線/総武本線)且站序属于被错配运营商时才改判; 直通统一图标/ JK / 大阪メトロ中央 /
 * 成田線 / 特急爱称等既有路径不经过本层, 行为保持不变。
 * 站集由 segments3d 段属性 op 多数决真值推导(2026-11-03):
 *   SANYO_WEST_STA = JR西 山陽線段站(剔除下関, 避免误捕 JR九 下関↔門司)
 *                    ∪ 山陰本線 下関→長門市 直通站(该段几何缺失, station_map 补段缺口);
 *   TOKAIDO_EC_STA = JR東+JR東海 東海道線段站 − JR西 関西段站(米原为 JR西/東海交界, 已剔除);
 *   CHUO_TOKAI_STA = JR東海 中央線+飯田線段站 − JR東 中央線段站(塩尻为交界, 已剔除);
 *   SOBU_EAST_STA  = 総武線几何段去枢纽「千葉」后东千葉可达连通分量 ∪ 旭→銚子几何缺段站。
 * round6 补充: 総武本線支路另承担一处同运营商错车型残留(西段快速走廊, 见
 *   SOBU_RAPID_WEST_STA / r1bKeyOf 注释), 其余路径与语义不变。
 * 判定结果按班次记忆(t._r1b*), 热路径无按帧字符串扫描。 */
const SANYO_WEST_STA = new Set(['はりま勝原','ひめじ別所','万富','三原','三石','上道','上郡','下松','中庄','中野東','五日市','人丸','倉敷','備後赤坂','光','入野','八本松','兵庫','前空','加古川','北長瀬','南岩国','厚東','厚狭','吉永','向洋','和木','和気','和田岬','嘉川','四辻','土山','垂水','埴生','塩屋','大久保','大畠','大竹','大道','大野浦','大門','天神川','姫路','宇部','安芸中野','宝殿','宮内串戸','宮島口','富海','寺家','小串','小月','小野田','尾道','岡山','岩国','岩田','島田','川棚温泉','幡生','広島','庭瀬','廿日市','御着','徳山','戸田','新下関','新井口','新倉敷','新南陽','新山口','新白島','新長田','明石','曽根','有年','朝霧','本由良','本郷','東加古川','東尾道','東岡山','東福山','松永','柳井','柳井港','横川','櫛ヶ浜','河内','海田市','滝部','瀬戸','瀬野','熊山','特牛','玖波','田布施','由宇','白市','相生','神代','神戸','福山','福川','竜野','笠岡','糸崎','網干','舞子','英賀保','藤生','西川原','西広島','西明石','西条','西阿知','西高屋','通津','里庄','金光','長府','長門市','防府','阿品','阿川','須磨','須磨海浜公園','高島','魚住','鴨方','鷹取']);
const TOKAIDO_EC_STA = new Set(['三ヶ根','三島','三河三谷','三河塩津','三河大塚','三河安城','二宮','二川','六合','共和','函南','刈谷','南大高','原','吉原','名古屋','品川','国府津','垂井','大井町','大垣','大崎','大府','大森','大磯','大船','大高','天竜川','安倍川','安城','富士','富士川','小田原','尾張一宮','尾頭橋','岐阜','岡崎','島田','川崎','平塚','幸田','弁天島','御厨','恵比寿','愛知御津','愛野','戸塚','掛川','新子安','新居町','新川崎','新所原','新橋','新蒲原','早川','有楽町','木曽川','東京','東刈谷','東田子の浦','東神奈川','東静岡','枇杷島','柏原','根府川','横浜','武蔵小杉','沼津','浜松','浜松町','清水','清洲','湯河原','焼津','熱田','片浜','用宗','田町','由比','相見','真鶴','磐田','稲沢','穂積','笠寺','美濃赤坂','興津','舞阪','茅ヶ崎','草薙','荒尾','菊川','蒲原','蒲田','蒲郡','藤枝','藤沢','袋井','西大井','西小坂井','西岐阜','西岡崎','西焼津','豊橋','豊田町','辻堂','近江長岡','逢妻','醒ヶ井','野田新町','金山','金谷','関ヶ原','静岡','高塚','鴨宮','鶴見','鷲津']);
const CHUO_TOKAI_STA = new Set(['七久保','三河一宮','三河大野','三河川合','三河東郷','三河槙原','上市場','上松','上片桐','下地','下山村','下島','下川合','下市田','下平','中井侍','中津川','中部天竜','伊那上郷','伊那八幡','伊那北','伊那大島','伊那小沢','伊那市','伊那本郷','伊那松島','伊那田島','伊那福岡','佐久間','倉本','元善光寺','出馬','切石','勝川','北殿','十二兼','千代','千種','南木曽','原野','古虎渓','名古屋','向市場','唐笠','土岐市','坂下','城西','多治見','大嵐','大曽根','大桑','大海','大田切','天竜峡','奈良井','定光寺','宮ノ越','宮田','小和田','小坂井','小町屋','山吹','川路','市田','平岡','恵那','新城','新守山','日出塩','早瀬','春日井','時又','木ノ下','木曽平沢','木曽福島','本長篠','東上','東新町','東栄','柿平','桜町','武並','毛賀','水窪','江島','池場','沢','沢渡','洗馬','浦川','温田','湯谷温泉','為栗','牛久保','瑞浪','田切','田本','田畑','田立','相月','神領','美乃坂本','羽場','船町','茶臼山','落合川','藪原','豊川','豊橋','贄川','赤木','野尻','金山','金野','釜戸','長山','長篠城','門島','須原','飯島','飯田','駄科','駒ヶ根','高蔵寺','高遠原','鳥居','鶯巣','鶴舞','鼎']);
const SOBU_EAST_STA = new Set(['佐倉','倉橋','八日市場','八街','南酒々井','四街道','干潟','成東','日向','旭','東千葉','松尾','松岸','榎戸','横芝','物井','猿田','都賀','銚子','飯岡']);
/* round6+round7: 総武快速走廊西段 —— 走廊站集 = 東京⇔千葉 快速 10 个停站。
   round6 锚点仅「站序含東京」(命中 118 班: tmap 22/578/2119/9364); round7 核实
   津田沼⇔千葉 区间快速 14 班(tmap 5464/9396, wd6/sa4/su4)与 118 班同构同车体
   (湘南色 E217/E235 系, 单线総武本線+i='快'+快速停站), 仅因不含東京被旧锚点
   漏掉。统一判据(见 _sobuCls): i='快' 且站序全部落在本走廊站集内 → 横須賀線键。
   该判据对端点无特殊化: 未来新增区间端点(如船橋⇔千葉 区间快速)自动覆盖。
   不受影响: 缓行各停(i≠'快' 且站序含亀戸/平井等走廊外各停站, 双重不命中)、
   東西線直通快速(站序含中野/三鷹等走廊外站)、千葉以東班次(SOBU_EAST_STA
   优先判 'E'→兜底, 行为不变)。与 SOBU_EAST_STA 不相交(round1b 已断言,
   走廊 10 站均在千葉以西)。依据见 round7/REPORT.md §三。 */
const SOBU_RAPID_WEST_STA = new Set(['東京','新日本橋','馬喰町','錦糸町','新小岩','市川','船橋','津田沼','稲毛','千葉']);
function _r1bHas(t, set, memo) {
  if (t[memo] !== undefined) return t[memo];
  const jas = t.jasN || [];
  let hit = false;
  for (let i = 0; i < jas.length; i++) if (set.has(jas[i])) { hit = true; break; }
  t[memo] = hit;
  return hit;
}
/* round6+round7: 総武本線键班次三态分类(每班次一次站扫, 记忆于 t._r1bX):
   'E' = 千葉以東(→图集兜底, 原 SOBU_EAST_STA 语义, 优先定格) ;
   'W' = 西段快速走廊(统一锚点: i='快' 且站序全部落在 SOBU_RAPID_WEST_STA
         走廊站集内, →横須賀線键。round6 仅认「站序含東京」, round7 扩为
         等级感知子集判据: 東京⇔千葉/津田沼 118 班满足新判据结果不变,
         津田沼⇔千葉 区间快速 14 班新增命中, 未来新区间端点自动覆盖) ;
   0 = 其他(保持原键)。单遍扫描, 稳态仅一次记忆读, 热路径增量≈0
   (实测见 round6/REPORT.md)。 */
function _sobuCls(t) {
  if (t._r1bX !== undefined) return t._r1bX;
  const jas = t.jasN || [];
  let e = false, w = t.i === '快' && jas.length > 0;
  for (let i = 0; i < jas.length; i++) {
    if (SOBU_EAST_STA.has(jas[i])) { e = true; break; }      /* E 优先: 命中即定格 */
    if (w && !SOBU_RAPID_WEST_STA.has(jas[i])) w = false;    /* 走廊外站 → 非西段快速走廊 */
  }
  t._r1bX = e ? 'E' : w ? 'W' : 0;
  return t._r1bX;
}
/* key = 旧逻辑刚命中的图集键; 返回重定向目标: '山陽線' / '横須賀線' / '__FB__'(图集兜底) / null(不重定向)。
   東北本線在来线班次几何 op 单值=JR東(宇都宮線/利府支線), 无需站序判定直接改判兜底(湘南色)。
   総武本線支路(round6+round7): 先判千葉以東→兜底(原行为); 再判西段快速走廊——
   i='快' 且站序全在走廊站集内的快速(東京⇔千葉/津田沼 及 津田沼⇔千葉 区间车)
   应挂湘南色(横須賀線键, 与多线総武快速支路同车体), 不挂総武緩行黄;
   其余西段班次(缓行各停/東西線直通快速)保持原键。 */
function r1bKeyOf(t, key) {
  if (key === '山陽本線') return _r1bHas(t, SANYO_WEST_STA, '_r1bS') ? '山陽線' : null;
  if (key === '東海道本線') return _r1bHas(t, TOKAIDO_EC_STA, '_r1bT') ? '__FB__' : null;
  if (key === '東北本線') return '__FB__';
  if (key === '中央本線') return _r1bHas(t, CHUO_TOKAI_STA, '_r1bC') ? '__FB__' : null;
  if (key === '総武本線') {
    const c = _sobuCls(t);
    return c === 'E' ? '__FB__' : c === 'W' ? '横須賀線' : null;
  }
  return null;
}
/* v = 旧逻辑该键对应的索引; 命中重定向时返回新索引, 否则原样返回 */
function r1bIdx(t, key, v) {
  const rk = r1bKeyOf(t, key);
  if (!rk) return v;
  if (rk === '__FB__') return ATLAS.fallback !== undefined ? ATLAS.fallback : v;
  const w = ATLAS.line[rk];
  return w !== undefined ? w : v;
}
function lineIconFor(t) {
  if (!ATLAS || !t || !t.lines) return -1;
  /* 山手線本线列车（运行段起终点都在山手环上）统一 E235 绿头：
     必须在 allSkip→fallback 之前，否则共享段本线车 lines=[東海道,東北,山手] 先命中 E217 兜底 */
  if (t.lines.includes('山手線') && t.jasN && t.jasN.length >= 2 && YAMANOTE_RING.has(t.jasN[0]) && YAMANOTE_RING.has(t.jasN[t.jasN.length - 1])) {
    const v = ATLAS.line['山手線']; if (v !== undefined) return v;
  }
  if (isKeihinTohokuTrip(t)) { const v = ATLAS.line['根岸線']; if (v !== undefined) return v; }
  if (isOsakaMetroChuoTrip(t)) { const v = ATLAS.line['大阪メトロ中央線']; if (v !== undefined) return v; }
  if (isMinamiasoThroughTrip(t)) { const v = ATLAS.line['高森線']; if (v !== undefined) return v; }
  if (t.lines.length > 1) {
    /* 直通系统线路优先: 武藏野线(E231武藏野色) > 湘南色系统(横須賀線 E217/E235系1000番台; 含総武快速→成田/房総方向快速) */
    for (const ln of ICON_PRIORITY_LINES) { if (t.lines.includes(ln)) { const v = ATLAS.line[ln]; if (v !== undefined) return v; } }
    const yv = ATLAS.line['横須賀線'];
    if (t.lines.includes('横須賀線') && yv !== undefined) return yv;
    /* 総武快速系: 多线路含'総武本線'且不含緩行特征(中央本線/東京メトロ東西線) = 東京⇔成田/千葉/房総直通快速, 车体为湘南色(E217等), 非総武緩行黄色(E235so) */
    if (t.lines.includes('総武本線') && !t.lines.includes('中央本線') && !t.lines.includes('東京メトロ東西線') && yv !== undefined) return yv;
    for (const ln of t.lines) { if (ICON_SKIP_LINES.has(ln)) continue; const v = ATLAS.line[ln]; if (v !== undefined) return r1bIdx(t, ln, v); }
    /* 多线路但全是共享干道(上野東京線/宇都宮線等直通, 如 [東海道本線,東北本線]):
       不再取'東海道本線'的西日本W223(143, 灰+黄绿带, 与山手线E235视觉混淆),
       改用东日本E217湘南色通用通勤车兜底图 */
    if (ATLAS.fallback !== undefined) return ATLAS.fallback;
  }
  /* 成田線: 图集键误配为N'EX特急E259(127), 成田线普通车(成田⇔我孫子 / 佐原⇔鹿島神宮)改用东日本通用通勤车兜底 */
  if (t.lines.length === 1 && t.lines[0] === '成田線' && ATLAS.fallback !== undefined) return ATLAS.fallback;
  for (let li = 0; li < t.lines.length; li++) {
    if (t.lines.length > 1 && t.lines[li] === '山手線') continue;
    const v = ATLAS.line[t.lines[li]]; if (v !== undefined) return r1bIdx(t, t.lines[li], v);
  }
  return -1;
}
/* 图集车头贴图(详情卡/浮窗与地图同源, round5 2026-11-03):
   旧版此处有单线几何名捷径(t.lines.length===1 && ATLAS.line[lineName] 直查),
   详情卡以几何段名(東海道線/中央線…)为键查图集, 绕过 lineIconFor 内的同名异司
   重定向层(round1b)——单线東海道本線/中央本線等班次地图已改判兜底湘南色,
   详情卡仍显示旧键(141/22), 两路径不同源(auditC §5.1)。
   现统一为与渲染循环完全相同的解析链: 爱称 → lineIconFor → ATLAS.line[lineName] → fallback,
   其中 lineName(详情卡传当前几何段名 p[3]、浮窗传 lines[0])仅在 lineIconFor 无解时查,
   对应渲染循环的第三级 ATLAS.line[p[3]]; JK/大阪メトロ中央/南阿蘇/山手环/直通优先/
   総武快速/成田線/r1b 重定向等分支全部在 lineIconFor 内, 行为与地图逐班次一致。 */
function trainIconIdx(t, lineName) {
  if (!ATLAS) return -1;
  if (t.nm && ATLAS.tokkyu[t.nm] !== undefined) return ATLAS.tokkyu[t.nm];
  const li = lineIconFor(t);
  if (li >= 0) return li;
  if (lineName) { const pv = ATLAS.line[lineName]; if (pv !== undefined) return pv; }
  return ATLAS.fallback;
}
function iconStyle(icIdx) {
  if (icIdx < 0 || !ATLAS) return '';
  const sc = 0.75; /* 30px 盒 / 40px 图 */
  const col = icIdx % ATLAS.cols, row = Math.floor(icIdx / ATLAS.cols);
  const png = ATLAS_KEY === 'cute' ? 'https://jr-static.suki.ing/data/train_icons_atlas_cute.png' : (ATLAS_KEY === 'vector' ? 'https://jr-static.suki.ing/data/train_icons_atlas_vec.png' : 'https://jr-static.suki.ing/data/train_icons_atlas.png?v=10');
  return 'background-image:url(' + png + ');background-size:' + (ATLAS.size[0] * sc) + 'px ' + (ATLAS.size[1] * sc) + 'px;' +
    'background-position:-' + ((col * ATLAS.cell[0] + 2) * sc) + 'px -' + ((row * ATLAS.cell[1] + 2) * sc) + 'px;';
}
/* ============ 列车百科（ressha-wiki，惰性加载，全路径防御） ============
   取代原「班次」栏目:折叠信息框,点击展开该班次车型的维基百科介绍。
   车型解析与车头图标同源(特急爱称 → 途经线路 → 图集兜底),保证百科内容
   与抽屉头部显示的车头一致;同键下的其他候选车型以「其他车型」切换呈现。
   数据:本地索引 data/train_wiki_map.json(站点键→车型清单) +
        远程 https://ressha-wiki.suki.ing/data/<车型>.json (ooep/ressha-wiki 静态镜像,含 CORS) */
const RESSHA_BASE = 'https://ressha-wiki.suki.ing/data/';
const ICO_CHEV_D = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>';
let _twMap = null, _twMapP = null;        // train_wiki_map.json 会话缓存
const _resshaFiles = new Map();           // 车型 JSON 会话缓存(按车型名)
const _resshaInflight = new Map();        // 进行中的车型请求(按车型名去重)

async function _loadTwMap() {
  if (_twMap) return _twMap;
  if (!_twMapP) {
    _twMapP = fetchJSONWithCache('https://jr-static.suki.ing/data/train_wiki_map.json')
      .then(j => { _twMap = j || {}; })
      .catch(() => { _twMap = {}; });
  }
  await _twMapP;
  return _twMap;
}

/* 与 trainIconIdx/lineIconFor 同序:解析站点为该班次实际选用的图标键。
   特急爱称(tk) → 京浜東北/大阪中央/南阿蘇专属 → 直通优先/跳过共享干道 → 单线;
   返回 null = 站点显示图集兜底图(E217 湘南色通用通勤车) */
function _iconKeyOf(t) {
  if (t.nm && ATLAS && ATLAS.tokkyu[t.nm] !== undefined) return { k: 'tk', v: t.nm };
  const has = l => !!(ATLAS && ATLAS.line[l] !== undefined);
  const lines = t.lines || [];
  let l = null;
  if (isKeihinTohokuTrip(t)) l = '根岸線';
  else if (isOsakaMetroChuoTrip(t)) l = '大阪メトロ中央線';
  else if (isMinamiasoThroughTrip(t)) l = '高森線';
  else if (lines.length > 1) {
    for (const p of ICON_PRIORITY_LINES) if (lines.includes(p) && has(p)) { l = p; break; }
    if (!l) for (const x of lines) { if (ICON_SKIP_LINES.has(x) || !has(x)) continue; l = x; break; }
  } else if (lines.length === 1 && has(lines[0])) l = lines[0];
  if (l && has(l)) {
    /* 与车头图标同序重定向: 百科车型跟随消歧结果(山陽本線→山陽線; 其余错配键→兜底车型清单) */
    const rk = r1bKeyOf(t, l);
    if (rk) { if (rk === '__FB__') return null; if (has(rk)) return { k: 'ln', v: rk }; }
    return { k: 'ln', v: l };
  }
  return null;
}

/* 班次 → { primary, others }:primary = 图标 files[0] 对应车型(与车头一致),其余为同键候选 */
function _wikiVehicles(t, m) {
  const key = _iconKeyOf(t);
  let list = key ? ((key.k === 'tk' ? (m.tk || {}) : (m.ln || {}))[key.v]) : m.fb;
  if (!list || !list.length) return null;   /* 该键无百科车型(如大阪メトロ中央線) */
  return { primary: list[0], others: list.slice(1) };
}

/* 车型名去运营者前缀(仅「其他车型」切换器短显示用) */
const _VOP_PREFIX = ['JR東日本', 'JR西日本', 'JR東海', 'JR北海道', 'JR四国', 'JR九州', '新幹線', '国鉄', 'Osaka Metro', 'IGR'];
function _vShort(n) {
  const s = String(n || '');
  for (const p of _VOP_PREFIX) if (s.startsWith(p) && s.length > p.length) return s.slice(p.length);
  return s;
}

async function _fetchRessha(v) {
  if (_resshaFiles.has(v)) return _resshaFiles.get(v);
  if (_resshaInflight.has(v)) return _resshaInflight.get(v);
  const p = fetch(RESSHA_BASE + encodeURIComponent(v) + '.json')
    .then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
    .then(j => { _resshaFiles.set(v, j); _resshaInflight.delete(v); return j; })
    .catch(() => { _resshaInflight.delete(v); return null; /* 失败不写缓存:重试可重新拉取 */ });
  _resshaInflight.set(v, p);
  return p;
}

/* 界面语言 → 日文 → 其他;返回实际采用的百科语言键 */
function _wikiLangKey() { return lang === 'ja' ? '日文' : lang === 'en' ? '英文' : '中文'; }
function _wikiPick(bk) {
  const order = lang === 'ja' ? ['日文', '中文', '英文'] : lang === 'en' ? ['英文', '日文', '中文'] : ['中文', '日文', '英文'];
  for (const k of order) if (bk && bk[k]) return k;
  return '';
}

/* 展开内页中的班次行(原抽屉「班次」栏目移入此处) */
function _wikiTripHtml(t) {
  return t ? '<div class="dw-trip"><span class="lb">' + esc(T().tripId) + '</span>#' + esc(String(t.t)) + ' · ' + esc(t.nm || t.i || '') + '</div>' : '';
}

function _wikiArtHtml(v, vj, t) {
  const veh = (vj && vj['车辆']) || {};
  const nm = veh['名称'] || {};
  const ops = nm['运营者'] || [];
  const bk = veh['百科'] || {};
  const used = _wikiPick(bk);
  const art = used ? bk[used] : null;
  const trip = _wikiTripHtml(t);
  let h = '<div class="dw-name">' + esc(nm['日文'] || v) + (nm['中文'] ? '<small>' + esc(nm['中文']) + '</small>' : '') + '</div>';
  if (ops.length) h += '<div class="dw-op">' + T().wikiOper + '：' + esc(ops.join('・')) + '</div>';
  if (!art) return h + '<div class="dw-none">' + T().wikiEmpty + '</div>' + trip;
  if (art['首段']) h += '<p class="dw-intro">' + esc(art['首段']) + '</p>';
  const secs = art['章节'] || {};
  const keys = Object.keys(secs).filter(k => String(secs[k] || '').trim());
  if (keys.length) {
    h += '<div class="dw-secs">';
    keys.forEach((k, i) => {
      h += '<details class="dw-sec"' + (i === 0 ? ' open' : '') + '><summary>' + esc(k) + '</summary><p>' + esc(secs[k]) + '</p></details>';
    });
    h += '</div>';
  }
  if (art['链接']) h += '<a class="dw-link" href="' + esc(art['链接']) + '" target="_blank" rel="noopener">' + T().wikiFull + '</a>';
  h += trip;
  if (used !== _wikiLangKey()) h += '<div class="dw-note">' + T().wikiNoLocal + '</div>';
  h += '<div class="dw-src">' + T().wikiSrc + '</div>';
  return h;
}

/* 展开态:渲染选中车型(按需拉取),附「其他车型」切换器 */
async function _wikiShow(t, v, vs) {
  const art = $('dWikiArt'), vEl = $('dWikiV');
  if (!art) return;
  t._wikiV = v;
  if (vEl) vEl.textContent = _vShort(v) + (vs.others.length ? ' +' + vs.others.length : '');
  art.innerHTML = '<div class="gd-loading">' + T().wikiLoading + '</div>';
  const vj = await _fetchRessha(v);
  if (detailEl.dataset.tid !== String(t.t) + t.w0) return;   /* 已切走/关闭:丢弃过期写入 */
  if (!vj) {
    art.innerHTML = '<div class="dw-none">' + T().wikiFail + '<br><button class="gd-retry" id="dwRetry">' + T().wikiRetry + '</button></div>' + _wikiTripHtml(t);
    const rb = $('dwRetry');
    if (rb) rb.onclick = () => _wikiShow(t, v, vs);
    return;
  }
  art.innerHTML = _wikiArtHtml(v, vj, t);
  if (vs.others.length) {
    /* 通用特急键(如山陽電鉄特急)可聚合十余款车型:切换器封顶 6 款,其余以 +N 示意,避免刷屏 */
    const MAX_SW = 6, shown = vs.others.slice(0, MAX_SW);
    const sw = document.createElement('div');
    sw.className = 'dw-sw';
    sw.innerHTML = '<span class="dw-sw-t">' + T().wikiOther + '</span>' + shown.map(o =>
      '<button class="dw-chip" data-v="' + esc(o) + '">' + esc(_vShort(o)) + '</button>').join('') +
      (vs.others.length > MAX_SW ? '<span class="dw-more">+' + (vs.others.length - MAX_SW) + '</span>' : '');
    art.appendChild(sw);
    sw.querySelectorAll('.dw-chip').forEach(b => { b.onclick = ev => { ev.stopPropagation(); _wikiShow(t, b.dataset.v, vs); }; });
  }
}

function _wikiBoxHtml() {
  return '<div class="d-wiki" id="dWiki" data-open="0">' +
    '<div class="d-wiki-hd" id="dWikiHd"><span class="lb">' + T().wikiLabel + '</span>' +
    '<span class="mv"><span class="dw-v" id="dWikiV"></span><span class="dw-ar">' + ICO_CHEV_D + '</span></span></div>' +
    '<div class="d-wiki-bd"><div class="dw-in"><div class="dw-art" id="dWikiArt"></div></div></div></div>';
}

/* 抽屉重建后初始化百科框:载索引→定车型→恢复展开态;不影响调用方其余逻辑 */
async function wikiBoxInit(t) {
  const box = $('dWiki'), hd = $('dWikiHd');
  if (!box || !hd) return;
  const m = await _loadTwMap();
  if (detailEl.dataset.tid !== String(t.t) + t.w0) return;   /* 已切走:丢弃过期初始化 */
  const vs = _wikiVehicles(t, m);
  const vEl = $('dWikiV');
  if (!vs) { box.classList.add('na'); if (vEl) vEl.textContent = T().wikiEmpty; return; }
  const sel = (t._wikiV && (t._wikiV === vs.primary || vs.others.indexOf(t._wikiV) >= 0)) ? t._wikiV : vs.primary;
  if (vEl) vEl.textContent = _vShort(sel) + (vs.others.length ? ' +' + vs.others.length : '');
  const open = !!t._wikiOpen;
  box.dataset.open = open ? '1' : '0';
  hd.onclick = () => {
    if (box.dataset.open === '1') { box.dataset.open = '0'; t._wikiOpen = false; return; }
    box.dataset.open = '1'; t._wikiOpen = true;
    _wikiShow(t, sel, vs);
  };
  if (open) _wikiShow(t, sel, vs);   /* 重建时恢复展开(车型数据已会话缓存,瞬间呈现) */
}
/* 併结伙伴已过运行窗(如分割后関空快速先到关西空港)时置灰切换按钮:
   详情卡对未运行列车直接不渲染,按钮保持可点会表现为"点了没反应" */
function syncCplBtns(t, M) {
  const btns = detailEl.querySelectorAll('.d-cpl .cplbtn');
  for (let k = 0; k < btns.length; k++) {
    const btn = btns[k];
    const c = t.cpl[parseInt(btn.dataset.ci, 10)];
    if (!c || !c.p) continue;
    const pm = windowShift(c.p, M);
    const off = pm < c.p.dep[0] - 1e-6 || pm > c.p.arr[c.p.N - 1] + 1e-6;
    if (btn.disabled !== off) btn.disabled = off;
  }
}
function updateDetailLive(t, p, M, rebuild) {
  if (!p) { p = trainPosition(t, windowShift(t, M)); }
  if (!p) return;
  const M2 = windowShift(t, M); // 跨日对齐:午夜后 M 归零,而班次分钟是前一日绝对分钟(如 00:28 → 1468),直接相减会得到 1000+ 分钟的假 ETA
  const col = p[3] ? (lineColor.get(p[3]) || t.color) : t.color;
  const i = locateSeg(t, M2);
  const { dep, arr, N, jas } = t;
  const running = i < N - 1 && M2 <= arr[i+1] + 1e-6;
  const ni = Math.min(i + 1, N - 1); // 已终到时显示终点站,不越界
  const nextNm = jas[ni];
  let eta = '';
  if (running) { const m = Math.max(0, Math.round(arr[ni] - M2)); eta = T().eta + m + T().min; }
  if (rebuild || detailEl.dataset.tid != String(t.t) + t.w0) {
    detailEl.dataset.tid = String(t.t) + t.w0;
    const uniqLines = t.lines || [];
    const dIc = trainIconIdx(t, p && p[3]);
    if (window.__dbgOn) {
      /* 同源金丝雀(round5): 详情卡与地图渲染必须解析出同一图标(同一 p[3] 输入、
         同一解析链, 见 trainIconIdx 头注)。镜像渲染循环取图序(爱称→lineIconFor→
         ATLAS.line[p[3]]→fallback); 仅调试开关(__dbgOn)下断言, 生产默认路径零日志。 */
      let mIc = -1;
      if (t.nm) { const tv = ATLAS.tokkyu[t.nm]; if (tv !== undefined) mIc = tv; }
      if (mIc < 0) mIc = lineIconFor(t);
      if (mIc < 0) { const pv = p && p[3] ? ATLAS.line[p[3]] : undefined; if (pv !== undefined) mIc = pv; }
      if (mIc < 0) mIc = ATLAS.fallback !== undefined ? ATLAS.fallback : -1;
      if (mIc !== dIc) console.warn('[icon-src] drawer/map mismatch t=' + t.t + ' drawer=' + dIc + ' map=' + mIc + ' p3=' + (p && p[3]));
    }
    /* 终着站到着显示口径修正:源时刻表最后一段区间时长可能为 0 分钟(分钟级取整,
       如平日 tmap10345 長崎電気軌道 赤迫→蛍茶屋 51 个班次末段为 0),解码后
       arr[N-1]==dep[N-2],抽屉里终着站到着与倒数第二站完全相同。末段时长非正时,
       用最近一段非零区间时长推算终着到着(数据来源:本班自身 arr/dep 区间时长);
       全段皆零则显式显示 –,绝不沿用上一站的值伪装正常。仅供抽屉展示(表头区间
       +停靠站列表);地图动画/ETA 等仍用原始 arr/dep,不扩大改动。 */
    let arrEnd = t.arr[N-1], arrEndEst = false;
    const lastRunBad = N >= 2 && !(t.arr[N-1] > t.dep[N-2]);
    if (lastRunBad) {
      for (let j = N - 3; j >= 0; j--) {
        const rj = t.arr[j+1] - t.dep[j];
        if (rj > 0) { arrEnd = t.dep[N-2] + rj; arrEndEst = true; break; }
      }
    }
    const arrEndTxt = (lastRunBad && !arrEndEst) ? '–' : fmtHm(arrEnd);
    detailEl.innerHTML =
      '<div class="d-h">' + (dIc >= 0 ? '<span class="d-ic d-ic-img" style="' + iconStyle(dIc) + '"></span>' : '<span class="d-ic" style="color:' + col + ';background:' + col + '22">' + ICO.train + '</span>') +
      '<div class="d-t"><div class="d-nm">' + (t.nm || p[3] || uniqLines[0] || t.i) + '</div>' +
      '<div class="d-sb">' + t.jas[0] + ' → ' + t.jas[N-1] + ' · ' + fmtHm(t.dep[0]) + '–' + arrEndTxt + '</div></div>' +
      '<button class="btn icon d-x" id="dClose">' + ICO.close + '</button></div>' +
      '<div class="d-body">' +
      '<div class="d-meta">' +
      '<div class="mrow"><span class="lb">' + T().status + '</span><span class="mv"><span class="st-badge ' + (running ? 'run' : 'dwell') + '"></span>' + (running ? T().running + ' · ' + Math.round(p[5]) + ' ' + T().kmh : '<b>' + T().dwelling + '</b> @ ' + jas[i]) + (p[6] ? ' <span class="est-tag" title="' + T().estWhy + '">' + T().estTag + '</span>' : '') + (t.dly > 0 ? '<span class="dly-chip">+' + Math.round(t.dly) + T().min + '</span>' : '') + '</span></div>' +
      '<div class="mrow"><span class="lb">' + T().next + '</span><span class="mv">' + nextNm + ' ' + eta + '</span></div>' +
      comfortRowHtml(t) +
      (uniqLines.length ? '<div class="mrow"><span class="lb">' + T().viaLines + '</span><span class="mv">' + uniqLines.slice(0, 4).map(l => '<span class="lnchip" style="background:' + (lineColor.get(l) || '#6e6e6e') + '">' + l + '</span>').join('') + (uniqLines.length > 4 ? ' +' + (uniqLines.length - 4) : '') + '</span></div>' : '') +
      (t.cpl && t.cpl.length ? '<div class="d-cpl mrow"><span class="lb">' + T().cplLabel + '</span><span class="mv">' + t.cpl.map(c => {
        const si = t.jasN.indexOf(c.split);
        const nm = c.name || '';
        const tpl = c.join ? T().cplJoin : T().cplSplit;
        return '<span>' + tpl.replace('{0}', nm).replace('{1}', si >= 0 ? t.jas[si] : c.split) + '</span>' +
          (nm ? '<button class="cplbtn" data-ci="' + t.cpl.indexOf(c) + '">' + T().cplView.replace('{0}', nm) + '</button>' : '');
      }).join('<i class="sep">；</i>') + '</span></div>' : '') +
      _wikiBoxHtml() +
      '<div class="d-wiki d-model na" id="dModelBtn"><div class="d-wiki-hd"><span class="lb">' + (T().m3dRowL || '模型') + '</span><span class="mv"><span class="dw-v" id="dModelV">' + (T().m3dNone || '该车型暂无 3D 模型') + '</span><span class="dw-ar">' + ICO_CHEV_D + '</span></span></div></div>' +
      '</div>' +
      '<div class="d-sep"></div>' +
      '<div class="d-stops"><div class="st-title">' + T().stopsTitle + '<span class="cnt">' + N + ' ' + T().stopsCount + '</span></div>' +
      '<div class="st-list">' +
      (function () {
        let s = '';
        const dlyTag = t.dly > 0 ? '<span class="dlyn">+' + Math.round(t.dly) + '</span>' : '';
        /* 第二回退:LINE_ICON 线路记号(该站无专属站徽章时用),逻辑同 348d471 */
        const _LIC = window.LINE_ICON || {};
        const _licOf = n => {
          if (!n) return '';
          if (_LIC[n]) return _LIC[n];
          const v1 = n.replace(/本線$/, '線');
          if (v1 !== n && _LIC[v1]) return _LIC[v1];
          const v2 = n.replace(/^(東京メトロ|都営地下鉄|京都市営地下鉄|大阪メトロ|横浜市営|札幌市営|名古屋市営|福岡市営|仙台市営|JR|jr)/, '');
          return (v2 !== n) ? _licOf(v2) : '';
        };
        const _tripLics = [];
        for (const ln of (t.lines || [])) { const u = _licOf(ln) || _LIC[ln] || ''; if (u) _tripLics.push({ n: ln, u }); }
        const _tripMatch = st => { for (const x of _tripLics) { if (x.n === st || x.n.endsWith(st) || st.endsWith(x.n)) return x.u; } return ''; };
        const _segLic = seg => {
          if (!seg) return '';
          const d0 = _licOf(seg);
          if (d0) return d0;
          const t0 = _tripMatch(seg);
          if (t0) return t0;
          if (seg.includes('・')) {
            for (const p of seg.split('・')) { const d = _licOf(p) || _tripMatch(p); if (d) return d; }
          }
          const noN = seg.replace(/^\d+号線/, '');
          if (noN !== seg) { const d = _licOf(noN) || _tripMatch(noN); if (d) return d; }
          if (/線$/.test(seg) && !/本線$/.test(seg)) {
            const d = _licOf(seg.replace(/線$/, '本線')) || _tripMatch(seg.replace(/線$/, '本線'));
            if (d) return d;
          }
          return '';
        };
        for (let k = 0; k < N; k++) {
          const upCol = (k > 0) ? (lineColor.get(lineOfPair(t, k - 1)) || '#8899aa') : '';
          const dnCol = (k < N - 1) ? (lineColor.get(lineOfPair(t, k)) || '#8899aa') : '';
          const dotCol = upCol || dnCol;
          /* 第一优先:该站在「本班线路」上的专属站徽章(站号圆标 JY17/A01 等);
             回退1:该站无专属站徽章 → LINE_ICON 线路记号(山手线Y形等);
             回退2:都没有 → 线路色圆点 */
          const ent = (typeof badgeEntriesOf === 'function') ? badgeEntriesOf(t.jas[k]) : null;
          const segThis = (k < N - 1) ? lineOfPair(t, k) : ((k > 0) ? lineOfPair(t, k - 1) : '');
          let b0 = null;
          if (ent && ent.length) {
            if (!ent[0][0]) { b0 = ent[0]; }
            else if (segThis) {
              for (const e of ent) {
                const ln = e[0] || '';
                if (ln && (ln === segThis || ln.includes(segThis) || segThis.includes(ln))) { b0 = e; break; }
              }
            }
          }
          const crop = b0 && b0[3] ? b0[3] : [0, 0, 160, 160];
          const dstIc = (!b0) ? ((k < N - 1 && _segLic(lineOfPair(t, k))) || (k > 0 && _segLic(lineOfPair(t, k - 1))) || '') : '';
          /* 徽章 = 切换开关本体:role/tabindex/aria 挂在徽标元素上(点徽标触发,键盘 Enter/Space 同样聚焦徽标) */
          const vnBtn = ' role="button" tabindex="0" aria-pressed="' + (vnCompact ? 'true' : 'false') + '" aria-label="' + T().vnToggle + '"';
          const midHtml = (b0 && b0[2])
            ? '<span class="stop-badge"' + vnBtn + ' data-sheet="' + b0[2] + '" data-cx="' + crop[0] + '" data-cy="' + crop[1] + '" data-cw="' + crop[2] + '" data-ch="' + crop[3] + '"></span>'
            : (dstIc
              ? '<img class="dst-ic"' + vnBtn + ' src="' + dstIc + '" alt="" loading="lazy">'
              : '<span class="dot"' + vnBtn + ' style="--dc:' + dotCol + '"></span>');
          const tm = [];
          /* 终着站到着用推算值 arrEndTxt(源数据末段 0 分钟时不沿用上一站,见函数头注释) */
          if (k > 0) tm.push('<span class="t-arr">' + T().colArr + (k === N - 1 ? arrEndTxt : fmtHm(t.arr[k])) + dlyTag + '</span>');
          if (k < N - 1) tm.push('<span class="t-dep">' + T().colDep + fmtHm(t.dep[k]) + dlyTag + '</span>');
          /* 徽章开关分钟数口径(第十二版,修第十一版 off-by-one):数字归属「本行站」——
             - 已驶过站(k ≤ i,i 为当前站):进入本站的区间 dep[k-1] → arr[k];
             - 未到达站(k > i,含跨当前站那段):累加时间 arr[k] - dep[i],
               即自当前站发车起到本行站所需总分钟(第 n 站显示到第 n 站所需分钟,
               与第七版注释本意一致;旧实现把行 k 的数字挂到区间 k→k+1,off-by-one,
               致终着行无自己的数字,第十一版在终着行重复挂末段数字补洞又使末两站
               相同,ib8 版移除终着行数字则终着行空白——三态皆不对,本版归位)。
             - 起点行 k=0 上方无区间,固定 0(发车基准点),不留空白;
             - 终着行 k=N-1 的到着时刻用 arrEnd(源数据末段 0 分钟时为推算值,
               见函数头注释),推算结果落到本行数字与到着列,而非仅表头区间。
             连续分钟轴直接相减(跨零点不折叠);时刻缺失或差值非正显 –。
             数字右上角带分钟单位 ′(.gunit,11px 次要字号)。gapn 注入 .vn 内,
             top 由 placeGapns() 精确覆写为相邻两徽标中心中点,并在竖线上留出缺口。 */
          let gapTxt;
          if (k === 0) {
            gapTxt = '0';
          } else {
            const ak = (k === N - 1) ? arrEnd : t.arr[k];
            const gd = (k <= i) ? (ak - t.dep[k - 1]) : (ak - t.dep[i]);
            gapTxt = (Number.isFinite(gd) && gd > 0) ? String(Math.round(gd)) : '–';
          }
          s += '<div class="dstop" data-i="' + k + '"><span class="vn">' +
            (k > 0 ? '<span class="vln up" style="background:' + upCol + '"></span>' : '') +
            midHtml +
            '<span class="gapn">' + gapTxt + (gapTxt !== '–' ? '<i class="gunit">′</i>' : '') + '</span>' +
            (k < N - 1 ? '<span class="vln dn" style="background:' + dnCol + '"></span>' : '') +
            '</span><span class="vc"><span class="vnm">' + esc(t.jas[k]) + '</span><span class="vmeta">' +
            (_platAt(PLATMAP && PLATMAP.t && PLATMAP.t[t.t], k) ? '<span class="vplat" title="' + T().colPlat + '">' + _platAt(PLATMAP && PLATMAP.t && PLATMAP.t[t.t], k).replace(/;/g, '/') + '</span>' : '') +
            (tm.length ? '<span class="vtm">' + tm.join('<i class="sep">·</i>') + '</span>' : '') +
            '</span></span></div>';
        }
        return s;
      })() +
      '</div></div></div>' +
      '<div class="d-act"><button class="btn' + (followTrip === t ? ' on' : '') + '" id="dFollow">' + (followTrip === t ? T().stopFollowBtn : T().followBtn) + '</button>' +
      '<button class="btn" id="dLoc">' + T().locateBtn + '</button></div>';
    /* 3D 模型入口:命中映射才显示(bindDetail 内部判 pathOf) */
    try { M3D.bindDetail(t); } catch (e) {}
    /* 立即标记停靠站状态(已过/停靠中/下一站),并滚动时间线到当前站——不依赖下一帧差异检测 */
    t._dI = i;
    const stl0 = detailEl.querySelector('.d-stops');
    applyVnCompact(); /* 停靠站列表重建后同步徽章开关状态(类/徽标 aria) */
    if (stl0) {
      const ni0 = Math.min(i + 1, N - 1);
      stl0.querySelectorAll('.dstop').forEach(row => {
        const k = parseInt(row.dataset.i, 10);
        row.classList.remove('here', 'next', 'done');
        if (k < i) row.classList.add('done');
        else if (k === i) { if (!running && k < N - 1) row.classList.add('here'); else row.classList.add('done'); }
        if (ni0 > i && k === ni0) row.classList.add('next');
      });
      const actRow = stl0.querySelector('.dstop.here, .dstop.next');
      const listEl = stl0.querySelector('.st-list');
      /* 只滚列表自身,别把外层正文一起带走。用 offsetTop(布局坐标)而不是
         getBoundingClientRect——详情卡刚打开时还在播放缩放/上移动画,缩放后的
         矩形会把窗口算小;列表下半截被正文裁掉时按「露出的那一段」居中 */
      const focusStop = () => {
        const row = listEl.querySelector('.dstop.here, .dstop.next');
        if (!row) return;
        const bd = listEl.closest('.d-body');
        const listTop = listEl.offsetTop, listH = listEl.offsetHeight;
        let visTop = listTop, visBot = listTop + listH, bodyScroll = 0;
        if (bd && bd.clientHeight > 0) {
          bodyScroll = bd.scrollTop;
          visTop = Math.max(listTop - bodyScroll, bd.offsetTop);
          visBot = Math.min(listTop - bodyScroll + listH, bd.offsetTop + bd.clientHeight);
        }
        listEl.scrollTop = row.offsetTop - bodyScroll + row.offsetHeight / 2 - (visTop + visBot) / 2;
      };
      if (actRow && listEl) {
        focusStop();
        /* 车内状况行/站徽是异步补进来的,长高之后可能把聚焦行挤出窗口,再对一次 */
        clearTimeout(stopFocusTimer);
        stopFocusTimer = setTimeout(() => {
          if (liveDetailTrip !== t || !detailEl.classList.contains('show')) return;
          const row = listEl.querySelector('.dstop.here, .dstop.next');
          if (!row) return;
          const lr = listEl.getBoundingClientRect(), rr = row.getBoundingClientRect();
          if (rr.top < lr.top - 1 || rr.bottom > lr.bottom + 1) focusStop();
        }, 600);
      }
      refreshStopBadges(stl0);
    }
    $('dClose').onclick = () => { closeDetail(); liveDetailTrip = null; if (followTrip) stopFollow(); };
    $('dFollow').onclick = () => { if (followTrip === t) stopFollow(); else startFollow(t); };
    $('dLoc').onclick = () => { if (p) map.flyTo({ center: [p[0], p[1]], zoom: Math.max(map.getZoom(), 12), pitch: 55, duration: 1200 }); };
    wikiBoxInit(t); /* 列车百科折叠框:异步载索引/车型数据,与本帧其余逻辑解耦 */
  } else {
    /* 每帧 innerHTML 重写有 GC/排版开销:内容不变时跳过,只写变化行 */
    const st = detailEl.querySelector('.d-meta');
    if (st) {
      const s1 = '<span class="lb">' + T().status + '</span><span class="mv"><span class="st-badge ' + (running ? 'run' : 'dwell') + '"></span>' + (running ? T().running + ' · ' + Math.round(p[5]) + ' ' + T().kmh : '<b>' + T().dwelling + '</b> @ ' + jas[i]) + (p[6] ? ' <span class="est-tag" title="' + T().estWhy + '">' + T().estTag + '</span>' : '') + (t.dly > 0 ? '<span class="dly-chip">+' + Math.round(t.dly) + T().min + '</span>' : '') + '</span>';
      if (s1 !== t._dS1) { st.children[0].innerHTML = s1; t._dS1 = s1; }
      const s2 = '<span class="lb">' + T().next + '</span><span class="mv">' + nextNm + ' ' + eta + '</span>';
      if (s2 !== t._dS2) { st.children[1].innerHTML = s2; t._dS2 = s2; }
      /* 停靠站动态高亮:当前停靠站/已过站/前方下一站 */
      const stl = detailEl.querySelector('.d-stops');
      if (stl && i !== t._dI) {
        t._dI = i;
        const ni2 = Math.min(i + 1, N - 1);
        stl.querySelectorAll('.dstop').forEach(row => {
          const k = parseInt(row.dataset.i, 10);
          row.classList.remove('here', 'next', 'done');
          if (k < i) row.classList.add('done');
          else if (k === i) { if (!running && k < N - 1) row.classList.add('here'); else row.classList.add('done'); }
          if (ni2 > i && k === ni2) row.classList.add('next');
        });
      }
    }
  }
  if (t.cpl && t.cpl.length) syncCplBtns(t, M);
}
let followStartT = 0;
function startFollow(t) {
  followTrip = t;
  followStartT = performance.now();
  if (!liveOn) setLive(true);
  liveDetailTrip = t;
  const p = trainPosition(t, windowShift(t, curMin()));
  if (p) map.flyTo({ center: [p[0], p[1]], zoom: Math.max(map.getZoom(), 11.5), pitch: Math.max(map.getPitch(), 45), duration: 900 });
  toast(T().follow + (t.nm ? ' · ' + t.nm : '') + ' · #' + t.t);
  if (liveDetailTrip) showTrainDetail(t);
  detailEl.classList.add('following');
  const df = $('dFollow'); if (df) { df.classList.add('on'); df.textContent = T().followBtn; }
}
function stopFollow(silent) {
  if (followTrip && !silent) toast(T().followStop);
  followTrip = null;
  trTagEl.classList.remove('show');
  detailEl.classList.remove('following');
  if (liveDetailTrip && $('dFollow')) {
    $('dFollow').classList.remove('on'); $('dFollow').textContent = T().followBtn;
  }
}

/* ---------------- 车站抽屉(时刻表) ---------------- */
const SYM = { '京葉線':'JE','中央線':'JC','総武線':'JB','武蔵野線':'JM','東海道線':'JT','宇都宮線':'JU','高崎線':'JU','山手線':'JY','埼京線':'JA','京浜東北線':'JK','根岸線':'JK','横須賀線':'JO','湘南新宿ライン':'JS','南武線':'JN','鶴見線':'JI','相模線':'SG','八高線':'HG','青梅線':'JC','常磐線':'JJ','水戸線':'JJ','東北本線':'JU','内房線':'JE','外房線':'JE','鹿島線':'JE','成田線':'JE','東海道本線':'JT','総武本線':'JB' };
const OP_SHORT = { '東日本旅客鉄道':'JR東日本','東海旅客鉄道':'JR東海','西日本旅客鉄道':'JR西日本','北海道旅客鉄道':'JR北海道','四国旅客鉄道':'JR四国','九州旅客鉄道':'JR九州','東京地下鉄':'東京メトロ','大阪市高速電気軌道':'Osaka Metro','名古屋市':'名古屋市地下鉄','横浜市':'横浜市地下鉄','東京都':'都営地下鉄','名古屋鉄道':'名鉄','近畿日本鉄道':'近鉄','東武鉄道':'東武','西武鉄道':'西武','京成電鉄':'京成','京王電鉄':'京王','小田急電鉄':'小田急','東急電鉄':'東急','京浜急行電鉄':'京急','南海電気鉄道':'南海','阪急電鉄':'阪急','阪神電気鉄道':'阪神','京阪電気鉄道':'京阪','山陽電気鉄道':'山陽','神戸電鉄':'神鉄','大阪市':'大阪市','東京モノレール':'東京モノレール','多摩都市モノレール':'多摩モノレール','横浜新都市交通':'シーサイドライン','大阪モノレール':'大阪モノレール','埼玉新都市交通':'ニューシャトル','北総鉄道':'北総','首都圏新都市鉄道':'つくばEXP','東京臨海高速鉄道':'りんかい','新京成電鉄':'新京成','スカイレールサービス':'スカイレール','嵯峨野観光鉄道':'嵯峨野トロッコ','六甲山観光':'六甲ケーブル','神戸すまいまちづくり公社':'摩耶ケーブル','皿倉登山鉄道':'皿倉山ケーブル','ハピラインふくい':'ハピライン' };
function opShort(o) { return OP_SHORT[o] || o || ''; }
// 铁道公司名 -> logo 相对路径(相对 index.html)
const OP_LOGO = {
  // JR
  '東日本旅客鉄道':'JR/JR東日本.png','東海旅客鉄道':'JR/JR東海.png','西日本旅客鉄道':'JR/JR西日本.png','北海道旅客鉄道':'JR/JR北海道.png','四国旅客鉄道':'JR/JR四国.png','九州旅客鉄道':'JR/JR九州.png','東海交通事業':'地域鉄道/JR東海交通事業.png',
  // 公営
  '東京都':'公営/東京都交通局.png','名古屋市':'公営/名古屋市交通局.png','横浜市':'公営/横浜市交通局.png','京都市':'公営/京都市交通局.png','神戸市':'公営/神戸市交通局.png','札幌市':'公営/札幌市交通局.png','福岡市':'公営/福岡市交通局.png','仙台市':'公営/仙台市交通局.png','函館市':'公営/函館市企業局.png','熊本市':'公営/熊本市交通局.png','鹿児島市':'公営/鹿児島市交通局.png','大阪市高速電気軌道':'公営/大阪市高速電気軌道.png','札幌市交通事業振興公社':'公営/札幌市交通局.png',
  // 大手私鉄
  '名古屋鉄道':'大手私鉄/名古屋鉄道.png','近畿日本鉄道':'大手私鉄/近畿日本鉄道.png','東武鉄道':'大手私鉄/東武鉄道.png','東急電鉄':'大手私鉄/東急電鉄.png','西武鉄道':'大手私鉄/西武鉄道.png','京成電鉄':'大手私鉄/京成電鉄.png','京王電鉄':'大手私鉄/京王電鉄.png','小田急電鉄':'大手私鉄/小田急電鉄.png','京浜急行電鉄':'大手私鉄/京浜急行電鉄.png','京阪電気鉄道':'大手私鉄/京阪電気鉄道.png','阪急電鉄':'大手私鉄/阪急電鉄.png','阪神電気鉄道':'大手私鉄/阪神電気鉄道.png','南海電気鉄道':'大手私鉄/南海電気鉄道.png','相模鉄道':'大手私鉄/相模鉄道.png','西日本鉄道':'大手私鉄/西日本鉄道.png','東京地下鉄':'大手私鉄/東京メトロ.png','新京成電鉄':'大手私鉄/新京成電鉄.png',
  // 準大手
  '山陽電気鉄道':'準大手系/山陽電気鉄道.png','神戸電鉄':'準大手系/神戸電鉄.png','北総鉄道':'準大手系/北総鉄道.png','首都圏新都市鉄道':'準大手系/首都圏新都市鉄道.png','東京臨海高速鉄道':'準大手系/東京臨海高速鉄道.png','東葉高速鉄道':'準大手系/東葉高速鉄道.png','横浜高速鉄道':'準大手系/横浜高速鉄道.png','泉北高速鉄道':'準大手系/泉北高速鉄道.png','能勢電鉄':'準大手系/能勢電鉄.png','芝山鉄道':'準大手系/芝山鉄道.png','埼玉高速鉄道':'準大手系/埼玉高速鉄道.png','名古屋臨海高速鉄道':'準大手系/名古屋臨海高速鉄道.png','北大阪急行電鉄':'準大手系/北大阪急行.png',
  // 新交通
  '埼玉新都市交通':'新交通/埼玉新都市交通.png','ゆりかもめ':'新交通/ゆりかもめ.png','名古屋ガイドウェイバス':'新交通/名古屋ガイドウェイバス.png','山万':'新交通/山万.png','広島高速交通':'新交通/広島高速交通.png','愛知高速交通':'新交通/愛知高速交通.png','横浜新都市交通':'新交通/横浜新都市交通.png','神戸新交通':'新交通/神戸新交通.png','横浜シーサイドライン':'新交通/横浜新都市交通.png','スカイレールサービス':'新交通/スカイレールサービス.png',
  // モノレール等
  '千葉都市モノレール':'単軌/千葉都市モノレール.png','多摩都市モノレール':'単軌/多摩都市モノレール.png','大阪モノレール':'単軌/大阪モノレール.png','東京モノレール':'単軌/東京モノレール.png','湘南モノレール':'単軌/湘南モノレール.png','舞浜リゾートライン':'単軌/舞浜リゾートライン.png','北九州高速鉄道':'単軌/北九州高速鉄道.png','沖縄都市モノレール':'単軌/沖縄都市モノレール.png',
  // 地域鉄道
  '近江鉄道':'地域鉄道/近江鉄道.png','三岐鉄道':'地域鉄道/三岐鉄道.png','豊橋鉄道':'地域鉄道/豊橋鉄道.png','関東鉄道':'地域鉄道/関東鉄道.png','養老鉄道':'地域鉄道/養老鉄道.png','愛知環状鉄道':'地域鉄道/愛知環状鉄道.png','京福電気鉄道':'地域鉄道/京福電気鉄道.png','秩父鉄道':'地域鉄道/秩父鉄道.png','樽見鉄道':'地域鉄道/樽見鉄道.png','小湊鐵道':'地域鉄道/小湊鉄道.png','叡山電鉄':'地域鉄道/叡山電鉄.png','江ノ島電鉄':'地域鉄道/江ノ島電鉄.png','長良川鉄道':'地域鉄道/長良川鉄道.png','伊豆箱根鉄道':'地域鉄道/伊豆箱根鉄道.png','和歌山電鐵':'地域鉄道/和歌山電鐵.png','伊賀鉄道':'地域鉄道/伊賀鉄道.png','四日市あすなろう鉄道':'地域鉄道/四日市あすなろう鉄道.png','伊勢鉄道':'地域鉄道/伊勢鉄道.png','明知鉄道':'地域鉄道/明知鉄道.png','水間鉄道':'地域鉄道/水間鉄道.png','いすみ鉄道':'地域鉄道/いすみ鉄道.png','信楽高原鐵道':'地域鉄道/信楽高原鐵道.png','富山地方鉄道':'地域鉄道/富山地方鉄道.png','流鉄':'地域鉄道/流鉄.png','箱根登山鉄道':'地域鉄道/小田急箱根.png','伊豆急行':'地域鉄道/伊豆急行.png','えちごトキめき鉄道':'地域鉄道/えちごトキめき鉄道.png','しなの鉄道':'地域鉄道/しなの鉄道.png','北陸鉄道':'地域鉄道/北陸鉄道.png','広島電鉄':'地域鉄道/広島電鉄.png','伊予鉄道':'地域鉄道/伊予鉄道.png','平成筑豊鉄道':'地域鉄道/平成筑豊鉄道.png','道南いさりび鉄道':'地域鉄道/道南いさりび鉄道.png','津軽鉄道':'地域鉄道/津軽鉄道.png','青い森鉄道':'地域鉄道/青い森鉄道.png','アイジーアールいわて銀河鉄道':'地域鉄道/IGRいわて銀河鉄道.png','三陸鉄道':'地域鉄道/三陸鉄道.png','由利高原鉄道':'地域鉄道/由利高原鉄道.png','秋田内陸縦貫鉄道':'地域鉄道/秋田内陸縦貫鉄道.png','山形鉄道':'地域鉄道/山形鉄道.png','阿武隈急行':'地域鉄道/阿武隈急行.png','福島交通':'地域鉄道/福島交通.png','会津鉄道':'地域鉄道/会津鉄道.png','北越急行':'地域鉄道/北越急行.png','長野電鉄':'地域鉄道/長野電鉄.png','上田電鉄':'地域鉄道/上田電鉄.png','アルピコ交通':'地域鉄道/アルピコ交通.png','万葉線':'地域鉄道/万葉線.png','黒部峡谷鉄道':'地域鉄道/黒部峡谷鉄道.png','あいの風とやま鉄道':'地域鉄道/あいの風とやま鉄道.png','のと鉄道':'地域鉄道/のと鉄道.png','IRいしかわ鉄道':'地域鉄道/IRいしかわ鉄道.png','鹿島臨海鉄道':'地域鉄道/鹿島臨海鉄道.png','ひたちなか海浜鉄道':'地域鉄道/ひたちなか海浜鉄道.png','真岡鐵道':'地域鉄道/真岡鐵道.png','野岩鉄道':'地域鉄道/野岩鉄道.png','宇都宮ライトレール':'地域鉄道/宇都宮ライトレール.png','上毛電気鉄道':'地域鉄道/上毛電気鉄道.png','上信電鉄':'地域鉄道/上信電鉄.png','わたらせ渓谷鐵道':'地域鉄道/わたらせ渓谷鐵道.png','銚子電気鉄道':'地域鉄道/銚子電気鉄道.png','富士山麓鉄道':'地域鉄道/富士山麓電気鉄道.png','岳南電車':'地域鉄道/岳南電車.png','静岡鉄道':'地域鉄道/静岡鉄道.png','大井川鐵道':'地域鉄道/大井川鐵道.png','遠州鉄道':'地域鉄道/遠州鉄道.png','天竜浜名湖鉄道':'地域鉄道/天竜浜名湖鉄道.png','えちぜん鉄道':'地域鉄道/えちぜん鉄道.png','福井鉄道':'地域鉄道/福井鉄道.png','WILLER　TRAINS':'地域鉄道/WILLER TRAINS.png','紀州鉄道':'地域鉄道/紀州鉄道.png','北条鉄道':'地域鉄道/北条鉄道.png','井原鉄道':'地域鉄道/井原鉄道.png','錦川鉄道':'地域鉄道/錦川鉄道.png','智頭急行':'地域鉄道/智頭急行.png','若桜鉄道':'地域鉄道/若桜鉄道.png','一畑電車':'地域鉄道/一畑電車.png','岡山電気軌道':'地域鉄道/岡山電気軌道.png','高松琴平電気鉄道':'地域鉄道/高松琴平電気鉄道.png','土佐くろしお鉄道':'地域鉄道/土佐くろしお鉄道.png','阿佐海岸鉄道':'地域鉄道/阿佐海岸鉄道.png','とさでん交通':'地域鉄道/とさでん交通.png','筑豊電気鉄道':'地域鉄道/筑豊電気鉄道.png','甘木鉄道':'地域鉄道/甘木鉄道.png','松浦鉄道':'地域鉄道/松浦鉄道.png','島原鉄道':'地域鉄道/島原鉄道.png','熊本電気鉄道':'地域鉄道/熊本電気鉄道.png','南阿蘇鉄道':'地域鉄道/南阿蘇鉄道.png','くま川鉄道':'地域鉄道/くま川鉄道.png','肥薩おれんじ鉄道':'地域鉄道/肥薩おれんじ鉄道.png','長崎電気軌道':'地域鉄道/長崎電気軌道.png','阪堺電気軌道':'地域鉄道/阪堺電気軌道.png','弘南鉄道':'地域鉄道/弘南鉄道.png','仙台空港鉄道':'地域鉄道/仙台空港鉄道.png','嵯峨野観光鉄道':'地域鉄道/嵯峨野観光鉄道.png','ハピラインふくい':'地域鉄道/ハピラインふくい.png','小田急箱根':'地域鉄道/小田急箱根.png',
  // 鋼索
  '丹後海陸交通':'鋼索鉄道/丹後海陸交通.png','四国ケーブル':'鋼索鉄道/四国ケーブル.png','立山黒部貫光':'鋼索鉄道/立山黒部貫光.png','筑波観光鉄道':'鋼索鉄道/筑波観光鉄道.png','高尾登山電鉄':'鋼索鉄道/高尾登山電鉄.png','御岳登山鉄道':'鋼索鉄道/御岳登山鉄道.png','大山観光電鉄':'鋼索鉄道/大山観光電鉄.png','比叡山鉄道':'鋼索鉄道/比叡山鉄道.png','青函トンネル記念館':'鋼索鉄道/青函トンネル記念館.png','十国峠':'鋼索鉄道/十国峠.png','ラクテンチ':'鋼索鉄道/ラクテンチ.png','皿倉登山鉄道':'鋼索鉄道/皿倉登山鉄道.png','六甲山観光':'鋼索鉄道/六甲山観光.png','神戸すまいまちづくり公社':'鋼索鉄道/神戸すまいまちづくり公社.png',
  '水島臨海鉄道':'地域鉄道/水島臨海鉄道.png'
};
/* 运营商 logo 扩展名归一：真实资产均为 .webp，映射表历史上写成 .png 导致抽屉图标 404。
   首载归一为 .webp；失败时按原始扩展名(.png)重试一次，两级都失败则移除留空（不回退文字）。 */
function opLogoUrl(rel) { return 'https://jr-static.suki.ing/logos/' + String(rel).replace(/\.(png|webp)$/i, '') + '.webp'; }
document.addEventListener('error', e => {
  const im = e.target;
  if (!im || im.nodeType !== 1 || !im.classList.contains('op-logo')) return;
  if (im.dataset.lf) { im.remove(); return; }
  im.dataset.lf = '1';
  im.src = im.src.replace(/\.webp$/i, '.png');
}, true);
function shortTerm(s) { return String(s).replace(/[（(].*?[)）]/g, '').slice(0, 2); }
function isRapidType(tp) { return ['特','急','快','準','区','通','回'].indexOf(tp) >= 0; }
let lineOp = null, boardCache = new Map(), boardCacheItems = 0, sheetStation = null, sheetCoord = null, sheetFlat = false, sheetLine = null, sheetOp = null;
/* 开站看板缓存按「班次条目数」限容:实测连续开 12 个大站累计 15 万条(items+itemsArr),
   buildBoard/groupDirs 分配约 11MB 且无上限随浏览站点数线性累积。
   超限按最久未用淘汰,重开旧站时重建(毫秒级);键含 dayBit,跨日旧档同样受此上限约束。 */
const BOARD_CACHE_MAX_ITEMS = PERF_LOW ? 40000 : 100000;
/* 当前站牌是否只含「当前时段」（整包未到，见 stationWindowTrips / stationSheetUpgrade） */
let sheetIsPartial = false;
/* 方向全天网格按需构建:一次开站抽屉若把所有方向的全天格子都塞进 DOM,东京站约 3.9 万节点、
   1.16MB HTML;Clarity 等 DOM 观察者会按变更量整份留内存,手机连续开站可累积数百 MB。
   d-more 展开时才生成对应网格,字符串构建与 DOM 插入都推迟。 */
let dayLazyBuild = new Map(), dayLazySeq = 0;
function buildLineOp() { if (lineOp) return; lineOp = new Map(); segFC.features.forEach(f => { const p = f.properties; if (p.line && !lineOp.has(p.line)) lineOp.set(p.line, p.op || ''); }); }
// 时刻表线名 → 铁道公司全名(兜底, 覆盖带公司前缀/编号线等)
const LINE_OP_FALLBACK = {
  // JR
  '函館本線':'北海道旅客鉄道','千歳線':'北海道旅客鉄道','室蘭本線':'北海道旅客鉄道','根室本線':'北海道旅客鉄道','石勝線':'北海道旅客鉄道','宗谷本線':'北海道旅客鉄道','石北本線':'北海道旅客鉄道','釧網本線':'北海道旅客鉄道','札沼線':'北海道旅客鉄道',
  'jr奈良線':'西日本旅客鉄道','jr山口線':'西日本旅客鉄道','jr東西線':'西日本旅客鉄道','関西本線':'西日本旅客鉄道','大和路線':'西日本旅客鉄道','JR東西線':'西日本旅客鉄道','JR難波線':'西日本旅客鉄道','おおさか東線':'西日本旅客鉄道',
  'jr日光線':'東日本旅客鉄道','宇都宮線':'東日本旅客鉄道','高崎線':'東日本旅客鉄道','羽越本線':'東日本旅客鉄道','日光線':'東日本旅客鉄道','鬼怒川線':'東日本旅客鉄道',
  // 名古屋市地下铁
  '1号線東山線':'名古屋市','2号線名城線・名港線':'名古屋市','3号線鶴舞線':'名古屋市','4号線名城線':'名古屋市','6号線桜通線':'名古屋市','東山線':'名古屋市','名城線':'名古屋市','名城線・名港線':'名古屋市','鶴舞線':'名古屋市','桜通線':'名古屋市','名港線':'名古屋市',
  // 东京地下铁
  '東京メトロ南北線':'東京地下鉄','東京メトロ有楽町線':'東京地下鉄','東京メトロ東西線':'東京地下鉄','東京メトロ丸ノ内線':'東京地下鉄','東京メトロ銀座線':'東京地下鉄','東京メトロ日比谷線':'東京地下鉄','東京メトロ千代田線':'東京地下鉄','東京メトロ半蔵門線':'東京地下鉄','東京メトロ副都心線':'東京地下鉄','南北線':'東京地下鉄','有楽町線':'東京地下鉄','東西線':'東京地下鉄',
  // 都营/横浜/福冈 地下铁
  '都営地下鉄三田線':'東京都','都営地下鉄新宿線':'東京都','都営地下鉄浅草線':'東京都','都営地下鉄大江戸線':'東京都','三田線':'東京都','新宿線':'東京都','浅草線':'東京都',
  '横浜市営地下鉄1号線':'横浜市','横浜市営地下鉄3号線':'横浜市','横浜市営地下鉄4号線':'横浜市',
  '福岡市地下鉄空港線':'福岡市','福岡市地下鉄箱崎線':'福岡市','福岡市地下鉄七隈線':'福岡市',
  // 近铁
  '近鉄京都線':'近畿日本鉄道','近鉄名古屋線':'近畿日本鉄道','近鉄奈良線':'近畿日本鉄道','近鉄山田線':'近畿日本鉄道','近鉄長野線':'近畿日本鉄道','京都線':'近畿日本鉄道','名古屋線':'近畿日本鉄道','奈良線':'近畿日本鉄道','山田線':'近畿日本鉄道','長野線':'近畿日本鉄道','難波線':'近畿日本鉄道','鳥羽線':'近畿日本鉄道','志摩線':'近畿日本鉄道','橿原線':'近畿日本鉄道','吉野線':'近畿日本鉄道','南大阪線':'近畿日本鉄道','大阪線':'近畿日本鉄道','天理線':'近畿日本鉄道','御所線':'近畿日本鉄道','鈴鹿線':'近畿日本鉄道','けいはんな線':'近畿日本鉄道',
  // 阪急/阪神/京阪/南海/京急/小田急/東武/西武/相鉄/神鉄/山陽/西鉄/名鉄
  '阪急京都本線':'阪急電鉄','阪急神戸本線':'阪急電鉄','阪急宝塚本線':'阪急電鉄','今津線':'阪急電鉄',
  '京急本線':'京浜急行電鉄','京急空港線':'京浜急行電鉄',
  '小田急江ノ島線':'小田急電鉄','小田原線':'小田急電鉄',
  '東武日光線':'東武鉄道','東武鬼怒川線':'東武鉄道','東武宇都宮線':'東武鉄道','東武伊勢崎線':'東武鉄道','東武東上線':'東武鉄道','豊島線':'東武鉄道',
  '西武新宿線':'西武鉄道','西武有楽町線':'西武鉄道','西武池袋線':'西武鉄道','狭山線':'西武鉄道',
  '相鉄本線':'相模鉄道','相鉄新横浜線':'相模鉄道','東急新横浜線':'東急電鉄',
  '神鉄三田線':'神戸電鉄','神鉄有馬線':'神戸電鉄',
  '山陽電鉄本線':'山陽電気鉄道',
  '西鉄甘木線':'西日本鉄道','西鉄大牟田線':'西日本鉄道','大牟田線':'西日本鉄道','太宰府線':'西日本鉄道','宮豊線':'西日本鉄道',
  '名鉄空港線':'名古屋鉄道','名鉄名古屋本線':'名古屋鉄道','名鉄犬山線':'名古屋鉄道','名古屋本線':'名古屋鉄道',
  '南海空港線':'南海電気鉄道','南海本線':'南海電気鉄道','和歌山港線':'南海電気鉄道','高野線':'南海電気鉄道',
  '北大阪急行線':'北大阪急行電鉄',
  '箱根登山鉄道線':'小田急箱根',
  '近江鉄道本線':'近江鉄道','近江鉄道多賀線':'近江鉄道',
  '長野電鉄長野線':'長野電鉄','長野電鉄湯田中線':'長野電鉄',
  '松戸線':'京成電鉄',
  '千葉都市モノレール1号線':'千葉都市モノレール','千葉都市モノレール2号線':'千葉都市モノレール',
  'つくばエクスプレス線':'首都圏新都市鉄道',
  'irいしかわ鉄道線':'IRいしかわ鉄道',
  'ハピラインふくい線':'ハピラインふくい',
  '伊賀神戸線':'伊賀鉄道',
  // —— 别名线路归属补齐(2026-10-06)：修正京成本線/鞍馬線错配 + 其余未归属线路 ——
  '京成本線':'京成電鉄','鞍馬線':'叡山電鉄','鞍馬山鋼索鉄道':'鞍馬寺',
  'jr七尾線':'西日本旅客鉄道','jr山田線':'東日本旅客鉄道','tkj城北線':'東海交通事業','のと鉄道七尾線':'のと鉄道',
  '京都市営地下鉄東西線':'京都市','仙台市地下鉄南北線':'仙台市','仙台市地下鉄東西線':'仙台市','札幌市営地下鉄南北線':'札幌市','札幌市営地下鉄東西線':'札幌市','神戸市営地下鉄山手線':'神戸市','西神延伸線':'神戸市',
  '東京モノレール羽田空港線':'東京モノレール','京急大師線':'京浜急行電鉄','東武大師線':'東武鉄道','国分寺線':'西武鉄道','西武園線':'西武鉄道','西武多摩川線':'西武鉄道','西武山口線':'西武鉄道','交野線':'京阪電気鉄道','宇治線':'京阪電気鉄道','甲陽線':'阪急電鉄','箕面線':'阪急電鉄','阪急嵐山線':'阪急電鉄','武庫川線':'阪神電気鉄道','湯の山線':'近畿日本鉄道','道明寺線':'近畿日本鉄道','競馬場線':'京王電鉄','羽島線':'名古屋鉄道','竜ケ崎線':'関東鉄道','小湊鉄道線':'小湊鐵道','岳南鉄道線':'岳南電車','遠州鉄道線':'遠州鉄道','甘木鉄道甘木線':'甘木鉄道','宮舞線':'WILLER　TRAINS',
  '富山地方鉄道本線':'富山地方鉄道','富山港線':'富山地方鉄道','富山軌道線本線':'富山地方鉄道','富山軌道線支線':'富山地方鉄道','富山駅南北接続線':'富山地方鉄道','軌道線呉羽線':'富山地方鉄道','軌道線安野屋線':'富山地方鉄道','軌道線富山都心線':'富山地方鉄道','高岡軌道線':'万葉線','新湊港線':'万葉線','黒部峡谷鉄道本線':'黒部峡谷鉄道','黒部ケーブルカー':'立山黒部貫光','立山ケーブルカー':'立山黒部貫光','御岳登山ケーブル':'御岳登山鉄道','高尾登山ケーブル':'高尾登山電鉄','箱根登山ケーブル':'小田急箱根','叡山ケーブル':'比叡山鉄道','高野山ケーブル':'南海電気鉄道','皿倉山ケーブルカー':'皿倉登山鉄道',
  '函館市電本線':'函館市','湯の川線':'函館市','宝来・谷地頭線':'函館市','動物園線':'函館市','山鼻西線':'札幌市','熊本市電幹線':'熊本市','田崎線':'熊本市','鹿児島市電唐湊線':'鹿児島市','鹿児島市電第一期線':'鹿児島市','鹿児島市電第二期線':'鹿児島市','鹿児島市電谷山線':'鹿児島市',
  '上熊本線':'熊本電気鉄道','健軍線':'熊本電気鉄道','水前寺線':'熊本電気鉄道','伊予鉄道城北線':'伊予鉄道','城南線':'伊予鉄道','大手町線':'伊予鉄道','本町線':'伊予鉄道',
  '広島電鉄循環線':'広島電鉄','広電本線':'広島電鉄','白島線':'広島電鉄','江波線':'広島電鉄','皆実線':'広島電鉄','宇品線':'広島電鉄','横川線':'広島電鉄','後免線':'とさでん交通','伊野線':'とさでん交通',
  '長崎電気軌道本線':'長崎電気軌道','桟橋線':'長崎電気軌道','蛍茶屋支線':'長崎電気軌道','赤迫支線':'長崎電気軌道','大浦支線':'長崎電気軌道','桜町支線':'長崎電気軌道','1条線':'札幌市','大森線':'函館市','花園線':'伊予鉄道','清水八幡宮参道ケーブル':'京阪電気鉄道'
};
function opForLine(lname) {
  if (LINE_OP_FALLBACK[lname]) return LINE_OP_FALLBACK[lname];
  if (lineOp.has(lname)) return lineOp.get(lname);
  const alt = lname.replace('本線', '線');
  if (lineOp.has(alt)) return lineOp.get(alt);
  const core = lname.replace('本線', '').replace('線', '');
  if (core.length >= 2) {
    for (const [k, v] of lineOp) { if (v && k.includes(core)) return v; }
  }
  return '';
}
function groupDirs(items) {
  const arr = items.filter(r => r.idx < r.entry.length - 1);
  const src = arr.length ? arr : items.slice();
  if (!src.length) return [];
  src.forEach(r => r.side = 0);
  src[0].side = 1;
  for (let a = 1; a < src.length; a++) {
    let X = null;
    for (let x = 0; x < src[0].entry.length; x++) {
      if (x === src[0].idx) continue;
      const j = src[a].entry.indexOf(src[0].entry[x]);
      if (j >= 0 && j !== src[a].idx) { X = src[0].entry[x]; break; }
    }
    if (!X) { src[a].side = 1; continue; }
    const ix0 = src[0].entry.indexOf(X), ixa = src[a].entry.indexOf(X);
    const s0 = ix0 > src[0].idx ? 1 : -1, sa = ixa > src[a].idx ? 1 : -1;
    src[a].side = (s0 === sa) ? 1 : -1;
  }
  const g1 = src.filter(r => r.side === 1), g2 = src.filter(r => r.side === -1);
  return [g1, g2].filter(g => g.length).map(g => {
    const tc = {}; g.forEach(r => tc[r.term] = (tc[r.term] || 0) + 1);
    const terms = Object.keys(tc).sort((a, b) => tc[b] - tc[a]);
    return { trains: g.slice().sort((a, b) => a.dep - b.dep), terms };
  });
}
function distKm(c1, c2) {
  return Math.hypot((c1[0] - c2[0]) * 111.32 * Math.cos((c1[1] + c2[1]) / 2 * Math.PI / 180), (c1[1] - c2[1]) * 110.97);
}
/* 站牌条目里的 tr 在分片模式下是「解析站牌时的独立对象」，dly 只是快照：
   晚点 feed 更新、定向补片把旧窗口班次并回 tripList 之后，快照不会跟着变，
   重开车站/切页签就会继续显示旧徽标（或漏掉极晚点班次）。这里在每次取用
   board（含缓存命中）时按 tid 用当前在线班次刷新，保证站牌与地图同源。
   当前窗口外的班次（尚未发车/极晚点未被补片）不在 tripList 中，再按延误
   feed 的 (tmap, 计划发车, 始发站/报告站) 直接匹配，与全量模式徽标对齐。 */
let boardFeedIdx = null, boardFeedIdxSrc = null, boardFeedIdxGen = 0;
function delayBoardFeedIndex() {
  if (boardFeedIdxSrc === delayFeed && boardFeedIdxGen === delayGenMs) return boardFeedIdx;
  boardFeedIdxSrc = delayFeed; boardFeedIdxGen = delayGenMs; boardFeedIdx = null;
  if (!delayOn || !delayFeed || !delayGenMs) return null;
  if (Date.now() - delayGenMs > DELAY_MAX_AGE_MS) return null;
  if (delayFeed.date !== jstDateParts(Date.now()).key || dayBit !== serviceBitOf(simNow())) return null;
  const list = Array.isArray(delayFeed.trains) ? delayFeed.trains : null;
  if (!list || !list.length || list.length > 3000) return null;
  const m = new Map();
  for (let i = 0; i < list.length; i++) {
    const e = list[i];
    const n = Math.round(+e.delay_min);
    if (!(n >= 1 && n <= 1440)) continue;
    const key = (e && e.suki && e.suki[0] && e.suki[0].key != null) ? String(e.suki[0].key) : null;
    const depMin = delayHm(e && e.scheduled && e.scheduled.dep);
    if (key === null || depMin === null) continue;
    let a = m.get(key);
    if (!a) m.set(key, a = []);
    a.push({ n, depMin, origin: (e.scheduled && e.scheduled.origin) || '', fromN: normName(e.from || '') });
  }
  boardFeedIdx = m;
  return m;
}
/* 与 delayApplyData 同口径的站牌匹配：tmap + 计划发车(±1 兜底) + 始发站 + 报告站；
   多解宁漏不误。 */
function delayBoardMatch(t, idx) {
  if (!idx || !t || t.bad || !(t.r & dayBit) || !tripRunsForDate(t, Date.now()) || !realtimeCandOk(t, simNow())) return 0;
  const arr = idx.get(String(t.t));
  if (!arr || !arr.length) return 0;
  const dep = t.dep[0];
  let cands = arr.filter(x => x.depMin === dep);
  if (!cands.length) cands = arr.filter(x => Math.abs(x.depMin - dep) <= 1);
  if (cands.length !== 1) return 0;
  const x = cands[0];
  if (x.origin) {
    const o = normName(t.jas[0]);
    if (!(o === normName(x.origin) || t.jas[0].includes(x.origin) || x.origin.includes(t.jas[0]))) return 0;
  }
  if (x.fromN && !(t.jasN && t.jasN.indexOf(x.fromN) >= 0)) return 0;
  return x.n;
}
function boardSyncDly(board, live) {
  const feedIdx = delayBoardFeedIndex();
  for (let oi = 0; oi < board.ops.length; oi++) {
    const lines = board.ops[oi].lines;
    for (let li = 0; li < lines.length; li++) {
      const L = lines[li];
      for (let k = 0; k < 2; k++) {
        const arr = k ? L.itemsArr : L.items;
        for (let i = 0; i < arr.length; i++) {
          const tr = arr[i].tr;
          if (!tr || !tr.tid) continue;
          tr.dly = live.has(tr.tid) ? (live.get(tr.tid) || 0) : delayBoardMatch(tr, feedIdx);
        }
      }
    }
  }
}
function buildBoard(station, coord) {
  let nk = normName(station), stTrips, live = null, partial = false;
  if (ttState && ttState.mode === 'shards') {
    /* 分片模式：站牌数据由 ttLoadStationTrips 只解析途经本站的班次，按站缓存。
       整包未到时先用当前窗口的班次（stationWindowTrips 放进 stationPartialCache）顶上，
       只渲染「当前时段」，不动缓存键里的全日语义（partial 板不进 boardCache）。 */
    if (!stationTripsCache.has(nk) && STATION_ALIAS[nk]) {
      const a = STATION_ALIAS[nk];
      if (stationTripsCache.has(a)) nk = a;
      else if (stationPartialCache.has(a)) nk = a;
    }
    if (stationTripsCache.has(nk)) {
      stTrips = stationTripsCache.get(nk);
    } else {
      stTrips = stationPartialCache.get(nk) || [];
      partial = stationPartialCache.has(nk);
    }
    live = new Map();
    for (let i = 0; i < tripList.length; i++) {
      const t = tripList[i];
      if (t.tid) live.set(t.tid, t.dly || 0);
    }
  } else {
    /* 站名别名兜底:地图短名在时刻表索引里查不到时,改用时刻表站名再查(如伝馬町→熱田神宮伝馬町) */
    const nkTrips0 = (tripsByStation && tripsByStation.get(nk)) || [];
    if (!nkTrips0.length && STATION_ALIAS[nk]) {
      const a = STATION_ALIAS[nk];
      if (tripsByStation && tripsByStation.get(a)) nk = a;
    }
    /* 用预索引(解析时刻表时构建)只遍历途经本站的班次,替代原 5.7 万班次全表扫描 */
    stTrips = (tripsByStation && tripsByStation.get(nk)) || [];
  }
  /* 缓存键必须带 dayBit + JST 日期:运行日切换(平日↔周六/周日)或跨日后若沿用旧键,
     会命中切换前构建的时刻表;d/x 行的取舍也随日期变化，只带 dayBit 会跨日命中旧行 */
  const ck = (coord ? (nk + '|' + coord[0].toFixed(3) + ',' + coord[1].toFixed(3)) : nk) +
    '#' + dayBit + '@' + serviceKeyOf(simNow()) + '#' + (ttState && ttState.mode || 'full');
  const hit = partial ? null : boardCache.get(ck);
  if (hit) {
    if (live) boardSyncDly(hit, live);
    boardCache.delete(ck); boardCache.set(ck, hit); return hit;
  }
  buildLineOp();
  const byLine = new Map();
  for (let k = 0; k < stTrips.length; k++) {
    const t = stTrips[k];
    if (t.bad || !(t.r & dayBit)) continue;
    const jn = t.jasN;
    // 同名站：找出所有匹配索引，按用户点击坐标取最近的一个
    let idx = -1;
    if (coord && t.stopC) {
      let bestD = 2.5; // 2.5km 阈值
      for (let i = 0; i < jn.length; i++) {
        if (jn[i] !== nk) continue;
        const c = t.stopC[i]; if (!c) continue;
        const d = distKm(c, coord);
        if (d < bestD) { bestD = d; idx = i; }
      }
      if (idx < 0) continue;
    } else {
      idx = jn.indexOf(nk);
      if (idx < 0) continue;
    }
    /* 运転日互斥：站牌是「当日 0–31 时」时刻表，所有行(含跨零点的 31 时到达行)
       都按当日服务日判定。按 rowMin>=1440 归前一日会把今晚发车的 21:26 行配错终点 */
    if (t.rd || t.rx) {
      if (!tripRunsOn(t, serviceKeyOf(simNow()))) continue;
    }
    // 到达记录：idx > 0 即列车从某站开来本站（含终着 idx == N-1）。时间用 arr[idx]，方向=起点 jas[0]
    if (idx > 0) {
      const arrT = t.arr[idx], from = t.jas[0];
      let tripOpArr = '';
      for (let li = 0; li < t.linesN.length; li++) { const o = opForLine(t.linesN[li]); if (o) { tripOpArr = o; break; } }
      for (let li = 0; li < t.linesN.length; li++) {
        const ln = t.linesN[li]; if (!ln) continue;
        if (!byLine.has(ln)) byLine.set(ln, { name: ln, color: lineColor.get(ln) || '#6e6e6e', op: opForLine(ln) || tripOpArr || '', items: [], itemsArr: [] });
        byLine.get(ln).itemsArr.push({ dep: arrT, term: from, type: t.i, entry: jn, idx, tr: t });
      }
    }
    if (idx >= t.N - 1) continue;
    const dep = t.dep[idx], term = t.jas[t.N - 1];
    // 同趟车经过多线, 取第一个非空公司做兜底(石勝線这类op缺失的也归对公司)
    let tripOp = '';
    for (let li = 0; li < t.linesN.length; li++) { const o = opForLine(t.linesN[li]); if (o) { tripOp = o; break; } }
    for (let li = 0; li < t.linesN.length; li++) {
      const ln = t.linesN[li]; if (!ln) continue;
      if (!byLine.has(ln)) byLine.set(ln, { name: ln, color: lineColor.get(ln) || '#6e6e6e', op: opForLine(ln) || tripOp || '', items: [], itemsArr: [] });
      byLine.get(ln).items.push({ dep, term, type: t.i, entry: jn, idx, tr: t });
    }
  }
  const lines = [];
  byLine.forEach(L => { L.dirs = groupDirs(L.items); L.dirsArr = groupDirs(L.itemsArr); lines.push(L); });
  lines.sort((a, b) => (a.op || '').localeCompare(b.op || '') || a.name.localeCompare(b.name));
  const ops = [], opMap = new Map();
  lines.forEach(L => { if (!opMap.has(L.op)) { opMap.set(L.op, { op: L.op, lines: [] }); ops.push(opMap.get(L.op)); } opMap.get(L.op).lines.push(L); });
  let nItems = 0;
  lines.forEach(L => { nItems += L.items.length + L.itemsArr.length; });
  const board = { ops, nItems, partial };
  if (live) boardSyncDly(board, live);
  if (partial) return board;   /* 窗口快照只此一次，别进 LRU 把全套缓存挤掉 */
  boardCache.set(ck, board); boardCacheItems += nItems;
  while (boardCacheItems > BOARD_CACHE_MAX_ITEMS && boardCache.size > 1) {
    const oldest = boardCache.keys().next().value;
    if (oldest === ck) break;
    boardCacheItems -= (boardCache.get(oldest).nItems || 0);
    boardCache.delete(oldest);
  }
  return board;
}
function dayGridHtml(L, d) {
  const tc = {}; d.trains.forEach(r => tc[r.term] = (tc[r.term] || 0) + 1);
  const def = Object.keys(tc).sort((a, b) => tc[b] - tc[a])[0] || '';
  const byH = {};
  d.trains.forEach(r => { const hh = Math.floor(r.dep / 60); (byH[hh] = byH[hh] || []).push(r); });
  const hours = Object.keys(byH).map(Number).sort((a, b) => a - b);
  let h = '<div class="dlg">種別：<b>快速</b> / 無印=普通<br>終点：無印=' + esc(def);
  Object.keys(tc).forEach(t2 => { if (t2 !== def) h += ' / ' + esc(shortTerm(t2)) + '-' + esc(t2); });
  h += '</div>';
  hours.forEach(hh => {
    h += '<div class="dg-row"><div class="dg-h">' + hh + '</div><div class="dg-cells">';
    byH[hh].forEach(r => {
      const mm = pad(Math.round(r.dep % 60));
      const cls = isRapidType(r.type) ? 'rapid' : 'local';
      const tag = (r.type && r.type !== '普' && r.type !== '各') ? esc(r.type) : '';
      h += '<div class="dg-cell ' + cls + '" data-type="' + esc(r.type) + '"><span class="tag">' + tag + '</span><div class="m">' + mm + (r.tr && r.tr.dly > 0 ? '<span class="sbdly">+' + Math.round(r.tr.dly) + '</span>' : '') + '</div><div class="d">' + (r.term === def ? '' : esc(r.term)) + '</div></div>';
    });
    h += '</div></div>';
  });
  return h;
}
function dirHtml(L, d, hour) {
  let h = '<div class="dir" style="--lc:' + L.color + '">';
  const toLabel = (sheetDepArr === 'arr') ? '来自 ' : '往 ';
  h += '<div class="d-head"><span class="d-to">' + toLabel + esc(d.terms.join('、')) + '</span><span class="d-more">方向 ▸</span></div>';
  const cur = d.trains.filter(r => Math.floor(r.dep / 60) === hour);
  h += '<div class="hour-row"><div class="hr-h">' + hour + '</div><div class="hr-list">';
  if (cur.length) cur.forEach(r => {
    h += '<div class="hr-t" data-type="' + esc(r.type) + '"><span class="dot"></span><div class="m">' + pad(Math.round(r.dep % 60)) + (r.tr && r.tr.dly > 0 ? '<span class="sbdly">+' + Math.round(r.tr.dly) + '</span>' : '') + '</div><div class="d">' + esc(r.term) + '</div></div>';
  });
  else h += '<div style="align-self:center;color:var(--dim);font-size:11px;padding:0 8px">この時刻の列車はありません</div>';
  h += '</div></div>';
  const did = ++dayLazySeq;
  dayLazyBuild.set(did, () => dayGridHtml(L, d));
  h += '<div class="day" data-did="' + did + '"></div></div>';
  return h;
}
function lineRowHtml(L, hour) {
  const sym = SYM[L.name] || '';
  const lic = (window.LINE_ICON || {})[L.name];
  let h = '<div class="lrow" style="--lc:' + L.color + '"><span class="lb' + (lic ? ' ic' : '') + '">' + (lic ? '<img class="lb-ic" src="' + lic + '" alt="' + esc(sym) + '" loading="lazy">' : (sym ? esc(sym) : '●')) + '</span><span class="lnm">' + esc(L.name) + '</span><span class="lgo">' + ICO.arrow + '</span></div>';
  h += '<div class="lpanel" style="--lc:' + L.color + '">';
  const dirs = (sheetDepArr === 'arr') ? (L.dirsArr || []) : L.dirs;
  if (!dirs.length) { h += '<div style="padding:10px 12px;color:var(--dim);font-size:11px">' + (sheetDepArr === 'arr' ? '到着列車はありません' : '発車列車はありません') + '</div></div>'; return h; }
  const types = {}; dirs.forEach(d => d.trains.forEach(r => types[r.type] = 1));
  h += '<div class="type-chips">';
  Object.keys(types).sort().forEach(tp => h += '<span class="tc on" data-type="' + esc(tp) + '">' + esc(tp || '普') + '</span>');
  h += '</div>';
  dirs.forEach(d => h += dirHtml(L, d, hour));
  return h + '</div>';
}
/* ===== 车站抽屉「列表」tab → 信息板（原生整合，20261105）=====
   列表 tab 整页替换为仿「unit 版」信息屏（基准：feat/ib-drawer-20261104 的
   ib-drawer/index.html + screen.css，只读参考）：
   - 走 renderStationBody 同步渲染路径：无 iframe、不搬节点、无 MutationObserver、无定时器/轮播；
   - 数据单一真源＝宿主时刻表（buildBoard 结果）；番线经 platform_map 反查（懒加载，
     未到达前留空，到达后由 refreshPlatConsumers 回填）；両数宿主无同步数据源，按规格留空；
   - 深/浅主题由 html[data-theme] 的 CSS 变量驱动、语言随宿主 lang，切换即时不重开抽屉；
   - 任何异常静默回落到原生列表，绝不让抽屉空白。 */
const IB_TYPE_MAP = {
  普: ['普通', '普通', 'Local'], 各: ['普通', '各停', 'Local'],
  特: ['特急', '特急', 'Ltd. Exp.'], 快: ['快速', '快速', 'Rapid'],
  急: ['急行', '急行', 'Express'], 準: ['準急', '準急', 'Semi Exp.'],
  区: ['区間快速', '区快', 'Sect. Rapid'], 通: ['通勤快速', '通快', 'Comm. Rapid'],
  直: ['直通特急', '直通', 'Through Ltd.'], 空: ['空港急行', '空港', 'Airport Exp.'],
  新: ['新快速', '新快', 'Special Rapid'], 関: ['関空快速', '関空', 'Kansai Apt.'],
  紀: ['紀州路快速', '紀州', 'Kishuji'], 中: ['中央特快', '中央', 'Chuo Special'],
  大: ['大和路快速', '大和', 'Yamatoji'], ラ: ['ライナー', 'ライナー', 'Liner'],
  ミ: ['ミュースカイ', 'ミュー', 'μ-SKY'], ア: ['アクセス特急', 'アクセス', 'Access Exp.'],
  エ: ['エアポート急行', 'エアポ', 'Airport Exp.'], 寝: ['寝台特急', '寝台', 'Sleeper Ltd.'],
};
const IB_TYPE_ZH = { 普通: '普通', 各停: '每站停车', 特急: '特急', 快速: '快速', 急行: '急行', 準急: '准急',
  区間快速: '区间快速', 通勤快速: '通勤快速', 直通特急: '直通特急', 空港急行: '机场急行', 新快速: '新快速',
  関空快速: '关空快速', 紀州路快速: '纪州路快速', 中央特快: '中央特快', 大和路快速: '大和路快速',
  ライナー: 'Liner', ミュースカイ: 'μ-SKY', アクセス特急: 'Access特急', エアポート急行: '机场急行',
  寝台特急: '卧铺特急', 新幹線: '新干线' };
const IB_I18N = {
  ja: { title: '今度の列車', sub: 'Train Information',
    cols: [['種別', 'Type'], ['列車名 / 路線', 'Train / Line'], ['時刻', 'Time'], ['行先', 'Destination'], ['両数', 'Cars'], ['番線', 'Track']],
    ordDep: '発車  DEP', ordArr: '到着  ARR', origin: '発',
    dia: { 1: '平日ダイヤ', 2: '土曜ダイヤ', 4: '日曜・祝日ダイヤ' },
    countDep: '発', countArr: '着', trains: '本', sched: '予定 ', nextDay: '翌日', trackCap: '番線',
    viewDep: '出発', viewArr: '到着',
    colsArr: [['種別', 'Type'], ['列車名 / 路線', 'Train / Line'], ['時刻', 'Time'], ['発地', 'Origin'], ['両数', 'Cars'], ['番線', 'Track']],
    arrNote: '着', winNone: '今後10分に発車なし — 直近の列車を表示',
    tickBadge: '列車案内', tickTrack: '番線', tickStatus: '運行情報', tickTrain: '列車案内', tickDelay: '遅延', tickMin: '分',
    empty: 'この駅の時刻データがありません', emptyWin: '現在の時間帯に列車がありません' },
  zh: { title: '下一班列车', sub: 'Train Information',
    cols: [['种别', 'Type'], ['列车 / 线路', 'Train / Line'], ['时刻', 'Time'], ['目的地', 'Destination'], ['编组', 'Cars'], ['站台', 'Track']],
    ordDep: '发车  DEP', ordArr: '到达  ARR', origin: '发',
    dia: { 1: '工作日时刻表', 2: '周六时刻表', 4: '周日·节假日时刻表' },
    countDep: '发', countArr: '到', trains: '班', sched: '原定 ', nextDay: '次日', trackCap: '站台',
    viewDep: '出发', viewArr: '到达',
    colsArr: [['种别', 'Type'], ['列车 / 线路', 'Train / Line'], ['时刻', 'Time'], ['始发地', 'Origin'], ['编组', 'Cars'], ['站台', 'Track']],
    arrNote: '到', winNone: '未来10分钟无发车 — 显示最近列车',
    tickBadge: '列车案内', tickTrack: '站台', tickStatus: '运行情报', tickTrain: '列车案内', tickDelay: '延误', tickMin: '分',
    empty: '暂无该站的时刻数据', emptyWin: '当前时段没有列车' },
  en: { title: 'Next Trains', sub: 'Train Information',
    cols: [['Type', '種別'], ['Train / Line', '列車名 / 路線'], ['Time', '時刻'], ['Destination', '行先'], ['Cars', '両数'], ['Track', '番線']],
    ordDep: 'DEP', ordArr: 'ARR', origin: 'dep.',
    dia: { 1: 'Weekday', 2: 'Saturday', 4: 'Sun & Holiday' },
    countDep: 'Dep.', countArr: 'Arr.', trains: 'trains', sched: 'sched. ', nextDay: 'next day', trackCap: 'Track',
    viewDep: 'Dep', viewArr: 'Arr',
    colsArr: [['Type', '種別'], ['Train / Line', '列車名 / 路線'], ['Time', '時刻'], ['Origin', '発地'], ['Cars', '両数'], ['Track', '番線']],
    arrNote: 'arr', winNone: 'No departures in next 10 min — showing nearest trains',
    tickBadge: 'Trains', tickTrack: 'Track', tickStatus: 'Service', tickTrain: 'Next', tickDelay: 'delay', tickMin: 'min',
    empty: 'No timetable data for this station', emptyWin: 'No trains in the current time window' },
};
const IB_OP_EN = { '東日本旅客鉄道': 'JR East', '東海旅客鉄道': 'JR Central', '西日本旅客鉄道': 'JR West',
  '北海道旅客鉄道': 'JR Hokkaido', '四国旅客鉄道': 'JR Shikoku', '九州旅客鉄道': 'JR Kyushu',
  '東京地下鉄': 'Tokyo Metro', '東京都': 'Toei Subway', '大阪市高速電気軌道': 'Osaka Metro',
  '名古屋鉄道': 'Meitetsu', '近畿日本鉄道': 'Kintetsu', '東武鉄道': 'Tobu', '西武鉄道': 'Seibu',
  '京成電鉄': 'Keisei', '京王電鉄': 'Keio', '小田急電鉄': 'Odakyu', '東急電鉄': 'Tokyu',
  '京浜急行電鉄': 'Keikyu', '京阪電気鉄道': 'Keihan', '阪急電鉄': 'Hankyu', '阪神電気鉄道': 'Hanshin',
  '南海電気鉄道': 'Nankai', '山陽電気鉄道': 'Sanyo', '神戸電鉄': 'Kobe Dentetsu', '相模鉄道': 'Sagami',
  '西日本鉄道': 'Nishitetsu', '東京モノレール': 'Tokyo Monorail', '多摩都市モノレール': 'Tama Monorail',
  '大阪モノレール': 'Osaka Monorail', '横浜新都市交通': 'Seaside Line', '埼玉新都市交通': 'New Shuttle',
  '首都圏新都市鉄道': 'TX', '東京臨海高速鉄道': 'Rinkai', '新京成電鉄': 'Shin-Keisei',
  'ハピラインふくい': 'Hapi-line Fukui', 'ゆりかもめ': 'Yurikamome', '広島電鉄': 'Hiroden' };
function ibLocStation(n) {
  if (!n) return '';
  if (lang === 'en') { const a = NAME_I18N && NAME_I18N.stations ? NAME_I18N.stations[n] : null; return (a && a.en) || n; }
  if (lang === 'zh') return toZh(n);
  return n;
}
function ibLocLine(n) {
  if (!n) return '';
  if (lang === 'en') { const l = NAME_I18N && NAME_I18N.lines ? NAME_I18N.lines[n] : null; return l || n; }
  if (lang === 'zh') return toZh(n);
  return n;
}
function ibTypeOf(code) {
  const c = String(code == null ? '' : code).trim();
  if (!c) return { key: '普通', text: '普通', en: 'Local', zh: '普通' };
  const m = IB_TYPE_MAP[c];
  if (m) return { key: m[0], text: m[1], en: m[2], zh: IB_TYPE_ZH[m[1]] || m[1] };
  return { key: c, text: c, en: '', zh: toZh(c) };
}
function ibPlatOf(it) {
  try {
    const byRid = PLATMAP && PLATMAP.t && it.tr ? PLATMAP.t[it.tr.t] : null;
    if (!byRid) return '';
    const p = _platAt(byRid, it.idx);
    return p ? String(p).split(';').slice(0, 2).join('·') : '';
  } catch (e) { return ''; }
}
/* 跨线路扁平化 + 按班次去重（同趟车多线只出现一次）+ 时间升序，取接下来 4 班 */
function ibCollect(board, kind) {
  const cm = curMin();
  const nowSvc = cm < 240 ? cm + 1440 : cm;   /* 00:00–04:00 属前一服务日，分钟口径 +1440 */
  const seen = new WeakSet();
  const all = [];
  const ops = board.ops || [];
  for (let oi = 0; oi < ops.length; oi++) {
    const lines = ops[oi].lines || [];
    for (let li = 0; li < lines.length; li++) {
      const L = lines[li];
      const items = (kind === 'arr') ? (L.itemsArr || []) : (L.items || []);
      for (let ii = 0; ii < items.length; ii++) {
        const it = items[ii];
        if (!it || !it.tr || seen.has(it.tr)) continue;
        seen.add(it.tr);
        all.push({ it: it, line: L });
      }
    }
  }
  const rows = all.filter(x => {
    const dly = (x.it.tr && x.it.tr.dly > 0) ? x.it.tr.dly : 0;
    return kind === 'arr' ? x.it.dep >= nowSvc - 30 : x.it.dep + dly >= nowSvc - 1;
  });
  rows.sort((a, b) => a.it.dep - b.it.dep || a.line.name.localeCompare(b.line.name));
  return { rows: rows.slice(0, 4), total: all.length, nowSvc: nowSvc };
}
function ibRowHtml(x, kind) {
  const it = x.it, L = x.line, tr = it.tr || {};
  const ib = IB_I18N[lang] || IB_I18N.ja;
  const ty = ibTypeOf(it.type);
  const dly = (tr.dly > 0) ? Math.round(tr.dly) : 0;
  const shown = (kind === 'dep' && dly) ? it.dep + dly : it.dep;
  const originNm = kind === 'dep' ? ((tr.jas && tr.jas[0]) || '') : (it.term || '');
  /* 到达视图：主列＝始发站（表头同切「始发地」），副注＝目的地「着」；出发视图维持终点站主列 */
  const destNm = kind === 'arr' ? ((tr.jas && tr.jas[0]) || it.term || '') : (it.term || '');
  const noteNm = kind === 'arr' ? (it.term || '') : originNm;
  const noteSuf = kind === 'arr' ? (ib.arrNote || '') : ib.origin;
  const lic = (window.LINE_ICON || {})[L.name];
  const plat = ibPlatOf(it);
  const tyTxt = lang === 'en' ? (ty.en || ty.text) : (lang === 'zh' ? ty.zh : ty.text);
  const tySub = lang === 'en' ? ty.text : ty.en;
  const opTxt = lang === 'zh' ? opShort(L.op) : (IB_OP_EN[L.op] || opShort(L.op));
  let adj = '';
  if (kind === 'dep' && dly) adj = ib.sched + fmtHm(it.dep) + ' · +' + dly + (lang === 'en' ? 'min' : '分');
  if (Math.floor(shown / 60) >= 24) adj = (adj ? adj + ' · ' : '') + ib.nextDay;
  let h = '<article class="ib-row" style="--lc:' + L.color + '">';
  h += '<div class="ib-cell ib-c-type"><div class="ib-order">' + (kind === 'dep' ? ib.ordDep : ib.ordArr) + '</div>' +
    '<div class="ib-badge" data-type="' + esc(ty.key) + '"><div class="ib-type" data-fit="1">' + esc(tyTxt) + '</div>' +
    (tySub ? '<div class="ib-type-en">' + esc(tySub) + '</div>' : '') + '</div></div>';
  h += '<div class="ib-cell ib-c-train"><div class="ib-trainhead">' +
    '<span class="ib-lico"><i class="ib-dot"></i>' + (lic ? '<img src="' + lic + '" alt="" loading="lazy">' : '') + '</span>' +
    '<div class="ib-lname" data-fit="1" title="' + esc(ibLocLine(L.name)) + '">' + esc(ibLocLine(L.name)) + '</div></div>' +
    '<div class="ib-note">' + esc(ibLocStation(noteNm)) + ' ' + esc(noteSuf) + '</div>' +
    '<div class="ib-open">' + esc(opTxt || '') + '</div></div>';
  h += '<div class="ib-cell ib-c-time"><time class="ib-time" data-fit="1">' + fmtHm(shown) + '</time>' +
    (adj ? '<div class="ib-adj">' + esc(adj) + '</div>' : '') + '</div>';
  h += '<div class="ib-cell ib-c-dest"><div class="ib-dest" data-fit="1" title="' + esc(ibLocStation(destNm)) + '">' + esc(ibLocStation(destNm)) + '</div></div>';
  h += '<div class="ib-cell ib-c-cars"><div class="ib-cars"></div></div>';
  h += '<div class="ib-cell ib-c-track"><div class="ib-track"' + (plat ? ' data-fit="1"' : '') + '>' + esc(plat) + '</div>' +
    '<div class="ib-trackcap">' + esc(ib.trackCap) + '</div></div>';
  return h + '</article>';
}
/* ---------- 板内横向电光掲示带（移植自原版 site-live .train-ticker） ----------
   位置：4 行与页脚条之间；内容＝运行情报（延误/运休，仅异常）在前 + 最近一班列车案内在后；
   无内容时给一条中性说明不留空轨。走字为纯 CSS marquee（双份拷贝无缝循环），点阵质感用
   monospace 字栈+LED 配色+tabular-nums 复现（原版同款手法，不用图片）。
   数据：延误取宿主既有 delays.json 内存态（trip.dly / delayedSet 按线最大）；运休/运行情报取 jrstatus
   status.json（原版同端点同口径：公司级过滤、60s 轮询、no-store+5s 超时、失败静默降级）。
   mock 仅经 __mjr3d.ibTickMock。 */
let ibStatusArr = null, ibTickMock = null, ibStatusTimer = 0;
const IB_STATUS_URL = 'https://jrstatus.jr.suki.ing/data/status.json';
const IB_STATUS_POLL_MS = 60 * 1000;   /* 原版 STATUS_POLL_MS 同频 */
/* 原版 causeOf：detail 全文取最先出现的因果词 */
const IB_CAUSE_WORDS = ['人身事故', '車両故障', '車両点検', '車両検査', '線路内点検', '線路内作業', '線路故障',
  '信号機故障', '信号故障', 'ポイント故障', '架線故障', '架線障害', '設備故障', 'ドア故障', 'ドア点検',
  '動物支障', '動物との接触', '急病人', '沿線火災', '火災', '土砂崩れ', '土砂流出', '保守工事',
  '大雨', '強風', '大雪', '雪害', '地震', '台風', '洪水', '停電', '接続待ち', '乗務員', '運転士',
  '車掌', '点検', '支障', '混雑', '工事', '車両'];
/* 原版三语原因词表同块唯一存放；causeOfLang 复刻：对目标语言 detail 文本最先命中 */
const IB_CAUSE_WORDS_ZH = ['事故', '检查', '检修', '线路检查', '车辆检查', '信号', '接触网', '动物', '暴雨', '大风', '台风', '大雪', '地震', '火灾', '停电', '施工', '拥挤', '乘务', '晚点'];
const IB_CAUSE_WORDS_EN = ['accident', 'inspection', 'track inspection', 'vehicle inspection', 'signal', 'overhead line', 'animal', 'heavy rain', 'strong wind', 'typhoon', 'snow', 'earthquake', 'fire', 'power outage', 'construction', 'crowding', 'crew', 'delay'];
const IB_JP_RE = /[぀-ヿ一-鿿]/;
function ibCauseOfLang(detail, lang) {
  const s = String(detail || ''); if (!s) return null;
  const words = lang === 'en' ? IB_CAUSE_WORDS_EN : lang === 'zh' ? IB_CAUSE_WORDS_ZH : IB_CAUSE_WORDS;
  let best = null, pos = 1e9;
  for (const w of words) { const i = s.toLowerCase().indexOf(w.toLowerCase()); if (i >= 0 && i < pos) { best = w; pos = i; } }
  return best;
}
/* 原版 locStatus 逐字：feed 自带翻译字段链，目标语言 → ja */
function ibLocStatus(s, lang) {
  if (lang === 'en') return { label: s.label_en || s.label, detail: s.detail_full_en || s.detail_en || s.detail_full || s.detail || '' };
  if (lang === 'zh') return { label: s.label_zh || s.label, detail: s.detail_full_zh || s.detail_zh || s.detail_full || s.detail || '' };
  return { label: s.label, detail: s.detail_full || s.detail || '' };
}
/* 宿主 ops 正式公司名 → jrstatus company 名（复刻原版 STATUS_ALIAS 值）；未列者回退正式名本身 */
const IB_STATUS_COMPANY = { '東日本旅客鉄道': 'JR東日本', '西日本旅客鉄道': 'JR西日本', '東海旅客鉄道': 'JR東海',
  '九州旅客鉄道': 'JR九州', '北海道旅客鉄道': 'JR北海道', '四国旅客鉄道': 'JR四国',
  '東京地下鉄': '東京メトロ', '東京都': '東京都交通局', '大阪市高速電気軌道': '大阪メトロ' };
/* ---------- 运营商品牌主题色（原版 themes.json 12 主题 + THEME_BY_OP 复刻；toei 与 tokyometro 共用主题） ----------
   取色优先级（原版 themeOf 语义）：① 主导运营商（本站线路数最多者，平局取先出现）→ 12 主题表；
   ② 无主题的运营商 → 该运营商在本站代表线路（班次最多线）的线路色推导（MU_LC_MAP → lineColor，
   均为既有真实数据，不用 hash 造色）；③ 连线路色也没有 → 显式中性色（原版 line_brand.json fallback）。
   不回退 jreast，杜绝「每站都是 JR 东日本绿」。 */
const IB_THEMES = {
  jreast: '#80b748', jrwest: '#418cc7', jrtokai: '#ff9b18', jrhokkaido: '#56c17e',
  jrkyushu: '#d94346', jrshikoku: '#38c7bd', kintetsu: '#2861b8', hankyu: '#a95c76',
  keihan: '#6579dc', nankai: '#7eafd6', hanshin: '#367ab9', tokyometro: '#40afcd' };
const IB_THEME_BY_OP = {
  '東日本旅客鉄道': 'jreast', '西日本旅客鉄道': 'jrwest', '東海旅客鉄道': 'jrtokai', '北海道旅客鉄道': 'jrhokkaido',
  '九州旅客鉄道': 'jrkyushu', '四国旅客鉄道': 'jrshikoku', '近畿日本鉄道': 'kintetsu', '阪急電鉄': 'hankyu',
  '京阪電気鉄道': 'keihan', '南海電気鉄道': 'nankai', '阪神電気鉄道': 'hanshin', '東京地下鉄': 'tokyometro', '東京都': 'tokyometro' };
function ibLineBrandColor(name) {
  /* 复用 muLineColorFor 的查表链，但只取 MU_LC_MAP / lineColor 的真实数据；查不到返回 null（不落 hash 色） */
  const key = String(name || '').trim(); if (!key) return null;
  const norm = muLcNorm(key);
  if (MU_LC_MAP[key]) return { hex: muLcHex(MU_LC_MAP[key]), src: 'MU_LC_MAP:' + key };
  if (norm !== key && MU_LC_MAP[norm]) return { hex: muLcHex(MU_LC_MAP[norm]), src: 'MU_LC_MAP:' + norm };
  for (const part of key.split(/[・･]/)) {
    const c = MU_LC_MAP[part] || MU_LC_MAP[muLcNorm(part)];
    if (c) return { hex: muLcHex(c), src: 'MU_LC_MAP:' + part };
  }
  const stripped = key.replace(/(快速|各駅停車|緩行)$/, '');
  if (stripped !== key && MU_LC_MAP[stripped]) return { hex: muLcHex(MU_LC_MAP[stripped]), src: 'MU_LC_MAP:' + stripped };
  const lc = lineColor.get(key) || lineColor.get(norm);
  if (lc) return { hex: muLcHex(lc) || lc, src: 'lineColor:' + key };
  return null;
}
function ibThemeFor(board) {
  let best = null;
  for (const o of (board.ops || [])) { if (!best || o.lines.length > best.lines.length) best = o; }
  const op = best ? (best.op || '') : '';
  const tid = IB_THEME_BY_OP[op];
  if (tid && IB_THEMES[tid]) return { hex: IB_THEMES[tid], tag: tid + '/themes.json', op };
  if (best) {
    /* 代表线路＝该运营商班次数（出发+到达）最多的线；并列按线名排序先者 */
    const ls = best.lines.slice().sort((a, b) => ((b.items ? b.items.length : 0) + (b.itemsArr ? b.itemsArr.length : 0)) - ((a.items ? a.items.length : 0) + (a.itemsArr ? a.itemsArr.length : 0)));
    for (const L of ls) { const c = ibLineBrandColor(L.name); if (c) return { hex: c.hex, tag: 'linecolor/' + c.src, op }; }
  }
  return { hex: '#4a545a', tag: 'neutral/line_brand.fallback', op };
}
function ibNormAccent(hex, mode) {
  /* 可读性归一化（HSL，保色相＝保品牌识别）：
     深色：L'=clamp(L,.50,.72)、S'≤.85，墨色按相对亮度 Y≥0.25→深墨 否则 白墨；
     浅色：L'=clamp(L,.26,.30)、S'≤.90，墨色恒白墨（12 主题浅色值对白墨对比已数值核验≥4.4）。
     仅作用于 --ib-mast-accent/--ib-vs-on/--ib-vs-on-ink；正文与横带 token 不动。 */
  const c = muLcHex(hex) || '#4a545a';
  const rgb = muLcRgb(c).map(v => v / 255);
  const mx = Math.max(rgb[0], rgb[1], rgb[2]), mn = Math.min(rgb[0], rgb[1], rgb[2]);
  let h = 0, s = 0; const l = (mx + mn) / 2;
  if (mx !== mn) {
    const d = mx - mn;
    s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
    if (mx === rgb[0]) h = ((rgb[1] - rgb[2]) / d + (rgb[1] < rgb[2] ? 6 : 0)) / 6;
    else if (mx === rgb[1]) h = ((rgb[2] - rgb[0]) / d + 2) / 6;
    else h = ((rgb[0] - rgb[1]) / d + 4) / 6;
  }
  const dark = mode !== 'light';
  const l2 = Math.min(Math.max(l, dark ? 0.50 : 0.26), dark ? 0.72 : 0.30);
  const s2 = Math.min(s, dark ? 0.85 : 0.90);
  const f = n => {
    const k = (n + h * 12) % 12;
    const a = s2 * Math.min(l2, 1 - l2);
    const v = l2 - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return Math.round(255 * v).toString(16).padStart(2, '0');
  };
  const css = ('#' + f(0) + f(8) + f(4)).toUpperCase();
  const Y = arr => { const q = x => x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4); return 0.2126 * q(arr[0]) + 0.7152 * q(arr[1]) + 0.0722 * q(arr[2]); };
  const ink = dark ? (Y(muLcRgb(css).map(v => v / 255)) >= 0.25 ? '#0c130b' : '#ffffff') : '#ffffff';
  return { css, ink };
}
/* 原版 fetchJsonSoft 复刻变体：5s 超时仅守护「首字节/响应头」（线上 jrstatus 体解析可超 5s，
   整段超时会 abort 掉已成功响应＝ERR_ABORTED 空态）；头到达即清定时器，body 解析放行。
   失败静默（首取失败置空数组），60s 轮询自愈。 */
function ibStatusLoad() {
  const ctl = new AbortController();
  const to = setTimeout(() => ctl.abort(), 5000);
  return fetch(IB_STATUS_URL + '?t=' + Date.now(), { cache: 'no-store', signal: ctl.signal })
    .then(r => { clearTimeout(to); if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
    .then(j => { if (j && Array.isArray(j.lines)) ibStatusArr = j.lines; })
    .catch(() => { if (ibStatusArr === null) ibStatusArr = []; })
    .then(() => { try { if (sheetTab === 'tabList' && sheetStation && $('sheet').classList.contains('open')) renderStationBody(); } catch (e) {} });
}
function ibStatusStart() {
  if (!ibStatusTimer) { ibStatusLoad(); ibStatusTimer = setInterval(ibStatusLoad, IB_STATUS_POLL_MS); }
}
/* 原版 delayMaxByLine 等价：宿主 delayedSet 按线名聚合最大延误分钟 */
function ibDelayMaxByLine() {
  const m = new Map();
  for (const t of delayedSet) {
    if (!t || !(t.dly > 0)) continue;
    for (const L of (t.lines || [])) { const k = normName(L); if ((m.get(k) || 0) < t.dly) m.set(k, t.dly); }
  }
  return m;
}
/* 原版 statusItems 口径：板公司级（该公司全部 severity>0 条目），字段 name/severity/label||status/detail||detail_full */
function ibStatusItemsFor(board) {
  if (ibTickMock) return ibTickMock;
  if (!ibStatusArr || !ibStatusArr.length) return [];
  const comps = [];
  for (const o of (board.ops || [])) {
    const c = IB_STATUS_COMPANY[o.op] || o.op;
    if (c && !comps.includes(c)) comps.push(c);
  }
  if (!comps.length) return [];
  const dmax = ibDelayMaxByLine();
  const out = [];
  for (const s of ibStatusArr) {
    if (!s || !s.name || !comps.includes(s.company)) continue;
    const sev = +s.severity || 0;
    if (sev <= 0) continue;
    const detail = s.detail_full || s.detail || '';
    const loc = ibLocStatus(s, lang);
    out.push({ line: s.name, company: s.company || '', label: loc.label, sev,
      min: Math.round(dmax.get(normName(s.name)) || 0), cause: ibCauseOfLang(loc.detail, lang) || '',
      detail: loc.detail, untrans: lang !== 'ja' && IB_JP_RE.test(loc.label || '') });
  }
  out.sort((a, b) => b.sev - a.sev);
  return out.slice(0, 8);   /* 原版 shown = st.slice(0,8) 同上限 */
}
function ibTickHtml(board, c, kind, ib) {
  if (!ibTickMock) { try { ibStatusStart(); } catch (e) {} }
  try { ibFollowStart(); } catch (e) {}
  const st = ibStatusItemsFor(board);
  let g = '<span class="ib-tick-group">';
  if (st.length) {
    g += '<span class="ib-tick-key is-status">' + esc(ib.tickStatus) + '</span>';
    for (const s of st) {
      const col = lineColor.get(s.line) || '#8f979b';
      g += '<span class="ib-tick-item"><span class="ib-tick-dot" style="background:' + esc(col) + '"></span>' +
        '<span class="ib-tick-line">' + esc(ibLocLine(s.line)) + '</span>' +
        '<span class="ib-tick-state' + (s.sev >= 4 ? ' is-severe' : s.sev >= 3 ? ' is-alert' : '') + (s.untrans ? ' is-untranslated' : '') + '" title="' + esc(s.detail + (s.untrans ? (lang === 'zh' ? ' · 无翻译源，保留日文原名' : ' · untranslated (no source)') : '')) + '">' + esc(s.label) + '</span>' +
        (s.min ? '<span class="ib-tick-delay">' + esc(String(s.min) + ib.tickMin) + '</span>' : '') +
        (s.cause ? '<span class="ib-tick-cause" title="' + esc(s.detail || s.cause) + '">' + esc(s.cause) + '</span>' : '') +
        '</span>';
    }
  }
  const r0 = c.rows && c.rows[0];
  if (r0 && r0.it) {
    const dmin = (r0.it.tr && r0.it.tr.dly > 0) ? Math.round(r0.it.tr.dly) : 0;
    g += '<span class="ib-tick-key">' + esc(ib.tickTrain) + '</span>' +
      '<span class="ib-tick-line">「' + esc(ibLocLine(r0.line.name || '')) + '」</span>' +
      '<span class="ib-tick-train">' + esc(fmtHm(r0.it.dep)) + ' ' + esc(kind === 'arr' ? ib.countArr : ib.countDep) + '</span>' +
      '<span class="ib-tick-stops">' + esc(ibLocStation(r0.it.term || '')) + '</span>' +
      (dmin > 0 ? '<span class="ib-tick-delay">' + esc(ib.tickDelay + dmin + ib.tickMin) + '</span>' : '');
  }
  if (st.length === 0 && !r0) g += '<span class="ib-tick-key is-status">' + esc(ib.tickStatus) + '</span><span class="ib-tick-line">' + esc(ib.empty) + '</span>';
  g += '</span>';
  const plat = (r0 && r0.it) ? (ibPlatOf(r0.it) || '–') : '–';
  return '<div class="ib-tick" aria-label="' + esc(ib.tickBadge) + '"><span class="ib-tick-badge">' + esc(ib.tickBadge) +
    '<small>' + esc(plat + ib.tickTrack) + '</small></span><span class="ib-tick-win"><span class="ib-tick-track">' + g + g + '</span></span></div>';
}
/* ---------- 板内十分钟窗口自动跟随：每 30s 校准、分钟变化才重渲染（≥1 次/分钟）；
   手动滚动（wheel/touch）暂停 8s 让位，静置后恢复；重渲染保留 scrollTop 不跳动 ---------- */
let ibFollowTimer = 0, ibFollowPauseUntil = 0, ibFollowLastMin = -1;
function ibNowSvc() { const cm = curMin(); return cm < 240 ? cm + 1440 : cm; }
function ibFollowTick() {
  const m = curMin();
  if (m === ibFollowLastMin) return;
  ibFollowLastMin = m;
  if (sheetTab !== 'tabList' || !sheetStation || !$('sheet').classList.contains('open') || $('shBody').hidden) return;
  if (Date.now() < ibFollowPauseUntil) return;
  const sb = $('shBody'); const st = sb.scrollTop;
  try {
    renderStationBody();
    sb.scrollTop = st;
    const r0 = sb.querySelector('.ib-row');
    if (r0 && sb.scrollHeight > sb.clientHeight + 1) r0.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  } catch (e) {}
}
function ibFollowStart() {
  if (ibFollowTimer) return;
  ibFollowTimer = setInterval(ibFollowTick, 30000);
  const sb = $('shBody');
  const pause = () => { ibFollowPauseUntil = Date.now() + 8000; };
  sb.addEventListener('wheel', pause, { passive: true });
  sb.addEventListener('touchstart', pause, { passive: true });
}
function ibBoardHtml(board) {
  const kind = (sheetDepArr === 'arr') ? 'arr' : 'dep';
  const ib = IB_I18N[lang] || IB_I18N.ja;
  const c = ibCollect(board, kind);
  const dia = ib.dia[dayBit] || ib.dia[1];
  /* 运营商品牌主题色：只覆盖板内三个 accent 变量（内联级联，CSS 结构不动）；横带 --ib-tick-* 不受影响。
     data-ibtheme=「主题名/来源字段」供抽查（如 jreast/themes.json、linecolor/MU_LC_MAP:京成本線） */
  const th = ibThemeFor(board);
  const acc = ibNormAccent(th.hex, resolvedTheme());
  let h = '<div class="ib" data-view="' + kind + '" data-ibtheme="' + esc(th.tag) + '" style="--ib-mast-accent:' + acc.css + ';--ib-vs-on:' + acc.css + ';--ib-vs-on-ink:' + acc.ink + '" aria-label="' + esc(ib.title) + '">';
  /* 出发/到达切换收进板头部条右侧（原 #shSubTabs 独立行在信息板激活时隐藏，高度还给板面）；
     服务日标签让位——页脚条已含同信息 */
  h += '<div class="ib-mast"><div class="ib-title">' + esc(ib.title) + '<small>' + esc(ib.sub) + '</small></div>' +
    '<div class="ib-viewseg"><button type="button" class="ib-vs' + (kind === 'dep' ? ' on' : '') + '" data-ibview="dep">' + esc(ib.viewDep) + '</button>' +
    '<button type="button" class="ib-vs' + (kind === 'arr' ? ' on' : '') + '" data-ibview="arr">' + esc(ib.viewArr) + '</button></div></div>';
  h += '<div class="ib-colhead" aria-hidden="true">';
  const cols = (kind === 'arr' && ib.colsArr) ? ib.colsArr : ib.cols;
  for (let i = 0; i < 6; i++) h += '<div><div class="jp">' + esc(cols[i][0]) + '</div><div class="en">' + esc(cols[i][1]) + '</div></div>';
  h += '</div>';
  if (c.rows.length) {
    h += '<div class="ib-rows">';
    for (let i = 0; i < c.rows.length; i++) h += ibRowHtml(c.rows[i], kind);
    for (let i = c.rows.length; i < 4; i++) h += '<article class="ib-row is-empty" aria-hidden="true"></article>';
    h += '</div>';
  } else {
    h += '<div class="ib-rows ib-rows-none"><div class="ib-empty">' + esc(c.total ? ib.emptyWin : ib.empty) + '</div></div>';
  }
  /* 十分钟窗口空窗：展示最近若干班（rows 即最近）+ 中性说明，不留空白 */
  const ns = ibNowSvc();
  if (c.rows.length && !c.rows.some(r => r.it.dep >= ns - 1 && r.it.dep <= ns + 10)) {
    h += '<div class="ib-win-note">' + esc(ib.winNone) + '</div>';
  }
  h += ibTickHtml(board, c, kind, ib);
  const cnt = (kind === 'arr' ? ib.countArr : ib.countDep) + ' ' + c.total + ' ' + ib.trains;
  h += '<div class="ib-foot"><span class="ib-foot-msg">' + esc(ibLocStation(sheetStation)) + ' · ' + esc(dia) + ' · ' + esc(cnt) + '</span></div>';
  h += '</div>';
  /* 番线数据未到则按需拉（与指南页同款），到达后 refreshPlatConsumers 回填重渲染 */
  if (!PLATMAP && !platmapP) { try { fetchPlatmap(); } catch (e) {} }
  return h;
}
/* 长文收敛：等比降字号直到不溢出（同步一次性，无定时器；仍不合则省略号），杜绝文字被裁成黑块。
   收敛结果以 cqw 写回：容器（板宽）变化时字号等比跟随，跨视口不复发溢出。 */
const IB_FIT_STAGES = [0.86, 0.74, 0.64, 0.54, 0.46];
function ibFit() {
  const scope = document.querySelector('#shBody .ib');
  if (!scope) return;
  const cw = scope.clientWidth;
  if (!cw) return;
  /* 横带走字：按单组实测宽设无缝循环距离与时长（恒定 40px/s，事件驱动复测，无定时器） */
  const tk = scope.querySelector('.ib-tick-track');
  if (tk && tk.firstElementChild) {
    const gw = tk.firstElementChild.getBoundingClientRect().width;
    if (gw > 0) {
      tk.style.setProperty('--ib-tick-dist', Math.round(gw) + 'px');
      tk.style.setProperty('--ib-tick-dur', (gw / 40).toFixed(1) + 's');
    }
  }
  const els = scope.querySelectorAll('[data-fit]');
  for (let i = 0; i < els.length; i++) {
    const el = els[i];
    el.style.fontSize = '';
    /* 复位上一轮收敛残留（重渲染/复测场景），保证度量从基线开始 */
    if (el.classList.contains('ib-lname')) {
      el.style.whiteSpace = ''; el.style.overflowWrap = '';
      const c0 = el.closest('.ib-cell');
      if (c0) { const o0 = c0.querySelector('.ib-open'), l0 = c0.querySelector('.ib-lico');
        if (o0) o0.style.display = ''; if (l0) l0.style.display = ''; }
    }
    const w = el.clientWidth;
    if (!w || !el.textContent) continue;
    if (el.scrollWidth <= w + 1) continue;
    const base = parseFloat(getComputedStyle(el).fontSize) || 16;
    let fitted = 0;
    for (let s = 0; s < IB_FIT_STAGES.length; s++) {
      const px = base * IB_FIT_STAGES[s];
      el.style.fontSize = px + 'px';
      if (el.scrollWidth <= w + 1) { fitted = px; break; }
    }
    if (fitted) el.style.fontSize = (fitted / cw * 100).toFixed(3) + 'cqw';
    else if (el.classList.contains('ib-lname')) {
      /* 长英文名降字号仍不合：换行 + 逐档降字号（纵向校验），都不行再回省略号 */
      const cell = el.closest('.ib-cell');
      const open = cell ? cell.querySelector('.ib-open') : null;
      const lico = cell ? cell.querySelector('.ib-lico') : null;
      el.style.whiteSpace = 'normal';
      el.style.overflowWrap = 'break-word';
      if (open) open.style.display = 'none';
      const tryStages = () => {
        for (let s = 0; s < IB_FIT_STAGES.length; s++) {
          const px2 = base * IB_FIT_STAGES[s];
          el.style.fontSize = px2 + 'px';
          if (el.scrollWidth <= el.clientWidth + 1 && (!cell || cell.scrollHeight <= cell.clientHeight + 1)) return px2;
        }
        return 0;
      };
      /* 先让出线路徽章位换行（保字号可读），不行再带徽章深缩，都不行回省略号 */
      let fitted2 = 0;
      if (lico) { lico.style.display = 'none'; fitted2 = tryStages(); if (!fitted2) lico.style.display = ''; }
      if (!fitted2) fitted2 = tryStages();
      if (fitted2) el.style.fontSize = (fitted2 / cw * 100).toFixed(3) + 'cqw';
      else {
        el.style.whiteSpace = ''; el.style.overflowWrap = '';
        if (open) open.style.display = '';
        if (lico) lico.style.display = '';
        el.style.fontSize = (base * 0.46 / cw * 100).toFixed(3) + 'cqw';
        el.style.overflow = 'hidden'; el.style.textOverflow = 'ellipsis';
      }
    }
    else { el.style.fontSize = (base * 0.46 / cw * 100).toFixed(3) + 'cqw'; el.style.overflow = 'hidden'; el.style.textOverflow = 'ellipsis'; }
  }
}
/* 板内出发/到达切换：与宿主 #subDep/#subArr 共用 sheetDepArr 单一真源；
   委托绑定一次，板 innerHTML 重建不丢；宿主按钮回调原样保留，互不双触发 */
$('shBody').addEventListener('click', function (e) {
  const b = e.target && e.target.closest ? e.target.closest('.ib-vs') : null;
  if (!b) return;
  const v = b.getAttribute('data-ibview');
  if (v !== 'dep' && v !== 'arr') return;
  if (v === sheetDepArr) return;
  sheetDepArr = v;
  $('subDep').classList.toggle('on', v === 'dep');
  $('subArr').classList.toggle('on', v === 'arr');
  try { renderStationBody(); } catch (err) { try { console.warn('[ib] view switch failed', err); } catch (_) {} }
});
/* 视口/滚动条宽度变化后按新容器宽复收敛一次（事件驱动，非定时器） */
window.addEventListener('resize', function () {
  if (sheetTab === 'tabList' && sheetStation && $('sheet').classList.contains('open') && !$('shBody').hidden) {
    try { ibFit(); } catch (e) {}
  }
});
function renderStationBody() {
  if (!sheetStation) return;
  dayLazyBuild.clear(); dayLazySeq = 0;
  const board = buildBoard(sheetStation, sheetCoord);
  sheetIsPartial = !!board.partial;
  $('shBody').classList.toggle('partial', sheetIsPartial);
  $('shSub').textContent = board.ops.map(o => opShort(o.op)).join(' · ');
  /* 列表 tab → 信息板整页替换；任何异常静默回落下方原生列表，绝不让抽屉空白 */
  if (sheetTab === 'tabList') {
    let ibHtml = null;
    try { ibHtml = ibBoardHtml(board); } catch (e) { try { console.warn('[ib] board build failed → 回落原生列表', e); } catch (_) {} ibHtml = null; }
    if (ibHtml) {
      $('shSubTabs').classList.add('hidden');   /* 出发/到达已收进板头部条，独立行高度还给板面 */
      $('shBody').classList.add('ib-mode');
      $('shBody').innerHTML = ibHtml;
      try {
        $('shBody').querySelectorAll('.ib-lico img').forEach(im => { im.addEventListener('error', () => im.remove(), { once: true }); });
        ibFit();
      } catch (e) { try { console.warn('[ib] post-render fit failed', e); } catch (_) {} }
      return;
    }
    $('shSubTabs').classList.remove('hidden');
  }
  $('shBody').classList.remove('ib-mode');
  const M = curMin(), hour = Math.floor(((M % 1440) + 1440) % 1440 / 60);
  let html = '';
  const groups = sheetFlat ? [{ op: '', lines: board.ops.reduce((a, o) => a.concat(o.lines), []) }] : board.ops;
  groups.forEach(g => {
    if (!g.lines.length) return;
    if (!sheetFlat) {
      const lg = OP_LOGO[g.op];
      html += '<div class="grp-op">' + (lg ? '<img class="op-logo" src="' + opLogoUrl(lg) + '" alt="">' : '<span class="op-ic">' + esc(opShort(g.op).slice(0, 2)) + '</span>') + '<span>' + esc(opShort(g.op)) + '</span></div>';
    }
    g.lines.forEach(L => html += lineRowHtml(L, hour));
  });
  $('shBody').innerHTML = html || '<div class="empty">この駅の時刻データがありません</div>';
  bindSheet();
}
function applySheetTypeFilter(panel) {
  if (!panel) return;
  const on = new Set();
  panel.querySelectorAll('.tc.on').forEach(x => on.add(x.getAttribute('data-type')));
  panel.querySelectorAll('.hr-t, .dg-cell').forEach(cell => { cell.style.display = on.has(cell.getAttribute('data-type')) ? '' : 'none'; });
}
function bindSheet() {
  document.querySelectorAll('#shBody .lrow').forEach(row => {
    row.onclick = () => { row.classList.toggle('open'); row.nextElementSibling.classList.toggle('open'); };
  });
  document.querySelectorAll('#shBody .d-more').forEach(m => {
    m.onclick = e => {
      e.stopPropagation(); m.classList.toggle('on');
      const day = m.closest('.dir').querySelector('.day');
      if (day) {
        if (day.dataset.did && !day.firstChild) {
          if (sheetIsPartial) {
            /* 只持有当前窗口：全日网格先占位，整包到达后 stationSheetUpgrade 会重建并按此展开 */
            day.innerHTML = '<div class="dlg sh-day-wait">全一日の時刻表を読み込み中…</div>';
          } else {
            const build = dayLazyBuild.get(+day.dataset.did);
            if (build) { day.innerHTML = build(); dayLazyBuild.delete(+day.dataset.did); }
            applySheetTypeFilter(m.closest('.lpanel'));
          }
        }
        day.classList.toggle('open');
      }
      m.textContent = m.classList.contains('on') ? '方向 ▾' : '方向 ▸';
    };
  });
  document.querySelectorAll('#shBody .type-chips .tc').forEach(c => {
    c.onclick = () => {
      c.classList.toggle('on');
      applySheetTypeFilter(c.closest('.lpanel'));
    };
  });
}
/* ===== 车站抽屉：上拉展开 + 重绘图（原型 v1.1 移植）=====
   设计要点：抽屉固定 100dvh，露出多少只由 --sheet-y 决定。
   逐帧仅写 transform / opacity，绝不改 height —— 改高度会让 flex 重新分配、
   文字每帧重排重栅格化，这正是旧版「字一闪一闪」的根因。
   超拉（超过全屏继续上拉）不移动抽屉本体，改由内容层承担，避免底部露缝。 */
const ART_HOST = 'https://jr-art.suki.ing/';
const _artQ = new URLSearchParams(location.search);
const _artOff = _artQ.get('art') === '0';
const _artGray = _artQ.get('art') === 'gray';
const ART_GRAY = new Set(['東京', '松山', '日本橋', '佐世保']);
let _artIdx = null, _artIdxP = null, _artBlock = null, _artBlockP = null;

const shSheet = $('sheet'), shStack = $('shStack'), shHero = $('shHero'), shGrab = $('shGrab');
const shArtImg = $('shArtImg'), shHeroImg = $('shHeroImg'), shHeroBlur = $('shHeroBlur');
/* 联动层：遮罩 / 地图 / 顶栏，逐帧只写 opacity 与 transform */
const shMaskEl = $('sheetMask'), shMapEl = $('map'), shHudEl = $('topHud');
const SH_HERO_H = 200;
/* 初始必须是 closed：写 'half' 会让抽屉还没打开时把手就能被拖，
   shOnDown 里 shMode!=='closed' 的守卫形同虚设（--sheet-y 会被改成 186）。 */
let shMode = 'closed', curH = 0, shPeek = 0, shFullCache = 0;
/* 无重绘图的站不给拉满：hero 里只有一层 #0d1622 深色底，拉到全屏就是把空白铺满，
   除了「我拉到顶了」没有任何信息。闸门由 shApplyArt 维护 —— 索引已在内存时同步判定，
   否则先乐观放行，异步结果回来再收（见 shSetArt）。 */
let shArtOk = true;
/* 索引里有、文件却取不到（CDN 404 / 图损坏）等于同样没有重绘图：图挂了也不给拉满，
   否则拉开就是一块纯深色。用 shArtUrl 认准「当前这张」—— 换站之后旧图的 error
   才姗姗来迟时，img 的 src 已经换成新站的了，不该由它关掉新站的闸门。 */
let shArtUrl = '';
if (shHeroImg) {
  shHeroImg.addEventListener('error', () => {
    if (shArtUrl && shHeroImg.getAttribute('src') === shArtUrl) shSetArt(false);
  });
  shHeroImg.addEventListener('load', () => {
    if (shArtUrl && shHeroImg.getAttribute('src') === shArtUrl) shSetArt(true);
  });
}
let shDragging = false, shFromBody = false, shStartY = 0, shStartH = 0, shStartT = 0, shLastY = 0;
let shPending = 0, shDragRaf = 0, shSpringRaf = 0, shSpringOn = false, shBodyArmed = false, shBodyY = 0;
/* 顶栏入场动画 topIn 带 fill:both，结束后会冻结 opacity，压过内联值。
   抽屉一旦开始驱动联动量就挂 sh-live 把它摘掉，并一直保留（关闭时不摘回）。 */
let shHudLive = false;
let shDragReleaseT = 0;
/* 放在这里而不是 shSpring 之后：函数体引用它，声明写在使用点之后属于侥幸逃过 TDZ */
let shSpringTarget = null;
/* 正在拖拽的 pointerId：多指场景下只认第一根手指，否则第二根按下就把位移算飞 */
let shPointerId = 0;

/* FULL = 卡片自身高度（底部贴地、顶部让出 max(18px,安全区)）；
   HALF / MINH 按原型口径取「视口高度」的 .76 / .30 —— 换算成卡片高度会让
   半屏档整体矮一截（76% 视口 vs 76% 卡片），观感比原型收得更紧。 */
function shFull() {
  if (!shFullCache) shFullCache = Math.round(shSheet.getBoundingClientRect().height) || innerHeight;
  return shFullCache;
}
function shHalfH() { if (!shPeek) shPeek = Math.round(innerHeight * 0.76); return shPeek; }
function shMinH() { return Math.min(Math.round(innerHeight * 0.30), shHalfH() - 1); }
/* 可停靠的上限：无图站封顶半屏。所有「能不能到 full」的判断都必须过这里 ——
   只在拖动位移上钳制是不够的，上甩（v>500）那一条会直接切档绕过阻尼。 */
function shTopH() { return shArtOk ? shFull() : shHalfH(); }

/* 唯一的逐帧函数：把高度 h 翻译成三个合成层属性 */
function shApply(h, withPad) {
  curH = h;
  const full = shFull(), half = shHalfH();
  const p = Math.min(1, Math.max(0, (h - half) / Math.max(1, full - half)));
  const over = Math.min(120, Math.max(0, h - full));
  shSheet.style.setProperty('--sheet-y', Math.max(0, full - h).toFixed(1) + 'px');
  shStack.style.transform = 'translate3d(0,' + (p * SH_HERO_H - over * 0.08).toFixed(1) + 'px,0)';
  shHero.style.transform = 'translate3d(0,' + (-SH_HERO_H * (1 - p)).toFixed(1) + 'px,0) scale(' + (1 + over * 0.0006).toFixed(4) + ')';
  /* hero 容器的 opacity 同时管住模糊层与清晰层，模糊层不必单独写 */
  shHero.style.opacity = Math.min(1, Math.max(0, (p - 0.12) / 0.55)).toFixed(3);
  shHeroImg.style.opacity = Math.min(1, Math.max(0, (p - 0.25) / 0.5)).toFixed(3);
  /* 底纹随上拉让位：原型同样是逐帧写。图片虽带 blur(22px)，但 will-change:opacity
     已把它常驻成独立合成层，改透明度只走合成，不重绘纹理。 */
  if (shArtImg.getAttribute('src')) {
    const light = document.documentElement.getAttribute('data-theme') === 'light';
    shArtImg.style.opacity = (light ? 0.88 - p * 0.62 : 0.86 - p * 0.60).toFixed(3);
  }
  /* 遮罩随上拉变淡 .45 → .12：全屏档地图只剩顶部一条缝，再压一层黑只会发灰。
     底色已是实心 #050a12，透明度即最终的压暗强度，与原型 1:1 对齐。 */
  if (shMaskEl) shMaskEl.style.opacity = shMode === 'closed' ? '0' : (0.45 - p * 0.33).toFixed(3);
  /* 地图轻微放大 3.5% 制造纵深；半屏 p=0 时恰为 1，指针坐标不受影响 */
  if (shMapEl) shMapEl.style.transform = 'scale(' + (1 + p * 0.035).toFixed(4) + ')';
  /* 顶栏随 progress 连续淡出：全屏档顶部露 18px 缝，不淡出会看到它的残片 */
  if (shHudEl) {
    if (!shHudLive && shMode !== 'closed') { shHudLive = true; document.documentElement.classList.add('sh-live'); }
    shHudEl.style.opacity = Math.min(1, Math.max(0, 1 - (p - 0.18) / 0.34)).toFixed(3);
  }
  /* 底部留白只在定档时算一次：拖动中逐帧改 padding 会逐帧 reflow 整个列表 */
  if (withPad) {
    const pad = Math.round(Math.max(0, full - h) + p * SH_HERO_H);
    document.querySelectorAll('#sheet .sh-body').forEach(b => b.style.setProperty('--sh-pad', pad + 'px'));
  }
}

/* 摘掉拖动期的 no-transition 开关。原先只在 stop() 里 setTimeout(60) 试一次，
   若那一刻 shDragging 恰好为 true 就永久残留 —— 而 html.sh-drag 会把 #sheet 的
   transform 过渡整条摘掉，残留一次就够让之后每次关闭都变成瞬移。改为失败重试。 */
function shDropDrag() {
  if (shDragging || shSpringOn) return false;
  document.documentElement.classList.remove('sh-drag');
  shSheet.classList.remove('sh-drag');
  return true;
}
function shDropDragSoon(delay) {
  clearTimeout(shDragReleaseT);
  shDragReleaseT = setTimeout(() => {
    if (!shDropDrag()) shDragReleaseT = setTimeout(shDropDrag, 240);
  }, delay === undefined ? 60 : delay);
}
function shSpring(to, v0, bounce) {
  const K0 = bounce ? 140 : 170, C0 = bounce ? 11 : 24;
  if (shSpringRaf) cancelAnimationFrame(shSpringRaf);
  shSpringOn = true;
  document.documentElement.classList.add('sh-drag');
  const stop = () => {
    shSpringOn = false; shSpringTarget = null;
    /* 不能与 shApply(to) 同帧摘 sh-drag：浏览器下一帧才统一算样式，会看到
       「上一帧 transform → 目标值」的差，给弹簧补一段 .38s 尾巴。
       等两帧再恢复过渡，新值已经落到 transform 上，摘掉也不产生补间。 */
    shDropDragSoon(60);
  };
  if (Math.abs(to - curH) < 0.8) { shApply(to, true); stop(); return; }
  let h = curH, v = v0, last = performance.now(), t0 = last, frames = 0;
  const top = shTopH(), lo = shMinH(), hi = bounce ? Math.max(top, curH + 2) : top;
  const step = now => {
    if (!shSpringOn) return;
    const dt = Math.min(0.05, (now - last) / 1000); last = now;
    const n = Math.max(1, Math.ceil(dt / 0.008)), sdt = dt / n;
    for (let i = 0; i < n; i++) {
      const a = -K0 * (h - to) - C0 * v;
      v += a * sdt; h += v * sdt;
      if (h < lo) { h = lo; v = Math.max(0, v) * .2; }
      if (h > hi) { h = hi; v = Math.min(0, v) * .2; }
    }
    frames++;
    shApply(h, false);
    const done = Math.abs(h - to) < 0.6 && Math.abs(v) < 12;
    const bail = now - t0 > 1600 || frames > 160;
    if (done || bail) { shApply(to, true); stop(); return; }
    shSpringRaf = requestAnimationFrame(step);
  };
  shSpringRaf = requestAnimationFrame(step);
}

function shGoto(m, animate, v0, bounce) {
  if (shSpringRaf) cancelAnimationFrame(shSpringRaf);
  shSpringOn = false; shSpringTarget = null;
  clearTimeout(shDragReleaseT);
  document.documentElement.classList.remove('sh-drag');
  if (m === 'closed') { shMode = 'closed'; shSheet.classList.remove('full'); closeSheet(); return; }
  /* 兜底：轻点、键盘、上甩最终都汇到这里，闸门放在入口处一次拦干净 */
  if (m === 'full' && !shArtOk) m = 'half';
  shMode = m;
  shSheet.classList.toggle('full', m === 'full');
  shSyncAria();
  const target = m === 'full' ? shFull() : shHalfH();
  if (!animate) { shApply(target, true); return; }
  shSpring(target, v0 || 0, !!bounce);
}

/* 打开抽屉时归位到半屏（不带动画，由 .open 的 transform 过渡负责入场） */
/* 档位变了就同步 aria：role=separator 带 valuenow 时，辅助技术是按 slider 念的，
   值不更新等于一直告诉用户「半屏」。 */
function shSyncAria() {
  const g = $('shGrab'); if (!g) return;
  const full = shMode === 'full', closed = shMode === 'closed';
  /* 无图站只有「收起 / 半屏」两档：valuemax 跟着降，否则读屏会念出够不到的第三档 */
  g.setAttribute('aria-valuemax', shArtOk ? '2' : '1');
  g.setAttribute('aria-label', shArtOk ? '上拉展开车站照片' : '车站详情面板');
  g.setAttribute('aria-valuenow', closed ? '0' : (full ? '2' : '1'));
  g.setAttribute('aria-valuetext', closed ? '已收起' : (full ? '全屏' : '半屏'));
}
function shResetDetent() {
  /* 换站必须先把在跑的弹簧掐掉：上一站的「轻点切档」若还没收敛（低帧率下能拖到一秒以上），
     它会在归位之后的下一帧继续把 --sheet-y 写回上一个目标值，抽屉就停在半屏之上。
     实测切站后停在 top=18 而 aria 已经念「半屏」—— 视觉与无障碍状态互相矛盾。 */
  if (shSpringRaf) { cancelAnimationFrame(shSpringRaf); shSpringRaf = 0; }
  if (shDragRaf) { cancelAnimationFrame(shDragRaf); shDragRaf = 0; }
  clearTimeout(shDragReleaseT);
  shSpringOn = false; shSpringTarget = null; shDragging = false;
  shMode = 'half';
  shSheet.classList.remove('full');
  shSheet.classList.remove('sh-drag');
  document.documentElement.classList.remove('sh-drag');
  shPeek = 0; shFullCache = 0;
  shApply(shHalfH(), true);
  shSyncAria();
}

/* ---- 手势：把手 / 标题 / hero 三处热区 ---- */
function shOnDown(e) {
  if (shMode === 'closed') return;
  /* 已经在拖：第二根手指按下来不能重置起点，否则位移会从新手指算起、抽屉瞬跳 */
  if (shDragging) return;
  if (!curH) shResetDetent();
  if (e.target.closest && e.target.closest('button')) return;
  shFromBody = false;
  if (shSpringRaf) cancelAnimationFrame(shSpringRaf);
  shSpringOn = false; shSpringTarget = null;
  clearTimeout(shDragReleaseT);
  document.documentElement.classList.add('sh-drag');
  shDragging = true;
  shPointerId = e.pointerId || 0;
  shStartY = e.clientY; shLastY = e.clientY; shStartH = curH; shPending = curH; shStartT = performance.now();
  shSheet.classList.add('sh-drag');
  try { e.currentTarget.setPointerCapture(e.pointerId); } catch (_) {}
  e.preventDefault();
}
function shOnMove(e) {
  if (!shDragging) return;
  if (shPointerId && e.pointerId && e.pointerId !== shPointerId) return;
  if (typeof e.clientY === 'number') shLastY = e.clientY;
  let raw = shStartH + (shStartY - shLastY);
  /* 内容区接管后方向锁定为「只收起」：回滑不推高、不判 full */
  if (shFromBody && raw > shStartH) raw = shStartH;
  /* 无图站超拉阻尼压到 .10（有图 .28）：拉到头应该是「撞住」而不是「还能再走一段」 */
  const top = shTopH();
  if (raw > top) raw = top + (raw - top) * (shArtOk ? .28 : .10);
  else if (raw < shMinH()) raw = shMinH() - (shMinH() - raw) * .35;
  shPending = raw;
  if (!shDragRaf) shDragRaf = requestAnimationFrame(() => {
    shDragRaf = 0;
    if (!shDragging) return;
    shApply(shPending, false);
  });
}
function shOnUp(e) {
  if (!shDragging) return;
  if (shPointerId && e.pointerId && e.pointerId !== shPointerId) return;
  shPointerId = 0;
  shDragging = false;
  if (shDragRaf) { cancelAnimationFrame(shDragRaf); shDragRaf = 0; shApply(shPending, false); }
  shSheet.classList.remove('sh-drag');
  const wasBody = shFromBody; shFromBody = false;
  const endY = (typeof e.clientY === 'number') ? e.clientY : shStartY;
  const v = (shStartY - endY) / Math.max(1, performance.now() - shStartT) * 1000;
  /* 轻点（位移 <5px）不带惯性，直接在 half / full 之间切档。
     缺这一条时轻点把手毫无反应，只能靠拖过半屏才换档 —— 与原型手感差得最明显的一处。 */
  if (Math.abs(endY - shStartY) < 5 && !wasBody) {
    /* 无图站轻点不该切档。但指头难免把抽屉蹭高一点（超拉阻尼那段），
       所以不能直接 return —— 停在半屏之上一个说不清的高度比不动更怪。 */
    if (!shArtOk) { if (Math.abs(curH - shHalfH()) > 1) shGoto('half', true, 0); return; }
    shGoto(shMode === 'full' ? 'half' : 'full', true, 0);
    return;
  }
  let t;
  if (wasBody) {
    if (v < -500) t = 'closed';
    else if (curH < shHalfH() * .55) t = 'closed';
    else t = 'half';
  } else {
    if (v > 500 && shArtOk) t = 'full';
    else if (v < -500) t = 'closed';
    else if (curH > shHalfH() + (shFull() - shHalfH()) * .45) t = 'full';
    else if (curH < shHalfH() * .55) t = 'closed';
    else t = 'half';
  }
  /* 闸门可能在拖动途中才合上（索引比手指慢），这里再按一次，保证松手不会停在半屏之上 */
  if (!shArtOk && t !== 'closed') t = 'half';
  /* 全屏后继续上拉再松手 → 弹性回弹分支，向上初速度归零交给弹簧自回 */
  const bounce = t === 'full' && curH > shFull() + 2;
  shGoto(t, true, bounce ? 0 : (wasBody ? Math.min(0, v) : v), bounce);
}
/* 键盘：把手是 role=separator + tabindex=0，得能真的用键盘切档 */
if (shGrab) {
  shGrab.addEventListener('keydown', e => {
    if (shMode === 'closed') return;
    const k = e.key;
    if (k === 'ArrowUp' || k === 'ArrowRight' || k === 'Home') { e.preventDefault(); shGoto('full', true, 0); }
    else if (k === 'ArrowDown' || k === 'ArrowLeft') { e.preventDefault(); shGoto('half', true, 0); }
    else if (k === 'End') { e.preventDefault(); shGoto('closed', true, 0); }
    /* 不接 Enter / Space：Space 已被全局「播放/暂停」占用（e.code==='Space' 直接
       preventDefault），Enter 又会被首次引导的 tourKey 在 document 捕获阶段吃掉，
       接过来只会出现「有时灵有时不灵」。方向键 + Home/End 已覆盖全部档位。 */
  });
}
[shGrab, document.querySelector('#sheet .sh-head'), shHero].forEach(el => {
  if (!el) return;
  el.addEventListener('pointerdown', shOnDown);
  el.addEventListener('pointermove', shOnMove);
  el.addEventListener('pointerup', shOnUp);
  el.addEventListener('pointercancel', shOnUp);
  el.addEventListener('lostpointercapture', () => { if (shDragging) shOnUp({ clientY: shLastY }); });
  /* 注意：补位点必须是 lastY 而不是 startY —— 否则一次意外丢捕获会被算成
     「位移 0 的轻点」，把抽屉误切到另一档。 */
});

/* ---- 内容区：滚到顶后继续下拉可收起，不干扰正常滚动 ---- */
$('shBody').addEventListener('pointerdown', e => {
  if (shMode === 'closed' || shDragging) return;
  if (e.target.closest && e.target.closest('button, a, input, label')) return;
  shBodyArmed = true; shBodyY = e.clientY;
});
$('shBody').addEventListener('pointermove', e => {
  if (!shBodyArmed) return;
  if (shDragging) { shOnMove(e); return; }
  const sb = $('shBody'), dy = e.clientY - shBodyY;
  if (sb.scrollTop > 0 || dy <= 0) return;
  if (shSpringRaf) cancelAnimationFrame(shSpringRaf);
  shSpringOn = false; shSpringTarget = null;
  clearTimeout(shDragReleaseT);
  document.documentElement.classList.add('sh-drag');
  shDragging = true; shFromBody = true;
  shStartY = e.clientY; shStartH = curH; shPending = curH; shStartT = performance.now();
  shSheet.classList.add('sh-drag');
  /* 内容区这条路径原先没抓指针：手指一旦滑出 #shBody 的盒子（列表短、拖得远时很常见），
     pointerup 就派发到别的元素上，这里永远等不到 —— 抽屉停在拖到的位置、sh-drag 还挂着。
     触摸指针靠隐式捕获侥幸躲过，鼠标/手写笔必现。 */
  try { e.currentTarget.setPointerCapture(e.pointerId); } catch (_) {}
});
['pointerup', 'pointercancel'].forEach(ev => $('shBody').addEventListener(ev, e => {
  shBodyArmed = false;
  if (shDragging && shFromBody) shOnUp(e);
}));
/* 兜底：指针捕获也可能被系统收回（切后台、来电、触摸被中断），
   收不到 pointerup 就等于抽屉卡在半空且 sh-drag 常驻。window 上再挂一道，
   shOnUp 开头的 shDragging 守卫保证不会重复收尾。 */
addEventListener('pointerup', e => { if (shDragging && shFromBody) shOnUp(e); }, { passive: true });
addEventListener('pointercancel', e => { if (shDragging && shFromBody) shOnUp(e); }, { passive: true });

/* ---- 重绘图：索引懒加载 + 坐标消歧 ---- */
function shLoadArt() {
  if (_artIdx) return Promise.resolve(_artIdx);
  if (_artIdxP) return _artIdxP;
  _artIdxP = fetch(ART_HOST + 'station_art_map.json', { mode: 'cors', credentials: 'omit' })
    .then(r => r.ok ? r.json() : null)
    .then(j => { _artIdx = j; return j; })
    .catch(() => { _artIdx = null; _artIdxP = null; return null; });
  return _artIdxP;
}
function shLoadBlock() {
  if (_artBlock) return Promise.resolve(_artBlock);
  if (_artBlockP) return _artBlockP;
  _artBlockP = fetch(ART_HOST + 'art_blocklist.json', { mode: 'cors', credentials: 'omit' })
    .then(r => r.ok ? r.json() : { items: [] })
    .then(j => { _artBlock = new Set((j.items || []).map(x => x.slug)); return _artBlock; })
    .catch(() => { _artBlock = new Set(); _artBlockP = null; return _artBlock; });
  return _artBlockP;
}
function shClearArt() {
  shArtUrl = '';
  shSheet.classList.remove('has-art');
  shArtImg.removeAttribute('src'); shHeroImg.removeAttribute('src'); shHeroBlur.removeAttribute('src');
  shArtImg.style.opacity = '';
}
/* 闸门：把「这一站能不能拉满」落成布尔。判定分两次到达 —— 同步那次（索引已在内存）
   用于换站瞬间就给对答案；异步那次兜首次加载与索引失败重试。
   只负责「收」不负责「放」：确认有图时不会顺手把抽屉拉上去，用户没要求就别动。 */
function shSetArt(ok) {
  shArtOk = !!ok;
  shSyncAria();
  if (!shArtOk && shMode === 'full' && !shDragging) shGoto('half', true, 0);
}
/* 同步判定：索引未就绪时返回 true（乐观放行）—— 网络失败不等于「这个站没图」，
   拿不到索引就剥夺展开，代价比偶尔看到一张空 hero 大得多。 */
function shArtVerdict(key, coord, line) {
  if (_artOff) return true;                       /* 内部调试开关：只关图，不改交互 */
  if (_artGray && !ART_GRAY.has(key)) return false;
  if (!_artIdx || !_artIdx.keys) return true;
  const list = _artIdx.keys[key];
  if (!list || !list.length) return false;
  const pick = shPickArt(list, coord, line);
  if (!pick) return false;
  return !(_artBlock && _artBlock.has(pick[0]));
}

/* coord 是 GeoJSON 的 [lon, lat]；同名站按坐标就近取，超过 0.3°（约 33km）判为不同站 */
function shPickArt(list, coord, line) {
  if (list.length === 1) return list[0];
  const lon = coord && coord[0], lat = coord && coord[1];
  if (typeof lat === 'number' && typeof lon === 'number') {
    let best = null, bd = Infinity;
    for (const it of list) {
      const dLat = it[3] - lat, dLon = (it[4] - lon) * Math.cos(lat * Math.PI / 180);
      const d = dLat * dLat + dLon * dLon;
      if (d < bd) { bd = d; best = it; }
    }
    return bd <= 0.09 ? best : null;
  }
  if (line) {
    const hit = list.find(it => (it[2] || '').indexOf(String(line).replace(/駅$/, '')) >= 0);
    if (hit) return hit;
  }
  return list[0];
}
function shApplyArt(name, coord, line) {
  const key = normName(name);
  /* 换站先把闸门设成「这一站」的答案，否则会沿用上一站的值：从有图站切到无图站，
     用户在一次 fetch 的时间窗里仍能把抽屉拉满 */
  shSetArt(shArtVerdict(key, coord, line));
  if (_artOff) { shClearArt(); return; }
  if (_artGray && !ART_GRAY.has(key)) { shClearArt(); return; }
  Promise.all([shLoadArt(), shLoadBlock()]).then(([idx, blocked]) => {
    if (sheetStation !== name) return;
    if (!idx || !idx.keys) { shClearArt(); return; }   /* 索引没取到：保持乐观，不动闸门 */
    const list = idx.keys[key];
    if (!list || !list.length) { shClearArt(); shSetArt(false); return; }
    const pick = shPickArt(list, coord, line);
    if (!pick || blocked.has(pick[0])) { shClearArt(); shSetArt(false); return; }
    const url = (idx.base || ART_HOST + 'art/') + pick[0] + '.webp';
    shArtUrl = url;
    if (shArtImg.getAttribute('src') !== url) {
      shArtImg.src = url; shHeroBlur.src = url; shHeroImg.src = url;
    }
    shSheet.classList.add('has-art');
    if (!shArtOk) shSetArt(true);   /* 上一站的无图判定不该跟着过来 */
    /* 图片是异步就位的：到位时补一次定档写入，否则首屏只能吃 CSS 初值，
       第一次拖动才跳到 p=0 对应的透明度，观感上是「图突然亮一下」。 */
    if (shMode !== 'closed') shApply(curH, true);
  });
}

addEventListener('resize', () => { shFullCache = 0; shPeek = 0; }, { passive: true });

/* 首屏稳定后预取索引与屏蔽表：开站那一刻就能同步给出闸门答案。
   不预取的话，每次首次开站都要等一次 fetch，这期间无图站是敞开的。 */
setTimeout(() => { shLoadArt(); shLoadBlock(); }, 2600);

let shPurgeT = 0;
function closeSheet() {
  /* 顺序是关键：先把「拖动期无 transform 过渡」的开关摘掉并逼一次样式重算，
     再摘 .open。反过来的话浏览器会拿 html.sh-drag 那套（transform 不在过渡列表里）
     去算这一帧的 --close-y 变化，滑出动画被整条吃掉，观感是一帧闪到屏幕外。 */
  if (shSpringRaf) { cancelAnimationFrame(shSpringRaf); shSpringRaf = 0; }
  if (shDragRaf) { cancelAnimationFrame(shDragRaf); shDragRaf = 0; }
  clearTimeout(shDragReleaseT);
  shSpringOn = false; shSpringTarget = null; shDragging = false; shBodyArmed = false;
  document.documentElement.classList.remove('sh-drag');
  shSheet.classList.remove('sh-drag');
  void shSheet.offsetHeight;   /* 强制样式重算，让下滑拿到「有过渡」的起点 */
  $('sheet').classList.remove('open'); $('sheetMask').classList.remove('open');
  if (muOpen) muResetPanel();
  /* sheetOpenSeq++ 使在途的全日升级/重试回调作废,防止关闭后异步回写空面板。 */
  const seq = ++sheetOpenSeq;
  /* 抽屉收起：退回半屏档 */
  shMode = 'closed';
  /* 关闭态切断键盘焦点树：否则连续 Tab 会钻进不可见的抽屉内部
     （grab / 关闭按钮 / 页签），读屏也会念出已经滑出屏幕的内容。 */
  shSheet.setAttribute('inert', '');
  shSheet.setAttribute('aria-hidden', 'true');
  shSyncAria();
  shSheet.classList.remove('full');
  /* 联动量就地归位：遮罩交回 CSS 淡出、地图回 1:1、顶栏复现，全部跟 .38s 下滑同步 */
  if (shMaskEl) shMaskEl.style.opacity = '';
  if (shMapEl) shMapEl.style.transform = '';
  if (shHudEl) shHudEl.style.opacity = '';
  /* 不摘 sh-live：摘掉会让 topIn 的 fill:both 重新生效，入场动画在每次关闭时
     重放一遍（带 12px 上移 + scale），连着开关几次就闪几次。首次加载时还没挂
     sh-live，入场动画照常播；抽屉一旦被驱动过就常驻摘除，之后顶栏透明度
     完全由内联值决定（关闭时清空 = 基础值 1，无动画）。 */
  /* 内容延后到滑出结束再卸:大站单面板约 3.9 万节点/1.16MB HTML 且每行挂 onclick,
     旧实现只摘 open class 会一直附着到下次换站,成为 Nodes/堆高位常驻。
     但立刻清空又会让抽屉在整段下滑动画里变成一张空卡片 —— 原型是保留 DOM 滑走的。
     折中:等 420ms(transform .38s + 余量),内容已随卡片移出屏幕且不可见时再拆。
     seq 校验保证这 420ms 内重新开站不会被误清。boardCache 不动,重开仍走缓存毫秒级重建。 */
  clearTimeout(shPurgeT);
  shPurgeT = setTimeout(() => {
    if (shMode !== 'closed' || seq !== sheetOpenSeq) return;
    $('shBody').innerHTML = '';
    dayLazyBuild.clear();
    shClearArt();
  }, 420);
}
/* ===== 渐进式站牌（分片模式）=====
   打开车站时先用当前窗口的 tripList 把「当前时段」零等待画出来，整包（既有端点不变）
   在后台解析成全日站牌后原位置换；已经展开的线路/方向、类型过滤与滚动位置都保留。
   全程不加横幅：取数失败静默重试两次，仍失败才在列表末尾留一行很轻的「再試行」。
   sheetOpenSeq 用于丢弃换站前发出的升级/重试回调。 */
let sheetOpenSeq = 0;
function sheetRetryNote() {
  const body = $('shBody');
  const old = body.querySelector('.sh-note');
  if (old) return old;
  const d = document.createElement('div');
  d.className = 'sh-note';
  d.innerHTML = '全一日の時刻表を読み込めませんでした · <span class="sh-retry">再試行</span>';
  const btn = d.querySelector('.sh-retry');
  btn.onclick = () => { d.remove(); stationSheetUpgrade(sheetStation, sheetStation, sheetOpenSeq, 0); };
  body.appendChild(d);
  return d;
}
function clearSheetRetryNote() {
  const n = $('shBody').querySelector('.sh-note');
  if (n) n.remove();
}
function captureSheetUi() {
  const body = $('shBody');
  const snap = { open: new Set(), off: new Map(), dirs: new Map(), scroll: body.scrollTop };
  body.querySelectorAll('.lrow').forEach(r => {
    const nmEl = r.querySelector('.lnm'), panel = r.nextElementSibling;
    if (!nmEl || !panel) return;
    const nm = nmEl.textContent || '';
    const offs = [];
    panel.querySelectorAll('.tc').forEach(c => { if (!c.classList.contains('on')) offs.push(c.getAttribute('data-type')); });
    if (r.classList.contains('open')) snap.open.add(nm);
    if (offs.length) snap.off.set(nm, offs);
    const ds = new Set();
    panel.querySelectorAll('.dir .d-more.on').forEach(m => {
      const d = m.closest('.dir');
      ds.add((d.querySelector('.d-to') || {}).textContent || '');
    });
    if (ds.size) snap.dirs.set(nm, ds);
  });
  return snap;
}
function restoreSheetUi(snap) {
  if (!snap) return;
  const body = $('shBody');
  body.querySelectorAll('.lrow').forEach(r => {
    const nmEl = r.querySelector('.lnm'), panel = r.nextElementSibling;
    if (!nmEl || !panel) return;
    const nm = nmEl.textContent || '';
    if (snap.open.has(nm)) { r.classList.add('open'); panel.classList.add('open'); }
    const offs = snap.off.get(nm);
    if (offs && offs.length) {
      const off = new Set(offs);
      panel.querySelectorAll('.tc').forEach(c => c.classList.toggle('on', !off.has(c.getAttribute('data-type'))));
      applySheetTypeFilter(panel);
    }
    const dirs = snap.dirs.get(nm);
    if (dirs && dirs.size) {
      panel.querySelectorAll('.dir').forEach(d => {
        if (!dirs.has((d.querySelector('.d-to') || {}).textContent || '')) return;
        const m = d.querySelector('.d-more'), day = d.querySelector('.day');
        if (!m || !day) return;
        m.classList.add('on'); m.textContent = '方向 ▾'; day.classList.add('open');
        if (!day.firstChild) {
          const build = dayLazyBuild.get(+day.dataset.did);
          if (build) { day.innerHTML = build(); dayLazyBuild.delete(+day.dataset.did); }
        }
      });
      applySheetTypeFilter(panel);
    }
  });
  body.scrollTop = snap.scroll;
}
function sheetFullReady(station) {
  if (!ttState || ttState.mode !== 'shards') return true;
  const nk = normName(station);
  if (stationTripsCache.has(nk) || stationTripsMiss.has(nk)) return true;
  const a = STATION_ALIAS[nk];
  return !!(a && (stationTripsCache.has(a) || stationTripsMiss.has(a)));
}
function stationSheetUpgrade(name, wantName, seq, attempt) {
  attempt = attempt || 0;
  const retryLater = () => {
    if (attempt < 2) {
      setTimeout(() => stationSheetUpgrade(name, wantName, seq, attempt + 1), attempt ? 4000 : 1500);
      return;
    }
    if (!sheetIsPartial) {
      $('shBody').classList.remove('partial');
      $('shBody').innerHTML = '<div class="empty">' + esc(T().failMsg) + '</div>';
    }
    sheetRetryNote();
  };
  return (async () => {
    /* 换日加载中先等新的一天就绪，避免把旧日数据解析进新日站牌 */
    while (ttDayReq) await new Promise(r => setTimeout(r, 120));
    if (ttState && ttState.mode === 'shards') await ttLoadStationTrips(name);
  })().then(() => {
    if (sheetStation !== wantName || seq !== sheetOpenSeq) return;
    if (!sheetFullReady(wantName)) { retryLater(); return; }
    const snap = captureSheetUi();
    stationPartialCache.clear();
    renderStationBody();
    restoreSheetUi(snap);
    clearSheetRetryNote();
  }).catch(e => {
    console.warn('[tt] station full load failed', e);
    if (sheetStation !== wantName || seq !== sheetOpenSeq) return;
    retryLater();
  });
}
function showStationDetail(name, coord, featLine, featOp) {
  const c = coord || stationCoord.get(normName(name));
  if (c) setHighlight([], c);
  sheetStation = name; sheetCoord = coord || null; sheetFlat = false; sheetLine = featLine || null; sheetOp = featOp || null;
  $('shNm').textContent = name;
  /* 换站时若处于试听面板：停止播放并复位（保持关闭铃铛高亮） */
  if (muOpen) muResetPanel();
  // 新站打开：默认切回「一览」，隐藏信息面板并使懒渲染缓存失效
  sheetTab = 'tabGrid';
  ['tabList','tabGrid','tabInfo','tabGuide'].forEach(id => $(id).classList.remove('on'));
  $('tabGrid').classList.add('on');
  $('shBody').hidden = false;
  $('shSubTabs').classList.remove('hidden');
  /* 换站必须回到列表顶部：captureSheetUi/restoreSheetUi 是为「同日重载保状态」
     写的，会把上一站的 scrollTop 一并恢复过来（实测东京滚到底 2437 → 换新大阪
     仍停在 1289）。开站是同步的，异步回调捕获时这里已经是 0。 */
  $('shBody').scrollTop = 0;
  // 新站打开：出发/到达视图重置为「出发」，宿主 #subDep/#subArr 选中态同步（板内芯片随板重建自动一致）
  sheetDepArr = 'dep';
  $('subDep').classList.add('on');
  $('subArr').classList.remove('on');
  $('panelInfo').hidden = true;
  $('panelGuide').hidden = true;
  _infoKey = null;
  shResetDetent();
  $('sheet').classList.add('open');
  $('sheetMask').classList.add('open');
  /* 关闭态用 inert 切断焦点树与命中测试，打开时要还回来 */
  $('sheet').removeAttribute('inert');
  $('sheet').removeAttribute('aria-hidden');
  closeDetail();
  sheetOpenSeq++;
  if (tripList && tripList.length) {
    /* 分片模式只持有当前/下一窗口，站牌需要全日班次：
       ① 先把窗口内已解析的班次按「当前时段」立即可见（0 等待）；
       ② 后台下载一次原压缩时刻表（既有端点不变），只解析途经本站的班次，
          完成后原位置换成全日；展开状态/过滤/滚动位置保持不变。 */
    if (ttState && ttState.mode === 'shards') {
      const wantName = name;
      const win = stationWindowTrips(name);
      const fullCached = stationTripsCache.has(win.nk) ||
        !!(STATION_ALIAS[win.nk] && stationTripsCache.has(STATION_ALIAS[win.nk]));
      if (fullCached) {
        renderStationBody();
      } else {
        if (win.list.length) {
          stationPartialCache.clear();
          stationPartialCache.set(win.nk, win.list);
          renderStationBody();          /* 当前时段立即出图，不打断操作 */
        } else {
          /* 当前窗口就没有途经班次（深夜/支线）：保持原来的整包加载态 */
          sheetIsPartial = false;
          $('shBody').classList.remove('partial');
          $('shBody').innerHTML = '<div class="empty">' + esc(T().loading + ' ' + T().loadingTr) + '…</div>';
        }
        stationSheetUpgrade(name, wantName, sheetOpenSeq, 0);
      }
    } else {
      renderStationBody();
    }
  }
  renderStationBadges(name, sheetLine, sheetOp);
  shApplyArt(name, c, featLine);
  if (c) map.flyTo({ center: c, zoom: Math.max(map.getZoom(), 12), pitch: Math.min(map.getPitch(), 55), duration: 1200 });
}
document.getElementById('shX').addEventListener('click', closeSheet);
document.getElementById('sheetMask').addEventListener('click', closeSheet);
$('tabGrid').addEventListener('click', function () { switchSheetTab('tabGrid'); });
$('tabList').addEventListener('click', function () { switchSheetTab('tabList'); });
$('tabInfo').addEventListener('click', function () { switchSheetTab('tabInfo'); });
$('tabGuide').addEventListener('click', function () { switchSheetTab('tabGuide'); });
$('subDep').addEventListener('click', function () { sheetDepArr = 'dep'; $('subDep').classList.add('on'); $('subArr').classList.remove('on'); renderStationBody(); });
$('subArr').addEventListener('click', function () { sheetDepArr = 'arr'; $('subArr').classList.add('on'); $('subDep').classList.remove('on'); renderStationBody(); });
window.showStationDetail = showStationDetail;  // 调试/自动化钩子：供控制台与 E2E 直接打开车站抽屉
// E2E 钩子：列车详情/站台数据（确定性验证用，只读引用）
window.__mjr3d = { showTrainDetail, tripList: () => tripList, PLATMAP: () => PLATMAP, platTrackState: () => ({ loaded: !!PLATTRACK, orm: ormEnabled }), platTrackKeys: st => (PLATTRACK && PLATTRACK.st[normName(st)]) ? Object.keys(PLATTRACK.st[normName(st)]) : null, tmaps: () => tmaps, badgeKeyOfFeature, badgeEntriesOfStation, badgeEntriesOf, showStationDetail, stationCoord: () => stationCoord, stationMap: () => stationMap, badgeNorm, badgeFamilyHit, map: () => map, ormState: () => ({ enabled: ormEnabled, loaded: ormLoaded, fetching: ormFetching }), detailState: () => ({ wanted: detailWanted, fetched: stationDetailFetched }), bufState: () => ({ bytes: bufArr.byteLength, trains: Math.min(MAXT, fadeList.length) }), boardCacheStats: () => ({ size: boardCache.size, items: boardCacheItems, cap: BOARD_CACHE_MAX_ITEMS }), platState: () => ({ loaded: !!PLATMAP, pending: !!(platmapP && !PLATMAP) }), detailRetry: () => Object.assign({}, detailRetry), sheetState: () => ({ partial: sheetIsPartial, rows: document.querySelectorAll('#shBody .lrow').length, open: document.querySelectorAll('#shBody .lrow.open').length, scroll: $('shBody').scrollTop }), ttState: () => (ttState ? { mode: ttState.mode, bucket: ttState.bucket, key: ttState.key } : null), ibTickMock: v => { ibTickMock = Array.isArray(v) ? v : null; try { renderStationBody(); } catch (e) {} }, ttCache: () => ({ station: stationTripsCache.size, miss: stationTripsMiss.size, partial: stationPartialCache.size, raw: !!ttRaw, sets: !!ttStopNames }) };
// E2E 钩子：列车叠加弹窗（确定性验证，不依赖实时列车密度）
window.__trPick = { n: () => visibleTrips.length, near: (x, y) => collectTrains(x, y, 14).length, open: (x, y) => showTrPick(collectTrains(x, y, 14), x, y) };
/* E2E 回归钩子(确定性验证):两条历史事故的防线
   - tripLegs(车名, 起点, 终点): 逐区间抽样, 返回列车位置到「本班次途经线路」几何的最大距离。
     沿本线行驶时 ≈0; 走上平行邻线(新幹線/私铁)时 ~1km 量级 —— 用来钉住「串线」类回归。
   - jumpScan(stride): 抽样班次逐 2 分钟解算, 返回相邻时刻位移 >40km 的异常点(乱飞类回归)。 */
window.__mjr3d.e2e = {
  tripLegs(name, from, to) {
    const res = [];
    for (const t of tripList) {
      if (!t || !t.N) continue;
      if (name && t.nm !== name) continue;
      if (from && t.jasN[0] !== from) continue;
      if (to && t.jasN[t.N - 1] !== to) continue;
      const ls = t.lineSet || (t.lineSet = new Set(t.lines));
      const legs = [];
      for (let i = 0; i < t.N - 1; i++) {
        let worst = 0, at = null;
        for (let k = 0; k <= 4; k++) {
          const M = t.dep[i] + (t.arr[i + 1] - t.dep[i]) * (k / 4);
          const p = trainPosition(t, M);
          if (!p) continue;
          const d = distToLineSet(p[0], p[1], ls);
          if (d > worst) { worst = d; at = [+p[0].toFixed(4), +p[1].toFixed(4)]; }
        }
        legs.push({ i, A: t.jasN[i], B: t.jasN[i + 1], km: worst > 900 ? null : +worst.toFixed(3), at });
      }
      res.push({ t: t.t, nm: t.nm, from: t.jasN[0], to: t.jasN[t.N - 1], legs });
    }
    return res;
  },
  jumpScan(stride) {
    const s = Math.max(1, (stride | 0) || 317);
    let trips = 0, moves = 0, jumps = 0;
    const worst = [];
    for (let k = 0; k < tripList.length; k += s) {
      const t = tripList[k];
      if (!t || !t.N) continue;
      trips++;
      let last = null;
      for (let M = t.dep[0]; M <= t.arr[t.N - 1]; M += 2) {
        const p = trainPosition(t, M);
        if (!p) { last = null; continue; }
        if (last) {
          const d = geoKm([last[0], last[1]], [p[0], p[1]]);
          moves++;
          if (d > 40) {
            jumps++;
            if (worst.length < 10) worst.push({ t: t.t, nm: t.nm, from: t.jasN[0], to: t.jasN[t.N - 1], M, km: +d.toFixed(1) });
          }
        }
        last = [p[0], p[1]];
      }
    }
    return { trips, moves, jumps, worst };
  },
  /* 全线扫描:站对选段(segIndex 快速路径)给出的新幹線/在来線极性与班次线路集合不符的腿。
     2026-10-30 串线事故(サンライズ瀬戸/出雲 姫路|岡山→山陽新幹線、NEX 品川|東京→東海道新幹線)
     即此类的旧实现产物,修复后应恒为 0 —— 不抽样,全量 95,030 班逐腿检查 */
  wrongPolarityScan() {
    let legs = 0, bad = 0;
    const samples = [];
    for (const t of tripList) {
      if (!t || !t.N || !t.lines || !t.lines.length) continue;
      const ls = t.lineSet || (t.lineSet = new Set(t.lines));
      let tripShink = false, tripZai = false;
      for (const ln of ls) { if (!ln) continue; if (ln.includes('新幹')) tripShink = true; else tripZai = true; }
      if (!tripShink && !tripZai) continue;
      for (let i = 0; i < t.N - 1; i++) {
        const arr = segIndex.get(t.jasN[i] + '|' + t.jasN[i + 1]);
        if (!arr || !arr.length) continue;
        legs++;
        const e = pickSeg(t, t.jasN[i], t.jasN[i + 1], t.stopC[i], i);
        if (!e || !e.line) continue;
        const shink = e.line.includes('新幹');
        if ((!tripShink && shink) || (tripShink && !tripZai && !shink)) {
          bad++;
          if (samples.length < 10) samples.push({ nm: t.nm, leg: t.jasN[i] + '→' + t.jasN[i + 1], seg: e.line, tripShink });
        }
      }
    }
    return { legs, bad, samples };
  },
  /* 全线扫描:选段几何与站对不符(残段/端点错位)的腿。
     2026-10-30 とき 新潟→東京 瞬移事故(高崎|熊谷 挑中 26m 残段, 列车在高崎停 13 分钟后
     瞬移 40.8km)即此类的旧实现产物;修复后应恒为 0 —— 不抽样,全量逐腿检查 */
  segSanityScan() {
    let legs = 0, bad = 0;
    const samples = [];
    for (const t of tripList) {
      if (!t || !t.N) continue;
      for (let i = 0; i < t.N - 1; i++) {
        const A = t.jasN[i], B = t.jasN[i + 1];
        if (!segIndex.get(A + '|' + B)) continue;
        legs++;
        const e = pickSeg(t, A, B, t.stopC[i], i);
        if (!e || !e.coords || e.coords.length < 2) continue;
        const ca = stationCoord.get(normName(A)), cb = stationCoord.get(normName(B));
        if (!ca || !cb) continue;
        const chord = geoKm(ca, cb);
        if (chord < 3) continue;
        const d0 = geoKm(e.coords[0], ca), d1 = geoKm(e.coords[e.coords.length - 1], cb);
        if (d0 + d1 > 2 + chord * 0.5 || e.len < chord * 0.3) {
          bad++;
          if (samples.length < 10) samples.push({ nm: t.nm, leg: A + '→' + B, seg: e.line,
            len: +e.len.toFixed(2), chord: +chord.toFixed(1) });
        }
      }
    }
    return { legs, bad, samples };
  },
  /* 运転日互斥断言：当前时刻真正在跑的「该车名」班次（含 r 日型与具体日期过滤）。
     2026-10-30 事故：サンライズ瀬戸 基本(→高松)/延伸(→琴平) 两条记录同刻并存，
     页面同时画出两趟。修复后任一时刻应恰好 1 条。 */
  runningNamed(name) {
    const M = curMin(), base = simNow(), out = [];
    for (const t of tripList) {
      if (!t || !t.N || t.nm !== name) continue;
      if (!(t.r & dayBit)) continue;
      const M2 = windowShift(t, M);
      if (M2 < t.w0 || M2 > t.w1) continue;
      if (!tripRunsAtM(t, M2, base)) continue;
      out.push({ t: t.t, tid: t.tid, nm: t.nm, from: t.jasN[0], to: t.jasN[t.N - 1],
                 w: t.w0 + ',' + t.w1, M2 });
    }
    return out;
  },
  /* 运転日互斥断言辅助：该车名在当前日型数据里的运行窗（不判日期），
     用于判断冻结时刻是否本应有车在跑（避免在停运时段误报「一条都没有」）。 */
  namedWindows(name) {
    const out = [];
    for (const t of tripList) {
      if (!t || !t.N || t.nm !== name) continue;
      if (!(t.r & dayBit)) continue;
      out.push({ from: t.jasN[0], to: t.jasN[t.N - 1], w0: t.w0, w1: t.w1,
                 d: t.rd ? t.rd.size : 0, x: t.rx ? t.rx.size : 0 });
    }
    return out;
  },
  /* 站牌断言辅助：某站该车名的出发行（含线路名，便于核对重复/终点）。 */
  boardNamed(station, name) {
    let coord = null;
    try { coord = (window.__mjr3d.stationCoord() || {})[station] || null; } catch (e) {}
    const b = buildBoard(station, coord), out = [];
    for (const op of b.ops) for (const L of op.lines) for (const r of (L.items || [])) {
      if (r.tr && r.tr.nm === name) out.push({ line: L.name, dep: r.dep, term: r.term });
    }
    return out;
  }
};

/* ============ 信息 tab（eki-wiki 百科，惰性加载，全路径防御） ============ */
let sheetTab = 'tabGrid';
let sheetDepArr = 'dep';  // 'dep' = 出发, 'arr' = 到达
let _keyIdx = null, _keyIdxP = null;        // station_key_index.json 会话缓存
let _wikiLineMap = null, _wikiLineMapP = null;  // wiki_line_map.json：station_key -> eki-wiki 线路文件名
const _ekiFiles = new Map();                // eki-wiki 线路文件会话缓存（按文件名）
let _infoKey = null;                        // 当前信息面板已渲染的抽屉站名（换站即失效）
const EKI_BASE = 'https://eki-wiki.suki.ing/data/';   // 车站百科已迁移至 eki-wiki.suki.ing（原 raw.githubusercontent.com/ooep/eki-wiki）

function _escTxt(s) { return String(s == null ? '' : s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }

/* 站名 -> station_key：查 station_key_index；多条取距 coord 最近；无表/无条目回退用 name */
async function resolveStationKey(name, coord) {
  try {
    if (_keyIdx === null && !_keyIdxP) {
      _keyIdxP = fetchJSONWithCache('https://jr-static.suki.ing/data/station_key_index.json')
        .then(j => { _keyIdx = j || {}; })
        .catch(() => { _keyIdx = {}; });
    }
    if (_keyIdxP) await _keyIdxP;
    const arr = _keyIdx && _keyIdx[normName(name)];
    if (arr && arr.length) {
      if (arr.length === 1) return arr[0].k;
      if (coord) {
        let best = arr[0], bd = Infinity;
        arr.forEach(e => { const c = e.c || [0,0]; const d = (c[0]-coord[0])*(c[0]-coord[0]) + (c[1]-coord[1])*(c[1]-coord[1]); if (d < bd) { bd = d; best = e; } });
        return best.k;
      }
      return arr[0].k;
    }
  } catch (e) {}
  return name;
}

/* ---------- tab 统一切换 ---------- */
function switchSheetTab(tab) {
  sheetTab = tab;
  $('tabList').classList.toggle('on', tab === 'tabList');
  $('tabGrid').classList.toggle('on', tab === 'tabGrid');
  $('tabInfo').classList.toggle('on', tab === 'tabInfo');
  $('tabGuide').classList.toggle('on', tab === 'tabGuide');
  if (tab === 'tabList') sheetFlat = true;
  else if (tab === 'tabGrid') sheetFlat = false;
  const ttime = (tab === 'tabList' || tab === 'tabGrid');
  $('shBody').hidden = !ttime;
  $('shSubTabs').classList.toggle('hidden', !ttime);
  $('panelInfo').hidden = (tab !== 'tabInfo');
  $('panelGuide').hidden = (tab !== 'tabGuide');
  if (ttime) renderStationBody();
  else if (tab === 'tabInfo') renderInfoTab();
  else if (tab === 'tabGuide') renderGuideTab();
}

/* ---------- 发车铃声试听（jr-music.suki.ing） ---------- */
const MU_BASES = ['https://jr-music.suki.ing', 'https://jr-music.2930024519.workers.dev'];
let muBase = MU_BASES[0];
let muData = null, muPromise = null, muOpen = false, muBadgeHidden = false;
let muAllMels = [], muLines = [], muOthers = [], muLineIdx = 0;
let muView = [], muPlayables = [], muRowMap = new Map();
let muAudio = null, muEl = null, muCur = null, muRaf = 0, muScrubDrag = false, muScrubWasPlaying = false, muScrubLastPct = 0;
let muAuto = true, muEndTimer = 0, muErr = false, muCountN = 0, muLoadSeq = 0;
let muLastCurTxt = '', muLastTotTxt = '', muPreconnected = false, muFadeSeq = 0;
try { muAuto = localStorage.getItem('mjr_mu_auto') !== '0'; } catch (e) {}

function muNorm(n) { return normName(n); }
function muHalf(s) { return String(s).replace(/[０-９]/g, c => '0123456789'['０１２３４５６７８９'.indexOf(c)]); }
function muHaptic(ms) { try { if (navigator.vibrate) navigator.vibrate(ms); } catch (e) {} }
function muFetchJSON(url, ms) {
  return new Promise((resolve, reject) => {
    let done = false;
    const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const tm = setTimeout(() => { if (done) return; done = true; if (ctl) ctl.abort(); reject(new Error('timeout')); }, ms || 12000);
    fetch(url, ctl ? { signal: ctl.signal } : undefined).then(r => {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).then(j => {
      if (done) return; done = true; clearTimeout(tm); resolve(j);
    }, e => {
      if (done) return; done = true; clearTimeout(tm); reject(e);
    });
  });
}
function loadMusicData() {
  if (muData) return Promise.resolve(muData);
  if (!muPromise) {
    const attempt = i => {
      if (i >= MU_BASES.length) throw new Error('music hosts unavailable');
      muBase = MU_BASES[i];
      return muFetchJSON(muBase + '/mapping.json', 12000).catch(() => attempt(i + 1));
    };
    muPromise = attempt(0).then(j => {
      const idx = new Map();
      for (const s of (j.stations || [])) { const k = muNorm(s.name); if (k && !idx.has(k)) idx.set(k, s); }
      muData = idx; return muData;
    }).catch(e => { muPromise = null; throw e; });
  }
  return muPromise;
}
function muPreconnect() {
  if (muPreconnected) return;
  muPreconnected = true;
  MU_BASES.forEach((b, i) => {
    if (document.getElementById('muPre' + i)) return;
    const l = document.createElement('link');
    l.id = 'muPre' + i; l.rel = 'preconnect'; l.href = b; l.crossOrigin = '';
    document.head.appendChild(l);
  });
}
/* 旋律 → 线路归属：优先 line 字段，否则从 platform "N番線 -线路方向" 解析 */
function muLineOf(m) {
  if (m.line && String(m.line).trim()) return String(m.line).trim();
  const p = m.platform || '';
  const mm = p.match(/^[0-9０-９]+(?:番線|号線)?\s*[-–—]\s*(.+)$/);
  if (mm) {
    let ln = mm[1].trim().replace(/(上り|下り|内回り|外回り|北行|南行|東行|西行|通過標準|通過|直通|回送)(・.*)?$/, '').replace(/[・\s]+$/, '');
    if (ln) return ln;
  }
  return '';
}
function muPlatOf(m) {
  const mm = (m.platform || '').match(/^[0-9０-９]+(?:番線|号線)?/);
  return mm ? mm[0] : '';
}
function muPlatNum(m) {
  const mm = muPlatOf(m).match(/^[0-9０-９]+/);
  return mm ? muHalf(mm[0]) : '';
}
function muPlatUnit(m) {
  const mm = (m.platform || '').match(/^[0-9０-９]+(番線|号線)/);
  return mm ? mm[1] : '';
}
/* 番线下的实际系统名优先于 line 字段：东海的「上野东京ライン」不会被吞掉 */
function muSubOf(m) {
  const line = muLineOf(m), p = String(m.platform || '');
  const i = p.indexOf('-');
  if (i < 0) return line || p;
  const route = p.slice(i + 1).trim();
  if (!route) return line;
  if (!line) return route;
  if (route.indexOf(line) === 0) return [line, route.slice(line.length).trim()].filter(Boolean).join(' · ');
  /* 「中央線快速」×「中央線下り」这类同一系统的不同写法：只补方向，避免重复 */
  const dm = route.match(/(上り|下り|内回り|外回り|北行|南行|東行|西行|上下)(?:・.*)?$/);
  const base = dm ? route.slice(0, dm.index).trim() : route;
  const squash = x => x.replace(/[・\s]/g, '');
  const bl = squash(base), ll = squash(line);
  if (bl && (ll.indexOf(bl) === 0 || bl.indexOf(ll) === 0)) return [line, dm ? dm[0] : ''].filter(Boolean).join(' · ');
  return line + ' · ' + route;
}
const MU_LC_MAP = {
  "いわて銀河鉄道線":"#000080",
  "おおさか東線":"#3B7293",
  "こどもの国線":"#0071BE",
  "しなの鉄道線":"#F39700",
  "つくばエクスプレス線":"#00A3D9",
  "りんかい線":"#38257D",
  "グリーンライン":"#28846E",
  "ニューシャトル":"#0068B7",
  "ブルーライン":"#2F56A5",
  "ブルーライン線":"#2F56A5",
  "三田線":"#006AB8",
  "上信電鉄線":"#E60012",
  "上田電鉄別所線":"#E60012",
  "上越・北陸新幹線":"#006600",
  "上越新幹線":"#006600",
  "上越線":"#00ACD1",
  "上越線臨時":"#00ACD1",
  "上高地線":"#2C3E8D",
  "両毛線":"#378640",
  "中央・総武線各駅停車":"#FFD900",
  "中央本線":"#DD6935",
  "中央本線上下":"#DD6935",
  "中央総武線":"#FFD900",
  "中央線":"#DD6935",
  "中央線上下":"#DD6935",
  "中央線快速":"#DD6935",
  "丸ノ内線":"#F62E36",
  "丸ノ内線A線":"#F62E36",
  "丸ノ内線B線":"#F62E36",
  "九州新幹線・博多南線":"#E60012",
  "九頭竜線":"#00A6E9",
  "五日市線":"#DD6935",
  "京急久里浜線":"#33C2E4",
  "京急本線":"#33C2E4",
  "京急空港線":"#33C2E4",
  "京急線":"#33C2E4",
  "京浜東北線":"#00B2E5",
  "京王井の頭線":"#103675",
  "京王新線":"#D5007F",
  "京王線":"#D5007F",
  "京葉線":"#D01827",
  "京都線":"#0071BE",
  "仙台空港アクセス線":"#006BAB",
  "仙山線":"#378640",
  "仙石東北ライン上り 休日":"#378640",
  "仙石東北ライン上り 平日":"#378640",
  "仙石線":"#378640",
  "仙石線上り 休日":"#378640",
  "仙石線上り 平日":"#378640",
  "伊東線":"#F0862B",
  "伊豆急行線":"#0068B6",
  "使用停止":"#9AA0A6",
  "信越本線":"#00A7E3",
  "八高線":"#B3AA96",
  "内房線":"#378640",
  "内房線上下":"#378640",
  "副都心線":"#9C5E31",
  "北上線・東北本線":"#378640",
  "北陸新幹線":"#006600",
  "北陸新幹線上下":"#006600",
  "千代田線":"#00BB85",
  "千代田線A線":"#00BB85",
  "千代田線B線":"#00BB85",
  "半蔵門線":"#8F76D6",
  "半蔵門線A線":"#8F76D6",
  "南北線":"#00AC9B",
  "南北線A線":"#00AC9B",
  "南北線B線":"#00AC9B",
  "南武支線":"#F2D01F",
  "南武線":"#F2D01F",
  "南武線上下":"#F2D01F",
  "南海空港線":"#3B73C2",
  "吾妻線":"#378640",
  "城端線":"#0065B1",
  "埼京線":"#00AC9A",
  "外房線":"#378640",
  "外房線上下":"#378640",
  "大和路線":"#33A94A",
  "大糸線":"#773C97",
  "大船渡線":"#378640",
  "大阪モノレール線":"#000080",
  "大阪環状線":"#E73042",
  "宇都宮線":"#F18E41",
  "宇都宮線上下":"#F18E41",
  "宝塚線":"#007AC2",
  "富士急行線":"#0068B6",
  "小田急小田原線":"#0D82C7",
  "小田急江ノ島線":"#0D82C7",
  "小田急江ノ島線上下":"#0D82C7",
  "小田急線":"#0D82C7",
  "山形新幹線":"#F18E41",
  "山形新幹線上下":"#F18E41",
  "山形線":"#F18E41",
  "山手線":"#B1CB39",
  "山手貨物線":"#B1CB39",
  "山田線":"#378640",
  "山陽新幹線":"#1E2877",
  "山陽本線":"#E8373D",
  "山陽本線・赤穂線":"#E8373D",
  "川越線":"#00AC9A",
  "川越線上下":"#00AC9A",
  "左沢線":"#378640",
  "常磐線":"#1DAF7E",
  "常磐線上下":"#1DAF7E",
  "常磐線快速":"#1DAF7E",
  "常磐緩行線":"#B5B5AC",
  "常磐緩行線上下":"#B5B5AC",
  "御堂筋線":"#E5171F",
  "御殿場線":"#477543",
  "成田線":"#1069B4",
  "成田線上下":"#1069B4",
  "我孫子支線":"#1DAF7E",
  "我孫子支線上下":"#1DAF7E",
  "日光線":"#A65449",
  "日比谷線":"#B5B5AC",
  "日比谷線A線":"#B5B5AC",
  "日比谷線B線":"#B5B5AC",
  "有楽町線":"#C1A470",
  "有楽町線・副都心線A線":"#C1A470",
  "有楽町線降車専用":"#C1A470",
  "東京モノレール":"#26326A",
  "東北・上越新幹線":"#006600",
  "東北・秋田新幹線":"#006600",
  "東北新幹線":"#006600",
  "東北新幹線上下":"#006600",
  "東北本線":"#378640",
  "東北本線上下":"#378640",
  "東北本線上下・北上線":"#378640",
  "東急大井町線":"#F18C43",
  "東急新横浜線":"#890D84",
  "東急東横線":"#DA0042",
  "東急東横線・東急新横浜線":"#DA0042",
  "東急田園とし線":"#00AA8D",
  "東急田園都市線":"#00AA8D",
  "東急目黒線":"#009CD3",
  "東武アーバンパークライン":"#00A28A",
  "東武スカイツリーライン":"#006CBA",
  "東武伊勢崎線":"#006CBA",
  "東武伊勢崎線上下":"#006CBA",
  "東武佐野線":"#006CBA",
  "東武小泉線":"#006CBA",
  "東武小泉線上下":"#006CBA",
  "東武日光線":"#F5A200",
  "東武東上線":"#006CBA",
  "東武桐生線":"#006CBA",
  "東武線":"#006CBA",
  "東武野田線":"#00A28A",
  "東武鬼怒川線":"#F5A200",
  "東武鬼怒川線上下":"#F5A200",
  "東海道新幹線":"#1D5BA9",
  "東海道本線":"#F0862B",
  "東海道線":"#F0862B",
  "東海道貨物線":"#F0862B",
  "東西線":"#009BBF",
  "東西線A線":"#009BBF",
  "東西線A線･B線":"#009BBF",
  "東金線":"#378640",
  "東金線上下":"#378640",
  "根岸線":"#1DAED1",
  "桃太郎線":"#FF8E1F",
  "横浜線":"#B1CB39",
  "横浜線上下":"#B1CB39",
  "横須賀線":"#1069B4",
  "武蔵野線":"#EB5A28",
  "水戸線":"#378640",
  "水郡線":"#378640",
  "津山線":"#FCC800",
  "湘南新宿ライン":"#E60012",
  "瀬戸大橋線":"#0071BE",
  "烏山線":"#378640",
  "特急はるか号":"#9AA0A6",
  "田沢湖線":"#378640",
  "相模線":"#1DAED1",
  "相鉄いずみ野線":"#0071C1",
  "相鉄新横浜線":"#0068B7",
  "相鉄新横浜線上下":"#0068B7",
  "相鉄･JR直通線":"#0068B7",
  "石巻線上下":"#378640",
  "磐越東線":"#378640",
  "磐越西線":"#378640",
  "神戸線":"#0071BE",
  "福北ゆたか線":"#F8B500",
  "秩父鉄道線":"#E60012",
  "篠ノ井線":"#D56A29",
  "総武快速線":"#1069B4",
  "総武本線":"#1069B4",
  "総武本線・成田線上下":"#1069B4",
  "総武本線上下":"#1069B4",
  "能勢電鉄妙見線":"#277C35",
  "臨時ホーム":"#9AA0A6",
  "舞鶴線":"#FF8E1F",
  "西武国分寺線":"#20A288",
  "西武国分寺線・西武西武園線上下":"#20A288",
  "西武多摩川線":"#F17C24",
  "西武多摩湖線":"#F7AA2C",
  "西武山口線":"#EC4840",
  "西武拝島線":"#00A6BF",
  "西武拝島線・西武多摩湖線":"#00A6BF",
  "西武新宿線":"#20A288",
  "西武有楽町線":"#EF7A00",
  "西武池袋線":"#EF7A00",
  "西武池袋線・西武豊島線":"#EF7A00",
  "西武池袋線降車専用":"#EF7A00",
  "西武狭山線":"#EF7A00",
  "西武狭山線上下":"#EF7A00",
  "西武秩父線":"#EF7A00",
  "西武西武園線":"#20A288",
  "谷町線":"#660066",
  "身延線":"#773C97",
  "都営大江戸線":"#CE045B",
  "都営大江戸線A線":"#CE045B",
  "都営大江戸線B線":"#CE045B",
  "都営新宿線":"#B0BF1E",
  "都営新宿線 本八幡方面":"#B0BF1E",
  "都営浅草線 押上方面":"#EC6E65",
  "都営浅草線 西馬込方面":"#EC6E65",
  "銀座線":"#FF9500",
  "銀座線A線":"#FF9500",
  "銀座線B線":"#FF9500",
  "関西空港線":"#0071BE",
  "阪和線":"#FF8E1F",
  "阪和線・大和路線":"#FF8E1F",
  "阪急京都線":"#871F41",
  "阪急今津線":"#007AC2",
  "阪急伊丹線":"#007AC2",
  "阪急千里線":"#34B580",
  "阪急宝塚線":"#007AC2",
  "阪急嵐山線":"#871F41",
  "阪急甲陽線":"#007AC2",
  "阪急神戸線":"#007AC2",
  "阪急箕面線":"#007AC2",
  "阪神本線":"#1F64B1",
  "降車専用":"#9AA0A6",
  "青梅線":"#DD6935",
  "青梅線・五日市線":"#DD6935",
  "青梅線・五日市線上下":"#DD6935",
  "青梅線上下":"#DD6935",
  "飯山線":"#378640",
  "高崎線":"#F18E41",
  "高崎線上下":"#F18E41",
  "鶴見線":"#F2D01F",
  "鹿児島本線":"#E8373D",
  "鹿島線":"#8B5A2B",
  "鹿島臨海鉄道線":"#00A0DE"
};

/* 线路代表色：优先内置的官方/图标取色表，其次线路几何数据，最后按名称散列。
   音乐面板的每个平台、线路 chip、播放甲板都从这里取色。 */
const MU_LC_BRAND = '#2F6DE8', MU_LC_NEUTRAL = '#8A94A6';
const muLcCache = new Map();
function muLcHex(c) {
  c = String(c || '').trim();
  if (/^#[0-9a-f]{6}$/i.test(c)) return c.toUpperCase();
  if (/^#[0-9a-f]{3}$/i.test(c)) return ('#' + c[1] + c[1] + c[2] + c[2] + c[3] + c[3]).toUpperCase();
  return '';
}
function muLcRgb(hex) {
  const c = muLcHex(hex) || MU_LC_BRAND;
  return [parseInt(c.slice(1, 3), 16), parseInt(c.slice(3, 5), 16), parseInt(c.slice(5, 7), 16)];
}
function muLcInk(hex) {
  const [r, g, b] = muLcRgb(hex);
  const f = v => { v /= 255; return v <= .03928 ? v / 12.92 : Math.pow((v + .055) / 1.055, 2.4); };
  const L = .2126 * f(r) + .7152 * f(g) + .0722 * f(b);
  const cw = 1.05 / (L + .05), cb = (L + .05) / .05;
  return cb >= cw ? '#07130b' : '#FFFFFF';
}
function muLcVars(hex) {
  const c = muLcHex(hex) || MU_LC_BRAND;
  return '--lc:' + c + ';--lc-ink:' + muLcInk(c);
}
function muLcApply(el, hex) {
  if (!el) return;
  muLcVars(hex).split(';').forEach(s => {
    const i = s.indexOf(':');
    if (i > 0) el.style.setProperty(s.slice(0, i), s.slice(i + 1));
  });
}
function muLcNorm(ln) {
  return String(ln || '').trim()
    .replace(/(?:A線･B線|A線|B線|上下|降車専用|臨時| 西馬込方面| 押上方面| 本八幡方面|上り 平日|上り 休日)$/, '')
    .trim();
}
function muLcHash(ln) {
  let h = 2166136261;
  for (const ch of String(ln || '')) { h ^= ch.codePointAt(0); h = Math.imul(h, 16777619) >>> 0; }
  const hue = h % 360, sat = 60 + ((h >>> 9) % 10), light = 60 + ((h >>> 17) % 6);
  const s = sat / 100, l = light / 100, a = s * Math.min(l, 1 - l);
  const f = n => {
    const k = (n + hue / 30) % 12;
    const v = l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return Math.round(255 * v).toString(16).padStart(2, '0');
  };
  return ('#' + f(0) + f(8) + f(4)).toUpperCase();
}
function muLineColorFor(ln) {
  const key = String(ln || '').trim();
  if (!key) return MU_LC_NEUTRAL;
  if (muLcCache.has(key)) return muLcCache.get(key);
  let c = muLcHex(MU_LC_MAP[key]);
  if (!c) c = muLcHex(MU_LC_MAP[muLcNorm(key)]);
  if (!c) {
    for (const part of key.split(/[・･]/)) {
      c = muLcHex(MU_LC_MAP[part]) || muLcHex(MU_LC_MAP[muLcNorm(part)]);
      if (c) break;
    }
  }
  if (!c) c = muLcHex(MU_LC_MAP[key.replace(/(快速|各駅停車|緩行)$/, '')]);
  if (!c && typeof lineColor !== 'undefined' && lineColor) {
    c = muLcHex(lineColor.get(key)) || muLcHex(lineColor.get(muLcNorm(key)));
  }
  if (!c) c = muLcHash(key);
  muLcCache.set(key, c);
  return c;
}
function muLineColor(m) {
  const ln = muLineOf(m);
  return ln ? muLineColorFor(ln) : MU_LC_NEUTRAL;
}
/* JR 东日本曲库编号不适合直接当曲名：JRE-…(首都圏11番) → 首都圏11番 */
function muLabel(m) {
  const s = String(m.melody || '').trim();
  if (!s) return '♪';
  /* 复合片段里〈発車〉之后才是发车铃本体（大阪环状线等） */
  const dep = s.indexOf('〈発車〉');
  if (dep >= 0) {
    const tail = s.slice(dep + 4).trim();
    if (tail) return tail;
  }
  if (/^[A-Z]{2,6}-/.test(s)) {
    const pm = s.match(/\(([^()]*)\)/);
    if (pm && pm[1].trim()) return pm[1].trim();
  }
  return s;
}
function muAudioUrl(m) {
  if (!m || !m.audio) return null;
  return muBase + '/' + String(m.audio).split('/').map(encodeURIComponent).join('/');
}
function muSetCount(n) {
  muCountN = n;
  const el = $('muCount');
  if (!el) return;
  if (n > 0) { el.hidden = false; el.textContent = (n === 1 ? T().muCountOne : T().muCount).replace('{0}', String(n)); }
  else { el.hidden = true; el.textContent = ''; }
}
function muSetBell(on) {
  const b = $('shBell'); if (!b) return;
  b.classList.toggle('on', !!on);
  b.setAttribute('aria-pressed', on ? 'true' : 'false');
  const label = on ? T().muBack : T().muT;
  b.setAttribute('aria-label', label);
  b.title = label;
}
function muEmptyHTML(kind, txt, retry) {
  const ico = kind === 'err'
    ? '<svg viewBox="0 0 24 24" width="38" height="38" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/><path d="M4 4l16 16" stroke-width="1.8"/></svg>'
    : '<svg viewBox="0 0 24 24" width="42" height="42" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>';
  return '<div class="mu-empty">' + ico + '<div class="mu-empty-txt">' + _escTxt(txt) + '</div>' +
    (retry ? '<button class="mu-retry" id="muRetryBtn" type="button">' + _escTxt(T().muRetry) + '</button>' : '') + '</div>';
}

/* 立即复位面板：关闭抽屉 / 换站时使用，避免标签栏与徽章停留在试听态 */
function muResetPanel() {
  muOpen = false;
  muLoadSeq++;
  clearTimeout(muEndTimer);
  stopMusic();
  const p = $('panelMusic');
  if (p) { p.hidden = true; p.classList.remove('mu-enter', 'mu-leave', 'mu-deck-in'); }
  muSetBell(false);
  $('sheet').classList.remove('mu-open');
  if ($('shBadges')) $('shBadges').hidden = muBadgeHidden;
  const tabsEl = document.querySelector('#sheet .sh-tabs');
  if (tabsEl) tabsEl.style.display = '';
  const sub = $('shSubTabs');
  if (sub) sub.classList.toggle('hidden', !(sheetTab === 'tabList' || sheetTab === 'tabGrid'));
}
function openMusic() {
  if (muOpen) return;
  muOpen = true;
  muBadgeHidden = $('shBadges') ? $('shBadges').hidden : false;
  $('shBody').hidden = true;
  $('shSubTabs').classList.add('hidden');
  if ($('shBadges')) $('shBadges').hidden = true;
  const tabsEl = document.querySelector('#sheet .sh-tabs');
  if (tabsEl) tabsEl.style.display = 'none';
  ['tabList', 'tabGrid', 'tabInfo', 'tabGuide'].forEach(id => { const b = $(id); if (b) b.classList.remove('on'); });
  $('panelInfo').hidden = true; $('panelGuide').hidden = true;
  const p = $('panelMusic');
  p.classList.remove('mu-leave', 'mu-enter');
  p.hidden = false;
  void p.offsetWidth; /* reflow 触发进场动画 */
  p.classList.add('mu-enter');
  muSetBell(true);
  $('sheet').classList.add('mu-open');
  muPreconnect();
  renderMusic();
  requestAnimationFrame(() => { const el = $('panelMusic'); if (el) { try { el.focus({ preventScroll: true }); } catch (e) {} } });
}
function closeMusic() {
  if (!muOpen) return;
  muOpen = false;
  muLoadSeq++;
  clearTimeout(muEndTimer);
  stopMusic();
  muSetBell(false);
  const p = $('panelMusic');
  const done = () => {
    if (!p.classList.contains('mu-leave')) return; /* 关闭动画期间被重新打开则不再收尾 */
    muResetPanel();
    switchSheetTab(sheetTab);
    const b = $('shBell');
    if (b) { try { b.focus({ preventScroll: true }); } catch (e) {} }
  };
  p.classList.add('mu-leave');
  const dur = parseFloat(getComputedStyle(p).animationDuration || '0') * 1000;
  if (!(dur > 0)) done(); else setTimeout(done, dur + 30);
}
function renderMusic() {
  const t = T(), name = sheetStation;
  const seq = ++muLoadSeq;
  stopMusic();
  muAllMels = []; muLines = []; muOthers = []; muLineIdx = 0;
  muView = []; muPlayables = []; muRowMap = new Map();
  muSetCount(0);
  const linesEl = $('muLines');
  linesEl.hidden = true; linesEl.innerHTML = '';
  const skel = '<div class="mu-skel-row"><span class="mu-skel-plat"></span><span class="mu-skel-lines"><i class="mu-skel-l1"></i><i class="mu-skel-l2"></i></span><span class="mu-skel-act"></span></div>';
  $('muList').innerHTML = '<div class="mu-loading" aria-busy="true">' + skel.repeat(3) +
    '<div class="mu-loading-txt">' + _escTxt(t.muLoad) + '</div></div>';
  $('muList').scrollTop = 0;
  loadMusicData().then(idx => {
    if (!muOpen || seq !== muLoadSeq || sheetStation !== name) return;
    const st = idx.get(muNorm(name));
    const mels = (st && st.melodies) || [];
    if (!st || !mels.length) {
      $('muList').innerHTML = muEmptyHTML('none', t.muNone);
      return;
    }
    /* 线路分组 */
    muAllMels = mels; muLines = []; muOthers = [];
    const seen = new Set();
    for (const m of mels) {
      const ln = muLineOf(m);
      if (ln) { if (!seen.has(ln)) { seen.add(ln); muLines.push(ln); } }
      else muOthers.push(m);
    }
    const grouped = muLines.length + (muOthers.length ? 1 : 0) > 1;
    muLineIdx = grouped ? -2 : 0; /* 多线路时默认「全部」，先给完整视野，再按线路筛选 */
    if (!muLines.length) {
      renderMuList(muOthers);
    } else if (muLines.length === 1 && !muOthers.length) {
      renderMuList(mels);
    } else {
      renderMuChips(muOthers.length > 0);
      renderMuList(mels);
    }
  }).catch(() => {
    if (!muOpen || seq !== muLoadSeq || sheetStation !== name) return;
    $('muList').innerHTML = muEmptyHTML('err', t.muFail, true);
    const rb = $('muRetryBtn');
    if (rb) rb.addEventListener('click', renderMusic);
  });
}
function muChipHTML(label, i, lineName) {
  const c = i === -2 ? MU_LC_BRAND : (i === -1 ? MU_LC_NEUTRAL : muLineColorFor(lineName));
  return '<button class="mu-chip' + (i === -2 ? ' mu-all' : '') + (i === -1 ? ' mu-other' : '') +
    (i === muLineIdx ? ' on' : '') + '" type="button" data-i="' + i + '" aria-pressed="' +
    (i === muLineIdx ? 'true' : 'false') + '" style="' + muLcVars(c) + '">' +
    _escTxt(label) + '</button>';
}
function renderMuChips(withOther) {
  const t = T(), el = $('muLines');
  el.hidden = false;
  const allChip = muChipHTML(t.muAll, -2);
  el.innerHTML = allChip + muLines.map((ln, i) => muChipHTML(ln, i, ln)).join('') +
    (withOther ? muChipHTML(t.muOther, -1) : '');
  el.scrollLeft = 0;
  el.querySelectorAll('.mu-chip').forEach(b => b.addEventListener('click', () => {
    const i = parseInt(b.dataset.i, 10);
    if (i === muLineIdx && b.classList.contains('on')) return;
    muLineIdx = i;
    stopMusic();
    el.querySelectorAll('.mu-chip').forEach(x => {
      const on = x === b;
      x.classList.toggle('on', on);
      x.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    const list = i === -2 ? muAllMels : (i === -1 ? muOthers : muAllMels.filter(m => muLineOf(m) === muLines[i]));
    renderMuList(list);
    try { b.scrollIntoView({ inline: 'center', block: 'nearest' }); } catch (e) {}
    muHaptic(4);
  }));
  /* 两端渐隐，提示这一行可以横滑 */
  const sync = () => {
    const max = el.scrollWidth - el.clientWidth;
    el.classList.toggle('scroll-l', el.scrollLeft > 4);
    el.classList.toggle('scroll-r', el.scrollLeft < max - 4);
  };
  el.onscroll = sync;
  sync();
  requestAnimationFrame(sync);
}
function renderMuList(list) {
  const el = $('muList');
  muSetCount(list.length);
  /* 番线号升序（全角/半角数字归一），无番线排后保持原序；
     「全部」里不同公司的同号站台相邻，靠副标题区分线路。 */
  const numOf = m => {
    const mm = (m.platform || '').match(/^[0-9０-９]+/);
    if (!mm) return NaN;
    return parseInt(muHalf(mm[0]), 10);
  };
  const sorted = list.slice().sort((a, b) => {
    const na = numOf(a), nb = numOf(b);
    if (Number.isNaN(na) && Number.isNaN(nb)) return 0;
    if (Number.isNaN(na)) return 1;
    if (Number.isNaN(nb)) return -1;
    return na - nb;
  });
  muView = sorted;
  muPlayables = sorted.filter(m => muAudioUrl(m));
  muRowMap = new Map();
  muSkipSet();
  if (!sorted.length) {
    el.innerHTML = muEmptyHTML('none', T().muNone);
    return;
  }
  el.innerHTML = sorted.map((m, i) => {
    const url = muAudioUrl(m), plat = muPlatNum(m), sub = muSubOf(m) || muPlatOf(m) || T().muT;
    const label = muLabel(m), raw = String(m.melody || '');
    const unit = muPlatUnit(m) || '番線';
    const lc = muLineColor(m);
    const plate = '<span class="mu-plat" aria-hidden="true"><span class="mu-plat-in"><b>' + (plat || '♪') + '</b>' + (plat ? '<i>' + unit + '</i>' : '') + '</span></span>';
    const meta = '<span class="mu-meta"><span class="mu-melody"' + (raw && raw !== label ? ' title="' + _escTxt(raw) + '"' : '') + '>' + _escTxt(label) + '</span>' +
      '<span class="mu-msub"><span class="mu-eq" aria-hidden="true"><i></i><i></i><i></i></span>' +
      '<span class="mu-line-txt" title="' + _escTxt(sub) + '">' + _escTxt(sub) + '</span></span></span>';
    const act = url
      ? '<span class="mu-act" aria-hidden="true"><svg class="a-play" viewBox="0 0 24 24" width="12" height="12" fill="currentColor"><path d="M8 5v14l11-7z"/></svg><svg class="a-pause" viewBox="0 0 24 24" width="11" height="11" fill="currentColor"><path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z"/></svg></span>'
      : '<span class="mu-void">' + _escTxt(T().muNoAudio) + '</span>';
    const style = ' style="' + muLcVars(lc) + '"';
    if (!url) return '<div class="mu-row off" aria-disabled="true"' + style + '>' + plate + meta + act + '</div>';
    return '<button class="mu-row" type="button" data-i="' + i + '" aria-pressed="false"' + style + '>' + plate + meta + act + '</button>';
  }).join('');
  el.querySelectorAll('button.mu-row').forEach(rowEl => {
    const m = sorted[parseInt(rowEl.dataset.i, 10)];
    if (!m) return;
    muRowMap.set(m, rowEl);
    rowEl.addEventListener('click', () => {
      if (muCur && muCur.m === m) togglePause();
      else playMusic(m, rowEl, muAudioUrl(m));
    });
  });
  el.scrollTop = 0;
}
function muSkipSet() {
  const off = muPlayables.length < 2;
  ['muPrev', 'muNext'].forEach(id => { const b = $(id); if (b) b.disabled = off; });
}
function muSetDeck(m) {
  const lc = muLineColor(m);
  const label = muLabel(m);
  $('muPName').textContent = label;
  $('muPName').title = String(m.melody || '');
  const sub = muSubOf(m) || muPlatOf(m) || '';
  $('muPPlat').textContent = sub;
  $('muPPlat').title = sub;
  $('muPPlat').hidden = !sub;
  const p = $('muPlayer');
  muLcApply(p, lc);
  p.hidden = false;
  p.classList.remove('mu-deck-in');
  void p.offsetWidth;
  p.classList.add('mu-deck-in');
  muLastCurTxt = muLastTotTxt = '';
  muPaint(0);
}
function muPlayIcoSet(paused) {
  const b = $('muPlay');
  if (!b) return;
  b.classList.toggle('playing', !paused);
  b.setAttribute('aria-label', muErr ? T().muRetry : (paused ? T().muResume : T().muPause));
  b.setAttribute('aria-pressed', paused ? 'false' : 'true');
}
function muSetRowPaused(paused) {
  if (muCur && muCur.rowEl) muCur.rowEl.classList.toggle('paused', !!paused);
}
function muFadeIn(a) {
  const t0 = performance.now(), seq = ++muFadeSeq;
  const step = now => {
    if (muAudio !== a || seq !== muFadeSeq) return;
    const k = Math.min(1, (now - t0) / 160);
    try { a.volume = k; } catch (e) {}
    if (k < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}
function muHalt() {
  muFadeSeq++;
  cancelAnimationFrame(muRaf);
  clearTimeout(muEndTimer);
  const old = muCur;
  if (old && old.rowEl) {
    old.rowEl.classList.remove('playing', 'paused', 'err', 'scrubbing');
    old.rowEl.setAttribute('aria-pressed', 'false');
  }
  const a = muAudio;
  muAudio = null;
  if (a) { try { a.pause(); } catch (e) {} }
  muCur = null;
  const p = $('muPlay');
  if (p) p.classList.remove('playing', 'buffering');
  muMediaSet(false);
}
/* 复用同一个 Audio：iOS 只在用户手势里解锁一次，换曲时新建元素会导致连播被拦截 */
function muIsCur(a) {
  return muAudio === a && muCur && a.getAttribute('src') === muCur.url;
}
function muEnsureAudio() {
  if (muEl) return muEl;
  const a = new Audio();
  a.preload = 'auto';
  a.addEventListener('ended', () => { if (muIsCur(a)) muEnded(); });
  a.addEventListener('error', () => { if (muIsCur(a)) muAudioFail(); });
  a.addEventListener('loadedmetadata', () => { if (muIsCur(a)) muPaint(0); });
  a.addEventListener('waiting', () => { if (muIsCur(a)) { const b = $('muPlay'); if (b) b.classList.add('buffering'); } });
  const ready = () => { if (muIsCur(a)) { const b = $('muPlay'); if (b) b.classList.remove('buffering'); } };
  a.addEventListener('playing', ready);
  a.addEventListener('canplay', ready);
  muEl = a;
  return a;
}
function stopMusic() {
  muHalt();
  muScrubDrag = false; muScrubWasPlaying = false;
  const sc = $('muScrub'); if (sc) sc.classList.remove('drag');
  muErr = false;
  const p = $('muPlayer');
  if (p) { p.hidden = true; p.classList.remove('mu-deck-in'); }
  muPlayIcoSet(true);
  muLastCurTxt = muLastTotTxt = '';
  muPaint(0);
  const pp = $('muPPlat');
  if (pp) pp.hidden = true;
  try { if ('mediaSession' in navigator) navigator.mediaSession.metadata = null; } catch (e) {}
}
function playMusic(m, rowEl, url) {
  if (!url) return;
  clearTimeout(muEndTimer);
  muHalt();
  muErr = false;
  muCur = { m, rowEl, url };
  const a = muEnsureAudio();
  muAudio = a;
  try { a.pause(); } catch (e) {}
  a.src = url;
  a.volume = 0;
  if (rowEl) {
    rowEl.classList.remove('err');
    rowEl.classList.add('playing', 'paused');
    rowEl.setAttribute('aria-pressed', 'true');
  }
  muSetDeck(m);
  muPlayIcoSet(false);
  const pb = $('muPlay');
  if (pb) pb.classList.add('buffering');
  a.play().then(() => {
    if (!muIsCur(a)) return;
    if (pb) pb.classList.remove('buffering');
    muFadeIn(a);
    muSetRowPaused(false);
    cancelAnimationFrame(muRaf);
    muRafTick();
    muMediaMeta(m);
    muMediaSet(true);
  }).catch(() => { if (muIsCur(a)) muAudioFail(); });
  try { if (rowEl) rowEl.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } catch (e) {}
  muHaptic(6);
}
function muAudioFail() {
  cancelAnimationFrame(muRaf);
  const a = muAudio;
  muAudio = null;
  if (a) { try { a.pause(); } catch (e) {} }
  muErr = true;
  if (muCur && muCur.rowEl) {
    muCur.rowEl.classList.add('err', 'paused');
    muCur.rowEl.setAttribute('aria-pressed', 'true');
  }
  const pb = $('muPlay');
  if (pb) pb.classList.remove('buffering');
  muPlayIcoSet(true);
  const pp = $('muPPlat');
  if (pp) { pp.hidden = false; pp.textContent = T().muPlayFail; }
  muPaint(0);
  muLastTotTxt = '--:--';
  const tt = $('muTimeTot');
  if (tt) tt.textContent = '--:--';
  muMediaSet(false);
}
function togglePause() {
  clearTimeout(muEndTimer);
  if (!muAudio) {
    if (muCur) playMusic(muCur.m, muCur.rowEl, muCur.url);
    return;
  }
  if (muAudio.paused) {
    const a = muAudio;
    if (a.ended) { try { a.currentTime = 0; } catch (e) {} }
    a.volume = 1;
    const pb = $('muPlay');
    if (pb) pb.classList.add('buffering');
    muPlayIcoSet(false);
    a.play().then(() => {
      if (!muIsCur(a)) return;
      if (pb) pb.classList.remove('buffering');
      muSetRowPaused(false);
      muMediaSet(true);
      cancelAnimationFrame(muRaf);
      muRafTick();
    }).catch(() => { if (muIsCur(a)) muAudioFail(); });
    muHaptic(5);
  } else {
    muAudio.pause();
    cancelAnimationFrame(muRaf);
    muPlayIcoSet(true);
    muSetRowPaused(true);
    muMediaSet(false);
    muHaptic(3);
  }
}
function muEnded() {
  cancelAnimationFrame(muRaf);
  muPaint(1);
  muSetRowPaused(true);
  muPlayIcoSet(true);
  muMediaSet(false);
  if (muAuto && muPlayables.length > 1) {
    muEndTimer = setTimeout(() => { if (muOpen) muNext(1); }, 420);
  }
}
function muNext(delta) {
  if (!muPlayables.length) return;
  clearTimeout(muEndTimer);
  let i = muCur ? muPlayables.indexOf(muCur.m) : -1;
  if (i < 0) i = delta > 0 ? -1 : 0;
  const n = (i + delta + muPlayables.length) % muPlayables.length;
  const m = muPlayables[n];
  if (!m) return;
  playMusic(m, muRowMap.get(m) || null, muAudioUrl(m));
}
function muSetAuto(on) {
  muAuto = !!on;
  try { localStorage.setItem('mjr_mu_auto', muAuto ? '1' : '0'); } catch (e) {}
  const b = $('muAuto');
  if (b) {
    b.setAttribute('aria-pressed', muAuto ? 'true' : 'false');
    b.title = T().muAuto;
    b.setAttribute('aria-label', T().muAuto);
  }
  const tx = $('muAutoTxt');
  if (tx) tx.textContent = T().muAuto;
  muHaptic(4);
}
function muRafTick() {
  if (!muAudio || !muCur) return;
  const d = muAudio.duration;
  muPaint(d ? muAudio.currentTime / d : 0);
  if (!muAudio.paused && !muAudio.ended) muRaf = requestAnimationFrame(muRafTick);
}
function muFmt(s) {
  if (!isFinite(s) || s < 0) return '0:00';
  const m = Math.floor(s / 60), ss = Math.floor(s % 60);
  return m + ':' + (ss < 10 ? '0' : '') + ss;
}
function muPaint(frac) {
  frac = Math.max(0, Math.min(1, frac || 0));
  const f = $('muFill'), k = $('muKnob');
  if (f) f.style.width = (frac * 100) + '%';
  if (k) k.style.left = (frac * 100) + '%';
  const d = muAudio && isFinite(muAudio.duration) ? muAudio.duration : 0;
  const cur = muScrubDrag ? frac * d : (muAudio && isFinite(muAudio.currentTime) ? muAudio.currentTime : 0);
  const curTxt = muFmt(cur), totTxt = d ? muFmt(d) : '0:00';
  if (curTxt !== muLastCurTxt) { const el = $('muTimeCur'); if (el) el.textContent = curTxt; muLastCurTxt = curTxt; }
  if (totTxt !== muLastTotTxt) { const el = $('muTimeTot'); if (el) el.textContent = totTxt; muLastTotTxt = totTxt; }
  const s = $('muScrub');
  if (s) {
    s.setAttribute('aria-valuemax', String(Math.round(d)));
    s.setAttribute('aria-valuenow', String(Math.round(cur)));
    s.setAttribute('aria-valuetext', curTxt + ' / ' + (d ? totTxt : '--:--'));
  }
}
function muMediaMeta(m) {
  if (!('mediaSession' in navigator) || !window.MediaMetadata) return;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: muLabel(m),
      artist: sheetStation || '',
      album: muLineOf(m) || T().muT,
      artwork: [{ src: 'https://jr-static.suki.ing/icon-192.png', sizes: '192x192', type: 'image/png' }]
    });
  } catch (e) {}
}
function muMediaSet(playing) {
  if (!('mediaSession' in navigator)) return;
  try { navigator.mediaSession.playbackState = playing ? 'playing' : 'paused'; } catch (e) {}
}
function muScrubPctAt(e) {
  const s = $('muScrub');
  if (!s) return 0;
  const r = s.getBoundingClientRect();
  return Math.max(0, Math.min(1, (e.clientX - r.left) / Math.max(1, r.width)));
}
function muScrubPreview(pct) {
  muScrubLastPct = pct;
  muPaint(pct);
}
/* 事件绑定 */
(function () {
  const bell = $('shBell'); if (bell) bell.addEventListener('click', () => { if (muOpen) closeMusic(); else openMusic(); });
  const play = $('muPlay'); if (play) play.addEventListener('click', togglePause);
  const prev = $('muPrev'); if (prev) prev.addEventListener('click', () => { muNext(-1); });
  const next = $('muNext'); if (next) next.addEventListener('click', () => { muNext(1); });
  const auto = $('muAuto');
  if (auto) {
    auto.setAttribute('aria-pressed', muAuto ? 'true' : 'false');
    auto.title = T().muAuto;
    auto.setAttribute('aria-label', T().muAuto);
    auto.addEventListener('click', () => muSetAuto(!muAuto));
  }
  const autoTx = $('muAutoTxt'); if (autoTx) autoTx.textContent = T().muAuto;
  const scrub = $('muScrub');
  if (scrub) {
    scrub.addEventListener('pointerdown', e => {
      if (!muAudio || !isFinite(muAudio.duration)) return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      muScrubDrag = true;
      muScrubWasPlaying = !muAudio.paused;
      if (muScrubWasPlaying) { muAudio.pause(); cancelAnimationFrame(muRaf); }
      scrub.classList.add('drag');
      if (muCur && muCur.rowEl) muCur.rowEl.classList.add('scrubbing');
      muScrubPreview(muScrubPctAt(e));
      try { scrub.setPointerCapture(e.pointerId); } catch (er) {}
      e.preventDefault();
    });
    scrub.addEventListener('pointermove', e => { if (muScrubDrag) muScrubPreview(muScrubPctAt(e)); });
    const endScrub = () => {
      if (!muScrubDrag) return;
      muScrubDrag = false;
      scrub.classList.remove('drag');
      if (muCur && muCur.rowEl) muCur.rowEl.classList.remove('scrubbing');
      const a = muAudio;
      if (a && isFinite(a.duration)) {
        try { a.currentTime = muScrubLastPct * a.duration; } catch (e) {}
      }
      if (a && muScrubWasPlaying) {
        a.play().then(() => {
          if (!muIsCur(a)) return;
          muSetRowPaused(false);
          cancelAnimationFrame(muRaf);
          muRafTick();
        }).catch(() => { if (muIsCur(a)) muAudioFail(); });
      } else {
        muSetRowPaused(true);
        muPaint(muScrubLastPct);
      }
      muScrubWasPlaying = false;
      muHaptic(3);
    };
    scrub.addEventListener('pointerup', endScrub);
    scrub.addEventListener('pointercancel', endScrub);
    scrub.addEventListener('keydown', e => {
      if (!muAudio || !isFinite(muAudio.duration)) return;
      const d = muAudio.duration;
      let t = null;
      if (e.key === 'ArrowLeft') t = muAudio.currentTime - 2;
      else if (e.key === 'ArrowRight') t = muAudio.currentTime + 2;
      else if (e.key === 'Home') t = 0;
      else if (e.key === 'End') t = d;
      if (t !== null) {
        e.preventDefault(); e.stopPropagation();
        muAudio.currentTime = Math.max(0, Math.min(d, t));
        muPaint(muAudio.currentTime / d);
      }
    });
  }
  if ('mediaSession' in navigator) {
    const set = (a, fn) => { try { navigator.mediaSession.setActionHandler(a, fn); } catch (e) {} };
    set('play', () => { if (muOpen) togglePause(); });
    set('pause', () => { if (muOpen && muAudio && !muAudio.paused) togglePause(); });
    set('previoustrack', () => { if (muOpen) muNext(-1); });
    set('nexttrack', () => { if (muOpen) muNext(1); });
  }
  /* 捕获阶段拦截：Space 只控制试听，ESC 只退出音乐面板 */
  document.addEventListener('keydown', e => {
    if (!muOpen) return;
    const tag = e.target && e.target.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (e.target && e.target.isContentEditable)) return;
    if (e.key === 'Escape') {
      e.preventDefault(); e.stopImmediatePropagation(); closeMusic();
    } else if (e.code === 'Space' || e.key === ' ' || e.key === 'Spacebar') {
      /* 焦点在按钮/链接上时交给原生激活，避免空格被劫持成播放键 */
      if (e.target.closest && e.target.closest('button, a')) return;
      e.preventDefault(); e.stopImmediatePropagation(); togglePause();
    }
  }, true);
})();


/* ---------- 信息 tab（eki-wiki） ---------- */
function _firstLine(s) { if (!s) return ''; return String(s).split('\n')[0].trim(); }

/* 线路名：优先线路文件顶层 线路.名称.日文，无则中文；兼容 线路 为纯字符串的旧形态 */
function _lineNameOf(lineJson) {
  const L = lineJson && lineJson['线路'];
  if (!L) return '';
  if (typeof L === 'string') return L;
  const nm = L['名称'] || {};
  return nm['日文'] || nm['中文'] || L['日文'] || L['中文'] || '';
}

/* 在线路文件 车站[] 里找站：先 normName 精确匹配，再 contains 兜底 */
function _findStationInLine(lineJson, drawerName) {
  if (!lineJson || !lineJson['车站'] || !lineJson['车站'].length) return null;
  const target = normName(drawerName);
  for (const s of lineJson['车站']) {
    const nm = s['名称'] || {};
    if (normName(nm['日文原名'] || '') === target) return s;
  }
  for (const s of lineJson['车站']) {
    const nm = s['名称'] || {};
    const ja = normName(nm['日文原名'] || '');
    if (ja && target && (ja.indexOf(target) >= 0 || target.indexOf(ja) >= 0)) return s;
  }
  return null;
}

function _normalizeStation(s, lineName) {
  const nm = s['名称'] || {};
  const st = s['结构化信息'] || {};
  const zh = (s['百科'] || {})['中文'] || {};
  const ja = (s['百科'] || {})['日文'] || {};
  const secJa = ja['章节'] || {};
  const history = String(secJa['歴史'] || '').split('\n').map(x => x.trim()).filter(Boolean);
  const around = String(secJa['駅周辺'] || '').split('\n').map(x => x.trim()).filter(Boolean);
  const nbRaw = String(st['相邻车站'] || '');
  const nb = [];
  nbRaw.split('\n').forEach(line => {
    const t = line.trim(); if (!t) return;
    const m = t.match(/^(快速「[^」]+」|快速|普通|特急[^ ]*|臨時[^ ]*)\s*$/);
    if (m) nb.push({ type: m[1], text: '' });
    else if (nb.length) { const last = nb[nb.length - 1]; last.text = last.text ? last.text + '\n' + t : t; }
    else nb.push({ type: '', text: t });
  });
  return {
    nameJa: nm['日文原名'] || '',
    nameZh: nm['中文'] || '',
    reading: st['读音'] || '',
    romaji: st['罗马字'] || '',
    location: _firstLine(zh['首段']) || _firstLine(ja['首段']),
    line: lineName || st['线路'] || '',
    company: st['所属公司'] || st['运营者'] || '',
    opened: st['开业年份'] || null,
    platform: _firstLine(secJa['駅構造']),
    summaryZh: zh['首段'] || ja['首段'] || '',
    neighbors: nb.filter(n => n.text),
    history: history,
    around: around
  };
}

function _renderInfoObject(box, o) {
  let html = '';
  html += '<div class="info-station">';
  if (o.line || o.company) html += '<div class="is-line">' + _escTxt((o.line || '') + (o.line && o.company ? ' · ' : '') + (o.company || '')) + '</div>';
  html += '<div class="is-name">' + _escTxt(o.nameJa || '—') + (o.nameZh ? '<small>中文：' + _escTxt(o.nameZh) + '</small>' : '') + '</div>';
  if (o.reading || o.romaji) html += '<div class="is-reading">' + _escTxt((o.reading || '') + (o.romaji ? ' / ' + o.romaji : '')) + '</div>';
  if (o.location) html += '<div class="is-loc">' + _escTxt(o.location) + '</div>';
  html += '</div>';
  const items = [['线路', o.line], ['运营', o.company], ['开业', o.opened ? o.opened + '年' : ''], ['站台', o.platform]];
  html += '<div class="info-list">';
  items.forEach(it => { if (it[1]) html += '<div class="info-row"><span class="k">' + _escTxt(it[0]) + '</span><span class="v">' + _escTxt(it[1]) + '</span></div>'; });
  html += '</div>';
  if (o.summaryZh) html += '<div class="sec"><div class="sec-t">简介</div><p class="sec-p">' + _escTxt(o.summaryZh) + '</p></div>';
  if (o.neighbors && o.neighbors.length) {
    html += '<div class="sec"><div class="sec-t">相邻车站</div>';
    o.neighbors.forEach(n => {
      if (n.type) html += '<div class="nb"><span class="t">' + _escTxt(n.type) + '</span><span>' + _escTxt(n.text) + '</span></div>';
      else html += '<div class="nb"><span class="line">' + _escTxt(n.text.replace(/\n/g, ' · ')) + '</span></div>';
    });
    html += '</div>';
  }
  if (o.history && o.history.length) {
    html += '<div class="sec"><div class="sec-t">历史</div><ul class="tl">';
    o.history.forEach(h => {
      const h0 = String(h).trim();
      const m = h0.match(/^(\d{4}年)(?:.*?(\d{1,2})月(\d{1,2})日)?[：:]?\s*(.*)$/);
      if (m && m[4]) { const y = m[1] + (m[2] ? m[2] + '月' + m[3] + '日' : ''); html += '<li><span class="y">' + _escTxt(y) + '</span><span>' + _escTxt(m[4]) + '</span></li>'; }
      else html += '<li><span class="y"></span><span>' + _escTxt(h0) + '</span></li>';
    });
    html += '</ul></div>';
  }
  if (o.around && o.around.length) {
    html += '<div class="sec"><div class="sec-t">车站周边</div><ul class="dots">';
    o.around.forEach(a => { html += '<li>' + _escTxt(a) + '</li>'; });
    html += '</ul></div>';
  }
  html += '<div class="info-src">数据来源：eki-wiki</div>';
  box.innerHTML = html;
}

function _renderInfoEmpty(box) {
  box.innerHTML = '<div class="gd-empty">该站暂无百科数据<br><button class="gd-retry" id="infoRetry">点击重试</button></div>';
  const rb = $('infoRetry');
  if (rb) rb.onclick = () => { _infoKey = null; renderInfoTab(); };
}

async function _fetchEkiFile(f) {
  if (_ekiFiles.has(f)) return _ekiFiles.get(f);
  try {
    const r = await fetch(EKI_BASE + encodeURIComponent(f));
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    _ekiFiles.set(f, j);
    return j;
  } catch (e) { return null; /* 失败不写入会话缓存:否则「点击重试」会命中缓存的 null,永远拉不回 */ }
}

/* 车站抽屉：各线路站台参考（platform_map 反查，懒索引一次） */
let _platIdx = null, _platIdxP = null;
function _mergePlat(a, b) {
  if (!a) return b; if (!b) return a;
  const sa = String(a).split(';').filter(Boolean), sb = String(b).split(';').filter(Boolean);
  return Array.from(new Set([...sa, ...sb])).join(';');
}
/* 站台聚合站名 key：仅去空格/ケヶ/駅，保留括号消歧（高松(石川県) vs 高松） */
function platKey(n) { return String(n).replace(/[ケヶ]/g, 'ヶ').replace(/駅$/, '').trim(); }
/* 括号站名区域校验：括号内容与线路名区域强相关才保留，拦截 norm 同名站串线（高松(石川県)↔予讃線） */
const PLAT_REGION_RE = /(?:石川|いしかわ|IR|七尾|あいの風|ハピライン|北陸|能登|のと|富山|福井|東京|都電|モノレール|モノ|山手|中央|総武|京王|小田急|京急|西武|東武|メトロ|地下鉄|都営|愛知|名古屋|名鉄|近鉄|大阪|阪神|阪急|兵庫|神戸|京都|奈良|滋賀|和歌山|三重|岐阜|静岡|山梨|長野|新潟|群馬|栃木|茨城|埼玉|千葉|神奈川|横浜|北海道|札幌|函館|青森|岩手|宮城|仙台|秋田|山形|福島|広島|山口|島根|鳥取|岡山|香川|徳島|愛媛|松山|高知|福岡|北九州|佐賀|長崎|熊本|大分|宮崎|鹿児島|沖縄|飯田|アルピコ|軌道|市営|阪堺|南海|嵐山|京福|京阪|神鉄|加古川|福知山|日豊|指宿|讃|徳|琴平|伊予|土讃|今治|東海道|東北本線|常磐|京浜|根岸|埼京|川越|八高|武蔵野|京葉|京成|都営|ゆりかもめ|りんかい|みなとみらい|多摩|青梅|五日市|篠ノ井|信越|上越|羽越|米坂|只見|磐越|大湊|山田|八戸|いわて銀河|青い森|津軽|五能|男鹿|花輪|北上|釜石|三陸|大船渡|気仙沼|石巻|仙石|仙山|水郡|水戸|鹿島|成田|内房|外房|久留里|東金|房総|南武|鶴見|相鉄|江ノ島|東急|田園都市|大井町|池上|多摩川|目黒|井の頭|北総|新京成|東葉|芝山|羽田|湘南|伊東|御殿場|身延|太多|高山|紀勢|参宮|名松|阪和|関西|大阪環状|桜島|大和路線|おおさか東|山陰|播但|姫新|宇野|瀬戸大橋|伯備|芸備|福塩|呉|可部|岩徳|山口|美祢|境|赤穂|津山|因美|木次|三江|舞鶴|小浜|越美北|えちごトキめき|湖西|北陸新幹線|信越本線|上越新幹線|東北新幹線|山形新幹線|秋田新幹線|北海道新幹線|室蘭|千歳|根室|釧路|石北|宗谷|留萌|日高|胆振|富良野|札沼|学園都市|函館市電|札幌市営|南北線|東西線|東豊線|空港|快速エアポート)/;
/* 括号站名区域校验：zone→必须词（高松三站等已知 norm 串线组），其余 zone 用区域正则放宽 */
const PLAT_ZONE_MUST = {
  '石川県': ['石川','いしかわ','IR','七尾','あいの風','ハピライン','北陸','能登','のと','金沢'],
  '東京都': ['東京','都','モノ','山手','中央','総武','京王','小田急','京急','西武','東武','メトロ','地下鉄','都営','京成','多摩','青梅','武蔵野','京葉','常磐','京浜','根岸','埼京','川越','八高','五日市'],
  '香川県': ['香川','讃','徳','琴平','多度津','土讃','高松','四国','瀬戸'],
  '愛媛県': ['愛媛','讃','伊予','今治','松山','内子','宇和島','高浜'],
  '福井県': ['福井','ハピライン','えちご','北陸','越美北','小浜','敦賀','三国','九頭竜'],
  '富山県': ['富山','あいの風','北陸','城端','氷見','高岡','黒部','万葉','地鉄','アルプス','射水','富山港'],
  '新潟県': ['新潟','越後','上越','信越','羽越','米坂','磐越','白新','えちご','北越','弥彦','妙高','飯山'],
  '宮城県': ['宮城','仙台','仙石','仙山','常磐','東北本線','石巻','気仙沼','阿武隈','南北','東西','東豊'],
  '広島県': ['広島','芸備','可部','呉','福塩','山陽','宇品','アストラム','宮島'],
  '福岡県': ['福岡','筑豊','日田彦山','香椎','鹿児島本線','博多','貝塚','西鉄','甘木','福北','箱崎'],
  '長野県': ['長野','信越','篠ノ井','飯山','大糸','北しなの','上田','小海','松本','アルピコ','えちご','飯田'],
  '北海道': ['北海道','札幌','函館','室蘭','千歳','根室','釧路','石北','宗谷','留萌','日高','胆振','富良野','札沼','学園','空港'],
  '大阪府': ['大阪','阪','おおさか','関西','大和','阪和','関空','なにわ','梅田','環状','堺'],
  '兵庫県': ['兵庫','神戸','阪','山陽','姫','播但','加古川','福知山','篠山','三田','有馬','神鉄','北神','ポート','六甲','和田岬'],
  '京都府': ['京都','山陰','奈良','近鉄','京阪','嵯峨','嵐山','宇治','湖西','琵琶湖','嵯峨野'],
  '愛知県': ['愛知','名古屋','名鉄','東海道','中央本線','関西本線','近鉄','豊橋','蒲郡','三河','知多','名古屋市営','あおなみ','リニモ','ゆとりーと'],
};
function platOk(nm, ln) {
  const m = String(nm).match(/[（(]([^)）]+)[)）]/);
  if (!m) return true;
  const zone = m[1];
  const must = PLAT_ZONE_MUST[zone];
  if (must) return must.some(w => ln.indexOf(w) >= 0);
  if (PLAT_REGION_RE.test(zone)) return PLAT_REGION_RE.test(ln);
  return true;
}
/* v3：byRid={线路名:[plat|null,...]} 取 k 站全部线路站台并集（详情徽章用，pw 全集对齐 doko） */
function _platAt(byRid, k) {
  if (!byRid) return '';
  let s = '';
  for (const rid in byRid) {
    const p = byRid[rid][k];
    if (p && s.indexOf(p) < 0) s = s ? s + ';' + p : p;
  }
  return s;
}
/* platform_map 到达后回填:已打开的列车详情逐行补 .vplat 徽章(不重建详情,保持滚动位置),
   指南页若正开着则清 key 重渲染,让站台参考块出现 */
function refreshPlatConsumers() {
  const tr = liveDetailTrip;
  if (tr && detailEl.classList.contains('show')) {
    const byRid = PLATMAP.t && PLATMAP.t[tr.t];
    if (byRid) detailEl.querySelectorAll('.dstop').forEach(row => {
      const meta = row.querySelector('.vmeta');
      if (!meta || meta.querySelector('.vplat')) return;
      const pw = _platAt(byRid, parseInt(row.dataset.i, 10));
      if (!pw) return;
      const span = document.createElement('span');
      span.className = 'vplat';
      span.title = T().colPlat;
      span.textContent = pw.replace(/;/g, '/');
      meta.insertBefore(span, meta.querySelector('.vtm'));
    });
  }
  if ($('panelGuide') && !$('panelGuide').hidden && sheetStation && $('sheet').classList.contains('open')) {
    _guideKey = null;
    renderGuideTab();
  }
  /* 信息板（列表 tab）：platform_map 到达后回填番线，原地重渲染 */
  if (sheetTab === 'tabList' && sheetStation && $('sheet').classList.contains('open') && !$('shBody').hidden) {
    try { renderStationBody(); } catch (e) {}
  }
}
function buildPlatIndex() {
  if (_platIdx) return Promise.resolve(_platIdx);
  if (!PLATMAP) return Promise.resolve(null);   /* 数据未到:不缓存空索引,否则到达后仍是空 */
  if (_platIdxP) return _platIdxP;  _platIdxP = new Promise((res) => {
    try {
      const idx = new Map(), tm = tmaps, pm = PLATMAP && PLATMAP.t;
      if (tm && pm) {
        for (const tid in pm) {
          const t = tm[tid]; if (!t || !t.s_jas) continue;
          const byRid = pm[tid];
          for (const ln in byRid) {                       // ln = doko 真实运营线名（已消歧，非 lines 标签）
            const pws = byRid[ln];
            for (let k = 0; k < t.s_jas.length; k++) {
              const pw = pws[k]; if (!pw) continue;
              const nm = platKey(t.s_jas[k]); if (!nm) continue;
              if (!platOk(t.s_jas[k], ln)) continue;       // 括号站区域校验，防 norm 同名串线
              let arr = idx.get(nm); if (!arr) { arr = new Map(); idx.set(nm, arr); }
              arr.set(ln, _mergePlat(arr.get(ln), pw));
            }
          }
        }
      }
      _platIdx = idx;
    } catch (e) { _platIdx = new Map(); }
    res(_platIdx);
  });
  return _platIdxP;
}
async function buildPlatRefHtml(stName) {
  try {
    const idx = await buildPlatIndex();
    if (!idx) return '';
    let key = platKey(stName);
    let arr = idx.get(key);
    if (!arr) {
      // 括号站兜底：地图名可能不带括号（高松→高松(香川県)），norm 反查唯一候选或别名
      const normN = normName(stName);
      let cands = [];
      for (const k of idx.keys()) { if (normName(k) === normN) cands.push(k); }
      if (cands.length === 1) arr = idx.get(cands[0]);
      else if (STATION_ALIAS[stName]) arr = idx.get(platKey(STATION_ALIAS[stName]));
    }
    if (!arr || !arr.size) return '';
    let h = '<div class="sec plat-ref"><div class="sec-t">' + _escTxt(T().platRefTitle) + '</div>';
    arr.forEach((pw, ln) => {
      h += '<div class="pr-row"><span class="pr-line">' + _escTxt(ln) + '</span><span class="vplat" title="' + _escTxt(T().colPlat) + '">' + _escTxt(String(pw).replace(/;/g, '/')) + '</span></div>';
    });
    h += '</div>';
    return h;
  } catch (e) { return ''; }
}

async function renderInfoTab() {
  const box = $('panelInfo');
  if (_infoKey === sheetStation) return;
  box.innerHTML = '<div class="gd-loading">' + _escTxt(T().wikiLoading || '百科数据加载中…') + '</div>';
  let st = null, matchedLine = null;
  try {
    const key = await resolveStationKey(sheetStation, sheetCoord);
    if (_wikiLineMap === null && !_wikiLineMapP) {
      _wikiLineMapP = fetchJSONWithCache('https://jr-static.suki.ing/data/wiki_line_map.json')
        .then(j => { _wikiLineMap = j || {}; })
        .catch(() => { _wikiLineMap = {}; });
    }
    if (_wikiLineMapP) await _wikiLineMapP;
    const file = _wikiLineMap ? _wikiLineMap[key] : null;   // station_key -> eki-wiki 线路文件名
    if (file) {
      const lineJson = await _fetchEkiFile(file);
      matchedLine = lineJson;
      st = _findStationInLine(lineJson, sheetStation);
    }
  } catch (e) { st = null; }
  if (!st) { _renderInfoEmpty(box); _infoKey = sheetStation; return; }
  _renderInfoObject(box, _normalizeStation(st, _lineNameOf(matchedLine)));
  _infoKey = sheetStation;
}

/* ============ 指南 tab（eki-info：改札口/窓口/トイレ/バリアフリー/構内図） ============ */
const EKI_INFO_BASE = 'https://jr-static.suki.ing/data/';   // 指南数据已并入 jr-static（原 raw.githubusercontent.com/ooep/eki-info，大陆直连超时）
let _guideData = null, _guideP = null;
let _guideKey = null;

async function _loadGuideData() {
  if (_guideData) return _guideData;
  if (!_guideP) {
    _guideP = fetchJSONWithCache(EKI_INFO_BASE + 'station-guide.full.json')
      .then(j => { _guideData = (j && j.stations) || {}; })
      .catch(() => { _guideData = {}; });
  }
  await _guideP;
  return _guideData;
}

/* ============ 配线图（ooep/jr-track，CC BY 4.0 配線略図.net） ============
   索引: /data/track_diagram_index.json —— station_key → [{line, files[]}]，
        由 scripts/build_track_diagram_index.py 对 jr-track SVG 站名匹配生成。
   图片: /data/trackdiagrams/<jr|metro|pr>/…/figures/*.svg，
        deploy.yml 部署时从 jr-track 拉取注入 jr-static（仓库不打包 SVG）。
   指南页「相关链接」上方展示该站全部所属线路的配线图；
   索引/图片加载失败一律静默移除整块，不占位、不报错。 */
const TRACK_DIAGRAM_BASE = EKI_INFO_BASE + 'trackdiagrams/';
let _tdIndex = null, _tdIndexP = null;
async function _loadTdIndex() {
  if (_tdIndex) return _tdIndex;
  if (!_tdIndexP) {
    _tdIndexP = fetchJSONWithCache(EKI_INFO_BASE + 'track_diagram_index.json')
      .then(j => { _tdIndex = (j && j.stations) || {}; })
      .catch(() => { _tdIndex = {}; });
  }
  await _tdIndexP;
  return _tdIndex;
}
function _tdSecHtml(t, stName) {
  return '<div class="gd-sec gd-td" data-st="' + _escTxt(stName) + '" hidden>'
    + '<div class="gd-sec-t">' + _escTxt(t.gdTrackDiagram) + '</div>'
    + '<div class="gd-td-wrap"></div></div>';
}
async function _fillTrackDiagrams(sec, name, coord) {
  try {
    const key = await resolveStationKey(name, coord);
    if (!sec.isConnected || sec.dataset.st !== name) return;   // await 期间已换站/节点已换
    const idx = await _loadTdIndex();
    if (!sec.isConnected || sec.dataset.st !== name) return;
    const entries = (idx && (idx[key] || idx[name])) || [];
    if (!entries.length) { sec.remove(); return; }
    const wrap = sec.querySelector('.gd-td-wrap');
    entries.forEach(e => {
      const fig = document.createElement('div');
      fig.className = 'gd-td-fig';
      const lab = document.createElement('div');
      lab.className = 'gd-td-line';
      lab.textContent = e.line;
      fig.appendChild(lab);
      (e.files || []).forEach(f => {
        const img = document.createElement('img');
        img.className = 'gd-td-img';
        img.loading = 'lazy';
        img.alt = e.line;
        /* 任一图失败/挂死(12s 无响应)→ 整块(含线路标题)移除；全区块无图则整节移除 */
        const kill = () => {
          if (!fig.isConnected) return;
          fig.remove();
          if (sec.isConnected && !sec.querySelector('.gd-td-fig')) sec.remove();
        };
        img.onerror = kill;
        const tmo = setTimeout(() => { if (!img.complete || img.naturalWidth === 0) kill(); }, 12000);
        img.addEventListener('load', () => clearTimeout(tmo));
        img.src = TRACK_DIAGRAM_BASE + (resolvedTheme() === 'dark' ? f.replace(/\.svg$/, '.dk.svg') : f);
        fig.appendChild(img);
      });
      wrap.appendChild(fig);
    });
    sec.hidden = false;
  } catch (err) { try { sec.remove(); } catch (_) {} }
}

function _gVal(v) {
  if (v === true) return lang === 'zh' ? '有' : (lang === 'en' ? 'Yes' : 'あり');
  if (v === false) return lang === 'zh' ? '无' : (lang === 'en' ? 'No' : 'なし');
  if (v == null || v === '') return '—';
  return _escTxt(v);
}

/* 日语数据字段名 → 中/英翻译（ja 保持原文） */
const GD_LABELS = {
  '所在地':{zh:'地址',en:'Address'},'連絡先':{zh:'电话',en:'Phone'},'開業':{zh:'开业',en:'Opened'},
  '地上出入口～改札口':{zh:'地面出入口～闸机',en:'Street entrance → gates'},
  '改札口〜各ホーム':{zh:'闸机～各站台',en:'Gates → platforms'},
  '各ホーム間（自社線）':{zh:'各站台间（本线）',en:'Between platforms'},
  '駅での利用':{zh:'站内使用',en:'On-station use'},
  'トイレ':{zh:'卫生间',en:'Toilet'},'車椅子対応':{zh:'轮椅可用',en:'Wheelchair'},
  'オストメイト':{zh:'多功能洗手台',en:'Ostomato'},'ベビーベッド':{zh:'婴儿护理台',en:'Baby cot'},
  '路線名':{zh:'线路',en:'Line'},'ホーム形状':{zh:'站台形状',en:'Platform shape'},
  '設置ホーム':{zh:'设置站台',en:'Platforms'},'ホームドア種別':{zh:'屏蔽门类型',en:'Platform doors'},
  '縮小しているホーム':{zh:'缩小站台',en:'Narrowed platform'},'対応ホーム情報':{zh:'对应站台',en:'Platform info'},
};
function gdTr(ja) {
  if (lang === 'ja') return ja;
  const m = GD_LABELS[ja];
  return (m && m[lang]) || ja;
}

async function renderGuideTab() {
  const box = $('panelGuide');
  if (_guideKey === sheetStation) return;
  fetchPlatmap(); /* 打开指南页才拉站台号;到达后 refreshPlatConsumers 重渲染本页 */
  const platHtml = await buildPlatRefHtml(sheetStation);
  if (sheetStation !== $('shNm').textContent) return;   // await 期间用户已换站
  box.innerHTML = '<div class="gd-loading">' + _escTxt(T().gdLoading) + '</div>';
  const data = await _loadGuideData();
  const rec = data[normName(sheetStation)];
  const t = T();
  _guideKey = sheetStation;
  if (!rec) {
    // wiki 数据缺失时仍显示站台参考与配线图（两者与百科独立）
    box.innerHTML = (platHtml || '') + _tdSecHtml(t, sheetStation) + '<div class="gd-empty">' + _escTxt(t.gdEmpty) + '</div>';
    const tdSec0 = box.querySelector('.gd-td');
    if (tdSec0) _fillTrackDiagrams(tdSec0, sheetStation, sheetCoord);
    return;
  }
  let h = '';
  h += `<div class="gd-head"><div class="gd-title">${_escTxt(rec.name || sheetStation)}</div><div class="gd-sub">${_escTxt(rec.operator || '')}</div></div>`;
  // 各线路站台参考：站名/运营商下方
  if (platHtml) h += platHtml;
  const b = rec.basic || {};
  if (b.address || b.tel || b.opened) {
    h += '<div class="gd-sec"><div class="gd-sec-t">' + _escTxt(t.gdBasic) + '</div>';
    if (b.address) h += `<div class="gd-row"><span>${_escTxt(t.gdAddress)}</span><b>${_escTxt(b.address)}</b></div>`;
    if (b.tel) h += `<div class="gd-row"><span>${_escTxt(t.gdTel)}</span><b>${_escTxt(b.tel)}</b></div>`;
    if (b.opened) h += `<div class="gd-row"><span>${_escTxt(t.gdOpened)}</span><b>${_escTxt(b.opened)}</b></div>`;
    h += '</div>';
  }
  const w = rec.wheelchair || {};
  const wRows = Object.entries(w).filter(([k]) => k !== 'note');
  if (wRows.length) {
    h += '<div class="gd-sec"><div class="gd-sec-t">' + _escTxt(t.gdWheelchair) + '</div>';
    wRows.forEach(([k, v]) => { h += `<div class="gd-row"><span>${_escTxt(gdTr(k))}</span><b>${_gVal(v)}</b></div>`; });
    h += '</div>';
  }
  const tl = rec.toilets || {};
  if (tl.inside || tl.outside) {
    h += '<div class="gd-sec"><div class="gd-sec-t">' + _escTxt(t.gdToilets) + '</div>';
    h += `<table class="gd-table"><thead><tr><th></th><th>${_escTxt(t.gdInside)}</th><th>${_escTxt(t.gdOutside)}</th></tr></thead><tbody>`;
    const keys = new Set([...Object.keys(tl.inside || {}), ...Object.keys(tl.outside || {})]);
    keys.forEach(k => {
      h += `<tr><td>${_escTxt(gdTr(k))}</td><td>${_gVal(tl.inside && tl.inside[k])}</td><td>${_gVal(tl.outside && tl.outside[k])}</td></tr>`;
    });
    h += '</tbody></table>';
    if (tl.note) h += `<div class="gd-note">${_escTxt(tl.note)}</div>`;
    h += '</div>';
  }
  const p = rec.platform || {};
  const pRows = Object.entries(p).filter(([, v]) => v != null && v !== '');
  if (pRows.length) {
    h += '<div class="gd-sec"><div class="gd-sec-t">' + _escTxt(t.gdPlatform) + '</div>';
    pRows.forEach(([k, v]) => { h += `<div class="gd-row"><span>${_escTxt(gdTr(k))}</span><b>${_gVal(v)}</b></div>`; });
    h += '</div>';
  }
  const fp = rec.floorPlan;
  /* 源地址脱敏后指南库字段可能只剩路径（无主机名）；仅渲染可直达的绝对 URL，
     路径值不渲染（优雅降级），避免产生站内 404 的图/链 */
  if (fp && /^https?:\/\//i.test(fp.imageUrl || '')) {
    h += `<div class="gd-sec"><div class="gd-sec-t">${_escTxt(t.gdFloorPlan)}</div><img class="gd-img" src="${_escTxt(fp.imageUrl)}" alt="${_escTxt(t.gdFloorPlan)}" loading="lazy"></div>`;
  } else if (fp && /^https?:\/\//i.test(fp.pageUrl || '')) {
    h += `<div class="gd-sec"><div class="gd-sec-t">${_escTxt(t.gdFloorPlan)}</div><a class="gd-link" href="${_escTxt(fp.pageUrl)}" target="_blank" rel="noopener">${_escTxt(t.gdSeeFp)}</a></div>`;
  }
  // 配线图：插在「相关链接」上方（该站全部所属线路，异步填充，失败静默移除）
  h += _tdSecHtml(t, sheetStation);
  const L = rec.links || {};
  const linkItems = [];
  if (L.ecomo && /^https?:\/\//i.test(L.ecomo)) linkItems.push([t.gdEcomo, L.ecomo]); /* 仅路径（脱敏后）时不渲染该链接 */
  if (L.operator) linkItems.push([t.gdOperator, L.operator]);
  if (linkItems.length) {
    h += '<div class="gd-sec"><div class="gd-sec-t">' + _escTxt(t.gdLinks) + '</div><div class="gd-links">';
    linkItems.forEach(([t2, u]) => { h += `<a class="gd-link" href="${_escTxt(u)}" target="_blank" rel="noopener">${_escTxt(t2)} ↗</a>`; });
    h += '</div></div>';
  }
  box.innerHTML = h;
  const tdSec = box.querySelector('.gd-td');
  if (tdSec) _fillTrackDiagrams(tdSec, sheetStation, sheetCoord);
}

/* ---------------- 搜索 ---------------- */
let sugTimer = 0;
searchEl.addEventListener('input', () => {
  clearTimeout(sugTimer);
  sugTimer = setTimeout(() => runSearch(searchEl.value), 140);
});
let sugIdx = -1;
function setSugIdx(i, its) {
  sugIdx = i;
  its.forEach((it, j) => it.classList.toggle('hl-it', j === i));
  if (i >= 0 && its[i]) its[i].scrollIntoView({ block: 'nearest' });
}
searchEl.addEventListener('keydown', e => {
  const its = sugEl.querySelectorAll('.sug-it');
  if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && its.length) {
    e.preventDefault();
    const n = e.key === 'ArrowDown' ? (sugIdx + 1) % its.length : (sugIdx - 1 + its.length) % its.length;
    setSugIdx(n, its);
  } else if (e.key === 'Enter') {
    const it = its.length ? (sugIdx >= 0 ? its[sugIdx] : its[0]) : null;
    if (it) { e.preventDefault(); it.click(); }
  } else if (e.key === 'Escape') { openSearchPanel(false); }
});
document.addEventListener('click', e => { if (!sugEl.contains(e.target) && e.target !== searchEl) sugEl.style.display = 'none'; });
function esc(s) { return s.replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c])); }
function hlName(n, q) {
  const i = n.indexOf(q);
  if (i >= 0) return esc(n.slice(0, i)) + '<span class="hl">' + esc(q) + '</span>' + esc(n.slice(i + q.length));
  /* 英文长音符场景(如 Tōkyō vs tokyo):按归一化文本定位高亮 */
  const nn = normSearchText(n), qn = normSearchText(q);
  if (!nn || !qn) return esc(n);
  const j = nn.indexOf(qn);
  if (j < 0) return esc(n);
  let acc = 0, i0 = -1, i1 = n.length;
  for (let k = 0; k < n.length; k++) {
    const cl = normSearchText(n[k]) || '';
    if (i0 < 0 && acc >= j) i0 = k;
    if (acc >= j + qn.length) { i1 = k; break; }
    acc += cl.length;
  }
  if (i0 < 0) i0 = 0;
  if (i1 <= i0) i1 = n.length;
  return esc(n.slice(0, i0)) + '<span class="hl">' + esc(n.slice(i0, i1)) + '</span>' + esc(n.slice(i1));
}
/* 多语搜索:命中 日文/中文/罗马音/假名 任一即入选; 返回 {obj, field} field 用于高亮与标签 */
const ROMA_NORM = { 'ō':'o', 'ū':'u', 'ā':'a', 'ī':'i', 'ē':'e', 'Ō':'O', 'Ū':'U', 'Ā':'A', 'Ī':'I', 'Ē':'E', '-':'', ' ':'', '･':'', '・':'' };
function normSearchText(s) { return String(s).toLowerCase().replace(/[ōūāīēŌŪĀĪĒ\s\-･・]/g, c => ROMA_NORM[c] !== undefined ? ROMA_NORM[c] : c); }
function matchSearch(item, q) {
  const qn = normSearchText(q);
  if (item.n.includes(q)) return { item, field: 'n' };
  if (item.zh && item.zh.includes(q)) return { item, field: 'zh' };
  if (item.kana && item.kana.includes(q)) return { item, field: 'kana' };
  if (item.en && qn && normSearchText(item.en).includes(qn)) return { item, field: 'en' };
  return null;
}
function runSearch(q) {
  q = (q || '').trim();
  if (!q) { sugEl.style.display = 'none'; sugEl.innerHTML = ''; return; }
  const sts = [], lns = [];
  for (const s of searchIndex) { const m = matchSearch(s, q); if (m) { sts.push(m); if (sts.length >= 7) break; } }
  for (const l of lineIndex) { const m = matchSearch(l, q); if (m) { lns.push(m); if (lns.length >= 4) break; } }
  if (!sts.length && !lns.length) { sugEl.innerHTML = '<div class="sug-empty">' + esc(T().noMatch) + ' <span class="sug-q" data-clarity-mask="true">' + esc(q) + '</span></div>'; sugEl.style.display = 'block'; return; }
  const langTag = { n: '', zh: '中', kana: '仮', en: 'EN' };
  const dispNameFor = (m) => { const f = m.field, v = m.item[f]; return (f === 'n') ? v : v; };
  const htmlParts = [];
  if (sts.length) htmlParts.push('<div class="sug-grp">' + T().station + '</div>' + sts.map(m => {
    const s = m.item, f = m.field, disp = dispNameFor(m);
    const sub = (f !== 'n' && s.n !== disp) ? '<span class="k">' + esc(s.n) + '</span>' : '';
    const tag = langTag[f] ? '<span class="k langk">' + langTag[f] + '</span>' : '';
    return '<div class="sug-it" data-type="sta" data-name="' + esc(s.n) + '"><span>' + hlName(disp, q) + '</span>' + sub + tag + '</div>';
  }).join(''));
  if (lns.length) htmlParts.push('<div class="sug-grp">' + T().line + '</div>' + lns.map(m => {
    const l = m.item, f = m.field, disp = dispNameFor(m);
    const sub = (f !== 'n' && l.n !== disp) ? '<span class="k">' + esc(l.n) + '</span>' : '';
    const tag = langTag[f] ? '<span class="k langk">' + langTag[f] + '</span>' : '';
    const lcol = lineColor.get(l.n) || '#4f8ef7';
    return '<div class="sug-it" data-type="ln" data-name="' + esc(l.n) + '"><span><i class="sug-dot" style="background:' + esc(lcol) + '"></i>' + hlName(disp, q) + '</span>' + sub + tag + '</div>';
  }).join(''));
  sugEl.innerHTML = htmlParts.join('');
  sugEl.style.display = 'block';
  sugIdx = -1;
  sugEl.querySelectorAll('.sug-it').forEach((it, i) => it.addEventListener('click', () => {
    const nm = it.dataset.name;
    sugEl.style.display = 'none'; searchEl.value = ''; sugIdx = -1;
    openSearchPanel(false);
    if (it.dataset.type === 'sta') {
      const c = stationCoord.get(normName(nm));
      if (!c) return;
      setHighlight([], c);
      map.flyTo({ center: c, zoom: Math.max(map.getZoom(), 12), pitch: Math.min(map.getPitch(), 55), duration: 1200 });
      showStationDetail(nm, c);
    } else highlightLine(nm);
  }));
  sugEl.querySelectorAll('.sug-it').forEach((it, i) => it.addEventListener('mouseenter', () => setSugIdx(i, sugEl.querySelectorAll('.sug-it'))));
}
function highlightLine(lname) {
  const feats = segFC.features.filter(f => f.properties.line === lname);
  if (!feats.length) return;
  setHighlight(feats.map(f => ({ type: 'Feature', properties: { color: f.properties.color || '#4f8ef7' }, geometry: f.geometry })), null);
  const co = feats[0].geometry.type === 'MultiLineString' ? feats[0].geometry.coordinates[0] : feats[0].geometry.coordinates;
  map.fitBounds(featsToBounds(feats), { padding: 80, pitch: Math.min(map.getPitch(), 45), duration: 1300 });
  closeDetail();
  toast(lname);
}
/* ── pureline 模式:URL ?pureline=xxx 时聚焦线路 + 只跑该线列车 + 打开线路百科抽屉 ── */
function initPurelineMode() {
  let q = null;
  try { q = new URLSearchParams(location.search).get('pureline'); } catch (e) {}
  if (!q) return;
  q = decodeURIComponent(q).trim();
  if (!q) return;
  /* 确认该线路在线路要素里存在(避免拼错名导致空白) */
  if (!segFC || !segFC.features || !segFC.features.some(f => matchLineCached(f.properties.line, q) >= 1)) return;
  pureLine = q;
  /* 聚焦 + 高亮该线(复用既有逻辑,但不弹 toast) */
  const feats = segFC.features.filter(f => matchLineCached(f.properties.line, q) >= 1);
  if (feats.length) {
    setHighlight(feats.map(f => ({ type: 'Feature', properties: { color: f.properties.color || '#4f8ef7' }, geometry: f.geometry })), null);
    map.fitBounds(featsToBounds(feats), { padding: 80, pitch: Math.min(map.getPitch(), 45), duration: 1300 });
  }
  /* 打开线路百科抽屉,iframe 加载同域 lines/<encoded>/ 静态页 */
  openLineSheet(q);
  /* 换日/换数据档后 dayList 重建,过滤条件 pureLine 仍在,无需额外处理 */
}
function openLineSheet(lineName) {
  const sheet = $('lineSheet'); if (!sheet) return;
  $('lsNm').textContent = lineName;
  $('lsSub').textContent = '线路百科 · 只显示经过此线的列车';
  const body = $('lsBody');
  body.innerHTML = '<div class="gd-loading">正在加载线路百科…</div>';
  sheet.classList.add('open');
  /* fetch 同域静态页,剥掉面包屑/目录/重复 h1,只留正文注入抽屉 */
  fetch('lines/' + encodeURIComponent(lineName) + '/', { credentials: 'same-origin' })
    .then(r => r.ok ? r.text() : Promise.reject(r.status))
    .then(html => {
      const doc = new DOMParser().parseFromString(html, 'text/html');
      const wrap = doc.querySelector('.wrap');
      if (!wrap) throw new Error('no wrap');
      /* 剥掉:面包屑 / 目录 / 重复 h1 / 车站列表里的"地图↗"小链接 */
      wrap.querySelectorAll('nav.breadcrumb, nav.toc, h1, footer, a.mini, a.map-cta, p.lang-links, p.wiki-links').forEach(n => n.remove());
      /* 剥掉「同类线路推荐」整段(从该 h2 到 wrap 末尾都是推荐/导航/外链,抽屉里不需要) */
      const sk = wrap.querySelector('h2#sec-samekind');
      if (sk) { let n = sk; while (n) { const nx = n.nextSibling; n.remove(); n = nx; } }
      /* 途经车站/换乘枢纽:剥掉所有链接外壳,只留纯文本(抽屉是纯展示,点了会跳走) */
      wrap.querySelectorAll('a').forEach(a => {
        a.replaceWith(doc.createTextNode(a.textContent));
      });
      body.innerHTML = wrap.innerHTML;
      body.scrollTop = 0;
    })
    .catch(err => {
      body.innerHTML = '<div class="gd-loading">百科加载失败 · <a href="lines/' + encodeURIComponent(lineName) + '/" target="_blank" rel="noopener">在新标签打开</a></div>';
    });
}
function closeLineSheet() {
  const sheet = $('lineSheet'); if (!sheet) return;
  sheet.classList.remove('open');
  $('lsBody').innerHTML = '';
}
/* 抽屉高度无级拖拽:在 grab 上按住上下拖动 */
(function setupLineSheetDrag() {
  const grab = $('lsGrab'); if (!grab) return;
  const sheet = $('lineSheet');
  let startY = 0, startH = 0, dragging = false;
  const MIN_H = Math.round(window.innerHeight * 0.28);
  const MAX_H = Math.round(window.innerHeight * 0.92);
  grab.addEventListener('pointerdown', (e) => {
    dragging = true;
    startY = e.clientY;
    startH = sheet.getBoundingClientRect().height;
    grab.setPointerCapture(e.pointerId);
    grab.style.cursor = 'ns-resize';
    e.preventDefault();
  });
  grab.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const dy = startY - e.clientY; /* 上拖为正 → 增高 */
    let h = startH + dy;
    h = Math.max(MIN_H, Math.min(MAX_H, h));
    sheet.style.height = h + 'px';
  });
  const end = (e) => { dragging = false; grab.style.cursor = ''; };
  grab.addEventListener('pointerup', end);
  grab.addEventListener('pointercancel', end);
  $('lsX').addEventListener('click', closeLineSheet);
})();

/* SEO 静态页深链：按 canonical 线路名选中线路（matchLine 兼容别名/直通段，如 中央本線→中央線）。
   仅新增函数，不改变搜索路径对 highlightLine 的既有调用行为。 */
function highlightLineByCanon(q) {
  if (!segFC || !segFC.features || !q) return;
  const feats = segFC.features.filter(f => matchLineCached(f.properties.line, q) >= 1);
  if (!feats.length) return;
  setHighlight(feats.map(f => ({ type: 'Feature', properties: { color: f.properties.color || '#4f8ef7' }, geometry: f.geometry })), null);
  const co = feats[0].geometry.type === 'MultiLineString' ? feats[0].geometry.coordinates[0] : feats[0].geometry.coordinates;
  map.fitBounds(featsToBounds(feats), { padding: 80, pitch: Math.min(map.getPitch(), 45), duration: 1300 });
  closeDetail();
  toast(q);
}
function focusStationByKey(q) {
  let c = stationCoord.get(normName(q));
  if (!c) c = stationCoord.get(normName(q).replace(/\(.*\)$/, '')); /* 括号注记站(如 下兵庫(和歌山県))兜底 */
  if (!c) c = stationCoord.get(q);
  if (!c) return;
  setHighlight([], c);
  map.flyTo({ center: c, zoom: Math.max(map.getZoom(), 12), pitch: Math.min(map.getPitch(), 55), duration: 1200 });
  showStationDetail(q, c);
}
function featsToBounds(feats) {
  let x0 = 999, y0 = 999, x1 = -999, y1 = -999;
  for (const f of feats) {
    const parts = f.geometry.type === 'MultiLineString' ? f.geometry.coordinates : [f.geometry.coordinates];
    for (const co of parts) for (const [x, y] of co) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  }
  return [[x0, y0], [x1, y1]];
}
function setHighlight(feats, staPt) {
  map.getSource('hl').setData({ type: 'FeatureCollection', features: feats });
  map.getSource('hl-sta').setData({ type: 'FeatureCollection', features: staPt ? [{ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: staPt } }] : [] });
}
function clearHighlight() { if (map.getSource('hl')) setHighlight([], null); }

/* ---------------- 路线搜索 ---------------- */
function resolveStation(q) {
  q = (q || '').trim();
  if (!q) return null;
  const nk = normName(q);
  if (stationCoord.has(nk)) return nk;
  for (const s of searchIndex) { const hit = matchSearch(s, q); if (hit) return normName(s.n); }
  return null;
}
const dispName = k => (nameOf && nameOf.get(k)) || k;
function pickRouteSeg(st1, st2, line) {
  const arr = segIndex.get(st1 + '|' + st2);
  if (!arr || !arr.length) return null;
  const nl = normName(line);
  for (const e of arr) if (normName(e.line) === nl) return e;
  return arr[0];
}
/* 二叉最小堆 */
class Heap {
  constructor() { this.a = []; }
  push(x) { const a = this.a; a.push(x); let i = a.length - 1;
    while (i > 0) { const p = (i - 1) >> 1; if (a[p][0] <= a[i][0]) break; [a[p], a[i]] = [a[i], a[p]]; i = p; } }
  pop() { const a = this.a, top = a[0], last = a.pop();
    if (a.length) { a[0] = last; let i = 0;
      for (;;) { const l = 2*i+1, r = l+1; let m = i;
        if (l < a.length && a[l][0] < a[m][0]) m = l;
        if (r < a.length && a[r][0] < a[m][0]) m = r;
        if (m === i) break; [a[m], a[i]] = [a[i], a[m]]; i = m; } }
    return top; }
  get size() { return this.a.length; }
}
function findRoute(A, B) {
  // Dijkstra:节点 = (站|线)。起点站的所有站台入队,到任一同名目标站台即达
  const best = new Map(), prev = new Map();
  const pq = new Heap();
  for (const nk of (stationLinesAt.get(A) || [])) {
    best.set(nk, 0); pq.push([0, nk, A, '']);
  }
  if (!pq.size) return null;
  while (pq.size) {
    const [cost, state, st] = pq.pop();
    if (cost > (best.get(state) ?? 1e18)) continue;
    if (st === B) {
      const path = []; let c = state;
      while (c) { path.unshift(c); c = prev.get(c); }
      return { states: path, cost };
    }
    for (const e of (routeGraph.get(state) || [])) {
      const nCost = cost + e.km;
      if (nCost < (best.get(e.to) ?? 1e18)) {
        best.set(e.to, nCost); prev.set(e.to, state);
        pq.push([nCost, e.to, e.to.split('|')[0], '']);
      }
    }
  }
  return null;
}
$('rGo').addEventListener('click', () => {
  if (!dataReady) return;
  const A = resolveStation($('rFrom').value), B = resolveStation($('rTo').value);
  if (!A || !B) { toast('❌ ' + T().badStation); return; }
  if (A === B) { toast(T().routeSame); return; }
  /* 直接跳转完整换乘案内页 journey.html(带时刻表/换乘次数/种别筛选),
     不再在侧栏里跑粗糙 BFS——侧栏只做输入,结果交给专用页面 */
  location.href = 'journey.html#mjrj=f=' + encodeURIComponent(dispName(A))
                + '&t=' + encodeURIComponent(dispName(B)) + '&m=now';
});
[$('rFrom'), $('rTo')].forEach(el => el.addEventListener('keydown', e => { if (e.key === 'Enter') $('rGo').click(); }));
function renderRoute(rt, A, B) {
  // states: ['站|线', ...];换乘 = 同站不同线的相邻状态
  const legs = [];
  const feats = [];
  for (let i = 0; i < rt.states.length - 1; i++) {
    const [st1, ln1] = rt.states[i].split('|');
    const [st2, ln2] = rt.states[i + 1].split('|');
    if (st1 === st2) continue; // 换乘
    const line = ln2 || ln1;
    const e = pickRouteSeg(st1, st2, line);
    if (!e) continue;
    const last = legs[legs.length - 1];
    if (last && last.line === line) { last.km += e.len; last.stops++; last.to = st2; }
    else legs.push({ line, from: st1, to: st2, km: e.len, stops: 2, color: lineColor.get(e.line) || lineColor.get(line) || '#4f8ef7' });
    feats.push({ type: 'Feature', properties: { color: lineColor.get(e.line) || '#fff' }, geometry: { type: 'LineString', coordinates: e.coords } });
  }
  const totalKm = legs.reduce((a, l) => a + l.km, 0);
  const xfr = Math.max(0, legs.length - 1);
  setHighlight(feats, null);
  map.fitBounds(featsToBounds(feats), { padding: 80, pitch: Math.min(map.getPitch(), 40), duration: 1400 });
  $('routeSum').innerHTML = '<b>' + dispName(A) + '</b> → <b>' + dispName(B) + '</b><br>' + totalKm.toFixed(0) + ' km · ' + xfr + ' ' + T().transfers + ' · ' + legs.length + ' ' + T().line;
  $('routeLegs').innerHTML = legs.map((l, i) =>
    '<div class="leg" data-i="' + i + '"><span class="bar" style="color:' + l.color + ';background:' + l.color + '"></span>' +
    '<span class="nm">' + l.line + '</span><span class="ds">' + dispName(l.from) + '→' + dispName(l.to) + ' · ' + l.stops + T().stops + '</span></div>').join('');
  $('routeRes').style.display = 'block';
  $('routeLegs').querySelectorAll('.leg').forEach(el => el.addEventListener('click', () => {
    const l = legs[+el.dataset.i];
    const fs = segFC.features.filter(f => f.properties.line === l.line);
    if (fs.length) map.fitBounds(featsToBounds(fs), { padding: 80, duration: 1000 });
  }));
  closeDetail();
}

/* ---------------- 类型过滤 / 设置 ---------------- */
function buildKindRow() {
  /* chip 初始态必须跟随 selKind:切换语言重建时若一律写死 on,会与真实过滤状态脱钩
     (用户已关掉的类型视觉上重新变亮,首次点击行为反向) */
  $('kindRow').innerHTML = KINDS.map(k => '<button class="chip' + (selKind[k] ? ' on' : '') + '" data-kind="' + k + '">' + (KIND_I18N[k][lang]) + '</button>').join('');
  $('kindRow').querySelectorAll('.chip').forEach(c => c.addEventListener('click', () => {
    const k = c.dataset.kind;
    selKind[k] = !selKind[k];
    c.classList.toggle('on', selKind[k]);
    applyKindFilter();
  }));
}
function applyKindFilter() {
  if (!map.getLayer('segs')) return;
  const on = KINDS.filter(k => selKind[k]);
  const f = on.length === KINDS.length ? null : ['in', ['get', 'kind'], ['literal', on]];
  map.setFilter('segs', f); map.setFilter('segs-glow', f);
}
$('swLabel').addEventListener('click', function () { this.classList.toggle('on'); map.setLayoutProperty('stas-label', 'visibility', this.classList.contains('on') ? 'visible' : 'none'); });
$('swGlow').addEventListener('click', function () { this.classList.toggle('on'); map.setLayoutProperty('segs-glow', 'visibility', this.classList.contains('on') ? 'visible' : 'none'); });
$('swSta').addEventListener('click', function () { this.classList.toggle('on'); map.setLayoutProperty('stas', 'visibility', this.classList.contains('on') ? 'visible' : 'none'); });
$('swBadge').addEventListener('click', function () { this.classList.toggle('on'); applyBadgeVisible(this.classList.contains('on')); });
$('m3dX').addEventListener('click', () => M3D.closeViewer());
$('m3dMask').addEventListener('click', () => M3D.closeViewer());
  /* 车站轮廓开关:默认开,选择持久化(mjr3d_showfp) */
  let fpEnabled = localStorage.getItem('mjr3d_showfp') !== '0';
  $('swFp').classList.toggle('on', fpEnabled);
  function fpVisible(on) {
    if (!map) return;
    ['fp-fill', 'fp-line'].forEach(function (id) { if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none'); });
  }
  $('swFp').addEventListener('click', function () {
    fpEnabled = !fpEnabled;
    this.classList.toggle('on', fpEnabled);
    localStorage.setItem('mjr3d_showfp', fpEnabled ? '1' : '0');
    fpVisible(fpEnabled);
    if (fpEnabled && !detailWanted) fetchStationDetailData(); /* 站房数据懒加载:低倍率下打开开关时即刻建源 */
  });
  /* 出入口开关:默认开,选择持久化(mjr3d_showent) */
  let entEnabled = localStorage.getItem('mjr3d_showent') !== '0';
  $('swEnt').classList.toggle('on', entEnabled);
  function entVisible(on) {
    if (!map) return;
    if (map.getLayer('ent')) map.setLayoutProperty('ent', 'visibility', on ? 'visible' : 'none');
  }
  $('swEnt').addEventListener('click', function () {
    entEnabled = !entEnabled;
    this.classList.toggle('on', entEnabled);
    localStorage.setItem('mjr3d_showent', entEnabled ? '1' : '0');
    entVisible(entEnabled);
    if (entEnabled && !detailWanted) fetchStationDetailData(); /* 出入口数据懒加载:同上 */
  });
$('swBase').addEventListener('click', function () { this.classList.toggle('on'); applyBaseVisibility(); });
/* 详细股道开关(互斥模式): 开启 = 显示 ORM 全量股道并隐藏原有简易轨道层(segs/segs-glow);
   关闭 = 隐藏 ORM,恢复简易轨道层(光晕层跟随 swGlow 开关)。仅切换图层显示,其余一切不变。
   默认关(低配设备/手机默认关,按需加载),选择持久化(mjr3d_showorm)。
   手机端实测开 ORM 城市空闲堆 387–453MB、长任务 11.0s(关 ORM 380MB、4.3s),默认关,
   用户手动开启后仍按 '1' 持久化生效 */
const _ormPref = localStorage.getItem('mjr3d_showorm');
let ormEnabled = (PERF_LOW || IS_MOBILE) ? (_ormPref === '1') : (_ormPref !== '0');
$('swOrm').classList.toggle('on', ormEnabled);
function applyTrackMode() {
  if (!map) return;
  /* orm 开启但数据未加载完成(懒加载下载中)时保留简易轨道层,避免「轨道凭空消失」;
     数据到位 → addOrmLayer → applyTrackMode 再切换 */
  const ormOn = ormEnabled && ormLoaded;
  if (map.getLayer('segs')) map.setLayoutProperty('segs', 'visibility', ormOn ? 'none' : 'visible');
  if (map.getLayer('segs-glow')) map.setLayoutProperty('segs-glow', 'visibility', ormOn ? 'none' : ($('swGlow').classList.contains('on') ? 'visible' : 'none'));
  ['orm0', 'orm1'].forEach(id => { if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', ormOn ? 'visible' : 'none'); });
}
applyTrackMode();
$('swOrm').addEventListener('click', function () {
  ormEnabled = !ormEnabled;
  this.classList.toggle('on', ormEnabled);
  localStorage.setItem('mjr3d_showorm', ormEnabled ? '1' : '0');
  applyTrackMode();
  if (ormEnabled && !ormLoaded) fetchOrmTracks(); /* 低配设备首次开启时按需拉取 */
  if (ormEnabled) fetchPlatTrackIndex();
  else { PLATTRACK = null; platTrackP = null; } /* 关闭不留索引开销(内存释放,重开走 IDB 缓存) */
  window.__t3dLegInvalidate(); /* 详细股道开/关:腿缓存整体惰性失效,切换帧原子重算 */
});
$('swTrail').addEventListener('click', function () { this.classList.toggle('on'); });
/* 实时延误:默认开。关 = 停拉取并立即恢复全部正点;开 = 立即拉取 */
$('swDelay').classList.toggle('on', delayOn);
$('swDelay').addEventListener('click', function () {
  delayOn = !delayOn; this.classList.toggle('on', delayOn);
  localStorage.setItem('mjr3d_delay', delayOn ? '1' : '0');
  if (delayOn) { delayStart(); }
  else { if (delayTimer) { clearInterval(delayTimer); delayTimer = null; } delayClear(); }
  delayUiNote();
});
/* EXP train3d 主开关:关=不加载任何 3D 资源(未加载时零请求;已加载经 __t3dOff 淡出+恢复 base maxZoom),
   2D 图标照常;开=按需懒加载(仍受缩放门限约束)。持久化 mjr3d_t3d */
function applyT3dMaster() {
  window.__t3dOff = !t3dMasterOn;
  if (t3dMasterOn && window.__mjr3d && window.__mjr3d.map) {
    try { if (window.__mjr3d.map().getZoom() >= window.__mjr3d.map().getMaxZoom() - 2) t3dEnsure(); } catch (e) {}
  }
  try { if (window.__T3D) window.__T3D.wake(); } catch (e) {}
}
$('swT3d').classList.toggle('on', t3dMasterOn);
$('swT3d').addEventListener('click', function () {
  t3dMasterOn = !t3dMasterOn;
  this.classList.toggle('on', t3dMasterOn);
  localStorage.setItem('mjr3d_t3d', t3dMasterOn ? '1' : '0');
  /* 手动开启=强制尝试:绕过能力门与安全阀(用户明确意愿优先);关闭=淡出回 2D */
  if (t3dMasterOn) t3dAttempt(true); else applyT3dMaster();
});
applyT3dMaster(); /* 启动即应用持久化状态:关=__t3dOff 且永不 import */
/* 性能改善(默认关):低倍率分层显示 + 淡入淡出。开启 = 低缩放只渲染新干线/特急。
   开关切换后等级门重新求值,差额部分走已有的 alpha 过渡淡入/淡出,不会突兀。 */
$('swPerf').classList.toggle('on', perfLod);
$('swPerf').addEventListener('click', function () {
  perfLod = !perfLod;
  this.classList.toggle('on', perfLod);
  localStorage.setItem('mjr3d_perflod', perfLod ? '1' : '0');
  viewDirty = true;            /* 暂停态也要重建顶点,让等级变化立刻生效 */
  if (map) map.triggerRepaint();
});
/* 列车悬浮提示:桌面端默认开,移动端默认关 */
let tipEnabled = (() => {
  const saved = localStorage.getItem('mjr3d_tip');
  if (saved !== null) return saved === '1';
  return window.matchMedia('(hover: hover) and (pointer: fine)').matches;
})();
$('swTip').classList.toggle('on', tipEnabled);
$('swTip').addEventListener('click', function () {
  tipEnabled = !tipEnabled;
  this.classList.toggle('on', tipEnabled);
  localStorage.setItem('mjr3d_tip', tipEnabled ? '1' : '0');
  if (!tipEnabled) tipEl.classList.remove('show');
});
/* 列车显示模式(3D/图标/可爱)切换 + 图标集选择 */
function syncIconSetRow() {
  /* 图标集选择仅对"图标"模式生效;3D/可爱模式隐藏该行 */
  const row = $('iconSetRow');
  if (row) row.style.display = trainMode === 'icon' ? '' : 'none';
  const h = $('tIconSet');
  if (h) h.style.display = trainMode === 'icon' ? '' : 'none';
}
document.querySelectorAll('#trainModeRow .chip').forEach(c => {
  c.classList.toggle('on', c.dataset.mode === trainMode);
  c.addEventListener('click', () => {
    trainMode = c.dataset.mode;
    localStorage.setItem('mjr3d_trainmode', trainMode);
    document.querySelectorAll('#trainModeRow .chip').forEach(x => x.classList.toggle('on', x === c));
    switchAtlas(activeAtlasKey()); /* 切换生效图集(可爱=可爱图集;图标=所选图标集;3D=默认) */
    ensureAtlas(activeAtlasKey()); /* 非默认图集懒加载:未就绪先降级默认,就绪回调自动切回 */
    syncIconSetRow();
  });
});
document.querySelectorAll('#iconSetRow .chip').forEach(c => {
  c.classList.toggle('on', c.dataset.set === iconSet);
  c.addEventListener('click', () => {
    iconSet = c.dataset.set;
    localStorage.setItem('mjr3d_iconset', iconSet);
    document.querySelectorAll('#iconSetRow .chip').forEach(x => x.classList.toggle('on', x === c));
    switchAtlas(activeAtlasKey());
    ensureAtlas(activeAtlasKey());
  });
});
syncIconSetRow();/* 异常(游离)车辆检测 + 一键复制 */
const OFF_RAIL_KM = 3;
function distToRail(c) {
  const gx = Math.floor(c[0] / GRID), gy = Math.floor(c[1] / GRID);
  const lat0 = c[1] * Math.PI / 180;
  let bestD = 1e18;
  for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
    const segs = segGrid.get((gx + dx) * 100000 + (gy + dy));
    if (!segs) continue;
    for (const [a, b] of segs) {
      const ax = (a[0] - c[0]) * Math.cos(lat0) * 111.32, ay = (a[1] - c[1]) * 110.57;
      const bx = (b[0] - c[0]) * Math.cos(lat0) * 111.32, by = (b[1] - c[1]) * 110.57;
      const r = distToSegmentProj(0, 0, ax, ay, bx, by);
      if (r.d < bestD) bestD = r.d;
    }
  }
  return bestD;
}
function collectOffRail(M) {
  const out = [];
  for (const t of tripList) {
    if (t.bad) continue;
    const M2 = windowShift(t, M);
    if (M2 < t.w0 || M2 > t.w1) continue;
    if (!tripRunsAtM(t, M2)) continue;   /* 运転日互斥:非本服务日开行的延伸/基本记录不算异常 */
    const p = trainPosition(t, M);
    if (!p) continue;
    const d = distToRail([p[0], p[1]]);
    if (d > OFF_RAIL_KM) {
      let ni = 0; while (ni < t.N - 1 && M > t.arr[ni + 1]) ni++;
      out.push({ trip: t.t || '', line: p[3] || (t.lines && t.lines[0]) || '', from: t.jas[0], to: t.jas[t.N - 1], lng: p[0].toFixed(4), lat: p[1].toFixed(4), dist: d.toFixed(1), kmh: Math.round(p[5] || 0), next: t.jas[ni + 1] });
    }
  }
  return out;
}
$('swCopyBad').addEventListener('click', () => {
  const M = paused ? Math.round((simEpoch - simDateBase()) / 60000) : curMin();
  const bad = collectOffRail(M);
  if (!bad.length) { toast('✓ 当前无异常车辆 (距轨道 >' + OFF_RAIL_KM + 'km)'); return; }
  const txt = bad.map(b => `[游离] #${b.trip} ${b.line} ${b.from}→${b.to} pos(${b.lng},${b.lat}) 距轨${b.dist}km ${b.kmh}km/h 下一站${b.next}`).join('\n');
  const s = `异常车辆 ${bad.length} 辆 (距轨道 >${OFF_RAIL_KM}km) @ M=${M}:\n${txt}`;
  const done = () => toast(`✓ 已复制 ${bad.length} 辆异常车辆`);
  const fallbackCopy = (txt) => { const ta = document.createElement('textarea'); ta.value = txt; ta.style.position = 'fixed'; ta.style.opacity = '0'; document.body.appendChild(ta); ta.select(); try { document.execCommand('copy'); } catch (e) {} ta.remove(); };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(s).then(done).catch(() => { fallbackCopy(s); done(); });
  } else { fallbackCopy(s); done(); }
});
/* 语言切换(设置面板chips) */
document.querySelectorAll('#langRow .chip').forEach(c => c.addEventListener('click', () => {
  lang = c.dataset.lang; localStorage.setItem('mjr3d_lang', lang);
  document.querySelectorAll('#langRow .chip').forEach(x => x.classList.toggle('on', x === c));
  applyLang(); stateHash();
}));
function syncSideBtn() { $('btnSide').innerHTML = sideEl.classList.contains('collapsed') ? ICO.menu : ICO.close; }
/* 菜单面板 morph —— 与时间胶囊同一套弹簧语言:
   壳(整叠玻璃卡)以菜单按钮为水平锚点做 scale+位移+透明度;
   内部分段控件与各分组卡错峰浮现(capIn 同款:透明度 + 位移 + 2px 模糊消解);
   收起 = 展开的时间反向:卡片按倒序错峰退场,壳延迟到与最后一张卡片同时收拢回按钮,
   进出共用同一条弹簧曲线 —— 从哪来回哪去,来去动效互为镜像。 */
(function () {
  if (!sideEl) return;
  const btn = $('btnSide');
  const RM = window.matchMedia('(prefers-reduced-motion: reduce)');
  const SPRING_OUT = 'linear(0,.0598,.1976,.3654,.5321,.68,.8007,.8924,.9573,.9996,1.0241,1.0356,1.0384,1.0358,1.0304,1.0239,1.0175,1.0119,1.0074,1.0039,1.0015,.9999,.999,.9986,.9985,.9986,.9989,.9991,.9993,.9996,1)';
  const BEZ_OUT = 'cubic-bezier(.22,1.12,.36,1)';
  const SMOOTH = 'cubic-bezier(.16,1,.3,1)';
  const DUR_OUT = 460, CARD_DUR = 340, CARD_STEP = 45;
  const supportsLinear = !!(window.CSS && CSS.supports && CSS.supports('transition-timing-function', 'linear(0,1)'));
  const easeOut = () => supportsLinear ? SPRING_OUT : BEZ_OUT;
  const CARD_IN  = [{ opacity:0, transform:'translateY(9px) scale(.985)', filter:'blur(2.5px)' },
                    { opacity:1, transform:'none', filter:'blur(0)' }];
  /* 卡片退场 = 进场帧的精确反向(同一弹簧语言、同一方向、同一模糊),实现"从哪来回哪去" */
  const CARD_OUT = [{ opacity:1, transform:'none', filter:'blur(0)' },
                    { opacity:0, transform:'translateY(9px) scale(.985)', filter:'blur(2.5px)' }];
  let anims = [];

  function cancelAll() { anims.forEach(a => { try { a.cancel(); } catch (e) {} }); anims = []; }
  /* 所有动画自然落定后摘掉 morphing,让纯 CSS 接管终态(关键帧末值与 CSS 终值一致,无跳变) */
  function settle(after) {
    Promise.all(anims.map(a => a.finished.catch(() => {}))).then(() => {
      if (after) after();
      cancelAll();
      requestAnimationFrame(() => requestAnimationFrame(() => {
        sideEl.classList.remove('morphing');
      }));
    });
  }
  /* 锚点:水平方向对准菜单按钮中心,垂直方向取面板底边 —— 面板从按钮那一侧长出来。
     只算水平是因为按钮在屏幕底部、面板在顶部,若垂直锚点也取按钮中心(距面板顶 ~700px),
     0.045 的缩放会让顶边位移 30px+,变成"甩上来"而不是"长出来"。 */
  function setOrigin() {
    if (!btn) return;
    const p = sideEl.getBoundingClientRect(), b = btn.getBoundingClientRect();
    if (b.width < 1) return;      /* 按钮被时间胶囊挤成 0 宽时不更新,沿用上次锚点 */
    sideEl.style.setProperty('--side-ox', Math.round(b.left + b.width / 2 - p.left) + 'px');
  }
  /* 参与错峰的卡片:分段控件 + 各分组卡(跳过 display:none 的空区块,否则白占 stagger 序号) */
  function cards() {
    const out = [], t = document.getElementById('sideTabs');
    if (t) out.push(t);
    sideEl.querySelectorAll('.sec').forEach(el => {
      if (getComputedStyle(el).display !== 'none') out.push(el);
    });
    return out;
  }

  function open() {
    cancelAll();
    sideEl.style.opacity = ''; sideEl.style.visibility = '';  /* 清掉上次关闭锁死的inline style */
    sideEl.classList.add('morphing');      /* 必须先挂:关掉 visibility 的 .26s 延迟 */
    sideEl.classList.remove('leaving', 'collapsed');
    setOrigin(); syncSideBtn();
    if (RM.matches || !sideEl.animate) { sideEl.classList.remove('morphing'); return; }
    anims.push(sideEl.animate([
      { opacity:0, transform:'translateY(14px) scale(.955)' },
      { opacity:1, transform:'translateY(0) scale(1)' },
    ], { duration:DUR_OUT, easing:easeOut(), fill:'both' }));
    cards().forEach((c, i) => anims.push(c.animate(CARD_IN,
      { duration:CARD_DUR, delay:i * CARD_STEP, easing:SMOOTH, fill:'both' })));
    settle();
  }
  /* 关闭 = 打开的时间反向:卡片按倒序错峰退场(最后出现的先消失,方向和模糊与进场互为镜像),
     壳用同一条弹簧曲线收拢回菜单按钮锚点,并延迟到与最后一张卡片同时落定 —— 从哪来回哪去。 */
  function close() {
    cancelAll();
    if (RM.matches || !sideEl.animate) {
      sideEl.classList.remove('leaving'); sideEl.classList.add('collapsed'); syncSideBtn(); return;
    }
    const cs = cards();
    const shellDelay = Math.max(0, (cs.length - 1) * CARD_STEP + CARD_DUR - DUR_OUT);
    sideEl.classList.add('morphing', 'leaving'); setOrigin(); syncSideBtn();
    cs.forEach((c, i) => anims.push(c.animate(CARD_OUT,
      { duration:CARD_DUR, delay:(cs.length - 1 - i) * CARD_STEP, easing:SMOOTH, fill:'both' })));
    anims.push(sideEl.animate([
      { opacity:1, transform:'translateY(0) scale(1)' },
      { opacity:0, transform:'translateY(14px) scale(.955)' },
    ], { duration:DUR_OUT, delay:shellDelay, easing:easeOut(), fill:'both' }));
    settle(() => {
      sideEl.classList.add('collapsed'); sideEl.classList.remove('leaving'); syncSideBtn();
      /* Safari 上 WAAPI→CSS 交接会闪一帧,用 inline style 锁死终态彻底规避 */
      sideEl.style.opacity = '0'; sideEl.style.visibility = 'hidden';
    });
  }
  /* 唯一开关入口:按钮点击、打开详情卡自动收起、搜索面板关闭后恢复,都走这一条路径 */
  window.__sideSet = function (wantOpen) {
    const isOpen = !sideEl.classList.contains('collapsed');
    if (wantOpen === isOpen) return;
    if (wantOpen) open(); else close();
  };
  if (btn) btn.addEventListener('click', () => window.__sideSet(sideEl.classList.contains('collapsed')));
})();
/* 液态玻璃改版:移动端首屏默认收起侧栏,呈现全屏沉浸地图;桌面端保持展开 */
if (window.innerWidth <= 640) sideEl.classList.add('collapsed');
syncSideBtn();
/* 工具面板 Tab */
function showTab(tab, focusSearch) {
  document.querySelectorAll('#sideTabs .stab').forEach(b => b.classList.toggle('on', b.dataset.tab === tab));
  document.querySelectorAll('#sideBody .stab-sec').forEach(s => s.classList.toggle('on', s.dataset.tab === tab));
  if (focusSearch && tab === 'search') setTimeout(() => { searchEl.focus(); }, 60);
}
document.querySelectorAll('#sideTabs .stab').forEach(b => b.addEventListener('click', () => {
  /* 恢复菜单:同样走 __sideSet,与按钮点击共用一条锚点弹簧路径 */
  if (window.__sideSet) window.__sideSet(true);
  else if (sideEl.classList.contains('collapsed')) { sideEl.classList.remove('collapsed'); syncSideBtn(); }
  showTab(b.dataset.tab);
}));
function openSearchPanel(open) {
  const mask = $('searchMask'), panel = $('searchPanel');
  if (!mask || !panel) return;
  mask.classList.toggle('open', open);
  panel.classList.toggle('open', open);
  if (open) { setTimeout(() => searchEl.focus(), 140); }
  else { searchEl.value = ''; sugEl.style.display = 'none'; sugIdx = -1; const cl = $('spClear'); if (cl) cl.classList.remove('show'); searchEl.blur(); }
}
$('btnSearch').addEventListener('click', () => {
  openSearchPanel(!$('searchPanel').classList.contains('open'));
});
$('searchMask').addEventListener('click', () => openSearchPanel(false));
$('spClear').addEventListener('click', () => { searchEl.value = ''; searchEl.dispatchEvent(new Event('input')); searchEl.focus(); });
searchEl.addEventListener('input', () => { const cl = $('spClear'); if (cl) cl.classList.toggle('show', !!searchEl.value); });
showTab('route');
// 主题：dark / light / auto(跟随系统)
const mq = window.matchMedia('(prefers-color-scheme: light)');
function applyThemeMode() {
  let mode = localStorage.getItem('mjr3d_theme') || 'auto';
  const resolved = (mode === 'auto') ? (mq.matches ? 'light' : 'dark') : mode;
  document.documentElement.setAttribute('data-theme', resolved);
  document.querySelectorAll('#themeRow .chip').forEach(c => c.classList.toggle('on', c.dataset.theme === mode));
  applyThemeBrand(resolved);
  /* 配线图双变体：切主题时换 .dk.svg / .svg；先预载新变体再换 src，避免闪白/闪空 */
  document.querySelectorAll('img.gd-td-img').forEach(im => {
    const ns = im.src.replace(/(\.dk)?\.svg(\?.*)?$/, (resolved === 'dark' ? '.dk.svg' : '.svg') + '$2');
    if (ns === im.src) return;
    const pre = new Image();
    pre.onload = () => { im.src = ns; };
    pre.onerror = () => {};              /* 新变体缺失时保留旧图，不闪空 */
    pre.src = ns;
  });
  if (map) applyBaseVisibility(); /* 深浅两套 OFM 图层随主题互斥显隐 */
  applyStationDotTheme(); /* 站点圆环色随主题换常亮/提亮变体(深浅底图均可辨) */
  /* 信息板（列表 tab）：主题切换立即原地重渲染，让运营商主题色按深浅归一化重新取值（同语言切换的处理） */
  try { if (sheetTab === 'tabList' && sheetStation && $('sheet').classList.contains('open')) renderStationBody(); } catch (e) {}
}
// 深色模式使用深色版 logo / 标签页图标（浅色模式用浅色版）
// 注：apple-touch-icon / icon-192 / icon-512 属应用图标（iOS 主屏 / Android），
//     固定使用深色版，不随主题切换。
function applyThemeBrand(t) {
  const d = t === 'dark';
  const bi = document.querySelector('#brand .lg img');
  if (bi) bi.src = d ? 'https://jr-static.suki.ing/logo-dark.png' : 'https://jr-static.suki.ing/logo.png';
  const f64 = $('fav64');
  if (f64) f64.href = d ? 'https://jr-static.suki.ing/favicon-dark.png' : 'https://jr-static.suki.ing/favicon.png';
}
document.querySelectorAll('#themeRow .chip').forEach(c => c.addEventListener('click', () => {
  localStorage.setItem('mjr3d_theme', c.dataset.theme); applyThemeMode(); stateHash();
}));
mq.addEventListener('change', applyThemeMode);
applyThemeMode();
/* 底图源切换 */
document.querySelectorAll('#baseSrcRow .chip').forEach(c => c.addEventListener('click', () => setBasemap(c.dataset.base)));
/* 视角切换:桌面右上角快捷键;手机端双指推屏(设置面板不再重复入口) */
{ const qv = $('btnView3d'); if (qv) qv.addEventListener('click', () => setView3d(!view3d, true)); }
syncViewUi();
$('brand').addEventListener('click', () => map.flyTo({ center: [137.2, 36.8], zoom: 3.4, pitch: 0, bearing:0, duration: 1500 }));
$('brand').addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('brand').click(); } });
document.addEventListener('keydown', e => {
  if (e.target.tagName === 'INPUT') { if (e.key === 'Escape') e.target.blur(); return; }
  if (e.code === 'Space' && dataReady) { e.preventDefault(); if (paused) doResume(); else doPause(); }
  if (e.key === 'Escape') { stopFollow(); closeDetail(); sugEl.style.display = 'none'; clearHighlight(); $('routeRes').style.display = 'none'; openSearchPanel(false); }
});

/* ---------------- i18n 应用 ---------------- */
function applyLang() {
  const t = T();
  document.documentElement.lang = lang === 'zh' ? 'zh-Hans' : lang;
  $('brandT').textContent = t.title;
  if ($('tLive')) $('tLive').textContent = t.live;
  $('tRoute').textContent = t.routeT; $('tFilter').textContent = t.filterT;
  $('tLegend').textContent = t.legendT; $('tDay').textContent = t.dayT; $('tSet').textContent = t.setT;
  $('tData').textContent = t.dataT; $('tHelp').textContent = t.helpT; if ($('tAbout')) $('tAbout').textContent = t.aboutT;
  $('tabRouteLb').textContent = t.tabRoute; $('tabLegendLb').textContent = t.legendT; $('tabSetLb').textContent = t.setT;
  if ($('tabGuide')) $('tabGuide').textContent = t.tabGuide;
  if ($('shBell')) muSetBell(muOpen);
  if ($('muTitleTxt')) $('muTitleTxt').textContent = t.muT;
  if ($('muPlay')) muPlayIcoSet(muAudio ? muAudio.paused : true); /* 语言切换同步播放按钮 aria */
  if ($('muCount')) muSetCount(muCountN);
  if (muOpen && $('muLines')) {
    $('muLines').querySelectorAll('.mu-chip').forEach(b => {
      const i = parseInt(b.dataset.i, 10);
      if (i === -2 && b.firstChild) b.firstChild.nodeValue = t.muAll;
      else if (i === -1 && b.firstChild) b.firstChild.nodeValue = t.muOther;
    });
  }
  if ($('muAuto')) { $('muAuto').title = t.muAuto; $('muAuto').setAttribute('aria-label', t.muAuto); }
  if ($('muAutoTxt')) $('muAutoTxt').textContent = t.muAuto;
  if ($('muPrev')) { $('muPrev').title = t.muPrev; $('muPrev').setAttribute('aria-label', t.muPrev); }
  if ($('muNext')) { $('muNext').title = t.muNext; $('muNext').setAttribute('aria-label', t.muNext); }
  if ($('muScrub')) $('muScrub').setAttribute('aria-label', t.muSeek);
  document.querySelectorAll('#muList .mu-void').forEach(el => { el.textContent = t.muNoAudio; });
  if (muErr && $('muPPlat')) $('muPPlat').textContent = t.muPlayFail;
  $('bLiveLb').textContent = t.badgeLive; $('bCountLb').textContent = t.badgeToday;
  searchEl.placeholder = t.searchPh;
  $('rFrom').placeholder = t.routeFrom; $('rTo').placeholder = t.routeTo;
  $('dayAuto').textContent = t.dayAuto;
  $('tSw1').textContent = t.sw1; $('tSw2').textContent = t.sw2; $('tSw3').textContent = t.sw3; $('tSw4').textContent = t.sw4; $('tSw5').textContent = t.sw5; $('tSw6').textContent = t.sw6; $('tSw7').textContent = t.sw7; $('tSw8').textContent = t.sw8; $('tSw9').textContent = t.sw9;
  if ($('tSw11')) $('tSw11').textContent = t.sw11; if ($('tSw11Note')) $('tSw11Note').textContent = t.sw11Note;
  if ($('tSw12')) $('tSw12').textContent = t.sw12;
  if ($('tSw14')) { $('tSw14').textContent = t.sw14; delayUiNote(); }
  if ($('tSw13')) { $('tSw13').textContent = t.sw13; }
  if ($('tM3dVpL')) {
    $('tM3dVpL').textContent = t.m3dVpL; $('tM3dMdL').textContent = t.m3dMdL;
    const vr = $('m3dViewRow'), mr = $('m3dModeRow');
    if (vr) vr.querySelectorAll('[data-vp]').forEach((b, i) => b.textContent = t.m3dVp[i]);
    if (mr) { const a = mr.querySelector('#m3dAll'); if (a) a.textContent = t.m3dMdAll; const au = mr.querySelector('#m3dAuto'); if (au) au.textContent = t.m3dMdAuto; }
  }
  $('tMode').textContent = t.modeT; $('tMode3d').textContent = t.mode3d; $('tModeIcon').textContent = t.modeIcon; if ($('tModeCute')) $('tModeCute').textContent = t.modeCute;
  if ($('tIconSet')) $('tIconSet').textContent = t.iconSetT;
  if ($('iSetDefault')) $('iSetDefault').textContent = t.iSetDefault;
  if ($('iSetVector')) $('iSetVector').textContent = t.iSetVector;
  $('tBase').textContent = t.baseT;
  if ($('bOfm')) $('bOfm').textContent = t.bOfm;
  $('bPale').textContent = t.bPale; $('bStd').textContent = t.bStd; $('bSat').textContent = t.bSat;
  if ($('vTilt')) $('vTilt').textContent = t.vTilt;
  { const qv = $('btnView3d'); if (qv) { qv.setAttribute('aria-label', t.vTilt); qv.setAttribute('title', t.vTilt); } }
  $('tD4').textContent = t.d4; $('tD5').textContent = t.d5; $('tD6').textContent = t.d6;
  $('cNow').textContent = t.now;
  updateFootNote();
  $('lTitle').textContent = t.title;
  $('lRetry').innerHTML = ICO.retry + ' ' + t.retry;
  buildKindRow();
  buildLegend();
  buildHelp();
  buildAbout();
  document.querySelectorAll('#dayRow .chip').forEach(c => { if (c.dataset.day !== 'auto') c.textContent = DAY_LABEL[+c.dataset.day][lang]; });
  document.querySelectorAll('#langRow .chip').forEach(x => x.classList.toggle('on', x.dataset.lang === lang));
  if (dataReady) setStatus(liveOn ? '' : t.goLive);
  if ($('panelGuide') && !$('panelGuide').hidden) { _guideKey = null; renderGuideTab(); }
  if (window.__tourApi) window.__tourApi.refresh();   /* 引导展开中切换语言时实时刷新文案 */
  /* 信息板（列表 tab）：语言切换立即原地重渲染，无闪屏；其他 tab 不受影响 */
  try { if (sheetTab === 'tabList' && sheetStation && $('sheet').classList.contains('open')) renderStationBody(); } catch (e) {}
}
function buildLegend() {
  $('legendBox').innerHTML =
    '<div class="legrow"><span class="dot" style="color:#2ecc71"></span><span class="nm">' + ({zh:'新干线', ja:'新幹線', en:'Shinkansen'}[lang]) + '</span><span class="ds">Nozomi / Hayabusa…</span></div>' +
    '<div class="legrow"><span class="dot" style="color:#ff5a5a"></span><span class="nm">' + ({zh:'特急', ja:'特急', en:'Limited express'}[lang]) + '</span><span class="ds">特</span></div>' +
    '<div class="legrow"><span class="dot" style="color:#ffb340"></span><span class="nm">' + ({zh:'急行 / 快速', ja:'急行 / 快速', en:'Express / Rapid'}[lang]) + '</span><span class="ds">急 / 快</span></div>' +
    '<div class="legrow"><span class="dot" style="color:#9aa5b5"></span><span class="nm">' + ({zh:'通勤 / 区間 / 準急', ja:'通勤 / 区間 / 準急', en:'Commuter / Section'}[lang]) + '</span><span class="ds">区 / 準</span></div>' +
    '<div class="legrow"><span class="dot" style="color:#4f8ef7"></span><span class="nm">' + ({zh:'各停 / 普通', ja:'各停 / 普通', en:'Local'}[lang]) + '</span><span class="ds">各 / 普</span></div>' +
    '<div class="legrow"><span class="dot" style="color:#9aa5b5"></span><span class="nm">' + ({zh:'详细股道(OSM 全量轨道)', ja:'詳細軌道(OSM 全軌道)', en:'Detailed tracks (OSM)'}[lang]) + '</span><span class="ds">' + ({zh:'按线路色', ja:'路線色', en:'line color'}[lang]) + '</span></div>' +
    '<div class="legrow"><span class="dot" style="color:#6ee7f7"></span><span class="nm">' + T().legendNote + '</span><span class="ds"></span></div>';
}
function buildHelp() {
  const t = T();
  const extra = { zh: '部分郊区线路暂无精细轨道数据,列车沿直线插值', ja: '一部の郊外路線には軌道データがなく直線補間', en: 'Some rural lines have no track geometry — straight-line interpolation' }[lang];
  const short = { zh: '快捷键：空格 播放/暂停 · ↑↓ + Enter 选择搜索项 · Esc 关闭', ja: 'ショートカット：Space 再生/一時停止 · ↑↓ + Enter 検索選択 · Esc 閉じる', en: 'Shortcuts: Space play/pause · ↑↓ + Enter pick result · Esc close' }[lang];
  $('helpBox').innerHTML = '<p>' + t.h1 + '</p><p>' + t.h2 + '</p><p>' + t.h3 + '</p><p>' + t.h4 + '</p><p>' + t.h5 + '</p><p>' + t.h6 + '</p><p>' + short + '</p><p>' + extra + '</p>';
}
function buildAbout() {
  const t = T();
  const lnk = { zh: '线路一览', ja: '路線一覧', en: 'All lines' }[lang];
  const stn = { zh: '车站一览', ja: '駅一覧', en: 'All stations' }[lang];
  $('aboutBox').innerHTML =
    '<p>' + t.about1 + '</p>' +
    '<p>' + t.about2 + '</p>' +
    '<p>' + t.about5 + '</p>' +
    '<p>' + t.about6 +
      '<a href="lines/" rel="noopener">' + lnk + '</a> · ' +
      '<a href="stations/" rel="noopener">' + stn + '</a></p>' +
    '<p>' + t.about3 + '</p>' +
    '<p>' + t.about7 + '</p>' +
    '<p><a href="privacy.html" rel="noopener">' + t.about4 + ' ↗</a></p>' +
    '<p><a href="javascript:void(0)" id="tourReplayLink">' + t.tour.replay + '</a></p>';
}

/* ---------------- 启动 ---------------- */
urlState = parseHashState();
if (urlState) {
  if (urlState.l && I18N[urlState.l]) { lang = urlState.l; localStorage.setItem('mjr3d_lang', lang); }
  if (urlState.m) { localStorage.setItem('mjr3d_theme', urlState.m); applyThemeMode(); }
}

initMap();
applyLang();
boot();
window.addEventListener('hashchange', () => {
  if (location.hash === lastWrittenHash) return; /* 本页自己写入的,忽略 */
  urlState = parseHashState();
  if (urlState && urlState.c && map) { try { map.jumpTo({ center: [urlState.c[0], urlState.c[1]], zoom: urlState.z, pitch: urlState.p || 0, bearing: urlState.b || 0 }); } catch (e) {} }
  if (urlState && urlState.s) setBasemap(urlState.s === 'dark' ? 'ofm' : urlState.s);
  if (urlState && (urlState.d === 0 || urlState.d === 1)) setView3d(urlState.d === 1, true);
  else if (urlState && urlState.p !== undefined) setView3d(urlState.p > 25, true);
  if (urlState && dataReady) {
    if (urlState.t === 'line' && urlState.q) { try { highlightLineByCanon(urlState.q); } catch (e) {} }
    else if (urlState.t === 'station' && urlState.q) { try { focusStationByKey(urlState.q); } catch (e) {} }
  }
});
window.__dbg = () => ({ map: !!map, dataReady, tripList: tripList.length, dayBit, svcKey: serviceKeyOf(simNow()), calKey: jstDateParts(simNow()).key, errs: window.__errs, msg: document.getElementById('lMsg').textContent, active: visibleCount, rc: __renderCount, glErr: __glErr, layer: !!(map && map.getLayer('trains-gl')), variant: __lastArgs && __lastArgs.variant, cache: !!idb, glowAutoOff, stIdx: tripsByStation.size, tt: ttState && { mode: ttState.mode, bucket: ttState.bucket, key: ttState.key }, dayReq: ttDayReq && ttDayReq.want, fullLoading: !!ttFullLoading, stCache: stationTripsCache.size, raw: !!ttRaw });
/* 调试钩子:外部(控制台/自动化)获取当前班次表与打开详情。只读,线上零副作用。 */
Object.defineProperty(window, '__tripList', { get: () => tripList, configurable: true });
Object.defineProperty(window, '__showTrainDetail', { get: () => showTrainDetail, configurable: true });
Object.defineProperty(window, '__map', { get: () => map, set: (v) => { map = v; }, configurable: true });
/* 性能改善诊断:等级门状态 / 各等级实际绘制数 / 淡入淡出中的班次数 / 索引规模 */
window.__lod = () => {
  const byG = [0, 0, 0, 0];
  for (let i = 0; i < visibleTrips.length; i++) byG[visibleTrips[i].g]++;
  let mid = 0;
  for (let i = 0; i < fadeList.length; i++) { const a = fadeList[i]._f; if (a > 0.02 && a < 0.98) mid++; }
  return { on: perfLod, z: +map.getZoom().toFixed(2), tierOn: tierOn.slice(), drawn: visibleTrips.length, byG,
           fadeList: fadeList.length, fading: mid, eligible: eligible.length, grid: gridUsed,
           activeNow: activeCountAt(curMin()),
           buckets: dayGrade ? dayGrade.map(a => a.length) : null };
};
window.__bufSample = () => Array.from(bufArr.slice(0, 36).map(x => +x.toFixed(6)));
window.__uni = uni;
window.__shaderMap = trainShaderLayer.shaderMap;
window.__glState = () => ({ glRef, vao, vbo, visibleCount, bufArr });
window.__routeTest = (a, b) => { try { const rt = findRoute(a, b); return rt ? { legs: rt.states.length, km: Math.round(rt.cost) } : null; } catch (e) { return 'ERR ' + e.message; } };
/* ══════════════════════════════════════════════════════════════════════
   M3D:列车真实外型 3D 模型(DokoRail 迁移重做)
   ① 列车详情抽屉「百科」旁「模型」入口 → 全屏查看器(OrbitControls 自由旋转)
   资产:jr-static /models/<车型>/(consist.json + glb + ktx2/textures.bin, DokoRail 同源)
        jr-static /basis/(Basis 转码器)  映射:data/model_map.json {names,lines}
   加载链两条:A) 内嵌材质 glb(tf2-*:GLTFLoader+Meshopt+KTX2,外部 textures.bin 自动解析)
             B) 纯几何 glb(e231/e235 系:外部 ktx2 + maps.json 通道 normal/rough/emissive
                + rough.b 通道镂空 discard + rough.a 通道夜间窗户发光)
   排布:每节车按长轴检测旋转 → 按 consist 车长标定米制 → 底面贴 y=0 → couple 车钩间距接续。
   ══════════════════════════════════════════════════════════════════════ */
const M3D = (() => {
  const MAX_CACHE = 20;
  const LOCAL = location.protocol === 'file:' || ['localhost', '127.0.0.1'].includes(location.hostname);
  const BASE = LOCAL ? '' : 'https://jr-static.suki.ing';
  const u = p => LOCAL ? p.replace(/^\//, '') : BASE + p;
  /* 模型路径映射表(model_map.json):/models/<车型>/consist.json */
  let modelMap = null, mapP = null, avail = null; /* avail: 可用车型目录清单(models/index.json),缺省 null=不过滤 */
  const failedAt = new Map(); /* path → 上次失败时刻(60s 内不重试,防雪崩) */
  /* ── three 懒加载(importmap 已映射 three / three/addons/) ── */
  let THREE = null, GLTFLoaderC = null, KTX2LoaderC = null, OrbitControlsC = null, MeshoptDecoder = null, RoomEnvironmentC = null;
  let libsP = null, ktx2 = null;
  function libs() {
    if (libsP) return libsP;
    libsP = (async () => {
      THREE = await import('three');
      const a = 'three/addons/';
      [GLTFLoaderC, KTX2LoaderC, OrbitControlsC, RoomEnvironmentC] = await Promise.all([
        import(a + 'loaders/GLTFLoader.js'), import(a + 'loaders/KTX2Loader.js'),
        import(a + 'controls/OrbitControls.js'), import(a + 'environments/RoomEnvironment.js')]);
      MeshoptDecoder = (await import(a + 'libs/meshopt_decoder.module.js')).MeshoptDecoder;
      /* KTX2 支持检测:一次性隐藏渲染器(WebGL2);PMREM 环境贴图由各渲染器各自生成(不跨上下文) */
      const boot = new THREE.WebGLRenderer({ antialias: false, powerPreference: 'low-power' });
      ktx2 = new KTX2LoaderC.KTX2Loader().setTranscoderPath(u('/basis/')).detectSupport(boot);
      ktx2.__boot = boot; /* 持有引用防 GC(1×1 canvas 未挂载) */
      return THREE;
    })().catch(e => { libsP = null; pushErrSafe('M3D.libs ' + (e && e.message || e)); throw e; });
    return libsP;
  }
  /* ── 纹理缓存(url|colorSpace → Promise<Texture>),按 URL 去重 ── */
  const texCache = new Map();
  function texGet(url, colorSpace) {
    const key = url + '|' + (colorSpace || '');
    if (texCache.has(key)) return texCache.get(key);
    const p = (async () => {
      const t = await ktx2.loadAsync(url);
      if (colorSpace) t.colorSpace = colorSpace;
      t.anisotropy = 4;
      return t;
    })().catch(e => { texCache.delete(key); throw e; });
    texCache.set(key, p);
    return p;
  }
  /* ── 映射查询:爱称(names) → 途经线路(lines) ── */
  /* 映射 v2:爱称(names) → 单线(lines) → 组合规则(rules)。
     规则字段:exact(线路集合完全相等) / all(全部包含) / none(任一包含即排除) /
     stopsIn(停站全部∈给定站集,用于实体标记被直通污染的线,如山手) /
     firstStopIn(首站∈集合)。顺序敏感:先匹配先得。宁缺毋滥:判不了的回退图标。 */
  function pathOf(t) {
    if (!modelMap) return null;
    let v = null;
    if (t.nm && modelMap.names[t.nm]) v = modelMap.names[t.nm];
    if (!v && t.lines) for (let i = 0; i < t.lines.length; i++) { v = modelMap.lines[t.lines[i]]; if (v) break; }
    if (!v && modelMap.rules && t.lines) {
      const ls = new Set(t.lines);
      outer: for (const r of modelMap.rules) {
        if (r.exact) { if (ls.size !== r.exact.length || !r.exact.every(x => ls.has(x))) continue; }
        if (r.all && !r.all.every(x => ls.has(x))) continue;
        if (r.none && r.none.some(x => ls.has(x))) continue;
        if (r.hasStop && (!t.jas || !r.hasStop.some(s => t.jas.includes(s)))) continue; /* hasStop: 至少一站命中(与 model_map 声明对齐) */
        if (r.stopsIn) {
          if (!t.jas || t.jas.length < 2) continue;
          const ok2 = t.jas.every(s => r.stopsIn.includes(s));
          if (!ok2) continue;
        }
        if (r.firstStopIn && (!t.jas || !r.firstStopIn.includes(t.jas[0]))) continue;
        v = r.model; break outer;
      }
    }
    if (v && avail && !avail.has(v.split('/')[2])) return null; /* 未同步车型:回退,不发 404 */
    return v || null;
  }
  /* ── maps.json 材质注入:镂空(rough.b<at discard) + 夜间窗(rough.a 通道 × nightGlow) ── */
  const nightUniforms = []; /* 全部 nightAmount uniform 对象,setNight 一次驱动 */
  function injectMask(mat, ch, cfg, roughTex) {
    const cutAt = (cfg && cfg.alphaCutout != null) ? cfg.alphaCutout : (ch.cutoutCoverage != null ? ch.cutoutCoverage : null);
    const hasCut = cutAt != null && !!ch.alphaChannel && !!mat.roughnessMap;
    const night = ch.night || null;
    if (!hasCut && !night) return;
    const uni = { cutoutAt: { value: cutAt || 0 }, nightMap: { value: roughTex }, nightGlow: { value: null }, nightAmount: { value: 0 } };
    nightUniforms.push(uni.nightAmount);
    mat.customProgramCacheKey = () => 'm3d-cut' + (hasCut ? ch.alphaChannel : '-') + (night ? '-n' + night.channel : '');
    mat.onBeforeCompile = sh => {
      Object.assign(sh.uniforms, uni);
      if (night) uni.nightGlow.value = new THREE.Color(0xffe0a8).multiplyScalar(14.0);
      /* uniform 声明统一前置(cutout 与 night 任一启用即声明全部,避免 undeclared) */
      mat.toneMapped = night ? false : mat.toneMapped; /* 夜窗 HDR 直出,避免 ACES 压暗 */
      const decl = 'uniform float cutoutAt;' + (night ? ' uniform sampler2D nightMap; uniform vec3 nightGlow; uniform float nightAmount;' : '') + '\nvoid main() {';
      sh.fragmentShader = sh.fragmentShader.replace('void main() {', decl);
      if (night) sh.fragmentShader = sh.fragmentShader
        .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\n\ttotalEmissiveRadiance = mix( totalEmissiveRadiance, nightGlow * texture2D( nightMap, vMapUv ).' + night.channel + ', nightAmount );');
      if (hasCut) sh.fragmentShader = sh.fragmentShader
        .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\n\tif ( texelRoughness.' + ch.alphaChannel + ' < cutoutAt ) discard;');
    };
  }
  /* ── B) 外部贴图材质(e231/e235 系纯几何 glb):MainTex + normal/rough/emissive ── */
  async function extMaterial(base, texName, maps, cfg) {
    const ch = maps[texName] || {};
    const [map, nt, rt, et] = await Promise.all([
      texGet(base + texName, THREE.SRGBColorSpace),
      ch.normal ? texGet(base + ch.normal, '').catch(() => null) : null,
      ch.roughnessMap ? texGet(base + ch.roughnessMap, '').catch(() => null) : null,
      ch.emissive ? texGet(base + ch.emissive, THREE.SRGBColorSpace).catch(() => null) : null]);
    const mat = new THREE.MeshStandardMaterial({
      map, normalMap: nt || null, roughnessMap: rt || null,
      emissiveMap: et || null, emissive: et ? 0xffffff : 0x000000,
      metalness: 0, roughness: rt ? 1 : 0.62, side: THREE.DoubleSide });
    if (ch.normalScale != null) mat.normalScale.setScalar(ch.normalScale);
    injectMask(mat, ch, cfg, rt);
    return mat;
  }
  /* ── 车厢归一化(参考 DokoRail mn):长轴检测旋转 → lengthM 标定 → 底面 y=0 → couple 米制 ── */
  function normalizeCar(gScene, car, lenM) {
    if (car.flip) gScene.rotation.y += Math.PI;
    gScene.updateMatrixWorld(true);
    let box = new THREE.Box3().setFromObject(gScene), size = box.getSize(new THREE.Vector3());
    if (size.x > size.z) gScene.rotation.y += Math.PI / 2; /* 长轴在 X → 转到 Z */
    gScene.updateMatrixWorld(true);
    box = new THREE.Box3().setFromObject(gScene); size = box.getSize(new THREE.Vector3());
    const s = size.z > 1e-6 ? lenM / size.z : 1; /* 标定到真实米制车长 */
    gScene.scale.multiplyScalar(s);
    gScene.updateMatrixWorld(true);
    box = new THREE.Box3().setFromObject(gScene);
    const c = box.getCenter(new THREE.Vector3());
    gScene.position.sub(new THREE.Vector3(c.x, box.min.y, c.z)); /* x/z 居中,轮对底贴 y=0 */
    gScene.updateMatrixWorld(true);
    let [f, r] = car.couple || [lenM / 2 + 0.05, lenM / 2 + 0.05];
    if (car.flip) [f, r] = [r, f];
    return { coupleF: f * s - c.z, coupleR: r * s + c.z, s, off: new THREE.Vector3(c.x, box.min.y, c.z), rotY: gScene.rotation.y };
  }
  /* ── 前灯光束(夜行):地面光带几何 + 沿程衰减 shader,参考 DokoRail Un/Wn/Gn ── */
  const beamGeoCache = new Map(), beamMatCache = new Map();
  function beamMesh(len, wid, bright, colourHex) {
    const gk = len + '|' + wid;
    let geo = beamGeoCache.get(gk);
    if (!geo) {
      const pos = [], uv = [], idx = [], N = 8;
      for (let i = 0; i <= N; i++) {
        const t = i / N, hw = (2 + (wid - 2) * t) / 2;
        pos.push(-hw, 0, t * len, hw, 0, t * len); uv.push(0, t, 1, t);
        if (i > 0) { const e = (i - 1) * 2; idx.push(e, e + 2, e + 1, e + 1, e + 2, e + 3); }
      }
      geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
      geo.setIndex(idx);
      beamGeoCache.set(gk, geo);
    }
    const mk = bright + '|' + colourHex;
    let mat = beamMatCache.get(mk);
    if (!mat) {
      mat = new THREE.ShaderMaterial({
        uniforms: { beamColour: { value: new THREE.Color(colourHex) }, brightness: { value: bright } },
        vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }',
        fragmentShader: 'uniform vec3 beamColour; uniform float brightness; varying vec2 vUv;\nvoid main(){ float along = pow(1.0 - vUv.y, 1.8) * smoothstep(0.0, 0.1, vUv.y); float across = 1.0 - smoothstep(0.3, 1.0, abs(vUv.x * 2.0 - 1.0)); gl_FragColor = vec4(beamColour * brightness * along * across, 1.0); }',
        transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide, toneMapped: false });
      beamMatCache.set(mk, mat);
    }
    const m = new THREE.Mesh(geo, mat);
    m.name = 'headlight-beam'; m.frustumCulled = false; m.visible = false; m.userData.nightOnly = 1;
    return m;
  }
  /* ── 新干线识别:新干线保持原编组顺序,普通列车首尾车厢对调展示 ──
     依据 model_map.json:线路名含「新幹線」映射到下列 slug;前缀 shinkansen- 自动覆盖后续新增。 */
  const SHINKANSEN_SLUGS = new Set([
    'shinkansen-n700-2-jr',
    'shinkansen-n700-2-jr-1781004934-n700-jrc-8-crp-f43837e2',
    'shinkansen-w7-jr',
    'tf2-e3-2000-7car',   /* 山形新幹線 E3系 */
    'tf2-e5-10car',      /* 東北新幹線 E5系 */
    'tf2-e6-7car',       /* 秋田新幹線 E6系 */
    'tf2-h5-10car',      /* 北海道新幹線 H5系 */
    'tf2-n700-8000-8car',/* 九州新幹線 N700系8000番台 */
    'tf2-n700s-16car',   /* 東海道/山陽新幹線 N700S */
    'tf2-n700s-8000-kamome' /* 西九州新幹線 N700S8000番台 かもめ */
  ]);
  function isShinkansenPath(p) {
    const m = /\/models\/([^/]+)\//.exec(p || '');
    if (!m) return false;
    const slug = m[1];
    return slug.startsWith('shinkansen-') || SHINKANSEN_SLUGS.has(slug);
  }
  /* ── 编组加载:consist.json → 车厢并行加载+归一化 → couple 排布 → 前灯/LED ── */
  async function loadConsist(path) {
    await libs();
    const base = u(path.slice(0, path.lastIndexOf('/') + 1));
    const [consist, maps] = await Promise.all([
      fetch(base + 'consist.json').then(r => { if (!r.ok) throw new Error('consist ' + r.status); return r.json(); }),
      fetch(base + 'maps.json').then(r => r.ok ? r.json() : {}).catch(() => ({}))]);
    const cfg = consist.material || {};
    const loader = new GLTFLoaderC.GLTFLoader().setMeshoptDecoder(MeshoptDecoder).setKTX2Loader(ktx2);
    let cars = consist.cars.slice(), n = cars.length;
    /* 普通列车(非新干线):把首车(cars[0],-z 端)与末车(cars[n-1],+z 端)对调位置。
       鼻端校正(noseEnd)与 coupleF/R 计算按数组位置执行,对调后端车鼻端会自动转向朝外,无需改模型资源。 */
    if (n >= 2 && !isShinkansenPath(path)) {
      const tmp = cars[0]; cars[0] = cars[n - 1]; cars[n - 1] = tmp;
    }
    /* 部件状态:Reversed 与上面的首尾对调同一判据(普通编组按反向状态展示,新干线保持原序)。
       Spawned/Created/Arriving/Stopped 属列车实例状态,模板缓存跨车次共享,不能在此求值;
       同现有行为视为满足,只按静态的 Reversed 取舍头/尾灯部件。 */
    const reversed = !isShinkansenPath(path);
    const whenOk = w => {
      if (!w) return true;
      const req = w.required || [], forb = w.forbidden || [];
      if (req.indexOf('Reversed') >= 0 && !reversed) return false;
      if (forb.indexOf('Reversed') >= 0 && reversed) return false;
      return true;
    };
    const isHeadPart = nm => /head|front\s*light|front-light|frontlight/i.test(nm || '');
    const isTailPart = nm => /tail|rear\s*light|rear-light|rearlight/i.test(nm || '');
    let progN = 0;
    const progTick = () => { progN++; const el = $('m3dLoadTx'); if (el && $('m3dLoad').style.display !== 'none') el.textContent = (T().m3dLoadT || 'Loading…') + ' ' + progN + '/' + n; };
    const lenOf = i => (typeof cars[i].length === 'number' ? cars[i].length : ((i === 0 || i === n - 1) ? (consist.car_length_m || 20) : (consist.middle_car_length_m || consist.car_length_m || 20)));
    /* 每节车:主 glb + LED 部件 glb 并行 */
    /* 鼻端方向检测:沿长轴切 12 片统计最大半宽,收窄端=鼻端(车头斜面/流线型截面变小)。
       各车型导出时鼻端朝向不一(E5 朝+z、N700S 朝-z),据此对首/尾车自动补翻转让鼻端朝外:
       cars[0] 在 -z 端鼻端须朝 -z;末车在 +z 端鼻端须朝 +z。 */
    function noseEnd(gScene) {
      try {
        gScene.updateMatrixWorld(true);
        const box = new THREE.Box3().setFromObject(gScene), sz = box.getSize(new THREE.Vector3());
        const axis = sz.x > sz.z ? 'x' : 'z', N = 12, w = new Array(N).fill(0);
        const lo = axis === 'x' ? box.min.x : box.min.z, hi = axis === 'x' ? box.max.x : box.max.z;
        const v = new THREE.Vector3();
        gScene.traverse(o => {
          if (!o.isMesh || !o.geometry || !o.geometry.attributes.position) return;
          const pa = o.geometry.attributes.position;
          for (let i = 0; i < pa.count; i += 3) { /* 1/3 采样即可 */
            v.fromBufferAttribute(pa, i).applyMatrix4(o.matrixWorld);
            const t = axis === 'x' ? v.x : v.z;
            const half = axis === 'x' ? Math.abs(v.z) : Math.abs(v.x);
            const k = Math.min(N - 1, Math.max(0, Math.floor((t - lo) / (hi - lo + 1e-9) * N)));
            if (half > w[k]) w[k] = half;
          }
        });
        /* 读数守卫:顶点按环分布、平头车门袋凹槽会污染多箱窗口,产生噪声读数误翻平头车;
           只比两端最外 1 个非空箱,且要求强收窄(≥8%,流线鼻锥级别)才判;平头车交给 consist flip(约定已对齐) */
        const sideTip = d => { let i = d > 0 ? 0 : N - 1;
          while (i >= 0 && i < N && w[i] <= 0) i += d;
          return i >= 0 && i < N ? w[i] : null; };
        const h = sideTip(1), t2 = sideTip(-1);
        if (h === null || t2 === null) return null; /* 端部顶点不足,不判 */
        if (Math.abs(h - t2) < Math.max(h, t2) * 0.08) return null; /* 无强收窄(中间车/平头车) */
        return h < t2 ? 'minus' : 'plus';
      } catch (e) { return null; }
    }
    const loaded = await Promise.all(cars.map(async (car, ci) => {
      const gltf = await loader.loadAsync(base + car.model).then(r => { progTick(); return r; });
      const gScene = gltf.scene;
      gScene.traverse(o => { if (o.isMesh) o.frustumCulled = false; });
      /* 端车鼻端朝外修正:首车需朝 -z、末车需朝 +z;翻转会同步对调 couple(见 normalizeCar)
         flip-blind 修正:ne 是原始系读数,须先按既有 flip(π) 与长轴 X 时的 +90° 换算到最终系再与 want 比较 */
      if (ci === 0 || ci === cars.length - 1) {
        const ne = noseEnd(gScene);
        const want = ci === 0 ? 'minus' : 'plus';
        let neF = ne;
        if (neF && car.flip) neF = neF === 'plus' ? 'minus' : 'plus';
        if (neF) {
          gScene.updateMatrixWorld(true);
          const s0 = new THREE.Box3().setFromObject(gScene).getSize(new THREE.Vector3());
          if (s0.x > s0.z) neF = neF === 'plus' ? 'minus' : 'plus'; /* 长轴在 X:normalizeCar 还会 +90° */
        }
        if (neF && neF !== want) car = { ...car, flip: !car.flip };
      }
      const norm = normalizeCar(gScene, car, lenOf(ci));
      /* B) 纯几何 glb:consist 声明外部贴图 → 整节车统一材质 */
      if (car.texture) {
        try {
          const mat = await extMaterial(base, car.texture, maps, cfg);
          gScene.traverse(o => { if (o.isMesh) o.material = mat; });
        } catch (e) { /* 材质失败保留默认(几何仍可见) */ }
      }
      const wrap = new THREE.Group();
      wrap.add(gScene);
      /* LED 发光部件(kind:glow,与车厢同坐标系导出 → 同一变换链)
         when 静态条件按 Reversed 取舍;首端车若头/尾都命中,按展示角色只留头灯(首车)或尾灯(尾车) */
      const glowParts = (car.parts || []).filter(p => p.kind === 'glow' && whenOk(p.when));
      const hasHead = glowParts.some(p => isHeadPart(p.name));
      const hasTail = glowParts.some(p => isTailPart(p.name));
      const keptParts = glowParts.filter(p => {
        if (ci === 0 && hasHead && isTailPart(p.name)) return false;
        if (ci === n - 1 && hasTail && isHeadPart(p.name)) return false;
        return true;
      });
      for (const part of keptParts) {
        try {
          const [pg, pt] = await Promise.all([
            loader.loadAsync(base + part.model),
            part.texture ? texGet(base + part.texture, THREE.SRGBColorSpace) : null]);
          const pm = new THREE.MeshBasicMaterial({ map: pt, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide });
          pm.color.setScalar(1.35);
          pg.scene.traverse(o => { if (o.isMesh) { o.material = pm; o.frustumCulled = false; } });
          pg.scene.rotation.y += norm.rotY;
          pg.scene.scale.multiplyScalar(norm.s);
          pg.scene.position.sub(norm.off);
          wrap.add(pg.scene);
        } catch (e) { /* 部件缺失不影响车体 */ }
      }
      return { wrap, coupleF: norm.coupleF, coupleR: norm.coupleR };
    }));
    /* couple 排布:车 i 中心 = 前车中心 + 前车 coupleR + gap + 本车 coupleF(钩对钩) */
    const GAP = 0.03;
    let z = 0, prevR = 0;
    for (let i = 0; i < n; i++) {
      if (i > 0) z += prevR + GAP + loaded[i].coupleF;
      loaded[i].wrap.position.z = z;
      prevR = loaded[i].coupleR;
    }
    const minZ = -loaded[0].coupleF, maxZ = z + prevR;
    const cz = (minZ + maxZ) / 2;
    const group = new THREE.Group();
    const carNodes = [];
    for (const c of loaded) {
      c.wrap.position.z -= cz;
      c.wrap.userData.m3dCar = 1; c.wrap.userData.m3dZ = c.wrap.position.z; /* 克隆保留:逐车厢采样偏移 */
      group.add(c.wrap); carNodes.push({ node: c.wrap, z: c.wrap.position.z });
    }
    /* 前灯光束:首车鼻端(-z),仅夜间显示。
       原点取归一化车体半长(lenOf(0)/2):车厢经 normalizeCar 后 z 向恰为车长并以中心为 0,
       鼻尖即在 -L/2;coupleF 是车钩面,部分车型鼻锥比车钩外伸 0.7~1.1m,用它会让光源缩进鼻锥。 */
    try {
      const bm = beamMesh(32, 14, 3.2, 0xfff3dd);
      bm.position.set(0, 0.10, -lenOf(0) / 2 - 0.20);
      bm.rotation.y = Math.PI; /* 光带向车头前方(-z)铺开:局部 +z 为编组向后方向 */
      carNodes[0].node.add(bm);
    } catch (e) {}
    return { group, cars: carNodes, length: maxZ - minZ, path };
  }
  /* ── 模板缓存(LRU,MAX_CACHE 上限,淘汰时释放几何/材质/纹理) ── */
  const cache = new Map(); /* path → Promise<tmpl> */
  let cacheOrder = [];
  function ensure(path) {
    if (cache.has(path)) {
      cacheOrder = cacheOrder.filter(x => x !== path); cacheOrder.push(path);
      return cache.get(path);
    }
    /* falls through 到新加载 */
    const last = failedAt.get(path);
    if (last && Date.now() - last < 60000) return null; /* 60s 负缓存 */
    const p = loadConsist(path);
    p.then(t => { p._ready = true; p._tmpl = t; }).catch(() => {
      cache.delete(path); cacheOrder = cacheOrder.filter(x => x !== path); failedAt.set(path, Date.now());
    });
    cache.set(path, p); cacheOrder.push(path);
    while (cacheOrder.length > MAX_CACHE) {
      const ev = cacheOrder.shift();
      if (ev === path) continue;
      const gp = cache.get(ev);
      if (gp) {
        gp.then(t => { if (t) disposeTmpl(t); }).catch(() => {});
        cache.delete(ev);
      }
    }
    return p;
  }
  function covers(path) { const p = cache.get(path); return !!p && p._ready === true; }
  function disposeTmpl(t) {
    const mats = new Set();
    t.group.traverse(o => {
      if (o.isMesh) {
        if (o.geometry) o.geometry.dispose();
        (Array.isArray(o.material) ? o.material : [o.material]).forEach(m => mats.add(m));
      }
    });
    for (const m of mats) {
      for (const k of ['map', 'normalMap', 'roughnessMap', 'emissiveMap']) if (m[k]) m[k].dispose();
      m.dispose();
    }
  }
  /* ── 功能①:全屏 3D 查看器抽屉 ── */
  let dr = null, drOpen = false;
  function ensureDr() {
    if (dr) return dr;
    const canvas = $('m3dCanvas');
    const renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.3;
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x0b0f16);
    const camera = new THREE.PerspectiveCamera(42, 1, 0.1, 8000);
    camera.position.set(0, 55, 130);
    scene.add(camera);
    try { const pm = new THREE.PMREMGenerator(renderer); scene.environment = pm.fromScene(new RoomEnvironmentC.RoomEnvironment(), 0.04).texture; pm.dispose(); } catch (e) {}
    const amb = new THREE.AmbientLight(0xffffff, 0.42), d1 = new THREE.DirectionalLight(0xffffff, 1.65), d2 = new THREE.DirectionalLight(0x8899cc, 0.5), d3 = new THREE.DirectionalLight(0x5566aa, 0.28);
    d1.position.set(180, 320, 120); d2.position.set(-160, 220, -200); d3.position.set(0, -90, -160);
    scene.add(amb, d1, d2, d3);
    const ground = new THREE.Mesh(new THREE.CircleGeometry(1, 64), new THREE.MeshStandardMaterial({ color: 0x101826, roughness: 0.95, metalness: 0 }));
    ground.rotation.x = -Math.PI / 2; ground.position.y = -0.04; scene.add(ground);
    const controls = new OrbitControlsC.OrbitControls(camera, canvas);
    controls.enableDamping = true; controls.dampingFactor = 0.08;
    controls.maxPolarAngle = Math.PI / 2 * 0.98; /* 相机不穿地 */
    controls.zoomSpeed = 0.85;
    controls.autoRotate = true; controls.autoRotateSpeed = 1.05;
    controls.minDistance = 8; controls.maxDistance = 900;
    dr = { canvas, renderer, scene, camera, controls, ground, group: null, raf: 0, lights: { amb, d1, d2, d3 }, night: false };
    return dr;
  }
  function drLoop() {
    if (!drOpen || !dr) return;
    if (dr.tween) {
      const tw = dr.tween, k0 = Math.min(1, (performance.now() - tw.t0) / tw.dur);
      const k = k0 < 0.5 ? 2 * k0 * k0 : 1 - Math.pow(-2 * k0 + 2, 2) / 2; /* easeInOutQuad */
      dr.camera.position.lerpVectors(tw.fromPos, tw.toPos, k);
      dr.controls.target.lerpVectors(tw.fromTg, tw.toTg, k);
      if (k0 >= 1) dr.tween = null;
    }
    dr.controls.update();
    dr.renderer.render(dr.scene, dr.camera);
    dr.raf = requestAnimationFrame(drLoop);
  }
  async function openViewer(t) {
    try {
      await libs();
      const path = pathOf(t);
      if (!path) { toast(T().m3dNone || '该车型暂无 3D 模型'); return; }
      const d = ensureDr();
      drOpen = true;
      $('m3dMask').classList.add('open');
      $('m3dViewer').classList.add('open');
      $('m3dNm').textContent = t.nm || (t.lines && t.lines[0]) || t.i || '#' + t.t;
      $('m3dSub').textContent = (t.jas ? t.jas[0] + ' → ' + t.jas[t.jas.length - 1] : '') + ' · ' + path.split('/')[2];
      $('m3dLoadTx').textContent = T().m3dLoadT || 'Loading…';
      $('m3dLoad').style.display = 'flex';
      $('m3dHint').textContent = T().m3dHint || '';
      const fit = () => {
        const vw = $('m3dViewer').clientWidth || innerWidth, vh = $('m3dViewer').clientHeight || innerHeight;
        d.renderer.setSize(vw, vh, false); /* CSS 尺寸基准,dpr 由 setPixelRatio 处理 */
        d.camera.aspect = vw / vh; d.camera.updateProjectionMatrix();
      };
      fit();
      if (!d.__fit) { d.__fit = fit; addEventListener('resize', fit); }
      const tmplP = ensure(path);
      if (!tmplP) throw new Error('model unavailable');
      const tmpl = await tmplP;
      if (!drOpen) return;
      if (d.group) { d.scene.remove(d.group); d.group = null; }
      const inst = tmpl.group.clone(true);
      inst.traverse(x => { if (x.isMesh) x.frustumCulled = false; });
      d.scene.add(inst); d.group = inst;
      const box = new THREE.Box3().setFromObject(inst), size = box.getSize(new THREE.Vector3()), c = box.getCenter(new THREE.Vector3());
      const r = Math.max(size.x, size.y, size.z) * 0.5 + 6;
      d.camera.position.set(c.x, c.y + r * 0.42, c.z + r * 1.25);
      d.controls.target.copy(c); d.controls.update();
      /* 接触阴影:椭圆径向渐变贴地,随编组长宽自适配 */
      if (dr.shadow) { dr.scene.remove(dr.shadow); dr.shadow.geometry.dispose(); dr.shadow.material.dispose(); dr.shadow = null; }
      try {
        const sc = document.createElement('canvas'); sc.width = 256; sc.height = 256;
        const sg = sc.getContext('2d');
        sg.translate(128, 128); sg.scale(1, 0.5);
        const grad = sg.createRadialGradient(0, 0, 10, 0, 0, 124);
        grad.addColorStop(0, 'rgba(0,0,0,0.44)'); grad.addColorStop(0.55, 'rgba(0,0,0,0.20)'); grad.addColorStop(1, 'rgba(0,0,0,0)');
        sg.fillStyle = grad; sg.fillRect(-128, -256, 256, 512);
        const shTex = new THREE.CanvasTexture(sc);
        const sh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ map: shTex, transparent: true, depthWrite: false }));
        sh.rotation.x = -Math.PI / 2;
        sh.scale.set(Math.max(size.x, 3) * 4.2, size.z * 1.04 + 3, 1);
        sh.position.set(c.x, 0.02, c.z);
        dr.scene.add(sh); dr.shadow = sh;
      } catch (e) {}
      d.controls.minDistance = 6;
      d.controls.maxDistance = Math.max(120, Math.max(size.x, size.z) * 2.2); /* 按编组长自适配,长编组也能拉远看全 */
      d.ground.scale.setScalar(Math.max(size.x, size.z) * 0.62 + 6);
      d.ground.position.set(c.x, -0.04, c.z);
      drBindPanel(t, tmpl, inst, c, r);
      try {
        const vEl = $('m3dViewer');
        const lc = (t.lines && t.lines.length) ? lineColor.get(t.lines[0]) : '';
        vEl.style.setProperty('--m3d-acc', lc || '');
        vEl.classList.toggle('light', document.documentElement.getAttribute('data-theme') === 'light');
      } catch (e) {}
      $('m3dLoad').style.display = 'none';
      cancelAnimationFrame(d.raf);
      d.raf = requestAnimationFrame(drLoop);
    } catch (e) {
      pushErrSafe('M3D.viewer ' + (e && e.message || e));
      if ($('m3dLoadTx')) $('m3dLoadTx').textContent = '⚠ ' + (e && e.message || 'load fail');
    }
  }
  /* ── 查看器控制面板:昼夜 / 视点(飞行过渡) / 车厢聚焦 / 详情 ── */
  let drPanelBound = false;
  const DR_DAY = { bg: 0x0b0f16, amb: 0.42, d1: 1.65, d2: 0.5, d3: 0.28 }, DR_NIGHT = { bg: 0x04060b, amb: 0.10, d1: 0.22, d2: 0.12, d3: 0.06 };
  function drSetNight(on) {
    if (!dr) return;
    dr.night = on;
    const k = on ? DR_NIGHT : DR_DAY;
    dr.scene.background = new THREE.Color(k.bg);
    dr.lights.amb.intensity = k.amb; dr.lights.d1.intensity = k.d1; dr.lights.d2.intensity = k.d2; dr.lights.d3.intensity = k.d3;
    for (const nu of nightUniforms) nu.value = on ? 1 : 0;
    if (dr.group) dr.group.traverse(o => { if (o.userData && o.userData.nightOnly) o.visible = on; });
    $('m3dDay').setAttribute('aria-pressed', on ? 'false' : 'true');
    $('m3dNight').setAttribute('aria-pressed', on ? 'true' : 'false');
    try { localStorage.setItem('mjr3d_viewer_night', on ? '1' : '0'); } catch (e) {}
  }
  /* 相机飞行(easeInOutQuad 补间,drLoop 每帧推进) */
  function drFlyTo(pos, tg, dur) {
    if (!dr) return;
    dr.controls.autoRotate = false;
    const ab = $('m3dAuto'); if (ab) ab.classList.remove('on');
    dr.tween = { t0: performance.now(), dur: dur || 620, fromPos: dr.camera.position.clone(), toPos: pos.clone(), fromTg: dr.controls.target.clone(), toTg: tg.clone() };
  }
  const DR_OFF = [[0.62, 0.5, -0.85], [1.25, 0.1, 0], [0.06, 0.12, -1.3], [0, 1.45, 0.02]];
  function drView(i, c, r) {
    if (!dr) return;
    dr.__carIdx = -1;
    $('m3dModeRow').querySelectorAll('[data-car]').forEach(x => x.classList.remove('on'));
    const allBtn = $('m3dAll'); if (allBtn) allBtn.classList.add('on');
    if (dr.__inst) drShowAll(dr.__inst);
    const off = DR_OFF[i];
    drFlyTo(new THREE.Vector3(c.x + off[0] * r, c.y + off[1] * r, c.z + off[2] * r), new THREE.Vector3(c.x, c.y, c.z));
  }
  function drShowAll(inst) { for (const ch of inst.children) if (ch.userData && ch.userData.m3dCar) ch.visible = true; }
  function drFocusCar(inst, i) {
    let n = 0;
    for (const ch of inst.children) {
      if (!ch.userData || !ch.userData.m3dCar) continue;
      ch.visible = (n === i); n++;
    }
    const node = inst.children[i];
    const box = new THREE.Box3().setFromObject(node);
    const c = box.getCenter(new THREE.Vector3()), s = box.getSize(new THREE.Vector3());
    const r = Math.max(s.x, s.y, s.z) * 1.05 + 4;
    drFlyTo(new THREE.Vector3(c.x + r * 0.85, c.y + r * 0.4, c.z + r * 1.15), c);
  }
  function drSetCarChip(i) {
    const chips = document.querySelectorAll('#m3dCarChips [data-car]');
    chips.forEach(x => x.classList.toggle('on', +x.dataset.car === i));
    $('m3dModeRow').querySelectorAll('[data-md]').forEach(x => x.classList.remove('on'));
    const el = chips[i];
    if (el && el.scrollIntoView) try { el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' }); } catch (e) {}
  }
  function drSelectCar(i) {
    if (!dr || !dr.__inst) return;
    dr.__carIdx = i;
    drSetCarChip(i);
    drFocusCar(dr.__inst, i);
  }
  function drStepCar(d) {
    const n = dr && dr.__inst ? dr.__inst.children.filter(c => c.userData && c.userData.m3dCar).length : 0;
    if (!n) return;
    const cur = (dr.__carIdx == null || dr.__carIdx < 0) ? (d > 0 ? -1 : 0) : dr.__carIdx;
    drSelectCar((cur + d + n) % n);
  }
  function drResetView() {
    const inst = dr.__inst, c = dr.__c, r = dr.__r;
    dr.__carIdx = -1;
    drShowAll(inst);
    $('m3dModeRow').querySelectorAll('[data-car]').forEach(x => x.classList.remove('on'));
    const allBtn = $('m3dAll'); if (allBtn) allBtn.classList.add('on');
    const ab = $('m3dAuto'); if (ab) ab.classList.add('on');
    dr.controls.autoRotate = true;
    drFlyTo(new THREE.Vector3(c.x + DR_OFF[0][0] * r, c.y + DR_OFF[0][1] * r, c.z + DR_OFF[0][2] * r), new THREE.Vector3(c.x, c.y, c.z));
  }
  function drOverview() { if (dr && dr.__inst) drResetView(); }
  function drBindPanel(t, tmpl, inst, c, r) {
    if (!drPanelBound) {
      drPanelBound = true;
      $('m3dDay').onclick = () => drSetNight(false);
      $('m3dNight').onclick = () => drSetNight(true);
      $('m3dViewRow').addEventListener('click', e => {
        const b = e.target.closest('[data-vp]'); if (!b) return;
        $('m3dViewRow').querySelectorAll('.mchip').forEach(x => x.classList.toggle('on', x === b));
        drView(+b.dataset.vp, dr.__c || c, dr.__r || r);
      });
      $('m3dModeRow').addEventListener('click', e => {
        const car = e.target.closest('[data-car]');
        if (car) { drSelectCar(+car.dataset.car); return; }
        const step = e.target.closest('[data-car-step]');
        if (step) { drStepCar(+step.dataset.carStep); return; }
        const b = e.target.closest('[data-md]'); if (!b) return;
        if (b.id === 'm3dAuto') { b.classList.toggle('on'); dr.controls.autoRotate = b.classList.contains('on'); return; }
        if (b.id === 'm3dAll') drResetView();
      });
      /* 自动回转:拖动时暂停,空闲 2.6s 恢复(若开关仍开) */
      dr.controls.addEventListener('start', () => { dr.controls.autoRotate = false; clearTimeout(dr.resumeT); });
      dr.controls.addEventListener('end', () => {
        clearTimeout(dr.resumeT);
        dr.resumeT = setTimeout(() => { const ab = $('m3dAuto'); if (drOpen && ab && ab.classList.contains('on')) dr.controls.autoRotate = true; }, 2600);
      });
      document.addEventListener('keydown', e => {
        if (!drOpen || !dr) return;
        const tg = e.target;
        if (tg && (tg.tagName === 'INPUT' || tg.tagName === 'TEXTAREA')) return;
        const nCars = dr.__inst ? dr.__inst.children.filter(c => c.userData && c.userData.m3dCar).length : 0;
        if (e.key === 'Escape') closeViewer();
        else if (/^[1-9]$/.test(e.key)) { const i = +e.key - 1; if (i < nCars) drSelectCar(i); }
        else if (e.key === '0') drResetView();
        else if (e.key === 'ArrowRight') drStepCar(1);
        else if (e.key === 'ArrowLeft') drStepCar(-1);
        else if (e.key === 'r' || e.key === 'R') drResetView();
        else if (e.key === 'n' || e.key === 'N') drSetNight(!dr.night);
      });
      $('m3dShot').onclick = () => {
        if (!dr) return;
        dr.renderer.render(dr.scene, dr.camera); /* 现渲一帧再取,免 preserveDrawingBuffer */
        const a = document.createElement('a');
        a.download = 'train-' + (dr.__nm || '3d') + '.png';
        a.href = dr.renderer.domElement.toDataURL('image/png');
        a.click();
        toast(T().m3dSaved || '已保存截图');
      };
      dr.canvas.addEventListener('dblclick', () => drOverview());
    }
    dr.__c = c; dr.__r = r; dr.__inst = inst; dr.__carIdx = -1; dr.__nm = (t.nm || (t.lines && t.lines[0]) || t.i || 'train');
    /* 每次打开重置:记忆的昼夜 / 全编成 / 斜视 / 自动回转开 */
    drSetNight((() => { try { return localStorage.getItem('mjr3d_viewer_night') === '1'; } catch (e) { return false; } })());
    dr.controls.autoRotate = true;
    const allBtn = $('m3dAll'); if (allBtn) allBtn.classList.add('on');
    const autoBtn = $('m3dAuto'); if (autoBtn) autoBtn.classList.add('on');
    $('m3dModeRow').querySelectorAll('[data-car]').forEach(x => x.classList.remove('on'));
    drShowAll(inst);
    const chips = $('m3dCarChips');
    if (chips) {
      chips.innerHTML = '';
      for (let i = 0; i < tmpl.cars.length; i++) {
        const b = document.createElement('button');
        b.className = 'mchip'; b.dataset.car = i; b.textContent = i + 1;
        chips.appendChild(b);
      }
    }
    drView(0, c, r);
    let dims = '';
    try {
      const bodyNode = tmpl.cars[0].node.children.find(c2 => !c2.userData || !c2.userData.nightOnly);
      if (bodyNode) {
        const b0 = new THREE.Box3().setFromObject(bodyNode), s0 = b0.getSize(new THREE.Vector3());
        dims = s0.z.toFixed(1) + '×' + s0.x.toFixed(1) + '×' + s0.y.toFixed(1) + ' m';
      }
    } catch (e) {}
    let op = '';
    if (t.lines && t.lines.length) { try { op = opForLine(t.lines[0]) || ''; } catch (e) { op = ''; } }
    $('m3dDetail').innerHTML =
      '<span class="d">' + (T().m3dDOp || '运营商') + ' <b>' + (op || '—') + '</b></span>' +
      '<span class="d">' + (T().m3dDCars || '编组') + ' <b>' + tmpl.cars.length + (T().m3dDUnit || '辆') + '</b></span>' +
      '<span class="d">' + (T().m3dDLen || '编组长') + ' <b>' + Math.round(tmpl.length) + ' m</b></span>' +
      (dims ? '<span class="d">' + (T().m3dDDim || '车体') + ' <b>' + dims + '</b></span>' : '');
  }
  function closeViewer() {
    drOpen = false;
    $('m3dMask').classList.remove('open');
    $('m3dViewer').classList.remove('open');
    if (dr) { cancelAnimationFrame(dr.raf); if (dr.group) { dr.scene.remove(dr.group); dr.group = null; } }
  }
  /* 详情抽屉「模型」入口:命中映射才显示 */
  function bindDetail(t) {
    const btn = $('dModelBtn');
    if (!btn) return;
    const path = pathOf(t);
    const v = $('dModelV');
    if (!path) {
      btn.style.display = 'none';
      return;
    }
    btn.style.display = '';
    btn.classList.remove('na');
    if (v) v.textContent = T().m3dBtn || '查看 3D 模型';
    btn.onclick = () => openViewer(t);
  }
  /* ── init:拉映射表(小文件,加载即取;失败静默禁用) ── */
  async function init() {
    if (mapP) return mapP;
    mapP = fetch(u('/data/model_map.json?v=7')).then(r => { if (!r.ok) throw new Error('model_map ' + r.status); return r.json(); })
      .then(j => { modelMap = j; return j; })
      .catch(() => { modelMap = {}; });
    fetch(u('/models/index.json')).then(r => r.ok ? r.json() : null).then(j => {
      if (j && Array.isArray(j.models)) { avail = new Set(j.models); }
    }).catch(() => {}); /* 清单缺失时不过滤(向后兼容) */
    return mapP;
  }
  return {
    init, pathOf, ensure,
    openViewer, closeViewer, bindDetail,
    get ready() { return modelMap !== null; },
    __dbg: () => ({ cache: [...cache.keys()], failed: [...failedAt.keys()] }),
    /* EXP 资产诊断(仅实验分支):模板实际节数/逐节包围盒(米),核对 consist 声明与 glb 实况 */
    __tmplInfo: (path) => {
      const p = cache.get(path);
      if (!p) return { cached: false };
      const t = p._tmpl;
      if (!t) return { cached: true, ready: !!(p._ready) };
      let THREEr = null; try { THREEr = THREE; } catch (e) {}
      const cars = (t.cars || []).map(cn => {
        if (!THREEr) return { z: +cn.z.toFixed(2) };
        const box = new THREEr.Box3().setFromObject(cn.node);
        const sz = box.getSize(new THREEr.Vector3());
        return { z: +cn.z.toFixed(2), x: +sz.x.toFixed(2), y: +sz.y.toFixed(2), len: +sz.z.toFixed(2) };
      });
      return { cached: true, ready: true, nCars: (t.cars || []).length, length: +t.length.toFixed(2), cars };
    }
  };
})();
M3D.init();
window.M3D = M3D; /* 调试/自动化暴露(模块作用域不可见于全局) */
window.__m3dState = () => ({
  zoom: map ? map.getZoom() : 0,
  vis: visibleTrips.length,
  dbg: M3D.__dbg(), errs: window.__errs.slice(-8),
  picks: []
});

window.__graphStats = () => ({ nodes: routeNodes.size, edges: routeGraph.size, stations: stationLinesAt.size });
window.__flyCheck = (minutesAhead) => {
  const M = curMin(), movers = [];
  const KM = (a, b) => Math.hypot((b[0]-a[0]) * 111.32 * Math.cos((a[1]+b[1])/2 * Math.PI/180), (b[1]-a[1]) * 110.57);
  let checked = 0, bad = 0, maxJump = 0, worst = null;
  for (const t of tripList) {
    if (t.bad || !(t.r & dayBit)) continue;
    const M2 = windowShift(t, M);
    if (M2 < t.w0 || M2 > t.w1) continue;
    const p1c = trainPosition(t, M2);
    if (!p1c) continue;
    checked++;
    const p1 = [p1c[0], p1c[1], p1c[2], p1c[3], p1c[4], p1c[5]]; // 拷贝:_pos 为共享数组
    const p2 = trainPosition(t, M2 + (minutesAhead || 1));
    if (!p2) continue;
    const km = KM(p1, p2);
    if (km > maxJump) { maxJump = km; worst = { trip: t.t, from: t.jas[0], to: t.jas[t.N-1] }; }
    if (km > 200) { bad++; if (movers.length < 5) movers.push({ trip: t.t, km: Math.round(km), from: t.jas[0], to: t.jas[t.N-1], line: p1[3] }); }
  }
  return { checked, bad, maxJump: Math.round(maxJump), worst, movers };
};
window.__graphQuery = (st) => {
  const nk = normName(st);
  const lines = [...(stationLinesAt.get(nk) || [])];
  const neighbors = [];
  for (const nk2 of lines) {
    for (const e of (routeGraph.get(nk2) || [])) neighbors.push({ to: e.to, km: Math.round(e.km), line: e.line });
  }
  return { lines, neighbors: neighbors.slice(0, 14) };
};
window.__graphWalk = (startNode, lineName, hops) => {
  const walk = [];
  let cur = startNode;
  const seen = new Set([cur]);
  for (let h = 0; h < (hops || 12); h++) {
    const edges = (routeGraph.get(cur) || []).filter(e => !lineName || lineName === '*' || e.line === lineName);
    const fwd = edges.filter(e => !seen.has(e.to));
    if (!fwd.length) { walk.push('DEAD-END'); break; }
    const next = fwd[0];
    walk.push(next.to + ' (' + Math.round(next.km) + 'km)');
    seen.add(next.to);
    cur = next.to;
  }
  return walk;
};
/* 质量探针:抽样可见列车,量化渲染位置到所属轨道折线的偏差(米) */
window.__probe = (lineFilter, limit) => {
  const M = curMin(), out = [];
  const distToPoly = (p, e) => {
    let best = 1e18;
    const co = e.coords;
    for (let i = 1; i < co.length; i++) {
      const ax = co[i-1][0], ay = co[i-1][1], bx = co[i][0], by = co[i][1];
      const dx = bx - ax, dy = by - ay;
      const L2 = dx*dx + dy*dy;
      let tt = L2 ? ((p[0]-ax)*dx + (p[1]-ay)*dy) / L2 : 0;
      tt = Math.max(0, Math.min(1, tt));
      const qx = ax + dx*tt - p[0], qy = ay + dy*tt - p[1];
      const d2 = (qx*Math.cos((ay+by)/2*Math.PI/180)*111.32)**2 + (qy*110.57)**2;
      if (d2 < best) best = d2;
    }
    return Math.sqrt(best) * 1000;
  };
  for (const t of tripList) {
    if (!(t.r & dayBit)) continue;
    const M2 = windowShift(t, M);
    if (M2 < t.w0 || M2 > t.w1) continue;
    if (lineFilter && !t.lines.some(l => l.includes(lineFilter))) continue;
    const p = trainPosition(t, M2);
    if (!p) continue;
    let i = 0;
    while (i < t.N - 2 && M2 > t.arr[i+1]) i++;
    const e = pickSeg(t, t.jasN[i], t.jasN[i + 1], t.stopC[i], i);
    out.push({ trip: t.t, line: p[3], devM: e ? Math.round(distToPoly(p, e)) : -1, kmh: Math.round(p[5]), from: t.jas[i], to: t.jas[i + 1], x: p[0], y: p[1] });
    if (out.length >= (limit || 50)) break;
  }
  return out;
};

/* ================= 首次访问欢迎引导(Welcome Tour) =================
   聚光窗口随步骤在目标元素间滑动,玻璃卡片跟随锚定;完成/跳过写入 localStorage,仅首次自动弹出,设置页可重放 */
const TOUR_KEY = 'mjr3d_tour';
const tourEl = $('tour'), tourCard = $('tourCard'), tourHole = $('tourHole'), tourMediaEl = $('tcMedia');
const tourTitleEl = $('tourTitle'), tourBodyEl = $('tourBody'), tourDotsEl = $('tourDots'), tourIcoEl = $('tourIco');
const tourBackBtn = $('tourBack'), tourNextBtn = $('tourNext'), tourSkipBtn = $('tourSkip');
let tourOpen = false, tourStep = 0, tourPrevFocus = null;

const TOUR_DEF = [
  { key:'welcome', centered:true, media:true },
  { key:'clock',   sel:'clock' },
  { key:'search',  sel:'btnSearch' },
  { key:'tap',     centered:true },
  { key:'panel',   sel:'btnSide' },
  { key:'hud',     sel:'topHud', below:true },
  { key:'done',    centered:true, media:true, last:true },
];

const _TI = {
  welcome: '<svg viewBox="0 0 44 24" width="23" height="12.5" aria-hidden="true"><path class="ltrain-side" d="M35 12 L42 5 L42 15 L35 22 Z"/><path class="ltrain-top" d="M3 12 L10 5 L42 5 L35 12 Z"/><rect class="ltrain-f" x="3" y="12" width="32" height="10" rx="1.5"/><rect class="ltrain-sheen" x="3" y="12" width="32" height="4" rx="1.5"/></svg>',
  clock: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>',
  search: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5"/><path d="M15.5 15.5L21 21"/></svg>',
  tap: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="2.6"/><path d="M12 4.2a7.8 7.8 0 0 1 7.8 7.8M12 19.8A7.8 7.8 0 0 1 4.2 12"/></svg>',
  panel: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h10"/></svg>',
  hud: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 13h4L10 6.5l3.5 11L16 13h4.5"/></svg>',
  done: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M8.3 12.4l2.6 2.6 4.8-5.4"/></svg>',
};
const _CHEV_L = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.5 5.5 8 12l6.5 6.5"/></svg>';
const _CHEV_R = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.5 5.5 16 12l-6.5 6.5"/></svg>';

function tourTexts() {
  const tt = T().tour, s = TOUR_DEF[tourStep];
  tourIcoEl.innerHTML = _TI[s.key] || '';
  tourTitleEl.textContent = tt[s.key + 'T'];
  tourBodyEl.textContent = tt[s.key + 'B'];
  tourNextBtn.innerHTML = '<span>' + (s.last ? tt.start : tt.next) + '</span>' + _CHEV_R;
  tourBackBtn.innerHTML = _CHEV_L + '<span>' + tt.back + '</span>';
  tourBackBtn.hidden = tourStep === 0;
  tourSkipBtn.setAttribute('aria-label', tt.skip);
  tourSkipBtn.title = tt.skip;
  tourDotsEl.innerHTML = TOUR_DEF.map((st, i) =>
    '<button type="button" tabindex="-1" class="tc-dot' + (i < tourStep ? ' past' : i === tourStep ? ' on' : '') + '" data-i="' + i + '" aria-label="' + (i + 1) + '/' + TOUR_DEF.length + ' ' + tt[st.key + 'T'] + '"></button>').join('');
}

function tourPlace() {
  const s = TOUR_DEF[tourStep], vw = innerWidth, vh = innerHeight;
  const cw = tourCard.offsetWidth, ch = tourCard.offsetHeight;
  let el = null;
  if (!s.centered) {
    const c = document.getElementById(s.sel);
    if (c) { const r0 = c.getBoundingClientRect(); if (r0.width > 4 && r0.height > 4) el = c; }
  }
  const centered = s.centered || !el;
  tourEl.classList.toggle('centered', centered);
  tourEl.classList.toggle('spot', !centered);
  tourMediaEl.hidden = !s.media;
  let x = (vw - cw) / 2, y = Math.max(14, (vh - ch) / 2 - vh * 0.04);
  if (el) {
    const r = el.getBoundingClientRect(), pad = 9;
    const hx = Math.max(6, r.left - pad), hy = Math.max(6, r.top - pad);
    const hw = Math.min(vw - 12 - hx, r.width + pad * 2), hh = r.height + pad * 2;
    tourHole.style.left = hx + 'px'; tourHole.style.top = hy + 'px';
    tourHole.style.width = hw + 'px'; tourHole.style.height = hh + 'px';
    y = (s.below || hy - ch - 16 <= 8) ? hy + hh + 14 : hy - ch - 14;
    x = Math.min(Math.max(14, hx + hw / 2 - cw / 2), vw - cw - 14);
  }
  tourCard.style.transform = 'translate3d(' + Math.round(x) + 'px,' + Math.round(y) + 'px,0)';
}

function tourRender(replay) {
  tourTexts();
  if (replay) {
    const cin = tourCard.querySelector('.tc-in');
    cin.style.animation = 'none'; void cin.offsetWidth; cin.style.animation = '';
  }
  tourPlace();
}

function tourMaybeStart(force) {
  if (tourOpen) return;
  if (!force) {
    if (urlState) return;
    try { if (localStorage.getItem(TOUR_KEY)) return; } catch (e) {}
  }
  tourOpen = true; tourStep = 0;
  tourPrevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  tourEl.classList.remove('closing');
  tourCard.style.transition = 'none';
  tourRender(false);
  requestAnimationFrame(() => { tourCard.style.transition = ''; });
  try { tourCard.focus({ preventScroll: true }); } catch (e) {}
}

function tourFinish(showToast) {
  if (!tourOpen) return;
  tourOpen = false;
  try { localStorage.setItem(TOUR_KEY, '1'); } catch (e) {}
  if (showToast) { try { toast(T().tour.doneToast); } catch (e) {} }
  tourEl.classList.add('closing');
  setTimeout(() => {
    if (!tourOpen) {
      tourEl.hidden = true; tourEl.classList.remove('closing');
      if (tourPrevFocus) { try { tourPrevFocus.focus({ preventScroll: true }); } catch (e) {} tourPrevFocus = null; }
    }
  }, 300);
}

function tourGo(dir) {
  if (!tourOpen) return;
  const n = tourStep + dir;
  if (n < 0) return;
  if (n >= TOUR_DEF.length) { tourFinish(true); return; }
  tourStep = n;
  tourRender(true);
}

function tourJump(i) {
  if (!tourOpen || i === tourStep || i < 0 || i >= TOUR_DEF.length) return;
  tourStep = i;
  tourRender(true);
}

function tourKey(e) {
  if (!tourOpen) return;
  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); tourFinish(false); }
  else if (e.key === 'ArrowRight') { e.preventDefault(); e.stopPropagation(); tourGo(1); }
  else if (e.key === 'ArrowLeft') { e.preventDefault(); e.stopPropagation(); tourGo(-1); }
  else if (e.key === 'Enter' && !tourCard.contains(e.target)) { e.preventDefault(); e.stopPropagation(); tourGo(1); }
  else if (e.key === ' ' && !tourCard.contains(e.target)) { e.preventDefault(); e.stopPropagation(); }
  else if (e.key === 'Tab') {
    const f = [...tourCard.querySelectorAll('button:not([hidden])')];
    if (!f.length) return;
    const first = f[0], last = f[f.length - 1], active = document.activeElement;
    const inside = tourCard.contains(active) && active !== tourCard;
    e.stopPropagation();
  }
}

tourNextBtn.addEventListener('click', () => tourGo(1));
tourBackBtn.addEventListener('click', () => tourGo(-1));
tourSkipBtn.addEventListener('click', () => tourFinish(false));
tourDotsEl.addEventListener('click', e => { const b = e.target.closest('.tc-dot'); if (b) tourJump(+b.dataset.i); });
document.addEventListener('keydown', tourKey, true);
addEventListener('resize', () => { if (tourOpen) tourPlace(); });
if (window.visualViewport) visualViewport.addEventListener('resize', () => { if (tourOpen) tourPlace(); });
$('aboutBox').addEventListener('click', e => { if (e.target.closest('#tourReplayLink')) tourMaybeStart(true); });
window.__tourApi = { maybeStart: force => tourMaybeStart(force), refresh: () => { if (tourOpen) tourRender(false); } };

