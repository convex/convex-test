/// <reference types="vite/client" />

import {
  calculateJwkThumbprint,
  createLocalJWKSet,
  decodeJwt,
  decodeProtectedHeader,
  jwtVerify,
} from "jose";
import { afterEach, describe, expect, test, vi } from "vitest";
import { convexTest, defineTestApp } from "../index";
import schema from "./schema";
import { api } from "./_generated/api";

// Not every runtime's WebCrypto has ML-DSA: Node.js has it from 24.7, and
// Node.js 22 doesn't. The tests that sign ML-DSA tokens run where it does, and
// one test below runs only where it doesn't.
const runtimeHasMlDsa = await crypto.subtle
  .generateKey({ name: "ML-DSA-44" }, false, ["sign", "verify"])
  .then(
    () => true,
    () => false,
  );

// Without this, a CI runtime that lost ML-DSA would skip every test that signs
// an ML-DSA token and still pass. Skipping is for a developer's older Node.js.
test("in CI, the runtime has ML-DSA, so no test below is skipped", () => {
  if (process.env.CI) {
    expect(runtimeHasMlDsa).toBe(true);
  }
});

const NOT_ENABLED = "This backend cannot sign ML-DSA tokens yet.";
const UNKNOWN_ALGORITHM =
  'Invalid arguments for auth.signJwt: algorithm must be "ES256" or "ML-DSA-44"';

const ES256_KEY = {
  kty: "EC",
  crv: "P-256",
  x: expect.any(String),
  y: expect.any(String),
  kid: expect.any(String),
  alg: "ES256",
  use: "sig",
};

afterEach(() => {
  vi.restoreAllMocks();
});

function sign(
  t: ReturnType<typeof convexTest>,
  algorithm: unknown,
  claims: Record<string, unknown> = { aud: "my-app" },
) {
  return t.mutation(api.signJwt.sign, {
    claims,
    expiresInSeconds: 60,
    algorithm,
  });
}

describe.each([
  { state: "off", options: { schema } },
  { state: "on", options: { schema, signJwtMlDsa: true } },
])("with signJwtMlDsa $state", ({ options }) => {
  test("no algorithm, null and ES256 all sign ES256", async () => {
    const t = convexTest(options);
    for (const algorithm of [undefined, null, "ES256"]) {
      const token = await sign(t, algorithm);
      expect(decodeProtectedHeader(token).alg).toEqual("ES256");
      await jwtVerify(token, createLocalJWKSet(await t.jwks()), {
        algorithms: ["ES256"],
      });
    }
  });

  test("refuses the algorithm names the backend refuses", async () => {
    const t = convexTest(options);
    for (const algorithm of [
      // Names are compared exactly.
      "ml-dsa-44",
      "es256",
      // The backend signs with no other parameter set.
      "ML-DSA-65",
      "ML-DSA-87",
      "RS256",
      "none",
      "",
    ]) {
      await expect(sign(t, algorithm)).rejects.toThrow(UNKNOWN_ALGORITHM);
    }
  });

  test("refuses an algorithm that is not a string", async () => {
    const t = convexTest(options);
    // The backend refuses these in its JSON parser's words, so only the start
    // of the message is the same here.
    for (const algorithm of [44, true, ["ML-DSA-44"], { name: "ML-DSA-44" }]) {
      await expect(sign(t, algorithm)).rejects.toThrow(
        /^Invalid arguments for auth\.signJwt: /,
      );
    }
  });

  test("t.jwks() lists only the ES256 key", async () => {
    const t = convexTest(options);
    expect(await t.jwks()).toEqual({ keys: [ES256_KEY] });
    expect(await t.jwks({ alg: "ES256" })).toEqual(await t.jwks());
  });

  test("t.jwks() takes an alg that is only known when the test runs", async () => {
    const t = convexTest(options);
    const algs: ("ES256" | "ML-DSA-44")[] = ["ES256"];
    for (const alg of algs) {
      // `alg` has both names in its type, and the result has both key sets.
      const jwks = await t.jwks({ alg });
      expect(jwks).toEqual({ keys: [ES256_KEY] });
    }
  });

  test("t.jwks() refuses an unknown alg", async () => {
    const t = convexTest(options);
    await expect(t.jwks({ alg: "ML-DSA-65" as any })).rejects.toThrow(
      'jwks: alg must be "ES256" or "ML-DSA-44"',
    );
  });
});

