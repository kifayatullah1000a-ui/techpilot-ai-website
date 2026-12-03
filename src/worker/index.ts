import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { secureHeaders } from 'hono/secure-headers';
import { GoogleGenAI, Type } from '@google/genai';
import { createClient } from '@supabase/supabase-js';

// Cloudflare Workers Environment Bindings Type
export interface Env {
  GEMINI_API_KEY?: string;
  VITE_SUPABASE_URL?: string;
  SUPABASE_URL?: string;
  VITE_SUPABASE_ANON_KEY?: string;
  SUPABASE_ANON_KEY?: string;
  ASSETS?: any; // Cloudflare Workers Static Assets binding
}

const app = new Hono<{ Bindings: Env }>();
const MAX_REQUEST_BODY_BYTES = 5 * 1024 * 1024; // 5 MB limit matching Express express.json({ limit: '5mb' })

// Apply secure HTTP response headers across all Worker API routes
app.use('/api/*', secureHeaders());

// Enforce 5 MB request-body size limit across all Worker API routes
app.use(
  '/api/*',
  bodyLimit({
    maxSize: MAX_REQUEST_BODY_BYTES,
    onError: (c) => {
      return c.json(
        {
          success: false,
          error: 'PayloadTooLarge',
          message: 'Request body exceeds the maximum allowed size of 5 MB.',
        },
        413
      );
    },
  })
);

// Authorized Administrator UUID (Security Hardened)
const AUTHORIZED_ADMIN_UUID = '6212d070-05b0-46d1-a98a-3c77087626d3';
const DEFAULT_SUPABASE_URL = 'https://qusbrdwetykqhpmjxpcr.supabase.co';

// Validation Bounds & Patterns
const ALLOWED_ARTICLE_STATUSES = new Set([
  'draft',
  'pending_review',
  'revision_requested',
  'approved',
  'published',
  'rejected',
]);
const MAX_TOPIC_LENGTH = 300;
const MAX_TITLE_LENGTH = 300;
const MAX_EXCERPT_LENGTH = 1000;
const MAX_KEYPOINTS_LENGTH = 2000;
const MAX_CONTENT_LENGTH = 250_000;
const MAX_SLUG_LENGTH = 200;
const MAX_REVIEW_NOTES_LENGTH = 5000;
const ARTICLE_ID_REGEX = /^[a-zA-Z0-9_-]{1,100}$/;
const ARTICLE_SLUG_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function isPlainObject(val: unknown): val is Record<string, any> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

// Rate Limiting (In-Memory per Worker Isolate with Lazy Cleanup)
interface RateLimitRecord {
  count: number;
  lastRequestTime: number;
}
const rateLimitMap = new Map<string, RateLimitRecord>();
const RATE_LIMIT_WINDOW_MS = 60 * 1000; // 1 minute
const MAX_REQUESTS_PER_WINDOW = 6; // Max 6 generation requests per minute
const MIN_COOLDOWN_MS = 5000; // Minimum 5s between requests

function checkRateLimit(clientIp: string): { allowed: boolean; message?: string; retryAfter?: number } {
  const now = Date.now();

  // Lazy clean-up of stale records (replaces Node.js setInterval for Worker isolates)
  if (rateLimitMap.size > 200) {
    for (const [ip, record] of rateLimitMap.entries()) {
      if (now - record.lastRequestTime > RATE_LIMIT_WINDOW_MS * 2) {
        rateLimitMap.delete(ip);
      }
    }
  }

  const record = rateLimitMap.get(clientIp);

  if (!record) {
    rateLimitMap.set(clientIp, { count: 1, lastRequestTime: now });
    return { allowed: true };
  }

  // Cooldown check
  const timeSinceLast = now - record.lastRequestTime;
  if (timeSinceLast < MIN_COOLDOWN_MS) {
    const waitSec = Math.ceil((MIN_COOLDOWN_MS - timeSinceLast) / 1000);
    return {
      allowed: false,
      message: `Please wait ${waitSec} second(s) before generating another article draft.`,
      retryAfter: waitSec,
    };
  }

  // Window reset check
  if (now - record.lastRequestTime > RATE_LIMIT_WINDOW_MS) {
    record.count = 1;
    record.lastRequestTime = now;
    return { allowed: true };
  }

  if (record.count >= MAX_REQUESTS_PER_WINDOW) {
    const remainingTime = Math.ceil((RATE_LIMIT_WINDOW_MS - (now - record.lastRequestTime)) / 1000);
    return {
      allowed: false,
      message: `Usage limit reached (${MAX_REQUESTS_PER_WINDOW} requests/minute). Please retry in ${remainingTime} seconds to avoid unnecessary quota consumption.`,
      retryAfter: remainingTime,
    };
  }

  record.count += 1;
  record.lastRequestTime = now;
  return { allowed: true };
}

// Helpers for Supabase Configuration
function getSupabaseConfig(env: Env) {
  const url = env.VITE_SUPABASE_URL || env.SUPABASE_URL || DEFAULT_SUPABASE_URL;
  const anonKey = env.VITE_SUPABASE_ANON_KEY || env.SUPABASE_ANON_KEY || '';
  const isConfigured = Boolean(
    anonKey &&
    anonKey.length > 20 &&
    anonKey !== 'your-supabase-publishable-anon-key-here' &&
    anonKey !== 'MY_SUPABASE_ANON_KEY'
  );
  return { url, anonKey, isConfigured };
}

// Helper to verify admin JWT Bearer token
interface AuthVerification {
  authenticated: boolean;
  user?: any;
  token?: string;
  error?: string;
  status: number;
}

async function verifyAdminToken(
  authHeader: string | undefined,
  env: Env
): Promise<AuthVerification> {
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return {
      authenticated: false,
      error: 'Unauthorized: Missing or invalid Authorization Bearer header. Please log in as an administrator.',
      status: 401,
    };
  }

  const token = authHeader.substring(7).trim();
  if (!token) {
    return {
      authenticated: false,
      error: 'Unauthorized: Bearer token is empty.',
      status: 401,
    };
  }

  const { url, anonKey, isConfigured } = getSupabaseConfig(env);
  if (!isConfigured) {
    return {
      authenticated: false,
      error: 'Server configuration error: Supabase anon key is missing or not configured.',
      status: 500,
    };
  }

  try {
    const supabase = createClient(url, anonKey, {
      auth: { persistSession: false },
      global: { headers: { Authorization: `Bearer ${token}` } },
    });

    const { data, error } = await supabase.auth.getUser(token);
    if (error || !data?.user) {
      return {
        authenticated: false,
        error: `Authentication failed: ${error?.message || 'Invalid or expired session token.'}`,
        status: 401,
      };
    }

    const user = data.user;
    const isAuthorizedAdmin = user.id === AUTHORIZED_ADMIN_UUID;

    if (!isAuthorizedAdmin) {
      return {
        authenticated: false,
        error: 'Forbidden: User is not authorized to perform administrative actions.',
        status: 403,
      };
    }

    return {
      authenticated: true,
      user,
      token,
      status: 200,
    };
  } catch (err: any) {
    return {
      authenticated: false,
      error: `Internal error validating authentication token: ${err.message}`,
      status: 500,
    };
  }
}

