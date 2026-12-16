import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// The firmware is not compiled by the gate; these checks cover what can rot
// silently: the three header copies and the pinned certificates (#145).
const header = (sketch: string): string =>
  readFileSync(new URL(`../../../firmware/${sketch}/ib_tls.h`, import.meta.url), 'utf8');

describe('firmware TLS trust anchors', () => {
  it('is identical in every HTTPS sketch', () => {
    expect(header('orientation')).toBe(header('deep-sleep'));
    expect(header('integrated')).toBe(header('deep-sleep'));
  });

  it("pins the four self-signed Let's Encrypt roots", () => {
    const pem = [...header('deep-sleep').matchAll(/^ {2}"(.*)\\n"$/gm)].map((m) => m[1]).join('\n');
    const roots = (
      pem.match(/-----BEGIN CERTIFICATE-----[^]*?-----END CERTIFICATE-----/g) ?? []
    ).map((block) => new X509Certificate(block));

    expect(roots).toHaveLength(4);
    expect(roots.every((root) => root.verify(root.publicKey))).toBe(true);
    expect(roots.map((root) => root.fingerprint256.replace(/:/g, ''))).toEqual([
      '96BCEC06264976F37460779ACF28C5A7CFE8A3C0AAE11A8FFCEE05C0BDDF08C6', // ISRG Root X1
      '69729B8E15A86EFC177A57AFB7171DFC64ADD28C2FCA8CF1507E34453CCB1470', // ISRG Root X2
      'E14FFCAD5B0025731006CAA43A121A22D8E9700F4FB9CF852F02A708AA5D5666', // Root YE
      'E57B7E6F150C419102E8D5C055729FF967B9D1A829BF00CEC89CA604EBF4A86F', // Root YR
    ]);
  });
});
