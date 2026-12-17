import express, { type Request, type Response } from 'express';

const router = express.Router();

const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';
const SERPER_API_KEY = process.env.SERPER_API_KEY || '';
const GEMINI_MODEL = process.env.GEMINI_SCANNER_MODEL || 'gemini-3.5-flash-lite';

type SourceEngine = 'gemini' | 'serp' | 'hybrid';

function extractJsonArray(rawText: string): Record<string, any>[] {
  if (!rawText) return [];
  const trimmed = rawText.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced?.[1] ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf('[');
  const end = candidate.lastIndexOf(']');
  if (start === -1 || end === -1 || end <= start) return [];
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function normalizeContactItem(
  raw: Record<string, any>,
  sourceEngine: SourceEngine,
  grounded = false
) {
  return {
    id: `scan_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
    fullName: String(raw.fullName || raw.name || raw.company || 'Unknown Contact').trim(),
    givenName: raw.givenName ? String(raw.givenName).trim() : undefined,
    familyName: raw.familyName ? String(raw.familyName).trim() : undefined,
    jobTitle: raw.jobTitle ? String(raw.jobTitle).trim() : undefined,
    company: raw.company ? String(raw.company).trim() : undefined,
    email: raw.email ? String(raw.email).trim().toLowerCase() : undefined,
    phone: raw.phone ? String(raw.phone).trim() : undefined,
    address: raw.address ? String(raw.address).trim() : undefined,
    city: raw.city ? String(raw.city).trim() : undefined,
    postalCode: raw.postalCode ? String(raw.postalCode).trim() : undefined,
    country: raw.country ? String(raw.country).trim() : undefined,
    website: raw.website ? String(raw.website).trim() : undefined,
    socialUrl: raw.socialUrl ? String(raw.socialUrl).trim() : undefined,
    socialPlatform: raw.socialPlatform || undefined,
    sourceUrl: raw.sourceUrl ? String(raw.sourceUrl).trim() : undefined,
    sourceLabel:
      raw.sourceLabel || (sourceEngine === 'gemini' ? 'Grounded & Verified' : 'SERP Verified'),
    sourceEngine,
    grounded,
  };
}

async function callGemini({
  prompt,
  useGoogleSearch = false,
}: {
  prompt: string;
  useGoogleSearch?: boolean;
}): Promise<string> {
  if (!GEMINI_API_KEY) {
    throw new Error('Missing GEMINI_API_KEY on backend server.');
  }

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;

  const body: Record<string, any> = {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: {
      temperature: 0.1,
    },
  };

  if (useGoogleSearch) {
    body.tools = [{ google_search: {} }];
  }

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Gemini API error (${res.status}): ${errText.slice(0, 200)}`);
  }

  const data: any = await res.json();
  const parts: any[] = data?.candidates?.[0]?.content?.parts || [];
  return parts.map((p) => p.text || '').join('\n').trim();
}

// --- BRAIN A: Gemini Search Grounding ---
async function runBrainAGeminiGrounding(reqBody: Record<string, any>) {
  const {
    directives = {},
    quantity = 15,
    countryName = '',
    cityOrZip = '',
    targetFields = [],
  } = reqBody;
  const query = directives.normalizedQuery || reqBody.query || '';

  const prompt = `
You are a precision business & public contact researcher.
Use Google Search to find up to ${Math.min(Number(quantity) || 15, 25)} real, publicly listed contacts matching:
- Query: "${query}"
- Country: "${countryName}"
- City/Zip: "${cityOrZip}"
- Preferred directories: ${(directives.targetDirectories || []).join(', ') || 'Any public directory'}
- Social operators: ${(directives.socialOperators || []).join(', ') || 'None'}
- Priority fields: ${(targetFields || []).join(', ') || 'email, phone, contact_name'}

STRICT RULES:
1. Return ONLY a valid JSON array (no markdown commentary).
2. NEVER invent or guess emails, phone numbers, or URLs. Leave unknown fields omitted or empty.
3. Every item must include a real "sourceUrl" from search results.
4. JSON item schema:
   {
     "fullName": "string",
     "jobTitle": "string",
     "company": "string",
     "email": "string",
     "phone": "string",
     "address": "string",
     "city": "string",
     "postalCode": "string",
     "country": "string",
     "website": "string",
     "socialUrl": "string",
     "socialPlatform": "facebook|instagram|linkedin|twitter|youtube|tiktok|whatsapp|threads|bluesky",
     "sourceUrl": "string",
     "sourceLabel": "string"
   }
`.trim();

  const rawText = await callGemini({ prompt, useGoogleSearch: true });
  const parsed = extractJsonArray(rawText);
  return parsed
    .filter((item) => item && (item.sourceUrl || item.website || item.socialUrl))
    .map((item) => normalizeContactItem(item, 'gemini', true));
}