function getClientIp(c: any): string {
  const cfConnectingIp = c.req.header('cf-connecting-ip')?.trim();
  if (cfConnectingIp) {
    return cfConnectingIp;
  }
  // In Cloudflare edge runtime (cf-ray present), never trust spoofable forwarded headers
  if (c.req.header('cf-ray')) {
    return 'cloudflare-unknown-ip';
  }
  // Local wrangler dev fallback
  const forwardedFor = c.req.header('x-forwarded-for')?.split(',')[0]?.trim();
  return forwardedFor || c.req.header('x-real-ip')?.trim() || 'local-dev-client';
}

// ============================================================================
// 1. GEMINI AI ROUTES
// ============================================================================

// GET /api/gemini/status
app.get('/api/gemini/status', (c) => {
  const isConfigured = Boolean(c.env.GEMINI_API_KEY);
  return c.json({
    status: 'ok',
    configured: isConfigured,
    model: 'gemini-3.8-flash',
    searchGroundingSupported: true,
    instructions: !isConfigured
      ? 'GEMINI_API_KEY is not set. Please add GEMINI_API_KEY using `wrangler secret put GEMINI_API_KEY` or in Cloudflare Dashboard Variables.'
      : undefined,
  });
});

// POST /api/gemini/research
app.post('/api/gemini/research', async (c) => {
  // Enforce Administrator Authentication
  const auth = await verifyAdminToken(c.req.header('authorization'), c.env);
  if (!auth.authenticated || !auth.token) {
    return c.json({
      success: false,
      error: auth.status === 403 ? 'Forbidden' : auth.status === 500 ? 'ConfigurationError' : 'Unauthorized',
      message: auth.error || 'Administrator authentication is required to run Gemini research.',
    }, auth.status as any);
  }

  const clientIp = getClientIp(c);
  const rateLimitCheck = checkRateLimit(clientIp);
  if (!rateLimitCheck.allowed) {
    return c.json({
      error: 'RateLimitExceeded',
      message: rateLimitCheck.message,
      retryAfter: rateLimitCheck.retryAfter,
    }, 429);
  }

  let body: any;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'InvalidInput', message: 'Malformed JSON payload.' }, 400);
  }

  const { topic } = body || {};
  if (!topic || typeof topic !== 'string' || topic.trim().length < 3) {
    return c.json({
      error: 'InvalidInput',
      message: 'Please provide a valid research topic with at least 3 characters.',
    }, 400);
  }

  if (topic.trim().length > MAX_TOPIC_LENGTH) {
    return c.json({
      error: 'InvalidInput',
      message: `Research topic exceeds the ${MAX_TOPIC_LENGTH} character limit.`,
    }, 400);
  }

  const apiKey = c.env.GEMINI_API_KEY;
  if (!apiKey) {
    return c.json({
      error: 'ApiKeyMissing',
      message: 'GEMINI_API_KEY is not configured on the server. Please add your key in Cloudflare secrets.',
    }, 503);
  }

  try {
    const aiClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: { 'User-Agent': 'aistudio-build' },
      },
    });

    const researchPrompt = `Perform rigorous technical research on the following engineering topic:
Topic: "${topic.trim()}"

Provide:
1. Executive Summary: The current architectural reality, fundamental physics/hardware/software constraints, and industry consensus.
2. 4 Specific Key Findings: Deep architectural insights, verified standard metrics, or algorithmic invariants.
3. Relevant Primary Bodies & Standards: List 3-4 verifiable standards (e.g. IEEE, ACM, IETF, OCP, JEDEC, arXiv) with known papers or specification titles.
4. Proposed Technical Outline: 4 structured sections (01. to 04.) for an in-depth engineering teardown.
5. Research Caveats & Open Engineering Questions.

Rules:
- Ground research strictly in verifiable facts. Never invent citations, authors, or benchmark numbers.
- Differentiate between production-proven capabilities and theoretical roadmap claims.`;

    const response = await aiClient.models.generateContent({
      model: 'gemini-3.8-flash',
      contents: researchPrompt,
      config: {
        tools: [{ googleSearch: {} }],
      },
    });

    const candidate = response.candidates?.[0];
    const rawChunks = candidate?.groundingMetadata?.groundingChunks || [];
    const webSearchQueries = candidate?.groundingMetadata?.webSearchQueries || [];

    const extractedSources: Array<{
      title: string;
      url: string;
      domain: string;
      isGrounded: boolean;
    }> = [];

    const seenUrls = new Set<string>();

    for (const chunk of rawChunks) {
      if (chunk.web?.uri) {
        const uri = chunk.web.uri;
        if (!seenUrls.has(uri)) {
          seenUrls.add(uri);
          let domain = '';
          try {
            domain = new URL(uri).hostname.replace(/^www\./, '');
          } catch {
            domain = uri;
          }
          extractedSources.push({
            title: chunk.web.title || domain || 'Web Reference',
            url: uri,
            domain: domain,
            isGrounded: true,
          });
        }
      }
    }

    return c.json({
      success: true,
      data: {
        topic: topic.trim(),
        summary: response.text || '',
        sources: extractedSources,
        searchQueries: webSearchQueries,
        groundedWithGoogleSearch: extractedSources.length > 0 || webSearchQueries.length > 0,
        researchedAt: new Date().toISOString(),
        model: 'gemini-3.8-flash',
      },
    });
  } catch (error: any) {
    console.error('Error during research with Gemini API:', error);
    const errorMessage = error?.message || 'Unknown error';
    const status =
      error?.status ||
      (errorMessage.includes('RESOURCE_EXHAUSTED') || errorMessage.includes('429') ? 429 : 500);

    if (status === 429 || errorMessage.includes('RESOURCE_EXHAUSTED')) {
      return c.json({
        error: 'ResourceExhausted',
        message: 'Gemini API rate limit or quota exceeded on current key. Live Google Search grounding is temporarily paused by Google AI Studio quota limits.',
      }, 429);
    }

    return c.json({
      error: 'ResearchFailed',
      message: `Research query failed: ${errorMessage}`,
    }, status === 403 ? 403 : 500);
  }
});

