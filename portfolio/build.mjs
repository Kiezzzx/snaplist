// Builds the job-application portfolio PDF from docs/screenshots.
//
//   node portfolio/build.mjs   →   portfolio/snaplist-portfolio.pdf
//
// Edit copy/numbers in CONTENT, screenshot framing in CROPS. The build fails
// (exit 1) if any page overflows, an image is distorted, the CJK font is not
// embedded, the page count drifts, or the file exceeds the 10 MB upload cap.

import { chromium } from '@playwright/test';
import sharp from 'sharp';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SHOTS = path.resolve(HERE, '../docs/screenshots');
const BUILD = path.join(HERE, '.build');
const OUT = path.join(HERE, 'snaplist-portfolio.pdf');
const MAX_BYTES = 10 * 1024 * 1024;
const EXPECTED_PAGES = 3;

// Only facts verifiable from the repo. Check the source noted beside each number before changing it.
const CONTENT = {
  author: '赵玺',
  role: 'AI 应用开发工程师',
  liveUrl: 'https://snaplist-theta.vercel.app', // snaplist.vercel.app is someone else's app
  repoUrl: 'https://github.com/Kiezzzx/snaplist',
  period: '2026.05 – 2026.08', // first/last commit dates
  stack: ['Next.js', 'TypeScript', 'Gemini', 'PostgreSQL', 'Drizzle ORM', 'Vercel'],
  unitTests: 21, // npx vitest run
  e2eTests: 7, // committed specs only — CI can't run uncommitted ones (npx playwright test --list)
};

// Pixel coordinates in the original screenshots (desktop 2880×1800 = 1440×900 @2x, mobile 1290×2796).
// Crops are lossless and never resampled, so the PDF keeps full screenshot resolution.
const CROPS = {
  hero: { src: 'hero-facebook.png' },
  upload: { src: 'empty-state.png', left: 79, top: 389, width: 1188, height: 576 },
  extract: { src: 'mobile.png', left: 0, top: 100, width: 1290, height: 2530 }, // stops above the cut-off Notes field
  history: { src: 'dashboard.png', left: 461, top: 245, width: 1958, height: 1238 },
  facebook: { src: 'hero-facebook.png', left: 1365, top: 670, width: 1421, height: 648 },
  ebay: { src: 'platform-ebay.png', left: 1365, top: 670, width: 1421, height: 784 }, // stops above the half-cut SHIPPING line
  rednote: { src: 'platform-rednote.png', left: 1365, top: 670, width: 1421, height: 648 },
};

