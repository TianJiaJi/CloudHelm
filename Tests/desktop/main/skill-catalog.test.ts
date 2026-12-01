import { describe, expect, it } from 'vitest';
import { createBundledSkillCatalog, createSkillCatalog } from '../../../apps/desktop/src/main/skill-catalog.js';

const source = {
  id: 'sample', version: 1, text: '---\nname: sample\ndescription: Sample summary\n---\n# Sample\nOnly knowledge'
};

describe('built-in knowledge catalog', () => {
  it('lists only exact allowlisted metadata and loads the matching document', () => {
    const catalog = createBundledSkillCatalog();
    const metadata = catalog.list();
    expect(metadata.map(({ id }) => id)).toEqual(['change-safety', 'incident-discipline', 'delegation-playbook', 'tool-combination',
      'host-health-check', 'docker-troubleshooting', 'service-deployment', 'network-https-diagnosis', 'server-security-review', 'evidence-driven-debugging']);
    expect(Object.isFrozen(metadata)).toBe(true);
    for (const entry of metadata) {
      expect(entry).not.toHaveProperty('body');
      expect(entry.digest).toMatch(/^[\da-f]{64}$/u);
      expect(catalog.getExact(entry)?.body).not.toContain('run_remote');
      expect(catalog.getExact(entry)?.body).toMatch(/不改变任何授权|does not change authorization/u);
      expect(catalog.getExact({ ...entry, id: '../' + entry.id })).toBeUndefined();
      expect(catalog.getExact({ ...entry, version: entry.version + 1 })).toBeUndefined();
      expect(catalog.getExact({ ...entry, digest: '0'.repeat(64) })).toBeUndefined();
    }
  });

  it('ships actionable English workflows without executable installation side effects', () => {
    const catalog = createBundledSkillCatalog();
    for (const entry of catalog.list().slice(4)) {
      const document = catalog.getExact(entry)!;
      expect(entry.description).toMatch(/^Use /u);
      expect(entry.description).not.toMatch(/[\u3400-\u9fff]/u);
      expect(document.body).toMatch(/## (Workflow|Evidence ladder|Preflight and plan|Layered workflow|Review sequence|Debugging loop)/u);
      expect(document.body).toMatch(/## (Output|Handoff)/u);
      expect(document.body).toContain('Use only currently available tools');
      expect(document.body).toContain('Adapt the final response language to the user');
    }
  });

  it('normalizes checkout line endings but rejects stale content binding', () => {
    const [entry] = createSkillCatalog([source]).list();
    expect(entry).toBeDefined();
    expect(createSkillCatalog([{ ...source, text: source.text.replaceAll('\n', '\r\n') }]).list()).toEqual([entry]);
    expect(createSkillCatalog([{ ...source, text: source.text + ' changed' }]).getExact(entry!)).toBeUndefined();
  });

  it('rejects conflicting, malformed, and oversized sources', () => {
    expect(() => createSkillCatalog([source, source])).toThrow('Duplicate bundled skill');
    expect(() => createSkillCatalog([{ ...source, id: '../sample' }])).toThrow('Invalid bundled skill');
    expect(() => createSkillCatalog([{ ...source, id: 'other' }])).toThrow('Invalid bundled skill');
    expect(() => createSkillCatalog([{ ...source, text: source.text + '知'.repeat(11000) }])).toThrow('Invalid bundled skill');
    expect(() => createSkillCatalog([{ ...source, text: source.text + '\0' }])).toThrow('Invalid bundled skill');
  });
});