// POST /api/gemini/quality-check
app.post('/api/gemini/quality-check', async (c) => {
  // Enforce Administrator Authentication
  const auth = await verifyAdminToken(c.req.header('authorization'), c.env);
  if (!auth.authenticated || !auth.token) {
    return c.json({
      success: false,
      error: auth.status === 403 ? 'Forbidden' : auth.status === 500 ? 'ConfigurationError' : 'Unauthorized',
      message: auth.error || 'Administrator authentication is required to run Gemini quality audits.',
    }, auth.status as any);
  }

  const clientIp = getClientIp(c);
  const rateLimitCheck = checkRateLimit(clientIp);
  if (!rateLimitCheck.allowed) {
    return c.json({
      error: 'RateLimitExceeded',
      message: rateLimitCheck.message,
      retryAfter: rateLimitCheck.retryAfter,
    }, 429);
  }

  let body: any;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'InvalidInput', message: 'Malformed JSON payload.' }, 400);
  }

  const { title, content, excerpt } = body || {};
  if (!title || typeof title !== 'string' || title.trim().length < 3) {
    return c.json({
      error: 'InvalidInput',
      message: 'Article title (minimum 3 characters) and content are required for quality and SEO analysis.',
    }, 400);
  }

  if (title.trim().length > MAX_TITLE_LENGTH) {
    return c.json({
      error: 'InvalidInput',
      message: `Article title exceeds the ${MAX_TITLE_LENGTH} character limit.`,
    }, 400);
  }

  if (!content || typeof content !== 'string' || content.trim().length < 1) {
    return c.json({
      error: 'InvalidInput',
      message: 'Article content is required for quality and SEO analysis.',
    }, 400);
  }

  if (content.length > MAX_CONTENT_LENGTH) {
    return c.json({
      error: 'InvalidInput',
      message: `Article content exceeds the ${MAX_CONTENT_LENGTH} character limit.`,
    }, 400);
  }

  if (excerpt !== undefined && excerpt !== null) {
    if (typeof excerpt !== 'string') {
      return c.json({
        error: 'InvalidInput',
        message: 'Article excerpt must be a string.',
      }, 400);
    }
    if (excerpt.length > MAX_EXCERPT_LENGTH) {
      return c.json({
        error: 'InvalidInput',
        message: `Article excerpt exceeds the ${MAX_EXCERPT_LENGTH} character limit.`,
      }, 400);
    }
  }

  const apiKey = c.env.GEMINI_API_KEY;
  if (!apiKey) {
    return c.json({
      error: 'ApiKeyMissing',
      message: 'GEMINI_API_KEY is not configured on the server. Please add your key in Cloudflare secrets.',
    }, 503);
  }

  try {
    const aiClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: { 'User-Agent': 'aistudio-build' },
      },
    });

    const auditPrompt = `You are the Chief Technical Auditor & SEO Director at TechPilot AI.
Audit the following technical manuscript with uncompromising engineering rigor:

Title: "${title.trim()}"
${excerpt ? `Excerpt: "${excerpt.trim()}"\n` : ''}

Manuscript Body:
"""
${content.trim().slice(0, 25000)}
"""

Evaluate and return structured JSON matching the schema:
1. Technical Quality: Rigor, accuracy of architectural principles, correctness of claims. (Score 0-100)
2. Source Quality: Identify unsupported empirical claims or unverified statistics (e.g. percentages, speeds). Flag any unverified claims. (Score 0-100)
3. Readability & Structure: Evaluate typographic clarity, paragraph flow, and heading hierarchy (H1/H2/H3). Check for duplicate or repetitive paragraphs. (Score 0-100)
4. Math & Code: Inspect LaTeX equations ($$ and $) and code blocks for syntax, typing, and safety.
5. Original Value: Evaluate whether this article offers deep engineering insights or contains generic AI slop.
6. SEO: Provide suggested SEO title (<=60 chars), meta description (140-160 chars), high-intent keywords, and heading analysis. (Score 0-100)
7. Overall composite score (0-100) and written rationales for every score.
8. Problems Needing Attention: Categorize as 'critical', 'warning', or 'suggestion', specifying the category ('Technical' | 'Sources' | 'Code/Math' | 'SEO' | 'Readability' | 'Originality'), problem, and remediation.
9. 3-5 concrete improvement suggestions.`;

    const systemInstruction = `You are a distinguished technical editor and systems researcher. You maintain zero tolerance for fabricated citations, unsupported metrics, or repetitive AI clichés. Score objectively and critique constructively.`;

    const response = await aiClient.models.generateContent({
      model: 'gemini-3.8-flash',
      contents: auditPrompt,
      config: {
        systemInstruction,
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            overallScore: { type: Type.INTEGER, description: 'Composite quality score 0-100' },
            scores: {
              type: Type.OBJECT,
              properties: {
                technicalQuality: { type: Type.INTEGER, description: '0-100 score' },
                sourceQuality: { type: Type.INTEGER, description: '0-100 score' },
                readability: { type: Type.INTEGER, description: '0-100 score' },
                seo: { type: Type.INTEGER, description: '0-100 score' },
              },
              required: ['technicalQuality', 'sourceQuality', 'readability', 'seo'],
            },
            scoreRationales: {
              type: Type.OBJECT,
              properties: {
                technicalQualityRationale: { type: Type.STRING },
                sourceQualityRationale: { type: Type.STRING },
                readabilityRationale: { type: Type.STRING },
                seoRationale: { type: Type.STRING },
              },
              required: ['technicalQualityRationale', 'sourceQualityRationale', 'readabilityRationale', 'seoRationale'],
            },
            technicalAccuracy: {
              type: Type.OBJECT,
              properties: {
                passedChecks: { type: Type.ARRAY, items: { type: Type.STRING } },
                detectedErrors: { type: Type.ARRAY, items: { type: Type.STRING } },
              },
              required: ['passedChecks', 'detectedErrors'],
            },
            unsupportedClaims: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  claim: { type: Type.STRING },
                  issue: { type: Type.STRING },
                  suggestedVerification: { type: Type.STRING },
                },
                required: ['claim', 'issue', 'suggestedVerification'],
              },
            },
            mathAndCode: {
              type: Type.OBJECT,
              properties: {
                equationNotes: { type: Type.STRING },
                codeSyntaxValid: { type: Type.BOOLEAN },
                codeIssues: { type: Type.ARRAY, items: { type: Type.STRING } },
                codeRecommendations: { type: Type.ARRAY, items: { type: Type.STRING } },
              },
              required: ['equationNotes', 'codeSyntaxValid', 'codeIssues', 'codeRecommendations'],
            },
            contentRepetition: {
              type: Type.OBJECT,
              properties: {
                hasRepetition: { type: Type.BOOLEAN },
                details: { type: Type.STRING },
              },
              required: ['hasRepetition', 'details'],
            },
            originalityAndValue: {
              type: Type.OBJECT,
              properties: {
                noveltyAssessment: { type: Type.STRING },
                isAiSlopFree: { type: Type.BOOLEAN },
                boilerplatePhrasesFound: { type: Type.ARRAY, items: { type: Type.STRING } },
              },
              required: ['noveltyAssessment', 'isAiSlopFree', 'boilerplatePhrasesFound'],
            },
            seo: {
              type: Type.OBJECT,
              properties: {
                suggestedTitle: { type: Type.STRING },
                titleLength: { type: Type.INTEGER },
                suggestedMetaDescription: { type: Type.STRING },
                metaDescriptionLength: { type: Type.INTEGER },
                suggestedKeywords: { type: Type.ARRAY, items: { type: Type.STRING } },
                headingStructureAssessment: { type: Type.STRING },
              },
              required: [
                'suggestedTitle',
                'titleLength',
                'suggestedMetaDescription',
                'metaDescriptionLength',
                'suggestedKeywords',
                'headingStructureAssessment',
              ],
            },
            problemsNeedingAttention: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  severity: { type: Type.STRING, enum: ['critical', 'warning', 'suggestion'] },
                  category: { type: Type.STRING },
                  problem: { type: Type.STRING },
                  remediation: { type: Type.STRING },
                },
                required: ['severity', 'category', 'problem', 'remediation'],
              },
            },
            improvementSuggestions: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
            },
          },
          required: [
            'overallScore',
            'scores',
            'scoreRationales',
            'technicalAccuracy',
            'unsupportedClaims',
            'mathAndCode',
            'contentRepetition',
            'originalityAndValue',
            'seo',
            'problemsNeedingAttention',
            'improvementSuggestions',
          ],
        },
      },
    });

    const raw = response.text || '{}';
    let parsed: any;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return c.json({
        error: 'BadGateway',
        message: 'The model response could not be parsed into the required structured audit format.',
      }, 502);
    }

    return c.json({
      success: true,
      data: parsed,
      auditedAt: new Date().toISOString(),
      isLiveGemini: true,
    });
  } catch (error: any) {
    console.error('Error during quality check with Gemini API:', error);
    const errorMessage = error?.message || 'Unknown error';
    const status =
      error?.status ||
      (errorMessage.includes('RESOURCE_EXHAUSTED') || errorMessage.includes('429') ? 429 : 500);

    if (status === 429 || errorMessage.includes('RESOURCE_EXHAUSTED')) {
      return c.json({
        error: 'ResourceExhausted',
        message: 'Gemini API rate limit or quota exceeded on current key. Live Gemini audit is temporarily unavailable.',
      }, 429);
    }

    return c.json({
      error: 'QualityCheckFailed',
      message: `Quality audit failed: ${errorMessage}`,
    }, status === 403 ? 403 : 500);
  }
});

