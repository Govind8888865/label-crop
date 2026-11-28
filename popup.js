// ─────────────────────────────────────────────────────────────────────────────
//  Meesho Label SKU & Variant Extractor  –  popup.js  (v3 — grouped products)
//
//  Reads the PDF open in Chrome, extracts SKU / Size / Qty / Color per page
//  using column-position parsing, then splits each SKU into a base product
//  name + embedded color, and renders a grouped product table.
// ─────────────────────────────────────────────────────────────────────────────

pdfjsLib.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL('pdf.worker.min.js');

/* ══════════════════════════════  State  ═══════════════════════════════════ */
let rawExtracted  = [];   // per-label: { sku, size, color, qty, orderNo }
let groupedData   = [];   // [{ product, variants: [{ sku, size, color, qty }], totalQty }]
let flatData      = [];   // flattened for CSV export

/* ══════════════════════════════  DOM  ═════════════════════════════════════ */
const extractBtn   = document.getElementById('extractBtn');
const exportPdfBtn = document.getElementById('exportPdfBtn');
const exportCsvBtn = document.getElementById('exportCsvBtn');
const exportXlsBtn = document.getElementById('exportExcelBtn');
const clearBtn     = document.getElementById('clearBtn');
const statusText   = document.getElementById('statusText');
const spinnerEl    = document.getElementById('spinner');
const statusEl     = document.getElementById('status');
const filterInput  = document.getElementById('filterInput');
const filterRow    = document.getElementById('filterRow');
const summaryRow   = document.getElementById('summaryRow');
const resultTable  = document.getElementById('resultTable');
const resultBody   = document.getElementById('resultBody');

/* ══════════════════════════════  Helpers  ═════════════════════════════════ */
function setStatus(msg, type = '') { statusText.textContent = msg; statusEl.className = type; }
function showSpinner(on) { spinnerEl.classList.toggle('active', on); }
function setExportBtns(on) {
  exportPdfBtn.disabled = !on;
  exportCsvBtn.disabled = !on;
  exportXlsBtn.disabled = !on;
  clearBtn.disabled     = !on;
}


/* ═══════════════════════════  EXTRACT FLOW  ═══════════════════════════════ */

extractBtn.addEventListener('click', async () => {
  extractBtn.disabled = true;
  showSpinner(true);
  setStatus('Accessing current tab…');
  resultTable.style.display = 'none';
  summaryRow.style.display  = 'none';
  filterRow.style.display   = 'none';
  resultBody.innerHTML      = '';
  rawExtracted = []; groupedData = []; flatData = [];

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.url) throw new Error('Could not read the active tab URL.');

    setStatus('Fetching PDF…');
    const resp = await fetch(tab.url);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const arrayBuffer = await resp.arrayBuffer();

    const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
    setStatus(`Processing ${pdf.numPages} page(s)…`);

    for (let p = 1; p <= pdf.numPages; p++) {
      const page = await pdf.getPage(p);
      const tc   = await page.getTextContent();
      const items = tc.items
        .map(it => ({ str: it.str.trim(), x: it.transform[4], y: it.transform[5] }))
        .filter(f => f.str.length > 0);

      const parsed = parseByColumns(items, p);
      if (parsed) rawExtracted.push(parsed);
    }

    if (rawExtracted.length === 0) {
      setStatus('⚠ No labels found. Ensure this is a Meesho shipping label PDF.', 'error');
      extractBtn.disabled = false; showSpinner(false);
      return;
    }

    // Group by base product
    groupedData = buildGroupedData(rawExtracted);
    flatData    = buildFlatData(groupedData);

    renderGroupedTable(groupedData);
    renderSummary(rawExtracted, groupedData);
    setStatus(`✅ Done — ${rawExtracted.length} label(s), ${groupedData.length} product(s).`, 'success');
    setExportBtns(true);

  } catch (err) {
    console.error(err);
    setStatus(`Error: ${err.message}`, 'error');
  }

  extractBtn.disabled = false;
  showSpinner(false);
});


