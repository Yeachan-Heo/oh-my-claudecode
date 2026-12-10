import { describe, it, expect } from 'vitest';
import { titleToSlug } from '../storage.js';

describe('titleToSlug non-ASCII fallback', () => {
  it('Latin titles unchanged', () => {
    expect(titleToSlug('Auth Architecture')).toBe('auth-architecture.md');
  });

  it('CJK title must not produce bare .md', () => {
    expect(titleToSlug('日本語ドキュメント')).toMatch(/^page-[0-9a-f]{8}\.md$/);
  });

  it('Korean title must not produce bare .md', () => {
    expect(titleToSlug('인증 아키텍처')).toMatch(/^page-[0-9a-f]{8}\.md$/);
  });

  it('empty string must not produce bare .md', () => {
    expect(titleToSlug('')).toMatch(/^page-[0-9a-f]{8}\.md$/);
  });

  it('deterministic for same input', () => {
    expect(titleToSlug('テスト')).toBe(titleToSlug('テスト'));
  });

  it('different CJK titles produce different slugs', () => {
    expect(titleToSlug('日本語')).not.toBe(titleToSlug('中文'));
  });
});

describe('titleToSlug titles that mix ASCII and other letters', () => {
  it.each([
    ['JWT 만료 정책', 'JWT 서명 키 교체'],
    ['2026년 계획', '2026년 회고'],
    ['API の認証', 'API の料金'],
    ['Настройка CI', 'Отладка CI'],
    ['Café menu', 'Caf menu'],
    ['Size in m²', 'Size in m³'],
  ])('%s and %s get different slugs', (a, b) => {
    expect(titleToSlug(a)).not.toBe(titleToSlug(b));
  });

  it('keeps the ASCII part as a readable prefix', () => {
    expect(titleToSlug('JWT 만료 정책')).toMatch(/^jwt-[0-9a-f]{8}\.md$/);
    expect(titleToSlug('Café menu')).toMatch(/^caf-menu-[0-9a-f]{8}\.md$/);
  });

  it('ignores case, punctuation and Unicode normalization, as ASCII slugs ignore case and punctuation', () => {
    const slug = titleToSlug('JWT 만료 정책');
    expect(titleToSlug('jwt: 만료 정책!')).toBe(slug);
    expect(titleToSlug('JWT 만료 정책'.normalize('NFD'))).toBe(slug);
  });

  it('ignores case when lowercasing leaves a letter decomposed', () => {
    // 'ΐ' has no single uppercase letter, so its uppercase form comes back as three code points.
    expect(titleToSlug('Μαΐου API'.toUpperCase())).toBe(titleToSlug('Μαΐου API'));
  });

  it('stays within 64 characters and maps its own name back to itself', () => {
    for (const title of ['JWT 만료 정책', `${'a'.repeat(54)} ${'b'.repeat(30)} 정책`]) {
      const stem = titleToSlug(title).replace(/\.md$/, '');
      expect(stem.length).toBeLessThanOrEqual(64);
      expect(titleToSlug(stem)).toBe(`${stem}.md`);
    }
  });

  it.each([
    ['C#', 'c.md'],
    ['Node.js 24 / npm', 'node-js-24-npm.md'],
    ['Auth — “token” flow', 'auth-token-flow.md'],
    ['⚠️ Deploy notes 🚀', 'deploy-notes.md'],
    [`${'a'.repeat(63)} b`, `${'a'.repeat(63)}-.md`],
  ])('does not change %s, which has no non-ASCII letter or digit', (title, slug) => {
    expect(titleToSlug(title)).toBe(slug);
  });

  it('does not change titles without any ASCII letter or digit', () => {
    expect(titleToSlug('인증 방식')).toBe('page-569e44af.md');
    expect(titleToSlug('日本語')).toBe('page-018b8997.md');
  });
});
