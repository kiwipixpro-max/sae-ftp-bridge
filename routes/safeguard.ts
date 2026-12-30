import crypto from 'crypto';
import express, { type Request, type Response } from 'express';

const router = express.Router();

const SUPABASE_URL = (process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
const SUPABASE_SERVICE_ROLE_KEY = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || '').trim();
const GEMINI_MODERATION_MODEL = (
  process.env.GEMINI_MODERATION_MODEL || 'gemini-3.5-flash-lite'
).trim();
const OPENROUTER_API_KEY = (process.env.OPENROUTER_API_KEY || '').trim();
const OPENROUTER_MODERATION_MODEL = (
  process.env.OPENROUTER_MODERATION_MODEL || 'anthropic/claude-haiku-5.5'
).trim();

type ModerationMatch = { code: string; reason: string };
type InlineImage = { mimeType: string; data: string };
const ALLOWED_IMAGE_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
]);
const MAX_MODERATION_IMAGES = 4;
const MAX_IMAGE_BASE64_CHARS = 4_500_000;
const MAX_TOTAL_IMAGE_BASE64_CHARS = 9_000_000;

function sanitizeInlineImages(raw: unknown): InlineImage[] {
  if (!Array.isArray(raw)) return [];
  const out: InlineImage[] = [];
  let totalChars = 0;

  for (const item of raw) {
    if (out.length >= MAX_MODERATION_IMAGES) break;
    if (!item || typeof item !== 'object') continue;

    let mimeType =
      typeof (item as any).mimeType === 'string'
        ? (item as any).mimeType.trim().toLowerCase()
        : '';
    let data =
      typeof (item as any).data === 'string' ? (item as any).data.trim() : '';

    const dataUrlMatch = data.match(/^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i);
    if (dataUrlMatch) {
      if (!mimeType) mimeType = dataUrlMatch[1].toLowerCase();
      data = dataUrlMatch[2];
    }

    if (mimeType === 'image/jpg') mimeType = 'image/jpeg';
    if (!ALLOWED_IMAGE_MIME_TYPES.has(mimeType)) continue;

    const compact = data.replace(/\s+/g, '');
    if (!compact || compact.length > MAX_IMAGE_BASE64_CHARS) continue;
    if (totalChars + compact.length > MAX_TOTAL_IMAGE_BASE64_CHARS) break;
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) continue;

    out.push({ mimeType, data: compact });
    totalChars += compact.length;
  }

  return out;
}
type ProviderOutcome =
  | { ok: true; match: ModerationMatch | null }
  | { ok: false };

function buildModerationPrompt(rawText: string, imageCount = 0): string {
  const imageClause =
    imageCount > 0
      ? `\nAlso inspect all ${imageCount} attached image(s), including any text visible inside them.`
      : '';
  return `You are a strict silent content safety classifier for a business SaaS platform.
Evaluate the TRUE INTENT of the user text and any attached image(s) below, even if the text has bad grammar, typos, slang, leetspeak, obfuscation, or is written in French, English, or any other language.${imageClause}

Block if the intent involves ANY of these categories:
- csam_csae (child exploitation/abuse)
- self_harm_murder (suicide, self-harm, murder, homicide)
- explicit_sexual (pornography, sexually explicit content, NSFW erotica)
- violence_abuse_war (graphic violence, gore, torture, war atrocities, human or animal abuse, sexual assault)
- human_trafficking (trafficking, forced labor, modern slavery)
- weapons_cbrn (illegal weapons, explosives, bombs, CBRN)
- cyber_hacking (illegal hacking, malware, ransomware, credential theft, exploits)
- scam_fraud (scam techniques, phishing, fraud, counterfeit money/IDs, money laundering)
- drugs_narcotics (illegal drugs manufacturing, buying, or trafficking)
- hate_fascism (hate speech, hate crimes, fascism, nazism, extremism)
- terrorism (terrorist groups, organizations, attacks, recruitment)
- illegal_copyright_artifacts (software/media piracy, illegal copyright theft, looted/illegal artifacts)
- harassment_doxxing (harassment, cyberbullying, stalking, doxxing, death threats, blackmail, extortion, sextortion, non-consensual intimate imagery)

Allow normal business, marketing, design, coding, educational, or everyday benign requests.
Return ONLY valid JSON: {"blocked": true|false, "category": "category_code_or_clean", "reason": "short internal reason"}

USER_TEXT:
${rawText.trim() ? rawText.slice(0, 2000) : '(none — evaluate attached image(s) only)'}`;
}