/* ═══════════════════════  COLUMN-AWARE PDF PARSER  ═══════════════════════ */

function parseByColumns(items, pageNum) {
  const headerCandidates = items.filter(it => /^\bSKU\b$/i.test(it.str));
  if (headerCandidates.length === 0) return null;

  const pdItem = items.find(it => /Product\s*Details/i.test(it.str));
  let skuHeader = null;
  for (const h of headerCandidates) {
    if (pdItem && pdItem.y - h.y > 0 && pdItem.y - h.y < 30) { skuHeader = h; break; }
  }
  if (!skuHeader && headerCandidates.length > 0) skuHeader = headerCandidates[0];
  if (!skuHeader) return null;

  const headerY = skuHeader.y;
  const yTol = 5;

  // Identify column X-positions from header row
  const headerRowItems = items.filter(it => Math.abs(it.y - headerY) < yTol)
    .sort((a, b) => a.x - b.x);
  const columns = {};
  for (const h of headerRowItems) {
    columns[h.str.toLowerCase().replace(/[^a-z]/g, '')] = h.x;
  }
  if (!('sku' in columns)) return null;

  // Data row sits just below
  const dataRowItems = items.filter(it =>
    it.y < headerY - yTol && it.y > headerY - 30
  ).sort((a, b) => a.x - b.x);
  if (dataRowItems.length === 0) return null;

  const colNames = Object.keys(columns);
  const colXs    = Object.values(columns);
  function nearest(xPos) {
    let best = colNames[0], bestD = Infinity;
    for (let i = 0; i < colNames.length; i++) {
      const d = Math.abs(xPos - colXs[i]);
      if (d < bestD) { bestD = d; best = colNames[i]; }
    }
    return best;
  }

  const rec = {};
  for (const d of dataRowItems) {
    const col = nearest(d.x);
    rec[col] = rec[col] ? rec[col] + ' ' + d.str : d.str;
  }

  return {
    sku:     (rec['sku']   || '').trim(),
    size:    (rec['size']  || 'N/A').trim(),
    color:   (rec['color'] || rec['colour'] || 'N/A').trim(),
    qty:     parseInt(rec['qty'] || '1', 10) || 1,
    orderNo: (rec['orderno'] || rec['order'] || '').trim()
  };
}


/* ══════════════════════  SKU → BASE PRODUCT SPLITTER  ════════════════════ *
 *                                                                          *
 *  Meesho sellers embed the color/variant inside the SKU string, e.g.:     *
 *    "Bklfly mustard"      → base="Bklfly",     skuColor="mustard"         *
 *    "MAN_NY_2LINE_BLACK"  → base="MAN NY 2LINE", skuColor="BLACK"        *
 *    "black_Tv"            → base="Tv",          skuColor="black"          *
 *    "QUEEN."              → base="QUEEN",       skuColor=""               *
 *                                                                          *
 *  We use the Color column from the label to VALIDATE the split: if the    *
 *  Color column value matches the extracted color, we trust the split.     *
 *  Otherwise we treat the whole SKU as the product name.                   *
 * ════════════════════════════════════════════════════════════════════════ */

const COLOR_WORDS = new Set([
  'black', 'white', 'grey', 'gray', 'beige', 'biege', 'brown', 'red', 'blue',
  'skyblue', 'green', 'yellow', 'pink', 'purple', 'orange', 'maroon', 'mustard',
  'mustar', 'lavender', 'labender', 'rani', 'peach', 'cream', 'navy', 'olive',
  'coral', 'teal', 'magenta', 'burgundy', 'ivory', 'tan', 'khaki', 'turquoise',
  'violet', 'indigo', 'gold', 'silver', 'charcoal', 'rust', 'wine', 'plum',
  'lilac', 'mint', 'sage', 'fuchsia', 'aqua', 'cyan', 'coffee', 'rose',
  'sky', 'light', 'dark',
]);

