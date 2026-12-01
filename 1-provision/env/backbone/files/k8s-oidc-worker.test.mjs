import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createIssuerHandler } from "./k8s-oidc-worker.js";

const ISSUER = "https://k8s-oidc-backbone.bhyoo.com";
const JWKS = readFileSync(new URL("./k8s-oidc-backbone-jwks.json", import.meta.url), "utf8");
const handle = createIssuerHandler({ ISSUER, JWKS });

describe("k8s OIDC discovery worker", () => {
  it("serves a discovery document whose issuer and jwks_uri match the kube-apiserver flags", async () => {
    const res = handle(new Request(`${ISSUER}/.well-known/openid-configuration`));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.issuer, ISSUER);
    assert.equal(body.jwks_uri, `${ISSUER}/openid/v1/jwks`);
    assert.deepEqual(body.id_token_signing_alg_values_supported, ["RS256"]);
  });

  it("serves the committed JWKS as RSA signing keys", async () => {
    const res = handle(new Request(`${ISSUER}/openid/v1/jwks`));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("Content-Type"), "application/jwk-set+json");
    const { keys } = await res.json();
    assert.ok(keys.length > 0);
    for (const key of keys) {
      assert.equal(key.kty, "RSA");
      assert.equal(key.use, "sig");
      assert.ok(key.kid && key.n && key.e);
      assert.equal(key.d, undefined, "JWKS must not contain private key material");
    }
  });

  it("rejects other paths and methods", () => {
    assert.equal(handle(new Request(`${ISSUER}/`)).status, 404);
    assert.equal(handle(new Request(`${ISSUER}/.well-known/openid-configuration/x`)).status, 404);
    assert.equal(handle(new Request(`${ISSUER}/openid/v1/jwks`, { method: "POST" })).status, 405);
  });
});
