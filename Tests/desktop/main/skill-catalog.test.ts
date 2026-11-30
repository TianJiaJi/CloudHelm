import { describe, expect, it } from 'vitest';
import { createBundledSkillCatalog, createSkillCatalog } from '../../../apps/desktop/src/main/skill-catalog.js';

const source = {
  id: 'sample', version: 1, text: '---\nname: sample\ndescription: Sample summary\n---\n# Sample\nOnly knowledge'
};

describe('built-in knowledge catalog', () => {
  it('lists only exact allowlisted metadata and loads the matching document', () => {
    const catalog = createBundledSkillCatalog();
    const metadata = catalog.list();
    expect(metadata.map(({ id }) => id)).toEqual(['change-safety', 'incident-discipline', 'delegation-playbook', 'tool-combination']);
    expect(Object.isFrozen(metadata)).toBe(true);
    for (const entry of metadata) {
      expect(entry).not.toHaveProperty('body');
      expect(entry.digest).toMatch(/^[\da-f]{64}$/u);
      expect(catalog.getExact(entry)?.body).not.toContain('run_remote');
      expect(catalog.getExact(entry)?.body).toContain('不改变任何授权');
      expect(catalog.getExact({ ...entry, id: '../' + entry.id })).toBeUndefined();
      expect(catalog.getExact({ ...entry, version: entry.version + 1 })).toBeUndefined();
      expect(catalog.getExact({ ...entry, digest: '0'.repeat(64) })).toBeUndefined();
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