// Color synonyms: skuColor → possible Color column values
const COLOR_SYNONYMS = {
  'biege':    ['beige'],
  'beige':    ['beige'],
  'mustar':   ['yellow', 'mustard'],
  'mustard':  ['yellow', 'mustard'],
  'skyblue':  ['blue', 'sky blue'],
  'sky blue': ['blue', 'sky blue'],
  'labender': ['purple', 'lavender'],
  'lavender': ['purple', 'lavender'],
  'rani':     ['pink', 'rani'],
  'grey':     ['grey', 'gray'],
  'gray':     ['grey', 'gray'],
  'maroon':   ['maroon', 'red'],
  'peach':    ['peach', 'orange', 'pink'],
};

function colorsMatch(skuColor, columnColor) {
  if (!skuColor || !columnColor) return false;
  const a = skuColor.toLowerCase().trim();
  const b = columnColor.toLowerCase().trim();
  if (a === b) return true;
  // Check synonyms
  const syns = COLOR_SYNONYMS[a];
  if (syns && syns.includes(b)) return true;
  // Check if one contains the other
  if (a.includes(b) || b.includes(a)) return true;
  return false;
}

function extractBaseProduct(sku, colorColumn) {
  // 1. Clean trailing dots, hyphens
  let cleaned = sku.replace(/[\.\-]+$/, '').trim();

  // 2. Normalize: replace _ and - with space for token splitting
  const normalized = cleaned.replace(/[_\-]/g, ' ').replace(/\s+/g, ' ').trim();
  const tokens = normalized.split(' ');

  let colorPart = '';
  let basePart  = '';

  // 3a. Try last 2 tokens as color (e.g. "sky blue")
  if (tokens.length >= 3) {
    const last2 = tokens.slice(-2).join(' ').toLowerCase();
    if (COLOR_WORDS.has(tokens[tokens.length - 2].toLowerCase()) &&
        COLOR_WORDS.has(tokens[tokens.length - 1].toLowerCase())) {
      const candidate = tokens.slice(-2).join(' ');
      const baseCandidate = tokens.slice(0, -2).join(' ');
      if (colorsMatch(candidate, colorColumn)) {
        colorPart = candidate;
        basePart  = baseCandidate;
      }
    }
  }

  // 3b. Try last token as color
  if (!colorPart && tokens.length >= 2) {
    const lastToken = tokens[tokens.length - 1].toLowerCase().replace(/\./g, '');
    if (COLOR_WORDS.has(lastToken)) {
      const candidate = tokens[tokens.length - 1].replace(/\./g, '');
      const baseCandidate = tokens.slice(0, -1).join(' ');
      // Validate: the color from SKU should relate to the Color column
      if (colorsMatch(candidate, colorColumn)) {
        colorPart = candidate;
        basePart  = baseCandidate;
      }
    }
  }

  // 3c. Try first token as color (e.g. "black_Tv")
  if (!colorPart && tokens.length >= 2) {
    const firstToken = tokens[0].toLowerCase();
    if (COLOR_WORDS.has(firstToken)) {
      const candidate = tokens[0];
      const baseCandidate = tokens.slice(1).join(' ');
      if (colorsMatch(candidate, colorColumn)) {
        colorPart = candidate;
        basePart  = baseCandidate;
      }
    }
  }

  // 4. No valid color split found → whole cleaned SKU is the product name
  if (!basePart) {
    basePart  = cleaned.replace(/[\.\-]+$/, '').trim();
    colorPart = '';
  }

  // Clean up
  basePart = basePart.replace(/[\.\-_\s]+$/, '').trim();
  if (!basePart) basePart = cleaned;

  return { base: basePart, skuColor: colorPart };
}


/* ══════════════════════  GROUPING & AGGREGATION  ═════════════════════════ */

