/*
Licensed per https://github.com/privacy-tech-lab/gpc-optmeowt/blob/main/LICENSE.md
privacy-tech-lab, https://privacytechlab.org/
*/

/*
complianceData.js
================================================================================
Fetches and processes GPC compliance data from state-specific CSV files hosted
in the gpc-web-ui repo under client/crawl-data/<STATE>/.

Instead of reading a states.json config, the newest CSV for a state is found by
listing that folder through the GitHub contents API and picking the file with
the latest period in its name (e.g. "Crawl_Data_CA - AugSep2026.csv").

Compliance is determined exclusively by the `complianceClassification` column
in the CSV. The parsed JSON object is attached to each domain entry as
`classification` so the popup can show per-family status
(USPS, OptanonConsent, Well-known, GPP).
*/

// ---- Config -------------------------------------------------------------
//const REPO = 'privacy-tech-lab/gpc-web-ui';
const BRANCH = 'main';
//const CRAWL_DATA_DIR = 'client/crawl-data';

const REPO = 'mccoogp/temp-crawl-data';
const CRAWL_DATA_DIR = 'crawl-data';


// Human-readable state names
export const STATE_NAMES = {
  CA: 'California',
  CO: 'Colorado',
  CT: 'Connecticut',
};

// Subfolder of client/crawl-data/ for each state
const STATE_FOLDERS = {
  CA: 'CA',
  CO: 'CO',
  CT: 'CT',
};

// Cache TTL: 24 hours
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

const MONTHS = ['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'];

// "Crawl_Data_CA - AugSep2026.csv" -> 202609 (year*100 + LAST month in the range)
function periodScore(filename) {
  const m = filename.match(/-\s*([A-Za-z]+)(\d{4})\.csv$/i);
  if (!m) return 0;
  const months = m[1].toLowerCase().match(/jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec/g);
  if (!months) return 0;
  return Number(m[2]) * 100 + (MONTHS.indexOf(months[months.length - 1]) + 1);
}

/**
 * Lists client/crawl-data/<state folder> via the GitHub contents API and
 * returns the raw download URL of the newest all-sites CSV.
 */
async function findLatestCsvUrl(stateCode) {
  const folder = STATE_FOLDERS[stateCode];
  const apiUrl =
    `https://api.github.com/repos/${REPO}/contents/${CRAWL_DATA_DIR}/${folder}?ref=${BRANCH}`;

  const response = await fetch(apiUrl, {
    headers: { Accept: 'application/vnd.github+json' },
  });
  if (!response.ok) {
    throw new Error(`Failed to list ${CRAWL_DATA_DIR}/${folder} (${response.status})`);
  }

  const files = (await response.json())
    .filter(f =>
      f.type === 'file' &&
      f.name.toLowerCase().endsWith('.csv') &&
      !f.name.toLowerCase().includes('noncompliant')
    )
    .sort((a, b) => periodScore(b.name) - periodScore(a.name) || b.name.localeCompare(a.name));

  if (files.length === 0 || !files[0].download_url) {
    throw new Error(`No CSV found in ${CRAWL_DATA_DIR}/${folder}`);
  }
  return files[0].download_url; // already a raw.githubusercontent.com URL
}

function parseCSVLine(line) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++; }
        else { inQuotes = false; }
      } else {
        cur += ch;
      }
    } else if (ch === ',') {
      out.push(cur); cur = '';
    } else if (ch === '"' && cur === '') {
      inQuotes = true;
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

function parseClassification(raw) {
  try { return JSON.parse(raw); } catch (_) {}
  const jsonish = raw
    .replace(/\bNone\b/g, 'null')
    .replace(/\bTrue\b/g, 'true')
    .replace(/\bFalse\b/g, 'false')
    .replace(/'/g, '"');
  try { return JSON.parse(jsonish); } catch (_) { return null; }
}

/**
 * Fetches the all_sites CSV and returns a Map of domain →
 * { classification: object|null }.
 */
async function fetchAllSitesData(url) {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Failed to fetch CSV (${response.status}): ${url}`);
  }

  const csvText = await response.text();

  if (csvText.trim().startsWith('<!DOCTYPE html>') || csvText.includes('Google Drive - Virus scan warning')) {
    throw new Error('CSV fetch returned HTML (possible Google Drive virus-scan redirect)');
  }

  const lines = csvText.split(/\r?\n/);
  if (lines.length < 2) return new Map();

  const headers = parseCSVLine(lines[0]).map(h => h.trim().toLowerCase());
  const domainIndex = headers.indexOf('domain');
  if (domainIndex === -1) {
    throw new Error('all_sites CSV does not contain a "domain" column');
  }

  const classificationIndex = headers.indexOf('complianceclassification');

  const result = new Map();
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line || !line.trim()) continue;
    const cols = parseCSVLine(line);
    const domain = cols[domainIndex] ? cols[domainIndex].trim() : null;
    if (!domain || domain.toLowerCase() === 'null') continue;

    let classification = null;
    if (classificationIndex !== -1) {
      const raw = cols[classificationIndex];
      if (raw && raw.trim() && raw.trim().toLowerCase() !== 'null') {
        classification = parseClassification(raw);
      }
    }

    result.set(domain, { classification });
  }

  return result;
}

/**
 * Fetches and processes compliance data for a specific state.
 */
export async function fetchComplianceData(stateCode) {
  if (!STATE_NAMES[stateCode]) {
    throw new Error(`Unknown state code: ${stateCode}`);
  }

  let allSitesUrl;
  try {
    allSitesUrl = await findLatestCsvUrl(stateCode);
  } catch (error) {
    console.error(`Could not locate crawl CSV for ${stateCode}:`, error);
    return { error: 'fetch_error' };
  }

  console.log(`Fetching ${stateCode} compliance data from ${allSitesUrl}...`);

  let allSitesData;
  try {
    allSitesData = await fetchAllSitesData(allSitesUrl);
  } catch (error) {
    console.error(`Failed to fetch compliance CSV for ${stateCode}:`, error);
    return { error: 'fetch_error' };
  }

  console.log(`${stateCode}: ${allSitesData.size} all_sites processed`);

  const complianceMap = {};
  for (const [domain, { classification }] of allSitesData) {
    complianceMap[domain] = {
      classification // null when CSV lacks the column or value is JSON null
    };
  }

  return {
    data: complianceMap,
    fetchedAt: Date.now(),
    stateCode,
    count: Object.keys(complianceMap).length,
  };
}

export function isCacheValid(fetchedAt) {
  if (!fetchedAt) return false;
  return (Date.now() - fetchedAt) < CACHE_TTL_MS;
}