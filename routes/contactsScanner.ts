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

  const primaryModel =
    !GEMINI_MODEL || GEMINI_MODEL === 'gemini-3.5-flash-lite'
      ? 'gemini-2.5-flash-lite'
      : GEMINI_MODEL;
  const fallbackModel =
    process.env.GEMINI_SCANNER_FALLBACK_MODEL || 'gemini-2.5-flash';
  const modelsToTry =
    primaryModel === fallbackModel ? [primaryModel] : [primaryModel, fallbackModel];

  const generationConfig: Record<string, any> = {
    temperature: 0.1,
    maxOutputTokens: 8192,
    thinkingConfig: { thinkingBudget: 0 },
  };
  if (!useGoogleSearch) {
    generationConfig.responseMimeType = 'application/json';
  }

  const body: Record<string, any> = {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig,
  };

  if (useGoogleSearch) {
    body.tools = [{ google_search: {} }];
  }

  let lastErr: Error | null = null;

  const timeoutMs = useGoogleSearch ? 14000 : 8000;

  for (const modelName of modelsToTry) {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;

    for (let attempt = 0; attempt < 2; attempt++) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify(body),
        });

        if (res.ok) {
          const data: any = await res.json();
          const parts: any[] = data?.candidates?.[0]?.content?.parts || [];
          return parts.map((p) => p.text || '').join('\n').trim();
        }

        const errText = await res.text();
        lastErr = new Error(`Gemini API error (${res.status}): ${errText.slice(0, 200)}`);

        if (res.status === 404) {
          break;
        }

        const isTransient = res.status === 429 || res.status === 503 || res.status >= 500;
        if (!isTransient) {
          throw lastErr;
        }
      } catch (err: any) {
        if (err?.name === 'AbortError') {
          lastErr = new Error(`Gemini request timed out after ${timeoutMs}ms (${modelName})`);
          break;
        } else if (err === lastErr) {
          throw err;
        } else {
          lastErr = err instanceof Error ? err : new Error(String(err));
        }
      } finally {
        clearTimeout(timeout);
      }

      if (attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
  }

  throw lastErr || new Error('Gemini API error: all retry attempts failed.');
}