function buildGroupedData(rawItems) {
  // Step 1: Extract base product for each item
  const enriched = rawItems.map(item => {
    const { base, skuColor } = extractBaseProduct(item.sku, item.color);
    return { ...item, baseProduct: base, skuColor };
  });

  // Step 2: Group by base product (case-insensitive, ignoring trailing dots)
  const groupMap = {};
  for (const item of enriched) {
    const key = item.baseProduct.toLowerCase()
      .replace(/[\.\s_\-]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    if (!groupMap[key]) {
      groupMap[key] = { product: item.baseProduct, variantMap: {} };
    }

    // Sub-group by SKU + size + color
    const cleanSku = item.sku.replace(/[\.\-]+$/, '').trim() || item.sku;
    const vKey = `${cleanSku}||${item.size}||${item.color}`;
    if (!groupMap[key].variantMap[vKey]) {
      groupMap[key].variantMap[vKey] = {
        sku: cleanSku,
        size: item.size,
        color: item.color,
        qty: 0,
        orders: []
      };
    }
    groupMap[key].variantMap[vKey].qty += item.qty;
    if (item.orderNo) groupMap[key].variantMap[vKey].orders.push(item.orderNo);
  }

  // Step 3: Convert to array
  return Object.values(groupMap).map(g => {
    const variants = Object.values(g.variantMap)
      .sort((a, b) => a.sku.localeCompare(b.sku) || a.size.localeCompare(b.size) || a.color.localeCompare(b.color));
    const totalQty = variants.reduce((s, v) => s + v.qty, 0);
    return { product: g.product, variants, totalQty };
  }).sort((a, b) => a.product.localeCompare(b.product));
}

function buildFlatData(grouped) {
  const rows = [];
  for (const g of grouped) {
    for (const v of g.variants) {
      rows.push({
        product: g.product,
        sku: v.sku,
        size: v.size,
        color: v.color,
        qty: v.qty
      });
    }
  }
  return rows;
}


/* ══════════════════════════════  RENDERING  ═══════════════════════════════ */

function renderGroupedTable(grouped) {
  resultBody.innerHTML = '';
  let idx = 0;

  for (const group of grouped) {
    // Product header row
    const headerTr = document.createElement('tr');
    headerTr.className = 'product-row';
    headerTr.dataset.product = group.product.toLowerCase();
    headerTr.innerHTML = `
      <td colspan="5" class="product-header">
        <span class="toggle-icon">▼</span>
        <strong>${escHtml(group.product)}</strong>
        <span class="product-meta">${group.variants.length} variant(s) • ${group.totalQty} pcs</span>
      </td>
    `;
    resultBody.appendChild(headerTr);

    // Click to toggle variants
    headerTr.addEventListener('click', () => {
      const icon = headerTr.querySelector('.toggle-icon');
      const isOpen = icon.textContent === '▼';
      icon.textContent = isOpen ? '▶' : '▼';
      let next = headerTr.nextElementSibling;
      while (next && next.classList.contains('variant-row')) {
        next.style.display = isOpen ? 'none' : '';
        next = next.nextElementSibling;
      }
    });

    // Variant rows
    for (const v of group.variants) {
      idx++;
      const tr = document.createElement('tr');
      tr.className = 'variant-row';
      tr.dataset.product = group.product.toLowerCase();
      tr.dataset.sku     = v.sku.toLowerCase();
      tr.dataset.size    = v.size.toLowerCase();
      tr.dataset.color   = v.color.toLowerCase();
      tr.innerHTML = `
        <td class="idx-cell">${idx}</td>
        <td class="sku-cell">${escHtml(v.sku)}</td>
        <td class="variant-cell">${escHtml(v.size)}</td>
        <td class="variant-cell">${escHtml(v.color)}</td>
        <td class="qty-cell">${v.qty}</td>
      `;
      resultBody.appendChild(tr);
    }
  }

  resultTable.style.display = 'table';
  filterRow.style.display   = 'block';
}

function renderSummary(rawItems, grouped) {
  document.getElementById('totalLabels').textContent = rawItems.length;
  document.getElementById('uniqueSkus').textContent  = grouped.length;
  const totalQty = grouped.reduce((s, g) => s + g.totalQty, 0);
  document.getElementById('totalQty').textContent    = totalQty;
  summaryRow.style.display = 'flex';
}


/* ════════════════════════════  FILTER  ════════════════════════════════════ */

filterInput.addEventListener('input', () => {
  const q = filterInput.value.toLowerCase().trim();
  // Show/hide product groups
  document.querySelectorAll('#resultBody tr.product-row').forEach(pRow => {
    const productName = pRow.dataset.product;
    const productMatch = productName.includes(q);

    // Check if any variant in this group matches
    let anyVariantMatch = false;
    let next = pRow.nextElementSibling;
    while (next && next.classList.contains('variant-row')) {
      const varMatch = next.dataset.sku.includes(q) ||
                       next.dataset.size.includes(q) ||
                       next.dataset.color.includes(q) ||
                       next.dataset.product.includes(q);
      if (varMatch || productMatch) {
        next.style.display = '';
        anyVariantMatch = true;
      } else {
        next.style.display = 'none';
      }
      next = next.nextElementSibling;
    }

    pRow.style.display = (productMatch || anyVariantMatch) ? '' : 'none';
    if (productMatch || anyVariantMatch) {
      pRow.querySelector('.toggle-icon').textContent = '▼';
    }
  });
});


/* ══════════════════════════════  CLEAR  ═══════════════════════════════════ */

clearBtn.addEventListener('click', () => {
  rawExtracted = []; groupedData = []; flatData = [];
  resultBody.innerHTML      = '';
  resultTable.style.display = 'none';
  summaryRow.style.display  = 'none';
  filterRow.style.display   = 'none';
  filterInput.value         = '';
  setExportBtns(false);
  setStatus('Cleared. Open a Meesho label PDF and click Extract.');
});


/* ══════════════════════════════  PDF EXPORT  ══════════════════════════════ */

exportPdfBtn.addEventListener('click', () => {
  if (!flatData.length) return;

  try {
    const { jsPDF } = window.jspdf;
    if (typeof jsPDF.API.autoTable !== 'function' && window.jspdfAutoTable) {
      if (typeof window.jspdfAutoTable.applyPlugin === 'function') {
        window.jspdfAutoTable.applyPlugin(jsPDF);
      }
    }

    const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });

    // Top Header Banner (Meesho Purple)
    doc.setFillColor(155, 39, 176);
    doc.rect(0, 0, 210, 24, 'F');

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(15);
    doc.setTextColor(255, 255, 255);
    doc.text('Meesho Label - SKU & Variant Manifest', 14, 11);

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8.5);
    doc.setTextColor(235, 215, 245);
    const dateStr = new Date().toLocaleString();
    doc.text(`Generated: ${dateStr}  |  Warehouse Pick & Pack Manifest`, 14, 18);

    // Summary Statistics Box
    doc.setFillColor(248, 244, 251);
    doc.setDrawColor(224, 212, 240);
    doc.roundedRect(14, 28, 182, 13, 2, 2, 'FD');

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(9.5);
    doc.setTextColor(106, 13, 138);

    const totalLabelsCount = rawExtracted.length;
    const totalProductsCount = groupedData.length;
    const totalQtyCount = flatData.reduce((s, r) => s + r.qty, 0);

    doc.text(`Total Labels: ${totalLabelsCount}`, 20, 36.5);
    doc.text(`Products: ${totalProductsCount}`, 85, 36.5);
    doc.text(`Total Pieces: ${totalQtyCount}`, 145, 36.5);

    // Prepare table rows
    const rows = flatData.map((r, i) => [
      i + 1,
      r.product,
      r.sku,
      r.size,
      r.color,
      r.qty
    ]);

    doc.autoTable({
      startY: 45,
      margin: { left: 14, right: 14 },
      head: [['#', 'Product Name', 'SKU', 'Size', 'Color', 'Qty']],
      body: rows,
      foot: [['', 'Total', '', '', '', `${totalQtyCount} pcs`]],
      theme: 'grid',
      headStyles: {
        fillColor: [155, 39, 176],
        textColor: [255, 255, 255],
        fontStyle: 'bold',
        fontSize: 9,
        halign: 'left'
      },
      footStyles: {
        fillColor: [243, 229, 245],
        textColor: [106, 13, 138],
        fontStyle: 'bold',
        fontSize: 9
      },
      bodyStyles: {
        fontSize: 8.5,
        textColor: [50, 50, 50],
        lineColor: [240, 232, 248]
      },
      alternateRowStyles: {
        fillColor: [250, 245, 252]
      },
      columnStyles: {
        0: { cellWidth: 10, halign: 'center', textColor: [140, 140, 140] },
        1: { cellWidth: 44, fontStyle: 'bold', textColor: [106, 13, 138] },
        2: { cellWidth: 54, textColor: [40, 40, 40] },
        3: { cellWidth: 28, halign: 'center' },
        4: { cellWidth: 26, halign: 'center' },
        5: { cellWidth: 20, halign: 'center', fontStyle: 'bold', textColor: [46, 125, 50] }
      },
      didDrawPage: function(data) {
        const pageCount = doc.internal.getNumberOfPages();
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(8);
        doc.setTextColor(150, 150, 150);
        doc.text(
          `Page ${data.pageNumber} of ${pageCount}`,
          doc.internal.pageSize.width - 28,
          doc.internal.pageSize.height - 8
        );
        doc.text(
          'Meesho Label SKU Extractor',
          14,
          doc.internal.pageSize.height - 8
        );
      }
    });

    doc.save(`meesho_manifest_${datestamp()}.pdf`);
  } catch (err) {
    console.error('PDF export error:', err);
    setStatus(`PDF export failed: ${err.message}`, 'error');
  }
});


