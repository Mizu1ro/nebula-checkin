// 纪念卡图片生成：SVG 模板 + @resvg/resvg-js → PNG 落盘
// 版式对齐 ui设计/手机端签到-操作效果图.html 第三屏（银色鼎形 Logo + 姓名 + 签到序号 + 活动信息 + 编号）
const fs = require('fs');
const path = require('path');
const { Resvg } = require('@resvg/resvg-js');
const { EVENT, PATHS, FONT_FILES } = require('./config');

fs.mkdirSync(PATHS.cardsDir, { recursive: true });

// 银色鼎形 Logo（与效果图同源：由 public/logo.png 白色鼎形抠出 alpha + 银色渐变）
// 以 base64 内嵌进 SVG，resvg 渲染时无外部资源依赖
const DING_B64 = fs.readFileSync(path.join(PATHS.publicDir, 'ding.png')).toString('base64');

// XML 文本转义，避免姓名含特殊字符破坏 SVG
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;'
  }[c]));
}

// 生成纪念卡 SVG 字符串
function buildSvg(data) {
  const { name, checkinNo, cardNo } = data;
  const noStr = String(checkinNo).padStart(3, '0');
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="560" height="800" viewBox="0 0 560 800">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0.85" y2="1">
      <stop offset="0" stop-color="#0c2b55"/>
      <stop offset="0.5" stop-color="#081f42"/>
      <stop offset="1" stop-color="#04122b"/>
    </linearGradient>
    <linearGradient id="silver" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0" stop-color="#ffffff"/>
      <stop offset="0.5" stop-color="#dbe7f5"/>
      <stop offset="1" stop-color="#9fb8d8"/>
    </linearGradient>
    <radialGradient id="glow" cx="0.5" cy="0.34" r="0.55">
      <stop offset="0" stop-color="#7fc1ff" stop-opacity="0.18"/>
      <stop offset="0.55" stop-color="#3a6fc0" stop-opacity="0.12"/>
      <stop offset="1" stop-color="#04122b" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="dingGlow" cx="0.5" cy="0.5" r="0.5">
      <stop offset="0" stop-color="#9ad4ff" stop-opacity="0.30"/>
      <stop offset="1" stop-color="#9ad4ff" stop-opacity="0"/>
    </radialGradient>
  </defs>

  <!-- 背景 -->
  <rect width="560" height="800" rx="22" fill="url(#bg)"/>
  <circle cx="280" cy="272" r="250" fill="url(#glow)"/>

  <!-- 银色边框（外 + 内），与效果图一致：细银线、圆角 -->
  <rect x="24" y="24" width="512" height="752" rx="16" fill="none" stroke="#dbe7f5" stroke-opacity="0.55" stroke-width="1.6"/>
  <rect x="33" y="33" width="494" height="734" rx="11" fill="none" stroke="#dbe7f5" stroke-opacity="0.16" stroke-width="1"/>

  <!-- 卡片标题：✦ 电子纪念卡 ✦ -->
  <g fill="#dbe7f5">
    <path d="M 168 84 L 172 92 L 180 96 L 172 100 L 168 108 L 164 100 L 156 96 L 164 92 Z" opacity="0.9"/>
    <path d="M 392 84 L 396 92 L 404 96 L 396 100 L 392 108 L 388 100 L 380 96 L 388 92 Z" opacity="0.9"/>
  </g>
  <text x="280" y="102" text-anchor="middle" font-size="21" letter-spacing="6" fill="#dbe7f5" font-family="Noto Sans SC">电子纪念卡</text>
  <line x1="130" y1="126" x2="430" y2="126" stroke="#dbe7f5" stroke-opacity="0.35" stroke-width="1"/>

  <!-- 银色鼎形 Logo（与效果图同源） -->
  <circle cx="280" cy="266" r="132" fill="url(#dingGlow)"/>
  <image x="181" y="150" width="198" height="195" preserveAspectRatio="xMidYMid meet"
         xlink:href="data:image/png;base64,${DING_B64}"/>

  <!-- 姓名 -->
  <text x="280" y="424" text-anchor="middle" font-size="52" font-weight="bold" letter-spacing="8" fill="#f4f8fe" font-family="Noto Sans SC">${esc(name)}</text>

  <!-- 第 N 位签到（只展示姓名与签到序号；role/avatar 为数据库预留字段，不展示） -->
  <text x="280" y="463" text-anchor="middle" font-size="17" letter-spacing="2" fill="url(#silver)" font-family="Noto Sans SC">第 ${esc(noStr)} 位签到 · 光点已汇入星云</text>

  <line x1="132" y1="512" x2="428" y2="512" stroke="#dbe7f5" stroke-opacity="0.22" stroke-width="1"/>

  <!-- 活动信息 -->
  <text x="280" y="556" text-anchor="middle" font-size="15" letter-spacing="1" fill="#d5e2f4" font-family="Noto Sans SC">${esc(EVENT.brand)}</text>
  <text x="280" y="586" text-anchor="middle" font-size="14" letter-spacing="2" fill="#a9bfdb" font-family="Noto Sans SC">${esc(EVENT.date)} · ${esc(EVENT.title)}</text>

  <!-- 编号 -->
  <text x="280" y="676" text-anchor="middle" font-size="17" letter-spacing="3" fill="#dbe7f5" font-family="Noto Sans SC">NO. ${esc(cardNo)}</text>
</svg>`;
}

// 故障注入钩子（仅测试/演练用，默认关闭）：
// 设置环境变量 CARD_FAIL_NAMES="姓名1,姓名2" 时，这些姓名渲染会抛错，用于验证失败重试链路
const FAIL_NAMES = new Set(
  (process.env.CARD_FAIL_NAMES || '').split(',').map(s => s.trim()).filter(Boolean)
);

// 渲染并落盘，返回相对访问路径
function generateCard(data) {
  if (FAIL_NAMES.has(data.name)) {
    throw new Error(`[故障注入] 纪念卡渲染模拟失败: ${data.name}`);
  }
  const svg = buildSvg(data);
  const resvg = new Resvg(svg, {
    font: { fontFiles: FONT_FILES, loadSystemFonts: false },
    fitTo: { mode: 'original' }
  });
  const png = resvg.render().asPng();
  const fileName = `${data.cardNo}.png`;
  fs.writeFileSync(path.join(PATHS.cardsDir, fileName), png);
  return `/cards/${fileName}`;
}

module.exports = { generateCard, buildSvg };