const host = (u) => u.replace(/^https?:\/\//, '');
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function footer(n) {
  return `<footer><span>${esc(CONTENT.author)} | ${esc(CONTENT.role)} | ${esc(host(CONTENT.liveUrl))}</span><span>${n} / ${EXPECTED_PAGES}</span></footer>`;
}

function pages(img) {
  const C = CONTENT;
  const tech = [
    ['结构化输出', 'Zod schema + generateObject 约束 AI 返回字段，类目和成色为固定枚举'],
    ['错误隔离', '三个平台各发各的请求，单个平台失败不影响另外两个；三个都成功才标记为已生成'],
    ['限流 fail-open', '匿名用户每 24 小时 3 次；Redis 超时或出错时直接放行，避免限流组件拖垮上传'],
    ['测试与 CI', `${C.unitTests} 个单元测试 + ${C.e2eTests} 个 E2E 测试；GitHub Actions 按类型检查 → 单测 → E2E 三阶段执行`],
  ];

  const p1 = `
  <section class="page">
    <div class="eyebrow">个人项目 · ${esc(C.period)}</div>
    <h1>Snaplist</h1>
    <p class="subtitle">面向二手转卖场景的 AI 商品发布生成器</p>
    <p class="lede">上传一张商品照片，AI 识别品牌、型号、成色和参考价；确认后同时为 Facebook Marketplace、eBay、小红书生成风格各异的发布文案。</p>
    <div class="links">
      <div><span class="k">线上演示</span><a href="${C.liveUrl}">${esc(host(C.liveUrl))}</a></div>
      <div><span class="k">源代码</span><a href="${C.repoUrl}">${esc(host(C.repoUrl))}</a></div>
    </div>
    <div class="chips">${C.stack.map((s) => `<span>${esc(s)}</span>`).join('')}</div>
    <figure class="hero">
      <img src="${img.hero}" alt="">
      <figcaption>主界面：左侧为商品照片和 AI 预填的信息，右侧按平台分页、实时流式输出文案</figcaption>
    </figure>
    <div class="facts">
      <div><b>3</b><span>个发布平台</span></div>
      <div><b>2</b><span>种输出语言（英 / 中）</span></div>
      <div><b>3</b><span>路并行流式生成</span></div>
    </div>
    <div class="tech">
      <h3>技术要点</h3>
      <ul>${tech.map(([k, v]) => `<li><b>${esc(k)}</b>${esc(v)}</li>`).join('')}</ul>
    </div>
    ${footer(1)}
  </section>`;

  const steps = [
    ['上传照片', '拖入或选择商品照片，浏览器端先压缩为 ≤1024px 的 WebP 再上传。', img.upload, 100],
    ['AI 识别，人工确认', 'Gemini Vision 返回类目、品牌、型号、成色和参考价并预填表单；用户改过的字段不会被 AI 覆盖。', img.extract, 44],
    ['生成并保存', '确认后三个平台并行生成文案，结果写入 PostgreSQL，可在历史记录中回看。', img.history, 100],
  ];
  const p2 = `
  <section class="page">
    <h2>核心流程</h2>
    <p class="section-sub">从一张照片到可发布的文案</p>
    <div class="steps">
      ${steps.map(([title, desc, src, w], i) => `
      <div class="step">
        <div class="media"><img class="shot" style="width:${w}mm" src="${src}" alt=""></div>
        <div class="cap"><span class="num">0${i + 1}</span><h3>${esc(title)}</h3><p>${esc(desc)}</p></div>
      </div>`).join('')}
    </div>
    <p class="next">三个平台的生成结果对比 →&nbsp;下一页</p>
    ${footer(2)}
  </section>`;

  const platforms = [
    ['Facebook Marketplace', '英文 · 口语化', '本地卖家口吻：一句话概述、要点列表，结尾给出自提和付款方式。', img.facebook],
    ['eBay', '英文 · 专业结构化', 'SEO 标题、状况摘要、物品规格分段呈现，如实描述成色，减少售后纠纷。', img.ebay],
    ['小红书', '简体中文 · 简洁直接', '短句直给价格、成色和交易方式并附话题标签；不用“姐妹们”这类网红话术。', img.rednote],
  ];
  const p3 = `
  <section class="page">
    <h2>同一件商品，三种平台写法</h2>
    <p class="section-sub">每个平台一套独立的 prompt，语言、语气和结构都按该平台的习惯调整</p>
    <div class="compare">
      ${platforms.map(([name, tag, desc, src]) => `
      <div class="row">
        <div class="label"><h3>${esc(name)}</h3><div class="tag">${esc(tag)}</div><p>${esc(desc)}</p></div>
        <img class="shot" src="${src}" alt="">
      </div>`).join('')}
    </div>
    ${footer(3)}
  </section>`;

  return [p1, p2, p3];
}

const CSS = `
@page { size: A4; margin: 0; }
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; }
body {
  /* Microsoft YaHei is a static TrueType font, so Chromium embeds it as real text (CIDFontType2);
     variable CJK fonts can be flattened to Type3 glyphs that are not searchable. */
  font-family: "Microsoft YaHei", "PingFang SC", "Noto Sans SC", "Source Han Sans SC", sans-serif;
  color: #111; font-size: 9.5pt; line-height: 1.55;
  -webkit-print-color-adjust: exact; print-color-adjust: exact;
}
.page { width: 210mm; height: 297mm; padding: 16mm 20mm 20mm; position: relative; overflow: hidden; break-after: page; }
.page:last-child { break-after: auto; }
footer {
  position: absolute; left: 20mm; right: 20mm; bottom: 9mm;
  display: flex; justify-content: space-between;
  border-top: 0.25mm solid #d9d9d9; padding-top: 2.2mm; font-size: 7.5pt; color: #8a8a8a;
}
a { color: #111; text-decoration: none; border-bottom: 0.2mm solid #bbb; }
img { display: block; }
.shot, .hero img { border: 0.25mm solid #dcdcdc; }
h2 { font-size: 17pt; margin: 0 0 1mm; }
h3 { font-size: 10.5pt; margin: 0 0 1mm; }
.section-sub { font-size: 9pt; color: #777; margin: 0 0 7mm; }

.eyebrow { font-size: 8pt; letter-spacing: 0.08em; color: #8a8a8a; }
h1 { font-size: 30pt; line-height: 1.1; margin: 2mm 0 1.5mm; letter-spacing: -0.01em; }
.subtitle { font-size: 13pt; margin: 0 0 3mm; color: #222; }
.lede { font-size: 9.5pt; color: #555; margin: 0 0 5mm; max-width: 150mm; }
.links { display: flex; gap: 10mm; margin-bottom: 4mm; font-size: 9pt; }
.links .k { color: #8a8a8a; margin-right: 2.5mm; }
.chips { display: flex; flex-wrap: wrap; gap: 2mm; margin-bottom: 7mm; }
.chips span { border: 0.25mm solid #cfcfcf; border-radius: 1mm; padding: 0.6mm 2.4mm; font-size: 8pt; color: #333; }
.hero { margin: 0; }
.hero img { width: 100%; height: auto; }
figcaption { font-size: 8pt; color: #777; margin-top: 2mm; }
.facts { display: flex; margin-top: 7mm; border-top: 0.25mm solid #e5e5e5; }
.facts div { flex: 1; padding-top: 3.5mm; }
.facts b { display: block; font-size: 20pt; line-height: 1.1; }
.facts span { font-size: 8.5pt; color: #666; }
.tech { margin-top: 7mm; border-top: 0.25mm solid #e5e5e5; padding-top: 3.5mm; }
.tech ul { list-style: none; margin: 1.5mm 0 0; padding: 0; display: grid; grid-template-columns: 1fr 1fr; gap: 2.5mm 8mm; }
.tech li { font-size: 8.5pt; color: #555; line-height: 1.5; }
.tech li b { display: block; color: #111; font-size: 9pt; }

.steps { display: flex; flex-direction: column; gap: 7mm; }
.step { display: grid; grid-template-columns: 100mm 1fr; gap: 8mm; align-items: center; }
.step .shot { height: auto; }
.step .cap p { margin: 0; color: #555; font-size: 9pt; }
.num { display: block; font-size: 9pt; font-weight: 700; color: #9a9a9a; letter-spacing: 0.06em; margin-bottom: 1mm; }
.next { margin-top: 5mm; font-size: 8.5pt; color: #999; text-align: right; }

.compare { display: flex; flex-direction: column; gap: 6mm; }
.row { display: flex; gap: 6mm; align-items: flex-start; }
.row .label { width: 32mm; flex: none; }
.row .label .tag { font-size: 8pt; color: #8a8a8a; margin-bottom: 1.5mm; }
.row .label p { margin: 0; font-size: 8.5pt; color: #555; line-height: 1.5; }
.row .shot { width: 132mm; height: auto; flex: none; }
`;

async function cropAll() {
  await fs.mkdir(BUILD, { recursive: true });
  const out = {};
  for (const [key, c] of Object.entries(CROPS)) {
    const dest = path.join(BUILD, `${key}.png`);
    let pipe = sharp(path.join(SHOTS, c.src));
    if (c.width) pipe = pipe.extract({ left: c.left, top: c.top, width: c.width, height: c.height });
    await pipe.png({ compressionLevel: 9 }).toFile(dest);
    out[key] = pathToFileURL(dest).href;
  }
  return out;
}

async function main() {
  const img = await cropAll();
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>Snaplist 作品集 · ${esc(CONTENT.author)}</title><style>${CSS}</style></head><body>${pages(img).join('')}</body></html>`;
  const htmlPath = path.join(BUILD, 'portfolio.html');
  await fs.writeFile(htmlPath, html, 'utf8');

  const browser = await chromium.launch();
  const page = await browser.newPage();
  await page.emulateMedia({ media: 'print' });
  await page.goto(pathToFileURL(htmlPath).href, { waitUntil: 'load' });
  await page.evaluate(() => document.fonts.ready);

  const problems = await page.evaluate(() => {
    const errs = [];
    document.querySelectorAll('.page').forEach((pg, i) => {
      const footerTop = pg.querySelector('footer').getBoundingClientRect().top;
      pg.querySelectorAll(':scope > :not(footer)').forEach((el) => {
        const over = el.getBoundingClientRect().bottom - (footerTop - 2);
        if (over > 0) errs.push(`第 ${i + 1} 页内容压到页脚（超出 ${over.toFixed(1)}px）`);
      });
      if (pg.scrollHeight > pg.clientHeight + 1) errs.push(`第 ${i + 1} 页内容溢出`);
    });
    document.querySelectorAll('img').forEach((im) => {
      const name = im.src.split('/').pop();
      if (!im.complete || im.naturalWidth === 0) return errs.push(`图片未加载：${name}`);
      const r = im.getBoundingClientRect();
      const skew = (r.width - 2) / (r.height - 2) / (im.naturalWidth / im.naturalHeight) - 1; // -2: border
      if (Math.abs(skew) > 0.02) errs.push(`图片变形：${name}（比例偏差 ${(skew * 100).toFixed(1)}%）`);
    });
    return errs;
  });
  const cjkOk = await page.evaluate(() => document.fonts.check('12px "Microsoft YaHei"') || document.fonts.check('12px "PingFang SC"'));

  await page.pdf({ path: OUT, format: 'A4', printBackground: true, preferCSSPageSize: true });
  await browser.close();

  const bytes = await fs.readFile(OUT);
  const raw = bytes.toString('latin1');
  const pageCount = (raw.match(/\/Type\s*\/Page(?![s\w])/g) || []).length;
  const fonts = [...new Set((raw.match(/\/BaseFont\s*\/[^\s/>\]]+/g) || []).map((f) => f.replace(/\/BaseFont\s*\//, '').replace(/^[A-Z]{6}\+/, '')))];

  if (pageCount !== EXPECTED_PAGES) problems.push(`PDF 页数为 ${pageCount}，应为 ${EXPECTED_PAGES}（可能有空白页或内容被挤到下一页）`);
  if (!cjkOk) problems.push('未找到中文字体（Microsoft YaHei / PingFang SC），中文可能乱码');
  if (/\/Subtype\s*\/Type3/.test(raw)) problems.push('存在 Type3 字体（文字被转成图形，无法复制或检索）');
  if (bytes.length > MAX_BYTES) problems.push(`文件 ${(bytes.length / 1048576).toFixed(2)} MB，超过 10 MB`);

  console.log(`PDF: ${path.relative(process.cwd(), OUT)}`);
  console.log(`页数: ${pageCount}   大小: ${(bytes.length / 1048576).toFixed(2)} MB`);
  console.log(`嵌入字体: ${fonts.join(', ') || '(无)'}`);
  if (problems.length) {
    console.error('\n检查未通过：\n- ' + problems.join('\n- '));
    process.exit(1);
  }
  console.log('检查通过：无溢出、无变形、字体已嵌入、页数正确、大小合规');
}

main().catch((e) => { console.error(e); process.exit(1); });