describe("without signJwtMlDsa", () => {
  test("refuses to sign ML-DSA-44, like a backend that has not enabled it", async () => {
    for (const t of [
      convexTest(schema),
      convexTest({ schema }),
      convexTest({ schema, signJwtMlDsa: false }),
      // Only `true` turns it on.
      convexTest({ schema, signJwtMlDsa: "yes" as any }),
    ]) {
      await expect(sign(t, "ML-DSA-44")).rejects.toThrow(NOT_ENABLED);
    }
  });

  test("refuses before it checks the claims", async () => {
    const t = convexTest(schema);
    // No `aud`, which an enabled instance refuses for its own reason.
    await expect(sign(t, "ML-DSA-44", {})).rejects.toThrow(NOT_ENABLED);
  });

  test("has no ML-DSA-44 key set", async () => {
    const t = convexTest(schema);
    await expect(t.jwks({ alg: "ML-DSA-44" })).rejects.toThrow(
      "This `convexTest` instance has no ML-DSA-44 key",
    );
    await expect(sign(t, "ML-DSA-44")).rejects.toThrow(NOT_ENABLED);
    expect(await t.jwks()).toEqual({ keys: [ES256_KEY] });
  });

  test("never generates an ML-DSA key", async () => {
    const generateKey = vi.spyOn(crypto.subtle, "generateKey");
    const t = convexTest(schema);
    await expect(sign(t, "ML-DSA-44")).rejects.toThrow(NOT_ENABLED);
    await expect(t.jwks({ alg: "ML-DSA-44" })).rejects.toThrow();
    await sign(t, "ES256");
    // The spy sees the ES256 key being made, and nothing else.
    expect(generateKey.mock.calls.map(([algorithm]) => algorithm)).toEqual([
      { name: "ECDSA", namedCurve: "P-256" },
    ]);
  });
});

// `defineTestApp(...).defineModules(...).createTest()` takes the option too.
describe("createTest", () => {
  const app = defineTestApp({ schema, components: {} });
  const { api: appApi, createTest } = app.defineModules({
    tokens: {
      sign: app.mutation({
        args: {},
        handler: async (ctx) =>
          await ctx.auth.signJwt({
            claims: { aud: "my-app" },
            expiresInSeconds: 60,
            // Spread, because the installed `convex` doesn't type `algorithm`
            // yet.
            ...{ algorithm: "ML-DSA-44" },
          }),
      }),
    },
  });

  test("refuses ML-DSA-44 unless the option is on", async () => {
    for (const t of [createTest(), createTest({ signJwtMlDsa: false })]) {
      await expect(t.mutation(appApi.tokens.sign, {})).rejects.toThrow(
        NOT_ENABLED,
      );
    }
  });

  test.skipIf(!runtimeHasMlDsa)(
    "signs ML-DSA-44 with the option on",
    async () => {
      const t = createTest({ signJwtMlDsa: true });
      const token = await t.mutation(appApi.tokens.sign, {});
      expect(decodeProtectedHeader(token).alg).toEqual("ML-DSA-44");
      await jwtVerify(
        token,
        createLocalJWKSet(await t.jwks({ alg: "ML-DSA-44" })),
        { algorithms: ["ML-DSA-44"] },
      );
    },
  );
});

