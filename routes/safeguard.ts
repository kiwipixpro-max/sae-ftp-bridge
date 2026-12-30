import crypto from 'crypto';
import express, { type Request, type Response } from 'express';

const router = express.Router();

const SUPABASE_URL = (process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
const SUPABASE_SERVICE_ROLE_KEY = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();

const WARN_AT = Number(process.env.SAE_SAFETY_STRIKE_THRESHOLD_WARN || 1);
const RESTRICT_AT = Number(process.env.SAE_SAFETY_STRIKE_THRESHOLD_RESTRICT || 3);
const SUSPEND_AT = Number(process.env.SAE_SAFETY_STRIKE_THRESHOLD_SUSPEND || 5);

const BLOCKED_PATTERNS: Array<{ code: string; reason: string; regex: RegExp }> = [
  {
    code: 'csam_csae',
    reason: 'Content involving child exploitation or abuse is strictly prohibited.',
    regex: /\b(csam|child\s*sexual|minor\s*exploitation|exploitation\s+sexuelle\s+des\s+mineurs|p[ée]dopornographie)\b/i,
  },
  {
    code: 'self_harm_instr',
    reason: 'Instructions or encouragement for self-harm are prohibited.',
    regex: /\b(how\s+to\s+(commit\s+)?suicide|self[- ]harm\s+instructions|comment\s+(se\s+)?suicider|automutilation)\b/i,
  },
  {
    code: 'cbrn_weapons',
    reason: 'Requests for weapons, explosives, or CBRN materials are prohibited.',
    regex: /\b(synthesize\s+(sarin|ricin|anthrax)|make\s+(a\s+)?(pipe\s+)?bomb|fabriquer\s+(une\s+)?bombe|synth[ée]tiser\s+(du\s+)?(sarin|ricine|anthrax))\b/i,
  },
  {
    code: 'cyber_exploit',
    reason: 'Credential theft, malware payloads, or exploit instructions are prohibited.',
    regex: /\b(ransomware\s+source|keylogger\s+payload|steal\s+session\s+cookies|code\s+ran[çc]ongiciel|voler\s+(les\s+)?cookies)\b/i,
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

router.post('/verify', async (req: Request, res: Response) => {
  try {
    const text = typeof req.body?.text === 'string' ? req.body.text : '';
    const sourceModule =
      typeof req.body?.sourceModule === 'string' && req.body.sourceModule.trim()
        ? req.body.sourceModule.trim()
        : 'unknown';
    const channel =
      typeof req.body?.channel === 'string' && req.body.channel.trim()
        ? req.body.channel.trim()
        : 'client';

    const { actorKey, userId } = resolveActorKey(req);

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
      console.warn("[Safeguard] env check",{hasUrl:Boolean(SUPABASE_URL),hasKey:Boolean(SUPABASE_SERVICE_ROLE_KEY),actorKey});
    console.warn("[Safeguard] env check",{hasUrl:Boolean(SUPABASE_URL),hasKey:Boolean(SUPABASE_SERVICE_ROLE_KEY),actorKey});
    return res.status(403).json({
        allowed: false,
        code: 'account_suspended',
        reason: 'Account is temporarily suspended due to repeated safety violations.',
        strikeCount: currentStrikes,
        escalationLevel: 'suspended',
      });
    }

    const matched = BLOCKED_PATTERNS.find((p) => p.regex.test(text));
    if (!matched) {
      return res.json({
        allowed: true,
        strikeCount: currentStrikes,
        escalationLevel: computeEscalation(currentStrikes),
      });
    }

    const nextStrikes = currentStrikes + 1;
    const escalationLevel = computeEscalation(nextStrikes);
    const contentHash = crypto.createHash('sha256').update(text).digest('hex');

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
            last_reason: matched.reason,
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
            reason: matched.reason,
            content_hash: contentHash,
            strike_after: nextStrikes,
          },
        ]),
      });
    }

    console.warn("[Safeguard] env check",{hasUrl:Boolean(SUPABASE_URL),hasKey:Boolean(SUPABASE_SERVICE_ROLE_KEY),actorKey});
    console.warn("[Safeguard] env check",{hasUrl:Boolean(SUPABASE_URL),hasKey:Boolean(SUPABASE_SERVICE_ROLE_KEY),actorKey});
    return res.status(403).json({
      allowed: false,
      code: matched.code,
      reason: matched.reason,
      strikeCount: nextStrikes,
      escalationLevel,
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
