import assert from "node:assert/strict";
import { createPublicKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const ISSUER = "https://k8s-oidc-backbone.bhyoo.com";
const readAsset = (name) => JSON.parse(readFileSync(new URL(`./${name}`, import.meta.url), "utf8"));

test("discovery keeps the existing issuer, JWKS URL, and RS256 algorithm", () => {
  const discovery = readAsset("k8s-oidc-backbone-discovery.json");
  assert.equal(discovery.issuer, ISSUER);
  assert.equal(discovery.jwks_uri, `${ISSUER}/openid/v1/jwks`);
  assert.deepEqual(discovery.id_token_signing_alg_values_supported, ["RS256"]);
});

test("the JWKS contains usable public RSA signing keys with unique IDs", () => {
  const { keys } = readAsset("k8s-oidc-backbone-jwks.json");
  assert.ok(keys.length > 0);
  const keyIds = new Set();
  for (const key of keys) {
    assert.equal(key.kty, "RSA");
    assert.equal(key.use, "sig");
    assert.ok(key.kid && !keyIds.has(key.kid));
    keyIds.add(key.kid);
    for (const field of ["d", "p", "q", "dp", "dq", "qi", "oth"]) {
      assert.ok(!Object.hasOwn(key, field), `JWKS contains private field ${field}`);
    }
    const publicKey = createPublicKey({ format: "jwk", key });
    assert.ok(publicKey.asymmetricKeyDetails.modulusLength >= 2048);
  }
});
