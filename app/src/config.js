// 系统配置：单场活动常量（不建 event 表，见设计文档 §3.2）
const path = require('path');
const os = require('os');

// 自动探测本机内网 IPv4（排除回环、APIPA、常见虚拟网卡）
// 优先级：192.168.x > 10.x > 172.16~31.x > 其他私/公网地址
function detectLanIP() {
  const VIRTUAL_NIC = /vmware|virtualbox|vethernet|wsl|docker|hyper-v|loopback|tunnel|virtual|adapter for/i;
  const candidates = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      const ip = a.address;
      if (ip.startsWith('127.') || ip.startsWith('169.254.')) continue;
      if (VIRTUAL_NIC.test(name)) continue; // 跳过虚拟网卡
      candidates.push({ ip, name });
    }
  }
  const score = ip =>
    /^192\.168\./.test(ip) ? 3 :
    /^10\./.test(ip) ? 2 :
    /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ? 1 : 0;
  candidates.sort((a, b) => score(b.ip) - score(a.ip));
  return candidates[0] || null;
}
const LAN_INFO = detectLanIP();

// 数据目录：默认 <root>/data，可用 DATA_DIR 覆盖（测试隔离用）
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, '..', 'data');

module.exports = {
  // ---------- 归档版本（与 归档/V1.0.0/ 下的文档集一一对应） ----------
  // 改动代码后必须同步：① 本文件 ② app/package.json ③ 文档头部 ④ 归档清单
  APP_VERSION: 'V1.0.0',
  APP_VERSION_DATE: '2026-12-14',        // 归档日期
  APP_ARCHIVE_DIR: '归档/V1.0.0',        // 对应归档目录（相对项目根）
  PORT: process.env.PORT || 3000,
  // 对外访问地址（二维码指向）：
  //   1) 显式设置 PUBLIC_BASE_URL 时优先用它（如 http://192.168.1.10:3000）
  //   2) 否则自动用本机内网 IP（不是 localhost/127.0.0.1）
  //   3) 探测不到内网 IP 时才回退到请求 Host
  PUBLIC_BASE_URL: process.env.PUBLIC_BASE_URL || '',
  LAN_IP: LAN_INFO ? LAN_INFO.ip : '',
  LAN_NIC: LAN_INFO ? LAN_INFO.name : '',
  // 活动信息（写入纪念卡模板与大屏）
  EVENT: {
    brand: '浙江文鼎智源科技有限公司成立仪式',
    title: '同心启新 · 共赴未来',
    subtitle: 'GRAND OPENING',
    tagline: '每一道光点，都是我们新的起点',
    date: '2026.12.18',
    year: 2026
  },
  PATHS: {
    // DATA_DIR 可覆盖数据目录（用于隔离测试，避免与主服务争用同一 db 文件）
    dataDir: DATA_DIR,
    dbFile: path.join(DATA_DIR, 'checkin.db'),
    publicDir: path.join(__dirname, '..', 'public'),
    cardsDir: path.join(__dirname, '..', 'public', 'cards'),
    // 纪念卡生成失败日志（重试耗尽后追加，供人工排查/补生成）
    failureLogFile: path.join(DATA_DIR, 'card-failures.log')
  },
  // 纪念卡图片自动生成重试策略
  CARD_RETRY: {
    maxAttempts: 3,        // 最多尝试次数（首次 + 2 次重试）
    intervalMs: 1500       // 重试扫描间隔
  },
  // resvg-js 中文字体：思源黑体可变字体 Noto Sans SC VF（SIL OFL 1.1，免费商用，随项目打包）
  // 单文件含全部字重（Regular~Bold），不依赖系统字体
  // Windows/CentOS/Ubuntu 渲染完全一致，规避微软雅黑版权风险
  FONT_FILES: [
    path.join(__dirname, '..', 'fonts', 'NotoSansSC-VF.ttf')
  ]
};