/* ══════════════════════════════  CSV EXPORT  ══════════════════════════════ */

exportCsvBtn.addEventListener('click', () => {
  if (!flatData.length) return;

  const rows = [
    ['#', 'Product Name', 'SKU', 'Size', 'Color', 'Qty'],
    ...flatData.map((r, i) => [i + 1, r.product, r.sku, r.size, r.color, r.qty])
  ];

  const csv = rows
    .map(row => row.map(c => `"${String(c).replace(/"/g, '""')}"`).join(','))
    .join('\r\n');

  downloadFile(
    `meesho_products_${datestamp()}.csv`,
    'data:text/csv;charset=utf-8,' + encodeURIComponent(csv)
  );
});


/* ═════════════════════════════  EXCEL EXPORT  ═════════════════════════════ */

exportXlsBtn.addEventListener('click', () => {
  if (!flatData.length) return;

  const rows = [
    ['#', 'Product Name', 'SKU', 'Size', 'Color', 'Qty'],
    ...flatData.map((r, i) => [i + 1, r.product, r.sku, r.size, r.color, r.qty])
  ];

  const tableHtml = `
<html xmlns:o="urn:schemas-microsoft-com:office:office"
      xmlns:x="urn:schemas-microsoft-com:office:excel"
      xmlns="http://www.w3.org/TR/REC-html40">
<head><meta charset="UTF-8">
<!--[if gte mso 9]><xml><x:ExcelWorkbook><x:ExcelWorksheets>
  <x:ExcelWorksheet><x:Name>Meesho Products</x:Name>
  <x:WorksheetOptions><x:DisplayGridlines/></x:WorksheetOptions>
</x:ExcelWorksheet></x:ExcelWorksheets></x:ExcelWorkbook></xml><![endif]-->
</head>
<body>
<table>
${rows.map(row =>
  '<tr>' + row.map(c => `<td>${escHtml(String(c))}</td>`).join('') + '</tr>'
).join('\n')}
</table>
</body></html>`;

  downloadFile(
    `meesho_products_${datestamp()}.xls`,
    'data:application/vnd.ms-excel;charset=utf-8,' + encodeURIComponent(tableHtml)
  );
});


/* ═════════════════════════════  UTILITIES  ════════════════════════════════ */

function downloadFile(name, uri) {
  const a = document.createElement('a');
  a.href = uri; a.download = name;
  document.body.appendChild(a); a.click(); document.body.removeChild(a);
}
function datestamp() { return new Date().toISOString().slice(0, 10); }
function escHtml(s) {
  return s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}