async function fetchSerperPlaces({
  query,
  countryCode,
  countryName,
  location,
  desiredCount,
}: {
  query: string;
  countryCode?: string | undefined;
  countryName?: string | undefined;
  location?: string | undefined;
  desiredCount: number;
}): Promise<ReturnType<typeof normalizeContactItem>[]> {
  if (!SERPER_API_KEY || !query.trim()) return [];

  const maxPages = Math.min(Math.max(Math.ceil(desiredCount / 10), 1), 8);
  const collected: ReturnType<typeof normalizeContactItem>[] = [];
  const seenKeys = new Set<string>();

  const callEndpoint = async (endpointUrl: string, page: number) => {
    const payload: Record<string, any> = {
      q: query.trim(),
      page,
      num: 10,
    };
    if (typeof countryCode === 'string' && /^[a-z]{2}$/i.test(countryCode.trim())) {
      payload.gl = countryCode.trim().toLowerCase();
    }
    if (location && location.trim()) {
      payload.location = location.trim();
    }

    const res = await fetch(endpointUrl, {
      method: 'POST',
      headers: {
        'X-API-KEY': SERPER_API_KEY,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      return null;
    }
    const data: any = await res.json();
    return Array.isArray(data?.places) ? data.places : [];
  };

  let activeEndpoint = 'https://google.serper.dev/maps';

  for (let page = 1; page <= maxPages; page++) {
    let places = await callEndpoint(activeEndpoint, page);

    // Fallback to /places if /maps returns nothing on page 1
    if ((!places || places.length === 0) && page === 1 && activeEndpoint.endsWith('/maps')) {
      activeEndpoint = 'https://google.serper.dev/places';
      places = await callEndpoint(activeEndpoint, page);
    }

    if (!places || places.length === 0) break;

    let addedOnPage = 0;
    for (const p of places) {
      const title = String(p.title || '').trim();
      if (!title) continue;
      const address = String(p.address || '').trim();
      const phone = String(p.phoneNumber || p.phone || '').trim();
      const dedupeKey = `${title.toLowerCase()}|${address.toLowerCase()}`;
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);

      const addressHasCountry =
        countryName &&
        address.toLowerCase().includes(countryName.trim().toLowerCase());

      collected.push(
        normalizeContactItem(
          {
            fullName: title,
            company: title,
            jobTitle: p.category || p.type || undefined,
            phone: phone || undefined,
            address: address || undefined,
            country: addressHasCountry ? undefined : countryName || undefined,
            website: p.website || undefined,
            sourceUrl:
              p.website || (p.cid ? `https://www.google.com/maps?cid=${p.cid}` : undefined),
            sourceLabel: 'Google Maps Verified',
          },
          'serp',
          false
        )
      );
      addedOnPage++;
      if (collected.length >= desiredCount) break;
    }

    if (collected.length >= desiredCount || addedOnPage === 0) break;
  }

  return collected;
}

const JUNK_EMAIL_PATTERN =
  /(?:^[a-f0-9]{16,}@|^[0-9a-f]{8}-[0-9a-f]{4}-|noreply|no-reply|donotreply|mailer-daemon|postmaster|sentry|ingest\.|wixpress|exception|bugsnag|rollbar|datadog|example\.com|test@|webmaster@|privacy@|gdpr@|@2x|\.(?:png|jpg|jpeg|gif|svg|webp|css|js)$)/i;

function isJunkSerpSnippet(item: { title?: string; link?: string }): boolean {
  const link = String(item.link || '').trim().toLowerCase();
  const title = String(item.title || '').trim();

  if (
    /(?:\/(?:tag|tags|hashtag|hashtags|explore\/tags|discover|topics|forums?|discussions?|questions?)\/|\/search(?:[/?]|$)|(?:youtube\.com|youtu\.be)\/(?:watch|shorts|live)(?:[/?]|$)|instagram\.com\/(?:p|reel|reels|tv)(?:\/|$)|tiktok\.com\/@[^/]+\/video(?:\/|$)|facebook\.com\/(?:reel|watch|story\.php|permalink\.php|photo)(?:[/?]|$)|x\.com\/[^/]+\/status(?:\/|$)|twitter\.com\/[^/]+\/status(?:\/|$)|reddit\.com\/r\/[^/]+\/comments\/|quora\.com\/|linkedin\.com\/jobs(?:\/|$)|indeed\.[^/]+\/(?:jobs|viewjob|q-|.*emplois))/i.test(
      link
    )
  ) {
    return true;
  }

  if (/^#\S+/.test(title)) {
    return true;
  }

  if (
    /(?:plus de \d+\s+(?:emplois|offres)|\b\d+\+?\s+(?:jobs|emplois)\s+(?:in|à|disponibles)\b)/i.test(
      title
    )
  ) {
    return true;
  }

  return false;
}

async function scrapeWebsiteContactInfo(
  websiteUrl: string
): Promise<{ email?: string | undefined; phone?: string | undefined }> {
  if (!websiteUrl || !/^https?:\/\//i.test(websiteUrl.trim())) return {};

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4000);

  try {
    const res = await fetch(websiteUrl.trim(), {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml',
      },
    });
    if (!res.ok) return {};

    const html = (await res.text()).slice(0, 150000);

    // 1. Prefer explicit mailto: links, then fall back to visible email addresses
    let email: string | undefined;
    const mailtoMatches = Array.from(
      html.matchAll(/mailto:([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/gi)
    ).map((m) => (m[1] || '').trim().toLowerCase());

    email = mailtoMatches.find((e) => e && !JUNK_EMAIL_PATTERN.test(e));

    if (!email) {
      const rawEmails =
        html.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) || [];
      email = rawEmails
        .map((e) => e.trim().toLowerCase())
        .find((e) => e && !JUNK_EMAIL_PATTERN.test(e));
    }

    // 2. Prefer explicit tel: links
    let phone: string | undefined;
    const telMatches = Array.from(html.matchAll(/href=["']tel:([^"']+)["']/gi)).map((m) =>
      (m[1] || '').replace(/[^\d+\s().-]/g, '').trim()
    );
    phone = telMatches.find((p) => (p.match(/\d/g) || []).length >= 8);

    return { email, phone };
  } catch {
    return {};
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchSerperOrganicPages({
  query,
  countryCode,
  contentLanguage,
  maxPages,
}: {
  query: string;
  countryCode?: string;
  contentLanguage?: string;
  maxPages: number;
}): Promise<Array<{ idx: number; title: string; link: string; snippet: string }>> {
  if (!SERPER_API_KEY || !query.trim()) return [];

  const safePages = Math.min(Math.max(maxPages, 1), 3);
  const items: Array<{ idx: number; title: string; link: string; snippet: string }> = [];
  const seenLinks = new Set<string>();

  for (let page = 1; page <= safePages; page++) {
    const payload: Record<string, any> = {
      q: query.trim(),
      num: 10,
      page,
    };
    if (typeof countryCode === 'string' && /^[a-z]{2}$/i.test(countryCode.trim())) {
      payload.gl = countryCode.trim().toLowerCase();
    }
    const hlCode =
      typeof contentLanguage === 'string' &&
      /^[a-z]{2}$/i.test(contentLanguage.trim()) &&
      contentLanguage.trim().toLowerCase() !== 'any'
        ? contentLanguage.trim().toLowerCase()
        : typeof countryCode === 'string' && /^[a-z]{2}$/i.test(countryCode.trim())
        ? countryCode.trim().toLowerCase()
        : undefined;
    if (hlCode) {
      payload.hl = hlCode;
    }

    const res = await fetch('https://google.serper.dev/search', {
      method: 'POST',
      headers: {
        'X-API-KEY': SERPER_API_KEY,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      if (page === 1) {
        const errBody = await res.text();
        throw new Error(`Serper API error (${res.status}): ${errBody.slice(0, 200)}`);
      }
      break;
    }

    const data: any = await res.json();
    const organic: any[] = Array.isArray(data?.organic) ? data.organic : [];
    if (organic.length === 0) break;

    for (const entry of organic) {
      const link = String(entry.link || '').trim();
      if (!link || seenLinks.has(link)) continue;
      seenLinks.add(link);
      items.push({
        idx: items.length + 1,
        title: String(entry.title || ''),
        link,
        snippet: String(entry.snippet || ''),
      });
    }
  }

  return items;
}

async function fetchFrenchGovCompanies({
  query,
  cityOrZip,
  desiredCount,
}: {
  query: string;
  cityOrZip?: string | undefined;
  desiredCount: number;
}): Promise<ReturnType<typeof normalizeContactItem>[]> {
  const cleanQuery = query.replace(/\bfrance\b/gi, '').replace(/\s+/g, ' ').trim();
  if (!cleanQuery) return [];

  const perPage = Math.min(Math.max(desiredCount, 5), 25);
  const url = new URL('https://recherche-entreprises.api.gouv.fr/search');
  url.searchParams.set('q', cleanQuery);
  url.searchParams.set('per_page', String(perPage));
  if (cityOrZip && /^\d{5}$/.test(cityOrZip.trim())) {
    url.searchParams.set('code_postal', cityOrZip.trim());
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);

  try {
    const res = await fetch(url.toString(), {
      method: 'GET',
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) return [];
    const data: any = await res.json();
    const results: any[] = Array.isArray(data?.results) ? data.results : [];

    return results.map((item) => {
      const companyName = String(item.nom_complet || item.nom_raison_sociale || '').trim();
      const siege = item.siege || {};
      const firstDirigeant = Array.isArray(item.dirigeants) ? item.dirigeants[0] : null;
      const managerName = firstDirigeant
        ? [firstDirigeant.prenoms, firstDirigeant.nom].filter(Boolean).join(' ').trim()
        : '';
      const siren = String(item.siren || '').trim();

      return normalizeContactItem(
        {
          fullName: managerName || companyName || 'Unknown Contact',
          company: companyName || undefined,
          jobTitle: firstDirigeant?.qualite || undefined,
          address: siege.adresse ? String(siege.adresse).trim() : undefined,
          postalCode: siege.code_postal ? String(siege.code_postal).trim() : undefined,
          city: siege.libelle_commune ? String(siege.libelle_commune).trim() : undefined,
          country: 'France',
          sourceUrl: siren
            ? `https://annuaire-entreprises.data.gouv.fr/entreprise/${siren}`
            : undefined,
          sourceLabel: 'INPI / Annuaire Entreprises',
        },
        'serp',
        true
      );
    });
  } catch (err) {
    console.warn('[ContactsScanner] French Gov API warning:', err);
    return [];
  } finally {
    clearTimeout(timeout);
  }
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
  const targetCount = Math.min(Math.max(Number(quantity) || 15, 1), 50);

  const prompt = `
You are a precision business & public contact researcher.
Use Google Search to find up to ${targetCount} real, publicly listed contacts matching:
- Query: "${query}"
- Country: "${countryName}"
- City/Zip: "${cityOrZip}"
- Preferred directories: ${(directives.targetDirectories || []).join(', ') || 'Any public directory'}
- Social operators: ${(directives.socialOperators || []).join(', ') || 'None'}
- Priority fields: ${(targetFields || []).join(', ') || 'email, phone, contact_name'}

STRICT RULES:
1. Return ONLY a valid JSON array (no markdown commentary).
2. Aim to return close to ${targetCount} distinct real contacts when publicly available.
3. NEVER invent or guess emails, phone numbers, or URLs. Leave unknown fields omitted or empty.
4. Every item must include a real "sourceUrl" from search results.
5. JSON item schema:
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

// --- BRAIN B: Serper.dev (Google Maps /places + Paginated SERP) + Batched Gemini Extraction ---
async function runBrainBSerpLlm(reqBody: Record<string, any>) {
  if (!SERPER_API_KEY) {
    throw new Error('Missing SERPER_API_KEY on backend server.');
  }

  const {
    directives = {},
    quantity = 20,
    countryCode = 'FR',
    countryName = '',
    cityOrZip = '',
    directories = [],
    firstName = '',
    emailOrDomain = '',
    phoneOrArea = '',
  } = reqBody;

  const desiredCount = Math.min(Math.max(Number(quantity) || 20, 1), 200);
  const baseQuery = String(directives.normalizedQuery || reqBody.query || countryName || 'business').trim();
  const socialOps: string[] = Array.isArray(directives.socialOperators)
    ? directives.socialOperators
    : [];
  const targetDirs: string[] = Array.isArray(directives.targetDirectories)
    ? directives.targetDirectories
    : [];
  const useFrenchGovApi = Boolean(
    directives.useFrenchGovApi && String(countryCode || '').toUpperCase() === 'FR'
  );

  const hasSocial = socialOps.length > 0;
  const targetFields: string[] = Array.isArray(reqBody.targetFields)
    ? reqBody.targetFields
    : [];
  const wantsExactContact =
    targetFields.includes('email') ||
    targetFields.includes('phone') ||
    targetFields.includes('website');
  const explicitGoogleSearch =
    Array.isArray(directories) && directories.includes('google_search');
  const wantsGoogleSearch =
    explicitGoogleSearch ||
    ((!Array.isArray(directories) || directories.length === 0) &&
      targetDirs.length === 0);
  const isTargetedPerson = Boolean(
    String(firstName || '').trim() ||
      String(emailOrDomain || '').trim() ||
      String(phoneOrArea || '').trim()
  );
  const cleanBaseQuery = baseQuery.replace(/[,;]+/g, ' ').replace(/\s+/g, ' ').trim();

  const collected: ReturnType<typeof normalizeContactItem>[] = [];
  const seenKeys = new Set<string>();

  const pushUnique = (item: ReturnType<typeof normalizeContactItem>) => {
    const key = (
      item.email ||
      item.website ||
      item.socialUrl ||
      `${item.fullName}|${item.city || item.address || ''}`
    )
      .trim()
      .toLowerCase();
    if (!key || seenKeys.has(key)) return;
    seenKeys.add(key);
    collected.push(item);
  };

  // 0. Official French Business Registry API (INPI / SIRENE) when selected
  if (useFrenchGovApi) {
    const govResults = await fetchFrenchGovCompanies({
      query: baseQuery,
      cityOrZip: String(cityOrZip || '').trim() || undefined,
      desiredCount: Math.min(desiredCount, 15),
    });
    govResults.forEach(pushUnique);
  }

  // 1. Google Maps / Places (structured local directory records with clean >10 pagination)
  if ((explicitGoogleSearch || (!hasSocial && wantsGoogleSearch)) && !isTargetedPerson) {
    const locationStr = [String(cityOrZip || '').trim(), String(countryName || '').trim()]
      .filter(Boolean)
      .join(', ');
    const mapsQuota = hasSocial ? Math.max(4, Math.ceil(desiredCount * 0.5)) : desiredCount;
    const placesResults = await fetchSerperPlaces({
      query: cleanBaseQuery,
      countryCode,
      countryName,
      location: locationStr || undefined,
      desiredCount: mapsQuota,
    });
    placesResults.forEach(pushUnique);
  }

  // 2. Paginated Organic Web / Social / Directory Search when more contacts are needed
  if (collected.length < desiredCount) {
    const remaining = Math.max(desiredCount - collected.length, 10);
    const pagesNeeded = Math.min(Math.max(Math.ceil(remaining / 7), 1), 3);

    const organicQueries: Array<{ q: string; pages: number }> = [];

    if (hasSocial) {
      // Never intersect site:directory AND site:social in one query (causes 0 hits)
      // Chunk social operators (max 3 per query) to stay within Google operator limits
      const chunkSize = 3;
      const socialChunks: string[][] = [];
      for (let i = 0; i < socialOps.length; i += chunkSize) {
        socialChunks.push(socialOps.slice(i, i + chunkSize));
      }
      const pagesPerChunk =
        socialChunks.length === 1
          ? pagesNeeded
          : desiredCount > socialChunks.length * 8
          ? 2
          : 1;

      for (const chunk of socialChunks) {
        const socialClause =
          chunk.length === 1 ? chunk[0] : `(${chunk.join(' OR ')})`;
        organicQueries.push({
          q: `${cleanBaseQuery} ${socialClause}`.trim(),
          pages: pagesPerChunk,
        });
      }

      // When user also requested contact fields or directories, run parallel open-web/directory queries
      if (explicitGoogleSearch || (wantsExactContact && targetDirs.length === 0)) {
        organicQueries.push({ q: cleanBaseQuery, pages: 1 });
      }
      if (targetDirs.length > 0) {
        const dirChunkSize = 3;
        for (let i = 0; i < targetDirs.length; i += dirChunkSize) {
          const chunk = targetDirs.slice(i, i + dirChunkSize);
          const dirClause =
            chunk.length === 1
              ? `site:${chunk[0]}`
              : `(${chunk.map((d) => `site:${d}`).join(' OR ')})`;
          organicQueries.push({ q: `${cleanBaseQuery} ${dirClause}`.trim(), pages: 1 });
        }
      }
    } else if (wantsGoogleSearch) {
      // Run open web search first, then chunk selected directories (max 3 domains per query)
      organicQueries.push({ q: cleanBaseQuery, pages: pagesNeeded });
      if (targetDirs.length > 0 && remaining > 5) {
        const dirChunkSize = 3;
        for (let i = 0; i < targetDirs.length; i += dirChunkSize) {
          const chunk = targetDirs.slice(i, i + dirChunkSize);
          const dirClause =
            chunk.length === 1
              ? `site:${chunk[0]}`
              : `(${chunk.map((d) => `site:${d}`).join(' OR ')})`;
          organicQueries.push({ q: `${cleanBaseQuery} ${dirClause}`.trim(), pages: 1 });
        }
      }
    } else if (targetDirs.length > 0) {
      const dirChunkSize = 3;
      const dirChunks: string[][] = [];
      for (let i = 0; i < targetDirs.length; i += dirChunkSize) {
        dirChunks.push(targetDirs.slice(i, i + dirChunkSize));
      }
      const pagesPerDirChunk = dirChunks.length === 1 ? pagesNeeded : 1;
      for (const chunk of dirChunks) {
        const dirClause =
          chunk.length === 1
            ? `site:${chunk[0]}`
            : `(${chunk.map((d) => `site:${d}`).join(' OR ')})`;
        organicQueries.push({
          q: `${cleanBaseQuery} ${dirClause}`.trim(),
          pages: pagesPerDirChunk,
        });
      }
    } else {
      organicQueries.push({ q: cleanBaseQuery, pages: pagesNeeded });
    }

    const contentLanguage =
      typeof reqBody.languageCode === 'string'
        ? reqBody.languageCode
        : reqBody.directives?.contentLanguage;

    const allSnippets: Array<{ idx: number; title: string; link: string; snippet: string }> = [];
    const seenLinks = new Set<string>();

    const settled = await Promise.allSettled(
      organicQueries.map((qPlan) =>
        fetchSerperOrganicPages({
          query: qPlan.q,
          countryCode,
          contentLanguage,
          maxPages: qPlan.pages,
        })
      )
    );

    const buckets: Array<Array<{ idx: number; title: string; link: string; snippet: string }>> = [];
    let firstError: unknown = null;

    for (const outcome of settled) {
      if (outcome.status === 'fulfilled') {
        buckets.push(outcome.value);
      } else if (!firstError) {
        firstError = outcome.reason;
      }
    }

    if (buckets.length === 0 && firstError) {
      throw firstError;
    }

    // Round-robin interleave across chunks so all selected networks are evenly represented
    const maxBucketLen = buckets.reduce((max, b) => Math.max(max, b.length), 0);
    for (let rank = 0; rank < maxBucketLen; rank++) {
      for (const bucket of buckets) {
        const item = bucket[rank];
        if (!item || seenLinks.has(item.link) || isJunkSerpSnippet(item)) continue;
        seenLinks.add(item.link);
        allSnippets.push({ ...item, idx: allSnippets.length + 1 });
      }
    }

    // Batched Gemini extraction (15 snippets per batch) to prevent truncation
    const batchSize = 15;
    for (let i = 0; i < allSnippets.length && collected.length < desiredCount; i += batchSize) {
      const batch = allSnippets.slice(i, i + batchSize);
      const extractPrompt = `
Extract EVERY distinct real person, company, or organization contact record STRICTLY from the following SERP search snippets for "${baseQuery}" (${countryName}).
RULES:
1. Extract as many distinct valid contacts as appear in the snippets (skip generic "Top 10" list titles unless a specific business/person is named).
2. NEVER invent emails, phone numbers, or addresses not present in the snippets.
3. Return ONLY a valid JSON array matching:
[{ "fullName": "", "jobTitle": "", "company": "", "email": "", "phone": "", "address": "", "city": "", "country": "${countryName}", "website": "", "socialUrl": "", "socialPlatform": "", "sourceUrl": "", "sourceLabel": "SERP Verified" }]

SNIPPETS:
${JSON.stringify(batch)}
`.trim();

      try {
        const rawText = await callGemini({ prompt: extractPrompt, useGoogleSearch: false });
        const parsed = extractJsonArray(rawText);
        for (const item of parsed) {
          if (!item) continue;
          pushUnique(normalizeContactItem(item, 'serp', false));
          if (collected.length >= desiredCount) break;
        }
      } catch (extractErr) {
        console.warn('[ContactsScanner] SERP batch extraction fallback:', extractErr);
        // Fallback: if Gemini is overloaded on a social/SERP batch, build direct cards from snippets
        for (const snip of batch) {
          const link = String(snip.link || '').trim();
          if (!link) continue;
          const lower = link.toLowerCase();
          const platform = lower.includes('facebook.com')
            ? 'facebook'
            : lower.includes('instagram.com')
            ? 'instagram'
            : lower.includes('linkedin.com')
            ? 'linkedin'
            : lower.includes('x.com') || lower.includes('twitter.com')
            ? 'twitter'
            : lower.includes('youtube.com')
            ? 'youtube'
            : lower.includes('tiktok.com')
            ? 'tiktok'
            : lower.includes('threads.net')
            ? 'threads'
            : lower.includes('bsky.app')
            ? 'bluesky'
            : lower.includes('wa.me')
            ? 'whatsapp'
            : undefined;

          const cleanTitle = String(snip.title || '').replace(/\s*[|\-–—]\s*Facebook.*$/i, '').trim() || link;
          pushUnique(
            normalizeContactItem(
              {
                fullName: cleanTitle,
                company: cleanTitle,
                socialUrl: platform ? link : undefined,
                socialPlatform: platform,
                website: platform ? undefined : link,
                sourceUrl: link,
                sourceLabel: 'SERP Index Fallback',
              },
              'serp',
              false
            )
          );
          if (collected.length >= desiredCount) break;
        }
      }
    }
  }

  return collected.slice(0, desiredCount);
}

// --- HYBRID: Stage 1 (Maps/SERP Discovery) -> Stage 2 (Website Scrape) -> Stage 3 (In-Place Gemini Gap-Fill) ---
async function runHybridSequential(reqBody: Record<string, any>) {
  const discovered = (await runBrainBSerpLlm(reqBody)).map((c) => ({
    ...c,
    sourceEngine: 'hybrid' as const,
  }));

  if (discovered.length === 0) return discovered;

  const targetFields: string[] = Array.isArray(reqBody.targetFields)
    ? reqBody.targetFields
    : ['email', 'phone'];
  const socialNetworks: string[] = Array.isArray(reqBody.socialNetworks)
    ? reqBody.socialNetworks
    : [];
  const socialOps: string[] = Array.isArray(reqBody.directives?.socialOperators)
    ? reqBody.directives.socialOperators
    : [];
  const wantsEmail = targetFields.includes('email');
  const wantsPhone = targetFields.includes('phone');
  const wantsWebsite = targetFields.includes('website');
  const wantsSocial = socialNetworks.length > 0 || socialOps.length > 0;

  // Stage 2: Parallel scrape of each contact's own official website (capped at 15 for speed)
  const scrapeTargets = discovered.filter(
    (c) =>
      c.website &&
      ((wantsEmail && !c.email) || (wantsPhone && !c.phone))
  ).slice(0, 15);

  await Promise.allSettled(
    scrapeTargets.map(async (contact) => {
      const scraped = await scrapeWebsiteContactInfo(contact.website || '');
      if (scraped.email && !contact.email) {
        contact.email = scraped.email;
        contact.grounded = true;
      }
      if (scraped.phone && !contact.phone) {
        contact.phone = scraped.phone;
        contact.grounded = true;
      }
    })
  );

  // Stage 3: Gemini Search Grounding gap-fill strictly on contacts still missing requested fields
  const stillMissing = discovered
    .filter(
      (c) =>
        (wantsEmail && !c.email) ||
        (wantsPhone && !c.phone) ||
        (wantsWebsite && !c.website) ||
        (wantsSocial && !c.socialUrl) ||
        !c.address
    )
    .slice(0, 12);

  if (stillMissing.length === 0) {
    return discovered;
  }

  const requestedSocialText =
    socialNetworks.length > 0
      ? socialNetworks.join(', ')
      : socialOps.join(', ');

  const enrichPrompt = `
Using Google Search, find publicly listed contact details (email address, phone number, street address, official website${wantsSocial ? `, and official social page URL on ${requestedSocialText}` : ''}) for these exact entities.
NEVER guess or fabricate emails, phone numbers, or URLs. Leave unknown fields empty "".
Return ONLY a valid JSON array with one object per entity using this exact schema:
[{ "fullName": "", "email": "", "phone": "", "address": "", "city": "", "website": "", "socialUrl": "", "socialPlatform": "", "sourceUrl": "" }]

ENTITIES:
${JSON.stringify(
  stillMissing.map((c) => ({
    fullName: c.fullName,
    company: c.company || '',
    website: c.website || '',
    socialUrl: c.socialUrl || '',
    sourceUrl: c.sourceUrl || '',
    country: c.country || reqBody.countryName || '',
  }))
)}
`.trim();

  try {
    const rawEnrich = await callGemini({ prompt: enrichPrompt, useGoogleSearch: true });
    const enrichedList = extractJsonArray(rawEnrich);

    // Merge enriched fields strictly IN-PLACE so no duplicate cards are created
    for (const found of enrichedList) {
      if (!found) continue;
      const foundName = String(found.fullName || '').trim().toLowerCase();
      const foundWebsite = String(found.website || '').trim().toLowerCase();
      const foundSocial = String(found.socialUrl || '').trim().toLowerCase();

      const match = discovered.find((c) => {
        const cName = (c.fullName || '').trim().toLowerCase();
        const cSite = (c.website || '').trim().toLowerCase();
        const cSocial = (c.socialUrl || '').trim().toLowerCase();
        return (
          (foundName && cName && (cName === foundName || cName.includes(foundName) || foundName.includes(cName))) ||
          (foundWebsite && cSite && cSite === foundWebsite) ||
          (foundSocial && cSocial && cSocial === foundSocial)
        );
      });

      if (!match) continue;
      const cleanEmail = String(found.email || '').trim().toLowerCase();
      const cleanPhone = String(found.phone || '').trim();
      const cleanAddress = String(found.address || '').trim();
      const cleanCity = String(found.city || '').trim();
      const cleanWebsite = String(found.website || '').trim();
      const cleanSocialUrl = String(found.socialUrl || '').trim();
      const cleanSocialPlatform = String(found.socialPlatform || '').trim().toLowerCase();
      const cleanSourceUrl = String(found.sourceUrl || '').trim();

      if (cleanEmail && !match.email) match.email = cleanEmail;
      if (cleanPhone && !match.phone) match.phone = cleanPhone;
      if (cleanAddress && !match.address) match.address = cleanAddress;
      if (cleanCity && !match.city) match.city = cleanCity;
      if (cleanWebsite && !match.website) match.website = cleanWebsite;
      if (cleanSocialUrl && !match.socialUrl) {
        match.socialUrl = cleanSocialUrl;
        if (cleanSocialPlatform && !match.socialPlatform) {
          match.socialPlatform = cleanSocialPlatform;
        }
      }
      if (cleanSourceUrl && !match.sourceUrl) match.sourceUrl = cleanSourceUrl;
      match.grounded = true;
    }
  } catch (err) {
    console.warn('[ContactsScanner] Hybrid enrichment warning:', err);
  }

  return discovered;
}

const SAE_SAFETY_ENDPOINT =
  process.env.SAE_CONTENT_SAFETY_ENDPOINT ||
  'https://sae-ftp-bridge.onrender.com/api/safeguard/verify';

async function verifyServerScannerSafety(payload: {
  text: string;
  sourceModule: string;
}): Promise<{ allowed: boolean; reason?: string }> {
  const cleanText = payload.text.trim();
  if (!cleanText) return { allowed: true };

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 6000);
  try {
    const response = await fetch(SAE_SAFETY_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        text: cleanText,
        sourceModule: payload.sourceModule,
        channel: 'contacts_scanner',
      }),
    });

    if (response.status === 403) {
      const data = await response.json().catch(() => ({}));
      return {
        allowed: false,
        reason: String(data?.reason || 'Blocked by SAE Content Safety policy.'),
      };
    }

    if (!response.ok) {
      return { allowed: true };
    }

    const data = await response.json().catch(() => ({}));
    if (data && data.allowed === false) {
      return {
        allowed: false,
        reason: String(data?.reason || 'Blocked by SAE Content Safety policy.'),
      };
    }
    return { allowed: true };
  } catch {
    return { allowed: true };
  } finally {
    clearTimeout(timeout);
  }
}

router.post('/search', async (req: Request, res: Response) => {
  try {
    const brainToRun = req.body?.brainToRun || 'gemini_grounding';
    const safetyInput = [
      req.body?.query,
      req.body?.directives?.normalizedQuery,
      req.body?.firstName,
      req.body?.lastNameOrCompany,
      req.body?.emailOrDomain,
      req.body?.otherKeywords,
      req.body?.customCategory,
      req.body?.customSocial,
      req.body?.customDirectory,
    ]
      .filter((v) => typeof v === 'string' && v.trim())
      .join('\n');

    const safety = await verifyServerScannerSafety({
      text: safetyInput,
      sourceModule: `contactsScanner:${brainToRun}`,
    });
    if (!safety.allowed) {
      return res.status(403).json({
        error: safety.reason || 'Request blocked by SAE Content Safety.',
        blockedBySafety: true,
        contacts: [],
      });
    }

    let contacts: ReturnType<typeof normalizeContactItem>[] = [];

    if (brainToRun === 'serp_llm') {
      contacts = await runBrainBSerpLlm(req.body);
    } else if (brainToRun === 'hybrid_sequential') {
      contacts = await runHybridSequential(req.body);
    } else {
      contacts = await runBrainAGeminiGrounding(req.body);
    }

    const reqCountryCode = String(req.body?.countryCode || '').trim().toUpperCase();
  const reqCityOrZip = String(req.body?.cityOrZip || '').trim().toLowerCase();
  const strictGeo = req.body?.strictGeo !== false;
  const postalCodes = Array.from(
    new Set((`${reqCityOrZip} ${String(req.body?.query || '')}`.match(/\b\d{4,5}\b/g) || []))
  );

  const filteredContacts = contacts.filter((c) => {
    const hay = `${c.address || ''} ${c.city || ''} ${c.postalCode || ''} ${c.country || ''} ${c.website || ''}`.toLowerCase();
    if (reqCountryCode === 'FR') {
      const isSwiss =
        /\b(suisse|switzerland|neuch[âa]tel|lausanne|gen[èe]ve|zurich|bern|basel|la chaux-de-fonds)\b/i.test(hay) ||
        /\.ch(\/|$|\s)/i.test(String(c.website || '')) ||
        /\b(1\d{3}|2[0-4]\d{2}|3\d{3}|8\d{3})\b/.test(String(c.postalCode || ''));
      if (isSwiss) return false;
    }
    if (strictGeo && postalCodes.length > 0 && hay.trim()) {
      const matchesZip = postalCodes.some((zip) => hay.includes(zip));
      const cityWords = reqCityOrZip.replace(/\b\d{4,5}\b/g, ' ').split(/\s+/).filter((w) => w.length >= 3);
      const matchesCity = cityWords.some((w) => hay.includes(w));
      if (!matchesZip && !matchesCity && contacts.length > 2) return false;
    }
    return true;
  });

  return res.json({
    contacts: filteredContacts.length > 0 ? filteredContacts : contacts,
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