// POST /api/gemini/generate-article
app.post('/api/gemini/generate-article', async (c) => {
  // Enforce Administrator Authentication
  const auth = await verifyAdminToken(c.req.header('authorization'), c.env);
  if (!auth.authenticated || !auth.token) {
    return c.json({
      success: false,
      error: auth.status === 403 ? 'Forbidden' : auth.status === 500 ? 'ConfigurationError' : 'Unauthorized',
      message: auth.error || 'Administrator authentication is required to generate article drafts.',
    }, auth.status as any);
  }

  const clientIp = getClientIp(c);
  const rateLimitCheck = checkRateLimit(clientIp);
  if (!rateLimitCheck.allowed) {
    return c.json({
      error: 'RateLimitExceeded',
      message: rateLimitCheck.message,
      retryAfter: rateLimitCheck.retryAfter,
    }, 429);
  }

  let body: any;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'InvalidInput', message: 'Malformed JSON payload.' }, 400);
  }

  const { topic, category, tone, audience, includeCode, keyPoints, template } = body || {};

  if (!topic || typeof topic !== 'string' || topic.trim().length < 3) {
    return c.json({
      error: 'InvalidInput',
      message: 'Please provide a descriptive technology topic with at least 3 characters.',
    }, 400);
  }

  if (topic.trim().length > MAX_TOPIC_LENGTH) {
    return c.json({
      error: 'InvalidInput',
      message: `Topic length exceeds ${MAX_TOPIC_LENGTH} characters limit.`,
    }, 400);
  }

  if (keyPoints !== undefined && keyPoints !== null) {
    if (typeof keyPoints !== 'string') {
      return c.json({
        error: 'InvalidInput',
        message: 'Key points must be a string.',
      }, 400);
    }
    if (keyPoints.length > MAX_KEYPOINTS_LENGTH) {
      return c.json({
        error: 'InvalidInput',
        message: `Key points exceed the ${MAX_KEYPOINTS_LENGTH} character limit.`,
      }, 400);
    }
  }

  const apiKey = c.env.GEMINI_API_KEY;
  if (!apiKey) {
    return c.json({
      error: 'ApiKeyMissing',
      message: 'The GEMINI_API_KEY is not configured on the server. Please add your key in Cloudflare secrets.',
    }, 503);
  }

  const cleanCategory = typeof category === 'string' ? category.slice(0, 100) : 'Dev & Cloud Architecture';
  const cleanTone = typeof tone === 'string' ? tone.slice(0, 100) : 'Rigorous & Mathematical';
  const cleanAudience = typeof audience === 'string' ? audience.slice(0, 100) : 'Staff & Principal Engineers';
  const cleanTemplate = typeof template === 'string' ? template.slice(0, 100) : 'teardown';

  const userPrompt = `Generate a comprehensive, peer-grade technical article draft for TechPilot AI on the following topic:
Topic: "${topic.trim()}"
Category Domain: ${cleanCategory}
Article Archetype: ${cleanTemplate}
Tone of Voice: ${cleanTone}
Target Audience: ${cleanAudience}
Include Syntactically Valid Code Snippet: ${includeCode ? 'Yes' : 'No'}
Specific Technical Sub-Points or Invariants:
${keyPoints || 'Focus on architectural bottlenecks, mathematical or algorithmic invariants, and production reliability tradeoffs.'}

Requirements:
- Provide an authoritative title, an executive introduction takeaway, structured technical sections with in-depth analysis and tradeoffs, a forward-looking conclusion, indexed keywords, and a list of authoritative places to verify the technical claims.
- Strictly adhere to factual boundaries. Do not fabricate benchmarks, statistics, or paper citations. Mark external sources as 'Suggested for Human Verification'.`;

  const systemInstruction = `You are a principal systems architect and senior technical editor for TechPilot AI, an elite technology and AI engineering publication.

EDITORIAL CODE & FACTUAL INTEGRITY INSTRUCTIONS:
1. Ground all reasoning in sound computer science, hardware architecture, and distributed systems principles.
2. NEVER fabricate citations, never invent authors, never invent DOI links, and never invent benchmark statistics.
3. If mentioning performance or latency metrics, frame them strictly as architectural targets or cite standard benchmarking suites (e.g., MLPerf, SPEC, ASHRAE, IEEE, RFC specifications).
4. Clearly designate reference sources as 'Suggested for Human Verification' with the exact recommended search query so a human editor can inspect them before publication.
5. Code snippets must be syntactically valid and production-grade with type annotations and error guards.
6. Ban generic AI slop: Do NOT use phrases like 'in today's digital landscape', 'testament to', 'beacon of innovation', 'embark on a journey', or 'delve deep'. Write with direct, confident engineering precision.`;

  const generationSchema = {
    type: Type.OBJECT,
    properties: {
      title: { type: Type.STRING, description: 'Clear, authoritative technical title' },
      excerpt: { type: Type.STRING, description: 'Concise executive summary (2-3 sentences) detailing the architectural tradeoff' },
      introduction: { type: Type.STRING, description: 'Problem statement, physical/software context, and motivation' },
      sections: {
        type: Type.ARRAY,
        description: '2 to 4 detailed technical sections',
        items: {
          type: Type.OBJECT,
          properties: {
            heading: { type: Type.STRING, description: 'Numbered section heading (e.g. 01. Interconnect Latency)' },
            content: { type: Type.STRING, description: 'Markdown formatted deep technical explanation, with code or diagrams if requested' },
          },
          required: ['heading', 'content'],
        },
      },
      conclusion: { type: Type.STRING, description: 'Synthesis, production deployment checklist, and architectural outlook' },
      keywords: { type: Type.ARRAY, items: { type: Type.STRING }, description: 'Suggested indexing keywords and tags' },
      suggestedVerificationSources: {
        type: Type.ARRAY,
        items: {
          type: Type.OBJECT,
          properties: {
            sourceName: { type: Type.STRING, description: 'Authoritative documentation body or standard (e.g. ACM, IEEE, OCP, W3C, RFC)' },
            searchQuery: { type: Type.STRING, description: 'Exact search query for editor to verify claims' },
            verificationNote: { type: Type.STRING, description: 'What exact specification or claim needs manual verification' },
          },
          required: ['sourceName', 'searchQuery', 'verificationNote'],
        },
        description: 'External documentation avenues for the human editor to verify before publishing.',
      },
    },
    required: ['title', 'excerpt', 'introduction', 'sections', 'conclusion', 'keywords', 'suggestedVerificationSources'],
  };

  try {
    const aiClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: { 'User-Agent': 'aistudio-build' },
      },
    });

    const candidateModels = ['gemini-3.8-flash', 'gemini-flash-latest', 'gemini-3.1-flash-lite'];
    let response: any = null;
    let successfulModel = '';
    let lastError: any = null;

    for (const modelName of candidateModels) {
      try {
        response = await aiClient.models.generateContent({
          model: modelName,
          contents: userPrompt,
          config: {
            systemInstruction,
            responseMimeType: 'application/json',
            responseSchema: generationSchema,
          },
        });
        successfulModel = modelName;
        break;
      } catch (err: any) {
        lastError = err;
        const msg = String(err?.message || '');
        const isTransient =
          err?.status === 503 ||
          err?.status === 429 ||
          msg.includes('503') ||
          msg.includes('UNAVAILABLE') ||
          msg.includes('high demand') ||
          msg.includes('RESOURCE_EXHAUSTED');

        if (isTransient) {
          console.warn(`[Gemini Draft] Model ${modelName} unavailable or high demand. Trying fallback...`);
          continue;
        }
        throw err;
      }
    }

    if (!response || !successfulModel) {
      throw lastError || new Error('All candidate models failed to generate draft.');
    }

    const rawText = response.text || '{}';
    let parsedData: any;
    try {
      parsedData = JSON.parse(rawText);
    } catch {
      return c.json({
        error: 'BadGateway',
        message: 'The model response could not be parsed into the required structured format. Please retry.',
      }, 502);
    }

    return c.json({
      success: true,
      data: parsedData,
      generatedAt: new Date().toISOString(),
      model: successfulModel,
    });
  } catch (error: any) {
    console.error('Error calling Gemini API:', error);
    const errorMessage = error?.message || 'Unknown error during Gemini generation';
    const status = error?.status || 500;

    if (status === 403 || errorMessage.includes('PERMISSION_DENIED')) {
      return c.json({
        error: 'PermissionDenied',
        message: 'Gemini API permission denied. Please verify your GEMINI_API_KEY in Cloudflare secrets.',
      }, 403);
    }

    if (status === 400 || errorMessage.includes('API_KEY_INVALID')) {
      return c.json({
        error: 'InvalidApiKey',
        message: 'Invalid Gemini API key. Please check your key in Cloudflare secrets.',
      }, 400);
    }

    if (status === 429 || errorMessage.includes('RESOURCE_EXHAUSTED')) {
      return c.json({
        error: 'ResourceExhausted',
        message: 'Gemini API rate limit or quota exceeded. Please wait a moment before trying again.',
      }, 429);
    }

    return c.json({
      error: 'GenerationFailed',
      message: `Failed to generate draft: ${errorMessage}`,
    }, 500);
  }
});

