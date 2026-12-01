// Public OIDC discovery for the backbone cluster's ServiceAccount issuer.
// AWS STS reads these two documents to verify ServiceAccount tokens
// (AssumeRoleWithWebIdentity). Both are public by design: the issuer URL and
// the RSA public keys. The JWKS is the kube-apiserver's /openid/v1/jwks, kept
// in Terraform next to this script.
const DISCOVERY_PATH = "/.well-known/openid-configuration";
const JWKS_PATH = "/openid/v1/jwks";

function jsonResponse(body, contentType) {
  return new Response(body, {
    status: 200,
    headers: {
      "Content-Type": contentType,
      "Cache-Control": "public, max-age=300",
    },
  });
}

export function createIssuerHandler(env) {
  const issuer = env.ISSUER;
  const discovery = JSON.stringify({
    issuer,
    jwks_uri: `${issuer}${JWKS_PATH}`,
    response_types_supported: ["id_token"],
    subject_types_supported: ["public"],
    id_token_signing_alg_values_supported: ["RS256"],
    claims_supported: ["sub", "iss", "aud", "exp", "iat", "nbf", "jti"],
  });
  const jwks = JSON.stringify(JSON.parse(env.JWKS));

  return (request) => {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("method not allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
    }
    const { pathname } = new URL(request.url);
    if (pathname === DISCOVERY_PATH) {
      return jsonResponse(discovery, "application/json");
    }
    if (pathname === JWKS_PATH) {
      return jsonResponse(jwks, "application/jwk-set+json");
    }
    return new Response("not found", { status: 404 });
  };
}

export default {
  fetch(request, env) {
    return createIssuerHandler(env)(request);
  },
};