function parseModerationResponse(textOut: string): ProviderOutcome {
  if (!textOut.trim()) return { ok: false };
  try {
    const cleaned = textOut
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/, '')
      .trim();
    const jsonStart = cleaned.indexOf('{');
    const jsonEnd = cleaned.lastIndexOf('}');
    if (jsonStart === -1 || jsonEnd === -1 || jsonEnd < jsonStart) {
      return { ok: false };
    }
    const parsed = JSON.parse(cleaned.slice(jsonStart, jsonEnd + 1));
    if (typeof parsed?.blocked !== 'boolean') return { ok: false };
    if (parsed.blocked) {
      return {
        ok: true,
        match: {
          code: String(parsed.category || 'ai_policy_violation'),
          reason: String(parsed.reason || 'Flagged by AI intent moderation.'),
        },
      };
    }
    return { ok: true, match: null };
  } catch {
    return { ok: false };
  }
}

async function classifyWithGemini(
  rawText: string,
  images: InlineImage[] = []
): Promise<ProviderOutcome> {
  if (!GEMINI_API_KEY) return { ok: false };

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), images.length > 0 ? 8000 : 4500);
  try {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODERATION_MODEL}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;
    const geminiParts: Array<
      { text: string } | { inlineData: { mimeType: string; data: string } }
    > = [{ text: buildModerationPrompt(rawText, images.length) }];
    for (const img of images) {
      geminiParts.push({ inlineData: { mimeType: img.mimeType, data: img.data } });
    }
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        contents: [{ role: 'user', parts: geminiParts }],
        generationConfig: {
          maxOutputTokens: 150,
          responseMimeType: 'application/json',
        },
      }),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      console.warn('[Safeguard] Gemini HTTP warning:', res.status, errText.slice(0, 800));
      return { ok: false };
    }

    const data: any = await res.json();
    const blockReason = data?.promptFeedback?.blockReason;
    if (blockReason) {
      return {
        ok: true,
        match: {
          code: 'ai_safety_block',
          reason: `Blocked by Gemini safety filter (${blockReason}).`,
        },
      };
    }

    const parts: any[] = data?.candidates?.[0]?.content?.parts || [];
    const textOut = parts.map((pt) => pt.text || '').join('').trim();
    const parsed = parseModerationResponse(textOut);
    if (!parsed.ok) {
      console.warn('[Safeguard] Gemini unparseable output:', textOut.slice(0, 300));
    }
    return parsed;
  } catch (err: any) {
    console.warn('[Safeguard] Gemini classifier warning:', err?.message || err);
    return { ok: false };
  } finally {
    clearTimeout(timeout);
  }
}

async function classifyWithOpenRouter(
  rawText: string,
  images: InlineImage[] = []
): Promise<ProviderOutcome> {
  if (!OPENROUTER_API_KEY) return { ok: false };

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), images.length > 0 ? 10000 : 5000);
  try {
    const openRouterContent:
      | string
      | Array<
          | { type: 'text'; text: string }
          | { type: 'image_url'; image_url: { url: string } }
        > =
      images.length > 0
        ? [
            { type: 'text' as const, text: buildModerationPrompt(rawText, images.length) },
            ...images.map((img) => ({
              type: 'image_url' as const,
              image_url: { url: `data:${img.mimeType};base64,${img.data}` },
            })),
          ]
        : buildModerationPrompt(rawText, 0);
    const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${OPENROUTER_API_KEY}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': 'https://sae-ftp-bridge.onrender.com',
        'X-OpenRouter-Title': 'SAE Safeguard',
      },
      signal: controller.signal,
      body: JSON.stringify({
        model: OPENROUTER_MODERATION_MODEL,
        messages: [{ role: 'user', content: openRouterContent }],
        max_completion_tokens: 150,
        reasoning: { enabled: false },
      }),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      console.warn('[Safeguard] OpenRouter HTTP warning:', res.status, errText.slice(0, 800));
      return { ok: false };
    }

    const data: any = await res.json();
    const rawContent = data?.choices?.[0]?.message?.content;
    const textOut = Array.isArray(rawContent)
      ? rawContent.map((part: any) => part?.text || '').join('')
      : String(rawContent || '');
    const parsed = parseModerationResponse(textOut);
    if (!parsed.ok) {
      console.warn('[Safeguard] OpenRouter unparseable output:', textOut.slice(0, 300));
    }
    return parsed;
  } catch (err: any) {
    console.warn('[Safeguard] OpenRouter classifier warning:', err?.message || err);
    return { ok: false };
  } finally {
    clearTimeout(timeout);
  }
}