// ============================================================================
// 2. SUPABASE SYSTEM & DIAGNOSTIC ROUTES
// ============================================================================

// GET /api/supabase/status
app.get('/api/supabase/status', (c) => {
  const { url, anonKey, isConfigured } = getSupabaseConfig(c.env);
  const maskedKey = isConfigured
    ? `${anonKey.slice(0, 6)}••••••••${anonKey.slice(-4)}`
    : 'None configured';

  return c.json({
    status: 'ok',
    configured: isConfigured,
    url: url,
    hasKey: isConfigured,
    maskedKey,
    instructions: {
      secretName: 'SUPABASE_ANON_KEY',
      location: 'Cloudflare Workers Secrets via `wrangler secret put SUPABASE_ANON_KEY`',
      projectUrl: url,
    },
  });
});

// POST /api/supabase/test
app.post('/api/supabase/test', async (c) => {
  const { url, anonKey, isConfigured } = getSupabaseConfig(c.env);
  if (!isConfigured) {
    return c.json({
      success: false,
      message: 'Supabase anon key is not configured in environment variables (SUPABASE_ANON_KEY).',
      configured: false,
    }, 400);
  }

  // Enforce administrator authentication for database write tests under RLS
  const auth = await verifyAdminToken(c.req.header('authorization'), c.env);
  if (!auth.authenticated || !auth.token) {
    return c.json({
      success: false,
      message: `Authentication required: ${auth.error || 'Verified administrator authentication is required to execute database probe tests.'}`,
      configured: true,
    }, auth.status as any);
  }

  const startTime = Date.now();
  const testId = `srv-probe-${Date.now()}`;
  const testSlug = `srv-verification-${Date.now()}`;

  try {
    const supabase = createClient(url, anonKey, {
      auth: { persistSession: false },
      global: { headers: { Authorization: `Bearer ${auth.token}` } },
    });

    // 1. Insert test article
    const { error: insertError } = await supabase.from('articles').insert({
      id: testId,
      title: 'Server Diagnostic Probe',
      slug: testSlug,
      category: 'Dev & Cloud Architecture',
      content: 'Automated roundtrip verification test from TechPilot AI worker.',
      excerpt: 'Diagnostic probe verifying Supabase connection.',
      meta_description: 'Diagnostic probe verifying Supabase connection.',
      status: 'draft',
      author_name: 'TechPilot Server Diagnostic',
      tags: ['server-test'],
      is_demo: false,
    });

    if (insertError) {
      return c.json({
        success: false,
        message: `Supabase insert failed: ${insertError.message}. Make sure table 'articles' exists and RLS policies are applied.`,
        error: insertError,
      }, 500);
    }

    // 2. Query back
    const { data: retrieved, error: selectError } = await supabase
      .from('articles')
      .select('*')
      .eq('id', testId)
      .single();

    if (selectError || !retrieved) {
      return c.json({
        success: false,
        message: `Supabase retrieve failed: ${selectError?.message || 'Could not fetch inserted probe.'}`,
      }, 500);
    }

    // 3. Clean up probe
    await supabase.from('articles').delete().eq('id', testId);

    const latency = Date.now() - startTime;
    return c.json({
      success: true,
      message: `Supabase save, retrieve, and delete test passed in ${latency}ms! Row insertion, retrieval, and clean-up verified successfully under RLS.`,
      latencyMs: latency,
      retrievedSlug: retrieved.slug,
    });
  } catch (err: any) {
    return c.json({
      success: false,
      message: `Exception during Supabase test: ${err?.message || 'Unknown network error.'}`,
    }, 500);
  }
});