describe.skipIf(!runtimeHasMlDsa)("with signJwtMlDsa", () => {
  test("signs an ML-DSA-44 token with the given claims", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.500Z"));
    try {
      const t = convexTest({ schema, signJwtMlDsa: true });
      const token = await sign(t, "ML-DSA-44", {
        sub: "user123",
        aud: "my-app",
        role: "admin",
      });
      const issuedAt = Date.UTC(2026, 0, 1) / 1000;
      expect(decodeJwt(token)).toEqual({
        sub: "user123",
        aud: "my-app",
        role: "admin",
        iss: "https://some-deployment.convex.cloud",
        iat: issuedAt,
        exp: issuedAt + 60,
        jti: expect.any(String),
      });
      expect(decodeProtectedHeader(token)).toEqual({
        alg: "ML-DSA-44",
        typ: "JWT",
        kid: expect.any(String),
      });
      // An ML-DSA-44 signature is 2,420 bytes.
      const signature = token.split(".")[2];
      expect(Buffer.from(signature, "base64url")).toHaveLength(2420);
    } finally {
      vi.useRealTimers();
    }
  });

  test('tokens verify against t.jwks({ alg: "ML-DSA-44" })', async () => {
    const t = convexTest({ schema, signJwtMlDsa: true });
    const token = await sign(t, "ML-DSA-44", { sub: "user123", aud: "my-app" });
    const jwks = await t.jwks({ alg: "ML-DSA-44" });
    // The ML-DSA key alone, as the backend's `?alg=ML-DSA-44` key set.
    expect(jwks).toEqual({
      keys: [
        {
          kty: "AKP",
          alg: "ML-DSA-44",
          pub: expect.any(String),
          kid: decodeProtectedHeader(token).kid,
          use: "sig",
        },
      ],
    });
    // An ML-DSA-44 public key is 1,312 bytes.
    expect(Buffer.from(jwks.keys[0].pub, "base64url")).toHaveLength(1312);

    const { payload } = await jwtVerify(token, createLocalJWKSet(jwks), {
      issuer: "https://some-deployment.convex.cloud",
      audience: "my-app",
      algorithms: ["ML-DSA-44"],
    });
    expect(payload.sub).toEqual("user123");

    // The same check without a JWT library.
    const { kty, alg, pub } = jwks.keys[0];
    const key = await crypto.subtle.importKey(
      "jwk",
      { kty, alg, pub } as JsonWebKey,
      { name: "ML-DSA-44" },
      false,
      ["verify"],
    );
    const [header, body, signature] = token.split(".");
    const verify = (signingInput: string) =>
      crypto.subtle.verify(
        { name: "ML-DSA-44" },
        key,
        Buffer.from(signature, "base64url"),
        new TextEncoder().encode(signingInput),
      );
    expect(await verify(`${header}.${body}`)).toBe(true);
    expect(await verify(`${header}.${body}x`)).toBe(false);

    // Accessors derived from `t` share its key.
    expect(
      await t.withIdentity({ name: "Sarah" }).jwks({ alg: "ML-DSA-44" }),
    ).toEqual(jwks);
  });

  test("the kid is the key's RFC 9964 thumbprint", async () => {
    const t = convexTest({ schema, signJwtMlDsa: true });
    const [{ kty, alg, pub, kid }] = (await t.jwks({ alg: "ML-DSA-44" })).keys;
    expect(kid).toEqual(await calculateJwkThumbprint({ kty, alg, pub }));
    expect(kid).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  test("the default key set never lists the ML-DSA key", async () => {
    const t = convexTest({ schema, signJwtMlDsa: true });
    const token = await sign(t, "ML-DSA-44");
    const defaultJwks = await t.jwks();
    expect(defaultJwks).toEqual({ keys: [ES256_KEY] });
    await expect(
      jwtVerify(token, createLocalJWKSet(defaultJwks)),
    ).rejects.toThrow();
    // The syscall serves the default set too.
    expect(await t.query(api.signJwt.jwksFromQuery)).toEqual(defaultJwks);
  });

  test("an ES256 token does not verify against the ML-DSA-44 key set", async () => {
    const t = convexTest({ schema, signJwtMlDsa: true });
    const token = await sign(t, "ES256");
    await expect(
      jwtVerify(token, createLocalJWKSet(await t.jwks({ alg: "ML-DSA-44" }))),
    ).rejects.toThrow();
  });

  test("the claim rules apply to ML-DSA-44 tokens", async () => {
    const t = convexTest({ schema, signJwtMlDsa: true });
    await expect(sign(t, "ML-DSA-44", {})).rejects.toThrow(
      "The 'aud' claim is required",
    );
    await expect(
      sign(t, "ML-DSA-44", { aud: "my-app", iss: "https://evil.example" }),
    ).rejects.toThrow("The 'iss' claim is set by Convex");
  });

  test("the size limit counts the larger signature", async () => {
    const t = convexTest({ schema, signJwtMlDsa: true });
    const claims = { aud: "my-app", padding: "x".repeat(3500) };
    // Fits with a 64-byte ES256 signature, not with a 2,420-byte one.
    expect((await sign(t, "ES256", claims)).length).toBeLessThan(8000);
    await expect(sign(t, "ML-DSA-44", claims)).rejects.toThrow(
      /^The token is \d+ bytes, over the 8000 byte limit$/,
    );
  });

  test("each convexTest instance has its own ML-DSA key", async () => {
    const t1 = convexTest({ schema, signJwtMlDsa: true });
    const t2 = convexTest({ schema, signJwtMlDsa: true });
    const token = await sign(t1, "ML-DSA-44");
    const [key1] = (await t1.jwks({ alg: "ML-DSA-44" })).keys;
    const [key2] = (await t2.jwks({ alg: "ML-DSA-44" })).keys;
    expect(key2.kid).not.toEqual(key1.kid);
    await expect(
      jwtVerify(
        token,
        createLocalJWKSet({ keys: [{ ...key2, kid: key1.kid }] }),
      ),
    ).rejects.toThrow();
  });
});

describe.skipIf(runtimeHasMlDsa)(
  "with signJwtMlDsa, on a runtime without ML-DSA",
  () => {
    test("says what the option needs", async () => {
      const t = convexTest({ schema, signJwtMlDsa: true });
      await expect(sign(t, "ML-DSA-44")).rejects.toThrow(
        "`signJwtMlDsa` needs a runtime whose WebCrypto supports ML-DSA-44",
      );
      await expect(t.jwks({ alg: "ML-DSA-44" })).rejects.toThrow(
        "`signJwtMlDsa` needs a runtime whose WebCrypto supports ML-DSA-44",
      );
      // ES256 is unaffected.
      expect(decodeProtectedHeader(await sign(t, "ES256")).alg).toEqual(
        "ES256",
      );
    });
  },
);