// --- BRAIN B: Serper.dev SERP + Gemini Extraction ---
async function runBrainBSerpLlm(reqBody: Record<string, any>) {
  if (!SERPER_API_KEY) {
    throw new Error('Missing SERPER_API_KEY on backend server.');
  }

  const { directives = {}, quantity = 20, countryCode = 'FR', countryName = '' } = reqBody;
  const baseQuery = directives.normalizedQuery || reqBody.query || '';
  const dirClause =
    directives.targetDirectories?.length > 0
      ? ` (${directives.targetDirectories.map((d: string) => `site:${d}`).join(' OR ')})`
      : '';
  const socialClause =
    directives.socialOperators?.length > 0
      ? ` (${directives.socialOperators.join(' OR ')})`
      : '';

  const serpQuery = `${baseQuery}${dirClause}${socialClause}`.trim();
  const numResults = Math.min(Math.max(Number(quantity) || 20, 10), 50);

  const serpPayload: Record<string, any> = {
    q: serpQuery || countryName || 'business directory',
    num: numResults,
  };
  if (typeof countryCode === 'string' && /^[a-z]{2}$/i.test(countryCode.trim())) {
    serpPayload.gl = countryCode.trim().toLowerCase();
  }

  const serpRes = await fetch('https://google.serper.dev/search', {
    method: 'POST',
    headers: {
      'X-API-KEY': SERPER_API_KEY,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(serpPayload),
  });

  if (!serpRes.ok) {
    const errBody = await serpRes.text();
    throw new Error(`Serper API error (${serpRes.status}): ${errBody.slice(0, 200)}`);
  }

  const serpData: any = await serpRes.json();
  const organic: any[] = Array.isArray(serpData?.organic) ? serpData.organic : [];
  if (organic.length === 0) return [];

  const compactSnippets = organic.map((item, idx) => ({
    idx: idx + 1,
    title: item.title || '',
    link: item.link || '',
    snippet: item.snippet || '',
  }));

  const extractPrompt = `
Extract structured contact records STRICTLY from the following SERP search snippets for "${baseQuery}" (${countryName}).
NEVER invent emails, phone numbers, or addresses that are not present in the snippets.
Return ONLY a valid JSON array matching:
[{ "fullName": "", "jobTitle": "", "company": "", "email": "", "phone": "", "address": "", "city": "", "country": "${countryName}", "website": "", "socialUrl": "", "socialPlatform": "", "sourceUrl": "", "sourceLabel": "SERP Verified" }]

SNIPPETS:
${JSON.stringify(compactSnippets)}
`.trim();

  const rawText = await callGemini({ prompt: extractPrompt, useGoogleSearch: false });
  const parsed = extractJsonArray(rawText);
  return parsed.map((item) => normalizeContactItem(item, 'serp', false));
}

// --- HYBRID: Stage 1 (SERP Discovery) -> Stage 2 (Gemini Gap-Filling on Blanks) ---
async function runHybridSequential(reqBody: Record<string, any>) {
  const discovered = await runBrainBSerpLlm(reqBody);
  const missingContactInfo = discovered.filter((c) => !c.email && !c.phone).slice(0, 10);

  if (missingContactInfo.length === 0) {
    return discovered.map((c) => ({ ...c, sourceEngine: 'hybrid' as const }));
  }

  const enrichPrompt = `
Using Google Search, find publicly listed email addresses or phone numbers ONLY for these specific entities.
NEVER guess or fabricate contact details. Return ONLY a JSON array of objects with: { "fullName", "company", "email", "phone", "website", "sourceUrl" }.

ENTITIES:
${JSON.stringify(
  missingContactInfo.map((c) => ({
    fullName: c.fullName,
    company: c.company,
    website: c.website || c.sourceUrl,
    city: c.city,
    country: c.country,
  }))
)}
`.trim();

  try {
    const rawEnrich = await callGemini({ prompt: enrichPrompt, useGoogleSearch: true });
    const enrichedList = extractJsonArray(rawEnrich).map((item) =>
      normalizeContactItem(item, 'hybrid', true)
    );
    return [...discovered.map((c) => ({ ...c, sourceEngine: 'hybrid' as const })), ...enrichedList];
  } catch {
    return discovered.map((c) => ({ ...c, sourceEngine: 'hybrid' as const }));
  }
}

router.post('/search', async (req: Request, res: Response) => {
  try {
    const brainToRun = req.body?.brainToRun || 'gemini_grounding';
    let contacts: ReturnType<typeof normalizeContactItem>[] = [];

    if (brainToRun === 'serp_llm') {
      contacts = await runBrainBSerpLlm(req.body);
    } else if (brainToRun === 'hybrid_sequential') {
      contacts = await runHybridSequential(req.body);
    } else {
      contacts = await runBrainAGeminiGrounding(req.body);
    }

    return res.json({
      contacts,
      brainUsed: brainToRun,
      fallbackUsed: false,
    });
  } catch (err: any) {
    console.error('[ContactsScanner] Search error:', err);
    return res.status(500).json({
      error: err?.message || 'Contacts Scanner backend search failed.',
      contacts: [],
    });
  }
});

export default router;