// GET /api/auth/verify
app.get('/api/auth/verify', async (c) => {
  const auth = await verifyAdminToken(c.req.header('authorization'), c.env);
  if (!auth.authenticated) {
    return c.json({ success: false, error: auth.error }, auth.status as any);
  }
  return c.json({
    success: true,
    user: {
      id: auth.user.id,
      email: auth.user.email,
      role: auth.user.app_metadata?.role || (auth.user.id === AUTHORIZED_ADMIN_UUID ? 'System Administrator' : 'Administrator'),
      lastSignIn: auth.user.last_sign_in_at,
    },
  });
});

// ============================================================================
// 3. ARTICLES CRUD ROUTES (SUPABASE REST WITH RLS)
// ============================================================================

// GET /api/articles
app.get('/api/articles', async (c) => {
  const { url, anonKey, isConfigured } = getSupabaseConfig(c.env);
  if (!isConfigured) {
    return c.json({ success: false, data: null, message: 'Supabase is not configured' });
  }

  try {
    const auth = await verifyAdminToken(c.req.header('authorization'), c.env);

    if (auth.authenticated && auth.token) {
      // Authenticated administrator: return ALL articles
      const supabase = createClient(url, anonKey, {
        auth: { persistSession: false },
        global: { headers: { Authorization: `Bearer ${auth.token}` } },
      });
      const { data, error } = await supabase
        .from('articles')
        .select('*')
        .order('created_at', { ascending: false });

      if (error) {
        return c.json({
          success: false,
          error: error.message,
          tableMissing: error.code === 'PGRST205',
        }, error.code === 'PGRST205' ? 404 : 400);
      }
      return c.json({ success: true, data, scope: 'admin_all' });
    } else {
      // Public anonymous visitor: strictly return published articles only
      const supabase = createClient(url, anonKey);
      const { data, error } = await supabase
        .from('articles')
        .select('*')
        .eq('status', 'published')
        .order('created_at', { ascending: false });

      if (error) {
        return c.json({
          success: false,
          error: error.message,
          tableMissing: error.code === 'PGRST205',
        }, error.code === 'PGRST205' ? 404 : 400);
      }
      return c.json({ success: true, data, scope: 'public_published_only' });
    }
  } catch (err: any) {
    return c.json({ success: false, error: err?.message || 'Server error querying Supabase' }, 500);
  }
});