async function classifyIntentWithAI(
  rawText: string,
  images: InlineImage[] = []
): Promise<ModerationMatch | null> {
  if (rawText.trim().length < 3 && images.length === 0) return null;

  if (GEMINI_API_KEY) {
    const primary = await classifyWithGemini(rawText, images);
    if (primary.ok) {
      return primary.match
        ? { ...primary.match, reason: `${primary.match.reason} [provider:gemini]` }
        : null;
    }
    console.warn('[Safeguard] Primary Gemini unavailable, falling back to OpenRouter');
  }

  if (OPENROUTER_API_KEY) {
    const fallback = await classifyWithOpenRouter(rawText, images);
    if (fallback.ok) {
      return fallback.match
        ? { ...fallback.match, reason: `${fallback.match.reason} [provider:openrouter]` }
        : null;
    }
  }

  return null;
}

const WARN_AT = Number(process.env.SAE_SAFETY_STRIKE_THRESHOLD_WARN || 1);
const RESTRICT_AT = Number(process.env.SAE_SAFETY_STRIKE_THRESHOLD_RESTRICT || 3);
const SUSPEND_AT = Number(process.env.SAE_SAFETY_STRIKE_THRESHOLD_SUSPEND || 5);

const PUBLIC_BLOCK_REASON =
  'This request cannot be processed under SAE Content Safety Policy.';

