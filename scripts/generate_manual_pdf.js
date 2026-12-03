/**
 * Lina Manufacturing · Enterprise Stock Verification Cloud
 * Automated PDF Generator for Role-Based User Manual
 *
 * Converts docs/USER_MANUAL.md into docs/LINA_USER_MANUAL.pdf
 * with rendered Mermaid diagrams, crisp UI wireframes, role badges,
 * A4 headers, footers, and automatic page numbering.
 */

const fs = require('fs');
const path = require('path');
const { marked } = require('marked');
const puppeteer = require('puppeteer-core');

const CHROME_PATH = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const EDGE_PATH = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

async function main() {
  const mdPath = path.join(__dirname, '..', 'docs', 'USER_MANUAL.md');
  const pdfPath = path.join(__dirname, '..', 'docs', 'LINA_USER_MANUAL.pdf');

  if (!fs.existsSync(mdPath)) {
    console.error('Markdown file not found:', mdPath);
    process.exit(1);
  }

  const mdContent = fs.readFileSync(mdPath, 'utf8');

  const renderer = new marked.Renderer();
  const originalCodeRenderer = renderer.code.bind(renderer);
  renderer.code = function (token) {
    const code = typeof token === 'object' ? token.text : arguments[0];
    const lang = typeof token === 'object' ? token.lang : arguments[1];

    if (lang === 'mermaid') {
      return `<div class="mermaid">${code}</div>`;
    }
    return originalCodeRenderer(token);
  };

  marked.setOptions({
    renderer,
    gfm: true,
    breaks: false
  });

  const htmlBody = marked.parse(mdContent);

  const fullHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Lina Manufacturing · Role-Based System User Manual</title>
  <script src="https://cdn.jsdelivr.net/npm/mermaid@10/dist/mermaid.min.js"></script>
  <style>
    @page {
      size: A4;
      margin: 18mm 14mm 18mm 14mm;
    }

    * {
      box-sizing: border-box;
      -webkit-print-color-adjust: exact !important;
      print-color-adjust: exact !important;
    }

    body {
      font-family: 'Segoe UI', -apple-system, BlinkMacSystemFont, Roboto, Helvetica, Arial, sans-serif;
      font-size: 9.8pt;
      line-height: 1.52;
      color: #1e293b;
      background: #ffffff;
      margin: 0;
      padding: 0;
    }

    h1 {
      font-size: 19pt;
      font-weight: 800;
      color: #0369a1;
      border-bottom: 2.5px solid #0284c7;
      padding-bottom: 6px;
      margin-top: 0;
      margin-bottom: 10pt;
    }

    h2 {
      font-size: 13.5pt;
      font-weight: 700;
      color: #0f172a;
      border-bottom: 1.5px solid #cbd5e1;
      padding-bottom: 4px;
      margin-top: 18pt;
      margin-bottom: 8pt;
      page-break-after: avoid;
      break-after: avoid;
    }

    h3 {
      font-size: 11.2pt;
      font-weight: 700;
      color: #0369a1;
      margin-top: 13pt;
      margin-bottom: 5pt;
      page-break-after: avoid;
      break-after: avoid;
    }

    h4 {
      font-size: 10pt;
      font-weight: 700;
      color: #334155;
      margin-top: 10pt;
      margin-bottom: 4pt;
      page-break-after: avoid;
      break-after: avoid;
    }

    p {
      margin: 0 0 7pt 0;
    }

    ul, ol {
      margin: 0 0 9pt 0;
      padding-left: 18pt;
    }

    li {
      margin-bottom: 3pt;
    }

    table {
      width: 100%;
      border-collapse: collapse;
      margin: 8pt 0 13pt 0;
      font-size: 8.4pt;
      page-break-inside: avoid;
      break-inside: avoid;
    }

    th {
      background-color: #0f172a !important;
      color: #ffffff !important;
      font-weight: 700;
      text-align: left;
      padding: 6pt 7pt;
      border: 1px solid #334155;
    }

    td {
      padding: 5pt 7pt;
      border: 1px solid #cbd5e1;
      vertical-align: top;
    }

    tr:nth-child(even) {
      background-color: #f8fafc !important;
    }

    pre {
      background-color: #f8fafc !important;
      border: 1px solid #cbd5e1;
      border-left: 3.5px solid #0284c7;
      border-radius: 5px;
      padding: 8pt 10pt;
      font-family: 'Cascadia Mono', 'Consolas', 'Courier New', monospace;
      font-size: 7.2pt;
      line-height: 1.35;
      color: #0f172a;
      overflow: hidden;
      margin: 8pt 0 12pt 0;
      page-break-inside: avoid;
      break-inside: avoid;
      white-space: pre;
    }

    code {
      font-family: 'Cascadia Mono', 'Consolas', monospace;
      font-size: 8.4pt;
      background-color: #f1f5f9;
      color: #0369a1;
      padding: 1pt 3.5pt;
      border-radius: 3px;
    }

    pre code {
      background-color: transparent !important;
      color: inherit;
      padding: 0;
      font-size: 7.2pt;
    }

    blockquote {
      margin: 8pt 0 12pt 0;
      padding: 7pt 12pt;
      border-left: 4px solid #0284c7;
      background-color: #f0f9ff !important;
      color: #0c4a6e;
      page-break-inside: avoid;
      break-inside: avoid;
    }

    .mermaid {
      margin: 10pt 0 14pt 0;
      text-align: center;
      page-break-inside: avoid;
      break-inside: avoid;
      background-color: #ffffff;
      padding: 8pt;
      border: 1px solid #e2e8f0;
      border-radius: 6px;
    }

    .mermaid svg {
      max-width: 100% !important;
      height: auto !important;
    }

    hr {
      border: 0;
      height: 1px;
      background: #cbd5e1;
      margin: 14pt 0;
    }
  </style>
</head>
<body>
  ${htmlBody}
  <script>
    mermaid.initialize({
      startOnLoad: true,
      theme: 'neutral',
      securityLevel: 'loose',
      fontFamily: 'Segoe UI, sans-serif'
    });
  </script>
</body>
</html>`;

  let executablePath = '';
  if (fs.existsSync(CHROME_PATH)) {
    executablePath = CHROME_PATH;
  } else if (fs.existsSync(EDGE_PATH)) {
    executablePath = EDGE_PATH;
  } else {
    throw new Error('Neither Google Chrome nor Microsoft Edge was found on system.');
  }

  const browser = await puppeteer.launch({
    executablePath,
    headless: 'new',
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu', '--disable-dev-shm-usage']
  });

  const page = await browser.newPage();
  await page.setViewport({ width: 1200, height: 1600 });
  await page.setContent(fullHtml, { waitUntil: 'networkidle0', timeout: 60000 });
  await new Promise(r => setTimeout(r, 2000));

  await page.pdf({
    path: pdfPath,
    format: 'A4',
    printBackground: true,
    displayHeaderFooter: true,
    headerTemplate: `
      <div style="font-size: 7.5pt; font-family: Segoe UI, sans-serif; width: 100%; display: flex; justify-content: space-between; color: #64748b; padding: 0 14mm; border-bottom: 1px solid #e2e8f0; padding-bottom: 3px;">
        <span><strong>LINA MANUFACTURING</strong> · Enterprise Stock Verification Cloud</span>
        <span>Role-Based User Manual</span>
      </div>
    `,
    footerTemplate: `
      <div style="font-size: 7.5pt; font-family: Segoe UI, sans-serif; width: 100%; display: flex; justify-content: space-between; color: #64748b; padding: 0 14mm; border-top: 1px solid #e2e8f0; padding-top: 3px;">
        <span>Operations &amp; Compliance Guide (Non-Confidential Reference)</span>
        <span>Page <span class="pageNumber"></span> of <span class="totalPages"></span></span>
      </div>
    `,
    margin: {
      top: '18mm',
      bottom: '18mm',
      left: '14mm',
      right: '14mm'
    }
  });

  await browser.close();

  const stats = fs.statSync(pdfPath);
  console.log(`Generated ${pdfPath} (${(stats.size / 1024).toFixed(1)} KB)`);
}

main().catch(err => {
  console.error('Manual PDF generation failed:', err);
  process.exit(1);
});