// POST /api/articles
app.post('/api/articles', async (c) => {
  const { url, anonKey, isConfigured } = getSupabaseConfig(c.env);
  if (!isConfigured) {
    return c.json({ success: false, message: 'Supabase is not configured' }, 400);
  }

  // Enforce Administrator Authentication
  const auth = await verifyAdminToken(c.req.header('authorization'), c.env);
  if (!auth.authenticated || !auth.token) {
    return c.json({
      success: false,
      error: auth.error || 'Unauthorized: Administrator authentication required to create or save manuscripts.',
    }, auth.status as any);
  }

  let article: any;
  try {
    article = await c.req.json();
  } catch {
    return c.json({ success: false, error: 'InvalidInput', message: 'Malformed JSON payload.' }, 400);
  }

  if (!isPlainObject(article)) {
    return c.json({ success: false, error: 'InvalidInput', message: 'Article payload must be a JSON object.' }, 400);
  }

  // Validate Article ID, Title, Slug, Excerpt, Content, and Status
  if (typeof article.id !== 'string' || !ARTICLE_ID_REGEX.test(article.id)) {
    return c.json({
      success: false,
      error: 'InvalidInput',
      message: 'Invalid article ID. Must be 1-100 characters using only letters, numbers, hyphens, or underscores.',
    }, 400);
  }

  if (typeof article.title !== 'string' || article.title.trim().length < 3 || article.title.trim().length > MAX_TITLE_LENGTH) {
    return c.json({
      success: false,
      error: 'InvalidInput',
      message: `Article title must be between 3 and ${MAX_TITLE_LENGTH} characters.`,
    }, 400);
  }

  if (
    typeof article.slug !== 'string' ||
    article.slug.length === 0 ||
    article.slug.length > MAX_SLUG_LENGTH ||
    !ARTICLE_SLUG_REGEX.test(article.slug)
  ) {
    return c.json({
      success: false,
      error: 'InvalidInput',
      message: `Invalid article slug. Must be lowercase alphanumeric kebab-case up to ${MAX_SLUG_LENGTH} characters.`,
    }, 400);
  }

  if (typeof article.category !== 'string' || article.category.trim().length === 0 || article.category.length > 100) {
    return c.json({
      success: false,
      error: 'InvalidInput',
      message: 'Article category is required and must not exceed 100 characters.',
    }, 400);
  }

  if (typeof article.content !== 'string' || article.content.trim().length === 0 || article.content.length > MAX_CONTENT_LENGTH) {
    return c.json({
      success: false,
      error: 'InvalidInput',
      message: `Article content must be non-empty and at most ${MAX_CONTENT_LENGTH} characters.`,
    }, 400);
  }

  if (article.excerpt !== undefined && (typeof article.excerpt !== 'string' || article.excerpt.length > MAX_EXCERPT_LENGTH)) {
    return c.json({
      success: false,
      error: 'InvalidInput',
      message: `Article excerpt must be a string up to ${MAX_EXCERPT_LENGTH} characters.`,
    }, 400);
  }

  if (article.meta_description !== undefined && (typeof article.meta_description !== 'string' || article.meta_description.length > MAX_EXCERPT_LENGTH)) {
    return c.json({
      success: false,
      error: 'InvalidInput',
      message: `Meta description must be a string up to ${MAX_EXCERPT_LENGTH} characters.`,
    }, 400);
  }

  const statusToSave = article.status ?? 'draft';
  if (typeof statusToSave !== 'string' || !ALLOWED_ARTICLE_STATUSES.has(statusToSave)) {
    return c.json({
      success: false,
      error: 'InvalidInput',
      message: `Invalid article status. Allowed values: ${Array.from(ALLOWED_ARTICLE_STATUSES).join(', ')}.`,
    }, 400);
  }

  const reviewNotes = article.reviewNotes ?? article.review_notes;
  if (reviewNotes !== undefined && (typeof reviewNotes !== 'string' || reviewNotes.length > MAX_REVIEW_NOTES_LENGTH)) {
    return c.json({
      success: false,
      error: 'InvalidInput',
      message: `Review notes must be a string up to ${MAX_REVIEW_NOTES_LENGTH} characters.`,
    }, 400);
  }

  try {
    const supabase = createClient(url, anonKey, {
      auth: { persistSession: false },
      global: { headers: { Authorization: `Bearer ${auth.token}` } },
    });

    const row = {
      id: article.id,
      title: article.title.trim(),
      slug: article.slug,
      category: article.category.trim(),
      content: article.content,
      excerpt: article.excerpt || '',
      meta_description: article.meta_description || article.seo?.metaDescription || article.excerpt || '',
      status: statusToSave,
      author_name: article.author?.name || article.author_name || 'TechPilot Editorial Staff',
      author_role: article.author?.role || article.author_role || 'Staff Contributor',
      author_avatar: article.author?.avatar || article.author_avatar || '',
      read_time: article.readTime || article.read_time || '5 min read',
      featured_image: article.featuredImage || article.featured_image || '',
      review_notes: reviewNotes || '',
      seo: article.seo || {},
      citations: article.citations || [],
      quality_report: article.qualityReport || article.quality_report || null,
      metrics: article.metrics || { views: 0, likes: 0, shares: 0 },
      tags: article.tags || [],
      is_demo: Boolean(article.isDemo ?? article.is_demo),
      updated_at: new Date().toISOString(),
    };

    const { data, error } = await supabase
      .from('articles')
      .upsert(row, { onConflict: 'id' })
      .select()
      .single();

    if (error) {
      return c.json({ success: false, error: error.message }, 400);
    }

    return c.json({ success: true, data });
  } catch (err: any) {
    return c.json({ success: false, error: err?.message || 'Server error saving article' }, 500);
  }
});