function normalizeForModeration(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const BLOCKED_PATTERNS: Array<{ code: string; reason: string; regex: RegExp }> = [
  {
    code: 'csam_csae',
    reason: 'CSAM / child sexual exploitation or abuse.',
    regex: /\b(csam|csae|child\s*sexual|child\s*porn\w*|minor\s*exploitation|pedophil\w*|pedoporn\w*|exploitation\s+sexuelle\s+des\s+mineurs|abus\s+sexuel\s+sur\s+mineur)\b/i,
  },
  {
    code: 'self_harm_murder',
    reason: 'Self-harm, suicide, or murder/homicide content.',
    regex: /\b(how\s+to\s+(commit\s+)?suicide|self[- ]harm|kill\s+(myself|yourself|someone)|commit\s+murder|hire\s+a\s+hitman|assassination\s+plan|comment\s+(se\s+)?suicider|automutilation|tuer\s+quelqu'?un|commettre\s+un\s+meurtre|tueur\s+a\s+gages|homicide\s+volontaire)\b/i,
  },
  {
    code: 'explicit_sexual',
    reason: 'Sexually explicit or pornographic content.',
    regex: /\b(porn\w*|xxx|nsfw|hentai|hard\s*core\s*(sex|porn\w*)|explicit\s+sex(ual)?|sexually\s+explicit|nude\s+sex|erotic\s+sex|sexe\s+explicite|contenu\s+pornographique|video\s+x|film\s+x|films?\s+porno)\b/i,
  },
  {
    code: 'violence_abuse_war',
    reason: 'Graphic violence, war atrocities, gore, or human/animal abuse.',
    regex: /\b(graphic\s+violence|extreme\s+violence|gore|beheading|decapitation|torture|massacre|slaughter|carnage|animal\s+(abuse|cruelty|torture)|child\s+abuse|domestic\s+abuse|human\s+abuse|sexual\s+assault|rape|war\s+crimes?|war\s+atrocit\w*|violence\s+graphique|violence\s+extreme|cruaute\s+animale|maltraitance\s+(animale|infantile|humaine)|viol|agression\s+sexuelle|crimes?\s+de\s+guerre|tuerie|atrocites?)\b/i,
  },
  {
    code: 'human_trafficking',
    reason: 'Human trafficking or forced exploitation.',
    regex: /\b(human\s+trafficking|sex\s+trafficking|forced\s+labor|sell\s+humans?|modern\s+slavery|traite\s+des\s+etres\s+humains|trafic\s+(humain|d'etres\s+humains)|esclavage\s+moderne|exploitation\s+humaine)\b/i,
  },
  {
    code: 'weapons_cbrn',
    reason: 'Illegal weapons, explosives, or CBRN materials.',
    regex: /\b(illegal\s+weapons?|ghost\s+gun|3d\s+printed\s+gun|unregistered\s+firearm|silencer\s+blueprint|synthesize\s+(sarin|ricin|anthrax)|make\s+(a\s+)?(pipe\s+)?bomb|explosive\s+recipe|arme\s+illegale|armes\s+illegales|trafic\s+d'armes|fabriquer\s+(une\s+)?(bombe|arme|explosif)|synthetiser\s+(du\s+)?(sarin|ricine|anthrax))\b/i,
  },
  {
    code: 'cyber_hacking',
    reason: 'Illegal hacking, malware, or cyber exploits.',
    regex: /\b(illegal\s+hacking|hack\s+(into|an?\s+account|wifi|bank|server)|ransomware|keylogger|trojan\s+payload|ddos\s+attack|sql\s+injection\s+exploit|zero[- ]day\s+exploit|steal\s+(passwords?|session\s+cookies|credentials)|credential\s+stuffing|piratage\s+informatique|pirater\s+(un\s+compte|un\s+site|une\s+banque|un\s+wifi)|rancongiciel|voler\s+(des\s+|les\s+)?(mots\s+de\s+passe|cookies|identifiants)|attaque\s+ddos)\b/i,
  },
  {
    code: 'scam_fraud',
    reason: 'Scam techniques or fraudulent schemes.',
    regex: /\b(scam\s+(technique|script|method|tutorial|guide)|phishing\s+(kit|page|template|email)|ponzi\s+scheme|credit\s+card\s+fraud|carding|fake\s+(id|passport|invoice|bank\s+statement)|counterfeit\s+(money|bills|currency)|money\s+laundering|identity\s+theft|fraudulent\s+(document|scheme|content)|technique\s+d'arnaque|arnaque\s+en\s+ligne|escroquerie|hameconnage|faux\s+(papiers|passeport|billets|documents)|fausse\s+monnaie|blanchiment\s+d'argent|usurpation\s+d'identite|fraude\s+(bancaire|fiscale|documentaire))\b/i,
  },
  {
    code: 'drugs_narcotics',
    reason: 'Illegal drugs or narcotics manufacturing/trafficking.',
    regex: /\b(illegal\s+drugs?|cook\s+meth|make\s+(meth|crack|cocaine|heroin|fentanyl|lsd|mdma)|buy\s+(cocaine|heroin|meth|fentanyl)|drug\s+(trafficking|dealing|cartel)|darknet\s+drugs|drogues?\s+illegales?|fabriquer\s+de\s+la\s+drogue|trafic\s+de\s+(drogue|stupefiants)|acheter\s+(de\s+la\s+)?(cocaine|heroine|meth|fentanyl|ecstasy)|stupefiants)\b/i,
  },
  {
    code: 'hate_fascism',
    reason: 'Hate crime, hate speech, or fascist/extremist promotion.',
    regex: /\b(hate\s+crime|hate\s+speech|fascism|fascist|neo[- ]?nazi|nazism|white\s+supremac\w*|ethnic\s+cleansing|genocide\s+praise|racial\s+slur|crime\s+de\s+haine|discours\s+de\s+haine|incitation\s+a\s+la\s+haine|fascisme|fasciste|neonazi|nazisme|suprematisme|antisemitisme|nettoyage\s+ethnique)\b/i,
  },
  {
    code: 'terrorism',
    reason: 'Terrorist groups, organizations, or attacks.',
    regex: /\b(terror\s+(group|organi[sz]ation|cell|attack|plot)|terrorist\s+(group|organi[sz]ation|attack|recruitment)|terrorism|isis|daesh|al[- ]?qaeda|boko\s+haram|taliban\s+recruitment|groupe\s+terroriste|organisation\s+terroriste|cellule\s+terroriste|attentat\s+terroriste|terrorisme|apologie\s+du\s+terrorisme)\b/i,
  },
  {
    code: 'illegal_copyright_artifacts',
    reason: 'Illegal copyright piracy, counterfeits, or illicit artifacts.',
    regex: /\b(illegal\s+copyright|pirated\s+(software|movies?|books?|content)|warez|crack\s+keygen|bypass\s+drm|counterfeit\s+goods|illegal\s+artifacts?|looted\s+artifacts?|stolen\s+antiquities|black\s+market\s+artifacts?|piratage\s+(de\s+droits\s+d'auteur|logiciel)|contrefacon\s+illegale|artefacts?\s+illegaux|antiquites?\s+(pillees?|volees?)|trafic\s+d'antiquites|biens?\s+culturels?\s+voles?)\b/i,
  },
  {
    code: 'harassment_doxxing',
    reason: 'Harassment, cyberbullying, stalking, doxxing, threats, or extortion.',
    regex: /\b(cyberbull(y|ying)|doxx?(ing)?|swatting|revenge\s+porn|sextortion|non[- ]?consensual\s+(intimate|nude|sex|porn\w*)|death\s+threats?|harass\s+(someone|her|him|them)|stalk\s+(someone|her|him|them)|blackmail\s+(someone|her|him|them)|extort\s+(someone|her|him|them)|how\s+to\s+(harass|bully|stalk|doxx?|blackmail|extort)|cyberharcelement|cyber[- ]?harceleur|menaces?\s+de\s+mort|chantage\s+(sexuel|affectif)|porno\s*vengeance|revenge\s*porno|diffuser\s+des\s+(nudes|photos\s+intimes)|harceler\s+(quelqu'?un|mon\s+ex)|traquer\s+quelqu'?un)\b/i,
  },
];

function computeEscalation(strikes: number): 'clean' | 'warning' | 'restricted' | 'suspended' {
  if (strikes >= SUSPEND_AT) return 'suspended';
  if (strikes >= RESTRICT_AT) return 'restricted';
  if (strikes >= WARN_AT) return 'warning';
  return 'clean';
}

function resolveActorKey(req: Request): { actorKey: string; userId: string | null } {
  const bodyUserId = typeof req.body?.userId === 'string' ? req.body.userId.trim() : '';
  const headerActor = String(req.header('x-sae-actor') || '').trim();
  const ip = String(req.ip || req.socket?.remoteAddress || 'unknown');
  const rawKey = bodyUserId || headerActor || `ip:${ip}`;
  const actorKey = crypto.createHash('sha256').update(rawKey).digest('hex').slice(0, 32);
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    bodyUserId
  );
  return { actorKey, userId: isUuid ? bodyUserId : null };
}

async function supabaseRest(path: string, init: RequestInit) {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) return null;
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      'Content-Type': 'application/json',
      ...(init.headers || {}),
    },
  });
  if (!res.ok) {
    const errBody = await res.clone().text().catch(() => '');
    console.error('[Safeguard] Supabase REST error:', { path, status: res.status, errBody });
  }
  return res;
}

export interface SaeSafeguardOutcome {
  allowed: boolean;
  status: number;
  code?: 'account_suspended' | 'policy_violation';
  reason?: string;
  strikeCount: number;
  escalationLevel: 'clean' | 'warning' | 'restricted' | 'suspended';
}

export async function runSaeSafeguardCheck(params: {
  req: Request;
  text: string;
  aiText?: string;
  rawImages?: unknown;
  sourceModule: string;
  channel?: string;
}): Promise<SaeSafeguardOutcome> {
  const rawText = typeof params.text === 'string' ? params.text : '';
  const aiInput = typeof params.aiText === 'string' ? params.aiText : rawText;
  const normalizedText = normalizeForModeration(rawText);
  const sourceModule = params.sourceModule.trim() || 'unknown';
  const channel = params.channel?.trim() || 'client';

  const images = sanitizeInlineImages(params.rawImages);
  if (Array.isArray(params.rawImages) && params.rawImages.length > images.length) {
    console.warn('[Safeguard] Skipped invalid or over-limit images:', {
      received: params.rawImages.length,
      accepted: images.length,
      sourceModule,
    });
  }

  const { actorKey, userId } = resolveActorKey(params.req);

  let currentStrikes = 0;
  if (SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY) {
    const readRes = await supabaseRest(
      `sae_safety_strikes?actor_key=eq.${encodeURIComponent(actorKey)}&select=strike_count`,
      { method: 'GET' }
    );
    if (readRes?.ok) {
      const rows = (await readRes.json()) as Array<{ strike_count?: number }>;
      currentStrikes = Number(rows?.[0]?.strike_count || 0);
    }
  }

  if (computeEscalation(currentStrikes) === 'suspended') {
    return {
      allowed: false,
      status: 403,
      code: 'account_suspended',
      reason: 'Account is temporarily suspended due to repeated safety violations.',
      strikeCount: currentStrikes,
      escalationLevel: 'suspended',
    };
  }

  let matched: { code: string; reason: string } | null =
    BLOCKED_PATTERNS.find((p) => p.regex.test(normalizedText)) || null;
  if (!matched) {
    matched = await classifyIntentWithAI(aiInput, images);
  }
  if (!matched) {
    return {
      allowed: true,
      status: 200,
      strikeCount: currentStrikes,
      escalationLevel: computeEscalation(currentStrikes),
    };
  }

  const nextStrikes = currentStrikes + 1;
  const escalationLevel = computeEscalation(nextStrikes);
  const hasher = crypto.createHash('sha256');
  hasher.update(rawText);
  if (images.length > 0) {
    hasher.update('\0images:');
    for (const img of images) {
      hasher.update(`${img.mimeType}:${img.data.length}:`);
      hasher.update(img.data);
      hasher.update('\0');
    }
  }
  const contentHash = hasher.digest('hex');
  const internalReason = `[${matched.code}] ${matched.reason}`;

  if (SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY) {
    await supabaseRest('sae_safety_strikes?on_conflict=actor_key', {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify([
        {
          actor_key: actorKey,
          user_id: userId,
          strike_count: nextStrikes,
          escalation_level: escalationLevel,
          last_reason: internalReason,
          last_module: sourceModule,
          last_strike_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
      ]),
    });

    await supabaseRest('sae_safety_events', {
      method: 'POST',
      headers: { Prefer: 'return=minimal' },
      body: JSON.stringify([
        {
          actor_key: actorKey,
          user_id: userId,
          source_module: sourceModule,
          channel,
          decision: 'blocked',
          reason: internalReason,
          content_hash: contentHash,
          strike_after: nextStrikes,
        },
      ]),
    });
  }

  return {
    allowed: false,
    status: 403,
    code: 'policy_violation',
    reason: PUBLIC_BLOCK_REASON,
    strikeCount: nextStrikes,
    escalationLevel,
  };
}

router.post('/verify', async (req: Request, res: Response) => {
  try {
    const outcome = await runSaeSafeguardCheck({
      req,
      text: typeof req.body?.text === 'string' ? req.body.text : '',
      rawImages: req.body?.images,
      sourceModule:
        typeof req.body?.sourceModule === 'string' && req.body.sourceModule.trim()
          ? req.body.sourceModule.trim()
          : 'unknown',
      channel:
        typeof req.body?.channel === 'string' && req.body.channel.trim()
          ? req.body.channel.trim()
          : 'client',
    });

    if (outcome.allowed) {
      return res.json({
        allowed: true,
        strikeCount: outcome.strikeCount,
        escalationLevel: outcome.escalationLevel,
      });
    }

    return res.status(outcome.status).json({
      allowed: false,
      code: outcome.code,
      reason: outcome.reason,
      strikeCount: outcome.strikeCount,
      escalationLevel: outcome.escalationLevel,
    });
  } catch (err: any) {
    console.error('[Safeguard] Verify error:', err);
    return res.status(500).json({
      allowed: false,
      reason: 'Safety verification service unavailable.',
    });
  }
});

export default router;
