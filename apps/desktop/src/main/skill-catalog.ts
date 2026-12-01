/// <reference types="vite/client" />
import { createHash } from 'node:crypto';
import { SKILL_BODY_MAX_BYTES, SKILL_DESCRIPTION_MAX } from '@cloudhelm/core';
import type { SkillSelection } from '@cloudhelm/contracts';
import changeSafety from '../../resources/skills/change-safety/SKILL.md?raw';
import incidentDiscipline from '../../resources/skills/incident-discipline/SKILL.md?raw';
import delegationPlaybook from '../../resources/skills/delegation-playbook/SKILL.md?raw';
import toolCombination from '../../resources/skills/tool-combination/SKILL.md?raw';
import hostHealthCheck from '../../resources/skills/host-health-check/SKILL.md?raw';
import dockerTroubleshooting from '../../resources/skills/docker-troubleshooting/SKILL.md?raw';
import serviceDeployment from '../../resources/skills/service-deployment/SKILL.md?raw';
import networkHttpsDiagnosis from '../../resources/skills/network-https-diagnosis/SKILL.md?raw';
import serverSecurityReview from '../../resources/skills/server-security-review/SKILL.md?raw';
import evidenceDrivenDebugging from '../../resources/skills/evidence-driven-debugging/SKILL.md?raw';

const MAX_SKILLS = 16;
const ID_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;

interface SkillMetadata extends Readonly<SkillSelection> {
  readonly description: string;
}

export interface SkillDocument extends SkillMetadata {
  readonly body: string;
}

interface BundledSource {
  readonly id: string;
  readonly version: number;
  readonly text: string;
}

function parseBundledSkill({ id, version, text }: BundledSource): SkillDocument {
  const normalized = text.replace(/\r\n/gu, '\n');
  const match = /^---\nname: ([^\n]+)\ndescription: ([^\n]+)\n---\n([\s\S]*)$/u.exec(normalized);
  const description = match?.[2]?.trim();
  const body = match?.[3]?.trim();
  if (!ID_PATTERN.test(id) || id.length > 48 || match?.[1] !== id
    || !Number.isSafeInteger(version) || version < 1
    || !description || description.length > SKILL_DESCRIPTION_MAX
    || !body || Buffer.byteLength(body, 'utf8') > SKILL_BODY_MAX_BYTES
    || /[\u0000-\u0008\u000b-\u001f\u007f]/u.test(normalized)) {
    throw new Error('Invalid bundled skill');
  }
  const digest = createHash('sha256').update(JSON.stringify([id, version, description, body])).digest('hex');
  return Object.freeze({ id, description, version, digest, body });
}

/** Internal catalog only. Callers must authorize disclosure before loading a document. */
export function createSkillCatalog(sources: readonly BundledSource[]) {
  if (sources.length > MAX_SKILLS) throw new Error('Too many bundled skills');
  const documents = new Map<string, SkillDocument>();
  const metadata: SkillMetadata[] = [];
  for (const source of sources) {
    const document = parseBundledSkill(source);
    if (documents.has(document.id)) throw new Error('Duplicate bundled skill');
    documents.set(document.id, document);
    const { id, description, version, digest } = document;
    metadata.push(Object.freeze({ id, description, version, digest }));
  }
  return Object.freeze({
    list: (): readonly SkillMetadata[] => Object.freeze(metadata),
    getExact: ({ id, version, digest }: Pick<SkillMetadata, 'id' | 'version' | 'digest'>): SkillDocument | undefined => {
      const document = documents.get(id);
      return document?.version === version && document.digest === digest ? document : undefined;
    }
  });
}

export function createBundledSkillCatalog() {
  return createSkillCatalog([
    { id: 'change-safety', version: 1, text: changeSafety },
    { id: 'incident-discipline', version: 1, text: incidentDiscipline },
    { id: 'delegation-playbook', version: 1, text: delegationPlaybook },
    { id: 'tool-combination', version: 1, text: toolCombination },
    { id: 'host-health-check', version: 1, text: hostHealthCheck },
    { id: 'docker-troubleshooting', version: 1, text: dockerTroubleshooting },
    { id: 'service-deployment', version: 1, text: serviceDeployment },
    { id: 'network-https-diagnosis', version: 1, text: networkHttpsDiagnosis },
    { id: 'server-security-review', version: 1, text: serverSecurityReview },
    { id: 'evidence-driven-debugging', version: 1, text: evidenceDrivenDebugging }
  ]);
}