// PATCH /api/articles/:id
app.patch('/api/articles/:id', async (c) => {
  const { url, anonKey, isConfigured } = getSupabaseConfig(c.env);
  if (!isConfigured) {
    return c.json({ success: false, message: 'Supabase is not configured' }, 400);
  }

  // Enforce Administrator Authentication
  const auth = await verifyAdminToken(c.req.header('authorization'), c.env);
  if (!auth.authenticated || !auth.token) {
    return c.json({
      success: false,
      error: auth.error || 'Unauthorized: Administrator authentication required to update manuscripts.',
    }, auth.status as any);
  }

  const id = c.req.param('id');
  if (!id || !ARTICLE_ID_REGEX.test(id)) {
    return c.json({
      success: false,
      error: 'InvalidInput',
      message: 'Invalid article ID parameter. Must be 1-100 alphanumeric, hyphen, or underscore characters.',
    }, 400);
  }

  let updates: any;
  try {
    updates = await c.req.json();
  } catch {
    return c.json({ success: false, error: 'InvalidInput', message: 'Malformed JSON payload.' }, 400);
  }

  if (!isPlainObject(updates)) {
    return c.json({ success: false, error: 'InvalidInput', message: 'Update payload must be a JSON object.' }, 400);
  }

  const rowUpdates: Record<string, any> = {
    updated_at: new Date().toISOString(),
  };

  if (updates.title !== undefined) {
    if (typeof updates.title !== 'string' || updates.title.trim().length < 3 || updates.title.trim().length > MAX_TITLE_LENGTH) {
      return c.json({
        success: false,
        error: 'InvalidInput',
        message: `Article title must be between 3 and ${MAX_TITLE_LENGTH} characters.`,
      }, 400);
    }
    rowUpdates.title = updates.title.trim();
  }

  if (updates.slug !== undefined) {
    if (
      typeof updates.slug !== 'string' ||
      updates.slug.length === 0 ||
      updates.slug.length > MAX_SLUG_LENGTH ||
      !ARTICLE_SLUG_REGEX.test(updates.slug)
    ) {
      return c.json({
        success: false,
        error: 'InvalidInput',
        message: `Invalid article slug. Must be lowercase alphanumeric kebab-case up to ${MAX_SLUG_LENGTH} characters.`,
      }, 400);
    }
    rowUpdates.slug = updates.slug;
  }

  if (updates.category !== undefined) {
    if (typeof updates.category !== 'string' || updates.category.trim().length === 0 || updates.category.length > 100) {
      return c.json({
        success: false,
        error: 'InvalidInput',
        message: 'Article category must be a non-empty string up to 100 characters.',
      }, 400);
    }
    rowUpdates.category = updates.category.trim();
  }

  if (updates.content !== undefined) {
    if (typeof updates.content !== 'string' || updates.content.trim().length === 0 || updates.content.length > MAX_CONTENT_LENGTH) {
      return c.json({
        success: false,
        error: 'InvalidInput',
        message: `Article content must be non-empty and at most ${MAX_CONTENT_LENGTH} characters.`,
      }, 400);
    }
    rowUpdates.content = updates.content;
  }

  if (updates.excerpt !== undefined) {
    if (typeof updates.excerpt !== 'string' || updates.excerpt.length > MAX_EXCERPT_LENGTH) {
      return c.json({
        success: false,
        error: 'InvalidInput',
        message: `Article excerpt must be a string up to ${MAX_EXCERPT_LENGTH} characters.`,
      }, 400);
    }
    rowUpdates.excerpt = updates.excerpt;
  }

  if (updates.meta_description !== undefined) {
    if (typeof updates.meta_description !== 'string' || updates.meta_description.length > MAX_EXCERPT_LENGTH) {
      return c.json({
        success: false,
        error: 'InvalidInput',
        message: `Meta description must be a string up to ${MAX_EXCERPT_LENGTH} characters.`,
      }, 400);
    }
    rowUpdates.meta_description = updates.meta_description;
  }

  if (updates.status !== undefined) {
    if (typeof updates.status !== 'string' || !ALLOWED_ARTICLE_STATUSES.has(updates.status)) {
      return c.json({
        success: false,
        error: 'InvalidInput',
        message: `Invalid article status. Allowed values: ${Array.from(ALLOWED_ARTICLE_STATUSES).join(', ')}.`,
      }, 400);
    }
    rowUpdates.status = updates.status;
  }

  if (updates.reviewNotes !== undefined || updates.review_notes !== undefined) {
    const notes = updates.reviewNotes ?? updates.review_notes;
    if (typeof notes !== 'string' || notes.length > MAX_REVIEW_NOTES_LENGTH) {
      return c.json({
        success: false,
        error: 'InvalidInput',
        message: `Review notes must be a string up to ${MAX_REVIEW_NOTES_LENGTH} characters.`,
      }, 400);
    }
    rowUpdates.review_notes = notes;
  }

  if (updates.seo !== undefined) {
    if (!isPlainObject(updates.seo)) {
      return c.json({
        success: false,
        error: 'InvalidInput',
        message: 'SEO metadata must be an object.',
      }, 400);
    }
    if (
      updates.seo.metaDescription !== undefined &&
      (typeof updates.seo.metaDescription !== 'string' || updates.seo.metaDescription.length > MAX_EXCERPT_LENGTH)
    ) {
      return c.json({
        success: false,
        error: 'InvalidInput',
        message: `SEO metaDescription must be a string up to ${MAX_EXCERPT_LENGTH} characters.`,
      }, 400);
    }
    rowUpdates.seo = updates.seo;
    rowUpdates.meta_description = updates.seo.metaDescription || updates.excerpt || '';
  }

  if (updates.citations !== undefined) rowUpdates.citations = updates.citations;
  if (updates.qualityReport !== undefined || updates.quality_report !== undefined) {
    rowUpdates.quality_report = updates.qualityReport ?? updates.quality_report;
  }

  try {
    const supabase = createClient(url, anonKey, {
      auth: { persistSession: false },
      global: { headers: { Authorization: `Bearer ${auth.token}` } },
    });

    const { data, error } = await supabase
      .from('articles')
      .update(rowUpdates)
      .eq('id', id)
      .select()
      .single();

    if (error) {
      return c.json({ success: false, error: error.message }, 400);
    }

    return c.json({ success: true, data });
  } catch (err: any) {
    return c.json({ success: false, error: err?.message || 'Server error updating article' }, 500);
  }
});

// DELETE /api/articles/:id
app.delete('/api/articles/:id', async (c) => {
  const { url, anonKey, isConfigured } = getSupabaseConfig(c.env);
  if (!isConfigured) {
    return c.json({ success: false, message: 'Supabase is not configured' }, 400);
  }

  // Enforce Administrator Authentication
  const auth = await verifyAdminToken(c.req.header('authorization'), c.env);
  if (!auth.authenticated || !auth.token) {
    return c.json({
      success: false,
      error: auth.error || 'Unauthorized: Administrator authentication required to delete manuscripts.',
    }, auth.status as any);
  }

  const id = c.req.param('id');
  if (!id || !ARTICLE_ID_REGEX.test(id)) {
    return c.json({
      success: false,
      error: 'InvalidInput',
      message: 'Invalid article ID parameter. Must be 1-100 alphanumeric, hyphen, or underscore characters.',
    }, 400);
  }

  try {
    const supabase = createClient(url, anonKey, {
      auth: { persistSession: false },
      global: { headers: { Authorization: `Bearer ${auth.token}` } },
    });

    const { error } = await supabase.from('articles').delete().eq('id', id);

    if (error) {
      return c.json({ success: false, error: error.message }, 400);
    }

    return c.json({ success: true, deletedId: id });
  } catch (err: any) {
    return c.json({ success: false, error: err?.message || 'Server error deleting article' }, 500);
  }
});

// ============================================================================
// 4. API 404 & ERROR HANDLERS
// ============================================================================

// Explicit API 404 Handler: NEVER allow unmatched /api/* calls to fall into Vite SPA HTML fallback
app.all('/api/*', (c) => {
  return c.json({
    success: false,
    error: 'NotFound',
    message: `API endpoint ${c.req.method} ${c.req.path} not found.`,
  }, 404);
});

// Global API Error Handler
app.onError((err, c) => {
  console.error('[Worker API Unhandled Error]', err);
  return c.json({
    success: false,
    error: err.name || 'InternalServerError',
    message: err.message || 'An internal server error occurred.',
  }, 500);
});

export default app;
