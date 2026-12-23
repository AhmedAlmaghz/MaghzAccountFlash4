/**
 * AI Gateway target resolution (managed mode).
 *
 * Deployments authenticate with their Vercel OIDC token (no long-lived
 * provider key in the runtime). AI_GATEWAY_API_KEY is an explicit fallback
 * for local development and non-OIDC hosts. `AI_GATEWAY_URL` overrides the
 * public endpoint (staging / tests).
 */
export function resolveGatewayTarget(env = process.env) {
  const e = env || {};
  const baseUrl = String(e.AI_GATEWAY_URL || 'https://ai-gateway.vercel.sh').trim().replace(/\/+$/, '');
  const oidc = String(e.VERCEL_OIDC_TOKEN || '').trim();
  const apiKey = String(e.AI_GATEWAY_API_KEY || '').trim();
  const token = oidc || apiKey;
  return {
    baseUrl,
    token,
    source: oidc ? 'oidc' : apiKey ? 'api-key' : 'none',
  };
}
